//! Desktop IPC least-privilege guards, split by security domain:
//! - [`window`]: per-window label boundary enforcement
//! - [`fs_scope`]: host-isolated trusted directory authorization, revocation, and runtime `plugin-fs` scope
//! - [`update_session`]: isolated updater staging directory, host-verified download/extract/installer sessions, and VC++ source/integrity verification

pub(crate) mod fs_scope;
pub(crate) mod update_session;
pub(crate) mod window;

#[cfg(test)]
mod tests;

pub(crate) use fs_scope::{
    authorize_picked_directory, check_directory_authorization, configure_runtime_fs_scope,
    revoke_authorized_directory, DirectoryAuthorizationStatus,
};
pub(crate) use update_session::{
    clear_active_extract_dir, prepare_verified_download_request, record_active_extract_dir,
    register_downloaded_artifact, resolve_staging_cancel_path, validate_cleanup_cache_dir,
    validate_custom_mirrors, validate_exe_target_dir, validate_staging_move_to_old,
    verify_active_extract_dir, verify_archive_for_extraction, verify_installer_for_execution,
    verify_pending_update_artifact, verify_vcredist_for_execution, TrustedSourceKind,
};
pub(crate) use window::{
    require_main_window, require_window_label, MAIN_WINDOW_LABEL,
};

use std::path::{Component, Path, PathBuf, Prefix};

pub(crate) const HOST_SECURITY_DIR: &str = "security";
pub(crate) const UPDATE_STAGING_SUBDIR: &str = "update_staging";
pub(crate) const FORBIDDEN_CACHE_SUBDIRS: &[&str] =
    &["webview_data", "pearpal-webview", UPDATE_STAGING_SUBDIR];

#[cfg(windows)]
pub(crate) fn current_webview_data_dir() -> Option<&'static Path> {
    maapetit_core::webview_data_dir()
}

#[cfg(not(windows))]
pub(crate) fn current_webview_data_dir() -> Option<&'static Path> {
    None
}

pub(crate) fn path_has_parent_traversal(path: &Path) -> bool {
    path.components().any(|c| matches!(c, Component::ParentDir))
}

pub(crate) fn is_unc_path(raw: &str) -> bool {
    raw.starts_with(r"\\") || raw.starts_with("//")
}

/// Strip Windows verbatim disk prefix (`\\?\X:\...` -> `X:\...`) while rejecting
/// UNC shares, verbatim UNC paths, device namespaces (`\\.\...`), and non-disk
/// verbatim paths (`\\?\Volume{...}\...`). No-op on Unix paths.
pub(crate) fn strip_windows_verbatim_disk(path: PathBuf) -> Result<PathBuf, String> {
    let mut components = path.components();
    if let Some(Component::Prefix(prefix)) = components.next() {
        match prefix.kind() {
            Prefix::VerbatimDisk(drive) => {
                let mut clean = PathBuf::from(format!("{}:\\", drive as char));
                for comp in components {
                    match comp {
                        Component::RootDir | Component::CurDir => {}
                        Component::Normal(part) => clean.push(part),
                        _ => return Err("路径包含非法段".into()),
                    }
                }
                return Ok(clean);
            }
            Prefix::Disk(_) => return Ok(path),
            Prefix::UNC(_, _)
            | Prefix::VerbatimUNC(_, _)
            | Prefix::DeviceNS(_)
            | Prefix::Verbatim(_) => return Err("不允许访问网络共享或设备路径".into()),
        }
    }
    Ok(path)
}

/// Resolve `path` by canonicalizing its deepest existing ancestor and appending
/// any non-existent trailing normal components. Always strips Windows `\\?\`
/// verbatim disk prefixes and rejects `..`, NUL bytes, UNC/device prefixes, and
/// relative paths.
pub(crate) fn resolve_with_existing_ancestor(path: &Path) -> Result<PathBuf, String> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.contains('\0') {
        return Err("路径无效".into());
    }
    if !path.is_absolute() || path_has_parent_traversal(path) {
        return Err("路径必须是无穿越的绝对路径".into());
    }
    for ancestor in path.ancestors() {
        match std::fs::canonicalize(ancestor) {
            Ok(mut canonical) => {
                if ancestor != path {
                    let tail = path
                        .strip_prefix(ancestor)
                        .map_err(|_| "无法解析目标路径".to_string())?;
                    for comp in tail.components() {
                        match comp {
                            Component::Normal(part) => canonical.push(part),
                            Component::CurDir => {}
                            _ => return Err("路径包含非法段".into()),
                        }
                    }
                }
                return strip_windows_verbatim_disk(canonical);
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("无法解析路径: {err}")),
        }
    }
    Err("无法解析路径根目录".into())
}

