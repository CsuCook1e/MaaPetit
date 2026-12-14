"""2D white-line Pure Pursuit continuous navigator for 《星布谷地》(Petit Planet).

Replaces discrete orthogonal stop-and-go steps on routes where the white line curves,
zigzags in staircases along a shoreline, or spans long straightaways suitable for
continuous walking and automatic `Shift` sprinting:

1. Segments the 耕种土路 + 绿茵场 white ribbon (`detect_route_line`), masks HUD corners
   and the player's own sprite/outfit (`build_player_sprite_mask`), and runs a fast
   quarter-resolution geodesic BFS strictly forward along the connected white ribbon
   (blocking the rear tail behind the player's feet so it never backtracks).
2. Samples a near lookahead point (~185 px) for continuous Pure Pursuit steering and a
   far preview point (~285 px) to anticipate staircases, 90° corners, and dead ends.
3. Steers smoothly while keeping `W` held down (automatically gliding diagonally across
   staircases in a single arc), enables `Shift` sprint on verified straight stretches,
   brakes before bends/fish/dead ends, and executes a smooth closed-loop 180° turnaround
   at open route ends.

Registration-free module safe to import from actions and unit tests.
"""
from __future__ import annotations

from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
import math

import cv2
import numpy as np
import numpy.typing as npt

from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.img_types import Frame
from maapetit.agent.navigation import controller as _nav_ctrl
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.navigation.line_route import pitch_to_top_down
from maapetit.agent.tree_chopping_line import detect_route_line
from maapetit.agent.tree_chopping_vision import PLAYER_TILE_CENTER_XY, build_player_sprite_mask

DEFAULT_LOOKAHEAD_PX: float = 185.0
DEFAULT_PREVIEW_PX: float = 285.0
_DOWNSCALE: int = 4
_FORESHORTENING_Y: float = 0.75
_REAR_DEAD_END_MIN_PX: int = 900
_MIN_FORWARD_REACH_PX: float = 52.0
_MAX_ATTACH_DIST_PX: float = 380.0
_PIVOT_BEARING_DEG: float = 58.0
_STEER_DEADBAND_DEG: float = 4.5
_TURNAROUND_STEP_DX: int = 180
_TURNAROUND_MIN_DX: int = 1500
_TURNAROUND_MAX_DX: int = 3800
_TURNAROUND_LOCK_BEARING_DEG: float = 24.0
_TURNAROUND_LOCK_REACH_PX: float = 135.0
_RAMP_LANDING_MAX_DIST_PX: float = 450.0
_RAMP_LANDING_CORRIDOR_X_PX: float = 165.0
_RAMP_LANDING_MIN_SPAN_PX: float = 24.0
_RAMP_SHORT_LANDING_SPAN_PX: float = 110.0
_REAR_LINE_MIN_SPAN_PX: float = 48.0


@dataclass(frozen=True)
class LineContour2DPlan:
    """Single-frame 2D geodesic Pure Pursuit plan along the white route line."""

    found: bool
    at_dead_end: bool
    bearing_deg: float = 0.0
    preview_bearing_deg: float = 0.0
    seed_xy: tuple[float, float] = (0.0, 0.0)
    target_xy: tuple[float, float] = (0.0, 0.0)
    preview_xy: tuple[float, float] = (0.0, 0.0)
    dist_to_line_px: float = 0.0
    reach_px: float = 0.0
    rear_px: int = 0
    mask_px: int = 0
    rear_yaw_deg: float | None = None
    rear_offset_px: float | None = None
    rear_span_px: float = 0.0
    ramp_landing_ahead: bool = False
    ramp_short_landing: bool = False


def _mask_hud_and_player(mask: Frame) -> Frame:
    h, w = mask.shape[:2]
    clean = mask.copy()
    clean[0 : int(round(h * 115.0 / 720.0)), 0 : int(round(w * 190.0 / 1280.0))] = 0
    clean[0 : int(round(h * 110.0 / 720.0)), int(round(w * 0.58)) : w] = 0
    clean[int(round(h * 0.72)) : h, int(round(w * 0.86)) : w] = 0
    clean[int(round(h * 0.85)) : h, 0 : int(round(w * 0.17))] = 0
    clean[build_player_sprite_mask(h, w) > 0] = 0
    return clean


