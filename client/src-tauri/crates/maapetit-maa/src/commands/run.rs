//! Exclusive admission, one-shot preparation and native result collection.
use super::maa_agent::Jobs;
use super::types::{InstanceRuntime, MaaState, Prepared, TaskStatus};
use std::sync::Arc;

#[derive(Debug)]
pub enum AdmissionError {
    Busy,
    Updating,
    Closing,
    Unavailable,
}

impl std::fmt::Display for AdmissionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Busy => "已有任务正在启动或运行，请先停止当前任务组",
            Self::Updating => "正在安装更新并准备重启，请稍候片刻再启动任务。",
            Self::Closing => "宿主正在退出",
            Self::Unavailable => "运行状态不可用",
        })
    }
}

fn has_running_tasks(state: &MaaState) -> Result<bool, String> {
    let instances = state.instances.lock().map_err(|e| e.to_string())?;
    Ok(instances.values().any(InstanceRuntime::busy))
}

/// Keep admission closed while removing calibration, including during task preparation.
pub fn reset_flick_calibration(state: &MaaState, mode: &str, confirmed: bool) -> Result<usize, String> {
    if !confirmed || !matches!(mode, "pond" | "coastal") {
        return Err("Invalid calibration reset request".into());
    }
    let root = maapetit_storage::get_app_data_dir()?;
    let installing = state.installing.lock().map_err(|e| e.to_string())?;
    if *installing || has_running_tasks(state)? {
        return Err("Stop all tasks before resetting calibration".into());
    }
    clear_flick_files(&root, mode).map_err(|e| e.to_string())
}

fn clear_flick_files(root: &std::path::Path, mode: &str) -> std::io::Result<usize> {
    use std::{fs, io};
    let mut dir = root.to_path_buf();
    for part in ["config", "flick_calibration"] {
        dir.push(part);
        let metadata = match dir.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        #[cfg(windows)]
        let redirected = std::os::windows::fs::MetadataExt::file_attributes(&metadata) & 0x400 != 0;
        #[cfg(not(windows))]
        let redirected = metadata.is_symlink();
        if redirected || !metadata.is_dir() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid calibration directory"));
        }
    }
    let prefix = format!("{mode}-");
    let mut removed = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some((width, height)) = name.to_str()
            .and_then(|s| s.strip_prefix(prefix.as_str()))
            .and_then(|s| s.strip_suffix(".json"))
            .and_then(|s| s.split_once('x')) else { continue };
        let dimension = |s: &str| !s.starts_with('0') && !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if dimension(width) && dimension(height) && entry.file_type()?.is_file() {
            fs::remove_file(entry.path())?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
#[test]
fn reset_only_selected_flick_mode() {
    use std::fs;
    let root = std::env::temp_dir().join(format!("flick-reset-{}-{}", std::process::id(),
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 0);
    let dir = root.join("config/flick_calibration");
    fs::create_dir_all(&dir).unwrap();
    for f in ["pond-1280x720.json", "pond-1920x1200.json", "coastal-1280x720.json",
              "pond-1920x1200.json.bak", "pond-1x.json", "settings.json"] {
        fs::write(dir.join(f), "{}").unwrap();
    }
    fs::create_dir(dir.join("pond-800x600.json")).unwrap();
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 2);
    assert_eq!(clear_flick_files(&root, "pond").unwrap(), 0);
    assert_eq!(clear_flick_files(&root, "coastal").unwrap(), 1);
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 4);
    fs::remove_dir_all(&root).unwrap();
}

/// Own the active run from admission through collection of the last appended task.
pub struct Reservation {
    state: Arc<MaaState>,
    instance: String,
    id: String,
    stop: crate::StopSignal,
}

