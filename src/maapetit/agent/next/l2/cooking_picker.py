"""L2 for choosing what goes into one ingredient slot of the selected dish (recorded 2026-12-18).

Clicking a slot on the right of the cooking screen opens the picker: the title reads
``需放入<类>`` and the left list shows every ingredient, the ones the slot does not accept
greyed out. A stack in use carries an orange ``N −`` badge (``−`` takes one unit back out);
clicking a stack puts one unit into the active slot and opens a small bar under its card,
``− n +``, with the slot's count in a yellow bubble. Each slot shows ``placed/portions``
under its icon, and the arrow at the top right goes back to the cooking screen.

Swapping a slot, as players do it: take the game's units out with the badge ``−`` (the
badge counts every slot's use of that stack), click the wanted stack, then ``+`` up to the
batch. The same ingredient has one stack per star level and quality; the stars sit at the
stack's upper left. The real cursor stays where it last clicked and can hide that badge.

The list itself is the free-cooking list, so cells, rings and the minus badge reuse the
inventory detectors (``cooking_inventory``, ``recipe_vision.minus_centers``).
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Sequence
from dataclasses import dataclass
import unicodedata

import cv2
import numpy as np

from maapetit.agent.game_view import hud_x
from maapetit.agent.img_types import Frame
from maapetit.agent.next.l1 import NOT_SENT, REPEAT_INTERVAL, BasicOps, Command, Observation
from maapetit.agent.next.l1.ops import text_key
from maapetit.agent.recipe_inventory import INVENTORY_TABS
from maapetit.agent.recipe_vision import SWATCHES, minus_centers, stack_stars

from .cooking_inventory import (
    LIST_AREA,
    MIN_THUMB_DRAG,
    RING_RADIUS,
    TRACK_BOTTOM,
    TRACK_TOP,
    TRACK_X,
    VIEW_BOTTOM,
    VIEW_TOP,
    CookingInventoryVision,
    DetectionFailed,
    StaleBudget,
    cell_centers,
    identify,
    thumb_step,
)
from .cooking_resources import IngredientPictures

TITLE_ROI = (100, 26, 260, 40)  # 需放入<类>, top left
# A slot that takes one ingredient opens a list titled 当前菜谱需要<名> instead (realtest 2026-12-20).
TITLE_WORDS = ("需放入", "菜谱需要")
BACK_HUD = (1222, 40)  # the arrow at the top right
# Icon sizes tried, px at 1280x720. Measured on a recorded slot list (2026-12-19): a list stack
# draws its icon about 52 px across, a slot on the cooking screen about 58 (the best match of the
# real 草鱼 and 罗非鱼 slots: 57 to 59, where 56 scored 0.04 to 0.08 lower).
SLOT_ICON_SIZES = (44, 50, 54, 58)
SLOT_ICON_CROP = 36  # half the square around a slot's centre that holds its icon
SLOT_ICON_MIN = 0.55  # least shape score of a sure name
SLOT_ICON_MARGIN = 0.08  # its lead in shape over every other candidate
# Several ingredients share one picture in other colours (青鱼 and 草鱼, the 狗鱼, many flowers).
# The shape score subtracts each channel's mean, so it hardly tells them apart: at the real slot
# size 青鱼 led 草鱼 by 0.05, or 草鱼 came out first. Candidates within ``SLOT_ICON_MARGIN`` of the
# best are told apart by the mean colour inside the icon (CIELAB, OpenCV's 8-bit scale): the right
# one measured 6 to 9 from its atlas picture on recorded slots, its twin 29 to 36. The winner must
# be within ``TWIN_COLOUR_MAX`` of its own and ``TWIN_COLOUR_GAP`` nearer than every such rival.
TWIN_COLOUR_MAX = 16.0
TWIN_COLOUR_GAP = 12.0
SLOT_COUNT_BOX = (-8, 14, 52, 22)  # "placed/portions" under a slot icon, from its centre
EMPTY_SLOT_RADIUS = 25  # an empty slot is a dark disc with the category's outline and no count
EMPTY_SLOT_DARK = 0.5
BADGE_TO_CELL = (-13, 24)  # a stack's centre from its minus badge
POPUP_AREA = (520, 90, 760, 700)  # where the "− n +" bar opens, right of the list
POPUP_SPAN = 221  # from its "−" to its "+"
STEP_DELAY = 0.18
# The bar's "+" is clicked in runs (``press``), this far apart: the stable edition's pace for the
# batch "+" on the cooking screen (it has no slot list of its own).
PLUS_INTERVAL = REPEAT_INTERVAL
# The slot list pages the way the inventory scan does (``cooking_inventory.SCROLL_METHODS``): the
# scrollbar drag first. In the slot list the foreground wheel and the wheel did not move it at all,
# the drag did (realtest 2026-12-19, second run); the drag that once did nothing was sent while the
# list still slid in, which ``settled`` now waits out.
PICKER_SCROLL_ORDER = ("拖动滑块", "前台滚轮", "滚轮", "拖动列表")
# The list slides in when a slot is clicked and redraws after a tab change; a page turn sent before
# it holds still is lost. Pictures this far apart are compared, at most this many more.
SETTLE_WAIT = 0.12
SETTLE_LOOKS = 3
# A page seen before is found again by dragging the thumb back to where it stood (``seek``), this
# many thumb px higher: a thumb px moves the content about 8 px, so the stack lands a little lower
# in the view, where the walk down from there still meets it should the drag fall short.
SEEK_MARGIN = 4


@dataclass(frozen=True)
class SlotIcon:
    """``slot_icon``'s answer: the name, its shape score and ``margin``, that score less the best
    other candidate's. When other candidates came within ``SLOT_ICON_MARGIN`` in shape (pictures
    that differ only in colour), the name is the one whose colour is nearest, even when it was not
    first in shape (``margin`` is then below the rule, or negative): ``colour`` is its distance and
    ``colour_gap`` how much nearer it is than every other candidate within the margin of its shape
    score. ``sure`` then goes by colour; otherwise by the shape lead."""

    name: str | None
    score: float
    margin: float
    colour: float | None = None
    colour_gap: float | None = None
    ranking: tuple[tuple[str, float], ...] = ()  # the best few candidates by shape, for failure records

    @property
    def sure(self) -> bool:
        if self.name is None or self.score < SLOT_ICON_MIN:
            return False
        if self.colour_gap is None or self.colour is None:
            return self.margin >= SLOT_ICON_MARGIN
        return self.colour <= TWIN_COLOUR_MAX and self.colour_gap >= TWIN_COLOUR_GAP

    def record(self) -> dict[str, object]:
        """What a failure record keeps of this answer."""
        return {"seen": self.name, "score": round(self.score, 3), "margin": round(self.margin, 3),
                "colour": None if self.colour is None else round(self.colour, 1),
                "colour_gap": None if self.colour_gap is None else round(self.colour_gap, 1),
                "sure": self.sure, "ranking": [(name, round(score, 3)) for name, score in self.ranking]}


@dataclass(frozen=True)
class _Template:
    image: Frame  # BGR
    mask: Frame
    lab: Frame  # mean CIELAB colour inside the mask


@dataclass(frozen=True)
class _Placed:
    """One candidate's best shape match in a slot crop."""

    name: str
    score: float
    template: _Template | None = None
    at: tuple[int, int] = (0, 0)


