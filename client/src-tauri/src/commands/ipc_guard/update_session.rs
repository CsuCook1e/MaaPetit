//! Host-isolated updater staging directory, verified download/extraction/installer
//! session tracking, and official VC++ redistributable source & SHA-256 checks.
//!
//! Security invariants:
//! - All downloaded updates and VC++ installers are written strictly into
//!   `<data_dir>/cache/update_staging/`, which is explicitly forbidden from
//!   frontend `plugin-fs` and `read_local_file*`.
//! - Every downloaded artifact is SHA-256 hashed in Rust upon download completion
//!   and recorded in a host-side verified session (persisted only in host-forbidden
//!   `<data_dir>/security/update_sessions.json` for pending updates; kept
//!   in-memory only for VC++ installers).
//! - `open_update_installer`, `set_executable`, `extract_zip`, `check_changes_json`,
//!   `apply_*`, `fallback_update`, and `run_and_wait` require an active verified
//!   host session AND re-verify file SHA-256 before executing or extracting.
//! - VC++ redistributable execution additionally requires that the session
//!   originated from an official Microsoft VC++ HTTPS URL, not just a matching
//!   filename.

use maapetit_storage::{get_app_data_dir, get_exe_directory};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use super::{
    canonicalize_root, is_unc_path, path_eq_ci, path_has_parent_traversal, path_starts_with_ci,
    resolve_with_existing_ancestor, strip_windows_verbatim_disk, HOST_SECURITY_DIR,
    UPDATE_STAGING_SUBDIR,
};

