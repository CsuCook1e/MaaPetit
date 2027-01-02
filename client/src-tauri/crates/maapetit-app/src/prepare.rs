//! Launch only an action already registered locally or declared by the project.
use super::{
    options::{
        is_close_game_task_config, is_start_game_task_config, is_start_game_task_name, items,
        LaunchSpec, Options, START_GAME_ENTRY, START_GAME_TASK_NAME,
    },
    Continuation,
};
use maapetit_config::{AppConfigState, Snapshot};
use maapetit_maa::{self as maa, EventBus, MaaState};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

/// Action configuration is read exclusively from the original host snapshot.
pub async fn action(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    key: &str,
) -> Result<i32, String> {
    let snapshot = project.snapshot();
    let saved = items(&snapshot.value["instances"])
        .iter()
        .find(|v| v["id"] == id)
        .ok_or("未知实例")?;
    let action = items(&saved["preActions"])
        .iter()
        .find(|v| v["id"] == key && v["enabled"] == true)
        .ok_or("前置程序未登记或未启用")?;
    run_action(project, maa, id, run, action).await
}

async fn run_action(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    action: &Value,
) -> Result<i32, String> {
    let program = action["program"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or("缺少前置程序")?;
    if action["skipIfRunning"] == true && maapetit_platform::check_process_running(program) {
        return Ok(0);
    }
    maapetit_core::run_action(
        maa.preparation_signal(id, run)?,
        id.into(),
        program.into(),
        maapetit_config::action_arguments(
            project.loaded_project_name().unwrap_or_default(),
            action["args"].as_str().unwrap_or_default(),
        )?,
        Some(project.base().to_string_lossy().into_owned()),
        action["waitForExit"].as_bool().unwrap_or(true),
        action["useCmd"].as_bool(),
    )
    .await
}

/// Build official launcher arguments without accepting program paths or command lines from HTTP.
pub async fn start_game(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    timeout: u16,
    task_id: Option<&str>,
) -> Result<i32, String> {
    let snapshot = project.snapshot();
    let instance = items(&snapshot.value["instances"])
        .iter()
        .find(|v| v["id"] == id)
        .ok_or("未知实例")?;
    let path = find_saved_start_game_path(instance, task_id);
    let spec = LaunchSpec {
        path,
        timeout,
        selected_task_id: task_id.map(str::to_owned),
    };
    launch_game(project, maa, id, run, &spec).await
}

fn find_saved_start_game_task<'a>(
    instance: &'a Value,
    task_id: Option<&str>,
) -> Option<&'a Value> {
    let tasks = items(&instance["tasks"]);
    task_id
        .and_then(|id| {
            tasks.iter().find(|task| {
                task["id"].as_str() == Some(id)
                    && task["taskName"]
                        .as_str()
                        .is_some_and(is_start_game_task_name)
            })
        })
        .or_else(|| {
            tasks.iter().find(|task| {
                task["taskName"]
                    .as_str()
                    .is_some_and(is_start_game_task_name)
            })
        })
}

fn find_saved_start_game_path(instance: &Value, task_id: Option<&str>) -> String {
    find_saved_start_game_task(instance, task_id)
        .and_then(|t| t["optionValues"]["StartGameProgram"]["values"]["path"].as_str())
        .unwrap_or_default()
        .to_owned()
}

fn parse_timeout_from_override(override_json: &str) -> Result<Option<i64>, String> {
    if override_json.trim().is_empty() {
        return Ok(None);
    }
    let parsed: Value = serde_json::from_str(override_json).map_err(|e| e.to_string())?;
    let extract = |obj: &Value| -> Option<Result<Option<i64>, String>> {
        let raw = obj
            .get(START_GAME_ENTRY)?
            .get("custom_action_param")?
            .get("timeout")?;
        if raw.is_null() {
            return Some(Ok(None));
        }
        if let Some(n) = raw.as_i64() {
            return Some(Ok(Some(n)));
        }
        if raw.as_u64().is_some() {
            return Some(Err("启动等待时间超出范围".into()));
        }
        if let Some(s) = raw.as_str() {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Some(Ok(None));
            }
            return Some(
                trimmed
                    .parse::<i64>()
                    .map(Some)
                    .map_err(|_| "无效启动等待时间".into()),
            );
        }
        Some(Err("无效启动等待时间".into()))
    };
    match &parsed {
        Value::Object(_) => extract(&parsed).unwrap_or(Ok(None)),
        Value::Array(list) => list.iter().rev().find_map(extract).unwrap_or(Ok(None)),
        _ => Ok(None),
    }
}

fn resolve_interactive_launch_spec(
    instance: &Value,
    task: &maa::TaskConfig,
) -> Result<LaunchSpec, String> {
    let saved_task = find_saved_start_game_task(instance, task.selected_task_id.as_deref());
    let path = saved_task
        .and_then(|t| t["optionValues"]["StartGameProgram"]["values"]["path"].as_str())
        .unwrap_or_default()
        .to_owned();
    let raw_timeout = match parse_timeout_from_override(&task.pipeline_override)? {
        Some(n) => Some(n),
        None => saved_task
            .and_then(|t| t["optionValues"]["StartGameTimeout"]["values"]["seconds"].as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.parse::<i64>().map_err(|_| "无效启动等待时间".to_owned()))
            .transpose()?,
    };
    let timeout = raw_timeout.unwrap_or(900);
    if !(30..=900).contains(&timeout) {
        return Err("启动等待时间超出范围".into());
    }
    let timeout = u16::try_from(timeout).map_err(|_| "启动等待时间超出范围".to_owned())?;
    Ok(LaunchSpec {
        path,
        timeout,
        selected_task_id: task.selected_task_id.clone(),
    })
}

