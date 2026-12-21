"""自动做菜（重构版）的「探索」: the free-cooking macro on a fake screen, the 探索 step and the plan."""

import json
from dataclasses import replace
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cv2
import numpy as np

from maapetit.agent.action.recipe_hint import recipe_key
from maapetit.agent.cuisine_catalog import Recipe, Slot
from maapetit.agent.cuisine_record import mark_unlocked, read_record, record_path
from maapetit.agent.next.l1 import Command, Observation, Sent, TextHit
from maapetit.agent.game_view import panel_x
from maapetit.agent.next.l2.cooking_catalog import DishAtlas, DishGuess
from maapetit.agent.next.l2.cooking_free import (
    REWARD_DISH_CENTER,
    TOOL_TOGGLE,
    FreeCookingVision,
    ResultPage,
    TraySlot,
    remove_point,
    tool_menu,
)
from maapetit.agent.next.l2.cooking_picker import ListCell, SlotIcon
from maapetit.agent.next.l3 import (
    CookRun,
    FreeCookMacros,
    FreeCookResult,
    FreeDish,
    FreeSlot,
    FreeTimings,
    MacroFailed,
    Reserve,
    Rival,
    SlotChoice,
    Stack,
)
from maapetit.agent.next.l4.cooking_auto_cook import PlanEntry, Recipes, Settings, parse_plan, run_plan
from maapetit.agent.next.l4.cooking_free_cook import NO_PICTURES, NOT_EXPLORED, FreeCooker
from maapetit.agent.next.l4.cooking_unlock import NOT_EXPLORABLE, NOT_LISTED, UnlockData, Unlocker, slot_ranks
from maapetit.agent.task_control import TaskStopped

ROOT = Path(__file__).resolve().parents[1]
RARITY = ("normal", "blue", "purple", "gold")
SENT = Command(Sent.SENT)
TRAY_X, TRAY_TOP, TRAY_STEP = 1204, 300, 92
FAST = FreeTimings(settle=0.0, poll=0.1, double_check=0.0, start_wait=2.0, retry_after=1.0, back_confirm=0.2,
                   reward_grace=1.0,
                   result_timeout=20.0, page_gap=0.0, escape_gap=0.0, other_frames=3)


