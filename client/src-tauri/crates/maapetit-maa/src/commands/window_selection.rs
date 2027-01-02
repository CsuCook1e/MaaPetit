//! The user's manually selected desktop window, shared by discovery, connection
//! and the Python agent. When present it is authoritative; regex detection is
//! only the fallback when no window has been selected.

use super::toolkit::find_windows;
use super::discovery::Win32Window;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{OnceLock, RwLock};

/// Persisted identity of a manually selected window.
///
/// The fields mirror `settings.selectedWindow` in the client config:
/// `{ "handle": 123, "windowName": "...", "className": "...",
///    "processPath": "...", "processId": 456 }`.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SelectedWindow {
    #[serde(default)]
    pub handle: Option<u64>,
    #[serde(default, rename = "windowName")]
    pub window_name: Option<String>,
    #[serde(default, rename = "className")]
    pub class_name: Option<String>,
    #[serde(default, rename = "processPath")]
    pub process_path: Option<String>,
    #[serde(default, rename = "processId")]
    pub process_id: Option<u32>,
}

impl SelectedWindow {
    pub fn is_meaningful(&self) -> bool {
        self.handle.is_some_and(|h| h != 0)
            || self
                .window_name
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
            || self
                .class_name
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
    }
}

/// Process-wide copy of the manual selection, for subsystems that have no
/// configuration snapshot of their own (overlay anchoring, UID cover, shop
/// OCR capture). `None` keeps the original automatic detection.
static ACTIVE: OnceLock<RwLock<Option<SelectedWindow>>> = OnceLock::new();

/// The last live resolution of the active selection. Overlay, UID-cover and
/// animation loops ask several times per second; re-enumerating the desktop
/// each time is wasteful, and one of those callers runs inside an `EnumWindows`
/// callback. The entry is only reused while the live window still satisfies
/// the saved identity, and is dropped whenever the selection changes.
static RESOLVED: OnceLock<std::sync::Mutex<Option<(SelectedWindow, Win32Window)>>> = OnceLock::new();

fn active_slot() -> &'static RwLock<Option<SelectedWindow>> {
    ACTIVE.get_or_init(|| RwLock::new(None))
}

fn resolved_slot() -> &'static std::sync::Mutex<Option<(SelectedWindow, Win32Window)>> {
    RESOLVED.get_or_init(|| std::sync::Mutex::new(None))
}

/// Publish the current manual selection to every in-process subsystem.
pub fn set_active_window(selected: Option<SelectedWindow>) {
    if let Ok(mut slot) = active_slot().write() {
        *slot = selected.filter(SelectedWindow::is_meaningful);
    }
    if let Ok(mut cached) = resolved_slot().lock() {
        *cached = None;
    }
}

/// Apply `settings.selectedWindow` to the process-wide slot.
pub fn apply_settings_window(settings: &Value) {
    set_active_window(selected_window_from_settings(settings));
}

/// The manual selection published by the host, if any.
pub fn active_window() -> Option<SelectedWindow> {
    active_slot().read().ok().and_then(|slot| slot.clone())
}

/// Resolve the process-wide selection to a live window. Used by subsystems that
/// can only see the desktop: returns `None` for automatic mode and on failure,
/// so they keep their regex fallback.
///
/// The last resolution is cached and validated cheaply against the live window
/// (HWND still alive, title/class unchanged), never by re-enumerating the
/// desktop. A reused or closed HWND fails that check immediately, so a stale
/// cached window is never trusted while the selected window is gone. The saved
/// process path is still applied on the next full resolution.
pub fn active_resolved_window() -> Option<Win32Window> {
    let selected = active_window()?;
    let cached = resolved_slot()
        .lock()
        .ok()
        .and_then(|cached| cached.clone());
    if let Some((cached_selection, window)) = cached {
        if cached_selection == selected && live_window_matches(window.handle, &selected) {
            return Some(window);
        }
    }
    let window = resolve_selected_window(&selected).ok().flatten()?;
    if let Ok(mut cached) = resolved_slot().lock() {
        *cached = Some((selected, window.clone()));
    }
    Some(window)
}

