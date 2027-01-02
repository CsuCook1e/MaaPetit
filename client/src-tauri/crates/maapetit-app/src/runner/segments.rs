//! Segmented execution driver and trailing cleanup state machine.
use super::{
    cleanup::{
        watch_cleanup_deadline, CleanupWatchOutcome, CLEANUP_HARD_STOP_GRACE, CLEANUP_TOTAL_TIMEOUT,
    },
    ProgressTimer, Runner,
};
use crate::{
    history::{Run, RunEvidence, Trigger},
    ContinuationPlan,
};
use maapetit_config::{AppConfigState, FishingScene};
use maapetit_maa::{self as maa, EventBus, MaaState};
use std::{collections::VecDeque, future::Future, pin::Pin, sync::Arc, time::Duration};

pub(super) type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send + 'static>>;

pub(super) struct SegmentSnapshot {
    pub(super) ids: Vec<i64>,
    pub(super) statuses: Box<[maa::TaskStatus]>,
    pub(super) submitted: maa::SubmittedJobs,
    pub(super) expected: usize,
    pub(super) fishing_tasks: Option<Vec<i64>>,
    pub(super) start_game_failed: bool,
    pub(super) aborted_early: bool,
    pub(super) interrupted: bool,
    pub(super) exit_requested: bool,
}

/// Snapshot of a cleanup segment captured before execution so an unresponsive hard-stop
/// reclaim can still record accurate task counts and failed statuses in run history/summary.
#[derive(Default)]
pub(super) struct CleanupSegmentMeta {
    pub(super) ids: Vec<i64>,
    pub(super) submitted: maa::SubmittedJobs,
    pub(super) expected: usize,
}

pub(super) trait SegmentDriver {
    type Group: Send + 'static;

    fn instance_id(&self) -> &str;
    fn run_id(&self) -> &str;
    fn maa(&self) -> &Arc<MaaState>;
    fn events(&self) -> &Arc<EventBus>;
    fn is_cleanup_group(&self, group: &Self::Group) -> bool;
    fn cleanup_timeout(&self) -> Duration {
        CLEANUP_TOTAL_TIMEOUT
    }
    fn cleanup_hard_stop_grace(&self) -> Duration {
        CLEANUP_HARD_STOP_GRACE
    }
    fn cleanup_segment_meta(&self, group: &Self::Group) -> CleanupSegmentMeta;

    fn run_segment(&mut self, group: Self::Group) -> BoxFuture<(maa::Reservation, SegmentSnapshot)>;

    fn session_unavailable_reason(&self, permit: &maa::Reservation) -> Option<&'static str>;

    async fn prepare_continuation(
        &mut self,
        permit: &maa::Reservation,
        reconnect: &crate::prepare::ReconnectContext,
        launch: &crate::options::LaunchSpec,
    ) -> Result<(), String>;

    fn submit_next(
        &mut self,
        permit: maa::Reservation,
        request: maa::TaskStart,
    ) -> BoxFuture<Result<Self::Group, (maa::Reservation, maa::SubmissionError)>>;
}

#[derive(Default)]
struct LiveSegmentState {
    timer: Option<ProgressTimer>,
    sending: tokio::task::JoinSet<()>,
    timeouts: crate::no_catch::Episodes,
}

pub(super) struct LiveSegmentDriver<'a> {
    runner: &'a Runner,
    id: &'a str,
    run_id: String,
    trigger: Trigger,
    notify: bool,
    state: Arc<tokio::sync::Mutex<LiveSegmentState>>,
}

impl<'a> LiveSegmentDriver<'a> {
    pub(super) fn new(runner: &'a Runner, id: &'a str, run: &Run, notify: bool) -> Self {
        Self {
            runner,
            id,
            run_id: run.id().to_owned(),
            trigger: run.trigger,
            notify,
            state: Arc::new(tokio::sync::Mutex::new(LiveSegmentState::default())),
        }
    }
}

