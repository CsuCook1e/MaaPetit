//! Release discovery, download integrity and installation.
mod download;
mod installer;
mod living_icons;
mod mirrorchyan;
mod project_patch;
mod types;
mod update;
mod update_mirrors;

pub use download::{
    cancel_download, download_file, get_github_release_by_version, get_github_releases,
    validate_remote_https_parsed_url, validate_remote_https_url, GitHubFetchError,
};
pub use living_icons::{
    install_living_icon_pack, living_icon_pack, living_icon_pack_bytes, LivingIconPack,
};
pub use mirrorchyan::{
    check_mirrorchyan_update, host_mirrorchyan_rid, lookup_trusted_mirrorchyan_url,
    resolve_host_mirrorchyan_rid, TrustedMirrorChyanDownload,
};
pub use project_patch::apply_project_patch;
pub use types::{ChangesJson, DownloadProgressEvent, DownloadResult, GitHubAsset, GitHubRelease};
pub use update::{
    apply_full_update, apply_incremental_update, check_changes_json, cleanup_dir_contents,
    cleanup_extract_dir, cleanup_update_artifacts, extract_zip, fallback_update, move_file_to_old,
};
pub use update_mirrors::{
    integrity as cached_asset_integrity, AssetIntegrity, IntegritySource,
};

/// Host-controlled portable update workflow.
pub mod portable;

/// Match the download router even if a browser configured a proxy scheme the desktop cannot parse.
pub fn is_official_asset(url: &str) -> bool {
    update_mirrors::release_asset(url).is_some()
}

/// Stream a local regular file and return its lowercase hex SHA-256 digest and byte length.
pub fn sha256_file_hex(path: &std::path::Path) -> Result<(String, u64), String> {
    use sha2::{Digest, Sha256};
    let mut file = std::fs::File::open(path).map_err(|e| format!("无法读取文件校验摘要: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = std::io::Read::read(&mut file, &mut buf)
            .map_err(|e| format!("读取文件校验失败: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total = total.saturating_add(n as u64);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok((hex, total))
}

#[cfg(test)]
mod tests {
    use super::{is_official_asset, update_mirrors};

    #[test]
    fn official_asset_check_separates_github_releases_from_direct_downloads() {
        let github = format!(
            "https://github.com/{}/releases/download/v1.0.0/MaaPetit-v1.0.0-win-x86_64.zip",
            update_mirrors::CONFIG.repository
        );
        assert!(is_official_asset(&github));
        assert!(!is_official_asset(
            "https://cdn.mirrorchyan.com/pkg/MaaPetit.patch.zip"
        ));
        assert!(!is_official_asset("https://aka.ms/vc14/vc_redist.x64.exe"));
    }
}