class FakeFreeKitchen:
    """Free cooking as a small state machine. A click on a stack puts one of its units into the
    tray (top to bottom), a unit's "−" takes it back out. 开始烹饪 uses the tray up and plays
    ``pages``: the cutscene wants Esc, every other page a tap on its point; then free cooking is
    back. The clock moves only when the macro waits or clicks."""

    def __init__(self, stacks, *, pages=("cutscene", "success", "first_cook", "reward"), made="菌菇鲜鱼羹", tray=()):
        self.stacks = {center: list(info) for center, info in stacks.items()}  # name, rank, stars, count, tab
        self.units = list(tray)  # stack centres, one per unit in the tray
        self.script = list(pages)
        self.pages: list[str] = []
        self.made = made
        self.tool = "oven"
        self.clock = 0.0
        self.stopped = False
        self.can_pick = True
        self.screen = "free"
        self.tab = 5
        self.clicks: list[tuple[int, int]] = []
        self.starts = 0
        self.escapes = 0
        self.refuse: str | None = None  # an ingredient the tool refuses
        self.refused: str | None = None
        self.stop_after_clicks: int | None = None
        self.logs: list[str] = []
        self.problem = ""
        # The high-quality modal after 开始烹饪, when ``hq`` is (scrim frames, fading frames): first
        # frames with the button dimmed by the scrim and no dialog yet, then the dialog, then after
        # its confirm frames where only its outline is still there.
        self.hq: tuple[int, int] | None = None
        self.hq_ignores_confirm = False
        self.modal: str | None = None  # None, "scrim", "open" or "fading"
        self.modal_frames = 0
        self.cancels = 0
        self.pages_used: list[str] = []  # use_page calls (where the list is read)
        self.taps_away = 0
        self.pictured: str | None = None  # the dish whose picture 获得物品 shows; None: none that reads
        self.dish_reads: list = []  # the names each read of that picture was asked for
        self.continues = 0  # taps through a page (``tap_continue``)

    # passthroughs
    def observe(self):
        if self.modal in ("scrim", "fading"):
            if self.modal_frames > 0:
                self.modal_frames -= 1
            elif self.modal == "scrim":
                self.modal = "open"
            else:
                self.modal = None
                self._cook()
        return Observation(np.zeros((720, 1280, 3), np.uint8))

    def wait(self, seconds):
        self.clock += seconds

    def now(self):
        return self.clock

    def log(self, text):
        self.logs.append(text)

    def diagnostic(self, reason, observation, details):
        self.problem = reason

    # detections
    def mode(self, observation):
        return None if self.pages else self.screen

    def appliance(self, observation):
        return None if self.pages else self.tool

    def _slot(self, index):
        return TRAY_X, TRAY_TOP + index * TRAY_STEP

    def _minus(self, index):
        x, y = self._slot(index)
        return x + 24, y - 24

    def tray(self, observation):
        if self.pages or self.screen not in ("free", "explore"):
            return []
        return [TraySlot(self._slot(i), RARITY[self.stacks[c][1]], self._minus(i)) for i, c in enumerate(self.units)]

    def tray_item(self, observation, center, candidates):
        name = self.stacks[self.units[(center[1] - TRAY_TOP) // TRAY_STEP]][0]
        return SlotIcon(name, 0.9, 0.3) if name in candidates else SlotIcon(None, 0.2, 0.0)

    def cells(self, observation, names, candidates, *, counts=True):
        if self.pages:
            return []
        found = []
        for center, (name, rank, stars, count, tab) in self.stacks.items():
            if self.tab not in (0, tab) or count <= 0:
                continue
            named = name if name in names else None
            found.append(ListCell(named, rank, center, stars if named else 0, count if named and counts else None))
        return found

    def badged(self, observation):
        return [center for center in self.stacks if center in self.units]

    def button(self, observation):
        if self.pages or self.modal is not None:
            return None
        return SimpleNamespace(enabled=True, kind="start", click_point=(1100, 650))

    def warning(self, observation, *, structural=False):
        if self.modal == "open" or (self.modal == "fading" and structural):
            return SimpleNamespace(confirm_point=(720, 470), cancel_point=(560, 470))
        return None

    def skip_badge(self, observation):
        return bool(self.pages) and self.pages[0] == "cutscene"

    def use_page(self, page):
        self.pages_used.append(page)

    def explore_point(self, observation):
        return EXPLORE_BUTTON if self.screen == "catalog" and not self.pages else None

    def rejection(self, observation):
        return self.refused

    def reward_dish(self, observation, names=None):
        self.dish_reads.append(None if names is None else tuple(names))
        name = self.pictured
        if not self.pages or self.pages[0] != "reward" or name is None:
            return DishGuess("黑暗料理", 0.42, 0.03)
        if names is not None and name not in names:
            return DishGuess(next(iter(names)), 0.58, 0.06)  # another dish's picture against the likely ones
        return DishGuess(name, 0.98, 0.4)

    def result(self, observation):
        if not self.pages or self.pages[0] in ("cutscene", "failed", "showcase"):
            return None  # a failed explore's page: words that change, read as nothing
        kind = self.pages[0]
        if kind == "success":
            return ResultPage("success", (970, 420), recipe_key(self.made))
        if kind == "first_cook":
            return ResultPage("first_cook", (640, 610), "第一次做出了" + recipe_key(self.made))
        return ResultPage("reward", (640, 659))

    # commands
    def toggle_mode(self, observation):
        self.screen = "free" if self.screen == "catalog" else "catalog"
        return SENT

    def show_tab(self, tab):
        self.tab = tab
        return True

    def leave_explore(self, observation):
        self.screen = "catalog"
        return SENT

    def tap_continue(self, observation):
        self.continues += 1
        if self.pages and self.pages[0] == "showcase":
            self.pages.pop(0)
        return SENT

    def tap_away(self, observation):
        self.taps_away += 1
        if self.pages and self.pages[0] == "failed":
            self.pages.pop(0)
        return SENT

    def scroll(self, observation, *, upward=False):
        return observation if upward else None

    def select_appliance(self, tool):
        self.tool = tool
        return True

    def click_found(self, observation, locate, *, delay=0.35):
        point = locate(observation)
        return (Command(Sent.NOT_SENT), None) if point is None else (self.click(observation, point, delay=delay), point)

    def click(self, observation, point, *, delay=0.35):
        self.clicks.append(point)
        self.clock += delay
        if self.stop_after_clicks is not None and len(self.clicks) >= self.stop_after_clicks:
            self.stopped = True
        page = self.result(None)
        if page is not None:
            if point == page.point:
                self.pages.pop(0)
            return SENT
        if point == EXPLORE_BUTTON and self.screen == "catalog":
            self.screen = "explore"
            return SENT
        for index in range(len(self.units)):
            if point == self._minus(index):
                self.units.pop(index)
                self.refused = None
                return SENT
        room = 4  # free cooking's tray and a 探索菜肴 page's both take four
        if point in self.stacks and self.stacks[point][3] - self.units.count(point) > 0 and len(self.units) < room:
            self.units.append(point)
        return SENT

    def escape(self):
        self.escapes += 1
        if self.pages and self.pages[0] == "cutscene":
            self.pages.pop(0)
        return SENT

    def start(self, observation, button):
        self.starts += 1
        if hasattr(button, "confirm_point"):  # 开始烹饪 inside the high-quality modal
            if self.modal == "open" and not self.hq_ignores_confirm:
                self.modal, self.modal_frames = "fading", self.hq[1] if self.hq else 0
            return SENT
        if self.refuse and any(self.stacks[c][0] == self.refuse for c in self.units):
            self.refused = self.refuse
            return SENT
        if self.hq is not None:
            self.modal, self.modal_frames = "scrim", self.hq[0]
            return SENT
        self._cook()
        return SENT

    def _cook(self):
        if "failed" not in self.script:  # a failed explore spends nothing
            for center in self.units:
                self.stacks[center][3] -= 1
        self.units = []
        self.pages = list(self.script)

    def dismiss_warning(self, observation, warning):
        self.cancels += 1
        self.modal = None

    # helpers for the tests
    def used(self):
        return [self.stacks[center][0] for center in self.clicks if center in self.stacks]


EXPLORE_BUTTON = (1143, 668)

# Stacks of the free-cooking list: centre → (name, rank, stars, count, tab).
SHIITAKE_BLUE, SHIITAKE_3, SHIITAKE_1, KING_OYSTER, SALMON, PERCH_GOLD = (
    (136, 200), (204, 200), (272, 200), (340, 200), (136, 290), (204, 290))
STACKS = {
    SHIITAKE_BLUE: ("香菇", 1, 1, 5, 6),
    SHIITAKE_3: ("香菇", 0, 3, 5, 6),
    SHIITAKE_1: ("香菇", 0, 1, 1, 6),
    KING_OYSTER: ("杏鲍菇", 0, 2, 2, 6),
    SALMON: ("鲑鱼", 0, 0, 2, 3),
    PERCH_GOLD: ("鲈鱼", 3, 0, 9, 3),
}
SOUP = FreeDish("菌菇鲜鱼羹", "pot",
                (FreeSlot("蘑菇", ("香菇", "杏鲍菇"), (0, 1)), FreeSlot("鱼类", ("鲑鱼", "鲈鱼"), (0, 1))),
                (("香菇", 6), ("杏鲍菇", 6), ("鲑鱼", 3), ("鲈鱼", 3)))


FEAST = FreeDish("梦幻海贝海鲜烩", "oven",
                 (FreeSlot("龙虾", ("鲈鱼",), (3,)), FreeSlot("蘑菇", ("香菇", "杏鲍菇"), (0, 1)),
                  FreeSlot("蘑菇", ("香菇", "杏鲍菇"), (0, 1)), FreeSlot("鱼类", ("鲑鱼",), (0, 1))),
                 (("香菇", 6), ("杏鲍菇", 6), ("鲑鱼", 3), ("鲈鱼", 3)))


class ExplorePageTest(unittest.TestCase):
    """A dish of four slots, cooked on its 探索菜肴 page (screenshots of 2026-12-20)."""

    def test_four_units_go_in_on_the_explore_page_and_the_list_is_read_lower(self):
        kitchen = FakeFreeKitchen(STACKS, made=FEAST.name)
        kitchen.screen = "catalog"
        macros = FreeCookMacros(kitchen, FAST)
        self.assertTrue(macros.open_explore())
        self.assertEqual(kitchen.screen, "explore")
        result = macros.explore(FEAST, allow_hq=True)
        self.assertEqual(result.outcome, "unlocked")
        self.assertEqual(kitchen.used(), ["鲈鱼", "香菇", "杏鲍菇", "鲑鱼"])
        self.assertEqual(kitchen.pages_used, ["explore", "free"])

    def test_a_page_none_of_the_known_ones_is_closed_and_reported(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("failed",))
        kitchen.screen = "explore"
        result = FreeCookMacros(kitchen, FAST).explore(FEAST, allow_hq=True)
        self.assertEqual((result.outcome, kitchen.taps_away), ("unclear", 1))
        self.assertIn("可能是探索失败", result.reason)
        self.assertIn("没认出结算页", kitchen.problem)
        self.assertEqual(kitchen.stacks[SALMON][3], 2)  # nothing spent

    def test_no_explore_button_opens_nothing(self):
        kitchen = FakeFreeKitchen(STACKS)
        kitchen.screen = "free"
        self.assertFalse(FreeCookMacros(kitchen, FAST).open_explore())


class FreeCookUnlockTest(unittest.TestCase):
    def unlock(self, kitchen, dish=SOUP, **kwargs):
        return FreeCookMacros(kitchen, FAST).unlock(dish, **kwargs)

    def test_cheapest_units_go_in_and_the_first_cook_page_confirms_the_unlock(self):
        kitchen = FakeFreeKitchen(STACKS, tray=[SHIITAKE_BLUE])
        result = self.unlock(kitchen)
        self.assertEqual(result.outcome, "unlocked")
        # The unit already in the tray came out first; then white before blue, one star before three.
        self.assertEqual(result.used, (Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼")))
        self.assertEqual(kitchen.used(), ["香菇", "鲑鱼"])
        self.assertEqual(kitchen.clicks[0], (TRAY_X + 24, TRAY_TOP - 24))
        self.assertEqual((kitchen.tool, kitchen.starts, kitchen.escapes), ("pot", 1, 1))
        self.assertEqual(kitchen.clicks[-3:], [(970, 420), (640, 610), (640, 659)])
        self.assertEqual((kitchen.stacks[SHIITAKE_1][3], kitchen.stacks[SALMON][3]), (0, 1))

    @staticmethod
    def surveys(kitchen):
        """Count the list reads that take counts (the survey; placing a unit reads without)."""
        reads = []
        cells = kitchen.cells

        def counted(observation, names, candidates, *, counts=True):
            reads.append(counts)
            return cells(observation, names, candidates, counts=counts)

        kitchen.cells = counted
        return reads

    def test_a_complete_record_plans_the_units_without_walking_the_list_first(self):
        kitchen = FakeFreeKitchen(STACKS)
        reads = self.surveys(kitchen)
        record = {Stack(1, 1, "香菇"): 5, Stack(0, 1, "香菇"): 1, Stack(0, 0, "鲑鱼"): 2}
        result = self.unlock(kitchen, stock=record)
        self.assertEqual(result.used, (Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼")))
        self.assertNotIn(True, reads)  # no survey: only the placing reads
        self.assertTrue(any("按库存记录" in text for text in kitchen.logs))

    def test_a_record_behind_the_bag_falls_back_to_reading_the_list(self):
        kitchen = FakeFreeKitchen(STACKS)
        reads = self.surveys(kitchen)
        record = {Stack(0, 3, "鲈鱼"): 4, Stack(0, 1, "香菇"): 1}  # no such 鲈鱼 in the bag any more
        result = self.unlock(kitchen, stock=record)
        self.assertEqual(result.outcome, "unlocked")
        self.assertEqual(result.used, (Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼")))
        self.assertIn(True, reads)
        self.assertTrue(any("库存记录可能过时了" in text for text in kitchen.logs))
        # The first try's 香菇 came out of the tray again; one of each went into the cook.
        self.assertEqual((kitchen.stacks[SHIITAKE_1][3], kitchen.stacks[SALMON][3]), (0, 1))

    def test_a_star_limit_and_the_quality_range_bound_the_choice(self):
        stacks = dict(STACKS)
        stacks[SHIITAKE_1] = ("香菇", 0, 1, 0, 6)  # used up
        kitchen = FakeFreeKitchen(stacks)
        self.assertEqual(self.unlock(kitchen, max_stars=2).used, (Stack(0, 2, "杏鲍菇"), Stack(0, 0, "鲑鱼")))
        kitchen = FakeFreeKitchen(stacks)
        self.assertEqual(self.unlock(kitchen, max_stars=1).used[0], Stack(1, 1, "香菇"))

    def test_a_set_another_dish_would_claim_is_not_used(self):
        rival = Rival("香菇鱼汤", ((frozenset({"香菇"}), (0, 1, 2, 3)), (frozenset({"鲑鱼"}), (0, 1, 2, 3))))
        dish = FreeDish(SOUP.name, SOUP.appliance, SOUP.slots, SOUP.tabs, (rival,))
        result = self.unlock(FakeFreeKitchen(STACKS), dish)
        self.assertEqual(result.used, (Stack(0, 2, "杏鲍菇"), Stack(0, 0, "鲑鱼")))
        only = {center: info for center, info in STACKS.items() if info[0] != "杏鲍菇"}
        kitchen = FakeFreeKitchen(only)
        result = self.unlock(kitchen, dish)
        self.assertEqual(result.outcome, "skipped")
        self.assertIn("香菇鱼汤", result.reason)
        self.assertEqual((kitchen.used(), kitchen.starts), ([], 0))

    def test_a_reserve_is_left_in_the_list(self):
        dish = FreeDish(SOUP.name, SOUP.appliance, SOUP.slots, SOUP.tabs, reserves=(("鲑鱼", Reserve(total=2)),))
        kitchen = FakeFreeKitchen(STACKS)
        result = self.unlock(kitchen, dish)  # two salmon, keep two: nothing to spare, and the gold perch is out of range
        self.assertEqual(result.outcome, "skipped")
        self.assertIn("已扣掉保留数量", result.reason)
        self.assertEqual((kitchen.used(), kitchen.starts), ([], 0))
        dish = FreeDish(SOUP.name, SOUP.appliance, SOUP.slots, SOUP.tabs, reserves=(("鲑鱼", Reserve(total=1)),))
        self.assertEqual(self.unlock(FakeFreeKitchen(STACKS), dish).used[1], Stack(0, 0, "鲑鱼"))

    def test_a_reserve_per_star_level_and_its_own_star_range(self):
        # Only 香菇 for the first slot: 1★ holds 6 in range (1 white, 5 blue), 3★ holds 5.
        slots = (FreeSlot("蘑菇", ("香菇",), (0, 1)), SOUP.slots[1])

        def dish(reserve):
            return FreeDish(SOUP.name, SOUP.appliance, slots, SOUP.tabs, reserves=(("香菇", reserve),))

        cases = ((Reserve((0, 5, 0, 0)), Stack(0, 1, "香菇")),  # 1★ still has one beyond its reserve
                 (Reserve((0, 6, 0, 0)), Stack(0, 3, "香菇")),  # 1★ is all kept: 3★, not past the line
                 (Reserve((0, 0, 0, 0), (3,)), Stack(0, 3, "香菇")))  # only 3★, though 1★ is cheaper
        for reserve, used in cases:
            with self.subTest(reserve=reserve):
                self.assertEqual(self.unlock(FakeFreeKitchen(STACKS), dish(reserve)).used[0], used)
        # Its own range replaces the task's star limit; without one the task's applies.
        self.assertEqual(self.unlock(FakeFreeKitchen(STACKS), dish(Reserve(stars=(3,))), max_stars=1).used[0],
                         Stack(0, 3, "香菇"))
        self.assertEqual(self.unlock(FakeFreeKitchen(STACKS), dish(Reserve((0, 0, 0, 1))), max_stars=1).used[0],
                         Stack(0, 1, "香菇"))
        result = self.unlock(FakeFreeKitchen(STACKS), dish(Reserve((0, 6, 0, 5))))
        self.assertEqual(result.outcome, "skipped")
        self.assertIn("已扣掉保留数量", result.reason)

    def test_without_ingredients_in_range_nothing_is_touched(self):
        stacks = {center: info for center, info in STACKS.items() if info[0] != "鲑鱼"}  # only a gold fish is left
        kitchen = FakeFreeKitchen(stacks)
        result = self.unlock(kitchen)
        self.assertEqual(result.outcome, "skipped")
        self.assertIn("第 2 格（鱼类）", result.reason)
        self.assertEqual((kitchen.clicks, kitchen.starts, kitchen.tool), ([], 0, "oven"))

    def test_a_reward_without_a_page_naming_the_dish_is_unclear(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))
        result = self.unlock(kitchen)
        self.assertEqual((result.outcome, kitchen.starts), ("unclear", 1))
        self.assertIn("没有看到学会", result.reason)
        kitchen = FakeFreeKitchen(STACKS, pages=())  # another helper closed every page
        self.assertEqual(self.unlock(kitchen).outcome, "unclear")

    def test_a_page_naming_another_dish_is_unclear_and_is_still_tapped_through(self):
        kitchen = FakeFreeKitchen(STACKS, made="炒鲜蔬")
        result = self.unlock(kitchen)
        self.assertEqual((result.outcome, result.made), ("unclear", "炒鲜蔬"))
        self.assertEqual((kitchen.pages, kitchen.starts), ([], 1))

    def test_an_ingredient_the_tool_refuses_is_taken_back_out(self):
        kitchen = FakeFreeKitchen(STACKS)
        kitchen.refuse = "鲑鱼"
        result = self.unlock(kitchen)
        self.assertEqual(result.outcome, "skipped")
        self.assertIn("无法放入煮锅", result.reason)
        self.assertEqual((kitchen.units, kitchen.stacks[SALMON][3]), ([], 2))

    def test_preconditions_and_a_stop(self):
        kitchen = FakeFreeKitchen(STACKS)
        kitchen.screen = "catalog"
        with self.assertRaises(MacroFailed):
            self.unlock(kitchen)
        FreeCookMacros(kitchen, FAST).enter()
        self.assertEqual(kitchen.screen, "free")
        five = FreeDish("五格菜", "pot", SOUP.slots * 2 + SOUP.slots[:1])
        self.assertEqual(self.unlock(kitchen, five).reason, "托盘最多放 4 份食材，这道菜要 5 格")
        kitchen.stop_after_clicks = 1
        with self.assertRaises(TaskStopped):
            self.unlock(kitchen)
        self.assertEqual(kitchen.starts, 0)


PURPLE_SHIITAKE = (340, 290)
PURPLE_SOUP = FreeDish("菌菇鲜鱼羹", "pot", (FreeSlot("蘑菇", ("香菇",), (2,)), FreeSlot("鱼类", ("鲑鱼",), (0,))),
                       (("香菇", 6), ("鲑鱼", 3)))


class HighQualityModalTest(unittest.TestCase):
    """The high-quality modal after 开始烹饪 when a purple unit is in the tray."""

    def kitchen(self, scrim=0, fade=0):
        stacks = dict(STACKS)
        stacks[PURPLE_SHIITAKE] = ("香菇", 2, 1, 3, 6)
        kitchen = FakeFreeKitchen(stacks)
        kitchen.hq = (scrim, fade)
        return kitchen

    def unlock(self, kitchen, allow_hq=True):
        return FreeCookMacros(kitchen, FAST).unlock(PURPLE_SOUP, allow_hq=allow_hq)

    def test_the_dialog_fading_out_after_its_confirm_is_not_cancelled(self):
        kitchen = self.kitchen(fade=3)
        result = self.unlock(kitchen)
        self.assertEqual((result.outcome, kitchen.cancels, kitchen.starts), ("unlocked", 0, 2))
        self.assertEqual(kitchen.stacks[PURPLE_SHIITAKE][3], 2)

    def test_the_scrim_before_the_dialog_does_not_count_as_a_started_cook(self):
        for scrim in (1, 2):
            with self.subTest(scrim=scrim):
                kitchen = self.kitchen(scrim=scrim, fade=1)
                result = self.unlock(kitchen)
                self.assertEqual((result.outcome, kitchen.cancels, kitchen.starts), ("unlocked", 0, 2))

    def test_out_of_range_the_dialog_is_cancelled_and_nothing_is_cooked(self):
        kitchen = self.kitchen(scrim=1)
        result = self.unlock(kitchen, allow_hq=False)
        self.assertEqual((result.outcome, kitchen.cancels, kitchen.starts), ("skipped", 1, 1))
        self.assertEqual((kitchen.stacks[PURPLE_SHIITAKE][3], kitchen.units), (3, []))

    def test_a_dialog_that_stays_after_two_confirms_is_cancelled(self):
        kitchen = self.kitchen()
        kitchen.hq_ignores_confirm = True
        result = self.unlock(kitchen)
        self.assertEqual((result.outcome, kitchen.cancels, kitchen.starts), ("skipped", 1, 3))
        self.assertEqual(kitchen.stacks[PURPLE_SHIITAKE][3], 3)


class CommandStateTest(unittest.TestCase):
    """L2 and L3 go by ``Command.state``, as the layer below does: a click not sent may be sent
    again; one sent or uncertain is sent again only once a fresh look shows it did nothing, and
    the tool strip's toggle not at all (a second toggle could close what the first opened)."""

    @staticmethod
    def kitchen_with(results):
        """A one-unit tray whose clicks report ``results`` in turn: (state, whether it took)."""
        kitchen = FakeFreeKitchen(STACKS, tray=[SHIITAKE_BLUE])
        original, results = kitchen.click, list(results)

        def click(observation, point, *, delay=0.35):
            state, took = results.pop(0) if results else (Sent.SENT, True)
            if took:
                original(observation, point, delay=delay)
            else:
                kitchen.clicks.append(point)
            return Command(state)

        kitchen.click = click
        return kitchen

    def test_the_tray_minus_is_sent_again_only_when_it_did_nothing(self):
        cases = (
            ([(Sent.NOT_SENT, False)] * 20, False, 7),  # never sent: tried once per pass, then given up
            ([(Sent.NOT_SENT, False), (Sent.SENT, True)], True, 2),
            ([(Sent.UNCERTAIN, True)], True, 1),  # it went out: the tray shows it, nothing is repeated
            ([(Sent.UNCERTAIN, False), (Sent.SENT, True)], True, 2),  # unchanged after a look: once more
            ([(Sent.SENT, False), (Sent.SENT, True)], True, 2),
        )
        for results, cleared, clicks in cases:
            with self.subTest(results=results):
                kitchen = self.kitchen_with(results)
                self.assertEqual(FreeCookMacros(kitchen, FAST).clear_tray(), cleared)
                self.assertEqual((kitchen.units == [], len(kitchen.clicks)), (cleared, clicks))

    def strip(self, results):
        """The tool strip on a small screen: a click that took toggles it or selects the tool."""
        screen = {"open": False, "selected": "oven"}
        results = list(results)
        clicks = []

        def click(x, y, **kwargs):
            state, took = results.pop(0) if results else (Sent.SENT, True)
            clicks.append((x, y))
            if took:
                if (x, y) == (panel_x(TOOL_TOGGLE[0], 1.0), 720 - TOOL_TOGGLE[1]):
                    screen["open"] = not screen["open"]
                else:
                    screen["selected"] = "pot"
            return Command(state)

        ops = Mock()
        ops.stopped = False
        ops.click.side_effect = click
        stove = Mock()
        stove.observe.return_value = Observation(np.zeros((720, 1280, 3), np.uint8))
        vision = FreeCookingVision(ops, Mock(), stove, None)
        vision.tool_menu = lambda observation: screen["selected"] if screen["open"] else None  # type: ignore[method-assign]
        vision.appliance = lambda observation: None if screen["open"] else screen["selected"]  # type: ignore[method-assign]
        return vision, clicks

    def test_the_tool_strip_resends_a_click_not_sent_and_never_repeats_an_uncertain_toggle(self):
        for results, switched, clicks in (
            ([], True, 3),  # open, pick the pot, close
            ([(Sent.NOT_SENT, False)], True, 4),  # the first toggle again
            ([(Sent.UNCERTAIN, True)], True, 3),
            ([(Sent.UNCERTAIN, False)], False, 1),  # maybe opened: wait and see, never toggle twice
        ):
            with self.subTest(results=results):
                vision, sent = self.strip(results)
                self.assertEqual(vision.select_appliance("pot", poll=0), switched)
                self.assertEqual(len(sent), clicks)


class FreeVisionTest(unittest.TestCase):
    def test_tool_strip_badge_and_tray_minus(self):
        closed = np.zeros((720, 1280, 3), np.uint8)
        opened = closed.copy()
        cv2.circle(opened, (891, 519), 14, (80, 212, 254), -1)
        self.assertEqual(tool_menu(opened), "oven")
        self.assertIsNone(tool_menu(closed))
        frame = np.zeros((720, 1280, 3), np.uint8)
        frame[415 - 36:415 - 13, 1215:1242] = (71, 130, 250)
        frame[415 - 27:415 - 22, 1221:1236] = (225, 254, 255)
        self.assertEqual(remove_point(frame, (1204, 415)), (1228, 390))
        self.assertIsNone(remove_point(frame, (1204, 322)))

    def test_pages_after_a_cook(self):
        texts: dict[tuple[int, int], list[str]] = {}
        ops = Mock()
        ops.read.side_effect = lambda frame, roi, **kwargs: [TextHit(t, 0.99) for t in texts.get(roi[:2], [])]
        stove = Mock()
        stove.button.return_value = None
        stove.vision.detect_reward.return_value = None
        stove.vision.detect_explore_button.return_value = None
        vision = FreeCookingVision(ops, Mock(), stove, None)
        observation = Observation(np.zeros((720, 1280, 3), np.uint8))
        self.assertIsNone(vision.result(observation))
        texts.update({(28, 26): ["探索成功"], (129, 156): ["菌菇鲜鱼羹"]})
        page = vision.result(observation)
        self.assertEqual((page.kind, page.point, page.names("菌菇鲜鱼羹"), page.names("鱼羹")),
                         ("success", (970, 420), True, False))
        texts.clear()
        texts[(352, 539)] = ["第一次做出了", "菌菇鲜鱼羹！"]
        page = vision.result(observation)
        self.assertEqual((page.kind, page.names("菌菇鲜鱼羹"), page.dish), ("first_cook", True, "菌菇鲜鱼羹"))
        texts[(352, 539)] = ["第一次做出炒鲜蔬了"]
        page = vision.result(observation)
        self.assertEqual((page.names("菌菇鲜鱼羹"), page.dish), (False, "炒鲜蔬"))
        stove.button.return_value = SimpleNamespace(enabled=True)
        self.assertIsNone(vision.result(observation))  # the cooking screen is back
        stove.vision.detect_reward.return_value = SimpleNamespace(click_point=(640, 659))
        self.assertEqual(vision.result(observation).kind, "reward")  # 获得物品 can sit over it
        texts[(510, 164)] = ["鲑鱼无法放入榨汁机中哦"]
        self.assertEqual(vision.rejection(observation), "鲑鱼")
        texts[(510, 164)] = ["鲑鱼无法放入背包"]
        self.assertIsNone(vision.rejection(observation))


class UnlockDataTest(unittest.TestCase):
    def test_slot_ranks_and_rivals(self):
        self.assertEqual(slot_ranks("normal", 1), (0, 1))
        self.assertEqual(slot_ranks("purple", 3), (2,))
        self.assertEqual(slot_ranks("purple", 1), ())
        data = UnlockData.load()
        recipes = Recipes.load()
        dish, why = data.dish("菌菇汤", recipes.tab, 1)
        self.assertEqual((why, dish.appliance, len(dish.slots)), ("", "pot", 2))
        self.assertIn("炒鲜蔬", {rival.name for rival in dish.rivals})  # the general vegetable dish
        # Mushrooms sit under 蔬菜类; 杏鲍菇 is not in the material table yet, so only 全部 has it.
        self.assertEqual(dict(dish.tabs), {"香菇": 6, "金针菇": 6, "平菇": 6, "杏鲍菇": 0})
        purple = next(name for name, recipe in data.recipes.items()
                      if name in recipes.slots and len(recipe.slots) <= 3
                      and any(slot.quality == "purple" for slot in recipe.slots))
        dish, why = data.dish(purple, recipes.tab, 1)
        self.assertIsNone(dish)
        self.assertIn("紫色", why)
        four = next(name for name, groups in recipes.slots.items() if len(groups) == 4 and name in data.recipes)
        dish, why = data.dish(four, recipes.tab, 3)  # four units fit the tray
        self.assertEqual((why, len(dish.slots)), ("", 4))
        self.assertIn("最多放 3 份", data.dish(four, recipes.tab, 3, slot_limit=3)[1])
        # Juicer mixed drinks never offer fish candidates or tab 3 (水生生物)
        for drink_name in ("家常什锦饮", "珍稀什锦饮", "梦幻什锦饮"):
            drink, err = data.dish(drink_name, recipes.tab, 3)
            self.assertEqual(err, "")
            assert drink is not None
            self.assertNotIn("红鲑", {c for slot in drink.slots for c in slot.candidates})
            self.assertNotIn(3, {t for _, t in drink.tabs})

    def test_the_data_come_from_the_catalog(self):
        """Tool, slot quality, labels and candidates are the catalog's; nothing reads the recipe file again."""
        from maapetit.agent.cuisine_catalog import parse_catalog

        def material(mid, name):
            return {"id": mid, "name": name, "category": "x", "quality": 0, "sellPrices": [1], "cookingTags": []}

        def recipe(name, appliance, quality="normal"):
            return {"name": name, "category": "simple", "appliance": appliance, "quality": "c", "stamina": 1,
                    "tags": [], "ingredients": [{"label": "鱼", "accepts": ["fish"], "quality": quality},
                                                {"label": "菇", "accepts": ["mushroom"], "quality": "normal"}]}

        catalog = parse_catalog({"items": [material(1, "鲑鱼"), material(2, "香菇")]},
                                [recipe("鱼汤", "pot"), recipe("烤鱼", "oven"), recipe("鱼粥", "pot", "purple")],
                                {name: [["鲑鱼"], ["香菇"]] for name in ("鱼汤", "烤鱼", "鱼粥")}, {})
        data = UnlockData.load(catalog)
        dish, why = data.dish("鱼汤", lambda name: 0, 1)
        assert dish is not None
        self.assertEqual((why, dish.appliance, [(slot.label, slot.candidates) for slot in dish.slots]),
                         ("", "pot", [("鱼", ("鲑鱼",)), ("菇", ("香菇",))]))
        self.assertEqual([rival.name for rival in dish.rivals], ["鱼粥"])  # same tool, a higher tier
        self.assertIn("紫色", data.dish("鱼粥", lambda name: 0, 1)[1])
        source = (ROOT / "src/maapetit/agent/next/l4/cooking_unlock.py").read_text(encoding="utf-8")
        self.assertNotIn("cuisine_recipes.json", source)
        self.assertNotIn("import json", source)

    def test_swapped_slot_dishes_accept_normal_melon_and_wheat_in_slot_three(self):
        """甜瓜珍色花茶与珍蔬麦饮第 2 格为紫色槽、第 3 格为普通槽，不能误要求紫色甜瓜/小麦。"""
        from maapetit.agent.next.l3.cooking_free import Stack, plan_units

        data = UnlockData.load()
        recipes = Recipes.load()

        melon_tea, err = data.dish("甜瓜珍色花茶", recipes.tab, 2)
        self.assertEqual(err, "")
        assert melon_tea is not None
        self.assertEqual([(s.label, s.ranks) for s in melon_tea.slots],
                         [("甜瓜", (0, 1, 2)), ("鲜花", (2,)), ("甜瓜", (0, 1, 2))])
        units, reason = plan_units(melon_tea, {Stack(1, 0, "甜瓜"): 2, Stack(2, 0, "黑绒百合"): 1})
        self.assertEqual(reason, "")
        self.assertEqual(units, [Stack(1, 0, "甜瓜"), Stack(2, 0, "黑绒百合"), Stack(1, 0, "甜瓜")])

        veggie_wheat, err = data.dish("珍蔬麦饮", recipes.tab, 2)
        self.assertEqual(err, "")
        assert veggie_wheat is not None
        self.assertEqual([(s.label, s.ranks) for s in veggie_wheat.slots],
                         [("小麦", (0, 1, 2)), ("蔬菜类", (2,)), ("小麦", (0, 1, 2))])
        units, reason = plan_units(veggie_wheat, {Stack(1, 0, "小麦"): 2, Stack(2, 0, "奇异番茄"): 1})
        self.assertEqual(reason, "")
        self.assertEqual(units, [Stack(1, 0, "小麦"), Stack(2, 0, "奇异番茄"), Stack(1, 0, "小麦")])


class FakeCatalog:
    def __init__(self, listed):
        self.listed = set(listed)
        self.current = ""
        self.entered = 0
        self.pending: list[bool] = []

    def enter_catalog(self):
        self.entered += 1
        return 8

    def select_dish(self, name, category, names, pending=False):
        self.pending.append(pending)
        self.current = name if name in self.listed else ""
        return bool(self.current)


class FakeStove:
    def __init__(self, catalog, statuses):
        self.catalog = catalog
        self.statuses = statuses  # name → statuses, one per look (the last one stays)
        self.cooked: list[tuple[str, int]] = []
        self.stopped = False
        self.logs: list[str] = []

    def dish_status(self):
        statuses = self.statuses.get(self.catalog.current, ["cookable"])
        return statuses.pop(0) if len(statuses) > 1 else statuses[0]

    def cook(self, *, max_portions, progress, **kwargs):
        self.cooked.append((self.catalog.current, max_portions))
        run = CookRun(rounds=1, stop_reason="portions_reached", portions=max_portions)
        progress(run)
        return run

    def log(self, text):
        self.logs.append(text)


class FakeFree:
    def __init__(self, result):
        self.result = result
        self.dishes: list[FreeDish] = []
        self.entered = 0

    def enter(self):
        self.entered += 1

    def unlock(self, dish, *, max_stars, allow_hq, stock=None):
        self.stocks = [*getattr(self, "stocks", []), stock]
        self.dishes.append(dish)
        return self.result

    def open_explore(self):
        self.opened = getattr(self, "opened", 0) + 1
        return True

    def explore(self, dish, *, max_stars, allow_hq, stock=None):
        self.stocks = [*getattr(self, "stocks", []), stock]
        self.explored = [*getattr(self, "explored", []), dish]
        self.dishes.append(dish)
        return self.result


DATA = UnlockData({name: Recipe(name, "simple", "pot", "c", 1, (), (
    Slot("蘑菇", (), "normal", ("香菇", "杏鲍菇"), None, ()), Slot("鱼类", (), "normal", ("鲑鱼",), None, ())), None)
                   for name in "甲乙"})
RECIPES = Recipes({"甲": "simple", "乙": "simple"}, {name: [["香菇", "杏鲍菇"], ["鲑鱼"]] for name in "甲乙"})
UNLOCKED = FreeCookResult("unlocked", used=(Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼")))


class UnlockerTest(unittest.TestCase):
    def unlocker(self, listed, statuses, result=UNLOCKED):
        catalog = FakeCatalog(listed)
        stove = FakeStove(catalog, statuses)
        free = FakeFree(result)
        recorded: list[str] = []
        return Unlocker(catalog, free, stove, DATA, lambda name, explored: recorded.append(name)), catalog, stove, free, recorded

    def run_one(self, unlocker, name="甲", choices=()):
        return unlocker.run(name, "simple", {"甲", "乙"}, tab=RECIPES.tab, max_quality="blue",
                            max_stars=3, choices=choices)

    def test_a_dish_the_list_does_not_show_is_not_tried(self):
        unlocker, _, _, free, recorded = self.unlocker((), {})
        self.assertEqual(self.run_one(unlocker).text, NOT_LISTED)
        self.assertEqual((free.entered, recorded), (0, []))

    def test_a_learned_dish_is_recorded_without_cooking(self):
        unlocker, _, _, free, recorded = self.unlocker({"甲"}, {"甲": ["no_ingredients"]})
        self.assertEqual(self.run_one(unlocker).status, "already")
        self.assertEqual((free.entered, recorded), (0, ["甲"]))

    def test_an_unlearned_dish_is_cooked_once_and_recorded(self):
        unlocker, _, _, free, recorded = self.unlocker({"甲"}, {"甲": ["unlearned"]})
        outcome = self.run_one(unlocker)
        self.assertEqual(outcome.status, "unlocked")
        self.assertEqual(outcome.used, UNLOCKED.used)
        self.assertIn("香菇（白色 1★）", outcome.text)
        self.assertEqual(recorded, ["甲"])
        self.assertEqual([slot.candidates for slot in free.dishes[0].slots], [("香菇", "杏鲍菇"), ("鲑鱼",)])

    def test_a_chosen_ingredient_is_the_only_candidate_of_its_slot(self):
        unlocker, _, _, free, _ = self.unlocker({"甲"}, {"甲": ["unlearned"]})
        self.run_one(unlocker, choices=(SlotChoice(0, "杏鲍菇", ("香菇", "杏鲍菇")),))
        self.assertEqual(free.dishes[0].slots[0].candidates, ("杏鲍菇",))

    def test_an_unclear_cook_is_settled_by_the_recipe_list(self):
        unclear = FreeCookResult("unclear", "回到了烹饪界面，但没有看到解锁这道菜的提示", UNLOCKED.used)
        unlocker, catalog, _, _, recorded = self.unlocker({"甲"}, {"甲": ["unlearned", "cookable"]}, unclear)
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, outcome.used), ("unlocked", UNLOCKED.used))
        self.assertEqual((recorded, catalog.entered), (["甲"], 2))
        unlocker, _, _, _, recorded = self.unlocker({"甲"}, {"甲": ["unlearned", "unlearned"]}, unclear)
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, outcome.used, recorded), ("skipped", (), []))  # a failure spends nothing
        self.assertIn("没有确认探索成功", outcome.text)

    def test_nothing_cooked_is_skipped_without_a_record(self):
        skipped = FreeCookResult("skipped", "第 2 格（鱼类）在品质和星级范围内没有可用的食材")
        unlocker, _, _, _, recorded = self.unlocker({"甲"}, {"甲": ["unlearned"]}, skipped)
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, outcome.used, recorded), ("skipped", (), []))
        self.assertIn("没有可用的食材", outcome.text)
        # _back_out fills result.used even though nothing was cooked; Unlocker must not report it as spent.
        backed_out = FreeCookResult("skipped", "托盘里有一份没看到「−」", UNLOCKED.used)
        unlocker, _, _, _, recorded = self.unlocker({"甲"}, {"甲": ["unlearned"]}, backed_out)
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, outcome.used, recorded), ("skipped", (), []))

    def test_the_plan_unlocks_first_and_cooks_the_portions_after(self):
        unlocker, catalog, stove, _, recorded = self.unlocker(
            {"甲", "乙"}, {"甲": ["unlearned"], "乙": ["unlearned", "cookable"]})
        plan = [PlanEntry("甲", 0, unlock=True), PlanEntry("乙", 3, unlock=True)]
        result = run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True), plan,
                          RECIPES, unlocker=unlocker)
        self.assertEqual((recorded, stove.cooked, result.unlocked), (["甲", "乙"], [("乙", 3)], 2))
        self.assertTrue(any(line.startswith("甲：探索成功") for line in result.lines or []))


    def test_after_unlocking_the_next_dish_starts_from_the_recipe_list(self):
        unlocker, catalog, stove, _, recorded = self.unlocker(
            {"甲", "乙"}, {"甲": ["unlearned"], "乙": ["cookable"]})
        plan = [PlanEntry("甲", 0, unlock=True), PlanEntry("乙", 2)]
        run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True), plan,
                 RECIPES, unlocker=unlocker)
        # once before the plan, once inside the unlock step, once to leave free cooking
        self.assertEqual((recorded, stove.cooked, catalog.entered), (["甲"], [("乙", 2)], 3))

    def test_a_cook_that_went_through_comes_off_the_inventory_record(self):
        """A successful 探索 spends the ingredients and gives the dish, like any cook."""
        marks: list[tuple[str, bool]] = []
        unclear = FreeCookResult("unclear", "x", UNLOCKED.used)
        for result, statuses, expected in ((UNLOCKED, ["unlearned"], UNLOCKED.used),
                                           (unclear, ["unlearned", "cookable"], UNLOCKED.used),
                                           (unclear, ["unlearned"], ()),  # not confirmed: a failure spends nothing
                                           (FreeCookResult("skipped", "y", UNLOCKED.used), ["unlearned"], ())):
            marks.clear()
            catalog = FakeCatalog({"甲"})
            unlocker = Unlocker(catalog, FakeFree(result), FakeStove(catalog, {"甲": statuses}), DATA,
                                lambda name, explored: marks.append((name, explored)))
            self.assertEqual(self.run_one(unlocker).used, expected)
            self.assertEqual(marks, [("甲", True)] if expected else [])

    def test_a_free_cooking_only_dish_is_cooked_without_the_list(self):
        data = UnlockData({"什锦": Recipe("什锦", "free", "pot", "c", 1, (), (
            Slot("蘑菇", (), "normal", ("香菇", "杏鲍菇"), None, ()), Slot("鱼类", (), "normal", ("鲑鱼",), None, ())), None),
            "盛宴": Recipe("盛宴", "miracle", "any", "c", 1, (), (), None)})
        marks: list[tuple[str, bool]] = []
        catalog = FakeCatalog(set())
        free = FakeFree(UNLOCKED)
        unlocker = Unlocker(catalog, free, FakeStove(catalog, {}), data,
                            lambda name, explored: marks.append((name, explored)),
                            collected=lambda name: False)
        run = lambda name, category: unlocker.run(name, category, set(), tab=lambda n: 0, max_quality="blue", max_stars=3)
        outcome = run("什锦", "free")
        self.assertEqual((outcome.status, catalog.entered, catalog.pending, free.entered), ("unlocked", 0, [], 1))
        self.assertEqual((marks, outcome.used), ([("什锦", True)], UNLOCKED.used))
        # No 探索成功 page: no list to confirm it by, nothing spent or recorded.
        free.result = FreeCookResult("unclear", "回到了烹饪界面，但没有看到学会这道菜的提示", UNLOCKED.used)
        marks.clear()
        outcome = run("什锦", "free")
        self.assertEqual((outcome.status, outcome.used, marks), ("skipped", (), []))
        # Collected in the handbook already, or not a dish free cooking makes: not tried.
        unlocker._collected = lambda name: True
        self.assertEqual(run("什锦", "free").status, "already")
        # No collection in the record (万象收藏 never synced): a success could not be kept, so the
        # next run would cook it again. Not tried until the collection is known.
        unlocker._collected = lambda name: None
        entered = free.entered
        self.assertEqual(run("什锦", "free").status, "skipped")
        self.assertEqual(free.entered, entered)
        self.assertEqual(run("盛宴", "miracle").text, NOT_EXPLORABLE)
        self.assertEqual(free.entered, 2)

    def test_a_stop_while_reading_the_record_reaches_the_task(self):
        catalog = FakeCatalog({"甲"})

        def stock(dish, max_stars):
            raise TaskStopped("任务已停止")

        unlocker = Unlocker(catalog, FakeFree(UNLOCKED), FakeStove(catalog, {"甲": ["unlearned"]}), DATA,
                            lambda name, explored: None, stock=stock)
        with self.assertRaises(TaskStopped):
            self.run_one(unlocker)

    def test_a_listed_dish_is_cooked_on_its_explore_page_without_rivals(self):
        slot = Slot("蘑菇", (), "normal", ("香菇", "杏鲍菇"), None, ())
        data = UnlockData({"丁": Recipe("丁", "banquet", "oven", "c", 1, (), (slot,) * 4, None)})
        catalog = FakeCatalog({"丁"})
        free = FakeFree(UNLOCKED)
        marks: list[tuple[str, bool]] = []
        unlocker = Unlocker(catalog, free, FakeStove(catalog, {"丁": ["unlearned"]}), data,
                            lambda name, explored: marks.append((name, explored)))
        outcome = unlocker.run("丁", "banquet", {"丁"}, tab=lambda name: 0, max_quality="blue", max_stars=3)
        self.assertEqual((outcome.status, free.entered, free.opened), ("unlocked", 0, 1))
        self.assertEqual((len(free.explored[0].slots), free.explored[0].rivals), (4, ()))
        # Two slots go the same way: free cooking is only for the 什锦 dishes.
        catalog = FakeCatalog({"甲"})
        free = FakeFree(UNLOCKED)
        record = {Stack(0, 1, "香菇"): 3, Stack(0, 0, "鲑鱼"): 1}
        unlocker = Unlocker(catalog, free, FakeStove(catalog, {"甲": ["unlearned"]}), DATA, lambda name, explored: None,
                            stock=lambda dish, max_stars: record)
        self.assertEqual(self.run_one(unlocker).status, "unlocked")
        self.assertEqual((free.entered, free.opened, len(free.explored[0].slots), free.explored[0].rivals), (0, 1, 2, ()))
        self.assertEqual(free.stocks, [record])  # planned from the inventory record
        self.assertEqual(marks, [("丁", True)])

    def test_a_learned_dish_in_the_record_is_not_looked_up(self):
        catalog = FakeCatalog({"甲"})
        free = FakeFree(UNLOCKED)
        unlocker = Unlocker(catalog, free, FakeStove(catalog, {"甲": ["unlearned"]}), DATA, lambda name, explored: None,
                            learned=lambda name: name == "甲")
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, catalog.entered, free.entered), ("already", 0, 0))

    def test_a_dish_the_records_rule_out_is_skipped_before_the_list(self):
        """Realtest 2026-12-20 01:44: 沁凉水果面 needs a purple 小麦 the bag did not have; the list
        walk and free cooking only found that out at the end."""
        catalog = FakeCatalog({"甲"})
        stove = FakeStove(catalog, {"甲": ["unlearned"]})
        free = FakeFree(UNLOCKED)
        unlocker = Unlocker(catalog, free, stove, DATA, lambda name, explored: None,
                            supply=lambda slot, keep, max_stars: slot.label != "鱼类")
        outcome = self.run_one(unlocker)
        self.assertEqual((outcome.status, catalog.entered, free.entered), ("skipped", 0, 0))
        self.assertIn("第 2 格（鱼类）要鲑鱼，库存记录里没有能用的", outcome.text)
        self.assertTrue(any("没有探索" in line for line in stove.logs))
        # Portions to cook after: the list still decides whether the game knows it.
        outcome = unlocker.run("甲", "simple", {"甲", "乙"}, tab=RECIPES.tab, max_quality="blue",
                               max_stars=3, then_cook=True)
        self.assertEqual((outcome.status, catalog.entered, catalog.pending, free.entered),
                         ("skipped", 1, [True], 0))
        stove.statuses["甲"] = ["cookable"]
        outcome = unlocker.run("甲", "simple", {"甲", "乙"}, tab=RECIPES.tab, max_quality="blue",
                               max_stars=3, then_cook=True)
        self.assertEqual(outcome.status, "already")
        # A record that cannot tell leaves it to free cooking, as before.
        stove.statuses["甲"] = ["unlearned"]
        unlocker = Unlocker(catalog, free, stove, DATA, lambda name, explored: None, supply=lambda slot, keep, max_stars: None)
        self.assertEqual(self.run_one(unlocker).status, "unlocked")

    def test_a_quality_beyond_the_range_is_skipped_before_the_list(self):
        data = UnlockData({"丙": Recipe("丙", "simple", "pot", "c", 1, (), (
            Slot("水果类", (), "normal", ("苹果",), None, ()),
            Slot("小麦", (), "purple", ("奇异小麦", "丰硕小麦"), None, ())), None)})
        catalog = FakeCatalog({"丙"})
        free = FakeFree(UNLOCKED)
        unlocker = Unlocker(catalog, free, FakeStove(catalog, {"丙": ["unlearned"]}), data, lambda name, explored: None)
        outcome = unlocker.run("丙", "simple", {"丙"}, tab=lambda name: 0, max_quality="blue", max_stars=3)
        self.assertEqual((outcome.status, catalog.entered, free.entered), ("skipped", 0, 0))
        self.assertIn("第 2 格要紫色食材", outcome.text)

    def test_the_reserve_reaches_the_free_cooking_dish(self):
        unlocker, _, _, free, _ = self.unlocker({"甲"}, {"甲": ["unlearned"]})
        unlocker.run("甲", "simple", {"甲", "乙"}, tab=RECIPES.tab, max_quality="blue",
                     max_stars=3, choices=(SlotChoice(1, "鲑鱼", ("鲑鱼",), reserve=Reserve(total=4)),),
                     keep={"香菇": Reserve(total=2)})
        self.assertEqual(dict(free.dishes[0].reserves), {"香菇": Reserve(total=2), "鲑鱼": Reserve(total=4)})


