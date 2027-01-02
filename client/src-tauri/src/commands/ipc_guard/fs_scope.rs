//! Host-isolated trusted directory authorization, revocation, and runtime
//! `tauri-plugin-fs` scope management.
//!
//! Security invariants:
//! - Persisted user-picked directory authorizations live under `<data_dir>/security/authorized_dirs.json`,
//!   which is explicitly forbidden from frontend `plugin-fs` and `read_local_file*`.
//! - Business configuration edits (`save_config`, `config_import`, WebUI config updates)
//!   NEVER expand `app.fs_scope()`.
//! - Directory authorization is strictly slot-based with replacement and explicit revocation.
//! - Authorization errors are propagated to callers and never silently ignored.

use maapetit_storage::get_app_data_dir;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use tauri::Manager;
use tauri_plugin_fs::FsExt;

use super::{
    canonicalize_root, current_webview_data_dir, forbidden_host_paths, is_filesystem_root,
    is_inside_any, is_sensitive_system_dir, is_unc_path, path_eq_ci, path_has_parent_traversal,
    path_starts_with_ci, resolve_with_existing_ancestor, strip_windows_verbatim_disk,
    FORBIDDEN_CACHE_SUBDIRS, HOST_SECURITY_DIR,
};

const AUTHORIZED_DIRS_FILE: &str = "authorized_dirs.json";
const MAX_AUTHORIZED_SLOTS: usize = 32;
const MAX_SLOT_KEY_LEN: usize = 96;
const DEFAULT_SLOT_KEY: &str = "album:general";
const ALLOWED_BACKGROUND_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif"];
const APP_WORKING_SUBDIRS: &[&str] = &[
    "debug",
    "debug_exports",
    "cache",
    "config",
    "screenshots",
    "exports",
];

static AUTHORIZED_DIRS_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// Minimal abstraction over `tauri::fs::Scope` so authorization, replacement,
/// revocation, and error-propagation behavior are directly unit-testable.
pub(crate) trait RuntimeFsScope {
    fn allow_dir(&self, path: &Path, recursive: bool) -> Result<(), String>;
    fn allow_single_file(&self, path: &Path) -> Result<(), String>;
    fn forbid_dir(&self, path: &Path, recursive: bool) -> Result<(), String>;
    fn forbid_single_file(&self, path: &Path) -> Result<(), String>;
    fn path_is_allowed(&self, path: &Path) -> bool;
    fn path_is_forbidden(&self, path: &Path) -> bool;
}

impl RuntimeFsScope for tauri::fs::Scope {
    fn allow_dir(&self, path: &Path, recursive: bool) -> Result<(), String> {
        self.allow_directory(path, recursive)
            .map_err(|e| e.to_string())
    }

    fn allow_single_file(&self, path: &Path) -> Result<(), String> {
        self.allow_file(path).map_err(|e| e.to_string())
    }

    fn forbid_dir(&self, path: &Path, recursive: bool) -> Result<(), String> {
        self.forbid_directory(path, recursive)
            .map_err(|e| e.to_string())
    }

    fn forbid_single_file(&self, path: &Path) -> Result<(), String> {
        self.forbid_file(path).map_err(|e| e.to_string())
    }

    fn path_is_allowed(&self, path: &Path) -> bool {
        self.is_allowed(path)
    }

    fn path_is_forbidden(&self, path: &Path) -> bool {
        self.is_forbidden(path)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
struct AuthorizedDirStore {
    version: u32,
    slots: BTreeMap<String, String>,
}

impl Default for AuthorizedDirStore {
    fn default() -> Self {
        Self {
            version: 1,
            slots: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DirectoryAuthorizationStatus {
    pub(crate) authorized: bool,
    pub(crate) exists: bool,
    pub(crate) normalized_path: String,
    pub(crate) reason: Option<String>,
}

pub(crate) fn normalize_slot_key(raw: Option<&str>) -> Result<String, String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty());
    let key = trimmed.unwrap_or(DEFAULT_SLOT_KEY);
    if key.len() > MAX_SLOT_KEY_LEN
        || !key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b':'))
    {
        return Err("目录授权槽位标识无效".into());
    }
    Ok(key.to_string())
}

pub(crate) fn authorized_dirs_store_path(data_dir: &Path) -> PathBuf {
    data_dir.join(HOST_SECURITY_DIR).join(AUTHORIZED_DIRS_FILE)
}

pub(crate) fn validate_authorized_dir_in(
    raw: &Path,
    home_dir: Option<&Path>,
    forbidden_roots: &[PathBuf],
) -> Result<PathBuf, String> {
    let raw_str = raw.to_string_lossy();
    let trimmed = raw_str.trim();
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
        return Err("仅允许授权已存在的目录".into());
    }
    if is_filesystem_root(&clean) || is_sensitive_system_dir(&clean) {
        return Err("不允许授权根目录或系统关键目录".into());
    }
    if let Some(home) = home_dir {
        let home_canon = canonicalize_root(home).unwrap_or_else(|_| home.to_path_buf());
        if path_eq_ci(&clean, &home_canon) {
            return Err("不允许直接授权用户主目录".into());
        }
    }
    if is_inside_any(&clean, forbidden_roots) {
        return Err("不允许授权受保护的应用内部目录".into());
    }
    Ok(clean)
}