@dataclass(frozen=True)
class ListCell:
    name: str | None
    rank: int  # background colour: 0 white, 1 blue, 2 purple, 3 gold
    center: tuple[int, int]  # frame coordinates
    stars: int = 0
    count: int | None = None  # units owned, the number at the lower right (read when asked)


@dataclass(frozen=True)
class PopupBar:
    minus: tuple[int, int]
    plus: tuple[int, int]
    count: int | None


def _bubble_count(
    ops: BasicOps,
    frame: Frame,
    box: tuple[int, int, int, int],
    scales: tuple[float, float] = (1.0, 1.0),
) -> int | None:
    """The number in a yellow bubble inside ``box`` (x0, y0, x1, y1)."""
    sx = max(0.4, float(scales[0]))
    sy = max(0.5, float(scales[1]))
    x0, y0, x1, y1 = box
    bx0, by0 = max(0, x0), max(0, y0)
    band = frame[by0:y1, bx0:x1]
    if band.size == 0:
        return None
    hsv = cv2.cvtColor(band, cv2.COLOR_BGR2HSV)
    yellow = ((hsv[..., 0] >= 15) & (hsv[..., 0] <= 35) & (hsv[..., 1] >= 90) & (hsv[..., 2] >= 170)).astype(np.uint8)
    count, _, stats, _ = cv2.connectedComponentsWithStats(yellow)
    min_area = round(100 * sx * sy)
    max_w = round(90 * sx)
    max_h = round(60 * sy)
    in_x, in_y = round(6 * sx), round(2 * sy)
    out_x, out_y = round(4 * sx), round(2 * sy)
    min_roi_w, min_roi_h = max(4, round(8 * sx)), max(4, round(8 * sy))
    trim_h = round(9 * sy)
    width_scale = sy / sx
    for index in sorted(range(1, count), key=lambda i: -stats[i, cv2.CC_STAT_AREA])[:2]:
        bx, by, bw, bh, area = (int(v) for v in stats[index])
        if area < min_area or bw > max_w or bh > max_h:
            continue
        for roi in (
            (bx0 + bx + in_x, by0 + by + in_y, max(min_roi_w, bw - 2 * in_x), max(min_roi_h, bh - trim_h)),
            (bx0 + bx - out_x, by0 + by - out_y, bw + 2 * out_x, bh + 2 * out_y),
        ):
            for hit in ops.read(frame, roi, zoom=2.0, width_scale=width_scale, min_score=0.3):
                digits = "".join(ch for ch in unicodedata.normalize("NFKC", hit.text) if ch.isdecimal())
                if digits and 1 <= int(digits) <= 99:
                    return int(digits)
    return None


