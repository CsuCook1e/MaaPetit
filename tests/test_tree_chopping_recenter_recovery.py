"""Regression tests for Issue #1622: post-chop recentering diagnostics, focus-return settle,
and side-aware lateral recovery when the white line is lost after stepping onto a side spur.
"""
from __future__ import annotations

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass, field
from types import SimpleNamespace
from typing import Any, cast
import unittest
from unittest.mock import patch

import numpy as np

from maapetit.agent.action import tree_chopping as tc
from maapetit.agent.action import tree_chopping_line_route as route_mod
from maapetit.agent.action.tree_chopping_line_route import (
    _LateralRecoveryState,
    _backup_to_behind_tile,
    _recover_after_chop,
    run_line_route,
)
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation.line_route import (
    LINE_LOST_MAX,
    POST_CHOP_LATERAL_RECOVERY_MAX_STEPS,
    RAIL_OFF_ROAD_PX,
    LineAdvanceOutcome,
    LineFrameState,
    LineRouteNavigator,
    capture_settled_view,
    recenter_on_rail,
    recover_to_rail_from_side,
)
from maapetit.agent.tree_chopping.line import LineBranch, LineLight, LineRouteView
from maapetit.agent.tree_chopping.vision import ForwardChopTile, PLAYER_TILE_CENTER_XY

OX, OY = PLAYER_TILE_CENTER_XY


def _blank_frame() -> Frame:
    return np.zeros((720, 1280, 3), dtype=np.uint8)


def _mk_view(
    rail_x: float | None,
    *,
    ahead_px: float = 280.0,
    behind_px: float = 200.0,
    skew_deg: float | None = 0.0,
    leg_rows: int = 240,
    line_px: int = 8000,
    under_feet: bool = True,
    end_ahead: bool = False,
    branches: tuple[LineBranch, ...] = (),
    tiles: tuple[ForwardChopTile, ...] = (),
    resume_ahead_px: float | None = None,
) -> LineRouteView:
    if rail_x is None:
        return LineRouteView(
            rail_x=None,
            skew_deg=None,
            ahead_px=0.0,
            behind_px=0.0,
            branches=branches,
            end_ahead=False,
            hidden_ahead=resume_ahead_px is not None,
            line_px=line_px,
            under_feet=False,
            lighting="day",
            tiles=tiles,
            leg_rows=0,
            resume_ahead_px=resume_ahead_px,
        )
    return LineRouteView(
        rail_x=float(rail_x),
        skew_deg=skew_deg,
        ahead_px=float(ahead_px),
        behind_px=float(behind_px),
        branches=branches,
        end_ahead=end_ahead,
        hidden_ahead=False,
        line_px=line_px,
        under_feet=under_feet,
        lighting="day",
        tiles=tiles,
        leg_rows=leg_rows,
        resume_ahead_px=resume_ahead_px,
    )


@dataclass
class _StubRuntime:
    frames: list[Frame | None] = field(default_factory=list)
    default_frame: Frame = field(default_factory=_blank_frame)
    stopped: bool = False
    logs: list[str] = field(default_factory=list)
    sleeps: list[float] = field(default_factory=list)
    controller: object = field(default_factory=object)

    def capture(self) -> Frame | None:
        if self.frames:
            return self.frames.pop(0)
        return self.default_frame

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(float(seconds))

    def log(self, msg: str, *, detail: bool = False, **_kwargs: object) -> None:
        del detail
        self.logs.append(msg)


class _StubBinding:
    def __init__(self, name: str) -> None:
        self.kind = "key"
        self.code = name


class _StubBindings:
    def get(self, name: str) -> _StubBinding:
        return _StubBinding(name)


class _RecordingAdapter:
    """Minimal ForegroundInput-compatible recorder that translates holds into 2D movement."""

    def __init__(
        self,
        *,
        on_hold: Callable[[str, float], None] | None = None,
        generation: int = 0,
    ) -> None:
        self.bindings = _StubBindings()
        self.generation = generation
        self.holds: list[tuple[str, float]] = []
        self._active: list[str] = []
        self._on_hold = on_hold

    def check(self) -> None:
        return None

    def foreground(self) -> bool:
        return True

    def release(self) -> None:
        self._active.clear()

    def _down(self, binding: _StubBinding) -> None:
        self._active.append(binding.code)

    def release_key(self, code: str) -> None:
        if code in self._active:
            self._active.remove(code)

    def release_mouse(self, code: str) -> None:
        self.release_key(code)

    def wait(self, seconds: float, *, restore: bool = True) -> None:
        del restore
        for key in list(self._active):
            self.holds.append((key, float(seconds)))
            if self._on_hold is not None:
                self._on_hold(key, float(seconds))

    @contextmanager
    def pressed(self, action: str):
        binding = self.bindings.get(action)
        self._down(binding)
        try:
            yield
        finally:
            self.release_key(binding.code)


@dataclass
class _SimState:
    x: float = 0.0  # >0 = east of road, <0 = west of road
    y: float = 0.0  # increases forward along road; route ends at max_y
    facing: str = "north"
    chopped: bool = False
    transient_reads_left: int = 0
    pitch_calls: int = 0


