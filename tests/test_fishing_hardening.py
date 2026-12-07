"""Focused offline regression tests for fishing input, popup, eat, beacon, and aim hardening."""
from __future__ import annotations

from collections import Counter
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

try:
    from tests._support import ensure_runtime_stubs
except ImportError:
    from _support import ensure_runtime_stubs

ensure_runtime_stubs()

import action.bazaar_bridge_fishing as bf_mod
import action.coastal_fishing as cf_mod
import action.fishing as f_mod
from bazaar_fishing_vision import BazaarOtherCastHit
from coastal_ai import FishDetection
import coastal_vision as cv_mod
from coastal_vision import CastReticle, FishShadow, _has_nearby_bullseye_beacon, _split_reticle_move
from daily.runtime import Runtime
import fishing_vision as fv_mod
from fishing_vision import (
    BITE_SEARCH_ROI,
    FishingVision,
    _is_map_blocking,
    detect_incoming_call_popup,
    dismiss_fishing_blocking_popup,
    is_map_overlay_frame,
)
import food_vision as food_mod
from food_vision import FoodStatus, VK_Z, perform_safe_eat
from navigation.beacon_nav import MAP_CLOSE_PT, VK_M
from navigation.controller import ForegroundInput, swipe_controller


def _draw_bullseye_beacon(bgr: np.ndarray, cx: int, cy: int, outer_r: int = 16) -> None:
    """Draw a synthetic 3-layer concentric cyan bullseye `◎` (white -> dark -> bright cyan)."""
    cv2.circle(bgr, (cx, cy), outer_r, (245, 225, 25), -1)
    cv2.circle(bgr, (cx, cy), max(5, int(round(outer_r * 0.56))), (55, 52, 48), -1)
    cv2.circle(bgr, (cx, cy), max(2, int(round(outer_r * 0.22))), (245, 245, 245), -1)


def _make_map_overlay_frame(
    bar_bgr: tuple[int, int, int] = (59, 64, 65),
    *,
    checkerboard: bool = False,
) -> np.ndarray:
    frame = np.full((720, 1280, 3), (120, 140, 90), dtype=np.uint8)
    frame[650:715, 80:1120] = bar_bgr
    if checkerboard:
        yy, xx = np.indices((65, 1040))
        odd = ((yy + xx) & 1) == 1
        patch = frame[650:715, 80:1120].astype(np.int16)
        patch[odd] = np.clip(patch[odd] + 3, 0, 255)
        frame[650:715, 80:1120] = patch.astype(np.uint8)
    return frame


def _make_incoming_call_frame(width: int = 1280, height: int = 720) -> np.ndarray:
    base = np.full((720, 1280, 3), (100, 90, 40), dtype=np.uint8)
    base[120:202, 884:1237] = (232, 240, 246)
    cv2.circle(base, (1146, 160), 18, (60, 68, 232), -1)
    cv2.circle(base, (1204, 160), 18, (60, 196, 120), -1)
    if (width, height) != (1280, 720):
        return cv2.resize(base, (width, height), interpolation=cv2.INTER_LINEAR)
    return base


def _make_stub_runtime(*, find_text_fn=None):
    return SimpleNamespace(
        stopped=False,
        controller=object(),
        capture=lambda: np.zeros((720, 1280, 3), dtype=np.uint8),
        sleep=lambda _s: None,
        find_text=find_text_fn or (lambda *a, **kw: None),
        log=lambda *a, **kw: None,
    )


