//! Headless execution of saved instances without a browser or a WebView.
use super::{
    delivery::{external_notifications, Summary},
    history::{Outcome, Run, RunEvidence, Trigger},
    prepare::Saved,
    schedule, ContinuationPlan, RunPlan,
};
use maapetit_config::{AppConfigState, FishingScene, ProgressKind, Snapshot};
use maapetit_maa::{self as maa, EventBus, MaaState};
use std::{collections::VecDeque, sync::Arc, time::Duration};

/// Borrow host-owned services for the lifetime of a scheduled run.
struct Runner {
    config: Arc<AppConfigState>,
    maa: Arc<MaaState>,
    events: Arc<EventBus>,
}

/// Host-side total timeout budget covering trailing cleanup submission (`start_tasks` /
/// agent handshake) and execution (`while group.running()`). Sized above the worst-case
/// agent connect (60s) + `CloseGame` max graceful wait (20s) + force kill wait (3s).
const CLEANUP_TOTAL_TIMEOUT: Duration = Duration::from_secs(120);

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

async fn watch_cleanup_deadline<F, T>(
    deadline: tokio::time::Instant,
    maa: &MaaState,
    events: &EventBus,
    instance_id: &str,
    run_id: &str,
    work: F,
) -> T
where
    F: std::future::Future<Output = T>,
{
    tokio::pin!(work);
    tokio::select! {
        biased;
        result = &mut work => result,
        () = tokio::time::sleep_until(deadline) => {
            trigger_cleanup_timeout(maa, events, instance_id, run_id);
            // Continue polling `work` so it drives the existing hard-stop path
            // (`post_stop` retries + 5s `terminate_agent_processes` + `stop_agent`)
            // and returns `Reservation` cleanly for release.
            work.await
        }
    }
}

fn start_error(id: &str, stop: &maa::StopSignal, error: String) -> Outcome {
    use maa::StopReason::*;
    match stop.reason() {
        Some(
            User
            | Exit
            | PreparationCancelled
            | ExplorationRestart
            | ScheduledDeadline
            | CleanupTimeout,
        ) => {
            return Outcome::Stopped
        }
        Some(Expired) => log::warn!("Preparation expired for {id}"),
        Some(PreparationFailed) => log::warn!("Client preparation failed for {id}"),
        None => log::error!("Failed to start {id}: {error}"),
    }
    Outcome::Rejected
}

type ProgressGuard = Box<dyn Fn(&Snapshot) -> bool + Send + Sync>;

/// Timer identity and dispatch eligibility must observe the same task options.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ProgressInterval {
    kind: ProgressKind,
    period: Duration,
    revision: u64,
}

impl ProgressInterval {
    pub(super) fn capture(snapshot: &Snapshot, instance: &str, key: &str) -> Option<Self> {
        let data = &snapshot.value;
        if instance.is_empty()
            || key.is_empty()
            || data["settings"]["externalNotification"]["delivery"]["enable"] != true
        {
            return None;
        }
        let task = maapetit_config::notification_task(data, instance, key)?;
        let (kind, period) = maapetit_config::progress_interval(task)?;
        Some(Self {
            kind,
            period,
            revision: snapshot.progress_interval_revision(instance, key),
        })
    }

    pub(super) fn guard(
        self,
        instance: &str,
        key: &str,
        current: impl Fn() -> bool + Send + Sync + 'static,
    ) -> ProgressGuard {
        let instance = instance.to_owned();
        let key = key.to_owned();
        Box::new(move |latest| Self::capture(latest, &instance, &key) == Some(self) && current())
    }
}

struct ProgressTimer {
    task: Box<str>,
    native_id: Option<i64>,
    interval: ProgressInterval,
    since: tokio::time::Instant,
    started: i64,
    next: tokio::time::Instant,
}

impl ProgressTimer {
    fn elapsed_minutes(&self) -> u64 {
        self.since.elapsed().as_secs() / 60
    }

    fn tick(
        timer: &mut Option<Self>,
        task: &str,
        native_id: Option<i64>,
        interval: ProgressInterval,
    ) -> Option<i64> {
        let now = tokio::time::Instant::now();
        if let Some(active) = timer {
            if active.task.as_ref() == task
                && active.native_id == native_id
                && active.interval == interval
            {
                if now < active.next {
                    return None;
                }
                active.next = now + interval.period;
                return Some(active.started);
            }
        }
        *timer = Some(Self {
            task: task.into(),
            native_id,
            interval,
            since: now,
            started: chrono::Utc::now().timestamp_millis(),
            next: now + interval.period,
        });
        None
    }
}

impl Runner {
    /// Resolve the running selected task only when the user has enabled progress reports.
    fn progress_due(
        &self,
        id: &str,
        run: &Run,
        timer: &mut Option<ProgressTimer>,
        group: &maa::TaskGroup,
    ) -> Option<(Summary, ProgressGuard)> {
        let previous = timer.take();
        let snapshot = self.config.snapshot();
        if snapshot.value["settings"]["externalNotification"]["delivery"]["enable"] != true {
            return None;
        }
        let state = maa::get_instance_state(&self.maa, id).ok()?;
        if state.active_run.as_ref()?.id != run.id() {
            return None;
        }
        let (key, native_id) = state.task_run_state.progress_task()?;
        let interval = ProgressInterval::capture(&snapshot, id, key)?;
        if group.running_task_id(key) != native_id {
            return None;
        }
        match interval.kind {
            ProgressKind::Tree => {
                // The submission freezes the entry. Recheck native details only at dispatch.
                let (_, submitted) = group.submitted().lookup(native_id?)?;
                if submitted? != maa::BuiltinTask::named("tree_chopping")? {
                    return None;
                }
            }
            ProgressKind::Fishing(FishingScene::SixPond) => {
                // Gate the timer as well as dispatch. A rejected change to route_only
                // must not accrue time or produce the no-statistics fallback.
                let current = group.progress_guard(key, Some(native_id?), FishingScene::SixPond.entry());
                if !current() {
                    return None;
                }
            }
            ProgressKind::Fishing(FishingScene::Bazaar) if native_id.is_none() => return None,
            _ => {}
        }
        *timer = previous;
        let start = ProgressTimer::tick(timer, key, native_id, interval)?;
        match interval.kind {
            ProgressKind::Fishing(mode) => Some((
                Summary::progress(mode, start, run, native_id),
                interval.guard(id, key, group.progress_guard(key, native_id, mode.entry())),
            )),
            ProgressKind::Tree => {
                let minutes = timer.as_ref()?.elapsed_minutes();
                let current = group.tree_progress_guard(key, native_id?);
                Some((
                    Summary::tree_progress(run, minutes, group.tree_count(native_id?)),
                    interval.guard(id, key, current),
                ))
            }
        }
    }

    async fn launch(
        &self,
        id: &str,
        permit: maa::Reservation,
        has_deadline: bool,
    ) -> Result<
        (
            maa::TaskGroup,
            Option<ContinuationPlan>,
            Option<tokio::time::Instant>,
        ),
        String,
    > {
        let snapshot = self.config.snapshot();
        let saved = Saved::resolve(&self.config, &snapshot, id)?;
        let (plan, first_launch) = saved.scheduled_start(&self.maa, has_deadline)?;
        let run_id = permit.id().to_owned();
        permit.check()?;
        saved
            .connect(&self.maa, &self.events, &run_id, first_launch.as_ref())
            .await?;
        permit.check()?;
        let paths = saved.resource_paths()?;
        if !maa::matches_resource(&self.maa, id, &paths)? {
            maa::destroy_resource(&self.maa, id, Some(&run_id))?;
            let events = Arc::clone(&self.events);
            let callback = Arc::new(move |message: &str, details: &str| {
                maa::emit_callback_event(&events, message, details)
            });
            let jobs = maa::load_resource(
                &self.maa,
                id,
                &paths,
                maa::InferenceDevice::Auto,
                Some(&run_id),
                callback,
                Some(&self.events),
            )?;
            if jobs.len() != paths.len() {
                maa::destroy_resource(&self.maa, id, Some(&run_id))?;
                return Err("资源提交不完整".into());
            }
        }
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                permit.check()?;
                let state = maa::get_instance_state(&self.maa, id)?;
                if state.connected
                    && state.resource_loaded
                    && maa::matches_resource(&self.maa, id, &paths)?
                {
                    return Ok::<(), String>(());
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .map_err(|_| "控制器或资源初始化超时")??;
        saved.check_current()?;
        if maa::is_running(&self.maa, id)? {
            return Err("实例正在运行".into());
        }
        maapetit_core::integrity::trigger_fast_recheck_async(
            self.events.clone(),
            maa::is_update_installing(&self.maa),
        );
        let cleanup_deadline = plan
            .first
            .is_cleanup_segment
            .then(|| tokio::time::Instant::now() + CLEANUP_TOTAL_TIMEOUT);
        let submit = maa::TaskGroup::submit(permit, self.events.clone(), plan.first);
        let group = match cleanup_deadline {
            Some(deadline) => {
                watch_cleanup_deadline(deadline, &self.maa, &self.events, id, &run_id, submit)
                    .await?
            }
            None => submit.await?,
        };
        Ok((group, plan.continuation, cleanup_deadline))
    }

    /// Admit triggers in clock order, before spawning work that may run out of order.
    fn dispatch(
        self: &Arc<Self>,
        id: Box<str>,
        trigger: Trigger,
        policy: Option<Box<str>>,
        deadline: Option<chrono::NaiveDateTime>,
    ) -> tokio::task::JoinHandle<()> {
        use maa::AdmissionError;
        let runner = Arc::clone(self);
        let run = Run::new(&id, trigger);
        let admission = maa::Reservation::acquire(&self.maa, &id, run.active(policy), &self.events);
        self.maa.runs.spawn(async move {
            let fishing = maapetit_account::track_fishing_run(run.id());
            let cutoff = deadline
                .filter(|_| admission.is_ok())
                .map(|at| (at, run.id().to_owned()));
            let work = async {
                let result = match admission {
                    Ok(permit) => {
                        let stop = permit.signal().clone();
                        runner
                            .launch(&id, permit, deadline.is_some())
                            .await
                            .map_err(|e| start_error(&id, &stop, e))
                    }
                    Err(
                        reason @ (AdmissionError::Busy
                        | AdmissionError::Updating
                        | AdmissionError::Closing),
                    ) => {
                        log::info!("Skipping {trigger:?} for {id}: {reason}");
                        run.finish(Err(Outcome::Skipped))
                            .save(runner.config.data())
                            .await;
                        return;
                    }
                    Err(error) => {
                        log::error!("Failed to admit {id}: {error}");
                        Err(Outcome::Rejected)
                    }
                };
                runner.report(&id, run, result, fishing).await;
            };
            if let Some((at, run_id)) = cutoff {
                schedule::deadline::watch(&runner.maa, &id, &run_id, at, work).await;
            } else {
                work.await;
            }
        })
    }

    /// Observe one or more connected segments independently of the HTTP connection that submitted them.
    async fn report(
        &self,
        id: &str,
        run: Run,
        result: Result<
            (
                maa::TaskGroup,
                Option<ContinuationPlan>,
                Option<tokio::time::Instant>,
            ),
            Outcome,
        >,
        fishing: maapetit_account::FishingRun,
    ) {
        let notify = external_notifications(id);
        let mut active_reservation: Option<maa::Reservation> = None;
        let evidence_result: Result<RunEvidence, Outcome> = match result {
            Err(outcome) => Err(outcome),
            Ok((group, continuation_plan, cleanup_deadline)) => {
                let mut driver = LiveSegmentDriver {
                    runner: self,
                    id,
                    run: &run,
                    notify,
                    timer: None,
                    sending: tokio::task::JoinSet::new(),
                    timeouts: super::no_catch::Episodes::default(),
                };
                let (evidence, permit) = execute_segments_with_deadline(
                    &mut driver,
                    group,
                    continuation_plan,
                    cleanup_deadline,
                )
                .await;
                active_reservation = Some(permit);
                Ok(evidence)
            }
        };
        let record = run.finish(evidence_result.as_ref().map_err(|&outcome| outcome));
        let exit = evidence_result
            .as_ref()
            .is_ok_and(|evidence| evidence.exit_requested);
        if exit {
            // Close admission while we still own the run, before a successor can start.
            self.maa.runs.close();
        }
        let notification = if notify {
            let mut summary = Summary::final_run(
                &record,
                evidence_result.as_ref().ok().map(|e| &e.submitted),
            );
            if let Ok(evidence) = &evidence_result {
                summary.final_fishing_evidence(&record, evidence);
            }
            summary.plan(&self.config).map(|plan| (summary, plan))
        } else {
            None
        };
        drop(fishing);
        drop(active_reservation);
        let outcome = record.outcome;
        record.save(self.config.data()).await;
        log::info!("Finished {id}: {outcome:?}");
        maa::emit_state_changed(&self.events, id, "run-finished");
        if exit {
            self.events.emit(maa::CoreEvent::ExitAfterRun {
                instance_id: id.to_owned(),
            });
        } else if let Some((summary, plan)) = notification.filter(|_| !self.maa.runs.is_closed()) {
            summary.send(&self.config, plan).await;
        }
    }
}

struct SegmentSnapshot {
    ids: Vec<i64>,
    statuses: Box<[maa::TaskStatus]>,
    submitted: maa::SubmittedJobs,
    expected: usize,
    fishing_tasks: Option<Vec<i64>>,
    start_game_failed: bool,
    aborted_early: bool,
    interrupted: bool,
    exit_requested: bool,
}

trait SegmentDriver {
    type Group;

