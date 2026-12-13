"""Path-patrol auto-fishing action (`路径自动钓鱼`) for 《星布谷地》(Petit Planet).

Combines paved-road tile patrol (`path_tile_vision`) with the shared fish-shadow detection,
closed-loop cast reticle aiming, bite/red-line reel loop, harvest OCR, stamina guard, and
multi-account fishing statistics — completely independent of coastline-segmentation patrol
(`coastal_fishing.py`).

Workflow:
1. Equip fishing rod, disable sprint, lock top-down camera pitch, self-calibrate the live CIE
   Lab road anchor under the player's feet, and orient the camera so the paved path runs UP.
2. Patrol strictly along the paved path (`urban_asphalt` / `retro_street` / `square_stone` /
   `fan_stone` / `multi_road` / `custom`, supporting 1/2/3-tile widths, 90° corners, and 180°
   dead-end shuttle turnarounds).
3. On every patrol step, scan adjacent water (ocean, river, or pond — with the paved road
   explicitly masked out) for castable fish shadows via `CoastalVision` / `detect_fish_shadows`.
4. When a target fish shadow is spotted, stop walking, run closed-loop `aim_and_cast_reticle`
   and shared `finish_cast_and_reel`, record stats & footprints, re-align top-down pitch/yaw to
   the road, and resume path patrol.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
import math
from typing import assert_never

import cv2
from maa.custom_action import CustomAction
import numpy as np

from maapetit.agent.img_types import Frame

from maapetit.agent.bazaar_fishing_vision import segment_bazaar_canal
from maapetit.agent.claim_assist import (
    CollectionAssistVision,
    HudFootprintsClaimState,
    maybe_claim_hud_footprints,
)
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.coastal_ai import get_fish_detector
from maapetit.agent.coastal_vision import (
    COASTAL_FISH_MAX_Y,
    COAST_RED_LINE_ROI,
    CoastalAdaptiveTracker,
    CoastalVision,
    FishShadow,
    aim_and_cast_reticle,
    detect_fish_shadows,
    detect_runtime_reticle,
    normalize_fish_target_quality,
    resolve_coastal_cast_strategy,
    segment_coastal_scene,
    select_fish_shadows,
)
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_shared import (
    CastCaught,
    CastDurationReached,
    CastEscaped,
    CastMiss,
    CastNetworkFailed,
    CastNetworkRecovered,
    CastReelOutcome,
    CastReelPolicy,
    CastStamina,
    CastStopped,
    FallbackEatBlocked,
    FallbackEatRecovered,
    FallbackEatStopped,
    FallbackEatUnconfirmed,
    FishingModeConfig,
    FishingRuntimeHooks,
    StaminaExhausted,
    StaminaReady,
    check_network_guard,
    ensure_stamina,
    finish_cast_and_reel,
    pitch_to_top_down,
    try_fallback_eat,
)
from maapetit.agent.fishing_stats import FishingSessionTracker
from maapetit.agent.fishing_stop import (
    FishingStopController,
    format_stop_reason_tag,
    parse_fishing_stop_policy,
)
from maapetit.agent.fishing_vision import (
    CENTER_TOAST_ROI,
    FishingVision,
    MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS,
    dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped,
    finish_catch_dialogue,
    format_harvest_summary,
    has_fishing_blocking_popup_cue,
    inspect_catch_toast_rarity,
    is_cast_line_active,
    is_idle_hud,
    make_idle_hud_ready_fn,
    make_pre_eat_ready_fn,
    recognize_catch_info,
    retract_cast_and_wait,
    retract_if_line_still_active,
    run_reel_loop,
)
from maapetit.agent.food_vision import FoodVision, perform_safe_eat
from maapetit.agent.game_keys import Binding
from maapetit.agent.game_view import DisplayProfile
from maapetit.agent.navigation.beacon_nav import VK_LSHIFT, _is_sprinting
from maapetit.agent.navigation.controller import ForegroundInput, relative_camera
from maapetit.agent.network_recovery import (
    NetworkFatal,
    NetworkOk,
    NetworkReconnectGuard,
    NetworkRecovered,
    NetworkStopped,
)
from maapetit.agent.path_tile_vision import (
    ForwardPathView,
    PLAYER_TILE_CENTER_XY,
    PathLabCalibration,
    PathTilePreset,
    _fill_enclosed_holes,
    build_path_hud_mask,
    build_path_preset,
    calibrate_path_lab_anchor,
    choose_initial_path_quarter_turns,
    choose_initial_path_turn_deg,
    detect_ambient_lighting_mode,
    estimate_path_skew_deg,
    observe_path_forward_view,
    segment_path_and_markers,
)
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import active_clock, task_time
from maapetit.agent.tree_chopping_line import (
    LineLight,
    estimate_route_yaw_deg,
    game_hour_now,
    line_light,
    observe_line_route,
    segment_line_route,
    set_line_light,
)


_LSHIFT_BINDING = Binding("key", VK_LSHIFT)
_BAG_FULL_KEYWORDS = ("背包已满", "背包空间不足", "bag is full", "inventory is full")

ROUTE_STYLE_TILES = "tiles"
ROUTE_STYLE_LINE = "line"

_PATH_MODE_CONFIG = FishingModeConfig(
    mode_label="路径自动钓鱼",
    pitch_steps=8,
    pitch_dy=210,
    pitch_settle_s=0.10,
)

_PATH_CAST_REEL_POLICY = CastReelPolicy(
    unconfirmed_cast_log_fmt="第 {cast_idx} 竿未确认进入垂钓状态，继续沿路径巡逻。",
    escaped_retract_log_fmt="第 {cast_idx} 竿目标鱼影已游走，提前收竿继续巡逻。",
    incomplete_reel_log_fmt="第 {cast_idx} 竿收线未完成（状态：{reel_outcome}），继续巡逻。",
    red_line_bounds=COAST_RED_LINE_ROI,
)

# Camera calibration & continuous smooth patrol constants.
YAW_PX_PER_DEG: float = 17.2
YAW_DAMPED_PX_PER_DEG: float = 13.8
YAW_CAMERA_SETTLE_S: float = 0.08
YAW_ALIGN_TOL_DEG: float = 2.2
YAW_PARALLEL_DEADBAND_DEG: float = 1.8
YAW_DRIFT_RETRIM_DEG: float = 7.5
QUARTER_TURN_TOTAL_DX: int = 1548  # ~90 deg at 17.2 px/deg

WALK_STEP_S: float = 0.26
LATERAL_TOL_PX: float = 14.0
LATERAL_TRIM_MIN_S: float = 0.055
LATERAL_TRIM_MAX_S: float = 0.13
LATERAL_SPRINT_MAX_S: float = 0.08
LATERAL_NUDGE_COOLDOWN_S: float = 0.20
STALL_CHECK_INTERVAL_S: float = 0.55
STALL_MAD_MIN: float = 1.2
MAX_STALL_BEFORE_TURN: int = 3
MAX_LOST_ROAD_STEPS: int = 8
NET_CHECK_INTERVAL_S: float = 1.0
TOAST_OCR_INTERVAL_S: float = 2.5
SHARP_CORNER_MIN_DEG: float = 38.0
SPRINT_TOGGLE_COOLDOWN_S: float = 0.45
CORNER_BRAKE_SETTLE_S: float = 0.06

# Fish target castability window in normalized 1280x720 coordinates.
FISH_CAST_MAX_DIST_PX: float = 470.0


def _compute_lateral_pulse(
    err_x: float | None,
    corridor_width_px: float,
    *,
    sprinting: bool = False,
    last_err_x: float = 0.0,
) -> tuple[str | None, float]:
    """Overdamped proportional lateral pulse `(side_key, seconds)` to center feet without ping-pong.

    Never latches `A`/`D` across a 250ms ONNX inference tick (which caused 0.6s / 180px wall-to-wall
    overshoots): instead emits a bounded short pulse (`0.04s..0.13s` walking, `0.04s..0.08s` sprinting)
    targeting ~55% of `err_x` (38% if error flipped sign) so feet converge monotonically inside the deadband.
    """
    if err_x is None:
        return (None, 0.0)
    err = float(err_x)
    deadband = max(LATERAL_TOL_PX, min(32.0, 0.14 * float(corridor_width_px)))
    if abs(err) <= deadband:
        return (None, 0.0)
    side = "right" if err > 0.0 else "left"
    # Diagonal lateral speed while W is held (~0.707 * forward speed): walk ~235 px/s, sprint ~450 px/s.
    lat_speed = 450.0 if sprinting else 235.0
    max_s = LATERAL_SPRINT_MAX_S if sprinting else LATERAL_TRIM_MAX_S
    gain = 0.38 if (last_err_x * err < 0.0 and abs(last_err_x) < 120.0) else 0.56
    pulse_s = max(LATERAL_TRIM_MIN_S, min(max_s, (gain * abs(err)) / lat_speed))
    return (side, round(pulse_s, 3))


def _pulse_lateral_while_walking(adapter: ForegroundInput, side_key: str, seconds: float) -> None:
    """Tap `left`/`right` briefly while `W` stays continuously held, releasing before the next capture."""
    dur = max(0.0, min(0.20, float(seconds)))
    if dur < 0.025:
        return
    side_b = adapter.bindings.get(side_key)
    if side_b is None:
        return
    adapter.check()
    adapter._down(side_b)
    try:
        adapter.wait(dur, restore=False)
    finally:
        _release_binding(adapter, side_b)


def _is_path_sprinting(frame: Frame | None, runtime: Runtime | None = None) -> bool:
    """Detect whether the in-game Sprint toggle is currently active, respecting 16:10 vertical scale."""
    if frame is None or getattr(frame, "ndim", 0) != 3 or frame.size == 0:
        return False
    v_scale = float(getattr(runtime, "capture_vertical_scale", 1.0)) if runtime is not None else 1.0
    try:
        return bool(_is_sprinting(frame, vertical_scale=v_scale))
    except TypeError:
        return bool(_is_sprinting(frame))


def _toggle_sprint_key(adapter: ForegroundInput, runtime: Runtime | None = None) -> None:
    """Tap Left Shift briefly to toggle Sprint on/off without releasing movement keys."""
    adapter.check()
    adapter._down(_LSHIFT_BINDING)
    try:
        adapter.wait(0.035, restore=False)
    finally:
        _release_binding(adapter, _LSHIFT_BINDING)
    if runtime is not None:
        runtime.sleep(0.03)


def _step_backward(adapter: ForegroundInput, seconds: float) -> None:
    """Gently hold `backward` (`S`) to pull back onto a corner or dead-end tile after momentum overshoot."""
    dur = max(0.0, min(0.42, float(seconds)))
    if dur < 0.04:
        return
    back = adapter.bindings.get("backward")
    if back is None:
        return
    adapter.check()
    adapter._down(back)
    try:
        adapter.wait(dur, restore=False)
    finally:
        _release_binding(adapter, back)


def _send_camera_yaw(controller, dx: int, *, instant: bool = True) -> None:
    """Send horizontal relative camera yaw delta (`humanize=False` for lag-free continuous glide)."""
    delta = int(dx)
    if delta == 0:
        return
    if instant:
        try:
            relative_camera(controller, delta, 0, humanize=False)
            return
        except TypeError:
            pass
    relative_camera(controller, delta, 0)


def _path_parallel_yaw_step(
    heading_err_deg: float | None,
    last_heading_err_deg: float,
    *,
    foot_err_x: float | None = None,
    sprinting: bool = False,
) -> int:
    """Responsive, critically-damped Stanley + parallel camera yaw step (`dx` px).

    - Calibrated against `YAW_PX_PER_DEG = 17.2`: applies ~52%–67% proportional correction per
      capture tick (dropping to ~32% on sign flip) so any 2°–20° yaw error converges cleanly in
      1–2 ticks (~0.2s) instead of drifting off-road over several seconds.
    - Blends a bounded Stanley cross-track yaw bias (`<= ±7.5°`) whenever `|foot_err_x| > 6 px`
      so walking `W` actively glides back onto the exact centerline of narrow 1-wide roads.
    - Inside `±YAW_PARALLEL_DEADBAND_DEG` -> `0` (rock-steady camera, zero jitter).
    """
    if heading_err_deg is None:
        return 0
    err = float(heading_err_deg)
    if abs(err) > 48.0:
        return 0
    if foot_err_x is not None and abs(float(foot_err_x)) > 6.0 and abs(err) <= 28.0:
        fx_err = float(foot_err_x)
        excess = math.copysign(abs(fx_err) - 6.0, fx_err)
        cte_gain = 0.085 if sprinting else 0.125
        cte_deg = max(-7.5, min(7.5, cte_gain * excess))
        err += cte_deg
    if abs(err) <= YAW_PARALLEL_DEADBAND_DEG or abs(err) > 48.0:
        return 0
    prev = float(last_heading_err_deg)
    if prev * err < 0.0 and abs(prev) < 30.0:
        gain = 5.5
        cap = 155
    elif abs(err) >= 10.0 and prev * err > 0.0:
        gain = 11.5
        cap = 285
    else:
        gain = 9.0
        cap = 220
    dx = int(max(-cap, min(cap, round(err * gain))))
    return dx if abs(dx) >= 14 else (14 if err > 0.0 else -14)


def _sample_foot_ground_diag(frame: Frame | None) -> str:
    """Sample median HSV & BGR just below the player's boots for zero-guess lighting diagnostics."""
    if frame is None or getattr(frame, "ndim", 0) != 3 or frame.size == 0:
        return "none"
    h, w = frame.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    y0, y1 = max(0, int(round(466 * sy))), min(h, int(round(522 * sy)))
    x0, x1 = max(0, int(round(605 * sx))), min(w, int(round(675 * sx)))
    if y1 <= y0 or x1 <= x0:
        return "none"
    crop = frame[y0:y1, x0:x1]
    hsv = cv2.cvtColor(crop, cv2.COLOR_BGR2HSV)
    mh, ms, mv = (int(round(float(np.median(hsv[:, :, i])))) for i in range(3))
    mb, mg, mr = (int(round(float(np.median(crop[:, :, i])))) for i in range(3))
    return f"HSV=({mh},{ms},{mv})/BGR=({mb},{mg},{mr})"


