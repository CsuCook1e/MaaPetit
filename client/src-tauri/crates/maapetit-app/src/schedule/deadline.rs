//! A cutoff belongs to one admitted run, including preparation and all segments.
use chrono::{Local, NaiveDateTime, Timelike};
use maapetit_maa::{stop_scheduled_task, MaaState, StopOutcome};
use std::{future::Future, time::Duration};

pub(super) fn resolve(start: NaiveDateTime, end: &str) -> Option<NaiveDateTime> {
    let end = maapetit_config::schedule_time(end)?;
    let start_minute = (start.hour(), start.minute());
    let date = match (end.hour(), end.minute()).cmp(&start_minute) {
        std::cmp::Ordering::Equal => return None,
        std::cmp::Ordering::Less => start.date().succ_opt()?,
        std::cmp::Ordering::Greater => start.date(),
    };
    Some(date.and_time(end))
}

async fn wait(at: NaiveDateTime) {
    // Recheck wall time after resume or a clock change, even if the monotonic clock paused.
    while Local::now().naive_local() < at {
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

pub(crate) async fn watch(
    maa: &MaaState,
    instance: &str,
    run: &str,
    at: NaiveDateTime,
    work: impl Future<Output = ()>,
) {
    tokio::pin!(work);
    tokio::select! {
        biased;
        () = wait(at) => {
            match stop_scheduled_task(maa, instance, run) {
                Ok(StopOutcome::Requested) => log::info!("Scheduled stop for {instance} at {at}"),
                Ok(_) => (),
                Err(error) => log::error!("Scheduled stop failed for {instance}: {error}"),
            }
            // Let the original worker drain native jobs and publish the final outcome.
            work.await;
        }
        () = &mut work => (),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::{Run, Trigger};
    use chrono::TimeDelta;
    use maapetit_maa::{EventBus, Reservation};
    use std::sync::Arc;

    #[tokio::test]
    async fn overdue_stop_targets_only_the_admitted_run_and_drains_work() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(8));
        let run = Run::new("a", Trigger::Schedule);
        let permit = Reservation::acquire(&maa, "a", run.active(None), &events).unwrap();
        let now = Local::now().naive_local();
        watch(&maa, "a", run.id(), now + TimeDelta::hours(1), async {}).await;
        assert!(!permit.signal().requested());
        let past = now - TimeDelta::minutes(5);
        let mut drained = false;
        watch(&maa, "a", run.id(), past, async {
            assert!(permit.signal().requested());
            drained = true;
        })
        .await;
        assert!(drained);
        drop(permit);
        let next = Run::new("a", Trigger::Manual);
        let permit = Reservation::acquire(&maa, "a", next.active(None), &events).unwrap();
        watch(&maa, "a", run.id(), past, async {}).await;
        assert!(!permit.signal().requested());
    }

    #[tokio::test]
    async fn deadline_watch_does_not_interrupt_trailing_cleanup_segment() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(8));
        let run = Run::new("a", Trigger::Schedule);
        let permit = Reservation::acquire(&maa, "a", run.active(Some("night".into())), &events)
            .unwrap();
        permit
            .begin_cleanup_segment(&[Some("t-close")], &events)
            .unwrap();
        assert!(permit.signal().in_cleanup());

        let past = Local::now().naive_local() - TimeDelta::minutes(1);
        let mut finished = false;
        watch(&maa, "a", run.id(), past, async {
            assert!(!permit.signal().requested());
            assert!(!permit.signal().deadline_reached());
            finished = true;
        })
        .await;
        assert!(finished);

        // Manual stop still cancels even while in cleanup.
        assert_eq!(
            maapetit_maa::stop_task(&maa, "a", run.id()).unwrap(),
            StopOutcome::Requested
        );
        assert!(permit.signal().requested());
        assert!(permit.signal().hard_stopped());
    }
}