pub(super) async fn launch_game(
    project: &AppConfigState,
    maa: &MaaState,
    id: &str,
    run: &str,
    spec: &LaunchSpec,
) -> Result<i32, String> {
    if !(30..=900).contains(&spec.timeout) {
        return Err("启动等待时间超出范围".into());
    }
    let pi = project.project().ok_or("项目未加载")?;
    let (exec, mut args, cancel_on_stop) = if let Some(launch) = pi
        .pre_tasks
        .iter()
        .find(|def| def["name"] == START_GAME_TASK_NAME)
    {
        let args = items(&launch["args"])
            .iter()
            .map(|v| v.as_str().map(str::to_owned).ok_or("无效启动参数"))
            .collect::<Result<Vec<_>, _>>()?;
        let exec = launch["exec"].as_str().ok_or("无效启动程序")?.to_owned();
        (exec, args, launch["cancel_on_stop"].as_bool())
    } else if pi
        .tasks
        .iter()
        .any(|def| def["name"] == START_GAME_TASK_NAME)
    {
        let exec = super::project_agents(pi.agents)
            .ok()
            .and_then(|agents| agents.into_iter().next().map(|a| a.child_exec))
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "./python/python.exe".to_owned());
        (
            exec,
            vec!["-m".to_owned(), "maapetit.agent.start_game".to_owned()],
            Some(true),
        )
    } else {
        return Err("项目未声明启动任务".into());
    };
    args.push(
        json!({
            "StartGameProgram": {"path": spec.path},
            "StartGameTimeout": {"seconds": spec.timeout.to_string()}
        })
        .to_string(),
    );
    maapetit_core::run_pretask(
        maa.preparation_signal(id, run)?,
        id.into(),
        exec,
        args,
        Some(project.base().to_string_lossy().into_owned()),
        cancel_on_stop,
    )
    .await
}

/// Resolve a declared controller or resource without accepting client-supplied paths.
fn named<'a>(candidates: &'a [Value], name: &Value) -> Result<&'a Value, String> {
    let selected = match name.as_str().filter(|s| !s.is_empty()) {
        Some(key) => candidates.iter().find(|v| v["name"] == key),
        None => candidates.first(),
    };
    selected.ok_or_else(|| format!("未找到项目定义 {name}"))
}

/// For scheduled runs with an end deadline, peel any trailing `close_game` task(s)
/// into a dedicated cleanup segment so a deadline cutoff stops body work without
/// preventing the game from closing cleanly.
/// Returns `(trailing_cleanup, first_is_cleanup_only)`.
fn split_trailing_cleanup(
    first_tasks: &mut Vec<maa::TaskConfig>,
    continuations: &mut [Continuation],
) -> (Vec<maa::TaskConfig>, bool) {
    if let Some(last) = continuations.last_mut() {
        let suffix_start = last
            .tasks
            .iter()
            .rposition(|task| !is_close_game_task_config(task))
            .map_or(0, |idx| idx + 1);
        if suffix_start > 0 && suffix_start < last.tasks.len() {
            return (last.tasks.split_off(suffix_start), false);
        }
        return (Vec::new(), false);
    }
    let suffix_start = first_tasks
        .iter()
        .rposition(|task| !is_close_game_task_config(task))
        .map_or(0, |idx| idx + 1);
    if suffix_start == 0 {
        return (Vec::new(), !first_tasks.is_empty());
    }
    if suffix_start < first_tasks.len() {
        return (first_tasks.split_off(suffix_start), false);
    }
    (Vec::new(), false)
}

struct SplitQueue {
    first_tasks: Vec<maa::TaskConfig>,
    continuations: Vec<Continuation>,
    reconnect: Option<ReconnectContext>,
}

/// All effects of one preparation use the same immutable selection and action arguments.
pub(super) struct Saved<'a> {
    store: &'a AppConfigState,
    snapshot: &'a Snapshot,
    id: &'a str,
    instance: &'a Value,
    options: Options<'a>,
}

impl<'a> Saved<'a> {
    pub(super) fn resolve(
        store: &'a AppConfigState,
        snapshot: &'a Snapshot,
        id: &'a str,
    ) -> Result<Self, String> {
        let project = store.project().ok_or("项目尚未加载")?;
        let config = &snapshot.value;
        let instance = items(&config["instances"])
            .iter()
            .find(|v| v["id"] == id)
            .ok_or("实例已移除")?;
        if instance["preAction"]["enabled"] == true && !instance["preActions"].is_array() {
            return Err("前置操作需要桌面确认".into());
        }
        let controller = named(project.controllers, &instance["controllerName"])?;
        let resource = named(project.resources, &instance["resourceName"])?;
        Ok(Self {
            store,
            snapshot,
            id,
            instance,
            options: Options {
                project,
                controller,
                resource,
                global: &config["globalOptionValues"],
            },
        })
    }

    fn agents(&self) -> Result<Vec<maa::AgentConfig>, String> {
        Ok(super::project_agents(self.options.project.agents)?)
    }

    fn queue(&self, selected: Option<&[String]>) -> Result<super::options::Queue, String> {
        self.options.compile(self.instance, selected)
    }

    fn environment(
        &self,
        maa: &MaaState,
    ) -> Result<std::collections::HashMap<String, String>, String> {
        let locale = super::pi::language(self.snapshot.value["settings"]["language"].as_str());
        let mut env = super::pi::environment(
            maa,
            locale,
            self.store.translation_for(locale),
            self.options.controller,
            self.options.resource,
            self.options.project.version,
        )?;
        for (key, value) in maapetit_maa::selected_window_env(
            self.options.controller["type"].as_str(),
            &self.snapshot.value["settings"],
        ) {
            env.insert(key, value);
        }
        Ok(env)
    }

    fn split_queue_segments(&self, queue: super::options::Queue) -> Result<SplitQueue, String> {
        let mut segments = queue.segments.into_iter();
        let Some(first_seg) = segments.next() else {
            return Err("实例和任务不能为空".into());
        };
        let mut continuations = Vec::new();
        for seg in segments {
            let launch = seg.launch.ok_or("分段缺少启动配置")?;
            continuations.push(Continuation {
                launch,
                tasks: seg.tasks,
            });
        }
        let reconnect = (!continuations.is_empty())
            .then(|| self.reconnect_context())
            .transpose()?;
        Ok(SplitQueue {
            first_tasks: first_seg.tasks,
            continuations,
            reconnect,
        })
    }

    fn build_interactive_plan(
        &self,
        mut request: maa::TaskStart,
        pi_envs: std::collections::HashMap<String, String>,
    ) -> Result<super::RunPlan, String> {
        request.pi_envs = Some(pi_envs);
        // Saved runs use the same project defaults as schedules. Explicit requests
        // still go through the allowlist in RunPlan::parse.
        if request.agent_configs.is_none() {
            request.agent_configs = Some(self.agents()?);
        }
        let ids = request
            .tasks
            .iter()
            .map(|task| task.selected_task_id.clone().ok_or("缺少任务标识"))
            .collect::<Result<Vec<_>, _>>()?;
        let mut queue = self.queue(Some(&ids))?;
        if request.tasks.len() != queue.total_tasks() {
            return Err("所选任务顺序或入口已变化".into());
        }
        for (target, compiled) in request.tasks.iter_mut().zip(queue.all_tasks_mut()) {
            if target.selected_task_id != compiled.selected_task_id
                || target.entry != compiled.entry
            {
                return Err("所选任务顺序或入口已变化".into());
            }
            compiled.options = target.options.take();
        }
        let split = self.split_queue_segments(queue)?;
        request.tasks = split.first_tasks;
        super::RunPlan::parse_segments(
            self.store,
            request,
            split.continuations,
            split.reconnect,
            Vec::new(),
        )
    }