impl Reservation {
    /// Lock order is installation then instances. No native work is submitted between
    /// checking availability and publishing the active run.
    pub fn acquire(
        state: &Arc<MaaState>,
        instance: &str,
        run: crate::ActiveRun,
        events: &crate::EventBus,
    ) -> Result<Self, AdmissionError> {
        let reservation = {
            let installing = state
                .installing
                .lock()
                .map_err(|_| AdmissionError::Unavailable)?;
            let mut instances = state
                .instances
                .lock()
                .map_err(|_| AdmissionError::Unavailable)?;
            if state.runs.is_closed() {
                return Err(AdmissionError::Closing);
            }
            if *installing {
                return Err(AdmissionError::Updating);
            }
            if instances.values().any(InstanceRuntime::busy) {
                return Err(AdmissionError::Busy);
            }
            let runtime = instances.entry(instance.to_owned()).or_default();
            let reservation = Self {
                state: Arc::clone(state),
                instance: instance.to_owned(),
                id: run.id.clone(),
                stop: Default::default(),
            };
            runtime.task_run_state = Default::default();
            runtime.remaining_segments = 0;
            runtime.segment_task_ids.clear();
            runtime.stop = reservation.stop.clone();
            runtime.active_run = Some(run);
            runtime.preparing = true;
            runtime.connection = None;
            reservation
        };
        crate::emit_state_changed(events, instance, "preparing");
        Ok(reservation)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    fn finished_ids(&self, tasker: &maapetit_hdr::BoundTasker) -> Option<Box<[i64]>> {
        let instances = self
            .state
            .instances
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if tasker.running() {
            return None;
        }
        let runtime = instances.get(&self.instance)?;
        debug_assert_eq!(
            runtime.active_run.as_ref().map(|run| &run.id),
            Some(&self.id)
        );
        Some(
            runtime
                .segment_task_ids
                .clone()
                .into_boxed_slice(),
        )
    }
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut instances) = self.state.instances.lock() {
            if let Some(runtime) = instances.get_mut(&self.instance) {
                if runtime.active_run.as_ref().is_some_and(|v| v.id == self.id) {
                    runtime.pending = None;
                    runtime.active_run = None;
                    runtime.preparing = false;
                    runtime.connection = None;
                    runtime.remaining_segments = 0;
                    runtime.segment_task_ids.clear();
                }
            }
        }
    }
}

impl Reservation {
    pub fn signal(&self) -> &crate::StopSignal {
        &self.stop
    }

    pub fn check(&self) -> Result<(), String> {
        if self.state.runs.is_closed() || self.stop.requested() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        Ok(())
    }

    /// Transition an active run back to preparation before launching and reconnecting a later segment.
    /// Drops any retired native tasker/controller handles outside the instance and pool locks.
    pub fn begin_next_segment(&self) -> Result<(), String> {
        self.check()?;
        let retired = {
            let mut instances = self.state.instances.lock().map_err(|e| e.to_string())?;
            let runtime = instances
                .get_mut(&self.instance)
                .ok_or("Instance not found")?;
            if runtime.active_run.as_ref().map(|r| r.id.as_str()) != Some(self.id.as_str())
                || runtime.stop.requested()
            {
                return Err("MXU_PRE_ACTION_CANCELLED".into());
            }
            let mut pool = self
                .state
                .controller_pool
                .lock()
                .map_err(|e| e.to_string())?;
            runtime.preparing = true;
            runtime.connection = None;
            runtime.segment_task_ids.clear();
            runtime.start_generation = runtime.start_generation.wrapping_add(1);
            let old_tasker = runtime.tasker.take();
            let old_ctrl = runtime.controller.take();
            let old_config = runtime.controller_config.take();
            let unused = old_config
                .filter(|old| {
                    !instances
                        .values()
                        .any(|i| i.controller_config.as_ref() == Some(old))
                })
                .and_then(|old| pool.remove(&old));
            (old_tasker, old_ctrl, unused)
        };
        drop(retired);
        Ok(())
    }

    /// Update one task's displayed status during inter-segment preparation (e.g. launching the game).
    pub fn set_task_status(&self, selected_id: &str, status: &str, events: &crate::EventBus) {
        let updated = self
            .state
            .instances
            .lock()
            .ok()
            .and_then(|mut instances| {
                let runtime = instances.get_mut(&self.instance)?;
                if runtime.active_run.as_ref().map(|r| r.id.as_str()) != Some(self.id.as_str()) {
                    return None;
                }
                runtime
                    .task_run_state
                    .statuses
                    .insert(selected_id.to_owned(), status.to_owned());
                Some(())
            })
            .is_some();
        if updated {
            crate::emit_state_changed(events, &self.instance, "task-progress");
        }
    }

