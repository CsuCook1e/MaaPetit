from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import cv2
import numpy as np

from maapetit.agent.daily.exploration import ARROW_ROI, DialogueDetector, Exploration, QUOTE_ROI
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent import fishing_vision as fv_mod
from maapetit.agent.game_view import (
    DisplayProfile,
    GameFrameSizeError,
    require_game_frame,
    scale_bottom_anchored_roi,
)
from maapetit.agent.jump_vision import has_jump_prompt

ROOT = Path(__file__).resolve().parents[1]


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

    def test_fullscreen_letterbox_tolerates_corner_and_center_hud_overlay(self):
        for hud_slice in (slice(0, 220), slice(930, 1152), slice(450, 680)):
            capture = np.zeros((720, 1152, 3), dtype=np.uint8)
            capture[36:684] = 80
            # Simulate bright GPU/FPS HUD text drawn over part of the top letterbox bar.
            capture[4:30, hud_slice] = 220
            viewport = require_game_frame(capture, DisplayProfile.FULLSCREEN)
            self.assertEqual(viewport.top, 36)
            self.assertEqual(viewport.height, 648)
            self.assertAlmostEqual(viewport.vertical_scale, 1.0)

    def test_fullscreen_letterbox_rejects_wide_or_scattered_bright_content_in_bars(self):
        # Wide bright region (>30% width) in the top bar must stay native 16:10.
        wide_top = np.zeros((720, 1152, 3), dtype=np.uint8)
        wide_top[36:684] = 80
        wide_top[0:35, 0:460] = 180
        vp_wide = require_game_frame(wide_top, DisplayProfile.FULLSCREEN)
        self.assertEqual(vp_wide.top, 0)
        self.assertEqual(vp_wide.height, 720)
        self.assertAlmostEqual(vp_wide.vertical_scale, 0.9)

        # Scattered bright markers across the entire top bar must not pass as a letterbox bar.
        scattered = np.zeros((720, 1152, 3), dtype=np.uint8)
        scattered[36:684] = 80
        for x in range(40, 1120, 120):
            scattered[10:24, x : x + 24] = 200
        vp_scattered = require_game_frame(scattered, DisplayProfile.FULLSCREEN)
        self.assertEqual(vp_scattered.top, 0)
        self.assertEqual(vp_scattered.height, 720)
        self.assertAlmostEqual(vp_scattered.vertical_scale, 0.9)

    def test_fullscreen_accepts_reference_capture_and_rejects_unrelated_aspect(self):
        reference_frame = np.full((720, 1280, 3), 60, dtype=np.uint8)
        self.assertIs(require_game_frame(reference_frame, DisplayProfile.FULLSCREEN).normalize(reference_frame),
                      reference_frame)
        with self.assertRaises(GameFrameSizeError):
            require_game_frame(np.zeros((720, 960, 3), dtype=np.uint8), DisplayProfile.FULLSCREEN)

    def test_jump_prompt_near_bottom_of_fullscreen_search_region(self):
        frame = np.full((720, 1280, 3), (46, 92, 117), dtype=np.uint8)
        cv2.circle(frame, (1220, 502), 27, (51, 191, 242), -1)
        self.assertTrue(has_jump_prompt(frame))
        capture = cv2.warpAffine(
            frame, np.float32([[2, 0, 0], [0, 2, 160]]), (2560, 1600),
            borderMode=cv2.BORDER_REPLICATE,
        )
        viewport = require_game_frame(capture, DisplayProfile.FULLSCREEN)
        self.assertTrue(has_jump_prompt(viewport.normalize(capture), vertical_scale=viewport.vertical_scale))
        frame[:] = (46, 92, 117)
        self.assertFalse(has_jump_prompt(frame, vertical_scale=viewport.vertical_scale))

    @staticmethod
    def _compose_dialogue_16x9(
        detector: DialogueDetector,
        *,
        arrow_name: str | None = None,
        waiting_dots: bool = False,
        choice_pill: bool = False,
    ) -> np.ndarray:
        frame = np.full((720, 1280, 3), (60, 90, 70), dtype=np.uint8)
        frame[520:685, 350:938] = (212, 234, 236)
        frame[570:595, 420:760] = (55, 65, 80)

        def _paste(tpl: tuple[str, np.ndarray, np.ndarray], x: int, y: int) -> None:
            _, bgr, alpha = tpl
            th, tw = bgr.shape[:2]
            af = (alpha.astype(np.float32) / 255.0)[:, :, None]
            dst = frame[y : y + th, x : x + tw].astype(np.float32)
            frame[y : y + th, x : x + tw] = np.clip(bgr.astype(np.float32) * af + dst * (1.0 - af), 0, 255).astype(np.uint8)

        assert detector._quote_template is not None
        qx, qy, _, _ = QUOTE_ROI
        _paste(detector._quote_template, qx + 16, qy + 10)
        if arrow_name is not None:
            tpl = next(item for item in detector._arrow_templates if item[0] == arrow_name)
            ax, ay, _, _ = ARROW_ROI
            _paste(tpl, ax + 14, ay + 11)
        if waiting_dots:
            for dx in (616, 636, 656):
                frame[672:682, dx : dx + 10] = (90, 190, 235)
        if choice_pill:
            # 32px tall charcoal choice pill shrinks to ~29px in 16:10 native (0.9x).
            frame[320:352, 920:1120] = (42, 46, 53)
            frame[330:342, 950:1030] = (235, 235, 235)
        return frame

    @staticmethod
    def _to_native_16x10_capture(frame_16x9: np.ndarray) -> np.ndarray:
        """Simulate Unity MatchWidth (0.9x) bottom-anchored UI inside native 1152x720."""
        ui_h = round(frame_16x9.shape[0] * 0.9)
        ui = cv2.resize(frame_16x9, (1152, ui_h), interpolation=cv2.INTER_AREA)
        raw = np.full((720, 1152, 3), (60, 90, 70), dtype=np.uint8)
        raw[720 - ui_h : 720, :] = ui
        return raw

    def test_dialogue_detector_handles_native_16x10_fullscreen_states(self):
        detector_base = DialogueDetector()
        if not detector_base.ready or detector_base._quote_template is None:
            self.skipTest("dialogue templates missing")

        # Typing (new-fish bubble), teardrop (cream & gold), waiting dots, and choice pill.
        cases = [
            ("typing", dict()),
            ("teardrop", dict(arrow_name="continue_cream.png")),
            ("teardrop", dict(arrow_name="continue_gold.png")),
            ("waiting", dict(waiting_dots=True)),
            ("choice", dict(choice_pill=True)),
        ]
        for expected_kind, kwargs in cases:
            frame_16x9 = self._compose_dialogue_16x9(detector_base, **kwargs)
            raw_16x10 = self._to_native_16x10_capture(frame_16x9)
            runtime = Runtime(self.make_context(raw_16x10, profile=DisplayProfile.FULLSCREEN))
            norm_16x10 = runtime.capture()
            self.assertAlmostEqual(runtime.capture_vertical_scale, 0.9)

            detector = DialogueDetector(vertical_scale_fn=lambda: runtime.capture_vertical_scale)
            hit = detector.detect(norm_16x10, include_waiting=True)
            self.assertIsNotNone(hit, f"expected {expected_kind} hit in native 16:10")
            assert hit is not None
            self.assertEqual(hit.kind, expected_kind)
            if expected_kind == "waiting":
                self.assertIsNone(detector.detect(norm_16x10, include_waiting=False))

    def test_recognize_catch_info_scales_dialogue_roi_only_for_non_unit_vertical_scale(self):
        seen_rois: list[tuple[int, int, int, int]] = []
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        def _fake_ocr(*, roi, frame=None):
            seen_rois.append(tuple(roi))
            return [SimpleNamespace(text="第一次钓到了薄荷炫彩灯鱼。", box=(400, 580, 300, 24), score=0.95)]

        rt_16x9 = SimpleNamespace(capture_vertical_scale=1.0, ocr=_fake_ocr)
        info_16x9 = fv_mod.recognize_catch_info(rt_16x9, dialogue_frame=dummy_frame, live_fallback=False)
        self.assertEqual(info_16x9.name, "薄荷炫彩灯鱼")
        self.assertEqual(seen_rois[-1], fv_mod.DIALOGUE_TEXT_ROI)

        rt_16x10 = SimpleNamespace(capture_vertical_scale=0.9, ocr=_fake_ocr)
        info_16x10 = fv_mod.recognize_catch_info(rt_16x10, dialogue_frame=dummy_frame, live_fallback=False)
        self.assertEqual(info_16x10.name, "薄荷炫彩灯鱼")
        self.assertEqual(seen_rois[-1], scale_bottom_anchored_roi(fv_mod.DIALOGUE_TEXT_ROI, 0.9, pad_y=4))
        self.assertGreater(seen_rois[-1][1], fv_mod.DIALOGUE_TEXT_ROI[1])


if __name__ == "__main__":
    unittest.main()