/// Cheap liveness/identity check for a previously resolved window: no desktop
/// enumeration. On Windows the class and title are read straight from the HWND.
fn live_window_matches(handle: u64, selected: &SelectedWindow) -> bool {
    #[cfg(target_os = "windows")]
    {
        use winsafe::HWND;
        if handle == 0 {
            return false;
        }
        // SAFETY: `IsWindow` accepts stale/foreign handles without dereferencing.
        let hwnd = unsafe { HWND::from_ptr(handle as *mut _) };
        if !hwnd.IsWindow() {
            return false;
        }
        let Ok(class_name) = hwnd.GetClassName() else {
            return false;
        };
        let window_name = hwnd.GetWindowText().unwrap_or_default();
        if handle_only(selected) {
            return true;
        }
        // Only check title/class here; opening the window's process on every
        // overlay tick would be the cost this cache exists to avoid.
        let title = selected
            .window_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let class = selected
            .class_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        title.is_none_or(|t| same_text(t, &window_name))
            && class.is_none_or(|c| same_text(c, &class_name))
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (handle, selected);
        false
    }
}

/// The selected live window's HWND, for window-message subsystems that only
/// need a handle (overlay anchor, UID cover).
pub fn active_window_handle() -> Option<u64> {
    active_resolved_window().map(|window| window.handle)
}

/// Parse `settings.selectedWindow`. Missing or malformed selections mean "auto".
pub fn selected_window_from_settings(settings: &Value) -> Option<SelectedWindow> {
    let value = settings.get("selectedWindow")?;
    if !value.is_object() {
        return None;
    }
    let selected: SelectedWindow = serde_json::from_value(value.clone()).ok()?;
    selected.is_meaningful().then_some(selected)
}

#[cfg(target_os = "windows")]
fn process_path_for_handle(handle: u64) -> Option<String> {
    use winsafe::co::{PROCESS, PROCESS_NAME};
    use winsafe::{HPROCESS, HWND};
    if handle == 0 {
        return None;
    }
    // SAFETY: a stale HWND is simply rejected by GetWindowThreadProcessId.
    let hwnd = unsafe { HWND::from_ptr(handle as *mut _) };
    let (_, pid) = hwnd.GetWindowThreadProcessId();
    if pid == 0 {
        return None;
    }
    let process = HPROCESS::OpenProcess(PROCESS::QUERY_LIMITED_INFORMATION, false, pid).ok()?;
    process.QueryFullProcessImageName(PROCESS_NAME::WIN32).ok()
}

#[cfg(not(target_os = "windows"))]
fn process_path_for_handle(_handle: u64) -> Option<String> {
    None
}