const UPDATE_SESSIONS_FILE: &str = "update_sessions.json";
const MAX_PERSISTED_SESSIONS: usize = 8;
const ALLOWED_VCREDIST_FILENAMES: &[&str] = &[
    "vc_redist.x64.exe",
    "vc_redist.x86.exe",
    "vc_redist.arm64.exe",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum UpdateArtifactKind {
    UpdateArchive,
    UpdateInstaller,
    VcRedistInstaller,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TrustedSourceKind {
    OfficialGitHub,
    GitHubMirrorVerified,
    MirrorChyan,
    OfficialMicrosoftVcRedist,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RecordedIntegritySource {
    Official,
    Mirror,
    Supplied,
    DirectTls,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PreparedDownloadRequest {
    pub(crate) staged_save: PathBuf,
    pub(crate) expected_sha256: Option<String>,
    pub(crate) trusted_source: TrustedSourceKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct VerifiedArtifact {
    pub(crate) path: String,
    pub(crate) sha256: String,
    pub(crate) size: u64,
    pub(crate) source_url: String,
    pub(crate) kind: UpdateArtifactKind,
    pub(crate) trusted_source: TrustedSourceKind,
    #[serde(default)]
    pub(crate) integrity_source: Option<RecordedIntegritySource>,
    #[serde(default)]
    pub(crate) mirrorchyan_rid: Option<String>,
}

#[derive(Debug, Default)]
pub(crate) struct UpdateSessionRegistry {
    /// Keyed by normalized lookup string (lowercase on Windows) -> verified artifact.
    artifacts: BTreeMap<String, VerifiedArtifact>,
    /// Verified extraction directory created by `extract_zip` from a verified archive.
    active_extract_dir: Option<PathBuf>,
    loaded_store_dir: Option<PathBuf>,
}

static SESSION_REGISTRY: LazyLock<Mutex<UpdateSessionRegistry>> =
    LazyLock::new(|| Mutex::new(UpdateSessionRegistry::default()));

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedUpdateSessions {
    version: u32,
    artifacts: Vec<VerifiedArtifact>,
}

fn session_key(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if cfg!(windows) {
        raw.to_ascii_lowercase()
    } else {
        raw.into_owned()
    }
}

pub(crate) fn staging_dir_for(data_dir: &Path) -> PathBuf {
    data_dir.join("cache").join(UPDATE_STAGING_SUBDIR)
}

fn sessions_store_path(data_dir: &Path) -> PathBuf {
    data_dir.join(HOST_SECURITY_DIR).join(UPDATE_SESSIONS_FILE)
}

/// Validate a remote download URL before passing it to the downloader.
pub(crate) fn validate_download_url(raw: &str) -> Result<(), String> {
    maapetit_update::validate_remote_https_url(raw).map(|_| ())
}

/// Validate user-supplied custom mirror base URLs at the IPC boundary.
pub(crate) fn validate_custom_mirrors(
    custom_mirrors: Option<Vec<String>>,
) -> Result<Option<Vec<String>>, String> {
    let Some(entries) = custom_mirrors else {
        return Ok(None);
    };
    let mut validated = Vec::with_capacity(entries.len());
    for entry in entries {
        let trimmed = entry.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = maapetit_update::validate_remote_https_url(trimmed)
            .map_err(|reason| format!("自定义镜像地址无效: {reason}"))?;
        if parsed.query().is_some() || parsed.fragment().is_some() {
            return Err("自定义镜像地址不允许包含查询参数或锚点".into());
        }
        validated.push(trimmed.to_string());
    }
    Ok(Some(validated))
}

/// Verify that `url` is an official Microsoft VC++ v14 redistributable HTTPS URL
/// matching `expected_filename`.
pub(crate) fn is_official_vcredist_url(url: &str, expected_filename: &str) -> bool {
    let filename_lower = expected_filename.to_ascii_lowercase();
    if !ALLOWED_VCREDIST_FILENAMES.contains(&filename_lower.as_str()) {
        return false;
    }
    let Ok(parsed) = maapetit_update::validate_remote_https_url(url) else {
        return false;
    };
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return false;
    }
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return false;
    };
    let path_lower = parsed.path().to_ascii_lowercase();
    if path_lower.contains("..") {
        return false;
    }
    match host.as_str() {
        "aka.ms" => path_lower == format!("/vc14/{filename_lower}"),
        "download.visualstudio.microsoft.com" => {
            path_lower.ends_with(&format!("/{filename_lower}"))
        }
        _ => false,
    }
}

fn is_allowed_installer_extension(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if cfg!(windows) {
        ext == "exe"
    } else if cfg!(target_os = "macos") {
        ext == "dmg"
    } else {
        matches!(ext.as_str(), "appimage" | "deb" | "rpm")
    }
}

fn is_allowed_archive_filename(path: &Path) -> bool {
    let lower = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    lower.ends_with(".zip") || lower.ends_with(".tar.gz") || lower.ends_with(".tgz")
}

fn ensure_safe_staging_root(data_dir: &Path) -> Result<PathBuf, String> {
    let staging = staging_dir_for(data_dir);
    match std::fs::symlink_metadata(&staging) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_dir() {
                return Err("更新暂存目录状态异常".into());
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir_all(&staging)
                .map_err(|e| format!("无法创建更新暂存目录: {e}"))?;
        }
        Err(err) => return Err(format!("无法检查更新暂存目录: {err}")),
    }
    canonicalize_root(&staging)
}

fn extract_safe_filename(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("更新文件名无效".into());
    }
    let path = Path::new(trimmed);
    if path_has_parent_traversal(path) {
        return Err("更新文件路径不允许包含上级目录穿越".into());
    }
    let Some(name_os) = path.file_name() else {
        return Err("缺少有效的更新文件名".into());
    };
    let name = name_os.to_string_lossy().into_owned();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains(['/', '\\', '\0'])
        || (cfg!(windows) && name.contains(':'))
        || name.bytes().any(|b| b < 0x20)
    {
        return Err("更新文件名包含非法字符".into());
    }
    Ok(name)
}

/// Ensure a path resides strictly inside `<data_dir>/cache/update_staging/`
/// (never the root itself unless `allow_root_itself == true`) and, when
/// `must_exist_regular_file == true`, rejects symlinks before canonicalization.
pub(crate) fn validate_staging_path_in(
    raw: &str,
    data_dir: &Path,
    allow_root_itself: bool,
    must_exist_regular_file: bool,
) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("更新路径无效".into());
    }
    let raw_path = Path::new(trimmed);
    if must_exist_regular_file {
        let raw_meta =
            std::fs::symlink_metadata(raw_path).map_err(|_| "目标更新文件不存在".to_string())?;
        if raw_meta.file_type().is_symlink() || !raw_meta.file_type().is_file() {
            return Err("目标更新文件必须是普通文件".into());
        }
    }
    let staging_canon = canonicalize_root(&staging_dir_for(data_dir))?;
    let resolved = resolve_with_existing_ancestor(raw_path)?;
    if !path_starts_with_ci(&resolved, &staging_canon) {
        return Err("路径超出更新暂存目录范围".into());
    }
    if !allow_root_itself && path_eq_ci(&resolved, &staging_canon) {
        return Err("不允许直接操作更新暂存根目录".into());
    }
    if must_exist_regular_file {
        let meta = std::fs::metadata(&resolved).map_err(|_| "目标更新文件不存在".to_string())?;
        if !meta.is_file() {
            return Err("目标更新文件必须是普通文件".into());
        }
    }
    Ok(resolved)
}

