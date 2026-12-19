"""Vision for the marked clockwise path around the four private ponds.

All lane measurements use a 640 x 360 view. The fish detector and casting
controller both use the original Maa 1280 x 720 coordinates.
"""
from __future__ import annotations

from contextvars import ContextVar
from dataclasses import dataclass, replace
from functools import cache, cached_property
from math import atan, degrees

import cv2
import numpy as np


FEET = 230
CENTER_TOLERANCE = 20.  # a little over half a tile along the lane
BANK_LIMIT = 353  # a diagonal return lane remains visible at y=352
RIVER_PATROL_ACTIVE = ContextVar("maapetit.river_patrol_active", default=False)
WHITE_LINE = ContextVar("river_white_line", default=False)
_NIGHT_LUT = np.rint(255 * (np.arange(256) / 255) ** .60).astype(np.uint8)


@dataclass(frozen=True)
class LanePreview:
    near_deg: float
    far_deg: float
    end_y: int  # top of the continuous approach, excluding any detached landing


@dataclass(frozen=True)
class Road:
    offset: float             # lane centre relative to the player, positive right
    yaw: float                # approximate degrees to the right
    forward: bool             # bricks ahead, above the character
    corner: float | None      # y at the centre of an approaching right turn
    span: float               # amount of road available for measuring yaw
    branch: float | None = None  # includes the arm beside us after a turn
    branch_angle: float | None = None  # degrees from forward, 90 for a square corner
    front_y: float = FEET     # farthest visible point on the fitted lane (640 x 360)
    preview: LanePreview | None = None


def _fit(points, tolerance, minimum):
    if len(points) < minimum:
        return None
    data = np.asarray(points, dtype=np.float32)
    # A few flowers, seams or HUD glyphs may pass the colour filter.
    vx, vy, x, y = cv2.fitLine(data, cv2.DIST_L1, 0, .01, .01).ravel()
    if abs(vx) < .64:
        return None
    keep = np.abs(data[:, 1] - (y + (data[:, 0] - x) * (vy / vx))) < tolerance
    data = data[keep]
    if len(data) < minimum:
        return None
    slope, intercept = np.polyfit(data[:, 0], data[:, 1], 1)
    return float(slope), float(intercept), data[:, 0]


def _runs(line):
    edges = np.flatnonzero(np.diff(line, prepend=0, append=0))
    return zip(edges[::2], edges[1::2])


def _right_branch(mask, *, turning=False, bottom=False):
    # Require a continuous line on the right. A row of yellow grass flowers
    # or the top of a waterfall is insufficient to infer a corner.
    points = []
    # Sample as far right during approach and recheck as during the turn.
    # Breaks in the tile mask near the player can otherwise hide the exit.
    for x in range(382, 580, 5):
        for start, end in _runs(mask[45:360 if bottom else 355, x]):
            y = 45 + (start + end) / 2
            if turning and y > 240:
                continue
            # At the end of a grass strip the return lane can be clipped
            # by the bottom of the frame. Still require a long, fitted arm.
            min_width = 7 if bottom and end == 315 else 8 + .016 * y
            if min_width <= end - start <= (64 if turning else 24 + .071 * y):
                points.append((x, y))
    fit = _fit(points, 5, 14 if turning else 21)
    # At night the waterfall above the junction and the shaded bank below
    # can pull the line fit away from an unbroken path under the boots.
    # Retry just the crossing, requiring more paving samples than usual.
    if not turning and (fit is None or abs(fit[0]) > .48):
        # A slanted junction can extend below the band even when its
        # near end is next to our boots. Require a long line as before.
        fit = _fit([(x, y) for x, y in points if FEET - 55 <= y <= FEET + 60], 5, 26)
        if bottom and (fit is None or fit[2].min() > 409):
            fit = _fit([(x, y) for x, y in points if y >= FEET - 55], 5, 26)
            if fit is None:
                fit = _fit([(x, y) for x, y in points if y >= 265], 5, 26)
    if fit is None:
        return None
    slope, intercept, xs = fit
    if turning:
        if (not -1.14 <= slope <= .2 or np.ptp(xs) < 70 or xs.min() > 409
                or not 155 <= 320 * slope + intercept <= 281):
            return None
        return slope, intercept
    if abs(slope) > .48 or np.ptp(xs) < 115 or xs.min() > 409:
        return None
    return slope, intercept


def _scene_hsv(frame):
    small = cv2.resize(frame, (640, 360), interpolation=cv2.INTER_AREA)
    return cv2.cvtColor(small, cv2.COLOR_BGR2HSV)


def _night_palette(hsv):
    teal = cv2.inRange(hsv, (77, 150, 40), (96, 255, 204))
    if cv2.countNonZero(teal) <= .135 * teal.size:
        return False
    # Shaded daytime ponds alone can exceed the teal threshold. The grass
    # stays green then, while at night it shifts to the same teal as the water.
    grass = cv2.inRange(hsv, (40, 120, 75), (66, 255, 250))
    return cv2.countNonZero(grass) < .10 * grass.size


def _dawn_grass(hsv):
    grass = cv2.inRange(hsv, (78, 175, 40), (87, 255, 204))
    return cv2.countNonZero(grass) > .15 * grass.size


def _green_tiles(hsv):
    return cv2.countNonZero(cv2.inRange(hsv, (35, 18, 90), (85, 80, 200))) >= 3000


def _pale_mask(hsv):
    mask = cv2.inRange(hsv, (35, 10, 83), (110, 108, 248))
    mask[FEET:] |= cv2.inRange(hsv[FEET:], (50, 16, 59), (110, 137, 195))
    mask[:45, 381:] = 0
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    return cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))


def _print_mask(hsv, *, night: bool | None = None):
    # The same print on the grass marks a fishing spur, never a through road.
    # Under shadow it turns grey, and at night it turns blue.
    is_night = _night_palette(hsv) if night is None else night
    if is_night:
        # At night/snow the printed line turns cool blue-white (H=90..125) or bright neutral white.
        # Excluding dim yellow-green grass flower patches (H~28..47, S~45..65, V~126..136) prevents
        # them from fusing into an adjacent horizontal soil branch at T-junctions.
        white = cv2.inRange(hsv, (0, 0, 145), (179, 35, 255))
        white |= cv2.inRange(hsv, (90, 0, 105), (125, 185, 255))
    else:
        white = cv2.inRange(hsv, (0, 0, 125), (179, 75, 255))
        # At dusk the blue-tinted stroke behind the boots drops to V=125
        # against grass at V=40. Keep the local contrast and geometry checks.
        white |= cv2.inRange(hsv, (94, 0, 105), (117, 185, 255))
        # At sunrise the shadow crosses both the approach and the exit.
        # Include the near crossing in the cyan range, still requiring contrast.
        if hsv.shape[:2] == (360, 640):
            near = slice(FEET - 70, None)
            white[near] |= cv2.inRange(hsv[near], (80, 76, 90), (94, 148, 188))
    contrast = cv2.morphologyEx(hsv[..., 2], cv2.MORPH_TOPHAT, np.ones((21, 21), np.uint8))
    white[contrast < 39] = 0
    return white


def foot_line_offset(frame):
    """Horizontal offset of the exposed paint just behind the boots."""
    stripe = _print_mask(_scene_hsv(frame))[250:302, 275:365]
    _, _, stats, _ = cv2.connectedComponentsWithStats(stripe)
    offsets = [x + w / 2 - 45 for x, y, w, h, area in stats[1:]
               if h >= 40 and w <= 18 and 4 <= area / h <= 13]
    return offsets[0] if len(offsets) == 1 else None


