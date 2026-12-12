"""White-line route vision for auto tree chopping.

The route is laid as 耕种土路 (tilled soil) with a white printed line along the middle of every road tile
(it turns with the road at corners). Following that line replaces reading the road by tile colors:

* the line is thin, much brighter than everything around it, and has dark soil on both sides, so it needs no
  color calibration for day or night (at night it reads pale blue: H 104-108, V 180-240 against soil at V ~45);
* hair or a costume in road colors is a blob, not a thin bright stripe on soil;
* the line under the feet gives the lateral offset (`rail_x`) and its direction gives the camera yaw.

Frames are normalized `1280x720`, top-down camera, player tile centered at `PLAYER_TILE_CENTER_XY`, like the
rest of the tree-chopping vision. Screen `y` grows downward; "ahead" is up the screen.
"""

from __future__ import annotations

import math
import zlib
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import cv2
import numpy as np
from maapetit.agent.img_types import Frame

from .tree_chopping_vision import (
    GRID_STEP_X,
    GRID_STEP_Y,
    PLAYER_TILE_CENTER_XY,
    ForwardChopTile,
    build_chop_hud_mask,
    build_player_sprite_mask,
)

# --- Line pixels -----------------------------------------------------------------------------------------
LINE_V_MIN = 160  # Bright.
# Daylight white in a crown's shadow reads cyan-grey (V ~140, hue ~85): white short of the night blue only has
# to clear this. Anything bluer keeps `LINE_V_MIN`: at night a white beach lounger reads that blue, as dim.
LINE_SHADE_V_MIN = 125
LINE_WHITE_S_MAX = 70  # Daylight: white.
LINE_BLUE_H = (96, 116)  # Night: pale blue.
LINE_BLUE_S_MAX = 185
# Thin: at least this much brighter than the darkest-bright surroundings (white top-hat) over a window wider
# than the line (~20 px across in the top-down view) but narrower than a road tile.
LINE_TOPHAT_KERNEL_PX = 41
LINE_TOPHAT_MIN = 60
# 耕种土路: dark and unsaturated at night (12-11 21:04 run: V 25-64, S 0-54), brown (H 10-20) by day. Grass
# (teal / yellow-green) is neither. The lavender beach sand is unsaturated too but far brighter at night
# (V 140-161) and purple (H 131-143), so neither rule takes it: read as soil, it let the white-and-blue deck
# chair standing on it pass as the line, and the walk left the route onto the beach. In its shade the sand is
# dark (V ~100) but still purple (H ~132, S ~90): purple with some saturation is never soil.
# In full sun the far road turns a pale grey (12-11 23:57 run: V 99-113, S mostly 15-36, hue all round): too
# bright for the dark rule and too grey for the brown one, so unsaturated up to V 125 is soil too (shaded grass
# keeps S 69 and more). The night beach sand by the deck chair is just as grey and bright (V 109-121) but keeps
# one hue (H 140-160) at S 40 and more: that is never grey soil.
SOIL_DARK_V_MAX = 90
SOIL_DARK_S_MAX = 120
SOIL_GREY_V_MAX = 125
SOIL_GREY_S_MAX = 50
SOIL_SAND_H = (138, 160)
SOIL_SAND_S_MIN = 40
SOIL_PURPLE_H = (112, 158)
SOIL_PURPLE_S_MIN = 60
SOIL_BROWN_V_MAX = 170
SOIL_BROWN_S_MIN = 60
SOIL_BROWN_H_MAX = 25
SOIL_RED_H_MIN = 165
# Soil must show within this many px on both sides of a line pixel (across the line). In a crown's shade the
# line reads ~18 px wide with a blue glow along each edge, soil ~42 px apart (12-12 00:13 run): at 18 px
# no line pixel had soil on both sides and the leg under the feet went unread (steps back, blind walks).
LINE_FLANK_PX = 24
LINE_MIN_EXTENT_PX = 50
LINE_MIN_AREA_PX = 250

# --- Route geometry ---------------------------------------------------------------------------------------
LINE_RUN_MIN_W = 3
LINE_RUN_MAX_W = 46  # A wider run on one row is a stretch running sideways, not the leg ahead.
LEG_SEARCH_HALF_W = 170  # Where the leg under the feet may be, from the screen center.
# Rows (from `oy`) used to fit the leg under the feet: up to the top of the view, so a leg whose near part a
# crown hides is still fitted from where it shows again further on.
LEG_FIT_ROWS = (-360, 160)
LEG_INLIER_PX = 7.0
LEG_MIN_INLIER_ROWS = 14
LEG_TRACK_TOL_PX = 14.0
LEG_MAX_GAP_ROWS = 30  # Open (not under the sprite) rows without line before the leg counts as ended.
LEG_MAX_START_GAP_ROWS = 110  # Open rows between the sprite and the first sight of the leg.
BRANCH_MIN_REACH_PX = 40  # A sideways stretch must leave the leg by this much.
BRANCH_TOUCH_PX = 16  # ...and start at the leg (or at the sprite edge hiding the joint).
BRANCH_MIN_ROWS = 4
BRANCH_AT_SPRITE_MIN_W = 28  # A leg's line is ~14-20 px wide on a row.
# A Z bend: the line steps one tile sideways and runs on up the screen beside the leg it left (12-12 12:00 run).
# Its sideways stretch is about a tile (~80 px far up the screen, ~105 px at the feet with the line's width).
JOG_MAX_REACH_PX = 150
JOG_ONWARD_TOL_PX = 22  # The next leg starts this close to the stretch's far end (inside its line width).
UNDER_FEET_ROWS = 22  # Rows right below the sprite that show the line while standing on a road tile.
# Where the route really ends, its last soil tile shows past the line's end (the line stops at the tile's
# middle). A tree crown cuts line and soil alike, so nothing but foliage shows there.
END_CAP_SOIL_MIN_RATIO = 0.45
# ...and past that last tile is grass. Soil further on (0.6-1.1 tile past the line's end) means the road goes on
# and only the line is covered: leaves of a crown hanging over it (12-12 11:48, ginkgo: 0.19-0.31; a real end
# reads 0.0).
END_BEYOND_SOIL_MAX = 0.15
RESUME_MIN_ROWS = 8  # Rows of line seen again past a gap (a crown) for the leg to count as going on.

