"""White-line route loop for auto tree chopping: 耕种土路 with the 绿茵场 white line printed along its middle.

The route is read from the line (`maapetit.agent.tree_chopping_line`): no tile color presets and no color
calibration, day and night alike. The road's soil squares are the backup where the line alone says too little:
the camera yaw at any angle at the start, and a real road end (its last soil square shows past the line's end)
versus a line running on under a tree crown.

One decision per frame:

1. off the line (feet more than ~34 px beside it): standing `A`/`D` taps back onto it;
2. a never-chopped task tile beside the current row: 进站 (step onto it toward the trunk, chop, pick up, walk
   back), shared with the tile-color route;
3. the line turns at the feet: line the row up, then turn the camera 90 deg so the new leg runs up the screen;
   at a Z bend (the line steps one tile aside and runs on the same way) step across onto the next leg instead;
4. the line goes on ahead: walk `W` while steering onto the line, stepping just far enough for the next task
   tile, corner or road end;
5. the line ends at the feet: short probe steps. Past the end (no line under the feet any more) walk back onto
   it and stop; still on the line (a crown hid the rest of the leg) keep going.

The character sprite hides the line from its head to its feet (~1.9 tiles above the feet row), so a road end
closer than that reads as "nothing ahead": the end seen earlier is tracked by the distance walked, and the probe
steps settle it.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass
from typing import assert_never

import numpy as np

from maapetit.agent.daily.exploration import DialogueDetector, PickupDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import dismiss_fishing_blocking_popup
from maapetit.agent.food_vision import FoodVision
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.tree_chopping_line import (
    GAME_DEFAULT_SUNRISE_H,
    GAME_DEFAULT_SUNSET_H,
    LEG_MAX_GAP_ROWS,
    LineBranch,
    LineLight,
    LineRouteView,
    estimate_route_yaw_deg,
    game_hour_now,
    line_light,
    observe_line_route,
    set_line_light,
)
from maapetit.agent.tree_chopping_vision import (
    GRID_STEP_X,
    GRID_STEP_Y,
    PLAYER_TILE_CENTER_XY,
    ForwardChopTile,
    TreeChoppingVision,
    ensure_axe_equipped,
)
from maapetit.agent.img_types import Frame

from . import tree_chopping as tc
from .tree_chopping import TreeChoppingResult

LINE_YAW_RETRIM_DEG: float = 5.0
LINE_SKEW_MIN_ROWS: int = 60  # Leg rows needed to trust its slope as the yaw; fewer: the any-angle estimate.
YAW_BIG_TURN_DEG: float = 15.0
YAW_BIG_TURN_MAX_PX: int = 780
LEG_GOES_ON_PX: float = 40.0  # Line seen at least this far ahead of the feet: the leg goes on.
START_RAIL_MAX_PX: float = 70.0
CORNER_AT_FEET_DY_PX: float = 40.0  # A branch this close to the feet row turns off this very tile.
CORNER_ROW_AHEAD_TOL_PX: float = 14.0
CORNER_ROW_BEHIND_TOL_PX: float = 24.0
CORNER_ALIGN_MAX: int = 2
STEP_AIM_PX: float = 10.0  # Aim this short of a target row: the feet glide on a little after the key is up.
STEP_AIM_FAR_PX: float = 40.0  # ...and well short of one still far away (the walk speed is only estimated).
END_PROBE_S: float = 0.30  # ~0.6-0.8 tiles.
END_BACK_AIM_PX: float = 6.0
# Standing on the last tile the line shows right below the sprite (`gap_behind_px` ~9); ~0.35 tiles past it, 20.
END_ON_TILE_GAP_PX: float = 20.0
# Probe steps in a row with no line ahead before calling it the end (~2 tiles): past a road end under a crown
# the probes find only foliage, and a longer search walks off into the trees. Where the line shows again
# further on, `HIDDEN_WALK_MAX` applies instead.
BLIND_PROBE_MAX: int = 3
PEEK_LEG_MIN_PX: float = 110.0
LINE_LOST_MAX: int = 2
# `LINE_LOST_MAX` counts losses in a row; a line seen again between them resets it. Standing where a crown hides
# the line just ahead (12-12 17:24 run: the leg ran on under a ginkgo), each step forward lost it and each step
# back found it again, and the walk rocked on until stopped by hand. This many back steps within the last
# `LINE_LOST_WINDOW_STEPS` steps stop it as well: every logged run that went on fine took at most 4.
LINE_LOST_WINDOW_STEPS: int = 12
LINE_LOST_WINDOW_MAX: int = 6
# A corner seen ahead is remembered and followed by the distance walked: close up, the hood, the axe and a crown
# over the corner can hide the short stretch of the turning line (12-11 21:04 run: seen 2.4 tiles ahead, lost
# under the head, the walk went straight on off the route).
# A branch on the corner's side this near where the corner is expected is that corner. Wide: a walk-step's
# travel can be misjudged by a tile (12-11 22:00 run: 176 px estimated for 88 walked).
CORNER_MATCH_PX: float = 150.0
# Tiles whose center sits this far below the feet are cut off by the screen's bottom edge: their center reads
# wrong, so they never measure travel (that run: a cut-off tile gave the 176 px).
PROGRESS_TILE_MAX_DY_PX: float = 190.0
CORNER_PASSED_DY_PX: float = 80.0  # A remembered corner this far behind the feet: walked past it, step back.
HIDDEN_WALK_MAX: int = 6  # Steps on through a stretch a crown hides, the line seen again further on.
PROGRESS_SAMPLE_MAX_PX: float = 260.0
# A `W` step slides on past its time-based travel (`speed * (hold - dead time)`) after the key is up (12-12
# 00:13 run: corner steps estimated at 64 / 34 px moved 90 / 45). Uncounted, the remembered corner fell behind
# the walk and both turns came ~0.5 tile past the corner, the next leg starting that far to the side.
WALK_GLIDE_PX: float = 15.0
# A branch on the corner's side seen this far behind the feet is still the corner, walked a little past (the
# hood and a crown hid it up close): step back onto it rather than turn by the remembered estimate.
CORNER_BEHIND_SEEN_PX: float = CORNER_PASSED_DY_PX + GRID_STEP_Y
# Task tiles seen on the way are tracked by the distance walked: at the feet row a tile can vanish under its
# own tree's crown on one side and the sprite on the other (12-12 00:37 run: of two same-row pairs only the
# west tile still read there; the east ones, seen twice on approach, were never chopped).
SEEN_TILE_MIN_HITS: int = 2  # Sightings before a hidden tile is chopped where it was expected (not a misread).
SEEN_TILE_MAX_MISSES: int = 3


@dataclass
class _SeenTile:
    side: str
    pred_dx: float
    pred_dy: float
    hits: int = 1
    misses: int = 0


def _track_seen_tiles(
    seen: list[_SeenTile],
    fresh: list[ForwardChopTile],
    progress_px: float,
    chopped: list[tc._ChopMemory],
) -> None:
    """Move the never-chopped side tiles by the distance walked and re-anchor them on this frame's tiles."""
    match_px = tc.CHOP_MEMORY_MATCH_PX
    used: set[int] = set()
    kept: list[_SeenTile] = []
    for s in seen:
        s.pred_dy += float(progress_px)
        best, best_err = None, match_px
        for idx, t in enumerate(fresh):
            if idx in used or t.side != s.side:
                continue
            err = math.hypot(t.dx - s.pred_dx, t.dy - s.pred_dy)
            if err <= best_err:
                best, best_err = idx, err
        if best is not None:
            used.add(best)
            s.pred_dx, s.pred_dy = fresh[best].dx, fresh[best].dy
            s.hits += 1
            s.misses = 0
        else:
            s.misses += 1
        if s.misses > SEEN_TILE_MAX_MISSES or not -260.0 <= s.pred_dy <= tc.SIDE_READY_BEHIND_DY_PX:
            continue
        if any(math.hypot(m.pred_dx - s.pred_dx, m.pred_dy - s.pred_dy) <= match_px for m in chopped):
            continue
        kept.append(s)
    for idx, t in enumerate(fresh):
        if idx not in used and t.side in ("west", "east") and -260.0 <= t.dy <= tc.SIDE_READY_BEHIND_DY_PX:
            kept.append(_SeenTile(t.side, t.dx, t.dy))
    seen[:] = kept


