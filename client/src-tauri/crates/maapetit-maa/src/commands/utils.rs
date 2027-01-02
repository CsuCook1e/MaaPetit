//! 辅助函数
//!
//! 提供路径处理和其他通用工具函数

use super::types::MaaState;
use crate::events::MaaCallbackEvent;
use crate::events::{CoreEvent, EventBus};
use std::sync::Arc;

/// 发送回调事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
pub fn emit_callback_event<S: Into<String>>(events: &EventBus, message: S, details: S) {
    events.emit(CoreEvent::MaaCallback(MaaCallbackEvent {
        instance_id: None,
        message: message.into(),
        details: details.into(),
    }));
}

/// 任务和节点回调可能早于前端的任务映射刷新，随原始消息传递所属实例。
pub fn emit_instance_callback(events: &EventBus, instance_id: &str, message: &str, details: &str) {
    events.emit(CoreEvent::MaaCallback(MaaCallbackEvent {
        instance_id: Some(instance_id.to_owned()),
        message: message.to_owned(),
        details: details.to_owned(),
    }));
}

/// 发送实例状态变更事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
///
/// 桌面端和 WebUI 端都会收到此事件，用于刷新 `isRunning`、连接状态等运行时信息。
pub fn emit_state_changed(events: &EventBus, instance_id: &str, kind: &str) {
    events.emit(CoreEvent::StateChanged {
        instance_id: instance_id.to_string(),
        kind: kind.to_string(),
    });
}