class RecenterDiagnosticsTests(unittest.TestCase):
    def test_recenter_logs_distinct_reasons_on_empty_frame_missing_rail_and_within_threshold(self) -> None:
        callers: tuple[tuple[str, Callable[..., tuple[float | None, str | None]]], ...] = (
            (
                "tc._recenter_on_rail",
                lambda rt, ad, obs, **kw: tc._recenter_on_rail(rt, ad, None, None, observe=obs, **kw),
            ),
            (
                "lr.recenter_on_rail",
                lambda rt, ad, obs, **kw: recenter_on_rail(rt, ad, obs, **kw),
            ),
        )
        for fn_name, fn in callers:
            with self.subTest(fn=fn_name, case="empty_frame"):
                rt = _StubRuntime(frames=[None, None])
                ad = _RecordingAdapter()
                rail, moved = fn(rt, ad, lambda _f: _mk_view(float(OX)), log_tag="砍树后")
                self.assertEqual((rail, moved), (None, None))
                self.assertTrue(any("未获取到游戏画面" in m for m in rt.logs), rt.logs)
                self.assertEqual(ad.holds, [])

            with self.subTest(fn=fn_name, case="missing_rail"):
                rt = _StubRuntime()
                ad = _RecordingAdapter()
                rail, moved = fn(rt, ad, lambda _f: _mk_view(None), log_tag="砍树后")
                self.assertEqual((rail, moved), (None, None))
                self.assertTrue(any("未识别到主路/白线" in m for m in rt.logs), rt.logs)
                self.assertEqual(ad.holds, [])

            with self.subTest(fn=fn_name, case="within_threshold"):
                rt = _StubRuntime()
                ad = _RecordingAdapter()
                rail, moved = fn(rt, ad, lambda _f: _mk_view(float(OX) - 18.0), log_tag="砍树后")
                self.assertEqual((rail, moved), (float(OX) - 18.0, None))
                self.assertTrue(any("回正跳过" in m and "-18px" in m for m in rt.logs), rt.logs)
                self.assertEqual(ad.holds, [])

    def test_recenter_returns_none_not_stale_rail_when_rail_disappears_after_pulse(self) -> None:
        callers: tuple[tuple[str, Callable[..., tuple[float | None, str | None]]], ...] = (
            (
                "tc._recenter_on_rail",
                lambda rt, ad, obs, **kw: tc._recenter_on_rail(rt, ad, None, None, observe=obs, **kw),
            ),
            (
                "lr.recenter_on_rail",
                lambda rt, ad, obs, **kw: recenter_on_rail(rt, ad, obs, **kw),
            ),
        )
        for fn_name, fn in callers:
            with self.subTest(fn=fn_name):
                views = iter(
                    [
                        _mk_view(float(OX) - 80.0),  # Poll 1: off-road to east
                        _mk_view(float(OX) - 80.0),  # Poll 2: settled
                        _mk_view(None),  # Post-pulse Poll 1: rail vanished
                        _mk_view(None),  # Post-pulse Poll 2 (when retry_missing=True)
                    ]
                )
                rt = _StubRuntime()
                ad = _RecordingAdapter()
                rail, moved = fn(rt, ad, lambda _f: next(views), log_tag="砍树后", retry_missing=True)
                self.assertIsNone(rail)
                self.assertEqual(moved, "west")
                self.assertEqual([k for k, _ in ad.holds], ["left"])
                self.assertTrue(any("横移后未确认主路/白线" in m for m in rt.logs), rt.logs)

    def test_capture_settled_view_retry_missing_recovers_transient_none_and_rejects_stale_poll1(self) -> None:
        callers: tuple[tuple[str, Callable[..., Any]], ...] = (
            (
                "tc._capture_settled_view",
                lambda rt, obs, **kw: tc._capture_settled_view(rt, None, None, observe=obs, **kw),
            ),
            (
                "lr.capture_settled_view",
                lambda rt, obs, **kw: capture_settled_view(rt, obs, **kw),
            ),
        )
        for fn_name, fn in callers:
            with self.subTest(fn=fn_name, case="transient_missing_recovers"):
                views = iter([_mk_view(None), _mk_view(float(OX) - 60.0), _mk_view(float(OX) - 60.0)])
                rt = _StubRuntime()
                res = fn(rt, lambda _f: next(views), max_polls=3, retry_missing=True)
                self.assertIsNotNone(res)
                assert res is not None
                self.assertAlmostEqual(float(res[1].rail_x or 0.0), float(OX) - 60.0, delta=0.1)

            with self.subTest(fn=fn_name, case="stale_poll1_not_returned_when_poll2_loses_rail"):
                views = iter([_mk_view(float(OX) - 20.0), _mk_view(None)])
                rt = _StubRuntime()
                res = fn(rt, lambda _f: next(views), max_polls=2, retry_missing=True)
                self.assertIsNotNone(res)
                assert res is not None
                self.assertIsNone(res[1].rail_x)

            with self.subTest(fn=fn_name, case="default_retry_missing_false_stops_on_first_missing"):
                calls = 0

                def obs(_f: Frame) -> LineRouteView:
                    nonlocal calls
                    calls += 1
                    return _mk_view(None)

                rt = _StubRuntime()
                res = fn(rt, obs, max_polls=3)
                self.assertIsNotNone(res)
                self.assertEqual(calls, 1)

            with self.subTest(fn=fn_name, case="frame_none_then_valid_recovers_with_retry_missing"):
                rt = _StubRuntime(frames=[None, _blank_frame(), _blank_frame()])
                res = fn(rt, lambda _f: _mk_view(float(OX) - 45.0), max_polls=3, retry_missing=True)
                self.assertIsNotNone(res)
                assert res is not None
                self.assertAlmostEqual(float(res[1].rail_x or 0.0), float(OX) - 45.0, delta=0.1)

            with self.subTest(fn=fn_name, case="frame_valid_then_none_drops_stale_poll1_with_retry_missing"):
                rt = _StubRuntime(frames=[_blank_frame(), None])
                res = fn(rt, lambda _f: _mk_view(float(OX) - 20.0), max_polls=2, retry_missing=True)
                self.assertIsNone(res)

            with self.subTest(fn=fn_name, case="stopped_mid_poll_exits_without_extra_polls"):
                calls = 0
                rt = _StubRuntime()

                def obs_stop(_f: Frame) -> LineRouteView:
                    nonlocal calls
                    calls += 1
                    rt.stopped = True
                    return _mk_view(float(OX) - 40.0)

                res = fn(rt, obs_stop, max_polls=3, retry_missing=True)
                self.assertIsNotNone(res)
                self.assertEqual(calls, 1)
                self.assertEqual(rt.sleeps, [])

    def test_recenter_suppresses_skip_log_when_stopped_while_off_road(self) -> None:
        callers: tuple[tuple[str, Callable[..., tuple[float | None, str | None]]], ...] = (
            (
                "tc._recenter_on_rail",
                lambda rt, ad, obs, **kw: tc._recenter_on_rail(rt, ad, None, None, observe=obs, **kw),
            ),
            (
                "lr.recenter_on_rail",
                lambda rt, ad, obs, **kw: recenter_on_rail(rt, ad, obs, **kw),
            ),
        )
        for fn_name, fn in callers:
            with self.subTest(fn=fn_name):
                rt = _StubRuntime()
                ad = _RecordingAdapter()
                calls = 0

                def obs(_f: Frame) -> LineRouteView:
                    nonlocal calls
                    calls += 1
                    if calls >= 2:
                        rt.stopped = True
                    return _mk_view(float(OX) - 80.0)

                rail, moved = fn(rt, ad, obs, log_tag="砍树后")
                self.assertAlmostEqual(float(rail or 0.0), float(OX) - 80.0, delta=0.1)
                self.assertIsNone(moved)
                self.assertEqual(ad.holds, [])
                self.assertFalse(any("回正跳过" in m for m in rt.logs), rt.logs)

    def test_backup_to_behind_tile_clears_stale_rail_and_preserves_facing_on_recenter_rail_loss(self) -> None:
        rt = _StubRuntime()
        ad = _RecordingAdapter()
        nav = LineRouteNavigator()
        nav.prev_rail_x = float(OX)
        behind = ForwardChopTile((float(OX) + 90.0, float(OY) + 95.0), 90.0, 95.0, "east", 2600, 680, 760)
        init_view = _mk_view(float(OX), tiles=(behind,))

        # Post-backup settled view sees off-road rail (OX - 80) and the tile now at dy=0.
        backed_tile = ForwardChopTile((float(OX) + 10.0, float(OY)), 10.0, 0.0, "east", 2600, 600, 680)
        backed_view = _mk_view(float(OX) - 80.0, tiles=(backed_tile,))
        # Pre-chop recenter observes OX - 80 twice, pulses left, then loses the rail (None).
        line_views = iter([_mk_view(float(OX) - 80.0), _mk_view(float(OX) - 80.0), _mk_view(None), _mk_view(None)])

        res = _backup_to_behind_tile(
            cast(Any, rt),
            cast(Any, ad),
            nav,
            _blank_frame(),
            init_view,
            behind,
            [behind],
            [],
            [],
            200.0,
            {"west": -1e9, "east": -1e9},
            observe=lambda _f: backed_view,
            observe_line_only=lambda _f: next(line_views, _mk_view(None)),
        )
        self.assertIsNotNone(res.ready_tile)
        self.assertIsNone(res.rail_x)
        self.assertIsNone(nav.prev_rail_x)
        self.assertEqual(res.facing_side, "west")
        self.assertIn("left", [k for k, _ in ad.holds])