class UnlockInventoryTest(unittest.TestCase):
    """Ingredients spent by free-cooking unlocks come off the account's inventory record."""

    KEY = "CN:123456789"
    # 香菇 (50130): unstarred; 鲑鱼 (41270): 3 star levels; 苹果 (30161): unstarred; 小麦 (30215): unstarred.
    INITIAL = {"50130": [3], "41270": [2, 4, 1], "30161": [10], "30215": [10]}
    RECIPES = Recipes({"甲": "simple", "乙": "simple"},
                      {"甲": [["香菇", "杏鲍菇"], ["鲑鱼"]], "乙": [["香菇", "苹果"], ["小麦"]]})

    def setUp(self):
        from maapetit.agent.cuisine_record import replace_inventory

        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        replace_inventory(self.KEY, self.INITIAL, root=self.root)

    def items(self):
        return read_record(self.KEY, self.root)["inventory"]["items"]

    def make_env(self, statuses, free_result, shown=("香菇", "小麦")):
        from maapetit.agent.next.l3 import SlotShown
        from maapetit.agent.next.l4.cooking_auto_cook import Account

        catalog = FakeCatalog({"甲", "乙"})
        stove = FakeStove(catalog, statuses)
        stove.shown_slots = lambda names: [  # type: ignore[attr-defined]
            SlotShown(index, SlotIcon(name, 0.9, 0.3), 0) for index, name in enumerate(shown)]
        free = FakeFree(free_result)
        recorded: list[str] = []
        unlocker = Unlocker(catalog, free, stove, DATA, lambda name, explored: recorded.append(name))
        account = Account(SimpleNamespace(account_key=lambda: self.KEY))  # type: ignore[arg-type]
        return unlocker, catalog, stove, account, recorded

    def test_unlocked_cook_decrements_exact_ingredients_and_stars(self):
        used = (Stack(0, 0, "香菇"), Stack(0, 0, "香菇"), Stack(0, 2, "鲑鱼"))
        unlocker, catalog, stove, account, recorded = self.make_env(
            {"甲": ["unlearned"]}, FreeCookResult("unlocked", used=used))
        with patch("maapetit.agent.cuisine_record._root", lambda root=None: self.root):
            run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True),
                     [PlanEntry("甲", 0, unlock=True)], self.RECIPES, unlocker=unlocker, account=account)
        self.assertEqual(recorded, ["甲"])
        self.assertEqual(self.items(), {"50130": [1], "41270": [2, 3, 1], "30161": [10], "30215": [10]})
        self.assertTrue(any("库存记录已扣掉探索用掉的：香菇 2 个、鲑鱼 1 个。" in line for line in stove.logs))

    def test_unclear_cook_decrements_inventory_only_when_the_list_confirms_it(self):
        """A failed 探索 spends nothing: only a dish learned after all comes off the record."""
        spent = {"50130": [2], "41270": [2, 3, 1], "30161": [10], "30215": [10]}
        used = (Stack(0, 0, "香菇"), Stack(0, 2, "鲑鱼"))
        unclear = FreeCookResult("unclear", "回到了烹饪界面，但没有看到解锁这道菜的提示", used)
        for final_status, expected_recorded, items in (("cookable", ["甲"], spent), ("unlearned", [], self.INITIAL)):
            with self.subTest(final_status=final_status):
                from maapetit.agent.cuisine_record import replace_inventory

                replace_inventory(self.KEY, self.INITIAL, root=self.root)
                unlocker, catalog, stove, account, recorded = self.make_env(
                    {"甲": ["unlearned", final_status]}, unclear)
                with patch("maapetit.agent.cuisine_record._root", lambda root=None: self.root):
                    run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True),
                             [PlanEntry("甲", 0, unlock=True)], self.RECIPES, unlocker=unlocker, account=account)
                self.assertEqual(recorded, expected_recorded)
                self.assertEqual(self.items(), items)

    def test_what_failed_to_come_off_is_not_reported_as_taken_off(self):
        used = (Stack(0, 0, "香菇"), Stack(0, 2, "鲑鱼"))
        for taken, line in ((["鲑鱼"], ["库存记录已扣掉探索用掉的：鲑鱼 1 个。"]), ([], [])):
            with self.subTest(taken=taken):
                account = Mock(consume=Mock(return_value=taken))
                unlocker, catalog, stove, _, _ = self.make_env({"甲": ["unlearned"]}, FreeCookResult("unlocked", used=used))
                run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True),
                         [PlanEntry("甲", 0, unlock=True)], self.RECIPES, unlocker=unlocker, account=account)
                self.assertEqual(account.consume.call_count, 1)
                self.assertEqual([text for text in stove.logs if "已扣掉" in text], line)

    def test_already_and_skipped_do_not_decrement_inventory(self):
        used = (Stack(0, 0, "香菇"), Stack(0, 2, "鲑鱼"))
        cases = (
            ({"甲": ["no_ingredients"]}, FreeCookResult("unlocked", used=used)),
            ({"甲": ["unlearned"]}, FreeCookResult("skipped", "没能确认制作条件", used=used)),
        )
        for statuses, free_result in cases:
            with self.subTest(statuses=statuses, outcome=free_result.outcome):
                unlocker, catalog, stove, account, _ = self.make_env(statuses, free_result)
                with patch("maapetit.agent.cuisine_record._root", lambda root=None: self.root):
                    run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True),
                             [PlanEntry("甲", 0, unlock=True)], self.RECIPES, unlocker=unlocker, account=account)
                self.assertEqual(self.items(), self.INITIAL)

    def test_subsequent_dish_sees_reduced_stock_and_respects_reserve(self):
        used = (Stack(0, 0, "香菇"), Stack(0, 2, "鲑鱼"))
        unlocker, catalog, stove, account, _ = self.make_env(
            {"甲": ["unlearned"], "乙": ["cookable"]}, FreeCookResult("unlocked", used=used))
        plan = [PlanEntry("甲", 0, unlock=True), PlanEntry("乙", 5)]
        with patch("maapetit.agent.cuisine_record._root", lambda root=None: self.root):
            run_plan(catalog, stove, lambda *args: None, Settings(0, "blue", True, False, None, True),
                     plan, self.RECIPES, unlocker=unlocker, keep={"苹果": Reserve(total=5)}, account=account)
        # 香菇 started at 3, unlocking 甲 spent 1, so 乙 is capped at 2 portions to keep the 苹果 reserve safe.
        self.assertEqual(stove.cooked, [("乙", 2)])
        self.assertEqual(self.items(), {"50130": [2], "41270": [2, 3, 1], "30161": [10], "30215": [10]})