/// Map a requested download save path strictly into `<data_dir>/cache/update_staging/<filename>`.
/// Callers may pass `<cache>/<filename>` or `<staging>/<filename>`; only the sanitized
/// filename is kept and materialized inside the host-isolated staging directory.
pub(crate) fn prepare_staging_download_target_in(
    raw_save_path: &str,
    data_dir: &Path,
) -> Result<PathBuf, String> {
    let trimmed = raw_save_path.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("下载保存路径无效".into());
    }
    let raw_path = Path::new(trimmed);
    if path_has_parent_traversal(raw_path) {
        return Err("下载保存路径不允许包含目录穿越".into());
    }
    // If an absolute path was supplied, verify it points inside `<data_dir>/cache`
    // (either legacy `<cache>/<name>` or `<cache>/update_staging/<name>`).
    if raw_path.is_absolute() {
        let cache_canon = canonicalize_root(&data_dir.join("cache"))?;
        let resolved = resolve_with_existing_ancestor(raw_path)?;
        if !path_starts_with_ci(&resolved, &cache_canon) {
            return Err("下载保存路径超出缓存目录范围".into());
        }
    }
    let filename = extract_safe_filename(trimmed)?;
    let staging = ensure_safe_staging_root(data_dir)?;
    let target = staging.join(&filename);
    // Double-check parent is exact staging root.
    if target.parent().is_none_or(|p| !path_eq_ci(p, &staging)) {
        return Err("下载保存路径无效".into());
    }
    strip_windows_verbatim_disk(target)
}

pub(crate) fn resolve_staging_cancel_path(raw_save_path: &str) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    prepare_staging_download_target_in(raw_save_path, &data_dir)
}

fn normalize_optional_sha256(raw: Option<String>) -> Result<Option<String>, String> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let stripped = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();
    if stripped.len() != 64 || !stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("下载校验值无效".into());
    }
    Ok(Some(stripped.to_ascii_lowercase()))
}

fn classify_trusted_source<F>(
    url: &str,
    filename: &str,
    mirrorchyan_lookup: F,
) -> Result<(TrustedSourceKind, Option<String>), String>
where
    F: Fn(&str) -> Option<Option<String>>,
{
    let filename_lower = filename.to_ascii_lowercase();
    if ALLOWED_VCREDIST_FILENAMES.contains(&filename_lower.as_str()) {
        if !is_official_vcredist_url(url, filename) {
            return Err("仅允许从微软官方地址下载 VC++ 运行库安装程序".into());
        }
        return Ok((TrustedSourceKind::OfficialMicrosoftVcRedist, None));
    }
    if is_official_vcredist_url(url, filename) {
        return Ok((TrustedSourceKind::OfficialMicrosoftVcRedist, None));
    }
    if maapetit_update::is_official_asset(url) {
        return Ok((TrustedSourceKind::OfficialGitHub, None));
    }
    if let Some(host_sha256) = mirrorchyan_lookup(url) {
        return Ok((TrustedSourceKind::MirrorChyan, host_sha256));
    }
    Err("仅允许从受信任的官方更新源下载更新包或运行库".into())
}

/// Pre-flight validation for `download_file`: enforces HTTPS + non-local/non-private
/// URL policy, maps the target into `<data_dir>/cache/update_staging/`, requires
/// the URL to match a host-trusted source (official GitHub release asset, host-recorded
/// MirrorChyan URL, or official Microsoft VC++ redistributable), and binds the
/// effective `expected_sha256` strictly from host-side state.
pub(crate) fn prepare_verified_download_request_in<F>(
    url: &str,
    raw_save_path: &str,
    supplied_sha256: Option<String>,
    data_dir: &Path,
    mirrorchyan_lookup: F,
) -> Result<PreparedDownloadRequest, String>
where
    F: Fn(&str) -> Option<Option<String>>,
{
    validate_download_url(url)?;
    let staged_save = prepare_staging_download_target_in(raw_save_path, data_dir)?;
    let filename = staged_save
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| "更新文件名无效".to_string())?;
    let supplied = normalize_optional_sha256(supplied_sha256)?;
    let (trusted_source, host_sha256) =
        classify_trusted_source(url.trim(), filename, mirrorchyan_lookup)?;

    let effective_sha256 = match trusted_source {
        TrustedSourceKind::OfficialMicrosoftVcRedist => None,
        // For official GitHub assets, rely strictly on host-fetched GitHub/SHA256SUMS
        // integrity in `maapetit_update::download_file` rather than trusting frontend input.
        TrustedSourceKind::OfficialGitHub | TrustedSourceKind::GitHubMirrorVerified => None,
        TrustedSourceKind::MirrorChyan => match host_sha256 {
            Some(digest) => {
                if let Some(client_digest) = supplied {
                    if client_digest != digest {
                        return Err("下载校验值与宿主记录的 Mirror酱 摘要不一致".into());
                    }
                }
                Some(digest)
            }
            None => None,
        },
    };

    Ok(PreparedDownloadRequest {
        staged_save,
        expected_sha256: effective_sha256,
        trusted_source,
    })
}