# --- Task tiles (原始沙土路) beside the road ----------------------------------------------------------------
# Daylight: tan, brighter and less saturated than the brown soil. Night: pale grey, far brighter than the soil.
TASK_DAY_H = (7, 25)
TASK_DAY_S = (70, 155)  # Sand S 113-149 (10th-90th); sunlit soil runs S 150-180.
TASK_DAY_V_MIN = 130  # Sand reads V ~150 in weaker sunlight, ~175 in full sun.
TASK_NIGHT_S_MAX = 40
TASK_NIGHT_V = (96, 175)
TASK_MIN_AREA_PX = 1200
# One tile shows at most ~90x70 px: a bigger blob is sunlit bare ground or sky the weaker-sun floor lets in.
TASK_MAX_BOX_PX = (130, 100)
TASK_SIDE_DX = (45.0, 170.0)  # A spur's center sits about one tile (100 px) beside the line.
TASK_INLINE_DX = 40.0

# --- Light through the game's day (server time, UTC+8) ------------------------------------------------
# The sun follows the server clock: `sun_level` is the height of its arc, 0 from sunset to sunrise, 1 at noon.
# Sunrise and sunset are not measured yet (no frames between 01:00-09:00 or 11:40-21:00): 06:00 / 18:00.
GAME_UTC_OFFSET_H = 8
SUNRISE_H = 6.0
SUNSET_H = 18.0
# Sunlit soil beside the line (98th percentile V) climbs toward noon: 09:24 173, 10:23 178, 11:14 186,
# ~11:32 189, i.e. V = 116 + 74 * sun. The brown-soil ceiling keeps a 12 px margin over that, and never drops
# below `SOIL_BROWN_V_MAX` (checked over every case, day and night).
SUN_SOIL_V = (128.0, 74.0)
# ...but above `SOIL_BROWN_V_MAX` only the soil's own deep orange-brown counts (H 14-20, S >= 126): sunlit
# ginkgo leaves (H 22-28) and sand (S <= 147, H 19-21) are as bright.
SOIL_SUNLIT_H = (12, 20)
SOIL_SUNLIT_S_MIN = 150
# Sand dims toward sunrise and sunset (the tile route's sunset tan read V 88-188): below `SUN_FULL` its floor
# slides from `TASK_DAY_V_MIN` down to `TASK_TWILIGHT_V_MIN` at the horizon.
SUN_FULL = 0.75
TASK_TWILIGHT_V_MIN = 100


@dataclass(frozen=True)
class LineLight:
    """Brightness limits for one moment of the game's day (`sun` = `sun_level`, `None` = time unknown)."""

    soil_brown_v_max: int = SOIL_BROWN_V_MAX
    task_day_v_min: int = TASK_DAY_V_MIN
    sun: float | None = None


def game_hour_now(now: datetime | None = None) -> float:
    """Server time of day in hours (UTC+8), whatever time zone the device is set to."""
    t = (now or datetime.now(timezone.utc)).astimezone(timezone(timedelta(hours=GAME_UTC_OFFSET_H)))
    return t.hour + t.minute / 60.0 + t.second / 3600.0


def sun_level(hour: float) -> float:
    """Height of the sun's arc at `hour` (server time): 0 outside sunrise..sunset, 1 midway."""
    h = hour % 24.0
    if not SUNRISE_H < h < SUNSET_H:
        return 0.0
    return math.sin(math.pi * (h - SUNRISE_H) / (SUNSET_H - SUNRISE_H))


def line_light(hour: float | None) -> LineLight:
    """Brightness limits at `hour` (server time). They only ever widen the time-free defaults; at night (and
    with no time) the defaults stand, and the line's own color picks the night rules."""
    if hour is None:
        return LineLight()
    sun = sun_level(hour)
    if sun <= 0.0:
        return LineLight(sun=0.0)
    soil_v = max(SOIL_BROWN_V_MAX, round(SUN_SOIL_V[0] + SUN_SOIL_V[1] * sun))
    dim = max(0.0, (SUN_FULL - sun) / SUN_FULL)
    task_v = round(TASK_DAY_V_MIN - (TASK_DAY_V_MIN - TASK_TWILIGHT_V_MIN) * dim)
    return LineLight(soil_brown_v_max=int(min(255, soil_v)), task_day_v_min=int(task_v), sun=sun)


