use super::fs_scope::{
    authorize_slot_on_scope, authorize_slot_on_scope_with_writer, authorized_dirs_store_path,
    check_directory_authorization_on_scope, configure_scope_on, load_authorized_dirs,
    resolve_legacy_background_file, revoke_on_scope, revoke_on_scope_with_writer, RuntimeFsScope,
};
use super::update_session::{
    is_official_vcredist_url, prepare_staging_download_target_in,
    prepare_verified_download_request_in, staging_dir_for, validate_custom_mirrors,
    validate_download_url, validate_exe_target_dir_in, validate_staging_path_in,
    RecordedIntegritySource, TrustedSourceKind, UpdateArtifactKind, UpdateSessionRegistry,
};
use super::window::{require_allowed_label, require_main_label};
use super::{
    canonicalize_root, path_eq_ci, path_starts_with_ci, resolve_picker_default_dir,
    validate_open_directory, HOST_SECURITY_DIR,
};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Default)]
struct MockFsScope {
    allowed_dirs: Mutex<Vec<PathBuf>>,
    allowed_files: Mutex<Vec<PathBuf>>,
    forbidden_dirs: Mutex<Vec<PathBuf>>,
    forbidden_files: Mutex<Vec<PathBuf>>,
    fail_allow: bool,
    fail_forbid: bool,
}

impl MockFsScope {
    fn normalize(path: &Path) -> PathBuf {
        canonicalize_root(path).unwrap_or_else(|_| path.to_path_buf())
    }
}

impl RuntimeFsScope for MockFsScope {
    fn allow_dir(&self, path: &Path, _recursive: bool) -> Result<(), String> {
        if self.fail_allow {
            return Err("mock allow_dir failure".into());
        }
        self.allowed_dirs
            .lock()
            .unwrap()
            .push(Self::normalize(path));
        Ok(())
    }

    fn allow_single_file(&self, path: &Path) -> Result<(), String> {
        if self.fail_allow {
            return Err("mock allow_single_file failure".into());
        }
        self.allowed_files
            .lock()
            .unwrap()
            .push(Self::normalize(path));
        Ok(())
    }

    fn forbid_dir(&self, path: &Path, _recursive: bool) -> Result<(), String> {
        if self.fail_forbid {
            return Err("mock forbid_dir failure".into());
        }
        self.forbidden_dirs
            .lock()
            .unwrap()
            .push(Self::normalize(path));
        Ok(())
    }

    fn forbid_single_file(&self, path: &Path) -> Result<(), String> {
        if self.fail_forbid {
            return Err("mock forbid_single_file failure".into());
        }
        self.forbidden_files
            .lock()
            .unwrap()
            .push(Self::normalize(path));
        Ok(())
    }

    fn path_is_forbidden(&self, path: &Path) -> bool {
        let target = Self::normalize(path);
        let dir_forb = self
            .forbidden_dirs
            .lock()
            .unwrap()
            .iter()
            .any(|forb| path_starts_with_ci(&target, forb));
        let file_forb = self
            .forbidden_files
            .lock()
            .unwrap()
            .iter()
            .any(|forb| path_eq_ci(&target, forb));
        dir_forb || file_forb
    }

    fn path_is_allowed(&self, path: &Path) -> bool {
        if self.path_is_forbidden(path) {
            return false;
        }
        let target = Self::normalize(path);
        let dir_ok = self
            .allowed_dirs
            .lock()
            .unwrap()
            .iter()
            .any(|allowed| path_starts_with_ci(&target, allowed));
        let file_ok = self
            .allowed_files
            .lock()
            .unwrap()
            .iter()
            .any(|allowed| path_eq_ci(&target, allowed));
        dir_ok || file_ok
    }
}

fn manifest_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

fn read_json_file(rel: &str) -> Value {
    let path = manifest_dir().join(rel);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
    serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("failed to parse {}: {e}", path.display()))
}

#[test]
fn window_label_guards_allow_only_authorized_windows() {
    assert!(require_main_label("main").is_ok());
    for other in [
        "debug-overlay",
        "fishing-overlay",
        "minimap",
        "pearpal-login",
        "radiant-catch",
        "star-order-bell",
        "story-auction-preview",
        "Main",
        "main ",
        "",
    ] {
        assert!(
            require_main_label(other).is_err(),
            "non-main window must be rejected: {other:?}"
        );
    }

    assert!(require_allowed_label("main", &["main", "fishing-overlay"]).is_ok());
    assert!(require_allowed_label("fishing-overlay", &["main", "fishing-overlay"]).is_ok());
    for other in ["debug-overlay", "minimap", "pearpal-login", "radiant-catch"] {
        assert!(
            require_allowed_label(other, &["main", "fishing-overlay"]).is_err(),
            "unauthorized overlay must be rejected: {other:?}"
        );
    }
}

#[test]
fn download_url_and_custom_mirrors_reject_ssrf_and_expanded_ip_ranges() {
    for valid in [
        "https://github.com/architect9331/MaaPetit/releases/download/v2.7.0/MaaPetit-v2.7.0-win-x86_64.zip",
        "https://aka.ms/vc14/vc_redist.x64.exe",
        "https://mirrorchyan.com/downloads/package.zip",
        "https://gh-proxy.org/https://github.com/architect9331/MaaPetit/releases/download/v1.0.0/app.zip",
    ] {
        assert!(validate_download_url(valid).is_ok(), "should allow {valid}");
    }

    for invalid in [
        "",
        "http://github.com/architect9331/MaaPetit/releases/download/v1/a.zip",
        "file:///C:/Windows/win.ini",
        "ftp://example.com/file.zip",
        "javascript:alert(1)",
        "https://user:pass@github.com/architect9331/MaaPetit/a.zip",
        "https://localhost/payload.zip",
        "https://sub.localhost/payload.zip",
        "https://printer.local/payload.zip",
        "https://metadata.internal/payload.zip",
        "https://127.0.0.1/payload.zip",
        "https://127.0.0.2:8443/payload.zip",
        "https://[::1]/payload.zip",
        "https://[::1.1.1.1]/payload.zip",
        "https://[::ffff:127.0.0.1]/payload.zip",
        "https://[::127.0.0.1]/payload.zip",
        "https://[64:ff9b::127.0.0.1]/payload.zip",
        "https://[64:ff9b:1::1]/payload.zip",
        "https://0.0.0.0/payload.zip",
        "https://169.254.169.254/latest/meta-data/",
        "https://168.63.129.16/metadata",
        "https://10.0.0.1/internal.zip",
        "https://172.16.0.5/internal.zip",
        "https://192.168.1.1/internal.zip",
        "https://100.64.0.1/cgnat.zip",
        "https://198.18.0.1/benchmark.zip",
        "https://240.0.0.1/reserved.zip",
        "https://[fc00::1]/ula.zip",
        "https://[fe80::1]/link-local.zip",
    ] {
        assert!(
            validate_download_url(invalid).is_err(),
            "should reject {invalid}"
        );
    }

    assert_eq!(
        validate_custom_mirrors(Some(vec!["   ".into(), "https://gh-proxy.org".into()])).unwrap(),
        Some(vec!["https://gh-proxy.org".to_string()])
    );
    for bad_mirror in [
        "http://gh-proxy.org",
        "https://127.0.0.1:8443",
        "https://localhost",
        "https://169.254.169.254",
        "https://[::127.0.0.1]",
        "https://[64:ff9b::127.0.0.1]",
        "https://gh-proxy.org?k=v",
        "https://gh-proxy.org#frag",
    ] {
        assert!(
            validate_custom_mirrors(Some(vec![bad_mirror.into()])).is_err(),
            "custom mirror should be rejected: {bad_mirror}"
        );
    }
}

