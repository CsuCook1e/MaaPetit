//! Unit tests for segmented execution, trailing cleanup state machine, and bounded hard-stop recovery.
use super::{
    cleanup::{CLEANUP_HARD_STOP_GRACE, CLEANUP_TOTAL_TIMEOUT},
    segments::{
        execute_segments, BoxFuture, CleanupSegmentMeta, SegmentDriver, SegmentSnapshot,
    },
};
use crate::{
    delivery::Summary,
    history::{Outcome, Run, Trigger},
    schedule, ContinuationPlan,
};
use maapetit_maa::{self as maa, EventBus, MaaState};
use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    time::Duration,
};

struct FakeGroup {
    permit: maa::Reservation,
    tasks: Vec<maa::TaskConfig>,
    is_cleanup: bool,
    ids: Vec<i64>,
}

impl FakeGroup {
    fn new(permit: maa::Reservation, tasks: Vec<maa::TaskConfig>, is_cleanup: bool) -> Self {
        let ids = (1..=tasks.len() as i64).map(|i| 100 + i).collect();
        Self {
            permit,
            tasks,
            is_cleanup,
            ids,
        }
    }
}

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
    /// Simulate a completely wedged native segment whose `group.running()` stays `true`
    /// even after hard stop + agent process kill, holding `native_handle` alive until
    /// `release` fires (or indefinitely if never sent).
    HangIgnoringHardStop {
        native_handle: Arc<()>,
        release: tokio::sync::oneshot::Receiver<()>,
        on_start: Option<fn(&MaaState, &str, &str)>,
    },
}

struct FakeDriverState {
    steps: VecDeque<FakeStep>,
    next_task_id: i64,
    submitted_segments: Vec<(Vec<String>, bool)>,
    reconnect_calls: usize,
    submit_delay: Option<Duration>,
    submit_hang_until_stop: bool,
    submit_hang_ignoring_stop: Option<(Arc<()>, tokio::sync::oneshot::Receiver<()>)>,
    on_submit_next: Option<fn(&MaaState, &str, &str)>,
    after_submit_err: Option<fn(&MaaState, &str, &str)>,
    hard_stop_observed_at: Option<tokio::time::Instant>,
}

