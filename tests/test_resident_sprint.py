"""Offline regression coverage for the resident auto-sprint toggle."""
from __future__ import annotations

import json
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import cv2
import numpy as np

try:
    from tests._support import ROOT, ensure_paths
except ImportError:
    from _support import ROOT, ensure_paths

ensure_paths()

from daily import exploration as exp_mod
from game_keys import GameKeys
from game_view import GameViewport
from navigation.beacon_nav import VK_LSHIFT, sprint_button_state


def sprint_frame(*, running: bool) -> np.ndarray:
    frame = np.full((720, 1280, 3), (48, 52, 58), dtype=np.uint8)
    if running:
        cv2.circle(frame, (1224, 670), 21, (32, 170, 235), thickness=-1)
        cv2.circle(frame, (1224, 670), 15, (42, 200, 244), thickness=-1)
    runner = np.array([
        (1218, 651), (1221, 655), (1228, 655), (1234, 660),
        (1236, 665), (1231, 671), (1225, 672), (1233, 677),
        (1238, 675), (1240, 680), (1233, 688), (1228, 684),
        (1222, 677), (1218, 674), (1212, 682), (1207, 680),
        (1209, 674), (1215, 668), (1219, 667), (1217, 661),
    ], dtype=np.int32)
    cv2.fillPoly(frame, [runner], (220, 241, 253))
    return frame


class TestResidentAutoSprint(unittest.TestCase):
    def test_option_defaults_off_and_sets_only_the_resident_node(self) -> None:
        config = json.loads((ROOT / "tasks/Exploration.json").read_text(encoding="utf-8"))
        option = config["option"]["AssistAutoSprint"]
        self.assertEqual(option["default_case"], "No")
        self.assertEqual(
            {case["name"]: case["pipeline_override"] for case in option["cases"]},
            {
                "Yes": {"MaaPetit_Assist_AutoSprint": {"custom_action_param": {"value": True}}},
                "No": {"MaaPetit_Assist_AutoSprint": {"custom_action_param": {"value": False}}},
            },
        )

    def test_runner_and_glow_in_windowed_and_fullscreen_capture(self) -> None:
        viewport = GameViewport((1280, 800), 0, 800)
        missing = np.full((720, 1280, 3), (48, 52, 58), dtype=np.uint8)
        cv2.circle(missing, (1224, 670), 21, (32, 170, 235), thickness=-1)
        for frame, expected in ((sprint_frame(running=False), False), (sprint_frame(running=True), True), (missing, None)):
            with self.subTest(expected=expected):
                self.assertIs(sprint_button_state(frame), expected)
                full = cv2.copyMakeBorder(frame, 80, 0, 0, 0, cv2.BORDER_CONSTANT)
                self.assertIs(
                    sprint_button_state(viewport.normalize(full), vertical_scale=viewport.vertical_scale),
                    expected,
                )

    def test_assist_only_taps_shift_during_foreground_movement(self) -> None:
        for enabled, moving, foreground, running, dialogue, expected in (
            (True, True, True, False, False, 1),
            (False, True, True, False, False, 0),
            (True, False, True, False, False, 0),
            (True, True, False, False, False, 0),
            (True, True, True, True, False, 0),
            (True, True, True, False, True, 0),
        ):
            with self.subTest(enabled=enabled, moving=moving, foreground=foreground, running=running, dialogue=dialogue):
                clock = Mock()
                current = 10.0
                clock.monotonic.side_effect = lambda: current
                with patch.object(exp_mod.Runtime, "__init__", return_value=None):
                    exp = exp_mod.Exploration(None)
                exp.context = SimpleNamespace(tasker=SimpleNamespace(stopping=False))
                exp.controller = Mock()
                exp.controller.post_click_key.return_value.wait.return_value.succeeded = True
                exp.game_keys = GameKeys()
                exp.frame_viewport = None
                exp._detector = SimpleNamespace(ready=True, detect=lambda *a, **kw: object() if dialogue else None)
                exp._feature_enabled = lambda name, _default: enabled and name == "MaaPetit_Assist_AutoSprint"
                exp._foreground_input = lambda: SimpleNamespace(
                    capture_requires_foreground=False, window_alive=lambda: True, minimized=lambda: False,
                    foreground=lambda: foreground, release=lambda: None,
                )
                exp._choice_mode = lambda: "first"
                exp._choice_blacklist_config = lambda: (True, (), ())
                exp.log = Mock()
                exp._capture_assist = Mock(return_value=sprint_frame(running=running))

                def wait(seconds):
                    nonlocal current
                    current += seconds
                    return current < 10.8

                exp._assist_pause = wait
                with (
                    patch.object(exp_mod, "active_session", return_value=None),
                    patch.object(exp_mod, "wall_time", clock),
                    patch.object(exp_mod, "has_unmodified_key_down", return_value=moving) as key_state,
                ):
                    self.assertTrue(exp.run_assist())

                if expected:
                    key_state.assert_called_with((ord("W"), ord("S"), ord("A"), ord("D")))
                    exp.controller.post_click_key.assert_called_once_with(VK_LSHIFT)
                else:
                    exp.controller.post_click_key.assert_not_called()
                if not (enabled and foreground and moving):
                    exp._capture_assist.assert_not_called()