fn read_store_unlocked(
    data_dir: &Path,
    home_dir: Option<&Path>,
    forbidden_roots: &[PathBuf],
) -> BTreeMap<String, PathBuf> {
    let store_path = authorized_dirs_store_path(data_dir);
    let Ok(content) = std::fs::read_to_string(&store_path) else {
        return BTreeMap::new();
    };
    let Ok(store) = serde_json::from_str::<AuthorizedDirStore>(&content) else {
        return BTreeMap::new();
    };
    let mut valid = BTreeMap::new();
    for (slot, raw_path) in store.slots.into_iter().take(MAX_AUTHORIZED_SLOTS) {
        let Ok(clean_slot) = normalize_slot_key(Some(&slot)) else {
            continue;
        };
        if let Ok(clean_dir) =
            validate_authorized_dir_in(Path::new(&raw_path), home_dir, forbidden_roots)
        {
            valid.insert(clean_slot, clean_dir);
        }
    }
    valid
}

fn write_store_unlocked(data_dir: &Path, slots: &BTreeMap<String, PathBuf>) -> Result<(), String> {
    let store_path = authorized_dirs_store_path(data_dir);
    if let Some(parent) = store_path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("无法创建安全存储目录: {e}"))?;
    }
    let payload = AuthorizedDirStore {
        version: 1,
        slots: slots
            .iter()
            .map(|(k, v)| (k.clone(), v.to_string_lossy().into_owned()))
            .collect(),
    };
    let json = serde_json::to_string_pretty(&payload)
        .map_err(|e| format!("无法序列化目录授权列表: {e}"))?;
    let tmp = store_path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&tmp, json).map_err(|e| format!("无法写入目录授权列表: {e}"))?;
    if let Err(err) = std::fs::rename(&tmp, &store_path) {
        #[cfg(windows)]
        {
            let _ = std::fs::remove_file(&store_path);
            if let Err(err2) = std::fs::rename(&tmp, &store_path) {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("无法保存目录授权列表: {err2}"));
            }
            let _ = err;
        }
        #[cfg(not(windows))]
        {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("无法保存目录授权列表: {err}"));
        }
    }
    Ok(())
}

pub(crate) fn load_authorized_dirs(
    data_dir: &Path,
    home_dir: Option<&Path>,
    forbidden_roots: &[PathBuf],
) -> Vec<PathBuf> {
    let _guard = AUTHORIZED_DIRS_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let slots = read_store_unlocked(data_dir, home_dir, forbidden_roots);
    let mut unique: Vec<PathBuf> = Vec::new();
    for dir in slots.into_values() {
        if !unique.iter().any(|existing| path_eq_ci(existing, &dir)) {
            unique.push(dir);
        }
    }
    unique
}

fn normalized_protected_dirs(
    remaining_slots: &BTreeMap<String, PathBuf>,
    builtin_dirs: &[PathBuf],
) -> Vec<PathBuf> {
    remaining_slots
        .values()
        .chain(builtin_dirs.iter())
        .map(|keep| canonicalize_root(keep).unwrap_or_else(|_| keep.clone()))
        .collect()
}

fn is_symlink_or_junction(path: &Path, file_type: &std::fs::FileType) -> bool {
    if file_type.is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if std::fs::symlink_metadata(path).is_ok_and(|meta| {
            (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                && std::fs::read_link(path).is_ok()
        }) {
            return true;
        }
    }
    #[cfg(not(windows))]
    let _ = path;
    false
}