def _hidden_ready_tile(seen: list[_SeenTile]) -> ForwardChopTile | None:
    """A tile seen on the way, hidden now, expected on the feet row: chop it where it should be."""
    ox, oy = PLAYER_TILE_CENTER_XY
    here = [
        s for s in seen
        if s.misses > 0 and s.hits >= SEEN_TILE_MIN_HITS
        and -tc.SIDE_READY_DY_PX <= s.pred_dy <= tc.SIDE_READY_BEHIND_DY_PX
    ]
    if not here:
        return None
    s = min(here, key=lambda t: abs(t.pred_dy))
    cx, cy = float(ox) + s.pred_dx, float(oy) + s.pred_dy
    return ForwardChopTile((cx, cy), s.pred_dx, s.pred_dy, s.side, 0, int(cx) - 50, int(cx) + 50)


def _line_skew(frame: Frame) -> float | None:
    view = observe_line_route(frame)
    if view.skew_deg is not None and view.leg_rows >= LINE_SKEW_MIN_ROWS:
        return float(view.skew_deg)
    return estimate_route_yaw_deg(frame)


def _drag_yaw(runtime: Runtime, adapter: ForegroundInput, dx_total: int) -> None:
    rem = int(dx_total)
    adapter.check()
    while rem != 0 and not runtime.stopped:
        chunk = max(-260, min(260, rem))
        relative_camera(runtime.controller, chunk, 0)
        rem -= chunk
        runtime.sleep(0.055)


def _align_camera_to_line(
    runtime: Runtime,
    adapter: ForegroundInput,
    *,
    max_iters: int = 7,
    tol_deg: float = tc.YAW_ALIGN_TOL_DEG,
) -> float | None:
    """Closed-loop camera yaw onto the route grid (the leg's slope, or the any-angle estimate)."""
    prev: float | None = None
    for _ in range(max(1, int(max_iters))):
        if runtime.stopped:
            return prev
        frame = runtime.capture()
        if frame is None:
            return prev
        skew = _line_skew(frame)
        if skew is None:
            return prev
        prev = skew
        if abs(skew) <= tol_deg:
            return skew
        cap = 220 if abs(skew) <= YAW_BIG_TURN_DEG else YAW_BIG_TURN_MAX_PX
        dx = max(-cap, min(cap, int(round(skew * tc.YAW_DAMPED_PX_PER_DEG))))
        if abs(dx) < 16:
            dx = 16 if skew >= 0.0 else -16
        _drag_yaw(runtime, adapter, dx)
        runtime.sleep(tc.YAW_CAMERA_SETTLE_S)
    tc._pitch_to_top_down(runtime, adapter, steps=2, dy_step=160)
    runtime.sleep(0.08)
    final = runtime.capture()
    return _line_skew(final) if final is not None else prev


def _turn_quarter(runtime: Runtime, adapter: ForegroundInput, quarter_turns: int) -> float | None:
    """Turn the camera `k * 90 deg` (`+1`: the ground's east comes up the screen, `-1`: west, `2`: 180)."""
    k = int(quarter_turns)
    if k == 0:
        return _align_camera_to_line(runtime, adapter, max_iters=4)
    turns = 2 if abs(k) >= 2 else 1
    sign = 1 if k > 0 else -1
    _drag_yaw(runtime, adapter, int(round(sign * turns * 90.0 * tc.YAW_PX_PER_DEG)))
    if runtime.stopped:
        return None
    runtime.sleep(tc.YAW_CAMERA_SETTLE_S)
    tc._pitch_to_top_down(runtime, adapter, steps=2, dy_step=160)
    return _align_camera_to_line(runtime, adapter, max_iters=6)


def _capture_or(runtime: Runtime, fallback: Frame) -> Frame:
    frame = runtime.capture()
    return fallback if frame is None else frame


def _branch_at_feet(view: LineRouteView, skip_side: str | None = None) -> LineBranch | None:
    here = [b for b in view.branches if abs(b.dy) <= CORNER_AT_FEET_DY_PX and b.side != skip_side]
    return max(here, key=lambda b: b.reach_px) if here else None