/// Maa 6.0 still emits the legacy terminal name for a cancelled task.
pub(crate) fn task_message<'a>(message: &'a str, details: &str) -> &'a str {
    if matches!(message, "Tasker.Task.Succeeded" | "Tasker.Task.Failed")
        && serde_json::from_str::<serde_json::Value>(details)
            .ok()
            .and_then(|v| v["status"].as_i64())
            == Some(i64::from(maa_framework::MaaStatus::CANCELLED.0))
    {
        "Tasker.Task.Cancelled"
    } else {
        message
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TaskEvent {
    Starting,
    Succeeded,
    Failed,
    Cancelled,
}

/// 处理 MaaFramework 任务回调，在 Rust 侧更新 TaskRunState（单一真相来源）
///
/// 应在 tasker sink 中调用，在 `emit_callback_event` 之前处理任务状态变更。
/// 负责跟踪 Tasker.Task.Starting / Succeeded / Failed，并在所有任务完成后
/// 更新 `overall_status` 并发射 `tasks-completed` 事件。
#[cfg(test)]
pub(super) fn handle_task_callback(
    maa_state: &Arc<MaaState>,
    events: &EventBus,
    instance_id: &str,
    message: &str,
    details: &str,
) {
    let _ = handle_task_callback_inner(maa_state, events, instance_id, message, details, None);
}

/// 带活跃 Sink 校验的回调入口：在持有 `instances` 锁期间复核当前 Tasker Sink 未被替换或摘除，
/// 彻底消除 `take_tasker()` 与回调之间的 TOCTOU 窗口。返回 `false` 表示该 Sink 已失活，调用方应放弃转发。
pub(super) fn handle_task_callback_for_sink(
    maa_state: &Arc<MaaState>,
    events: &EventBus,
    instance_id: &str,
    message: &str,
    details: &str,
    sink_active: &Arc<std::sync::atomic::AtomicBool>,
) -> bool {
    handle_task_callback_inner(
        maa_state,
        events,
        instance_id,
        message,
        details,
        Some(sink_active),
    )
}

fn handle_task_callback_inner(
    maa_state: &Arc<MaaState>,
    events: &EventBus,
    instance_id: &str,
    message: &str,
    details: &str,
    sink_active: Option<&Arc<std::sync::atomic::AtomicBool>>,
) -> bool {
    use TaskEvent::*;
    let original_event = match message {
        "Tasker.Task.Starting" => Starting,
        "Tasker.Task.Succeeded" => Succeeded,
        "Tasker.Task.Failed" => Failed,
        "Tasker.Task.Cancelled" => Cancelled,
        _ => {
            return sink_active
                .is_none_or(|active| active.load(std::sync::atomic::Ordering::Acquire));
        }
    };

    // 解析 task_id
    let task_id: i64 = match serde_json::from_str::<serde_json::Value>(details)
        .ok()
        .and_then(|v| v.get("task_id").and_then(|id| id.as_i64()))
    {
        Some(id) => id,
        None => {
            return sink_active
                .is_none_or(|active| active.load(std::sync::atomic::Ordering::Acquire));
        }
    };

    let mut event = original_event;
    let session;
    let all_done = {
        let mut instances = match maa_state.instances.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        let instance = match instances.get_mut(instance_id) {
            Some(i) => i,
            None => return false,
        };
        if let Some(active) = sink_active {
            if !active.load(std::sync::atomic::Ordering::Acquire)
                || !instance
                    .tasker_sink_active
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, active))
            {
                return false;
            }
        }
        let remaining_segments = instance.remaining_segments;
        let has_trailing_cleanup = instance.has_trailing_cleanup;
        let state = &mut instance.task_run_state;

        if !state.pending_task_ids.contains(&task_id) {
            return true;
        }
        if instance.stop.requested() {
            if event == Starting {
                return true;
            }
            event = Cancelled;
        }
        session = instance.sessions.get(&task_id).cloned();
        if event == Cancelled {
            if instance.stop.reason() == Some(crate::StopReason::ScheduledDeadline)
                && has_trailing_cleanup
            {
                // 定时截止触发体任务收尾，但队列末尾仍有清理分段（如 close_game）：
                // 严禁把定时截止升级为硬停 `User`，也不要清空清理任务状态或提前发射 `tasks-completed`。
                if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                    let status_str = if original_event == Succeeded {
                        "succeeded"
                    } else {
                        "failed"
                    };
                    state.statuses.insert(selected_id, status_str.to_string());
                }
                state.pending_task_ids.clear();
                false
            } else {
                // 仅在宿主尚未记录硬停或定时截止时，才将原生发起的取消记为 `StopReason::User`。
                if !instance.stop.hard_stopped() && !instance.stop.deadline_reached() {
                    instance.stop.set(crate::StopReason::User);
                }
                if instance.stop.hard_reason() == Some(crate::StopReason::CleanupTimeout) {
                    state.fail_unfinished();
                } else {
                    state.cancel_unfinished();
                }
                state.pending_task_ids.clear();
                true
            }
        } else if event == Starting {
            // 任务开始：定位该任务在队列中的索引，更新当前索引和状态
            if let Some(idx) = state.pending_task_ids.iter().position(|&id| id == task_id) {
                state.current_task_index = idx;
            }
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, "running".to_string());
            }
            false // 未完成
        } else {
            // 任务成功或失败
            let status_str = if event == Succeeded { "succeeded" } else { "failed" };
            if let Some(selected_id) = state.mappings.get(&task_id).cloned() {
                state.statuses.insert(selected_id, status_str.to_string());
            }

            // 检查所有已入队任务是否均已完成（存在待执行后续分段时暂不触发整轮完成；
            // 定时截止后跳过未执行的前置任务状态为 "idle"，同样视作已收口）
            let all_completed = remaining_segments == 0
                && state.pending_task_ids.iter().all(|id| {
                    state
                        .mappings
                        .get(id)
                        .and_then(|sel_id| state.statuses.get(sel_id))
                        .map(|s| s == "succeeded" || s == "failed" || s == "idle")
                        .unwrap_or(false)
                });

            if all_completed {
                let has_failed = state.statuses.values().any(|s| s == "failed");
                state.overall_status =
                    Some(if has_failed { "Failed" } else { "Succeeded" }.to_string());
            }

            all_completed
        }
    }; // 锁在此处释放

    // 遥测埋点（锁外调用，仅操作 telemetry 内部的 RUNS 锁）
    if event == Starting {
        maapetit_telemetry::on_task_start(instance_id, task_id);
    } else {
        if let Some(line) = maa_state.task_ended.get().and_then(|work| work(session.as_deref(), event == Cancelled)) {
            events.emit(CoreEvent::AgentOutput { instance_id: instance_id.to_owned(), stream: "stderr".to_owned(), line });
        }
        if event == Cancelled {
            // This closes the open child span with the same cancellation status.
            maapetit_telemetry::on_run_cancelled(instance_id);
        } else {
            maapetit_telemetry::on_task_finished(instance_id, task_id, event == Succeeded);
        }
        events.emit(CoreEvent::FishingStatsChanged);
        events.emit(CoreEvent::HarvestStatsChanged);
        events.emit(CoreEvent::RedeemCodesChanged);
        // It may have written the cooking record of the account.
        events.emit(CoreEvent::RecordsWritten);
    }
    if all_done && event != Cancelled {
        maapetit_telemetry::on_run_finished(instance_id);
    }

    // 通知前端刷新状态
    emit_state_changed(events, instance_id, "task-progress");
    if all_done {
        emit_state_changed(events, instance_id, "tasks-completed");
    }
    true
}

