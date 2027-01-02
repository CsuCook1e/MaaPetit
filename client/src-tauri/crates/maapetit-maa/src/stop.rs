use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, OnceLock,
};

pub const EXPLORATION_INSTANCE_ID: &str = "maapetit-exploration";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StopReason {
    #[default]
    User,
    /// Temporary release for settings, daily work or an update.
    ExplorationRestart,
    PreparationFailed,
    PreparationCancelled,
    #[serde(skip)]
    Expired,
    #[serde(skip)]
    Exit,
    /// Scheduled policy end time reached: stops regular body work while permitting
    /// trailing cleanup (`close_game`) unless a hard stop arrives.
    #[serde(skip)]
    ScheduledDeadline,
    /// Host-side total budget for trailing cleanup (`close_game`) expired; escalates
    /// immediately into the hard-stop and reservation reclaim flow.
    #[serde(skip)]
    CleanupTimeout,
}

#[derive(Default)]
struct StopState {
    /// First accepted hard stop (manual user cancel, host exit, preparation failure/cancel, etc.).
    /// Monotonic and never cleared for the lifetime of the run.
    hard: OnceLock<StopReason>,
    /// Scheduled policy cutoff fired before entering trailing cleanup.
    deadline: AtomicBool,
    /// Run has entered trailing cleanup (`close_game`), where scheduled deadlines no longer
    /// abort execution while hard stops still cancel immediately.
    in_cleanup: AtomicBool,
}

/// The first accepted stop belongs to this run, even after the instance is reused.
#[derive(Default, Clone)]
pub struct StopSignal(Arc<StopState>);

impl StopSignal {
    /// Record a stop reason. Hard stops always override a prior scheduled deadline.
    pub(crate) fn set(&self, reason: StopReason) -> bool {
        if reason == StopReason::ScheduledDeadline {
            return self.set_deadline();
        }
        self.0.hard.set(reason).is_ok()
    }

    /// Record a scheduled deadline cutoff unless a hard stop, trailing cleanup,
    /// or prior deadline already took effect.
    pub(crate) fn set_deadline(&self) -> bool {
        if self.hard_stopped() || self.in_cleanup() {
            return false;
        }
        !self.0.deadline.swap(true, Ordering::AcqRel)
    }

    /// Transition into trailing cleanup so scheduled deadline stops no longer abort execution.
    pub(crate) fn enter_cleanup(&self) {
        self.0.in_cleanup.store(true, Ordering::Release);
    }

    pub fn in_cleanup(&self) -> bool {
        self.0.in_cleanup.load(Ordering::Acquire)
    }

    pub fn hard_reason(&self) -> Option<StopReason> {
        self.0.hard.get().copied()
    }

    pub fn hard_stopped(&self) -> bool {
        self.0.hard.get().is_some()
    }

    pub fn deadline_reached(&self) -> bool {
        self.0.deadline.load(Ordering::Acquire)
    }

    pub fn reason(&self) -> Option<StopReason> {
        if let Some(reason) = self.hard_reason() {
            return Some(reason);
        }
        if self.deadline_reached() && !self.in_cleanup() {
            return Some(StopReason::ScheduledDeadline);
        }
        None
    }

    pub(crate) fn exit_requested(&self) -> bool {
        self.hard_reason() == Some(StopReason::Exit)
    }

    pub fn requested(&self) -> bool {
        self.reason().is_some()
    }
}

#[cfg(test)]
mod stop_tests {
    use super::*;
    #[test]
    fn old_observers_cannot_consume_the_next_stop() {
        let first = StopSignal::default();
        let observer = first.clone();
        first.set(crate::StopReason::User);
        let second = StopSignal::default();
        assert!(!second.requested());
        first.set(crate::StopReason::User);
        assert!(observer.requested());
        second.set(crate::StopReason::User);
        assert!(second.requested());
    }

    #[test]
    fn scheduled_deadline_yields_to_cleanup_while_manual_stop_always_wins() {
        let signal = StopSignal::default();
        assert!(!signal.requested());
        assert!(signal.set_deadline());
        assert!(!signal.set_deadline());
        assert!(signal.requested());
        assert!(signal.deadline_reached());
        assert!(!signal.hard_stopped());
        assert_eq!(signal.reason(), Some(StopReason::ScheduledDeadline));

        signal.enter_cleanup();
        assert!(signal.in_cleanup());
        assert!(!signal.requested());
        assert_eq!(signal.reason(), None);
        assert!(signal.deadline_reached());

        // A manual stop during cleanup must override the prior deadline immediately.
        assert!(signal.set(StopReason::User));
        assert!(!signal.set(StopReason::Exit));
        assert!(signal.hard_stopped());
        assert!(signal.requested());
        assert_eq!(signal.reason(), Some(StopReason::User));
        assert_eq!(signal.hard_reason(), Some(StopReason::User));
    }

    #[test]
    fn hard_stop_before_deadline_remains_requested_even_if_cleanup_flag_toggled() {
        let signal = StopSignal::default();
        assert!(signal.set(StopReason::User));
        assert!(!signal.set_deadline());
        assert!(!signal.deadline_reached());
        signal.enter_cleanup();
        assert!(signal.requested());
        assert!(signal.hard_stopped());
        assert_eq!(signal.reason(), Some(StopReason::User));
    }

    #[test]
    fn set_deadline_is_rejected_after_entering_cleanup() {
        let signal = StopSignal::default();
        signal.enter_cleanup();
        assert!(signal.in_cleanup());
        assert!(!signal.set_deadline());
        assert!(!signal.set(StopReason::ScheduledDeadline));
        assert!(!signal.deadline_reached());
        assert!(!signal.requested());
        assert_eq!(signal.reason(), None);

        // Manual stop still takes effect immediately during cleanup.
        assert!(signal.set(StopReason::User));
        assert!(signal.hard_stopped());
        assert!(signal.requested());
        assert_eq!(signal.reason(), Some(StopReason::User));
    }

    #[test]
    fn cleanup_timeout_acts_as_hard_stop_and_does_not_override_user_stop() {
        let signal = StopSignal::default();
        assert!(signal.set_deadline());
        signal.enter_cleanup();
        assert!(!signal.requested());

        assert!(signal.set(StopReason::CleanupTimeout));
        assert!(signal.hard_stopped());
        assert!(signal.requested());
        assert_eq!(signal.reason(), Some(StopReason::CleanupTimeout));
        assert_eq!(signal.hard_reason(), Some(StopReason::CleanupTimeout));
        // Subsequent user stop cannot overwrite the recorded hard reason, and signal stays stopped.
        assert!(!signal.set(StopReason::User));
        assert_eq!(signal.hard_reason(), Some(StopReason::CleanupTimeout));

        // Conversely, an earlier manual user stop is preserved over a later cleanup timeout.
        let manual_first = StopSignal::default();
        manual_first.enter_cleanup();
        assert!(manual_first.set(StopReason::User));
        assert!(!manual_first.set(StopReason::CleanupTimeout));
        assert_eq!(manual_first.hard_reason(), Some(StopReason::User));
    }
}
