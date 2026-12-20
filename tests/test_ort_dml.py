"""DirectML 可选开关的离线单测（不依赖真实显卡/DLL）。"""

from concurrent.futures import ThreadPoolExecutor
import ctypes
import json
import os
from pathlib import Path
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from weakref import WeakKeyDictionary

from maapetit.agent import ort_ctypes


class TestDmlGating(unittest.TestCase):
    def test_dml_disabled_by_default(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": ""}):
            os.environ.pop("MAAPETIT_ORT_DML", None)
            self.assertFalse(ort_ctypes._dml_enabled())

    def test_dml_enabled_by_env(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "1"}):
            self.assertTrue(ort_ctypes._dml_enabled())

    def test_dml_explicit_disable(self):
        with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "0"}):
            self.assertFalse(ort_ctypes._dml_enabled())

    def test_ui_switch_supplies_task_setting_and_env_can_override(self):
        root = Path(__file__).resolve().parents[1]
        config = json.loads((root / "options/Runtime.json").read_text(encoding="utf-8"))
        self.assertIn("DirectMLAcceleration", config["global_option"])
        self.assertIn("DirectMLAcceleration", config["setting"][0]["option"])
        option = config["option"]["DirectMLAcceleration"]
        self.assertEqual(option["default_case"], "No")
        from maapetit.agent import task_control

        carriers = json.loads((root / "resource/pipeline/runtime_options.json").read_text(encoding="utf-8"))
        self.assertFalse(carriers["MaaPetit_DirectMLAcceleration"]["custom_action_param"]["enabled"])
        for case in option["cases"]:
            params = case["pipeline_override"]["MaaPetit_DirectMLAcceleration"]["custom_action_param"]
            context = SimpleNamespace(get_node_data=lambda _name: {"action": {"param": {"custom_action_param": params}}})
            foreground = task_control.ForegroundSession(context)
            with patch.object(task_control, "active_session", return_value=foreground), patch.dict(os.environ, {"MAAPETIT_ORT_DML": ""}):
                self.assertEqual(ort_ctypes._dml_enabled(), case["name"] == "Yes")
                with patch.dict(os.environ, {"MAAPETIT_ORT_DML": "0"}):
                    self.assertFalse(ort_ctypes._dml_enabled())

    def test_switch_does_not_reuse_model_from_other_backend(self):
        from maapetit.agent import coastal_ai

        cpu = SimpleNamespace(ready=True)
        gpu = SimpleNamespace(ready=True)
        with patch.object(coastal_ai, "_FISH_DETECTORS", {}), patch.object(
            coastal_ai, "FishDetectorAI", side_effect=(cpu, gpu),
        ) as load, patch.object(coastal_ai, "_dml_enabled", side_effect=(False, True, False)):
            self.assertIs(coastal_ai.get_fish_detector(), cpu)
            self.assertIs(coastal_ai.get_fish_detector(), gpu)
            self.assertIs(coastal_ai.get_fish_detector(), cpu)
            self.assertEqual(load.call_count, 2)

    def test_device_candidates_default_zero_first(self):
        with patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": ""}):
            os.environ.pop("MAAPETIT_DML_DEVICE", None)
            cands = ort_ctypes._dml_device_candidates()
        self.assertEqual(cands[0], 0)
        self.assertEqual(len(cands), len(set(cands)))

    def test_device_candidates_respects_env(self):
        with patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": "2"}):
            cands = ort_ctypes._dml_device_candidates()
        self.assertEqual(cands[0], 2)

    def test_device_candidates_excludes_software_fallback_when_dxgi_succeeds(self):
        with (
            patch.dict(os.environ, {"MAAPETIT_DML_DEVICE": ""}),
            patch.object(ort_ctypes, "_dxgi_hardware_adapters", return_value=[0]),
        ):
            os.environ.pop("MAAPETIT_DML_DEVICE", None)
            self.assertEqual(ort_ctypes._dml_device_candidates(), [0])

    def test_append_dml_dxgi_fatal_sets_dml_fatal(self):
        fake_rt = Mock()
        fake_rt._lib = SimpleNamespace(
            _name="",
            OrtSessionOptionsAppendExecutionProvider_DML=Mock(return_value=123),
        )
        fake_rt.check_status.side_effect = ort_ctypes.OrtCtypesError("DXGI_ERROR_DEVICE_REMOVED")
        with (
            patch.object(ort_ctypes, "_DML_FATAL", {"reason": None}),
            patch.object(ort_ctypes.os, "name", "nt"),
        ):
            ok = ort_ctypes._append_dml(fake_rt, ctypes.c_void_p(1), 0)
            self.assertFalse(ok)
            self.assertTrue(ort_ctypes._DML_FATAL["reason"])
            # Subsequent call must short-circuit without invoking the C symbol again.
            self.assertFalse(ort_ctypes._append_dml(fake_rt, ctypes.c_void_p(1), 1))
            fake_rt._lib.OrtSessionOptionsAppendExecutionProvider_DML.assert_called_once()