pub(crate) fn prepare_verified_download_request(
    url: &str,
    raw_save_path: &str,
    supplied_sha256: Option<String>,
    host_mirrorchyan_rid: Option<&str>,
) -> Result<PreparedDownloadRequest, String> {
    let data_dir = get_app_data_dir()?;
    prepare_verified_download_request_in(
        url,
        raw_save_path,
        supplied_sha256,
        &data_dir,
        |candidate| maapetit_update::lookup_trusted_mirrorchyan_url(candidate, host_mirrorchyan_rid),
    )
}

impl UpdateSessionRegistry {
    fn ensure_loaded(&mut self, data_dir: &Path) {
        if self
            .loaded_store_dir
            .as_deref()
            .is_some_and(|loaded| path_eq_ci(loaded, data_dir))
        {
            return;
        }
        self.loaded_store_dir = Some(data_dir.to_path_buf());
        let store_path = sessions_store_path(data_dir);
        let Ok(content) = std::fs::read_to_string(&store_path) else {
            return;
        };
        let Ok(persisted) = serde_json::from_str::<PersistedUpdateSessions>(&content) else {
            return;
        };
        for item in persisted.artifacts.into_iter().take(MAX_PERSISTED_SESSIONS) {
            // Never restore VcRedistInstaller from disk; VC++ sessions are strictly ephemeral.
            if item.kind == UpdateArtifactKind::VcRedistInstaller
                || item.trusted_source == TrustedSourceKind::OfficialMicrosoftVcRedist
            {
                continue;
            }
            if item.trusted_source == TrustedSourceKind::OfficialGitHub
                && (!maapetit_update::is_official_asset(&item.source_url)
                    || !matches!(
                        item.integrity_source,
                        Some(
                            RecordedIntegritySource::Official | RecordedIntegritySource::DirectTls
                        )
                    ))
            {
                continue;
            }
            if item.trusted_source == TrustedSourceKind::GitHubMirrorVerified
                && (!maapetit_update::is_official_asset(&item.source_url)
                    || item.integrity_source != Some(RecordedIntegritySource::Mirror))
            {
                continue;
            }
            if item.trusted_source == TrustedSourceKind::MirrorChyan
                && item
                    .mirrorchyan_rid
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .is_none()
            {
                continue;
            }
            if validate_download_url(&item.source_url).is_err() {
                continue;
            }
            if validate_staging_path_in(&item.path, data_dir, false, true).is_ok() {
                let key = session_key(Path::new(&item.path));
                self.artifacts.entry(key).or_insert(item);
            }
        }
    }