/// 发送配置变更事件（经统一事件总线分发到 WebSocket 与可选桌面宿主）
///
/// 各客户端收到后应重新拉取配置并 `importConfig`（需配合 `consumeSelfSave` 跳过自身触发）。
pub fn emit_config_changed(events: &EventBus, revision: u64, change: Option<String>) {
    events.emit(CoreEvent::ConfigChanged { revision, change });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_task_resets_unfinished_items_even_with_a_legacy_success_message() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        {
            let mut instances = state.instances.lock().unwrap();
            let run = &mut instances.entry("inst".into()).or_default().task_run_state;
            run.register(1, Some("first"));
            run.register(2, Some("next"));
        }
        let details = r#"{"task_id":1,"status":6000}"#;
        let msg = task_message("Tasker.Task.Succeeded", details);
        assert_eq!(msg, task_message("Tasker.Task.Failed", details));
        handle_task_callback(&state, &events, "inst", msg, details);
        let instances = state.instances.lock().unwrap();
        let run = &instances["inst"].task_run_state;
        assert!(run.statuses.values().all(|s| s == "idle"));
        assert!(run.overall_status.is_none());
    }

    #[test]
    fn stop_and_native_cancel_close_the_scan_once_in_either_order() {
        for stop_first in [true, false] {
            let state = Arc::new(MaaState::default());
            let events = EventBus::new(32);
            let run = crate::ActiveRun {
                id: "run".into(), trigger: crate::RunTrigger::Manual, started_at: 0, policy: None,
            };
            let permit = crate::Reservation::acquire(&state, "inst", run, &events).unwrap();
            {
                let mut instances = state.instances.lock().unwrap();
                let rt = instances.get_mut("inst").unwrap();
                rt.record_submitted_task(1, "Scan", r#"[{"Scan":{"custom_action_param":{"session":"s"}}}]"#);
                rt.task_run_state.register(1, Some("scan"));
                rt.task_run_state.register(2, Some("next"));
            }
            let receipts = Arc::new(std::sync::Mutex::new(Vec::new()));
            let out = receipts.clone();
            state.on_task_ended(move |session, stopped| {
                out.lock().unwrap().push((session.map(str::to_owned), stopped));
                None
            });
            let stop = || crate::stop_task(&state, "inst", "run").unwrap();
            let cancel = || handle_task_callback(&state, &events, "inst", "Tasker.Task.Cancelled", r#"{"task_id":1}"#);
            if stop_first { stop(); }
            cancel();
            if !stop_first { stop(); }
            cancel();
            assert!(permit.signal().requested());
            assert_eq!(*receipts.lock().unwrap(), [(Some("s".to_owned()), true)]);
            let instances = state.instances.lock().unwrap();
            let queue = &instances["inst"].task_run_state;
            assert!(queue.statuses.values().all(|s| s == "idle"));
            assert!(queue.overall_status.is_none());
        }
    }

    #[test]
    fn intermediate_segment_completion_does_not_emit_tasks_completed() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        let mut rx = events.subscribe();
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.entry("inst".into()).or_default();
            rt.remaining_segments = 1;
            rt.task_run_state.register(101, Some("t1"));
            rt.task_run_state
                .statuses
                .insert("t2".into(), "pending".into());
        }

        handle_task_callback(&state, &events, "inst", "Tasker.Task.Succeeded", r#"{"task_id":101}"#);

        let snap = state.instances.lock().unwrap();
        let trs = &snap.get("inst").unwrap().task_run_state;
        assert_eq!(trs.statuses.get("t1").map(String::as_str), Some("succeeded"));
        assert_eq!(trs.overall_status.as_deref(), Some("Running"));
        drop(snap);

        let mut emitted = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if let CoreEvent::StateChanged { kind, .. } = evt {
                emitted.push(kind);
            }
        }
        assert!(emitted.contains(&"task-progress".to_string()));
        assert!(!emitted.contains(&"tasks-completed".to_string()));

        // Final segment completion emits tasks-completed.
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.get_mut("inst").unwrap();
            rt.remaining_segments = 0;
            rt.task_run_state.register(102, Some("t2"));
        }
        handle_task_callback(&state, &events, "inst", "Tasker.Task.Succeeded", r#"{"task_id":102}"#);
        let mut final_emitted = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if let CoreEvent::StateChanged { kind, .. } = evt {
                final_emitted.push(kind);
            }
        }
        assert!(final_emitted.contains(&"tasks-completed".to_string()));
    }

    #[test]
    fn what_a_task_leaves_is_seen_to_before_anybody_hears_that_it_ended() {
        let (state, events) = (Arc::new(MaaState::default()), Arc::new(EventBus::new(16)));
        let stop = {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.entry("inst".into()).or_default();
            rt.record_submitted_task(101, "Scan", r#"[{}, {"Scan": {"custom_action_param": {"session": "of the scan"}}}]"#);
            rt.record_submitted_task(102, "Mail", "[]");
            rt.task_run_state.register(101, Some("t1"));
            rt.task_run_state.register(102, Some("t2"));
            rt.stop.clone()
        };
        let mut heard = events.subscribe();
        let told = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (notes, before) = (told.clone(), std::sync::Mutex::new(events.subscribe()));
        state.on_task_ended(move |session, stopped| {
            let quiet = before.lock().unwrap().try_recv().is_err();
            notes.lock().unwrap().push((session.map(str::to_owned), stopped, quiet));
            session.map(|session| format!("nothing {session} was saved"))
        });
        let report = |message: &str, id: i64| {
            handle_task_callback(&state, &events, "inst", message, &format!(r#"{{"task_id":{id}}}"#));
        };
        report("Tasker.Task.Succeeded", 101);
        assert_eq!(*told.lock().unwrap(), [(Some("of the scan".to_owned()), false, true)]);
        let first = heard.try_recv().unwrap();
        let said = |event: &CoreEvent| matches!(event, CoreEvent::AgentOutput { line, instance_id, .. } if line == "nothing of the scan was saved" && instance_id == "inst");
        assert!(said(&first), "in the log of its run: {first:?}");
        // The pages read their records again when they hear this, and nothing else tells them to: the callback by which they hear that the
        // task has ended is only passed on after it (`add_sink` in `maa_agent/lifecycle.rs`).
        let mut written = || std::iter::from_fn(|| heard.try_recv().ok()).filter(|event| matches!(event, CoreEvent::RecordsWritten)).count();
        assert_eq!(written(), 1);
        report("Tasker.Task.Starting", 102);
        report("Tasker.Task.Failed", 999); // not one of this queue
        assert_eq!((told.lock().unwrap().len(), written()), (1, 0));
        stop.set(crate::StopReason::User);
        report("Tasker.Task.Failed", 102);
        assert_eq!(written(), 1, "also of one that failed, or was stopped");
        let told = told.lock().unwrap();
        assert_eq!((&told[1].0, told[1].1), (&None, true), "a stop is told of the task it stopped");
    }

    #[test]
    fn a_page_opened_during_a_run_is_told_which_report_is_of_that_run() {
        let (state, events) = (Arc::new(MaaState::default()), EventBus::new(16));
        let begin = |id: &str| {
            let run = crate::ActiveRun { id: id.into(), trigger: crate::RunTrigger::Manual, started_at: 0, policy: None };
            crate::Reservation::acquire(&state, "inst", run, &events).unwrap()
        };
        let session = || crate::get_instance_state(&state, "inst").unwrap().session;

        let scan = begin("scan");
        assert_eq!(session(), None, "it still looks for the game, and the last report is of a run before");
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.get_mut("inst").unwrap();
            rt.record_submitted_task(101, "Scan", r#"[{"Scan": {"custom_action_param": {"session": "of the scan"}}}]"#);
            rt.task_run_state.register(101, Some("t1"));
        }
        assert_eq!(session().as_deref(), Some("of the scan"));
        handle_task_callback(&state, &events, "inst", "Tasker.Task.Succeeded", r#"{"task_id":101}"#);
        assert_eq!(session().as_deref(), Some("of the scan"), "the task has ended, the run has not");
        drop(scan);
        assert_eq!(session(), None);
        let _next = begin("next");
        assert_eq!(session(), None);
    }

    #[test]
    fn partial_post_task_failure_marks_failed_and_prevents_succeeded_overall_status() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.entry("inst".into()).or_default();
            // Continuation segment: mid-queue start_game was running, follow-up task was pending.
            rt.remaining_segments = 0;
            rt.task_run_state
                .statuses
                .insert("t-sg".into(), "running".into());
            rt.task_run_state
                .statuses
                .insert("t-after".into(), "pending".into());
            // Suppose start_game failed post_task (Err or job.id == 0), while t-after posted.
            rt.task_run_state.mark_submission_failed(Some("t-sg"));
            rt.task_run_state.register(202, Some("t-after"));
        }

        handle_task_callback(
            &state,
            &events,
            "inst",
            "Tasker.Task.Succeeded",
            r#"{"task_id":202}"#,
        );

        let snap = state.instances.lock().unwrap();
        let trs = &snap.get("inst").unwrap().task_run_state;
        assert_eq!(trs.statuses.get("t-sg").map(String::as_str), Some("failed"));
        assert_eq!(
            trs.statuses.get("t-after").map(String::as_str),
            Some("succeeded")
        );
        assert_eq!(trs.overall_status.as_deref(), Some("Failed"));
    }

    #[test]
    fn skipped_idle_body_tasks_allow_trailing_cleanup_to_complete_run() {
        for (body_status, expected_overall) in [("succeeded", "Succeeded"), ("failed", "Failed")] {
            let state = Arc::new(MaaState::default());
            let events = EventBus::new(16);
            let mut rx = events.subscribe();
            {
                let mut instances = state.instances.lock().unwrap();
                let rt = instances.entry("inst".into()).or_default();
                rt.remaining_segments = 0;
                rt.task_run_state.register(101, Some("t-start"));
                rt.task_run_state.register(102, Some("t-body"));
                rt.task_run_state.register(103, Some("t-skipped"));
                rt.task_run_state.register(104, Some("t-close"));
                rt.task_run_state
                    .statuses
                    .insert("t-start".into(), "succeeded".into());
                rt.task_run_state
                    .statuses
                    .insert("t-body".into(), body_status.into());
                rt.task_run_state
                    .statuses
                    .insert("t-skipped".into(), "idle".into());
            }

            handle_task_callback(
                &state,
                &events,
                "inst",
                "Tasker.Task.Starting",
                r#"{"task_id":104}"#,
            );
            handle_task_callback(
                &state,
                &events,
                "inst",
                "Tasker.Task.Succeeded",
                r#"{"task_id":104}"#,
            );

            let snap = state.instances.lock().unwrap();
            let trs = &snap.get("inst").unwrap().task_run_state;
            assert_eq!(
                trs.statuses.get("t-close").map(String::as_str),
                Some("succeeded")
            );
            assert_eq!(
                trs.statuses.get("t-skipped").map(String::as_str),
                Some("idle")
            );
            assert_eq!(trs.overall_status.as_deref(), Some(expected_overall));
            drop(snap);

            let mut emitted = Vec::new();
            while let Ok(evt) = rx.try_recv() {
                if let CoreEvent::StateChanged { kind, .. } = evt {
                    emitted.push(kind);
                }
            }
            assert!(emitted.contains(&"tasks-completed".to_string()));
        }
    }

    #[test]
    fn scheduled_deadline_body_callback_does_not_escalate_to_hard_stop_and_preserves_cleanup() {
        for (native_msg, expected_body_status, expected_final_overall) in [
            ("Tasker.Task.Failed", "failed", "Failed"),
            ("Tasker.Task.Cancelled", "failed", "Failed"),
            ("Tasker.Task.Succeeded", "succeeded", "Succeeded"),
        ] {
            let state = Arc::new(MaaState::default());
            let events = EventBus::new(32);
            let mut rx = events.subscribe();
            let run = crate::ActiveRun {
                id: "sched-cb".into(),
                trigger: crate::RunTrigger::Schedule,
                started_at: 100,
                policy: Some("night".into()),
            };
            let permit = crate::Reservation::acquire(&state, "inst", run, &events).unwrap();
            {
                let mut instances = state.instances.lock().unwrap();
                let rt = instances.get_mut("inst").unwrap();
                rt.preparing = false;
                rt.remaining_segments = 1;
                rt.has_trailing_cleanup = true;
                rt.task_run_state.register(101, Some("t-body"));
                rt.task_run_state.register(102, Some("t-mid"));
                rt.task_run_state
                    .statuses
                    .insert("t-body".into(), "running".into());
                rt.task_run_state
                    .statuses
                    .insert("t-close".into(), "pending".into());
                rt.task_run_state.overall_status = Some("Running".into());
            }

            assert_eq!(
                crate::stop_scheduled_task(&state, "inst", "sched-cb").unwrap(),
                crate::StopOutcome::Requested
            );
            assert!(permit.signal().deadline_reached());
            assert!(!permit.signal().hard_stopped());
            while rx.try_recv().is_ok() {}

            // Native body task callback after scheduled deadline MUST NOT promote deadline to
            // hard `User` stop, MUST preserve trailing cleanup as "pending", and MUST NOT emit
            // premature `tasks-completed`.
            handle_task_callback(&state, &events, "inst", native_msg, r#"{"task_id":101}"#);

            assert!(
                !permit.signal().hard_stopped(),
                "deadline callback ({native_msg}) must never escalate to hard stop"
            );
            assert_eq!(
                permit.signal().reason(),
                Some(crate::StopReason::ScheduledDeadline)
            );
            let snap = crate::get_instance_state(&state, "inst").unwrap();
            assert_eq!(
                snap.task_run_state.statuses.get("t-body").map(String::as_str),
                Some(expected_body_status)
            );
            assert_eq!(
                snap.task_run_state.statuses.get("t-close").map(String::as_str),
                Some("pending")
            );
            assert_eq!(snap.task_run_state.overall_status.as_deref(), Some("Running"));
            let mut body_events = Vec::new();
            while let Ok(evt) = rx.try_recv() {
                if let CoreEvent::StateChanged { kind, .. } = evt {
                    body_events.push(kind);
                }
            }
            assert!(body_events.contains(&"task-progress".to_string()));
            assert!(!body_events.contains(&"tasks-completed".to_string()));

            // Transition to trailing cleanup segment and complete close_game normally.
            permit
                .begin_cleanup_segment(&[Some("t-close")], &events)
                .unwrap();
            {
                let mut instances = state.instances.lock().unwrap();
                let rt = instances.get_mut("inst").unwrap();
                rt.remaining_segments = 0;
                rt.task_run_state.register(201, Some("t-close"));
            }
            while rx.try_recv().is_ok() {}

            handle_task_callback(
                &state,
                &events,
                "inst",
                "Tasker.Task.Starting",
                r#"{"task_id":201}"#,
            );
            handle_task_callback(
                &state,
                &events,
                "inst",
                "Tasker.Task.Succeeded",
                r#"{"task_id":201}"#,
            );

            let final_snap = crate::get_instance_state(&state, "inst").unwrap();
            assert_eq!(
                final_snap.task_run_state.statuses.get("t-mid").map(String::as_str),
                Some("idle")
            );
            assert_eq!(
                final_snap.task_run_state.statuses.get("t-close").map(String::as_str),
                Some("succeeded")
            );
            assert_eq!(
                final_snap.task_run_state.overall_status.as_deref(),
                Some(expected_final_overall)
            );
            let mut cleanup_events = Vec::new();
            while let Ok(evt) = rx.try_recv() {
                if let CoreEvent::StateChanged { kind, .. } = evt {
                    cleanup_events.push(kind);
                }
            }
            assert!(cleanup_events.contains(&"tasks-completed".to_string()));
        }

        // Subsequent manual stop during cleanup still escalates cleanly to `User` hard stop.
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(32);
        let run = crate::ActiveRun {
            id: "sched-cb-manual".into(),
            trigger: crate::RunTrigger::Schedule,
            started_at: 200,
            policy: Some("night".into()),
        };
        let permit = crate::Reservation::acquire(&state, "inst", run, &events).unwrap();
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.get_mut("inst").unwrap();
            rt.preparing = false;
            rt.remaining_segments = 1;
            rt.has_trailing_cleanup = true;
            rt.task_run_state.register(101, Some("t-body"));
            rt.task_run_state
                .statuses
                .insert("t-close".into(), "pending".into());
            rt.task_run_state.overall_status = Some("Running".into());
        }
        crate::stop_scheduled_task(&state, "inst", "sched-cb-manual").unwrap();
        handle_task_callback(
            &state,
            &events,
            "inst",
            "Tasker.Task.Failed",
            r#"{"task_id":101}"#,
        );
        assert!(!permit.signal().hard_stopped());
        permit
            .begin_cleanup_segment(&[Some("t-close")], &events)
            .unwrap();
        assert_eq!(
            crate::stop_task(&state, "inst", "sched-cb-manual").unwrap(),
            crate::StopOutcome::Requested
        );
        assert!(permit.signal().hard_stopped());
        assert_eq!(permit.signal().hard_reason(), Some(crate::StopReason::User));
    }

    #[test]
    fn non_cleanup_scheduled_deadline_cancels_unfinished_to_idle_and_does_not_set_user_reason() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        let run = crate::ActiveRun {
            id: "sched-plain".into(),
            trigger: crate::RunTrigger::Schedule,
            started_at: 300,
            policy: Some("night".into()),
        };
        let permit = crate::Reservation::acquire(&state, "inst", run, &events).unwrap();
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.get_mut("inst").unwrap();
            rt.preparing = false;
            rt.has_trailing_cleanup = false;
            rt.task_run_state.register(101, Some("t-body"));
            rt.task_run_state
                .statuses
                .insert("t-body".into(), "running".into());
            rt.task_run_state.overall_status = Some("Running".into());
        }

        assert_eq!(
            crate::stop_scheduled_task(&state, "inst", "sched-plain").unwrap(),
            crate::StopOutcome::Requested
        );
        let snap = crate::get_instance_state(&state, "inst").unwrap();
        assert_eq!(
            snap.task_run_state.statuses.get("t-body").map(String::as_str),
            Some("idle")
        );
        assert_eq!(snap.task_run_state.overall_status.as_deref(), None);

        handle_task_callback(
            &state,
            &events,
            "inst",
            "Tasker.Task.Failed",
            r#"{"task_id":101}"#,
        );
        assert!(!permit.signal().hard_stopped());
        assert_eq!(
            permit.signal().reason(),
            Some(crate::StopReason::ScheduledDeadline)
        );
        let snap_after = crate::get_instance_state(&state, "inst").unwrap();
        assert_eq!(
            snap_after
                .task_run_state
                .statuses
                .get("t-body")
                .map(String::as_str),
            Some("idle")
        );
        assert_eq!(snap_after.task_run_state.overall_status.as_deref(), None);
    }

    #[test]
    fn stale_or_replaced_tasker_sink_callback_is_rejected_under_lock() {
        let state = Arc::new(MaaState::default());
        let events = EventBus::new(16);
        let stale_flag = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let active_flag = Arc::new(std::sync::atomic::AtomicBool::new(true));
        {
            let mut instances = state.instances.lock().unwrap();
            let rt = instances.entry("inst".into()).or_default();
            rt.tasker_sink_active = Some(Arc::clone(&active_flag));
            rt.task_run_state.register(101, Some("t1"));
            rt.task_run_state
                .statuses
                .insert("t1".into(), "running".into());
        }

        // Even if a stale sink's flag is still true (or flipped to false), a replaced sink
        // fails `Arc::ptr_eq` under the lock and cannot mutate the successor run's state.
        assert!(!handle_task_callback_for_sink(
            &state,
            &events,
            "inst",
            "Tasker.Task.Failed",
            r#"{"task_id":101}"#,
            &stale_flag,
        ));
        let snap = crate::get_instance_state(&state, "inst").unwrap();
        assert_eq!(
            snap.task_run_state.statuses.get("t1").map(String::as_str),
            Some("running")
        );

        // The currently attached sink succeeds.
        assert!(handle_task_callback_for_sink(
            &state,
            &events,
            "inst",
            "Tasker.Task.Succeeded",
            r#"{"task_id":101}"#,
            &active_flag,
        ));
        let snap_after = crate::get_instance_state(&state, "inst").unwrap();
        assert_eq!(
            snap_after
                .task_run_state
                .statuses
                .get("t1")
                .map(String::as_str),
            Some("succeeded")
        );
    }
}