class TestFishingVisionHardening(unittest.TestCase):
    def test_detect_bite_uses_single_inter_area_resize_even_on_pyramid_fallback(self) -> None:
        vision = FishingVision()
        self.assertTrue(vision.bite_ready)
        rx, ry, rw, rh = BITE_SEARCH_ROI
        frame = np.full((720, 1280, 3), (90, 200, 240), dtype=np.uint8)
        frame[ry : ry + rh, rx : rx + rw] = (90, 200, 240)
        tpl_1x = next(t for sc, t in vision._bite_templates if abs(sc - 1.0) < 1e-6)
        th, tw = tpl_1x.shape[:2]
        frame[260 : 260 + th, 520 : 520 + tw] = tpl_1x

        resize_calls: list[tuple[tuple[int, int], int]] = []
        real_resize = cv2.resize

        def _spy_resize(src, dsize, *args, **kwargs):
            interp = kwargs.get("interpolation", args[2] if len(args) >= 3 else cv2.INTER_LINEAR)
            resize_calls.append((tuple(dsize), int(interp)))
            return real_resize(src, dsize, *args, **kwargs)

        with patch.object(fv_mod.cv2, "resize", side_effect=_spy_resize):
            hit = vision.detect_bite(frame)

        self.assertEqual(len(resize_calls), 1)
        self.assertEqual(resize_calls[0][1], cv2.INTER_AREA)
        self.assertEqual(resize_calls[0][0], (rw // 2, rh // 2))
        self.assertIsNotNone(hit)
        assert hit is not None
        self.assertLessEqual(abs(hit.box[0] - 520), 2)
        self.assertLessEqual(abs(hit.box[1] - 260), 2)

    def test_detect_incoming_call_popup_720p_1080p_and_negatives(self) -> None:
        pt_720 = detect_incoming_call_popup(_make_incoming_call_frame(1280, 720))
        self.assertIsNotNone(pt_720)
        assert pt_720 is not None
        self.assertLessEqual(abs(pt_720[0] - 1146), 2)
        self.assertLessEqual(abs(pt_720[1] - 160), 2)

        pt_1080 = detect_incoming_call_popup(_make_incoming_call_frame(1920, 1080))
        self.assertIsNotNone(pt_1080)
        assert pt_1080 is not None
        self.assertLessEqual(abs(pt_1080[0] - 1146), 3)
        self.assertLessEqual(abs(pt_1080[1] - 160), 3)

        no_green = _make_incoming_call_frame(1280, 720)
        cv2.circle(no_green, (1204, 160), 22, (232, 240, 246), -1)
        self.assertIsNone(detect_incoming_call_popup(no_green))

        dark_bg = np.full((720, 1280, 3), (30, 30, 30), dtype=np.uint8)
        cv2.circle(dark_bg, (1146, 160), 18, (60, 68, 232), -1)
        cv2.circle(dark_bg, (1204, 160), 18, (60, 196, 120), -1)
        self.assertIsNone(detect_incoming_call_popup(dark_bg))

        self.assertIsNone(detect_incoming_call_popup(None))
        self.assertIsNone(detect_incoming_call_popup(np.zeros((80, 100, 3), dtype=np.uint8)))

    def test_map_overlay_self_contained_and_blocking_guard(self) -> None:
        src = Path(fv_mod.__file__).read_text(encoding="utf-8")
        self.assertNotIn("river_vision", src)

        valid_map = _make_map_overlay_frame((59, 64, 65))
        self.assertTrue(is_map_overlay_frame(valid_map))
        self.assertFalse(is_map_overlay_frame(_make_map_overlay_frame((66, 65, 60))))
        self.assertFalse(is_map_overlay_frame(_make_map_overlay_frame((59, 64, 65), checkerboard=True)))

        rt_no_ocr = SimpleNamespace()
        self.assertTrue(_is_map_blocking(rt_no_ocr, valid_map))
        rt_ocr_false = SimpleNamespace(find_text=lambda *a, **kw: None)
        self.assertFalse(_is_map_blocking(rt_ocr_false, valid_map))
        rt_ocr_true = SimpleNamespace(
            find_text=lambda pats, **kw: SimpleNamespace(text="区域负荷显示") if "区域负荷显示" in pats else None,
            stopped=False,
            click=lambda *a, **kw: self.fail("must not click while map overlay is open"),
            ocr=lambda *a, **kw: self.fail("must not OCR reward popup while map overlay is open"),
            log=lambda *a, **kw: None,
        )
        self.assertTrue(_is_map_blocking(rt_ocr_true, valid_map))
        cleared, _ = dismiss_fishing_blocking_popup(rt_ocr_true, valid_map)
        self.assertFalse(cleared)


class TestBullseyeBeaconFilter(unittest.TestCase):
    def test_has_nearby_bullseye_beacon_direct(self) -> None:
        bgr = np.full((300, 300, 3), (170, 120, 20), dtype=np.uint8)
        _draw_bullseye_beacon(bgr, 120, 120, outer_r=16)
        hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
        hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]

        self.assertTrue(_has_nearby_bullseye_beacon(hh, ss, vv, 148.0, 120.0))
        self.assertFalse(_has_nearby_bullseye_beacon(hh, ss, vv, 240.0, 240.0))

        no_cyan = np.full((300, 300, 3), (170, 120, 20), dtype=np.uint8)
        cv2.circle(no_cyan, (120, 120), 9, (55, 52, 48), -1)
        cv2.circle(no_cyan, (120, 120), 3, (245, 245, 245), -1)
        hsv2 = cv2.cvtColor(no_cyan, cv2.COLOR_BGR2HSV)
        self.assertFalse(_has_nearby_bullseye_beacon(hsv2[:, :, 0], hsv2[:, :, 1], hsv2[:, :, 2], 148.0, 120.0))

    def test_detect_fish_shadows_filters_compact_ai_gold_arrow_but_keeps_real_fish(self) -> None:
        frame = np.full((720, 1280, 3), (175, 125, 20), dtype=np.uint8)
        _draw_bullseye_beacon(frame, 420, 300, outer_r=16)
        ocean = np.full((720, 1280), 255, dtype=np.uint8)

        fake_hits = [
            # Compact yellow off-screen arrow next to beacon -> filtered
            FishDetection(cx=448.0, cy=300.0, box=(436, 288, 24, 24), area_px=317, confidence=0.82, is_gold=True, dist_to_player=220.0),
            # Real large gold fish swimming near beacon -> kept by compact-size guard (span > 45px)
            FishDetection(cx=452.0, cy=325.0, box=(420, 308, 64, 34), area_px=1196, confidence=0.91, is_gold=True, dist_to_player=210.0),
            # Real dark fish next to beacon -> kept
            FishDetection(cx=446.0, cy=312.0, box=(426, 298, 40, 28), area_px=616, confidence=0.79, is_gold=False, dist_to_player=215.0),
            # Real distant gold fish -> kept
            FishDetection(cx=860.0, cy=300.0, box=(835, 284, 50, 32), area_px=880, confidence=0.88, is_gold=True, dist_to_player=250.0),
        ]
        fake_ai = SimpleNamespace(detect=lambda *a, **kw: fake_hits)
        with patch.object(cv_mod, "get_fish_detector", return_value=fake_ai):
            out = cv_mod.detect_fish_shadows(frame, ocean_mask=ocean, use_ai=True)

        self.assertEqual(len(out), 3)
        self.assertEqual(
            [(round(f.cx), f.is_gold, f.source) for f in out],
            [(452, True, "ai_gold"), (446, False, "ai_fish"), (860, True, "ai_gold")],
        )

    def test_detect_fish_shadows_filters_cv_gold_arrow_near_beacon(self) -> None:
        frame = np.full((720, 1280, 3), (175, 115, 20), dtype=np.uint8)
        ocean = np.full((720, 1280), 255, dtype=np.uint8)
        _draw_bullseye_beacon(frame, 420, 300, outer_r=16)
        cv2.circle(frame, (450, 300), 6, (152, 214, 218), -1)
        cv2.ellipse(frame, (860, 300), (14, 7), 0, 0, 360, (152, 214, 218), -1)

        out = cv_mod.detect_fish_shadows(frame, ocean_mask=ocean, use_ai=False)
        gold_hits = [f for f in out if f.is_gold]
        self.assertTrue(any(abs(f.cx - 860) < 20 for f in gold_hits))
        self.assertFalse(any(abs(f.cx - 450) < 25 for f in gold_hits))


class TestAimMicroProbeAndCancelPull(unittest.TestCase):
    def test_split_reticle_move_caps_vertical_chunk(self) -> None:
        self.assertEqual(_split_reticle_move(0, 0), [])
        self.assertEqual(_split_reticle_move(180, 240), [(180, 240)])
        chunks = _split_reticle_move(400, 480, max_dy_chunk=260)
        self.assertEqual(len(chunks), 2)
        self.assertEqual(sum(c[0] for c in chunks), 400)
        self.assertEqual(sum(c[1] for c in chunks), 480)
        self.assertTrue(all(abs(c[1]) <= 260 for c in chunks))

    def test_probe_anchor_hex_sweep_scales_large_fish_and_exits_on_swim(self) -> None:
        large_fish = FishShadow(400.0, 300.0, area_px=600, peak_contrast=40.0, box=(370, 280, 60, 40), dist_to_player=200.0, is_gold=False, source="primary")
        moves: list[tuple[int, int]] = []
        rets = iter([
            CastReticle("miss", 400, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 457, 300, 0.9, 0.4, 8, 50),
            CastReticle("hit", 438, 257, 0.96, 0.96, 0, 120),
        ])
        coastal = SimpleNamespace(detect_cast_reticle=lambda _f: next(rets, None))
        with (
            patch("navigation.controller.relative_camera", side_effect=lambda _c, dx, dy: moves.append((dx, dy)) or True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                coastal,
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=large_fish,
                ocean_side="left",
                fish_detector=lambda _f: [large_fish],
            )
        self.assertEqual(res.status, "hit_cast")
        self.assertGreaterEqual(moves[0][0], 175)
        self.assertEqual(moves[0][1], 0)
        self.assertLess(moves[1][0], 0)
        self.assertLess(moves[1][1], 0)

        swam_fish = FishShadow(400.0, 360.0, area_px=220, peak_contrast=40.0, box=(385, 350, 30, 20), dist_to_player=200.0, is_gold=False, source="primary")
        start_fish = FishShadow(400.0, 300.0, area_px=220, peak_contrast=40.0, box=(385, 290, 30, 20), dist_to_player=200.0, is_gold=False, source="primary")
        det_seq = iter([[start_fish], [swam_fish], [swam_fish]])
        swim_moves: list[tuple[int, int]] = []
        swim_rets = iter([
            CastReticle("miss", 400, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 442, 300, 0.9, 0.4, 8, 50),
            CastReticle("hit", 400, 360, 0.96, 0.96, 0, 120),
        ])
        with (
            patch("navigation.controller.relative_camera", side_effect=lambda _c, dx, dy: swim_moves.append((dx, dy)) or True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res_swim = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda _f: next(swim_rets, None)),
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=start_fish,
                ocean_side="left",
                fish_detector=lambda _f: next(det_seq, [swam_fish]),
            )
        self.assertEqual(res_swim.status, "hit_cast")
        self.assertGreater(swim_moves[1][1], 0)

    def test_probe_stuck_three_steps_cancels_out_of_range_and_splits_wading_pull(self) -> None:
        fish = FishShadow(400.0, 300.0, area_px=200, peak_contrast=35.0, box=(385, 290, 30, 20), dist_to_player=220.0, is_gold=False, source="primary")
        moves: list[tuple[int, int]] = []
        rets = iter([
            CastReticle("miss", 400, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 401, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 401, 301, 0.9, 0.4, 8, 50),
            CastReticle("miss", 402, 301, 0.9, 0.4, 8, 50),
            CastReticle("red", 1020, 620, 0.2, 0.7, 0, 400),
        ])
        coastal = SimpleNamespace(detect_cast_reticle=lambda _f: next(rets, None))
        with (
            patch("navigation.controller.relative_camera", side_effect=lambda _c, dx, dy: moves.append((dx, dy)) or True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                coastal,
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=fish,
                ocean_side="left",
                fish_detector=lambda _f: [fish],
            )
        self.assertEqual(res.status, "cancelled")
        self.assertEqual(res.cancel_reason, "out_of_range")
        self.assertEqual(res.red_xy, (1020, 620))
        self.assertTrue(all(abs(dy) <= 260 for _, dy in moves))

    def test_accept_cancel_pull_hit_policies(self) -> None:
        fish = FishShadow(400.0, 300.0, area_px=200, peak_contrast=35.0, box=(385, 290, 30, 20), dist_to_player=220.0, is_gold=False, source="night_rim")
        hex_misses = [
            CastReticle("miss", 400, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 442, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 428, 268, 0.9, 0.4, 8, 50),
            CastReticle("miss", 372, 268, 0.9, 0.4, 8, 50),
            CastReticle("miss", 358, 300, 0.9, 0.4, 8, 50),
            CastReticle("miss", 372, 332, 0.9, 0.4, 8, 50),
            CastReticle("miss", 428, 332, 0.9, 0.4, 8, 50),
        ]

        seq_far = iter([*hex_misses, CastReticle("hit", 680, 420, 0.95, 0.95, 0, 120), CastReticle("red", 980, 620, 0.2, 0.7, 0, 400)])
        with (
            patch("navigation.controller.relative_camera", return_value=True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res_far = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda _f: next(seq_far, None)),
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=fish,
                ocean_side="left",
                fish_detector=lambda _f: [fish],
            )
        self.assertEqual(res_far.status, "cancelled")
        self.assertEqual(res_far.cancel_reason, "on_target_miss")

        seq_near = iter([*hex_misses, CastReticle("hit", 460, 320, 0.95, 0.95, 0, 120)])
        with (
            patch("navigation.controller.relative_camera", return_value=True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res_near = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda _f: next(seq_near, None)),
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=fish,
                ocean_side="left",
                fish_detector=lambda _f: [fish],
            )
        self.assertEqual(res_near.status, "hit_cast")
        self.assertEqual(res_near.rejected_sources, ("night_rim",))
        self.assertIsNone(res_near.target_source)

        gold_fish = FishShadow(400.0, 300.0, area_px=200, peak_contrast=35.0, box=(385, 290, 30, 20), dist_to_player=220.0, is_gold=True, source="ai_gold")
        seq_gold = iter([*hex_misses, CastReticle("hit", 440, 310, 0.95, 0.95, 0, 120), CastReticle("red", 980, 620, 0.2, 0.7, 0, 400)])
        with (
            patch("navigation.controller.relative_camera", return_value=True),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res_gold = cv_mod.aim_and_cast_reticle(
                _make_stub_runtime(),
                SimpleNamespace(release=lambda: None, check=lambda: None),
                SimpleNamespace(detect_cast_reticle=lambda _f: next(seq_gold, None)),
                SimpleNamespace(tool_tab_ready=False),
                mode="strict",
                initial_target=gold_fish,
                ocean_side="left",
                target_quality="gold_only",
                fish_detector=lambda _f: [gold_fish],
            )
        self.assertEqual(res_gold.status, "cancelled")


class TestCoastalFishingSafety(unittest.TestCase):
    def test_bypass_pier_obstacle_finally_calls_adapter_release_when_up_raises(self) -> None:
        action = cf_mod.CoastalFishingAction()
        release_calls = 0

        class _BoomAdapter:
            bindings = {"forward": "W", "backward": "S", "left": "A", "right": "D"}

            def release(self):
                nonlocal release_calls
                release_calls += 1

            def _down(self, _k):
                pass

            def _up(self, _k):
                raise RuntimeError("key up io failure")

        rt = _make_stub_runtime()
        ocean = np.zeros((720, 1280), dtype=np.uint8)
        pier = np.zeros((720, 1280), dtype=np.uint8)
        pier[40:220, :760] = 255
        call_n = 0

        def _seg(_f, tracker=None):
            nonlocal call_n
            call_n += 1
            if call_n == 1:
                return (ocean, pier)
            rt.stopped = True
            return (ocean, np.zeros_like(pier))

        with (
            patch.object(cf_mod, "segment_coastal_scene", side_effect=_seg),
            patch.object(cf_mod, "coastal_scene_motion", return_value=5.0),
        ):
            with self.assertRaises(RuntimeError):
                action._bypass_pier_obstacle(rt, _BoomAdapter(), "left", tracker=None, desired_offset_px=140.0)

        self.assertEqual(release_calls, 2)

    def test_dismiss_stuck_map_overlay_prefers_vk_m_and_rechecks_ocr_before_click(self) -> None:
        map_frame = _make_map_overlay_frame()
        closed_frame = np.full((720, 1280, 3), (80, 120, 160), dtype=np.uint8)

        keys: list[int] = []
        clicks: list[tuple[int, int]] = []
        rt_ok = SimpleNamespace(
            stopped=False,
            find_text=lambda pats, frame=None, **kw: SimpleNamespace(text="区域负荷") if (frame is map_frame and "区域负荷" in pats) else None,
            press_key=lambda k, **kw: keys.append(k) or True,
            capture=lambda: closed_frame,
            click=lambda x, y, **kw: clicks.append((x, y)) or True,
            log=lambda *a, **kw: None,
        )
        self.assertTrue(cf_mod.CoastalFishingAction._dismiss_stuck_map_overlay(rt_ok, map_frame))
        self.assertEqual(keys, [VK_M])
        self.assertEqual(clicks, [])

        keys.clear()
        clicks.clear()
        rt_stuck = SimpleNamespace(
            stopped=False,
            find_text=lambda pats, frame=None, **kw: SimpleNamespace(text="友邻") if "友邻" in pats else None,
            press_key=lambda k, **kw: keys.append(k) or True,
            capture=lambda: map_frame,
            click=lambda x, y, **kw: clicks.append((x, y)) or True,
            log=lambda *a, **kw: None,
        )
        self.assertTrue(cf_mod.CoastalFishingAction._dismiss_stuck_map_overlay(rt_stuck, map_frame))
        self.assertEqual(keys, [VK_M])
        self.assertEqual(clicks, [MAP_CLOSE_PT])


class TestInputEatAndCompetitionHardening(unittest.TestCase):
    def test_runtime_click_hold_alt_releases_key_on_success_and_error(self) -> None:
        events: list[tuple[str, object]] = []

        def _job(ok: bool = True, boom: bool = False):
            def _wait():
                if boom:
                    raise RuntimeError("click failed")
                return SimpleNamespace(succeeded=ok)
            return SimpleNamespace(wait=_wait)

        def _make_rt(*, click_boom: bool = False, up_boom: bool = False, cursor_code: int | None = None):
            rt = Runtime.__new__(Runtime)
            rt._foreground_guard = lambda: None
            rt._use_background_input = lambda: False
            rt.sleep = lambda _s: None
            rt.game_keys = (
                SimpleNamespace(get=lambda name: SimpleNamespace(kind="key", code=cursor_code) if name == "cursor" else None)
                if cursor_code is not None
                else None
            )
            rt.controller = SimpleNamespace(
                post_key_down=lambda vk: events.append(("down", vk)) or _job(),
                post_key_up=lambda vk: events.append(("up", vk)) or _job(boom=up_boom),
                post_click=lambda x, y: events.append(("click", (x, y))) or _job(boom=click_boom),
            )
            return rt

        self.assertTrue(_make_rt().click(1146, 160, post_delay=0.0, hold_alt=True))
        self.assertEqual(events, [("down", 0x12), ("click", (1146, 160)), ("up", 0x12)])

        events.clear()
        with self.assertRaisesRegex(RuntimeError, "click failed"):
            _make_rt(click_boom=True, up_boom=True, cursor_code=0xA4).click(1146, 160, post_delay=0.0, hold_alt=True)
        self.assertEqual(events, [("down", 0xA4), ("click", (1146, 160)), ("up", 0xA4)])

    def test_bg_left_up_retry_and_retention(self) -> None:
        results = iter([0, 1])
        fi = ForegroundInput.__new__(ForegroundInput)
        fi.hwnd = 1234
        fi._bg_left_held = True
        fi._bg_left_lparam = 0x00100020
        fi.user32 = SimpleNamespace(
            IsWindow=lambda _h: 1,
            PostMessageW=lambda *_a: next(results),
        )
        self.assertTrue(fi.bg_left_up())
        self.assertFalse(fi._bg_left_held)
        self.assertEqual(fi._bg_left_lparam, 0)

        fi._bg_left_held = True
        fi._bg_left_lparam = 0x00300040
        fi.user32 = SimpleNamespace(IsWindow=lambda _h: 1, PostMessageW=lambda *_a: 0)
        self.assertFalse(fi.bg_left_up())
        self.assertTrue(fi._bg_left_held)
        self.assertEqual(fi._bg_left_lparam, 0x00300040)

        fi.user32 = SimpleNamespace(IsWindow=lambda _h: 0, PostMessageW=lambda *_a: self.fail("should not post"))
        self.assertTrue(fi.bg_left_up())
        self.assertFalse(fi._bg_left_held)

    def test_swipe_controller_releases_idempotently_when_touch_down_reports_false(self) -> None:
        ups: list[int] = []
        ctrl = SimpleNamespace(
            post_touch_move=lambda *_a: SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=True)),
            post_touch_down=lambda *_a: SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=False)),
            post_touch_up=lambda c: ups.append(c) or SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=True)),
        )
        ok = swipe_controller(ctrl, (200, 300), (400, 300), duration_ms=100, end_hold_ms=100, sleep_fn=lambda _s: True)
        self.assertFalse(ok)
        self.assertEqual(ups, [0])

    def test_perform_safe_eat_waits_for_overeat_stale_toast_fade_without_double_z(self) -> None:
        frames = iter(["modal", "hud_toast", "hud_clear"])
        keys: list[int] = []
        clock = [0.0]

        def _sleep(s: float) -> None:
            clock[0] += s

        rt = SimpleNamespace(
            stopped=False,
            capture=lambda: next(frames, "hud_clear"),
            sleep=_sleep,
            press_key=lambda k, **kw: keys.append(k) or True,
            click_box=lambda _b, **kw: True,
            ocr=lambda frame=None, **kw: (
                [SimpleNamespace(text="现在还不是很饿", box=(400, 560, 180, 40)), SimpleNamespace(text="取消", box=(860, 410, 88, 46))]
                if frame == "modal"
                else []
            ),
            log=lambda *a, **kw: None,
        )
        fv = SimpleNamespace(
            is_hud_visible=lambda f: f != "modal",
            inspect=lambda f: FoodStatus(
                hud_visible=(f != "modal"),
                hunger_zero=False,
                food_configured=True,
                low_stamina_toast=(f == "hud_toast"),
            ),
        )
        with patch.object(food_mod.task_time, "monotonic", side_effect=lambda: clock[0]):
            ok, eaten, latest = perform_safe_eat(
                rt,
                fv,
                "hud_toast",
                max_attempts=2,
                poll_interval_s=0.25,
                stamina_toast_active_fn=lambda f: f == "hud_toast",
            )
        self.assertTrue(ok)
        self.assertEqual(eaten, 0)
        self.assertEqual(latest, "hud_clear")
        self.assertEqual(keys, [VK_Z])

    def test_fallback_eat_wires_stamina_toast_callback_across_actions(self) -> None:
        rt = _make_stub_runtime(find_text_fn=lambda *a, **kw: SimpleNamespace(text="没有力气"))
        fv = SimpleNamespace(ready=False)
        captured: list[object] = []

        def _fake_eat(_rt, _fv, _ref, **kw):
            cb = kw.get("stamina_toast_active_fn")
            captured.append(cb)
            self.assertTrue(callable(cb))
            assert cb is not None
            self.assertTrue(cb(np.zeros((10, 10, 3), dtype=np.uint8)))
            return (True, 1, None)

        with (
            patch.object(f_mod, "perform_safe_eat", side_effect=_fake_eat),
            patch.object(bf_mod, "perform_safe_eat", side_effect=_fake_eat),
            patch.object(cf_mod, "perform_safe_eat", side_effect=_fake_eat),
        ):
            f_mod.FishingAction()._try_fallback_eat(rt, fv, None, auto_eat=True, exhausted_recoveries=0, reason="low")
            bf_mod.BazaarBridgeFishingAction()._try_fallback_eat(rt, fv, None, auto_eat=True, reason="low")
            cf_mod.CoastalFishingAction()._try_fallback_eat(rt, fv, None, auto_eat=True, exhausted_recoveries=0, reason="low")
        self.assertEqual(len(captured), 3)

    def test_bazaar_same_other_cast_two_frame_dedup(self) -> None:
        a = BazaarOtherCastHit(kind="bobber", cx=500.0, cy=300.0, strength=0.9)
        b_near = BazaarOtherCastHit(kind="bobber", cx=560.0, cy=340.0, strength=0.88)
        b_far = BazaarOtherCastHit(kind="bobber", cx=700.0, cy=300.0, strength=0.88)
        b_diff_kind = BazaarOtherCastHit(kind="line", cx=505.0, cy=302.0, strength=0.88)

        action = bf_mod.BazaarBridgeFishingAction()
        self.assertTrue(action._same_other_cast(a, b_near))
        self.assertFalse(action._same_other_cast(a, b_far))
        self.assertFalse(action._same_other_cast(a, b_diff_kind))

        rt = _make_stub_runtime()
        fv = SimpleNamespace(tool_tab_ready=False)
        with patch.object(bf_mod, "detect_bazaar_other_player_cast", side_effect=[a, b_far]):
            self.assertIsNone(action._confirm_other_player_cast(rt, fv, np.zeros((10, 10, 3), dtype=np.uint8), side="near"))
        with patch.object(bf_mod, "detect_bazaar_other_player_cast", side_effect=[a, b_near]):
            self.assertEqual(action._confirm_other_player_cast(rt, fv, np.zeros((10, 10, 3), dtype=np.uint8), side="near"), b_near)


