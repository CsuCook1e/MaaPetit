pub mod commands;
pub mod hdr;
pub mod mouse_guard;
mod mxu_actions;
pub mod screenshot_service;
mod tray;
mod web_server;
pub mod ws_broadcast;

use commands::{AppConfigState, MaaState};
use std::sync::Arc;
use tauri::Manager;
use tauri_plugin_log::{RotationStrategy, Target, TargetKind, TimezoneStrategy};
use ws_broadcast::WsBroadcast;

/// 探测当前图形会话类型（仅 Linux 有意义），返回 `x11` / `wayland` / `unknown`。
///
/// 判断顺序与 `mxu_actions` 里的电源实现保持一致：先看 `XDG_SESSION_TYPE`，
/// 再退回 `WAYLAND_DISPLAY` 是否存在。两者都拿不到时返回 `unknown`，
/// 由前端按「宁可假设 X11」处理，避免把可用的键盘快捷键误报成不可用。
fn detect_session_type() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        if let Ok(value) = std::env::var("XDG_SESSION_TYPE") {
            match value.trim().to_ascii_lowercase().as_str() {
                "wayland" => return "wayland",
                "x11" => return "x11",
                _ => {}
            }
        }
        if std::env::var_os("WAYLAND_DISPLAY").is_some() {
            return "wayland";
        }
        if std::env::var_os("DISPLAY").is_some() {
            return "x11";
        }
        "unknown"
    }
    #[cfg(not(target_os = "linux"))]
    {
        "unknown"
    }
}