/// Revoke runtime access for `candidate` while preserving every still-active
/// slot and built-in directory:
/// - If `candidate` is still covered by (equal to or inside) an active slot or
///   built-in directory, or matches static game-photo scope, do nothing.
/// - If `candidate` is disjoint from all active protected directories, call
///   `scope.forbid_dir(candidate, true)` recursively.
/// - If `candidate` is a strict ancestor of one or more active protected
///   directories (e.g. a slot was narrowed from `/parent` to `/parent/child`),
///   forbid `candidate` itself (`forbid_single_file`) and recursively forbid all
///   non-protected real sibling directories and files along every ancestor layer
///   down to the protected descendants so sibling paths immediately lose access
///   without blocking `/parent/child` or any other active slot.
///
/// Trade-off note for Tauri 2.11's append-only `tauri::fs::Scope`:
/// `Scope` has no API to remove an earlier `allow_directory(parent, true)` glob,
/// and `forbid_*` overrides `allow_*` for the remainder of the process lifetime.
/// Therefore narrowing forbids the ancestor directory itself and every existing
/// sibling file/directory in-tree (skipping symlinks/junctions and any path whose
/// canonical target escapes `candidate_canon` so external directories are never
/// poisoned). Any newly created sibling under the narrowed parent is rejected by
/// `check_directory_authorization` via `is_path_in_host_grants` and is completely
/// absent from `allowed_patterns` after the next app restart.
pub(crate) fn revoke_runtime_scope_dir<S: RuntimeFsScope>(
    scope: &S,
    candidate: &Path,
    remaining_slots: &BTreeMap<String, PathBuf>,
    builtin_dirs: &[PathBuf],
) -> Result<bool, String> {
    let candidate_canon = canonicalize_root(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    if matches_static_game_photo_scope(&candidate_canon) {
        return Ok(false);
    }

    let protected = normalized_protected_dirs(remaining_slots, builtin_dirs);
    // Still covered by an active slot or built-in directory -> must remain allowed.
    if protected
        .iter()
        .any(|keep| path_starts_with_ci(&candidate_canon, keep))
    {
        return Ok(false);
    }

    let has_protected_descendant = protected
        .iter()
        .any(|keep| path_starts_with_ci(keep, &candidate_canon));
    if !has_protected_descendant {
        scope.forbid_dir(&candidate_canon, true)?;
        return Ok(true);
    }

    // Narrowing case: `candidate` is a strict ancestor of one or more still-active
    // protected directories. Walk each strict-ancestor layer down toward the
    // protected descendants, forbidding each ancestor directory itself and every
    // non-protected real sibling file/directory strictly inside `candidate_canon`.
    let mut queue = std::collections::VecDeque::new();
    let mut visited: Vec<PathBuf> = Vec::new();
    queue.push_back(candidate_canon.clone());
    visited.push(candidate_canon.clone());

    while let Some(anc) = queue.pop_front() {
        scope.forbid_single_file(&anc)?;
        let entries = match std::fs::read_dir(&anc) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
            Err(err) => return Err(format!("无法遍历待收窄目录 {}: {err}", anc.display())),
        };
        for entry in entries {
            let entry = entry.map_err(|e| format!("无法读取目录项: {e}"))?;
            let entry_path = entry.path();
            let file_type = entry
                .file_type()
                .map_err(|e| format!("无法读取目录项类型: {e}"))?;
            let is_link = is_symlink_or_junction(&entry_path, &file_type);
            let entry_canon = canonicalize_root(&entry_path).unwrap_or_else(|_| entry_path.clone());

            // Never follow symlinks/junctions during narrowing and never touch any
            // path whose canonical target escapes `candidate_canon`: `tauri::fs::Scope`
            // canonicalizes forbidden patterns, so forbidding an out-of-tree link would
            // permanently poison unrelated external directories, and enqueuing an upward
            // link would escape above `candidate_canon`.
            if is_link || !path_starts_with_ci(&entry_canon, &candidate_canon) {
                continue;
            }
            if matches_static_game_photo_scope(&entry_path)
                || matches_static_game_photo_scope(&entry_canon)
            {
                continue;
            }
            if protected.iter().any(|keep| {
                path_starts_with_ci(&entry_canon, keep) || path_starts_with_ci(&entry_path, keep)
            }) {
                continue;
            }
            // Strict ancestor of a protected descendant -> descend into it instead of
            // recursively forbidding it.
            if protected.iter().any(|keep| {
                path_starts_with_ci(keep, &entry_canon) || path_starts_with_ci(keep, &entry_path)
            }) {
                if file_type.is_dir() && !visited.iter().any(|seen| path_eq_ci(seen, &entry_canon))
                {
                    visited.push(entry_canon.clone());
                    queue.push_back(entry_canon);
                }
                continue;
            }

            if file_type.is_dir() {
                scope.forbid_dir(&entry_canon, true)?;
            } else {
                scope.forbid_single_file(&entry_canon)?;
            }
        }
    }

    Ok(true)
}

