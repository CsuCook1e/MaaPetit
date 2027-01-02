//! Desktop IPC adapters. Keep argument names stable for Tauri camelCase decoding.

use log::{debug, info};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use super::ipc_guard::{
    authorize_picked_directory, check_directory_authorization as check_dir_auth,
    clear_active_extract_dir, prepare_verified_download_request, record_active_extract_dir,
    register_downloaded_artifact, require_main_window, require_window_label,
    resolve_picker_default_dir, resolve_staging_cancel_path,
    revoke_authorized_directory as revoke_dir_auth, validate_cleanup_cache_dir,
    validate_custom_mirrors, validate_exe_target_dir, validate_open_directory,
    validate_staging_move_to_old, verify_active_extract_dir, verify_archive_for_extraction,
    verify_installer_for_execution, verify_pending_update_artifact, DirectoryAuthorizationStatus,
    TrustedSourceKind, MAIN_WINDOW_LABEL,
};
use super::notification_ipc_guard::{
    check_direct_notification_ipc, require_weixin_access, MAX_DIRECT_NOTIFICATION_CONTENT_BYTES,
    MAX_DIRECT_NOTIFICATION_TITLE_BYTES,
};
use tauri::{Manager, State, WebviewWindow};

const FISHING_STATS_WINDOWS: &[&str] = &[MAIN_WINDOW_LABEL, "fishing-overlay"];

fn require_main_aggregator(window: &WebviewWindow) -> Result<(), AggregatorError> {
    require_main_window(window).map_err(|message| AggregatorError {
        code: "FORBIDDEN_WINDOW".into(),
        message,
        retry_after_ms: 0,
        status: 403,
    })
}

fn require_main_commit(window: &WebviewWindow) -> Result<(), maapetit_config::CommitError> {
    require_main_window(window)
        .map_err(|_| maapetit_config::CommitError::Invalid("Main window required"))
}

use maapetit_aggregator::{
    AggregatorError, AggregatorFetchRequest, AggregatorFetchResponse, AggregatorMutateRequest,
    AggregatorMutateResponse, AggregatorState,
};
use maapetit_config::{AppConfigState, ConfigRecoveryNotice};
use maapetit_core::{
    self as runtime, CacheCleanupResult, CleanupStats, ExportClientContext, StorageUsageReport,
};
use maapetit_maa::{
    emit_callback_event, emit_state_changed, AgentConfig, ConnectionStatus, ControllerConfig,
    EventBus, InstanceState, LogEntryDto, MaaState, TaskConfig, TaskStatus, VersionCheckResult,
};
use maapetit_notification::{
    weixin, ChannelDeliveryResult, NotificationChannelResult, NotificationConfig, QqBindPollResult,
    QqBindStartResult,
};
use maapetit_telemetry::{ControllerInfo, TelemetryInitConfig};
use maapetit_update::{ChangesJson, DownloadResult, GitHubFetchError, GitHubRelease};

/// The one window that shows a page from the internet (`capabilities/pearpal-login.json`).
const LOGIN_WINDOW: &str = "pearpal-login";

fn require_page_of_ours(window: &str) -> Result<(), String> {
    if window == LOGIN_WINDOW {
        return Err("The login window may not ask for anything".into());
    }
    Ok(())
}

/// What a browser may ask for as well: a page of ours asks at the same address (`maapetit_web::Inside`). No other page gets here,
/// for Tauri lets none from the internet call a command (`tests/login_window.rs`), and it is Tauri that says which window this one
/// is in. Should a capability allow the login window too much one day, it is refused here all the same.
#[tauri::command]
pub async fn api(
    window: tauri::WebviewWindow,
    inside: State<'_, maapetit_web::Inside>,
    method: String,
    address: String,
    body: Option<Value>,
) -> Result<tauri::ipc::Response, String> {
    require_page_of_ours(window.label())?;
    inside.ask(window.label(), &method, &address, body).await.map(tauri::ipc::Response::new)
}

// ============================================================================
// Aggregator
// ============================================================================

#[tauri::command]
pub async fn aggregator_fetch(
    window: WebviewWindow,
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorFetchRequest,
) -> Result<AggregatorFetchResponse, String> {
    require_main_window(&window)?;
    maapetit_web::publication::fetch(&state, "desktop", request)
        .await
        .map_err(|error| serde_json::json!({"error": error}).to_string())
}

#[tauri::command]
pub async fn aggregator_mutate(
    window: WebviewWindow,
    state: State<'_, Arc<AggregatorState>>,
    request: AggregatorMutateRequest,
) -> Result<AggregatorMutateResponse, AggregatorError> {
    require_main_aggregator(&window)?;
    maapetit_web::publication::mutate(&state, "desktop", request, || true).await
}

#[tauri::command]
pub fn aggregator_prepare(
    window: WebviewWindow,
    legacy: maapetit_web::publication::Snapshot,
) -> Result<maapetit_web::publication::Snapshot, AggregatorError> {
    require_main_aggregator(&window)?;
    maapetit_web::publication::prepare("desktop", legacy)
}

// ============================================================================
// Fishing stats / User routes
// ============================================================================

#[tauri::command]
pub async fn resolve_bot_stats_account(
    window: WebviewWindow,
    selected_account_key: Option<String>,
) -> Result<maapetit_account::BotStatsAccount, String> {
    require_main_window(&window)?;
    maapetit_account::resolve_bot_stats_account(selected_account_key).await
}

#[tauri::command]
pub async fn get_fishing_stats_readonly(
    window: WebviewWindow,
    account_key: String,
    bot_account: Option<maapetit_account::BotStatsAccount>,
) -> Result<Value, String> {
    require_window_label(&window, FISHING_STATS_WINDOWS)?;
    match bot_account {
        Some(account) => maapetit_account::get_bot_fishing_stats_readonly(account_key, account).await,
        None => maapetit_account::get_fishing_stats_readonly(account_key).await,
    }
}