class TestFishingStaminaRetry(unittest.TestCase):
    def test_bazaar_retries_the_interrupted_fish_without_counting_a_miss(self) -> None:
        first = FishShadow(640.0, 260.0, 500, 40.0, (620, 245, 40, 30), 130.0)
        moved = FishShadow(665.0, 270.0, 490, 40.0, (645, 255, 40, 30), 140.0)
        other = FishShadow(720.0, 310.0, 500, 60.0, (700, 295, 40, 30), 170.0, is_gold=True)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        for failure in ("aim", "confirm", "bite"):
            with self.subTest(failure=failure):
                action = bf_mod.BazaarBridgeFishingAction()
                attempts: list[FishShadow] = []
                meals: list[bool] = []
                tired = False
                dialogue_open = False
                now = 0.0
                cast_started = 0.0

                def sleep(seconds):
                    nonlocal now
                    now += seconds

                def find_text(keywords, **_kwargs):
                    toast_up = tired and (failure != "bite" or now - cast_started >= 1.9)
                    return object() if toast_up and keywords == fv_mod.NO_STAMINA_KEYWORDS else None

                def aim(*_args, initial_target, **_kwargs):
                    nonlocal tired, cast_started
                    attempts.append(initial_target)
                    cast_started = now
                    tired = len(attempts) == 1
                    if tired and failure == "aim":
                        return cv_mod.AimResult("stamina", frame)
                    return cv_mod.AimResult("hit_cast", frame, (640, 260))

                def eat(*_args, pre_eat_ready_fn, pre_eat_settle_s, **_kwargs):
                    nonlocal tired, dialogue_open
                    meals.append(True)
                    tired = False
                    self.assertEqual(pre_eat_settle_s, 0.12)
                    dialogue_open = True
                    self.assertFalse(pre_eat_ready_fn(frame))
                    dialogue_open = False
                    self.assertTrue(pre_eat_ready_fn(frame))
                    return (True, 1, frame)

                real_finish = action._finish_cast_and_reel

                def finish(*args, **kwargs):
                    if len(attempts) == 1:
                        return real_finish(*args, **kwargs)
                    return ("caught", None)

                def detect(*_args, **_kwargs):
                    return [other, moved] if meals else [first]

                runtime = _make_stub_runtime(find_text_fn=find_text)
                runtime.capture = lambda: frame
                runtime.sleep = sleep
                adapter = SimpleNamespace(check=lambda: None, release=lambda: None)
                vision = SimpleNamespace(
                    tool_tab_ready=True,
                    is_tool_visible=lambda _frame: not tired or (failure == "bite" and now - cast_started >= 1.9),
                    detect_bite=lambda _frame: None,
                )
                detector = SimpleNamespace(detect=lambda _frame: object() if dialogue_open else None)
                food = SimpleNamespace(ready=False)
                reticle = SimpleNamespace(reticle_ready=False)
                sampler = SimpleNamespace(maybe_capture_lighting_shift=lambda _frame: None,
                                          submit=lambda *_a, **_kw: None)
                stats = Counter()

                with (
                    patch.object(bf_mod, "detect_bazaar_canal_fish", side_effect=detect),
                    patch.object(bf_mod, "aim_and_cast_reticle", side_effect=aim),
                    patch.object(bf_mod, "perform_safe_eat", side_effect=eat),
                    patch.object(
                        bf_mod, "retract_if_line_still_active", wraps=bf_mod.retract_if_line_still_active,
                    ) as retract_guard,
                    patch.object(bf_mod.task_time, "monotonic", side_effect=lambda: now),
                    patch.object(action, "_finish_cast_and_reel", side_effect=finish),
                    patch.object(action, "_pitch_to_top_down"),
                ):
                    outcome = action._fish_current_spot(
                        runtime, adapter, reticle, vision, detector, food, sampler,
                        side="north", spot_label="测试桥角", max_catches=1, catches=0, casts=0,
                        bite_timeout=10.0, reel_timeout=10.0, auto_eat=True,
                        record_harvest=False, avoid_competition=False,
                        harvest_counts=Counter(), stats=stats,
                    )

                self.assertEqual(attempts, [first, moved])
                self.assertEqual(meals, [True])
                retract_guard.assert_called_once_with(
                    runtime, adapter, vision, frame, retract_fn=bf_mod.retract_cast_and_wait,
                )
                self.assertEqual(outcome, ("stop", 1, 1, 1))
                self.assertEqual(stats["misses"], 0)

    def test_coastal_cast_wait_reports_exhaustion_separately_from_a_miss(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        now = 0.0

        def sleep(seconds):
            nonlocal now
            now += seconds

        def find_text(keywords, **_kwargs):
            return object() if now >= 1.9 and keywords == fv_mod.NO_STAMINA_KEYWORDS else None

        runtime = _make_stub_runtime(find_text_fn=find_text)
        runtime.capture = lambda: frame
        runtime.sleep = sleep
        vision = SimpleNamespace(
            tool_tab_ready=True, is_tool_visible=lambda _frame: now >= 1.9, detect_bite=lambda _frame: None,
        )
        with patch.object(cf_mod.task_time, "monotonic", side_effect=lambda: now):
            outcome, interruption = cf_mod.CoastalFishingAction()._finish_cast_and_reel(
                runtime, SimpleNamespace(), vision, SimpleNamespace(detect=lambda _frame: None),
                SimpleNamespace(ready=False), bite_timeout=10.0, reel_timeout=10.0,
                record_harvest=False, harvest_counts=Counter(), cast_idx=1,
            )
        self.assertEqual(outcome, "stamina")
        self.assertIs(interruption, frame)

    def test_reacquiring_a_missing_fish_does_not_fall_back_to_an_unrelated_target(self) -> None:
        original = FishShadow(640.0, 260.0, 500, 40.0, (620, 245, 40, 30), 130.0)
        distant = FishShadow(850.0, 300.0, 500, 40.0, (830, 285, 40, 30), 230.0)
        other_quality = FishShadow(650.0, 265.0, 500, 60.0, (630, 250, 40, 30), 140.0, is_gold=True)
        runtime = _make_stub_runtime()
        with patch.object(runtime, "capture", wraps=runtime.capture) as capture:
            result = cv_mod.reacquire_nearby_fish(runtime, original, lambda _frame: [distant, other_quality])
        self.assertIsNone(result)
        self.assertEqual(capture.call_count, 3)


class TestFishingRecastAfterRetraction(unittest.TestCase):
    def test_bazaar_recasts_at_the_moved_fish_before_resuming_patrol(self) -> None:
        first = FishShadow(495.0, 260.0, 500, 40.0, (475, 245, 40, 30), 180.0)
        moved = FishShadow(700.0, 300.0, 490, 40.0, (680, 285, 40, 30), 156.0)
        other = FishShadow(530.0, 270.0, 520, 64.0, (510, 255, 40, 30), 160.0, is_gold=True)
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)

        for reason in ("escape", "timeout", "repeated_timeout"):
            with self.subTest(reason=reason):
                action = bf_mod.BazaarBridgeFishingAction()
                targets: list[FishShadow] = []
                events = []
                cast_active = False
                retracted = False
                elapsed = 0.0

                def sleep(seconds):
                    nonlocal elapsed
                    elapsed += seconds

                def aim(*_args, initial_target, **_kwargs):
                    nonlocal cast_active
                    self.assertLess(len(targets), 2, "Only one in-place recast is allowed.")
                    targets.append(initial_target)
                    events.append("aim")
                    cast_active = True
                    return cv_mod.AimResult("hit_cast", frame, (495, 260))

                def retract(*_args, **_kwargs):
                    nonlocal cast_active, retracted
                    events.append("retract")
                    cast_active = False
                    retracted = True
                    return True

                def detect(*_args, **_kwargs):
                    if retracted:
                        return [other, moved]
                    return [moved] if cast_active else [first]

                real_finish = action._finish_cast_and_reel

                def finish(*args, **kwargs):
                    if len(targets) == 1 or reason == "repeated_timeout":
                        return real_finish(*args, **kwargs)
                    return ("caught", None)

                def resume_patrol(*_args, **_kwargs):
                    events.append("pitch")
                    if reason == "repeated_timeout":
                        runtime.stopped = True

                runtime = _make_stub_runtime()
                runtime.capture = lambda: frame
                runtime.sleep = sleep
                adapter = SimpleNamespace(check=lambda: None)
                vision = SimpleNamespace(
                    tool_tab_ready=True,
                    is_tool_visible=lambda _image: not cast_active,
                    detect_bite=lambda _image: None,
                )
                sampler = SimpleNamespace(
                    maybe_capture_lighting_shift=lambda _image: None,
                    submit=lambda *_a, **_kw: None,
                )
                stats = Counter()
                with (
                    patch.object(bf_mod.task_time, "monotonic", side_effect=lambda: elapsed),
                    patch.object(bf_mod, "aim_and_cast_reticle", side_effect=aim),
                    patch.object(bf_mod, "detect_bazaar_canal_fish", side_effect=detect),
                    patch.object(bf_mod, "segment_bazaar_canal", return_value=frame[:, :, 0]),
                    patch.object(bf_mod, "detect_bazaar_bobber",
                                 return_value=(495, 260) if reason == "escape" else None),
                    patch.object(bf_mod, "retract_cast_and_wait", side_effect=retract),
                    patch.object(action, "_finish_cast_and_reel", side_effect=finish),
                    patch.object(action, "_pitch_to_top_down", side_effect=resume_patrol),
                ):
                    outcome = action._fish_current_spot(
                        runtime, adapter, SimpleNamespace(reticle_ready=False), vision,
                        SimpleNamespace(detect=lambda _image: None), SimpleNamespace(ready=False), sampler,
                        side="north", spot_label="测试桥角", max_catches=1, catches=0, casts=0,
                        bite_timeout=8.0, reel_timeout=15.0, auto_eat=True, record_harvest=False,
                        avoid_competition=False, harvest_counts=Counter(), stats=stats,
                    )

                self.assertEqual(targets, [first, moved])
                self.assertEqual(events[:3], ["aim", "retract", "aim"])
                if reason == "repeated_timeout":
                    self.assertEqual(events, ["aim", "retract", "aim", "retract", "pitch"])
                    self.assertEqual(outcome, ("stopped", 0, 2, 0))
                    self.assertEqual(stats["misses"], 2)
                else:
                    self.assertEqual(outcome, ("stop", 1, 2, 0))
                    self.assertEqual(stats["escaped"], int(reason == "escape"))
                    self.assertEqual(stats["misses"], int(reason == "timeout"))

    def test_coastal_timeout_requires_visible_idle_hud_for_a_recast(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        for reverted, idle in ((True, True), (True, False), (False, False)):
            with self.subTest(reverted=reverted, idle=idle):
                now = 0.0
                tool_visible = False

                def sleep(seconds):
                    nonlocal now
                    now += seconds

                def retract(*_args, **_kwargs):
                    nonlocal tool_visible
                    tool_visible = idle
                    return reverted

                runtime = _make_stub_runtime()
                runtime.sleep = sleep
                runtime.capture = lambda: frame
                vision = SimpleNamespace(
                    tool_tab_ready=True, is_tool_visible=lambda _frame: tool_visible, detect_bite=lambda _frame: None,
                )
                with (
                    patch.object(cf_mod.task_time, "monotonic", side_effect=lambda: now),
                    patch.object(cf_mod, "retract_cast_and_wait", side_effect=retract) as take_in_line,
                ):
                    outcome, retry_frame = cf_mod.CoastalFishingAction()._finish_cast_and_reel(
                        runtime, SimpleNamespace(), vision, SimpleNamespace(detect=lambda _frame: None),
                        SimpleNamespace(ready=False), bite_timeout=8.0, reel_timeout=15.0,
                        record_harvest=False, harvest_counts=Counter(), cast_idx=1,
                    )
                take_in_line.assert_called_once()
                self.assertEqual(outcome, "miss")
                self.assertIs(retry_frame, frame if reverted and idle else None)


if __name__ == "__main__":
    unittest.main()