    fn persist_unlocked(&self, data_dir: &Path) -> Result<(), String> {
        let store_path = sessions_store_path(data_dir);
        if let Some(parent) = store_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("无法创建安全存储目录: {e}"))?;
        }
        let persistable: Vec<VerifiedArtifact> = self
            .artifacts
            .values()
            .filter(|a| a.kind != UpdateArtifactKind::VcRedistInstaller)
            .take(MAX_PERSISTED_SESSIONS)
            .cloned()
            .collect();
        let payload = PersistedUpdateSessions {
            version: 1,
            artifacts: persistable,
        };
        let json = serde_json::to_string_pretty(&payload)
            .map_err(|e| format!("无法序列化更新会话记录: {e}"))?;
        let tmp = store_path.with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&tmp, json).map_err(|e| format!("无法写入更新会话记录: {e}"))?;
        if let Err(err) = std::fs::rename(&tmp, &store_path) {
            #[cfg(windows)]
            {
                let _ = std::fs::remove_file(&store_path);
                if let Err(err2) = std::fs::rename(&tmp, &store_path) {
                    let _ = std::fs::remove_file(&tmp);
                    return Err(format!("无法保存更新会话记录: {err2}"));
                }
                let _ = err;
            }
            #[cfg(not(windows))]
            {
                let _ = std::fs::remove_file(&tmp);
                return Err(format!("无法保存更新会话记录: {err}"));
            }
        }
        Ok(())
    }

    /// Hash a newly downloaded staging file, re-verify its host-trusted source policy
    /// (carrying the real `IntegritySource` and host `mirrorchyan_rid` identity),
    /// and bind it into a verified host session.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn register_download_with<F>(
        &mut self,
        data_dir: &Path,
        source_url: &str,
        actual_save_path: &str,
        integrity_source: Option<maapetit_update::IntegritySource>,
        downloaded_from_original: bool,
        host_mirrorchyan_rid: Option<&str>,
        mirrorchyan_lookup: F,
    ) -> Result<VerifiedArtifact, String>
    where
        F: Fn(&str) -> Option<Option<String>>,
    {
        self.ensure_loaded(data_dir);
        validate_download_url(source_url)?;
        let resolved = validate_staging_path_in(actual_save_path, data_dir, false, true)?;
        let filename = resolved
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| "更新文件名无效".to_string())?;
        let filename_lower = filename.to_ascii_lowercase();

        let (base_source, host_mirrorchyan_sha256) =
            match classify_trusted_source(source_url.trim(), filename, mirrorchyan_lookup) {
                Ok(found) => found,
                Err(err) => {
                    let _ = std::fs::remove_file(&resolved);
                    return Err(err);
                }
            };

        let (trusted_source, recorded_integrity, bound_rid) = match base_source {
            TrustedSourceKind::OfficialMicrosoftVcRedist => {
                if !downloaded_from_original {
                    let _ = std::fs::remove_file(&resolved);
                    return Err("VC++ 运行库必须从微软官方地址直接下载".into());
                }
                (
                    TrustedSourceKind::OfficialMicrosoftVcRedist,
                    Some(RecordedIntegritySource::DirectTls),
                    None,
                )
            }
            TrustedSourceKind::OfficialGitHub => match integrity_source {
                Some(maapetit_update::IntegritySource::Official) => (
                    TrustedSourceKind::OfficialGitHub,
                    Some(RecordedIntegritySource::Official),
                    None,
                ),
                Some(maapetit_update::IntegritySource::Mirror) => (
                    TrustedSourceKind::GitHubMirrorVerified,
                    Some(RecordedIntegritySource::Mirror),
                    None,
                ),
                None if downloaded_from_original => (
                    TrustedSourceKind::OfficialGitHub,
                    Some(RecordedIntegritySource::DirectTls),
                    None,
                ),
                _ => {
                    let _ = std::fs::remove_file(&resolved);
                    return Err("更新包缺少受信任的官方或镜像完整性校验来源，拒绝注册更新会话".into());
                }
            },
            TrustedSourceKind::MirrorChyan => {
                let Some(rid) = host_mirrorchyan_rid
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    let _ = std::fs::remove_file(&resolved);
                    return Err("宿主未配置 mirrorchyan_rid，拒绝注册 Mirror酱 更新会话".into());
                };
                if !downloaded_from_original {
                    let _ = std::fs::remove_file(&resolved);
                    return Err("Mirror酱 更新包必须来自宿主记录的原始下载地址".into());
                }
                let rec = if host_mirrorchyan_sha256.is_some() {
                    Some(RecordedIntegritySource::Supplied)
                } else {
                    Some(RecordedIntegritySource::DirectTls)
                };
                (TrustedSourceKind::MirrorChyan, rec, Some(rid.to_string()))
            }
            TrustedSourceKind::GitHubMirrorVerified => unreachable!(),
        };

        let kind = if ALLOWED_VCREDIST_FILENAMES.contains(&filename_lower.as_str()) {
            if trusted_source != TrustedSourceKind::OfficialMicrosoftVcRedist {
                let _ = std::fs::remove_file(&resolved);
                return Err("仅允许从微软官方地址下载 VC++ 运行库安装程序".into());
            }
            UpdateArtifactKind::VcRedistInstaller
        } else if trusted_source == TrustedSourceKind::OfficialMicrosoftVcRedist {
            let _ = std::fs::remove_file(&resolved);
            return Err("VC++ 运行库文件名与官方来源不匹配".into());
        } else if is_allowed_archive_filename(&resolved) {
            UpdateArtifactKind::UpdateArchive
        } else if is_allowed_installer_extension(&resolved) {
            UpdateArtifactKind::UpdateInstaller
        } else {
            let _ = std::fs::remove_file(&resolved);
            return Err("更新暂存目录不支持该文件类型".into());
        };

        let (sha256, size) = maapetit_update::sha256_file_hex(&resolved)?;
        if size == 0 {
            let _ = std::fs::remove_file(&resolved);
            return Err("下载文件为空，拒绝注册更新会话".into());
        }
        if let Some(expected_hex) = host_mirrorchyan_sha256 {
            if sha256 != expected_hex {
                let _ = std::fs::remove_file(&resolved);
                return Err("Mirror酱 下载文件 SHA-256 校验失败".into());
            }
        }
        let artifact = VerifiedArtifact {
            path: resolved.to_string_lossy().into_owned(),
            sha256,
            size,
            source_url: source_url.trim().to_string(),
            kind,
            trusted_source,
            integrity_source: recorded_integrity,
            mirrorchyan_rid: bound_rid,
        };
        let key = session_key(&resolved);
        self.artifacts.insert(key, artifact.clone());
        if kind != UpdateArtifactKind::VcRedistInstaller {
            self.persist_unlocked(data_dir)?;
        }
        Ok(artifact)
    }

    pub(crate) fn register_download(
        &mut self,
        data_dir: &Path,
        source_url: &str,
        actual_save_path: &str,
        integrity_source: Option<maapetit_update::IntegritySource>,
        downloaded_from_original: bool,
        host_mirrorchyan_rid: Option<&str>,
    ) -> Result<VerifiedArtifact, String> {
        self.register_download_with(
            data_dir,
            source_url,
            actual_save_path,
            integrity_source,
            downloaded_from_original,
            host_mirrorchyan_rid,
            |candidate| {
                maapetit_update::lookup_trusted_mirrorchyan_url(candidate, host_mirrorchyan_rid)
            },
        )
    }

    fn verify_artifact_with<F, G>(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
        expected_kinds: &[UpdateArtifactKind],
        host_mirrorchyan_rid: Option<&str>,
        mirrorchyan_lookup: F,
        integrity_cache_lookup: G,
    ) -> Result<(PathBuf, VerifiedArtifact), String>
    where
        F: Fn(&str) -> Option<Option<String>>,
        G: Fn(&str) -> Option<maapetit_update::AssetIntegrity>,
    {
        self.ensure_loaded(data_dir);
        let resolved = validate_staging_path_in(raw_path, data_dir, false, true)?;
        let key = session_key(&resolved);
        let Some(entry) = self.artifacts.get(&key).cloned() else {
            return Err("目标文件未绑定有效的宿主更新会话，拒绝执行".into());
        };
        if !expected_kinds.contains(&entry.kind) {
            return Err("目标文件类型与当前更新操作不匹配".into());
        }
        validate_download_url(&entry.source_url)?;
        let filename = resolved
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or_default();
        match (entry.kind, entry.trusted_source) {
            (
                UpdateArtifactKind::VcRedistInstaller,
                TrustedSourceKind::OfficialMicrosoftVcRedist,
            ) => {
                if !is_official_vcredist_url(&entry.source_url, filename) {
                    return Err("VC++ 运行库来源未通过官方地址校验".into());
                }
            }
            (
                UpdateArtifactKind::UpdateArchive | UpdateArtifactKind::UpdateInstaller,
                TrustedSourceKind::OfficialGitHub,
            ) => {
                if !maapetit_update::is_official_asset(&entry.source_url) {
                    return Err("更新包来源未通过官方 GitHub 发布校验".into());
                }
                if !matches!(
                    entry.integrity_source,
                    Some(RecordedIntegritySource::Official | RecordedIntegritySource::DirectTls)
                ) {
                    return Err("官方 GitHub 更新会话缺少官方完整性来源记录".into());
                }
                if let Some(cached) = integrity_cache_lookup(&entry.source_url) {
                    if cached.source == maapetit_update::IntegritySource::Official
                        && cached.sha256 != entry.sha256
                    {
                        return Err("更新包摘要与 GitHub 官方发布摘要不一致".into());
                    }
                }
            }
            (
                UpdateArtifactKind::UpdateArchive | UpdateArtifactKind::UpdateInstaller,
                TrustedSourceKind::GitHubMirrorVerified,
            ) => {
                if !maapetit_update::is_official_asset(&entry.source_url)
                    || entry.integrity_source != Some(RecordedIntegritySource::Mirror)
                {
                    return Err("镜像校验更新会话的来源记录无效".into());
                }
                // If an official GitHub digest was later fetched and disagrees with the
                // mirror-verified artifact, immediately reject it.
                if let Some(cached) = integrity_cache_lookup(&entry.source_url) {
                    if cached.source == maapetit_update::IntegritySource::Official
                        && cached.sha256 != entry.sha256
                    {
                        return Err("镜像下载包摘要与 GitHub 官方发布摘要冲突，拒绝执行".into());
                    }
                }
            }
            (
                UpdateArtifactKind::UpdateArchive | UpdateArtifactKind::UpdateInstaller,
                TrustedSourceKind::MirrorChyan,
            ) => {
                let Some(entry_rid) = entry
                    .mirrorchyan_rid
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err("Mirror酱 更新会话缺少绑定的项目标识".into());
                };
                let Some(expected_rid) = host_mirrorchyan_rid
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                else {
                    return Err("宿主未配置有效的 mirrorchyan_rid，拒绝执行 Mirror酱 更新会话".into());
                };
                if entry_rid != expected_rid {
                    return Err("Mirror酱 更新会话与当前项目 mirrorchyan_rid 不一致".into());
                }
                // If MirrorChyan live cache contains this URL with a digest, re-check against it.
                if let Some(Some(expected_hex)) = mirrorchyan_lookup(&entry.source_url) {
                    if entry.sha256 != expected_hex {
                        return Err("Mirror酱 更新包摘要与宿主记录不一致".into());
                    }
                }
            }
            _ => {
                return Err("目标更新文件的受信任来源与操作类型不匹配".into());
            }
        }
        let (actual_sha256, actual_size) = maapetit_update::sha256_file_hex(&resolved)?;
        if actual_size != entry.size || actual_sha256 != entry.sha256 {
            return Err("目标更新文件完整性校验失败（文件内容已被篡改或损坏）".into());
        }
        Ok((resolved, entry))
    }

    fn verify_artifact(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
        expected_kinds: &[UpdateArtifactKind],
        host_mirrorchyan_rid: Option<&str>,
    ) -> Result<(PathBuf, VerifiedArtifact), String> {
        self.verify_artifact_with(
            data_dir,
            raw_path,
            expected_kinds,
            host_mirrorchyan_rid,
            |candidate| {
                maapetit_update::lookup_trusted_mirrorchyan_url(candidate, host_mirrorchyan_rid)
            },
            maapetit_update::cached_asset_integrity,
        )
    }

    pub(crate) fn verify_vcredist(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
    ) -> Result<PathBuf, String> {
        let (resolved, _) = self.verify_artifact(
            data_dir,
            raw_path,
            &[UpdateArtifactKind::VcRedistInstaller],
            None,
        )?;
        Ok(resolved)
    }

    pub(crate) fn verify_installer(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
        host_mirrorchyan_rid: Option<&str>,
    ) -> Result<PathBuf, String> {
        let (resolved, _) = self.verify_artifact(
            data_dir,
            raw_path,
            &[UpdateArtifactKind::UpdateInstaller],
            host_mirrorchyan_rid,
        )?;
        if !is_allowed_installer_extension(&resolved) {
            return Err("仅允许打开受支持的更新安装包".into());
        }
        Ok(resolved)
    }

    pub(crate) fn verify_archive_and_dest(
        &mut self,
        data_dir: &Path,
        zip_path: &str,
        dest_dir: &str,
        host_mirrorchyan_rid: Option<&str>,
    ) -> Result<(PathBuf, PathBuf), String> {
        let (zip, _) = self.verify_artifact(
            data_dir,
            zip_path,
            &[UpdateArtifactKind::UpdateArchive],
            host_mirrorchyan_rid,
        )?;
        let dest = validate_staging_path_in(dest_dir, data_dir, false, false)?;
        // Reject extracting directly into a file or outside staging.
        if dest
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err("解压目录无效".into());
        }
        Ok((zip, dest))
    }

    pub(crate) fn record_extract_dir(&mut self, extract_dir: PathBuf) {
        self.active_extract_dir = Some(extract_dir);
    }

    pub(crate) fn verify_extract_dir(
        &self,
        data_dir: &Path,
        raw_dir: &str,
    ) -> Result<PathBuf, String> {
        let resolved = validate_staging_path_in(raw_dir, data_dir, false, false)?;
        let Some(active) = self.active_extract_dir.as_deref() else {
            return Err("当前没有已验证的解压会话，拒绝应用更新".into());
        };
        if !path_eq_ci(&resolved, active) {
            return Err("解压目录与宿主已验证的更新会话不匹配".into());
        }
        Ok(resolved)
    }

    pub(crate) fn clear_extract_dir(
        &mut self,
        data_dir: &Path,
        raw_dir: &str,
    ) -> Result<PathBuf, String> {
        let resolved = validate_staging_path_in(raw_dir, data_dir, false, false)?;
        if self
            .active_extract_dir
            .as_deref()
            .is_some_and(|active| path_eq_ci(active, &resolved))
        {
            self.active_extract_dir = None;
        }
        Ok(resolved)
    }

    pub(crate) fn revoke_artifact(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
    ) -> Result<PathBuf, String> {
        self.ensure_loaded(data_dir);
        let resolved = validate_staging_path_in(raw_path, data_dir, false, false)?;
        let key = session_key(&resolved);
        if self.artifacts.remove(&key).is_some() {
            let _ = self.persist_unlocked(data_dir);
        }
        Ok(resolved)
    }

    pub(crate) fn verify_pending(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
        host_mirrorchyan_rid: Option<&str>,
    ) -> bool {
        self.verify_artifact(
            data_dir,
            raw_path,
            &[
                UpdateArtifactKind::UpdateArchive,
                UpdateArtifactKind::UpdateInstaller,
            ],
            host_mirrorchyan_rid,
        )
        .is_ok()
    }

    #[cfg(test)]
    pub(crate) fn verify_artifact_with_hooks<F, G>(
        &mut self,
        data_dir: &Path,
        raw_path: &str,
        expected_kinds: &[UpdateArtifactKind],
        host_mirrorchyan_rid: Option<&str>,
        mirrorchyan_lookup: F,
        integrity_cache_lookup: G,
    ) -> Result<(PathBuf, VerifiedArtifact), String>
    where
        F: Fn(&str) -> Option<Option<String>>,
        G: Fn(&str) -> Option<maapetit_update::AssetIntegrity>,
    {
        self.verify_artifact_with(
            data_dir,
            raw_path,
            expected_kinds,
            host_mirrorchyan_rid,
            mirrorchyan_lookup,
            integrity_cache_lookup,
        )
    }
}