def _frame_ground_mad(prev_bgr: Frame | None, curr_bgr: Frame | None) -> float:
    """Measure mean absolute luminance diff in the central ground region to detect walk stalls."""
    if prev_bgr is None or curr_bgr is None or prev_bgr.shape != curr_bgr.shape or prev_bgr.ndim != 3:
        return 999.0
    h, w = prev_bgr.shape[:2]
    y0, y1 = int(h * 0.28), max(int(h * 0.28) + 1, int(h * 0.78))
    x0, x1 = int(w * 0.18), max(int(w * 0.18) + 1, int(w * 0.82))
    pg = cv2.cvtColor(prev_bgr[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    cg = cv2.cvtColor(curr_bgr[y0:y1, x0:x1], cv2.COLOR_BGR2GRAY)
    return float(np.mean(cv2.absdiff(pg, cg))) if pg.size > 0 else 0.0


def _release_binding(adapter: ForegroundInput, binding: Binding) -> None:
    if binding.kind == "mouse":
        adapter.release_mouse(binding.code)
    else:
        adapter.release_key(binding.code)


def _walk_forward_with_trim(
    adapter: ForegroundInput,
    seconds: float,
    lateral_binding: str | None,
    lateral_s: float,
) -> None:
    """Hold `forward` for `seconds`, blending `left`/`right` during the start to stay centered."""
    dur = max(0.0, float(seconds))
    if dur <= 0.0:
        return
    adapter.check()
    fwd = adapter.bindings.get("forward")
    lat = max(0.0, float(lateral_s)) if lateral_binding else 0.0
    if not lateral_binding or lat < LATERAL_TRIM_MIN_S * 0.5:
        adapter._down(fwd)
        try:
            adapter.wait(dur, restore=False)
        finally:
            _release_binding(adapter, fwd)
        return
    lat = max(LATERAL_TRIM_MIN_S, min(lat, dur))
    side = adapter.bindings.get(lateral_binding)
    adapter._down(fwd)
    try:
        adapter._down(side)
        try:
            adapter.wait(lat, restore=False)
        finally:
            _release_binding(adapter, side)
        if dur - lat > 0.0:
            adapter.wait(dur - lat, restore=False)
    finally:
        _release_binding(adapter, fwd)


def _segment_pathside_water(
    bgr: Frame,
    path_mask: Frame,
    *,
    tracker: CoastalAdaptiveTracker | None = None,
    use_ai: bool = True,
) -> tuple[Frame, Frame | None]:
    """Build `(water_mask, road_exclude_mask)` covering ocean, canal, and inland river/pond water.

    Runs HSV inland/canal cleanup and hole filling at half resolution (with vectorized LUT hole fill)
    so per-frame patrol overhead stays < 10 ms even at 1280x720, while explicitly subtracting the
    dilated `path_mask` so dark asphalt roads and blue decals never produce false fish shadows.
    """
    h, w = bgr.shape[:2]
    sx = w / 1280.0
    ocean, seg_pier = segment_coastal_scene(
        bgr,
        tracker=tracker if tracker is not None else CoastalAdaptiveTracker(),
        use_ai=use_ai,
    )

    # Downsample to half-res (`640x360`) for all HSV/morphological/hole-fill operations (~4-10x faster).
    if h >= 480 and w >= 800:
        hw, hh = w // 2, h // 2
        bgr_s = cv2.resize(bgr, (hw, hh), interpolation=cv2.INTER_AREA)
        water_s = cv2.resize(ocean, (hw, hh), interpolation=cv2.INTER_NEAREST)
        pm_s = (
            cv2.resize(path_mask, (hw, hh), interpolation=cv2.INTER_NEAREST)
            if path_mask is not None and np.any(path_mask)
            else None
        )
    else:
        hw, hh = w, h
        bgr_s = bgr
        water_s = ocean.copy()
        pm_s = path_mask if path_mask is not None and np.any(path_mask) else None

    sxs, sys = hw / 1280.0, hh / 720.0
    scale_s = sxs * sys
    dil_k = max(7, int(round(19 * sxs)) | 1)
    road_ex_s = (
        cv2.dilate(pm_s, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (dil_k, dil_k)))
        if pm_s is not None
        else np.zeros((hh, hw), dtype=np.uint8)
    )

    min_water_px = int(round(8000 * scale_s))
    hsv = cv2.cvtColor(bgr_s, cv2.COLOR_BGR2HSV)
    hh_c, ss_c, vv_c = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    b_ch = bgr_s[:, :, 0].astype(np.int16)
    g_ch = bgr_s[:, :, 1].astype(np.int16)
    r_ch = bgr_s[:, :, 2].astype(np.int16)

    grass_or_foliage = (
        (((g_ch - b_ch) >= 9) & ((g_ch - r_ch) >= 16))
        | ((hh_c < 86) & (vv_c < 135) & ((g_ch - r_ch) >= 16))
    )
    if np.any(grass_or_foliage):
        water_s[grass_or_foliage] = 0

    if int(np.count_nonzero(water_s)) < min_water_px:
        canal = segment_bazaar_canal(bgr_s)
        if np.any(grass_or_foliage):
            canal = canal.copy()
            canal[grass_or_foliage] = 0
        water_s = cv2.bitwise_or(water_s, canal)

    inland = (
        (hh_c >= 86)
        & (hh_c <= 114)
        & ((ss_c >= 192) | ((vv_c >= 110) & (ss_c >= 135)))
        & (vv_c >= 36)
        & (vv_c <= 235)
        & ((b_ch - r_ch) >= 34)
        & ((g_ch - b_ch) <= 8)
    ).astype(np.uint8) * 255
    inland[: max(1, int(round(72 * sys))), :] = 0
    ok_k = max(3, int(round(7 * sxs)) | 1)
    ck_k = max(5, int(round(15 * sxs)) | 1)
    inland = cv2.morphologyEx(inland, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ok_k, ok_k)))
    inland = cv2.morphologyEx(inland, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ck_k, ck_k)))
    stone_like = (hh_c >= 104) & (ss_c < 125) & (vv_c >= 105)
    if np.any(stone_like):
        water_s[stone_like] = 0
    water_s = cv2.bitwise_or(water_s, inland)

    hud = build_path_hud_mask(hh, hw)
    hud[max(0, int(round(295 * sys))) : min(hh, int(round(470 * sys))), max(0, int(round(590 * sxs))) : min(hw, int(round(735 * sxs)))] = 255
    hud[min(hh, int(round(445 * sys))) :, min(hw, int(round(1132 * sxs))) :] = 255
    hud[min(hh, int(round(545 * sys))) :, min(hw, int(round(990 * sxs))) :] = 255
    water_s[hud > 0] = 0
    water_s = _fill_enclosed_holes(water_s, max_hole_area=max(600, int(round(16000 * scale_s))))
    water_s[hud > 0] = 0

    if np.any(road_ex_s):
        water_s = cv2.bitwise_and(water_s, cv2.bitwise_not(road_ex_s))

    if (hw, hh) != (w, h):
        water = cv2.resize(water_s, (w, h), interpolation=cv2.INTER_NEAREST)
        road_exclude = (
            cv2.resize(road_ex_s, (w, h), interpolation=cv2.INTER_NEAREST)
            if np.any(road_ex_s)
            else np.zeros((h, w), dtype=np.uint8)
        )
    else:
        water = water_s
        road_exclude = road_ex_s

    if np.any(road_exclude):
        water = cv2.bitwise_and(water, cv2.bitwise_not(road_exclude))
        combined_exclude = cv2.bitwise_or(seg_pier, road_exclude) if seg_pier is not None else road_exclude
    else:
        combined_exclude = seg_pier
    return (water, combined_exclude)