def _geodesic_bfs(comp_mask: npt.NDArray[np.bool_], sx: int, sy: int) -> tuple[npt.NDArray[np.float32], float]:
    sh, sw = comp_mask.shape
    dist_map = np.full((sh, sw), -1.0, dtype=np.float32)
    dist_map[sy, sx] = 0.0
    queue: deque[tuple[int, int]] = deque([(sx, sy)])
    nbrs = (
        (-1, 0, 1.0),
        (1, 0, 1.0),
        (0, -1, 1.0),
        (0, 1, 1.0),
        (-1, -1, 1.4142),
        (1, -1, 1.4142),
        (-1, 1, 1.4142),
        (1, 1, 1.4142),
    )
    max_d = 0.0
    while queue:
        cx, cy = queue.popleft()
        cd = float(dist_map[cy, cx])
        if cd > max_d:
            max_d = cd
        for dx, dy, wgt in nbrs:
            nx, ny = cx + dx, cy + dy
            if 0 <= nx < sw and 0 <= ny < sh and comp_mask[ny, nx]:
                nd = cd + wgt
                prev = float(dist_map[ny, nx])
                if prev < 0.0 or nd < prev:
                    dist_map[ny, nx] = nd
                    queue.append((nx, ny))
    return dist_map, max_d


def _sample_frontier_point(
    dist_map: npt.NDArray[np.float32],
    max_d_cells: float,
    arc_cells: float,
    *,
    player_xy: tuple[float, float],
    scale: int,
) -> tuple[float, float, float]:
    px, py = player_xy
    target_cells = min(max_d_cells, max(0.0, arc_cells))
    band = (dist_map >= max(0.0, target_cells - 2.5)) & (dist_map <= target_cells + 2.5)
    if not np.any(band):
        band = dist_map >= max(0.0, max_d_cells - 1.5)

    # Disambiguate split wavefronts (e.g. T-junctions) by choosing the frontier cluster
    # closest to straight ahead instead of averaging two opposite arms into empty grass.
    band_u8 = band.astype(np.uint8) * 255
    n_lbl, lbls, _, centroids = cv2.connectedComponentsWithStats(band_u8, connectivity=8)
    best_xy: tuple[float, float] | None = None
    best_bearing = 0.0
    best_abs = 999.0
    for lbl in range(1, n_lbl):
        tx = float(centroids[lbl][0]) * scale
        ty = float(centroids[lbl][1]) * scale
        bearing = math.degrees(math.atan2(tx - px, max(1.0, (py - ty) / _FORESHORTENING_Y)))
        if abs(bearing) < best_abs:
            best_abs = abs(bearing)
            best_bearing = bearing
            best_xy = (tx, ty)

    if best_xy is None:
        return (px, max(0.0, py - 120.0), 0.0)
    return (best_xy[0], best_xy[1], best_bearing)


def _check_overshot_side_arm(
    ribbon: Frame,
    *,
    px_s: int,
    py_s: int,
    scale: int,
    player_xy: tuple[float, float],
    rear_px: int,
    mask_px: int,
    preferred_side_sign: int = 0,
) -> LineContour2DPlan | None:
    """Detect a horizontal 90° bend just behind the player's feet after a slight overshoot."""
    sh, sw = ribbon.shape[:2]
    y0 = min(sh, py_s + 3)
    y1 = min(sh, py_s + 26)
    if y1 <= y0:
        return None
    left_arm = ribbon[y0:y1, max(0, px_s - 65) : max(0, px_s - 22)]
    right_arm = ribbon[y0:y1, min(sw, px_s + 22) : min(sw, px_s + 65)]
    left_px = int(np.count_nonzero(left_arm)) * (scale * scale)
    right_px = int(np.count_nonzero(right_arm)) * (scale * scale)
    if max(left_px, right_px) < 420:
        return None
    if preferred_side_sign < 0 and left_px >= 420:
        sign = -1.0
    elif preferred_side_sign > 0 and right_px >= 420:
        sign = 1.0
    else:
        sign = -1.0 if left_px >= right_px else 1.0
    px, py = player_xy
    tx = px + sign * 180.0
    return LineContour2DPlan(
        found=True,
        at_dead_end=False,
        bearing_deg=sign * 92.0,
        preview_bearing_deg=sign * 92.0,
        seed_xy=(px + sign * 95.0, py + 24.0),
        target_xy=(tx, py + 12.0),
        preview_xy=(tx, py + 12.0),
        dist_to_line_px=95.0,
        reach_px=180.0,
        rear_px=rear_px,
        mask_px=mask_px,
    )