def _track_corner(
    corner: LineBranch | None, view: LineRouteView, skip_side: str | None = None
) -> LineBranch | None:
    """Keep the nearest turn ahead: refreshed whenever a branch shows near where it is expected.

    `skip_side`: right after a turn, the leg just left shows on that side (ahead too, after a step back); not
    a turn.
    """
    ahead = [b for b in view.branches if b.dy <= CORNER_AT_FEET_DY_PX and b.side != skip_side]
    if corner is not None:
        # Walked past it, the remembered corner can still show a little behind the feet.
        same_side = [
            b for b in view.branches
            if b.side == corner.side and b.side != skip_side and b.dy <= CORNER_BEHIND_SEEN_PX
        ]
        corner_dy = corner.dy
        near = [b for b in same_side if abs(b.dy - corner_dy) <= CORNER_MATCH_PX]
        if near:
            match = min(near, key=lambda b: abs(b.dy - corner_dy))
            # Up close the head can hide where a Z bend's next leg starts: once seen, it stays a Z bend.
            return LineBranch(match.side, match.dy, match.reach_px, match.jog or corner.jog)
        if (
            not same_side
            and view.ahead_px >= LEG_GOES_ON_PX
            and view.ahead_px > -corner.dy + 1.5 * GRID_STEP_Y
            and not view.hidden_ahead
        ):
            return None  # The line plainly runs on past it with no turn there: a misread.
        if corner.dy > CORNER_PASSED_DY_PX + GRID_STEP_Y:
            return None
        return corner
    return max(ahead, key=lambda b: b.dy) if ahead else None


def _start_quarter_turns(view: LineRouteView) -> int | None:
    """Camera turn that puts the route's way on from the start tile up the screen; `None`: no line at the feet."""
    ox = float(PLAYER_TILE_CENTER_XY[0])
    on_leg = view.rail_x is not None and abs(view.rail_x - ox) <= START_RAIL_MAX_PX
    if on_leg and view.ahead_px >= LEG_GOES_ON_PX:
        return 0
    br = _branch_at_feet(view)
    if br is not None:
        return -1 if br.side == "west" else 1
    if on_leg and view.behind_px >= LEG_GOES_ON_PX:
        return 2
    return None


def _quarter_turn_zh(k: int) -> str:
    return "180°" if abs(k) >= 2 else ("向左 90°" if k < 0 else "向右 90°")


def _landmark_progress(prev: LineRouteView, view: LineRouteView, expect_px: float, rail_shift: float) -> float | None:
    """Forward travel between two frames from what moved down the screen: task tiles, a corner, the road end."""
    moved = tc._measure_forward_progress(
        [t for t in prev.tiles if t.dy <= PROGRESS_TILE_MAX_DY_PX],
        [t for t in view.tiles if t.dy <= PROGRESS_TILE_MAX_DY_PX],
        rail_shift,
        expect_px,
    )
    if moved is not None:
        return moved
    lo, hi = 0.35 * float(expect_px), min(PROGRESS_SAMPLE_MAX_PX, 2.4 * float(expect_px) + 20.0)
    samples: list[float] = []
    for side in ("west", "east"):
        a = [b for b in prev.branches if b.side == side and b.dy < -CORNER_AT_FEET_DY_PX]
        b = [b for b in view.branches if b.side == side]
        if a and b:
            pa = max(a, key=lambda x: x.dy)
            pb = min(b, key=lambda x: abs((x.dy - pa.dy) - expect_px))
            if lo <= pb.dy - pa.dy <= hi:
                samples.append(pb.dy - pa.dy)
    if prev.end_ahead and view.end_ahead and lo <= prev.ahead_px - view.ahead_px <= hi:
        samples.append(prev.ahead_px - view.ahead_px)
    return float(np.median(samples)) if samples else None


def _clock_zh(hour: float) -> str:
    total_mins = int(hour * 60 + 1e-6) % (24 * 60)
    return f"{total_mins // 60:02d}:{total_mins % 60:02d}"


def _light_zh(
    light: LineLight, sunrise_h: float = GAME_DEFAULT_SUNRISE_H, sunset_h: float = GAME_DEFAULT_SUNSET_H
) -> str:
    """Start-log words for the light the route reads by."""
    clock = (
        f"服务器时间 {_clock_zh(game_hour_now())}（游戏日照设置 日出 {_clock_zh(sunrise_h)}、"
        f"日落 {_clock_zh(sunset_h)}）"
    )
    if light.dusk:
        return f"{clock}，黄昏（沙土砖按夕阳下的橙红和树影里的粉色认，阴影里的淡蓝白线也算）"
    if not light.sun:
        return f"{clock}，日照 0"
    return (
        f"{clock}，日照 {light.sun:.2f}（土路亮度上限 {light.soil_brown_v_max}，"
        f"沙土砖亮度下限 {light.task_day_v_min}，饱和度上限 {light.task_day_s_max}）"
    )


def _view_log(view: LineRouteView) -> str:
    ox = float(PLAYER_TILE_CENTER_XY[0])
    rail = "-" if view.rail_x is None else f"{view.rail_x - ox:+.0f}"
    skew = "-" if view.skew_deg is None else f"{view.skew_deg:+.1f}°/{view.leg_rows}"
    branches = [(b.side[0].upper(), round(b.dy)) for b in view.branches]
    flags = ("终点" if view.end_ahead else "") + ("遮挡" if view.hidden_ahead else "")
    return (
        f"rail={rail} 偏角={skew} ahead={view.ahead_px:.0f} behind={view.behind_px:.0f} "
        f"脚下线={'有' if view.under_feet else '无'} 分叉={branches}{(' ' + flags) if flags else ''}"
    )


def _settled_line_view(runtime: Runtime, observe: tc.RouteObserver) -> LineRouteView | None:
    """A settled white-line view (see `tc._capture_settled_view`), or `None` when the capture failed."""
    settled = tc._capture_settled_view(runtime, None, None, max_polls=2, observe=observe)
    view = None if settled is None else settled[1]
    return view if isinstance(view, LineRouteView) else None