class TestDmlRuntimeFallback(unittest.TestCase):
    def setUp(self):
        self.rt = Mock(version="1.19.2")
        self.handles = []

        def create(_env, buf, size, _opts, out):
            self.assertEqual(ctypes.string_at(buf, size), b"model")
            self.handles.append(len(self.handles) + 1)
            out._obj.value = self.handles[-1]

        def count(_session, out):
            out._obj.value = 1

        self.rt.CreateSessionFromArray.side_effect = create
        self.rt.SessionGetInputCount.side_effect = count
        self.rt.SessionGetOutputCount.side_effect = count
        self.enterContext(patch.object(ort_ctypes, "_BACKEND_LOGGED", set()))
        self.enterContext(patch.object(ort_ctypes, "_ACTIVE_BACKENDS", WeakKeyDictionary()))
        self.enterContext(patch.object(ort_ctypes, "_DML_FATAL", {"reason": None}))
        self.enterContext(patch.object(ort_ctypes, "_dml_enabled", return_value=True))
        self.enterContext(patch.object(ort_ctypes, "_dml_device_candidates", return_value=[0]))
        self.append_dml = self.enterContext(patch.object(ort_ctypes, "_append_dml", return_value=True))
        self.enterContext(patch.object(ort_ctypes.OrtCtypesSession, "_query_io_name", return_value=b"io"))
        self.hung = ort_ctypes.OrtCtypesError("ORT status 6: DmlFusedNode_0_0 failed, 887A0006")

    def session(self, **kwargs):
        session = ort_ctypes.OrtCtypesSession(self.rt, b"model", intra_op_threads=3, **kwargs)
        self.addCleanup(session.close)
        return session

    def test_late_failure_retries_same_frame_and_stays_on_cpu(self):
        session = self.session()
        session._run_impl = Mock(side_effect=[1, self.hung, 2, 3])
        attempts = []

        def record(_model, backend, fn, *, cold):
            attempts.append((backend, cold))
            return fn()

        frame = object()
        with patch.object(ort_ctypes, "run_with_metrics", record):
            self.assertEqual(session.run(object()), 1)
            with self.assertLogs(ort_ctypes._LOG, "WARNING"):
                self.assertEqual(session.run(frame), 2)
            self.assertEqual(session.run(object()), 3)
        self.assertEqual(attempts, [("ort:dml:0", True), ("ort:dml:0", False), ("ort:cpu", True), ("ort:cpu", False)])
        for call in session._run_impl.call_args_list[1:3]:
            self.assertIs(call.args[0], frame)
        self.assertEqual(session.execution_provider, "CPUExecutionProvider")
        self.assertIsNone(session._fallback_model)
        self.append_dml.assert_called_once()
        self.assertEqual(self.rt.SetIntraOpNumThreads.call_args.args[1], 3)
        session.close()
        session.close()
        self.assertEqual([c.args[0].value for c in self.rt.ReleaseSession.call_args_list], [1, 2])

    def test_cpu_error_is_propagated_without_another_retry(self):
        session = self.session()
        failure = ort_ctypes.OrtCtypesError("CPU failed")
        session._run_impl = Mock(side_effect=[self.hung, failure])
        with self.assertRaises(ort_ctypes.OrtCtypesError) as raised:
            session.run(object(), record=False)
        self.assertIs(raised.exception, failure)
        self.assertIs(raised.exception.__context__, self.hung)
        self.assertEqual(session._run_impl.call_count, 2)

    def test_failed_cpu_rebuild_does_not_reuse_released_session(self):
        session = self.session()
        self.rt.CreateSessionFromArray.side_effect = ort_ctypes.OrtCtypesError("CPU unavailable")
        with patch.object(session, "_run_impl", side_effect=self.hung):
            with self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "CPU unavailable"):
                session.run(object(), record=False)
        self.assertTrue(session._closed)
        self.assertIsNone(session._session)
        self.assertEqual(session.backend_device, "closed")
        self.assertFalse(session.execution_provider)
        with self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "closed"):
            session.run([1], record=False)
        session.close()
        self.rt.ReleaseSession.assert_called_once()

    def test_cache_replaces_failed_rebuild_only_on_next_lookup(self):
        from maapetit.agent import coastal_ai

        failed = self.session()
        replacement = self.session()
        with (
            patch.object(coastal_ai, "_COASTAL_SEGMENTERS", {}),
            patch.object(coastal_ai, "_dml_enabled", return_value=True),
            patch.object(coastal_ai, "_load_onnx_net", side_effect=[failed, replacement]) as load,
        ):
            old = coastal_ai.get_coastal_segmenter()
            self.assertTrue(old.ready)
            with (
                patch.object(failed, "_run_impl", side_effect=self.hung),
                patch.object(failed, "_create_session", side_effect=ort_ctypes.OrtCtypesError("CPU unavailable")),
                self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "CPU unavailable"),
            ):
                failed.run([1], record=False)
            self.assertFalse(old.ready)
            self.assertEqual(old.backend, "none")
            load.assert_called_once()
            fresh = coastal_ai.get_coastal_segmenter()
            self.assertIsNot(fresh, old)
            self.assertTrue(fresh.ready)
            self.assertIs(coastal_ai.get_coastal_segmenter(), fresh)
            self.assertEqual(load.call_count, 2)

    def test_cache_preserves_successful_fallback_and_missing_model(self):
        from maapetit.agent import coastal_ai

        session = self.session()
        session._run_impl = Mock(side_effect=[self.hung, 1])
        with (
            patch.object(coastal_ai, "_FISH_DETECTORS", {}),
            patch.object(coastal_ai, "_dml_enabled", return_value=True) as enabled,
            patch.object(coastal_ai, "_load_onnx_net", side_effect=[session, None]) as load,
        ):
            original = coastal_ai.get_fish_detector()
            self.assertEqual(session.run([1], record=False), 1)
            self.assertIs(coastal_ai.get_fish_detector(), original)
            enabled.return_value = False
            self.assertIsNone(coastal_ai.get_fish_detector())
            self.assertIsNone(coastal_ai.get_fish_detector())
            self.assertEqual(load.call_count, 2)

    def test_other_segmenters_reload_closed_sessions_and_keep_settings_separate(self):
        from maapetit.agent import chop_tile_ai, chop_viewgen_ai, coastal_ai, inland_ai

        for module, cache, getter, empty in (
            (chop_tile_ai, "_chop_tile_seg_singletons", chop_tile_ai.get_chop_tile_segmenter, {}),
            (chop_viewgen_ai, "_viewgen_singletons", chop_viewgen_ai.get_chop_viewgen_segmenter, {}),
            (inland_ai, "_inland_seg_singletons", inland_ai.get_inland_segmenter,
             {key: {} for key in inland_ai.INLAND_LINE_MODEL_KEYS}),
        ):
            with (
                self.subTest(module=module.__name__),
                patch.object(module, cache, empty),
                patch.object(module, "_load_onnx_net", side_effect=lambda *a, **kw: self.session()) as load,
                patch.object(coastal_ai, "_dml_enabled", return_value=True) as enabled,
            ):
                original = getter()
                original._net.close()
                self.assertFalse(original.ready)
                replacement = getter()
                self.assertTrue(replacement.ready)
                self.assertIsNot(original, replacement)
                enabled.return_value = False
                self.assertIsNot(getter(), replacement)
                enabled.return_value = True
                self.assertIs(getter(), replacement)
                self.assertEqual(load.call_count, 3)

    def test_task_provider_ignores_idle_models_and_tracks_fallback(self):
        idle_gpu = self.session()
        gpu = self.session()
        gpu._run_impl = Mock(side_effect=[1, self.hung, 2])
        with patch.object(ort_ctypes, "_dml_enabled", return_value=False):
            cpu = self.session()
            cpu._run_impl = Mock(return_value=3)
            self.assertEqual(ort_ctypes.current_ort_provider(), "cpu")
        with ort_ctypes.ort_provider_scope():
            self.assertEqual(ort_ctypes.current_ort_provider(), "dml_requested")
            gpu.run([1], record=False)
            self.assertEqual(ort_ctypes.current_ort_provider(), "dml")
            gpu.run([2], record=False)
            self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")
            with ort_ctypes.ort_provider_scope():
                cpu.run([3], record=False)
                self.assertEqual(ort_ctypes.current_ort_provider(), "cpu")
            self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")
        self.assertTrue(idle_gpu.ready)
        self.assertEqual(ort_ctypes.current_ort_provider(), "dml")

    def test_unrelated_error_does_not_replace_dml_session(self):
        session = self.session()
        session._run_impl = Mock(side_effect=ort_ctypes.OrtCtypesError("ORT status 2: invalid dimensions"))
        with self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "invalid dimensions"):
            session.run(object(), record=False)
        self.assertEqual(session.backend_device, "dml:0")
        self.rt.ReleaseSession.assert_not_called()

    def test_warmup_failure_still_rebuilds_once(self):
        with patch.object(ort_ctypes.OrtCtypesSession, "_run_impl", side_effect=self.hung) as run:
            session = self.session(warmup_shape=(1, 3, 4, 4))
        run.assert_called_once()
        self.assertEqual(session.backend_device, "cpu")
        self.assertTrue(session._cold.consume())
        self.assertEqual(self.handles, [1, 2])
        self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")

    def test_fallback_is_local_and_summary_tracks_remaining_gpu_model(self):
        first, second = self.session(), self.session()
        first._run_impl = Mock(side_effect=[self.hung, 1])
        self.assertEqual(first.run([1], record=False), 1)
        self.assertEqual(second.backend_device, "dml:0")
        self.assertEqual(second._session.value, 2)
        self.assertEqual(ort_ctypes.current_ort_provider(), "dml")
        second.close()
        self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")
        with self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "closed"):
            second.run([2], record=False)
        self.rt.Run.assert_not_called()

    def test_native_run_releases_failed_input_before_retry_on_new_handle(self):
        session = self.session()
        events = []

        def create_input(*args):
            args[-1]._obj.value = 100 + session._session.value

        def run(handle, *_args):
            events.append(("run", handle.value))
            return 963 if handle.value == 1 else 964

        def check_status(status):
            # Only Run returns a non-null status in this fake runtime.
            if isinstance(status, int):
                ort_ctypes._OrtRuntime.check_status(self.rt, status)

        self.rt.check_status.side_effect = check_status
        self.rt.CreateTensorWithDataAsOrtValue.side_effect = create_input
        self.rt.Run.side_effect = run
        self.rt.GetErrorCode.return_value = 6
        self.rt.GetErrorMessage.side_effect = [b"DmlFusedNode_0_0 887A0006", b"CPU failed"]
        self.rt.ReleaseStatus.side_effect = lambda h: events.append(("status", h.value))
        self.rt.ReleaseValue.side_effect = lambda h: events.append(("input", h.value))
        self.rt.ReleaseSession.side_effect = lambda h: events.append(("session", h.value))
        with self.assertRaisesRegex(ort_ctypes.OrtCtypesError, "CPU failed"):
            session.run([1], record=False)
        session.close()
        self.assertEqual(events, [
            ("run", 1), ("status", 963), ("input", 101), ("session", 1),
            ("run", 2), ("status", 964), ("input", 102), ("session", 2),
        ])

    def test_device_error_markers_and_cpu_guard(self):
        for marker in ("887A0005", "0x887A0006", "887a0007", "DXGI_ERROR_DEVICE_REMOVED", "DmlFusedNode_0_0"):
            with self.subTest(marker=marker):
                self.assertTrue(ort_ctypes._is_dml_failure(ort_ctypes.OrtCtypesError(marker)))
        with patch.object(ort_ctypes, "_dml_enabled", return_value=False):
            cpu = self.session()
        cpu._run_impl = Mock(side_effect=self.hung)
        with self.assertRaises(ort_ctypes.OrtCtypesError):
            cpu.run([1], record=False)
        cpu._run_impl.assert_called_once()
        self.rt.ReleaseSession.assert_not_called()

    def test_close_during_fallback_waits_for_retry(self):
        session = self.session()
        retry_started = threading.Event()
        closing = threading.Event()

        def infer(frame):
            if session.backend_device == "dml:0":
                raise self.hung
            retry_started.set()
            self.assertTrue(closing.wait(timeout=5))
            self.assertEqual(session._session.value, 2)
            return frame

        def close():
            self.assertTrue(retry_started.wait(timeout=5))
            closing.set()
            session.close()

        session._run_impl = infer
        with ThreadPoolExecutor(max_workers=2) as pool:
            result = pool.submit(session.run, 1, record=False)
            pool.submit(close).result(timeout=10)
            self.assertEqual(result.result(), 1)
        self.assertTrue(session._closed)
        self.assertEqual([c.args[0].value for c in self.rt.ReleaseSession.call_args_list], [1, 2])

    def test_concurrent_callers_share_one_replacement(self):
        session = self.session()
        barrier = threading.Barrier(2, timeout=5)

        def infer(frame):
            if session.backend_device == "dml:0":
                raise self.hung
            return frame

        def run(frame):
            barrier.wait()
            return session.run(frame, record=False)

        session._run_impl = infer
        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertEqual(list(pool.map(run, [1, 2])), [1, 2])
        self.assertEqual(self.handles, [1, 2])
        self.rt.ReleaseSession.assert_called_once()

    def test_runtime_dxgi_fatal_sets_dml_fatal_and_skips_gpu_for_new_sessions(self):
        session = self.session()
        session._run_impl = Mock(side_effect=[self.hung, 42])
        self.assertEqual(session.run([1], record=False), 42)
        self.assertTrue(ort_ctypes._DML_FATAL["reason"])
        self.assertEqual(session.backend_device, "cpu")
        self.append_dml.assert_called_once()

        # Subsequent sessions created with DirectML enabled must go straight to CPU.
        with patch.object(ort_ctypes, "_dml_device_candidates", side_effect=AssertionError("should not probe DXGI")):
            subsequent = self.session()
        self.assertEqual(subsequent.backend_device, "cpu")
        self.assertEqual(subsequent.execution_provider, "CPUExecutionProvider")
        self.append_dml.assert_called_once()
        self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")
        with ort_ctypes.ort_provider_scope():
            self.assertEqual(ort_ctypes.current_ort_provider(), "dml_fallback_cpu")

    def test_create_session_dxgi_fatal_short_circuits_remaining_dml_devices(self):
        attempts = []

        def create(_env, _buf, _size, _opts, out):
            attempts.append(len(attempts))
            if len(attempts) == 1:
                raise ort_ctypes.OrtCtypesError("ORT status 6: DXGI_ERROR_DEVICE_REMOVED (0x887A0005)")
            self.handles.append(len(self.handles) + 1)
            out._obj.value = self.handles[-1]

        self.rt.CreateSessionFromArray.side_effect = create
        with patch.object(ort_ctypes, "_dml_device_candidates", return_value=[0, 1]):
            session = self.session()
        self.assertEqual(session.backend_device, "cpu")
        self.assertTrue(ort_ctypes._DML_FATAL["reason"])
        # Device 0 tripped _DML_FATAL so device 1 was skipped before calling _append_dml again.
        self.append_dml.assert_called_once()

    def test_warmup_dxgi_fatal_sets_dml_fatal_for_subsequent_sessions(self):
        reset_err = ort_ctypes.OrtCtypesError("ORT status 6: DXGI_ERROR_DEVICE_RESET (0x887A0007)")
        with patch.object(ort_ctypes.OrtCtypesSession, "_run_impl", side_effect=reset_err):
            session = self.session(warmup_shape=(1, 3, 4, 4))
        self.assertEqual(session.backend_device, "cpu")
        self.assertTrue(ort_ctypes._DML_FATAL["reason"])
        self.append_dml.assert_called_once()

        subsequent = self.session()
        self.assertEqual(subsequent.backend_device, "cpu")
        self.append_dml.assert_called_once()

    def test_non_fatal_dml_op_error_falls_back_locally_without_setting_dml_fatal(self):
        op_err = ort_ctypes.OrtCtypesError("ORT status 6: DmlFusedNode_0_0 unsupported attribute")
        session = self.session()
        session._run_impl = Mock(side_effect=[op_err, 7])
        self.assertEqual(session.run([1], record=False), 7)
        self.assertEqual(session.backend_device, "cpu")
        self.assertIsNone(ort_ctypes._DML_FATAL["reason"])

        second = self.session()
        self.assertEqual(second.backend_device, "dml:0")
        self.assertEqual(self.append_dml.call_count, 2)

    def test_current_ort_provider_reports_coreml_in_and_out_of_scope(self):
        self.rt.AppendExecutionProvider_CoreML = Mock(return_value=0)
        with patch.object(ort_ctypes, "_dml_enabled", return_value=False):
            session = self.session(use_coreml=True)
            session._run_impl = Mock(return_value=1)
            self.assertEqual(session.backend_device, "coreml")
            self.assertEqual(session.execution_provider, "CoreMLExecutionProvider")
            self.assertEqual(ort_ctypes.current_ort_provider(), "coreml")
            with ort_ctypes.ort_provider_scope():
                self.assertEqual(ort_ctypes.current_ort_provider(), "cpu_default")
                self.assertEqual(session.run([1], record=False), 1)
                self.assertEqual(ort_ctypes.current_ort_provider(), "coreml")
            session.close()
            self.assertEqual(ort_ctypes.current_ort_provider(), "cpu_default")


if __name__ == "__main__":
    unittest.main()