class SideAwareLateralRecoveryTests(unittest.TestCase):
    def test_recover_to_rail_from_east_and_west_spurs_steps_toward_road(self) -> None:
        for chop_side, expected_key, expected_dir, start_x in (
            ("east", "left", "west", 190.0),   # 190 px east of road (> LEG_SEARCH_HALF_W=170)
            ("west", "right", "east", -190.0),  # 190 px west of road
        ):
            with self.subTest(chop_side=chop_side):
                pos_x = [start_x]

                def on_hold(key: str, dur: float) -> None:
                    # Simulate turning + lateral walk (~300 px/s + 25 px glide).
                    move = 25.0 + 300.0 * max(0.0, dur - 0.08)
                    if key == "left":
                        pos_x[0] -= move
                    elif key == "right":
                        pos_x[0] += move

                def obs(_f: Frame) -> LineRouteView:
                    # Road is at x=0; only visible when |pos_x| <= 170 px (matches LEG_SEARCH_HALF_W).
                    if abs(pos_x[0]) > 170.0:
                        return _mk_view(None)
                    return _mk_view(float(OX) - pos_x[0])

                rt = _StubRuntime()
                ad = _RecordingAdapter(on_hold=on_hold)
                rail, moved, steps = tc._recover_to_rail_from_side(
                    cast(Any, rt),
                    cast(Any, ad),
                    None,
                    None,
                    chop_side=chop_side,
                    observe=obs,
                )
                self.assertIsNotNone(rail)
                assert rail is not None
                self.assertLessEqual(abs(rail - float(OX)), tc.RAIL_OFF_ROAD_PX)
                self.assertEqual(moved, expected_dir)
                self.assertGreaterEqual(steps, 1)
                self.assertLessEqual(steps, tc.POST_CHOP_LATERAL_RECOVERY_MAX_STEPS)
                self.assertTrue(all(k == expected_key for k, _ in ad.holds), ad.holds)
                self.assertFalse(any(k == "backward" for k, _ in ad.holds), ad.holds)

    def test_recover_to_rail_from_side_is_bounded_when_line_never_reappears(self) -> None:
        rt = _StubRuntime()
        ad = _RecordingAdapter()
        rail, moved, steps = tc._recover_to_rail_from_side(
            cast(Any, rt),
            cast(Any, ad),
            None,
            None,
            chop_side="east",
            observe=lambda _f: _mk_view(None),
            max_steps=3,
        )
        self.assertIsNone(rail)
        self.assertEqual(moved, "west")
        self.assertEqual(steps, 3)
        self.assertEqual([k for k, _ in ad.holds], ["left", "left", "left"])
        self.assertTrue(any("连续横移 3 步后仍未看到" in m for m in rt.logs), rt.logs)

    def test_recover_to_rail_from_side_suppresses_exhaustion_log_when_stopped(self) -> None:
        rt = _StubRuntime()

        def stop_on_hold(_key: str, _dur: float) -> None:
            rt.stopped = True

        ad = _RecordingAdapter(on_hold=stop_on_hold)
        rail, moved, steps = tc._recover_to_rail_from_side(
            cast(Any, rt),
            cast(Any, ad),
            None,
            None,
            chop_side="east",
            observe=lambda _f: _mk_view(None),
            max_steps=3,
        )
        self.assertIsNone(rail)
        self.assertEqual(moved, "west")
        self.assertEqual(steps, 1)
        self.assertFalse(any("连续横移" in m for m in rt.logs), rt.logs)

    def test_recover_to_rail_from_side_single_source_in_navigation_line_route(self) -> None:
        pos_x = [190.0]

        def on_hold(key: str, dur: float) -> None:
            move = 25.0 + 300.0 * max(0.0, dur - 0.08)
            if key == "left":
                pos_x[0] -= move

        def obs(_f: Frame) -> LineRouteView:
            return _mk_view(None) if abs(pos_x[0]) > 170.0 else _mk_view(float(OX) - pos_x[0])

        rt = _StubRuntime()
        ad = _RecordingAdapter(on_hold=on_hold)
        rail, moved, steps = recover_to_rail_from_side(
            cast(Any, rt),
            cast(Any, ad),
            obs,
            chop_side="east",
        )
        self.assertIsNotNone(rail)
        assert rail is not None
        self.assertLessEqual(abs(rail - float(OX)), RAIL_OFF_ROAD_PX)
        self.assertEqual(moved, "west")
        self.assertGreaterEqual(steps, 1)

    def test_recover_after_chop_only_arms_pending_return_side_when_off_road_or_unconfirmed(self) -> None:
        nav = LineRouteNavigator()
        with self.subTest(case="confirmed_on_road_skip_does_not_arm_return_side"):
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rec = _LateralRecoveryState()
            res = _recover_after_chop(
                cast(Any, rt),
                cast(Any, ad),
                nav,
                chop_side="east",
                chop_gen_before=0,
                loop_focus_gen=0,
                will_stop_after_chop=False,
                align_camera=False,
                observe_line_only=lambda _f: _mk_view(float(OX) - 15.0),
                recovery=rec,
            )
            self.assertAlmostEqual(float(res.final_rail or 0.0), float(OX) - 15.0, delta=0.1)
            self.assertIsNone(res.moved_side)
            self.assertIsNone(rec.return_side)
            self.assertEqual(rec.return_budget, 0)

        with self.subTest(case="off_road_recenter_skip_arms_return_side_toward_road"):
            # 40 px is > RAIL_OFF_ROAD_PX (34) and <= RECENTER_MIN_OFFSET_PX (45): skipped, but off-road!
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rec = _LateralRecoveryState()
            res = _recover_after_chop(
                cast(Any, rt),
                cast(Any, ad),
                nav,
                chop_side="east",
                chop_gen_before=0,
                loop_focus_gen=0,
                will_stop_after_chop=False,
                align_camera=False,
                observe_line_only=lambda _f: _mk_view(float(OX) - 40.0),
                recovery=rec,
            )
            self.assertAlmostEqual(float(res.final_rail or 0.0), float(OX) - 40.0, delta=0.1)
            self.assertIsNone(res.moved_side)
            self.assertEqual(rec.return_side, "west")
            self.assertEqual(rec.return_budget, 2)

        with self.subTest(case="partial_recenter_still_off_road_arms_return_side_toward_road"):
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rec = _LateralRecoveryState()
            with patch(
                "maapetit.agent.action.tree_chopping_line_route.recenter_on_rail",
                return_value=(float(OX) + 42.0, "east"),
            ):
                res = _recover_after_chop(
                    cast(Any, rt),
                    cast(Any, ad),
                    nav,
                    chop_side="west",
                    chop_gen_before=0,
                    loop_focus_gen=0,
                    will_stop_after_chop=False,
                    align_camera=False,
                    observe_line_only=lambda _f: _mk_view(float(OX) + 42.0),
                    recovery=rec,
                )
            self.assertAlmostEqual(float(res.final_rail or 0.0), float(OX) + 42.0, delta=0.1)
            self.assertEqual(rec.return_side, "east")
            self.assertEqual(rec.return_budget, 2)

        with self.subTest(case="unrecovered_missing_rail_arms_remaining_budget"):
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rec = _LateralRecoveryState()
            with (
                patch(
                    "maapetit.agent.action.tree_chopping_line_route.recenter_on_rail",
                    return_value=(None, None),
                ),
                patch(
                    "maapetit.agent.action.tree_chopping_line_route.recover_to_rail_from_side",
                    return_value=(None, "west", 1),
                ),
            ):
                res = _recover_after_chop(
                    cast(Any, rt),
                    cast(Any, ad),
                    nav,
                    chop_side="east",
                    chop_gen_before=0,
                    loop_focus_gen=0,
                    will_stop_after_chop=False,
                    align_camera=False,
                    observe_line_only=lambda _f: _mk_view(None),
                    recovery=rec,
                )
            self.assertIsNone(res.final_rail)
            self.assertEqual(rec.return_side, "west")
            self.assertEqual(rec.return_budget, POST_CHOP_LATERAL_RECOVERY_MAX_STEPS - 1)

    def test_recover_to_rail_from_side_prefers_already_moved_side(self) -> None:
        pos_x = [-190.0]  # Road lies EAST (+x), matching already_moved_side="east" despite chop_side="east".

        def on_hold(key: str, dur: float) -> None:
            move = 25.0 + 300.0 * max(0.0, dur - 0.08)
            if key == "right":
                pos_x[0] += move
            elif key == "left":
                pos_x[0] -= move

        def obs(_f: Frame) -> LineRouteView:
            if abs(pos_x[0]) > 170.0:
                return _mk_view(None)
            return _mk_view(float(OX) - pos_x[0])

        rt = _StubRuntime()
        ad = _RecordingAdapter(on_hold=on_hold)
        rail, moved, steps = tc._recover_to_rail_from_side(
            cast(Any, rt),
            cast(Any, ad),
            None,
            None,
            chop_side="east",
            already_moved_side="east",
            observe=obs,
        )
        self.assertIsNotNone(rail)
        assert rail is not None
        self.assertLessEqual(abs(rail - float(OX)), tc.RAIL_OFF_ROAD_PX)
        self.assertEqual(moved, "east")
        self.assertGreaterEqual(steps, 1)
        self.assertTrue(all(k == "right" for k, _ in ad.holds), ad.holds)

    def test_recover_to_rail_from_side_reverses_direction_and_adds_turn_when_road_spotted_on_other_side(self) -> None:
        step_s = 0.20
        turn_s = 0.12

        with self.subTest(case="recheck_spots_opposite_side_then_recenter_loses_rail"):
            # Initial guess from chop_side="east" is "west" (left), but recheck spots road EAST (OX + 90).
            # Follow-up _recenter_on_rail sees missing rail immediately (no pulse), so next step must press
            # "right" WITH first_turn_s instead of walking west away from the road.
            views = iter(
                [
                    _mk_view(float(OX) + 90.0),  # recheck poll 1
                    _mk_view(float(OX) + 90.0),  # recheck poll 2
                    _mk_view(None),  # _recenter_on_rail poll 1 (loses rail -> no pulse)
                    _mk_view(None),  # _recenter_on_rail poll 2
                    _mk_view(float(OX) + 5.0),  # post-step 1 poll 1 -> back on road!
                    _mk_view(float(OX) + 5.0),  # post-step 1 poll 2
                ]
            )
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rail, moved, steps = tc._recover_to_rail_from_side(
                cast(Any, rt),
                cast(Any, ad),
                None,
                None,
                chop_side="east",
                observe=lambda _f: next(views, _mk_view(None)),
                step_s=step_s,
                first_turn_s=turn_s,
                max_steps=3,
            )
            self.assertAlmostEqual(float(rail or 0.0), float(OX) + 5.0, delta=0.1)
            self.assertEqual(moved, "east")
            self.assertEqual(steps, 1)
            self.assertEqual([k for k, _ in ad.holds], ["right"])
            self.assertAlmostEqual(ad.holds[0][1], turn_s + step_s, delta=1e-6)

        with self.subTest(case="step1_overshoots_and_step2_reverses_with_first_turn_s"):
            # Step 1 walks west (left), overshoots so road is now EAST (OX + 90).
            # Follow-up _recenter_on_rail loses rail immediately (moved_side remains "west"), so step 2
            # MUST reverse to "right" and pay first_turn_s (not 0.0!).
            views = iter(
                [
                    _mk_view(None),  # recheck poll 1
                    _mk_view(None),  # recheck poll 2
                    _mk_view(float(OX) + 90.0),  # post-step 1 poll 1: road is EAST!
                    _mk_view(float(OX) + 90.0),  # post-step 1 poll 2
                    _mk_view(None),  # follow-up _recenter_on_rail poll 1 (loses rail -> no pulse)
                    _mk_view(None),  # follow-up _recenter_on_rail poll 2
                    _mk_view(float(OX) + 4.0),  # post-step 2 poll 1 -> back on road!
                    _mk_view(float(OX) + 4.0),  # post-step 2 poll 2
                ]
            )
            rt = _StubRuntime()
            ad = _RecordingAdapter()
            rail, moved, steps = tc._recover_to_rail_from_side(
                cast(Any, rt),
                cast(Any, ad),
                None,
                None,
                chop_side="east",
                observe=lambda _f: next(views, _mk_view(None)),
                step_s=step_s,
                first_turn_s=turn_s,
                max_steps=3,
            )
            self.assertAlmostEqual(float(rail or 0.0), float(OX) + 4.0, delta=0.1)
            self.assertEqual(moved, "east")
            self.assertEqual(steps, 2)
            self.assertEqual([k for k, _ in ad.holds], ["left", "right"])
            self.assertAlmostEqual(ad.holds[0][1], turn_s + step_s, delta=1e-6)
            self.assertAlmostEqual(ad.holds[1][1], turn_s + step_s, delta=1e-6)

    def test_recover_to_rail_from_side_uses_camera_realign_on_recheck_without_blind_steps(self) -> None:
        fixed = [False]

        def obs(_f: Frame) -> LineRouteView:
            return _mk_view(float(OX) - 10.0) if fixed[0] else _mk_view(None, line_px=2000)

        def realign(frame: Frame, _view: tc.RouteView) -> tuple[Frame, LineRouteView]:
            fixed[0] = True
            return (frame, _mk_view(float(OX) - 10.0))

        rt = _StubRuntime()
        ad = _RecordingAdapter()
        rail, moved, steps = tc._recover_to_rail_from_side(
            cast(Any, rt),
            cast(Any, ad),
            None,
            None,
            chop_side="east",
            observe=obs,
            realign_camera=realign,
        )
        self.assertAlmostEqual(float(rail or 0.0), float(OX) - 10.0, delta=0.1)
        self.assertIsNone(moved)
        self.assertEqual(steps, 0)
        self.assertEqual(ad.holds, [])

    def test_handle_missing_line_sidesteps_toward_recovery_side_and_respects_lost_cap(self) -> None:
        nav = LineRouteNavigator()
        rt = _StubRuntime()
        ad = _RecordingAdapter()
        missing = LineFrameState(
            frame=_blank_frame(),
            view=_mk_view(None),
            progress_px=0.0,
            rail_shift=None,
            chain_before=0,
            br_here=None,
            corner_here=False,
            light=LineLight(),
        )
        # Even if `came_from` is set, missing line with known recovery_side must sidestep rather than walk forward.
        nav.came_from = "east"
        res1 = nav.handle_missing_line(cast(Any, rt), cast(Any, ad), missing, recovery_side="west")
        res2 = nav.handle_missing_line(cast(Any, rt), cast(Any, ad), missing, recovery_side="west")
        res3 = nav.handle_missing_line(cast(Any, rt), cast(Any, ad), missing, recovery_side="west")

        self.assertEqual((res1, res2, res3), ("sidestepped", "sidestepped", "lost"))
        self.assertEqual([k for k, _ in ad.holds], ["left", "left"])
        # First step adds REVERSE_TURN_S; second step already faces west so is shorter.
        self.assertGreater(ad.holds[0][1], ad.holds[1][1])
        self.assertEqual(nav.pending_progress_px, 0.0)
        self.assertEqual(nav.lost_count, LINE_LOST_MAX + 1)