    /// Close out remaining segments when a multi-segment run stops or fails before submitting later segments.
    pub fn finalize_incomplete(
        &self,
        failed_selected_id: Option<&str>,
        stopped: bool,
        events: &crate::EventBus,
    ) {
        let finalized = self
            .state
            .instances
            .lock()
            .ok()
            .and_then(|mut instances| {
                let runtime = instances.get_mut(&self.instance)?;
                if runtime.active_run.as_ref().map(|r| r.id.as_str()) != Some(self.id.as_str()) {
                    return None;
                }
                runtime.remaining_segments = 0;
                runtime.preparing = false;
                if let Some(sel) = failed_selected_id {
                    runtime
                        .task_run_state
                        .statuses
                        .insert(sel.to_owned(), "failed".to_owned());
                }
                for status in runtime.task_run_state.statuses.values_mut() {
                    if status == "running" {
                        *status = "failed".to_owned();
                    } else if status == "pending" {
                        *status = if stopped {
                            "failed".to_owned()
                        } else {
                            "idle".to_owned()
                        };
                    }
                }
                runtime.task_run_state.overall_status = Some("Failed".to_owned());
                Some(())
            })
            .is_some();
        if finalized {
            if stopped {
                maapetit_telemetry::on_run_cancelled(&self.instance);
            } else {
                maapetit_telemetry::on_run_finished(&self.instance);
            }
            crate::emit_state_changed(events, &self.instance, "task-progress");
            crate::emit_state_changed(events, &self.instance, "tasks-completed");
        }
    }
}

impl Reservation {
    /// Install the one-shot handoff before acknowledging preparation.
    pub fn listen(&self) -> Result<tokio::sync::oneshot::Receiver<Prepared>, String> {
        let mut instances = self.state.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances
            .get_mut(&self.instance)
            .ok_or("Instance not found")?;
        if runtime.stop.requested() || runtime.pending.is_some() {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        runtime.pending = Some(tx);
        Ok(rx)
    }
}

impl MaaState {
    /// A stale preparation cannot submit work to a later reservation.
    pub fn submit_prepared(&self, run: &str, prepared: Prepared) -> Result<(), String> {
        let mut instances = self.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances
            .get_mut(&prepared.request.instance_id)
            .ok_or("Instance not found")?;
        if runtime.active_run.as_ref().map(|r| r.id.as_str()) != Some(run)
            || runtime.stop.requested()
        {
            return Err("MXU_PRE_ACTION_CANCELLED".into());
        }
        runtime
            .pending
            .take()
            .ok_or("任务已提交")?
            .send(prepared)
            .map_err(|_| "MXU_PRE_ACTION_CANCELLED".into())
    }