def run_line_route(
    runtime: Runtime,
    adapter: ForegroundInput,
    vision: TreeChoppingVision,
    *,
    chop_hits: int = tc.DEFAULT_CHOP_HITS,
    chop_interval_s: float = tc.DEFAULT_CHOP_INTERVAL_S,
    chop_hold_s: float = 0.0,
    pickup_hold_s: float = tc.DEFAULT_PICKUP_HOLD_S,
    walk_step_s: float = tc.DEFAULT_WALK_STEP_S,
    auto_eat: bool = True,
    align_camera: bool = True,
    max_trees: int = tc.DEFAULT_MAX_TREES,
    max_grid_steps: int = tc.DEFAULT_MAX_GRID_STEPS,
    food_vision: FoodVision | None = None,
    pickup_detector: PickupDetector | None = None,
    dialogue_detector: DialogueDetector | None = None,
    reconnect_guard: NetworkReconnectGuard | None = None,
    sunrise_h: float = GAME_DEFAULT_SUNRISE_H,
    sunset_h: float = GAME_DEFAULT_SUNSET_H,
) -> TreeChoppingResult:
    """Follow the white line from the start tile to the road's end, chopping beside every task tile once.

    `sunrise_h` / `sunset_h`: the player's in-game daylight setting (气象钟 → 日照, server time)."""
    f_vision = FoodVision() if food_vision is None else food_vision
    p_detector = PickupDetector() if pickup_detector is None else pickup_detector
    d_detector = DialogueDetector() if dialogue_detector is None else dialogue_detector
    net_guard = NetworkReconnectGuard() if reconnect_guard is None else reconnect_guard
    observe = observe_line_route
    ox, _ = PLAYER_TILE_CENTER_XY
    light = line_light(game_hour_now(), sunrise_h, sunset_h)
    set_line_light(light)  # Brightness limits follow the server clock (refreshed every step).

    trees_chopped = 0
    grid_steps = 0
    food_eaten = 0

    try:
        if not ensure_axe_equipped(runtime, adapter, vision):
            return TreeChoppingResult(False, 0, 0, 0, "axe_equip_failed")
        tc._ensure_walk_mode(runtime, adapter, runtime.capture())
        if align_camera:
            tc._pitch_to_top_down(runtime, adapter, steps=7, dy_step=200)
        frame = runtime.capture()
        if frame is None:
            runtime.log("未获取到游戏画面，自动砍树停止。")
            return TreeChoppingResult(False, 0, 0, 0, "empty_frame")
        tc._save_trace_snapshot("00_start", frame)

        # 1. Camera onto the route grid, then turned so the route's way on runs up the screen (`W` = forward).
        if align_camera:
            _align_camera_to_line(runtime, adapter)
            frame = _capture_or(runtime, frame)
        view = observe(frame)
        k_start = _start_quarter_turns(view)
        if k_start is None:
            runtime.log(
                "未在角色脚下找到白线。白线路线需要：路面铺耕种土路，路中间印上「印花 → 绿茵场」白线，"
                "砍树点铺原始沙土路；请站在路线起点的白线上，并先把镜头转到白线朝屏幕上方延伸、"
                "前方一段不被树冠挡住，再启动。"
            )
            return TreeChoppingResult(False, 0, 0, 0, "no_start_line")
        if k_start != 0:
            if not align_camera:
                runtime.log("白线没有朝屏幕上方延伸，且未开启自动转镜头：请把镜头转到路线朝前的方向再启动。")
                return TreeChoppingResult(False, 0, 0, 0, "no_start_line")
            _turn_quarter(runtime, adapter, k_start)
            frame = _capture_or(runtime, frame)
            view = observe(frame)
            runtime.log(f"已将镜头转{_quarter_turn_zh(k_start)}，让白线朝屏幕上方延伸（W 沿路前进）。", detail=True)
        tc._save_trace_snapshot("01_aligned", frame)
        lighting_zh = {"night": "夜间", "dusk": "黄昏"}.get(view.lighting, "白天")
        runtime.log(
            f"自动砍树已启动（白线路线：耕种土路 + 绿茵场白线，{lighting_zh}，{_light_zh(light, sunrise_h, sunset_h)}；"
            f"{tc.chop_plan_zh(chop_hits, chop_interval_s, chop_hold_s)}，长按拾取 {float(pickup_hold_s):.1f}s）。"
        )

        memories: list[tc._ChopMemory] = []
        seen_tiles: list[_SeenTile] = []
        loop_idx = 0
        tc._reset_trace_sequence()
        pending_progress_px = 0.0
        fwd_speed = tc.WALK_SPEED_INIT_PX_S
        speed_probe: tuple[float, LineRouteView] | None = None
        walk_chain = 0
        lateral_facing: str | None = None
        prev_rail_x: float | None = None
        off_line_recoveries = 0
        lost_count = 0
        lost_back_steps: list[int] = []  # `grid_steps` at each back step after losing the line.
        corner_aligns = 0
        # Road end: its screen row (`dy`) once seen past the line's end, followed by the distance walked while
        # the sprite hides it; `end_confirmed` once a probe step went past it and walked back.
        end_dy: float | None = None
        corner: LineBranch | None = None  # Nearest turn seen ahead, `dy` followed by the distance walked.
        # After a turn the leg just left lies beside the feet on this side, until the walk moves on.
        came_from: str | None = None
        since_turn_px = 0.0
        hidden_walks = 0
        end_confirmed = False
        end_seen_on_leg = False
        blind_probes = 0
        back_steps = 0
        hidden_on_leg = False
        tree_cap = max(0, int(max_trees))
        step_cap = max(1, int(max_grid_steps))

        def _finish_tree(outcome: str) -> TreeChoppingResult | None:
            if outcome == "vitality_exhausted":
                runtime.log(f"检测到「联机生机值已耗尽」提示，自动砍树安全停止（共完成 {trees_chopped} 处砍树点）。")
                return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "vitality_exhausted")
            if tree_cap > 0 and trees_chopped >= tree_cap:
                runtime.log(f"已达到设定砍树上限（{trees_chopped} 处），自动砍树完成。")
                return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "max_trees_reached")
            return None

        def _new_leg() -> None:
            nonlocal end_dy, end_confirmed, end_seen_on_leg, blind_probes, back_steps, hidden_on_leg
            nonlocal corner_aligns, prev_rail_x, lateral_facing, corner, hidden_walks
            end_dy, end_confirmed, end_seen_on_leg, blind_probes, back_steps = None, False, False, 0, 0
            corner, hidden_walks = None, 0
            hidden_on_leg, corner_aligns = False, 0
            prev_rail_x = None
            lateral_facing = None

        def _back_onto_end(seen: LineRouteView) -> None:
            """Walked past the line's end: `S` back onto its last tile (the end is `gap_behind_px` behind)."""
            nonlocal pending_progress_px, lateral_facing, end_confirmed, end_dy, back_steps
            past: LineRouteView | None = seen
            for _ in range(3):
                if past is None:
                    break
                gap = past.gap_behind_px
                if gap is None or gap <= END_ON_TILE_GAP_PX:
                    break
                back_steps += 1
                dur = max(0.14, min(0.60, tc.BACKWARD_TURN_S + float(gap) / fwd_speed))
                _walk("backward", dur)
                pending_progress_px -= float(gap)
                past = _settled_line_view(runtime, observe)
            lateral_facing = None
            end_confirmed = True
            end_dy = None  # Standing on it: never walk on toward an older estimate.

        def _walk(binding: str, seconds: float) -> None:
            tc._hold_binding_timed(adapter, binding, seconds)
            runtime.sleep(0.05)

        while grid_steps < step_cap and not runtime.stopped:
            t_loop = time.perf_counter()
            light = line_light(game_hour_now(), sunrise_h, sunset_h)
            set_line_light(light)
            probe, speed_probe = speed_probe, None
            chain_before, walk_chain = walk_chain, 0
            frame = runtime.capture()
            if frame is None:
                return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "empty_frame")

            rec_res = net_guard.check_and_recover(runtime, frame, adapter=adapter, require_visual_hint=True)
            match rec_res:
                case NetworkOk():
                    pass
                case NetworkRecovered():
                    if align_camera:
                        tc._pitch_to_top_down(runtime, adapter, steps=4, dy_step=180)
                        _align_camera_to_line(runtime, adapter, max_iters=4)
                    prev_rail_x = None
                    continue
                case NetworkFatal() | NetworkStopped():
                    return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "network_disconnected")
                case _ as unreachable:
                    assert_never(unreachable)

            if (
                vision.tool_tab_ready
                and not vision.is_tool_visible(frame, runtime=runtime)
                and callable(getattr(runtime, "ocr", None))
            ):
                cleared, refreshed = dismiss_fishing_blocking_popup(runtime, frame)
                if cleared and refreshed is not None:
                    frame = refreshed

            if tc._has_vitality_exhausted_toast(runtime, frame):
                runtime.log(f"检测到「联机生机值已耗尽」提示，自动砍树安全停止（共完成 {trees_chopped} 处砍树点）。")
                return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "vitality_exhausted")

            ok_stam, eaten_now, frame = tc._ensure_stamina(
                runtime, adapter, vision, f_vision, frame, auto_eat=auto_eat, dialogue_detector=d_detector
            )
            food_eaten += eaten_now
            if not ok_stam:
                return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "no_stamina")
            if frame is None:
                continue

            view = observe(frame)
            # The game camera also turns by itself (live 01:07 run: ~20 deg right after a tree fell).
            if (
                align_camera
                and view.skew_deg is not None
                and view.leg_rows >= LINE_SKEW_MIN_ROWS
                and abs(view.skew_deg) > LINE_YAW_RETRIM_DEG
            ):
                runtime.log(f"镜头偏转 {view.skew_deg:+.1f}°，按白线回正镜头。", detail=True)
                _align_camera_to_line(runtime, adapter, max_iters=3)
                prev_rail_x = None
                probe = None
                refreshed = runtime.capture()
                if refreshed is not None:
                    frame = refreshed
                    view = observe(frame)

            if probe is not None:
                p_dur, p_view = probe
                p_shift = (
                    view.rail_x - p_view.rail_x if view.rail_x is not None and p_view.rail_x is not None else 0.0
                )
                moved = _landmark_progress(p_view, view, pending_progress_px, p_shift)
                if moved is not None:
                    sample = max(0.0, moved - WALK_GLIDE_PX) / max(0.05, p_dur - tc.WALK_DEAD_S)
                    sample = max(tc.WALK_SPEED_MIN_PX_S, min(tc.WALK_SPEED_MAX_PX_S, sample))
                    fwd_speed = (1.0 - tc.WALK_SPEED_EMA) * fwd_speed + tc.WALK_SPEED_EMA * sample
                    pending_progress_px = moved
            rail_followed = 0.0
            if view.rail_x is not None and prev_rail_x is not None:
                d_rail = float(view.rail_x) - prev_rail_x
                if tc._follow_road_shift(memories, list(view.tiles), pending_progress_px, d_rail):
                    rail_followed = d_rail
            prev_rail_x = float(view.rail_x) if view.rail_x is not None else None
            fresh_tiles = tc._track_chop_memories(memories, list(view.tiles), pending_progress_px)
            _track_seen_tiles(seen_tiles, fresh_tiles, pending_progress_px, memories)
            if end_dy is not None:
                end_dy = float(end_dy + pending_progress_px)
            if corner is not None:
                corner = LineBranch(corner.side, corner.dy + pending_progress_px, corner.reach_px, corner.jog)
            since_turn_px += max(0.0, pending_progress_px)
            if since_turn_px >= GRID_STEP_Y:
                came_from = None
            pending_progress_px = 0.0
            corner = _track_corner(corner, view, came_from)
            if view.end_ahead and view.ahead_px >= LEG_GOES_ON_PX:
                end_dy = -float(view.ahead_px)
                end_seen_on_leg = True
            elif view.ahead_px >= LEG_GOES_ON_PX and not view.end_ahead:
                end_dy = None  # The line goes on past where the end was expected (misread, or a new leg).
            if view.hidden_ahead:
                hidden_on_leg = True
            if view.ahead_px >= LEG_GOES_ON_PX:
                blind_probes = 0
                back_steps = 0
                end_confirmed = False

            loop_idx += 1
            tc._save_trace_step(loop_idx, frame)
            runtime.log(
                f"#{loop_idx:03d} 步{grid_steps} {_view_log(view)} "
                f"终点dy={'-' if end_dy is None else f'{end_dy:+.0f}'} "
                f"拐角={'-' if corner is None else f'{corner.side[0].upper()}{corner.dy:+.0f}'} "
                f"新砖={[(t.side, round(t.dx), round(t.dy)) for t in fresh_tiles]} 记忆={len(memories)} "
                f"速度={fwd_speed:.0f}{f' 记忆随路平移={rail_followed:+.0f}' if rail_followed else ''} "
                f"感知={(time.perf_counter() - t_loop) * 1000.0:.0f}ms",
                detail=True,
            )

            br_here = _branch_at_feet(view, came_from)
            if br_here is None and corner is not None and -CORNER_AT_FEET_DY_PX <= corner.dy <= CORNER_PASSED_DY_PX:
                br_here = corner  # Seen on the way here; hidden now (hood, axe, crown).
            # A line ahead that only starts past open ground (not under the sprite) is another stretch beyond the
            # turn (a lane right next to this one, 12-12 21:03), not this leg going on.
            corner_here = br_here is not None and (
                view.ahead_px < LEG_GOES_ON_PX or view.ahead_gap_px > LEG_MAX_GAP_ROWS
            )

            # 0. No leg through the feet.
            if (
                view.rail_x is None
                and not corner_here
                # The line shows again further on; or just turned onto a leg whose near part the sprite covers
                # and a crown the rest (the turn was taken at a corner that was seen).
                and (view.resume_ahead_px is not None or hidden_walks > 0 or came_from is not None)
                and hidden_walks < HIDDEN_WALK_MAX
            ):
                hidden_walks += 1
                runtime.log("白线被树冠挡住，按原方向继续走一步。", detail=True)
                hidden_s = float(walk_step_s)
                if corner is not None and corner.dy < -CORNER_AT_FEET_DY_PX:
                    # Never blindly past a corner still ahead: stop on its row.
                    travel = -corner.dy - STEP_AIM_PX - WALK_GLIDE_PX
                    hidden_s = max(0.08, min(hidden_s, tc.WALK_DEAD_S + max(0.0, travel) / fwd_speed))
                _walk("forward", hidden_s)
                pending_progress_px += fwd_speed * max(0.0, hidden_s - tc.WALK_DEAD_S) + WALK_GLIDE_PX
                grid_steps += 1
                continue
            if view.rail_x is None and not corner_here:
                lost_count += 1
                lost_back_steps = [s for s in lost_back_steps if s > grid_steps - LINE_LOST_WINDOW_STEPS]
                lost_back_steps.append(grid_steps)
                if lost_count > LINE_LOST_MAX or len(lost_back_steps) >= LINE_LOST_WINDOW_MAX:
                    tc._save_trace_snapshot("03_route_end", frame)
                    runtime.log(
                        f"看不到脚下的白线，自动砍树停止（共完成 {trees_chopped} 处砍树点）。"
                        "请检查白线是否连续、有没有被物件挡住。"
                    )
                    return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "line_lost")
                runtime.log("脚下看不到白线，先退回一小步再找。", detail=True)
                _walk("backward", tc.BACKWARD_TURN_S + 0.12)
                pending_progress_px -= fwd_speed * 0.12
                lateral_facing = None
                grid_steps += 1
                continue
            lost_count = 0

            # 1. Off the line: back onto it before deciding anything else.
            if view.rail_x is not None and abs(view.rail_x - float(ox)) > tc.RAIL_OFF_ROAD_PX and not corner_here:
                if off_line_recoveries < tc.OFF_ROAD_MAX_RECOVERIES:
                    off_line_recoveries += 1
                    runtime.log(f"角色偏离白线 {view.rail_x - float(ox):+.0f}px，先横移回到线上。", detail=True)
                    final_rail, moved_side = tc._recenter_on_rail(
                        runtime, adapter, None, None,
                        min_offset_px=tc.RAIL_OFF_ROAD_PX, log_tag="偏离白线后", observe=observe,
                    )
                    if moved_side is not None:
                        lateral_facing = moved_side
                    if final_rail is not None:
                        tc._shift_chop_memories(memories, final_rail - view.rail_x)
                        tc._shift_chop_memories(seen_tiles, final_rail - view.rail_x)
                    prev_rail_x = final_rail
                    continue
            else:
                off_line_recoveries = 0

            # 2. Never-chopped task tile beside the current row: 进站.
            ready_tile, approach_dy = tc._select_ready_side_tile(fresh_tiles)
            for s in seen_tiles:  # A tile hidden on the way still sets where the next walk step stops.
                if s.misses > 0 and s.hits >= SEEN_TILE_MIN_HITS and (
                    -tc.SIDE_APPROACH_DY_PX <= s.pred_dy < -tc.SIDE_READY_DY_PX
                ):
                    approach_dy = s.pred_dy if approach_dy is None else max(approach_dy, s.pred_dy)
            if ready_tile is None:
                ready_tile = _hidden_ready_tile(seen_tiles)
                if ready_tile is not None:
                    runtime.log(
                        f"{'左' if ready_tile.side == 'west' else '右'}侧任务点此刻被树冠或角色挡住，"
                        "按之前看到的位置进站。",
                        detail=True,
                    )
            if ready_tile is not None:
                outcome, eaten_spur, chopped_dx, chopped_dy = tc._execute_side_spur_chop_transaction(
                    runtime, adapter, vision, f_vision, p_detector, d_detector,
                    preset=None, calibration=None,
                    initial_tile=ready_tile, initial_frame=frame,
                    chop_hits=chop_hits, chop_interval_s=chop_interval_s, pickup_hold_s=pickup_hold_s,
                    chop_hold_s=chop_hold_s,
                    auto_eat=auto_eat, walk_speed_px_s=fwd_speed,
                    refresh_first=chain_before >= 1,
                    facing_side=None if chain_before >= 1 else lateral_facing,
                    observe=observe,
                )
                food_eaten += eaten_spur
                if outcome == "no_stamina":
                    return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "no_stamina")
                if outcome == "axe_lost":
                    return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "axe_equip_failed")
                if outcome == "stopped":
                    break
                if outcome != "no_tree":
                    trees_chopped += 1
                final_rail, moved_side = tc._recenter_on_rail(
                    runtime, adapter, None, None,
                    first_turn_s=tc.REVERSE_TURN_S, log_tag="砍树后", observe=observe,
                )
                lateral_facing = moved_side
                rail_shift = final_rail - view.rail_x if final_rail is not None and view.rail_x is not None else 0.0
                live_tile = tc._locate_chopped_tile(
                    runtime, None, None, chopped_dx + rail_shift, chopped_dy, observe=observe
                )
                if live_tile is not None:
                    shift_dy = live_tile.dy - ready_tile.dy
                    tc._shift_chop_memories(memories, live_tile.dx - ready_tile.dx, shift_dy)
                    tc._shift_chop_memories(seen_tiles, live_tile.dx - ready_tile.dx, shift_dy)
                    memories.append(tc._ChopMemory(pred_dx=live_tile.dx, pred_dy=live_tile.dy))
                else:
                    shift_dy = chopped_dy - ready_tile.dy
                    tc._shift_chop_memories(memories, rail_shift, shift_dy)
                    tc._shift_chop_memories(seen_tiles, rail_shift, shift_dy)
                    memories.append(tc._ChopMemory(pred_dx=chopped_dx + rail_shift, pred_dy=chopped_dy))
                last = memories[-1]
                seen_tiles[:] = [
                    s for s in seen_tiles
                    if math.hypot(s.pred_dx - last.pred_dx, s.pred_dy - last.pred_dy) > tc.CHOP_MEMORY_MATCH_PX
                ]
                if end_dy is not None:
                    end_dy = float(end_dy + shift_dy)
                prev_rail_x = final_rail
                grid_steps += 1
                side_zh = "左侧 A" if ready_tile.side == "west" else "右侧 D"
                if outcome == "no_tree":
                    runtime.log(f"{side_zh[:2]}这块任务点旁没有树（挥第一斧时角色被带离了白线），已跳过并记住此处。")
                    continue
                runtime.log(
                    f"已完成第 {trees_chopped} 处砍树点（{side_zh} 进站{tc.chop_done_zh(chop_hits, chop_hold_s)} + 长按拾取）。"
                )
                finished = _finish_tree(outcome)
                if finished is not None:
                    return finished
                continue

            dead_s = tc.WALK_DEAD_S if chain_before >= 1 else tc.WALK_DEAD_FROM_REST_S

            # 3. The line turns off this tile: line the row up with the branch, then turn the camera onto it.
            if corner_here and br_here is not None:
                if corner_aligns < CORNER_ALIGN_MAX and br_here.dy < -CORNER_ROW_AHEAD_TOL_PX:
                    corner_aligns += 1
                    travel = -br_here.dy - END_BACK_AIM_PX - WALK_GLIDE_PX
                    dur = max(0.08, min(0.30, dead_s + max(0.0, travel) / fwd_speed))
                    _walk("forward", dur)
                    pending_progress_px += fwd_speed * max(0.0, dur - dead_s) + WALK_GLIDE_PX
                    grid_steps += 1
                    continue
                if corner_aligns < CORNER_ALIGN_MAX and br_here.dy > CORNER_ROW_BEHIND_TOL_PX:
                    corner_aligns += 1
                    dur = max(0.14, min(0.45, tc.BACKWARD_TURN_S + (br_here.dy - END_BACK_AIM_PX) / fwd_speed))
                    _walk("backward", dur)
                    pending_progress_px -= fwd_speed * max(0.0, dur - tc.BACKWARD_TURN_S)
                    lateral_facing = None
                    grid_steps += 1
                    continue
                remembered = br_here is corner and _branch_at_feet(view, came_from) is None
                if br_here.jog:
                    # Z bend: the next leg runs the same way one tile aside. One standing step across onto it;
                    # turning there would face a one-tile leg the sprite hides whole.
                    east = br_here.side == "east"
                    runtime.log(
                        f"白线在脚下向{'右' if east else '左'}错开一格后继续向前（Z 字弯），"
                        f"横移一格接上{'（拐角此刻被挡住，按之前看到的位置）' if remembered else ''}，不转镜头。",
                        detail=True,
                    )
                    sign = 1.0 if east else -1.0
                    # The next leg runs a tile aside of this one: from where this leg reads at the feet (a short
                    # first tap leaves the rest for the next look).
                    next_leg_dx = (float(view.rail_x) - float(ox) if view.rail_x is not None else 0.0) + sign * float(
                        GRID_STEP_X
                    )
                    tap_s = max(
                        0.05, min(0.40, (abs(next_leg_dx) - tc.STAND_LATERAL_GLIDE_PX) / tc.STAND_LATERAL_PX_PER_S)
                    )
                    tc._hold_binding_timed(adapter, "right" if east else "left", tap_s)
                    runtime.sleep(0.10)
                    after = _settled_line_view(runtime, observe)
                    # The ground's shift from where a leg reads now: the next one, or after a short tap still
                    # this one (whichever the tap's nominal travel puts nearer). Unseen, that nominal travel.
                    shift = -sign * (tc.STAND_LATERAL_GLIDE_PX + tc.STAND_LATERAL_PX_PER_S * tap_s)
                    if after is not None and after.rail_x is not None:
                        this_leg = float(ox) + next_leg_dx - sign * float(GRID_STEP_X)
                        next_leg = float(ox) + next_leg_dx
                        seen_x = float(after.rail_x)
                        was = next_leg if abs(seen_x - (next_leg + shift)) <= abs(seen_x - (this_leg + shift)) else this_leg
                        shift = seen_x - was
                    tc._shift_chop_memories(memories, shift)
                    tc._shift_chop_memories(seen_tiles, shift)
                    _new_leg()
                    lateral_facing = "east" if east else "west"
                    prev_rail_x = None if after is None or after.rail_x is None else float(after.rail_x)
                    # The stretch just crossed now leaves the feet on the other side: not a turn.
                    came_from, since_turn_px = ("west" if east else "east"), 0.0
                    grid_steps += 1
                    continue
                k = -1 if br_here.side == "west" else 1
                if not align_camera:
                    runtime.log("白线在此转弯，但未开启自动转镜头，自动砍树停止。")
                    return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "corner_needs_camera")
                runtime.log(
                    f"白线在脚下向{'左' if k < 0 else '右'}拐{'（拐角此刻被挡住，按之前看到的位置）' if remembered else ''}，"
                    "镜头转 90° 让下一段朝前。",
                    detail=True,
                )
                tc._rotate_chop_memories(memories, k)
                seen_tiles.clear()
                _turn_quarter(runtime, adapter, k)
                _new_leg()
                # Turned right (`k=+1`, east comes up) the leg just left now runs off to the east; left, west.
                came_from, since_turn_px = ("east" if k > 0 else "west"), 0.0
                grid_steps += 1
                continue

            # 4. The line goes on ahead: walk, steering onto it, just far enough for the next stop.
            end_left = (
                end_dy is not None and end_dy < -(STEP_AIM_PX + 15.0) and view.under_feet and not end_confirmed
            )
            corner_left = corner is not None and corner.dy < -CORNER_AT_FEET_DY_PX
            hidden_on = view.resume_ahead_px is not None and view.ahead_px < LEG_GOES_ON_PX
            hidden_walks = hidden_walks + 1 if hidden_on else 0
            if view.ahead_px >= LEG_GOES_ON_PX or end_left or corner_left or (hidden_on and hidden_walks <= HIDDEN_WALK_MAX):
                targets: list[float] = []
                if approach_dy is not None:
                    targets.append(approach_dy)
                targets += [
                    b.dy for b in view.branches
                    if -view.ahead_px - 0.5 * GRID_STEP_Y <= b.dy < -CORNER_AT_FEET_DY_PX
                ]
                if end_dy is not None:
                    targets.append(end_dy)
                if corner is not None and corner.dy < -CORNER_AT_FEET_DY_PX:
                    targets.append(corner.dy)
                if targets:
                    tgt = max(targets)
                    travel = -tgt - (STEP_AIM_FAR_PX if tgt < -90.0 else STEP_AIM_PX)
                    step_dur = max(0.08, min(tc.CRUISE_STEP_S, dead_s + travel / fwd_speed))
                elif view.ahead_px >= 300.0:
                    step_dur = max(float(walk_step_s), tc.CRUISE_STEP_S)
                else:
                    step_dur = float(walk_step_s)
                trim_key: str | None = None
                trim_s = 0.0
                if view.rail_x is not None and abs(view.rail_x - float(ox)) > tc.TRIM_DEADBAND_PX:
                    rail_dx = view.rail_x - float(ox)
                    trim_key = "right" if rail_dx > 0.0 else "left"
                    trim_s = min(tc.LATERAL_TRIM_MAX_S, tc.LATERAL_TRIM_GAIN * abs(rail_dx) / tc.LATERAL_STEER_PX_PER_S)
                walk_chain = chain_before + 1
                if chain_before >= 1 and step_dur >= tc.SPEED_SAMPLE_MIN_STEP_S:
                    speed_probe = (float(step_dur), view)
                tc._walk_forward_with_trim(adapter, step_dur, trim_key, trim_s)
                runtime.sleep(0.05)
                pending_progress_px += fwd_speed * max(0.0, step_dur - dead_s) + WALK_GLIDE_PX
                grid_steps += 1
                if align_camera and grid_steps % 10 == 0:
                    tc._pitch_to_top_down(runtime, adapter, steps=1, dy_step=140)
                continue

            # 5. The line ends at the feet (or runs on hidden): settle it with short probe steps.
            # Past the end where soil shows beyond the line's end; with only foliage there (a crown), once the
            # probes have found nothing further on.
            past_end = (
                view.gap_behind_px is not None
                and view.gap_behind_px > END_ON_TILE_GAP_PX
                and (view.behind_capped or blind_probes >= BLIND_PROBE_MAX)
            )
            if view.rail_x is not None and past_end and view.ahead_px < LEG_GOES_ON_PX and back_steps < 3:
                _back_onto_end(view)  # Already past the line's end (pickup walk, glide, the last probe).
                grid_steps += 1
                continue
            if not end_confirmed and blind_probes < BLIND_PROBE_MAX:
                blind_probes += 1
                grid_steps += 1
                _walk("forward", END_PROBE_S)
                pending_progress_px += fwd_speed * max(0.0, END_PROBE_S - dead_s) + WALK_GLIDE_PX
                after = _settled_line_view(runtime, observe)
                if after is None:
                    continue
                if (
                    after.rail_x is not None
                    and not after.under_feet
                    and after.gap_behind_px is not None
                    and after.behind_capped
                ):
                    _back_onto_end(after)  # Walked past the line's end.
                    runtime.log("白线在此结束：多走一步脚下已没有线，退回到最后一格。", detail=True)
                elif after.rail_x is None:
                    _walk("backward", tc.BACKWARD_TURN_S + max(0.0, END_PROBE_S - dead_s))
                    pending_progress_px -= fwd_speed * max(0.0, END_PROBE_S - dead_s)
                    lateral_facing = None
                    end_confirmed = True
                continue

            # Route end: a last look from the side when a crown hid the line on this leg and its end never showed.
            if align_camera and hidden_on_leg and not end_seen_on_leg:
                found = 0
                for k in (-1, 1):
                    _turn_quarter(runtime, adapter, k)
                    peek_frame = runtime.capture()
                    peek = observe(peek_frame) if peek_frame is not None else None
                    if (
                        peek is not None
                        and peek.rail_x is not None
                        and abs(peek.rail_x - float(ox)) <= START_RAIL_MAX_PX
                        and peek.ahead_px >= PEEK_LEG_MIN_PX
                    ):
                        found = k
                        break
                    _turn_quarter(runtime, adapter, -k)
                grid_steps += 1
                hidden_on_leg = False
                if found:
                    tc._rotate_chop_memories(memories, found)
                    seen_tiles.clear()
                    _new_leg()
                    runtime.log(
                        f"白线被树冠挡住，转镜头后发现向{'左' if found < 0 else '右'}还有路，继续沿线前进。", detail=True
                    )
                    continue

            tc._save_trace_snapshot("03_route_end", frame)
            runtime.log(f"终点判定：{_view_log(view)}", detail=True)
            runtime.log(f"已沿白线走到路线终点，自动砍树完成（共完成 {trees_chopped} 处砍树点）。")
            return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "route_end")

        if runtime.stopped:
            return TreeChoppingResult(False, trees_chopped, grid_steps, food_eaten, "stopped")
        runtime.log(f"已达到单趟最大步数保护上限（{step_cap} 步），自动砍树停止（共完成 {trees_chopped} 处砍树点）。")
        return TreeChoppingResult(True, trees_chopped, grid_steps, food_eaten, "max_steps_reached")
    except tc.NavigationError:
        if runtime.stopped:
            tc._log_stopped_summary(runtime, trees_chopped)
        raise
    finally:
        set_line_light(LineLight())
        adapter.release()