def _mean_lab(image: Frame, mask: Frame) -> Frame:
    inside = mask > 0
    if not inside.any():
        return np.zeros(3, np.float32)
    return cv2.cvtColor(np.ascontiguousarray(image), cv2.COLOR_BGR2LAB)[inside].astype(np.float32).mean(axis=0)


def _colour_distance(crop: Frame, placed: _Placed) -> float:
    """How far the mean colour inside a candidate's icon, where it matched best, is from its own."""
    template = placed.template
    if template is None:
        return float("inf")
    x, y = placed.at
    h, w = template.mask.shape
    region = crop[y:y + h, x:x + w]
    if region.shape[:2] != (h, w):
        return float("inf")
    return float(np.linalg.norm(_mean_lab(region, template.mask) - template.lab))


GREYED_STD = 25.0  # brightness spread over a stack's icon below this: greyed out (vivid icons show 50 and up)


def _greyed(panel: Frame, center: tuple[int, int]) -> bool:
    """A stack the list greys out (the slot does not take it): its icon is washed out to nearly
    flat brightness."""
    x, y = center
    area = panel[max(0, y - 22):y + 18, max(0, x - 22):x + 22]
    if area.size == 0:
        return True
    return float(cv2.cvtColor(area, cv2.COLOR_BGR2HSV)[..., 2].std()) < GREYED_STD


def _ring_rank(panel: Frame, center: tuple[int, int]) -> int:
    """The background rank of a stack whose ring the search missed (the picked one's ring is
    bright): the swatch most pixels around its edge match, white (0) when none does."""
    x, y = center
    yy, xx = np.ogrid[-31:32, -31:32]
    ring = (xx * xx + yy * yy >= 22 * 22) & (xx * xx + yy * yy <= 30 * 30)
    area = panel[y - 31:y + 32, x - 31:x + 32]
    if area.shape[:2] != ring.shape:
        return 0
    pixels = area[ring].astype(np.int16)
    shares = [float((np.abs(pixels - np.array(color, np.int16)).max(axis=1) <= 20).mean()) for color in SWATCHES]
    best = int(np.argmax(shares))
    return best if shares[best] >= 0.15 else 0


def aim(ops: BasicOps, observation: Observation, locate: Callable[[Observation], tuple[int, int] | None], *,
        delay: float, action: str) -> tuple[Command, tuple[int, int] | None]:
    """Click where ``locate`` finds the target on ``observation``, aimed from it. When L1 refuses
    the click as stale, look again and locate the target anew on the new picture, never at the
    old point (``StaleBudget``: past its looks, ``DetectionFailed``). Returns the command and the
    point clicked; not sent, and no point, when the target is not found."""
    looks = StaleBudget(ops, action)
    while True:
        point = locate(observation)
        if point is None:
            return NOT_SENT, None
        command = ops.click(*point, post_delay=delay, basis=observation)
        if not command.stale:
            return command, point
        observation = looks.look_again()