_light = LineLight()


def set_line_light(light: LineLight) -> None:
    """Use `light` for every following read (the route sets it from the server clock as it goes)."""
    global _light
    _light = light


def current_line_light() -> LineLight:
    return _light


@dataclass(frozen=True)
class LineBranch:
    """A stretch of line leaving the leg sideways: a corner (or a junction) at screen row `oy + dy`."""

    side: str  # "west" / "east"
    dy: float
    reach_px: int
    # The stretch is one tile long and the line runs on up the screen from its far end: a sideways step onto
    # the next leg, not a turn.
    jog: bool = False


@dataclass(frozen=True)
class LineRouteView:
    """What the white line says about the route around the player."""

    rail_x: float | None  # Line `x` at the feet row; `None` when no leg runs through the player's column.
    skew_deg: float | None  # Camera yaw off the leg (same convention as `estimate_grid_skew_deg`).
    ahead_px: float  # How far up the screen the leg is seen, from the feet row (0 = nothing seen ahead).
    behind_px: float  # How far down the screen the leg is seen, from the feet row.
    branches: tuple[LineBranch, ...]
    end_ahead: bool  # The leg stops where the road visibly ends (its last soil tile shows), no branch there.
    hidden_ahead: bool  # The leg stops under something else (a tree crown): the road may go on.
    line_px: int
    under_feet: bool = False  # The leg reaches the feet (seen right below the sprite): not walked past its end.
    lighting: str = "day"  # "night" when the line reads pale blue.
    tiles: tuple[ForwardChopTile, ...] = ()  # Task tiles, `side` relative to the leg.
    leg_rows: int = 0  # Rows the leg was fitted from (a short leg gives a rough `skew_deg`).
    # Rows from the feet down to the first sight of the leg below the sprite (`None`: not seen below it).
    # Walked past the route's end, this is how far back its last tile's center is.
    gap_behind_px: float | None = None
    # Soil (not foliage) shows between the feet and that first sight: past the end of the road rather than
    # under a crown hiding the line. Also true when the sprite covers all of it (nothing to tell).
    behind_capped: bool = True
    # The leg shows again further up past a gap (a crown over the road): distance to where it resumes.
    resume_ahead_px: float | None = None

    def side_tiles(self) -> list[ForwardChopTile]:
        return [t for t in self.tiles if t.side in ("west", "east")]

    def branch(self, side: str, *, max_abs_dy: float | None = None) -> LineBranch | None:
        found = [b for b in self.branches if b.side == side and (max_abs_dy is None or abs(b.dy) <= max_abs_dy)]
        return min(found, key=lambda b: abs(b.dy)) if found else None


_LINE_CACHE: list[tuple[object, tuple[Frame, Frame, Frame]]] = []


def segment_line_route(frame: Frame) -> tuple[Frame, Frame, Frame]:
    """Return read-only `uint8` masks `(line, soil, hsv)` for a `1280x720` frame (`hsv` is the converted frame)."""
    key: object = None
    try:
        key = (frame.shape, frame.dtype.str, zlib.crc32(np.ascontiguousarray(frame)), _light)
    except Exception:
        key = None
    if key is not None:
        for cached_key, cached in _LINE_CACHE:
            if cached_key == key:
                return cached
    out = _segment_line_route_uncached(frame, _light)
    for m in out:
        m.flags.writeable = False
    if key is not None:
        _LINE_CACHE.insert(0, (key, out))
        del _LINE_CACHE[4:]
    return out


def detect_route_line(frame: Frame) -> Frame:
    """Return a read-only `uint8` mask (`255` = white route line) for a `1280x720` frame."""
    return segment_line_route(frame)[0]