pub(crate) fn canonicalize_root(dir: &Path) -> Result<PathBuf, String> {
    if let Ok(canonical) = std::fs::canonicalize(dir) {
        return strip_windows_verbatim_disk(canonical);
    }
    resolve_with_existing_ancestor(dir)
}

pub(crate) fn path_starts_with_ci(path: &Path, base: &Path) -> bool {
    if cfg!(windows) {
        let mut p_iter = path.components();
        for b in base.components() {
            let Some(p) = p_iter.next() else {
                return false;
            };
            if !p
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&b.as_os_str().to_string_lossy())
            {
                return false;
            }
        }
        true
    } else {
        path.starts_with(base)
    }
}

pub(crate) fn path_eq_ci(a: &Path, b: &Path) -> bool {
    path_starts_with_ci(a, b) && path_starts_with_ci(b, a)
}

pub(crate) fn is_filesystem_root(path: &Path) -> bool {
    path.parent().is_none()
}

pub(crate) fn is_sensitive_system_dir(path: &Path) -> bool {
    if cfg!(windows) {
        let mut comps = path.components();
        let Some(Component::Prefix(_)) = comps.next() else {
            return false;
        };
        if !matches!(comps.next(), Some(Component::RootDir)) {
            return false;
        }
        let Some(Component::Normal(first)) = comps.next() else {
            return true;
        };
        let top = first.to_string_lossy().to_ascii_lowercase();
        if matches!(
            top.as_str(),
            "windows" | "system volume information" | "$recycle.bin"
        ) {
            return true;
        }
        if let Ok(sys_root) = std::env::var("SystemRoot") {
            if let Ok(sys_canon) = canonicalize_root(Path::new(&sys_root)) {
                if path_starts_with_ci(path, &sys_canon) {
                    return true;
                }
            }
        }
        false
    } else {
        let mut comps = path.components();
        if !matches!(comps.next(), Some(Component::RootDir)) {
            return false;
        }
        let Some(Component::Normal(first)) = comps.next() else {
            return true;
        };
        let top = first.to_string_lossy();
        if matches!(
            top.as_ref(),
            "etc" | "bin" | "sbin" | "usr" | "proc" | "sys" | "dev" | "System"
        ) {
            return true;
        }
        if top == "private" {
            if let Some(Component::Normal(second)) = comps.next() {
                if second == "etc" {
                    return true;
                }
                if second == "var"
                    && matches!(comps.next(), Some(Component::Normal(third)) if third == "db")
                {
                    return true;
                }
            }
        }
        false
    }
}

/// Host-only internal directories that frontend `plugin-fs` and directory
/// authorization commands must NEVER access or grant.
pub(crate) fn forbidden_host_paths(
    data_dir: &Path,
    extra_webview_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let cache_root = data_dir.join("cache");
    let mut forbidden = vec![data_dir.join(HOST_SECURITY_DIR)];
    for sub in FORBIDDEN_CACHE_SUBDIRS {
        forbidden.push(cache_root.join(sub));
    }
    if let Some(wv) = extra_webview_dir.or(current_webview_data_dir()) {
        if let Ok(resolved) = canonicalize_root(wv) {
            forbidden.push(resolved);
        }
    }
    forbidden
}

pub(crate) fn is_inside_any(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|root| {
        canonicalize_root(root)
            .map(|canon| path_starts_with_ci(path, &canon))
            .unwrap_or(false)
    })
}

/// Restrict `open_directory` to an existing non-UNC directory (never executes files).
pub(crate) fn validate_open_directory(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("目录路径无效".into());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() || path_has_parent_traversal(path) {
        return Err("目录路径必须是无穿越的绝对路径".into());
    }
    let canonical =
        std::fs::canonicalize(path).map_err(|e| format!("目录不存在或无法访问: {e}"))?;
    let clean = strip_windows_verbatim_disk(canonical)?;
    let meta = std::fs::metadata(&clean).map_err(|e| format!("无法读取目录信息: {e}"))?;
    if !meta.is_dir() {
        return Err("仅允许打开已存在的目录".into());
    }
    Ok(clean)
}

/// Resolve the deepest existing directory ancestor of a hint path for pre-positioning
/// the native OS folder dialog without granting any scope.
pub(crate) fn resolve_picker_default_dir(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return None;
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() || path_has_parent_traversal(path) {
        return None;
    }
    for ancestor in path.ancestors() {
        if let Ok(canonical) = std::fs::canonicalize(ancestor) {
            if let Ok(clean) = strip_windows_verbatim_disk(canonical) {
                if std::fs::metadata(&clean).is_ok_and(|meta| meta.is_dir()) {
                    return Some(clean);
                }
            }
        }
    }
    None
}