    fn instance_id(&self) -> &str;
    fn run_id(&self) -> &str;
    fn maa(&self) -> &Arc<MaaState>;
    fn events(&self) -> &Arc<EventBus>;
    fn is_cleanup_group(&self, group: &Self::Group) -> bool;
    fn cleanup_timeout(&self) -> Duration {
        CLEANUP_TOTAL_TIMEOUT
    }

    async fn run_segment(&mut self, group: Self::Group) -> (maa::Reservation, SegmentSnapshot);

    fn session_unavailable_reason(&self, permit: &maa::Reservation) -> Option<&'static str>;

    async fn prepare_continuation(
        &mut self,
        permit: &maa::Reservation,
        reconnect: &super::prepare::ReconnectContext,
        launch: &super::options::LaunchSpec,
    ) -> Result<(), String>;

    async fn submit_next(
        &mut self,
        permit: maa::Reservation,
        request: maa::TaskStart,
    ) -> Result<Self::Group, (maa::Reservation, maa::SubmissionError)>;
}

struct LiveSegmentDriver<'a> {
    runner: &'a Runner,
    id: &'a str,
    run: &'a Run,
    notify: bool,
    timer: Option<ProgressTimer>,
    sending: tokio::task::JoinSet<()>,
    timeouts: super::no_catch::Episodes,
}