class PlanTargetTest(unittest.TestCase):
    def test_the_workbench_target_is_parsed(self):
        recipes = Recipes({"菌菇汤": "simple", "天然沙拉": "simple"})
        entries, _ = parse_plan([{"recipe": "菌菇汤", "portions": 0, "target": "unlock"},
                                 {"recipe": "天然沙拉", "portions": 2, "target": "cook"}], recipes, 5)
        self.assertEqual([(entry.recipe, entry.portions, entry.unlock) for entry in entries],
                         [("菌菇汤", 0, True), ("天然沙拉", 2, False)])
        entries, _ = parse_plan("菌菇汤*3", recipes, 5)
        self.assertFalse(entries[0].unlock)


class MarkUnlockedTest(unittest.TestCase):
    def test_keeps_a_cooked_tier_and_drops_never_cooked(self):
        with tempfile.TemporaryDirectory() as folder:
            root, key = Path(folder), "CN:123456789"
            path = record_path(key, root)
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({
                "schema_version": 1, "cooking_level": 3, "updated_at": None, "inventory": None,
                "recipes": {"甲": {"state": "unlocked", "proficiency": 0, "source": "scan", "updated_at": None},
                            "乙": {"state": "unlocked", "proficiency": 3, "source": "manual", "updated_at": None},
                            "丙": {"state": "locked", "proficiency": None, "source": "scan", "updated_at": None},
                            "戊": {"state": "locked", "proficiency": None, "source": "manual", "updated_at": None}},
            }), encoding="utf-8")
            mark_unlocked(key, ["甲", "乙", "丙", "丁"], root=root)
            recipes = read_record(key, root)["recipes"]
            self.assertEqual({name: (recipes[name]["state"], recipes[name]["proficiency"]) for name in "甲乙丙丁"},
                             {"甲": ("unlocked", None), "乙": ("unlocked", 3), "丙": ("unlocked", None),
                              "丁": ("unlocked", None)})
            self.assertEqual(recipes["戊"]["source"], "manual")
            self.assertNotIn("collected_recipes", read_record(key, root) or {})  # never synced: left alone

    def test_an_explored_dish_is_beginner_and_collected(self):
        """A first cook makes the dish 入门 and collects it in the handbook (realtest 2026-12-20)."""
        with tempfile.TemporaryDirectory() as folder:
            root, key = Path(folder), "CN:123456789"
            path = record_path(key, root)
            path.parent.mkdir(parents=True)
            path.write_text(json.dumps({
                "schema_version": 1, "cooking_level": 3, "updated_at": None, "inventory": None,
                "recipes": {"甲": {"state": "locked", "proficiency": None, "source": "scan", "updated_at": None}},
                "collected_recipes": {"items": ["乙"], "updated_at": None},
            }), encoding="utf-8")
            mark_unlocked(key, ["甲"], explored=True, root=root)
            record = read_record(key, root)
            self.assertEqual((record["recipes"]["甲"]["state"], record["recipes"]["甲"]["proficiency"]), ("unlocked", 1))
            self.assertEqual(record["collected_recipes"]["items"], ["乙", "甲"])

    def test_a_free_cooking_dish_goes_only_into_a_kept_collection(self):
        from maapetit.agent.cuisine_record import mark_collected

        with tempfile.TemporaryDirectory() as folder:
            root, key = Path(folder), "CN:123456789"
            path = record_path(key, root)
            path.parent.mkdir(parents=True)
            base = {"schema_version": 1, "cooking_level": 3, "updated_at": None, "inventory": None, "recipes": {}}
            path.write_text(json.dumps(base), encoding="utf-8")
            self.assertFalse(mark_collected(key, ["什锦"], root=root))  # never synced: one entry would mislead
            self.assertNotIn("collected_recipes", read_record(key, root) or {})
            path.write_text(json.dumps({**base, "collected_recipes": {"items": ["乙"], "updated_at": None}}), encoding="utf-8")
            self.assertTrue(mark_collected(key, ["什锦"], root=root))
            record = read_record(key, root)
            self.assertEqual((record["collected_recipes"]["items"], record["recipes"]), (["乙", "什锦"], {}))