def _grass_stripe(frame, y0, y1):
    """Find the undivided white segment on the narrow grass strip."""
    hsv = _scene_hsv(frame)
    white = _print_mask(hsv)[y0:y1, 268:372]
    _, _, stats, _ = cv2.connectedComponentsWithStats(white)
    for x, y, w, h, area in stats[1:]:
        if h < 21 or w > .32 * h + 14 or not 3 <= area / h <= 13:
            continue
        # Line flanked by grass. Exclude a continuation on brown soil.
        side = hsv[y0+y:y0+y+h, 268+x-12:268+x+w+12]
        grass = cv2.inRange(side, (35, 92, 24), (96, 255, 255))
        if cv2.countNonZero(grass) >= .35 * grass.size:
            return int(y0 + y), int(y0 + y + h)
    return None


def grass_tip(frame, crossing):
    """A short print ends at the fishing spot, not at the end of the bank."""
    if not WHITE_LINE.get():
        return None
    stripe = _grass_stripe(frame, 6, min(142, round(crossing) - 6))
    if stripe is None or stripe[0] <= 6:
        return None
    tip = ground_distance(stripe[0], 216)
    beyond = tip - ground_distance(crossing, 216)
    if 98 <= beyond <= 166:
        return tip
    return None


def bank_offset(frame):
    # At the marked end the avatar hides the tip. The remaining stroke
    # runs from the boots back to the crossing near the bottom of the view.
    if WHITE_LINE.get():
        stroke = _grass_stripe(frame, 249, 360)
        if stroke and stroke[0] <= 259 and stroke[1] >= 330:
            return 0.
    return pond_offset(frame)


def rear_spur_marker(frame):
    """Return arm just beyond a grass stripe that starts at the boots."""
    stripe = _grass_stripe(frame, 245, 360)
    if not stripe or stripe[0] > 255:
        return None
    marker = bank_marker(frame)
    if marker is not None and 265 <= marker <= BANK_LIMIT and 15 <= marker - stripe[1] <= 31:
        return marker
    return None


def grass_tip_behind(frame):
    """Only back up along a straight grass stripe with the junction off screen."""
    stripe = _grass_stripe(frame, 245, 360)
    if not stripe or stripe[0] > 265 or stripe[1] < 354:
        return False
    offset = foot_line_offset(frame)
    yaw = spur_heading(frame)
    if offset is None or abs(offset) > CENTER_TOLERANCE or yaw is None or abs(yaw) >= 7:
        return False
    if bank_marker(frame) is not None or bank_marker(frame[:, ::-1]) is not None:
        return False
    if between_ponds(frame):
        return True
    # At 06:00 the HUD still selects the night palette, but both ponds
    # already match the sunrise range. Keep this fallback local to recovery.
    hsv = _scene_hsv(frame)
    return all(cv2.inRange(hsv[FEET-20:FEET+2, x:x+100], (74, 152, 38), (86, 188, 118)).mean() > 127.5
               for x in (135, 405))


_INLAND_SEG_CACHE: tuple[np.ndarray, object] | None = None


def _segment_inland_cached(frame: np.ndarray):
    """Run inland_seg v7 at most once per frame object, shared by white-line and water fallbacks."""
    global _INLAND_SEG_CACHE
    if frame is None or frame.ndim != 3 or frame.shape[0] < 64 or frame.shape[1] < 64:
        return None
    cache = _INLAND_SEG_CACHE
    if cache is not None and cache[0] is frame:
        return cache[1]
    try:
        from maapetit.agent.inland_ai import get_inland_segmenter
        seg = get_inland_segmenter("v7")
    except Exception:
        seg = None
    res = seg.segment(frame) if (seg is not None and seg.ready) else None
    _INLAND_SEG_CACHE = (frame, res)
    return res