impl SegmentDriver for LiveSegmentDriver<'_> {
    type Group = maa::TaskGroup;

    fn instance_id(&self) -> &str {
        self.id
    }

    fn run_id(&self) -> &str {
        &self.run_id
    }

    fn maa(&self) -> &Arc<MaaState> {
        &self.runner.maa
    }

    fn events(&self) -> &Arc<EventBus> {
        &self.runner.events
    }

    fn is_cleanup_group(&self, group: &maa::TaskGroup) -> bool {
        group.in_cleanup()
    }

    fn cleanup_segment_meta(&self, group: &maa::TaskGroup) -> CleanupSegmentMeta {
        CleanupSegmentMeta {
            ids: group.ids().to_vec(),
            submitted: group.submitted().clone(),
            expected: group.expected(),
        }
    }

    fn run_segment(
        &mut self,
        mut group: maa::TaskGroup,
    ) -> BoxFuture<(maa::Reservation, SegmentSnapshot)> {
        let config: Arc<AppConfigState> = Arc::clone(&self.runner.config);
        let maa = Arc::clone(&self.runner.maa);
        let id = self.id.to_owned();
        let run_id = self.run_id.clone();
        let trigger = self.trigger;
        let notify = self.notify;
        let state = Arc::clone(&self.state);

        Box::pin(async move {
            let mut live = state.lock().await;
            #[cfg(windows)]
            group.hold_power(
                config.snapshot().value["globalOptionValues"]["TaskKeepAwake"]["caseName"].as_str(),
            );
            log::info!("Started {id} segment with {} tasks", group.ids().len());
            let mut stopping = None;
            let mut retry = tokio::time::Instant::now();
            let mut force_killed = false;
            while group.running() {
                if group.stopped() {
                    live.sending.abort_all();
                    #[cfg(windows)]
                    group.release_power();
                    let now = tokio::time::Instant::now();
                    let since = *stopping.get_or_insert(now);
                    if !force_killed && now.duration_since(since) >= Duration::from_secs(5) {
                        force_killed = true;
                        // Terminate child processes first without destroying BoundAgentClient
                        // while MaaTasker is still running, avoiding native IPC use-after-free.
                        let maa = Arc::clone(&maa);
                        let instance_id = id.clone();
                        let kill_run_id = run_id.clone();
                        match tokio::task::spawn_blocking(move || {
                            maa::terminate_agent_processes_for_run(
                                &maa,
                                &instance_id,
                                &kill_run_id,
                            )
                        })
                        .await
                        {
                            Ok(Ok(())) => {}
                            Ok(Err(error)) => {
                                log::warn!("Agent process termination for {id}: {error}");
                            }
                            Err(error) => {
                                log::warn!("Agent process termination task for {id}: {error}");
                            }
                        }
                    }
                    if now >= retry {
                        if let Err(error) = group.request_stop() {
                            log::warn!("Stopping {id}: {error}");
                        }
                        retry = now + Duration::from_millis(800);
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                }
                if notify {
                    live.timeouts.poll(&mut group, &config, &run_id, &id);
                    if let Some((summary, current)) = Runner::progress_due_for(
                        &config,
                        &maa,
                        &id,
                        &run_id,
                        trigger,
                        &mut live.timer,
                        &group,
                    ) {
                        while live.sending.try_join_next().is_some() {}
                        if live.sending.is_empty() {
                            if let Some(plan) = summary.plan(&config) {
                                let config = Arc::clone(&config);
                                live.sending.spawn(async move {
                                    summary.send_if_current(&config, plan, current).await;
                                });
                            }
                        }
                    }
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            // The group still owns the activity guard, so a successor cannot lose its agents.
            // Disconnect/destroy BoundAgentClient only after `group.running()` is false, and
            // run the blocking SDK teardown off Tokio worker threads. Scoped to `run_id` so a
            // previously abandoned cleanup draining later never touches a successor run's agents.
            let stop_maa = Arc::clone(&maa);
            let instance_id = id.clone();
            let stop_run_id = run_id.clone();
            match tokio::task::spawn_blocking(move || {
                maa::stop_agent_for_run(&stop_maa, &instance_id, &stop_run_id)
            })
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => log::warn!("Agent cleanup for {id}: {error}"),
                Err(error) => log::warn!("Agent cleanup task for {id}: {error}"),
            }

            let statuses = group.statuses();
            let ids = group.ids().to_vec();
            let submitted = group.submitted().clone();
            let expected = group.expected();
            let fishing_tasks = if expected == ids.len() {
                let entries = FishingScene::ALL.map(FishingScene::entry);
                group
                    .ids_for_entries(&entries)
                    .map(|found| group.with_six_fishing(found))
            } else {
                None
            };
            let start_game_ids = group
                .ids_for_entries(&[crate::options::START_GAME_ENTRY])
                .unwrap_or_default();
            let start_game_failed = ids.iter().zip(statuses.iter()).any(|(tid, status)| {
                start_game_ids.contains(tid) && !matches!(status, maa::TaskStatus::Succeeded)
            });
            let aborted_early = statuses
                .iter()
                .any(|status| matches!(status, maa::TaskStatus::Pending));
            let exit_requested = group.exit_requested();
            let permit = group.into_reservation();

            (
                permit,
                SegmentSnapshot {
                    ids,
                    statuses,
                    submitted,
                    expected,
                    fishing_tasks,
                    start_game_failed,
                    aborted_early,
                    interrupted: stopping.is_some(),
                    exit_requested,
                },
            )
        })
    }

    fn session_unavailable_reason(&self, permit: &maa::Reservation) -> Option<&'static str> {
        permit.session_unavailable_reason()
    }

    async fn prepare_continuation(
        &mut self,
        permit: &maa::Reservation,
        reconnect: &crate::prepare::ReconnectContext,
        launch: &crate::options::LaunchSpec,
    ) -> Result<(), String> {
        permit.begin_next_segment()?;
        if let Some(sel_id) = launch.selected_task_id.as_deref() {
            permit.set_task_status(sel_id, "running", &self.runner.events);
        }
        maa::emit_state_changed(&self.runner.events, self.id, "preparing");
        reconnect
            .reconnect_and_load(
                &self.runner.config,
                &self.runner.maa,
                &self.runner.events,
                self.id,
                permit,
                launch,
            )
            .await
    }

    fn submit_next(
        &mut self,
        permit: maa::Reservation,
        request: maa::TaskStart,
    ) -> BoxFuture<Result<maa::TaskGroup, (maa::Reservation, maa::SubmissionError)>> {
        let events = Arc::clone(&self.runner.events);
        Box::pin(maa::TaskGroup::submit_continuation(permit, events, request))
    }
}

