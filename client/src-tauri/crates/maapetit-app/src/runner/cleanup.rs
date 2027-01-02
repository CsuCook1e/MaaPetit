//! Host-side timeout budget and bounded hard-stop recovery for trailing cleanup segments.
use maapetit_maa::{self as maa, EventBus, MaaState};
use std::{future::Future, sync::Arc, time::Duration};

/// Host-side total timeout budget covering trailing cleanup submission (`start_tasks` /
/// agent handshake) and execution (`while group.running()`). Sized above the worst-case
/// agent connect (60s) + `CloseGame` max graceful wait (20s) + force kill wait (3s).
pub(super) const CLEANUP_TOTAL_TIMEOUT: Duration = Duration::from_secs(120);

/// Bounded grace window after `trigger_cleanup_timeout` escalates to hard stop.
/// Covers `post_stop` retries + the 5s `terminate_agent_processes` escalation + `stop_agent`
/// teardown, while guaranteeing reservation reclaim if native execution or submission still hangs.
pub(super) const CLEANUP_HARD_STOP_GRACE: Duration = Duration::from_secs(15);

/// Outcome of running a trailing cleanup operation under the host timeout and grace budgets.
pub(super) enum CleanupWatchOutcome<T> {
    /// The underlying cleanup future finished (either before timeout or within hard-stop grace).
    Completed(T),
    /// Cleanup exceeded its total timeout, escalated to hard stop, and still ignored hard stop
    /// past `hard_stop_grace`. The instance reservation has been reclaimed and the still-live
    /// future plus detached native handles were moved into a background drain task so nothing
    /// in-flight is prematurely destroyed.
    AbandonedUnresponsive,
}

fn trigger_cleanup_timeout(maa: &MaaState, events: &EventBus, instance_id: &str, run_id: &str) {
    match maa::request_stop(maa, instance_id, run_id, maa::StopReason::CleanupTimeout) {
        Ok(maa::StopOutcome::Requested) => {
            log::warn!(
                "Trailing cleanup for {instance_id} exceeded host timeout budget; escalating to hard stop"
            );
            maa::emit_state_changed(events, instance_id, "stopping");
        }
        Ok(_) => {}
        Err(error) => {
            log::error!("Trailing cleanup timeout stop failed for {instance_id}: {error}");
        }
    }
}

/// Watch a trailing cleanup future against `deadline` and a bounded `hard_stop_grace` period.
///
/// If `work` does not finish by `deadline`, escalates to `StopReason::CleanupTimeout` and
/// continues polling `work` for up to `hard_stop_grace` so the normal hard-stop path
/// (`post_stop` retries + 5s `terminate_agent_processes` + `stop_agent`) can unwind cleanly.
///
/// If `work` is STILL pending after `hard_stop_grace`, reclaims the instance reservation and
/// detaches native handles without dropping them, parking both `work` and the detached handles
/// in a background drain task (outside `maa.runs`) so in-flight native objects stay alive until
/// they unwind while subsequent scheduled runs are immediately unblocked.
pub(super) async fn watch_cleanup_deadline<F, T>(
    deadline: tokio::time::Instant,
    hard_stop_grace: Duration,
    maa: &Arc<MaaState>,
    events: &Arc<EventBus>,
    instance_id: &str,
    run_id: &str,
    work: F,
) -> CleanupWatchOutcome<T>
where
    F: Future<Output = T> + Send + 'static,
    T: Send + 'static,
{
    let mut work = Box::pin(work);
    tokio::select! {
        biased;
        result = &mut work => return CleanupWatchOutcome::Completed(result),
        () = tokio::time::sleep_until(deadline) => {
            trigger_cleanup_timeout(maa, events, instance_id, run_id);
        }
    }

    let grace_deadline = tokio::time::Instant::now() + hard_stop_grace;
    tokio::select! {
        biased;
        result = &mut work => CleanupWatchOutcome::Completed(result),
        () = tokio::time::sleep_until(grace_deadline) => {
            log::error!(
                "Trailing cleanup for {instance_id} (run {run_id}) ignored hard stop for {:?}; \
                 reclaiming reservation and parking in-flight native handles for background drain",
                hard_stop_grace
            );
            let detached = maa::reclaim_unresponsive_cleanup(maa, events, instance_id, run_id);
            let drain_maa = Arc::clone(maa);
            let drain_instance = instance_id.to_owned();
            // Park `work` and `detached` outside `maa.runs` so host shutdown is not blocked
            // and no in-flight native object is dropped before `work` and `tasker` unwind.
            tokio::spawn(async move {
                let _ = work.await;
                if let Some(handles) = detached {
                    handles.drain_and_drop(drain_maa, drain_instance).await;
                }
            });
            CleanupWatchOutcome::AbandonedUnresponsive
        }
    }
}