class IngredientPicker:
    """L2 for one slot's picker. Holds only an L1 ``BasicOps`` and the ingredient pictures, which
    are shared read-only across callbacks (``cooking_resources.ingredient_pictures``)."""

    def __init__(self, ops: BasicOps, inventory: CookingInventoryVision, pictures: IngredientPictures):
        self._ops = ops
        self._inventory = inventory
        self._atlas = pictures.atlas
        self._icons = pictures.by_name
        self._scaled: dict[tuple[str, float, float], list[_Template]] = {}
        self.pages = 0  # page turns and seeks so far, for the log

    def names(self) -> tuple[str, ...]:
        """Every ingredient there is a picture of, for a slot whose candidates are not known."""
        return tuple(self._icons)

    # ── detections ──────────────────────────────────────────────────────
    def is_open(self, observation: Observation) -> bool:
        sx, sy = observation.scales
        x, y, w, h = TITLE_ROI
        roi = (round(x * sx), round(y * sy), round(w * sx), round(h * sy))
        return any(word in text_key(hit.text) for hit in self._ops.read(observation.frame, roi, min_score=0.5)
                   for word in TITLE_WORDS)

    def _templates(self, name: str, scales: tuple[float, float]) -> list[_Template]:
        sx, sy = scales
        key = (name, round(sx, 3), round(sy, 3))
        if key not in self._scaled:
            icon = self._icons[name]
            templates: list[_Template] = []
            for size in SLOT_ICON_SIZES:
                small = cv2.resize(icon, (max(8, round(size * sx)), max(8, round(size * sy))), interpolation=cv2.INTER_AREA)
                image = np.ascontiguousarray(small[..., :3])
                mask = ((small[..., 3] > 128) * 255).astype(np.uint8)
                templates.append(_Template(image, mask, _mean_lab(image, mask)))
            self._scaled[key] = templates
        return self._scaled[key]

    def slot_icon(self, observation: Observation, center: tuple[int, int], candidates: Collection[str]) -> SlotIcon:
        """Which of ``candidates`` the slot (or the list stack) at ``center`` shows, from its icon.

        A masked match of the whole icon: it also names a stack whose badge covers a corner of
        the icon, which the list reader (``identify``) leaves unnamed. Candidates that come within
        ``SLOT_ICON_MARGIN`` of the best in shape are told apart by colour (``SlotIcon``)."""
        sx, sy = observation.scales
        cx, cy = center
        rx, ry = round(SLOT_ICON_CROP * sx), round(SLOT_ICON_CROP * sy)
        crop = observation.frame[max(0, cy - ry):cy + ry, max(0, cx - rx):cx + rx]
        found: list[_Placed] = []
        for name in candidates:
            if name not in self._icons:
                continue
            best = _Placed(name, -1.0)
            for template in self._templates(name, observation.scales):
                if template.image.shape[0] > crop.shape[0] or template.image.shape[1] > crop.shape[1]:
                    continue
                result = cv2.matchTemplate(crop, template.image, cv2.TM_CCOEFF_NORMED, mask=template.mask)
                result[~np.isfinite(result)] = -1.0
                _, score, _, at = cv2.minMaxLoc(result)
                if score > best.score:
                    best = _Placed(name, float(score), template, (int(at[0]), int(at[1])))
            found.append(best)
        if not found:
            return SlotIcon(None, 0.0, 0.0)
        found.sort(key=lambda placed: placed.score, reverse=True)
        top = found[0]
        ranking = tuple((placed.name, placed.score) for placed in found[:4])
        runner_up = found[1].score if len(found) > 1 else 0.0
        contenders = [placed for placed in found if placed.score >= top.score - SLOT_ICON_MARGIN]
        if len(contenders) < 2:
            return SlotIcon(top.name, top.score, top.score - runner_up, ranking=ranking)
        colours = {placed.name: _colour_distance(crop, placed) for placed in contenders}
        winner = min(contenders, key=lambda placed: colours[placed.name])
        # Every other candidate within the margin of the winner's shape must be farther in colour.
        rivals = [placed for placed in found if placed is not winner and placed.score > winner.score - SLOT_ICON_MARGIN]
        nearest = min((colours[placed.name] if placed.name in colours else _colour_distance(crop, placed)
                       for placed in rivals), default=float("inf"))
        others = max(placed.score for placed in found if placed is not winner)
        return SlotIcon(winner.name, winner.score, winner.score - others, colours[winner.name],
                        nearest - colours[winner.name], ranking)

    def slot_counts(self, observation: Observation, center: tuple[int, int]) -> tuple[int, int] | None:
        """``placed/portions`` under a slot's icon."""
        dx, dy, w, h = SLOT_COUNT_BOX
        roi = (center[0] + dx, center[1] + dy, w, h)
        for hit in self._ops.read(observation.frame, roi, zoom=2.0, min_score=0.3):
            text = unicodedata.normalize("NFKC", hit.text).replace(" ", "")
            parts = text.split("/")
            if len(parts) == 2 and all(part.isdecimal() for part in parts):
                return int(parts[0]), int(parts[1])
        return None

    def slot_empty(self, observation: Observation, center: tuple[int, int]) -> bool:
        """The slot holds nothing: its disc is dark (only the category outline) and has no count."""
        sx, sy = observation.scales
        rx, ry = round(EMPTY_SLOT_RADIUS * sx), round(EMPTY_SLOT_RADIUS * sy)
        cx, cy = center
        disc = observation.frame[max(0, cy - ry):cy + ry, max(0, cx - rx):cx + rx]
        if disc.size == 0:
            return False
        value = cv2.cvtColor(disc, cv2.COLOR_BGR2HSV)[..., 2]
        return float((value < 80).mean()) >= EMPTY_SLOT_DARK

    def cells(self, observation: Observation, names: Collection[str],
              candidates: Collection[str] = (), *, counts: bool = False) -> list[ListCell]:
        """Stacks in view, named only when they are one of ``names`` (cheaper than a full read).

        A stack the list reading does not name (a badge over its icon when it is in use, or an
        icon the list atlas misses) is named by matching the whole icon against ``candidates``
        (the names the slot accepts) instead. Realtest 2026-12-19: a 青鱼 stack named through its
        badge in the survey was not found again once its units were taken out. A greyed-out stack
        (one the slot does not take) is never named that way: matched against a single candidate,
        a greyed 菠萝 read as 苹果 (realtest 2026-12-20).

        The stack the game shows as picked wears a bright ring the ring search misses; it is
        taken from its badge instead (realtest 2026-12-20: 苹果 in a slot that takes it alone).
        A badge over a stack the list edge cuts adds nothing: its count is cut too."""
        panel = observation.panel()
        every = cell_centers(panel)
        rings = [ring for ring in every if not ring[2]]
        for center in self._badged(panel):
            if any(abs(center[0] - x) <= 14 and abs(center[1] - y) <= 14 for _, (x, y), _ in every):
                continue  # its ring was found, whole or cut
            if center[1] - RING_RADIUS < VIEW_TOP or center[1] + RING_RADIUS > VIEW_BOTTOM:
                continue  # the list edge cuts it
            rings.append((_ring_rank(panel, center), center, None))
        found = []
        for rank, center, _ in rings:
            name = identify(panel, self._atlas, center, rank)
            point = observation.panel_point(*center)
            if name is None and candidates and not _greyed(panel, center):
                guess = self.slot_icon(observation, point, candidates)
                name = guess.name if guess.sure else None
            if name not in names:
                found.append(ListCell(None, rank, point))
                continue
            count = self._inventory.count_at(panel, center, observation.scales[0]) if counts else None
            found.append(ListCell(name, rank, point, stack_stars(panel, center), count))
        return found

    def _badged(self, panel: Frame) -> list[tuple[int, int]]:
        """The centres of the stacks in use (under a minus badge), in panel coordinates."""
        left, top, right, bottom = LIST_AREA
        return [(left + 20 + x + BADGE_TO_CELL[0], top + y + BADGE_TO_CELL[1])
                for x, y in minus_centers(panel[top:bottom, left + 20:right + 1])]

    def badges(self, observation: Observation) -> list[tuple[tuple[int, int], tuple[int, int]]]:
        """(minus button, its stack's centre) for every stack in use, in frame coordinates."""
        panel = observation.panel()
        left, top, right, bottom = LIST_AREA
        found = []
        for x, y in minus_centers(panel[top:bottom, left + 20:right + 1]):
            px, py = left + 20 + x, top + y
            found.append((observation.panel_point(px, py),
                          observation.panel_point(px + BADGE_TO_CELL[0], py + BADGE_TO_CELL[1])))
        return found

    def popup(self, observation: Observation) -> PopupBar | None:
        """The ``− n +`` bar of the stack just clicked: its "+" is a white cross on a dark disc."""
        frame = observation.frame
        if frame.size == 0:
            return None
        sx = max(0.4, float(observation.scales[0]))
        sy = max(0.5, float(observation.scales[1]))
        x0, y0, x1, y1 = POPUP_AREA
        scaled = sx != 1.0 or sy != 1.0
        if not scaled:
            area = frame[y0:y1, x0:x1]
        else:
            fx0, fx1 = round(x0 * sx), round(x1 * sx)
            fy0, fy1 = round(360 + (y0 - 360) * sy), round(360 + (y1 - 360) * sy)
            if frame[max(0, fy0):fy1, max(0, fx0):fx1].size == 0:
                return None
            # Restore POPUP_AREA to reference geometry the same way Observation.panel() does.
            area_to_frame = np.array(
                [[sx, 0.0, x0 * sx], [0.0, sy, 360.0 + (y0 - 360.0) * sy]],
                dtype=np.float32,
            )
            area = cv2.warpAffine(
                frame,
                area_to_frame,
                (x1 - x0, y1 - y0),
                flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP,
                borderMode=cv2.BORDER_REPLICATE,
            )
        if area.size == 0:
            return None
        hsv = cv2.cvtColor(area, cv2.COLOR_BGR2HSV)
        white = ((hsv[..., 1] <= 60) & (hsv[..., 2] >= 225)).astype(np.uint8)
        count, _, stats, centroids = cv2.connectedComponentsWithStats(white)
        ring_x = max(1, round(16 * sx))
        ring_y = max(1, round(16 * sy))
        pad_x = round(10 * sx)
        bubble_top = round(46 * sy)
        bubble_bottom = round(6 * sy)
        for index in range(1, count):
            bx, by, bw, bh, area_px = (int(v) for v in stats[index])
            if not (12 <= bw <= 26 and 12 <= bh <= 26 and abs(bw - bh) <= 5):
                continue
            fill = area_px / float(bw * bh)
            if not 0.3 <= fill <= 0.62:
                continue
            # A cross: its centre row and column are bright, its corners are not.
            patch = white[by:by + bh, bx:bx + bw]
            if patch[bh // 2, :].mean() < 0.7 or patch[:, bw // 2].mean() < 0.7 or patch[:3, :3].mean() > 0.3:
                continue
            if not scaled:
                px, py = x0 + int(centroids[index][0]), y0 + int(centroids[index][1])
            else:
                px, py = observation.panel_point(x0 + float(centroids[index][0]), y0 + float(centroids[index][1]))
            # The disc around it is dark.
            ring = frame[max(0, py - ring_y):py + ring_y + 1, max(0, px - ring_x):px + ring_x + 1]
            if ring.size == 0 or float(np.median(cv2.cvtColor(ring, cv2.COLOR_BGR2HSV)[..., 2])) > 160:
                continue
            minus = (px - round(POPUP_SPAN * sx), py)
            bubble = _bubble_count(
                self._ops,
                frame,
                (minus[0] - pad_x, py - bubble_top, px - pad_x, py - bubble_bottom),
                scales=(sx, sy),
            )
            return PopupBar(minus, (px, py), bubble)
        return None

    # ── commands ────────────────────────────────────────────────────────
    def diagnostic(self, reason: str, observation: Observation, details: dict[str, object]) -> None:
        self._ops.diagnostic("cooking_picker", reason, observation, dict(details))

    def click(self, observation: Observation, point: tuple[int, int], *, delay: float = STEP_DELAY) -> Command:
        """Click ``point``, decided on ``observation``. Stale: nothing was sent; look again."""
        return self._ops.click(*point, post_delay=delay, basis=observation)

    def press(self, observation: Observation, point: tuple[int, int], times: int, *,
              interval: float = PLUS_INTERVAL) -> Command:
        """Click ``point`` (the bar's "+") ``times`` times in one run, decided on ``observation``
        (``BasicOps.click_repeat``). Stale: nothing was sent; look again. Uncertain: some may have
        landed; read the slot before deciding again."""
        return self._ops.click_repeat(*point, times=times, interval=interval, basis=observation)

    def click_found(self, observation: Observation, locate: Callable[[Observation], tuple[int, int] | None], *,
                    delay: float = STEP_DELAY) -> tuple[Command, tuple[int, int] | None]:
        """Click where ``locate`` finds the target, aiming again on a new picture when stale (``aim``)."""
        return aim(self._ops, observation, locate, delay=delay, action="点选食材")

    def back(self, observation: Observation) -> Command:
        """Leave the list through its back arrow, aimed from ``observation`` (again from a new
        picture when stale)."""
        def arrow(seen: Observation) -> tuple[int, int]:
            return hud_x(BACK_HUD[0], seen.scales[0]), round(BACK_HUD[1] * seen.scales[1])

        return aim(self._ops, observation, arrow, delay=0.5, action="关闭食材列表")[0]

    def now(self) -> float:
        return self._ops.now()

    def thumb(self, observation: Observation) -> tuple[int, int] | None:
        """The list's scroll thumb as (top, bottom) in panel px, or None (the list fits)."""
        return self._inventory.thumb(observation)

    def at_top(self, observation: Observation) -> bool:
        thumb = self.thumb(observation)
        return thumb is None or thumb[0] <= TRACK_TOP

    def scroll(self, observation: Observation, *, upward: bool = False) -> Observation | None:
        """One page of the slot list (``CookingInventoryVision.scroll``), tried in
        ``PICKER_SCROLL_ORDER``."""
        following = self._inventory.scroll(observation, upward=upward, order=PICKER_SCROLL_ORDER)
        if following is not None and following is not observation:
            self.pages += 1
        return following

    def seek(self, observation: Observation, top: int, *, before: int = 0) -> Observation:
        """Drag the thumb back to a page seen before, whose thumb top was ``top``: ``SEEK_MARGIN``
        higher, and ``before`` pages higher still. Returns the list once it holds still.

        A thumb drag shorter than ``MIN_THUMB_DRAG`` may not register: a target that close below
        is left as it is (a walk down meets it), one above is passed by that much. Nothing here
        checks what the page shows: the caller looks for what it came for, and walks on or starts
        over from the top."""
        looks = StaleBudget(self._ops, "翻动食材列表")
        while True:
            thumb = self.thumb(observation)
            if thumb is None:
                return observation
            lo, hi = thumb
            target = top - SEEK_MARGIN - before * thumb_step(hi - lo + 1)
            target = max(TRACK_TOP, min(target, TRACK_BOTTOM - (hi - lo)))
            mid = (lo + hi) // 2
            if target >= lo:
                if target - lo < MIN_THUMB_DRAG:
                    return observation
                end = mid + target - lo
            elif target <= TRACK_TOP:
                if lo <= TRACK_TOP:
                    return observation
                end = TRACK_TOP - 5  # past the top, as ``scroll`` goes up: the thumb stops there
            else:
                end = mid - max(lo - target, MIN_THUMB_DRAG)
            command = self._ops.drag(observation.panel_point(TRACK_X, mid), observation.panel_point(TRACK_X, end),
                                     duration_ms=450, basis=observation)
            if command.stale:
                observation = looks.look_again()
                continue
            if command.not_sent:
                return observation
            self.pages += 1
            return self.settled(self._ops.observe())

    def _layout(self, observation: Observation) -> tuple[object, ...]:
        """Where the list stands on a picture: its scroll thumb and its rings."""
        panel = observation.panel()
        return self._inventory.thumb(observation), tuple(center for _, center, _ in cell_centers(panel))

    def settled(self, observation: Observation) -> Observation:
        """The list once it holds still: a picture on which the thumb and the rings stand where the
        picture before showed them, ``SETTLE_WAIT`` apart, at most ``SETTLE_LOOKS`` more pictures.
        Says so in the log when it had to wait (the list was still moving)."""
        layout = self._layout(observation)
        for look in range(SETTLE_LOOKS):
            self._ops.wait(SETTLE_WAIT)
            fresh = self._ops.observe()
            now = self._layout(fresh)
            if now == layout:
                if look:
                    self._ops.log(f"食材列表还在动，等了 {look} 帧，停下后再翻页。")
                return fresh
            observation, layout = fresh, now
        self._ops.log(f"食材列表等了 {SETTLE_LOOKS} 帧还在动，按最后一帧继续。")
        return observation

    def show_tab(self, tab: int) -> bool:
        """Switch the list to tab ``tab`` (``INVENTORY_TABS`` index, 0 is 全部). The list opens on
        the tab used last; an ingredient's own tab is much shorter to walk than 全部."""
        try:
            self._inventory.select_category(tab, INVENTORY_TABS[tab][0])
        except DetectionFailed:
            return False
        return True


def slot_names(recipe_slots: Sequence[Sequence[str]], index: int) -> list[str]:
    return list(dict.fromkeys(recipe_slots[index])) if 0 <= index < len(recipe_slots) else []