class RewardDishTest(unittest.TestCase):
    """获得物品 after cooking a dish the game knows names nothing: its picture tells the dish."""

    @classmethod
    def setUpClass(cls):
        atlas = DishAtlas.load()
        assert atlas is not None
        cls.vision = FreeCookingVision(Mock(), Mock(), Mock(), None, atlas)
        # Only the item, cut from a 1920x1080 capture of 获得物品 brought to 1280x720: 家常什锦砂锅, the
        # picture BWIKI files under 珍稀什锦砂锅 (the two are swapped in aggregatorWikiIcons.json).
        cls.icon = cv2.imread(str(ROOT / "tests/fixtures/cooking/reward_home_assorted_pot.png"))

    def frame(self, scales=(1.0, 1.0)):
        sx, sy = scales
        icon = cv2.resize(self.icon, (round(self.icon.shape[1] * sx), round(self.icon.shape[0] * sy)),
                          interpolation=cv2.INTER_AREA)
        frame = np.full((720, 1280, 3), (40, 60, 70), np.uint8)
        x, y = REWARD_DISH_CENTER
        cx, cy = round(640 + (x - 640) * sx), round(360 + (y - 360) * sy)
        h, w = icon.shape[:2]
        frame[cy - h // 2:cy - h // 2 + h, cx - w // 2:cx - w // 2 + w] = icon
        return Observation(frame, scales)

    def test_the_picture_names_the_dish_among_every_dish_and_among_the_likely_ones(self):
        for scales in ((1.0, 1.0), (1.0, 0.9)):
            for names in (None, ("家常什锦砂锅", "珍稀什锦砂锅", "梦幻什锦砂锅")):
                with self.subTest(scales=scales, names=names):
                    guess = self.vision.reward_dish(self.frame(scales), names)
                    self.assertEqual(guess.name, "家常什锦砂锅")
                    self.assertGreater(guess.score, 0.85)
                    self.assertGreater(guess.margin, 0.13)

    def test_an_empty_page_or_no_pictures_names_nothing(self):
        empty = Observation(np.full((720, 1280, 3), (40, 60, 70), np.uint8))
        self.assertLess(self.vision.reward_dish(empty).score, 0.85)
        bare = FreeCookingVision(Mock(), Mock(), Mock(), None)
        self.assertEqual((bare.knows_dishes, bare.reward_dish(self.frame()).name), (False, None))


RIVALLED = replace(SOUP, rivals=(Rival("甲", ((frozenset({"没有的食材"}), (0, 1)),) * 2),))
LIKELY = (SOUP.name, "甲")


class FreeCookKnownTest(unittest.TestCase):
    """``cook``: a dish the game knows, told by its picture on 获得物品."""

    def cook(self, kitchen, dish=SOUP, **kwargs):
        return FreeCookMacros(kitchen, FAST).cook(dish, **kwargs)

    def test_the_proficiency_page_is_tapped_through_and_the_picture_confirms_the_dish(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "showcase", "reward"))
        kitchen.pictured = SOUP.name
        result = self.cook(kitchen, RIVALLED)
        self.assertEqual((result.outcome, result.used), ("cooked", (Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼"))))
        self.assertEqual((kitchen.escapes, kitchen.continues, kitchen.pages, kitchen.clicks[-1]), (1, 1, [], (640, 659)))
        self.assertEqual(kitchen.dish_reads, [LIKELY])  # the likely dishes settle it: one quick read

    def test_another_dish_in_the_picture_is_unclear_and_named(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))
        kitchen.pictured = "番茄汤"
        result = self.cook(kitchen, RIVALLED)
        self.assertEqual((result.outcome, result.made, result.reason), ("unclear", "番茄汤", "结算显示做出了「番茄汤」"))
        # The likely dishes on a few frames (it can still be fading in), then every dish once.
        self.assertEqual(kitchen.dish_reads, [LIKELY] * (FAST.reward_looks - 1) + [None])
        self.assertEqual(kitchen.pages, [])

    def test_a_dish_with_no_rival_is_read_among_every_dish(self):
        """Alone it has no runner-up, and the margin would say nothing."""
        for pictured, outcome in ((SOUP.name, "cooked"), ("番茄汤", "unclear")):
            with self.subTest(pictured=pictured):
                kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))
                kitchen.pictured = pictured
                self.assertEqual(self.cook(kitchen).outcome, outcome)
                self.assertEqual(kitchen.dish_reads, [None])
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))  # not reading yet: still a few frames
        self.assertEqual(self.cook(kitchen).outcome, "unclear")
        self.assertEqual(kitchen.dish_reads, [None] * FAST.reward_looks)

    def test_a_picture_that_does_not_read_is_unclear(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))
        result = self.cook(kitchen)
        self.assertEqual((result.outcome, result.made), ("unclear", ""))
        self.assertIn("没认出获得物品里是哪道菜", result.reason)

    def test_a_first_cook_page_means_the_game_learned_it_now(self):
        kitchen = FakeFreeKitchen(STACKS)
        kitchen.pictured = SOUP.name
        self.assertEqual(self.cook(kitchen).outcome, "unlocked")

    def test_exploring_never_counts_the_picture_or_taps_through_pages(self):
        kitchen = FakeFreeKitchen(STACKS, pages=("cutscene", "reward"))
        kitchen.pictured = SOUP.name
        result = FreeCookMacros(kitchen, FAST).unlock(SOUP)
        self.assertEqual((result.outcome, kitchen.dish_reads, kitchen.continues), ("unclear", [], 0))

    def test_a_short_stock_says_so(self):
        kitchen = FakeFreeKitchen({SALMON: STACKS[SALMON]})
        result = self.cook(kitchen)
        self.assertEqual((result.outcome, result.short, kitchen.starts), ("skipped", True, 0))
        rival = Rival("鲑鱼蘑菇饭", ((frozenset({"香菇", "杏鲍菇"}), (0, 1)), (frozenset({"鲑鱼", "鲈鱼"}), (0, 1))))
        claimed = self.cook(FakeFreeKitchen(STACKS), replace(SOUP, rivals=(rival,)))
        self.assertEqual((claimed.outcome, claimed.short), ("skipped", False))