def _detect_inland_river_fish_fallback(
    bgr: Frame,
    water_mask: Frame,
    *,
    max_y: int,
    player_xy: tuple[float, float],
) -> list[FishShadow]:
    """OpenCV local-contrast fallback for dark fish silhouettes inside teal inland rivers/ponds."""
    h, w = bgr.shape[:2]
    scale = (h * w) / (720.0 * 1280.0)
    sx = w / 1280.0
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    hh = hsv[:, :, 0]
    # Exclude bright stone walls while keeping deep-blue/teal fish silhouettes (`S >= 145`) inside open river water.
    open_river = ((water_mask > 0) & ((hh <= 100) | (hsv[:, :, 1] >= 155))).astype(np.uint8) * 255
    er_k = max(17, int(round(31 * sx)) | 1)
    core_water = cv2.erode(open_river, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (er_k, er_k)))
    core_water[min(h, max_y) :, :] = 0
    if int(np.count_nonzero(core_water)) < int(round(1500 * scale)):
        return []
    vv = hsv[:, :, 2].astype(np.float32)
    blur_k = max(31, int(round(75 * sx)) | 1)
    bg_v = cv2.GaussianBlur(vv, (blur_k, blur_k), 0)
    diff = bg_v - vv
    cand = ((core_water > 0) & (diff >= 8.0) & (vv <= 88.0)).astype(np.uint8) * 255
    cand = cv2.morphologyEx(cand, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    cand = cv2.morphologyEx(cand, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
    num, labels, stats, cents = cv2.connectedComponentsWithStats(cand)
    min_a = max(70, int(round(105 * scale)))
    max_a = max(min_a + 1, int(round(9500 * scale)))
    hits: list[FishShadow] = []
    for lbl in range(1, num):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        if not (min_a <= area <= max_a):
            continue
        x, y = int(stats[lbl, cv2.CC_STAT_LEFT]), int(stats[lbl, cv2.CC_STAT_TOP])
        bw, bh = int(stats[lbl, cv2.CC_STAT_WIDTH]), int(stats[lbl, cv2.CC_STAT_HEIGHT])
        ar = max(bw, bh) / float(max(1, min(bw, bh)))
        if ar > 4.2:
            continue
        comp = labels == lbl
        peak = float(np.max(diff[comp]))
        if peak < 13.5:
            continue
        cx, cy = float(cents[lbl][0]), float(cents[lbl][1])
        hits.append(
            FishShadow(
                cx=cx,
                cy=cy,
                area_px=area,
                peak_contrast=round(peak, 1),
                box=(x, y, bw, bh),
                dist_to_player=math.hypot(cx - player_xy[0], cy - player_xy[1]),
                is_gold=False,
                source="inland_river",
            )
        )
    return hits


def detect_pathside_fish_shadows(
    bgr: Frame,
    path_mask: Frame,
    *,
    target_quality: str = "all",
    tracker: CoastalAdaptiveTracker | None = None,
    use_ai: bool = True,
) -> list[FishShadow]:
    """Detect castable fish shadows in water adjacent to the paved road, excluding road pixels."""
    h, w = bgr.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    eff_tracker = tracker if tracker is not None else CoastalAdaptiveTracker()
    water, exclude_mask = _segment_pathside_water(bgr, path_mask, tracker=eff_tracker, use_ai=use_ai)
    if int(np.count_nonzero(water)) < int(round(2500 * sx * sy)):
        return []

    ox, oy = PLAYER_TILE_CENTER_XY[0] * sx, PLAYER_TILE_CENTER_XY[1] * sy
    max_y_px = int(round(COASTAL_FISH_MAX_Y * sy))
    raw_fishes = detect_fish_shadows(
        bgr,
        ocean_mask=water,
        max_y=max_y_px,
        player_xy=(ox, oy),
        tracker=eff_tracker,
        pier_mask=exclude_mask,
        use_ai=use_ai,
    )
    # Use pure FishDetectorAI (`fish_det.onnx`) in live mode (`use_ai=True`); only fall back to
    # OpenCV local-contrast silhouettes in offline synthetic tests (`use_ai=False` or absent weights).
    if not raw_fishes and (not use_ai or get_fish_detector() is None):
        raw_fishes = _detect_inland_river_fish_fallback(
            bgr,
            water,
            max_y=max_y_px,
            player_xy=(ox, oy),
        )
    if not raw_fishes:
        return []
    max_dist = FISH_CAST_MAX_DIST_PX * max(sx, sy)
    filtered: list[FishShadow] = []
    for fish in raw_fishes:
        fx = min(w - 1, max(0, int(round(fish.cx))))
        fy = min(h - 1, max(0, int(round(fish.cy))))
        if exclude_mask is not None and exclude_mask[fy, fx] > 0:
            continue
        if math.hypot(fish.cx - ox, fish.cy - oy) > max_dist:
            continue
        filtered.append(fish)
    return select_fish_shadows(filtered, target_quality=target_quality)


def _runtime_hooks() -> FishingRuntimeHooks:
    return FishingRuntimeHooks.from_namespace(globals())


@dataclass(frozen=True)
class _PathAimCancelled:
    cancel_reason: str | None


@dataclass(frozen=True)
class _PathAimStamina:
    frame: Frame | None


@dataclass(frozen=True)
class _PathAimStopped:
    pass


_PathAttemptOutcome = CastReelOutcome | _PathAimCancelled | _PathAimStamina | _PathAimStopped


def _normalize_1280x720(frame: Frame) -> Frame:
    h, w = frame.shape[:2]
    if (w, h) == (1280, 720):
        return frame[:, :, :3]
    return cv2.resize(frame[:, :, :3], (1280, 720), interpolation=cv2.INTER_AREA)


def _observe_white_line_as_path_view(
    frame: Frame,
    *,
    steps_since_turn: int,
    back_side: str | None,
) -> tuple[Frame, ForwardPathView]:
    """Bridge upstream #289's white-line route engine (`耕种土路 + 绿茵场白线`) into `(road_mask, ForwardPathView)`."""
    h, w = frame.shape[:2]
    f720 = _normalize_1280x720(frame)
    line_m, soil_m, _ = segment_line_route(f720)
    road_720 = cv2.bitwise_or(line_m, soil_m)
    road_mask = road_720 if (w, h) == (1280, 720) else cv2.resize(road_720, (w, h), interpolation=cv2.INTER_NEAREST)

    lv = observe_line_route(f720)
    skip_side = ("east" if back_side == "right" else ("west" if back_side == "left" else None)) if steps_since_turn < 2 else None
    br = next((b for b in lv.branches if abs(b.dy) <= 44.0 and b.side != skip_side), None)

    rail_x = lv.rail_x
    turn_deg = 0.0
    dead_end = False
    turn_dy: float | None = None

    if br is not None and lv.ahead_px < 40.0:
        if br.jog:
            # 1-tile Z-bend on white line: step across laterally onto the next leg without rotating camera!
            base_x = float(rail_x) if rail_x is not None else float(PLAYER_TILE_CENTER_XY[0])
            rail_x = base_x + (100.0 if br.side == "east" else -100.0)
            turn_deg = 0.0
        else:
            turn_deg = 90.0 if br.side == "east" else -90.0
            turn_dy = float(br.dy)
    elif lv.ahead_px < 40.0 and lv.resume_ahead_px is None and (lv.end_ahead or not lv.hidden_ahead):
        if lv.rail_x is not None or lv.under_feet or lv.behind_px >= 25.0:
            dead_end = True
            turn_deg = 180.0

    q_turn = 2 if dead_end else (0 if abs(turn_deg) <= 33.0 else (1 if turn_deg > 0 else -1))
    left_px = sum(int(b.reach_px) * 30 for b in lv.branches if b.side == "west" and b.side != skip_side)
    right_px = sum(int(b.reach_px) * 30 for b in lv.branches if b.side == "east" and b.side != skip_side)

    line_heading = (
        float(lv.skew_deg)
        if lv.skew_deg is not None and lv.leg_rows >= 8 and abs(turn_deg) <= 33.0
        else None
    )
    approaching_line_bend = bool(
        dead_end
        or abs(turn_deg) > 33.0
        or lv.ahead_px < 190.0
        or any(abs(b.dy) <= 185.0 and b.side != skip_side for b in lv.branches)
    )

    return (
        road_mask,
        ForwardPathView(
            rail_x=rail_x,
            road_width_px=100.0,
            estimated_width_tiles=1,
            under_foot_ratio=1.0 if lv.under_feet else (0.25 if lv.rail_x is not None else 0.0),
            ahead_path_px=int(round(lv.ahead_px * 35.0)),
            far_ahead_path_px=int(round(max(0.0, lv.ahead_px - 140.0) * 35.0)),
            left_turn_px=left_px,
            right_turn_px=right_px,
            skew_deg=lv.skew_deg,
            at_dead_end=dead_end,
            recommended_quarter_turns=q_turn,
            left_turn_dy=turn_dy if turn_deg < 0 else None,
            right_turn_dy=turn_dy if turn_deg > 0 else None,
            recommended_turn_deg=turn_deg,
            corridor_angle_deg=turn_deg if turn_deg != 0.0 else 0.0,
            corridor_width_px=100.0,
            heading_err_deg=line_heading,
            very_far_straight_px=int(round(max(0.0, lv.ahead_px - 180.0) * 35.0)),
            approaching_bend=approaching_line_bend,
            foot_x=rail_x,
        ),
    )


@agent_action("maapetit.path_fishing")
class PathFishingAction(CustomAction):
    """Standalone path-tile / white-line patrol + auto-fishing action (`路径自动钓鱼`)."""

    def _pitch_to_top_down(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        steps: int | None = None,
        dy_step: int | None = None,
    ) -> None:
        pitch_to_top_down(
            runtime,
            adapter,
            _PATH_MODE_CONFIG,
            steps=steps,
            dy_step=dy_step,
            hooks=_runtime_hooks(),
        )

    def _ensure_walk_mode(self, runtime: Runtime, adapter: ForegroundInput, frame: Frame | None) -> None:
        if not _is_path_sprinting(frame, runtime):
            return
        _toggle_sprint_key(adapter, runtime)
        runtime.sleep(0.05)

    def _turn_camera_deg(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        angle_deg: float,
    ) -> None:
        """Rotate camera smoothly at ~60 Hz micro-steps by `angle_deg` (`±45°`, `±90°`, `±135°`, `180°`)."""
        deg = float(angle_deg)
        if abs(deg) < 1.0:
            return
        adapter.release()
        adapter.check()
        rem_dx = int(round(deg * YAW_PX_PER_DEG))
        while rem_dx != 0 and not runtime.stopped:
            chunk = max(-140, min(140, rem_dx))
            _send_camera_yaw(runtime.controller, chunk, instant=True)
            rem_dx -= chunk
            if rem_dx != 0:
                runtime.sleep(0.015)
        if runtime.stopped:
            return
        runtime.sleep(YAW_CAMERA_SETTLE_S)

    def _turn_camera_quarters(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        quarters: int,
    ) -> None:
        """Rotate camera cleanly by `quarters * 90 deg` (`+1` = right/east, `-1` = left/west, `2` = 180°)."""
        k = int(quarters)
        if k == 0:
            return
        turns = 2 if abs(k) >= 2 else 1
        sign = 1.0 if k > 0 else -1.0
        self._turn_camera_deg(runtime, adapter, sign * turns * 90.0)

    def _align_parallel_to_path(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        route_style: str,
        preset: PathTilePreset,
        calibration: PathLabCalibration | None,
        max_iters: int = 5,
        tol_deg: float = 4.0,
        ignore_back_side: str | None = None,
        steps_since_turn: int = 99,
    ) -> float | None:
        """Damped closed-loop alignment keeping the camera strictly parallel to the travel corridor."""
        prev_err: float | None = None
        for _ in range(max(1, int(max_iters))):
            if runtime.stopped:
                return prev_err
            frame = runtime.capture()
            if frame is None:
                return prev_err
            err: float | None
            if route_style == ROUTE_STYLE_LINE:
                f720 = _normalize_1280x720(frame)
                lv = observe_line_route(f720)
                err = float(lv.skew_deg) if lv.skew_deg is not None and lv.leg_rows >= 8 else estimate_route_yaw_deg(f720)
            else:
                pm, _, _ = segment_path_and_markers(frame, preset=preset, calibration=calibration)
                v = observe_path_forward_view(
                    frame,
                    preset=preset,
                    calibration=calibration,
                    ignore_back_side=ignore_back_side,
                    steps_since_turn=steps_since_turn,
                    precomputed_path_mask=pm,
                    compute_skew=False,
                )
                err = v.heading_err_deg
                if err is None and v.corridor_angle_deg is not None and abs(v.corridor_angle_deg) <= 75.0:
                    err = float(v.corridor_angle_deg)
            if err is None or abs(err) <= float(tol_deg) or abs(err) > 78.0:
                return err
            if prev_err is not None and abs(err) > abs(prev_err) + 6.0:
                return err
            prev_err = err
            cap_px = 360 if abs(err) > 18.0 else 240
            dx = max(-cap_px, min(cap_px, int(round(err * YAW_DAMPED_PX_PER_DEG))))
            if abs(dx) < 16:
                dx = 16 if err >= 0.0 else -16
            adapter.check()
            _send_camera_yaw(runtime.controller, dx, instant=True)
            runtime.sleep(YAW_CAMERA_SETTLE_S)
        return prev_err

    def _center_on_road_standing(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        route_style: str,
        preset: PathTilePreset,
        calibration: PathLabCalibration | None,
        max_iters: int = 2,
        tol_px: float = 22.0,
    ) -> None:
        """Gently sidestep (`A`/`D` at walk speed) onto the road centerline before continuous patrol starts."""
        for _ in range(max(1, int(max_iters))):
            if runtime.stopped:
                return
            frame = runtime.capture()
            if frame is None:
                return
            if route_style == ROUTE_STYLE_LINE:
                _, view = _observe_white_line_as_path_view(frame, steps_since_turn=99, back_side=None)
            else:
                pm, _, _ = segment_path_and_markers(frame, preset=preset, calibration=calibration)
                view = observe_path_forward_view(
                    frame,
                    preset=preset,
                    calibration=calibration,
                    precomputed_path_mask=pm,
                    compute_skew=False,
                )
            cx = view.foot_x if view.foot_x is not None else view.rail_x
            if cx is None:
                return
            err_x = float(cx) - float(PLAYER_TILE_CENTER_XY[0])
            if abs(err_x) <= float(tol_px) or abs(err_x) > 220.0:
                return
            side_key = "right" if err_x > 0.0 else "left"
            # Pure standing sidestep moves ~275 px/s at walk speed; step 68% of error so we never overshoot.
            step_s = max(0.05, min(0.22, (0.68 * abs(err_x)) / 275.0))
            _pulse_lateral_while_walking(adapter, side_key, step_s)
            runtime.sleep(0.08)

    def _trim_camera_yaw(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        preset: PathTilePreset,
        calibration: PathLabCalibration | None,
        *,
        max_iters: int = 3,
    ) -> float | None:
        """Damped closed-loop horizontal camera alignment using 4-fold polygon-edge road datum."""
        prev_skew: float | None = None
        for _ in range(max(1, int(max_iters))):
            if runtime.stopped:
                return prev_skew
            frame = runtime.capture()
            if frame is None:
                return prev_skew
            skew = estimate_path_skew_deg(frame, preset=preset, calibration=calibration)
            if skew is None:
                return prev_skew
            if abs(skew) <= YAW_ALIGN_TOL_DEG:
                return skew
            if prev_skew is not None and abs(skew) > abs(prev_skew) + 5.0:
                return skew
            prev_skew = skew
            raw_dx = int(round(skew * YAW_DAMPED_PX_PER_DEG))
            dx = max(-220, min(220, raw_dx))
            if abs(dx) < 16:
                dx = 16 if skew >= 0.0 else -16
            adapter.check()
            relative_camera(runtime.controller, dx, 0)
            runtime.sleep(YAW_CAMERA_SETTLE_S)
        return prev_skew

    def _attempt_fish_catch(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        coastal_vision: CoastalVision,
        fishing_vision: FishingVision,
        detector: DialogueDetector,
        food_vision: FoodVision,
        target: FishShadow,
        *,
        route_style: str,
        path_preset: PathTilePreset,
        calibration: PathLabCalibration | None,
        coastal_tracker: CoastalAdaptiveTracker,
        target_quality: str,
        cast_strategy_name: str,
        bite_timeout: float,
        reel_timeout: float,
        record_harvest: bool,
        cast_idx: int,
        duration_expired_fn,
        network_guard: NetworkReconnectGuard,
    ) -> _PathAttemptOutcome:
        """Aim reticle at `target`, cast, wait for bite, reel in, and settle harvest OCR via typed ADTs."""
        cast_strategy = resolve_coastal_cast_strategy(cast_strategy_name)
        cached_aim_road: list[Frame | None] = [None]

        def _aim_fish_detector(aim_frame: Frame) -> list[FishShadow]:
            # Camera is locked while holding LMB to aim; reuse segmented road mask across aim frames.
            road_mask = cached_aim_road[0]
            if road_mask is None or road_mask.shape[:2] != aim_frame.shape[:2]:
                if route_style == ROUTE_STYLE_LINE:
                    f720 = _normalize_1280x720(aim_frame)
                    lm, sm, _ = segment_line_route(f720)
                    r720 = cv2.bitwise_or(lm, sm)
                    ah, aw = aim_frame.shape[:2]
                    road_mask = r720 if (aw, ah) == (1280, 720) else cv2.resize(r720, (aw, ah), interpolation=cv2.INTER_NEAREST)
                else:
                    pm, _, _ = segment_path_and_markers(aim_frame, preset=path_preset, calibration=calibration)
                    road_mask = pm
                cached_aim_road[0] = road_mask
            return detect_pathside_fish_shadows(
                aim_frame,
                road_mask,
                target_quality=target_quality,
                tracker=coastal_tracker,
            )

        init_frame_for_w = getattr(runtime, "last_frame", None)
        half_w = (
            0.5 * float(init_frame_for_w.shape[1])
            if isinstance(init_frame_for_w, np.ndarray) and init_frame_for_w.ndim >= 2
            else float(PLAYER_TILE_CENTER_XY[0])
        )
        water_side = "left" if float(target.cx) < half_w else "right"
        cancel_dir = "right" if water_side == "left" else "left"
        try:
            aim_res = aim_and_cast_reticle(
                runtime,
                adapter,
                coastal_vision,
                fishing_vision,
                mode="strict",
                initial_target=target,
                ocean_side=water_side,
                target_quality=target_quality,
                fish_detector=_aim_fish_detector,
                cancel_direction=cancel_dir,
                tracker=coastal_tracker,
                verify_fish_before_release=cast_strategy.verify_fish_before_release,
                predictive_lead=cast_strategy.predictive_lead,
                direct_first_move=bool(getattr(cast_strategy, "direct_first_move", False)),
            )
        except TypeError:
            aim_res = aim_and_cast_reticle(
                runtime,
                adapter,
                coastal_vision,
                fishing_vision,
                mode="strict",
                initial_target=target,
                ocean_side=water_side,
                target_quality=target_quality,
                fish_detector=_aim_fish_detector,
                cancel_direction=cancel_dir,
                tracker=coastal_tracker,
                verify_fish_before_release=cast_strategy.verify_fish_before_release,
                predictive_lead=cast_strategy.predictive_lead,
            )
        if aim_res.status == "stopped" or runtime.stopped:
            return _PathAimStopped()
        if aim_res.status == "stamina":
            return _PathAimStamina(frame=aim_res.frame)
        if aim_res.status == "cancelled":
            runtime.log(
                f"路径钓鱼瞄准取消（原因：{aim_res.cancel_reason or 'unknown'}），继续沿路径巡逻。",
                detail=True,
            )
            return _PathAimCancelled(cancel_reason=aim_res.cancel_reason)

        return finish_cast_and_reel(
            runtime,
            adapter,
            fishing_vision,
            detector,
            food_vision,
            policy=_PATH_CAST_REEL_POLICY,
            bite_timeout=bite_timeout,
            reel_timeout=reel_timeout,
            record_harvest=record_harvest,
            cast_idx=cast_idx,
            detect_reticle=lambda f: detect_runtime_reticle(coastal_vision, runtime, f),
            duration_expired_fn=duration_expired_fn,
            network_guard=network_guard,
            hooks=_runtime_hooks(),
        )

    def run(self, context, argv):
        runtime = Runtime(context)
        fishing_vision = FishingVision(fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN)
        coastal_vision = CoastalVision()
        detector = DialogueDetector(vertical_scale_fn=lambda: runtime.capture_vertical_scale)
        food_vision = FoodVision()
        adapter = runtime._foreground_input()

        params = parse_custom_param(argv.custom_action_param)
        raw_route = str(params.get("route_style") or ROUTE_STYLE_TILES).strip().lower()
        path_tile = params.get("path_tile", "urban_asphalt")
        if str(path_tile).strip().lower() == ROUTE_STYLE_LINE:
            raw_route = ROUTE_STYLE_LINE
        route_style = ROUTE_STYLE_LINE if raw_route == ROUTE_STYLE_LINE else ROUTE_STYLE_TILES
        custom_path_hsv = params.get("custom_path_hsv")
        path_preset = build_path_preset(path_tile=path_tile, custom_path_hsv=custom_path_hsv)
        route_label_zh = "耕种土路 + 绿茵场白线" if route_style == ROUTE_STYLE_LINE else path_preset.label_zh
        route_meta_key = ROUTE_STYLE_LINE if route_style == ROUTE_STYLE_LINE else path_preset.name

        max_catches = max(0, min(500, int(params.get("max_catches", 0))))
        bite_timeout = max(8.0, min(40.0, float(params.get("bite_timeout", 18.0))))
        reel_timeout = max(15.0, min(60.0, float(params.get("reel_timeout", 45.0))))
        auto_eat = bool(params.get("auto_eat", True))
        record_harvest = bool(params.get("record_harvest", True))
        auto_claim_footprints = bool(params.get("auto_claim_footprints", False))
        target_quality = normalize_fish_target_quality(params.get("target_quality", "all"))
        cast_strategy_name = str(params.get("cast_strategy") or "flick_cast")
        turn_mode = str(params.get("turn_mode", "shuttle") or "shuttle").strip().lower()
        if turn_mode not in ("shuttle", "stop"):
            turn_mode = "shuttle"

        stop_policy = parse_fishing_stop_policy(params, mode="path")
        if stop_policy.is_invalid_custom:
            runtime.log("路径自动钓鱼启用了自定义停止，但目标条数和最长时长均为 0，请至少填写一项大于 0 的条件。")
            return False
        stop_ctrl = FishingStopController(stop_policy, now_fn=active_clock())
        footprints_vision = CollectionAssistVision() if auto_claim_footprints else None
        if footprints_vision is not None and not footprints_vision.ready:
            footprints_vision = None
        footprints_state = HudFootprintsClaimState()

        if not fishing_vision.bite_ready:
            runtime.log("缺少咬钩图标模板 resource/image/fishing/bite_icon.png，无法启动路径自动钓鱼。")
            return False
        if not coastal_vision.reticle_ready:
            runtime.log("缺少抛竿落点模板 resource/image/fishing/cast_bobber_*.png，无法启动路径自动钓鱼。")
            return False
        stop_ctrl.start()

        target_note = stop_policy.startup_target_note()
        quality_note = (
            " + 仅钓金鱼" if target_quality == "gold_only"
            else (" + 金鱼优先" if target_quality == "gold_priority" else "")
        )
        eat_note = " + 零饥饿自动吃食物" if (auto_eat and food_vision.ready) else ""
        runtime.log(
            f"开始路径自动钓鱼（路线：{route_label_zh}，{target_note}{quality_note}{eat_note}）……"
        )

        casts = 0
        catches = 0
        gold_catches = 0
        eats = 0
        escaped = 0
        misses = 0
        patrol_steps = 0
        corners_turned = 0
        turnarounds = 0
        exhausted_recoveries = 0
        stop_reason = ""
        network_error_reason = ""
        harvest_counts: Counter[str] = Counter()
        coastal_tracker = CoastalAdaptiveTracker()
        network_guard = NetworkReconnectGuard.from_context(getattr(runtime, "context", context), params=params)
        stats_tracker = FishingSessionTracker(
            "path",
            record_harvest=record_harvest,
            meta={"route_style": route_style, "path_tile": route_meta_key, "target_quality": target_quality},
            clock=active_clock(),
        )

        def _summary(ending: str) -> str:
            eat_s = f"，自动进食 {eats} 次" if eats > 0 else ""
            nav_s = f"，沿砖 {patrol_steps} 步 / 转弯 {corners_turned} 次 / 掉头 {turnarounds} 次"
            harvest_s = (
                format_harvest_summary(harvest_counts, catches, fish_rarity=stats_tracker.fish_rarity)
                if record_harvest
                else ""
            )
            harvest_note = f"；渔获统计：{harvest_s}" if harvest_s else ""
            return (
                f"路径自动钓鱼{ending}：共抛竿 {casts} 次，成功钓获 {catches} 条"
                f"{nav_s}{eat_s}{harvest_note}。"
            )

        def _check_stop_reached() -> str | None:
            if max_catches > 0 and catches >= max_catches:
                return f"已达到目标钓获 {max_catches} 条"
            return stop_ctrl.check(catches)

        try:
            startup_frame = runtime.capture()
            stats_tracker.try_detect_account(runtime, frame=startup_frame)
            startup_net = check_network_guard(
                network_guard, runtime, startup_frame, fishing_vision, adapter, hooks=_runtime_hooks()
            )
            match startup_net:
                case NetworkFatal(message=msg):
                    network_error_reason = msg
                    return False
                case NetworkStopped():
                    return False
                case NetworkRecovered():
                    stats_tracker.try_detect_account(runtime)
                case NetworkOk():
                    pass
                case _ as unreachable:
                    assert_never(unreachable)
            if runtime.stopped:
                return False

            if not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                return False
            if runtime.stopped:
                return False

            self._ensure_walk_mode(runtime, adapter, runtime.capture())
            self._pitch_to_top_down(runtime, adapter)
            if runtime.stopped:
                return False

            init_frame = runtime.capture()
            calibration: PathLabCalibration | None = None
            if route_style == ROUTE_STYLE_LINE:
                set_line_light(line_light(game_hour_now()))
                f720_init = _normalize_1280x720(init_frame)
                init_skew = estimate_route_yaw_deg(f720_init)
                if init_skew is not None and abs(init_skew) > YAW_ALIGN_TOL_DEG:
                    self._turn_camera_deg(runtime, adapter, init_skew)
                    init_frame = runtime.capture()
                    f720_init = _normalize_1280x720(init_frame)
                init_lv = observe_line_route(f720_init)
                if init_lv.line_px < 250 or (init_lv.rail_x is None and not init_lv.branches):
                    runtime.log(
                        "开局未在角色脚下识别到「耕种土路 + 绿茵场白线」，请站在水岸旁白线路线上并将镜头大致朝向白线延伸方向后重试。"
                    )
                    stop_reason = "未检测到白线路线"
                    return False
                if init_lv.rail_x is not None and init_lv.ahead_px >= 40.0:
                    pass
                elif init_lv.branches:
                    b0 = max(init_lv.branches, key=lambda b: b.reach_px)
                    self._turn_camera_deg(runtime, adapter, 90.0 if b0.side == "east" else -90.0)
                elif init_lv.behind_px >= 40.0:
                    self._turn_camera_deg(runtime, adapter, 180.0)
                self._align_parallel_to_path(
                    runtime,
                    adapter,
                    route_style=route_style,
                    preset=path_preset,
                    calibration=None,
                    max_iters=5,
                    tol_deg=3.5,
                )
                self._center_on_road_standing(
                    runtime,
                    adapter,
                    route_style=route_style,
                    preset=path_preset,
                    calibration=None,
                    max_iters=2,
                    tol_px=22.0,
                )
            else:
                calibration = calibrate_path_lab_anchor(init_frame, preset=path_preset)
                init_mask, _, _ = segment_path_and_markers(init_frame, preset=path_preset, calibration=calibration)
                init_active = observe_path_forward_view(
                    init_frame,
                    preset=path_preset,
                    calibration=calibration,
                    precomputed_path_mask=init_mask,
                    compute_skew=False,
                )
                if calibration is None and int(np.count_nonzero(init_mask)) < 2500 and init_active.rail_x is None:
                    runtime.log(
                        f"开局未在脚下或身旁识别到「{path_preset.label_zh}」路径砖，请站在铺好的路径砖上（或紧贴路径砖岸边）后重试。"
                    )
                    stop_reason = "未检测到路径砖"
                    return False

                init_turn_deg = choose_initial_path_turn_deg(
                    init_frame,
                    preset=path_preset,
                    calibration=calibration,
                    precomputed_path_mask=init_mask,
                )
                init_light = detect_ambient_lighting_mode(init_frame)
                init_pm_px = int(np.count_nonzero(init_mask))
                init_foot_cx = init_active.foot_x if init_active.foot_x is not None else init_active.rail_x
                runtime.log(
                    f"开局路径初始化（光照={init_light}, Lab标定={'是' if calibration is not None else '否'}, "
                    f"pm={init_pm_px}, 宽={init_active.corridor_width_px:.0f}px, "
                    f"uf={init_active.under_foot_ratio:.2f}, ahead={init_active.ahead_path_px}, "
                    f"foot_x={f'{init_foot_cx:.0f}' if init_foot_cx is not None else 'None'}, "
                    f"脚下地面={_sample_foot_ground_diag(init_frame)}, "
                    f"开局转向={init_turn_deg:+.1f}°）。",
                    detail=True,
                )
                if abs(init_turn_deg) >= 5.0:
                    self._turn_camera_deg(runtime, adapter, init_turn_deg)
                    self._align_parallel_to_path(
                        runtime,
                        adapter,
                        route_style=route_style,
                        preset=path_preset,
                        calibration=calibration,
                        max_iters=5,
                        tol_deg=4.0,
                    )
                if abs(init_turn_deg) >= 5.0 or (
                    init_foot_cx is not None and abs(float(init_foot_cx) - float(PLAYER_TILE_CENTER_XY[0])) > 22.0
                ):
                    self._center_on_road_standing(
                        runtime,
                        adapter,
                        route_style=route_style,
                        preset=path_preset,
                        calibration=calibration,
                        max_iters=2,
                        tol_px=22.0,
                    )

            fwd_b = adapter.bindings.get("forward")
            walking = False

            def _set_walk_keys(want_fwd: bool) -> None:
                nonlocal walking
                if not want_fwd:
                    if walking:
                        _release_binding(adapter, fwd_b)
                        walking = False
                    return
                adapter.check()
                if not walking:
                    adapter._down(fwd_b)
                    walking = True

            def _stop_walking() -> None:
                _set_walk_keys(False)

            prev_motion_frame: Frame | None = None
            prev_motion_at = task_time.monotonic()
            last_net_check_at = 0.0
            last_toast_check_at = 0.0
            last_heading_err_deg = 0.0
            last_lat_err_x = 0.0
            last_lat_nudge_at = 0.0
            auto_downshifted_sprint = False
            last_sprint_toggle_at = 0.0
            stall_streak = 0
            lost_road_streak = 0
            turn_cooldown_steps = 0
            steps_since_turn = 99
            last_turn_deg = 0.0
            back_side: str | None = None
            steps_since_recal = 0
            skip_fish_until = 0.0
            skip_zones: list[tuple[float, float, float]] = []  # (cx, cy, expire_monotonic)

            def _observe_route(obs_frame: Frame, *, obs_back: str | None, obs_steps: int) -> tuple[Frame, ForwardPathView]:
                if route_style == ROUTE_STYLE_LINE:
                    set_line_light(line_light(game_hour_now()))
                    return _observe_white_line_as_path_view(
                        obs_frame,
                        steps_since_turn=obs_steps,
                        back_side=obs_back,
                    )
                pm_obs, _, _ = segment_path_and_markers(obs_frame, preset=path_preset, calibration=calibration)
                v_obs = observe_path_forward_view(
                    obs_frame,
                    preset=path_preset,
                    calibration=calibration,
                    ignore_back_side=obs_back,
                    steps_since_turn=obs_steps,
                    last_turn_deg=last_turn_deg,
                    precomputed_path_mask=pm_obs,
                    compute_skew=False,
                )
                return (pm_obs, v_obs)

            while not runtime.stopped:
                reached = _check_stop_reached()
                if reached is not None:
                    _stop_walking()
                    stop_reason = reached
                    runtime.log(f"已满足停止条件（{format_stop_reason_tag(reached)}），路径自动钓鱼安全收尾。")
                    break

                frame = runtime.capture()
                if runtime.stopped:
                    break
                now_m = task_time.monotonic()

                if (now_m - last_net_check_at) >= NET_CHECK_INTERVAL_S:
                    last_net_check_at = now_m
                    net_res = check_network_guard(
                        network_guard, runtime, frame, fishing_vision, adapter, hooks=_runtime_hooks()
                    )
                    match net_res:
                        case NetworkFatal(message=msg):
                            _stop_walking()
                            network_error_reason = msg
                            break
                        case NetworkStopped():
                            _stop_walking()
                            break
                        case NetworkRecovered():
                            _stop_walking()
                            if not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                                return False
                            self._pitch_to_top_down(runtime, adapter)
                            prev_motion_frame = None
                            continue
                        case NetworkOk():
                            pass
                        case _ as unreachable:
                            assert_never(unreachable)
                if runtime.stopped:
                    break

                if has_fishing_blocking_popup_cue(frame):
                    _stop_walking()
                    cleared, after_pop = dismiss_fishing_blocking_popup(runtime, frame)
                    if cleared:
                        if after_pop is not None:
                            frame = after_pop
                        prev_motion_frame = None
                        continue

                # Never run blocking OCR while moving (eliminates 350ms+ blind-sprint corner overshoots);
                # bag-full & multiplayer vitality toasts only appear when standing still or after a catch.
                if (not walking) and (now_m - last_toast_check_at) >= TOAST_OCR_INTERVAL_S:
                    last_toast_check_at = now_m
                    if (
                        runtime.find_text(
                            MULTIPLAYER_VITALITY_EXHAUSTED_KEYWORDS,
                            roi=CENTER_TOAST_ROI,
                            frame=frame,
                            ignore_case=True,
                        )
                        is not None
                    ):
                        _stop_walking()
                        stop_reason = "联机生机值已耗尽"
                        runtime.log("检测到「联机生机值已耗尽」提示，路径自动钓鱼安全停止。")
                        break

                    if runtime.find_text(_BAG_FULL_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True) is not None:
                        _stop_walking()
                        stop_reason = "背包已满"
                        runtime.log("检测到背包已满提示，路径自动钓鱼安全停止。")
                        break

                stam_res = ensure_stamina(
                    runtime,
                    adapter,
                    food_vision,
                    frame,
                    auto_eat=auto_eat,
                    mode=_PATH_MODE_CONFIG,
                    fishing_vision=fishing_vision,
                    dialogue_detector=detector,
                    hooks=_runtime_hooks(),
                )
                match stam_res:
                    case StaminaExhausted():
                        _stop_walking()
                        stop_reason = "饥饿值耗尽"
                        break
                    case StaminaReady(frame=latest_f, eats_added=eat_add, released=stam_released):
                        eats += eat_add
                        frame = latest_f
                        if stam_released:
                            walking = False
                            prev_motion_frame = None
                    case _ as unreachable:
                        assert_never(unreachable)

                # 1. Segment route ONCE per tick (<12 ms) BEFORE fish detection so corner braking is instant.
                active_back_side = back_side if steps_since_turn < 4 else None
                eff_steps_since_turn = 0 if steps_since_turn == 0 else (1 if steps_since_turn < 4 else steps_since_turn)
                if route_style != ROUTE_STYLE_LINE and steps_since_recal >= 35:
                    fresh_cal = calibrate_path_lab_anchor(frame, preset=path_preset)
                    if fresh_cal is not None:
                        calibration = fresh_cal
                        steps_since_recal = 0
                path_mask, view = _observe_route(frame, obs_back=active_back_side, obs_steps=eff_steps_since_turn)

                # 2. Sprint corner-safety guard: downshift out of Sprint 1.5~3 tiles before bends/dead-ends,
                #    and automatically restore Sprint once clear onto the next straightaway.
                is_sprinting_now = _is_path_sprinting(frame, runtime)
                if is_sprinting_now and view.approaching_bend and (now_m - last_sprint_toggle_at) >= SPRINT_TOGGLE_COOLDOWN_S:
                    _toggle_sprint_key(adapter, runtime)
                    auto_downshifted_sprint = True
                    is_sprinting_now = False
                    last_sprint_toggle_at = task_time.monotonic()
                    runtime.log("前方临近弯道或尽头，自动退出疾跑减速过弯。", detail=True)

                # 3. Path-lost / Sharp-corner / Dead-end safety checks run BEFORE heavy fish AI inference!
                if (
                    view.rail_x is None
                    and view.under_foot_ratio < 0.04
                    and view.ahead_path_px < 260
                    and max(view.left_turn_px, view.right_turn_px) < 800
                ):
                    _stop_walking()
                    lost_road_streak += 1
                    pm_px_now = int(np.count_nonzero(path_mask)) if path_mask is not None else 0
                    light_now = detect_ambient_lighting_mode(frame) if route_style != ROUTE_STYLE_LINE else ROUTE_STYLE_LINE
                    if lost_road_streak >= MAX_LOST_ROAD_STEPS:
                        stop_reason = "路径丢失" if route_style == ROUTE_STYLE_LINE else "路径砖丢失"
                        runtime.log(
                            f"连续 {lost_road_streak} 帧未检测到「{route_label_zh}」路径"
                            f"（光照={light_now}, pm={pm_px_now}），路径自动钓鱼安全停止。"
                        )
                        break
                    # If the road IS still clearly visible on screen beside the player (e.g. stepped slightly
                    # off a 1-wide road onto grass), sidestep back toward it instead of spinning 90° in place!
                    sidestepped_back = False
                    if pm_px_now >= 2200 and lost_road_streak <= 3:
                        fh, fw = path_mask.shape[:2]
                        sx_l, sy_l = fw / 1280.0, fh / 720.0
                        ox_l, oy_l = PLAYER_TILE_CENTER_XY[0] * sx_l, PLAYER_TILE_CENTER_XY[1] * sy_l
                        band_y0 = max(0, int(round(oy_l - 180.0 * sy_l)))
                        band_y1 = min(fh, int(round(oy_l + 180.0 * sy_l)))
                        bys, bxs = np.nonzero(path_mask[band_y0:band_y1, :])
                        if bxs.size >= 400:
                            dx_road = (float(np.median(bxs)) - ox_l) / max(sx_l, 1e-6)
                            if abs(dx_road) >= 55.0:
                                side_back = "right" if dx_road > 0.0 else "left"
                                step_back_s = max(0.12, min(0.24, abs(dx_road) / 300.0))
                                runtime.log(
                                    f"脚下短暂脱离路面（第 {lost_road_streak} 次，光照={light_now}, pm={pm_px_now}, "
                                    f"路面偏{'右' if dx_road > 0 else '左'} {abs(dx_road):.0f}px），横移回踩路面。",
                                    detail=True,
                                )
                                _pulse_lateral_while_walking(adapter, side_back, step_back_s)
                                runtime.sleep(0.06)
                                sidestepped_back = True
                    if not sidestepped_back:
                        runtime.log(
                            f"未检测到脚下路径（第 {lost_road_streak}/{MAX_LOST_ROAD_STEPS} 次，光照={light_now}, "
                            f"pm={pm_px_now}, uf={view.under_foot_ratio:.2f}, ah={view.ahead_path_px}, "
                            f"l={view.left_turn_px}, r={view.right_turn_px}, "
                            f"脚下地面={_sample_foot_ground_diag(frame)}），右转 90° 寻路。",
                            detail=True,
                        )
                        self._turn_camera_deg(runtime, adapter, 90.0)
                        last_turn_deg = 90.0
                        back_side = None
                        steps_since_turn = 0
                    prev_motion_frame = None
                    last_heading_err_deg = 0.0
                    continue
                lost_road_streak = 0

                # Trigger sharp corner immediately (and even earlier if still sprinting at full speed!).
                corner_turn_deg: float | None = None
                if turn_cooldown_steps == 0 and not view.at_dead_end:
                    if SHARP_CORNER_MIN_DEG < abs(view.recommended_turn_deg) < 155.0:
                        corner_turn_deg = float(view.recommended_turn_deg)
                    elif (
                        is_sprinting_now
                        and view.corridor_angle_deg is not None
                        and SHARP_CORNER_MIN_DEG < abs(view.corridor_angle_deg) < 155.0
                        and view.far_ahead_path_px < 1700
                    ):
                        early_dy = view.right_turn_dy if view.corridor_angle_deg > 0.0 else view.left_turn_dy
                        if early_dy is None or early_dy >= -150.0:
                            corner_turn_deg = float(view.corridor_angle_deg)

                if corner_turn_deg is not None:
                    was_walking_corner = walking
                    _stop_walking()
                    if is_sprinting_now:
                        _toggle_sprint_key(adapter, runtime)
                        auto_downshifted_sprint = True
                        is_sprinting_now = False
                        last_sprint_toggle_at = task_time.monotonic()
                    turn_deg = float(corner_turn_deg)
                    # Closed-loop post-brake positioning: NEVER blindly march forward on a stale pre-brake
                    # frame! Let momentum settle, inspect actual stopped position, back up with `S` if we
                    # slid past the corner, or take a gentle walk step if we braked slightly early.
                    if was_walking_corner:
                        runtime.sleep(CORNER_BRAKE_SETTLE_S)
                        brake_f = runtime.capture()
                        if runtime.stopped:
                            break
                        _, brake_view = _observe_route(
                            brake_f, obs_back=active_back_side, obs_steps=eff_steps_since_turn
                        )
                        post_arm_dy = brake_view.right_turn_dy if turn_deg > 0.0 else brake_view.left_turn_dy
                        if (post_arm_dy is not None and post_arm_dy > 16.0) or (
                            brake_view.under_foot_ratio < 0.22 and brake_view.rail_x is None
                        ):
                            overshoot_px = float(post_arm_dy) if (post_arm_dy is not None and post_arm_dy > 0.0) else 48.0
                            back_s = max(0.09, min(0.36, (overshoot_px + 12.0) / 260.0))
                            _step_backward(adapter, back_s)
                            runtime.sleep(0.04)
                            runtime.log(
                                f"拐角刹停略微冲过弯心（arm_dy={overshoot_px:+.0f}px），已按 S 后退 {back_s:.2f}s 回到弯心。",
                                detail=True,
                            )
                        elif (
                            post_arm_dy is not None
                            and post_arm_dy < -44.0
                            and brake_view.ahead_path_px >= 650
                            and abs(turn_deg) <= 110.0
                        ):
                            align_s = max(0.05, min(0.20, (abs(post_arm_dy) - 22.0) / 270.0))
                            _walk_forward_with_trim(adapter, align_s, None, 0.0)
                            runtime.sleep(0.03)
                    dir_word = "右转" if turn_deg > 0.0 else "左转"
                    deg_disp = int(round(abs(turn_deg)))
                    runtime.log(
                        f"检测到路径拐角（角度={turn_deg:+.1f}°, 宽={view.corridor_width_px:.0f}px, ahead={view.ahead_path_px}），执行{dir_word} {deg_disp}°继续沿宽路径直行。",
                        detail=True,
                    )
                    next_back_side = "right" if turn_deg > 0.0 else "left"
                    self._turn_camera_deg(runtime, adapter, turn_deg)
                    self._align_parallel_to_path(
                        runtime,
                        adapter,
                        route_style=route_style,
                        preset=path_preset,
                        calibration=calibration,
                        max_iters=3,
                        tol_deg=2.8,
                        ignore_back_side=next_back_side,
                        steps_since_turn=0,
                    )
                    self._center_on_road_standing(
                        runtime,
                        adapter,
                        route_style=route_style,
                        preset=path_preset,
                        calibration=calibration,
                        max_iters=1,
                        tol_px=24.0,
                    )
                    corners_turned += 1
                    last_turn_deg = turn_deg
                    back_side = next_back_side
                    steps_since_turn = 0
                    turn_cooldown_steps = 3
                    stall_streak = 0
                    last_heading_err_deg = 0.0
                    last_lat_err_x = 0.0
                    skip_zones.clear()
                    prev_motion_frame = None
                    continue

                if (turn_cooldown_steps == 0 and view.at_dead_end) or stall_streak >= MAX_STALL_BEFORE_TURN:
                    was_walking_end = walking
                    _stop_walking()
                    if is_sprinting_now:
                        _toggle_sprint_key(adapter, runtime)
                        auto_downshifted_sprint = True
                        is_sprinting_now = False
                        last_sprint_toggle_at = task_time.monotonic()
                    if view.at_dead_end and turn_mode == "stop":
                        stop_reason = "到达路径终点"
                        runtime.log("已到达巡逻路径终点，路径自动钓鱼安全结束。")
                        break
                    if was_walking_end and view.at_dead_end:
                        runtime.sleep(CORNER_BRAKE_SETTLE_S)
                        brake_end_f = runtime.capture()
                        if runtime.stopped:
                            break
                        _, brake_end_v = _observe_route(
                            brake_end_f, obs_back=active_back_side, obs_steps=eff_steps_since_turn
                        )
                        if (not brake_end_v.at_dead_end) and (
                            brake_end_v.ahead_path_px >= 700
                            or abs(brake_end_v.recommended_turn_deg) > SHARP_CORNER_MIN_DEG
                        ):
                            runtime.log(
                                f"刹停复核确认前方仍有路径/拐角（ahead={brake_end_v.ahead_path_px}, "
                                f"turn={brake_end_v.recommended_turn_deg:+.1f}°），取消误判掉头。",
                                detail=True,
                            )
                            prev_motion_frame = None
                            continue
                        if brake_end_v.under_foot_ratio < 0.22:
                            _step_backward(adapter, 0.20)
                            runtime.sleep(0.05)
                    reason_tag = "路径尽头" if view.at_dead_end else "前方受阻"
                    end_pm_px = int(np.count_nonzero(path_mask)) if path_mask is not None else 0
                    end_light = detect_ambient_lighting_mode(frame) if route_style != ROUTE_STYLE_LINE else ROUTE_STYLE_LINE
                    runtime.log(
                        f"检测到{reason_tag}（光照={end_light}, pm={end_pm_px}, 宽={view.corridor_width_px:.0f}px, "
                        f"uf={view.under_foot_ratio:.2f}, ah={view.ahead_path_px}, "
                        f"l={view.left_turn_px}, r={view.right_turn_px}），执行 180° 掉头往返巡逻。",
                        detail=True,
                    )
                    self._turn_camera_deg(runtime, adapter, 180.0)
                    self._align_parallel_to_path(
                        runtime,
                        adapter,
                        route_style=route_style,
                        preset=path_preset,
                        calibration=calibration,
                        max_iters=5,
                        tol_deg=4.0,
                    )
                    turnarounds += 1
                    last_turn_deg = 180.0
                    back_side = None
                    steps_since_turn = 0
                    turn_cooldown_steps = 3
                    stall_streak = 0
                    last_heading_err_deg = 0.0
                    last_lat_err_x = 0.0
                    skip_zones.clear()
                    prev_motion_frame = None
                    continue

                # 4. Scan adjacent water for castable fish shadows (skip during final bend-approach
                #    frames while walking so corner reaction stays ~45 ms / 22 Hz with zero overshoot).
                if skip_zones:
                    skip_zones = [(sx_z, sy_z, exp_z) for sx_z, sy_z, exp_z in skip_zones if exp_z > now_m]
                if now_m >= skip_fish_until and not (walking and view.approaching_bend):
                    sx_scale = frame.shape[1] / 1280.0
                    skip_r = 72.0 * sx_scale
                    fishes = [
                        f
                        for f in detect_pathside_fish_shadows(
                            frame,
                            path_mask,
                            target_quality=target_quality,
                            tracker=coastal_tracker,
                        )
                        if not any(math.hypot(f.cx - zx, f.cy - zy) <= skip_r for zx, zy, _ in skip_zones)
                    ]
                    if fishes:
                        best_fish = fishes[0]
                        was_walking = walking
                        _stop_walking()
                        adapter.release()
                        if was_walking:
                            runtime.sleep(0.05)
                        attempt_out = self._attempt_fish_catch(
                            runtime,
                            adapter,
                            coastal_vision,
                            fishing_vision,
                            detector,
                            food_vision,
                            best_fish,
                            route_style=route_style,
                            path_preset=path_preset,
                            calibration=calibration,
                            coastal_tracker=coastal_tracker,
                            target_quality=target_quality,
                            cast_strategy_name=cast_strategy_name,
                            bite_timeout=bite_timeout,
                            reel_timeout=reel_timeout,
                            record_harvest=record_harvest,
                            cast_idx=casts + 1,
                            duration_expired_fn=stop_ctrl.is_duration_reached,
                            network_guard=network_guard,
                        )
                        if not isinstance(attempt_out, _PathAimCancelled):
                            casts += 1
                        if isinstance(attempt_out, (_PathAimStopped, CastStopped)) or (
                            runtime.stopped and not isinstance(attempt_out, CastCaught)
                        ):
                            break
                        if isinstance(attempt_out, CastNetworkFailed):
                            network_error_reason = attempt_out.message or "网络断线重连失败"
                            break
                        if isinstance(attempt_out, CastNetworkRecovered):
                            if not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                                return False
                            self._pitch_to_top_down(runtime, adapter)
                            prev_motion_frame = None
                            continue
                        if isinstance(attempt_out, CastDurationReached):
                            stop_reason = stop_ctrl.check(catches) or "已达到设定时长"
                            break
                        if isinstance(attempt_out, (_PathAimStamina, CastStamina)):
                            stam_frame = attempt_out.frame if attempt_out.frame is not None else frame
                            fb = try_fallback_eat(
                                runtime,
                                food_vision,
                                stam_frame,
                                auto_eat=auto_eat,
                                exhausted_recoveries=exhausted_recoveries,
                                reason="抛竿时检测到体力不足",
                                mode=_PATH_MODE_CONFIG,
                                fishing_vision=fishing_vision,
                                adapter=adapter,
                                dialogue_detector=detector,
                                hooks=_runtime_hooks(),
                            )
                            exhausted_recoveries = fb.next_recoveries
                            match fb:
                                case FallbackEatRecovered(eaten=e_cnt) | FallbackEatUnconfirmed(eaten=e_cnt):
                                    eats += e_cnt
                                    prev_motion_frame = None
                                    continue
                                case FallbackEatBlocked():
                                    stop_reason = "体力不足"
                                    break
                                case FallbackEatStopped():
                                    break
                                case _ as unreachable:
                                    assert_never(unreachable)
                        if isinstance(attempt_out, CastCaught):
                            catches += 1
                            if record_harvest and attempt_out.name:
                                harvest_counts[attempt_out.name] += 1
                            stop_ctrl.note_catch()
                            if best_fish.is_gold:
                                gold_catches += 1
                            exhausted_recoveries = 0
                            stats_tracker.try_detect_account(runtime, frame=frame)
                            stats_tracker.note_catch_rarity(attempt_out.name, attempt_out.rarity)
                            if attempt_out.is_radiant:
                                stats_tracker.note_catch_radiant(attempt_out.name)
                            if attempt_out.is_new:
                                stats_tracker.new_catches += 1
                            stats_tracker.note_last_catch(
                                attempt_out.name,
                                rarity=attempt_out.rarity,
                                is_radiant=attempt_out.is_radiant,
                                cast_no=casts,
                            )
                            stats_tracker.sync(
                                casts=casts,
                                catches=catches,
                                gold_catches=gold_catches,
                                eats=eats,
                                escaped=escaped,
                                timeouts=misses,
                                fish=harvest_counts,
                                meta={
                                    "route_style": route_style,
                                    "path_tile": route_meta_key,
                                    "target_quality": target_quality,
                                    "corners": corners_turned,
                                    "turnarounds": turnarounds,
                                },
                            )
                            stats_tracker.flush(force=True)
                            if attempt_out.stopped or runtime.stopped:
                                break
                            if auto_claim_footprints and footprints_vision is not None and not runtime.stopped:
                                maybe_claim_hud_footprints(
                                    runtime,
                                    runtime.capture(),
                                    footprints_vision,
                                    footprints_state,
                                    adapter=adapter,
                                    now_fn=task_time.monotonic,
                                )
                        elif isinstance(attempt_out, _PathAimCancelled):
                            now_c = task_time.monotonic()
                            if attempt_out.cancel_reason in ("no_reticle", "target_lost"):
                                skip_fish_until = now_c + 0.35
                            else:
                                skip_zones.append((float(best_fish.cx), float(best_fish.cy), now_c + 3.5))
                        elif isinstance(attempt_out, CastEscaped):
                            escaped += 1
                            skip_fish_until = task_time.monotonic() + 0.5
                        elif isinstance(attempt_out, CastMiss):
                            misses += 1
                            skip_zones.append((float(best_fish.cx), float(best_fish.cy), task_time.monotonic() + 3.0))
                            skip_fish_until = task_time.monotonic() + 1.0
                            if attempt_out.stopped or runtime.stopped:
                                break

                        if not isinstance(attempt_out, _PathAimCancelled):
                            # Restore top-down pitch, refresh Lab calibration, and re-align camera
                            # parallel to the travel corridor before resuming continuous walking.
                            runtime.sleep(0.35)
                            self._pitch_to_top_down(runtime, adapter, steps=4, dy_step=180)
                            if route_style == ROUTE_STYLE_TILES:
                                post_catch_cal = calibrate_path_lab_anchor(runtime.capture(), preset=path_preset)
                                if post_catch_cal is not None:
                                    calibration = post_catch_cal
                                    steps_since_recal = 0
                            self._align_parallel_to_path(
                                runtime,
                                adapter,
                                route_style=route_style,
                                preset=path_preset,
                                calibration=calibration,
                                max_iters=1,
                                tol_deg=5.5,
                            )
                            last_toast_check_at = 0.0
                            prev_motion_frame = None
                            stall_streak = 0
                            last_heading_err_deg = 0.0
                            continue

                # 5. Smooth real-time parallel + Stanley cross-track camera steering + continuous `W`
                #    walking + overdamped short PWM lateral pulse (`0.055s..0.13s`, released BEFORE
                #    next capture/ONNX so feet converge monotonically onto centerline with zero drift).
                foot_cx = view.foot_x if view.foot_x is not None else view.rail_x
                foot_err_x: float | None = (
                    (float(foot_cx) - float(PLAYER_TILE_CENTER_XY[0])) if foot_cx is not None else None
                )
                yaw_dx = _path_parallel_yaw_step(
                    view.heading_err_deg,
                    last_heading_err_deg,
                    foot_err_x=foot_err_x,
                    sprinting=is_sprinting_now,
                )
                if view.heading_err_deg is not None:
                    last_heading_err_deg = float(view.heading_err_deg)
                if yaw_dx != 0:
                    _send_camera_yaw(runtime.controller, yaw_dx, instant=True)

                was_walking = walking
                _set_walk_keys(True)

                if foot_err_x is not None:
                    if (now_m - last_lat_nudge_at) >= LATERAL_NUDGE_COOLDOWN_S:
                        side_key, pulse_s = _compute_lateral_pulse(
                            foot_err_x,
                            view.corridor_width_px,
                            sprinting=is_sprinting_now,
                            last_err_x=last_lat_err_x,
                        )
                        if side_key is not None and pulse_s > 0.0:
                            _pulse_lateral_while_walking(adapter, side_key, pulse_s)
                            last_lat_nudge_at = task_time.monotonic()
                    last_lat_err_x = foot_err_x
                if (
                    (not is_sprinting_now)
                    and auto_downshifted_sprint
                    and walking
                    and (not view.approaching_bend)
                    and view.very_far_straight_px >= 1400
                    and steps_since_turn >= 4
                    and (now_m - last_sprint_toggle_at) >= SPRINT_TOGGLE_COOLDOWN_S
                ):
                    _toggle_sprint_key(adapter, runtime)
                    auto_downshifted_sprint = False
                    last_sprint_toggle_at = task_time.monotonic()
                    runtime.log("前方直道开阔，已自动恢复疾跑巡逻。", detail=True)

                if not was_walking:
                    prev_motion_frame = frame
                    prev_motion_at = now_m
                    stall_streak = 0
                elif prev_motion_frame is None:
                    prev_motion_frame = frame
                    prev_motion_at = now_m
                elif (now_m - prev_motion_at) >= STALL_CHECK_INTERVAL_S:
                    mad = _frame_ground_mad(prev_motion_frame, frame)
                    stall_streak = (stall_streak + 1) if mad < STALL_MAD_MIN else 0
                    prev_motion_frame = frame
                    prev_motion_at = now_m

                patrol_steps += 1
                steps_since_turn += 1
                steps_since_recal += 1
                if turn_cooldown_steps > 0:
                    turn_cooldown_steps -= 1
        finally:
            if route_style == ROUTE_STYLE_LINE:
                set_line_light(LineLight())
            if (casts > 0 or catches > 0) and not runtime.stopped:
                stats_tracker.try_detect_account(runtime)
            stats_tracker.finish(
                status=(
                    "stopped"
                    if runtime.stopped
                    else ("interrupted" if network_error_reason else "completed")
                ),
                stop_reason=("手动停止" if runtime.stopped else (network_error_reason or stop_reason)),
                casts=casts,
                catches=catches,
                gold_catches=gold_catches,
                eats=eats,
                escaped=escaped,
                timeouts=misses,
                fish=harvest_counts,
                meta={
                    "route_style": route_style,
                    "path_tile": route_meta_key,
                    "target_quality": target_quality,
                    "corners": corners_turned,
                    "turnarounds": turnarounds,
                },
            )
            adapter.release()
            if runtime.stopped and (casts > 0 or patrol_steps > 0):
                runtime.log(_summary("已停止"), after_stop=True)

        if network_error_reason:
            return False
        runtime.log(_summary("结束"))
        return True