#[tauri::command]
pub fn list_routes(window: WebviewWindow) -> Result<Value, String> {
    require_main_window(&window)?;
    maapetit_routes::list_routes()
}

#[tauri::command]
pub fn save_user_route(
    window: WebviewWindow,
    id: String,
    route: Value,
) -> Result<String, String> {
    require_main_window(&window)?;
    maapetit_routes::save_user_route(&id, &route)
}

#[tauri::command]
pub fn delete_user_route(window: WebviewWindow, id: String) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_routes::delete_user_route(&id)
}

// ============================================================================
// Maa Core
// ============================================================================

#[tauri::command]
pub fn set_hdr_capture_settings(
    window: WebviewWindow,
    mode: String,
    brightness: u16,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::set_hdr_capture_settings(&mode, brightness)
}

#[tauri::command]
pub fn maa_init(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    lib_dir: Option<String>,
) -> Result<String, String> {
    require_main_window(&window)?;
    maapetit_maa::init(&state, lib_dir)
}

#[tauri::command]
pub fn maa_set_resource_dir(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    resource_dir: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::set_resource_dir(&state, &resource_dir)
}

#[tauri::command]
pub fn maa_get_version(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
) -> Result<String, String> {
    require_main_window(&window)?;
    maapetit_maa::get_version(&state)
}

#[tauri::command]
pub fn maa_check_version(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
) -> Result<VersionCheckResult, String> {
    require_main_window(&window)?;
    maapetit_maa::check_version(&state)
}

#[tauri::command]
pub async fn maa_request_macos_permissions(
    window: WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, Arc<MaaState>>,
    settings: Option<maapetit_maa::MacOSPermissionSettings>,
) -> Result<maapetit_maa::MacOSPermissions, String> {
    require_main_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        let state = state.inner().clone();
        maapetit_maa::get_macos_permissions(&state)?;
        let (sender, receiver) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            let _ = sender.send(maapetit_maa::request_macos_permissions_sync(&state, settings));
        })
        .map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn_blocking(move || receiver.recv().map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())??
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, state, settings);
        Err("MACOS_UNSUPPORTED_PLATFORM".to_string())
    }
}

#[tauri::command]
pub async fn maa_connect_controller(
    window: WebviewWindow,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    config: ControllerConfig,
    run_id: Option<String>,
) -> Result<i64, String> {
    require_main_window(&window)?;
    info!(
        "maa_connect_controller called, instance_id: {}",
        instance_id
    );

    let events_for_cb = events.inner().clone();
    let result = maapetit_maa::connect_controller(
        state.inner().clone(),
        instance_id.clone(),
        run_id.as_deref(),
        config,
        Arc::new(move |msg, detail| emit_callback_event(&events_for_cb, msg, detail)),
    )
    .await;
    if result.is_ok() {
        emit_state_changed(&events, &instance_id, "connected");
    }
    result
}