struct FakeDriver {
    id: String,
    run_id: String,
    maa: Arc<MaaState>,
    events: Arc<EventBus>,
    session_ready: bool,
    session_unavailable_reason: &'static str,
    cleanup_timeout: Duration,
    cleanup_hard_stop_grace: Duration,
    state: Arc<Mutex<FakeDriverState>>,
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
            session_ready: true,
            session_unavailable_reason: "controller disconnected",
            cleanup_timeout: CLEANUP_TOTAL_TIMEOUT,
            cleanup_hard_stop_grace: CLEANUP_HARD_STOP_GRACE,
            state: Arc::new(Mutex::new(FakeDriverState {
                steps: VecDeque::from(steps),
                next_task_id: 200,
                submitted_segments: Vec::new(),
                reconnect_calls: 0,
                submit_delay: None,
                submit_hang_until_stop: false,
                submit_hang_ignoring_stop: None,
                on_submit_next: None,
                after_submit_err: None,
                hard_stop_observed_at: None,
            })),
        }
    }

    fn submitted_segments(&self) -> Vec<(Vec<String>, bool)> {
        self.state.lock().unwrap().submitted_segments.clone()
    }

    fn reconnect_calls(&self) -> usize {
        self.state.lock().unwrap().reconnect_calls
    }

    fn hard_stop_observed_at(&self) -> Option<tokio::time::Instant> {
        self.state.lock().unwrap().hard_stop_observed_at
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

    fn cleanup_hard_stop_grace(&self) -> Duration {
        self.cleanup_hard_stop_grace
    }

    fn cleanup_segment_meta(&self, group: &FakeGroup) -> CleanupSegmentMeta {
        CleanupSegmentMeta {
            ids: group.ids.clone(),
            submitted: maa::SubmittedJobs::default(),
            expected: group.tasks.len(),
        }
    }

    fn run_segment(&mut self, group: FakeGroup) -> BoxFuture<(maa::Reservation, SegmentSnapshot)> {
        let maa = Arc::clone(&self.maa);
        let events = Arc::clone(&self.events);
        let id = self.id.clone();
        let run_id = self.run_id.clone();
        let state = Arc::clone(&self.state);

        Box::pin(async move {
            let entries: Vec<String> = group.tasks.iter().map(|t| t.entry.clone()).collect();
            let step = {
                let mut st = state.lock().unwrap();
                st.submitted_segments.push((entries, group.is_cleanup));
                st.steps.pop_front().unwrap_or(FakeStep::CompleteAll)
            };
            let ids = group.ids.clone();
            let expected = group.tasks.len();

            // Verify idle window release is blocked throughout active segment execution.
            assert_eq!(
                maa::release_controller(&maa, &id).unwrap(),
                maa::ReleaseControllerOutcome::Busy
            );
            assert!(maa::get_instance_state(&maa, &id).unwrap().is_running);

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
                        hook(&maa, &id, &run_id);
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
                    hook(&maa, &id, &run_id);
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
                        hook(&maa, &id, &run_id);
                    }
                    while !group.permit.signal().hard_stopped() {
                        tokio::time::sleep(Duration::from_millis(100)).await;
                    }
                    state.lock().unwrap().hard_stop_observed_at = Some(tokio::time::Instant::now());
                    if !drain_delay.is_zero() {
                        tokio::time::sleep(drain_delay).await;
                    }
                    (
                        vec![maa::TaskStatus::Failed; expected].into_boxed_slice(),
                        true,
                    )
                }
                FakeStep::HangIgnoringHardStop {
                    native_handle,
                    release,
                    on_start,
                } => {
                    if let Some(hook) = on_start {
                        hook(&maa, &id, &run_id);
                    }
                    // Keep `native_handle` and `group.permit` alive across the hang even after
                    // hard stop fires, simulating a native Tasker whose `running()` stays true.
                    let _keep_native_alive = native_handle;
                    let _ = release.await;
                    (
                        vec![maa::TaskStatus::Failed; expected].into_boxed_slice(),
                        true,
                    )
                }
            };

            // Mirror `handle_task_callback` for tests that seed per-task `task_run_state`.
            for (task, status) in group.tasks.iter().zip(statuses.iter()) {
                if let Some(sel_id) = task.selected_task_id.as_deref() {
                    let already_seeded = maa::get_instance_state(&maa, &id)
                        .ok()
                        .is_some_and(|s| s.task_run_state.statuses.contains_key(sel_id));
                    if already_seeded {
                        match status {
                            maa::TaskStatus::Succeeded => {
                                group.permit.set_task_status(sel_id, "succeeded", &events);
                            }
                            maa::TaskStatus::Failed => {
                                group.permit.set_task_status(sel_id, "failed", &events);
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
            let fishing_entries = maapetit_config::FishingScene::ALL
                .map(maapetit_config::FishingScene::entry);
            let fishing_tasks: Vec<i64> = ids
                .iter()
                .zip(group.tasks.iter())
                .filter_map(|(&tid, task)| {
                    fishing_entries
                        .contains(&task.entry.as_str())
                        .then_some(tid)
                })
                .collect();
            let exit_requested = group.permit.signal().reason() == Some(maa::StopReason::Exit);
            (
                group.permit,
                SegmentSnapshot {
                    ids,
                    statuses,
                    submitted: maa::SubmittedJobs::default(),
                    expected,
                    fishing_tasks: Some(fishing_tasks),
                    start_game_failed,
                    aborted_early,
                    interrupted,
                    exit_requested,
                },
            )
        })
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
        self.state.lock().unwrap().reconnect_calls += 1;
        permit.begin_next_segment()
    }

    fn submit_next(
        &mut self,
        permit: maa::Reservation,
        request: maa::TaskStart,
    ) -> BoxFuture<Result<FakeGroup, (maa::Reservation, maa::SubmissionError)>> {
        let maa = Arc::clone(&self.maa);
        let events = Arc::clone(&self.events);
        let id = self.id.clone();
        let run_id = self.run_id.clone();
        let state = Arc::clone(&self.state);

        Box::pin(async move {
            let (on_submit, hang_ignoring, hang_until_stop, delay, after_err) = {
                let mut st = state.lock().unwrap();
                (
                    st.on_submit_next.take(),
                    st.submit_hang_ignoring_stop.take(),
                    st.submit_hang_until_stop,
                    st.submit_delay.take(),
                    st.after_submit_err.take(),
                )
            };
            if let Some(hook) = on_submit {
                hook(&maa, &id, &run_id);
            }
            if let Some((native_handle, release)) = hang_ignoring {
                let _keep_native_alive = native_handle;
                let _ = release.await;
                return Err((permit, maa::SubmissionError::CancelledBeforePost));
            }
            if hang_until_stop {
                while permit.check().is_ok() {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                state.lock().unwrap().hard_stop_observed_at = Some(tokio::time::Instant::now());
            } else if let Some(delay) = delay {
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
                    permit.finalize_incomplete(None, true, &events);
                }
                if let Some(after) = after_err {
                    after(&maa, &id, &run_id);
                }
                return Err((permit, maa::SubmissionError::CancelledBeforePost));
            }
            let ids = {
                let mut st = state.lock().unwrap();
                let mut out = Vec::with_capacity(request.tasks.len());
                for _ in &request.tasks {
                    st.next_task_id += 1;
                    out.push(st.next_task_id);
                }
                out
            };
            Ok(FakeGroup {
                permit,
                tasks: request.tasks,
                is_cleanup: request.is_cleanup_segment,
                ids,
            })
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();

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
        out = Some(execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await);
    })
    .await;

    let (evidence, active_permit) = out.unwrap();
    let submitted = driver.submitted_segments();
    assert_eq!(submitted.len(), 2);
    assert_eq!(
        submitted[0],
        (
            vec![
                "MaaPetit_StartGame".to_string(),
                "MaaPetit_CoastalFishing".to_string()
            ],
            false
        )
    );
    assert_eq!(submitted[1], (vec!["MaaPetit_CloseGame".to_string()], true));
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
async fn scheduled_deadline_skips_middle_tasks_and_continuations_then_runs_trailing_close_game() {
    let maa = Arc::new(MaaState::default());
    let events = Arc::new(EventBus::new(16));
    let run = Run::new("inst", Trigger::Schedule);
    let run_id = run.id().to_owned();
    let permit =
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();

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
        out = Some(execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await);
    })
    .await;

    let (evidence, _permit) = out.unwrap();
    assert_eq!(driver.reconnect_calls(), 0, "must skip continuation relaunch");
    let submitted = driver.submitted_segments();
    assert_eq!(submitted.len(), 2);
    assert_eq!(submitted[1], (vec!["MaaPetit_CloseGame".to_string()], true));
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();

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

    let (evidence, _permit) =
        execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;

    assert_eq!(driver.submitted_segments().len(), 2);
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
        let (evidence, _permit) =
            execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;
        assert_eq!(driver.submitted_segments().len(), 1);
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
        let (evidence, _permit) =
            execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;
        assert_eq!(driver.submitted_segments().len(), 2);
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
        let (evidence, _permit) =
            execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;
        assert_eq!(driver.submitted_segments().len(), 1);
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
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
        out = Some(execute_segments(&mut driver, FakeGroup::new(permit, body, false), None).await);
    })
    .await;
    let (evidence, _permit) = out.unwrap();
    assert_eq!(driver.submitted_segments().len(), 1);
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
            FakeGroup::new(
                permit,
                vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
                true,
            ),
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
            FakeGroup::new(
                permit,
                vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
                true,
            ),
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
                    maa::stop_scheduled_task(state, id, run_id).unwrap();
                }),
            }],
        );
        driver.session_ready = false;
        driver.session_unavailable_reason = "controller disconnected";
        while rx.try_recv().is_ok() {}

        let (evidence, _permit) = execute_segments(
            &mut driver,
            FakeGroup::new(
                permit,
                vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
                false,
            ),
            plan,
        )
        .await;

        assert_eq!(driver.submitted_segments().len(), 1);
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
    // is unavailable -> interrupted body is "failed", middle & close_game are both "idle".
    {
        let maa = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let run = Run::new("inst", Trigger::Schedule);
        let run_id = run.id().to_owned();
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
            FakeGroup::new(
                permit,
                vec![
                    test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing"),
                    test_task("t2", "claim_mail", "MaaPetit_ClaimMail"),
                ],
                false,
            ),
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();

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
    {
        let mut st = driver.state.lock().unwrap();
        // Simulate TOCTOU: deadline fails continuation submit (so submit_inner skips finalize),
        // then manual stop arrives BEFORE execute_segments reads permit.signal().
        st.on_submit_next = Some(|state, id, run_id| {
            assert_eq!(
                maa::stop_scheduled_task(state, id, run_id).unwrap(),
                maa::StopOutcome::Requested
            );
        });
        st.after_submit_err = Some(|state, id, run_id| {
            assert_eq!(
                maa::stop_task(state, id, run_id).unwrap(),
                maa::StopOutcome::Requested
            );
        });
    }

    while rx.try_recv().is_ok() {}
    let (evidence, _permit) =
        execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;

    // Manual stop must prevent trailing close_game AND finalize_incomplete must still emit tasks-completed.
    assert_eq!(driver.reconnect_calls(), 1);
    assert_eq!(driver.submitted_segments().len(), 1);
    assert!(evidence.stopped);
    assert_eq!(evidence.expected, 4);
    assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);
    let snap = maa::get_instance_state(&maa, "inst").unwrap();
    assert_eq!(snap.task_run_state.overall_status.as_deref(), None);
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
                FakeStep::FinishWith(vec![maa::TaskStatus::Failed]),
                FakeStep::CompleteAll,
            ],
        );
        let (evidence, _permit) = execute_segments(
            &mut driver,
            FakeGroup::new(
                permit,
                vec![test_task("t1", "start_game", "MaaPetit_StartGame")],
                false,
            ),
            plan,
        )
        .await;
        let submitted = driver.submitted_segments();
        assert_eq!(submitted.len(), 2);
        assert_eq!(submitted[1], (vec!["MaaPetit_CloseGame".to_string()], true));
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
            FakeGroup::new(
                permit,
                vec![test_task("t1", "start_game", "MaaPetit_StartGame")],
                false,
            ),
            plan,
        )
        .await;
        assert_eq!(driver.reconnect_calls(), 0);
        assert_eq!(driver.submitted_segments().len(), 1);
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
        let (evidence, _permit) =
            execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;
        assert_eq!(driver.submitted_segments().len(), 2);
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
        let permit =
            maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events)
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
        let (evidence, _permit) =
            execute_segments(&mut driver, FakeGroup::new(permit, body, false), plan).await;
        assert_eq!(driver.submitted_segments().len(), 2);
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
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
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;
    let permit = permit.expect("responsive hard stop returns permit cleanly");

    let hard_stop_at = driver
        .hard_stop_observed_at()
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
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
    driver.state.lock().unwrap().submit_hang_until_stop = true;
    while rx.try_recv().is_ok() {}
    let started_at = tokio::time::Instant::now();

    let (evidence, permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;
    let permit = permit.expect("responsive submit stop returns permit cleanly");

    let hard_stop_at = driver
        .hard_stop_observed_at()
        .expect("cleanup submit timeout must trigger hard stop");
    let elapsed_until_stop = hard_stop_at.duration_since(started_at);
    assert!(
        elapsed_until_stop >= Duration::from_secs(20)
            && elapsed_until_stop < Duration::from_secs(21),
        "expected submit timeout at ~20s virtual time, got {elapsed_until_stop:?}"
    );
    assert_eq!(driver.submitted_segments().len(), 1);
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();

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
    driver.state.lock().unwrap().submit_delay = Some(Duration::from_secs(12));
    let started_at = tokio::time::Instant::now();

    let (evidence, permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;
    let permit = permit.expect("responsive hard stop returns permit");

    let elapsed = driver
        .hard_stop_observed_at()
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
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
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
        FakeGroup::new(
            permit,
            vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
            true,
        ),
        None,
    )
    .await;
    let permit = permit.expect("responsive hard stop returns permit");

    let elapsed = driver
        .hard_stop_observed_at()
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

#[tokio::test(start_paused = true)]
async fn cleanup_execution_ignoring_hard_stop_reclaims_reservation_without_dropping_live_handles() {
    let maa = Arc::new(MaaState::default());
    let events = Arc::new(EventBus::new(32));
    let mut rx = events.subscribe();
    let run = Run::new("inst", Trigger::Schedule);
    let run_id = run.id().to_owned();
    let permit =
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
    let stop_signal = permit.signal().clone();
    permit.set_trailing_cleanup(true);
    permit.set_task_status("t1", "running", &events);
    permit.set_task_status("t2", "pending", &events);

    let native_handle = Arc::new(());
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();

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
            FakeStep::HangIgnoringHardStop {
                native_handle: Arc::clone(&native_handle),
                release: release_rx,
                on_start: None,
            },
        ],
    );
    driver.cleanup_timeout = Duration::from_secs(30);
    driver.cleanup_hard_stop_grace = Duration::from_secs(15);
    while rx.try_recv().is_ok() {}
    let started_at = tokio::time::Instant::now();

    let (evidence, returned_permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;

    let elapsed = tokio::time::Instant::now().duration_since(started_at);
    assert!(
        elapsed >= Duration::from_secs(45) && elapsed < Duration::from_secs(46),
        "expected bounded reclaim at cleanup_timeout (30s) + grace (15s) = 45s, got {elapsed:?}"
    );
    assert!(
        returned_permit.is_none(),
        "reservation must already be reclaimed on unresponsive hard stop"
    );
    assert_eq!(
        stop_signal.hard_reason(),
        Some(maa::StopReason::CleanupTimeout)
    );
    // CRITICAL SAFETY: the hung future and its native handle MUST remain alive in the
    // background drain task and MUST NOT be prematurely dropped while still in-flight.
    assert_eq!(
        Arc::strong_count(&native_handle),
        2,
        "in-flight native handle must not be prematurely dropped while hung task is still alive"
    );

    assert!(evidence.stopped);
    assert!(evidence.failed);
    assert_eq!(evidence.expected, 2);
    assert_eq!(evidence.tasks.len(), 2);
    assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Succeeded));
    assert!(matches!(evidence.tasks[1].1, maa::TaskStatus::Failed));

    let record = run.finish(Ok(&evidence));
    assert_eq!(record.outcome, Outcome::Stopped);
    let (title, body) = Summary::final_run(&record, Some(&evidence.submitted))
        .render_plain_zh()
        .unwrap();
    assert!(title.contains("已停止"), "{title}");
    assert!(body.contains("✗ 失败 1 项：#2"), "{body}");

    let snap = maa::get_instance_state(&maa, "inst").unwrap();
    assert!(!snap.is_running);
    assert!(snap.active_run.is_none());
    assert_eq!(
        snap.task_run_state.statuses.get("t1").map(String::as_str),
        Some("succeeded")
    );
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

    // A subsequent scheduled run MUST be able to acquire the reservation immediately
    // even while the old hung future is still parked in the background.
    let next = Run::new("inst", Trigger::Schedule);
    let next_run_id = next.id().to_owned();
    let next_permit =
        maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events)
            .expect("subsequent scheduled run must not be blocked after bounded reclaim");
    assert_eq!(Arc::strong_count(&native_handle), 2);

    // When the hung future eventually unwinds later, the drain task releases the handle
    // cleanly WITHOUT clobbering the active successor run.
    release_tx.send(()).unwrap();
    tokio::task::yield_now().await;
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(
        Arc::strong_count(&native_handle),
        1,
        "background drain task should release native handle once hung work finally returns"
    );
    let snap_next = maa::get_instance_state(&maa, "inst").unwrap();
    assert!(snap_next.is_running);
    assert_eq!(
        snap_next.active_run.as_ref().map(|r| r.id.as_str()),
        Some(next_run_id.as_str())
    );
    drop(next_permit);
}