/// 生成注入到 WebView 的初始化脚本，把会话类型暴露给前端。
///
/// 必须走 `initialization_script`（而不是等前端 invoke）—— 全局快捷键的注册发生在
/// 首屏渲染之后，若会话类型晚到，界面会短暂显示错误的可用性提示。
/// 非 Linux 平台不注入，返回 `None`。
fn session_marker_json() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let kind = detect_session_type();
    Some(format!(
        "window.__MAAPETIT_SESSION__ = {{ type: {}, source: 'backend' }};",
        serde_json::to_string(kind).ok()?
    ))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 日志目录：exe 目录/debug/logs（与前端日志同目录）
    let logs_dir = commands::utils::get_logs_dir();

    // 确保日志目录存在
    let _ = std::fs::create_dir_all(&logs_dir);

    // 自动迁移旧版注册表自启动到任务计划程序
    //TODO：26年2月写的，应该过几个月这自动迁移就能去除了，等旧版的都更上来
    #[cfg(windows)]
    commands::system::migrate_legacy_autostart();

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--autostart".into()]),
        ))
        .plugin(
            tauri_plugin_log::Builder::new()
                // 默认约 40KB + KeepOne 会整文件删除，不便排查；改为单文件更大且保留多份轮转档
                .max_file_size(1 * 1024 * 1024)
                .rotation_strategy(RotationStrategy::KeepSome(8))
                .targets({
                    #[allow(unused_mut)]
                    let mut targets = vec![Target::new(TargetKind::Folder {
                        path: logs_dir,
                        file_name: Some("mxu-tauri".into()),
                    })];
                    // debug 构建额外输出到标准流便于开发调试
                    #[cfg(debug_assertions)]
                    targets.push(Target::new(TargetKind::Stdout));
                    targets
                })
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Debug)
                .build(),
        )
        .setup(|app| {
            // 创建 MaaState 并注册为 Tauri 管理状态
            let maa_state = Arc::new(MaaState::default());

            // 创建 AppConfigState：加载 interface.json 和配置文件
            let app_config = Arc::new(AppConfigState::default());

            // 创建 WebSocket 广播器（容量 256，被 emit_callback_event/emit_agent_output 共用）
            let ws_broadcast = Arc::new(WsBroadcast::new(256));

            // 加载 interface.json（含 import 处理和翻译）
            match commands::utils::get_exe_directory() {
                Ok(exe_dir) => {
                    app_config.load_interface(&exe_dir);
                }
                Err(e) => {
                    log::warn!("AppConfigState: could not get exe dir: {}", e);
                }
            }

            // 加载配置文件
            match commands::utils::get_app_data_dir() {
                Ok(data_dir) => {
                    app_config.load_config(&data_dir);

                    // 把旧版 XOR+Base64 的 CDK / GitHub PAT 迁移到系统凭据库。
                    // 迁移失败不会阻止启动，也不会删除旧字段（可回滚）。
                    match commands::credential::migrate_legacy_at_startup(&app_config, &data_dir) {
                        Ok(report) if !report.migrated.is_empty() => {
                            log::info!("Credential migration: migrated {:?}", report.migrated);
                        }
                        Ok(_) => {}
                        Err(error) => {
                            log::error!(
                                "Credential migration failed (legacy fields preserved): {}",
                                error
                            );
                        }
                    }
                }
                Err(e) => {
                    log::warn!("AppConfigState: could not get data dir: {}", e);
                }
            }

            // 尽早初始化遥测，使后续启动流程中的崩溃也能上报
            commands::telemetry::init_at_startup(&app_config);

            // 先注册共享状态，再启动依赖这些状态的后台任务，避免启动竞态
            app.manage(ws_broadcast.clone());
            app.manage(app_config.clone());
            let aggregator = Arc::new(
                commands::aggregator::AggregatorState::new(
                    commands::utils::get_app_data_dir()
                        .ok()
                        .map(|d| d.join("cache").join("aggregator")),
                )
                .map_err(std::io::Error::other)?,
            );
            app.manage(aggregator.clone());

            // 启动 HTTP Web 服务器（后台 tokio 任务，不阻塞 Tauri 启动）
            {
                let maa_clone = maa_state.clone();
                let cfg_clone = app_config.clone();
                let ws_clone = ws_broadcast.clone();
                let aggregator_clone = aggregator.clone();
                let app_handle = app.handle().clone();

                let settings = app_config.config.lock().unwrap();
                let settings_obj = settings.get("settings");

                let web_server_enabled = settings_obj
                    .and_then(|s| s.get("webServerEnabled"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let allow_lan_access = settings_obj
                    .and_then(|s| s.get("allowLanAccess"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                let web_port = settings_obj
                    .and_then(|s| s.get("webServerPort"))
                    .and_then(|v| v.as_u64())
                    .and_then(|v| u16::try_from(v).ok())
                    .filter(|&p| p > 0)
                    .unwrap_or(web_server::DEFAULT_PORT);

                web_server::set_web_server_enabled(web_server_enabled);

                drop(settings);

                if web_server_enabled {
                    tauri::async_runtime::spawn(async move {
                        web_server::start_web_server(
                            cfg_clone,
                            maa_clone,
                            app_handle,
                            ws_clone,
                            aggregator_clone,
                            web_port,
                            allow_lan_access,
                        )
                        .await;
                    });
                }
            }

            // 启动时异步清理 cache/old 目录（更新残留的旧文件），不阻塞应用启动
            if let Ok(data_dir) = commands::get_data_dir() {
                let old_dir = std::path::Path::new(&data_dir).join("cache").join("old");
                if old_dir.exists() {
                    std::thread::spawn(move || {
                        let (deleted, failed) = commands::cleanup_dir_contents(&old_dir);
                        if deleted > 0 || failed > 0 {
                            if failed == 0 {
                                log::info!("Cleaned up cache/old: {} items deleted", deleted);
                            } else {
                                log::warn!(
                                    "Cleaned up cache/old: {} deleted, {} failed",
                                    deleted,
                                    failed
                                );
                            }
                        }
                    });
                }
            }

            // 启动、手动初始化和安装运行库后的重试共用加载状态。
            if let Err(error) = commands::maa_library::load(&maa_state, None) {
                log::error!("MaaFramework startup initialization failed: {}", error);
            }

            app.manage(maa_state);

            // 创建主窗口前清理可重建的 WebView2 磁盘缓存（此时 WebView2 尚未锁定文件）
            if let Ok(data_dir) = commands::utils::get_app_data_dir() {
                let stats = commands::storage_cleanup::run_pre_window_cleanup(&data_dir);
                if stats.deleted_files > 0 {
                    log::info!(
                        "Pre-window WebView2 cache cleanup: {} files deleted, {} bytes freed",
                        stats.deleted_files,
                        stats.freed_bytes
                    );
                }

                // 异步执行一次日志分区容量兜底裁剪，不阻塞主窗口创建，也不受前端常驻辅助或自动启动任务状态影响
                let startup_cleanup_dir = data_dir.clone();
                std::thread::spawn(move || {
                    let log_stats = commands::storage_cleanup::enforce_log_size_budgets_at(
                        &startup_cleanup_dir,
                        None,
                        std::time::SystemTime::now(),
                    );
                    if log_stats.deleted_files > 0 {
                        log::info!(
                            "Startup log budget cleanup: {} files deleted, {} bytes freed",
                            log_stats.deleted_files,
                            log_stats.freed_bytes
                        );
                    }
                });
            }

            // 显式创建主窗口并指定便携数据目录，避免 Tauri 在 Windows 下回退创建
            // %LOCALAPPDATA%\org.maapetit.desktop 而受外部目录权限或系统隔离策略影响。
            if let Some(main_cfg) = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == "main")
                .cloned()
            {
                // 仅 Windows 分支会改写 builder；非 Windows（Linux/macOS）只读取配置，不需要 mut。
                #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
                let mut builder =
                    tauri::WebviewWindowBuilder::from_config(app.handle(), &main_cfg)?;

                // 把会话类型（X11 / Wayland）在页面脚本执行前注入前端。
                // 前端据此判断全局快捷键等 X11-only 能力是否可靠 —— 这类信息不能靠 UA 推断。
                if let Some(session_json) = session_marker_json() {
                    // 记一条日志：「没注入」和「注入了但前端没读到」从外部看是一样的，
                    // 只有落日志才能事后分清是哪一种。
                    log::info!(
                        "WebView session marker injected: {}",
                        detect_session_type()
                    );
                    builder = builder.initialization_script(&session_json);
                }

                #[cfg(target_os = "windows")]
                {
                    if let Ok(data_dir) = commands::utils::get_app_data_dir() {
                        builder =
                            builder.data_directory(data_dir.join("cache").join("webview_data"));
                    }
                    // Windows 下移除系统标题栏（使用自定义标题栏）
                    builder = builder.decorations(false);
                }
                // WebKitGTK 在映射之前不会运行页面脚本，而前端首屏流程又要自己调用 show()，
                // 于是 Linux 上窗口会永远停在隐藏状态。这里建窗后直接显示；Windows 仍由前端控制，
                // 保持原有的防闪烁行为。
                #[cfg(target_os = "linux")]
                builder.build()?.show()?;
                #[cfg(not(target_os = "linux"))]
                builder.build()?;
            }

            // 初始化系统托盘
            if let Err(e) = tray::init_tray(app.handle()) {
                log::error!("Failed to initialize system tray: {}", e);
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::aggregator::aggregator_fetch,
            commands::aggregator::aggregator_mutate,
            commands::aggregator::aggregator_get_icon,
            commands::aggregator::aggregator_cache_status,
            commands::aggregator::aggregator_clear_cache,
            commands::account_state::get_account_state,
            commands::redeem_codes::get_redeem_codes_state,
            commands::redeem_codes::set_redeem_code_status,
            commands::fishing_stats::get_fishing_stats,
            commands::fishing_stats::clear_fishing_stats,
            commands::fishing_overlay::sync_fishing_overlay,
            commands::fishing_overlay::get_fishing_overlay_config,
            commands::fishing_overlay::fishing_overlay_set_size,
            commands::fishing_overlay::fishing_overlay_begin_drag,
            commands::fishing_overlay::fishing_overlay_finish_drag,
            commands::fishing_overlay::fishing_overlay_focus_game,
            commands::debug_overlay::sync_debug_overlay,
            commands::debug_overlay::set_debug_overlay_size,
            commands::debug_overlay::debug_overlay_drag_start,
            commands::debug_overlay::debug_overlay_drag_end,
            commands::debug_overlay::get_debug_overlay_options,
            commands::debug_overlay::get_debug_overlay_snapshot,
            commands::debug_overlay::push_debug_overlay_ui_log,
            commands::debug_overlay::clear_debug_overlay_logs,
            commands::user_routes::list_routes,
            commands::user_routes::save_user_route,
            commands::user_routes::delete_user_route,
            // Maa 核心命令
            commands::maa_core::maa_init,
            commands::maa_core::maa_set_resource_dir,
            commands::maa_core::maa_get_version,
            commands::maa_core::maa_check_version,
            commands::maa_core::maa_find_adb_devices,
            commands::maa_core::maa_find_win32_windows,
            commands::maa_core::maa_diagnose_win32_windows,
            commands::maa_core::maa_find_wlroots_sockets,
            commands::maa_core::maa_find_gamescope_instances,
            commands::maa_core::maa_create_instance,
            commands::maa_core::maa_destroy_instance,
            commands::maa_core::maa_release_controller,
            commands::window_hold::maa_acquire_window_hold,
            commands::window_hold::maa_release_window_hold,
            commands::maa_core::maa_connect_controller,
            commands::maa_core::maa_get_connection_status,
            commands::maa_core::maa_load_resource,
            commands::maa_core::maa_is_resource_loaded,
            commands::maa_core::maa_get_resource_hash,
            commands::maa_core::maa_destroy_resource,
            commands::maa_core::maa_run_task,
            commands::maa_core::maa_get_task_status,
            commands::maa_core::maa_stop_task,
            commands::maa_core::maa_take_stop_request,
            commands::maa_core::maa_override_pipeline,
            commands::maa_core::maa_is_running,
            commands::maa_core::maa_post_click,
            commands::maa_core::maa_post_screencap,
            commands::maa_core::maa_get_cached_image,
            commands::maa_core::maa_screenshot_subscribe,
            commands::maa_core::maa_screenshot_unsubscribe,
            commands::maa_core::set_hdr_capture_settings,
            // Agent 命令
            commands::maa_agent::maa_start_tasks,
            commands::maa_agent::maa_stop_agent,
            // 文件操作命令
            commands::file_ops::read_local_file,
            commands::file_ops::read_local_file_base64,
            commands::file_ops::local_file_exists,
            commands::file_ops::get_exe_dir,
            commands::file_ops::get_data_dir,
            commands::file_ops::clear_log_files,
            commands::file_ops::cleanup_expired_logs,
            commands::storage_cleanup::trim_log_budgets,
            commands::storage_cleanup::get_storage_usage,
            commands::storage_cleanup::cleanup_cache_artifacts,
            commands::storage_cleanup::clear_unused_webview2_runtime,
            commands::file_ops::get_cwd,
            commands::file_ops::check_exe_path,
            commands::file_ops::set_executable,
            commands::file_ops::export_logs,
            // 状态查询命令
            commands::state::maa_get_instance_state,
            commands::state::maa_get_all_states,
            commands::state::log_to_stdout,
            commands::state::push_log,
            commands::state::get_all_logs,
            commands::state::clear_instance_logs,
            // 凭据与 MirrorChyan 更新命令（secret 只存在系统凭据库）
            commands::credential::set_credential,
            commands::credential::delete_credential,
            commands::credential::credential_status,
            commands::mirrorchyan::check_mirrorchyan_update,
            // 更新安装命令
            commands::update::begin_update_install,
            commands::update::end_update_install,
            commands::update::extract_zip,
            commands::update::check_changes_json,
            commands::update::apply_incremental_update,
            commands::project_patch::apply_project_patch,
            commands::update::apply_full_update,
            commands::update::cleanup_extract_dir,
            commands::update::fallback_update,
            commands::update::move_file_to_old,
            commands::update::cleanup_update_artifacts,
            // 下载命令
            commands::download::get_github_release_by_version,
            commands::download::get_github_releases,
            commands::download::download_file,
            commands::download::cancel_download,
            // 外部通知命令
            commands::notification::send_external_notifications,
            commands::notification::send_external_notifications_v2,
            commands::notification::test_external_notification,
            commands::notification::test_external_notification_v2,
            commands::notification::qq_bind_start,
            commands::notification::qq_bind_poll,
            // 系统相关命令
            commands::system::set_mouse_hotkeys,
            commands::system::is_elevated,
            commands::system::is_workstation_locked,
            commands::system::is_autostart,
            commands::system::get_start_instance,
            commands::system::has_quit_after_run_flag,
            commands::system::restart_app,
            commands::system::restart_as_admin,
            commands::system::maa_set_save_draw,
            commands::system::run_and_wait,
            commands::system::set_pre_action_stop,
            commands::system::run_action,
            commands::system::run_pretask,
            commands::system::is_process_running,
            commands::system::get_process_path_from_hwnd,
            commands::system::retry_load_maa_library,
            commands::system::check_vcredist_missing,
            commands::system::get_maa_library_failure,
            commands::system::autostart_enable,
            commands::system::autostart_disable,
            commands::system::autostart_is_enabled,
            commands::system::get_arch,
            commands::system::get_os,
            commands::system::get_system_info,
            commands::system::get_web_server_port,
            commands::system::get_web_server_info,
            commands::system::get_webview2_dir,
            // 托盘相关命令
            commands::tray::set_minimize_to_tray,
            commands::tray::update_tray_icon,
            commands::tray::update_tray_tooltip,
            commands::tray::update_tray_menu,
            // 配置同步命令（WebUI 实时同步）
            commands::app_config::notify_config_changed,
            commands::app_config::take_config_recovery_notice,
            // 匿名遥测命令
            commands::telemetry::telemetry_init,
            commands::telemetry::telemetry_set_enabled,
        ])
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                // 窗口关闭请求：检查是否最小化到托盘
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    if tray::handle_close_requested(window.app_handle()) {
                        api.prevent_close();
                    }
                }
                // 窗口销毁时清理所有 agent 子进程与悬浮窗
                tauri::WindowEvent::Destroyed => {
                    commands::fishing_overlay::destroy_overlay(window.app_handle());
                    commands::debug_overlay::destroy_overlay(window.app_handle());
                    if let Some(state) = window.try_state::<Arc<MaaState>>() {
                        state.cleanup_all_agent_children();
                    }
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // 退出前统一清理 Agent 子进程、释放 Web 监听端口并收尾遥测
            if matches!(event, tauri::RunEvent::Exit) {
                commands::system::cleanup_before_exit(app_handle);
            }
        });
}

#[cfg(test)]
mod session_tests {
    use super::*;

    #[test]
    fn session_marker_is_absent_off_linux() {
        // 非 Linux 平台不注入会话提示，前端据此继续按 X11 假设处理。
        if cfg!(target_os = "linux") {
            return;
        }
        assert!(session_marker_json().is_none());
    }

    #[test]
    fn session_marker_on_linux_is_a_valid_assignment() {
        if !cfg!(target_os = "linux") {
            return;
        }
        let script = session_marker_json().expect("Linux should inject a session marker");
        assert!(script.contains("window.__MAAPETIT_SESSION__"));
        assert!(script.trim_end().ends_with(';'));
        // type 必须是三个已知取值之一，且被引号包裹成合法的 JS 字符串。
        let known = ["\"wayland\"", "\"x11\"", "\"unknown\""];
        assert!(
            known.iter().any(|value| script.contains(value)),
            "unexpected session marker: {script}"
        );
    }
}