class LineRouteIssue1622EndToEndTests(unittest.TestCase):
    """End-to-end `run_line_route` scenarios reproducing Issue #1622 without external files."""

    def _run_synthetic_line_route(
        self,
        *,
        on_chop_complete: Callable[[_SimState, _RecordingAdapter], None],
        max_y: float = 180.0,
        tree_y: float = 0.0,
        chop_side: str = "east",
        transient_recenter_rail_x: float | None = None,
        permanently_lost_after_chop: bool = False,
        extra_ahead_tile_y: float | None = None,
        on_observe: Callable[[_SimState, _RecordingAdapter, bool], LineRouteView | None] | None = None,
        runtime: _StubRuntime | None = None,
    ) -> tuple[tc.TreeChoppingResult, _StubRuntime, _RecordingAdapter, _SimState]:
        state = _SimState(transient_reads_left=2 if transient_recenter_rail_x is not None else 0)
        rt = runtime if runtime is not None else _StubRuntime()

        def on_hold(key: str, dur: float) -> None:
            if key == "forward":
                state.y += 260.0 * max(0.0, dur - 0.06)
                state.facing = "north"
            elif key == "backward":
                state.y -= 260.0 * max(0.0, dur - 0.10)
                state.facing = "south"
            elif key == "left":
                turn = 0.10 if state.facing == "east" else 0.0
                state.x -= 25.0 + 300.0 * max(0.0, dur - turn)
                state.facing = "west"
            elif key == "right":
                turn = 0.10 if state.facing == "west" else 0.0
                state.x += 25.0 + 300.0 * max(0.0, dur - turn)
                state.facing = "east"

        ad = _RecordingAdapter(on_hold=on_hold)

        def observe(_frame: Frame, *, include_tiles: bool = True) -> LineRouteView:
            if on_observe is not None:
                override = on_observe(state, ad, include_tiles)
                if override is not None:
                    return override
            if state.chopped and permanently_lost_after_chop:
                return _mk_view(None, line_px=0)
            if state.chopped and state.transient_reads_left > 0:
                state.transient_reads_left -= 1
                assert transient_recenter_rail_x is not None
                return _mk_view(transient_recenter_rail_x, ahead_px=max(0.0, max_y - state.y))
            # Line vanishes once player is > 170 px laterally off the road (LEG_SEARCH_HALF_W).
            if abs(state.x) > 170.0:
                return _mk_view(None, line_px=0)
            rail_x = float(OX) - state.x
            ahead = max(0.0, max_y - state.y)
            behind = max(0.0, state.y + 80.0)
            end_ahead = ahead <= 220.0 and ahead > 0.0
            tiles_list: list[ForwardChopTile] = []
            if include_tiles:
                tdx = (90.0 if chop_side == "east" else -90.0) - state.x
                tdy = state.y - tree_y
                if -260.0 <= tdy <= 260.0 and 45.0 <= abs(tdx) <= 170.0:
                    cx, cy = float(OX) + tdx, float(OY) + tdy
                    tiles_list.append(
                        ForwardChopTile(
                            (cx, cy),
                            tdx,
                            tdy,
                            "east" if tdx > 0 else "west",
                            2400,
                            int(cx) - 40,
                            int(cx) + 40,
                        )
                    )
                if extra_ahead_tile_y is not None:
                    adx = (90.0 if chop_side == "east" else -90.0) - state.x
                    ady = state.y - extra_ahead_tile_y
                    if -260.0 <= ady <= 260.0 and abs(ady) >= 90.0 and 45.0 <= abs(adx) <= 170.0:
                        ax, ay = float(OX) + adx, float(OY) + ady
                        tiles_list.append(
                            ForwardChopTile(
                                (ax, ay),
                                adx,
                                ady,
                                "east" if adx > 0 else "west",
                                2400,
                                int(ax) - 40,
                                int(ax) + 40,
                            )
                        )
            return _mk_view(
                rail_x,
                ahead_px=ahead,
                behind_px=behind,
                end_ahead=end_ahead,
                under_feet=state.y <= max_y + 10.0,
                tiles=tuple(tiles_list),
            )

        def fake_chop_tx(*_args: object, **_kwargs: object) -> tuple[str, int, float, float]:
            state.x = 85.0 if chop_side == "east" else -85.0
            state.facing = chop_side
            state.chopped = True
            on_chop_complete(state, ad)
            return ("ok", 0, 90.0 if chop_side == "east" else -90.0, 0.0)

        def fake_pitch(*_args: object, **_kwargs: object) -> None:
            state.pitch_calls += 1

        fake_vision = SimpleNamespace(tool_tab_ready=False)

        class _OkNetGuard:
            def check_and_recover(self, _rt: object, frame: Frame, **_kwargs: object) -> tc.NetworkOk:
                return tc.NetworkOk(frame)

        with (
            patch("maapetit.agent.action.tree_chopping_line_route.ensure_axe_equipped", return_value=True),
            patch("maapetit.agent.action.tree_chopping_line_route.observe_line_route", side_effect=observe),
            patch("maapetit.agent.action.tree_chopping_line_route.game_hour_now", return_value=12.0),
            patch("maapetit.agent.action.tree_chopping_line_route.pitch_to_top_down", side_effect=fake_pitch),
            patch("maapetit.agent.action.tree_chopping_line_route.align_camera_to_line", return_value=0.0),
            patch("maapetit.agent.navigation.line_route.ensure_walk_mode"),
            patch("maapetit.agent.navigation.line_route.pitch_to_top_down", side_effect=fake_pitch),
            patch("maapetit.agent.navigation.line_route.align_camera_to_line", return_value=0.0),
            patch("maapetit.agent.navigation.line_route.turn_quarter"),
            patch.object(tc, "_ensure_stamina", side_effect=lambda _rt, _ad, _v, _fv, f, **_kw: (True, 0, f)),
            patch.object(tc, "_has_vitality_exhausted_toast", return_value=False),
            patch.object(tc, "_execute_side_spur_chop_transaction", side_effect=fake_chop_tx),
            patch("maapetit.agent.action.tree_chopping_line_route.report_tree_count"),
            patch("maapetit.agent.action.tree_chopping_line_route.CoastalSampleCollector.submit"),
        ):
            res = run_line_route(
                cast(Any, rt),
                cast(Any, ad),
                cast(Any, fake_vision),
                line_detector="cv",
                auto_eat=False,
                align_camera=True,
                pickup_hold_s=None,
                reconnect_guard=cast(Any, _OkNetGuard()),
                max_steps_without_tree=40,
            )
        return res, rt, ad, state

    def test_focus_loss_and_far_east_drift_during_chop_recovers_laterally_to_route_end(self) -> None:
        def on_chop(state: _SimState, ad: _RecordingAdapter) -> None:
            ad.generation += 1  # Simulate focus_lost + refocus during chop/pickup.
            state.x = 200.0  # Stranded 200 px east -> rail_x is None (> 170 px search window).

        res, rt, ad, state = self._run_synthetic_line_route(on_chop_complete=on_chop)
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1)
        self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
        self.assertTrue(any("离开前台" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("开始向A横移找回主路" in m for m in rt.logs), rt.logs)
        self.assertIn("left", [k for k, _ in ad.holds])
        self.assertFalse(any("脚下看不到白线，先退回一小步再找" in m for m in rt.logs), rt.logs)

    def test_transient_recenter_skip_followed_by_missing_line_sidesteps_back_onto_road(self) -> None:
        # Post-chop recenter gets an off-road reading within RECENTER_MIN_OFFSET_PX (±45px) but outside
        # RAIL_OFF_ROAD_PX (±34px) — genuinely hitting `砍树后回正跳过` without invoking `recover_to_rail_from_side`
        # — then the next main-loop frame sees `rail_x is None` while stranded off-road, sidesteps back,
        # reconciles chopped-tile memory coordinates across `"sidestepped"` -> `handle_off_line`, and does NOT
        # double-chop the same tree.
        for chop_side, stranded_x, transient_rail, expected_key, expected_sidestep_log, forbidden_rec_log in (
            (
                "east",
                195.0,
                float(OX) - 40.0,
                "left",
                "按砍树进站侧先向左(A)横移找回白线",
                "开始向A横移找回主路",
            ),
            (
                "west",
                -195.0,
                float(OX) + 40.0,
                "right",
                "按砍树进站侧先向右(D)横移找回白线",
                "开始向D横移找回主路",
            ),
        ):
            with self.subTest(chop_side=chop_side):
                def on_chop(state: _SimState, _ad: _RecordingAdapter, sx: float = stranded_x) -> None:
                    # Do NOT bump `ad.generation`: transient reads must reach `recenter_on_rail` directly.
                    state.x = sx

                res, rt, ad, state = self._run_synthetic_line_route(
                    on_chop_complete=on_chop,
                    chop_side=chop_side,
                    transient_recenter_rail_x=transient_rail,
                )
                self.assertTrue(res.succeeded, rt.logs)
                self.assertEqual(res.stop_reason, "route_end")
                self.assertEqual(res.trees_chopped, 1, rt.logs)
                self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
                self.assertIn(expected_key, [k for k, _ in ad.holds])
                self.assertTrue(any("砍树后回正跳过" in m for m in rt.logs), rt.logs)
                self.assertTrue(any(expected_sidestep_log in m for m in rt.logs), rt.logs)
                self.assertFalse(any(forbidden_rec_log in m for m in rt.logs), rt.logs)

    def test_normal_on_road_recenter_skip_does_not_suppress_came_from_straight_walk(self) -> None:
        # Regression for Item 3: after turning a corner (`nav.came_from` is active), chopping a spur where
        # post-chop recenter confirms the character is already centered on the road (`|rail - ox| <= RAIL_OFF_ROAD_PX`,
        # `moved_side is None`) must NOT arm `pending_return_side`. If canopy occlusion immediately hides the line
        # (`rail_x is None`, `resume_ahead_px is None`), the navigator must keep walking straight via `came_from`
        # instead of sidestepping off the road.
        phase = [0]

        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 0.0  # Normal chop: character ends centered on the road.

        def on_observe(state: _SimState, _ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
            # Startup observes (calls 1..2): normal clear road so startup succeeds cleanly without chopping yet.
            if phase[0] < 2:
                phase[0] += 1
                return _mk_view(float(OX), ahead_px=180.0, behind_px=80.0)
            # Main-loop iter 1: 90-degree corner at feet -> turns east and sets `nav.came_from = "east"`.
            if phase[0] == 2:
                phase[0] = 3
                return _mk_view(
                    float(OX),
                    ahead_px=20.0,
                    behind_px=80.0,
                    branches=(LineBranch("east", dy=0.0, reach_px=160),),
                )
            if phase[0] == 3:
                # Post-turn overshoot check in `_advance_corner`.
                phase[0] = 4
                return _mk_view(float(OX), ahead_px=180.0, behind_px=40.0)
            # Main-loop iter 2 (on the new leg with `came_from="east"`): ready east tile at feet!
            if phase[0] == 4:
                phase[0] = 5
                cx, cy = float(OX) + 90.0, float(OY)
                tile = ForwardChopTile((cx, cy), 90.0, 0.0, "east", 2400, int(cx) - 40, int(cx) + 40)
                return _mk_view(float(OX), ahead_px=180.0, behind_px=40.0, tiles=(tile,))
            # During post-chop recenter: 2 polls confirm `OX - 12` (<= RAIL_OFF_ROAD_PX=34) -> normal skip!
            if state.chopped and state.transient_reads_left > 0:
                return None
            # Post-chop `_locate_chopped_tile` misses under canopy.
            if phase[0] == 5:
                phase[0] = 6
                return _mk_view(None, line_px=0)
            # Main-loop iter 3: canopy occlusion right after normal on-road chop (`rail_x=None`, `came_from="east"`).
            # Must walk forward via `came_from`, NOT sidestep left!
            if phase[0] == 6:
                phase[0] = 7
                return _mk_view(None, line_px=0)
            # Main-loop iter 4+: road reappears ahead to `route_end` with no more trees.
            ahead = max(0.0, 180.0 - state.y)
            return _mk_view(
                float(OX),
                ahead_px=ahead,
                behind_px=max(0.0, state.y + 80.0),
                end_ahead=0.0 < ahead <= 220.0,
                under_feet=state.y <= 190.0,
            )

        res, rt, ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            transient_recenter_rail_x=float(OX) - 12.0,
            on_observe=on_observe,
        )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1)
        self.assertTrue(any("镜头转 90°" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("砍树后回正跳过" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("白线被树冠挡住，按原方向继续走一步" in m for m in rt.logs), rt.logs)
        self.assertFalse(any("按砍树进站侧" in m for m in rt.logs), rt.logs)
        self.assertNotIn("left", [k for k, _ in ad.holds])
        self.assertNotIn("right", [k for k, _ in ad.holds])

    def test_transient_recenter_skip_with_unrelated_ahead_tile_reconciles_memory_without_double_chop(self) -> None:
        # Player is stranded at x=+140 after an off-road recenter-skip at OX-40 (rail visible immediately on next
        # frame, with an unrelated tile visible so `_follow_road_shift`'s tie-breaker would return False). Pending
        # memory reconciliation must align `memories` before `handle_off_line` so the tree is not chopped twice.
        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 140.0

        res, rt, ad, state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            max_y=120.0,
            transient_recenter_rail_x=float(OX) - 40.0,
            extra_ahead_tile_y=-180.0,  # Visible behind at dy=+180, never approached
        )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1, rt.logs)
        self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
        self.assertIn("left", [k for k, _ in ad.holds])
        self.assertTrue(any("砍树后回正跳过" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("记忆随路平移=-100" in m for m in rt.logs), rt.logs)

    def test_pending_return_side_cleared_across_corner_turn(self) -> None:
        # After an east-spur chop with transient recenter skip (`pending_return_side="west"`),
        # next frame has `rail_x=None` at a 90-degree corner (`corner_here=True`), triggering `turned_corner`
        # (setting `nav.came_from="east"`). A subsequent missing-line frame must walk forward via `came_from`
        # instead of sidestepping in the stale pre-turn `"west"` direction.
        post_chop_stage = [0]

        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 0.0

        def on_observe(state: _SimState, _ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
            if not state.chopped or state.transient_reads_left > 0:
                return None
            # Let post-chop `_locate_chopped_tile` miss cleanly, then drive the corner turn + post-turn frames.
            if post_chop_stage[0] == 0:
                post_chop_stage[0] = 1
                return _mk_view(None, line_px=0)
            if post_chop_stage[0] == 1:
                # Main-loop frame 1 after chop: `rail_x=None`, corner at feet -> `turned_corner`.
                post_chop_stage[0] = 2
                return _mk_view(None, line_px=1500, branches=(LineBranch("east", dy=0.0, reach_px=160),))
            if post_chop_stage[0] == 2:
                # Post-turn overshoot check inside `_advance_corner`.
                post_chop_stage[0] = 3
                return _mk_view(float(OX), ahead_px=180.0, behind_px=40.0)
            if post_chop_stage[0] == 3:
                # Main-loop frame 2 after turn: missing line under canopy, NO corner -> must walk forward via came_from!
                post_chop_stage[0] = 4
                return _mk_view(None, line_px=0)
            # On the rotated new leg, the old leg's tree is gone; walk cleanly to route_end.
            ahead = max(0.0, 180.0 - state.y)
            return _mk_view(
                float(OX),
                ahead_px=ahead,
                behind_px=max(0.0, state.y + 80.0),
                end_ahead=0.0 < ahead <= 220.0,
                under_feet=state.y <= 190.0,
            )

        res, rt, ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            transient_recenter_rail_x=float(OX) - 40.0,
            on_observe=on_observe,
        )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1)
        self.assertTrue(any("砍树后回正跳过" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("镜头转 90°" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("白线被树冠挡住，按原方向继续走一步" in m for m in rt.logs), rt.logs)
        self.assertFalse(any("按砍树进站侧" in m for m in rt.logs), rt.logs)
        self.assertNotIn("left", [k for k, _ in ad.holds])

    def test_pending_return_side_cleared_after_canopy_walk(self) -> None:
        # After transient recenter skip (`pending_return_side="west"`), a canopy-gap frame (`resume_ahead_px`)
        # returns `"walked"`. The next missing-line frame (with no `resume_ahead_px`) must NOT sidestep with
        # the stale pre-walk `pending_return_side`.
        stage = [0]

        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 0.0

        def on_observe(state: _SimState, _ad: _RecordingAdapter, include_tiles: bool) -> LineRouteView | None:
            if not state.chopped or state.transient_reads_left > 0:
                return None
            if include_tiles and stage[0] == 0:
                stage[0] = 1
                return _mk_view(None, line_px=0)  # `_locate_chopped_tile`
            if include_tiles and stage[0] == 1:
                stage[0] = 2
                return _mk_view(None, line_px=0, resume_ahead_px=160.0)  # triggers `miss_res == "walked"`
            if include_tiles and stage[0] == 2:
                stage[0] = 3
                return _mk_view(None, line_px=0)  # hidden_walks == 1 -> continues walking, not sidestepping
            return None

        res, rt, ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            transient_recenter_rail_x=float(OX) - 40.0,
            on_observe=on_observe,
        )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertFalse(any("按砍树进站侧" in m for m in rt.logs), rt.logs)
        self.assertNotIn("left", [k for k, _ in ad.holds])

    def test_main_loop_focus_return_settles_even_when_first_capture_is_none(self) -> None:
        # When focus returns during walking (`ad.generation` bumps) and the very first `capture()` returns
        # `None`, `run_line_route` must still run `_settle_after_focus_return(tag="行进")` and recover instead
        # of aborting with `"empty_frame"`.
        bumped = [False]

        class _FocusDropRuntime(_StubRuntime):
            def __init__(self) -> None:
                super().__init__()
                self.adapter_ref: _RecordingAdapter | None = None
                self.captures = 0

            def capture(self) -> Frame | None:
                self.captures += 1
                # Capture 1 is startup settle, capture 2 is startup settle poll 2, capture 3 is main-loop iter 1.
                if not bumped[0] and self.captures >= 3 and self.adapter_ref is not None:
                    bumped[0] = True
                    self.adapter_ref.generation += 1
                    return None
                return super().capture()

        rt = _FocusDropRuntime()

        def on_chop(_state: _SimState, _ad: _RecordingAdapter) -> None:
            pass

        def bind_adapter(_state: _SimState, ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
            if rt.adapter_ref is None:
                rt.adapter_ref = ad
            return None

        res, _rt, _ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            on_observe=bind_adapter,
            runtime=rt,
        )
        self.assertTrue(bumped[0])
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertTrue(any("行进期间游戏曾离开前台" in m for m in rt.logs), rt.logs)

    def test_focus_bounce_during_post_chop_recenter_triggers_main_loop_settle(self) -> None:
        # If focus leaves/returns DURING post-chop `_recenter_on_rail` (not during the chop itself),
        # `loop_focus_gen` must NOT swallow the generation bump so the next main-loop frame settles.
        bounced = [False]

        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 0.0

        def on_observe(state: _SimState, ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
            if state.chopped and not bounced[0]:
                # Fires on the very first `_observe_line_only` poll inside post-chop `_recenter_on_rail`.
                bounced[0] = True
                ad.generation += 1
            return None

        res, rt, _ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            on_observe=on_observe,
        )
        self.assertTrue(bounced[0])
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertTrue(any("行进期间游戏曾离开前台" in m for m in rt.logs), rt.logs)

    def test_west_spur_missing_line_recovers_rightward_to_route_end(self) -> None:
        def on_chop(state: _SimState, ad: _RecordingAdapter) -> None:
            ad.generation += 1
            state.x = -200.0  # Stranded 200 px west -> must step right (D) back to road.

        res, rt, ad, state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            chop_side="west",
        )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1)
        self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
        self.assertTrue(any("开始向D横移找回主路" in m for m in rt.logs), rt.logs)
        self.assertIn("right", [k for k, _ in ad.holds])
        self.assertFalse(any("脚下看不到白线，先退回一小步再找" in m for m in rt.logs), rt.logs)

    def test_unrecoverable_missing_line_after_chop_stops_cleanly_without_looping(self) -> None:
        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 200.0

        res, rt, ad, _state = self._run_synthetic_line_route(
            on_chop_complete=on_chop,
            permanently_lost_after_chop=True,
        )
        self.assertFalse(res.succeeded)
        self.assertEqual(res.stop_reason, "line_lost")
        self.assertEqual(res.trees_chopped, 1)
        left_steps = [k for k, _ in ad.holds if k == "left"]
        self.assertEqual(len(left_steps), tc.POST_CHOP_LATERAL_RECOVERY_MAX_STEPS)
        self.assertLess(res.grid_steps, 15)

    def test_normal_and_route_end_chops_share_execute_and_record_chop_recovery_and_memory(self) -> None:
        # Both mid-route normal chop AND end-of-route catch-up chop (slightly ahead `dy=-35`, `needs_backup=False`,
        # and behind-revealed `dy=+150`, `needs_backup=True`) must go through `_execute_and_record_chop`, running
        # `_recover_after_chop` (focus-return settle + bounded side-aware lateral recovery) and
        # `_record_chopped_tile_memory` so neither double-chops nor gets stranded off-road.
        for mode, tile_dy, expected_catchup_log in (
            ("normal_mid_route", 0.0, None),
            ("route_end_beside", -35.0, "终点判定前检测到脚下旁仍有未砍任务点"),
            ("route_end_behind", 150.0, "终点判定前检测到身后仍有未砍任务点"),
        ):
            with self.subTest(mode=mode):
                chop_exec_calls: list[str] = []
                recover_calls: list[str] = []
                memory_calls: list[str] = []
                orig_exec = route_mod._execute_and_record_chop
                orig_recover = route_mod._recover_after_chop
                orig_record_mem = route_mod._record_chopped_tile_memory
                phase = [0]
                backed_up = [False]

                def spy_exec(*args: Any, **kwargs: Any):
                    chop_exec_calls.append(mode)
                    return orig_exec(*args, **kwargs)

                def spy_recover(*args: Any, **kwargs: Any):
                    recover_calls.append(str(kwargs.get("chop_side")))
                    return orig_recover(*args, **kwargs)

                def spy_record_mem(*args: Any, **kwargs: Any):
                    memory_calls.append(mode)
                    return orig_record_mem(*args, **kwargs)

                def on_chop(state: _SimState, ad: _RecordingAdapter) -> None:
                    ad.generation += 1  # Focus lost & restored during chop/pickup.
                    state.x = 200.0  # Stranded far east -> requires side-aware lateral recovery.

                def on_observe(state: _SimState, _ad: _RecordingAdapter, include_tiles: bool) -> LineRouteView | None:
                    if mode == "normal_mid_route":
                        return None
                    # Startup (1st call): clear road so startup finishes cleanly.
                    if phase[0] < 1:
                        phase[0] += 1
                        return _mk_view(float(OX), ahead_px=180.0, behind_px=260.0)
                    if state.chopped:
                        # After chop, fall through to default synthetic observer (models x=200 -> rail=None
                        # until lateral recovery steps back onto road, then ahead=0 -> route_end).
                        return None
                    if abs(state.x) > 170.0:
                        return _mk_view(None, line_px=0)
                    rail_x = float(OX) - state.x
                    if mode == "route_end_behind" and state.y < -40.0:
                        backed_up[0] = True
                    cur_dy = 0.0 if (mode == "route_end_behind" and backed_up[0]) else tile_dy
                    tiles: tuple[ForwardChopTile, ...] = ()
                    if include_tiles:
                        tdx = 90.0 - state.x
                        cx, cy = float(OX) + tdx, float(OY) + cur_dy
                        tiles = (
                            ForwardChopTile((cx, cy), tdx, cur_dy, "east", 2400, int(cx) - 40, int(cx) + 40),
                        )
                    # For route_end_behind, walk one short forward step first so `leg_pos_px >= 150`
                    # before reaching `route_end` (matches real behind-reveal leg-start guard).
                    if mode == "route_end_behind" and phase[0] == 1:
                        phase[0] = 2
                        return _mk_view(rail_x, ahead_px=200.0, behind_px=260.0, tiles=())
                    return _mk_view(rail_x, ahead_px=0.0, behind_px=260.0, end_ahead=True, tiles=tiles)

                def fake_advance(self_nav: LineRouteNavigator, _rt: Any, _ad: Any, state_obj: Any, **_kw: Any):
                    if mode == "route_end_behind" and self_nav.grid_steps == 0:
                        self_nav.pending_progress_px = 180.0
                        self_nav.grid_steps += 1
                        return LineAdvanceOutcome("walked", step_progress_px=180.0)
                    return LineAdvanceOutcome("route_end")

                adv_patch = (
                    patch.object(LineRouteNavigator, "advance", fake_advance)
                    if mode != "normal_mid_route"
                    else patch.object(LineRouteNavigator, "advance", LineRouteNavigator.advance)
                )
                with (
                    patch.object(route_mod, "_execute_and_record_chop", side_effect=spy_exec),
                    patch.object(route_mod, "_recover_after_chop", side_effect=spy_recover),
                    patch.object(route_mod, "_record_chopped_tile_memory", side_effect=spy_record_mem),
                    adv_patch,
                ):
                    res, rt, ad, state = self._run_synthetic_line_route(
                        on_chop_complete=on_chop,
                        max_y=0.0 if mode != "normal_mid_route" else 180.0,
                        tree_y=-tile_dy if mode == "route_end_beside" else 0.0,
                        on_observe=on_observe,
                    )
                self.assertTrue(res.succeeded, rt.logs)
                self.assertEqual(res.stop_reason, "route_end")
                self.assertEqual(res.trees_chopped, 1, rt.logs)
                self.assertEqual(chop_exec_calls, [mode])
                self.assertEqual(recover_calls, ["east"])
                self.assertEqual(memory_calls, [mode])
                self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
                self.assertTrue(any("离开前台" in m for m in rt.logs), rt.logs)
                self.assertTrue(any("开始向A横移找回主路" in m for m in rt.logs), rt.logs)
                self.assertIn("left", [k for k, _ in ad.holds])
                if expected_catchup_log is not None:
                    self.assertTrue(any(expected_catchup_log in m for m in rt.logs), rt.logs)

    def test_route_end_catchup_off_road_recenter_skip_arms_sidestep_and_reconciles_memory(self) -> None:
        # When an end-of-route catch-up chop ends with an off-road recenter skip (`OX - 40`, between
        # `RAIL_OFF_ROAD_PX=34` and `RECENTER_MIN_OFFSET_PX=45`) while stranded at `x=+195`, `_execute_and_record_chop`
        # must arm `route.recovery.return_side="west"` & `mem_rail_x`, so the next loop iteration sidesteps back,
        # reconciles chopped memory, and finishes `route_end` without double-chopping.
        phase = [0]

        def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
            state.x = 195.0

        def on_observe(state: _SimState, _ad: _RecordingAdapter, include_tiles: bool) -> LineRouteView | None:
            if phase[0] < 1:
                phase[0] += 1
                return _mk_view(float(OX), ahead_px=180.0, behind_px=200.0)
            if state.chopped:
                return None
            tiles: tuple[ForwardChopTile, ...] = ()
            if include_tiles:
                cx, cy = float(OX) + 90.0, float(OY) - 35.0
                tiles = (ForwardChopTile((cx, cy), 90.0, -35.0, "east", 2400, int(cx) - 40, int(cx) + 40),)
            return _mk_view(float(OX), ahead_px=0.0, behind_px=200.0, end_ahead=True, tiles=tiles)

        with patch.object(LineRouteNavigator, "advance", return_value=LineAdvanceOutcome("route_end")):
            res, rt, ad, state = self._run_synthetic_line_route(
                on_chop_complete=on_chop,
                max_y=0.0,
                tree_y=35.0,
                transient_recenter_rail_x=float(OX) - 40.0,
                on_observe=on_observe,
            )
        self.assertTrue(res.succeeded, rt.logs)
        self.assertEqual(res.stop_reason, "route_end")
        self.assertEqual(res.trees_chopped, 1, rt.logs)
        self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
        self.assertIn("left", [k for k, _ in ad.holds])
        self.assertTrue(any("终点判定前检测到脚下旁仍有未砍任务点" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("砍树后回正跳过" in m for m in rt.logs), rt.logs)
        self.assertTrue(any("按砍树进站侧先向左(A)横移找回白线" in m for m in rt.logs), rt.logs)

    def test_jog_reverted_clears_stale_return_side_reconciles_memory_and_preserves_focus_bounce(self) -> None:
        with self.subTest(case="clears_stale_return_side_after_jog_reverted"):
            # After an east-spur chop arms `return_side="west"` via off-road recenter skip (`OX-40`),
            # a corner frame (`rail_x=None`, `corner_here=True`) triggers `jog_reverted`. The subsequent
            # missing-line frame must NOT sidestep with the stale pre-jog `return_side="west"`.
            stage = [0]

            def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
                state.x = 0.0

            def on_observe(state: _SimState, _ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
                if not state.chopped or state.transient_reads_left > 0:
                    return None
                if stage[0] == 0:
                    stage[0] = 1
                    return _mk_view(None, line_px=0)  # post-chop `_locate_chopped_tile`
                if stage[0] == 1:
                    stage[0] = 2
                    # Missing rail with corner at feet -> Step 0 returns "ok", Step 3 triggers `jog_reverted`.
                    return _mk_view(None, line_px=1500, branches=(LineBranch("west", dy=0.0, reach_px=95, jog=True),))
                if stage[0] == 2:
                    stage[0] = 3
                    # Next main-loop frame: missing line, no corner -> must back up, NOT sidestep left!
                    return _mk_view(None, line_px=0)
                return _mk_view(float(OX), ahead_px=0.0, behind_px=200.0, end_ahead=True)

            adv_calls = [0]

            def fake_advance(self_nav: LineRouteNavigator, *_args: Any, **_kwargs: Any) -> LineAdvanceOutcome:
                adv_calls[0] += 1
                if adv_calls[0] == 1:
                    self_nav.failed_jog_sides.add("west")
                    self_nav.corner = None
                    self_nav.prev_rail_x = None
                    self_nav.grid_steps += 1
                    return LineAdvanceOutcome("jog_reverted", lateral_shift_px=0.0)
                return LineAdvanceOutcome("route_end")

            with patch.object(LineRouteNavigator, "advance", fake_advance):
                res, rt, ad, _state = self._run_synthetic_line_route(
                    on_chop_complete=on_chop,
                    transient_recenter_rail_x=float(OX) - 40.0,
                    on_observe=on_observe,
                )
            self.assertTrue(res.succeeded, rt.logs)
            self.assertEqual(res.stop_reason, "route_end")
            self.assertFalse(any("按砍树进站侧" in m for m in rt.logs), rt.logs)
            self.assertTrue(any("脚下看不到白线，先退回一小步再找" in m for m in rt.logs), rt.logs)
            self.assertNotIn("left", [k for k, _ in ad.holds])

        with self.subTest(case="preserves_memory_anchor_when_jog_reverted_leaves_prev_rail_none"):
            # After chopping tree 1 at `rail=OX`, `jog_reverted` leaves `nav.prev_rail_x=None` and
            # `lateral_shift_px=0.0` while the player ended up shifted laterally (`x=+100`, next `rail=OX-100`)
            # with an unrelated tile visible. `run_line_route` must set `route.recovery.mem_rail_x` so the next
            # frame reconciles chopped memory by `-100 px` and never double-chops tree 1.
            jog_fired = [False]

            def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
                state.x = 0.0

            def fake_advance(self_nav: LineRouteNavigator, *_args: Any, **_kwargs: Any) -> LineAdvanceOutcome:
                if not jog_fired[0]:
                    jog_fired[0] = True
                    # Simulate player displaced +100 px east after an unconfirmed jog revert (`prev_rail_x=None`).
                    sim_state_ref[0].x = 100.0
                    self_nav.prev_rail_x = None
                    self_nav.grid_steps += 1
                    return LineAdvanceOutcome("jog_reverted", lateral_shift_px=0.0)
                return LineAdvanceOutcome("route_end")

            sim_state_ref: list[_SimState] = []

            def capture_state(state: _SimState, _ad: _RecordingAdapter, _include_tiles: bool) -> LineRouteView | None:
                if not sim_state_ref:
                    sim_state_ref.append(state)
                return None

            with patch.object(LineRouteNavigator, "advance", fake_advance):
                res, rt, ad, state = self._run_synthetic_line_route(
                    on_chop_complete=on_chop,
                    max_y=120.0,
                    extra_ahead_tile_y=-180.0,
                    on_observe=capture_state,
                )
            self.assertTrue(jog_fired[0])
            self.assertTrue(res.succeeded, rt.logs)
            self.assertEqual(res.stop_reason, "route_end")
            self.assertEqual(res.trees_chopped, 1, rt.logs)
            self.assertLessEqual(abs(state.x), tc.RAIL_OFF_ROAD_PX)
            self.assertTrue(any("记忆随路平移=-100" in m for m in rt.logs), rt.logs)
            self.assertIn("left", [k for k, _ in ad.holds])

        with self.subTest(case="focus_bounce_during_jog_reverted_triggers_main_loop_settle"):
            jog_bounced = [False]

            def on_chop(state: _SimState, _ad: _RecordingAdapter) -> None:
                state.x = 0.0

            def fake_advance(
                self_nav: LineRouteNavigator, _rt: Any, ad: _RecordingAdapter, *_args: Any, **_kwargs: Any
            ) -> LineAdvanceOutcome:
                if not jog_bounced[0]:
                    jog_bounced[0] = True
                    ad.generation += 1  # Focus lost/returned during jog_reverted.
                    self_nav.grid_steps += 1
                    return LineAdvanceOutcome("jog_reverted", lateral_shift_px=0.0)
                return LineAdvanceOutcome("route_end")

            with patch.object(LineRouteNavigator, "advance", fake_advance):
                res, rt, _ad, _state = self._run_synthetic_line_route(
                    on_chop_complete=on_chop,
                    max_y=0.0,
                )
            self.assertTrue(jog_bounced[0])
            self.assertTrue(res.succeeded, rt.logs)
            self.assertEqual(res.stop_reason, "route_end")
            self.assertTrue(any("行进期间游戏曾离开前台" in m for m in rt.logs), rt.logs)

    def test_jog_reverted_recenter_post_pulse_rail_loss_clears_stale_rail_and_shift(self) -> None:
        # When `jog_reverted` calls `recenter_on_rail` and the recenter pulse moves laterally (`moved_side="east"`)
        # but then loses the rail (`final_rail=None`), `_advance_corner` must NOT retain the stale pre-pulse
        # `reverted.rail_x` in `nav.prev_rail_x` or `adv.lateral_shift_px`.
        import maapetit.agent.navigation.line_route as lr

        rt = _StubRuntime()
        ad = _RecordingAdapter()
        false_br = LineBranch("west", 0.0, 90, jog=True)
        before = _mk_view(float(OX), ahead_px=0.0, behind_px=260.0, branches=(false_br,))
        after_sidestep = _mk_view(float(OX) + 25.0, ahead_px=0.0, behind_px=260.0)
        grass_turn = _mk_view(None, line_px=200)
        reverted_off = _mk_view(float(OX) + 55.0, ahead_px=0.0, behind_px=260.0)
        views = iter([before, after_sidestep, after_sidestep, grass_turn, reverted_off, reverted_off])
        nav = LineRouteNavigator(observe=lambda _f: next(views))
        try:
            with (
                patch.object(lr, "hold_binding_timed"),
                patch.object(lr, "turn_quarter"),
                patch.object(lr, "recenter_on_rail", return_value=(None, "east")),
            ):
                probe, chain_before, light = nav.consume_step_context()
                state = nav.observe_frame(
                    cast(Any, rt),
                    cast(Any, ad),
                    _blank_frame(),
                    probe=probe,
                    chain_before=chain_before,
                    light=light,
                    align_camera=True,
                )
                adv = nav.advance(cast(Any, rt), cast(Any, ad), state, align_camera=True)
            self.assertEqual(adv.kind, "jog_reverted")
            self.assertEqual(adv.lateral_shift_px, 0.0)
            self.assertIsNone(nav.prev_rail_x)
            self.assertEqual(nav.lateral_facing, "east")
            self.assertIn("west", nav.failed_jog_sides)
        finally:
            nav.close()


if __name__ == "__main__":
    unittest.main()