#[tokio::test(start_paused = true)]
async fn cleanup_submission_ignoring_hard_stop_reclaims_reservation_without_dropping_live_handles()
{
    let maa = Arc::new(MaaState::default());
    let events = Arc::new(EventBus::new(32));
    let mut rx = events.subscribe();
    let run = Run::new("inst", Trigger::Schedule);
    let run_id = run.id().to_owned();
    let permit =
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
    let stop_signal = permit.signal().clone();
    permit.set_trailing_cleanup(true);
    permit.set_task_status("t1", "running", &events);
    permit.set_task_status("t2", "pending", &events);

    let native_handle = Arc::new(());
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();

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
    driver.cleanup_hard_stop_grace = Duration::from_secs(10);
    driver.state.lock().unwrap().submit_hang_ignoring_stop =
        Some((Arc::clone(&native_handle), release_rx));
    while rx.try_recv().is_ok() {}
    let started_at = tokio::time::Instant::now();

    let (evidence, returned_permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;

    let elapsed = tokio::time::Instant::now().duration_since(started_at);
    assert!(
        elapsed >= Duration::from_secs(30) && elapsed < Duration::from_secs(31),
        "expected bounded reclaim at cleanup_timeout (20s) + grace (10s) = 30s, got {elapsed:?}"
    );
    assert!(returned_permit.is_none());
    assert_eq!(
        stop_signal.hard_reason(),
        Some(maa::StopReason::CleanupTimeout)
    );
    assert_eq!(
        Arc::strong_count(&native_handle),
        2,
        "hung submission's native handle must stay alive in background drain task"
    );

    assert_eq!(driver.submitted_segments().len(), 1);
    assert!(evidence.stopped);
    assert!(evidence.failed);
    assert_eq!(evidence.expected, 2);
    assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);

    let snap = maa::get_instance_state(&maa, "inst").unwrap();
    assert!(!snap.is_running);
    assert!(snap.active_run.is_none());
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

    // Subsequent run can acquire admission immediately.
    let next = Run::new("inst", Trigger::Schedule);
    let next_run_id = next.id().to_owned();
    let next_permit =
        maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events)
            .expect("subsequent run must acquire reservation after unresponsive submit reclaim");

    // Releasing the stuck submission later drops its handles cleanly without harming `next_permit`.
    release_tx.send(()).unwrap();
    tokio::task::yield_now().await;
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(Arc::strong_count(&native_handle), 1);
    let snap_next = maa::get_instance_state(&maa, "inst").unwrap();
    assert!(snap_next.is_running);
    assert_eq!(
        snap_next.active_run.as_ref().map(|r| r.id.as_str()),
        Some(next_run_id.as_str())
    );
    drop(next_permit);
}

