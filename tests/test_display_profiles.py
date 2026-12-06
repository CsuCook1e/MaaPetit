from __future__ import annotations

import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import numpy as np

from _support import ROOT, ensure_runtime_stubs

ensure_runtime_stubs()

from daily.exploration import Exploration
from daily.runtime import Runtime
from game_view import DisplayProfile, GameFrameSizeError, require_game_frame


class TestDisplayProfiles(unittest.TestCase):
    def setUp(self):
        manifest = json.loads((ROOT / "options" / "Runtime.json").read_text(encoding="utf-8"))
        self.option = manifest["option"]["GameDisplayProfile"]
        self.assertIn("GameDisplayProfile", manifest["global_option"])

    def make_context(self, capture, profile):
        job = Mock(succeeded=True)
        job.wait.return_value = job
        controller = SimpleNamespace(
            post_screencap=Mock(return_value=job),
            cached_image=capture,
            post_click=Mock(return_value=job),
        )
        if profile is None:
            nodes = {}
        else:
            case = next(item for item in self.option["cases"] if item["name"] == profile)
            nodes = {
                name: {"action": {"type": "Custom", "param": override}}
                for name, override in case["pipeline_override"].items()
            }
        return SimpleNamespace(
            get_node_data=nodes.get,
            tasker=SimpleNamespace(controller=controller, stopping=False),
        )

    def test_default_keeps_reference_and_rejects_16x10(self):
        self.assertEqual(self.option["default_case"], DisplayProfile.WINDOWED)
        frame = np.full((720, 1280, 3), 60, dtype=np.uint8)
        runtime = Runtime(self.make_context(frame, profile=None))
        self.assertIs(runtime.capture(), frame)
        runtime.click(640, 620, post_delay=0)
        runtime.controller.post_click.assert_called_once_with(640, 620)

        runtime.controller.cached_image = np.full((720, 1152, 3), 60, dtype=np.uint8)
        with self.assertRaisesRegex(GameFrameSizeError, "16:10 全屏"):
            runtime.capture()

    def test_fullscreen_normalizes_native_capture_and_inverse_maps_click(self):
        capture = np.full((720, 1152, 3), 60, dtype=np.uint8)
        runtime = Runtime(self.make_context(capture, profile=DisplayProfile.FULLSCREEN))
        self.assertEqual(runtime.capture().shape, (720, 1280, 3))
        self.assertAlmostEqual(runtime.capture_vertical_scale, 0.9)
        runtime.click(640, 620, post_delay=0)
        runtime.controller.post_click.assert_called_once_with(576, 620)

    def test_fullscreen_letterbox_resident_click_keeps_content_offset(self):
        capture = np.zeros((800, 1280, 3), dtype=np.uint8)
        capture[40:760] = 60
        assist = Exploration(self.make_context(capture, profile=DisplayProfile.FULLSCREEN))
        frame = assist._capture_assist()
        self.assertIsNotNone(frame)
        self.assertTrue(np.all(frame == 60))
        self.assertEqual(assist.capture_vertical_scale, 1)
        adapter = SimpleNamespace(click_window_pos=Mock(return_value=True))
        self.assertTrue(assist._click_point(adapter, (640, 620), foreground=False))
        adapter.click_window_pos.assert_called_once_with(
            640, 660, assist._assist_pause, seconds=0.05, ref_size=(1280, 800),
        )

    def test_fullscreen_accepts_reference_capture_and_rejects_unrelated_aspect(self):
        reference_frame = np.full((720, 1280, 3), 60, dtype=np.uint8)
        self.assertIs(require_game_frame(reference_frame, DisplayProfile.FULLSCREEN).normalize(reference_frame),
                      reference_frame)
        with self.assertRaises(GameFrameSizeError):
            require_game_frame(np.zeros((720, 960, 3), dtype=np.uint8), DisplayProfile.FULLSCREEN)


if __name__ == "__main__":
    unittest.main()
