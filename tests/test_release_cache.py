from __future__ import annotations

import io
import json
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest import mock

import release

ROOT = Path(__file__).resolve().parents[1]


class ReleaseCacheTests(unittest.TestCase):
    def _make_fake_licenses(self, base: Path) -> Path:
        licenses = base / "licenses" / "dependencies"
        notice_path = licenses / "cargo" / "demo@1.0.0" / "LICENSE"
        notice_path.parent.mkdir(parents=True, exist_ok=True)
        notice_path.write_text("MIT License\n", encoding="utf-8")
        index = [
            {
                "ecosystem": "cargo",
                "package": "demo",
                "version": "1.0.0",
                "declared_license": "MIT",
                "notices": ["licenses/dependencies/cargo/demo@1.0.0/LICENSE"],
            }
        ]
        (licenses / "index.json").write_text(json.dumps(index, indent=2), encoding="utf-8")
        return licenses

    def test_save_and_validate_client_cache_round_trip(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "mxu.exe"
            exe.write_bytes(b"MZ-fake-desktop-client")
            licenses = self._make_fake_licenses(root / "stage")
            cache_dir = root / "client-cache"

            release.save_client_cache(cache_dir, exe, licenses)
            cached_exe, cached_licenses = release.validate_client_cache(cache_dir)

            self.assertEqual(cached_exe.read_bytes(), b"MZ-fake-desktop-client")
            self.assertTrue((cached_licenses / "index.json").is_file())
            self.assertTrue((cached_licenses / "cargo/demo@1.0.0/LICENSE").is_file())

    def test_validate_client_cache_rejects_version_or_hash_or_notice_mismatch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "mxu.exe"
            exe.write_bytes(b"MZ-original")
            licenses = self._make_fake_licenses(root / "stage")
            cache_dir = root / "client-cache"
            release.save_client_cache(cache_dir, exe, licenses)

            # Corrupt executable bytes
            (cache_dir / "mxu.exe").write_bytes(b"MZ-tampered")
            with self.assertRaisesRegex(ValueError, "SHA-256"):
                release.validate_client_cache(cache_dir)

            # Restore and tamper version in meta.json
            release.save_client_cache(cache_dir, exe, licenses)
            meta_path = cache_dir / "meta.json"
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            meta["client_version"] = "0.0.0-stale"
            meta_path.write_text(json.dumps(meta), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "version mismatch"):
                release.validate_client_cache(cache_dir)

            # Restore and delete a referenced notice file
            release.save_client_cache(cache_dir, exe, licenses)
            (cache_dir / "licenses/dependencies/cargo/demo@1.0.0/LICENSE").unlink()
            with self.assertRaisesRegex(ValueError, "missing license notice"):
                release.validate_client_cache(cache_dir)

    def test_collect_dependency_licenses_supports_compressed_crate_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp) / "repo"
            # Fake npm pnpm store layout
            npm_pkg = fake_root / "client/node_modules/.pnpm/demo-js@1.0.0/node_modules/demo-js"
            npm_pkg.mkdir(parents=True, exist_ok=True)
            (npm_pkg / "package.json").write_text(
                json.dumps({"name": "demo-js", "version": "1.0.0", "license": "MIT"}),
                encoding="utf-8",
            )
            (npm_pkg / "LICENSE").write_text("JS MIT\n", encoding="utf-8")

            # Fake Cargo.lock
            cargo_lock = fake_root / "client/src-tauri/Cargo.lock"
            cargo_lock.parent.mkdir(parents=True, exist_ok=True)
            cargo_lock.write_text(
                '[[package]]\nname = "demo-crate"\nversion = "2.3.4"\n'
                'source = "registry+https://github.com/rust-lang/crates.io-index"\n',
                encoding="utf-8",
            )

            # Fake CARGO_HOME with ONLY registry/cache/*.crate (no registry/src, matching rust-cache)
            cargo_home = Path(tmp) / "cargo_home"
            crate_file = cargo_home / "registry/cache/index.crates.io-123/demo-crate-2.3.4.crate"
            crate_file.parent.mkdir(parents=True, exist_ok=True)
            with tarfile.open(crate_file, "w:gz") as archive:
                for rel_name, payload in (
                    ("demo-crate-2.3.4/Cargo.toml", b'[package]\nname = "demo-crate"\nversion = "2.3.4"\nlicense = "Apache-2.0"\n'),
                    ("demo-crate-2.3.4/LICENSE-APACHE", b"Apache 2.0 License\n"),
                    ("demo-crate-2.3.4/tests/LICENSE-IGNORED", b"Should be skipped\n"),
                ):
                    info = tarfile.TarInfo(name=rel_name)
                    info.size = len(payload)
                    archive.addfile(info, io.BytesIO(payload))

            output = Path(tmp) / "stage"
            output.mkdir()
            with mock.patch.object(release, "ROOT", fake_root), mock.patch.dict(
                os.environ, {"CARGO_HOME": str(cargo_home)}
            ):
                release.collect_dependency_licenses(output)

            index = json.loads((output / "licenses/dependencies/index.json").read_text(encoding="utf-8"))
            by_key = {(item["ecosystem"], item["package"]): item for item in index}
            self.assertIn(("npm", "demo-js"), by_key)
            self.assertIn(("cargo", "demo-crate"), by_key)
            self.assertEqual(by_key[("cargo", "demo-crate")]["declared_license"], "Apache-2.0")
            self.assertEqual(
                by_key[("cargo", "demo-crate")]["notices"],
                ["licenses/dependencies/cargo/demo-crate@2.3.4/LICENSE-APACHE"],
            )
            self.assertTrue((output / "licenses/dependencies/cargo/demo-crate@2.3.4/LICENSE-APACHE").is_file())
            self.assertFalse((output / "licenses/dependencies/cargo/demo-crate@2.3.4/tests/LICENSE-IGNORED").exists())


if __name__ == "__main__":
    unittest.main()