impl SegmentDriver for LiveSegmentDriver<'_> {
    type Group = maa::TaskGroup;

    fn instance_id(&self) -> &str {
        self.id
    }

    fn run_id(&self) -> &str {
        self.run.id()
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

    async fn run_segment(&mut self, mut group: maa::TaskGroup) -> (maa::Reservation, SegmentSnapshot) {
        let id = self.id;
        #[cfg(windows)]
        group.hold_power(
            self.runner
                .config
                .snapshot()
                .value["globalOptionValues"]["TaskKeepAwake"]["caseName"]
                .as_str(),
        );
        log::info!("Started {id} segment with {} tasks", group.ids().len());
        let mut stopping = None;
        let mut retry = tokio::time::Instant::now();
        let mut force_killed = false;
        while group.running() {
            if group.stopped() {
                self.sending.abort_all();
                #[cfg(windows)]
                group.release_power();
                let now = tokio::time::Instant::now();
                let since = *stopping.get_or_insert(now);
                if !force_killed && now.duration_since(since) >= Duration::from_secs(5) {
                    force_killed = true;
                    // Terminate child processes first without destroying BoundAgentClient
                    // while MaaTasker is still running, avoiding native IPC use-after-free.
                    let maa = Arc::clone(&self.runner.maa);
                    let instance_id = id.to_owned();
                    match tokio::task::spawn_blocking(move || {
                        maa::terminate_agent_processes(&maa, &instance_id)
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
            if self.notify {
                self.timeouts
                    .poll(&mut group, &self.runner.config, self.run.id(), id);
                if let Some((summary, current)) =
                    self.runner
                        .progress_due(id, self.run, &mut self.timer, &group)
                {
                    while self.sending.try_join_next().is_some() {}
                    if self.sending.is_empty() {
                        if let Some(plan) = summary.plan(&self.runner.config) {
                            let config = Arc::clone(&self.runner.config);
                            self.sending.spawn(async move {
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
        // run the blocking SDK teardown off Tokio worker threads.
        let maa = Arc::clone(&self.runner.maa);
        let instance_id = id.to_owned();
        match tokio::task::spawn_blocking(move || maa::stop_agent(&maa, &instance_id)).await {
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
            .ids_for_entries(&[super::options::START_GAME_ENTRY])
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
    }

    fn session_unavailable_reason(&self, permit: &maa::Reservation) -> Option<&'static str> {
        permit.session_unavailable_reason()
    }

    async fn prepare_continuation(
        &mut self,
        permit: &maa::Reservation,
        reconnect: &super::prepare::ReconnectContext,
        launch: &super::options::LaunchSpec,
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

    async fn submit_next(
        &mut self,
        permit: maa::Reservation,
        request: maa::TaskStart,
    ) -> Result<maa::TaskGroup, (maa::Reservation, maa::SubmissionError)> {
        maa::TaskGroup::submit_continuation(permit, self.runner.events.clone(), request).await
    }
}

#[cfg(test)]
async fn execute_segments<D: SegmentDriver>(
    driver: &mut D,
    group: D::Group,
    continuation_plan: Option<ContinuationPlan>,
) -> (RunEvidence, maa::Reservation) {
    execute_segments_with_deadline(driver, group, continuation_plan, None).await
}

async fn execute_segments_with_deadline<D: SegmentDriver>(
    driver: &mut D,
    mut group: D::Group,
    continuation_plan: Option<ContinuationPlan>,
    mut active_cleanup_deadline: Option<tokio::time::Instant>,
) -> (RunEvidence, maa::Reservation) {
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
                let maa = Arc::clone(driver.maa());
                let events = Arc::clone(driver.events());
                watch_cleanup_deadline(
                    deadline,
                    &maa,
                    &events,
                    &id,
                    &run_id,
                    driver.run_segment(group),
                )
                .await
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
                return (evidence, permit);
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
                return (evidence, permit);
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
                    return (evidence, permit);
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
                        return (evidence, permit);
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
                                return (evidence, permit);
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
            return (evidence, permit);
        }

        let cleanup_tasks = std::mem::take(&mut trailing_cleanup);
        let cleanup_count = cleanup_tasks.len();
        let hard_now = permit.signal().hard_stopped() || driver.maa().runs.is_closed();
        let deadline_now = permit.signal().deadline_reached();
        // Keep trailing close_game eligible when StartGame fails naturally before the deadline
        // (matching unsplit queues, since `session_ready` already guards against unconnected windows).
        let allow_cleanup = !hard_now
            && !evidence.exit_requested
            && (deadline_now || !aborted_early);

        if !allow_cleanup {
            evidence.expected += cleanup_count;
            if hard_now {
                evidence.stopped = true;
            } else if !evidence.stopped {
                evidence.failed = true;
            }
            permit.finalize_incomplete(None, evidence.stopped, driver.events());
            return (evidence, permit);
        }

        let cleanup_selected_ids: Vec<Option<&str>> = cleanup_tasks
            .iter()
            .map(|t| t.selected_task_id.as_deref())
            .collect();

        let Some(template_ref) = template.as_ref() else {
            evidence.expected += cleanup_count;
            if !evidence.stopped {
                evidence.failed = true;
            }
            permit.finalize_skipped_cleanup(
                &cleanup_selected_ids,
                evidence.stopped,
                "missing cleanup segment template",
                driver.events(),
            );
            return (evidence, permit);
        };

        if let Some(reason) = driver.session_unavailable_reason(&permit) {
            log::warn!(
                "Skipping trailing cleanup for {id} ({cleanup_count} unsubmitted task(s)): {reason}"
            );
            evidence.expected += cleanup_count;
            if !evidence.stopped {
                evidence.failed = true;
            }
            permit.finalize_skipped_cleanup(
                &cleanup_selected_ids,
                evidence.stopped,
                reason,
                driver.events(),
            );
            return (evidence, permit);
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
            evidence.expected += cleanup_count;
            permit.finalize_incomplete(None, evidence.stopped, driver.events());
            return (evidence, permit);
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
        match watch_cleanup_deadline(
            cleanup_deadline,
            &maa,
            &events,
            &id,
            &run_id,
            driver.submit_next(permit, cleanup_request),
        )
        .await
        {
            Ok(next_group) => {
                group = next_group;
            }
            Err((permit, err)) => {
                let stop_requested =
                    permit.signal().hard_stopped() || driver.maa().runs.is_closed();
                evidence.record_submission_error(cleanup_count, &err, stop_requested);
                if let maa::SubmissionError::Failed(message) = &err {
                    log::error!("Trailing cleanup submit failed for {id}: {message}");
                }
                return (evidence, permit);
            }
        }
    }
}

/// Stop accepting work and drain native job observers before releasing framework state.
pub async fn shutdown(maa: &MaaState) {
    maa.runs.close();
    if maa.runs.is_empty() {
        return;
    }
    if let Ok(states) = maa::get_all_states(maa) {
        for (id, state) in &states.instances {
            let Some(active) = &state.active_run else {
                continue;
            };
            if let Err(error) = maa::stop_task(maa, id, &active.id) {
                log::warn!("Stopping {id}: {error}");
            }
        }
    }
    if tokio::time::timeout(Duration::from_secs(8), maa.runs.wait())
        .await
        .is_err()
    {
        log::warn!("Timed out waiting for {} run workers", maa.runs.len());
    }
}

/// What a task found goes into the records when it has ended, whoever is watching. The host before this one may
/// have gone down before it came to that.
fn keep_scans(maa: &MaaState, events: &Arc<EventBus>) {
    let events = Arc::clone(events);
    let tell = move |taken: maapetit_account::Taken| {
        if taken.saved {
            events.emit(maa::CoreEvent::AccountRecordChanged);
        }
        taken.lost
    };
    tell(maapetit_account::keep_reports_left_over());
    maa.on_task_ended(move |session, stopped| tell(maapetit_account::keep_scan_report(session?, stopped)));
}

/// Run a host-owned clock and execution queue. Only the host reads launch arguments.
pub async fn unattended(
    config: Arc<AppConfigState>,
    maa: Arc<MaaState>,
    events: Arc<EventBus>,
    startup: Option<Box<str>>,
    on_startup_finished: impl Fn() + Send + 'static,
) {
    super::apply_capture_settings(&config);
    keep_scans(&maa, &events);
    #[cfg(windows)]
    {
        maa.watch_uid_mask(&config);
        // A change of the settings (from the desktop or the LAN WebUI) reaches the UID cover at
        // once, so it never polls the switch while off.
        let mut changes = events.subscribe();
        let cover = Arc::downgrade(&maa);
        tokio::spawn(async move {
            use tokio::sync::broadcast::error::RecvError;
            loop {
                match changes.recv().await {
                    Ok(maa::CoreEvent::ConfigChanged { .. }) | Err(RecvError::Lagged(_)) => {
                        let Some(cover) = cover.upgrade() else { break };
                        cover.wake_uid_mask();
                    }
                    Ok(_) => {}
                    Err(RecvError::Closed) => break,
                }
            }
        });
    }
    let runner = Runner {
        config: config.clone(),
        maa,
        events,
    };
    let fertilizer = super::fertilizer::run(config.clone(), runner.events.clone());
    let mut catches = runner.events.agent_events();
    let notifications = super::delivery::radiant(&config, &mut catches);
    let runner = Arc::new(runner);
    let startup = startup.map(|id| runner.dispatch(id, Trigger::Startup, None, None));
    // Admission is synchronous. Every claimed slot gets a tracked worker, even
    // when another run owns the controller and the outcome is Skipped.
    let clock = schedule::run(Arc::clone(&config), move |trigger| {
        let work = runner.dispatch(
            trigger.instance,
            Trigger::Schedule,
            Some(trigger.policy),
            trigger.deadline,
        );
        tokio::spawn(async move {
            if let Err(err) = work.await {
                log::error!("Scheduled execution failed: {err}");
            }
        });
    });
    let clock = async {
        tokio::select! {
            biased;
            () = clock => (),
            () = notifications => (),
            () = fertilizer => (),
        }
    };
    tokio::pin!(clock);
    if let Some(work) = startup {
        tokio::select! {
            () = &mut clock => return,
            result = work => {
                if let Err(err) = result {
                    log::error!("Startup execution failed: {err}");
                }
                on_startup_finished();
            }
        }
    }
    clock.await;
}

const PREPARATION_TIMEOUT: Duration = Duration::from_secs(1800);

/// Reserve the run before the desktop or browser starts discovery and preparation.
/// A dropped client cannot leave the host reserved indefinitely.
pub async fn begin_manual(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
) -> Result<String, String> {
    begin_manual_until(config, events, maa, id, |_| {
        tokio::time::sleep(PREPARATION_TIMEOUT)
    })
    .await
}

/// Only preparation depends on a client. After handoff the host owns the run.
pub async fn begin_manual_until<F: std::future::Future<Output = ()> + Send + 'static>(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
    expires: impl FnOnce(String) -> F + Send + 'static,
) -> Result<String, String> {
    begin_preparation(config, events, maa, id, Trigger::Manual, expires, || {}).await
}

/// The desktop supplies the overrides but the host retains startup history and exit semantics.
pub async fn begin_desktop_startup(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
    finished: impl FnOnce() + Send + 'static,
) -> Result<String, String> {
    begin_preparation(
        config,
        events,
        maa,
        id,
        Trigger::Startup,
        |_| tokio::time::sleep(PREPARATION_TIMEOUT),
        finished,
    )
    .await
}

async fn begin_preparation<F: std::future::Future<Output = ()> + Send + 'static>(
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    id: String,
    trigger: Trigger,
    expires: impl FnOnce(String) -> F + Send + 'static,
    finished: impl FnOnce() + Send + 'static,
) -> Result<String, String> {
    if id.trim().is_empty() {
        finished();
        return Err("缺少实例".into());
    }
    let runner = Runner {
        config: config.clone(),
        events,
        maa: maa.clone(),
    };
    let (ready, started) = tokio::sync::oneshot::channel();
    maa.runs.spawn(async move {
        let run = Run::new(&id, trigger);
        let active = run.active(None);
        let run_id = active.id.clone();
        let reservation = maa::Reservation::acquire(&runner.maa, &id, active, &runner.events)
            .map_err(|error| error.to_string())
            .and_then(|permit| Ok((permit.listen()?, permit)));
        let (mut rx, permit) = match reservation {
            Ok(pair) => pair,
            Err(error) => {
                let _ = ready.send(Err(error));
                finished();
                return;
            }
        };
        let stop = permit.signal().clone();
        let expire = || maa::request_stop(&runner.maa, &id, &run_id, maa::StopReason::Expired);
        let prepared = if ready.send(Ok(run_id.clone())).is_err() {
            let _ = expire();
            None
        } else {
            tokio::select! {
                biased;
                result = &mut rx => result.ok(),
                () = expires(run_id.clone()) => {
                    // A submission may have taken the sender since the last poll.
                    match expire() {
                        Ok(_) => rx.await.ok(),
                        Err(error) => {
                            log::error!("Cannot expire preparation for {id}: {error}");
                            None
                        }
                    }
                },
            }
        };
        let fishing = maapetit_account::track_fishing_run(run.id());
        let result = match prepared {
            Some(prepared) => {
                let continuation = prepared
                    .extra
                    .and_then(|extra| extra.downcast::<ContinuationPlan>().ok())
                    .map(|boxed| *boxed);
                maapetit_core::integrity::trigger_fast_recheck_async(
                    runner.events.clone(),
                    maa::is_update_installing(&runner.maa),
                );
                let result =
                    maa::TaskGroup::submit(permit, runner.events.clone(), prepared.request).await;
                let _ = prepared.reply.send(
                    result
                        .as_ref()
                        .map(|group| group.ids().to_vec())
                        .map_err(Clone::clone),
                );
                result
                    .map(|group| (group, continuation, None))
                    .map_err(|e| start_error(&id, &stop, e))
            }
            None => {
                drop(permit);
                Err(start_error(&id, &stop, "Preparation interrupted".into()))
            }
        };
        runner.report(&id, run, result, fishing).await;
        finished();
    });
    started.await.map_err(|_| "启动准备中断".to_string())?
}

/// The host owns completion even after logout.
pub async fn start_interactive(
    plan: RunPlan,
    config: &Arc<AppConfigState>,
    events: Arc<EventBus>,
    maa: &Arc<MaaState>,
    run_id: Option<String>,
) -> Result<Vec<i64>, String> {
    let run = match run_id {
        Some(run) => run,
        None => begin_manual(config, events, maa, plan.first.instance_id.clone()).await?,
    };
    let (reply, accepted) = tokio::sync::oneshot::channel();
    let extra = plan
        .continuation
        .map(|cont| Box::new(cont) as Box<dyn std::any::Any + Send>);
    maa.submit_prepared(
        &run,
        maa::Prepared {
            request: plan.first,
            reply,
            extra,
        },
    )?;
    accepted.await.map_err(|_| "启动任务中断".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resident_assist_is_silent_regardless_of_outcome() {
        assert!(!external_notifications("maapetit-exploration"));
        assert!(external_notifications("daily"));
        assert!(external_notifications("maapetit-exploration-copy"));
    }

    use serde_json::json;
    #[test]
    fn manual_tree_progress_ignores_queue_selection_but_requires_unique_identity() {
        let task = json!({"id":"a","taskName":"tree_chopping","enabled":false,
            "enabledByController":{"pc":true},"optionValues":{"TreeChopping_IntervalNotify":{"value":true}}});
        let mut data = json!({"settings":{"externalNotification":{"delivery":{"enable":true}}},
            "instances":[{"id":"i","controllerName":"pc","tasks":[task]}]});
        let read = |data: &serde_json::Value| {
            let mut view = Snapshot::default();
            view.value = Arc::new(data.clone());
            ProgressInterval::capture(&view, "i", "a").map(|v| v.period)
        };
        assert_eq!(read(&data), Some(Duration::from_secs(1800)));
        data["instances"][0]["tasks"][0]["enabledByController"]["pc"] = json!(false);
        assert_eq!(read(&data), Some(Duration::from_secs(1800)));
        data["instances"][0]["controllerName"] = json!("other");
        assert_eq!(read(&data), Some(Duration::from_secs(1800)));
        data["instances"][0]["tasks"] = json!([task, task]);
        assert_eq!(read(&data), None);
        data["instances"][0]["tasks"] = json!([]);
        assert_eq!(read(&data), None);
    }

    #[test]
    fn every_tree_route_uses_the_task_interval() {
        let mut task = json!({"taskName":"tree_chopping","enabled":true,"optionValues":{}});
        assert_eq!(maapetit_config::progress_interval(&task), None);
        task["optionValues"]["TreeChopping_IntervalNotify"] = json!({"value":true});
        for route in ["line", "low_angle_backward", "blind", "orchard_select"] {
            task["optionValues"]["TreeChopping_Route"] = json!({"value": route});
            assert_eq!(maapetit_config::progress_interval(&task), Some((ProgressKind::Tree, Duration::from_secs(1800))));
        }
        for bad in [
            json!("0"),
            json!("10000"),
            json!("1.5"),
            json!("+1"),
            json!("0001"),
            json!(null),
            json!(1),
        ] {
            task["optionValues"]["TreeChopping_IntervalMinutes"] =
                json!({"values":{"minutes":bad}});
            assert_eq!(maapetit_config::progress_interval(&task), None);
        }
        task["optionValues"]["TreeChopping_IntervalMinutes"] = json!({"values":{"minutes":"9999"}});
        assert_eq!(maapetit_config::progress_interval(&task), Some((ProgressKind::Tree, Duration::from_secs(599940))));
        task["enabled"] = json!(false);
        assert_eq!(maapetit_config::progress_interval(&task), Some((ProgressKind::Tree, Duration::from_secs(599940))));
        task["optionValues"]["TreeChopping_IntervalNotify"]["value"] = json!(false);
        assert_eq!(maapetit_config::progress_interval(&task), None);
    }

    #[tokio::test(start_paused = true)]
    async fn tree_clock_tracks_continuous_time_and_resets_on_edits() {
        let mut timer = None;
        let mut tick = |key: &str, version, minutes: u64| {
            ProgressTimer::tick(
                &mut timer,
                key,
                Some(3),
                ProgressInterval {
                    kind: ProgressKind::Tree,
                    period: Duration::from_secs(minutes * 60),
                    revision: version,
                },
            )?;
            Some(timer.as_ref()?.elapsed_minutes())
        };
        assert!(tick("a", 1, 30).is_none());
        tokio::time::advance(Duration::from_secs(1799)).await;
        assert!(tick("a", 1, 30).is_none());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(tick("a", 1, 30), Some(30));
        tokio::time::advance(Duration::from_secs(300)).await;
        assert!(tick("a", 1, 30).is_none());
        assert!(tick("a", 2, 1).is_none());
        tokio::time::advance(Duration::from_secs(60)).await;
        assert_eq!(tick("a", 2, 1), Some(1));
        tokio::time::advance(Duration::from_secs(60)).await;
        assert!(tick("a", 4, 1).is_none());
        tokio::time::advance(Duration::from_secs(60)).await;
        assert!(tick("b", 4, 1).is_none());
        tokio::time::advance(Duration::from_secs(600)).await;
        assert_eq!(tick("b", 4, 1), Some(10));
        assert!(tick("b", 4, 1).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn inland_progress_uses_its_own_deadline_and_never_bursts_after_sleep() {
        let coastal = ProgressInterval {
            kind: ProgressKind::Fishing(FishingScene::Coast),
            period: Duration::from_secs(60),
            revision: 0,
        };
        let inland = ProgressInterval {
            kind: ProgressKind::Fishing(FishingScene::Pond),
            ..coastal
        };
        let mut timer = None;
        assert!(ProgressTimer::tick(&mut timer, "a", Some(1), coastal).is_none());
        tokio::time::advance(coastal.period).await;
        assert!(ProgressTimer::tick(&mut timer, "b", Some(2), inland).is_none());
        tokio::time::advance(inland.period).await;
        assert!(ProgressTimer::tick(&mut timer, "b", Some(3), inland).is_none());
        tokio::time::advance(inland.period).await;
        let due = ProgressTimer::tick(&mut timer, "b", Some(3), inland).unwrap();
        assert_eq!(timer.as_ref().unwrap().interval, inland);
        tokio::time::advance(inland.period * 10).await;
        assert_eq!(
            ProgressTimer::tick(&mut timer, "b", Some(3), inland),
            Some(due)
        );
        assert!(ProgressTimer::tick(&mut timer, "b", Some(3), inland).is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn a_manual_stop_at_the_interval_boundary_invalidates_the_due_report() {
        let state = Arc::new(maa::MaaState::default());
        let events = maa::EventBus::new(8);
        let run = Run::new("test", Trigger::Manual);
        let permit = maa::Reservation::acquire(&state, "test", run.active(None), &events).unwrap();
        let stop = permit.signal().clone();
        let mut snapshot = Snapshot::default();
        snapshot.value = Arc::new(json!({
            "settings":{"externalNotification":{"delivery":{"enable":true}}},
            "instances":[{"id":"test","tasks":[{
                "id":"fish","taskName":"fishing_inland_lake",
                "optionValues":{"InlandLakeFishing_IntervalNotify":{"value":true}}
            }]}]
        }));
        let interval = ProgressInterval::capture(&snapshot, "test", "fish").unwrap();
        let current = interval.guard("test", "fish", move || !stop.requested());
        let mut timer = None;
        assert!(ProgressTimer::tick(&mut timer, "fish", Some(7), interval).is_none());
        tokio::time::advance(interval.period).await;
        assert!(ProgressTimer::tick(&mut timer, "fish", Some(7), interval).is_some());
        assert!(current(&snapshot));
        maa::stop_task(&state, "test", run.id()).unwrap();
        assert!(!current(&snapshot));
    }

    #[tokio::test(start_paused = true)]
    async fn fishing_restarts_after_edits_even_if_the_period_was_restored_between_polls() {
        for mode in FishingScene::ALL {
            let mut timer = None;
            let mut tick = |revision, seconds| {
                let interval = ProgressInterval {
                    kind: ProgressKind::Fishing(mode),
                    period: Duration::from_secs(seconds),
                    revision,
                };
                ProgressTimer::tick(&mut timer, "a", Some(7), interval)
            };
            assert!(tick(0, 60).is_none());
            tokio::time::advance(Duration::from_secs(60)).await;
            assert!(tick(2, 60).is_none());
            tokio::time::advance(Duration::from_secs(59)).await;
            assert!(tick(2, 60).is_none());
            tokio::time::advance(Duration::from_secs(1)).await;
            assert!(tick(2, 60).is_some());
            assert!(tick(3, 120).is_none());
            tokio::time::advance(Duration::from_secs(119)).await;
            assert!(tick(3, 120).is_none());
            tokio::time::advance(Duration::from_secs(1)).await;
            assert!(tick(3, 120).is_some());
        }
    }

    #[tokio::test(start_paused = true)]
    async fn bazaar_progress_runs_once_before_minute_35_and_restarts_with_the_native_task() {
        let interval = ProgressInterval {
            kind: ProgressKind::Fishing(FishingScene::Bazaar),
            period: Duration::from_secs(30 * 60),
            revision: 0,
        };
        let mut timer = None;
        let mut tick = |id| ProgressTimer::tick(&mut timer, "bazaar", Some(id), interval);
        assert!(tick(7).is_none());
        tokio::time::advance(Duration::from_secs(29 * 60)).await;
        assert!(tick(7).is_none());
        tokio::time::advance(Duration::from_secs(60)).await;
        assert!(tick(7).is_some());
        tokio::time::advance(Duration::from_secs(5 * 60)).await;
        assert!(tick(7).is_none());
        assert!(tick(8).is_none());
        tokio::time::advance(interval.period).await;
        assert!(tick(8).is_some());
    }

    #[tokio::test]
    async fn desktop_startup_holds_one_reservation_and_finishes_after_history() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = Arc::new(AppConfigState::open(&dir, &dir));
        let state = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(8));
        let (send, mut done) = tokio::sync::oneshot::channel();
        let history = dir.clone();
        let run = begin_desktop_startup(&config, events.clone(), &state, "i".into(), move || {
            let _ = send.send(crate::history::records(&history).unwrap());
        })
        .await
        .unwrap();
        // The competing launch must finish even though it never acquired a reservation.
        let (rejected, rejected_done) = tokio::sync::oneshot::channel();
        assert!(
            begin_desktop_startup(&config, events.clone(), &state, "i".into(), move || {
                let _ = rejected.send(());
            })
            .await
            .is_err()
        );
        tokio::time::timeout(Duration::from_secs(5), rejected_done)
            .await
            .unwrap()
            .unwrap();
        assert!(begin_manual(&config, events, &state, "i".into())
            .await
            .is_err());
        assert!(matches!(
            done.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ));
        maa::request_stop(&state, "i", &run, maa::StopReason::PreparationCancelled).unwrap();
        let records = tokio::time::timeout(Duration::from_secs(5), done)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].run.id(), run);
        assert!(matches!(records[0].run.trigger, Trigger::Startup));
        assert_eq!(records[0].outcome, Outcome::Stopped);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn preparation_history_distinguishes_cancellation_from_failure() {
        use maa::StopReason::*;
        for (reason, expected) in [
            (User, Outcome::Stopped),
            (PreparationCancelled, Outcome::Stopped),
            (PreparationFailed, Outcome::Rejected),
            (Expired, Outcome::Rejected),
        ] {
            let dir =
                std::env::temp_dir().join(format!("maapetit-manual-{}", uuid::Uuid::new_v4()));
            let config = Arc::new(AppConfigState::open(&dir, &dir));
            let state = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(8));
            let run =
                begin_manual_until(&config, events, &state, "i".into(), move |_| async move {
                    if reason != Expired {
                        std::future::pending::<()>().await;
                    }
                })
                .await
                .unwrap();
            if reason != Expired {
                assert_eq!(
                    maa::request_stop(&state, "i", &run, reason).unwrap(),
                    maa::StopOutcome::Requested
                );
            }
            state.runs.close();
            tokio::time::timeout(Duration::from_secs(5), state.runs.wait())
                .await
                .unwrap();
            let records = crate::history::records(&dir).unwrap();
            assert_eq!(records.len(), 1);
            assert_eq!(records[0].outcome, expected);
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test]
    async fn switching_to_reminder_during_preparation_stays_silent() {
        use maa::StopReason::{ExplorationRestart, User};
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = Arc::new(AppConfigState::open(&dir, &dir));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let router = axum::Router::new().route("/", axum::routing::post(|| async { "ok" }));
        let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
        config
            .commit(
                0,
                json!({
                    "version":"1.0", "instances":[],
                    "settings":{"externalNotification":{
                        "delivery":{"enable":true, "sendWhenStopped":true},
                        "configs":[{"id":"local","type":"customWebhook","url":url,"body":"{}"}],
                    }}
                }),
            )
            .unwrap();
        crate::automatic_targets::approve_local_receivers(&config);
        let state = Arc::new(MaaState::default());
        let id = "maapetit-exploration";
        for reason in [ExplorationRestart, User] {
            let events = Arc::new(EventBus::new(8));
            let run = begin_manual(&config, events, &state, id.into())
                .await
                .unwrap();
            assert_eq!(
                maa::request_stop(&state, id, &run, reason).unwrap(),
                maa::StopOutcome::Requested
            );
            tokio::time::timeout(Duration::from_secs(5), async {
                while !state.runs.is_empty() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let history =
                serde_json::to_value(crate::notification_delivery_history(&config)).unwrap();
            assert_eq!(history["automatic"].as_array().unwrap().len(), 0);
        }
        server.abort();
        drop(config);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn every_claim_in_a_large_minute_reaches_admission() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let config = Arc::new(AppConfigState::open(&dir, &dir));
        // This is an admission test. Every local minute must be eligible.
        let times: Vec<_> = (0..1440)
            .map(|minute| format!("{:02}:{:02}", minute / 60, minute % 60))
            .collect();
        let policy = json!({"enabled":true,"name":"batch",
            "weekdays":[0,1,2,3,4,5,6],"times":times});
        let instances: Vec<_> = (0..65)
            .map(|id| json!({"id":id.to_string(),"schedulePolicies":[policy]}))
            .collect();
        config
            .commit(
                0,
                json!({"version":"1.0","settings":{},"instances":instances}),
            )
            .unwrap();
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(8));
        let active = Run::new("manual", Trigger::Manual).active(None);
        let permit = maa::Reservation::acquire(&maa, "manual", active, &events).unwrap();
        let clock = unattended(config, Arc::clone(&maa), events, None, || {});
        tokio::pin!(clock);
        // Poll the first minute once, without racing the next wall-clock tick.
        tokio::select! {
            biased;
            () = &mut clock => panic!("clock stopped"),
            () = std::future::ready(()) => {}
        }
        maa.runs.close();
        maa.runs.wait().await;
        drop(permit);
        let records = crate::history::records(&dir).unwrap();
        assert_eq!(records.len(), 65);
        assert!(records.iter().all(|r| r.outcome == Outcome::Skipped));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn overdue_schedule_stops_during_preparation_and_skips_a_busy_successor() {
        let dir = tempfile::tempdir().unwrap();
        let runner = Arc::new(Runner {
            maa: Arc::default(),
            events: Arc::new(EventBus::new(8)),
            config: Arc::new(AppConfigState::open(dir.path(), dir.path())),
        });
        let past = chrono::Local::now().naive_local() - chrono::TimeDelta::minutes(1);
        let dispatch = || {
            runner.dispatch(
                "a".into(),
                Trigger::Schedule,
                Some("night".into()),
                Some(past),
            )
        };
        dispatch().await.unwrap();
        assert_eq!(
            crate::history::records(dir.path()).unwrap()[0].outcome,
            Outcome::Stopped
        );

        let manual = Run::new("a", Trigger::Manual).active(None);
        let permit = maa::Reservation::acquire(&runner.maa, "a", manual, &runner.events).unwrap();
        dispatch().await.unwrap();
        assert!(!permit.signal().requested());
        assert_eq!(
            crate::history::records(dir.path()).unwrap()[0].outcome,
            Outcome::Skipped
        );
    }

    #[tokio::test]
    async fn scheduled_work_skips_manual_runs_and_updates_but_reports_plan_errors() {
        let dir = std::env::temp_dir().join(format!("maapetit-admission-{}", uuid::Uuid::new_v4()));
        let runner = Arc::new(Runner {
            maa: Arc::default(),
            events: Arc::new(EventBus::new(8)),
            config: Arc::new(AppConfigState::open(&dir, &dir)),
        });
        runner.config.commit(runner.config.snapshot().revision, serde_json::json!({
            "version":"1.0", "instances":[], "settings":{"externalNotification":{
                "delivery":{"enable":true,"sendWhenError":true},
                "configs":[42,"bad",[],null]
            }}
        })).unwrap();
        let active = Run::new("manual", Trigger::Manual).active(None);
        let permit =
            maa::Reservation::acquire(&runner.maa, "manual", active, &runner.events).unwrap();
        for id in ["manual", "other"] {
            runner
                .dispatch(id.into(), Trigger::Schedule, None, None)
                .await
                .unwrap();
        }
        drop(permit);
        assert!(maa::try_begin_update_install(&runner.maa).unwrap());
        runner
            .dispatch("other".into(), Trigger::Startup, None, None)
            .await
            .unwrap();
        maa::end_update_install(&runner.maa).unwrap();
        runner
            .dispatch("missing".into(), Trigger::Schedule, None, None)
            .await
            .unwrap();
        let outcomes: Vec<_> = crate::history::records(&dir)
            .unwrap()
            .into_iter()
            .map(|r| r.outcome)
            .collect();
        assert_eq!(
            outcomes,
            [
                Outcome::Rejected,
                Outcome::Skipped,
                Outcome::Skipped,
                Outcome::Skipped
            ]
        );
        assert!(maa::try_begin_update_install(&runner.maa).unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }

    struct FakeGroup {
        permit: maa::Reservation,
        tasks: Vec<maa::TaskConfig>,
        is_cleanup: bool,
    }

    #[derive(Clone)]
    enum FakeStep {
        /// Complete all tasks in the segment naturally with `Succeeded`.
        CompleteAll,
        /// Complete the segment without interruption using explicit per-task statuses.
        FinishWith(Vec<maa::TaskStatus>),
        /// Wait until `stop.requested()` fires, then stop the running task (`index`) and
        /// leave any subsequent tasks in this segment as `Pending`.
        WaitForStop {
            active_index: usize,
            active_status: maa::TaskStatus,
            on_running: Option<fn(&MaaState, &str, &str)>,
        },
        /// Run an action while checking `stop.requested()` after triggering a hook
        /// (e.g., firing a deadline or manual stop mid-execution).
        RunWithHook {
            hook: fn(&MaaState, &str, &str),
        },
        /// Simulate a hung native segment that ignores normal completion until a hard stop
        /// arrives (e.g. cleanup timeout escalation), then drains for `drain_delay`.
        HangUntilHardStop {
            drain_delay: Duration,
            on_start: Option<fn(&MaaState, &str, &str)>,
        },
    }

    struct FakeDriver {
        id: String,
        run_id: String,
        maa: Arc<MaaState>,
        events: Arc<EventBus>,
        steps: VecDeque<FakeStep>,
        session_ready: bool,
        session_unavailable_reason: &'static str,
        cleanup_timeout: Duration,
        submit_delay: Option<Duration>,
        submit_hang_until_stop: bool,
        next_task_id: i64,
        submitted_segments: Vec<(Vec<String>, bool)>,
        reconnect_calls: usize,
        on_submit_next: Option<fn(&MaaState, &str, &str)>,
        after_submit_err: Option<fn(&MaaState, &str, &str)>,
        hard_stop_observed_at: Option<tokio::time::Instant>,
    }

    impl FakeDriver {
        fn new(
            id: &str,
            run_id: &str,
            maa: Arc<MaaState>,
            events: Arc<EventBus>,
            steps: Vec<FakeStep>,
        ) -> Self {
            Self {
                id: id.into(),
                run_id: run_id.into(),
                maa,
                events,
                steps: VecDeque::from(steps),
                session_ready: true,
                session_unavailable_reason: "controller disconnected",
                cleanup_timeout: CLEANUP_TOTAL_TIMEOUT,
                submit_delay: None,
                submit_hang_until_stop: false,
                next_task_id: 100,
                submitted_segments: Vec::new(),
                reconnect_calls: 0,
                on_submit_next: None,
                after_submit_err: None,
                hard_stop_observed_at: None,
            }
        }
    }

    impl SegmentDriver for FakeDriver {
        type Group = FakeGroup;

        fn instance_id(&self) -> &str {
            &self.id
        }

        fn run_id(&self) -> &str {
            &self.run_id
        }

        fn maa(&self) -> &Arc<MaaState> {
            &self.maa
        }

        fn events(&self) -> &Arc<EventBus> {
            &self.events
        }

        fn is_cleanup_group(&self, group: &FakeGroup) -> bool {
            group.is_cleanup
        }

        fn cleanup_timeout(&self) -> Duration {
            self.cleanup_timeout
        }

        async fn run_segment(
            &mut self,
            group: FakeGroup,
        ) -> (maa::Reservation, SegmentSnapshot) {
            let entries: Vec<String> = group.tasks.iter().map(|t| t.entry.clone()).collect();
            self.submitted_segments.push((entries, group.is_cleanup));
            let step = self
                .steps
                .pop_front()
                .unwrap_or(FakeStep::CompleteAll);
            let mut ids = Vec::with_capacity(group.tasks.len());
            for _ in &group.tasks {
                self.next_task_id += 1;
                ids.push(self.next_task_id);
            }
            let expected = group.tasks.len();

            // Verify idle window release is blocked throughout active segment execution.
            assert_eq!(
                maa::release_controller(&self.maa, &self.id).unwrap(),
                maa::ReleaseControllerOutcome::Busy
            );
            assert!(maa::get_instance_state(&self.maa, &self.id).unwrap().is_running);

            let (statuses, interrupted) = match step {
                FakeStep::CompleteAll => (
                    vec![maa::TaskStatus::Succeeded; expected].into_boxed_slice(),
                    false,
                ),
                FakeStep::FinishWith(explicit) => {
                    assert_eq!(explicit.len(), expected);
                    (explicit.into_boxed_slice(), false)
                }
                FakeStep::WaitForStop {
                    active_index,
                    active_status,
                    on_running,
                } => {
                    if let Some(hook) = on_running {
                        hook(&self.maa, &self.id, &self.run_id);
                    }
                    tokio::time::timeout(Duration::from_secs(5), async {
                        while !group.permit.signal().requested() {
                            tokio::task::yield_now().await;
                        }
                    })
                    .await
                    .expect("expected stop signal during segment");
                    let mut statuses = Vec::with_capacity(expected);
                    for idx in 0..expected {
                        if idx < active_index {
                            statuses.push(maa::TaskStatus::Succeeded);
                        } else if idx == active_index {
                            statuses.push(active_status.clone());
                        } else {
                            statuses.push(maa::TaskStatus::Pending);
                        }
                    }
                    (statuses.into_boxed_slice(), true)
                }
                FakeStep::RunWithHook { hook } => {
                    hook(&self.maa, &self.id, &self.run_id);
                    let interrupted = group.permit.signal().requested();
                    let status = if interrupted {
                        maa::TaskStatus::Failed
                    } else {
                        maa::TaskStatus::Succeeded
                    };
                    (vec![status; expected].into_boxed_slice(), interrupted)
                }
                FakeStep::HangUntilHardStop {
                    drain_delay,
                    on_start,
                } => {
                    if let Some(hook) = on_start {
                        hook(&self.maa, &self.id, &self.run_id);
                    }
                    while !group.permit.signal().hard_stopped() {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    self.hard_stop_observed_at = Some(tokio::time::Instant::now());
                    if !drain_delay.is_zero() {
                        tokio::time::sleep(drain_delay).await;
                    }
                    (
                        vec![maa::TaskStatus::Failed; expected].into_boxed_slice(),
                        true,
                    )
                }
            };

            // Mirror `handle_task_callback` for tests that seed per-task `task_run_state`.
            for (task, status) in group.tasks.iter().zip(statuses.iter()) {
                if let Some(sel_id) = task.selected_task_id.as_deref() {
                    let already_seeded = maa::get_instance_state(&self.maa, &self.id)
                        .ok()
                        .is_some_and(|s| s.task_run_state.statuses.contains_key(sel_id));
                    if already_seeded {
                        match status {
                            maa::TaskStatus::Succeeded => {
                                group.permit.set_task_status(sel_id, "succeeded", &self.events);
                            }
                            maa::TaskStatus::Failed => {
                                group.permit.set_task_status(sel_id, "failed", &self.events);
                            }
                            maa::TaskStatus::Pending | maa::TaskStatus::Running => {}
                        }
                    }
                }
            }

            let start_game_failed = group
                .tasks
                .iter()
                .zip(statuses.iter())
                .any(|(task, status)| {
                    task.entry == crate::options::START_GAME_ENTRY
                        && !matches!(status, maa::TaskStatus::Succeeded)
                });
            let aborted_early = statuses
                .iter()
                .any(|status| matches!(status, maa::TaskStatus::Pending));
            let exit_requested = group.permit.signal().reason() == Some(maa::StopReason::Exit);
            (
                group.permit,
                SegmentSnapshot {
                    ids,
                    statuses,
                    submitted: maa::SubmittedJobs::default(),
                    expected,
                    fishing_tasks: Some(Vec::new()),
                    start_game_failed,
                    aborted_early,
                    interrupted,
                    exit_requested,
                },
            )
        }

        fn session_unavailable_reason(&self, _permit: &maa::Reservation) -> Option<&'static str> {
            if self.session_ready {
                None
            } else {
                Some(self.session_unavailable_reason)
            }
        }

        async fn prepare_continuation(
            &mut self,
            permit: &maa::Reservation,
            _reconnect: &crate::prepare::ReconnectContext,
            _launch: &crate::options::LaunchSpec,
        ) -> Result<(), String> {
            self.reconnect_calls += 1;
            permit.begin_next_segment()
        }

        async fn submit_next(
            &mut self,
            permit: maa::Reservation,
            request: maa::TaskStart,
        ) -> Result<FakeGroup, (maa::Reservation, maa::SubmissionError)> {
            if let Some(hook) = self.on_submit_next.take() {
                hook(&self.maa, &self.id, &self.run_id);
            }
            if self.submit_hang_until_stop {
                while permit.check().is_ok() {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                self.hard_stop_observed_at = Some(tokio::time::Instant::now());
            } else if let Some(delay) = self.submit_delay.take() {
                let target = tokio::time::Instant::now() + delay;
                while tokio::time::Instant::now() < target && permit.check().is_ok() {
                    let rem = target.saturating_duration_since(tokio::time::Instant::now());
                    tokio::time::sleep(rem.min(Duration::from_millis(50))).await;
                }
            }
            if permit.check().is_err() {
                // Mirror TaskGroup::submit_inner: delegate finalization to execute_segments
                // whenever `has_trailing_cleanup` is true.
                if !request.has_trailing_cleanup {
                    permit.finalize_incomplete(None, true, &self.events);
                }
                if let Some(after) = self.after_submit_err.take() {
                    after(&self.maa, &self.id, &self.run_id);
                }
                return Err((permit, maa::SubmissionError::CancelledBeforePost));
            }
            Ok(FakeGroup {
                permit,
                tasks: request.tasks,
                is_cleanup: request.is_cleanup_segment,
            })
        }
    }

    fn test_task(id: &str, name: &str, entry: &str) -> maa::TaskConfig {
        maa::TaskConfig {
            entry: entry.into(),
            pipeline_override: "[]".into(),
            selected_task_id: Some(id.into()),
            task_name: Some(name.into()),
            options: None,
        }
    }

    fn test_template(instance_id: &str) -> crate::SegmentTemplate {
        crate::SegmentTemplate {
            instance_id: instance_id.into(),
            agent_configs: None,
            cwd: String::new(),
            tcp_compat_mode: false,
            pi_envs: None,
        }
    }

    #[tokio::test]
    async fn scheduled_deadline_during_body_stops_body_and_runs_trailing_close_game() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();

        let body = vec![
            test_task("t1", "start_game", "MaaPetit_StartGame"),
            test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
        ];
        let cleanup = vec![test_task("t3", "close_game", "MaaPetit_CloseGame")];
        let plan = Some(ContinuationPlan {
            continuations: Vec::new(),
            reconnect: None,
            trailing_cleanup: cleanup,
            template: test_template("inst"),
        });
        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![
                FakeStep::WaitForStop {
                    active_index: 1,
                    active_status: maa::TaskStatus::Succeeded,
                    on_running: None,
                },
                FakeStep::CompleteAll,
            ],
        );

        let past = chrono::Local::now().naive_local() - chrono::TimeDelta::minutes(1);
        let mut out = None;
        schedule::deadline::watch(&maa, "inst", &run_id, past, async {
            out = Some(
                execute_segments(
                    &mut driver,
                    FakeGroup {
                        permit,
                        tasks: body,
                        is_cleanup: false,
                    },
                    plan,
                )
                .await,
            );
        })
        .await;

        let (evidence, active_permit) = out.unwrap();
        assert_eq!(driver.submitted_segments.len(), 2);
        assert_eq!(
            driver.submitted_segments[0],
            (
                vec![
                    "MaaPetit_StartGame".to_string(),
                    "MaaPetit_CoastalFishing".to_string()
                ],
                false
            )
        );
        assert_eq!(
            driver.submitted_segments[1],
            (vec!["MaaPetit_CloseGame".to_string()], true)
        );
        assert!(evidence.stopped);
        assert_eq!(evidence.expected, 3);
        assert_eq!(evidence.tasks.len(), 3);
        assert!(matches!(evidence.tasks[2].1, maa::TaskStatus::Succeeded));

        let record = run.finish(Ok(&evidence));
        assert_eq!(record.outcome, Outcome::Stopped);
        let summary = Summary::final_run(&record, Some(&evidence.submitted));
        let (title, body) = summary.render_plain_zh().unwrap();
        assert!(title.contains("已停止"), "{title}");
        assert!(body.contains("#3"), "{body}");
        assert!(!body.contains("失败"), "{body}");
        drop(active_permit);
        assert!(!maa::get_instance_state(&maa, "inst").unwrap().is_running);
    }

    #[tokio::test]
    async fn scheduled_deadline_skips_middle_tasks_and_continuations_then_runs_trailing_close_game()
    {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();

        // [StartGame, TaskA, TaskB] in seg 0 + [StartGame_2, TaskC] continuation + [CloseGame] cleanup.
        let body = vec![
            test_task("t1", "start_game", "MaaPetit_StartGame"),
            test_task("t2", "claim_mail", "MaaPetit_ClaimMail"),
            test_task("t3", "fishing_coastal", "MaaPetit_CoastalFishing"),
        ];
        let cont = crate::Continuation {
            launch: crate::options::LaunchSpec {
                path: String::new(),
                timeout: 120,
                selected_task_id: Some("t4".into()),
            },
            tasks: vec![
                test_task("t4", "start_game", "MaaPetit_StartGame"),
                test_task("t5", "tree_chopping", "MaaPetit_TreeChopping"),
            ],
        };
        let cleanup = vec![test_task("t6", "close_game", "MaaPetit_CloseGame")];
        let plan = Some(ContinuationPlan {
            continuations: vec![cont],
            reconnect: None,
            trailing_cleanup: cleanup,
            template: test_template("inst"),
        });

        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![
                // Deadline fires during TaskA (index 1); TaskB (index 2) remains Pending.
                FakeStep::WaitForStop {
                    active_index: 1,
                    active_status: maa::TaskStatus::Failed,
                    on_running: None,
                },
                FakeStep::CompleteAll,
            ],
        );

        let past = chrono::Local::now().naive_local() - chrono::TimeDelta::minutes(1);
        let mut out = None;
        schedule::deadline::watch(&maa, "inst", &run_id, past, async {
            out = Some(
                execute_segments(
                    &mut driver,
                    FakeGroup {
                        permit,
                        tasks: body,
                        is_cleanup: false,
                    },
                    plan,
                )
                .await,
            );
        })
        .await;

        let (evidence, _permit) = out.unwrap();
        assert_eq!(driver.reconnect_calls, 0, "must skip continuation relaunch");
        assert_eq!(driver.submitted_segments.len(), 2);
        assert_eq!(
            driver.submitted_segments[1],
            (vec!["MaaPetit_CloseGame".to_string()], true)
        );
        assert_eq!(evidence.expected, 6);
        assert_eq!(evidence.tasks.len(), 4);
        assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Succeeded));
        assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Failed));
        assert!(matches!(evidence.tasks[2].1, maa::TaskStatus::Pending));
        assert!(matches!(evidence.tasks[3].1, maa::TaskStatus::Succeeded));
        let record = run.finish(Ok(&evidence));
        assert_eq!(record.outcome, Outcome::Stopped);
    }

    #[tokio::test]
    async fn scheduled_deadline_during_running_close_game_does_not_abort_close_game() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();

        let body = vec![
            test_task("t1", "start_game", "MaaPetit_StartGame"),
            test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
        ];
        let cleanup = vec![test_task("t3", "close_game", "MaaPetit_CloseGame")];
        let plan = Some(ContinuationPlan {
            continuations: Vec::new(),
            reconnect: None,
            trailing_cleanup: cleanup,
            template: test_template("inst"),
        });

        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![
                FakeStep::CompleteAll,
                FakeStep::RunWithHook {
                    hook: |state, id, run_id| {
                        assert_eq!(
                            maa::stop_scheduled_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::NoLongerActive
                        );
                    },
                },
            ],
        );

        let (evidence, _permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: body,
                is_cleanup: false,
            },
            plan,
        )
        .await;

        assert_eq!(driver.submitted_segments.len(), 2);
        assert!(!evidence.stopped);
        assert_eq!(evidence.expected, 3);
        assert!(evidence
            .tasks
            .iter()
            .all(|(_, status)| matches!(status, maa::TaskStatus::Succeeded)));
        let record = run.finish(Ok(&evidence));
        assert_eq!(record.outcome, Outcome::Completed);
    }

    #[tokio::test]
    async fn manual_user_stop_skips_and_aborts_trailing_close_game() {
        // Case A: manual stop during body skips close_game entirely.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let body = vec![
                test_task("t1", "start_game", "MaaPetit_StartGame"),
                test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
            ];
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::WaitForStop {
                    active_index: 1,
                    active_status: maa::TaskStatus::Failed,
                    on_running: Some(|state, id, run_id| {
                        assert_eq!(
                            maa::stop_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::Requested
                        );
                    }),
                }],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: body,
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 1);
            assert!(evidence.stopped);
            assert_eq!(evidence.expected, 3);
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        }

        // Case B: manual stop during trailing close_game after scheduled deadline aborts close_game.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let body = vec![
                test_task("t1", "start_game", "MaaPetit_StartGame"),
                test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
            ];
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![
                    FakeStep::WaitForStop {
                        active_index: 1,
                        active_status: maa::TaskStatus::Succeeded,
                        on_running: Some(|state, id, run_id| {
                            assert_eq!(
                                maa::stop_scheduled_task(state, id, run_id).unwrap(),
                                maa::StopOutcome::Requested
                            );
                        }),
                    },
                    FakeStep::RunWithHook {
                        hook: |state, id, run_id| {
                            assert_eq!(
                                maa::stop_task(state, id, run_id).unwrap(),
                                maa::StopOutcome::Requested
                            );
                        },
                    },
                ],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: body,
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 2);
            assert!(evidence.stopped);
            assert!(matches!(evidence.tasks[2].1, maa::TaskStatus::Failed));
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        }

        // Case C: manual stop arrives while body is draining after scheduled deadline -> skips close_game.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let body = vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")];
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::WaitForStop {
                    active_index: 0,
                    active_status: maa::TaskStatus::Succeeded,
                    on_running: Some(|state, id, run_id| {
                        assert_eq!(
                            maa::stop_scheduled_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::Requested
                        );
                        assert_eq!(
                            maa::stop_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::Requested
                        );
                    }),
                }],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: body,
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 1);
            assert!(evidence.stopped);
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        }
    }

    #[tokio::test]
    async fn scheduled_deadline_without_trailing_close_game_stops_and_drains() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();
        let body = vec![
            test_task("t1", "start_game", "MaaPetit_StartGame"),
            test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
        ];
        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![FakeStep::WaitForStop {
                active_index: 1,
                active_status: maa::TaskStatus::Succeeded,
                on_running: None,
            }],
        );
        let past = chrono::Local::now().naive_local() - chrono::TimeDelta::minutes(1);
        let mut out = None;
        schedule::deadline::watch(&maa, "inst", &run_id, past, async {
            out = Some(
                execute_segments(
                    &mut driver,
                    FakeGroup {
                        permit,
                        tasks: body,
                        is_cleanup: false,
                    },
                    None,
                )
                .await,
            );
        })
        .await;
        let (evidence, _permit) = out.unwrap();
        assert_eq!(driver.submitted_segments.len(), 1);
        assert!(evidence.stopped);
        assert_eq!(evidence.expected, 2);
        assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
    }

    #[tokio::test]
    async fn close_game_only_queue_finishes_on_deadline_but_stops_on_manual_cancel() {
        // Deadline while close_game is already executing does not abort it.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            permit
                .begin_cleanup_segment(&[Some("t1")], &events)
                .unwrap();
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::RunWithHook {
                    hook: |state, id, run_id| {
                        assert_eq!(
                            maa::stop_scheduled_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::NoLongerActive
                        );
                    },
                }],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
                    is_cleanup: true,
                },
                None,
            )
            .await;
            assert!(!evidence.stopped);
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Completed);
        }

        // Manual stop while close_game is executing aborts it immediately.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            permit
                .begin_cleanup_segment(&[Some("t1")], &events)
                .unwrap();
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::RunWithHook {
                    hook: |state, id, run_id| {
                        assert_eq!(
                            maa::stop_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::Requested
                        );
                    },
                }],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
                    is_cleanup: true,
                },
                None,
            )
            .await;
            assert!(evidence.stopped);
            assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Failed));
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        }
    }

    #[tokio::test]
    async fn scheduled_deadline_skips_trailing_close_game_when_session_is_disconnected() {
        // Case A: Body stops cleanly on scheduled deadline, then controller disconnects before
        // trailing close_game is submitted -> close_game stays "idle" (NOT "failed") and report
        // does not list any failed task.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let mut rx = events.subscribe();
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            permit.set_trailing_cleanup(true);
            permit.set_task_status("t1", "running", &events);
            permit.set_task_status("t2", "pending", &events);
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::WaitForStop {
                    active_index: 0,
                    active_status: maa::TaskStatus::Succeeded,
                    on_running: Some(|state, id, run_id| {
                        maa::stop_scheduled_task(state, id, run_id).unwrap();
                    }),
                }],
            );
            driver.session_ready = false;
            driver.session_unavailable_reason = "controller disconnected";
            while rx.try_recv().is_ok() {}

            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
                    is_cleanup: false,
                },
                plan,
            )
            .await;

            assert_eq!(driver.submitted_segments.len(), 1);
            assert!(evidence.stopped);
            assert_eq!(evidence.expected, 2);
            assert_eq!(evidence.tasks.len(), 1);
            assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Succeeded));

            let snap = maa::get_instance_state(&maa, "inst").unwrap();
            assert_eq!(
                snap.task_run_state.statuses.get("t1").map(String::as_str),
                Some("succeeded")
            );
            assert_eq!(
                snap.task_run_state.statuses.get("t2").map(String::as_str),
                Some("idle"),
                "skipped unsubmitted close_game must stay idle, not failed"
            );
            assert_eq!(
                snap.task_run_state.overall_status.as_deref(),
                Some("Succeeded")
            );

            let mut kinds = Vec::new();
            while let Ok(evt) = rx.try_recv() {
                if let maa::CoreEvent::StateChanged { kind, .. } = evt {
                    kinds.push(kind);
                }
            }
            assert!(kinds.contains(&"tasks-completed".to_string()));

            let record = run.finish(Ok(&evidence));
            assert_eq!(record.outcome, Outcome::Stopped);
            let (_, body) = Summary::final_run(&record, Some(&evidence.submitted))
                .render_plain_zh()
                .unwrap();
            assert!(!body.contains("失败"), "{body}");
        }

        // Case B: Body task fails on deadline interruption, middle task is skipped, and resource
        // is unavailable -> interrupted body is "failed", middle & close_game are both "idle"
        // (distinct from an executed close_game failure).
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            permit.set_trailing_cleanup(true);
            permit.set_task_status("t1", "running", &events);
            permit.set_task_status("t2", "pending", &events);
            permit.set_task_status("t3", "pending", &events);
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::WaitForStop {
                    active_index: 0,
                    active_status: maa::TaskStatus::Failed,
                    on_running: Some(|state, id, run_id| {
                        maa::stop_scheduled_task(state, id, run_id).unwrap();
                    }),
                }],
            );
            driver.session_ready = false;
            driver.session_unavailable_reason = "resource not loaded";

            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![
                        test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing"),
                        test_task("t2", "claim_mail", "MaaPetit_ClaimMail"),
                    ],
                    is_cleanup: false,
                },
                plan,
            )
            .await;

            let snap = maa::get_instance_state(&maa, "inst").unwrap();
            assert_eq!(
                snap.task_run_state.statuses.get("t1").map(String::as_str),
                Some("failed")
            );
            assert_eq!(
                snap.task_run_state.statuses.get("t2").map(String::as_str),
                Some("idle")
            );
            assert_eq!(
                snap.task_run_state.statuses.get("t3").map(String::as_str),
                Some("idle"),
                "unsubmitted close_game must stay idle even when an earlier body task failed"
            );
            assert_eq!(snap.task_run_state.overall_status.as_deref(), Some("Failed"));
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        }
    }

    #[tokio::test]
    async fn manual_stop_racing_after_deadline_continuation_submit_still_finalizes_without_close_game()
    {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let mut rx = events.subscribe();
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();

        let body = vec![test_task("t1", "claim_mail", "MaaPetit_ClaimMail")];
        let cont = crate::Continuation {
            launch: crate::options::LaunchSpec {
                path: String::new(),
                timeout: 120,
                selected_task_id: Some("t2".into()),
            },
            tasks: vec![
                test_task("t2", "start_game", "MaaPetit_StartGame"),
                test_task("t3", "fishing_coastal", "MaaPetit_CoastalFishing"),
            ],
        };
        let plan = Some(ContinuationPlan {
            continuations: vec![cont],
            reconnect: Some(crate::prepare::ReconnectContext::dummy()),
            trailing_cleanup: vec![test_task("t4", "close_game", "MaaPetit_CloseGame")],
            template: test_template("inst"),
        });

        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![FakeStep::CompleteAll],
        );
        // Simulate TOCTOU: deadline fails continuation submit (so submit_inner skips finalize),
        // then manual stop arrives BEFORE execute_segments reads permit.signal().
        driver.on_submit_next = Some(|state, id, run_id| {
            assert_eq!(
                maa::stop_scheduled_task(state, id, run_id).unwrap(),
                maa::StopOutcome::Requested
            );
        });
        driver.after_submit_err = Some(|state, id, run_id| {
            assert_eq!(
                maa::stop_task(state, id, run_id).unwrap(),
                maa::StopOutcome::Requested
            );
        });

        while rx.try_recv().is_ok() {}
        let (evidence, _permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: body,
                is_cleanup: false,
            },
            plan,
        )
        .await;

        // Manual stop must prevent trailing close_game AND finalize_incomplete must still emit tasks-completed.
        assert_eq!(driver.reconnect_calls, 1);
        assert_eq!(driver.submitted_segments.len(), 1);
        assert!(evidence.stopped);
        assert_eq!(evidence.expected, 4);
        assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        let snap = maa::get_instance_state(&maa, "inst").unwrap();
        assert_eq!(snap.task_run_state.overall_status.as_deref(), Some("Failed"));
        let mut kinds = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if let maa::CoreEvent::StateChanged { kind, .. } = evt {
                kinds.push(kind);
            }
        }
        assert!(kinds.contains(&"tasks-completed".to_string()));
    }

    #[tokio::test]
    async fn start_game_failure_before_deadline_still_runs_trailing_close_game_while_skipping_mid_continuations()
    {
        // Case 1: Single-segment [StartGame, CloseGame] where StartGame fails naturally before deadline
        // with a connected game window -> trailing CloseGame still runs to close the launched window.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![
                    FakeStep::FinishWith(vec![maa::TaskStatus::Failed]),
                    FakeStep::CompleteAll,
                ],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![test_task("t1", "start_game", "MaaPetit_StartGame")],
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 2);
            assert_eq!(
                driver.submitted_segments[1],
                (vec!["MaaPetit_CloseGame".to_string()], true)
            );
            assert!(!evidence.stopped);
            assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Failed));
            assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Succeeded));
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Failed);
        }

        // Case 2: Multi-segment queue where StartGame_1 fails before deadline -> mid-queue StartGame_2
        // continuation is still skipped cleanly.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let cont = crate::Continuation {
                launch: crate::options::LaunchSpec {
                    path: String::new(),
                    timeout: 120,
                    selected_task_id: Some("t2".into()),
                },
                tasks: vec![test_task("t2", "start_game", "MaaPetit_StartGame")],
            };
            let plan = Some(ContinuationPlan {
                continuations: vec![cont],
                reconnect: Some(crate::prepare::ReconnectContext::dummy()),
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![FakeStep::FinishWith(vec![maa::TaskStatus::Failed])],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: vec![test_task("t1", "start_game", "MaaPetit_StartGame")],
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.reconnect_calls, 0);
            assert_eq!(driver.submitted_segments.len(), 1);
            assert_eq!(evidence.expected, 3);
            assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Failed);
        }
    }

    #[tokio::test]
    async fn scheduled_deadline_reports_interrupted_body_failure_and_true_close_game_outcome() {
        // Case A: Interrupted body task fails on deadline stop, trailing CloseGame succeeds.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let body = vec![
                test_task("t1", "start_game", "MaaPetit_StartGame"),
                test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
            ];
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![
                    FakeStep::WaitForStop {
                        active_index: 1,
                        active_status: maa::TaskStatus::Failed,
                        on_running: Some(|state, id, run_id| {
                            assert_eq!(
                                maa::stop_scheduled_task(state, id, run_id).unwrap(),
                                maa::StopOutcome::Requested
                            );
                        }),
                    },
                    FakeStep::CompleteAll,
                ],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: body,
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 2);
            assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Succeeded));
            assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Failed));
            assert!(matches!(evidence.tasks[2].1, maa::TaskStatus::Succeeded));
            let record = run.finish(Ok(&evidence));
            assert_eq!(record.outcome, Outcome::Stopped);
            let (title, body) = Summary::final_run(&record, Some(&evidence.submitted))
                .render_plain_zh()
                .unwrap();
            assert!(title.contains("已停止"), "{title}");
            assert!(body.contains("✗ 失败 1 项：#2"), "{body}");
            assert!(body.contains("✓ 成功 2 项：#1、#3"), "{body}");
        }

        // Case B: Body task stops cleanly on deadline, trailing CloseGame genuinely fails.
        {
            let maa = Arc::new(MaaState::default());
            let events = Arc::new(EventBus::new(16));
            let run = Run::new("inst", Trigger::Schedule);
            let run_id = run.id().to_owned();
            let permit = maa::Reservation::acquire(
                &maa,
                "inst",
                run.active(Some("night".into())),
                &events,
            )
            .unwrap();
            let body = vec![
                test_task("t1", "start_game", "MaaPetit_StartGame"),
                test_task("t2", "fishing_coastal", "MaaPetit_CoastalFishing"),
            ];
            let plan = Some(ContinuationPlan {
                continuations: Vec::new(),
                reconnect: None,
                trailing_cleanup: vec![test_task("t3", "close_game", "MaaPetit_CloseGame")],
                template: test_template("inst"),
            });
            let mut driver = FakeDriver::new(
                "inst",
                &run_id,
                Arc::clone(&maa),
                Arc::clone(&events),
                vec![
                    FakeStep::WaitForStop {
                        active_index: 1,
                        active_status: maa::TaskStatus::Succeeded,
                        on_running: Some(|state, id, run_id| {
                            assert_eq!(
                                maa::stop_scheduled_task(state, id, run_id).unwrap(),
                                maa::StopOutcome::Requested
                            );
                        }),
                    },
                    FakeStep::FinishWith(vec![maa::TaskStatus::Failed]),
                ],
            );
            let (evidence, _permit) = execute_segments(
                &mut driver,
                FakeGroup {
                    permit,
                    tasks: body,
                    is_cleanup: false,
                },
                plan,
            )
            .await;
            assert_eq!(driver.submitted_segments.len(), 2);
            assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Succeeded));
            assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Succeeded));
            assert!(matches!(evidence.tasks[2].1, maa::TaskStatus::Failed));
            let record = run.finish(Ok(&evidence));
            assert_eq!(record.outcome, Outcome::Stopped);
            let (title, body) = Summary::final_run(&record, Some(&evidence.submitted))
                .render_plain_zh()
                .unwrap();
            assert!(title.contains("已停止"), "{title}");
            assert!(body.contains("✗ 失败 1 项：#3"), "{body}");
            assert!(body.contains("✓ 成功 2 项：#1、#2"), "{body}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cleanup_execution_timeout_triggers_hard_stop_and_releases_reservation() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(32));
        let mut rx = events.subscribe();
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();
        permit.set_trailing_cleanup(true);
        permit.set_task_status("t1", "running", &events);
        permit.set_task_status("t2", "pending", &events);

        let plan = Some(ContinuationPlan {
            continuations: Vec::new(),
            reconnect: None,
            trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
            template: test_template("inst"),
        });
        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![
                FakeStep::WaitForStop {
                    active_index: 0,
                    active_status: maa::TaskStatus::Succeeded,
                    on_running: Some(|state, id, run_id| {
                        assert_eq!(
                            maa::stop_scheduled_task(state, id, run_id).unwrap(),
                            maa::StopOutcome::Requested
                        );
                    }),
                },
                FakeStep::HangUntilHardStop {
                    drain_delay: Duration::from_secs(5),
                    on_start: None,
                },
            ],
        );
        driver.cleanup_timeout = Duration::from_secs(30);
        while rx.try_recv().is_ok() {}
        let started_at = tokio::time::Instant::now();

        let (evidence, permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
                is_cleanup: false,
            },
            plan,
        )
        .await;

        let hard_stop_at = driver
            .hard_stop_observed_at
            .expect("cleanup timeout must trigger hard stop");
        let elapsed_until_stop = hard_stop_at.duration_since(started_at);
        assert!(
            elapsed_until_stop >= Duration::from_secs(30)
                && elapsed_until_stop < Duration::from_secs(31),
            "expected timeout at ~30s virtual time, got {elapsed_until_stop:?}"
        );
        assert_eq!(
            permit.signal().hard_reason(),
            Some(maa::StopReason::CleanupTimeout)
        );
        assert!(evidence.stopped);
        assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Failed));
        assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);

        let snap = maa::get_instance_state(&maa, "inst").unwrap();
        assert_eq!(
            snap.task_run_state.statuses.get("t2").map(String::as_str),
            Some("failed")
        );
        assert_eq!(snap.task_run_state.overall_status.as_deref(), Some("Failed"));

        let mut kinds = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if let maa::CoreEvent::StateChanged { kind, .. } = evt {
                kinds.push(kind);
            }
        }
        assert!(kinds.contains(&"stopping".to_string()));

        // Releasing the returned permit must reopen admission for subsequent scheduled runs.
        drop(permit);
        let next = Run::new("inst", Trigger::Schedule);
        let next_permit =
            maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events);
        assert!(next_permit.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn cleanup_submission_timeout_triggers_hard_stop_and_releases_reservation() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(32));
        let mut rx = events.subscribe();
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();
        permit.set_trailing_cleanup(true);
        permit.set_task_status("t1", "running", &events);
        permit.set_task_status("t2", "pending", &events);

        let plan = Some(ContinuationPlan {
            continuations: Vec::new(),
            reconnect: None,
            trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
            template: test_template("inst"),
        });
        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![FakeStep::WaitForStop {
                active_index: 0,
                active_status: maa::TaskStatus::Succeeded,
                on_running: Some(|state, id, run_id| {
                    assert_eq!(
                        maa::stop_scheduled_task(state, id, run_id).unwrap(),
                        maa::StopOutcome::Requested
                    );
                }),
            }],
        );
        driver.cleanup_timeout = Duration::from_secs(20);
        driver.submit_hang_until_stop = true;
        while rx.try_recv().is_ok() {}
        let started_at = tokio::time::Instant::now();

        let (evidence, permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
                is_cleanup: false,
            },
            plan,
        )
        .await;

        let hard_stop_at = driver
            .hard_stop_observed_at
            .expect("cleanup submit timeout must trigger hard stop");
        let elapsed_until_stop = hard_stop_at.duration_since(started_at);
        assert!(
            elapsed_until_stop >= Duration::from_secs(20)
                && elapsed_until_stop < Duration::from_secs(21),
            "expected submit timeout at ~20s virtual time, got {elapsed_until_stop:?}"
        );
        assert_eq!(driver.submitted_segments.len(), 1);
        assert_eq!(
            permit.signal().hard_reason(),
            Some(maa::StopReason::CleanupTimeout)
        );
        assert!(evidence.stopped);
        assert_eq!(evidence.expected, 2);
        assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);

        let snap = maa::get_instance_state(&maa, "inst").unwrap();
        assert_eq!(
            snap.task_run_state.statuses.get("t2").map(String::as_str),
            Some("failed")
        );
        assert_eq!(snap.task_run_state.overall_status.as_deref(), Some("Failed"));

        let mut kinds = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if let maa::CoreEvent::StateChanged { kind, .. } = evt {
                kinds.push(kind);
            }
        }
        assert!(kinds.contains(&"stopping".to_string()));
        assert!(kinds.contains(&"tasks-completed".to_string()));

        // Releasing the returned permit must reopen admission immediately.
        drop(permit);
        let next = Run::new("inst", Trigger::Schedule);
        assert!(
            maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events)
                .is_ok()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn cleanup_timeout_budget_is_shared_between_submission_and_execution() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(32));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();

        let plan = Some(ContinuationPlan {
            continuations: Vec::new(),
            reconnect: None,
            trailing_cleanup: vec![test_task("t2", "close_game", "MaaPetit_CloseGame")],
            template: test_template("inst"),
        });
        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![
                FakeStep::CompleteAll,
                FakeStep::HangUntilHardStop {
                    drain_delay: Duration::ZERO,
                    on_start: None,
                },
            ],
        );
        driver.cleanup_timeout = Duration::from_secs(30);
        // Spend 12s during cleanup submission -> execution must only have ~18s left (total 30s).
        driver.submit_delay = Some(Duration::from_secs(12));
        let started_at = tokio::time::Instant::now();

        let (evidence, permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
                is_cleanup: false,
            },
            plan,
        )
        .await;

        let elapsed = driver
            .hard_stop_observed_at
            .expect("shared cleanup budget must fire during execution")
            .duration_since(started_at);
        assert!(
            elapsed >= Duration::from_secs(30) && elapsed < Duration::from_secs(31),
            "expected shared 30s total budget (12s submit + 18s exec), got {elapsed:?}"
        );
        assert_eq!(
            permit.signal().hard_reason(),
            Some(maa::StopReason::CleanupTimeout)
        );
        assert!(evidence.stopped);
        drop(permit);
    }

    #[tokio::test(start_paused = true)]
    async fn close_game_only_run_cleanup_timeout_triggers_hard_stop_and_releases_reservation() {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(32));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
                .unwrap();
        permit
            .begin_cleanup_segment(&[Some("t1")], &events)
            .unwrap();

        let mut driver = FakeDriver::new(
            "inst",
            &run_id,
            Arc::clone(&maa),
            Arc::clone(&events),
            vec![FakeStep::HangUntilHardStop {
                drain_delay: Duration::from_secs(1),
                on_start: Some(|state, id, run_id| {
                    // Scheduled deadline during close_game-only cleanup is ignored,
                    // while host cleanup timeout still bounds execution.
                    assert_eq!(
                        maa::stop_scheduled_task(state, id, run_id).unwrap(),
                        maa::StopOutcome::NoLongerActive
                    );
                }),
            }],
        );
        driver.cleanup_timeout = Duration::from_secs(25);
        let started_at = tokio::time::Instant::now();

        let (evidence, permit) = execute_segments(
            &mut driver,
            FakeGroup {
                permit,
                tasks: vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
                is_cleanup: true,
            },
            None,
        )
        .await;

        let elapsed = driver
            .hard_stop_observed_at
            .expect("close_game-only cleanup must also be bounded")
            .duration_since(started_at);
        assert!(
            elapsed >= Duration::from_secs(25) && elapsed < Duration::from_secs(26),
            "expected 25s timeout, got {elapsed:?}"
        );
        assert_eq!(
            permit.signal().hard_reason(),
            Some(maa::StopReason::CleanupTimeout)
        );
        assert!(evidence.stopped);
        assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
        drop(permit);
        let next = Run::new("inst", Trigger::Schedule);
        assert!(
            maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events)
                .is_ok()
        );
    }
}