#[tokio::test(start_paused = true)]
async fn close_game_only_run_ignoring_hard_stop_reclaims_reservation_within_bounded_grace() {
    let maa = Arc::new(MaaState::default());
    let events = Arc::new(EventBus::new(32));
    let run = Run::new("inst", Trigger::Schedule);
    let run_id = run.id().to_owned();
    let permit =
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
    permit
        .begin_cleanup_segment(&[Some("t1")], &events)
        .unwrap();

    let native_handle = Arc::new(());
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();

    let mut driver = FakeDriver::new(
        "inst",
        &run_id,
        Arc::clone(&maa),
        Arc::clone(&events),
        vec![FakeStep::HangIgnoringHardStop {
            native_handle: Arc::clone(&native_handle),
            release: release_rx,
            on_start: None,
        }],
    );
    driver.cleanup_timeout = Duration::from_secs(25);
    driver.cleanup_hard_stop_grace = Duration::from_secs(10);
    let started_at = tokio::time::Instant::now();

    let (evidence, returned_permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "close_game", "MaaPetit_CloseGame")],
            true,
        ),
        None,
    )
    .await;

    let elapsed = tokio::time::Instant::now().duration_since(started_at);
    assert!(
        elapsed >= Duration::from_secs(35) && elapsed < Duration::from_secs(36),
        "expected bounded reclaim at 25s + 10s = 35s, got {elapsed:?}"
    );
    assert!(returned_permit.is_none());
    assert_eq!(Arc::strong_count(&native_handle), 2);
    assert!(evidence.stopped);
    assert!(evidence.failed);
    assert_eq!(evidence.expected, 1);
    assert!(matches!(evidence.tasks[0].1, maa::TaskStatus::Failed));
    assert_eq!(run.finish(Ok(&evidence)).outcome, Outcome::Stopped);

    let next = Run::new("inst", Trigger::Schedule);
    let next_permit =
        maa::Reservation::acquire(&maa, "inst", next.active(Some("morning".into())), &events)
            .expect("subsequent run must acquire reservation after close_game-only reclaim");
    release_tx.send(()).unwrap();
    tokio::task::yield_now().await;
    tokio::time::sleep(Duration::from_millis(10)).await;
    assert_eq!(Arc::strong_count(&native_handle), 1);
    drop(next_permit);
}