class FakeFreeCook:
    knows_dishes = True

    def __init__(self, *results):
        self.results = list(results)
        self.entered = 0
        self.stocks: list = []

    def enter(self):
        self.entered += 1

    def cook(self, dish, *, max_stars, allow_hq, stock=None):
        self.stocks.append(stock)
        return self.results.pop(0)


FREE_DATA = UnlockData({name: Recipe(name, "free", tool, "c", 1, (), (
    Slot("蘑菇", (), "normal", ("香菇", "杏鲍菇"), None, ()), Slot("鱼类", (), "normal", ("鲑鱼",), None, ())), None)
    for name, tool in (("什锦", "pot"), ("珍稀什锦", "pot"), ("什锦饮", "juicer"))})
COOKED = FreeCookResult("cooked", used=(Stack(0, 1, "香菇"), Stack(0, 0, "鲑鱼")))
SHORT = FreeCookResult("skipped", "第 1 格（蘑菇）在品质和星级范围内没有可用的食材", short=True)


class FreeCookerTest(unittest.TestCase):
    """自动做菜 of a 什锦 dish: one portion a cook in free cooking."""

    def cooker(self, *results, collected=True, supply=None):
        free = FakeFreeCook(*results)
        self.logs: list[str] = []
        self.consumed: list[list] = []
        self.marks: list[tuple[str, bool]] = []

        def consume(used, log):
            self.consumed.append([(use.name, use.units) for use in used])
            return [use.name for use in used]

        cooker = FreeCooker(free, FREE_DATA, self.logs.append, collected=lambda name: collected, supply=supply,
                            stock=lambda dish, max_stars: {Stack(0, 1, "香菇"): 9}, consume=consume,
                            record=lambda name, explored: self.marks.append((name, explored)))
        return cooker, free

    def run_one(self, cooker, portions, progress=None):
        return cooker.run("什锦", portions, tab=lambda name: 0, max_quality="blue", max_stars=3, progress=progress)

    def test_each_portion_is_a_cook_and_comes_off_the_record(self):
        cooker, free = self.cooker(COOKED, COOKED, COOKED)
        done: list[int] = []
        run = self.run_one(cooker, 3, done.append)
        self.assertEqual((run.portions, run.stop_reason, done, free.entered), (3, "portions_reached", [1, 2, 3], 1))
        self.assertEqual(free.stocks, [{Stack(0, 1, "香菇"): 9}] * 3)  # the record is read again for every cook
        self.assertEqual(len(self.consumed), 3)
        self.assertIn("库存记录已扣掉这道菜用掉的：香菇 3 个、鲑鱼 3 个。", self.logs)

    def test_zero_portions_cook_until_the_stock_is_short(self):
        cooker, _ = self.cooker(COOKED, COOKED, SHORT)
        run = self.run_one(cooker, 0)
        self.assertEqual((run.portions, run.stop_reason, run.note), (2, "ingredients_exhausted", SHORT.reason))
        cooker, free = self.cooker(SHORT)
        run = self.run_one(cooker, 4)
        self.assertEqual((run.portions, run.stop_reason, run.note), (0, "", f"食材不足：{SHORT.reason}"))

    def test_a_dish_not_explored_or_short_in_the_record_is_not_tried(self):
        cooker, free = self.cooker(COOKED, collected=False)
        self.assertEqual((self.run_one(cooker, 2).note, free.entered), (NOT_EXPLORED, 0))
        cooker, free = self.cooker(COOKED, supply=lambda slot, keep, max_stars: False)
        run = self.run_one(cooker, 2)
        self.assertEqual((run.stop_reason, free.entered), ("", 0))
        self.assertIn("库存记录里没有能用的", run.note)

    def test_without_the_dish_pictures_nothing_is_cooked(self):
        cooker, free = self.cooker(COOKED)
        free.knows_dishes = False
        run = self.run_one(cooker, 2)
        self.assertEqual((run.portions, run.stop_reason, run.note), (0, "missing_templates", NO_PICTURES))
        self.assertEqual((free.entered, len(free.results), self.consumed), (0, 1, []))
        self.assertFalse(FreeCookMacros(Mock(knows_dishes=False)).knows_dishes)

    def test_without_a_collection_the_screen_decides(self):
        cooker, free = self.cooker(FreeCookResult("unlocked", used=COOKED.used), collected=None)
        run = self.run_one(cooker, 1)
        self.assertEqual((run.portions, run.stop_reason, self.marks), (1, "portions_reached", [("什锦", True)]))
        self.assertTrue(any("以结算画面为准" in line for line in self.logs))

    def test_another_dish_or_an_unseen_one_stops_and_is_not_taken_off(self):
        cooker, _ = self.cooker(COOKED, FreeCookResult("unclear", "结算显示做出了「番茄汤」", COOKED.used, "番茄汤"))
        run = self.run_one(cooker, 3)
        self.assertEqual((run.portions, run.stop_reason, len(self.consumed)), (1, "cook_other_dish", 1))
        cooker, _ = self.cooker(FreeCookResult("unclear", "回到了烹饪界面，但没认出获得物品里是哪道菜", COOKED.used))
        self.assertEqual(self.run_one(cooker, 3).stop_reason, "cook_unverified")
        self.assertEqual(self.consumed, [])
        cooker, _ = self.cooker(COOKED, FreeCookResult("skipped", "游戏提示「鲑鱼」无法放入煮锅"))
        self.assertEqual(self.run_one(cooker, 3).stop_reason, "free_cook_skipped")

    def test_a_stop_while_reading_or_writing_the_record_reaches_the_task(self):
        def stopped(*args):
            raise TaskStopped("任务已停止")

        cooker, _ = self.cooker(COOKED)
        cooker._stock = stopped
        with self.assertRaises(TaskStopped):
            self.run_one(cooker, 1)
        cooker, _ = self.cooker(FreeCookResult("unlocked", used=COOKED.used))
        cooker._record = stopped
        with self.assertRaises(TaskStopped):
            self.run_one(cooker, 1)

    def test_the_plan_cooks_it_in_free_cooking_between_listed_dishes(self):
        catalog = FakeCatalog({"甲"})
        stove = FakeStove(catalog, {})
        recipes = Recipes({"甲": "simple", "什锦": "free"}, {"甲": [["香菇"]], "什锦": [["香菇", "杏鲍菇"], ["鲑鱼"]]})
        settings = Settings(0, "blue", True, False, None, True)
        cooker, free = self.cooker(COOKED, COOKED)
        shown: list[str] = []
        result = run_plan(catalog, stove, lambda text, *args: shown.append(text), settings,
                          [PlanEntry("什锦", 2), PlanEntry("甲", 1)], recipes, free_cooker=cooker)
        self.assertEqual((stove.cooked, result.rounds, result.endings), ([("甲", 1)], 3, ["portions_reached"] * 2))
        self.assertEqual(result.lines[0], "什锦：2 份（自由烹饪），已做够份数")
        self.assertEqual(catalog.entered, 2)  # back to the list after free cooking
        self.assertIn("自动做菜 · 什锦（1/2）\n已做 2/2 份", shown)
        self.assertFalse(any("认不出" in line for line in stove.logs))
        # A chosen ingredient this build cannot name is said, as for a listed dish.
        catalog = FakeCatalog({"甲"})
        stove = FakeStove(catalog, {})
        cooker, _ = self.cooker(COOKED)
        run_plan(catalog, stove, lambda *args: None, settings, [PlanEntry("什锦", 1, unknown=(0, 1))], recipes,
                 free_cooker=cooker)
        self.assertIn("「什锦」第 1、2 格选的食材暂时认不出，改为自动选最便宜的。", stove.logs)
        # A cook whose dish was not seen ends the plan: nothing is cooked on its own after it.
        catalog = FakeCatalog({"甲"})
        stove = FakeStove(catalog, {})
        cooker, _ = self.cooker(FreeCookResult("unclear", "回到了烹饪界面，但没认出获得物品里是哪道菜", COOKED.used))
        result = run_plan(catalog, stove, lambda *args: None, settings,
                          [PlanEntry("什锦", 2), PlanEntry("甲", 1)], recipes, free_cooker=cooker)
        self.assertEqual((stove.cooked, result.stop_reason), ([], "cook_unverified"))
        # Not explored: said and skipped, the next dish goes on.
        catalog = FakeCatalog({"甲"})
        stove = FakeStove(catalog, {})
        cooker, _ = self.cooker(collected=False)
        result = run_plan(catalog, stove, lambda *args: None, settings,
                          [PlanEntry("什锦", 2), PlanEntry("甲", 1)], recipes, free_cooker=cooker)
        self.assertEqual((stove.cooked, result.lines[0]), ([("甲", 1)], f"什锦：{NOT_EXPLORED}，跳过"))


if __name__ == "__main__":
    unittest.main()