def _segment_line_route_uncached(frame: Frame, light: LineLight) -> tuple[Frame, Frame, Frame]:
    h, w = frame.shape[:2]
    hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
    hue, sat, val = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    whiteish = (sat <= LINE_WHITE_S_MAX) & ((val >= LINE_V_MIN) | ((val >= LINE_SHADE_V_MIN) & (hue < LINE_BLUE_H[0])))
    blueish = (hue >= LINE_BLUE_H[0]) & (hue <= LINE_BLUE_H[1]) & (sat <= LINE_BLUE_S_MAX) & (val >= LINE_V_MIN)
    tophat = cv2.morphologyEx(
        val, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (LINE_TOPHAT_KERNEL_PX,) * 2)
    )
    cand = (whiteish | blueish) & (tophat >= LINE_TOPHAT_MIN)

    purple = (hue >= SOIL_PURPLE_H[0]) & (hue <= SOIL_PURPLE_H[1]) & (sat >= SOIL_PURPLE_S_MIN)
    sand = (hue >= SOIL_SAND_H[0]) & (hue <= SOIL_SAND_H[1]) & (sat >= SOIL_SAND_S_MIN)
    grey_soil = (val <= SOIL_GREY_V_MAX) & (sat <= SOIL_GREY_S_MAX) & ~sand
    dark_soil = (((val <= SOIL_DARK_V_MAX) & (sat <= SOIL_DARK_S_MAX)) | grey_soil) & ~purple
    brown_soil = (
        (val <= SOIL_BROWN_V_MAX)
        & (sat >= SOIL_BROWN_S_MIN)
        & ((hue <= SOIL_BROWN_H_MAX) | (hue >= SOIL_RED_H_MIN))
    )
    if light.soil_brown_v_max > SOIL_BROWN_V_MAX:  # Strong sun: the soil's own brown, brighter.
        brown_soil |= (
            (val > SOIL_BROWN_V_MAX)
            & (val <= light.soil_brown_v_max)
            & (sat >= SOIL_SUNLIT_S_MIN)
            & (hue >= SOIL_SUNLIT_H[0])
            & (hue <= SOIL_SUNLIT_H[1])
        )
    soil = (dark_soil | brown_soil).astype(np.uint8)
    k = LINE_FLANK_PX
    left = cv2.dilate(soil, np.ones((1, k), np.uint8), anchor=(k - 1, 0))
    right = cv2.dilate(soil, np.ones((1, k), np.uint8), anchor=(0, 0))
    up = cv2.dilate(soil, np.ones((k, 1), np.uint8), anchor=(0, k - 1))
    down = cv2.dilate(soil, np.ones((k, 1), np.uint8), anchor=(0, 0))
    flanked = cv2.bitwise_or(cv2.bitwise_and(left, right), cv2.bitwise_and(up, down)) > 0

    cand_u8 = cand.astype(np.uint8)
    seed = (cand & flanked).astype(np.uint8)
    # A corner joint has line (not soil) on two sides: grow the accepted line back into touching candidates.
    kernel = np.ones((5, 5), np.uint8)
    for _ in range(4):
        grown = cv2.bitwise_and(cv2.dilate(seed, kernel), cand_u8)
        if np.array_equal(grown, seed):
            break
        seed = grown
    seed[build_chop_hud_mask(h, w) > 0] = 0

    n, labels, stats, _ = cv2.connectedComponentsWithStats(seed, connectivity=8)
    out = np.zeros((h, w), np.uint8)
    for i in range(1, n):
        if max(stats[i, 2], stats[i, 3]) >= LINE_MIN_EXTENT_PX and stats[i, 4] >= LINE_MIN_AREA_PX:
            out[labels == i] = 255
    return out, soil * 255, hsv


def line_lighting(hsv: Frame, line: Frame) -> str:
    """`"night"` when the line reads pale blue, else `"day"` (white)."""
    sel = line > 0
    if int(np.count_nonzero(sel)) < 200:
        return "day"
    sat = float(np.median(hsv[..., 1][sel]))
    hue = float(np.median(hsv[..., 0][sel]))
    return "night" if sat > LINE_WHITE_S_MAX and LINE_BLUE_H[0] <= hue <= LINE_BLUE_H[1] else "day"


def detect_task_tiles(hsv: Frame, lighting: str, light: LineLight | None = None) -> Frame:
    """`uint8` mask of 原始沙土路 task tiles under the given lighting (HUD and the player sprite removed)."""
    h, w = hsv.shape[:2]
    hue, sat, val = hsv[..., 0], hsv[..., 1], hsv[..., 2]
    if lighting == "night":
        m = (sat <= TASK_NIGHT_S_MAX) & (val >= TASK_NIGHT_V[0]) & (val <= TASK_NIGHT_V[1])
    else:
        m = (
            (hue >= TASK_DAY_H[0]) & (hue <= TASK_DAY_H[1])
            & (sat >= TASK_DAY_S[0]) & (sat <= TASK_DAY_S[1])
            & (val >= (light or _light).task_day_v_min)
        )
    mask = m.astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
    mask[build_chop_hud_mask(h, w) > 0] = 0
    mask[build_player_sprite_mask(h, w) > 0] = 0
    return mask


def _row_runs(row: Frame, x_off: int) -> list[tuple[int, int]]:
    """`[x0, x1)` runs of nonzero pixels in one mask row (`x_off` added)."""
    padded = np.concatenate(([0], (row > 0).astype(np.int8), [0]))
    edges = np.flatnonzero(np.diff(padded))
    return [(int(a) + x_off, int(b) + x_off) for a, b in zip(edges[::2], edges[1::2])]


def _skew_from_slope(slope: float) -> float:
    """Yaw (deg) of a leg running `x = a + slope * (y - oy)` on screen, as `estimate_grid_skew_deg` reports it."""
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)
    ang4 = 4.0 * math.atan2(1.0 / foreshorten, slope)
    return float(math.degrees(0.25 * math.atan2(math.sin(ang4), math.cos(ang4))))


