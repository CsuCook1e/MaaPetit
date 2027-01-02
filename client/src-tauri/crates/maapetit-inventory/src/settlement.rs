//! Idempotent settlement of cumulative operation reports on an inventory snapshot.
use crate::balance::{Cursor, Order};
use crate::inventory::{Debit, Inventory};

pub struct Change<'a> {
    pub start: u64,
    pub end: u64,
    /// Confirmed product, independent of how many of its inputs can be reconciled.
    pub produced: Option<(&'a str, u64)>,
    /// None means the materials could not be identified with confidence.
    pub used: Option<Vec<Debit<'a>>>,
}

pub struct Changes<'a> {
    pub source: &'static str,
    pub changes: Vec<Change<'a>>,
}

#[derive(Debug, PartialEq)]
pub enum SettlementError {
    Invalid,
    Outdated,
    Unreadable(String),
}

impl Changes<'_> {
    /// Apply the new suffix to a locked snapshot. The result indicates whether a rescan is needed.
    pub fn apply(self, inventory: &mut Inventory, session: &str, at: &str) -> Result<bool, SettlementError> {
        let Self { source, changes } = self;
        let Some(first) = changes.first() else { return Err(SettlementError::Invalid) };
        let mut end_us = 0;
        for change in &changes {
            if change.start == 0 || change.start < end_us || change.end < change.start {
                return Err(SettlementError::Invalid);
            }
            end_us = change.end;
        }
        let (mut skip, mut review) = (0, false);
        if let Some(cursor) = inventory.cursor(source).map_err(SettlementError::Unreadable)? {
            if cursor.session == session {
                review = cursor.review;
                skip = cursor.batches;
                if skip == 0 || (skip <= changes.len() && changes[skip - 1].end != cursor.end_us) {
                    return Err(SettlementError::Invalid);
                }
            } else if first.start <= cursor.end_us {
                return Err(SettlementError::Outdated);
            }
        }
        if skip < changes.len() {
            for change in &changes[skip..] {
                if let Some((id, units)) = change.produced {
                    review |= inventory.produce(id, units, change.start, change.end, at) == Order::Review;
                }
                let Some(used) = &change.used else {
                    review = true;
                    continue;
                };
                for debit in used {
                    review |= inventory.consume(debit, change.start, change.end, at) == Order::Review;
                }
            }
            inventory
                .applied(source, Cursor::new(session, changes.len(), end_us, review))
                .map_err(SettlementError::Unreadable)?;
        }
        Ok(review)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn stock() -> Inventory {
        let sections = json!({
            "planting": {"items": {"30104": 20}, "source": "scan", "unknown": 0, "updated_at": "2026-12-25T00:00:00Z"},
            "balances": {"calibrated_us": {"30104": [100, 0, 0]}}
        });
        Inventory::read(sections.as_object().unwrap(), Ok(None))
    }

    fn apply(inventory: &mut Inventory, session: &str, starts: &[u64]) -> Result<bool, SettlementError> {
        let changes = starts.iter().map(|&start| Change {
            start, end: start + 1, produced: Some(("1101", 1)), used: Some(vec![Debit { id: "30104", units: 3, held: None }]),
        }).collect();
        Changes { source: "sample", changes }.apply(inventory, session, "2026-12-25T00:00:01Z")
    }

    fn left(inventory: &Inventory) -> Value {
        inventory.view()["items"]["30104"]["levels"][0]["count"].clone()
    }

    fn with_reading(inventory: &mut Inventory, start: u64, held: u64) -> Result<bool, SettlementError> {
        let debit = Debit { id: "30104", units: 3, held: Some(held) };
        let changes = vec![Change { start, end: start + 1, produced: None, used: Some(vec![debit]) }];
        Changes { source: "read", changes }.apply(inventory, "one", "2026-12-25T00:00:02Z")
    }

    #[test]
    fn later_replacements_cover_the_cost_and_an_overlapping_one_is_preserved() {
        for (start, review) in [(50, false), (99, true), (100, true)] {
            let mut inventory = stock();
            assert_eq!(with_reading(&mut inventory, start, 50), Ok(review));
            assert_eq!(left(&inventory), 20);
        }
    }

    #[test]
    fn a_later_gift_survives_a_delayed_reading_and_can_still_be_undone() {
        let mut inventory = stock();
        assert!(inventory.give("tika", json!({"30104":1}).as_object().unwrap(), "2026-12-25T00:00:01Z"));
        assert_eq!(with_reading(&mut inventory, 105, 50), Ok(false));
        assert_eq!(left(&inventory), 16);
        inventory.take_back("tika");
        assert_eq!(left(&inventory), 17);
    }

    #[test]
    fn an_impossible_reading_only_spends_known_units_and_requests_review() {
        for held in [0, 2, 1_000_000] {
            let mut inventory = stock();
            assert_eq!(with_reading(&mut inventory, 105, held), Ok(true));
            assert_eq!(left(&inventory), 17);
        }
    }

    #[test]
    fn a_reloaded_snapshot_only_spends_the_new_suffix() {
        let mut inventory = stock();
        assert_eq!(apply(&mut inventory, "one", &[10, 105]), Ok(false));
        assert_eq!(left(&inventory), 17);
        let saved = json!(inventory.changed());
        let mut reloaded = Inventory::read(saved.as_object().unwrap(), Ok(None));
        assert_eq!(apply(&mut reloaded, "one", &[10, 105]), Ok(false));
        assert!(reloaded.changed().is_empty());
        assert_eq!(apply(&mut reloaded, "one", &[10, 105, 110]), Ok(false));
        assert_eq!(left(&reloaded), 14);
        assert_eq!(apply(&mut reloaded, "earlier", &[102]), Err(SettlementError::Outdated));
        assert_eq!(left(&reloaded), 14);
    }

    #[test]
    fn stale_counts_are_not_added_and_overflow_requires_review() {
        for (before, count, sure, review) in [
            (json!({"carried":{"1101":9},"carried_at":"2026-12-24T00:00:00Z","items":{},"unknown":1}), 1, false, false),
            (json!({"items":{"1101":null},"unknown":0}), 2, false, false),
            (json!({"items":{"1101":999999},"unknown":0}), 999999, true, true),
        ] {
            let mut sections = json!({"furniture":before});
            sections["furniture"]["updated_at"] = json!("2026-12-25T00:00:00Z");
            let mut inventory = Inventory::read(sections.as_object().unwrap(), Ok(None));
            let change = Change { start: 10, end: 11, produced: Some(("1101", 1)), used: Some(vec![]) };
            let batch = Changes { source: "sample", changes: vec![change] };
            assert_eq!(batch.apply(&mut inventory, "one", "2026-12-25T00:00:01Z"), Ok(review));
            let level = &inventory.view()["items"]["1101"]["levels"][0];
            assert_eq!(level["count"], count);
            assert_eq!(level["sure"], sure);
        }
    }

    #[test]
    fn overlapping_calibration_is_flagged_and_invalid_batch_order_changes_nothing() {
        let mut inventory = stock();
        assert_eq!(apply(&mut inventory, "bad", &[109, 101]), Err(SettlementError::Invalid));
        assert!(inventory.changed().is_empty());
        assert_eq!(apply(&mut inventory, "one", &[99, 104]), Ok(true));
        assert_eq!(left(&inventory), 17);
        assert_eq!(apply(&mut inventory, "one", &[99, 104]), Ok(true));
        assert_eq!(left(&inventory), 17);
    }
}