def _fit_1d_line_l1(
    points: list[tuple[float, float]],
    *,
    tolerance: float,
    minimum: int,
) -> tuple[float, float, npt.NDArray[np.float32]] | None:
    """Robust L1 fit (`y = slope * x + intercept`) adapted from river_vision._fit."""
    if len(points) < minimum:
        return None
    data = np.asarray(points, dtype=np.float32)
    vx, vy, x0, y0 = cv2.fitLine(data, cv2.DIST_L1, 0, 0.01, 0.01).ravel()
    if abs(float(vx)) < 0.64:
        return None
    keep = np.abs(data[:, 1] - (float(y0) + (data[:, 0] - float(x0)) * (float(vy) / float(vx)))) < tolerance
    inliers = data[keep]
    if len(inliers) < minimum:
        return None
    slope, intercept = np.polyfit(inliers[:, 0], inliers[:, 1], 1)
    return (float(slope), float(intercept), inliers[:, 0])


def _fit_rear_white_line(
    ribbon: Frame,
    *,
    px_s: int,
    py_s: int,
    scale: int,
) -> tuple[float | None, float | None, float]:
    """Fit the incoming white-line tail behind the player's feet (`rear_yaw_deg`, `rear_offset_px`, `rear_span_px`).

    Adapted from `river_vision._road_from_mask` so ramp crossing can verify straight rear
    alignment even when the white line ahead breaks across an unpaved grass slope.
    """
    sh, sw = ribbon.shape[:2]
    y_start = min(sh, py_s + 7)
    y_end = max(y_start, sh - 2)
    points: list[tuple[float, float]] = []
    for y_s in range(y_start, y_end):
        row = ribbon[y_s]
        half_cone = int(round(36.0 + 0.44 * max(0, y_s - py_s)))
        x0 = max(0, px_s - half_cone)
        x1 = min(sw, px_s + half_cone + 1)
        if x1 <= x0:
            continue
        xs = np.flatnonzero(row[x0:x1])
        if xs.size == 0:
            continue
        # Keep the contiguous white run closest to screen center to reject stray adjacent noise.
        splits = np.flatnonzero(np.diff(xs) > 2) + 1
        runs = np.split(xs, splits)
        best_cx: float | None = None
        best_dx = 1e9
        for run in runs:
            width = int(run[-1] - run[0] + 1)
            if width > 28:
                continue
            cx = float(x0) + 0.5 * float(run[0] + run[-1])
            dx = abs(cx - px_s)
            if dx < best_dx:
                best_dx = dx
                best_cx = cx
        if best_cx is not None:
            points.append((float(y_s), best_cx))

    fit = _fit_1d_line_l1(points, tolerance=4.0, minimum=6)
    if fit is None:
        return (None, None, 0.0)
    slope, intercept, ys = fit
    span_px = float(np.ptp(ys)) * float(scale)
    if span_px < _REAR_LINE_MIN_SPAN_PX:
        return (None, None, span_px)
    offset_px = (slope * float(py_s) + intercept - float(px_s)) * float(scale)
    if abs(offset_px) > 180.0:
        return (None, None, span_px)
    yaw_deg = math.degrees(math.atan(-slope * _FORESHORTENING_Y))
    return (yaw_deg, offset_px, span_px)