#[tauri::command]
pub fn maa_get_connection_status(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<ConnectionStatus, String> {
    require_main_window(&window)?;
    maapetit_maa::get_connection_status(&state, &instance_id)
}

#[tauri::command]
pub fn maa_load_resource(
    window: WebviewWindow,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    paths: Vec<String>,
    inference: Option<maapetit_maa::InferenceDevice>,
    run_id: Option<String>,
) -> Result<Vec<i64>, String> {
    require_main_window(&window)?;
    let events_for_cb = events.inner().clone();
    let res_ids = maapetit_maa::load_resource(
        &state,
        &instance_id,
        &paths,
        inference.unwrap_or_default(),
        run_id.as_deref(),
        Arc::new(move |msg, detail| emit_callback_event(&events_for_cb, msg, detail)),
        Some(events.inner()),
    )?;

    emit_state_changed(&events, &instance_id, "resource-loading");

    Ok(res_ids)
}

#[tauri::command]
pub fn maa_is_resource_loaded(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    maapetit_maa::is_resource_loaded(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_resource_hash(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    maapetit_maa::get_resource_hash(&state, &instance_id)
}

fn run_task_command(
    project: &Arc<AppConfigState>,
    events: &Arc<EventBus>,
    state: &Arc<MaaState>,
    instance_id: &str,
    task: maapetit_maa::TaskConfig,
    run_id: &str,
) -> Result<i64, String> {
    let maapetit_maa::TaskConfig {
        entry,
        pipeline_override,
        selected_task_id,
        ..
    } = task;
    maapetit_config::reject_sealed_payload(&pipeline_override)?;
    maapetit_app::check_entry(project, &entry, false)?;
    project.check_task_secrets(instance_id, &[selected_task_id.as_deref()])?;
    let result = maapetit_maa::run_task(
        state,
        instance_id,
        run_id,
        &entry,
        &pipeline_override,
        selected_task_id.as_deref(),
    );
    if result.is_ok() {
        emit_state_changed(events, instance_id, "task-started");
    }
    result
}

#[tauri::command]
pub fn maa_run_task(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task: maapetit_maa::TaskConfig,
    run_id: String,
) -> Result<i64, String> {
    require_main_window(&window)?;
    run_task_command(
        project.inner(),
        events.inner(),
        state.inner(),
        &instance_id,
        task,
        &run_id,
    )
}

#[tauri::command]
pub fn maa_get_task_status(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
) -> Result<TaskStatus, String> {
    require_main_window(&window)?;
    maapetit_maa::get_task_status(&state, &instance_id, task_id)
}

#[tauri::command]
pub async fn maa_begin_manual(
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    window: tauri::WebviewWindow,
    desktop_startup: Option<bool>,
) -> Result<String, String> {
    require_main_window(&window)?;
    if desktop_startup == Some(true) {
        let startup = window.state::<super::system::DesktopStartup>();
        let expected = startup
            .take_claimed(window.label(), &instance_id)
            .ok_or("自动执行请求已过期")?;
        if maapetit_app::prepare::desktop_startup_queue(&project, &project.snapshot(), &instance_id)
            != Some(expected)
        {
            super::system::startup_finished(window.app_handle());
            return Err("自动执行前配置已变化".into());
        }
        let app = window.app_handle().clone();
        return maapetit_app::begin_desktop_startup(
            &project,
            events.inner().clone(),
            &state,
            instance_id,
            move || super::system::startup_finished(&app),
        )
        .await;
    }
    maapetit_app::begin_manual(&project, events.inner().clone(), &state, instance_id).await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn maa_prepare_saved(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: String,
    revision: u64,
    selected: Vec<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_app::prepare::saved(
        &project, &state, &events, &instance_id, &run_id, revision, &selected,
    ).await
}

#[tauri::command]
pub fn maa_override_pipeline(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    task_id: i64,
    pipeline_override: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    maapetit_maa::override_pipeline(&state, &instance_id, task_id, &pipeline_override)
}

#[tauri::command]
pub fn maa_is_running(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    maapetit_maa::get_instance_state(&state, &instance_id).map(|snapshot| snapshot.is_running)
}

#[tauri::command]
pub fn maa_post_screencap(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<i64, String> {
    require_main_window(&window)?;
    maapetit_maa::post_screencap(&state, &instance_id)
}

#[tauri::command]
pub fn maa_get_cached_image(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<String, String> {
    require_main_window(&window)?;
    maapetit_maa::get_cached_image(&state, &instance_id)
}

// ============================================================================
// Maa Agent
// ============================================================================

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn maa_start_tasks(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    run_id: Option<String>,
    tasks: Vec<TaskConfig>,
    agent_configs: Option<Vec<AgentConfig>>,
    cwd: String,
    tcp_compat_mode: bool,
    pi_envs: Option<HashMap<String, String>>,
    reset_state: Option<bool>,
    controller_info: Option<ControllerInfo>,
    saved_revision: Option<u64>,
) -> Result<Vec<i64>, String> {
    require_main_window(&window)?;
    let plan = maapetit_app::RunPlan::interactive(
        &state,
        &project,
        maapetit_maa::TaskStart {
            instance_id,
            tasks,
            agent_configs,
            cwd,
            tcp_compat_mode,
            pi_envs,
            reset_state: reset_state.unwrap_or(true),
            controller_info,
            remaining_segments: 0,
            has_trailing_cleanup: false,
            is_cleanup_segment: false,
            extra_pending_selected_ids: Vec::new(),
            all_task_names: None,
        },
        saved_revision,
    )?;
    maapetit_app::start_interactive(plan, &project, events.inner().clone(), &state, run_id).await
}

// ============================================================================
// File Ops & Storage Cleanup
// ============================================================================

#[tauri::command]
pub fn read_local_file(window: WebviewWindow, filename: String) -> Result<String, String> {
    require_main_window(&window)?;
    runtime::read_local_file(filename)
}

#[tauri::command]
pub fn read_local_file_base64(window: WebviewWindow, filename: String) -> Result<String, String> {
    require_main_window(&window)?;
    runtime::read_local_file_base64(filename)
}

/// 在系统文件管理器中打开已存在的本地目录（拒绝普通文件与 UNC 路径）。
#[tauri::command]
pub fn open_directory(window: WebviewWindow, path: String) -> Result<(), String> {
    require_main_window(&window)?;
    let dir = validate_open_directory(&path)?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| e.to_string())
}

/// 打开已通过宿主会话与完整性校验的更新安装包（.exe / .dmg）。
#[tauri::command]
pub async fn open_update_installer(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    path: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let host_rid = maapetit_update::host_mirrorchyan_rid(&state);
    let installer =
        run_blocking_update(move || verify_installer_for_execution(&path, host_rid.as_deref()))
            .await?;
    tauri_plugin_opener::open_path(installer, None::<&str>).map_err(|e| e.to_string())
}

/// 通过原生系统目录选择对话框选取目录，校验后按槽位授予并持久化运行时 `fs_scope` 权限
/// （仅接受操作系统原生对话框返回的真实目录，替换槽位时同步撤销旧目录权限）。
#[tauri::command]
pub async fn pick_authorized_directory(
    window: WebviewWindow,
    app: tauri::AppHandle,
    title: String,
    default_path: Option<String>,
    slot: Option<String>,
) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    use tauri_plugin_dialog::DialogExt;
    let mut builder = app.dialog().file().set_title(title);
    #[cfg(any(windows, target_os = "macos"))]
    {
        builder = builder.set_parent(&window);
    }
    if let Some(dir) = default_path
        .as_deref()
        .and_then(resolve_picker_default_dir)
    {
        builder = builder.set_directory(dir);
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    builder.pick_folder(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(picked) = rx.await.map_err(|_| "目录选择对话框已取消".to_string())? else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("无法解析所选目录路径: {e}"))?;
    let clean = authorize_picked_directory(&app, slot.as_deref(), &path)?;
    Ok(Some(clean.to_string_lossy().into_owned()))
}

/// 显式撤销指定槽位或路径的目录授权，并同步收紧运行时 `fs_scope`。
#[tauri::command]
pub fn revoke_authorized_directory(
    window: WebviewWindow,
    app: tauri::AppHandle,
    slot: Option<String>,
    path: Option<String>,
) -> Result<bool, String> {
    require_main_window(&window)?;
    revoke_dir_auth(&app, slot.as_deref(), path.as_deref())
}

/// 只读检查指定目录当前是否已具备运行时访问授权（绝不自动扩大权限）。
#[tauri::command]
pub fn check_directory_authorization(
    window: WebviewWindow,
    app: tauri::AppHandle,
    path: String,
    mode: Option<String>,
) -> Result<DirectoryAuthorizationStatus, String> {
    require_main_window(&window)?;
    check_dir_auth(&app, &path, mode.as_deref())
}

/// 验证待安装更新包是否仍绑定宿主可信会话且完整性未被篡改。
#[tauri::command]
pub async fn verify_pending_update(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    path: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    let host_rid = maapetit_update::host_mirrorchyan_rid(&state);
    run_blocking_update(move || verify_pending_update_artifact(&path, host_rid.as_deref())).await
}

#[tauri::command]
pub fn preflight(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    movement: Value,
    tasks: Vec<Value>,
) -> Result<Vec<maapetit_app::preflight::Reminder>, String> {
    require_main_window(&window)?;
    Ok(maapetit_app::preflight::reminders(
        project.project().map_or(&Value::Null, |p| p.options),
        &movement,
        &tasks,
    ))
}

#[tauri::command]
pub fn get_exe_dir(window: WebviewWindow) -> Result<String, String> {
    require_main_window(&window)?;
    runtime::get_exe_dir()
}

#[tauri::command]
pub fn get_data_dir(window: WebviewWindow) -> Result<String, String> {
    require_main_window(&window)?;
    runtime::get_data_dir()
}

#[tauri::command]
pub fn clear_log_files(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
    confirmed: bool,
) -> Result<u64, String> {
    require_main_window(&window)?;
    let deleted = runtime::clear_log_files(&state, exclude_file_name, confirmed)?;
    crate::debug_trace::clear();
    Ok(deleted + crate::debug_incidents::clear()?)
}

#[tauri::command]
pub async fn cleanup_expired_logs(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    retention_days: u32,
    exclude_file_name: Option<String>,
) -> Result<u64, String> {
    require_main_window(&window)?;
    runtime::cleanup_expired_logs(Arc::clone(state.inner()), retention_days, exclude_file_name)
        .await
}

#[tauri::command]
pub fn get_cwd(window: WebviewWindow) -> Result<String, String> {
    require_main_window(&window)?;
    runtime::get_cwd()
}

#[tauri::command]
pub fn check_exe_path(window: WebviewWindow) -> Result<Option<String>, String> {
    require_main_window(&window)?;
    Ok(runtime::check_exe_path())
}

#[tauri::command]
pub async fn set_executable(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    file_path: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let host_rid = maapetit_update::host_mirrorchyan_rid(&state);
    run_blocking_update(move || {
        let validated = verify_installer_for_execution(&file_path, host_rid.as_deref())?;
        runtime::set_executable(validated.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn export_logs(
    window: WebviewWindow,
    project_name: Option<String>,
    project_version: Option<String>,
    client_context: Option<ExportClientContext>,
) -> Result<String, String> {
    require_main_window(&window)?;
    let diagnostics = tauri::async_runtime::spawn_blocking(crate::debug_export::diagnostics)
        .await
        .unwrap_or_default();
    runtime::export_logs(project_name, project_version, client_context, diagnostics).await
}

#[tauri::command]
pub async fn trim_log_budgets(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    exclude_file_name: Option<String>,
) -> Result<CleanupStats, String> {
    require_main_window(&window)?;
    runtime::trim_log_budgets(Arc::clone(state.inner()), exclude_file_name).await
}

#[tauri::command]
pub async fn get_storage_usage(
    window: WebviewWindow,
    pending_update_path: Option<String>,
) -> Result<StorageUsageReport, String> {
    require_main_window(&window)?;
    runtime::get_storage_usage(pending_update_path).await
}

#[tauri::command]
pub async fn cleanup_cache_artifacts(
    window: WebviewWindow,
    app: tauri::AppHandle,
    pending_update_path: Option<String>,
    force_manual: Option<bool>,
) -> Result<CacheCleanupResult, String> {
    require_main_window(&window)?;
    let pearpal_window_open = app.get_webview_window(LOGIN_WINDOW).is_some();
    runtime::cleanup_cache_artifacts(pending_update_path, force_manual, pearpal_window_open).await
}

#[tauri::command]
pub async fn clear_unused_webview2_runtime(
    window: WebviewWindow,
    confirmed: bool,
) -> Result<CleanupStats, String> {
    require_main_window(&window)?;
    runtime::clear_unused_webview2_runtime(confirmed).await
}

// ============================================================================
// State & Logs
// ============================================================================

#[tauri::command]
pub fn maa_get_instance_state(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<InstanceState, String> {
    require_main_window(&window)?;
    debug!(
        "maa_get_instance_state called, instance_id: {}",
        instance_id
    );
    maapetit_maa::get_instance_state(&state, &instance_id)
}

#[tauri::command]
pub fn log_to_stdout(window: WebviewWindow, message: String) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::log_to_stdout(&message);
    Ok(())
}

#[tauri::command]
pub fn push_log(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
    entry: LogEntryDto,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::push_log(&state, &instance_id, entry)
}

#[tauri::command]
pub fn clear_instance_logs(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::clear_instance_logs(&state, &instance_id)
}

// ============================================================================
// Credential & MirrorChyan
// ============================================================================

#[tauri::command]
pub fn set_credential(
    window: WebviewWindow,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
    value: String,
) -> Result<maapetit_config::CredentialReceipt, String> {
    require_main_window(&window)?;
    maapetit_config::set_credential(
        |revision| maapetit_maa::emit_config_changed(&events, revision, None),
        &state,
        kind,
        value,
    )
}

#[tauri::command]
pub fn delete_credential(
    window: WebviewWindow,
    events: State<'_, Arc<EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    kind: String,
) -> Result<maapetit_config::CredentialReceipt, String> {
    require_main_window(&window)?;
    maapetit_config::delete_credential(
        |revision| maapetit_maa::emit_config_changed(&events, revision, None),
        &state,
        kind,
    )
}

#[tauri::command]
pub async fn check_mirrorchyan_update(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    resource_id: String,
    current_version: String,
    channel: Option<String>,
    user_agent: Option<String>,
) -> Result<Value, String> {
    require_main_window(&window)?;
    maapetit_update::check_mirrorchyan_update(
        &state,
        resource_id,
        current_version,
        channel,
        user_agent,
    )
    .await
}

// ============================================================================
// Update & Project Patch
// ============================================================================

#[tauri::command]
pub fn begin_update_install(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
) -> Result<bool, String> {
    require_main_window(&window)?;
    maapetit_maa::try_begin_update_install(&state)
}

#[tauri::command]
pub fn end_update_install(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::end_update_install(&state)
}

/// 将更新安装期的磁盘 I/O（解压、文件替换、目录清理等）卸载到阻塞线程池，避免阻塞桌面主线程。
async fn run_blocking_update<T, F>(task: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|e| format!("更新任务执行失败: {e}"))?
}

#[tauri::command]
pub async fn extract_zip(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    zip_path: String,
    dest_dir: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let host_rid = maapetit_update::host_mirrorchyan_rid(&state);
    run_blocking_update(move || {
        let (zip, dest) =
            verify_archive_for_extraction(&zip_path, &dest_dir, host_rid.as_deref())?;
        maapetit_update::extract_zip(
            zip.to_string_lossy().into_owned(),
            dest.to_string_lossy().into_owned(),
        )?;
        record_active_extract_dir(&dest);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn check_changes_json(
    window: WebviewWindow,
    extract_dir: String,
) -> Result<Option<ChangesJson>, String> {
    require_main_window(&window)?;
    let dir = verify_active_extract_dir(&extract_dir)?;
    run_blocking_update(move || {
        maapetit_update::check_changes_json(dir.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn move_file_to_old(window: WebviewWindow, file_path: String) -> Result<(), String> {
    require_main_window(&window)?;
    let path = validate_staging_move_to_old(&file_path)?;
    run_blocking_update(move || {
        maapetit_update::move_file_to_old(path.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn apply_incremental_update(
    window: WebviewWindow,
    extract_dir: String,
    target_dir: String,
    deleted_files: Vec<String>,
    deleted_dirs: Option<Vec<String>>,
) -> Result<(), String> {
    require_main_window(&window)?;
    let extract = verify_active_extract_dir(&extract_dir)?;
    let target = validate_exe_target_dir(&target_dir)?;
    run_blocking_update(move || {
        maapetit_update::apply_incremental_update(
            extract.to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
            deleted_files,
            deleted_dirs,
        )
    })
    .await
}

#[tauri::command]
pub async fn apply_project_patch(
    window: WebviewWindow,
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let extract = verify_active_extract_dir(&extract_dir)?;
    let target = validate_exe_target_dir(&target_dir)?;
    maapetit_update::apply_project_patch(
        extract.to_string_lossy().into_owned(),
        target.to_string_lossy().into_owned(),
        new_version,
    )
    .await
}

#[tauri::command]
pub async fn apply_full_update(
    window: WebviewWindow,
    extract_dir: String,
    target_dir: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let extract = verify_active_extract_dir(&extract_dir)?;
    let target = validate_exe_target_dir(&target_dir)?;
    run_blocking_update(move || {
        maapetit_update::apply_full_update(
            extract.to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
        )
    })
    .await
}

#[tauri::command]
pub async fn cleanup_extract_dir(
    window: WebviewWindow,
    extract_dir: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let dir = clear_active_extract_dir(&extract_dir)?;
    run_blocking_update(move || {
        maapetit_update::cleanup_extract_dir(dir.to_string_lossy().into_owned())
    })
    .await
}

#[tauri::command]
pub async fn fallback_update(
    window: WebviewWindow,
    extract_dir: String,
    target_dir: String,
    new_version: String,
) -> Result<String, String> {
    require_main_window(&window)?;
    let extract = verify_active_extract_dir(&extract_dir)?;
    let target = validate_exe_target_dir(&target_dir)?;
    run_blocking_update(move || {
        maapetit_update::fallback_update(
            extract.to_string_lossy().into_owned(),
            target.to_string_lossy().into_owned(),
            new_version,
        )
    })
    .await
}

#[tauri::command]
pub async fn cleanup_update_artifacts(
    window: WebviewWindow,
    target_dir: String,
    cache_dir: String,
) -> Result<(), String> {
    require_main_window(&window)?;
    let target = validate_exe_target_dir(&target_dir)?;
    let (cache, staging) = validate_cleanup_cache_dir(&cache_dir)?;
    run_blocking_update(move || {
        let target_str = target.to_string_lossy().into_owned();
        maapetit_update::cleanup_update_artifacts(
            target_str.clone(),
            cache.to_string_lossy().into_owned(),
        )?;
        maapetit_update::cleanup_update_artifacts(
            target_str,
            staging.to_string_lossy().into_owned(),
        )
    })
    .await
}

// ============================================================================
// Download
// ============================================================================

#[tauri::command]
pub async fn get_github_release_by_version(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    owner: String,
    repo: String,
    target_version: String,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Option<GitHubRelease>, GitHubFetchError> {
    require_main_window(&window)
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    let custom_mirrors = validate_custom_mirrors(custom_mirrors)
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    let proxy_url = state
        .update_proxy()
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    maapetit_update::get_github_release_by_version(
        &state,
        owner,
        repo,
        target_version,
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

#[tauri::command]
pub async fn get_github_releases(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    owner: String,
    repo: String,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<Vec<GitHubRelease>, GitHubFetchError> {
    require_main_window(&window)
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    let custom_mirrors = validate_custom_mirrors(custom_mirrors)
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    let proxy_url = state
        .update_proxy()
        .map_err(|message| GitHubFetchError::InvalidResponse { message })?;
    maapetit_update::get_github_releases(
        &state,
        owner,
        repo,
        proxy_url,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn download_file(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    app: tauri::AppHandle,
    url: String,
    save_path: String,
    total_size: Option<u64>,
    proxy_url: Option<String>,
    expected_sha256: Option<String>,
    custom_mirrors: Option<Vec<String>>,
    custom_mirrors_only: Option<bool>,
) -> Result<DownloadResult, String> {
    require_main_window(&window)?;
    let custom_mirrors = validate_custom_mirrors(custom_mirrors)?;
    let host_rid = maapetit_update::host_mirrorchyan_rid(&state);
    let prepared = prepare_verified_download_request(
        &url,
        &save_path,
        expected_sha256,
        host_rid.as_deref(),
    )?;
    let proxy_url = state.desktop_update_proxy(
        proxy_url,
        prepared.trusted_source == TrustedSourceKind::OfficialGitHub,
    )?;
    let source_url = url.clone();
    let mut result = maapetit_update::download_file(
        move |progress| {
            use tauri::Emitter;
            if let Err(error) = app.emit("download-progress", progress) {
                log::error!("Failed to emit download progress: {error}");
            }
        },
        url,
        prepared.staged_save.to_string_lossy().into_owned(),
        total_size,
        proxy_url,
        prepared.expected_sha256,
        custom_mirrors,
        custom_mirrors_only,
    )
    .await?;
    let actual_path = result.actual_save_path.clone();
    let integrity_source = result.integrity_source;
    let downloaded_from_original = result.downloaded_from_original;
    let registered = run_blocking_update(move || {
        register_downloaded_artifact(
            &source_url,
            &actual_path,
            integrity_source,
            downloaded_from_original,
            host_rid.as_deref(),
        )
    })
    .await?;
    result.actual_save_path = registered.to_string_lossy().into_owned();
    Ok(result)
}

#[tauri::command]
pub fn cancel_download(window: WebviewWindow, save_path: String) -> Result<(), String> {
    require_main_window(&window)?;
    let staged_save = resolve_staging_cancel_path(&save_path)?;
    maapetit_update::cancel_download(staged_save.to_string_lossy().into_owned())
}

// ============================================================================
// Notifications
// ============================================================================

fn check_weixin(window: &tauri::WebviewWindow) -> Result<(), weixin::Fault> {
    require_weixin_access(window.label(), option_env!("VITE_CLAWBOT_LAB") != Some("1"))
}

#[tauri::command]
pub async fn wx_start(
    window: tauri::WebviewWindow,
    replace_id: Option<String>,
) -> Result<Value, Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::start(replace_id).await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_poll(
    window: tauri::WebviewWindow,
    id: String,
    pin: Option<String>,
) -> Result<Value, Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::poll(id, pin).await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_confirm(window: tauri::WebviewWindow, id: String) -> Result<Value, Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::confirm(id).await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_clear(window: tauri::WebviewWindow, id: String) -> Result<(), Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::clear(id).await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub fn wx_snapshot(window: tauri::WebviewWindow) -> Result<Value, Value> {
    use tauri::{Emitter, Manager};
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::observe(|| {
        let handle = window.app_handle().clone();
        let label = window.label().to_owned();
        move |value| {
            let _ = handle.emit_to(label.as_str(), "wx-session", value);
        }
    });
    weixin::snapshot().map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_restore(window: tauri::WebviewWindow) -> Result<Value, Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::restore().await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_set_automatic(
    window: tauri::WebviewWindow,
    id: String,
    enabled: bool,
) -> Result<(), Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::set_automatic(id, enabled).await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub async fn wx_unlink(window: tauri::WebviewWindow) -> Result<(), Value> {
    check_weixin(&window).map_err(weixin::Fault::wire)?;
    weixin::unlink().await.map_err(weixin::Fault::wire)
}

#[tauri::command]
pub fn private_webhook_access(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    spec: maapetit_config::WebhookSpec,
    allow: Option<bool>,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Main window required".into());
    }
    state.private_webhook_access(&spec, allow)
}

#[tauri::command]
pub async fn send_external_notifications(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<NotificationChannelResult>, &'static str> {
    check_direct_notification_ipc(&window, &configs, &title, &content, false)?;
    Ok(maapetit_notification::send_external_notifications(configs, title, content).await)
}

#[tauri::command]
pub async fn send_external_notifications_v2(
    window: tauri::WebviewWindow,
    configs: Vec<NotificationConfig>,
    title: String,
    content: String,
) -> Result<Vec<ChannelDeliveryResult>, &'static str> {
    check_direct_notification_ipc(&window, &configs, &title, &content, false)?;
    Ok(maapetit_notification::send_external_notifications_v2(configs, title, content).await)
}

#[tauri::command]
pub async fn test_external_notification(
    window: tauri::WebviewWindow,
    config: NotificationConfig,
    title: String,
    content: String,
) -> Result<(), String> {
    check_direct_notification_ipc(&window, std::slice::from_ref(&config), &title, &content, false)?;
    maapetit_notification::test_external_notification(config, title, content).await
}

#[tauri::command]
pub async fn test_external_notification_v2(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    config: NotificationConfig,
    locale: Option<String>,
) -> Result<ChannelDeliveryResult, &'static str> {
    check_direct_notification_ipc(&window, std::slice::from_ref(&config), "", "", true)?;
    Ok(maapetit_app::test_notification(&state, config, locale).await)
}

#[tauri::command]
pub async fn desktop_notification(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    enabled: Option<bool>,
    test: bool,
    locale: Option<String>,
) -> Result<
    (
        bool,
        maapetit_notification::desktop::Capability,
        Option<ChannelDeliveryResult>,
    ),
    &'static str,
> {
    use maapetit_notification::desktop;
    if window.label() != "main" || (test && enabled.is_some()) {
        return Err("Invalid desktop request");
    }
    let (active, capability) =
        tokio::task::spawn_blocking(move || desktop::settings(enabled, test))
            .await
            .map_err(|_| "Desktop unavailable")??;
    if !test {
        return Ok((active, capability, None));
    }
    let receipt = maapetit_app::test_notification(&state, desktop::sample(), locale).await;
    let (active, capability) = tokio::task::spawn_blocking(|| desktop::settings(None, false))
        .await
        .map_err(|_| "Desktop unavailable")?
        .unwrap_or((active, capability));
    Ok((active, capability, Some(receipt)))
}

#[tauri::command]
pub fn notification_delivery_history(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<maapetit_app::DeliveryHistorySnapshot, &'static str> {
    if window.label() != "main" {
        return Err("Notification history requires the main window");
    }
    Ok(maapetit_app::notification_delivery_history(&state))
}

#[tauri::command]
pub async fn qq_bind_start(window: WebviewWindow) -> Result<QqBindStartResult, String> {
    require_main_window(&window)?;
    maapetit_notification::qq_bind_start().await
}

#[tauri::command]
pub async fn qq_bind_poll(
    window: WebviewWindow,
    session_id: String,
) -> Result<QqBindPollResult, String> {
    require_main_window(&window)?;
    maapetit_notification::qq_bind_poll(session_id).await
}

#[tauri::command]
pub async fn qq_botkey_start(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    credentials: maapetit_app::qq_botkey::Credentials,
) -> Result<maapetit_app::qq_botkey::Start, String> {
    require_main_window(&window)?;
    Ok(maapetit_app::qq_botkey::start(state.inner().clone(), credentials))
}

// ============================================================================
// App Config & Telemetry
// ============================================================================

#[tauri::command]
pub fn read_config(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<serde_json::Value, String> {
    require_main_window(&window)?;
    state.desktop_config()
}

/// Commit before notifying subscribers.
#[tauri::command]
pub fn save_config(
    window: WebviewWindow,
    events: State<'_, Arc<maapetit_maa::EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    revision: u64,
    config: serde_json::Value,
    change: Option<String>,
    degraded: Option<bool>,
) -> Result<maapetit_config::CommitReceipt, maapetit_config::CommitError> {
    require_main_commit(&window)?;
    let next = state.save_desktop(revision, config, degraded.unwrap_or(false))?;
    // Keep the process-wide manual window in step with the saved settings so
    // overlay/UID-cover helpers follow the same window immediately.
    maapetit_app::apply_window_selection(&state);
    maapetit_maa::emit_config_changed(&events, next.revision, change);
    Ok(next)
}

#[tauri::command]
pub fn take_config_recovery_notice(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<Option<ConfigRecoveryNotice>, String> {
    require_main_window(&window)?;
    state.take_recovery_notice()
}

#[tauri::command]
pub async fn telemetry_init(
    window: WebviewWindow,
    config: TelemetryInitConfig,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_telemetry::telemetry_init(config).await;
    Ok(())
}

#[tauri::command]
pub async fn telemetry_set_enabled(
    window: WebviewWindow,
    enabled: bool,
    route_telemetry_enabled: Option<bool>,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_telemetry::telemetry_set_enabled(enabled, route_telemetry_enabled).await;
    Ok(())
}

/// Copy a desktop file into the managed background store.
#[tauri::command]
pub fn import_background(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    path: std::path::PathBuf,
) -> Result<String, String> {
    require_main_window(&window)?;
    maapetit_assets::import(state.data(), &path).map_err(|e| e.to_string())
}

/// Resolve a managed background for the desktop WebView.
#[tauri::command]
pub fn read_background(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    name: String,
) -> Result<tauri::ipc::Response, String> {
    require_main_window(&window)?;
    maapetit_assets::background(state.data(), &name)
        .map(|asset| tauri::ipc::Response::new(asset.bytes))
        .map_err(|e| e.to_string())
}

/// Both transports parse imports as constrained business changes, including desktop imports.
#[tauri::command]
pub fn config_import(
    window: WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    events: State<'_, Arc<EventBus>>,
    payload: maapetit_config::ConfigChange,
) -> Result<u64, maapetit_config::CommitError> {
    require_main_commit(&window)?;
    let revision = state.apply_web(payload)?.revision;
    maapetit_app::apply_capture_settings(&state);
    maapetit_maa::emit_config_changed(&events, revision, None);
    Ok(revision)
}

#[tauri::command]
pub async fn aggregator_capture_shop_item(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
) -> Result<maapetit_maa::shop_ocr::ShopOcrCaptureResult, String> {
    require_main_window(&window)?;
    maapetit_maa::shop_ocr::aggregator_capture_shop_item_impl(state.inner()).await
}

#[tauri::command]
pub async fn aggregator_market_image_ocr(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    image_b64: String,
    rois: Option<Vec<[i32; 4]>>,
) -> Result<maapetit_maa::market_image_ocr::MarketImageOcrResult, String> {
    require_main_window(&window)?;
    maapetit_maa::market_image_ocr::aggregator_market_image_ocr_impl(state.inner(), image_b64, rois)
        .await
}

#[tauri::command]
pub async fn aggregator_release_shop_ocr(window: WebviewWindow) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_maa::shop_ocr::aggregator_release_shop_ocr_impl().await;
    Ok(())
}

#[tauri::command]
pub async fn maa_capture_frame_size(
    window: WebviewWindow,
    state: State<'_, Arc<MaaState>>,
    instance_id: String,
) -> Result<[u32; 2], String> {
    require_main_window(&window)?;
    // Screenshot + wait is blocking FFI work. Keep it off the Tauri async thread and
    // let `capture_frame_size_impl` release the instances lock before waiting.
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        maapetit_maa::capture_frame_size(&state, &instance_id)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn reset_locked_config_secrets(
    window: WebviewWindow,
    events: State<'_, Arc<maapetit_maa::EventBus>>,
    state: State<'_, Arc<AppConfigState>>,
    revision: u64,
    change: String,
) -> Result<u64, maapetit_config::CommitError> {
    require_main_commit(&window)?;
    let next = state.reset_locked(revision)?;
    maapetit_maa::emit_config_changed(&events, next, Some(change));
    Ok(next)
}

/// 前端按内置格式生成钓鱼统计小结后，由指令网关按发起通道（QQ/微信）发回私聊。
#[tauri::command]
pub async fn qq_stats_reply(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
    plain: String,
    markdown: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_app::bot::complete_stats(&project, &request_id, &plain, markdown.as_deref()).await
}

/// 桌面端执行启动前复核请求 ID、期限、开关、绑定和实例。
#[tauri::command]
pub fn qq_start_check(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    Ok(maapetit_app::bot::validate_start_request(&project, &request_id).is_ok())
}

/// 预检完成后认领一次性执行资格；失败会撤销尚未执行的请求。
#[tauri::command]
pub fn qq_start_claim(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
) -> Result<bool, String> {
    require_main_window(&window)?;
    Ok(maapetit_app::bot::claim_start_request(&project, &request_id).is_ok())
}

/// 桌面端完成 QQ/微信启动请求后回传真实结果。
#[tauri::command]
pub async fn qq_start_result(
    window: WebviewWindow,
    project: State<'_, Arc<AppConfigState>>,
    request_id: String,
    status: String,
    reason: Option<String>,
) -> Result<(), String> {
    require_main_window(&window)?;
    maapetit_app::bot::complete_start(&project, &request_id, &status, reason.as_deref()).await
}

#[tauri::command]
pub async fn subscription_notification_available(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
) -> Result<bool, &'static str> {
    if window.label() != "main" {
        return Ok(false);
    }
    let config = Arc::clone(state.inner());
    tokio::task::spawn_blocking(move || maapetit_app::subscription_notification_available(&config))
        .await
        .map_err(|_| "Subscription check failed")
}

#[tauri::command]
pub async fn begin_subscription_notification(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    kind: maapetit_app::SubscriptionKind,
) -> Result<Option<maapetit_app::SubscriptionNotification>, &'static str> {
    if window.label() != "main" {
        return Ok(None);
    }
    let config = Arc::clone(state.inner());
    let star = (kind == maapetit_app::SubscriptionKind::StarOrder)
        .then(super::overlay::star_order::claim);
    tokio::task::spawn_blocking(move || match star {
        Some(grant) => maapetit_app::begin_star_order(&config, grant?),
        None => maapetit_app::begin_subscription_notification(&config, kind),
    })
    .await
    .map_err(|_| "Subscription preparation failed")
}

#[tauri::command]
pub async fn submit_subscription_notification(
    window: tauri::WebviewWindow,
    state: State<'_, Arc<AppConfigState>>,
    token: String,
    title: String,
    body: String,
) -> Result<Vec<maapetit_notification::ChannelDeliveryResult>, String> {
    if window.label() != "main" {
        return Err("仅桌面主窗口可提交订阅提醒".into());
    }
    if title.len() > MAX_DIRECT_NOTIFICATION_TITLE_BYTES
        || body.len() > MAX_DIRECT_NOTIFICATION_CONTENT_BYTES
    {
        return Err("Notification content too large".into());
    }
    Ok(maapetit_app::submit_subscription_notification(&state, &token, title, body).await)
}

#[tauri::command]
pub fn cancel_subscription_notification(window: tauri::WebviewWindow, token: String) {
    if window.label() == "main" {
        maapetit_app::cancel_subscription_notification(&token);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_login_window_asks_for_nothing() {
        let capability: Value = serde_json::from_str(include_str!("../../capabilities/pearpal-login.json")).unwrap();
        assert_eq!(capability["windows"], serde_json::json!([LOGIN_WINDOW]));
        assert!(require_page_of_ours(LOGIN_WINDOW).is_err());
        assert!(require_page_of_ours("main").is_ok());
    }

    #[test]
    fn desktop_run_task_rejects_append_during_cleanup_while_manual_stop_interrupts() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let data = tempfile::tempdir().unwrap();
        let project = Arc::new(AppConfigState::open(&root, data.path()));
        let state = Arc::new(MaaState::default());
        let events = Arc::new(EventBus::new(16));
        let mut rx = events.subscribe();

        let permit = maapetit_maa::Reservation::acquire(
            &state,
            "inst-1",
            maapetit_maa::ActiveRun {
                id: "run-desktop-cleanup".into(),
                trigger: maapetit_maa::RunTrigger::Schedule,
                started_at: 1,
                policy: Some("night".into()),
            },
            &events,
        )
        .unwrap();
        assert_eq!(
            maapetit_maa::stop_scheduled_task(&state, "inst-1", "run-desktop-cleanup").unwrap(),
            maapetit_maa::StopOutcome::Requested
        );
        permit
            .begin_cleanup_segment(&[Some("t-close")], &events)
            .unwrap();
        assert!(permit.signal().in_cleanup());
        assert!(!permit.signal().requested());
        while rx.try_recv().is_ok() {}

        let err = run_task_command(
            &project,
            &events,
            &state,
            "inst-1",
            maapetit_maa::TaskConfig {
                entry: "MaaPetit_CoastalFishing".into(),
                pipeline_override: "{}".into(),
                selected_task_id: Some("t-extra".into()),
                task_name: Some("CoastalFishing".into()),
                options: None,
            },
            "run-desktop-cleanup",
        )
        .unwrap_err();
        assert!(err.contains("收尾"), "expected cleanup error, got: {err}");
        while let Ok(evt) = rx.try_recv() {
            if let maapetit_maa::CoreEvent::StateChanged { kind, .. } = evt {
                assert_ne!(kind, "task-started");
            }
        }

        // Manual stop interrupts cleanup immediately.
        let outcome =
            maapetit_maa::stop_task(&state, "inst-1", "run-desktop-cleanup").unwrap();
        assert_eq!(outcome, maapetit_maa::StopOutcome::Requested);
        assert!(permit.signal().hard_stopped());
        assert!(permit.signal().requested());
        assert_eq!(
            permit.signal().hard_reason(),
            Some(maapetit_maa::StopReason::User)
        );
    }
}
