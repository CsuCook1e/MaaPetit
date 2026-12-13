"""Unit tests for multi-style path tile & marker vision and standalone Path Auto-Fishing."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import cv2
import numpy as np

from maapetit.agent import fishing_stats as fs_mod
from maapetit.agent import path_tile_vision as ptv
from maapetit.agent.action import path_fishing as pf_mod


ROOT = Path(__file__).resolve().parents[1]


def _make_grass_canvas(h: int = 720, w: int = 1280, *, night: bool | str = False) -> np.ndarray:
    """Create a synthetic top-down grass canvas matching calibrated dusk, night, or deep_night grass BGR."""
    mode = night if isinstance(night, str) else ("night" if night else "day_dusk")
    if mode == "deep_night":
        bgr = (52, 88, 23)
    elif mode == "night":
        bgr = (36, 72, 32)
    else:
        bgr = (26, 74, 46)
    return np.full((h, w, 3), bgr, dtype=np.uint8)


def _draw_road_rect(
    img: np.ndarray,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    *,
    style: str,
    night: bool | str = False,
    with_inner_border: bool = True,
) -> None:
    mode = night if isinstance(night, str) else ("night" if night else "day_dusk")
    if style == "urban_asphalt":
        if mode == "deep_night":
            curb = (100, 68, 33)
            core = (86, 51, 25)
            stripe = (135, 96, 52)
        elif mode == "night":
            curb = (99, 69, 52)
            core = (101, 63, 50)
            stripe = (176, 134, 114)
        else:
            curb = (68, 56, 69)
            core = (67, 48, 62)
            stripe = (120, 105, 126)
    elif style == "retro_street":
        if mode == "deep_night":
            curb = (182, 126, 84)
            core = (124, 90, 91)
            stripe = (196, 138, 94)
        elif mode == "night":
            curb = (128, 100, 84)
            core = (92, 68, 86)
            stripe = (146, 120, 96)
        else:
            curb = (89, 76, 134)
            core = (73, 66, 136)
            stripe = (105, 92, 146)
    else:
        raise ValueError(style)

    cv2.rectangle(img, (x0, y0), (x1, y1), curb, thickness=-1)
    pad_c = 16
    if (x1 - x0) > 2 * pad_c and (y1 - y0) > 2 * pad_c:
        cv2.rectangle(img, (x0 + pad_c, y0 + pad_c), (x1 - pad_c, y1 - pad_c), core, thickness=-1)
    if with_inner_border and (x1 - x0) >= 160 and (y1 - y0) >= 120:
        cv2.rectangle(img, (x0 + 26, y0 + 26), (x1 - 26, y1 - 26), stripe, thickness=5)


def _draw_triangle_marker(img: np.ndarray, cx: int, cy: int, color_bgr: tuple[int, int, int], direction: str = "right", size: int = 14) -> None:
    if direction == "right":
        pts = np.array([[cx + size, cy], [cx - size, cy - size], [cx - size, cy + size]], dtype=np.int32)
    elif direction == "left":
        pts = np.array([[cx - size, cy], [cx + size, cy - size], [cx + size, cy + size]], dtype=np.int32)
    elif direction == "up":
        pts = np.array([[cx, cy - size], [cx - size, cy + size], [cx + size, cy + size]], dtype=np.int32)
    else:
        pts = np.array([[cx, cy + size], [cx - size, cy - size], [cx + size, cy - size]], dtype=np.int32)
    cv2.fillConvexPoly(img, pts, color_bgr)


def _draw_star_marker(img: np.ndarray, cx: int, cy: int, color_bgr: tuple[int, int, int], r_out: int = 19, r_in: int = 11) -> None:
    pts = []
    for k in range(10):
        ang = -np.pi / 2 + k * np.pi / 5
        r = r_out if k % 2 == 0 else r_in
        pts.append([int(round(cx + r * np.cos(ang))), int(round(cy + r * np.sin(ang)))])
    cv2.fillPoly(img, [np.array(pts, dtype=np.int32)], color_bgr)


class PathTileVisionTests(unittest.TestCase):
    def test_builtin_catalog_presets_and_custom_hsv_parsing(self) -> None:
        for key in ("urban_asphalt", "retro_street", "square_stone", "fan_stone"):
            self.assertIn(key, ptv.PATH_TILE_STYLES)

        multi = ptv.build_path_preset(path_tile="multi_road", task_tile="marker_any")
        self.assertEqual([s.name for s in multi.path_styles], ["urban_asphalt", "retro_street"])
        self.assertEqual(multi.task_mode, "road_marker")
        self.assertIsNotNone(multi.marker_filter)

        combo = ptv.build_path_preset(
            path_tile="urban_asphalt,retro_street",
            task_tile="marker_double_arrow",
            marker_colors=("pink",),
        )
        self.assertEqual(len(combo.path_styles), 2)
        assert combo.marker_filter is not None
        self.assertEqual(combo.marker_filter.shapes, ("double_arrow",))
        self.assertEqual(combo.marker_filter.colors, ("pink",))

        custom = ptv.build_path_preset(
            path_tile="custom",
            custom_path_hsv="165-12, 80-180, 70-220; 100-125, 60-150, 50-140",
            task_tile="tan_square",
        )
        self.assertEqual(len(custom.path_styles), 1)
        self.assertEqual(len(custom.path_styles[0].ranges), 2)
        self.assertEqual(custom.task_mode, "tile")

    def test_multi_width_asphalt_and_retro_roads_across_dusk_and_night_with_l_turns(self) -> None:
        for mode in ("day_dusk", "night", "deep_night"):
            for style in ("urban_asphalt", "retro_street"):
                for width_px, exp_tiles in ((100, 1), (210, 2), (320, 3)):
                    with self.subTest(lighting=mode, style=style, width_px=width_px):
                        img = _make_grass_canvas(night=mode)
                        half = width_px // 2
                        _draw_road_rect(
                            img,
                            640 - half,
                            140,
                            640 + half,
                            660,
                            style=style,
                            night=mode,
                            with_inner_border=(width_px >= 180),
                        )
                        self.assertEqual(ptv.detect_ambient_lighting_mode(img), mode)

                        preset = ptv.build_path_preset(path_tile=style)
                        cal = ptv.calibrate_path_lab_anchor(img, preset=preset)
                        self.assertIsNotNone(cal)
                        view = ptv.observe_path_forward_view(img, preset=preset, calibration=cal)
                        self.assertIsNotNone(view.rail_x)
                        assert view.rail_x is not None
                        self.assertAlmostEqual(view.rail_x, 640.0, delta=15.0)
                        self.assertEqual(view.estimated_width_tiles, exp_tiles)
                        self.assertGreater(view.under_foot_ratio, 0.85)
                        self.assertEqual(view.recommended_quarter_turns, 0)
                        self.assertFalse(view.at_dead_end)

                        # Cross-style rejection: asphalt should NOT match retro and vice versa.
                        other = "retro_street" if style == "urban_asphalt" else "urban_asphalt"
                        other_mask, _, _ = ptv.segment_path_and_markers(img, ptv.build_path_preset(path_tile=other))
                        self.assertLess(int(np.count_nonzero(other_mask)), 1500)

        # 90-degree RIGHT L-turn with a distracting parallel road on the left (must isolate active road!).
        img_turn = _make_grass_canvas(night=False)
        # Active 2-wide road ending just above player's feet and turning right (+east)
        _draw_road_rect(img_turn, 540, 370, 740, 660, style="urban_asphalt", night=False)
        _draw_road_rect(img_turn, 540, 370, 1120, 520, style="urban_asphalt", night=False)
        # Unconnected parallel road on the far left
        _draw_road_rect(img_turn, 180, 140, 360, 640, style="urban_asphalt", night=False)

        preset = ptv.build_path_preset(path_tile="urban_asphalt")
        view = ptv.observe_path_forward_view(img_turn, preset=preset)
        self.assertEqual(view.left_turn_px, 0)
        self.assertGreater(view.right_turn_px, 5000)
        self.assertEqual(view.recommended_quarter_turns, 1)

        # Dead-end detection when road ends under player's feet with no side arms.
        img_dead = _make_grass_canvas(night=False)
        _draw_road_rect(img_dead, 560, 405, 720, 660, style="retro_street", night=False)
        view_dead = ptv.observe_path_forward_view(img_dead, preset=ptv.build_path_preset(path_tile="retro_street"))
        self.assertTrue(view_dead.at_dead_end)
        self.assertEqual(view_dead.recommended_quarter_turns, 2)

    def test_colored_road_markers_shape_color_direction_and_offroad_rejection(self) -> None:
        # Dusk synthetic 3-wide asphalt with pink star, blue single-arrow, orange double-arrow,
        # plus an off-road yellow/orange flower on grass that MUST be rejected.
        img = _make_grass_canvas(night=False)
        _draw_road_rect(img, 460, 120, 820, 640, style="urban_asphalt", night=False)

        pink_bgr = (145, 95, 224)
        blue_bgr = (158, 122, 82)
        orange_bgr = (76, 148, 220)

        _draw_star_marker(img, 540, 220, pink_bgr)
        _draw_triangle_marker(img, 740, 220, blue_bgr, direction="up", size=16)
        # Double arrow (two twin right-pointing triangles spaced by 34px)
        _draw_triangle_marker(img, 520, 560, orange_bgr, direction="right", size=14)
        _draw_triangle_marker(img, 556, 560, orange_bgr, direction="right", size=14)
        # Off-road orange decoy on grass far outside road -> must NOT be detected!
        _draw_star_marker(img, 200, 420, orange_bgr)

        preset = ptv.build_path_preset(path_tile="urban_asphalt", task_tile="marker_any")
        road_mask, task_mask, markers = ptv.segment_path_and_markers(img, preset=preset)
        self.assertGreater(int(np.count_nonzero(road_mask)), 100000)
        self.assertGreater(int(np.count_nonzero(task_mask)), 500)

        found = {(m.color, m.shape) for m in markers}
        self.assertEqual(found, {("pink", "star"), ("blue", "arrow"), ("orange", "double_arrow")})
        dbl = next(m for m in markers if m.shape == "double_arrow")
        self.assertEqual(dbl.direction, "right")
        arr = next(m for m in markers if m.shape == "arrow")
        self.assertEqual(arr.direction, "up")
        # Off-road decoy at x=200 must never appear.
        self.assertTrue(all(m.center_xy[0] > 420 for m in markers))

        # Night lighting marker detection (cool moonlight shifts pink/blue/orange).
        img_n = _make_grass_canvas(night=True)
        _draw_road_rect(img_n, 460, 120, 820, 640, style="retro_street", night=True)
        _draw_star_marker(img_n, 540, 220, (162, 86, 156))  # night pink
        _draw_triangle_marker(img_n, 740, 220, (175, 115, 45), direction="up", size=16)  # night blue
        _draw_triangle_marker(img_n, 520, 560, (78, 114, 134), direction="right", size=14)  # night orange dbl
        _draw_triangle_marker(img_n, 556, 560, (78, 114, 134), direction="right", size=14)

        preset_n = ptv.build_path_preset(path_tile="retro_street", task_tile="marker_any")
        _, _, markers_n = ptv.segment_path_and_markers(img_n, preset=preset_n)
        self.assertEqual({(m.color, m.shape) for m in markers_n}, {("pink", "star"), ("blue", "arrow"), ("orange", "double_arrow")})


class PathFishingIntegrationTests(unittest.TestCase):
    def test_task_pipeline_i18n_and_stats_mode_registration(self) -> None:
        tasks_doc = json.loads((ROOT / "tasks" / "Fishing.json").read_text(encoding="utf-8"))
        task_names = [t["name"] for t in tasks_doc["task"]]
        # Existing coastal fishing stays intact; standalone path fishing is registered independently.
        self.assertIn("fishing_coastal", task_names)
        self.assertIn("fishing_path", task_names)

        path_task = next(t for t in tasks_doc["task"] if t["name"] == "fishing_path")
        self.assertEqual(path_task["entry"], "MaaPetit_PathFishing")
        self.assertIn("PathFishing_Route", path_task["option"])
        self.assertIn("PathFishing_TurnMode", path_task["option"])
        route_opt = tasks_doc["option"]["PathFishing_Route"]
        route_cases = {c["name"]: c for c in route_opt["cases"]}
        self.assertIn("tiles", route_cases)
        self.assertIn("line", route_cases)
        self.assertEqual(route_cases["tiles"]["option"], ["PathFishing_PathTile"])

        pipe_doc = json.loads((ROOT / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8"))
        self.assertIn("MaaPetit_PathFishing", pipe_doc)
        self.assertEqual(pipe_doc["MaaPetit_PathFishing"]["custom_action"], "maapetit.path_fishing")
        self.assertEqual(pipe_doc["MaaPetit_PathFishing"]["custom_action_param"]["route_style"], "tiles")

        zh = json.loads((ROOT / "resource" / "i18n" / "zh_cn.json").read_text(encoding="utf-8"))
        en = json.loads((ROOT / "resource" / "i18n" / "en_us.json").read_text(encoding="utf-8"))
        for key in (
            "task.fishing_path.label",
            "task.fishing_path.description",
            "option.PathFishing_Route.description",
            "option.PathFishing_Route.case.tiles",
            "option.PathFishing_PathTile.label",
            "option.PathFishing_PathTile.case.urban_asphalt",
            "option.PathFishing_PathTile.case.retro_street",
            "option.PathFishing_PathTile.case.multi_road",
            "option.PathFishing_TurnMode.label",
        ):
            self.assertIn(key, zh)
            self.assertIn(key, en)

        self.assertIn("path", fs_mod.VALID_MODES)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracker = fs_mod.FishingSessionTracker("path", root=root, min_flush_interval_s=0.0)
            tracker.record_catch("月亮鱼", casts=1)
            tracker.finish(status="completed")
            doc = json.loads(fs_mod.stats_path(root).read_text(encoding="utf-8"))
            self.assertIn("path", doc["totals"]["by_mode"])
            self.assertEqual(doc["totals"]["by_mode"]["path"]["catches"], 1)

    def test_pathside_water_excludes_paved_road_pixels(self) -> None:
        img = _make_grass_canvas(night=False)
        # Blue water on the left, urban asphalt path in the middle.
        img[100:620, 40:440] = (195, 130, 18)
        _draw_road_rect(img, 540, 100, 740, 640, style="urban_asphalt", night=False)
        road_mask, _, _ = ptv.segment_path_and_markers(img, ptv.build_path_preset(path_tile="urban_asphalt"))
        water, exclude = pf_mod._segment_pathside_water(img, road_mask, use_ai=False)
        self.assertGreater(int(np.count_nonzero(water)), 50000)
        # Road region must be 100% excluded from water mask.
        self.assertEqual(int(np.count_nonzero(cv2.bitwise_and(water, road_mask))), 0)
        self.assertGreater(int(np.count_nonzero(exclude)), int(np.count_nonzero(road_mask)))

    def test_path_fishing_action_patrol_aim_cancel_advance_catch_and_stop(self) -> None:
        straight_frame = _make_grass_canvas(night=False)
        _draw_road_rect(straight_frame, 580, 100, 700, 660, style="urban_asphalt", night=False, with_inner_border=False)

        far_fish = pf_mod.FishShadow(
            cx=920.0, cy=210.0, area_px=380, peak_contrast=24.0,
            box=(898, 186, 44, 48), dist_to_player=365.0, is_gold=False, source="inland_river",
        )
        near_fish = pf_mod.FishShadow(
            cx=860.0, cy=360.0, area_px=420, peak_contrast=88.0,
            box=(838, 336, 44, 48), dist_to_player=238.0, is_gold=True, source="ai_gold",
        )

        class _StubAdapter:
            bindings = {
                "forward": SimpleNamespace(kind="key", code=87),
                "left": SimpleNamespace(kind="key", code=65),
                "right": SimpleNamespace(kind="key", code=68),
            }

            def __init__(self) -> None:
                self.down_codes: list[int] = []

            def check(self) -> None:
                pass

            def wait(self, _s: float, *, restore: bool = False) -> None:
                pass

            def release(self) -> None:
                pass

            def release_key(self, _code: int) -> None:
                pass

            def release_mouse(self, _code: int) -> None:
                pass

            def _down(self, b) -> None:
                self.down_codes.append(b.code)

        class _StubRuntime:
            display_profile = pf_mod.DisplayProfile.WINDOWED
            capture_vertical_scale = 1.0

            def __init__(self, adapter: _StubAdapter) -> None:
                self._adapter = adapter
                self.controller = object()
                self.context = SimpleNamespace()
                self.stopped = False
                self.last_frame = straight_frame
                self.logs: list[str] = []

            def _foreground_input(self):
                return self._adapter

            def capture(self) -> np.ndarray:
                self._tick = getattr(self, "_tick", 0) + 1
                f = straight_frame.copy()
                # Simulate slight ground motion so static test frames don't trip walk-stall turnaround.
                f[350:360, 620:660] = (self._tick * 19) % 200
                self.last_frame = f
                return f

            def sleep(self, s: float) -> None:
                clock.advance(float(s))

            def log(self, msg: str, **_kw) -> None:
                self.logs.append(msg)

            def find_text(self, *_a, **_kw):
                return None

        class _Clock:
            def __init__(self) -> None:
                self.t = 100.0
            def advance(self, dt: float) -> None:
                self.t += max(0.0, dt)
            def __call__(self) -> float:
                return self.t

        clock = _Clock()
        adapter = _StubAdapter()
        rt = _StubRuntime(adapter)
        aim_calls: list[dict] = []
        fish_queue = [[far_fish], [far_fish, near_fish]]

        def _fake_detect_fish(_frame, _pm, **_kw):
            return list(fish_queue.pop(0)) if fish_queue else []

        def _fake_aim(_rt, _ad, _cv, _fv, **kw):
            aim_calls.append(kw)
            if len(aim_calls) == 1:
                return SimpleNamespace(status="cancelled", cancel_reason="out_of_range", frame=straight_frame)
            return SimpleNamespace(status="hit_cast", cancel_reason=None, frame=straight_frame)

        def _fake_reel(*_a, **_kw):
            return pf_mod.CastCaught(
                name="月亮鱼",
                rarity="gold",
                badge_bgr=None,
                is_radiant=False,
                is_new=True,
                stopped=False,
            )

        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            orig_tracker = pf_mod.FishingSessionTracker
            with (
                patch.object(pf_mod, "Runtime", return_value=rt),
                patch.object(pf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False)),
                patch.object(pf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
                patch.object(pf_mod, "FoodVision", return_value=SimpleNamespace(ready=False)),
                patch.object(pf_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(pf_mod.FishingSessionTracker, "try_detect_account", return_value=None),
                patch.object(pf_mod, "relative_camera", return_value=None),
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
                patch.object(pf_mod, "detect_pathside_fish_shadows", side_effect=_fake_detect_fish),
                patch.object(pf_mod, "aim_and_cast_reticle", side_effect=_fake_aim),
                patch.object(pf_mod, "finish_cast_and_reel", side_effect=_fake_reel),
                patch.object(pf_mod, "active_clock", return_value=clock),
                patch.object(pf_mod.task_time, "monotonic", side_effect=clock),
                patch.object(
                    pf_mod,
                    "FishingSessionTracker",
                    side_effect=lambda mode, **kw: orig_tracker(mode, root=tmp_root, min_flush_interval_s=0.0, **kw),
                ),
            ):
                argv = SimpleNamespace(
                    node_name="MaaPetit_PathFishing",
                    custom_action_param=json.dumps(
                        {"path_tile": "urban_asphalt", "max_catches": 1, "target_quality": "all"}
                    ),
                )
                res = pf_mod.PathFishingAction().run(SimpleNamespace(), argv)

            self.assertTrue(getattr(res, "success", bool(res)))
            self.assertEqual(len(aim_calls), 2)
            # First aim used strict patrol mode with water on right -> cancel toward left road.
            self.assertEqual(aim_calls[0]["mode"], "strict")
            self.assertEqual(aim_calls[0]["ocean_side"], "right")
            self.assertEqual(aim_calls[0]["cancel_direction"], "left")
            # Second aim skipped the spatially muted `far_fish` and locked onto `near_fish`!
            self.assertEqual(aim_calls[1]["initial_target"].cx, near_fish.cx)
            # Player walked along the path between the cancelled aim and the second aim.
            self.assertIn(87, adapter.down_codes)
            doc = json.loads(fs_mod.stats_path(tmp_root).read_text(encoding="utf-8"))
            self.assertEqual(doc["totals"]["by_mode"]["path"]["catches"], 1)
            self.assertEqual(doc["totals"]["by_mode"]["path"]["casts"], 1)

    def test_path_fishing_action_90_corner_and_dead_end_shuttle_then_stop(self) -> None:
        straight_f = _make_grass_canvas(night=False)
        _draw_road_rect(straight_f, 560, 120, 720, 660, style="retro_street", night=False)

        right_corner_f = _make_grass_canvas(night=False)
        _draw_road_rect(right_corner_f, 560, 380, 720, 660, style="retro_street", night=False)
        _draw_road_rect(right_corner_f, 560, 380, 1140, 520, style="retro_street", night=False)

        dead_end_f = _make_grass_canvas(night=False)
        _draw_road_rect(dead_end_f, 560, 410, 720, 660, style="retro_street", night=False)

        # Phase-driven frame supplier: startup -> 90° right corner -> continuous straight glide -> dead-end 180° turnaround -> stop
        phase = ["startup"]
        straight_frames_while_walking = [0]
        w_down_count = [0]
        w_up_count = [0]
        w_held = [False]

        class _StubAdapter:
            bindings = {
                "forward": SimpleNamespace(kind="key", code=87),
                "left": SimpleNamespace(kind="key", code=65),
                "right": SimpleNamespace(kind="key", code=68),
            }

            def check(self) -> None:
                pass

            def wait(self, _s: float, *, restore: bool = False) -> None:
                pass

            def release(self) -> None:
                if w_held[0]:
                    w_held[0] = False
                    w_up_count[0] += 1

            def release_key(self, code: int) -> None:
                if code == 87 and w_held[0]:
                    w_held[0] = False
                    w_up_count[0] += 1

            def release_mouse(self, _code: int) -> None:
                pass

            def _down(self, b) -> None:
                if b.code == 87:
                    w_held[0] = True
                    w_down_count[0] += 1

        class _StubRuntime:
            display_profile = pf_mod.DisplayProfile.WINDOWED
            capture_vertical_scale = 1.0

            def __init__(self) -> None:
                self._adapter = _StubAdapter()
                self.controller = object()
                self.context = SimpleNamespace()
                self.stopped = False
                self.last_frame = straight_f
                self.logs: list[str] = []
                self._startup_left = 4

            def _foreground_input(self):
                return self._adapter

            def capture(self) -> np.ndarray:
                if self._startup_left > 0:
                    self._startup_left -= 1
                    if self._startup_left == 0:
                        phase[0] = "corner"
                    return straight_f
                if phase[0] == "corner":
                    return right_corner_f
                if phase[0] == "dead_end":
                    return dead_end_f
                if w_held[0]:
                    straight_frames_while_walking[0] += 1
                    if straight_frames_while_walking[0] == 5:
                        phase[0] = "dead_end"
                    elif straight_frames_while_walking[0] >= 10:
                        self.stopped = True
                return straight_f

            def sleep(self, _s: float) -> None:
                pass

            def log(self, msg: str, **_kw) -> None:
                self.logs.append(msg)

            def find_text(self, *_a, **_kw):
                return None

        rt = _StubRuntime()
        cam_dx: list[int] = []

        def _on_cam(_c, dx, _dy, **_kw):
            cam_dx.append(int(dx))
            # Once camera completes a 90° or 180° turn, the road ahead is straight again.
            if abs(int(dx)) >= 120:
                phase[0] = "straight"

        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            orig_tracker = pf_mod.FishingSessionTracker
            with (
                patch.object(pf_mod, "Runtime", return_value=rt),
                patch.object(pf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False)),
                patch.object(pf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
                patch.object(pf_mod, "FoodVision", return_value=SimpleNamespace(ready=False)),
                patch.object(pf_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(pf_mod.FishingSessionTracker, "try_detect_account", return_value=None),
                patch.object(pf_mod, "relative_camera", side_effect=_on_cam),
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
                patch.object(pf_mod, "detect_pathside_fish_shadows", return_value=[]),
                patch.object(
                    pf_mod,
                    "FishingSessionTracker",
                    side_effect=lambda mode, **kw: orig_tracker(mode, root=tmp_root, min_flush_interval_s=0.0, **kw),
                ),
            ):
                argv = SimpleNamespace(
                    node_name="MaaPetit_PathFishing",
                    custom_action_param=json.dumps({"path_tile": "retro_street", "turn_mode": "shuttle"}),
                )
                res = pf_mod.PathFishingAction().run(SimpleNamespace(), argv)

        self.assertTrue(getattr(res, "success", bool(res)))
        self.assertTrue(any("右转" in m and "°" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("180° 掉头" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("转弯 1 次 / 掉头 1 次" in m for m in rt.logs), rt.logs)
        # Continuous key-held walking: 10 straight frames across 2 straight legs must only press W
        # once per straight leg (never releasing/re-pressing W on every frame!).
        self.assertGreaterEqual(straight_frames_while_walking[0], 10)
        self.assertLessEqual(w_down_count[0], 3)

    def test_trim_camera_yaw_uses_positive_skew_feedback_and_divergence_brake(self) -> None:
        action = pf_mod.PathFishingAction()
        preset = ptv.build_path_preset(path_tile="urban_asphalt")
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture=lambda: dummy_frame,
            sleep=lambda _s: None,
        )
        adapter = SimpleNamespace(check=lambda: None)
        sent_dx: list[int] = []

        # Converging sequence (+15° -> +4° -> +1.5°) must emit positive +dx and settle cleanly.
        skews_converge = [15.0, 4.0, 1.5]
        with (
            patch.object(pf_mod, "estimate_path_skew_deg", side_effect=lambda *_a, **_kw: skews_converge.pop(0)),
            patch.object(pf_mod, "relative_camera", side_effect=lambda _c, dx, _dy: sent_dx.append(int(dx))),
        ):
            final_skew = action._trim_camera_yaw(rt, adapter, preset, None, max_iters=3)
        self.assertEqual(final_skew, 1.5)
        self.assertEqual(len(sent_dx), 2)
        self.assertGreater(sent_dx[0], 0)
        self.assertGreater(sent_dx[1], 0)

        # Diverging sequence (-12° -> +28° at a multi-corner miter) must brake immediately on iter 2.
        sent_dx.clear()
        skews_diverge = [-12.0, 28.0, -30.0]
        with (
            patch.object(pf_mod, "estimate_path_skew_deg", side_effect=lambda *_a, **_kw: skews_diverge.pop(0)),
            patch.object(pf_mod, "relative_camera", side_effect=lambda _c, dx, _dy: sent_dx.append(int(dx))),
        ):
            action._trim_camera_yaw(rt, adapter, preset, None, max_iters=3)
        self.assertEqual(len(sent_dx), 1)
        self.assertLess(sent_dx[0], 0)

    def test_consecutive_z_bend_and_u_bend_ignore_incoming_back_leg(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # 1 step after turning Right 90°: old incoming leg still protrudes heavily to the right
        # below feet (`y = 452..540`), while the next Z-bend corner turns LEFT just ahead (`y = 365..445`).
        z_frame = _make_grass_canvas(night=False)
        _draw_road_rect(z_frame, 585, 365, 695, 560, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(z_frame, 695, 450, 1120, 560, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(z_frame, 220, 365, 585, 455, style="urban_asphalt", night=False, with_inner_border=False)

        v_z = ptv.observe_path_forward_view(
            z_frame, preset=preset, ignore_back_side="right", steps_since_turn=1
        )
        self.assertEqual(v_z.right_turn_px, 0)
        self.assertGreater(v_z.left_turn_px, 2500)
        self.assertEqual(v_z.recommended_quarter_turns, -1)

        # 1 step after turning Right 90° on a tight 1-tile U-bend: second Right 90° arm lies ahead (`y = 360..440`).
        u_frame = _make_grass_canvas(night=False)
        _draw_road_rect(u_frame, 585, 360, 695, 560, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(u_frame, 695, 452, 1120, 560, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(u_frame, 695, 360, 1120, 442, style="urban_asphalt", night=False, with_inner_border=False)

        v_u = ptv.observe_path_forward_view(
            u_frame, preset=preset, ignore_back_side="right", steps_since_turn=1
        )
        self.assertGreater(v_u.right_turn_px, 2500)
        self.assertEqual(v_u.recommended_quarter_turns, 1)

    def test_deep_night_lab_calibration_never_bleeds_into_river_cliff_shadow(self) -> None:
        # Deep-midnight grass background (`H~73, G > B > R`), asphalt road under feet, and dark cyan river cliff shadow.
        frame = np.full((720, 1280, 3), (48, 72, 22), dtype=np.uint8)
        frame[80:680, 575:695] = (104, 60, 33)  # deep-night urban asphalt (`Lab ≈ [65, 131, 102]`)
        frame[120:680, 700:860] = (69, 52, 10)  # deep-night river cliff shadow (`Lab ≈ [51, 121, 113]`)
        frame[120:680, 860:1120] = (74, 70, 14)  # deep-night open river water

        preset = ptv.build_path_preset(path_tile="urban_asphalt")
        cal = ptv.calibrate_path_lab_anchor(frame, preset=preset)
        self.assertIsNotNone(cal)
        pm, _, _ = ptv.segment_path_and_markers(frame, preset=preset, calibration=cal)
        # River cliff shadow & open water (`x >= 715`) must have 0 leaked road pixels!
        self.assertEqual(int(np.count_nonzero(pm[150:650, 715:1100])), 0)
        view = ptv.observe_path_forward_view(frame, preset=preset, calibration=cal)
        self.assertEqual(view.right_turn_px, 0)
        self.assertEqual(view.recommended_quarter_turns, 0)

    def test_consecutive_z_bends_merge_into_smooth_diagonal_wide_corridors(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        def _make_z_staircase_frame(axis_deg: float) -> np.ndarray:
            frame = _make_grass_canvas(night=False)
            ox, oy = 640.0, 452.0
            foreshorten = float(ptv.GRID_STEP_Y) / float(ptv.GRID_STEP_X)
            tile_px = 92.0
            rot = np.deg2rad(axis_deg - 45.0)
            cos_r, sin_r = float(np.cos(rot)), float(np.sin(rot))

            def _fill_tile(tu: float, tv: float) -> None:
                pts = []
                for u, v in ((tu - 0.5, tv - 0.5), (tu + 0.5, tv - 0.5), (tu + 0.5, tv + 0.5), (tu - 0.5, tv + 0.5)):
                    gx = (u * cos_r - v * sin_r) * tile_px
                    gy = (u * sin_r + v * cos_r) * tile_px
                    pts.append([int(round(ox + gx)), int(round(oy + gy * foreshorten))])
                cv2.fillConvexPoly(frame, np.array(pts, dtype=np.int32), (62, 58, 62))

            if abs(axis_deg) < 1e-3:
                for k in range(-3, 7):
                    _fill_tile(k - 0.5, -k)
                    _fill_tile(k + 0.5, -k)
            else:
                _draw_road_rect(frame, 594, 430, 686, 700, style="urban_asphalt", night=False, with_inner_border=False)
                for k in range(0, 7):
                    _fill_tile(k - 0.25, -k)
                    _fill_tile(k + 0.75, -k)
            return frame

        # 1) Camera already aligned along a consecutive Z-bend staircase (`0°` on screen):
        #    Merges into a wide corridor (`>= 145 px`) and keeps camera steady (`recommended_turn_deg == 0.0`).
        v0 = ptv.observe_path_forward_view(_make_z_staircase_frame(0.0), preset=preset)
        self.assertGreaterEqual(v0.corridor_width_px, 145.0)
        self.assertEqual(v0.recommended_turn_deg, 0.0)
        self.assertFalse(v0.at_dead_end)

        # 2) Entering diagonal Z-bend staircases along all 4 diagonal headings (`+45° / -45° / +135° / -135°`):
        #    Recommends a single diagonal turn matching the corridor axis instead of oscillating ±90°.
        for target_deg in (45.0, -45.0, 135.0, -135.0):
            vd = ptv.observe_path_forward_view(_make_z_staircase_frame(target_deg), preset=preset)
            self.assertFalse(vd.at_dead_end, f"target={target_deg}")
            self.assertAlmostEqual(vd.recommended_turn_deg, target_deg, delta=16.0, msg=f"target={target_deg}")

    def test_fish_detection_passes_pure_ai_results_without_opencv_override(self) -> None:
        frame = _make_grass_canvas(night=False)
        _draw_road_rect(frame, 580, 100, 700, 650, style="urban_asphalt", night=False, with_inner_border=False)
        frame[120:600, 120:520] = (165, 135, 22)
        cv2.ellipse(frame, (320, 340), (22, 12), 0, 0, 360, (55, 42, 8), -1)
        pm, _, _ = ptv.segment_path_and_markers(frame, ptv.build_path_preset(path_tile="urban_asphalt"))

        orig_seg = pf_mod._segment_pathside_water
        with (
            patch.object(pf_mod, "get_fish_detector", return_value=object()),
            patch.object(pf_mod, "detect_fish_shadows", return_value=[]),
            patch.object(pf_mod, "_segment_pathside_water", side_effect=lambda b, p, **kw: orig_seg(b, p, use_ai=False)),
        ):
            empty_hits = pf_mod.detect_pathside_fish_shadows(frame, pm, use_ai=True)
        self.assertEqual(empty_hits, [])

        ai_fish = pf_mod.FishShadow(
            cx=380.0, cy=360.0, area_px=340, peak_contrast=22.0,
            box=(362, 342, 36, 36), dist_to_player=276.0, is_gold=False, source="ai_fish",
        )
        with (
            patch.object(pf_mod, "get_fish_detector", return_value=object()),
            patch.object(pf_mod, "detect_fish_shadows", return_value=[ai_fish]),
            patch.object(pf_mod, "_segment_pathside_water", side_effect=lambda b, p, **kw: orig_seg(b, p, use_ai=False)),
        ):
            kept = pf_mod.detect_pathside_fish_shadows(frame, pm, use_ai=True)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0].cx, 380.0)

    def test_white_line_route_bridge_follows_line_z_jog_corner_and_end(self) -> None:
        # Construct tilled-soil (`BGR=(42, 68, 108)` -> brown H~16, S~152, V~108) + Stadium white line (`(235,235,235)`).
        def _base_soil_line_canvas() -> np.ndarray:
            return _make_grass_canvas(night=False)

        # 1) Straight white-line route -> turn_deg == 0.0, rail_x near 640
        f_straight = _base_soil_line_canvas()
        f_straight[95:680, 592:688] = (42, 68, 108)
        f_straight[95:680, 633:647] = (236, 236, 236)
        rm_s, v_s = pf_mod._observe_white_line_as_path_view(f_straight, steps_since_turn=5, back_side=None)
        self.assertGreater(int(np.count_nonzero(rm_s)), 5000)
        self.assertIsNotNone(v_s.rail_x)
        self.assertAlmostEqual(float(v_s.rail_x), 640.0, delta=8.0)
        self.assertEqual(v_s.recommended_turn_deg, 0.0)
        self.assertFalse(v_s.at_dead_end)

        # 2) 90° East corner at player feet -> recommended_turn_deg == +90.0
        f_corner = _base_soil_line_canvas()
        f_corner[410:680, 592:688] = (42, 68, 108)
        f_corner[402:498, 592:1120] = (42, 68, 108)
        f_corner[445:680, 633:647] = (236, 236, 236)
        f_corner[443:457, 633:1090] = (236, 236, 236)
        _, v_c = pf_mod._observe_white_line_as_path_view(f_corner, steps_since_turn=5, back_side=None)
        self.assertEqual(v_c.recommended_turn_deg, 90.0)
        self.assertFalse(v_c.at_dead_end)

        # 3) Dead-end white-line cap at feet -> at_dead_end == True, recommended_turn_deg == 180.0
        f_end = _base_soil_line_canvas()
        f_end[410:680, 592:688] = (42, 68, 108)
        f_end[448:680, 633:647] = (236, 236, 236)
        _, v_e = pf_mod._observe_white_line_as_path_view(f_end, steps_since_turn=5, back_side=None)
        self.assertTrue(v_e.at_dead_end)
        self.assertEqual(v_e.recommended_turn_deg, 180.0)

    def test_parallel_corridor_heading_and_continuous_yaw_servo(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        def _make_tilted_road(tilt_deg: float) -> np.ndarray:
            frame = _make_grass_canvas(night=False)
            ox, oy = 640.0, 452.0
            foreshorten = float(ptv.GRID_STEP_Y) / float(ptv.GRID_STEP_X)
            rad = np.deg2rad(tilt_deg)
            sin_t, cos_t = float(np.sin(rad)), float(np.cos(rad))
            # Road centerline extends forward along `(sin_t, -cos_t)` in world plane with half-width 65 px.
            nx, ny = cos_t * 65.0, sin_t * 65.0
            pts = []
            for s_fwd, side in ((-260.0, -1.0), (360.0, -1.0), (360.0, 1.0), (-260.0, 1.0)):
                gx = s_fwd * sin_t + side * nx
                gy = (-s_fwd * cos_t + side * ny) * foreshorten
                pts.append([int(round(ox + gx)), int(round(oy + gy))])
            cv2.fillConvexPoly(frame, np.array(pts, dtype=np.int32), (62, 58, 62))
            return frame

        # 1) Tilted straight roads (`+16°` leaning right, `-18°` leaning left, `0°` vertical):
        #    `heading_err_deg` and `choose_initial_path_turn_deg` match exact signed angle off camera UP!
        v_pos = ptv.observe_path_forward_view(_make_tilted_road(16.0), preset=preset)
        self.assertIsNotNone(v_pos.heading_err_deg)
        assert v_pos.heading_err_deg is not None
        self.assertAlmostEqual(v_pos.heading_err_deg, 16.0, delta=3.0)
        self.assertAlmostEqual(ptv.choose_initial_path_turn_deg(_make_tilted_road(16.0), preset=preset), 16.0, delta=3.5)

        v_neg = ptv.observe_path_forward_view(_make_tilted_road(-18.0), preset=preset)
        self.assertIsNotNone(v_neg.heading_err_deg)
        assert v_neg.heading_err_deg is not None
        self.assertAlmostEqual(v_neg.heading_err_deg, -18.0, delta=3.0)
        self.assertAlmostEqual(ptv.choose_initial_path_turn_deg(_make_tilted_road(-18.0), preset=preset), -18.0, delta=3.5)

        v_zero = ptv.observe_path_forward_view(_make_tilted_road(0.0), preset=preset)
        self.assertIsNotNone(v_zero.heading_err_deg)
        assert v_zero.heading_err_deg is not None
        self.assertAlmostEqual(v_zero.heading_err_deg, 0.0, delta=2.0)
        self.assertEqual(ptv.choose_initial_path_turn_deg(_make_tilted_road(0.0), preset=preset), 0.0)

        # 2) Continuous parallel yaw steering law:
        #    Deadband (`<= 1.8°`) stays 0; positive error turns right (`+dx`), negative turns left (`-dx`),
        #    active proportional gain responds briskly (`>= 80 px` at `10°`), sign flip damps cleanly,
        #    and Stanley cross-track bias (`foot_err_x`) steers gently back toward centerline.
        self.assertEqual(pf_mod._path_parallel_yaw_step(1.4, 0.0), 0)
        self.assertEqual(pf_mod._path_parallel_yaw_step(-1.6, 0.0), 0)
        self.assertLess(pf_mod._path_parallel_yaw_step(0.0, 0.0, foot_err_x=-30.0), 0)
        self.assertGreater(pf_mod._path_parallel_yaw_step(0.0, 0.0, foot_err_x=30.0), 0)
        dx_r = pf_mod._path_parallel_yaw_step(16.0, 16.0)
        dx_l = pf_mod._path_parallel_yaw_step(-16.0, -16.0)
        dx_damped = pf_mod._path_parallel_yaw_step(10.0, -10.0)
        dx_same = pf_mod._path_parallel_yaw_step(10.0, 10.0)
        self.assertGreater(dx_r, 120)
        self.assertLess(dx_l, -120)
        self.assertGreaterEqual(dx_same, 80)
        self.assertGreater(dx_same, dx_damped)
        self.assertGreater(dx_damped, 0)

    def test_sprint_downshifts_before_bend_backs_up_on_overshoot_and_skips_walking_ocr(self) -> None:
        # 1) Clear straight road -> approaching_bend == False, very_far_straight_px >= 1400
        open_straight = _make_grass_canvas(night=False)
        _draw_road_rect(open_straight, 560, 80, 720, 680, style="urban_asphalt", night=False, with_inner_border=False)
        preset = ptv.build_path_preset(path_tile="urban_asphalt")
        v_open = ptv.observe_path_forward_view(open_straight, preset=preset)
        self.assertFalse(v_open.approaching_bend)
        self.assertGreaterEqual(v_open.very_far_straight_px, 1400)

        # 2) Corner approaching 1.5 tiles ahead (road ends around y=220 and turns right) -> approaching_bend == True
        approaching_f = _make_grass_canvas(night=False)
        _draw_road_rect(approaching_f, 560, 210, 720, 680, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(approaching_f, 560, 210, 1140, 340, style="urban_asphalt", night=False, with_inner_border=False)
        v_app = ptv.observe_path_forward_view(approaching_f, preset=preset)
        self.assertTrue(v_app.approaching_bend)

        # 3) Corner at feet + post-brake overshot frame where the right turn arm is now BEHIND feet (`y = 450..560`)
        corner_f = _make_grass_canvas(night=False)
        _draw_road_rect(corner_f, 560, 380, 720, 680, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(corner_f, 560, 380, 1140, 510, style="urban_asphalt", night=False, with_inner_border=False)

        overshot_f = _make_grass_canvas(night=False)
        _draw_road_rect(overshot_f, 560, 445, 720, 690, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(overshot_f, 560, 465, 1140, 595, style="urban_asphalt", night=False, with_inner_border=False)

        clock_t = [100.0]
        sprint_state = [False]
        shift_taps = [0]
        back_taps = [0]
        ocr_while_walking = [0]
        w_held = [False]
        stage = ["open1"]
        open1_ticks = [0]
        post_turn_ticks = [0]

        class _StubAdapter:
            bindings = {
                "forward": SimpleNamespace(kind="key", code=87),
                "backward": SimpleNamespace(kind="key", code=83),
                "left": SimpleNamespace(kind="key", code=65),
                "right": SimpleNamespace(kind="key", code=68),
            }

            def check(self) -> None:
                pass

            def wait(self, s: float, *, restore: bool = False) -> None:
                clock_t[0] += float(s)

            def release(self) -> None:
                w_held[0] = False

            def release_key(self, code: int) -> None:
                if code == 87:
                    w_held[0] = False

            def release_mouse(self, _code: int) -> None:
                pass

            def _down(self, b) -> None:
                if b.code == 87:
                    w_held[0] = True
                elif b.code == pf_mod.VK_LSHIFT:
                    shift_taps[0] += 1
                    sprint_state[0] = not sprint_state[0]
                elif b.code == 83:
                    back_taps[0] += 1

        class _StubRuntime:
            display_profile = pf_mod.DisplayProfile.FULLSCREEN
            capture_vertical_scale = 0.9

            def __init__(self) -> None:
                self._adapter = _StubAdapter()
                self.controller = object()
                self.context = SimpleNamespace()
                self.stopped = False
                self.last_frame = open_straight
                self.logs: list[str] = []
                self._startup_left = 4

            def _foreground_input(self):
                return self._adapter

            def capture(self) -> np.ndarray:
                clock_t[0] += 0.12
                if self._startup_left > 0:
                    self._startup_left -= 1
                    return open_straight
                if stage[0] == "open1":
                    open1_ticks[0] += 1
                    if open1_ticks[0] == 2:
                        # User enables Sprint while walking on the open straight road.
                        sprint_state[0] = True
                    elif open1_ticks[0] >= 3:
                        stage[0] = "approaching"
                    return open_straight
                if stage[0] == "approaching":
                    stage[0] = "corner"
                    return approaching_f
                if stage[0] == "corner":
                    stage[0] = "overshot_brake"
                    return corner_f
                if stage[0] == "overshot_brake":
                    stage[0] = "post_turn"
                    return overshot_f
                post_turn_ticks[0] += 1
                if post_turn_ticks[0] >= 8:
                    self.stopped = True
                return open_straight

            def sleep(self, s: float) -> None:
                clock_t[0] += float(s)

            def log(self, msg: str, **_kw) -> None:
                self.logs.append(msg)

            def find_text(self, *_a, **_kw):
                if w_held[0]:
                    ocr_while_walking[0] += 1
                return None

        rt = _StubRuntime()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            orig_tracker = pf_mod.FishingSessionTracker
            with (
                patch.object(pf_mod, "Runtime", return_value=rt),
                patch.object(pf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False)),
                patch.object(pf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
                patch.object(pf_mod, "FoodVision", return_value=SimpleNamespace(ready=False)),
                patch.object(pf_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(pf_mod.FishingSessionTracker, "try_detect_account", return_value=None),
                patch.object(pf_mod, "relative_camera", return_value=None),
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
                patch.object(pf_mod, "detect_pathside_fish_shadows", return_value=[]),
                patch.object(pf_mod, "_is_path_sprinting", side_effect=lambda _f, _rt=None: sprint_state[0]),
                patch.object(pf_mod, "active_clock", return_value=lambda: clock_t[0]),
                patch.object(pf_mod.task_time, "monotonic", side_effect=lambda: clock_t[0]),
                patch.object(
                    pf_mod,
                    "FishingSessionTracker",
                    side_effect=lambda mode, **kw: orig_tracker(mode, root=tmp_root, min_flush_interval_s=0.0, **kw),
                ),
            ):
                argv = SimpleNamespace(
                    node_name="MaaPetit_PathFishing",
                    custom_action_param=json.dumps({"path_tile": "urban_asphalt"}),
                )
                res = pf_mod.PathFishingAction().run(SimpleNamespace(), argv)

        self.assertTrue(getattr(res, "success", bool(res)))
        # Must NEVER run blocking OCR while W is held down!
        self.assertEqual(ocr_while_walking[0], 0)
        # Must tap Shift once to downshift before corner, then tap Shift again to restore Sprint on open straightaway!
        self.assertGreaterEqual(shift_taps[0], 2, rt.logs)
        self.assertTrue(sprint_state[0])
        # Must tap S (`backward`) when the post-brake frame showed corner overshoot!
        self.assertGreaterEqual(back_taps[0], 1, rt.logs)

    def test_overdamped_lateral_pulse_and_offcenter_startup_alignment(self) -> None:
        # 1) Overdamped PWM pulse law: deadband stays idle; walk/sprint pulses stay strictly short
        #    and bounded (`<= 0.13s` walk / `<= 0.08s` sprint), with extra damping on sign flip.
        self.assertEqual(pf_mod._compute_lateral_pulse(12.0, 100.0, sprinting=False), (None, 0.0))
        self.assertEqual(pf_mod._compute_lateral_pulse(-13.5, 100.0, sprinting=True), (None, 0.0))
        side_w, dur_w = pf_mod._compute_lateral_pulse(42.0, 100.0, sprinting=False, last_err_x=42.0)
        side_s, dur_s = pf_mod._compute_lateral_pulse(42.0, 100.0, sprinting=True, last_err_x=42.0)
        side_flip, dur_flip = pf_mod._compute_lateral_pulse(42.0, 100.0, sprinting=False, last_err_x=-42.0)
        self.assertEqual((side_w, side_s, side_flip), ("right", "right", "right"))
        self.assertGreaterEqual(dur_w, 0.055)
        self.assertLessEqual(dur_w, 0.13)
        self.assertLessEqual(dur_s, 0.08)
        self.assertLess(dur_flip, dur_w)

        # 2) Off-center startup (`road centered at x=695`, player 55px left of road center):
        #    Must center with a bounded `D` sidestep BEFORE pressing `W`, and during walking never
        #    leave `A`/`D` latched across frames or oscillate `D -> A -> D`.
        offcenter_f = _make_grass_canvas(night=False)
        _draw_road_rect(offcenter_f, 645, 80, 745, 680, style="urban_asphalt", night=False, with_inner_border=False)
        centered_f = _make_grass_canvas(night=False)
        _draw_road_rect(centered_f, 590, 80, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)

        clock_t = [100.0]
        events: list[tuple[str, int, float]] = []
        held_lat: set[int] = set()
        lat_latched_on_capture = [0]
        centered_now = [False]
        walk_frames = [0]

        class _StubAdapter:
            bindings = {
                "forward": SimpleNamespace(kind="key", code=87),
                "backward": SimpleNamespace(kind="key", code=83),
                "left": SimpleNamespace(kind="key", code=65),
                "right": SimpleNamespace(kind="key", code=68),
            }

            def check(self) -> None:
                pass

            def wait(self, s: float, *, restore: bool = False) -> None:
                clock_t[0] += float(s)

            def release(self) -> None:
                held_lat.clear()

            def release_key(self, code: int) -> None:
                events.append(("up", code, clock_t[0]))
                held_lat.discard(code)
                if code == 68:
                    centered_now[0] = True

            def release_mouse(self, _code: int) -> None:
                pass

            def _down(self, b) -> None:
                events.append(("down", b.code, clock_t[0]))
                if b.code in (65, 68):
                    held_lat.add(b.code)

        class _StubRuntime:
            display_profile = pf_mod.DisplayProfile.WINDOWED
            capture_vertical_scale = 1.0

            def __init__(self) -> None:
                self._adapter = _StubAdapter()
                self.controller = object()
                self.context = SimpleNamespace()
                self.stopped = False
                self.last_frame = offcenter_f
                self.logs: list[str] = []

            def _foreground_input(self):
                return self._adapter

            def capture(self) -> np.ndarray:
                clock_t[0] += 0.15
                if held_lat:
                    lat_latched_on_capture[0] += 1
                if any(ev[0] == "down" and ev[1] == 87 for ev in events):
                    walk_frames[0] += 1
                    if walk_frames[0] == 2:
                        # Inject a single slight right-of-player drift mid-walk -> expects 1 short D pulse only!
                        centered_now[0] = False
                    elif walk_frames[0] >= 5:
                        self.stopped = True
                return centered_f if centered_now[0] else offcenter_f

            def sleep(self, s: float) -> None:
                clock_t[0] += float(s)

            def log(self, msg: str, **_kw) -> None:
                self.logs.append(msg)

            def find_text(self, *_a, **_kw):
                return None

        rt = _StubRuntime()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            orig_tracker = pf_mod.FishingSessionTracker
            with (
                patch.object(pf_mod, "Runtime", return_value=rt),
                patch.object(pf_mod, "FishingVision", return_value=SimpleNamespace(bite_ready=True, tool_tab_ready=False)),
                patch.object(pf_mod, "CoastalVision", return_value=SimpleNamespace(reticle_ready=True)),
                patch.object(pf_mod, "FoodVision", return_value=SimpleNamespace(ready=False)),
                patch.object(pf_mod, "ensure_fishing_rod_equipped", return_value=True),
                patch.object(pf_mod.FishingSessionTracker, "try_detect_account", return_value=None),
                patch.object(pf_mod, "relative_camera", return_value=None),
                patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
                patch.object(pf_mod, "detect_pathside_fish_shadows", return_value=[]),
                patch.object(pf_mod, "active_clock", return_value=lambda: clock_t[0]),
                patch.object(pf_mod.task_time, "monotonic", side_effect=lambda: clock_t[0]),
                patch.object(
                    pf_mod,
                    "FishingSessionTracker",
                    side_effect=lambda mode, **kw: orig_tracker(mode, root=tmp_root, min_flush_interval_s=0.0, **kw),
                ),
            ):
                argv = SimpleNamespace(
                    node_name="MaaPetit_PathFishing",
                    custom_action_param=json.dumps({"path_tile": "urban_asphalt"}),
                )
                res = pf_mod.PathFishingAction().run(SimpleNamespace(), argv)

        self.assertTrue(getattr(res, "success", bool(res)))
        # Lateral A/D must NEVER remain latched during any frame capture / ONNX pass!
        self.assertEqual(lat_latched_on_capture[0], 0)
        # First D press must happen BEFORE first W press (startup pre-walk centering).
        first_d = next(i for i, ev in enumerate(events) if ev[0] == "down" and ev[1] == 68)
        first_w = next(i for i, ev in enumerate(events) if ev[0] == "down" and ev[1] == 87)
        self.assertLess(first_d, first_w)
        # Zero ping-pong opposite A presses!
        self.assertEqual(sum(1 for ev in events if ev[0] == "down" and ev[1] == 65), 0)

    def test_one_wide_sprite_occlusion_bridging_and_front_first_startup_turn(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # 1) 1-wide (54px) deep-night asphalt road completely severed across `y=300..465` by player sprite:
        #    Must bridge cleanly across the sprite so `at_dead_end=False`, `ahead_path_px >= 5000`,
        #    `under_foot_ratio >= 0.50`, and startup keeps heading straight (`0°`).
        occ = _make_grass_canvas(night="deep_night")
        _draw_road_rect(occ, 613, 120, 667, 680, style="urban_asphalt", night="deep_night", with_inner_border=False)
        occ[300:465, 602:686] = (185, 165, 155)  # opaque player head/torso occluding 100% of road width
        v_occ = ptv.observe_path_forward_view(occ, preset=preset)
        self.assertFalse(v_occ.at_dead_end)
        self.assertGreaterEqual(v_occ.ahead_path_px, 5000)
        self.assertGreaterEqual(v_occ.under_foot_ratio, 0.50)
        self.assertEqual(ptv.choose_initial_path_turn_deg(occ, preset=preset), 0.0)

        # 2) True dead end (road stops under feet with zero pixels above head) must NOT be falsely bridged!
        dead = _make_grass_canvas(night="deep_night")
        _draw_road_rect(dead, 610, 445, 670, 680, style="urban_asphalt", night="deep_night", with_inner_border=False)
        v_dead = ptv.observe_path_forward_view(dead, preset=preset)
        self.assertTrue(v_dead.at_dead_end)
        self.assertGreater(abs(ptv.choose_initial_path_turn_deg(dead, preset=preset)), 145.0)

        # 3) Off-center straight-up 1-wide road (`x=730..810`, 130px right of player) with heavier lower pixels:
        #    Must anchor on road center and prefer front hemisphere (never turning +90° sideways or ±170° backwards!).
        off = _make_grass_canvas(night="deep_night")
        _draw_road_rect(off, 730, 120, 810, 680, style="urban_asphalt", night="deep_night", with_inner_border=False)
        off[300:440, 725:815] = (52, 88, 23)  # partial upper occlusion so rear leg has more pixels than front leg
        init_ang = ptv.choose_initial_path_turn_deg(off, preset=preset)
        self.assertLessEqual(abs(init_ang), 12.0, f"Unexpected startup spin {init_ang}° on off-center straight road")

    def test_dawn_asphalt_detection_and_perspective_rectified_heading(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # 1) Early-dawn (`04:00 AM`) misty lighting: grass sits on the `night`/`deep_night` boundary
        #    and asphalt shifts to cool teal-slate (`HSV~(101, 130, 88)`, `BGR~(88, 70, 44)`).
        #    Must detect full 1-wide road across BOTH grass modes while strictly rejecting dawn river,
        #    waterfall cliff, pink stone plaza, and pale deep-night stone plaza.
        for grass_bgr in ((43, 87, 32), (55, 86, 30)):  # night vs deep_night boundary grass
            dawn = np.full((720, 1280, 3), grass_bgr, dtype=np.uint8)
            dawn[80:690, 595:695] = (88, 70, 44)     # 04:04 dawn asphalt core
            dawn[80:690, 585:595] = (71, 64, 41)     # shadowed left dawn curbstone (H~96, B-G~7)
            dawn[80:690, 695:705] = (71, 64, 41)     # shadowed right dawn curbstone
            dawn[120:650, 180:460] = (92, 95, 42)    # dawn river water (H~89, B-G~-3)
            dawn[120:650, 780:940] = (82, 74, 38)    # dawn waterfall cliff (H~96, far from core)
            dawn[120:320, 960:1180] = (145, 132, 140)  # dawn pink stone plaza (S~23)
            dawn[360:650, 960:1180] = (141, 109, 100)  # deep-night left stone plaza (H~113, S~74)

            cal = ptv.calibrate_path_lab_anchor(dawn, preset=preset)
            self.assertIsNotNone(cal)
            pm, _, _ = ptv.segment_path_and_markers(dawn, preset=preset, calibration=cal)
            self.assertGreater(int(np.count_nonzero(pm[:, 580:710])), 40000)
            self.assertEqual(int(np.count_nonzero(pm[:, 180:460])), 0)   # river rejected
            self.assertEqual(int(np.count_nonzero(pm[:, 780:940])), 0)   # cliff rejected
            self.assertEqual(int(np.count_nonzero(pm[:, 960:1180])), 0)  # pink & pale stone plazas rejected

            v = ptv.observe_path_forward_view(dawn, preset=preset, calibration=cal, precomputed_path_mask=pm)
            self.assertFalse(v.at_dead_end)
            self.assertIsNotNone(v.foot_x)
            assert v.foot_x is not None
            self.assertAlmostEqual(v.foot_x, 645.0, delta=4.0)

        # 2) 3D top-down perspective rectification (`y_vp = -900`): an off-center parallel road
        #    (`x_foot = 560`, 80px left of player) converging toward `(640, -900)` must report
        #    `heading_err_deg ≈ 0.0°` (breaking the positive-feedback rightward yaw drift loop!).
        persp = np.full((720, 1280, 3), (43, 87, 32), dtype=np.uint8)
        for y in range(80, 690):
            cx = 640.0 + (560.0 - 640.0) * ((y + 900.0) / 1350.0)
            hw = 50.0 * ((y + 900.0) / 1350.0)
            persp[y, max(0, int(round(cx - hw))) : min(1280, int(round(cx + hw)))] = (88, 70, 44)
        v_p = ptv.observe_path_forward_view(persp, preset=preset)
        self.assertIsNotNone(v_p.heading_err_deg)
        assert v_p.heading_err_deg is not None
        self.assertLessEqual(abs(v_p.heading_err_deg), 1.5, f"Uncompensated perspective lean: {v_p.heading_err_deg}°")
        # Stanley cross-track yaw must then steer LEFT (`dx < 0`) to guide the player back onto `x=560`.
        assert v_p.foot_x is not None
        self.assertLess(
            pf_mod._path_parallel_yaw_step(v_p.heading_err_deg, 0.0, foot_err_x=v_p.foot_x - 640.0),
            0,
        )

    def test_midday_noon_asphalt_detection_and_sunlit_lighting_mode(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")
        # 12:00 PM noon river scene where emerald-teal water covers >55% of viewport (which would
        # pull a naive green median to H~67 / night) alongside bright sunlit lime-green grass strips.
        noon = np.full((720, 1280, 3), (102, 132, 72), dtype=np.uint8)  # sunlit teal-green river water
        noon[:, 460:585] = (58, 184, 112)   # bright sunlit lime-green grass left bank
        noon[:, 705:830] = (58, 184, 112)   # bright sunlit lime-green grass right bank
        noon[260:360, 480:565] = (56, 188, 152)  # sunlit yellow grass patch
        noon[80:690, 595:695] = (95, 109, 105)   # midday sunlit olive-charcoal asphalt core
        noon[80:690, 585:595] = (86, 110, 98)    # midday left curbstone
        noon[80:690, 695:705] = (86, 110, 98)    # midday right curbstone
        noon[:, 960:1030] = (232, 236, 224)      # waterfall white foam

        self.assertEqual(ptv.detect_ambient_lighting_mode(noon), "day_dusk")
        cal = ptv.calibrate_path_lab_anchor(noon, preset=preset)
        self.assertIsNotNone(cal)
        pm, _, _ = ptv.segment_path_and_markers(noon, preset=preset, calibration=cal)
        self.assertGreater(int(np.count_nonzero(pm[:, 580:710])), 45000)
        self.assertEqual(int(np.count_nonzero(pm[:, :460])), 0)      # left river rejected
        self.assertEqual(int(np.count_nonzero(pm[:, 460:575])), 0)   # sunlit + yellow grass rejected
        self.assertEqual(int(np.count_nonzero(pm[:, 835:])), 0)      # right river + white foam rejected
        v = ptv.observe_path_forward_view(noon, preset=preset, calibration=cal, precomputed_path_mask=pm)
        self.assertFalse(v.at_dead_end)
        self.assertIsNotNone(v.foot_x)
        assert v.foot_x is not None
        self.assertAlmostEqual(v.foot_x, 645.0, delta=4.0)

    def test_cropped_pure_pursuit_steering_keeps_fish_detection_full_width(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # 1) Road in middle (`x=590..690`), river extending all the way to far-left edge (`x=40..540`),
        #    with a road stripe drawn OUTSIDE the `[15%..85%]` steering crop (`x=40..130`) that must be
        #    ignored by `segment_path_for_steering`, while a fish shadow at far-left `x=110` MUST STILL
        #    be detected by uncropped `detect_pathside_fish_shadows`!
        frame = _make_grass_canvas(night=False)
        frame[120:620, 40:540] = (165, 135, 22)  # left river extending to x=40
        _draw_road_rect(frame, 590, 80, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(frame, 40, 120, 120, 620, style="urban_asphalt", night=False, with_inner_border=False)

        steer_mask, _ = ptv.segment_path_for_steering(frame, preset=preset)
        self.assertEqual(steer_mask.shape, (ptv.STEER_CANONICAL_H, ptv.STEER_CANONICAL_W))
        # Outside horizontal crop `[0..96)` & `[544..640)` is strictly 0 for steering speed!
        self.assertEqual(int(np.count_nonzero(steer_mask[:, : ptv.STEER_ROI_X0])), 0)
        self.assertEqual(int(np.count_nonzero(steer_mask[:, ptv.STEER_ROI_X1 :])), 0)

        # Full-width fish detection on a clean river extending to far-left edge (`x=200` / `x=185`,
        # inside cast reach `<= 470 px` from player `640, 450` and outside steering crop `[192..1088]`).
        river_frame = _make_grass_canvas(night=False)
        river_frame[120:640, 80:560] = (165, 135, 22)
        _draw_road_rect(river_frame, 590, 80, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)
        full_pm, _, _ = ptv.segment_path_and_markers(river_frame, preset=preset)
        edge_fish = pf_mod.FishShadow(
            cx=180.0, cy=450.0, area_px=340, peak_contrast=25.0,
            box=(162, 432, 36, 36), dist_to_player=460.0, is_gold=False, source="ai_fish",
        )
        orig_seg = pf_mod._segment_pathside_water
        with (
            patch.object(pf_mod, "get_fish_detector", return_value=object()),
            patch.object(pf_mod, "detect_fish_shadows", return_value=[edge_fish]),
            patch.object(pf_mod, "_segment_pathside_water", side_effect=lambda b, p, **kw: orig_seg(b, p, use_ai=False)),
        ):
            hits = pf_mod.detect_pathside_fish_shadows(river_frame, full_pm, use_ai=True)
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].cx, 180.0)

        # 2) Pure-Pursuit states: straight, off-center left, narrow 90° L-corner, overshot corner, and dead end.
        pp_straight = ptv.observe_path_pure_pursuit(river_frame, preset=preset)
        self.assertTrue(pp_straight.ahead_road_ok)
        self.assertFalse(pp_straight.need_pivot)
        self.assertFalse(pp_straight.at_dead_end)
        self.assertIsNotNone(pp_straight.steer_err_x)
        assert pp_straight.steer_err_x is not None
        self.assertLessEqual(abs(pp_straight.steer_err_x), pf_mod.PURE_PURSUIT_DEADBAND_PX)
        self.assertEqual(pf_mod._pure_pursuit_yaw_step(pp_straight.steer_err_x, 0.0), 0)

        off_left = _make_grass_canvas(night=False)
        _draw_road_rect(off_left, 510, 80, 610, 680, style="urban_asphalt", night=False, with_inner_border=False)
        pp_off = ptv.observe_path_pure_pursuit(off_left, preset=preset)
        self.assertIsNotNone(pp_off.steer_err_x)
        assert pp_off.steer_err_x is not None
        self.assertLess(pp_off.steer_err_x, -40.0)
        self.assertLess(pf_mod._pure_pursuit_yaw_step(pp_off.steer_err_x, 0.0), 0)

        l_corner = _make_grass_canvas(night=False)
        _draw_road_rect(l_corner, 590, 325, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(l_corner, 210, 305, 690, 405, style="urban_asphalt", night=False, with_inner_border=False)
        pp_corner = ptv.observe_path_pure_pursuit(l_corner, preset=preset)
        self.assertTrue(pp_corner.need_pivot)
        self.assertEqual(pp_corner.pivot_dir, -1)
        self.assertFalse(pp_corner.at_dead_end)

        overshot = _make_grass_canvas(night=False)
        _draw_road_rect(overshot, 590, 445, 690, 690, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(overshot, 590, 465, 1080, 565, style="urban_asphalt", night=False, with_inner_border=False)
        pp_over = ptv.observe_path_pure_pursuit(overshot, preset=preset)
        self.assertTrue(pp_over.need_pivot)
        self.assertFalse(pp_over.at_dead_end)
        self.assertIsNotNone(pp_over.corner_bar_dy)
        assert pp_over.corner_bar_dy is not None
        self.assertGreater(pp_over.corner_bar_dy, 16.0)

        dead = _make_grass_canvas(night=False)
        _draw_road_rect(dead, 590, 430, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)
        pp_dead = ptv.observe_path_pure_pursuit(dead, preset=preset)
        self.assertTrue(pp_dead.at_dead_end)
        self.assertFalse(pp_dead.need_pivot)

        # 3) Proportional Pure-Pursuit yaw law: sign-flip damping & brisk pivot step.
        dx_same = pf_mod._pure_pursuit_yaw_step(100.0, 100.0, pivoting=False)
        dx_flip = pf_mod._pure_pursuit_yaw_step(100.0, -100.0, pivoting=False)
        dx_piv = pf_mod._pure_pursuit_yaw_step(-220.0, 0.0, pivoting=True)
        self.assertGreater(dx_same, dx_flip)
        self.assertGreater(dx_flip, 0)
        self.assertLessEqual(dx_piv, -pf_mod.PIVOT_CHUNK_MAX_DX)

    def test_pr447_land_barrier_bobber_localization_and_hybrid_escape_watch(self) -> None:
        # 1) Land-barrier raycast: adjacent river allowed, second river across grass bridge & far peninsula rejected.
        water = np.zeros((720, 1280), dtype=np.uint8)
        water[140:620, 720:900] = 255   # adjacent right river (`land_span ≈ 80 px`)
        water[140:620, 990:1200] = 255  # second river separated by grass bank `x=900..990`
        water[140:620, 100:340] = 255   # far left pond behind wide grass peninsula (`land_span = 300 px > 210`)

        def _fish(cx: float, cy: float) -> pf_mod.FishShadow:
            return pf_mod.FishShadow(
                cx=cx, cy=cy, area_px=320, peak_contrast=26.0,
                box=(int(cx) - 18, int(cy) - 18, 36, 36),
                dist_to_player=float(np.hypot(cx - 640.0, cy - 450.0)),
                is_gold=False, source="ai_fish",
            )

        self.assertFalse(pf_mod._is_fish_separated_by_land_barrier(_fish(810.0, 420.0), water))
        self.assertTrue(pf_mod._is_fish_separated_by_land_barrier(_fish(1080.0, 420.0), water))
        self.assertTrue(pf_mod._is_fish_separated_by_land_barrier(_fish(240.0, 420.0), water))

        # 2) Cancel direction hint: ahead pulls down, left/right pulls back toward road.
        self.assertEqual(pf_mod._infer_path_cancel_hint(_fish(650.0, 260.0), 640.0), ("right", "down"))
        self.assertEqual(pf_mod._infer_path_cancel_hint(_fish(900.0, 320.0), 640.0), ("right", "left"))
        self.assertEqual(pf_mod._infer_path_cancel_hint(_fish(360.0, 320.0), 640.0), ("left", "right"))

        # 3) Real red-and-white bobber localization inside water mask (and [Z] food HUD slot exclusion).
        bob_frame = np.full((720, 1280, 3), (150, 125, 25), dtype=np.uint8)
        cv2.circle(bob_frame, (820, 360), 7, (25, 30, 235), -1)    # bright red top cap
        cv2.circle(bob_frame, (820, 372), 8, (240, 240, 240), -1)  # white lower body
        bob_xy = pf_mod._detect_pathside_bobber(bob_frame, water)
        self.assertIsNotNone(bob_xy)
        assert bob_xy is not None
        self.assertAlmostEqual(bob_xy[0], 820, delta=6)
        self.assertAlmostEqual(bob_xy[1], 360, delta=6)

        # A red-and-white soup bowl inside bottom-right `[Z]` food HUD slot (`(1080, 580)`) must NEVER match as bobber!
        food_only = np.full((720, 1280, 3), (150, 125, 25), dtype=np.uint8)
        cv2.circle(food_only, (1080, 580), 8, (25, 30, 235), -1)
        cv2.circle(food_only, (1080, 592), 9, (240, 240, 240), -1)
        self.assertIsNone(pf_mod._detect_pathside_bobber(food_only, water))

        # 4) Hybrid _PathBiteWatch: approaching fish is NOT aborted; drifted fish retracts early (~3.8s);
        #    and a single motionless fish triggers stationary escape after 8.5s + 4 checks.
        pts_box: list[list[tuple[float, float]]] = [[(965.0, 360.0)]]
        watch = pf_mod._PathBiteWatch(
            (810, 360),
            water_mask=water,
            fish_points_fn=lambda _f: pts_box[0],
        )
        # Before grace (2.6s) -> False
        self.assertFalse(watch.stalled(bob_frame, 102.0, 100.0))
        # Actively approaching from 145px -> 125px -> 108px -> NEVER aborts!
        pts_box[0] = [(965.0, 360.0)]
        self.assertFalse(watch.stalled(bob_frame, 102.8, 100.0))
        pts_box[0] = [(945.0, 360.0)]
        self.assertFalse(watch.stalled(bob_frame, 103.3, 100.0))
        pts_box[0] = [(928.0, 360.0)]
        self.assertFalse(watch.stalled(bob_frame, 103.8, 100.0))
        # Swims far away (`> 105 px`) for 3 checks -> triggers early escape!
        pts_box[0] = [(1050.0, 360.0)]
        self.assertFalse(watch.stalled(bob_frame, 104.3, 100.0))
        self.assertFalse(watch.stalled(bob_frame, 104.8, 100.0))
        self.assertTrue(watch.stalled(bob_frame, 105.3, 100.0))

        # Reset and verify stationary single fish near bobber after 8.5s triggers on 4th motionless check.
        watch.reset()
        pts_box[0] = [(845.0, 360.0)]
        self.assertFalse(watch.stalled(bob_frame, 108.6, 100.0))  # streak 1
        self.assertFalse(watch.stalled(bob_frame, 109.1, 100.0))  # streak 2
        self.assertFalse(watch.stalled(bob_frame, 109.6, 100.0))  # streak 3
        self.assertTrue(watch.stalled(bob_frame, 110.1, 100.0))   # streak 4 -> stalled!

    def test_sunlit_green_river_ai_fish_detection_and_second_road_barrier(self) -> None:
        # Sunlit daytime green river (`BGR=(88, 146, 84)`, same green hue as grass so HSV water = 0 px)
        # flanked by bright sunlit grass banks (`BGR=(58, 184, 112)`) and TWO parallel midday asphalt roads:
        # direct `FishDetectorAI.detect` must catch adjacent river fish while rejecting fish beyond the
        # second parallel paved road (`x=960..1040`)!
        frame = np.full((720, 1280, 3), (88, 146, 84), dtype=np.uint8)
        frame[:, 545:735] = (58, 184, 112)    # grass strip around player road
        frame[:, 930:1070] = (58, 184, 112)   # grass strip around second parallel road
        frame[80:680, 595:685] = (95, 109, 105)    # player's midday asphalt road
        frame[80:680, 960:1040] = (95, 109, 105)   # second parallel midday asphalt road
        pm, _, _ = ptv.segment_path_and_markers(frame, ptv.build_path_preset(path_tile="urban_asphalt"))
        self.assertGreater(int(np.count_nonzero(pm[:, 595:685])), 30000)
        self.assertGreater(int(np.count_nonzero(pm[:, 960:1040])), 30000)

        adj_left = SimpleNamespace(
            cx=365.0, cy=330.0, area_px=420, confidence=0.90, box=(345, 310, 40, 40), dist_to_player=300.0, is_gold=False
        )
        adj_right = SimpleNamespace(
            cx=835.0, cy=280.0, area_px=410, confidence=0.89, box=(815, 260, 40, 40), dist_to_player=259.0, is_gold=False
        )
        bottom_left = SimpleNamespace(
            cx=322.0, cy=680.0, area_px=430, confidence=0.82, box=(302, 660, 40, 40), dist_to_player=392.5, is_gold=False
        )
        beyond_road_near = SimpleNamespace(
            cx=1095.0, cy=450.0, area_px=400, confidence=0.88, box=(1075, 430, 40, 40), dist_to_player=455.0, is_gold=False
        )

        class _FakeFishAI:
            def detect(self, bgr, **kw):
                # Must pass `water_mask=None` when inland_seg is absent (never zero-gating sunlit green rivers!),
                # and unclipped bottom `max_y == bgr.shape[0]` so bottom-edge fish (`y=680`) are retained!
                assert kw.get("water_mask") is None
                assert kw.get("max_y") == bgr.shape[0]
                return [adj_left, adj_right, bottom_left, beyond_road_near]

        with patch.object(pf_mod, "get_fish_detector", return_value=_FakeFishAI()):
            kept = pf_mod.detect_pathside_fish_shadows(frame, pm, target_quality="all", use_ai=True)
        kept_xs = sorted(round(f.cx) for f in kept)
        self.assertEqual(kept_xs, [322, 365, 835])

        # Verify pipeline default bite_timeout matches PR #447 (20.0s for 5-fish school nibble/approach).
        common_json = json.loads((ROOT / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8"))
        self.assertEqual(common_json["MaaPetit_PathFishing"]["custom_action_param"]["bite_timeout"], 20.0)

    def test_foreground_wall_occlusion_guard_and_upcoming_corner_prearm(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # 1) Foreground cliff/wall hiding road under player's feet (`uf=0.00`), while TWO distant
        #    parallel roads sit at `x=280..360` and `x=920..1000` across open river ahead:
        #    Must return `ahead_road_ok=False`, `steer_err_x=None`, `need_pivot=False` (zero left-right wobble!).
        wall_occ = np.full((720, 1280, 3), (88, 146, 84), dtype=np.uint8)
        wall_occ[:, 235:405] = (58, 184, 112)
        wall_occ[:, 875:1045] = (58, 184, 112)
        wall_occ[80:430, 280:360] = (95, 109, 105)
        wall_occ[80:430, 920:1000] = (95, 109, 105)
        wall_occ[430:, :] = (58, 184, 112)  # tall raised foreground wall hiding the horizontal road under feet
        pp_wall = ptv.observe_path_pure_pursuit(wall_occ, preset=preset)
        self.assertEqual(pp_wall.under_foot_ratio, 0.0)
        self.assertFalse(pp_wall.ahead_road_ok)
        self.assertIsNone(pp_wall.steer_err_x)
        self.assertFalse(pp_wall.need_pivot)

        # 2) Approaching a 90° right L-corner ~1.8 tiles ahead (`y=220..310`):
        #    Must pre-arm `upcoming_corner_dir == +1` while keeping `need_pivot == False` until corner arrival.
        pre_f = _make_grass_canvas(night=False)
        _draw_road_rect(pre_f, 590, 220, 690, 680, style="urban_asphalt", night=False, with_inner_border=False)
        _draw_road_rect(pre_f, 590, 220, 1080, 315, style="urban_asphalt", night=False, with_inner_border=False)
        pp_pre = ptv.observe_path_pure_pursuit(pre_f, preset=preset)
        self.assertEqual(pp_pre.upcoming_corner_dir, 1)
        self.assertFalse(pp_pre.need_pivot)

        # 3) Post-U-turn 18°-tilted straightaway going UP-LEFT: `stair_pts` continuously tracks
        #    ahead -> `ahead_road_ok == True` and `need_pivot == False` (never triggers a bogus 3rd 90° turn!).
        tilted = _make_grass_canvas(night=False)
        pts = np.array([[610, 660], [705, 660], [505, 60], [410, 60]], dtype=np.int32)
        cv2.fillConvexPoly(tilted, pts, (62, 58, 62))
        pp_tilt = ptv.observe_path_pure_pursuit(tilted, preset=preset)
        self.assertTrue(pp_tilt.ahead_road_ok)
        self.assertFalse(pp_tilt.need_pivot)
        self.assertIsNotNone(pp_tilt.steer_err_x)
        assert pp_tilt.steer_err_x is not None
        self.assertLess(pp_tilt.steer_err_x, -25.0)

    def test_winter_snow_dusk_asphalt_rejects_snow_banks_dark_river_and_pond_fish(self) -> None:
        preset = ptv.build_path_preset(path_tile="urban_asphalt")

        # Real winter snow-island dusk scene (`17:10` captures):
        # - Pale lavender-white snow ground (`BGR=(144,124,126)`, `H~119, S~35, V~144`)
        # - Bright blue-shadow snow ledge (`BGR=(195,165,172)`)
        # - Dark moss-green dusk pond water (`BGR=(46,56,42)`, `H~65, S~64, V~56`)
        # - Dark teal fish shadow inside pond (`BGR=(65,58,46)`, `H~100, G-R=+12`)
        # - 1-wide dusk asphalt road (lit `BGR=(91,68,70)` + tree-shadowed `BGR=(80,45,42)`)
        # Must stay stably in `day_dusk` (never flipping to `night` from dark river pixels!),
        # keep BOTH lit & tree-shadowed asphalt, and keep ZERO false mask on snow or pond fish!
        snow_dusk = np.full((720, 1280, 3), (144, 124, 126), dtype=np.uint8)
        snow_dusk[100:650, 760:1180] = (46, 56, 42)     # dark moss-green dusk pond water
        snow_dusk[360:420, 860:950] = (65, 58, 46)      # fish shadow in pond (must NOT become road!)
        snow_dusk[80:220, 720:1180] = (195, 165, 172)   # bright snowy ledge beside pond
        snow_dusk[80:690, 595:685] = (91, 68, 70)       # 1-wide dusk asphalt road (lit)
        snow_dusk[80:240, 595:685] = (80, 45, 42)       # tree-shadowed upper dusk asphalt (`S~121, V~80`)

        self.assertEqual(ptv.detect_ambient_lighting_mode(snow_dusk), "day_dusk")
        cal = ptv.calibrate_path_lab_anchor(snow_dusk, preset=preset)
        self.assertIsNotNone(cal)
        pm, _, _ = ptv.segment_path_and_markers(snow_dusk, preset=preset, calibration=cal)
        self.assertGreater(int(np.count_nonzero(pm[80:240, 595:685])), 10000)   # tree-shadowed road kept
        self.assertGreater(int(np.count_nonzero(pm[240:680, 595:685])), 30000)  # lit road kept
        self.assertEqual(int(np.count_nonzero(pm[:, 100:560])), 0)              # left snow bank rejected
        self.assertEqual(int(np.count_nonzero(pm[:, 740:1180])), 0)             # pond, fish shadow & bright snow rejected

        pp = ptv.observe_path_pure_pursuit(snow_dusk, preset=preset, calibration=cal)
        self.assertTrue(pp.ahead_road_ok)
        self.assertFalse(pp.need_pivot)
        self.assertFalse(pp.at_dead_end)
        self.assertLessEqual(pp.lane_width_px, 110.0)


if __name__ == "__main__":
    unittest.main()