#[test]
fn config_import_and_web_config_never_expand_runtime_fs_scope() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let secret_dir = home_dir.join("PrivateSecrets");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&pic_dir).unwrap();
    std::fs::create_dir_all(&secret_dir).unwrap();

    // Even if business config (from desktop save_config, config_import, or WebUI)
    // contains arbitrary task screenshot directories, configure_scope_on MUST NOT
    // expand `fs_scope` to them.
    let imported_cfg = serde_json::json!({
        "instances": [{
            "tasks": [{
                "optionValues": {
                    "CoastalFishing_RadiantScreenshotDir": {
                        "type": "input",
                        "values": { "directory": secret_dir.to_string_lossy() }
                    },
                    "AutoCook_MiracleFeastScreenshotDir": {
                        "type": "input",
                        "values": { "directory": "~/PrivateSecrets" }
                    }
                }
            }]
        }]
    });

    let scope = MockFsScope::default();
    configure_scope_on(
        &scope,
        &data_dir,
        &imported_cfg,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );

    // Built-in working dirs & default MaaPetit_Photos are allowed.
    assert!(scope.path_is_allowed(&data_dir.join("screenshots").join("fishing")));
    assert!(scope.path_is_allowed(&data_dir.join("config")));
    assert!(scope.path_is_allowed(&pic_dir.join("MaaPetit_Photos")));

    // Host security dir, updater staging dir, and WebView dirs are strictly forbidden.
    assert!(!scope.path_is_allowed(&data_dir.join(HOST_SECURITY_DIR)));
    assert!(!scope.path_is_allowed(&authorized_dirs_store_path(&data_dir)));
    assert!(!scope.path_is_allowed(&staging_dir_for(&data_dir)));
    assert!(!scope.path_is_allowed(&data_dir.join("cache").join("webview_data")));
    assert!(!scope.path_is_allowed(&data_dir.join("cache").join("pearpal-webview")));

    // Editable task screenshot path from imported/Web config is NOT allowed!
    assert!(!scope.path_is_allowed(&secret_dir));
    let status = check_directory_authorization_on_scope(
        &scope,
        &data_dir,
        &secret_dir.to_string_lossy(),
        Some("read_write"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(!status.authorized);
    assert!(status.exists);
    assert_eq!(status.reason.as_deref(), Some("reauthorization_required"));
    // Checking authorization must NEVER auto-grant it.
    assert!(!scope.path_is_allowed(&secret_dir));
}

#[test]
fn trusted_auth_store_is_isolated_supports_replacement_revocation_and_propagates_errors() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let dir_a = home_dir.join("AlbumsA");
    let dir_b = home_dir.join("AlbumsB");
    let dir_b_sub = dir_b.join("Sub");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&pic_dir).unwrap();
    std::fs::create_dir_all(&dir_a).unwrap();
    std::fs::create_dir_all(&dir_b_sub).unwrap();

    let scope = MockFsScope::default();
    configure_scope_on(
        &scope,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );

    // 1. Authorize slot `album:export` -> dir_a. Store lives under `<data_dir>/security/`, NOT `config/`.
    let saved_a = authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &dir_a,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .expect("authorizing normal user folder must succeed");
    assert!(!saved_a.to_string_lossy().starts_with(r"\\?\"));
    assert!(authorized_dirs_store_path(&data_dir).is_file());
    assert!(!data_dir
        .join("config")
        .join("authorized_album_dirs.json")
        .exists());
    assert!(scope.path_is_allowed(&saved_a));
    // Frontend cannot access the authorization store file itself.
    assert!(scope.path_is_forbidden(&authorized_dirs_store_path(&data_dir)));

    // 2. Replace `album:export` with dir_b -> dir_b becomes allowed AND dir_a is revoked!
    let saved_b = authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &dir_b,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .expect("replacing slot must succeed");
    assert!(scope.path_is_allowed(&saved_b));
    assert!(
        !scope.path_is_allowed(&saved_a),
        "displaced directory must be revoked from runtime scope"
    );
    assert!(scope.path_is_forbidden(&saved_a));

    // Reloading persisted store (simulating restart) only contains dir_b, NOT dir_a.
    let reloaded = load_authorized_dirs(&data_dir, Some(&home_dir), &[]);
    assert_eq!(reloaded, vec![saved_b.clone()]);

    // 3. Narrowing parent dir_b to child dir_b_sub keeps child allowed while revoking
    //    parent itself and sibling paths under dir_b.
    let dir_b_sibling = dir_b.join("SiblingSecret");
    std::fs::create_dir_all(&dir_b_sibling).unwrap();
    let dir_b_sibling_file = dir_b_sibling.join("secret.txt");
    std::fs::write(&dir_b_sibling_file, b"classified").unwrap();
    let dir_b_top_file = dir_b.join("root.txt");
    std::fs::write(&dir_b_top_file, b"root-secret").unwrap();

    let saved_sub = authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &dir_b_sub,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .expect("narrowing to subdirectory must succeed");
    assert!(scope.path_is_allowed(&saved_sub));
    assert!(
        !scope.path_is_allowed(&saved_b),
        "narrowed parent directory itself must be denied"
    );
    assert!(
        !scope.path_is_allowed(&dir_b_sibling),
        "sibling directory under narrowed parent must be denied"
    );
    assert!(
        !scope.path_is_allowed(&dir_b_sibling_file),
        "files inside sibling directory under narrowed parent must be denied"
    );
    assert!(
        !scope.path_is_allowed(&dir_b_top_file),
        "top-level files directly under narrowed parent must be denied"
    );

    // 4. Explicit revocation removes from persisted store AND forbids runtime access.
    let revoked = revoke_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        None,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .expect("revocation must succeed");
    assert_eq!(revoked, vec![saved_sub.clone()]);
    assert!(!scope.path_is_allowed(&saved_sub));
    assert!(load_authorized_dirs(&data_dir, Some(&home_dir), &[]).is_empty());

    // 5. Authorization failure on runtime scope MUST propagate error (never return Ok).
    let failing_scope = MockFsScope {
        fail_allow: true,
        ..Default::default()
    };
    let dir_c = home_dir.join("AlbumsC");
    std::fs::create_dir_all(&dir_c).unwrap();
    assert!(authorize_slot_on_scope(
        &failing_scope,
        &data_dir,
        Some("album:custom"),
        &dir_c,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .is_err());
    assert!(
        load_authorized_dirs(&data_dir, Some(&home_dir), &[]).is_empty(),
        "failed runtime authorization must not persist slot"
    );

    // 6. revoke_runtime_scope_dir must NOT forbid children of built-in dirs,
    //    children of another active slot, or statically-scoped game photo dirs.
    let builtin_child = data_dir.join("screenshots").join("custom_sub");
    let slot_parent = home_dir.join("SharedParent");
    let slot_child = slot_parent.join("NestedChild");
    let game_dir = temp.path().join("Games").join("PetitPlanet Game");
    let other_dir = home_dir.join("OtherAlbum");
    std::fs::create_dir_all(&builtin_child).unwrap();
    std::fs::create_dir_all(&slot_child).unwrap();
    std::fs::create_dir_all(&game_dir).unwrap();
    std::fs::create_dir_all(&other_dir).unwrap();

    // 6a. Child of built-in `<data_dir>/screenshots` replaced by another folder must stay allowed.
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("screenshot:test"),
        &builtin_child,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("screenshot:test"),
        &other_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(
        !scope.path_is_forbidden(&builtin_child),
        "replacing a child of built-in screenshots dir must never forbid it"
    );
    assert!(scope.path_is_allowed(&builtin_child));

    // 6b. Child of another active slot (`SharedParent`) revoked must NOT forbid `SharedParent/NestedChild`.
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("slot:parent"),
        &slot_parent,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("slot:child"),
        &slot_child,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    revoke_on_scope(
        &scope,
        &data_dir,
        Some("slot:child"),
        None,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(
        !scope.path_is_forbidden(&slot_child),
        "revoking a child slot must not forbid a subdir still covered by another active parent slot"
    );
    assert!(scope.path_is_allowed(&slot_child));

    // 6c. Statically-scoped game photo directory (`PetitPlanet Game`) replaced must NOT be forbidden.
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:game"),
        &game_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:game"),
        &other_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(
        !scope.path_is_forbidden(&game_dir),
        "replacing statically-scoped PetitPlanet Game dir must never forbid it"
    );

    // 7. Unsafe directories (home root, filesystem root, host security dir, staging dir) are rejected.
    for unsafe_dir in [
        home_dir.clone(),
        data_dir.join(HOST_SECURITY_DIR),
        staging_dir_for(&data_dir),
        if cfg!(windows) {
            PathBuf::from(r"C:\")
        } else {
            PathBuf::from("/")
        },
    ] {
        let _ = std::fs::create_dir_all(&unsafe_dir);
        assert!(
            authorize_slot_on_scope(
                &scope,
                &data_dir,
                Some("album:bad"),
                &unsafe_dir,
                Some(&home_dir),
                Some(&pic_dir),
                None,
            )
            .is_err(),
            "unsafe directory must be rejected: {}",
            unsafe_dir.display()
        );
    }
}

#[test]
fn update_session_isolates_staging_verifies_sha256_and_enforces_vcredist_source() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let cache_dir = data_dir.join("cache");
    std::fs::create_dir_all(&cache_dir).unwrap();

    let mut reg = UpdateSessionRegistry::default();

    // 1. Download target is always mapped into isolated `<data_dir>/cache/update_staging/`.
    let legacy_req = cache_dir.join("MaaPetit-v2.8.0.zip");
    let staged_zip =
        prepare_staging_download_target_in(&legacy_req.to_string_lossy(), &data_dir).unwrap();
    assert!(!staged_zip.to_string_lossy().starts_with(r"\\?\"));
    assert!(path_starts_with_ci(
        &staged_zip,
        &canonicalize_root(&staging_dir_for(&data_dir)).unwrap()
    ));

    // Unregistered file dropped in cache/ or staging/ MUST fail session checks.
    let rogue_exe = cache_dir.join("evil.exe");
    std::fs::write(&rogue_exe, b"MZ-rogue").unwrap();
    assert!(reg
        .verify_installer(&data_dir, &rogue_exe.to_string_lossy(), Some("MaaPetit"))
        .is_err());
    assert!(reg
        .verify_vcredist(&data_dir, &rogue_exe.to_string_lossy())
        .is_err());

    let dropped_staging_exe = staging_dir_for(&data_dir).join(if cfg!(windows) {
        "MaaPetit-Setup.exe"
    } else if cfg!(target_os = "macos") {
        "MaaPetit.dmg"
    } else {
        "MaaPetit.AppImage"
    });
    std::fs::write(&dropped_staging_exe, b"unverified").unwrap();
    assert!(reg
        .verify_installer(
            &data_dir,
            &dropped_staging_exe.to_string_lossy(),
            Some("MaaPetit")
        )
        .is_err());
    assert!(!reg.verify_pending(
        &data_dir,
        &dropped_staging_exe.to_string_lossy(),
        Some("MaaPetit")
    ));

    // 2. Register verified UpdateArchive, verify round-trip + extract session binding + tamper detection.
    std::fs::write(&staged_zip, b"PK\x03\x04valid-archive").unwrap();
    let recorded = reg
        .register_download(
            &data_dir,
            "https://github.com/architect9331/MaaPetit/releases/download/v2.8.0/MaaPetit-v2.8.0.zip",
            &staged_zip.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Official),
            true,
            Some("MaaPetit"),
        )
        .expect("verified archive registration must succeed");
    assert_eq!(recorded.kind, UpdateArtifactKind::UpdateArchive);
    assert_eq!(recorded.trusted_source, TrustedSourceKind::OfficialGitHub);
    assert_eq!(
        recorded.integrity_source,
        Some(RecordedIntegritySource::Official)
    );
    assert!(reg.verify_pending(&data_dir, &recorded.path, Some("MaaPetit")));

    let extract_dir = PathBuf::from(&recorded.path)
        .parent()
        .unwrap()
        .join("update_extract");
    // Before extract_zip records active_extract_dir, applying from extract_dir must fail!
    assert!(reg
        .verify_extract_dir(&data_dir, &extract_dir.to_string_lossy())
        .is_err());

    let (verified_zip, verified_dest) = reg
        .verify_archive_and_dest(
            &data_dir,
            &recorded.path,
            &extract_dir.to_string_lossy(),
            Some("MaaPetit"),
        )
        .expect("verified archive must pass extraction check");
    assert!(!verified_zip.to_string_lossy().starts_with(r"\\?\"));
    assert!(!verified_dest.to_string_lossy().starts_with(r"\\?\"));
    reg.record_extract_dir(verified_dest.clone());
    assert_eq!(
        reg.verify_extract_dir(&data_dir, &verified_dest.to_string_lossy())
            .unwrap(),
        verified_dest
    );

    // Simulating restart: fresh registry reloads `<data_dir>/security/update_sessions.json` and verifies SHA-256.
    let mut fresh_reg = UpdateSessionRegistry::default();
    assert!(fresh_reg.verify_pending(&data_dir, &recorded.path, Some("MaaPetit")));

    // Tampering with bytes on disk MUST immediately fail SHA-256 re-verification!
    std::fs::write(&staged_zip, b"PK\x03\x04TAMPERED").unwrap();
    assert!(!fresh_reg.verify_pending(&data_dir, &recorded.path, Some("MaaPetit")));
    assert!(fresh_reg
        .verify_archive_and_dest(
            &data_dir,
            &recorded.path,
            &extract_dir.to_string_lossy(),
            Some("MaaPetit")
        )
        .is_err());

    // 3. VC++ installer requires official Microsoft source URL + matching filename + intact SHA-256.
    assert!(is_official_vcredist_url(
        "https://aka.ms/vc14/vc_redist.x64.exe",
        "vc_redist.x64.exe"
    ));
    assert!(is_official_vcredist_url(
        "https://download.visualstudio.microsoft.com/download/pr/abc/vc_redist.x64.exe",
        "vc_redist.x64.exe"
    ));
    assert!(!is_official_vcredist_url(
        "https://evil.example/vc14/vc_redist.x64.exe",
        "vc_redist.x64.exe"
    ));
    assert!(!is_official_vcredist_url(
        "https://aka.ms/vc14/vc_redist.x86.exe",
        "vc_redist.x64.exe"
    ));

    let vc_path = staging_dir_for(&data_dir).join("vc_redist.x64.exe");
    std::fs::write(&vc_path, b"MZ-evil-source").unwrap();
    assert!(
        reg.register_download(
            &data_dir,
            "https://evil.example/vc_redist.x64.exe",
            &vc_path.to_string_lossy(),
            None,
            true,
            Some("MaaPetit"),
        )
        .is_err(),
        "non-Microsoft VC++ URL must be rejected even with matching filename"
    );

    std::fs::write(&vc_path, b"MZ-official-vc").unwrap();
    let vc_rec = reg
        .register_download(
            &data_dir,
            "https://aka.ms/vc14/vc_redist.x64.exe",
            &vc_path.to_string_lossy(),
            None,
            true,
            Some("MaaPetit"),
        )
        .expect("official Microsoft VC++ download must register");
    assert_eq!(vc_rec.kind, UpdateArtifactKind::VcRedistInstaller);
    let vc_verified = reg
        .verify_vcredist(&data_dir, &vc_rec.path)
        .expect("intact VC++ session must verify");
    assert!(!vc_verified.to_string_lossy().starts_with(r"\\?\"));

    // VC++ sessions are ephemeral and NOT persisted across restarts.
    let mut restarted = UpdateSessionRegistry::default();
    assert!(restarted.verify_vcredist(&data_dir, &vc_rec.path).is_err());

    // Tampering with VC++ bytes fails SHA-256 verification before launch!
    std::fs::write(&vc_path, b"MZ-tampered-vc").unwrap();
    assert!(reg.verify_vcredist(&data_dir, &vc_rec.path).is_err());

    // 4. Verified UpdateInstaller survives restart, fails if tampered.
    let inst_name = if cfg!(windows) {
        "MaaPetit-v2.8.0-setup.exe"
    } else if cfg!(target_os = "macos") {
        "MaaPetit-v2.8.0.dmg"
    } else {
        "MaaPetit-v2.8.0.AppImage"
    };
    let inst_path = staging_dir_for(&data_dir).join(inst_name);
    std::fs::write(&inst_path, b"installer-payload").unwrap();
    let inst_rec = reg
        .register_download(
            &data_dir,
            "https://github.com/architect9331/MaaPetit/releases/download/v2.8.0/MaaPetit-v2.8.0-setup.exe",
            &inst_path.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Official),
            true,
            Some("MaaPetit"),
        )
        .expect("verified installer must register");
    assert_eq!(inst_rec.kind, UpdateArtifactKind::UpdateInstaller);
    let mut restarted_after_installer = UpdateSessionRegistry::default();
    let inst_verified = restarted_after_installer
        .verify_installer(&data_dir, &inst_rec.path, Some("MaaPetit"))
        .expect("persisted installer must verify after restart");
    assert!(!inst_verified.to_string_lossy().starts_with(r"\\?\"));
    std::fs::write(&inst_path, b"installer-TAMPERED").unwrap();
    assert!(restarted_after_installer
        .verify_installer(&data_dir, &inst_rec.path, Some("MaaPetit"))
        .is_err());

    // 5. Strict trusted-source enforcement pre-flight AND at registration/verification:
    //    arbitrary public HTTPS `.exe`/`.zip` URLs MUST be rejected!
    for attacker_url in [
        "https://attacker.example/evil.exe",
        "https://attacker.example/MaaPetit-v9.9.9-win-x86_64.zip",
        "https://github.com/other-owner/other-repo/releases/download/v1.0.0/MaaPetit-v1.0.0.exe",
        "https://attacker.example/vc_redist.x64.exe",
    ] {
        assert!(
            prepare_verified_download_request_in(
                attacker_url,
                &cache_dir.join("evil.exe").to_string_lossy(),
                None,
                &data_dir,
                |_| None,
            )
            .is_err(),
            "arbitrary HTTPS download URL must be rejected pre-flight: {attacker_url}"
        );
        let rogue_staged = staging_dir_for(&data_dir).join("attacker.zip");
        std::fs::write(&rogue_staged, b"PK-evil").unwrap();
        assert!(
            reg.register_download_with(
                &data_dir,
                attacker_url,
                &rogue_staged.to_string_lossy(),
                Some(maapetit_update::IntegritySource::Official),
                true,
                Some("MaaPetit"),
                |_| None,
            )
            .is_err(),
            "arbitrary HTTPS URL must be rejected at registration: {attacker_url}"
        );
        assert!(
            !rogue_staged.exists(),
            "rejected staged artifact should be cleaned up"
        );
    }

    // Official GitHub asset succeeds pre-flight and ignores untrusted client-supplied sha256.
    let gh_url =
        "https://github.com/architect9331/MaaPetit/releases/download/v2.8.0/MaaPetit-v2.8.0-win-x86_64.zip";
    let gh_req = prepare_verified_download_request_in(
        gh_url,
        &cache_dir.join("MaaPetit-v2.8.0-win-x86_64.zip").to_string_lossy(),
        Some("f".repeat(64)),
        &data_dir,
        |_| None,
    )
    .expect("official GitHub release asset must pass pre-flight");
    assert_eq!(gh_req.trusted_source, TrustedSourceKind::OfficialGitHub);
    assert_eq!(gh_req.expected_sha256, None);

    // Host-recorded MirrorChyan URL succeeds pre-flight, binds host SHA-256 (rejects client conflict),
    // and enforces exact SHA-256 at registration!
    let mc_url = "https://cdn.mirrorchyan.com/pkg/MaaPetit-v2.8.0-patch.zip";
    let mc_staged = staging_dir_for(&data_dir).join("MaaPetit-v2.8.0-patch.zip");
    std::fs::write(&mc_staged, b"PK\x03\x04mirrorchyan-payload").unwrap();
    let (mc_sha256, _) = maapetit_update::sha256_file_hex(&mc_staged).unwrap();
    let lookup_mc = |u: &str| {
        if u == mc_url {
            Some(Some(mc_sha256.clone()))
        } else {
            None
        }
    };
    let mc_req = prepare_verified_download_request_in(
        mc_url,
        &cache_dir.join("update_package").to_string_lossy(),
        None,
        &data_dir,
        lookup_mc,
    )
    .expect("host-recorded MirrorChyan URL must pass pre-flight");
    assert_eq!(mc_req.trusted_source, TrustedSourceKind::MirrorChyan);
    assert_eq!(mc_req.expected_sha256.as_deref(), Some(mc_sha256.as_str()));

    // Conflicting client-supplied sha256 against host-recorded MirrorChyan digest must be rejected!
    assert!(prepare_verified_download_request_in(
        mc_url,
        &cache_dir.join("update_package").to_string_lossy(),
        Some("0".repeat(64)),
        &data_dir,
        lookup_mc,
    )
    .is_err());

    // Valid MirrorChyan payload registers & verifies; mismatched MirrorChyan payload fails registration!
    let mc_rec = reg
        .register_download_with(
            &data_dir,
            mc_url,
            &mc_staged.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Supplied),
            true,
            Some("MaaPetit"),
            lookup_mc,
        )
        .expect("matching MirrorChyan artifact must register");
    assert_eq!(mc_rec.trusted_source, TrustedSourceKind::MirrorChyan);
    assert_eq!(mc_rec.mirrorchyan_rid.as_deref(), Some("MaaPetit"));
    assert!(reg.verify_pending(&data_dir, &mc_rec.path, Some("MaaPetit")));
    assert!(
        !reg.verify_pending(&data_dir, &mc_rec.path, Some("OtherProject")),
        "MirrorChyan session bound to MaaPetit must be rejected under a different mirrorchyan_rid"
    );
    // Missing or blank host_mirrorchyan_rid MUST reject MirrorChyan artifacts across all verifiers!
    for missing_rid in [None, Some(""), Some("   ")] {
        assert!(
            !reg.verify_pending(&data_dir, &mc_rec.path, missing_rid),
            "verify_pending must reject MirrorChyan artifact when host_mirrorchyan_rid is {missing_rid:?}"
        );
        assert!(
            reg.verify_archive_and_dest(
                &data_dir,
                &mc_rec.path,
                &staging_dir_for(&data_dir)
                    .join("mc_extract")
                    .to_string_lossy(),
                missing_rid
            )
            .is_err(),
            "verify_archive_and_dest must reject MirrorChyan artifact when host_mirrorchyan_rid is {missing_rid:?}"
        );
    }
    let mc_inst_name = if cfg!(windows) {
        "MaaPetit-mc-setup.exe"
    } else if cfg!(target_os = "macos") {
        "MaaPetit-mc.dmg"
    } else {
        "MaaPetit-mc.AppImage"
    };
    let mc_inst_url = format!("https://cdn.mirrorchyan.com/pkg/{mc_inst_name}");
    let mc_inst_staged = staging_dir_for(&data_dir).join(mc_inst_name);
    std::fs::write(&mc_inst_staged, b"mirrorchyan-installer").unwrap();
    let (mc_inst_sha, _) = maapetit_update::sha256_file_hex(&mc_inst_staged).unwrap();
    let mc_inst_rec = reg
        .register_download_with(
            &data_dir,
            &mc_inst_url,
            &mc_inst_staged.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Supplied),
            true,
            Some("MaaPetit"),
            |u| (u == mc_inst_url).then(|| Some(mc_inst_sha.clone())),
        )
        .expect("matching MirrorChyan installer must register");
    assert!(reg
        .verify_installer(&data_dir, &mc_inst_rec.path, Some("MaaPetit"))
        .is_ok());
    for missing_rid in [None, Some(""), Some("   ")] {
        assert!(
            reg.verify_installer(&data_dir, &mc_inst_rec.path, missing_rid)
                .is_err(),
            "verify_installer must reject MirrorChyan artifact when host_mirrorchyan_rid is {missing_rid:?}"
        );
    }

    let bad_mc_staged = staging_dir_for(&data_dir).join("MaaPetit-bad-mc.zip");
    std::fs::write(&bad_mc_staged, b"wrong-bytes").unwrap();
    assert!(reg
        .register_download_with(
            &data_dir,
            mc_url,
            &bad_mc_staged.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Supplied),
            true,
            Some("MaaPetit"),
            lookup_mc,
        )
        .is_err());
    assert!(!bad_mc_staged.exists());
}

#[test]
fn path_validation_round_trips_without_windows_verbatim_prefix() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let staging = staging_dir_for(&data_dir);
    std::fs::create_dir_all(&staging).unwrap();

    let validated_exe = validate_exe_target_dir_in(&data_dir.to_string_lossy(), &data_dir).unwrap();
    assert!(!validated_exe.to_string_lossy().starts_with(r"\\?\"));
    assert_eq!(
        validate_exe_target_dir_in(&validated_exe.to_string_lossy(), &data_dir).unwrap(),
        validated_exe
    );

    let validated_open = validate_open_directory(&staging.to_string_lossy()).unwrap();
    assert!(!validated_open.to_string_lossy().starts_with(r"\\?\"));
    assert_eq!(
        validate_open_directory(&validated_open.to_string_lossy()).unwrap(),
        validated_open
    );

    // Picker default path falls back to deepest existing ancestor without granting scope.
    let missing_child = staging.join("does_not_exist").join("leaf");
    assert_eq!(
        resolve_picker_default_dir(&missing_child.to_string_lossy()),
        Some(validated_open)
    );

    for bad_dir in [
        r"\\evil-host\share\folder",
        r"\\?\UNC\evil-host\share\folder",
        r"\\.\PhysicalDrive0",
        "//evil-host/share/folder",
        "relative/dir",
    ] {
        assert!(
            validate_open_directory(bad_dir).is_err(),
            "open_directory must reject {bad_dir}"
        );
    }
}

#[test]
fn legacy_background_file_rejects_bad_extensions_webview_dirs_and_symlinks() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let wv = data_dir.join("cache").join("webview_data");
    std::fs::create_dir_all(&wv).unwrap();
    let forbidden = vec![wv.clone(), data_dir.join(HOST_SECURITY_DIR)];

    let good_png = temp.path().join("wallpaper.png");
    std::fs::write(&good_png, b"\x89PNG").unwrap();
    let cfg_good = serde_json::json!({
        "settings": { "backgroundImage": good_png.to_string_lossy() }
    });
    let resolved_bg =
        resolve_legacy_background_file(&cfg_good, &forbidden).expect("valid png allowed");
    assert!(!resolved_bg.to_string_lossy().starts_with(r"\\?\"));

    let secret_txt = temp.path().join("id_rsa");
    std::fs::write(&secret_txt, b"PRIVATE KEY").unwrap();
    let cfg_txt = serde_json::json!({
        "settings": { "backgroundImage": secret_txt.to_string_lossy() }
    });
    assert!(resolve_legacy_background_file(&cfg_txt, &forbidden).is_none());

    let wv_png = wv.join("stolen.png");
    std::fs::write(&wv_png, b"\x89PNG").unwrap();
    let cfg_wv = serde_json::json!({
        "settings": { "backgroundImage": wv_png.to_string_lossy() }
    });
    assert!(resolve_legacy_background_file(&cfg_wv, &forbidden).is_none());

    let link_png = temp.path().join("evil.png");
    #[cfg(unix)]
    let symlink_created = std::os::unix::fs::symlink(&secret_txt, &link_png).is_ok();
    #[cfg(windows)]
    let symlink_created = std::os::windows::fs::symlink_file(&secret_txt, &link_png).is_ok();
    if symlink_created {
        let cfg_link = serde_json::json!({
            "settings": { "backgroundImage": link_png.to_string_lossy() }
        });
        assert!(
            resolve_legacy_background_file(&cfg_link, &forbidden).is_none(),
            "symlink background image must be rejected"
        );
        let staging = staging_dir_for(&data_dir);
        std::fs::create_dir_all(&staging).unwrap();
        let staged_link = staging.join("link.zip");
        #[cfg(unix)]
        let staged_link_ok = std::os::unix::fs::symlink(&secret_txt, &staged_link).is_ok();
        #[cfg(windows)]
        let staged_link_ok = std::os::windows::fs::symlink_file(&secret_txt, &staged_link).is_ok();
        if staged_link_ok {
            assert!(
                validate_staging_path_in(&staged_link.to_string_lossy(), &data_dir, false, true)
                    .is_err(),
                "symlink file must be rejected by validate_staging_path_in before canonicalize"
            );
        }
    }
}

#[test]
fn upgrade_restart_detects_unauthorized_legacy_dir_without_auto_granting() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let legacy_export = home_dir.join("LegacyCustomExport");
    let game_dir = temp.path().join("Games").join("PetitPlanet Game");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&pic_dir).unwrap();
    std::fs::create_dir_all(&legacy_export).unwrap();
    std::fs::create_dir_all(&game_dir).unwrap();

    // Fresh startup after upgrade: no `<data_dir>/security/authorized_dirs.json` yet.
    let scope1 = MockFsScope::default();
    configure_scope_on(
        &scope1,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );

    // 1. Legacy custom export dir is detected as unauthorized (NOT auto-granted).
    let before = check_directory_authorization_on_scope(
        &scope1,
        &data_dir,
        &legacy_export.to_string_lossy(),
        Some("read_write"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(!before.authorized);
    assert!(before.exists);
    assert_eq!(before.reason.as_deref(), Some("reauthorization_required"));
    assert!(!scope1.path_is_allowed(&legacy_export));

    // Standard game dir is authorized in `game_read` mode via static capability,
    // NOT in `read_write` mode.
    let game_read = check_directory_authorization_on_scope(
        &scope1,
        &data_dir,
        &game_dir.to_string_lossy(),
        Some("game_read"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(game_read.authorized);
    let game_rw = check_directory_authorization_on_scope(
        &scope1,
        &data_dir,
        &game_dir.to_string_lossy(),
        Some("read_write"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(!game_rw.authorized);

    // 2. User re-authorizes via native OS folder picker (pre-positioned at legacy path).
    authorize_slot_on_scope(
        &scope1,
        &data_dir,
        Some("album:export"),
        &legacy_export,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    let after = check_directory_authorization_on_scope(
        &scope1,
        &data_dir,
        &legacy_export.to_string_lossy(),
        Some("read_write"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(after.authorized);
    assert!(after.reason.is_none());

    // 3. Simulated app restart: fresh MockFsScope loads `<data_dir>/security/authorized_dirs.json`.
    let scope2 = MockFsScope::default();
    configure_scope_on(
        &scope2,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );
    let after_restart = check_directory_authorization_on_scope(
        &scope2,
        &data_dir,
        &legacy_export.to_string_lossy(),
        Some("read_write"),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(
        after_restart.authorized,
        "re-authorized export dir must remain authorized across restart"
    );
}

#[test]
fn narrowing_parent_directory_revokes_siblings_on_real_tauri_fs_scope() {
    use tauri_plugin_fs::FsExt;

    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let parent = home_dir.join("ParentAlbum");
    let child = parent.join("Child");
    let child_photo = child.join("ok.png");
    let sibling = parent.join("Sibling");
    let sibling_secret = sibling.join("secret.txt");
    let other_active = parent.join("OtherActive");
    let other_active_photo = other_active.join("keep.png");
    let deep_target = parent.join("Deep").join("Target");
    let deep_sibling = parent.join("Deep").join("DeepSibling");
    let deep_sibling_secret = deep_sibling.join("hidden.txt");
    let top_secret = parent.join("top_secret.txt");

    for dir in [
        &data_dir,
        &pic_dir,
        &child,
        &sibling,
        &other_active,
        &deep_target,
        &deep_sibling,
    ] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(&child_photo, b"ok").unwrap();
    std::fs::write(&sibling_secret, b"secret").unwrap();
    std::fs::write(&other_active_photo, b"keep").unwrap();
    std::fs::write(&deep_sibling_secret, b"hidden").unwrap();
    std::fs::write(&top_secret, b"top").unwrap();

    let app = tauri::test::mock_builder()
        .plugin(tauri_plugin_fs::init())
        .build(tauri::tauri_build_context!())
        .unwrap();
    let scope = app.fs_scope();
    configure_scope_on(
        &scope,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );

    // Grant slot 1 on parent, slot 2 on parent/OtherActive.
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &parent,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:other"),
        &other_active,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(scope.path_is_allowed(&sibling_secret));
    assert!(scope.path_is_allowed(&top_secret));

    // Narrow slot 1 from `/parent` -> `/parent/Child`.
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &child,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();

    // Active narrowed child & independent active slot remain accessible!
    assert!(scope.path_is_allowed(&child));
    assert!(scope.path_is_allowed(&child_photo));
    assert!(scope.path_is_allowed(&other_active));
    assert!(scope.path_is_allowed(&other_active_photo));

    // Narrowed parent itself, sibling dirs/files, and top-level files are immediately DENIED!
    assert!(!scope.path_is_allowed(&parent));
    assert!(!scope.path_is_allowed(&sibling));
    assert!(!scope.path_is_allowed(&sibling_secret));
    assert!(!scope.path_is_allowed(&top_secret));
    assert!(!scope.path_is_allowed(&deep_sibling));
    assert!(!scope.path_is_allowed(&deep_sibling_secret));

    // Read-only authorization check also rejects parent, existing siblings, AND future non-existent siblings.
    let future_sibling = parent.join("FutureSibling");
    for denied in [&parent, &sibling, &future_sibling] {
        let status = check_directory_authorization_on_scope(
            &scope,
            &data_dir,
            &denied.to_string_lossy(),
            Some("read_write"),
            Some(&home_dir),
            Some(&pic_dir),
            None,
        )
        .unwrap();
        assert!(
            !status.authorized,
            "narrowed ancestor/sibling must not report authorized: {}",
            denied.display()
        );
    }
    for allowed in [&child, &other_active] {
        let status = check_directory_authorization_on_scope(
            &scope,
            &data_dir,
            &allowed.to_string_lossy(),
            Some("read_write"),
            Some(&home_dir),
            Some(&pic_dir),
            None,
        )
        .unwrap();
        assert!(
            status.authorized,
            "active slot must remain authorized: {}",
            allowed.display()
        );
    }

    // Multi-level narrowing test on a fresh parent: `/parent2` -> `/parent2/Deep/Target`.
    let parent2 = home_dir.join("Parent2");
    let p2_deep = parent2.join("Deep");
    let p2_target = p2_deep.join("Target");
    let p2_deep_sib = p2_deep.join("DeepSib");
    std::fs::create_dir_all(&p2_target).unwrap();
    std::fs::create_dir_all(&p2_deep_sib).unwrap();
    std::fs::write(p2_target.join("ok.png"), b"ok").unwrap();
    std::fs::write(p2_deep_sib.join("no.png"), b"no").unwrap();

    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:deep"),
        &parent2,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:deep"),
        &p2_target,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(scope.path_is_allowed(&p2_target.join("ok.png")));
    assert!(!scope.path_is_allowed(&parent2));
    assert!(!scope.path_is_allowed(&p2_deep));
    assert!(!scope.path_is_allowed(&p2_deep_sib));
    assert!(!scope.path_is_allowed(&p2_deep_sib.join("no.png")));

    // Symlink/junction escape & external-dir poisoning regression test:
    // (a) upward link inside narrowed parent pointing to ancestor above parent
    // (b) sibling link inside narrowed parent pointing to an external directory
    let parent3 = home_dir.join("ParentWithLinks");
    let p3_child = parent3.join("Child");
    let p3_sibling = parent3.join("RealSibling");
    let external_docs = home_dir.join("ExternalDocuments");
    let unrelated_under_home = home_dir.join("UnrelatedHomeDir");
    for dir in [&p3_child, &p3_sibling, &external_docs, &unrelated_under_home] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(p3_child.join("ok.png"), b"ok").unwrap();
    std::fs::write(p3_sibling.join("secret.txt"), b"secret").unwrap();
    std::fs::write(external_docs.join("important.txt"), b"keep").unwrap();

    let create_dir_link = |target: &Path, link: &Path| -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(target, link).is_ok() {
                return true;
            }
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .status()
                .is_ok_and(|s| s.success())
        }
    };

    let upward_link = parent3.join("EscapeToHome");
    let outside_link = parent3.join("LinkToExternalDocs");
    let created_up = create_dir_link(&home_dir, &upward_link);
    let created_out = create_dir_link(&external_docs, &outside_link);

    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:links"),
        &parent3,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:links"),
        &p3_child,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();

    assert!(scope.path_is_allowed(&p3_child.join("ok.png")));
    assert!(!scope.path_is_allowed(&parent3));
    assert!(!scope.path_is_allowed(&p3_sibling));
    assert!(!scope.path_is_allowed(&p3_sibling.join("secret.txt")));
    if created_up {
        assert!(
            !scope.path_is_forbidden(&unrelated_under_home),
            "upward symlink/junction must never cause BFS to escape above narrowed parent"
        );
    }
    if created_out {
        assert!(
            !scope.path_is_forbidden(&external_docs),
            "sibling symlink/junction to external directory must never poison external directory"
        );
        // External directory can still be legitimately authorized in a separate slot!
        authorize_slot_on_scope(
            &scope,
            &data_dir,
            Some("album:ext_docs"),
            &external_docs,
            Some(&home_dir),
            Some(&pic_dir),
            None,
        )
        .expect("unpoisoned external directory must remain authorizable");
        assert!(scope.path_is_allowed(&external_docs.join("important.txt")));
    }
}

#[test]
fn revoke_slot_rolls_back_on_persistence_and_runtime_forbid_failures() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let active_dir = home_dir.join("RevokeTarget");
    for dir in [&data_dir, &pic_dir, &active_dir] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let scope = MockFsScope::default();
    configure_scope_on(
        &scope,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );
    let saved = authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &active_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();

    // 1. Disk persistence failure during revocation leaves runtime fs_scope untouched and store intact.
    let err = revoke_on_scope_with_writer(
        &scope,
        &data_dir,
        Some("album:export"),
        None,
        Some(&home_dir),
        Some(&pic_dir),
        None,
        |_, _| Err("simulated revoke write error".into()),
    )
    .unwrap_err();
    assert!(err.contains("simulated revoke write error"), "{err}");
    assert!(
        scope.path_is_allowed(&saved),
        "failed revocation write must leave runtime fs_scope untouched"
    );
    assert_eq!(
        load_authorized_dirs(&data_dir, Some(&home_dir), &[]),
        vec![saved.clone()]
    );

    // 2. Runtime forbid failure after disk write MUST restore previous_slots in authorized_dirs.json!
    let failing_forbid_scope = MockFsScope {
        fail_forbid: true,
        ..Default::default()
    };
    assert!(revoke_on_scope(
        &failing_forbid_scope,
        &data_dir,
        Some("album:export"),
        None,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .is_err());
    assert_eq!(
        load_authorized_dirs(&data_dir, Some(&home_dir), &[]),
        vec![saved],
        "failed runtime forbid must restore previous_slots to authorized_dirs.json"
    );
}

#[test]
fn authorize_slot_rolls_back_on_persistence_and_runtime_failures() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let home_dir = temp.path().join("home");
    let pic_dir = home_dir.join("Pictures");
    let existing_dir = home_dir.join("ExistingAlbum");
    let candidate_dir = home_dir.join("CandidateAlbum");
    let candidate_dir2 = home_dir.join("CandidateAlbum2");
    for dir in [&data_dir, &pic_dir, &existing_dir, &candidate_dir, &candidate_dir2] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let scope = MockFsScope::default();
    configure_scope_on(
        &scope,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );
    let saved_existing = authorize_slot_on_scope(
        &scope,
        &data_dir,
        Some("album:export"),
        &existing_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();

    // 1. Persistence failure MUST NOT grant runtime access and MUST preserve previous slot.
    let err = authorize_slot_on_scope_with_writer(
        &scope,
        &data_dir,
        Some("album:export"),
        &candidate_dir,
        Some(&home_dir),
        Some(&pic_dir),
        None,
        |_, _| Err("simulated disk full".into()),
    )
    .unwrap_err();
    assert!(err.contains("simulated disk full"), "{err}");
    assert!(
        !scope.path_is_allowed(&candidate_dir),
        "failed disk persistence must never leave a live runtime grant"
    );
    assert!(
        scope.path_is_allowed(&saved_existing),
        "previous authorized slot must remain accessible after failed replacement"
    );
    assert_eq!(
        load_authorized_dirs(&data_dir, Some(&home_dir), &[]),
        vec![saved_existing.clone()]
    );

    // 2. Runtime scope failure after persistence (e.g., apply_forbidden_host_scopes failing)
    //    MUST roll back BOTH persisted store AND any partial runtime grant.
    let fail_forbid_scope = MockFsScope {
        fail_forbid: true,
        ..Default::default()
    };
    assert!(authorize_slot_on_scope(
        &fail_forbid_scope,
        &data_dir,
        Some("album:new"),
        &candidate_dir2,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .is_err());
    assert_eq!(
        load_authorized_dirs(&data_dir, Some(&home_dir), &[]),
        vec![saved_existing]
    );
}

#[test]
fn update_session_propagates_true_integrity_source_and_blocks_mirror_impersonation() {
    let temp = tempfile::tempdir().unwrap();
    let data_dir = temp.path().join("app");
    let staging = staging_dir_for(&data_dir);
    std::fs::create_dir_all(&staging).unwrap();

    let gh_url =
        "https://github.com/architect9331/MaaPetit/releases/download/v2.9.0/MaaPetit-v2.9.0-win-x86_64.zip";
    let zip_path = staging.join("MaaPetit-v2.9.0-win-x86_64.zip");
    std::fs::write(&zip_path, b"PK\x03\x04mirror-verified-archive").unwrap();

    let mut reg = UpdateSessionRegistry::default();

    // 1. GitHub release asset downloaded via mirror with IntegritySource::Mirror MUST be recorded
    //    as `GitHubMirrorVerified`, NEVER `OfficialGitHub`!
    let mirror_rec = reg
        .register_download_with(
            &data_dir,
            gh_url,
            &zip_path.to_string_lossy(),
            Some(maapetit_update::IntegritySource::Mirror),
            false,
            Some("MaaPetit"),
            |_| None,
        )
        .expect("mirror-verified archive should register with mirror trust level");
    assert_eq!(
        mirror_rec.trusted_source,
        TrustedSourceKind::GitHubMirrorVerified
    );
    assert_eq!(
        mirror_rec.integrity_source,
        Some(RecordedIntegritySource::Mirror)
    );

    // 2. If host later learns an Official GitHub digest that conflicts with the mirror artifact,
    //    verification MUST immediately reject it!
    let conflict = reg.verify_artifact_with_hooks(
        &data_dir,
        &mirror_rec.path,
        &[UpdateArtifactKind::UpdateArchive],
        Some("MaaPetit"),
        |_| None,
        |_| {
            Some(maapetit_update::AssetIntegrity {
                size: mirror_rec.size,
                sha256: "f".repeat(64),
                source: maapetit_update::IntegritySource::Official,
            })
        },
    );
    assert!(
        conflict.is_err(),
        "mirror-verified artifact conflicting with official GitHub digest must be rejected"
    );

    // 3. An unverified mirror download (no integrity source and not from original GitHub TLS)
    //    MUST be rejected and deleted immediately!
    let unverified_zip = staging.join("MaaPetit-v2.9.0-unverified.zip");
    std::fs::write(&unverified_zip, b"PK\x03\x04unverified").unwrap();
    assert!(reg
        .register_download_with(
            &data_dir,
            gh_url,
            &unverified_zip.to_string_lossy(),
            None,
            false,
            Some("MaaPetit"),
            |_| None,
        )
        .is_err());
    assert!(!unverified_zip.exists());

    // 4. Persisted session claiming `OfficialGitHub` with `integrity_source: Mirror` (or None)
    //    MUST be rejected on reload!
    let sessions_file = data_dir.join(HOST_SECURITY_DIR).join("update_sessions.json");
    let spoofed = serde_json::json!({
        "version": 1,
        "artifacts": [{
            "path": mirror_rec.path,
            "sha256": mirror_rec.sha256,
            "size": mirror_rec.size,
            "source_url": gh_url,
            "kind": "update_archive",
            "trusted_source": "official_git_hub",
            "integrity_source": "mirror"
        }]
    });
    std::fs::write(&sessions_file, serde_json::to_vec(&spoofed).unwrap()).unwrap();
    let mut reloaded = UpdateSessionRegistry::default();
    assert!(
        !reloaded.verify_pending(&data_dir, &mirror_rec.path, Some("MaaPetit")),
        "spoofed OfficialGitHub session with mirror integrity_source must be rejected"
    );
}

#[test]
fn every_tauri_command_has_an_explicit_window_source_guard() {
    fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                collect_rs_files(&path, out);
            } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
                out.push(path);
            }
        }
    }

    let mut files = Vec::new();
    collect_rs_files(&manifest_dir().join("src"), &mut files);
    let mut checked_commands = 0usize;
    let mut unguarded = Vec::new();

    for file in files {
        let content = std::fs::read_to_string(&file).unwrap();
        let lines: Vec<&str> = content.lines().collect();
        for (idx, line) in lines.iter().enumerate() {
            if !line.trim_start().starts_with("#[tauri::command") {
                continue;
            }
            checked_commands += 1;
            let end = (idx + 35).min(lines.len());
            let snippet = lines[idx..end].join("\n");
            let has_guard = [
                "require_main_window",
                "require_window_label",
                "require_main_aggregator",
                "require_main_commit",
                "require_main(",
                "require_page_of_ours",
                "require_weixin_access",
                "check_weixin(",
                "check_direct_notification_ipc",
                "window.label()",
                "caller.label()",
                "startup.claim(",
                "startup.take_claimed(",
            ]
            .iter()
            .any(|needle| snippet.contains(needle));
            if !has_guard {
                unguarded.push(format!(
                    "{}:{} -> {}",
                    file.display(),
                    idx + 1,
                    lines.get(idx + 1).copied().unwrap_or("")
                ));
            }
        }
    }

    assert!(
        checked_commands >= 80,
        "expected to audit all desktop commands, only found {checked_commands}"
    );
    assert!(
        unguarded.is_empty(),
        "found #[tauri::command] without window-source guard:\n{}",
        unguarded.join("\n")
    );
}

#[test]
fn tauri_conf_enforces_hardened_csp_and_disables_global_tauri() {
    let conf = read_json_file("tauri.conf.json");
    assert_eq!(
        conf["app"]["withGlobalTauri"],
        Value::Bool(false),
        "withGlobalTauri must be disabled in tauri.conf.json"
    );

    let csp = conf["app"]["security"]["csp"]
        .as_str()
        .expect("app.security.csp must be a non-null CSP string");
    assert!(!csp.trim().is_empty());
    assert!(
        !csp.contains("'unsafe-eval'"),
        "CSP must not allow 'unsafe-eval': {csp}"
    );

    let mut directives = std::collections::HashMap::new();
    for part in csp.split(';') {
        let trimmed = part.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut tokens = trimmed.split_whitespace();
        let name = tokens.next().expect("directive name");
        let values: Vec<&str> = tokens.collect();
        directives.insert(name, values);
    }

    assert_eq!(directives.get("default-src"), Some(&vec!["'self'"]));
    let script_src = directives.get("script-src").expect("script-src required");
    assert!(script_src.contains(&"'self'"));
    assert!(
        !script_src.contains(&"'unsafe-inline'"),
        "script-src must not allow 'unsafe-inline'"
    );
    assert!(
        !script_src.contains(&"'unsafe-eval'"),
        "script-src must not allow 'unsafe-eval'"
    );
    assert_eq!(directives.get("object-src"), Some(&vec!["'none'"]));
    assert_eq!(directives.get("frame-src"), Some(&vec!["'none'"]));
    assert_eq!(directives.get("base-uri"), Some(&vec!["'self'"]));
    assert_eq!(directives.get("form-action"), Some(&vec!["'self'"]));
    assert_eq!(directives.get("frame-ancestors"), Some(&vec!["'none'"]));
    assert_eq!(
        directives.get("style-src-attr"),
        Some(&vec!["'unsafe-inline'"]),
        "style-src-attr must remain 'unsafe-inline' so nonced HTML overlays (radiant.html) keep style attributes working"
    );

    let img_src = directives.get("img-src").expect("img-src required");
    for needed in [
        "'self'",
        "data:",
        "blob:",
        "mp-icon:",
        "http://mp-icon.localhost",
    ] {
        assert!(img_src.contains(&needed), "img-src missing {needed}");
    }
    assert!(
        !img_src.contains(&"https:") && !img_src.contains(&"http:") && !img_src.contains(&"*"),
        "img-src must not allow wildcard remote origins: {img_src:?}"
    );

    let connect_src = directives.get("connect-src").expect("connect-src required");
    for needed in [
        "'self'",
        "ipc:",
        "http://ipc.localhost",
        "http://127.0.0.1:*",
        "ws://127.0.0.1:*",
        "http://localhost:*",
        "ws://localhost:*",
    ] {
        assert!(connect_src.contains(&needed), "connect-src missing {needed}");
    }
    assert!(
        !connect_src.contains(&"https:")
            && !connect_src.contains(&"http:")
            && !connect_src.contains(&"*"),
        "connect-src must not allow wildcard remote origins: {connect_src:?}"
    );
}

#[test]
fn capabilities_default_removes_wildcards_open_path_and_blanket_http() {
    let cap = read_json_file("capabilities/default.json");
    assert_eq!(cap["windows"], serde_json::json!(["main"]));

    let perms = cap["permissions"]
        .as_array()
        .expect("permissions must be an array");

    let has_str = |name: &str| perms.iter().any(|p| p.as_str() == Some(name));
    let find_obj = |id: &str| {
        perms
            .iter()
            .find(|p| p.get("identifier").and_then(Value::as_str) == Some(id))
    };

    assert!(has_str("fs:deny-default"), "fs:deny-default must be enabled");
    assert!(
        !has_str("opener:default") && find_obj("opener:default").is_none(),
        "opener:default grants mailto:/tel:; use explicit http/https open-url instead"
    );
    assert!(
        !has_str("opener:allow-open-path") && find_obj("opener:allow-open-path").is_none(),
        "opener:allow-open-path must be removed; use validated Rust commands instead"
    );
    assert!(
        !has_str("dialog:default"),
        "dialog:default grants unused dialog commands; keep only dialog:allow-open and dialog:allow-save"
    );
    assert!(has_str("dialog:allow-open"));
    assert!(has_str("dialog:allow-save"));
    assert!(!has_str("fs:allow-appdata-read-recursive"));
    assert!(!has_str("fs:allow-appdata-write-recursive"));

    for perm in perms {
        if let Some(allow) = perm.get("allow").and_then(Value::as_array) {
            for entry in allow {
                if let Some(path) = entry.get("path").and_then(Value::as_str) {
                    assert_ne!(path, "**/*", "default.json must not grant **/*: {perm}");
                    assert_ne!(path, "**", "default.json must not grant **: {perm}");
                }
            }
        }
    }

    for bare_fs in [
        "fs:allow-write-file",
        "fs:allow-write-text-file",
        "fs:allow-mkdir",
        "fs:allow-remove",
        "fs:allow-rename",
        "fs:allow-stat",
    ] {
        assert!(has_str(bare_fs));
        assert!(find_obj(bare_fs).is_none());
    }

    let http = find_obj("http:default").expect("http:default must remain configured");
    let http_allows = http["allow"]
        .as_array()
        .expect("http:default allow array required");
    assert!(!http_allows.is_empty());
    for entry in http_allows {
        let url = entry["url"].as_str().expect("url string");
        assert!(url.starts_with("https://"));
        assert!(!url.starts_with("https://*") && !url.starts_with("https://**"));
    }
}

#[test]
fn auxiliary_and_remote_window_capabilities_stay_strictly_minimal() {
    let pearpal = read_json_file("capabilities/pearpal-login.json");
    assert_eq!(pearpal["permissions"], serde_json::json!([]));

    for file in [
        "capabilities/debug-overlay.json",
        "capabilities/fishing-overlay.json",
        "capabilities/minimap.json",
    ] {
        let cap = read_json_file(file);
        let perms = cap["permissions"].as_array().expect("permissions array");
        for perm in perms {
            let id = perm
                .as_str()
                .or_else(|| perm.get("identifier").and_then(Value::as_str))
                .unwrap_or_default();
            for forbidden_prefix in [
                "fs:",
                "opener:",
                "http:",
                "dialog:",
                "process:",
                "autostart:",
                "global-shortcut:",
            ] {
                assert!(
                    !id.starts_with(forbidden_prefix),
                    "{file} must not grant {id}"
                );
            }
        }
    }
}