#[tokio::test]
async fn skipped_trailing_close_game_after_deadline_preserves_body_fishing_stats_evidence() {
    let maa = Arc::new(MaaState::default());
    let events = Arc::new(EventBus::new(16));
    let run = Run::new("inst", Trigger::Schedule);
    let run_id = run.id().to_owned();
    let permit =
        maa::Reservation::acquire(&maa, "inst", run.active(Some("night".into())), &events).unwrap();
    permit.set_trailing_cleanup(true);

    // Body has 1 fishing task + 1 skipped body continuation (2 tasks) + 1 skipped trailing close_game.
    let cont = crate::Continuation {
        launch: crate::options::LaunchSpec {
            path: String::new(),
            timeout: 120,
            selected_task_id: Some("t2".into()),
        },
        tasks: vec![
            test_task("t2", "start_game", "MaaPetit_StartGame"),
            test_task("t3", "tree_chopping", "MaaPetit_TreeChopping"),
        ],
    };
    let plan = Some(ContinuationPlan {
        continuations: vec![cont],
        reconnect: None,
        trailing_cleanup: vec![test_task("t4", "close_game", "MaaPetit_CloseGame")],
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

    let (evidence, permit) = execute_segments(
        &mut driver,
        FakeGroup::new(
            permit,
            vec![test_task("t1", "fishing_coastal", "MaaPetit_CoastalFishing")],
            false,
        ),
        plan,
    )
    .await;

    assert!(evidence.stopped);
    assert!(evidence.fishing_complete);
    // 1 executed body task + 2 skipped continuation tasks + 1 skipped trailing cleanup task = 4.
    assert_eq!(evidence.expected, 4);
    assert_eq!(evidence.tasks.len(), 1);
    assert_eq!(evidence.unsubmitted_on_stop, 3);
    assert_eq!(evidence.fishing_tasks, vec![101]);

    let record = run.finish(Ok(&evidence));
    assert_eq!(record.outcome, Outcome::Stopped);
    let mut summary = Summary::final_run(&record, Some(&evidence.submitted));
    summary.final_fishing_evidence(&record, &evidence);
    assert_eq!(
        summary.fishing_task_ids(),
        Some(&[101][..]),
        "fishing evidence must be preserved when both body continuations and trailing cleanup are skipped on deadline"
    );
    drop(permit);
}