    pub(super) fn scheduled_start(
        &self,
        maa: &MaaState,
        has_deadline: bool,
    ) -> Result<(super::RunPlan, Option<LaunchSpec>), String> {
        let pi_envs = self.environment(maa)?;
        self.build_scheduled_plan(pi_envs, has_deadline)
    }

    fn build_scheduled_plan(
        &self,
        pi_envs: std::collections::HashMap<String, String>,
        has_deadline: bool,
    ) -> Result<(super::RunPlan, Option<LaunchSpec>), String> {
        let project = self.options.project;
        let config = &self.snapshot.value;
        let reminders = super::preflight::reminders(
            project.options,
            &config["globalOptionValues"]["GameKeysMove"],
            items(&self.instance["tasks"]),
        );
        if !reminders.is_empty() {
            return Err(format!("运行前检查需要确认: {reminders:?}"));
        }
        let queue = self.queue(None)?;
        let first_launch = queue.first_launch().cloned();
        let mut split = self.split_queue_segments(queue)?;
        let (trailing_cleanup, is_cleanup_segment) = if has_deadline {
            split_trailing_cleanup(&mut split.first_tasks, &mut split.continuations)
        } else {
            (Vec::new(), false)
        };
        let request = maa::TaskStart {
            instance_id: self.id.to_owned(),
            tasks: split.first_tasks,
            agent_configs: Some(self.agents()?),
            cwd: String::new(),
            tcp_compat_mode: config["settings"]["tcpCompatMode"] == true,
            pi_envs: Some(pi_envs),
            reset_state: true,
            controller_info: None,
            remaining_segments: 0,
            has_trailing_cleanup: false,
            is_cleanup_segment,
            extra_pending_selected_ids: Vec::new(),
            all_task_names: None,
        };
        let plan = super::RunPlan::parse_segments(
            self.store,
            request,
            split.continuations,
            split.reconnect,
            trailing_cleanup,
        )?;
        Ok((plan, first_launch))
    }

    pub(super) fn check_current(&self) -> Result<(), String> {
        let latest = self.store.snapshot();
        if latest.revision != self.snapshot.revision
            && (items(&latest.value["instances"])
                .iter()
                .find(|v| v["id"] == self.id)
                .is_none_or(|current| !same_run_config(self.instance, current))
                || latest.value["globalOptionValues"] != *self.options.global
                || latest.value["settings"]["tcpCompatMode"]
                    != self.snapshot.value["settings"]["tcpCompatMode"]
                || latest.value["settings"]["win32CaptureCompatibility"]
                    != self.snapshot.value["settings"]["win32CaptureCompatibility"])
        {
            return Err("加载期间配置已变化".into());
        }
        super::device::check(self.options.controller)
    }

    /// Resource identity includes the controller overlays, in submission order.
    pub(super) fn resource_paths(&self) -> Result<Vec<String>, String> {
        let resource = self.options.resource;
        let controller = self.options.controller;
        let paths = items(&resource["path"])
            .iter()
            .chain(items(&controller["attach_resource_path"]))
            .map(|path| {
                path.as_str()
                    .map(|v| self.store.base().join(v).to_string_lossy().into_owned())
                    .ok_or("无效的项目资源路径")
            })
            .collect::<Result<Vec<_>, _>>()?;
        if paths.is_empty() {
            return Err("项目缺少资源路径".into());
        }
        Ok(paths)
    }

    /// Immutable reconnect snapshot used by mid-queue `start_game` continuations.
    pub(super) fn reconnect_context(&self) -> Result<ReconnectContext, String> {
        Ok(ReconnectContext {
            controller: self.options.controller.clone(),
            saved_device: self.instance["savedDevice"].clone(),
            settings: self.snapshot.value["settings"].clone(),
            resource_paths: self.resource_paths()?,
        })
    }