fn same_text(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

fn same_path(a: &str, b: &str) -> bool {
    a.replace('/', "\\")
        .trim()
        .to_lowercase()
        == b.replace('/', "\\").trim().to_lowercase()
}

/// The saved identity that a live window must match. Every identity field that
/// was saved (title and/or class name) must match; the process path only
/// refines the score. This prevents a parent/menu window of the same streaming
/// application (often the same class and process) from being accepted when the
/// selected window is closed.
fn identity_score(window: &Win32Window, selected: &SelectedWindow) -> u8 {
    let title = selected
        .window_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let class = selected
        .class_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let process = selected
        .process_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if title.is_none() && class.is_none() {
        return 0;
    }
    if title.is_some_and(|t| !same_text(t, &window.window_name)) {
        return 0;
    }
    if class.is_some_and(|c| !same_text(c, &window.class_name)) {
        return 0;
    }
    let process_match = process.is_some_and(|p| {
        process_path_for_handle(window.handle).is_some_and(|live| same_path(&live, p))
    });
    (if title.is_some() { 4 } else { 0 })
        + (if class.is_some() { 2 } else { 0 })
        + u8::from(process_match)
}

/// Whether the selection carries no title/class identity, only a handle. Such
/// a selection can only be satisfied by that exact handle.
fn handle_only(selected: &SelectedWindow) -> bool {
    let title = selected
        .window_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let class = selected
        .class_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    title.is_none() && class.is_none()
}

/// Pick the best match from an already enumerated window list. Returns `None`
/// when nothing matches or the best identity is ambiguous.
pub fn best_match(windows: &[Win32Window], selected: &SelectedWindow) -> Option<Win32Window> {
    let mut best_score = 0u8;
    let mut best: Vec<&Win32Window> = Vec::new();
    for window in windows {
        let score = identity_score(window, selected);
        if score == 0 {
            continue;
        }
        if score > best_score {
            best_score = score;
            best.clear();
            best.push(window);
        } else if score == best_score {
            best.push(window);
        }
    }
    // Two different windows with the same identity (e.g. two identical
    // Moonlight titles) cannot be resolved safely; fall back to the saved
    // handle if it is still one of them.
    if best.len() > 1 {
        if let Some(handle) = selected.handle.filter(|h| *h != 0) {
            if let Some(window) = best.iter().find(|window| window.handle == handle) {
                return Some((*window).clone());
            }
        }
        return None;
    }
    best.into_iter().next().cloned()
}

/// Resolve the selected window against an already enumerated window list. The
/// saved HWND is preferred while it still exists and matches the saved
/// identity; otherwise the same title/class/process is used to find the window
/// after a restart.
pub fn resolve_selected_window_from(
    windows: &[Win32Window],
    selected: &SelectedWindow,
) -> Result<Option<Win32Window>, String> {
    if let Some(handle) = selected.handle.filter(|h| *h != 0) {
        if let Some(window) = windows.iter().find(|window| window.handle == handle) {
            if handle_only(selected) || identity_score(window, selected) > 0 {
                return Ok(Some(window.clone()));
            }
        }
    }
    if handle_only(selected) {
        return Ok(None);
    }
    Ok(best_match(windows, selected))
}

/// Enumerate the desktop and resolve the selected window. Callers usually
/// already have an enumerated list (e.g. `find_win32_windows`) to avoid a
/// second scan; this convenience is for standalone call sites.
pub fn resolve_selected_window(selected: &SelectedWindow) -> Result<Option<Win32Window>, String> {
    let windows = find_windows(None, None)?;
    resolve_selected_window_from(&windows, selected)
}

/// Resolve straight from the settings object.
pub fn resolve_settings_window(settings: &Value) -> Result<Option<Win32Window>, String> {
    match selected_window_from_settings(settings) {
        Some(selected) => resolve_selected_window(&selected),
        None => Ok(None),
    }
}

/// `PI_*` environment entries that tell the Python agent which window the user
/// manually selected. The agent treats a matching window as trusted even when
/// its class/title are not the game's own (e.g. Moonlight's `SDL_app`).
///
/// Manual window selection is a Win32-only feature; other controllers must not
/// inherit a stale selection from an earlier Win32 session.
pub fn selected_window_env(
    controller_type: Option<&str>,
    settings: &Value,
) -> Vec<(String, String)> {
    if controller_type != Some("Win32") {
        return Vec::new();
    }
    let Some(selected) = selected_window_from_settings(settings) else {
        return Vec::new();
    };
    vec![(
        "PI_MAAPETIT_SELECTED_WINDOW".to_owned(),
        serde_json::to_string(&selected).unwrap_or_default(),
    )]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn candidate(handle: u64, class_name: &str, window_name: &str) -> Win32Window {
        Win32Window {
            handle,
            class_name: class_name.into(),
            window_name: window_name.into(),
            process_id: 0,
        }
    }

    #[test]
    fn parses_camel_case_settings() {
        let settings = json!({
            "selectedWindow": {
                "handle": 42,
                "windowName": "PetitPlanet - Moonlight",
                "className": "SDL_app",
                "processPath": "C:/Moonlight/Moonlight.exe",
                "processId": 7
            }
        });
        let selected = selected_window_from_settings(&settings).unwrap();
        assert_eq!(selected.handle, Some(42));
        assert_eq!(selected.class_name.as_deref(), Some("SDL_app"));
    }

    #[test]
    fn empty_selection_means_auto() {
        assert!(selected_window_from_settings(&json!({})).is_none());
        assert!(selected_window_from_settings(&json!({"selectedWindow": {}})).is_none());
        assert!(selected_window_from_settings(&json!({"selectedWindow": {"handle": 0}})).is_none());
    }

    #[test]
    fn accepts_moonlight_window_identity() {
        let selected = SelectedWindow {
            handle: Some(1),
            window_name: Some("PetitPlanet - Moonlight".into()),
            class_name: Some("SDL_app".into()),
            ..Default::default()
        };
        let windows = vec![
            candidate(1, "SDL_app", "PetitPlanet - Moonlight"),
            candidate(2, "Chrome_WidgetWin_1", "Elsewhere"),
        ];
        assert_eq!(best_match(&windows, &selected).unwrap().handle, 1);
    }

    #[test]
    fn rematches_after_handle_changes() {
        let selected = SelectedWindow {
            handle: Some(99),
            window_name: Some("PetitPlanet - Moonlight".into()),
            class_name: Some("SDL_app".into()),
            ..Default::default()
        };
        let windows = vec![candidate(5, "SDL_app", "PetitPlanet - Moonlight")];
        assert_eq!(best_match(&windows, &selected).unwrap().handle, 5);
    }

    #[test]
    fn closed_window_does_not_fall_back_to_same_class_parent() {
        let selected = SelectedWindow {
            handle: Some(7),
            window_name: Some("elcamx - Moonlight".into()),
            class_name: Some("SDL_app".into()),
            ..Default::default()
        };
        // The selected window is gone. A menu/parent window of the streaming
        // app has the same class (and possibly process), but another title.
        let windows = vec![
            candidate(7, "Qt6121QWindowIcon", "Moonlight V+ for PC"),
            candidate(8, "SDL_app", "Moonlight V+ for PC"),
        ];
        assert!(best_match(&windows, &selected).is_none());
        assert!(resolve_selected_window_from(&windows, &selected).unwrap().is_none());
    }

    #[test]
    fn reused_handle_with_changed_identity_is_rejected() {
        let selected = SelectedWindow {
            handle: Some(7),
            window_name: Some("elcamx - Moonlight".into()),
            class_name: Some("SDL_app".into()),
            ..Default::default()
        };
        let windows = vec![candidate(7, "SDL_app", "Some other window")];
        assert!(resolve_selected_window_from(&windows, &selected).unwrap().is_none());
    }

    #[test]
    fn title_and_class_must_both_match_when_saved() {
        let selected = SelectedWindow {
            handle: Some(7),
            window_name: Some("elcamx - Moonlight".into()),
            class_name: Some("SDL_app".into()),
            ..Default::default()
        };
        let windows = vec![candidate(7, "Qt6121QWindowIcon", "elcamx - Moonlight")];
        assert!(best_match(&windows, &selected).is_none());
    }

    #[test]
    fn class_only_selection_is_meaningful_and_matches_by_class() {
        let settings = json!({
            "selectedWindow": { "className": "SDL_app" }
        });
        let selected = selected_window_from_settings(&settings).unwrap();
        assert!(selected.is_meaningful());
        assert!(!handle_only(&selected));
        let windows = vec![
            candidate(1, "SDL_app", "Moonlight"),
            candidate(2, "Other", "Moonlight"),
        ];
        assert_eq!(
            resolve_selected_window_from(&windows, &selected).unwrap().unwrap().handle,
            1
        );
    }

    #[test]
    fn titles_compare_unicode_case_insensitively() {
        let settings = json!({
            "selectedWindow": { "windowName": "星布谷地 – ÉTÉ" }
        });
        let selected = selected_window_from_settings(&settings).unwrap();
        let windows = vec![candidate(1, "UnityWndClass", "星布谷地 – été")];
        assert_eq!(best_match(&windows, &selected).unwrap().handle, 1);
    }

    #[test]
    fn handle_only_selection_matches_that_handle() {
        let selected = SelectedWindow {
            handle: Some(7),
            ..Default::default()
        };
        let windows = vec![candidate(7, "SDL_app", "elcamx - Moonlight")];
        assert_eq!(
            resolve_selected_window_from(&windows, &selected).unwrap().unwrap().handle,
            7
        );
        assert!(resolve_selected_window_from(&[candidate(8, "SDL_app", "elcamx - Moonlight")], &selected)
            .unwrap()
            .is_none());
    }

    #[test]
    fn selected_window_env_is_win32_only() {
        let settings = json!({
            "selectedWindow": {
                "handle": 7,
                "windowName": "PetitPlanet - Moonlight",
                "className": "SDL_app"
            }
        });
        let win32 = selected_window_env(Some("Win32"), &settings);
        assert_eq!(win32.len(), 1);
        assert_eq!(win32[0].0, "PI_MAAPETIT_SELECTED_WINDOW");
        assert!(selected_window_env(Some("Adb"), &settings).is_empty());
        assert!(selected_window_env(None, &settings).is_empty());
    }
}