def _finalize_white_stripe(stripe: np.ndarray) -> np.ndarray:
    stripe[142:246, 263:377] = 0  # avatar and equipment
    stripe[:50, 380:] = stripe[:120, :202] = stripe[255:, 550:] = stripe[296:, :113] = 0
    stripe = cv2.morphologyEx(stripe, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    # Bridge a narrow boot-shadow gap right behind the avatar (y=246..285) so a short
    # exposed white-line segment stays attached to the rear road instead of failing on_paving.
    stripe[246:285, 295:355] = cv2.morphologyEx(
        stripe[246:285, 295:355], cv2.MORPH_CLOSE, np.ones((9, 1), np.uint8)
    )
    _, labels, stats, _ = cv2.connectedComponentsWithStats(stripe)
    keep = (stats[:, 4] >= 42) & (np.maximum(stats[:, 2], stats[:, 3]) >= 18)
    keep[0] = False
    return cv2.dilate(keep.astype(np.uint8)[labels], np.ones((17, 25), np.uint8))


def _white_lane(hsv):
    """Expand only the printed centreline on soil to the lane fit's scale."""
    white = _print_mask(hsv)
    # Normal/shaded brown soil up to V=185, plus sunlit brown soil up to V=222 requiring
    # S>=105 so pale warm-white snow banks (H~20..25, S~60..75, V~200..222) never match soil
    # and self-sandwich into fake stripes fused onto horizontal T-junction roads.
    soil = cv2.inRange(hsv, (0, 60, 32), (25, 255, 185))
    soil |= cv2.inRange(hsv, (0, 105, 186), (25, 255, 222))
    soil |= cv2.inRange(hsv, (0, 0, 15), (179, 120, 95))
    # Shaded neutral/cool grey soil (exclude H=26..95 yellow-green snow/grass shadows
    # that otherwise trap sunlit snow strips right above horizontal T-junction roads).
    soil |= cv2.inRange(hsv, (0, 0, 15), (25, 55, 135))
    soil |= cv2.inRange(hsv, (96, 0, 15), (179, 55, 135))
    # Snow/night lighting shifts dirt soil to cool purple-brown (H~121-133, S~68-108, V~96-142),
    # cleanly separated from grass (H~40-96) and pond water (H~75-108).
    soil |= cv2.inRange(hsv, (115, 25, 20), (179, 145, 170))
    # A bright white-mask pixel must never act as its own flanking soil.
    soil &= ~white
    across_h = np.ones((1, 12), np.uint8)
    # Horizontal stripes are 4..7 px tall in 640x360; 9x1 bridges up to 16 px so sunset snow
    # ledges (16..20 px) sitting between the road and the brown cliff edge never fuse in.
    across_v = np.ones((9, 1), np.uint8)
    sides = cv2.dilate(soil, across_h, anchor=(11, 0)) & cv2.dilate(soil, across_h, anchor=(0, 0))
    ends = cv2.dilate(soil, across_v, anchor=(0, 8)) & cv2.dilate(soil, across_v, anchor=(0, 0))
    return _finalize_white_stripe(white & (sides | ends))


def _white_lane_ai(frame: np.ndarray) -> np.ndarray | None:
    """Fallback soil-gated white-line mask via inland_seg.onnx v7 for extreme weather/lighting."""
    res = _segment_inland_cached(frame)
    if res is None or res.white_line_px < 120:
        return None
    wl = cv2.resize(res.white_line_mask, (640, 360), interpolation=cv2.INTER_AREA)
    stripe = (wl >= 64).astype(np.uint8) * 255
    if res.soil_mask is not None and res.soil_px >= 200:
        so = cv2.resize(res.soil_mask, (640, 360), interpolation=cv2.INTER_AREA)
        soil = (so >= 64).astype(np.uint8) * 255
        across = np.ones((1, 22), np.uint8)
        sides = cv2.dilate(soil, across, anchor=(21, 0)) & cv2.dilate(soil, across, anchor=(0, 0))
        ends = cv2.dilate(soil, across.T, anchor=(0, 21)) & cv2.dilate(soil, across.T, anchor=(0, 0))
        stripe = stripe & (sides | ends)
    return _finalize_white_stripe(stripe)


_WHITE_LINE_AI_CACHE: tuple[np.ndarray, np.ndarray | None] | None = None


def _white_lane_ai_cached(frame: np.ndarray) -> np.ndarray | None:
    global _WHITE_LINE_AI_CACHE
    cache = _WHITE_LINE_AI_CACHE
    if cache is not None and cache[0] is frame:
        return cache[1]
    ai_mask = _white_lane_ai(frame)
    _WHITE_LINE_AI_CACHE = (frame, ai_mask)
    return ai_mask


def _tile_mask(frame):
    hsv = _scene_hsv(frame)
    if WHITE_LINE.get():
        mask = _white_lane(hsv)
        if cv2.countNonZero(mask[:255, :]) < 1800:
            ai_mask = _white_lane_ai_cached(frame)
            if ai_mask is not None and cv2.countNonZero(ai_mask[:255, :]) > cv2.countNonZero(mask[:255, :]):
                return cv2.bitwise_or(mask, ai_mask)
        return mask
    # At night the banks and water turn teal. Using the daylight range
    # here joins the yellow flowers to the blue tiles at the top of the ramp.
    if _night_palette(hsv):
        mask = cv2.inRange(hsv, (69, 38, 76), (88, 109, 214))
        mask |= cv2.inRange(hsv, (89, 38, 76), (109, 157, 214))
        # At sunrise the tiles turn grey-green. Use their colour as well
        # as the grass, which can occupy very little of the frame.
        green_tiles = _green_tiles(hsv[120:])
        if _dawn_grass(hsv) or green_tiles:
            mask[120:] |= cv2.inRange(hsv[120:], (35, 18, 90), (96, 80, 200))
        # Blue-grey paving brightens as the camera pans through a bend.
        # Keep the upper brightness range narrower in hue and saturation.
        mask |= cv2.inRange(hsv, (96, 50, 215), (108, 116, 245))
        # Recover the shaded approach at our feet and behind us. Distant
        # waterfalls above the junction also fall in this darker range.
        mask[FEET:] |= cv2.inRange(hsv[FEET:], (93, 78, 55), (109, 176, 130))
        mask[:45, 381:] = 0
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
        if green_tiles:
            # The dark blue waterline below the grey crossing can form
            # a second parallel band. Exclude it before fitting the arm.
            mask[:190, 382:][hsv[:190, 382:, 2] < 90] = 0
            mask[180:][cv2.inRange(hsv[180:], (89, 138, 0), (110, 255, 99)) != 0] = 0
        # In morning fog the blue mask can cover almost the entire
        # field. A one-tile lane cannot fill most of the area ahead.
        ahead = mask[:142, 190:450]
        if cv2.countNonZero(ahead) > .60 * ahead.size:
            return _pale_mask(hsv)
        return cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    # Sunlit tiles and the same tiles in the darker shadow of the upper bank.
    mask = cv2.inRange(hsv, (18, 27, 96), (44, 113, 255))
    mask |= cv2.inRange(hsv, (35, 14, 83), (68, 81, 187))
    # Warm light shifts the tiles towards orange. Require roughly a tile
    # strip 20 x 30 outside the avatar and HUD before admitting darker
    # orange underfoot, which otherwise also picks up the banks in daylight.
    bright = cv2.inRange(hsv, (11, 40, 165), (17, 145, 255))
    bright[142:245, 260:380] = 0
    if cv2.countNonZero(bright[52:355, 64:576]) >= 600:
        warm = cv2.inRange(hsv, (11, 40, 96), (18, 145, 255))
        warm[:52, :285] = 0
        warm[:52, 350:] = 0
        mask |= warm
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    # Under the evening shadow the same paving becomes grey/purple.
    # Clean it separately to avoid bridging the gap between the two ramps.
    dusk = cv2.inRange(hsv, (110, 14, 77), (179, 88, 211))
    dusk |= cv2.inRange(hsv, (0, 14, 77), (17, 88, 211))
    dusk[:45, 381:] = 0
    dusk = cv2.morphologyEx(dusk, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    mask |= cv2.morphologyEx(dusk, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    mask[:45, 381:] = 0  # upper-right HUD icons
    return mask


def on_paving(frame, *, pond_centre=False):
    """Require tiles under the boots, not merely a visible lane in the distance."""
    if frame is None:
        return False
    tiles = _tile_mask(frame) > 0
    if WHITE_LINE.get():
        # The avatar covers the stripe down to y=245. Check the first
        # exposed section, not the landing on the other side of a ramp.
        if tiles[246:261, 310:330].mean() >= .28:
            return True
        # A running dust puff can cover the top of the exposed stripe.
        # Only at a fishing station, require the next strip of marked soil
        # AND independent confirmation by both pond edges.
        if pond_centre and tiles[265:283, 310:330].mean() >= .50:
            offset = pond_offset(frame)
            return offset is not None and abs(offset) <= CENTER_TOLERANCE
        return False
    # Keep some tiles directly underfoot even when a lane is visible nearby.
    if tiles[FEET+5:FEET+15, 311:329].mean() < .22:
        return False
    # The avatar and its shadow often obscure one side of a corner. Allow
    # a 10 px lane offset, but require all three bands at the same position.
    return any(tiles[FEET-1:FEET+7, x-20:x+20].mean() >= .22
               and tiles[FEET+7:FEET+19, x-16:x+16].mean() >= .50
               and tiles[FEET+5:FEET+15, x-9:x+9].mean() >= .42
               for x in (320, 310, 330))


def _pond_water(frame):
    # Inspect the long edges of the two ponds, clear of the avatar and HUD.
    if frame is None:
        return None
    hsv = _scene_hsv(frame)
    night = _night_palette(hsv)
    strips = np.hstack((hsv[:, 135:235], hsv[:, 405:505]))
    if night:
        water = cv2.inRange(strips, (79, 144, 26), (108, 207, 124))
        water |= cv2.inRange(strips, (91, 144, 26), (108, 255, 66))
    else:
        water = cv2.inRange(strips, (34, 62, 37), (82, 151, 185))
        # Warm afternoon / sunset ponds shift to olive-green (H=32..50, S=110..215, V=28..128),
        # staying cleanly below bright sunlit daytime grass (V>=130) and snow banks.
        water |= cv2.inRange(strips, (32, 110, 28), (50, 215, 128))
        water |= cv2.inRange(strips, (40, 152, 68), (50, 173, 140))
        if WHITE_LINE.get() and water[FEET-20:FEET+2].mean() < 127.5:
            # At sunrise on unpainted spurs water stays dark teal while grass is green.
            water |= cv2.inRange(strips, (70, 152, 38), (86, 188, 118))
    water = water.reshape(360, 2, 100)
    if (water[FEET-20:FEET+2].mean(axis=(0, 2)) > 127.5).all():
        return water
    if WHITE_LINE.get():
        # Extreme sunset/dusk reflections can shift pond water outside all HSV bands;
        # fall back to inland_seg v7 water_mask so snow-covered grass spurs still measure pond_offset.
        res = _segment_inland_cached(frame)
        if res is not None and res.water_mask is not None and res.water_px >= 40000:
            wm = cv2.resize(res.water_mask, (640, 360), interpolation=cv2.INTER_AREA)
            ai_strips = np.stack((wm[:, 135:235], wm[:, 405:505]), axis=1)
            ai_water = np.where(ai_strips >= 64, np.uint8(255), np.uint8(0))
            if (ai_water[FEET-20:FEET+2].mean(axis=(0, 2)) > 127.5).all():
                return ai_water
    return None


def between_ponds(frame):
    """Check both sides at boot height in the full-pitch walking view."""
    return _pond_water(frame) is not None


def ground_distance(y, origin=216):
    """Project a row onto the ground using the measured perspective at the feet."""
    delta = y - origin
    return -delta / (1 + .0019 * delta)


def pond_offset(frame):
    """Forward distance to the midpoint along the path in 640x360 ground pixels."""
    water = _pond_water(frame)
    if water is None:
        return None
    # Fill narrow interruptions from fish and the moving shadow. The span
    # must pass the boots on each side; ignore the next pond across a turn.
    wet = (water.mean(axis=2) > 110).astype(np.uint8)
    wet = cv2.morphologyEx(wet, cv2.MORPH_CLOSE, np.ones((11, 1), np.uint8))
    offsets = []
    boots = FEET - 9  # centre of the boot-height strip
    for side in wet.T:
        for start, end in _runs(side):
            if start <= boots < end and end - start >= 100:
                offsets.append((ground_distance(start, boots) + ground_distance(end, boots)) / 2)
                break
    if len(offsets) == 2 and abs(offsets[0] - offsets[1]) <= 52:
        return sum(offsets) / 2
    return None


def pond_heading(frame):
    """Estimate camera drift from long parallel and perpendicular pond edges."""
    gray = cv2.cvtColor(cv2.resize(frame, (640, 360), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    edges = cv2.Canny(cv2.GaussianBlur(gray, (3, 3), 0), 15, 32)
    edges[:55] = edges[330:] = edges[:135, :174] = edges[145:245, 267:373] = edges[259:, 565:] = 0
    lines = cv2.HoughLinesP(edges, 1, np.pi / 180, 52, minLineLength=76, maxLineGap=10)
    if lines is None or lines.size < 16:
        return None
    x, y, u, z = lines.reshape(-1, 4).T
    # Correct the top-down projection before folding the two axes together.
    angles = np.degrees(np.arctan2(z - y, .76 * (u - x)))
    errors = (angles + 45.) % 90. - 45.
    yaw = float(np.median(errors))
    return yaw if np.mean(np.abs(errors - yaw) < 10) >= .65 else None


def right_exit(frame):
    """Height at screen centre and heading of the outbound strip."""
    arm = _right_branch(_tile_mask(frame), turning=True)
    if arm is None and WHITE_LINE.get():
        return None
    if arm is None:
        # Morning mist joins the upper lane to the water in the normal
        # mask. Only accept a pale diagonal that reaches the junction.
        hsv = _scene_hsv(frame)
        if not _night_palette(hsv):
            return None
        pale = cv2.inRange(hsv, (31, 8, 86), (110, 125, 248))
        pale[:45] = 0
        pale = cv2.morphologyEx(pale, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
        arm = _right_branch(pale, turning=True)
        if arm is None or not FEET - 30 <= 320 * arm[0] + arm[1] <= FEET + 10 or arm[0] > -.35:
            return None
    slope, intercept = arm
    return 320 * slope + intercept, 90. + degrees(atan(slope / .76))


def right_exit_angle(frame):
    arm = right_exit(frame)
    return arm[1] if arm is not None else None


def bank_marker(frame):
    """Track the outgoing lane below the player during a short pond visit."""
    if frame is None:
        return None
    arm = _right_branch(_tile_mask(frame), bottom=True)
    if arm is not None and abs(arm[0]) < .21:
        return 320 * arm[0] + arm[1]
    return None


def bank_heading(frame):
    """Yaw error of a slanted return lane below the player."""
    arm = _right_branch(_tile_mask(frame), bottom=True)
    if arm and 265 <= 320 * arm[0] + arm[1] <= BANK_LIMIT:
        return degrees(atan(arm[0] / .76))
    return None


def slanted_bank_heading(frame, *, starting=False):
    """Camera only. At a steep angle both arms can cross the same column."""
    hsv = _scene_hsv(frame)
    stripe = _print_mask(hsv) & _white_lane(hsv)
    points = []
    for x in range(382, 580, 5):
        for start, end in _runs(stripe[60:, x]):
            if 2 <= end - start <= 14:
                points.append((x, 60 + (start + end) / 2))
                break  # the lower stroke belongs to the incoming road
    fit = _fit(points, 4, 21)
    if fit is None:
        return None
    slope, intercept, xs = fit
    if xs.min() > 409 or np.ptp(xs) < 115 or not (265 if starting else 200) <= 320 * slope + intercept <= BANK_LIMIT:
        return None
    yaw = degrees(atan(slope / .76))
    if 7 <= abs(yaw) < 45:
        return yaw
    return None


def spur_heading(frame):
    """Read the long grass stripe behind the boots at the fishing station."""
    hsv = _scene_hsv(frame)
    stripe = _print_mask(hsv)
    points = []
    for y in range(249, 357, 3):
        for start, end in _runs(stripe[y, 160:480]):
            x = 160 + (start + end) // 2
            if 4 <= end - start <= 16 and all(35 <= hsv[y, i, 0] <= 96 and hsv[y, i, 1] >= 92
                                             for i in (x - 12, x + 12)):
                points.append((y, x))
    fit = _fit(points, 3, 20)
    if fit is not None:
        slope, intercept, ys = fit
        if ys.min() <= 265 and np.ptp(ys) >= 65 and abs(slope * FEET + intercept - 320) <= 45:
            return degrees(atan(-.76 * slope))
    return None


def side_spur_heading(frame):
    """Resolve the 90° ambiguity when facing a pond at the grass tip."""
    hsv = _scene_hsv(frame)
    stripe = _print_mask(hsv)
    grass = cv2.inRange(hsv, (35, 92, 24), (96, 255, 255))
    for sign in (1, -1):
        # x grows from the junction towards the boots in both views.
        points = []
        for x in range(132, 303, 3):
            col = x if sign == 1 else 639 - x
            for start, end in _runs(stripe[142:325, col]):
                y = 142 + (start + end) // 2
                if 4 <= end - start <= 12 and grass[y - 12, col] and grass[y + 12, col]:
                    points.append((x, y))
        fit = _fit(points, 3, 28)
        if fit is None:
            continue
        slope, intercept, xs = fit
        if (abs(slope) > .38 or np.ptp(xs) < 90 or xs.max() < 274
                or abs(320 * slope + intercept - FEET) > 24):
            continue
        # The far end must line up with the painted soil elbow. A lone
        # stripe, reflection or cross-road is insufficient for a quarter turn.
        road = _white_lane(hsv)
        if sign < 0:
            road = road[:, ::-1]
        x = round(float(xs.min())) - 28
        y = round(slope * x + intercept)
        elbow = road[y-60:y+61, x-15:x+16]
        if (road[y-10:y+11, x-46:x].any(axis=0).sum() >= 34
                and elbow.any(axis=1).sum() >= 55):
            return sign * (90 + degrees(atan(slope / .76)))
    return None


def _split_ramp_heading(mask, following):
    """Track the upper landing at the uphill gap in the clockwise recording."""
    arms = []
    for contour in cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]:
        if cv2.contourArea(contour) < 1100:
            continue
        (x, y), (w, h), angle = cv2.minAreaRect(contour)
        length, width = max(w, h), min(w, h)
        if not (15 <= width <= 55 and length >= max(75, 3 * width)):
            continue
        theta = angle if w >= h else angle - 90.
        arms.append((x, y, theta))
    # The far (left) strip swings upward as we pan left. The other strip
    # then leaves the bottom of the screen, so only require both at entry.
    for x, y, theta in arms:
        if x >= 300 or y > 280 or not -28 <= theta <= 70:
            continue
        if not following:
            if x > 215 or not 155 <= y <= 263 or abs(theta) > 25:
                continue
            if not any(rx > 425 and 155 <= ry <= 285 and abs(theta - rt) <= 9
                       and ry - y - (rx-x) * np.tan(np.radians(theta)) > 28
                       for rx, ry, rt in arms):
                continue
        return degrees(atan(float(np.tan(np.radians(theta))) / .76)) - 90.
    return None


def ramp_heading(frame, *, following_left=False):
    """Recover the clockwise heading when looking across a bare ramp.

    At the downhill lip the incoming strip reaches the feet from the left.
    Halfway uphill the two separated strips show the higher landing on the left.
    """
    mask = _tile_mask(frame)
    if following_left:
        return _split_ramp_heading(mask, True)
    points = []
    for x in range(46, 284, 5):
        for start, end in _runs(mask[90:358, x]):
            if 17 <= end - start <= 66:
                points.append((x, 90 + (start + end) / 2))
    fit = _fit(points, 6, 12)
    if fit is None:
        return _split_ramp_heading(mask, False)
    slope, intercept, xs = fit
    if (np.ptp(xs) < 65 or xs.max() < 253 or slope > .45
            or abs(slope * 320 + intercept - FEET) > 36):
        return _split_ramp_heading(mask, False)
    return 90. + degrees(atan(slope / .76))


def read_road(frame: np.ndarray, *, preview: bool = False) -> Road | None:
    mask = _tile_mask(frame)
    road = _road_from_mask(mask, preview=preview and WHITE_LINE.get())
    if WHITE_LINE.get():
        return road
    # A rear-only strip spans at most 120 px. A longer fit with its
    # forward part rejected as waterfall may instead be a sunlit landing.
    check_landing = road is not None and not road.forward and road.corner is None and road.span > 140
    if road is not None and road.span >= 55 and not check_landing:
        # A left-leaning false lane across the pond can oppose the
        # outgoing diagonal. Follow the confirmed crossing at our feet.
        if road.forward and road.yaw < -12:
            arm = right_exit(frame)
            if arm and FEET - 30 <= arm[0] <= FEET + 10 and 30 <= arm[1] <= 65:
                return replace(road, forward=False)
        # At the end of a turn, uneven lighting can pull the fit in the
        # opposite direction. Recheck if it disagrees with the crossing.
        if not (road.forward and road.branch is not None and abs(road.branch - FEET) <= 30
                and abs(road.branch_angle - road.yaw - 90) > 6):
            return road
    # Blue grass can merge with the landing or shorten the visible exit.
    # Recheck just the pale tiles ahead; preserve the initial short fit
    # unless we confirm a straight landing or two perpendicular lanes.
    hsv = _scene_hsv(frame)
    # The two arms can be in separate lighting, with the approach
    # completely shaded. Require both arms of the square before turning.
    if _green_tiles(hsv[45:]):
        crossing = _road_from_mask(_pale_mask(hsv))
        if road is None and (crossing is None or (crossing.forward and crossing.span < 55)):
            # At the slope the sunlit landing can merge with the pale
            # background. Recover the full strip before estimating yaw.
            bright = cv2.inRange(hsv, (22, 8, 155), (109, 90, 255))
            bright[:45, 381:] = 0
            crossing = _road_from_mask(cv2.morphologyEx(bright, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)))
        if ((road is None or check_landing) and crossing and crossing.forward
                and crossing.span >= (140 if check_landing else 55)
                and abs(crossing.yaw) <= 12 and abs(crossing.offset) < 30):
            return crossing
        if (crossing and not crossing.forward and crossing.corner is not None
                and crossing.span >= 55 and abs(crossing.offset) <= 42
                and abs(crossing.branch_angle - crossing.yaw - 90) <= 6):
            return crossing
    if not _night_palette(hsv):
        return road
    pale = cv2.inRange(hsv[:142], (50, 12, 100), (109, 100, 245))
    pale[:45, 381:] = 0
    mask[:142] = cv2.morphologyEx(pale, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    pale_road = _road_from_mask(mask)
    if pale_road and pale_road.forward and pale_road.span >= 55:
        # Coming off a ramp, most of the pale tiles are still ahead.
        if pale_road.branch is not None and abs(pale_road.branch - FEET) <= 30:
            if abs(pale_road.branch_angle - pale_road.yaw - 90) <= 6:
                return pale_road
        elif abs(pale_road.yaw) < 12 and (_dawn_grass(hsv) or _green_tiles(hsv[45:])):
            return pale_road
    return road


def _lane_preview(front, inlier_rows):
    """Read the two aim points from the fitted stripe's actual row centres."""
    rows = set(inlier_rows.tolist())
    strip = []
    for y, x in reversed(front):
        if y not in rows:
            continue
        # Samples are four pixels apart. Bridge two missing rows at most.
        if strip and strip[-1][0] - y > 12:
            break
        strip.append((y, x))
    # The player hides the stripe below row 138. A distant landing on
    # its own is still useful for navigation, but cannot justify sprinting.
    if not strip or strip[0][0] < 114 or strip[-1][0] > 90:
        return None

    def bearing(distance):
        # 185/285 px in the upstream 720p view, halved for our 360p mask.
        row = min(FEET - distance / 2, strip[0][0])
        band = [(y, x) for y, x in strip if abs(y - row) <= 8]
        dx = sum(x - 320 for _, x in band)
        dy = sum(FEET - y for y, _ in band)
        return degrees(atan(.76 * dx / dy))

    return LanePreview(bearing(185), bearing(285), strip[-1][0])


def _road_from_mask(mask, *, preview: bool = False) -> Road | None:
    arm = _right_branch(mask)
    points = []
    # Exclude the character and her moving shadow. Fit both sides of a gap
    # across ramps. A horizontal branch is much wider than the tile strip.
    # A following character can occlude the middle of the approach. At
    # a near horizontal crossing also sample the visible tiles by our feet.
    near_limit = FEET + 10 if WHITE_LINE.get() else FEET
    near = arm and abs(arm[0]) < .21 and 120 <= 320 * arm[0] + arm[1] <= near_limit
    rear_start = 233 if near else 265
    for y in (*range(6, 142, 4), *range(rear_start, 355, 4)):
        options = []
        for start, end in _runs(mask[y, 164:476]):
            x = 164 + (start + end) / 2
            if 13 + .037 * y <= end - start <= 44 + .091 * y:
                if arm and abs(y - (arm[0] * x + arm[1])) < 14 + .05 * y:
                    continue
                if abs(x - 320) < 63 + .44 * abs(y - FEET):
                    options.append(x)
        if options:
            points.append((y, min(options, key=lambda x: abs(x - 320))))
    # One isolated HUD fragment across the gap has very high leverage on
    # the fitted direction when the whole visible road is behind us.
    front = [(y, x) for y, x in points if y < 142]
    back = [(y, x) for y, x in points if y >= rear_start]
    if near and sum(y >= 265 for y, _ in back) >= 7:
        back = [(y, x) for y, x in back if y >= 265]
        points = front + back
    # Only reject distant fragments. A continuous lane ahead means the
    # horizontal stripe can be the pond edge alongside a straight road.
    if near and len(back) >= 14 and front and front[-1][0] < 120:
        front = []
        points = back
    if min(len(front), len(back)) < 6:
        points = max((front, back), key=len)
        # On the uphill gap a few wall pixels below the landing can tilt
        # the fit by over 25 degrees. Keep the long uninterrupted strip.
        if points is front and len(front) >= 14:
            cuts = [i for i, ((y0, x0), (y1, x1)) in enumerate(zip(front, front[1:]), 1)
                    if y1 - y0 > 20 or (WHITE_LINE.get() and abs(x1 - x0) > 32)]
            bounds = [0, *cuts, len(front)]
            longest = max((front[i:j] for i, j in zip(bounds, bounds[1:])), key=len)
            if len(longest) >= 14:
                points = longest
    fit = _fit(points, 8, 7)
    if fit is None:
        return None
    slope, intercept, ys = fit
    # At the uphill entrance a flower cluster can supply several samples
    # plus one unrelated edge. If the fitted line has too few inliers
    # ahead, measure the heading from the visible approach alone.
    if 0 < np.count_nonzero(ys < 142) < 6 and len(back) >= 7:
        fit = _fit(back, 8, 7)
        if fit is None:
            return None
        slope, intercept, ys = fit
    span = float(np.ptp(ys))
    if span < 24:
        return None
    offset = slope * FEET + intercept - 320
    yaw = degrees(atan(-slope * .76))
    if span < 55:
        # A short fragment beyond a slope is useful to continue straight,
        # but extrapolation from it gives an unreliable steering angle.
        offset = 0.
        yaw = 0.
    if abs(offset) > 85:
        return None
    forward = int(np.count_nonzero(ys < 142)) >= 6
    # Halfway through a turn, the far waterfall can line up with the
    # incoming tiles behind us. Prefer the diagonal exit at our feet.
    if forward and yaw < -12 and np.max(ys[ys < 142]) < 75 and len(back) >= 7:
        exit_arm = _right_branch(mask, turning=True)
        if exit_arm is not None:
            k, b = exit_arm
            if FEET - 30 <= 320 * k + b <= FEET + 10 and abs(degrees(atan(k / .76)) - yaw) < 12:
                forward = False
    corner = None
    if arm is not None:
        cross_y = arm[0] * (320 + offset) + arm[1]
        above = int(np.count_nonzero(ys < cross_y - 18))
        below = int(np.count_nonzero(ys > cross_y + 18))
        # After yawing right the branch still appears on the right, but
        # the road now goes away from it, towards the top of the screen.
        if above < 4 and below >= 6 and 38 < cross_y < 302:
            corner = cross_y
    branch = arm[0] * 320 + arm[1] if arm is not None else None
    angle = 90. + degrees(atan(arm[0] / .76)) if arm is not None else None
    ahead = _lane_preview(front, ys) if preview and forward and arm is None and span >= 55 else None
    return Road(offset, yaw, forward, corner, span, branch, angle, float(ys.min()), ahead)


# Ignore the player, task text and HUD when measuring ground motion.
_GROUND = np.zeros((360, 640), np.uint8)
_GROUND[45:340, 105:544] = 255
_GROUND[116:260, 253:387] = 0
_GROUND[45:119, :201] = 0


def ground_view(frame):
    return cv2.resize(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY), (640, 360),
                      interpolation=cv2.INTER_AREA)


def forward_speed(previous, current, dt):
    """Vertical ground flow in pixels per second at foot level."""
    pts = cv2.goodFeaturesToTrack(previous, 230, .003, 8, mask=_GROUND, blockSize=5)
    if pts is None or dt <= 0:
        return 0.
    after, found, error = cv2.calcOpticalFlowPyrLK(
        previous, current, pts, None, winSize=(19, 19), maxLevel=3)
    keep = ((found > 0) & (error < 11)).ravel()
    if np.count_nonzero(keep) < 6:
        return 0.
    x, y = pts[keep].reshape(-1, 2).T
    u, v = after[keep].reshape(-1, 2).T
    dx = u - x
    drift = np.median(dx)
    scale = 1 + (.5 * (v + y) - FEET) * .0019
    speed = float(np.median((v - y) / scale**2)) / dt
    if speed > 30 and np.median(abs(dx - drift)) < 10 and abs(drift) < 13:
        return speed
    return 0.


@cache
def _load_river_fallback_detector():
    from maapetit.agent.coastal_ai import FISH_MODEL_PATH, FishDetectorAI

    detector = FishDetectorAI(FISH_MODEL_PATH.with_name("fish_det_river.onnx"))
    return detector if detector.ready else None


def get_river_detector():
    """Prefer the newer fish_det.onnx model; fall back to fish_det_river.onnx."""
    from maapetit.agent.coastal_ai import get_fish_detector

    base = get_fish_detector()
    if base is not None and base.ready:
        return base
    return _load_river_fallback_detector()


def night_pond(frame):
    return _night_palette(_scene_hsv(frame))


def _night_body(patch, *, shaded_bank=False):
    b, g, r = cv2.split(patch.astype(np.int16))
    blue = b - g
    body = ((b >= 40) & (b < 105) & (g >= 25) & (r < 16)
            & (blue >= 20) & (blue <= 45)).astype(np.uint8)
    if shaded_bank:
        # In the deep strip beside the bank the blue channel falls below
        # 58. The surrounding water is brighter or has much less blue.
        body |= ((blue >= 16) & (b >= 40) & (b < 58) & (g >= 25) & (r < 12)).astype(np.uint8)
    return blue, body


def _night_fish_color(frame, fish, *, aiming=False):
    """Check the original pixels, even for a detection on brightened input."""
    if not fish.source.startswith("ai_"):
        return True
    x, y, w, h = fish.box
    if fish.is_gold:
        # Yellow flower clusters can score as gold fish. Check the bank
        # around the box instead of requiring a gold fish to be blue.
        patch = frame[max(0, y-18):y+h+18, max(0, x-18):x+w+18]
        blue, green, red = cv2.split(patch.astype(np.int16))
        grass = (green >= 104) & (green > blue + 5) & (red < 60)
        return np.count_nonzero(grass) < .50 * grass.size
    # The blue outfit and the shadow just above the rod stay on the
    # path behind the player in this camera view.
    centre = abs(fish.cx - 640) < 128 and 275 <= fish.cy <= 500
    if centre and not aiming:
        return False
    if abs(fish.cx - 640) < 175:
        # The shadow stretches up the lane and past the bank in night
        # lighting. It can be well above the character after a turn.
        body = _night_body(frame[y:y+h, x:x+w])[1]
        # The aiming camera moves the avatar off the centreline. Only
        # restore central hits with a distinct dark-blue fish body.
        if cv2.countNonZero(body) < max(24, (.08 if centre else .025) * body.size):
            return False
    blue, green, red = cv2.split(frame[y:y+h, x:x+w].astype(np.int16))
    # Night shadows in water are dark blue. Grass shadows stay green,
    # while paving is much brighter. Schools have gaps between members.
    dark_blue = (blue < 130) & (blue > green + 6) & (blue > red + 7)
    return np.count_nonzero(dark_blue) >= .035 * dark_blue.size


def _day_weed(frame, fish):
    """Reject broad green leaf clusters unless a blue fish is visible inside."""
    if fish.source != "ai_fish" or fish.is_gold:
        return False
    x, y, w, h = fish.box
    if max(w, h) < 85:
        return False
    patch = cv2.cvtColor(frame[y:y+h, x:x+w], cv2.COLOR_BGR2HSV)
    green = cv2.inRange(patch, (46, 110, 0), (69, 255, 110))
    body = cv2.inRange(patch, (74, 60, 0), (125, 255, 115))
    return cv2.countNonZero(green) >= .08 * green.size and cv2.countNonZero(body) < .005 * body.size


def bank_fish(frame, edge):
    """Supplement missing shadows in the ponds on either side at night."""
    from maapetit.agent.coastal_vision import FishShadow

    if isinstance(frame, PondFrame):
        if not frame.night:
            return []
        frame = frame.raw
    elif not night_pond(frame):
        return []
    result = []
    for left, right in ((105, 516), (764, 1175)):
        blue, body = _night_body(frame[185:int(edge), left:right], shaded_bank=True)
        # A school appears as several separated silhouettes around one
        # target. Join them for aiming, but count only the original pixels.
        groups = cv2.dilate(body, np.ones((31, 31), np.uint8))
        _, _, stats, _ = cv2.connectedComponentsWithStats(groups)
        for x, y, w, h, _ in stats[1:]:
            if w > 178 or h > 156:
                continue
            roi = body[y:y+h, x:x+w]
            area = cv2.countNonZero(roi)
            if area < 260 or np.median(blue[y:y+h, x:x+w]) >= 13:
                continue
            bx, by, bw, bh = cv2.boundingRect(roi)
            sparse = area < .16 * bw * bh
            tones = blue[y:y+h, x:x+w]
            if sparse:
                # Ripples crossing a bank shadow also form sparse groups.
                # Keep a shaded body or a distinctly blue school, including
                # small fish in the brighter water below a waterfall.
                red = frame[185+y:185+y+h, left+x:left+x+w, 2]
                if (np.count_nonzero((red < 12) & (roi != 0)) < .10 * area
                        and np.median(tones[roi != 0]) < 28):
                    continue
            # At the sides of the search area, isolated pieces of a bank
            # shadow and the waterfall's clipped edge can look like schools.
            # Their blue excess varies much more than a shaded fish body.
            to_left, to_right = x + bx, right - left - x - bx - bw
            margin = min(to_left, to_right)
            # A small shadow near the bank can break away by a full
            # grouping width when a ripple crosses the shaded strip.
            if margin == 0 or (area < 400 and (margin <= 31 or bh > 2 * bw)):
                lo, hi = np.percentile(tones[roi != 0], (10, 90))
                outer = to_left if left < 640 else to_right
                if outer == 0 and hi < 26:
                    red = frame[185+y:185+y+h, left+x:left+x+w, 2]
                    if np.median(red[roi != 0]) >= 12:
                        continue
                inner = to_right if left < 640 else to_left
                if inner <= 31 and 185 + y + by >= 520 and area < 400 and lo < 18:
                    continue
                if hi - lo >= (9 if sparse else 16):
                    continue
            x, y = int(x + bx + left), int(y + by + 185)
            cx, cy = x + bw / 2, y + bh / 2
            if cx < 340 and cy < 224:  # task text over the upper left pond
                continue
            result.append(FishShadow(cx=cx, cy=cy, area_px=area, peak_contrast=0.,
                                     box=(x, y, bw, bh), source="river_bank",
                                     dist_to_player=float(np.hypot(cx-640, cy-420))))
    return sorted(result, key=lambda f: f.dist_to_player)


def drop_fish(frame, drop_xy, hits):
    """Confirm nearby fish in the zoomed night view. Never choose a cast here."""
    from maapetit.agent.coastal_vision import FishShadow

    if drop_xy is None or not _night_palette(_scene_hsv(frame)):
        return hits
    dx, dy = map(int, drop_xy)
    # Use the same radius as the coastal escape loop plus room for edge fish.
    radius = 185
    edge = radius + 32
    left, top = max(0, dx-edge), max(0, dy-edge)
    patch = frame[top:dy+edge, left:dx+edge]
    # The float's reflection is dark but much less blue than a fish. The
    # player's outfit, the line and the foam are brighter or more saturated.
    blue, body = _night_body(patch)
    for fish in hits:
        if (fish.cx-dx)**2 + (fish.cy-dy)**2 > radius**2:
            continue
        if fish.is_gold or not fish.source.startswith("ai_"):
            return [fish]
        x, y, w, h = fish.box
        x, y = x-left, y-top
        if cv2.countNonZero(body[max(y, 0):y+h, max(x, 0):x+w]) >= 24:
            return [fish]

    # Small fish beside a splash can disappear from the model for several
    # frames. Look for a compact silhouette surrounded by less blue water.
    _, _, stats, centers = cv2.connectedComponentsWithStats(body)
    for (x, y, w, h, area), (cx, cy) in zip(stats[1:], centers[1:]):
        if area < 60 or min(w, h) < 8 or max(w, h) > 80:
            continue
        cx, cy = float(cx+left), float(cy+top)
        if (cx-dx)**2 + (cy-dy)**2 > radius**2:
            continue
        around = blue[max(0, y-10):y+h+10, max(0, x-10):x+w+10]
        if np.median(around) >= 15:
            continue
        return [FishShadow(cx=cx, cy=cy, area_px=int(area), peak_contrast=0.,
                           box=(int(x+left), int(y+top), int(w), int(h)),
                           dist_to_player=float(np.hypot(cx-640, cy-420)), source="river_drop")]
    return []


def river_gold_lock(target, anchor, relocated, fishes, quality):
    """Keep a verified solid ring over the tracked fish through a grade flicker."""
    if not RIVER_PATROL_ACTIVE.get():
        return False
    # Use the same 55 px neighborhood as the upstream gold tracker.
    def close(x, y):
        return (x - anchor[0]) ** 2 + (y - anchor[1]) ** 2 <= 55 ** 2

    if relocated is not None:
        return relocated.is_gold and close(relocated.cx, relocated.cy)
    if quality != "all" or not close(target.x, target.y):
        return False
    return any(not h.is_gold and close(h.cx, h.cy)
               and (h.cx - target.x) ** 2 + (h.cy - target.y) ** 2 <= 55 ** 2 for h in fishes)


def _gold_rim_on_body(frame, fish):
    """Require pale gold along the dark silhouette, not just a yellow patch."""
    x, y, w, h = fish.box
    hsv = cv2.cvtColor(frame[y:y+h, x:x+w], cv2.COLOR_BGR2HSV)
    body = cv2.inRange(hsv, (64, 50, 22), (116, 245, 116))
    if cv2.countNonZero(body) < .08 * body.size:
        return False
    rim = cv2.inRange(hsv, (22, 30, 185), (52, 135, 255))
    edge = cv2.bitwise_and(rim, cv2.dilate(body, np.ones((9, 9), np.uint8)))
    return cv2.countNonZero(edge) >= max(12, .008 * body.size)


def pond_water_mask(frame):
    """Segment the green/teal/sunset four-pond water surface for fish scanning and bobber ripples."""
    # Compute HSV mask + morphological closing at half resolution (640x360) for ~3x lower
    # latency alongside DirectML GPU fish_det (~0.992 IoU vs full-res 29x29 closing).
    h, w = frame.shape[:2]
    if w >= 960 and h >= 540:
        small = cv2.resize(frame, (w // 2, h // 2), interpolation=cv2.INTER_AREA)
        hsv = cv2.cvtColor(small, cv2.COLOR_BGR2HSV)
        water = cv2.inRange(hsv, (50, 38, 25), (110, 200, 205))
        # Night high-saturation teal water and warm afternoon/sunset olive-green water
        # (H=28..49, V<=128 stays below sunlit daytime grass V>=130 and snow banks V>=155).
        water |= cv2.inRange(hsv, (75, 140, 20), (115, 255, 145))
        water |= cv2.inRange(hsv, (28, 62, 22), (49, 220, 128))
        closed = cv2.morphologyEx(water, cv2.MORPH_CLOSE, np.ones((15, 15), np.uint8))
        out = cv2.resize(closed, (w, h), interpolation=cv2.INTER_NEAREST)
    else:
        hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
        water = cv2.inRange(hsv, (50, 38, 25), (110, 200, 205))
        water |= cv2.inRange(hsv, (75, 140, 20), (115, 255, 145))
        water |= cv2.inRange(hsv, (28, 62, 22), (49, 220, 128))
        out = cv2.morphologyEx(water, cv2.MORPH_CLOSE, np.ones((29, 29), np.uint8))
    # Peak crimson/purple dusk reflections can push pond water outside HSV bounds;
    # fall back to inland_seg v7 water_mask so detect_fish_shadows never zeroes ocean_gate.
    if int(np.count_nonzero(out)) < 100000:
        res = _segment_inland_cached(frame)
        if res is not None and res.water_mask is not None and res.water_px >= 20000:
            ai_w = res.water_mask
            if ai_w.shape[:2] != (h, w):
                ai_w = cv2.resize(ai_w, (w, h), interpolation=cv2.INTER_NEAREST)
            out = cv2.bitwise_or(out, ai_w)
    return out


class PondFrame:
    """Share preprocessing within one capture. Never retain it across game frames."""

    def __init__(self, frame, *, water_mask=None):
        self.raw = frame
        self.night = night_pond(frame)
        self.water = pond_water_mask(frame) if water_mask is None else water_mask

    @cached_property
    def enhanced(self):
        return cv2.LUT(self.raw, _NIGHT_LUT)

    def weak_ripple(self, fish):
        """Check borderline idle detections on the original frame only."""
        if not self.night or fish.is_gold or fish.source != "ai_fish" or fish.peak_contrast >= 50:
            return False
        # _night_fish_color already requires a dark body near the avatar.
        if abs(fish.cx - 640) < 175:
            return False
        x, y, w, h = fish.box
        # A bright blue reflection in the outer pond can pass the broad
        # colour check. Include shaded fish when counting dark pixels here.
        body = _night_body(self.raw[y:y+h, x:x+w], shaded_bank=True)[1]
        return cv2.countNonZero(body) < max(24, .025 * body.size)

    def on_footpath(self, fish):
        # The rod's shadow trails below the boots on a printed lane. Check
        # the real stripe, since the banks can also be visible near centre.
        if (not self.night or not WHITE_LINE.get() or fish.is_gold
                or fish.cy < 500 or abs(fish.cx - 640) > 128):
            return False
        x, y = int(fish.cx / 2), int(fish.cy / 2)
        y0, y1 = max(0, y - 12), min(360, y + 13)
        x0, x1 = max(0, x - 38), min(640, x + 39)
        if y1 - y0 < 18 or x1 - x0 <= 28:
            return False
        stripe = _print_mask(_scene_hsv(self.raw)[y0:y1, x0:x1], night=self.night)
        # Keep 14 px of context on either side for the existing top-hat filter.
        widths = np.count_nonzero(stripe[:, 14:-14], axis=1)
        return np.count_nonzero(widths >= 3) >= 18


def river_fish(frame, tracker=None, *, select_targets=None, gold_lock=False, aiming=False, water_mask=None):
    from maapetit.agent.coastal_vision import (
        COASTAL_FISH_MAX_Y, CoastalAdaptiveTracker, detect_fish_shadows, get_fish_detector,
    )

    if tracker is None:
        tracker = CoastalAdaptiveTracker()
    pond = frame if isinstance(frame, PondFrame) else PondFrame(frame, water_mask=water_mask)
    raw = pond.raw
    water = pond.water if water_mask is None else water_mask
    detector = get_river_detector() or get_fish_detector()
    night = pond.night

    def scan(detector_frame=None, *, model=detector):
        hits = detect_fish_shadows(raw, ocean_mask=water, max_y=COASTAL_FISH_MAX_Y,
                                   tracker=tracker, detector=model, detector_frame=detector_frame)
        if night:
            return [h for h in hits if _night_fish_color(raw, h, aiming=aiming)]
        return [h for h in hits if not _day_weed(raw, h)]

    original = scan()
    # The river model suppresses flowers but can also lose a turning gold
    # fish. Consult the base model only while following a confirmed gold lock.
    if gold_lock and not any(h.is_gold for h in original):
        base = get_fish_detector()
        if base is not None and base is not detector:
            recovered = [h for h in scan(model=base) if h.is_gold and _gold_rim_on_body(raw, h)]
            if recovered:
                return recovered + original
    if select_targets is None or select_targets(original) or not night or detector is None:
        return original
    # Retry this same exposure once. Water, HUD and beacon checks still use
    # the unmodified capture, as do navigation and the saved screenshots.
    enhanced = scan(pond.enhanced)
    return enhanced if select_targets(enhanced) else original


def river_weak_fish(frame, water_mask, drop_xy=None, *, conf_fish=0.16):
    """Low-threshold recheck near the bobber before committing to an early retract."""
    from maapetit.agent.coastal_vision import COASTAL_FISH_MAX_Y, FishShadow, get_fish_detector

    detector = get_river_detector() or get_fish_detector()
    night = _night_palette(_scene_hsv(frame))
    hits = []
    if detector is not None:
        raw = detector.detect(
            frame,
            conf_fish=float(conf_fish),
            conf_gold=0.20,
            min_y=65,
            max_y=COASTAL_FISH_MAX_Y,
            water_mask=water_mask,
            max_water_dist_px=22.0,
        )
        shadows = [
            FishShadow(
                cx=d.cx,
                cy=d.cy,
                area_px=d.area_px,
                peak_contrast=round(d.confidence * 100.0, 1),
                box=d.box,
                dist_to_player=d.dist_to_player,
                is_gold=d.is_gold,
                source="ai_gold" if d.is_gold else "ai_fish",
            )
            for d in raw
        ]
        hits = ([h for h in shadows if _night_fish_color(frame, h, aiming=True)]
                if night else [h for h in shadows if not _day_weed(frame, h)])
    if drop_xy is not None:
        extra = drop_fish(frame, drop_xy, hits)
        if extra and extra[0].source == "river_drop":
            hits = list(hits) + list(extra)
    return hits