def _find_distant_ramp_landing(
    fwd: Frame,
    *,
    px_s: int,
    py_s: int,
    scale: int,
    player_xy: tuple[float, float],
    rear_px: int,
    mask_px: int,
    rear_yaw_deg: float | None,
    rear_offset_px: float | None,
    rear_span_px: float,
    in_ramp_gap: bool = False,
) -> LineContour2DPlan | None:
    """Detect a resumed straight-ahead white-line landing across an unpaved ramp gap."""
    if not in_ramp_gap and rear_px < _REAR_DEAD_END_MIN_PX:
        return None
    if rear_yaw_deg is not None and abs(rear_yaw_deg) > 18.0:
        return None
    px, py = player_xy
    anchor_y_s = py_s - 6
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(fwd, connectivity=8)
    best_lbl: int | None = None
    best_dist = 1e9
    best_seed: tuple[int, int] | None = None
    best_span = 0.0
    for lbl in range(1, num_lbl):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        span = math.hypot(bw, bh) * scale
        if area < 4 or span < _RAMP_LANDING_MIN_SPAN_PX:
            continue
        ys, xs = np.where(labels == lbl)
        mean_x = float(np.mean(xs)) * scale
        mean_y = float(np.mean(ys)) * scale
        if abs(mean_x - px) > _RAMP_LANDING_CORRIDOR_X_PX or mean_y >= py - 85.0:
            continue
        dists = np.hypot((xs - px_s) * scale, (ys - anchor_y_s) * scale)
        idx = int(np.argmin(dists))
        dmin = float(dists[idx])
        if dmin > _RAMP_LANDING_MAX_DIST_PX:
            continue
        if dmin < best_dist:
            best_dist = dmin
            best_lbl = lbl
            best_seed = (int(xs[idx]), int(ys[idx]))
            best_span = span
    if best_lbl is None or best_seed is None:
        return None

    ys, xs = np.where(labels == best_lbl)
    tx = float(np.mean(xs)) * scale
    ty = float(np.mean(ys)) * scale
    seed_x = float(best_seed[0] * scale)
    seed_y = float(best_seed[1] * scale)
    short_landing = best_span < _RAMP_SHORT_LANDING_SPAN_PX
    # Mirror river_vision: very short landings across a slope authorize continuing straight,
    # while suppressing aggressive steering extrapolation until more of the landing is visible.
    if best_span < 64.0:
        bearing = 0.0
    else:
        raw_bearing = math.degrees(math.atan2(tx - px, max(1.0, (py - ty) / _FORESHORTENING_Y)))
        bearing = max(-18.0, min(18.0, raw_bearing)) if short_landing else raw_bearing
    return LineContour2DPlan(
        found=True,
        at_dead_end=False,
        bearing_deg=bearing,
        preview_bearing_deg=bearing,
        seed_xy=(seed_x, seed_y),
        target_xy=(tx, ty),
        preview_xy=(tx, ty),
        dist_to_line_px=abs(seed_x - px),
        reach_px=max(best_span, best_dist * 0.5),
        rear_px=rear_px,
        mask_px=mask_px,
        rear_yaw_deg=rear_yaw_deg,
        rear_offset_px=rear_offset_px,
        rear_span_px=rear_span_px,
        ramp_landing_ahead=True,
        ramp_short_landing=short_landing,
    )