fn builtin_runtime_dirs(data_dir: &Path, picture_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = APP_WORKING_SUBDIRS
        .iter()
        .map(|sub| data_dir.join(sub))
        .collect();
    if let Some(pic) = picture_dir {
        dirs.push(pic.join("MaaPetit_Photos"));
    }
    dirs
}

pub(crate) fn apply_forbidden_host_scopes<S: RuntimeFsScope>(
    scope: &S,
    data_dir: &Path,
    webview_data_dir: Option<&Path>,
) -> Result<(), String> {
    scope
        .forbid_dir(&data_dir.join(HOST_SECURITY_DIR), true)
        .map_err(|e| format!("无法锁定宿主安全目录: {e}"))?;
    let cache_dir = data_dir.join("cache");
    for sub in FORBIDDEN_CACHE_SUBDIRS {
        scope
            .forbid_dir(&cache_dir.join(sub), true)
            .map_err(|e| format!("无法锁定受保护缓存目录 cache/{sub}: {e}"))?;
    }
    if let Some(wv) = webview_data_dir {
        scope
            .forbid_dir(wv, true)
            .map_err(|e| format!("无法锁定 WebView 数据目录: {e}"))?;
    }
    Ok(())
}

pub(crate) fn resolve_legacy_background_file(
    config: &serde_json::Value,
    forbidden_roots: &[PathBuf],
) -> Option<PathBuf> {
    let raw = config
        .get("settings")
        .and_then(|s| s.get("backgroundImage"))
        .and_then(serde_json::Value::as_str)?
        .trim();
    if raw.is_empty() || raw.contains('\0') || is_unc_path(raw) {
        return None;
    }
    let path = Path::new(raw);
    if !path.is_absolute() || path_has_parent_traversal(path) {
        return None;
    }
    // Check symlink_metadata BEFORE canonicalize so symlinks (e.g. evil.png -> ~/.ssh/id_rsa)
    // are rejected immediately instead of being dereferenced.
    let orig_meta = std::fs::symlink_metadata(path).ok()?;
    if orig_meta.file_type().is_symlink() || !orig_meta.file_type().is_file() {
        return None;
    }
    let canonical = strip_windows_verbatim_disk(std::fs::canonicalize(path).ok()?).ok()?;
    let ext = canonical
        .extension()
        .and_then(|s| s.to_str())?
        .to_ascii_lowercase();
    if !ALLOWED_BACKGROUND_EXTENSIONS.contains(&ext.as_str()) {
        return None;
    }
    if is_inside_any(&canonical, forbidden_roots) {
        return None;
    }
    std::fs::metadata(&canonical)
        .ok()?
        .is_file()
        .then_some(canonical)
}