pub(crate) fn register_downloaded_artifact(
    source_url: &str,
    actual_save_path: &str,
    integrity_source: Option<maapetit_update::IntegritySource>,
    downloaded_from_original: bool,
    host_mirrorchyan_rid: Option<&str>,
) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let artifact = reg.register_download(
        &data_dir,
        source_url,
        actual_save_path,
        integrity_source,
        downloaded_from_original,
        host_mirrorchyan_rid,
    )?;
    Ok(PathBuf::from(artifact.path))
}

pub(crate) fn verify_pending_update_artifact(
    raw_path: &str,
    host_mirrorchyan_rid: Option<&str>,
) -> Result<bool, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    Ok(reg.verify_pending(&data_dir, raw_path, host_mirrorchyan_rid))
}

pub(crate) fn verify_vcredist_for_execution(raw_path: &str) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.verify_vcredist(&data_dir, raw_path)
}

pub(crate) fn verify_installer_for_execution(
    raw_path: &str,
    host_mirrorchyan_rid: Option<&str>,
) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.verify_installer(&data_dir, raw_path, host_mirrorchyan_rid)
}

pub(crate) fn verify_archive_for_extraction(
    zip_path: &str,
    dest_dir: &str,
    host_mirrorchyan_rid: Option<&str>,
) -> Result<(PathBuf, PathBuf), String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.verify_archive_and_dest(&data_dir, zip_path, dest_dir, host_mirrorchyan_rid)
}