    /// Capture the cancellation signal before launching an external process.
    pub fn preparation_signal(
        &self,
        instance: &str,
        run: &str,
    ) -> Result<crate::StopSignal, String> {
        let instances = self.instances.lock().map_err(|e| e.to_string())?;
        let runtime = instances.get(instance).ok_or("Instance not found")?;
        runtime.check_setup(Some(run))?;
        Ok(runtime.stop.clone())
    }
}

/// Reserve exclusive installation while no run owns the framework.
pub fn try_begin_update_install(state: &MaaState) -> Result<bool, String> {
    let mut installing = state.installing.lock().map_err(|e| e.to_string())?;
    if *installing || has_running_tasks(state)? {
        return Ok(false);
    }
    *installing = true;
    Ok(true)
}

/// 释放更新安装锁的核心实现（不依赖 Tauri）。
pub fn end_update_install(state: &MaaState) -> Result<(), String> {
    *state.installing.lock().map_err(|e| e.to_string())? = false;
    Ok(())
}

/// 检查当前是否正处于更新安装阶段（供非阻断完整性复检跳过更新期）。
pub fn is_update_installing(state: &MaaState) -> bool {
    state.installing.lock().map(|guard| *guard).unwrap_or(false)
}

pub fn verify_update_restart(state: &MaaState) -> Result<(), String> {
    let installing = state.installing.lock().map_err(|e| e.to_string())?;
    if !*installing {
        return Err("更新安装锁已释放，已取消重启。".to_string());
    }
    if has_running_tasks(state)? {
        return Err("检测到任务正在运行，等待任务结束后再自动安装重启。".to_string());
    }
    Ok(())
}

/// Own the originally submitted IDs and native handles through result collection.
pub struct TaskGroup {
    jobs: Jobs,
    reservation: Reservation,
}

impl TaskGroup {
    /// Consuming the reservation prevents submitting a second group with it.
    pub async fn submit(
        reservation: Reservation,
        events: std::sync::Arc<crate::EventBus>,
        mut request: crate::TaskStart,
    ) -> Result<Self, String> {
        let is_continuation = !request.reset_state;
        if request.instance_id != reservation.instance {
            if is_continuation {
                reservation.finalize_incomplete(None, false, &events);
            }
            return Err("实例与预约不一致".into());
        }
        if let Err(err) = reservation.check() {
            if is_continuation {
                reservation.finalize_incomplete(None, true, &events);
            }
            return Err(err);
        }
        {
            let mut instances = reservation
                .state
                .instances
                .lock()
                .map_err(|e| e.to_string())?;
            let runtime = instances
                .get_mut(&reservation.instance)
                .ok_or("Instance not found")?;
            if let Err(err) = runtime.check_setup(Some(&reservation.id)) {
                drop(instances);
                if is_continuation {
                    let stopped = reservation.check().is_err();
                    reservation.finalize_incomplete(None, stopped, &events);
                }
                return Err(err);
            }
            runtime.preparing = false;
            runtime.connection = None;
        }
        request.pi_envs.get_or_insert_with(Default::default).insert(
            "PI_MAAPETIT_RUN_PLAN".into(),
            serde_json::json!({
                "schema_version":1, "id":reservation.id, "instance":reservation.instance,
                "entries":request.tasks.iter().map(|task|task.entry.as_str()).collect::<Vec<_>>()
            })
            .to_string(),
        );
        let jobs = match super::maa_agent::start_tasks(
            Arc::clone(&events),
            &reservation.state,
            request,
        )
        .await
        {
            Ok(jobs) => jobs,
            Err(error) => {
                if let Err(cleanup) =
                    super::maa_agent::stop_agent(&reservation.state, &reservation.instance)
                {
                    log::warn!("Agent cleanup failed: {cleanup}");
                }
                let cancelled = reservation.check();
                if is_continuation {
                    reservation.finalize_incomplete(None, cancelled.is_err(), &events);
                }
                cancelled?;
                return Err(error);
            }
        };
        Ok(Self { jobs, reservation })
    }

    /// Apply the host setting only to groups with accepted non-resident tasks.
    #[cfg(windows)]
    pub fn hold_power(&mut self, mode: Option<&str>) {
        if self.jobs.regular && !self.stopped() && self.running() {
            self.jobs.power = super::task_power::TaskPower::for_queue(mode);
        }
    }

    /// Release before waiting for native cancellation to settle.
    #[cfg(windows)]
    pub fn release_power(&mut self) {
        self.jobs.power = None;
    }

    /// IDs accepted by MaaFramework.
    pub fn ids(&self) -> &[i64] {
        &self.jobs.ids
    }
    /// Resolve a selected task against this reservation and native task status.
    pub fn running_task_id(&self, selected: &str) -> Option<i64> {
        let ids: Vec<_> = {
            let instances = self.reservation.state.instances.lock().ok()?;
            let runtime = instances.get(&self.reservation.instance)?;
            let run = runtime.active_run.as_ref()?;
            if run.id != self.reservation.id {
                return None;
            }
            runtime
                .task_run_state
                .mappings
                .iter()
                .filter_map(|(id, key)| (key == selected).then_some(*id))
                .collect()
        };
        let mut running = None;
        for id in ids {
            if matches!(
                TaskStatus::query(&self.jobs.tasker, id).ok()?,
                TaskStatus::Running
            ) && running.replace(id).is_some()
            {
                return None;
            }
        }
        running
    }