/// Core testable logic for authorizing a user-picked directory for a logical slot,
/// persisting it in `<data_dir>/security/authorized_dirs.json`, granting it on
/// `scope`, and revoking/narrowing any displaced directory.
///
/// Atomicity / rollback invariant:
/// - Persists the updated slot table BEFORE mutating runtime `scope`, so a disk
///   persistence failure NEVER leaves a live runtime grant behind.
/// - If any runtime `scope` operation fails after persistence, rolls back BOTH
///   the persisted slot table AND any partial runtime grant.
#[allow(clippy::too_many_arguments)]
pub(crate) fn authorize_slot_on_scope_with_writer<S, W>(
    scope: &S,
    data_dir: &Path,
    slot: Option<&str>,
    picked: &Path,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
    write_store: W,
) -> Result<PathBuf, String>
where
    S: RuntimeFsScope,
    W: Fn(&Path, &BTreeMap<String, PathBuf>) -> Result<(), String>,
{
    let slot_key = normalize_slot_key(slot)?;
    let forbidden = forbidden_host_paths(data_dir, webview_data_dir);
    let clean = validate_authorized_dir_in(picked, home_dir, &forbidden)?;

    if scope.path_is_forbidden(&clean) {
        return Err("该目录在当前会话中已被撤销或受限，请重启应用后再重新授权".into());
    }

    let _guard = AUTHORIZED_DIRS_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut slots = read_store_unlocked(data_dir, home_dir, &forbidden);
    if !slots.contains_key(&slot_key) && slots.len() >= MAX_AUTHORIZED_SLOTS {
        return Err("已授权目录数量达到上限，请先撤销不再使用的目录授权".into());
    }

    let previous_slots = slots.clone();
    let builtins = builtin_runtime_dirs(data_dir, picture_dir);
    let displaced = slots.insert(slot_key, clean.clone());

    // Persist FIRST so a disk write failure never leaves an unpersisted runtime grant behind.
    write_store(data_dir, &slots)?;

    let runtime_result = (|| -> Result<(), String> {
        scope
            .allow_dir(&clean, true)
            .map_err(|e| format!("无法授予目录访问权限: {e}"))?;
        apply_forbidden_host_scopes(scope, data_dir, webview_data_dir)?;
        if !scope.path_is_allowed(&clean) {
            return Err("目录访问授权未生效，请重新选择目录".into());
        }

        if let Some(old_dir) = displaced.as_deref() {
            if !path_eq_ci(old_dir, &clean) {
                revoke_runtime_scope_dir(scope, old_dir, &slots, &builtins)
                    .map_err(|e| format!("无法撤销已替换的旧目录权限: {e}"))?;
            }
        }
        Ok(())
    })();

    if let Err(err) = runtime_result {
        let _ = write_store(data_dir, &previous_slots);
        let _ = revoke_runtime_scope_dir(scope, &clean, &previous_slots, &builtins);
        return Err(err);
    }

    Ok(clean)
}

pub(crate) fn authorize_slot_on_scope<S: RuntimeFsScope>(
    scope: &S,
    data_dir: &Path,
    slot: Option<&str>,
    picked: &Path,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
) -> Result<PathBuf, String> {
    authorize_slot_on_scope_with_writer(
        scope,
        data_dir,
        slot,
        picked,
        home_dir,
        picture_dir,
        webview_data_dir,
        write_store_unlocked,
    )
}

/// Core testable logic for revoking a previously authorized directory slot or path.
#[allow(clippy::too_many_arguments)]
pub(crate) fn revoke_on_scope_with_writer<S, W>(
    scope: &S,
    data_dir: &Path,
    slot: Option<&str>,
    path: Option<&str>,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
    write_store: W,
) -> Result<Vec<PathBuf>, String>
where
    S: RuntimeFsScope,
    W: Fn(&Path, &BTreeMap<String, PathBuf>) -> Result<(), String>,
{
    if slot.is_none() && path.is_none() {
        return Err("请指定要撤销的目录槽位或路径".into());
    }
    let slot_filter = match slot {
        Some(raw) => Some(normalize_slot_key(Some(raw))?),
        None => None,
    };
    let path_filter = match path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            if raw.contains('\0') || is_unc_path(raw) {
                return Err("目录路径无效".into());
            }
            Some(resolve_with_existing_ancestor(Path::new(raw))?)
        }
        None => None,
    };

    let forbidden = forbidden_host_paths(data_dir, webview_data_dir);
    let _guard = AUTHORIZED_DIRS_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut slots = read_store_unlocked(data_dir, home_dir, &forbidden);
    let previous_slots = slots.clone();
    let mut removed = Vec::new();
    let keys_to_remove: Vec<String> = slots
        .iter()
        .filter(|(k, v)| {
            let slot_matches = slot_filter.as_deref().is_some_and(|sf| sf == k.as_str());
            let path_matches = path_filter.as_deref().is_some_and(|pf| path_eq_ci(v, pf));
            slot_matches || path_matches
        })
        .map(|(k, _)| k.clone())
        .collect();

    for key in keys_to_remove {
        if let Some(dir) = slots.remove(&key) {
            removed.push(dir);
        }
    }
    if removed.is_empty() {
        return Ok(Vec::new());
    }

    write_store(data_dir, &slots)?;

    let builtins = builtin_runtime_dirs(data_dir, picture_dir);
    let mut forbidden_now = Vec::new();
    for dir in removed {
        match revoke_runtime_scope_dir(scope, &dir, &slots, &builtins) {
            Ok(true) => forbidden_now.push(dir),
            Ok(false) => {}
            Err(e) => {
                let _ = write_store(data_dir, &previous_slots);
                return Err(format!("无法撤销运行时目录权限: {e}"));
            }
        }
    }
    Ok(forbidden_now)
}