def estimate_ramp_realign_deg(
    frame: Frame,
    *,
    player_xy: tuple[float, float] | None = None,
    line_mask: Frame | None = None,
    seg_white_line_mask: Frame | None = None,
    following_split: bool = False,
) -> tuple[float, bool] | None:
    """Estimate yaw error (deg) to realign onto the white line when looking sideways across a bare ramp.

    Adapted from `river_vision.ramp_heading` / `_split_ramp_heading`:
    1. Looks for a pair of parallel white-line segments separated by a bare ramp gap (`minAreaRect`).
    2. Otherwise checks for a horizontal/diagonal white approach strip extending toward the player's
       feet from either the left or right side.
    Returns `(error_deg, used_split)` or `None` when no reliable ramp cue is present.
    """
    if frame.ndim < 2 or frame.size == 0:
        return None
    h, w = frame.shape[:2]
    px, py = (
        (float(PLAYER_TILE_CENTER_XY[0]), float(PLAYER_TILE_CENTER_XY[1]))
        if player_xy is None
        else (float(player_xy[0]), float(player_xy[1]))
    )
    raw_mask = detect_route_line(frame) if line_mask is None else line_mask
    if seg_white_line_mask is not None and seg_white_line_mask.shape[:2] == raw_mask.shape[:2]:
        raw_mask = cv2.bitwise_or(raw_mask, seg_white_line_mask)
    clean = _mask_hud_and_player(raw_mask)
    if int(np.count_nonzero(clean)) < 120:
        return None

    scale = _DOWNSCALE
    sh, sw = max(1, h // scale), max(1, w // scale)
    small = (cv2.resize(clean, (sw, sh), interpolation=cv2.INTER_AREA) > 0).astype(np.uint8) * 255
    k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    ribbon = cv2.morphologyEx(small, cv2.MORPH_CLOSE, k5)
    px_s = int(round(px / scale))
    py_s = int(round(py / scale))

    # 1) Split-ramp check: two separated elongated white segments flanking an unpaved ramp gap.
    contours, _ = cv2.findContours(ribbon, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    arms: list[tuple[float, float, float]] = []
    for cnt in contours:
        if cv2.contourArea(cnt) < 40.0:
            continue
        (cx, cy), (rw, rh), angle = cv2.minAreaRect(cnt)
        length, width = max(rw, rh), min(rw, rh)
        if not (2.5 <= width <= 22.0 and length >= max(24.0, 2.5 * width)):
            continue
        theta = float(angle if rw >= rh else angle - 90.0)
        # Normalize theta into [-90, 90)
        while theta >= 90.0:
            theta -= 180.0
        while theta < -90.0:
            theta += 180.0
        arms.append((float(cx), float(cy), theta))

    for cx, cy, theta in arms:
        if cx >= px_s - 10 or cy > sh * 0.80 or not (-30.0 <= theta <= 70.0):
            continue
        if not following_split:
            if cx > px_s - 50 or not (sh * 0.40 <= cy <= sh * 0.76) or abs(theta) > 25.0:
                continue
            has_counterpart = any(
                rx > px_s + 50
                and sh * 0.40 <= ry <= sh * 0.82
                and abs(theta - rt) <= 10.0
                and (ry - cy - (rx - cx) * math.tan(math.radians(theta))) > 12.0
                for rx, ry, rt in arms
            )
            if not has_counterpart:
                continue
        err = math.degrees(math.atan(math.tan(math.radians(theta)) / _FORESHORTENING_Y)) - 90.0
        return (float(err), True)

    if following_split:
        return None

    # 2) Side-approach check: linear strip approaching player's feet from left or right.
    best_err: float | None = None
    best_span = 0.0
    for side_sign, x_lo, x_hi in (
        (1, max(0, int(round(sw * 0.07))), max(1, px_s - 18)),
        (-1, min(sw - 1, px_s + 18), min(sw, int(round(sw * 0.93)))),
    ):
        pts: list[tuple[float, float]] = []
        for x_s in range(x_lo, x_hi, 2):
            col = ribbon[int(round(sh * 0.25)) : sh - 1, x_s]
            ys = np.flatnonzero(col)
            if ys.size == 0:
                continue
            y_mid = int(round(sh * 0.25)) + 0.5 * float(ys[0] + ys[-1])
            if 3.0 <= float(ys[-1] - ys[0] + 1) <= 26.0:
                pts.append((float(x_s), y_mid))
        fit = _fit_1d_line_l1(pts, tolerance=3.5, minimum=8)
        if fit is None:
            continue
        slope, intercept, xs = fit
        span = float(np.ptp(xs))
        near_feet_y = slope * float(px_s) + intercept
        if span < 28.0 or abs(near_feet_y - py_s) > 22.0 or abs(slope) > 0.55:
            continue
        if span > best_span:
            best_span = span
            err = side_sign * 90.0 + math.degrees(math.atan(slope / _FORESHORTENING_Y))
            best_err = float(err)

    return (best_err, False) if best_err is not None else None


def plan_white_line_contour_2d(
    frame: Frame,
    *,
    lookahead_px: float = DEFAULT_LOOKAHEAD_PX,
    preview_px: float = DEFAULT_PREVIEW_PX,
    player_xy: tuple[float, float] | None = None,
    line_mask: Frame | None = None,
    seg_white_line_mask: Frame | None = None,
    preferred_side_sign: int = 0,
    allow_ramp_crossing: bool = False,
    in_ramp_gap: bool = False,
) -> LineContour2DPlan:
    """Compute a 2D Pure Pursuit steering plan from the white-line ribbon in `frame`."""
    if frame.ndim < 2 or frame.size == 0:
        return LineContour2DPlan(found=False, at_dead_end=False)
    h, w = frame.shape[:2]
    px, py = (
        (float(PLAYER_TILE_CENTER_XY[0]), float(PLAYER_TILE_CENTER_XY[1]))
        if player_xy is None
        else (float(player_xy[0]), float(player_xy[1]))
    )

    raw_mask = detect_route_line(frame) if line_mask is None else line_mask
    if seg_white_line_mask is not None and seg_white_line_mask.shape[:2] == raw_mask.shape[:2]:
        raw_mask = cv2.bitwise_or(raw_mask, seg_white_line_mask)
    clean = _mask_hud_and_player(raw_mask)
    mask_px = int(np.count_nonzero(clean))
    if mask_px < 120:
        return LineContour2DPlan(found=False, at_dead_end=False, mask_px=mask_px)

    scale = _DOWNSCALE
    sh, sw = max(1, h // scale), max(1, w // scale)
    small = (cv2.resize(clean, (sw, sh), interpolation=cv2.INTER_AREA) > 0).astype(np.uint8) * 255
    k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    ribbon = cv2.morphologyEx(small, cv2.MORPH_CLOSE, k5)

    px_s = int(round(px / scale))
    py_s = int(round(py / scale))
    rear_y = min(sh, py_s + 6)  # ~24 px behind player feet

    rear_strip = ribbon[min(sh, py_s + 4) : min(sh, py_s + 60), max(0, px_s - 50) : min(sw, px_s + 50)]
    rear_px = int(np.count_nonzero(rear_strip)) * (scale * scale)
    if allow_ramp_crossing and rear_px > 0:
        rear_yaw_deg, rear_offset_px, rear_span_px = _fit_rear_white_line(
            ribbon, px_s=px_s, py_s=py_s, scale=scale
        )
    else:
        rear_yaw_deg, rear_offset_px, rear_span_px = (None, None, 0.0)

    fwd = ribbon.copy()
    fwd[rear_y:, :] = 0
    # Clear tiny disconnected under-shoe stub right beneath feet so we always lock the true forward ribbon.
    fwd[max(0, py_s - 2) : rear_y, max(0, px_s - 12) : min(sw, px_s + 12)] = 0
    num_lbl, labels, stats, _ = cv2.connectedComponentsWithStats(fwd, connectivity=8)

    best_comp: int | None = None
    best_score = 1e9
    best_seed: tuple[int, int] | None = None
    best_seed_dist = 1e9
    anchor_y_s = py_s - 6
    for lbl in range(1, num_lbl):
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        span = math.hypot(bw, bh) * scale
        if area < 8 or span < 44.0:
            continue
        ys, xs = np.where(labels == lbl)
        dists = np.hypot((xs - px_s) * scale, (ys - anchor_y_s) * scale)
        idx = int(np.argmin(dists))
        dmin = float(dists[idx])
        if dmin > _MAX_ATTACH_DIST_PX:
            continue
        score = dmin + (120.0 if span < 100.0 else 0.0)
        if preferred_side_sign != 0:
            seed_dx = (float(xs[idx]) - px_s) * scale
            comp_dx = (float(np.mean(xs)) - px_s) * scale
            if seed_dx * preferred_side_sign < -18.0 and comp_dx * preferred_side_sign < -35.0:
                score += 220.0
        if score < best_score:
            best_score = score
            best_comp = lbl
            best_seed = (int(xs[idx]), int(ys[idx]))
            best_seed_dist = dmin

    if best_comp is None or best_seed is None:
        overshot = _check_overshot_side_arm(
            ribbon,
            px_s=px_s,
            py_s=py_s,
            scale=scale,
            player_xy=(px, py),
            rear_px=rear_px,
            mask_px=mask_px,
            preferred_side_sign=preferred_side_sign,
        )
        if overshot is not None:
            return overshot
        if allow_ramp_crossing:
            landing = _find_distant_ramp_landing(
                fwd,
                px_s=px_s,
                py_s=py_s,
                scale=scale,
                player_xy=(px, py),
                rear_px=rear_px,
                mask_px=mask_px,
                rear_yaw_deg=rear_yaw_deg,
                rear_offset_px=rear_offset_px,
                rear_span_px=rear_span_px,
                in_ramp_gap=in_ramp_gap,
            )
            if landing is not None:
                return landing
        return LineContour2DPlan(
            found=False,
            at_dead_end=(rear_px >= _REAR_DEAD_END_MIN_PX),
            rear_px=rear_px,
            mask_px=mask_px,
            rear_yaw_deg=rear_yaw_deg,
            rear_offset_px=rear_offset_px,
            rear_span_px=rear_span_px,
        )

    comp_mask = labels == best_comp
    sx, sy = best_seed
    dist_map, max_d_cells = _geodesic_bfs(comp_mask, sx, sy)
    raw_reach_px = max_d_cells * scale
    seed_x = float(sx * scale)
    seed_y = float(sy * scale)

    # Discount vertical torso-occlusion gap when the line runs straight through the player.
    torso_inline = seed_y <= py - 40.0 and abs(seed_x - px) <= 95.0
    if torso_inline:
        dist_to_line = abs(seed_x - px)
        gap_credit = min(best_seed_dist, 140.0)
    else:
        dist_to_line = math.hypot(seed_x - px, max(0.0, seed_y - (py - 80.0)))
        gap_credit = min(best_seed_dist, 90.0)

    # Total forward reach from the player's feet (counting the player-body occluded straight span).
    reach_px = raw_reach_px + (gap_credit if raw_reach_px >= 40.0 else 0.0)

    near_cells = max(28.0, float(lookahead_px) - gap_credit) / scale
    far_cells = max(48.0, float(preview_px) - gap_credit) / scale
    tx, ty, b_near = _sample_frontier_point(dist_map, max_d_cells, near_cells, player_xy=(px, py), scale=scale)
    ptx, pty, b_far = _sample_frontier_point(dist_map, max_d_cells, far_cells, player_xy=(px, py), scale=scale)

    at_dead_end = raw_reach_px < _MIN_FORWARD_REACH_PX and rear_px >= _REAR_DEAD_END_MIN_PX
    ramp_short = (
        allow_ramp_crossing
        and not at_dead_end
        and best_seed_dist > 180.0
        and raw_reach_px < _RAMP_SHORT_LANDING_SPAN_PX
    )
    if ramp_short and raw_reach_px < 64.0:
        b_near = 0.0
        b_far = 0.0
    return LineContour2DPlan(
        found=True,
        at_dead_end=at_dead_end,
        bearing_deg=b_near,
        preview_bearing_deg=b_far,
        seed_xy=(seed_x, seed_y),
        target_xy=(tx, ty),
        preview_xy=(ptx, pty),
        dist_to_line_px=dist_to_line,
        reach_px=reach_px,
        rear_px=rear_px,
        mask_px=mask_px,
        rear_yaw_deg=rear_yaw_deg,
        rear_offset_px=rear_offset_px,
        rear_span_px=rear_span_px,
        ramp_landing_ahead=ramp_short,
        ramp_short_landing=ramp_short,
    )


def white_line_steer_step(bearing_deg: float, last_bearing_deg: float) -> tuple[bool, int]:
    """Pure Pursuit yaw steering law for white-line patrol: returns `(need_pivot, dx)`."""
    b = float(bearing_deg)
    prev = float(last_bearing_deg)
    if abs(b) > _PIVOT_BEARING_DEG:
        dx = int(max(-260, min(260, round(b * 4.5))))
        return (True, dx)
    if abs(b) <= _STEER_DEADBAND_DEG:
        return (False, 0)
    if prev * b < 0.0 and abs(prev) < 35.0:
        gain, cap = 2.0, 150
    elif abs(b) >= 16.0 and prev * b > 0.0:
        gain, cap = 3.5, 195
    else:
        gain, cap = 2.5, 150
    dx = int(max(-cap, min(cap, round(b * gain))))
    return (False, dx if abs(dx) >= 12 else 0)


def should_white_line_sprint(
    *,
    walking: bool,
    plan: LineContour2DPlan | None,
    has_fish_candidate: bool = False,
    fish_confirm_streak: int = 0,
    turn_in_place: bool = False,
    stall_ticks: int = 0,
    currently_sprinting: bool = False,
    straight_ticks: int = 3,
) -> bool:
    """Decide whether white-line patrol should hold Shift sprint (auto-brakes on bends/fish/ends)."""
    if (
        (not walking)
        or plan is None
        or (not plan.found)
        or plan.at_dead_end
        or plan.ramp_landing_ahead
        or plan.ramp_short_landing
        or has_fish_candidate
        or fish_confirm_streak > 0
        or turn_in_place
        or stall_ticks > 0
    ):
        return False
    min_reach = 195.0 if currently_sprinting else 235.0
    if float(plan.reach_px) < min_reach:
        return False
    max_dist = 110.0 if currently_sprinting else 75.0
    if float(plan.dist_to_line_px) > max_dist:
        return False
    max_bearing = 15.0 if currently_sprinting else 10.0
    max_preview = 22.0 if currently_sprinting else 16.0
    if abs(float(plan.bearing_deg)) > max_bearing or abs(float(plan.preview_bearing_deg)) > max_preview:
        return False
    if (not currently_sprinting) and int(straight_ticks) < 3:
        return False
    return True


def smooth_white_line_turnaround(
    runtime: Runtime,
    adapter: ForegroundInput,
    *,
    plan_fn: Callable[[Frame], LineContour2DPlan] = plan_white_line_contour_2d,
    camera_move_fn: Callable[..., object] | None = None,
    turn_sign: int = 1,
) -> bool:
    """Smoothly rotate ~180° until the reverse white line locks straight ahead."""
    move_fn = _nav_ctrl.relative_camera if camera_move_fn is None else camera_move_fn
    sign = 1 if turn_sign >= 0 else -1
    total_dx = 0
    adapter.check()
    while total_dx < _TURNAROUND_MAX_DX and not runtime.stopped:
        step_dx = sign * _TURNAROUND_STEP_DX
        move_fn(runtime.controller, step_dx, 0)
        total_dx += abs(step_dx)
        runtime.sleep(0.055)
        if total_dx < _TURNAROUND_MIN_DX:
            continue
        frame = runtime.capture()
        if frame is None:
            continue
        plan = plan_fn(frame)
        if (
            plan.found
            and not plan.at_dead_end
            and plan.reach_px >= _TURNAROUND_LOCK_REACH_PX
            and abs(plan.bearing_deg) <= _TURNAROUND_LOCK_BEARING_DEG
        ):
            pitch_to_top_down(runtime, adapter, steps=2, dy_step=160, camera_move_fn=move_fn)
            return True
    pitch_to_top_down(runtime, adapter, steps=2, dy_step=160, camera_move_fn=move_fn)
    return not runtime.stopped
