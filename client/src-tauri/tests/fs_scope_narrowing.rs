//! Integration tests exercising real `tauri::fs::Scope` directory narrowing and
//! revocation semantics via `tauri::test::mock_builder()`.
//!
//! Kept under `tests/` (rather than `[lib]` unit tests) so `build.rs`'s
//! `cargo:rustc-link-arg-tests=/MANIFEST:EMBED` embeds the Windows Common Controls v6
//! manifest required by `tauri::tauri_build_context!()`.

use mxu_lib::fs_scope_test_support::{authorize_slot, configure_scope, is_directory_authorized};
use std::path::Path;
use tauri_plugin_fs::FsExt;

#[test]
fn narrowing_parent_directory_revokes_siblings_on_real_tauri_fs_scope() {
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
    configure_scope(
        &scope,
        &data_dir,
        &serde_json::json!({}),
        Some(&home_dir),
        Some(&pic_dir),
        None,
    );

    // Grant slot 1 on parent, slot 2 on parent/OtherActive.
    authorize_slot(
        &scope,
        &data_dir,
        Some("album:export"),
        &parent,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot(
        &scope,
        &data_dir,
        Some("album:other"),
        &other_active,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(scope.is_allowed(&sibling_secret));
    assert!(scope.is_allowed(&top_secret));

    // Narrow slot 1 from `/parent` -> `/parent/Child`.
    authorize_slot(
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
    assert!(scope.is_allowed(&child));
    assert!(scope.is_allowed(&child_photo));
    assert!(scope.is_allowed(&other_active));
    assert!(scope.is_allowed(&other_active_photo));

    // Narrowed parent itself, sibling dirs/files, and top-level files are immediately DENIED!
    assert!(!scope.is_allowed(&parent));
    assert!(!scope.is_allowed(&sibling));
    assert!(!scope.is_allowed(&sibling_secret));
    assert!(!scope.is_allowed(&top_secret));
    assert!(!scope.is_allowed(&deep_sibling));
    assert!(!scope.is_allowed(&deep_sibling_secret));

    // Read-only authorization check also rejects parent, existing siblings, AND future non-existent siblings.
    let future_sibling = parent.join("FutureSibling");
    for denied in [&parent, &sibling, &future_sibling] {
        let authorized = is_directory_authorized(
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
            !authorized,
            "narrowed ancestor/sibling must not report authorized: {}",
            denied.display()
        );
    }
    for allowed in [&child, &other_active] {
        let authorized = is_directory_authorized(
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
            authorized,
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

    authorize_slot(
        &scope,
        &data_dir,
        Some("album:deep"),
        &parent2,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot(
        &scope,
        &data_dir,
        Some("album:deep"),
        &p2_target,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    assert!(scope.is_allowed(&p2_target.join("ok.png")));
    assert!(!scope.is_allowed(&parent2));
    assert!(!scope.is_allowed(&p2_deep));
    assert!(!scope.is_allowed(&p2_deep_sib));
    assert!(!scope.is_allowed(&p2_deep_sib.join("no.png")));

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

    authorize_slot(
        &scope,
        &data_dir,
        Some("album:links"),
        &parent3,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();
    authorize_slot(
        &scope,
        &data_dir,
        Some("album:links"),
        &p3_child,
        Some(&home_dir),
        Some(&pic_dir),
        None,
    )
    .unwrap();

    assert!(scope.is_allowed(&p3_child.join("ok.png")));
    assert!(!scope.is_allowed(&parent3));
    assert!(!scope.is_allowed(&p3_sibling));
    assert!(!scope.is_allowed(&p3_sibling.join("secret.txt")));
    if created_up {
        assert!(
            !scope.is_forbidden(&unrelated_under_home),
            "upward symlink/junction must never cause BFS to escape above narrowed parent"
        );
    }
    if created_out {
        assert!(
            !scope.is_forbidden(&external_docs),
            "sibling symlink/junction to external directory must never poison external directory"
        );
        // External directory can still be legitimately authorized in a separate slot!
        authorize_slot(
            &scope,
            &data_dir,
            Some("album:ext_docs"),
            &external_docs,
            Some(&home_dir),
            Some(&pic_dir),
            None,
        )
        .expect("unpoisoned external directory must remain authorizable");
        assert!(scope.is_allowed(&external_docs.join("important.txt")));
    }
}