pub(crate) fn revoke_on_scope<S: RuntimeFsScope>(
    scope: &S,
    data_dir: &Path,
    slot: Option<&str>,
    path: Option<&str>,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
) -> Result<Vec<PathBuf>, String> {
    revoke_on_scope_with_writer(
        scope,
        data_dir,
        slot,
        path,
        home_dir,
        picture_dir,
        webview_data_dir,
        write_store_unlocked,
    )
}

fn matches_static_game_photo_scope(path: &Path) -> bool {
    path.components().any(|comp| {
        let s = comp.as_os_str().to_string_lossy().to_ascii_lowercase();
        s == "petitplanet game" || s == "phdata"
    })
}

fn is_path_in_host_grants(
    resolved: &Path,
    data_dir: &Path,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    forbidden: &[PathBuf],
) -> bool {
    let builtins = builtin_runtime_dirs(data_dir, picture_dir);
    if builtins.iter().any(|dir| {
        let dir_canon = canonicalize_root(dir).unwrap_or_else(|_| dir.clone());
        path_starts_with_ci(resolved, &dir_canon)
    }) {
        return true;
    }
    let slots = load_authorized_dirs(data_dir, home_dir, forbidden);
    slots.iter().any(|dir| path_starts_with_ci(resolved, dir))
}

/// Pure read-only authorization check (NEVER grants or persists scope).
/// Requires BOTH runtime `plugin-fs` scope allow AND active host-persisted/built-in
/// grant coverage so narrowed/revoked sibling paths never appear authorized.
pub(crate) fn check_directory_authorization_on_scope<S: RuntimeFsScope>(
    scope: &S,
    data_dir: &Path,
    raw_path: &str,
    mode: Option<&str>,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
) -> Result<DirectoryAuthorizationStatus, String> {
    let trimmed = raw_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Ok(DirectoryAuthorizationStatus {
            authorized: false,
            exists: false,
            normalized_path: String::new(),
            reason: Some("invalid_path".into()),
        });
    }
    let resolved = match resolve_with_existing_ancestor(Path::new(trimmed)) {
        Ok(path) => path,
        Err(_) => {
            return Ok(DirectoryAuthorizationStatus {
                authorized: false,
                exists: false,
                normalized_path: trimmed.to_string(),
                reason: Some("invalid_path".into()),
            });
        }
    };
    let normalized_path = resolved.to_string_lossy().into_owned();
    let exists = std::fs::metadata(&resolved).is_ok_and(|meta| meta.is_dir());
    let forbidden = forbidden_host_paths(data_dir, webview_data_dir);
    if is_inside_any(&resolved, &forbidden) || scope.path_is_forbidden(&resolved) {
        return Ok(DirectoryAuthorizationStatus {
            authorized: false,
            exists,
            normalized_path,
            reason: Some("forbidden".into()),
        });
    }

    let runtime_allowed = scope.path_is_allowed(&resolved)
        && is_path_in_host_grants(&resolved, data_dir, home_dir, picture_dir, &forbidden);
    let game_read_allowed = mode == Some("game_read")
        && (matches_static_game_photo_scope(&resolved)
            || resolved
                .join("PetitPlanet_Data")
                .join("Persistent")
                .join("PhData")
                .is_dir());
    let authorized = runtime_allowed || game_read_allowed;

    Ok(DirectoryAuthorizationStatus {
        authorized,
        exists,
        normalized_path,
        reason: if authorized {
            None
        } else {
            Some("reauthorization_required".into())
        },
    })
}