pub(crate) fn record_active_extract_dir(extract_dir: &Path) {
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.record_extract_dir(extract_dir.to_path_buf());
}

pub(crate) fn verify_active_extract_dir(raw_dir: &str) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.verify_extract_dir(&data_dir, raw_dir)
}

pub(crate) fn clear_active_extract_dir(raw_dir: &str) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.clear_extract_dir(&data_dir, raw_dir)
}

pub(crate) fn validate_staging_move_to_old(raw_path: &str) -> Result<PathBuf, String> {
    let data_dir = get_app_data_dir()?;
    let mut reg = SESSION_REGISTRY
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    reg.revoke_artifact(&data_dir, raw_path)
}

pub(crate) fn validate_exe_target_dir_in(raw: &str, exe_dir: &Path) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("更新目标目录无效".into());
    }
    let exe_canon = canonicalize_root(exe_dir)?;
    let target = resolve_with_existing_ancestor(Path::new(trimmed))?;
    if !path_eq_ci(&target, &exe_canon) {
        return Err("更新目标目录必须为应用安装目录".into());
    }
    Ok(target)
}

pub(crate) fn validate_exe_target_dir(raw: &str) -> Result<PathBuf, String> {
    let exe_dir = get_exe_directory()?;
    validate_exe_target_dir_in(raw, &exe_dir)
}

/// Validate `cleanup_update_artifacts`'s cache directory parameter and return
/// both the validated `<data_dir>/cache` and `<data_dir>/cache/update_staging` paths.
pub(crate) fn validate_cleanup_cache_dir(raw: &str) -> Result<(PathBuf, PathBuf), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains('\0') || is_unc_path(trimmed) {
        return Err("缓存目录路径无效".into());
    }
    let data_dir = get_app_data_dir()?;
    let cache_canon = canonicalize_root(&data_dir.join("cache"))?;
    let resolved = resolve_with_existing_ancestor(Path::new(trimmed))?;
    let staging = staging_dir_for(&data_dir);
    let staging_canon = canonicalize_root(&staging).unwrap_or(staging);
    if !path_eq_ci(&resolved, &cache_canon) && !path_eq_ci(&resolved, &staging_canon) {
        return Err("缓存目录超出允许范围".into());
    }
    Ok((cache_canon, staging_canon))
}