    /// Resolve native entries while the group still owns its tasker.
    pub fn ids_for_entries(&self, entries: &[&str]) -> Option<Vec<i64>> {
        let mut ids = Vec::new();
        for &id in self.ids() {
            let detail = self.jobs.tasker.get_task_detail(id).ok()??;
            if entries.contains(&detail.entry.as_str()) {
                ids.push(id);
            }
        }
        Some(ids)
    }

    /// Includes failed submissions, which have no native ID.
    pub fn expected(&self) -> usize {
        self.jobs.expected
    }
    /// Query this group's task IDs even if the instance has since been replaced.
    pub fn statuses(&self) -> Box<[TaskStatus]> {
        self.jobs
            .ids
            .iter()
            .map(|id| TaskStatus::query(&self.jobs.tasker, *id).unwrap_or(TaskStatus::Failed))
            .collect()
    }
    /// The stop signal is scoped to the original group.
    pub fn stopped(&self) -> bool {
        self.reservation.stop.requested()
    }
    pub fn exit_requested(&self) -> bool {
        self.reservation.stop.exit_requested()
    }
    /// Target this group's retained handle even when the requesting client disconnects.
    pub fn request_stop(&self) -> Result<(), String> {
        self.jobs
            .tasker
            .post_stop()
            .map(|_| ())
            .map_err(|e| e.to_string())
    }
    /// Pending tasks are included while the framework processes the queue.
    pub fn running(&mut self) -> bool {
        // Serialize the final running check with post_task, including late additions.
        let Some(ids) = self.reservation.finished_ids(&self.jobs.tasker) else {
            return true;
        };
        self.jobs.expected += ids.len().saturating_sub(self.jobs.ids.len());
        self.jobs.ids = ids;
        false
    }

    /// Release this segment's native tasker/power handles while preserving the active run reservation.
    pub fn into_reservation(self) -> Reservation {
        let Self { jobs, reservation } = self;
        drop(jobs);
        reservation
    }
}

#[cfg(test)]
mod update_activity_tests {
    use super::*;

    #[test]
    fn accepted_submission_survives_late_cleanup_before_receiver_polls() {
        let state = Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        let run = crate::ActiveRun {
            id: "run".into(),
            trigger: crate::RunTrigger::Manual,
            started_at: 42,
            policy: None,
        };
        let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
        let mut rx = permit.listen().unwrap();
        let (reply, _accepted) = tokio::sync::oneshot::channel();
        let request = crate::TaskStart {
            instance_id: "i".into(),
            tasks: vec![],
            agent_configs: None,
            cwd: String::new(),
            tcp_compat_mode: false,
            pi_envs: None,
            reset_state: true,
            controller_info: None,
            remaining_segments: 0,
            extra_pending_selected_ids: vec![],
            all_task_names: None,
        };
        state
            .submit_prepared("run", Prepared { request, reply, extra: None })
            .unwrap();
        use crate::StopReason::*;
        for reason in [PreparationFailed, PreparationCancelled, Expired] {
            assert_eq!(
                crate::request_stop(&state, "i", "run", reason).unwrap(),
                crate::StopOutcome::NoLongerActive
            );
        }
        permit.check().unwrap();
        assert_eq!(rx.try_recv().unwrap().request.instance_id, "i");
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::Requested
        );
    }