#[cfg(test)]
pub(super) async fn execute_segments<D: SegmentDriver>(
    driver: &mut D,
    group: D::Group,
    continuation_plan: Option<ContinuationPlan>,
) -> (RunEvidence, Option<maa::Reservation>) {
    execute_segments_with_deadline(driver, group, continuation_plan, None).await
}

pub(super) async fn execute_segments_with_deadline<D: SegmentDriver>(
    driver: &mut D,
    mut group: D::Group,
    continuation_plan: Option<ContinuationPlan>,
    mut active_cleanup_deadline: Option<tokio::time::Instant>,
) -> (RunEvidence, Option<maa::Reservation>) {
    let mut evidence = RunEvidence {
        fishing_complete: true,
        ..Default::default()
    };
    let (mut continuations, reconnect, mut trailing_cleanup, template) = match continuation_plan {
        Some(plan) => (
            VecDeque::from(plan.continuations),
            plan.reconnect,
            plan.trailing_cleanup,
            Some(plan.template),
        ),
        None => (VecDeque::new(), None, Vec::new(), None),
    };
    let id = driver.instance_id().to_owned();
    let run_id = driver.run_id().to_owned();

    loop {
        if active_cleanup_deadline.is_none() && driver.is_cleanup_group(&group) {
            active_cleanup_deadline = Some(tokio::time::Instant::now() + driver.cleanup_timeout());
        }
        let (permit, seg) = match active_cleanup_deadline {
            Some(deadline) => {
                let meta = driver.cleanup_segment_meta(&group);
                let maa = Arc::clone(driver.maa());
                let events = Arc::clone(driver.events());
                let grace = driver.cleanup_hard_stop_grace();
                match watch_cleanup_deadline(
                    deadline,
                    grace,
                    &maa,
                    &events,
                    &id,
                    &run_id,
                    driver.run_segment(group),
                )
                .await
                {
                    CleanupWatchOutcome::Completed(done) => done,
                    CleanupWatchOutcome::AbandonedUnresponsive => {
                        evidence
                            .submitted
                            .extend_shifted(evidence.expected, &meta.submitted);
                        evidence.expected += meta.expected;
                        evidence
                            .tasks
                            .extend(meta.ids.into_iter().map(|tid| (tid, maa::TaskStatus::Failed)));
                        evidence.fishing_complete = false;
                        evidence.stopped = true;
                        evidence.failed = true;
                        return (evidence, None);
                    }
                }
            }
            None => driver.run_segment(group).await,
        };
        let in_cleanup = permit.signal().in_cleanup();
        let hard_stopped = permit.signal().hard_stopped() || driver.maa().runs.is_closed();
        let deadline_reached = permit.signal().deadline_reached();

        evidence
            .submitted
            .extend_shifted(evidence.expected, &seg.submitted);
        evidence.expected += seg.expected;
        evidence.stopped |= hard_stopped || (!in_cleanup && seg.interrupted && deadline_reached);
        evidence.exit_requested |= seg.exit_requested;
        match seg.fishing_tasks {
            Some(found) => evidence.fishing_tasks.extend(found),
            None => evidence.fishing_complete = false,
        }
        evidence.tasks.extend(seg.ids.into_iter().zip(seg.statuses));

        let mut aborted_early = seg.aborted_early;
        let start_game_failed = seg.start_game_failed;

        // 1. Handle any remaining mid-queue body continuations (`start_game` restarts).
        let permit = if let Some(next_seg) = continuations.pop_front() {
            let remaining_body_tasks = next_seg.tasks.len()
                + continuations.iter().map(|c| c.tasks.len()).sum::<usize>();
            let remaining_all_tasks = remaining_body_tasks + trailing_cleanup.len();
            if hard_stopped || evidence.exit_requested {
                evidence.stopped = true;
                evidence.skip_continuations(remaining_all_tasks);
                permit.finalize_incomplete(None, true, driver.events());
                return (evidence, Some(permit));
            }
            if deadline_reached {
                // Scheduled deadline cutoff: skip remaining body continuations and
                // proceed directly to any trailing cleanup (`close_game`) segment.
                evidence.stopped = true;
                evidence.skip_continuations(remaining_body_tasks);
                continuations.clear();
                aborted_early = false;
                permit
            } else if start_game_failed || aborted_early {
                evidence.skip_continuations(remaining_all_tasks);
                evidence.failed = true;
                permit.finalize_incomplete(None, false, driver.events());
                return (evidence, Some(permit));
            } else {
                let Some((reconnect_ctx, template_ref)) =
                    reconnect.as_ref().zip(template.as_ref())
                else {
                    evidence.skip_continuations(remaining_all_tasks);
                    evidence.failed = true;
                    permit.finalize_incomplete(
                        next_seg.launch.selected_task_id.as_deref(),
                        false,
                        driver.events(),
                    );
                    return (evidence, Some(permit));
                };

                if let Err(err) = driver
                    .prepare_continuation(&permit, reconnect_ctx, &next_seg.launch)
                    .await
                {
                    let hard = permit.signal().hard_stopped() || driver.maa().runs.is_closed();
                    let deadline = permit.signal().deadline_reached() && !hard;
                    if deadline && !trailing_cleanup.is_empty() {
                        evidence.stopped = true;
                        evidence.skip_continuations(remaining_body_tasks);
                        continuations.clear();
                        aborted_early = false;
                        permit
                    } else {
                        let stopped = hard || deadline || err == "MXU_PRE_ACTION_CANCELLED";
                        if stopped {
                            evidence.stopped = true;
                        } else {
                            log::error!("Mid-run start_game launch/reconnect failed for {id}: {err}");
                            evidence.failed = true;
                        }
                        evidence.skip_continuations(remaining_all_tasks);
                        permit.finalize_incomplete(
                            next_seg
                                .launch
                                .selected_task_id
                                .as_deref()
                                .filter(|_| !stopped),
                            stopped,
                            driver.events(),
                        );
                        return (evidence, Some(permit));
                    }
                } else {
                    let has_cleanup = !trailing_cleanup.is_empty();
                    let next_request = template_ref.next_start(
                        next_seg.tasks,
                        continuations.len() + usize::from(has_cleanup),
                        has_cleanup,
                        false,
                    );
                    match driver.submit_next(permit, next_request).await {
                        Ok(next_group) => {
                            group = next_group;
                            continue;
                        }
                        Err((permit, err)) => {
                            let hard =
                                permit.signal().hard_stopped() || driver.maa().runs.is_closed();
                            let deadline = permit.signal().deadline_reached() && !hard;
                            if deadline && !trailing_cleanup.is_empty() {
                                evidence.record_submission_error(
                                    remaining_body_tasks,
                                    &err,
                                    true,
                                );
                                continuations.clear();
                                aborted_early = false;
                                permit
                            } else {
                                let stop_requested = hard || deadline;
                                evidence.record_submission_error(
                                    remaining_all_tasks,
                                    &err,
                                    stop_requested,
                                );
                                if let maa::SubmissionError::Failed(message) = &err {
                                    log::error!("Mid-run segment submit failed for {id}: {message}");
                                }
                                // When `has_cleanup` is true, `submit_inner` delegates finalization
                                // unconditionally to this loop so no manual-stop TOCTOU can drop
                                // `tasks-completed`.
                                if has_cleanup {
                                    let stopped = stop_requested
                                        || matches!(err, maa::SubmissionError::CancelledBeforePost);
                                    permit.finalize_incomplete(None, stopped, driver.events());
                                }
                                return (evidence, Some(permit));
                            }
                        }
                    }
                }
            }
        } else {
            permit
        };

        // 2. Handle deferred trailing cleanup (`close_game`) segment, if any.
        if trailing_cleanup.is_empty() {
            return (evidence, Some(permit));
        }

        let cleanup_tasks = std::mem::take(&mut trailing_cleanup);
        let cleanup_count = cleanup_tasks.len();
        let hard_now = permit.signal().hard_stopped() || driver.maa().runs.is_closed();
        let deadline_now = permit.signal().deadline_reached();
        // Keep trailing close_game eligible when StartGame fails naturally before the deadline
        // (matching unsplit queues, since `session_unavailable_reason` guards unconnected windows).
        let allow_cleanup =
            !hard_now && !evidence.exit_requested && (deadline_now || !aborted_early);

        if !allow_cleanup {
            if hard_now {
                evidence.stopped = true;
            } else if !evidence.stopped {
                evidence.failed = true;
            }
            evidence.skip_continuations(cleanup_count);
            permit.finalize_incomplete(None, evidence.stopped, driver.events());
            return (evidence, Some(permit));
        }

        let cleanup_selected_ids: Vec<Option<&str>> = cleanup_tasks
            .iter()
            .map(|t| t.selected_task_id.as_deref())
            .collect();

        let Some(template_ref) = template.as_ref() else {
            if !evidence.stopped {
                evidence.failed = true;
            }
            evidence.skip_continuations(cleanup_count);
            permit.finalize_skipped_cleanup(
                &cleanup_selected_ids,
                evidence.stopped,
                "missing cleanup segment template",
                driver.events(),
            );
            return (evidence, Some(permit));
        };

        if let Some(reason) = driver.session_unavailable_reason(&permit) {
            log::warn!(
                "Skipping trailing cleanup for {id} ({cleanup_count} unsubmitted task(s)): {reason}"
            );
            if !evidence.stopped {
                evidence.failed = true;
            }
            evidence.skip_continuations(cleanup_count);
            permit.finalize_skipped_cleanup(
                &cleanup_selected_ids,
                evidence.stopped,
                reason,
                driver.events(),
            );
            return (evidence, Some(permit));
        }

        if let Err(err) = permit.begin_cleanup_segment(&cleanup_selected_ids, driver.events()) {
            let hard = permit.signal().hard_stopped()
                || driver.maa().runs.is_closed()
                || err == "MXU_PRE_ACTION_CANCELLED";
            if hard {
                evidence.stopped = true;
            } else {
                log::error!("Trailing cleanup transition failed for {id}: {err}");
                if !evidence.stopped {
                    evidence.failed = true;
                }
            }
            evidence.skip_continuations(cleanup_count);
            permit.finalize_incomplete(None, evidence.stopped, driver.events());
            return (evidence, Some(permit));
        }

        if deadline_now {
            log::info!(
                "Scheduled deadline reached for {id}; executing {} trailing cleanup task(s)",
                cleanup_count
            );
        }
        let cleanup_deadline = tokio::time::Instant::now() + driver.cleanup_timeout();
        active_cleanup_deadline = Some(cleanup_deadline);
        let cleanup_request = template_ref.next_start(cleanup_tasks, 0, false, true);
        let maa = Arc::clone(driver.maa());
        let events = Arc::clone(driver.events());
        let grace = driver.cleanup_hard_stop_grace();
        match watch_cleanup_deadline(
            cleanup_deadline,
            grace,
            &maa,
            &events,
            &id,
            &run_id,
            driver.submit_next(permit, cleanup_request),
        )
        .await
        {
            CleanupWatchOutcome::Completed(Ok(next_group)) => {
                group = next_group;
            }
            CleanupWatchOutcome::Completed(Err((permit, err))) => {
                let stop_requested =
                    permit.signal().hard_stopped() || driver.maa().runs.is_closed();
                evidence.record_submission_error(cleanup_count, &err, stop_requested);
                if let maa::SubmissionError::Failed(message) = &err {
                    log::error!("Trailing cleanup submit failed for {id}: {message}");
                }
                return (evidence, Some(permit));
            }
            CleanupWatchOutcome::AbandonedUnresponsive => {
                evidence.expected += cleanup_count;
                evidence.fishing_complete = false;
                evidence.stopped = true;
                evidence.failed = true;
                return (evidence, None);
            }
        }
    }
}