/// Validate, authorize, and persist a directory returned directly by the native
/// OS folder picker, revoking any replaced directory in the same slot.
pub(crate) fn authorize_picked_directory(
    app: &tauri::AppHandle,
    slot: Option<&str>,
    picked: &Path,
) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let home_dir = app.path().home_dir().ok();
    let picture_dir = app.path().picture_dir().ok();
    let scope = app.fs_scope();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        slot,
        picked,
        home_dir.as_deref(),
        picture_dir.as_deref(),
        current_webview_data_dir(),
    )
}

/// Revoke a previously authorized directory slot or path from both the trusted
/// host store and the active runtime `plugin-fs` scope.
pub(crate) fn revoke_authorized_directory(
    app: &tauri::AppHandle,
    slot: Option<&str>,
    path: Option<&str>,
) -> Result<bool, String> {
    let data_dir = get_app_data_dir()?;
    let home_dir = app.path().home_dir().ok();
    let picture_dir = app.path().picture_dir().ok();
    let scope = app.fs_scope();
    let revoked = revoke_on_scope(
        &scope,
        &data_dir,
        slot,
        path,
        home_dir.as_deref(),
        picture_dir.as_deref(),
        current_webview_data_dir(),
    )?;
    Ok(!revoked.is_empty())
}

/// Inspect whether `raw_path` is currently authorized without granting any new permission.
pub(crate) fn check_directory_authorization(
    app: &tauri::AppHandle,
    raw_path: &str,
    mode: Option<&str>,
) -> Result<DirectoryAuthorizationStatus, String> {
    let data_dir = get_app_data_dir()?;
    let home_dir = app.path().home_dir().ok();
    let picture_dir = app.path().picture_dir().ok();
    let scope = app.fs_scope();
    check_directory_authorization_on_scope(
        &scope,
        &data_dir,
        raw_path,
        mode,
        home_dir.as_deref(),
        picture_dir.as_deref(),
        current_webview_data_dir(),
    )
}

/// Core startup runtime scope setup (parameterized over [`RuntimeFsScope`] for testing).
pub(crate) fn configure_scope_on<S: RuntimeFsScope>(
    scope: &S,
    data_dir: &Path,
    config: &serde_json::Value,
    home_dir: Option<&Path>,
    picture_dir: Option<&Path>,
    webview_data_dir: Option<&Path>,
) {
    for dir in builtin_runtime_dirs(data_dir, picture_dir) {
        if let Err(err) = scope.allow_dir(&dir, true) {
            log::warn!("Failed to allow fs scope for {}: {err}", dir.display());
        }
    }

    let forbidden = forbidden_host_paths(data_dir, webview_data_dir);
    for dir in load_authorized_dirs(data_dir, home_dir, &forbidden) {
        if let Err(err) = scope.allow_dir(&dir, true) {
            log::warn!(
                "Failed to allow fs scope for persisted authorized dir {}: {err}",
                dir.display()
            );
        }
    }

    if let Some(bg) = resolve_legacy_background_file(config, &forbidden) {
        if let Err(err) = scope.allow_single_file(&bg) {
            log::warn!(
                "Failed to allow fs scope for legacy background image {}: {err}",
                bg.display()
            );
        }
    }

    if let Err(err) = apply_forbidden_host_scopes(scope, data_dir, webview_data_dir) {
        log::error!("Failed to apply forbidden host fs scopes: {err}");
    }
}

/// Configure the runtime `tauri-plugin-fs` scope at startup (before any WebView
/// is created). Grants ONLY:
/// - app working subdirectories (`debug`, `debug_exports`, `cache`, `config`, `screenshots`, `exports`),
/// - default photo export directory (`$PICTURE/MaaPetit_Photos`),
/// - host-persisted user-picked directories from `<data_dir>/security/authorized_dirs.json`,
/// - validated legacy background image file (for migration).
///
/// Business config task options are intentionally NEVER used to expand `fs_scope`.
/// Host-only internal dirs (`security/`, `cache/update_staging/`, WebView profiles)
/// are always explicitly forbidden.
pub(crate) fn configure_runtime_fs_scope(
    app: &tauri::AppHandle,
    data_dir: &Path,
    config: &serde_json::Value,
    webview_data_dir: Option<&Path>,
) {
    let scope = app.fs_scope();
    let home_dir = app.path().home_dir().ok();
    let picture_dir = app.path().picture_dir().ok();
    configure_scope_on(
        &scope,
        data_dir,
        config,
        home_dir.as_deref(),
        picture_dir.as_deref(),
        webview_data_dir,
    );
}