    pub(super) async fn connect(
        &self,
        maa: &Arc<MaaState>,
        events: &Arc<EventBus>,
        run: &str,
        launch: Option<&LaunchSpec>,
    ) -> Result<(), String> {
        let id = self.id;
        let stop = maa.preparation_signal(id, run)?;
        let check = || {
            if stop.requested() || maa.runs.is_closed() {
                return Err("MXU_PRE_ACTION_CANCELLED".into());
            }
            self.check_current()
        };
        check()?;
        if let Some(spec) = launch {
            if launch_game(self.store, maa, id, run, spec).await? != 0 {
                return Err("游戏启动失败".into());
            }
        }
        let mut reconnect = launch.is_some();
        for action in items(&self.instance["preActions"])
            .iter()
            .filter(|a| a["enabled"] == true)
        {
            check()?;
            reconnect = true;
            if run_action(self.store, maa, id, run, action).await? != 0 {
                return Err("前置操作失败".into());
            }
        }
        check()?;
        // Rediscover the selected target. The controller pool reuses exact native configurations.
        let config = super::device::ready(
            maa,
            self.options.controller,
            &self.instance["savedDevice"],
            &self.snapshot.value["settings"],
            reconnect,
            &stop,
        )
        .await?;
        check()?;
        let bus = Arc::clone(events);
        maa::connect_controller(
            Arc::clone(maa),
            id.to_owned(),
            Some(run),
            config,
            Arc::new(move |message, details| maa::emit_callback_event(&bus, message, details)),
        )
        .await?;
        tokio::time::timeout(Duration::from_secs(60), async {
            while !maa::get_instance_state(maa, id)?.connected {
                if stop.requested() || maa.runs.is_closed() {
                    return Err("MXU_PRE_ACTION_CANCELLED".to_string());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(())
        })
        .await
        .map_err(|_| "控制器连接超时")??;
        check()
    }
}

/// Immutable connection & resource metadata captured at run start for mid-queue game restarts.
#[derive(Clone)]
pub(super) struct ReconnectContext {
    controller: Value,
    saved_device: Value,
    settings: Value,
    resource_paths: Vec<String>,
}

impl ReconnectContext {
    #[cfg(test)]
    pub(super) fn dummy() -> Self {
        Self {
            controller: Value::Null,
            saved_device: Value::Null,
            settings: Value::Null,
            resource_paths: Vec::new(),
        }
    }

    pub(super) async fn reconnect_and_load(
        &self,
        store: &AppConfigState,
        maa: &Arc<MaaState>,
        events: &Arc<EventBus>,
        id: &str,
        permit: &maa::Reservation,
        spec: &LaunchSpec,
    ) -> Result<(), String> {
        let run = permit.id();
        let stop = permit.signal();
        let check = || {
            if stop.requested() || maa.runs.is_closed() {
                return Err("MXU_PRE_ACTION_CANCELLED".into());
            }
            super::device::check(&self.controller)
        };
        check()?;
        if launch_game(store, maa, id, run, spec).await? != 0 {
            return Err("游戏启动失败".into());
        }
        check()?;
        let config = super::device::ready(
            maa,
            &self.controller,
            &self.saved_device,
            &self.settings,
            true,
            stop,
        )
        .await?;
        check()?;
        let bus = Arc::clone(events);
        maa::connect_controller(
            Arc::clone(maa),
            id.to_owned(),
            Some(run),
            config,
            Arc::new(move |message, details| maa::emit_callback_event(&bus, message, details)),
        )
        .await?;
        tokio::time::timeout(Duration::from_secs(60), async {
            while !maa::get_instance_state(maa, id)?.connected {
                if stop.requested() || maa.runs.is_closed() {
                    return Err("MXU_PRE_ACTION_CANCELLED".to_string());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(())
        })
        .await
        .map_err(|_| "控制器连接超时")??;
        check()?;
        if !maa::matches_resource(maa, id, &self.resource_paths)? {
            maa::destroy_resource(maa, id, Some(run))?;
            let bus = Arc::clone(events);
            let callback = Arc::new(move |message: &str, details: &str| {
                maa::emit_callback_event(&bus, message, details)
            });
            let jobs = maa::load_resource(
                maa,
                id,
                &self.resource_paths,
                maa::InferenceDevice::Auto,
                Some(run),
                callback,
                Some(events),
            )?;
            if jobs.len() != self.resource_paths.len() {
                maa::destroy_resource(maa, id, Some(run))?;
                return Err("资源提交不完整".into());
            }
        }
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if stop.requested() || maa.runs.is_closed() {
                    return Err("MXU_PRE_ACTION_CANCELLED".to_string());
                }
                let state = maa::get_instance_state(maa, id)?;
                if state.connected
                    && state.resource_loaded
                    && maa::matches_resource(maa, id, &self.resource_paths)?
                {
                    return Ok::<(), String>(());
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        })
        .await
        .map_err(|_| "控制器或资源初始化超时")??;
        check()
    }
}

/// Only send task identities to the desktop. Compare the local action parameters
/// again after preflight, before handing over a reservation.
#[derive(Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStartupQueue {
    pub instance_id: String,
    selected: Vec<(String, String)>,
    #[serde(skip)]
    controller: Value,
    #[serde(skip)]
    resource: Value,
    #[serde(skip)]
    pre_actions: Vec<Value>,
    #[serde(skip)]
    builtin_options: Vec<Value>,
}

/// Keep the snapshot stable when configImport.restoreMxuSwitches fills a missing
/// switch. Only the exact defaults declared in specialTasks.ts are equivalent.
fn desktop_builtin_options(name: &str, task: &Value) -> Value {
    let mut values = task["optionValues"].clone();
    if values.is_null() {
        values = json!({});
    }
    let switches: &[(&str, bool)] = match name {
        "__MXU_KILLPROC__" => &[("__MXU_KILLPROC_SELF_OPTION__", true)],
        "__MXU_LAUNCH__" => &[
            ("__MXU_LAUNCH_WAIT_OPTION__", false),
            ("__MXU_LAUNCH_SKIP_OPTION__", false),
            ("__MXU_LAUNCH_CMD_OPTION__", false),
        ],
        _ => &[],
    };
    if let Some(map) = values.as_object_mut() {
        for &(key, default) in switches {
            if map
                .get(key)
                .is_some_and(|v| v.is_null() || *v == json!({"type":"switch","value":default}))
            {
                map.remove(key);
            }
        }
    }
    values
}

/// Only the desktop can assemble the built-in overrides in specialTasks.ts.
/// Keep unknown entries on the host error path, including unknown MXU names.
pub fn desktop_startup_queue(
    store: &AppConfigState,
    snapshot: &Snapshot,
    id: &str,
) -> Option<DesktopStartupQueue> {
    let saved = Saved::resolve(store, snapshot, id).ok()?;
    let mut selected = Vec::new();
    let mut builtin_options = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for task in items(&saved.instance["tasks"]) {
        let task_id = task["id"].as_str()?;
        if task_id.is_empty() || !ids.insert(task_id) {
            return None;
        }
        if !saved.options.enabled(task) {
            continue;
        }
        let name = super::options::canonical_task_name(task["taskName"].as_str()?);
        match name {
            "__MXU_SLEEP__" | "__MXU_WAITUNTIL__" | "__MXU_NOTIFY__" | "__MXU_KILLPROC__"
            | "__MXU_LAUNCH__" | "__MXU_POWER__" | "__MXU_WEBHOOK__" => {
                builtin_options.push(desktop_builtin_options(name, task));
            }
            _ if saved
                .options
                .project
                .tasks
                .iter()
                .any(|def| def["name"] == name) => {}
            _ => return None,
        }
        selected.push((task_id.to_owned(), name.to_owned()));
    }
    (!builtin_options.is_empty()).then(|| DesktopStartupQueue {
        instance_id: id.to_owned(),
        selected,
        controller: saved.options.controller["name"].clone(),
        resource: saved.options.resource["name"].clone(),
        pre_actions: items(&saved.instance["preActions"]).to_vec(),
        builtin_options,
    })
}

/// A browser or desktop selects tasks by ID. Paths and arguments stay on the host.
pub async fn saved(
    store: &AppConfigState,
    maa: &Arc<MaaState>,
    events: &Arc<EventBus>,
    id: &str,
    run: &str,
    revision: u64,
    selected: &[String],
) -> Result<(), String> {
    let snapshot = store.snapshot();
    if snapshot.revision != revision || selected.is_empty() {
        return Err("所选任务或配置已变化".into());
    }
    let saved = Saved::resolve(store, &snapshot, id)?;
    let queue = saved.queue(Some(selected))?;
    let ids: Vec<_> = selected.iter().map(|id| Some(id.as_str())).collect();
    store.check_task_secrets(id, &ids)?;
    for task in queue.all_tasks() {
        super::check_entry(store, &task.entry, true)?;
    }
    saved.connect(maa, events, run, queue.first_launch()).await?;
    if !maa::matches_resource(maa, id, &saved.resource_paths()?)? {
        maa::destroy_resource(maa, id, Some(run))?;
    }
    Ok(())
}

impl super::RunPlan {
    /// Keep client telemetry summaries but resolve saved parameters from the
    /// committed revision, including any display profile detected after connection.
    pub fn interactive(
        maa: &MaaState,
        store: &AppConfigState,
        mut request: maa::TaskStart,
        revision: Option<u64>,
    ) -> Result<Self, String> {
        if let Some(expected) = revision {
            let snapshot = store.snapshot();
            if expected != snapshot.revision {
                return Err("提交前配置已变化".into());
            }
            let instance_id = request.instance_id.clone();
            let saved = Saved::resolve(store, &snapshot, &instance_id)?;
            let pi_envs = saved.environment(maa)?;
            let plan = saved.build_interactive_plan(request, pi_envs)?;
            saved.check_current()?;
            return Ok(plan);
        }

        // Non-saved interactive runs (e.g. macOS or queues with MXU special tasks):
        // split at any mid-queue `start_game` (index > 0) so the host relaunches & reconnects.
        let has_mid_start = request
            .tasks
            .iter()
            .skip(1)
            .any(is_start_game_task_config);
        if !has_mid_start {
            return Self::parse_segments(store, request, Vec::new(), None, Vec::new());
        }

        let snapshot = store.snapshot();
        let saved = Saved::resolve(store, &snapshot, &request.instance_id)?;
        let reconnect = saved.reconnect_context()?;
        let all_tasks = std::mem::take(&mut request.tasks);
        let mut first_tasks = Vec::new();
        let mut continuations: Vec<Continuation> = Vec::new();
        for (idx, task) in all_tasks.into_iter().enumerate() {
            if idx > 0 && is_start_game_task_config(&task) {
                let launch = resolve_interactive_launch_spec(saved.instance, &task)?;
                continuations.push(Continuation {
                    launch,
                    tasks: vec![task],
                });
            } else if let Some(current) = continuations.last_mut() {
                current.tasks.push(task);
            } else {
                first_tasks.push(task);
            }
        }
        request.tasks = first_tasks;
        Self::parse_segments(store, request, continuations, Some(reconnect), Vec::new())
    }
}

// Schedule edits affect future admissions only, including during connection.
fn same_run_config(saved: &Value, current: &Value) -> bool {
    let (Some(saved), Some(current)) = (saved.as_object(), current.as_object()) else {
        return false;
    };
    let fields = |(key, _): &(&String, &Value)| key.as_str() != "schedulePolicies";
    saved
        .iter()
        .filter(fields)
        .all(|(key, value)| current.get(key) == Some(value))
        && current
            .iter()
            .filter(fields)
            .all(|(key, _)| saved.contains_key(key))
}

#[cfg(test)]
mod tests {
    use super::*;
    use maapetit_maa::TaskConfig;

    #[test]
    fn only_schedule_changes_are_ignored_during_preparation() {
        let saved = json!({"id":"a", "tasks":[], "schedulePolicies":[{"enabled":true}]});
        assert!(same_run_config(&saved, &json!({"id":"a", "tasks":[]})));
        assert!(!same_run_config(&saved, &json!({"id":"a", "tasks":[{}]})));
        assert!(!same_run_config(
            &saved,
            &json!({"id":"a", "tasks":[], "preActions":[]})
        ));
    }

    #[test]
    fn parse_timeout_reads_object_and_array_overrides() {
        assert_eq!(
            parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":240}}}"#),
            Ok(Some(240))
        );
        assert_eq!(
            parse_timeout_from_override(r#"[{"Other":{}},{"MaaPetit_StartGame":{"custom_action_param":{"timeout":"180"}}}]"#),
            Ok(Some(180))
        );
        assert_eq!(parse_timeout_from_override(r#"[]"#), Ok(None));
        assert_eq!(
            parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":""}}}"#),
            Ok(None)
        );
        assert_eq!(
            parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":null}}}"#),
            Ok(None)
        );
        assert_eq!(
            parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":-5}}}"#),
            Ok(Some(-5))
        );
        assert_eq!(
            parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":70000}}}"#),
            Ok(Some(70000))
        );
        assert!(parse_timeout_from_override(r#"{"MaaPetit_StartGame":{"custom_action_param":{"timeout":"abc"}}}"#).is_err());
    }

    #[test]
    fn resolve_interactive_launch_spec_distinguishes_empty_default_from_invalid_values() {
        let instance = json!({
            "tasks": [{
                "id": "sg",
                "taskName": "start_game",
                "optionValues": {
                    "StartGameProgram": {"values": {"path": "C:/HYP/launcher.exe"}},
                    "StartGameTimeout": {"values": {"seconds": ""}}
                }
            }]
        });
        let make_task = |override_json: &str| TaskConfig {
            entry: START_GAME_ENTRY.into(),
            pipeline_override: override_json.into(),
            selected_task_id: Some("sg".into()),
            task_name: Some(START_GAME_TASK_NAME.into()),
            options: None,
        };

        // Absent or empty timeout falls back to default 900.
        assert_eq!(
            resolve_interactive_launch_spec(&instance, &make_task("[]"))
                .unwrap()
                .timeout,
            900
        );
        assert_eq!(
            resolve_interactive_launch_spec(
                &instance,
                &make_task(r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":900}}}]"#),
            )
            .unwrap()
            .timeout,
            900
        );
        assert_eq!(
            resolve_interactive_launch_spec(
                &instance,
                &make_task(r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":""}}}]"#),
            )
            .unwrap()
            .timeout,
            900
        );

        // Out-of-range, negative, >u16::MAX, and non-numeric values fail explicitly.
        for bad in [
            r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":0}}}]"#,
            r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":-10}}}]"#,
            r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":70000}}}]"#,
            r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":"abc"}}}]"#,
        ] {
            assert!(
                resolve_interactive_launch_spec(&instance, &make_task(bad)).is_err(),
                "expected error for {bad}"
            );
        }
    }

    #[test]
    fn desktop_startup_only_defers_enabled_builtin_tasks() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = tempfile::tempdir().unwrap();
        let store = AppConfigState::open(&root, data.path());
        let mut cfg = json!({
            "version":"1.0",
            "settings":{"autoStartInstanceId":"mixed", "autoRunOnLaunch":true},
            "instances":[
                {"id":"regular", "name":"A", "tasks":[{"id":"r","taskName":"claim_mail","enabled":true}]},
                {"id":"mixed", "name":"B", "controllerName":"petit_windows","resourceName":"default",
                 "tasks":[{"id":"a","taskName":"claim_mail","enabled":true},
                          {"id":"b","taskName":"__MXU_KILLPROC__","enabled":true}]}
            ]
        });
        let target = crate::schedule::startup(&cfg, false, None).unwrap();
        assert_eq!(&*target, "mixed");
        for (name, enabled, override_value, expected) in [
            ("__MXU_KILLPROC__", true, None, true),
            ("__MXU_KILLPROC__", false, None, false),
            ("__MXU_KILLPROC__", true, Some(false), false),
            ("__MXU_SLEEP__", false, Some(true), true),
            ("__MXU_WAITUNTIL__", true, None, true),
            ("__MXU_NOTIFY__", true, None, true),
            ("__MXU_LAUNCH__", true, None, true),
            ("__MXU_POWER__", true, None, true),
            ("__MXU_WEBHOOK__", true, None, true),
            ("__MXU_PRETASK__start_game", true, None, false),
            ("__MXU_UNKNOWN__", true, None, false),
        ] {
            cfg["instances"][1]["tasks"][1] = json!({
                "id":"b","taskName":name,"enabled":enabled,
                "enabledByController":{"petit_windows":override_value}
            });
            let mut snapshot = store.snapshot();
            snapshot.value = Arc::new(cfg.clone());
            let queue = desktop_startup_queue(&store, &snapshot, &target);
            assert_eq!(queue.is_some(), expected, "{name}");
            assert!(desktop_startup_queue(&store, &snapshot, "regular").is_none());
            assert!(desktop_startup_queue(&store, &snapshot, "removed").is_none());
            if let Some(queue) = queue {
                assert_eq!(
                    serde_json::to_value(&queue).unwrap(),
                    json!({"instanceId":"mixed","selected":[["a","claim_mail"],["b",name]]})
                );
                // A desktop handoff must not admit a built-in to the unattended compiler.
                let saved = Saved::resolve(&store, &snapshot, &target).unwrap();
                assert!(saved.queue(None).is_err());
            }
        }
    }

    #[test]
    fn desktop_startup_compares_saved_actions_across_desktop_and_web() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = tempfile::tempdir().unwrap();
        let store = AppConfigState::open(&root, data.path());
        let queue = |actions: Value| {
            let mut snapshot = store.snapshot();
            snapshot.value = Arc::new(json!({"instances": [{
                "id":"i", "tasks":[{"id":"t", "taskName":"__MXU_SLEEP__", "enabled":true}],
                "preActions":actions
            }]}));
            desktop_startup_queue(&store, &snapshot, "i").unwrap()
        };
        let web = queue(json!([]));
        assert!(web == queue(Value::Null));
        let saved = queue(json!([{"id":"a","enabled":true}]));
        assert!(web != saved);
        assert!(saved != queue(json!([{"id":"a","enabled":false}])));
    }

    #[test]
    fn desktop_startup_accepts_only_the_implicit_builtin_switch_values() {
        for (task, key, default) in [
            ("__MXU_KILLPROC__", "__MXU_KILLPROC_SELF_OPTION__", true),
            ("__MXU_LAUNCH__", "__MXU_LAUNCH_WAIT_OPTION__", false),
            ("__MXU_LAUNCH__", "__MXU_LAUNCH_SKIP_OPTION__", false),
            ("__MXU_LAUNCH__", "__MXU_LAUNCH_CMD_OPTION__", false),
        ] {
            let options = |value| {
                desktop_builtin_options(
                    task,
                    &json!({"optionValues":{(key):{"type":"switch","value":value}}}),
                )
            };
            let missing = desktop_builtin_options(task, &json!({"optionValues":{}}));
            assert_eq!(missing, options(default));
            assert_ne!(missing, options(!default));
        }
    }

    #[test]
    fn desktop_startup_rejects_ambiguous_tasks_and_rechecks_local_action_options() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = tempfile::tempdir().unwrap();
        let store = AppConfigState::open(&root, data.path());
        let snapshot = store.snapshot();
        let queue = |first: &str, name: &str, target: &str| {
            let tasks = json!([
                {"id":first, "taskName":name, "enabled":true},
                {"id":"b", "taskName":"__MXU_KILLPROC__", "enabled":true,
                 "optionValues":{"process":target}}
            ]);
            let mut input = snapshot.clone();
            input.value = Arc::new(json!({"instances":[{"id":"i", "tasks":tasks}]}));
            desktop_startup_queue(&store, &input, "i")
        };
        let launch = queue("a", "__MXU_PRETASK__start_game", "original").unwrap();
        assert_eq!(launch.selected[0].1, "start_game");
        assert!(Some(&launch) == queue("a", "start_game", "original").as_ref());
        assert!(Some(&launch) != queue("a", "start_game", "changed").as_ref());
        assert!(queue("a", "__MXU_UNKNOWN__", "original").is_none());
        assert!(queue("b", "claim_mail", "original").is_none());
    }

    #[test]
    fn interactive_saved_revision_splits_segments_and_rejects_stale_revision() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = std::env::temp_dir().join(format!("maapetit-prepare-saved-{}", uuid::Uuid::new_v4()));
        let store = AppConfigState::open(&root, &data);
        let saved_config = json!({
            "version": "1.0",
            "settings": {},
            "instances": [{
                "id": "inst-saved",
                "controllerName": "petit_windows",
                "resourceName": "default",
                "tasks": [
                    {"id": "t1", "taskName": "close_game", "enabled": true, "optionValues": {}},
                    {
                        "id": "t2",
                        "taskName": "start_game",
                        "enabled": true,
                        "optionValues": {
                            "StartGameProgram": {"type": "input", "values": {"path": "C:/HYP/launcher.exe"}},
                            "StartGameTimeout": {"type": "input", "values": {"seconds": ""}}
                        }
                    },
                    {"id": "t3", "taskName": "claim_mail", "enabled": true, "optionValues": {}}
                ]
            }]
        });
        let rev = store.commit(0, saved_config).unwrap();
        let maa = MaaState::default();

        let make_request = || maa::TaskStart {
            instance_id: "inst-saved".into(),
            tasks: vec![
                TaskConfig {
                    entry: "MaaPetit_CloseGame".into(),
                    pipeline_override: "[]".into(),
                    selected_task_id: Some("t1".into()),
                    task_name: Some("close_game".into()),
                    options: Some(std::collections::BTreeMap::from([(
                        "CloseGame_Mode".into(),
                        "graceful_then_force".into(),
                    )])),
                },
                TaskConfig {
                    entry: "MaaPetit_StartGame".into(),
                    pipeline_override: "[]".into(),
                    selected_task_id: Some("t2".into()),
                    task_name: Some("start_game".into()),
                    options: None,
                },
                TaskConfig {
                    entry: "MaaPetit_ClaimMail".into(),
                    pipeline_override: "[]".into(),
                    selected_task_id: Some("t3".into()),
                    task_name: Some("claim_mail".into()),
                    options: None,
                },
            ],
            agent_configs: None,
            cwd: String::new(),
            tcp_compat_mode: false,
            pi_envs: None,
            // Caller mistakenly passes reset_state=false; first segment must force true.
            reset_state: false,
            controller_info: None,
            remaining_segments: 0,
            has_trailing_cleanup: false,
            is_cleanup_segment: false,
            extra_pending_selected_ids: Vec::new(),
            all_task_names: None,
        };

        // Stale revision is rejected immediately before native library lookup.
        let stale = crate::RunPlan::interactive(&maa, &store, make_request(), Some(rev + 1));
        assert!(stale.is_err());

        // Saved interactive builder compiles options, splits at start_game, defaults empty timeout to 900,
        // preserves telemetry options, and forces first.reset_state = true.
        let snapshot = store.snapshot();
        let saved = Saved::resolve(&store, &snapshot, "inst-saved").unwrap();
        let plan = saved
            .build_interactive_plan(make_request(), std::collections::HashMap::new())
            .unwrap();
        assert!(plan.first.reset_state);
        assert_eq!(plan.first.tasks.len(), 1);
        assert_eq!(plan.first.tasks[0].entry, "MaaPetit_CloseGame");
        assert_eq!(
            plan.first.tasks[0]
                .options
                .as_ref()
                .and_then(|m| m.get("CloseGame_Mode"))
                .map(String::as_str),
            Some("graceful_then_force")
        );
        assert_eq!(plan.first.remaining_segments, 1);
        assert_eq!(plan.first.extra_pending_selected_ids, vec!["t2", "t3"]);
        assert_eq!(
            plan.first.all_task_names.as_deref(),
            Some(
                [
                    "close_game".to_string(),
                    "start_game".to_string(),
                    "claim_mail".to_string(),
                ]
                .as_slice()
            )
        );
        let cont = plan.continuation.expect("expected saved continuation plan");
        assert_eq!(cont.continuations.len(), 1);
        assert_eq!(cont.continuations[0].launch.path, "C:/HYP/launcher.exe");
        assert_eq!(cont.continuations[0].launch.timeout, 900);
        assert_eq!(cont.continuations[0].launch.selected_task_id.as_deref(), Some("t2"));
        assert_eq!(cont.continuations[0].tasks.len(), 2);

        let _ = std::fs::remove_dir_all(data);
    }

    #[test]
    fn interactive_splits_mid_queue_start_game_for_saved_and_non_saved_runs() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = std::env::temp_dir().join(format!("maapetit-prepare-{}", uuid::Uuid::new_v4()));
        let store = AppConfigState::open(&root, &data);
        let saved_config = json!({
            "version": "1.0",
            "settings": {},
            "instances": [{
                "id": "inst-1",
                "controllerName": "petit_windows",
                "resourceName": "default",
                "tasks": [
                    {"id": "t1", "taskName": "close_game", "enabled": true, "optionValues": {}},
                    {"id": "t2", "taskName": "__MXU_SLEEP__", "enabled": true, "optionValues": {}},
                    {
                        "id": "t3",
                        "taskName": "start_game",
                        "enabled": true,
                        "optionValues": {
                            "StartGameProgram": {"type": "input", "values": {"path": "C:/HYP/launcher.exe"}},
                            "StartGameTimeout": {"type": "input", "values": {"seconds": "210"}}
                        }
                    },
                    {"id": "t4", "taskName": "claim_mail", "enabled": true, "optionValues": {}}
                ]
            }]
        });
        store.commit(0, saved_config).unwrap();
        let maa = MaaState::default();

        // Non-saved interactive run (contains MXU_SLEEP): still splits at mid-queue start_game.
        let plan = crate::RunPlan::interactive(
            &maa,
            &store,
            maa::TaskStart {
                instance_id: "inst-1".into(),
                tasks: vec![
                    TaskConfig {
                        entry: "MaaPetit_CloseGame".into(),
                        pipeline_override: "[]".into(),
                        selected_task_id: Some("t1".into()),
                        task_name: Some("close_game".into()),
                        options: None,
                    },
                    TaskConfig {
                        entry: "MXU_SLEEP".into(),
                        pipeline_override: "{}".into(),
                        selected_task_id: Some("t2".into()),
                        task_name: Some("__MXU_SLEEP__".into()),
                        options: None,
                    },
                    TaskConfig {
                        entry: "MaaPetit_StartGame".into(),
                        pipeline_override: r#"[{"MaaPetit_StartGame":{"custom_action_param":{"timeout":210}}}]"#.into(),
                        selected_task_id: Some("t3".into()),
                        task_name: Some("start_game".into()),
                        options: None,
                    },
                    TaskConfig {
                        entry: "MaaPetit_ClaimMail".into(),
                        pipeline_override: "[]".into(),
                        selected_task_id: Some("t4".into()),
                        task_name: Some("claim_mail".into()),
                        options: None,
                    },
                ],
                agent_configs: None,
                cwd: String::new(),
                tcp_compat_mode: false,
                pi_envs: None,
                reset_state: true,
                controller_info: None,
                remaining_segments: 0,
                has_trailing_cleanup: false,
                is_cleanup_segment: false,
                extra_pending_selected_ids: Vec::new(),
                all_task_names: None,
            },
            None,
        )
        .unwrap();

        assert_eq!(plan.first.tasks.len(), 2);
        assert_eq!(plan.first.remaining_segments, 1);
        assert_eq!(plan.first.extra_pending_selected_ids, vec!["t3", "t4"]);
        let cont = plan.continuation.expect("expected continuation plan");
        assert_eq!(cont.continuations.len(), 1);
        assert_eq!(cont.continuations[0].launch.path, "C:/HYP/launcher.exe");
        assert_eq!(cont.continuations[0].launch.timeout, 210);
        assert_eq!(cont.continuations[0].launch.selected_task_id.as_deref(), Some("t3"));
        assert_eq!(cont.continuations[0].tasks.len(), 2);
        assert!(crate::check_entry(&store, START_GAME_ENTRY, false).is_err());
        assert!(crate::check_entry(&store, START_GAME_ENTRY, true).is_ok());

        let _ = std::fs::remove_dir_all(data);
    }

    #[test]
    fn scheduled_start_splits_trailing_close_game_only_when_deadline_is_set() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../..");
        let data = std::env::temp_dir().join(format!(
            "maapetit-prepare-deadline-{}",
            uuid::Uuid::new_v4()
        ));
        let store = AppConfigState::open(&root, &data);

        let build = |tasks: Value, has_deadline: bool| {
            let rev = store.snapshot().revision;
            store
                .commit(
                    rev,
                    json!({
                        "version": "1.0",
                        "settings": {},
                        "instances": [{
                            "id": "sched",
                            "controllerName": "petit_windows",
                            "resourceName": "default",
                            "tasks": tasks
                        }]
                    }),
                )
                .unwrap();
            let snapshot = store.snapshot();
            let saved = Saved::resolve(&store, &snapshot, "sched").unwrap();
            saved
                .build_scheduled_plan(std::collections::HashMap::new(), has_deadline)
                .unwrap()
                .0
        };

        // 1. [start_game, fishing_coastal, close_game] without deadline stays a single segment.
        let basic_tasks = json!([
            {"id": "t1", "taskName": "start_game", "enabled": true, "optionValues": {}},
            {"id": "t2", "taskName": "fishing_coastal", "enabled": true, "optionValues": {}},
            {"id": "t3", "taskName": "close_game", "enabled": true, "optionValues": {}}
        ]);
        let no_deadline = build(basic_tasks.clone(), false);
        assert_eq!(no_deadline.first.tasks.len(), 3);
        assert_eq!(no_deadline.first.remaining_segments, 0);
        assert!(!no_deadline.first.has_trailing_cleanup);
        assert!(!no_deadline.first.is_cleanup_segment);
        assert!(no_deadline.continuation.is_none());

        // 2. Same queue with deadline peels trailing close_game into a dedicated cleanup segment.
        let with_deadline = build(basic_tasks, true);
        assert_eq!(with_deadline.first.tasks.len(), 2);
        assert_eq!(with_deadline.first.tasks[0].entry, "MaaPetit_StartGame");
        assert_eq!(with_deadline.first.tasks[1].entry, "MaaPetit_CoastalFishing");
        assert_eq!(with_deadline.first.remaining_segments, 1);
        assert!(with_deadline.first.has_trailing_cleanup);
        assert!(!with_deadline.first.is_cleanup_segment);
        assert_eq!(with_deadline.first.extra_pending_selected_ids, vec!["t3"]);
        assert_eq!(
            with_deadline.first.all_task_names.as_deref(),
            Some(
                [
                    "start_game".to_string(),
                    "fishing_coastal".to_string(),
                    "close_game".to_string(),
                ]
                .as_slice()
            )
        );
        let cont = with_deadline
            .continuation
            .expect("expected trailing cleanup plan");
        assert!(cont.continuations.is_empty());
        assert_eq!(cont.trailing_cleanup.len(), 1);
        assert_eq!(cont.trailing_cleanup[0].entry, "MaaPetit_CloseGame");
        assert_eq!(
            cont.trailing_cleanup[0].selected_task_id.as_deref(),
            Some("t3")
        );

        // 3. Queue without trailing close_game keeps existing single-segment behavior.
        let no_close = build(
            json!([
                {"id": "t1", "taskName": "start_game", "enabled": true, "optionValues": {}},
                {"id": "t2", "taskName": "fishing_coastal", "enabled": true, "optionValues": {}}
            ]),
            true,
        );
        assert_eq!(no_close.first.tasks.len(), 2);
        assert!(!no_close.first.has_trailing_cleanup);
        assert!(!no_close.first.is_cleanup_segment);
        assert!(no_close.continuation.is_none());

        // 4. [close_game]-only queue with deadline marks the first segment as cleanup-only.
        let close_only = build(
            json!([
                {"id": "t1", "taskName": "close_game", "enabled": true, "optionValues": {}}
            ]),
            true,
        );
        assert_eq!(close_only.first.tasks.len(), 1);
        assert!(close_only.first.is_cleanup_segment);
        assert!(!close_only.first.has_trailing_cleanup);
        assert!(close_only.continuation.is_none());

        // 5. Multi-segment queue with both mid-queue and trailing close_game peels only the tail.
        let multi = build(
            json!([
                {"id": "t1", "taskName": "start_game", "enabled": true, "optionValues": {}},
                {"id": "t2", "taskName": "claim_mail", "enabled": true, "optionValues": {}},
                {"id": "t3", "taskName": "close_game", "enabled": true, "optionValues": {}},
                {"id": "t4", "taskName": "start_game", "enabled": true, "optionValues": {}},
                {"id": "t5", "taskName": "fishing_coastal", "enabled": true, "optionValues": {}},
                {"id": "t6", "taskName": "close_game", "enabled": true, "optionValues": {}}
            ]),
            true,
        );
        assert_eq!(multi.first.tasks.len(), 3);
        assert_eq!(multi.first.tasks[2].entry, "MaaPetit_CloseGame");
        assert_eq!(multi.first.remaining_segments, 2);
        assert!(multi.first.has_trailing_cleanup);
        assert_eq!(multi.first.extra_pending_selected_ids, vec!["t4", "t5", "t6"]);
        let multi_cont = multi.continuation.expect("expected multi-segment plan");
        assert_eq!(multi_cont.continuations.len(), 1);
        assert_eq!(multi_cont.continuations[0].tasks.len(), 2);
        assert_eq!(multi_cont.trailing_cleanup.len(), 1);
        assert_eq!(
            multi_cont.trailing_cleanup[0].selected_task_id.as_deref(),
            Some("t6")
        );

        // 6. Mid-queue close_game without a trailing close_game does NOT create trailing cleanup.
        let mid_only = build(
            json!([
                {"id": "t1", "taskName": "start_game", "enabled": true, "optionValues": {}},
                {"id": "t2", "taskName": "close_game", "enabled": true, "optionValues": {}},
                {"id": "t3", "taskName": "start_game", "enabled": true, "optionValues": {}},
                {"id": "t4", "taskName": "fishing_coastal", "enabled": true, "optionValues": {}}
            ]),
            true,
        );
        assert_eq!(mid_only.first.remaining_segments, 1);
        assert!(!mid_only.first.has_trailing_cleanup);
        let mid_cont = mid_only.continuation.expect("expected continuation plan");
        assert!(mid_cont.trailing_cleanup.is_empty());

        let _ = std::fs::remove_dir_all(data);
    }
}