    #[test]
    fn preparation_is_visible_and_cancellable_before_a_native_task_exists() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        let run = crate::ActiveRun {
            id: "run".into(),
            trigger: crate::RunTrigger::Schedule,
            started_at: 42,
            policy: Some("daily".into()),
        };
        let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
        let snapshot = crate::get_instance_state(&state, "i").unwrap();
        assert!(snapshot.is_running && matches!(snapshot.phase, crate::RunPhase::Preparing));
        assert_eq!(snapshot.active_run.unwrap().id, "run");
        assert!(crate::destroy_resource(&state, "i", None).is_err());
        assert!(crate::destroy_instance(&state, "i").is_err());
        assert_eq!(
            crate::stop_task(&state, "i", "old").unwrap(),
            crate::StopOutcome::NoLongerActive
        );
        permit.check().unwrap();
        let signal = state.preparation_signal("i", "run").unwrap();
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::Requested
        );
        assert_eq!(
            crate::stop_task(&state, "i", "run").unwrap(),
            crate::StopOutcome::AlreadyStopping
        );
        assert!(signal.requested());
        assert!(permit.check().is_err());
        assert!(matches!(
            crate::get_instance_state(&state, "i").unwrap().phase,
            crate::RunPhase::Stopping
        ));
        drop(permit);
        assert!(matches!(
            crate::get_instance_state(&state, "i").unwrap().phase,
            crate::RunPhase::Idle
        ));
        assert!(try_begin_update_install(&state).unwrap());
    }

    #[test]
    fn connections_cannot_publish_after_replacement_stop_or_handover() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        let mut stale = state
            .instances
            .lock()
            .unwrap()
            .get_mut("i")
            .unwrap()
            .begin_connection(None)
            .unwrap();
        for id in ["first", "second"] {
            let run = crate::ActiveRun {
                id: id.into(),
                trigger: crate::RunTrigger::Manual,
                started_at: 0,
                policy: None,
            };
            let _permit = Reservation::acquire(&state, "i", run, &events).unwrap();
            {
                let mut instances = state.instances.lock().unwrap();
                let runtime = instances.get_mut("i").unwrap();
                assert!(runtime.check_setup(None).is_err());
                assert!(runtime.check_setup(Some("foreign")).is_err());
                let older = runtime.begin_connection(Some(id)).unwrap();
                let latest = runtime.begin_connection(Some(id)).unwrap();
                assert!(runtime.finish_connection(&stale).is_err());
                assert!(runtime.finish_connection(&older).is_err());
                runtime.finish_connection(&latest).unwrap();
                stale = runtime.begin_connection(Some(id)).unwrap();
            }
            crate::stop_task(&state, "i", id).unwrap();
            assert!(state
                .instances
                .lock()
                .unwrap()
                .get_mut("i")
                .unwrap()
                .finish_connection(&stale)
                .is_err());
        }
    }

    #[test]
    fn self_stop_only_accepts_a_task_owned_by_the_current_run() {
        let state = std::sync::Arc::new(MaaState::default());
        let events = crate::EventBus::new(8);
        crate::create_instance(&state, "i").unwrap();
        for task in [41, 42] {
            let run = crate::ActiveRun {
                id: task.to_string(),
                trigger: crate::RunTrigger::Manual,
                started_at: 0,
                policy: None,
            };
            let permit = Reservation::acquire(&state, "i", run, &events).unwrap();
            let signal = state.preparation_signal("i", &task.to_string()).unwrap();
            state
                .instances
                .lock()
                .unwrap()
                .get_mut("i")
                .unwrap()
                .task_run_state
                .register(task, None);
            assert!(!crate::stop_from_action(&state, "i", task - 1, true));
            permit.check().unwrap();
            assert!(crate::stop_from_action(&state, "i", task, true));
            assert!(signal.requested() && signal.exit_requested());
        }
    }

    #[test]
    fn update_install_and_task_start_are_mutually_exclusive() {
        let state = MaaState::default();
        let state = Arc::new(state);
        let events = crate::EventBus::new(8);
        let acquire = |id: &str| {
            Reservation::acquire(
                &state,
                id,
                crate::ActiveRun {
                    id: id.into(),
                    trigger: crate::RunTrigger::Manual,
                    started_at: 0,
                    policy: None,
                },
                &events,
            )
        };
        let first = acquire("a").unwrap();
        assert!(matches!(acquire("b"), Err(AdmissionError::Busy)));
        assert!(!state.instances.lock().unwrap().contains_key("b"));
        assert!(!try_begin_update_install(&state).unwrap());
        drop(first);
        assert!(try_begin_update_install(&state).unwrap());
        assert!(matches!(acquire("b"), Err(AdmissionError::Updating)));
        verify_update_restart(&state).unwrap();
        end_update_install(&state).unwrap();
        assert!(verify_update_restart(&state).is_err());
        drop(acquire("b").unwrap());
        state.runs.close();
        assert!(matches!(acquire("a"), Err(AdmissionError::Closing)));
    }
}