def _fit_leg(points: list[tuple[int, float]], ox: int, oy: int) -> tuple[float, float, int] | None:
    """Robust `x = a + b * (y - oy)` through `(y, x)` run centers; prefers the leg closest to the center."""
    if len(points) < LEG_MIN_INLIER_ROWS:
        return None
    ys = np.array([p[0] for p in points], dtype=np.float64) - float(oy)
    xs = np.array([p[1] for p in points], dtype=np.float64)
    order = np.argsort(ys)
    ys, xs = ys[order], xs[order]
    best: tuple[float, float, int, float] | None = None
    n = len(ys)
    step = max(1, n // 40)
    for i in range(0, n, step):
        for j in range(i + max(1, n // 6), n, step):
            dy = ys[j] - ys[i]
            if abs(dy) < 20.0:
                continue
            b = float((xs[j] - xs[i]) / dy)
            if abs(b) > 0.6:  # Steeper than ~24 deg yaw: not a leg running up the screen.
                continue
            a = float(xs[i] - b * ys[i])
            inl = np.abs(xs - (a + b * ys)) <= LEG_INLIER_PX
            cnt = int(np.count_nonzero(inl))
            if cnt < LEG_MIN_INLIER_ROWS:
                continue
            score = cnt - abs(a - float(ox)) / 20.0
            if best is None or score > best[3]:
                best = (a, b, cnt, score)
    if best is None:
        # All points on one row band (or a single short leg): a vertical leg straight through them.
        a = float(np.median(xs))
        cnt = int(np.count_nonzero(np.abs(xs - a) <= LEG_INLIER_PX))
        if cnt < LEG_MIN_INLIER_ROWS:
            return None
        return (a, 0.0, cnt)
    a, b, _, _ = best
    for _ in range(2):  # Least-squares refine on the inliers.
        inl = np.abs(xs - (a + b * ys)) <= LEG_INLIER_PX
        if int(np.count_nonzero(inl)) < LEG_MIN_INLIER_ROWS or np.ptp(ys[inl]) < 10.0:
            break
        b, a = np.polyfit(ys[inl], xs[inl], 1)
    cnt = int(np.count_nonzero(np.abs(xs - (a + b * ys)) <= LEG_INLIER_PX))
    return (float(a), float(b), cnt)


def _resume_ahead(
    visible: Frame, leg_x: Callable[[float], float], oy: int, y_start: int, ahead: float
) -> float | None:
    """Rows to where the leg shows again further up, past a gap longer than `extent` bridges (a crown)."""
    h, w = visible.shape[:2]
    run_rows = 0
    first_seen: int | None = None
    y = y_start
    while y > 92:
        x = leg_x(y)
        xa = int(max(0, x - LEG_TRACK_TOL_PX - LINE_RUN_MAX_W))
        xb = int(min(w, x + LEG_TRACK_TOL_PX + LINE_RUN_MAX_W))
        hit = any(
            r0 - LEG_TRACK_TOL_PX <= x <= r1 - 1 + LEG_TRACK_TOL_PX and r1 - r0 <= LINE_RUN_MAX_W
            for r0, r1 in _row_runs(visible[y, xa:xb], xa)
        ) if 0 <= y < h else False
        if hit:
            first_seen = y if first_seen is None else first_seen
            run_rows += 1
            if run_rows >= RESUME_MIN_ROWS:
                found = float(oy - first_seen)
                return None if found <= ahead + LEG_MAX_GAP_ROWS else found
        else:
            run_rows, first_seen = 0, None
        y -= 1
    return None


def observe_line_route(frame: Frame) -> LineRouteView:
    """Read the route around the player from the white line.

    The character's sprite hides the line from its head down to its feet (`build_player_sprite_mask`): the
    leg through the player's column is fitted from what shows above the head and below the feet, and rows
    under the sprite never count as a gap.
    """
    h, w = frame.shape[:2]
    ox, oy = PLAYER_TILE_CENTER_XY
    line, soil, hsv = segment_line_route(frame)
    line_px = int(np.count_nonzero(line))
    lighting = line_lighting(hsv, line)
    sprite = build_player_sprite_mask(h, w) > 0
    visible = line.copy()
    visible[sprite] = 0
    sprite_rows = np.flatnonzero(sprite.any(axis=1))
    sprite_cols = np.flatnonzero(sprite.any(axis=0))
    sy0, sy1 = (int(sprite_rows[0]), int(sprite_rows[-1]) + 1) if sprite_rows.size else (oy, oy)
    sx0, sx1 = (int(sprite_cols[0]), int(sprite_cols[-1]) + 1) if sprite_cols.size else (ox, ox)

    if line_px == 0:
        return LineRouteView(None, None, 0.0, 0.0, (), False, False, 0, lighting=lighting)

    # 1. The leg through the player's column: narrow runs near the center, robustly fitted.
    x0w, x1w = max(0, ox - LEG_SEARCH_HALF_W), min(w, ox + LEG_SEARCH_HALF_W)
    points: list[tuple[int, float]] = []
    y_lo, y_hi = max(0, oy + LEG_FIT_ROWS[0]), min(h, oy + LEG_FIT_ROWS[1])
    for y in range(y_lo, y_hi):
        for a, b in _row_runs(visible[y, x0w:x1w], x0w):
            if LINE_RUN_MIN_W <= b - a <= LINE_RUN_MAX_W:
                points.append((y, 0.5 * (a + b - 1)))
    fit = _fit_leg(points, ox, oy)
    if fit is None:
        branches = _find_branches(visible, None, oy, sx0, sx1, sy0, sy1)
        tiles = _task_tiles(hsv, lighting, None)
        # Just turned onto a leg whose near part the sprite covers and a crown the rest: the line straight up
        # the player's column further on still says it goes on.
        resume = _resume_ahead(visible, lambda y: float(ox), oy, sy0 - 1, 0.0)
        return LineRouteView(
            None, None, 0.0, 0.0, branches, False, resume is not None, line_px,
            lighting=lighting, tiles=tiles, resume_ahead_px=resume,
        )
    a, b, leg_rows = fit
    jog_row = _jog_row_below(visible, points, (a, b), ox, oy, sx0, sx1, sy0, sy1)
    if jog_row is not None:
        # The leg fitted runs on past a Z bend a tile aside; the player's own leg is the one up to the bend.
        own = _fit_leg([p for p in points if p[0] > jog_row + JOG_ONWARD_TOL_PX], ox, oy)
        if own is not None and abs(own[0] - ox) < abs(a - ox):
            a, b, leg_rows = own

    def leg_x(y: float) -> float:
        return a + b * (y - oy)

    def hidden(y: int) -> bool:
        x = leg_x(y)
        return sy0 <= y < sy1 and sx0 - 6 <= x <= sx1 + 6

    def seen(y: int) -> bool:
        if y < 0 or y >= h:
            return False
        x = leg_x(y)
        xa, xb = int(max(0, x - LEG_TRACK_TOL_PX - LINE_RUN_MAX_W)), int(min(w, x + LEG_TRACK_TOL_PX + LINE_RUN_MAX_W))
        for r0, r1 in _row_runs(visible[y, xa:xb], xa):
            if r0 - LEG_TRACK_TOL_PX <= x <= r1 - 1 + LEG_TRACK_TOL_PX:
                return True
        return False

    def extent(direction: int) -> float:
        """Rows from the feet along the leg (`-1` = up/ahead, `+1` = down/behind) up to its last seen row.

        The leg may start a little away from the sprite (walked past the route's end, or a crown right above
        the head); once seen, a longer gap than `LEG_MAX_GAP_ROWS` ends it.
        """
        last = None
        gap = 0
        y = oy
        limit = 92 if direction < 0 else h - 1  # Top HUD strip.
        while (y > limit) if direction < 0 else (y < limit):
            y += direction
            if hidden(y):
                continue
            if seen(y):
                last = y
                gap = 0
            else:
                gap += 1
                if gap > (LEG_MAX_GAP_ROWS if last is not None else LEG_MAX_START_GAP_ROWS):
                    break
        return float(abs(last - oy)) if last is not None else 0.0

    ahead = extent(-1)
    behind = extent(+1)
    under_feet = any(seen(y) for y in range(sy1, min(h, sy1 + UNDER_FEET_ROWS)))
    first_below = next((y for y in range(sy1, min(h, sy1 + 4 * GRID_STEP_Y)) if seen(y)), None)

    def soil_cap(y0: int, y1: int, x: float) -> float | None:
        """Soil share of the open (non-sprite) pixels in a box over the leg; `None` when none are open."""
        cx0, cx1 = int(max(0, x - 30)), int(min(w, x + 30))
        y0, y1 = max(0, y0), min(h, y1)
        if cx1 <= cx0 or y1 <= y0:
            return None
        open_px = ~sprite[y0:y1, cx0:cx1]
        n_open = int(np.count_nonzero(open_px))
        if n_open < 60:
            return None
        return float(np.count_nonzero((soil[y0:y1, cx0:cx1] > 0) & open_px)) / float(n_open)

    behind_capped = True
    if first_below is not None:
        cap = soil_cap(int(first_below - 0.4 * GRID_STEP_Y), first_below - 4, leg_x(first_below))
        behind_capped = cap is None or cap >= END_CAP_SOIL_MIN_RATIO

    resume_ahead = _resume_ahead(visible, leg_x, oy, int(oy - ahead) - 1 if ahead > 0.0 else sy0 - 1, ahead)
    branches = _find_branches(visible, leg_x, oy, sx0, sx1, sy0, sy1)

    hidden_ahead = False
    end_ahead = False
    if ahead > 0.0:
        y_top = oy - ahead
        at_top = [br for br in branches if abs((oy + br.dy) - y_top) <= 0.5 * GRID_STEP_Y]
        # Running off the top of the view is neither an end nor hidden.
        if not at_top and y_top > 92 + LEG_MAX_GAP_ROWS:
            xt = leg_x(y_top)
            cx0, cx1 = int(max(0, xt - 30)), int(min(w, xt + 30))
            cy0, cy1 = int(max(0, y_top - 0.4 * GRID_STEP_Y)), int(max(0, y_top - 6))
            cap = (
                float(np.count_nonzero(soil[cy0:cy1, cx0:cx1])) / float((cx1 - cx0) * (cy1 - cy0))
                if cx1 > cx0 and cy1 > cy0
                else 0.0
            )
            by0, by1 = int(max(0, y_top - 1.1 * GRID_STEP_Y)), int(max(0, y_top - 0.6 * GRID_STEP_Y))
            beyond = (
                float(np.count_nonzero(soil[by0:by1, cx0:cx1])) / float((cx1 - cx0) * (by1 - by0))
                if cx1 > cx0 and by1 > by0
                else 0.0
            )
            end_ahead = cap >= END_CAP_SOIL_MIN_RATIO and beyond <= END_BEYOND_SOIL_MAX and resume_ahead is None
            hidden_ahead = not end_ahead
    elif resume_ahead is not None:
        hidden_ahead = True

    return LineRouteView(
        rail_x=float(leg_x(oy)),
        skew_deg=_skew_from_slope(b),
        ahead_px=ahead,
        behind_px=behind,
        branches=branches,
        end_ahead=end_ahead,
        hidden_ahead=hidden_ahead,
        line_px=line_px,
        under_feet=under_feet,
        lighting=lighting,
        tiles=_task_tiles(hsv, lighting, leg_x),
        leg_rows=int(leg_rows),
        gap_behind_px=None if first_below is None else float(first_below - oy),
        behind_capped=behind_capped,
        resume_ahead_px=resume_ahead,
    )


# --- Yaw at any angle -----------------------------------------------------------------------------------------
YAW_ROAD_NEAR_PX = 45  # Soil this close to the line is the road tile it is printed on.
YAW_MIN_COHERENCE = 0.35


def estimate_route_yaw_deg(frame: Frame) -> float | None:
    """Camera yaw off the route grid at any angle (modulo 90 deg), from the line and the road tiles under it.

    A leg is only fitted within ~24 deg of straight up the screen. At the start the camera may face any way, so
    this reads the edges of the line and of the soil squares right beside it (they all run along or across the
    grid): edge directions folded four ways, with the ground's foreshortening undone. Same sign as
    `LineRouteView.skew_deg`. `None` without enough line, or when the edges do not agree on a grid.
    """
    h, w = frame.shape[:2]
    line, soil, _ = segment_line_route(frame)
    if int(np.count_nonzero(line)) < LINE_MIN_AREA_PX:
        return None
    k = 2 * YAW_ROAD_NEAR_PX + 1
    near = cv2.dilate(line, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    road = cv2.bitwise_or(line, cv2.bitwise_and(soil, near))
    # Cutting the sprite / HUD boxes out of the mask would add straight screen-aligned edges: drop the edges
    # there instead.
    ignore = cv2.dilate(
        cv2.bitwise_or(build_chop_hud_mask(h, w), build_player_sprite_mask(h, w)), np.ones((15, 15), np.uint8)
    )
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)
    flat_h = int(round(h / foreshorten))
    flat = cv2.GaussianBlur(road.astype(np.float32), (0, 0), 3.0)
    flat = cv2.resize(flat, (w, flat_h), interpolation=cv2.INTER_LINEAR)
    gx = cv2.Sobel(flat, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(flat, cv2.CV_32F, 0, 1, ksize=3)
    mag = np.hypot(gx, gy)
    mag[cv2.resize(ignore, (w, flat_h), interpolation=cv2.INTER_NEAREST) > 0] = 0.0
    sel = mag > 0.1 * float(mag.max()) if float(mag.max()) > 0.0 else None
    if sel is None or int(np.count_nonzero(sel)) < 200:
        return None
    phi = np.arctan2(gy[sel], gx[sel])
    wgt = mag[sel]
    c = float(np.sum(wgt * np.cos(4.0 * phi)))
    s4 = float(np.sum(wgt * np.sin(4.0 * phi)))
    if math.hypot(c, s4) < YAW_MIN_COHERENCE * float(np.sum(wgt)):
        return None
    return float(math.degrees(0.25 * math.atan2(s4, c)))


def _task_tiles(hsv: Frame, lighting: str, leg_x) -> tuple[ForwardChopTile, ...]:
    ox, oy = PLAYER_TILE_CENTER_XY
    mask = detect_task_tiles(hsv, lighting)
    n, labels, stats, cents = cv2.connectedComponentsWithStats(mask, connectivity=8)
    out: list[ForwardChopTile] = []
    for i in range(1, n):
        area = int(stats[i, 4])
        if area < TASK_MIN_AREA_PX or stats[i, 2] > TASK_MAX_BOX_PX[0] or stats[i, 3] > TASK_MAX_BOX_PX[1]:
            continue
        cx, cy = float(cents[i][0]), float(cents[i][1])
        x_line = leg_x(cy) if leg_x is not None else float(ox)
        off = cx - x_line
        if abs(off) <= TASK_INLINE_DX:
            side = "ahead" if cy < oy - 0.5 * GRID_STEP_Y else "center"
        elif TASK_SIDE_DX[0] <= abs(off) <= TASK_SIDE_DX[1]:
            side = "west" if off < 0 else "east"
        else:
            continue  # Beside some other stretch of road, not this leg.
        x0 = int(stats[i, 0])
        out.append(ForwardChopTile((cx, cy), cx - float(ox), cy - float(oy), side, area, x0, x0 + int(stats[i, 2])))
    return tuple(sorted(out, key=lambda t: t.dy))


def _find_branches(visible, leg_x, oy: int, sx0: int, sx1: int, sy0: int, sy1: int) -> tuple[LineBranch, ...]:
    """Sideways stretches that start at the leg (or at the sprite edge where the sprite hides the joint)."""
    h, w = visible.shape[:2]
    rows: dict[str, list[tuple[int, int, bool]]] = {"west": [], "east": []}
    for y in range(93, h):
        x_leg = leg_x(y) if leg_x is not None else float(PLAYER_TILE_CENTER_XY[0])
        in_sprite_rows = sy0 <= y < sy1
        for r0, r1 in _row_runs(visible[y], 0):
            # Joint hidden by the sprite: the stretch ends at the sprite's edge on this row.
            ends_at_sprite = in_sprite_rows and (abs(r1 - sx0) <= BRANCH_TOUCH_PX or abs(r0 - sx1) <= BRANCH_TOUCH_PX)
            wide = r1 - r0 > LINE_RUN_MAX_W
            # Only the far part of a stretch shows past the sprite: a Z bend's one tile can show narrower than
            # a stretch in the open (still wider than a leg's line). Kept below only if it is one.
            if not (wide or (ends_at_sprite and r1 - r0 > BRANCH_AT_SPRITE_MIN_W)):
                continue
            touches_leg = r0 - BRANCH_TOUCH_PX <= x_leg <= r1 - 1 + BRANCH_TOUCH_PX
            if not (touches_leg or ends_at_sprite):
                continue
            if x_leg - r0 >= BRANCH_MIN_REACH_PX:
                rows["west"].append((y, int(round(x_leg - r0)), wide))
            if r1 - 1 - x_leg >= BRANCH_MIN_REACH_PX:
                rows["east"].append((y, int(round(r1 - 1 - x_leg)), wide))
    out: list[LineBranch] = []
    for side, items in rows.items():
        band: list[tuple[int, int, bool]] = []
        for y, reach, wide in items + [(10**9, 0, False)]:
            if band and y - band[-1][0] > 4:
                if len(band) >= BRANCH_MIN_ROWS:
                    ys = [r[0] for r in band]
                    br = LineBranch(side, float(np.mean(ys)) - float(oy), max(r[1] for r in band))
                    br = LineBranch(br.side, br.dy, br.reach_px, _goes_on_up(visible, leg_x, oy, br))
                    # A narrow piece beside the sprite with no leg going on from it: a task tile's pale edge at
                    # night, say, not a stretch of line.
                    if br.jog or sum(1 for r in band if r[2]) >= BRANCH_MIN_ROWS:
                        out.append(br)
                band = []
            band.append((y, reach, wide))
    return tuple(sorted(out, key=lambda br: (br.side, br.dy)))


def _goes_on_up(visible: Frame, leg_x, oy: int, br: LineBranch) -> bool:
    """The line runs on up the screen from the far end of a one-tile sideways stretch (a Z bend)."""
    if br.reach_px > JOG_MAX_REACH_PX:
        return False
    y_br = int(round(oy + br.dy))
    x_leg = leg_x(y_br) if leg_x is not None else float(PLAYER_TILE_CENTER_XY[0])
    x_far = x_leg + (br.reach_px if br.side == "east" else -br.reach_px)
    hits = 0
    # Past the stretch's own rows (it is the line's width tall), over the next tile.
    for y in range(y_br - JOG_ONWARD_TOL_PX, max(92, y_br - GRID_STEP_Y), -1):
        if any(
            r1 - r0 <= LINE_RUN_MAX_W and r0 - JOG_ONWARD_TOL_PX <= x_far <= r1 - 1 + JOG_ONWARD_TOL_PX
            for r0, r1 in _row_runs(visible[y], 0)
        ):
            hits += 1
    return hits >= RESUME_MIN_ROWS


def _jog_row_below(
    visible: Frame,
    points: list[tuple[int, float]],
    fit: tuple[float, float],
    ox: int,
    oy: int,
    sx0: int,
    sx1: int,
    sy0: int,
    sy1: int,
) -> int | None:
    """Screen row of a Z bend when the leg fitted is the one past it, a tile aside of the player's column.

    Walking up to a Z bend, the next leg shows above the head over more rows than the player's own leg (the
    sprite hides most of that), so it wins the fit and reads as the player standing a tile off the line. It is
    the next leg when it starts at a one-tile stretch that comes from the player's column, and nothing of it
    runs below that stretch.
    """
    a, b = fit
    if abs(a - ox) < BRANCH_MIN_REACH_PX:
        return None
    side = "east" if a > ox else "west"
    for br in _find_branches(visible, None, oy, sx0, sx1, sy0, sy1):
        if br.side != side or br.reach_px > JOG_MAX_REACH_PX:
            continue
        y_br = oy + br.dy
        if abs(abs(a + b * br.dy - ox) - br.reach_px) > JOG_ONWARD_TOL_PX:
            continue  # The stretch does not end at the fitted leg.
        below = sum(1 for y, x in points if y > y_br + JOG_ONWARD_TOL_PX and abs(x - (a + b * (y - oy))) <= LEG_INLIER_PX)
        if below < LEG_MIN_INLIER_ROWS // 2:
            return int(round(y_br))
    return None
