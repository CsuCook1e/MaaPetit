//! Per-window IPC label authorization helpers.

use tauri::WebviewWindow;

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

pub(crate) fn require_main_label(label: &str) -> Result<(), String> {
    if label == MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err("Main window required".into())
    }
}

pub(crate) fn require_main_window(window: &WebviewWindow) -> Result<(), String> {
    require_main_label(window.label())
}

pub(crate) fn require_allowed_label(label: &str, allowed: &[&str]) -> Result<(), String> {
    if allowed.contains(&label) {
        Ok(())
    } else {
        Err("Window not authorized for this command".into())
    }
}

pub(crate) fn require_window_label(
    window: &WebviewWindow,
    allowed: &[&str],
) -> Result<(), String> {
    require_allowed_label(window.label(), allowed)
}
