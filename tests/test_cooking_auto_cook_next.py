"""自动做菜（重构版）: replay against the stable loop, the upstream fixes, plans and task wiring."""

import contextlib
import dataclasses
import inspect
import io
import json
import re
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import cv2
import numpy as np

import tests.test_cooking_vision as stable
from maapetit.agent.action.cooking import AutoCookResult
from maapetit.agent.cooking_vision import SLOT_SWATCH_NORMAL_BGR
from maapetit.agent.next.l1.runtime_adapter import RuntimeOps
from maapetit.agent.next.l2 import CookingStoveVision
from maapetit.agent.next.l2.cooking_stove import BACKPACK_TOAST_ROI, QUANTITY_MINUS_HUD_X, QUANTITY_PLUS_HUD_X
from maapetit.agent.next.l1 import NOT_SENT, STALE, Command, Observation, Sent, TextHit
from maapetit.agent.next.l2.cooking_picker import SlotIcon
from maapetit.agent.next.l3 import CookRun, Reserve, SlotChoice, SlotMacros, SlotPlan, StoveMacros, StoveTimings
from maapetit.agent.next.l4.cooking_auto_cook import (
    PlanEntry,
    Recipes,
    Settings,
    PlanResult,
    auto_cook_task,
    log_reserve,
    parse_plan,
    parse_reserve,
    run_plan,
    settings_from,
)
from maapetit.agent.task_control import TaskStopped

ROOT = Path(__file__).resolve().parents[1]
SENT = Command(Sent.SENT)
NORMAL = tuple(int(c) for c in SLOT_SWATCH_NORMAL_BGR)


def refactored_loop(runtime, vision, *, max_rounds=0, max_quality="blue", auto_max_batch=True,
                    miracle_feast_screenshot_dir=None, miracle_feast_screenshot_mask_uid=True,
                    settle_sec=0.35, double_check_sec=0.14, poll_sec=0.10, start_wait_sec=3.0,
                    post_click_timeout_sec=4.5, retry_after_sec=1.8, disabled_confirm_sec=0.80,
                    hq_confirm_retry_sec=0.50, round_clear_timeout_sec=22.0, quantity_click_delay_sec=0.12,
                    stop_when_daily_full=False, max_portions=0):
    """``run_auto_cook_loop``'s signature over the refactored layers, for replaying its tests."""
    timings = StoveTimings(settle=settle_sec, double_check=double_check_sec, poll=poll_sec,
                           start_wait=start_wait_sec, post_click=post_click_timeout_sec,
                           retry_after=retry_after_sec, disabled_confirm=disabled_confirm_sec,
                           hq_confirm_retry=hq_confirm_retry_sec, round_clear=round_clear_timeout_sec,
                           quantity_delay=quantity_click_delay_sec)
    stove = CookingStoveVision(RuntimeOps(runtime), vision)
    run = StoveMacros(stove, timings).cook(
        max_rounds=max_rounds, max_portions=max_portions, max_quality=max_quality, auto_max=auto_max_batch,
        stop_when_daily_full=stop_when_daily_full, screenshots=miracle_feast_screenshot_dir,
        mask_uid=miracle_feast_screenshot_mask_uid)
    succeeded = run.stop_reason not in ("missing_templates", "cooking_ui_not_found")
    return AutoCookResult(succeeded, run.rounds, run.stop_reason, run.hq_cancels, run.esc_presses,
                          run.hq_confirms, run.quantity_clicks)


# Stable tests whose expectations the refactor changes on purpose. Since #910 the stable loop
# also counts a round when the menu is back, 获得物品 or not, and stops on the backpack toast
# without counting it, so its tests of that (test_unlimited_cooking_continues_after_consecutive_
# missing_rewards, test_limited_cooking_counts_menu_returns_without_reward_banner,
# test_missing_reward_keeps_quality_and_backpack_guards) now pass here too. #912's custom round
# count is an option of the stable task only; its test reads the task file, not the loop.
MISSED_SKIP = {"test_auto_cook_dismisses_reward_after_8s_when_stage1_skip_misses"}  # #687: one Esc
# With a cursor to move (foreground input), the cursor is parked off + after each adjustment as in
# the stable loop, but that move is aimed from a picture taken after the adjustment (L1 refuses an
# input aimed from an older one): one more capture per adjustment, so the scenario's frame list no
# longer lines up. ``ParkAfterAdjustingTest`` replays it with those pictures and the same checks.
PARK_LOOKS = {"test_auto_cook_loop_maximizes_batch_by_dragging_slider_knob"}


class StableReplayTest(unittest.TestCase):
    """Every stable auto-cook scenario, run on the refactored loop with the same frames."""

    def test_stable_scenarios_behave_the_same(self):
        loader = unittest.TestLoader()
        suite = unittest.TestSuite()
        for case in (stable.TestCookingVision, stable.TestAutoCookStallAnd16x10):
            for name in loader.getTestCaseNames(case):
                if "run_auto_cook_loop(" in inspect.getsource(getattr(case, name)):
                    suite.addTest(case(name))
        self.assertGreater(suite.countTestCases(), 25)
        with patch.object(stable, "run_auto_cook_loop", refactored_loop):
            result = unittest.TextTestRunner(stream=io.StringIO(), verbosity=0).run(suite)
        failed = set()
        for test, _ in result.failures + result.errors:
            case = getattr(test, "test_case", test)
            failed.add(case._testMethodName)
        self.assertEqual(failed, MISSED_SKIP | PARK_LOOKS)


class ParkAfterAdjustingTest(unittest.TestCase):
    """The stable drag scenario, with the one extra picture after each adjustment that the park
    move is aimed from: the same drags, clicks, parking moves and rounds."""

    def test_the_cursor_is_parked_after_each_adjustment_from_a_fresh_picture(self):
        from tests.test_cooking_vision import (SLOT_SWATCH_PURPLE_BGR, _draw_hq_modal, _draw_quantity_bar,
                                               _FakeAutoCookRuntime)

        screens = stable.TestCookingVision("test_templates_loaded_and_ready")
        stable.TestCookingVision.setUpClass()
        vision = stable.TestCookingVision.vision

        class SwipeRuntime(_FakeAutoCookRuntime):
            def __init__(self, frames):
                super().__init__(frames)
                self.swipes, self.moves = [], []

            def swipe(self, x1, y1, x2, y2, **kwargs):
                self.swipes.append((int(x1), int(y1), int(x2), int(y2)))
                return True

            def move(self, x, y):
                self.moves.append((int(x), int(y)))
                return True

        purple = tuple(int(c) for c in SLOT_SWATCH_PURPLE_BGR)
        qty1 = screens._make_main_screen([purple, purple], button_variant="hq")
        plus = _draw_quantity_bar(qty1, plus_enabled=True, knob_offset=187, draw_floating_bubble=True)
        qty4 = screens._make_main_screen([purple, purple], button_variant="hq")
        _draw_quantity_bar(qty4, plus_enabled=True, knob_offset=65, draw_fill_bar=True, draw_floating_bubble=True)
        full = screens._make_main_screen([purple, purple], button_variant="hq")
        _draw_quantity_bar(full, plus_enabled=False, knob_offset=37, draw_fill_bar=True)
        modal = np.zeros((720, 1280, 3), dtype=np.uint8)
        _draw_hq_modal(modal, screens.hq_title_bgr, screens.hq_cancel_bgr)
        cooked = [modal, screens._make_skip_screen(), screens._make_reward_screen()]
        empty = screens._make_main_screen([], enabled=False, button_variant="insufficient")
        rt = SwipeRuntime([qty1,
                           qty1, full, full, full, *cooked, qty1,  # drag; the park picture, then two clear
                           qty1, qty4, qty4, full, full, full, *cooked, empty, empty])  # drag, +, each parked
        result = refactored_loop(rt, vision, max_rounds=5, max_quality="purple", auto_max_batch=True,
                                 settle_sec=0.0, double_check_sec=0.0, poll_sec=0.0, hq_confirm_retry_sec=0.0,
                                 quantity_click_delay_sec=0.0)
        self.assertEqual((result.succeeded, result.rounds, result.hq_confirms, result.quantity_clicks), (True, 2, 2, 3))
        self.assertEqual(len(rt.swipes), 2)
        self.assertGreater(rt.clicks[0][0], 1050)  # round 1 starts without a + click
        self.assertEqual(len(rt.moves), 3)  # parked after each drag and after the + click
        self.assertTrue(all(x < plus[0] - 60 and y == plus[1] for x, y in rt.moves))


class UpstreamFixesTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.screens = stable.TestCookingVision("test_templates_loaded_and_ready")
        stable.TestCookingVision.setUpClass()
        cls.vision = stable.TestCookingVision.vision

    def menu(self, slots=(NORMAL, NORMAL), **kwargs):
        return self.screens._make_main_screen(list(slots), **kwargs)

    def test_missed_skip_badge_gets_one_escape_then_the_usual_flow(self):
        """#687: an unrecognised cutscene no longer waits for the round to time out."""
        cutscene = np.full((720, 1280, 3), (85, 110, 130), dtype=np.uint8)
        rt = stable._FakeAutoCookRuntime([self.menu()] * 3 + [cutscene] * 12 + [self.menu()])
        clock = iter(float(i) for i in range(1000))
        with patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: next(clock)):
            result = refactored_loop(rt, self.vision, max_rounds=1, auto_max_batch=False,
                                     settle_sec=0, double_check_sec=0, poll_sec=0)
        self.assertEqual((result.rounds, result.stop_reason), (1, "max_rounds_reached"))
        self.assertEqual(rt.keys, [27])
        self.assertTrue(any("未识别到跳过按钮" in text for text in rt.logs))

    def test_daily_full_stops_before_the_next_click(self):
        """#352: 今日熟练度已满 above 开始烹饪 ends the dish when asked to."""
        menu = self.menu()
        batch = [menu] * 3 + [self.screens._make_skip_screen()]
        rt = stable._FakeAutoCookRuntime(batch + [menu] * 6)

        def ocr(*, roi, frame):
            # The game shows the line once a cook has used up the day's proficiency.
            if tuple(roi) == BACKPACK_TOAST_ROI or not rt.clicks:
                return []
            return [SimpleNamespace(text="今日熟练度已满")]

        rt.ocr = ocr
        result = refactored_loop(rt, self.vision, max_rounds=0, auto_max_batch=False, stop_when_daily_full=True)
        self.assertEqual((result.rounds, result.stop_reason), (1, "daily_proficiency_full"))
        self.assertEqual(len(rt.clicks), 1)


    def test_no_blind_escape_once_the_round_was_seen(self):
        """The fallback Esc is for a skip badge never seen. Past the cutscene (skip, showcase taps,
        then nothing recognised while the menu is slow to come back) it would only restart the taps."""
        blank = np.full((720, 1280, 3), (85, 110, 130), dtype=np.uint8)
        frames = [self.menu()] * 3 + [self.screens._make_skip_screen()] + [blank] * 12 + [self.menu()]
        rt = stable._FakeAutoCookRuntime(frames)
        clock = iter(float(i) for i in range(1000))
        with patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: next(clock)):
            result = refactored_loop(rt, self.vision, max_rounds=1, auto_max_batch=False,
                                     settle_sec=0, double_check_sec=0, poll_sec=0)
        self.assertEqual(rt.keys, [27])  # the recognised skip only
        self.assertFalse(any("未识别到跳过按钮" in text for text in rt.logs))
        self.assertEqual((result.rounds, result.stop_reason), (1, "max_rounds_reached"))


class BarStove:
    """The cooking screen around the batch bar: slots always pass, ``set_quantity`` ends at ``count``."""

    ready = True
    stopped = False

    def __init__(self, count):
        self.count = count
        self.logs = []

    def observe(self):
        return Observation(np.zeros((720, 1280, 3), np.uint8))

    def warning(self, observation, *, structural=False):
        return None

    def button(self, observation):
        return SimpleNamespace(enabled=True, dimmed=False, kind="start", click_point=(1100, 650))

    def slots(self, observation, tier):
        return SimpleNamespace(slots=[SimpleNamespace(center=(1204, 322), rarity="normal")], blocked_reason="",
                               allowed=True)

    def set_quantity(self, observation, button, target, **kwargs):
        from maapetit.agent.next.l2.cooking_stove import Quantity
        return Quantity(observation, button, 3, None, self.count, "read")

    def quantity(self, observation, button):
        return self.count

    def batch(self, observation, button):
        from maapetit.agent.next.l2 import Batch
        return Batch("read", self.count)

    def wait(self, seconds):
        pass

    def log(self, text):
        self.logs.append(text)


class QuantityGuardTest(unittest.TestCase):
    """A batch is never cooked above what was asked for, even when − presses do not land."""

    class Ops:
        stopped = False
        can_move = False

        def __init__(self):
            self.clicks = []
            self.runs = []  # (point, times, interval) of each click_repeat
            self.logs = []

        def log(self, text):
            self.logs.append(text)

        def observe(self):
            return Observation(np.zeros((720, 1280, 3), np.uint8))

        def click(self, x, y, *, post_delay=0.45, basis=None):
            self.clicks.append((x, y))
            return SENT

        def click_repeat(self, x, y, *, times, interval=0.12, basis=None):
            self.runs.append(((x, y), times, interval))
            self.clicks += [(x, y)] * times
            return SENT

        def wait(self, seconds):
            pass

    def stove(self, counts):
        ops = self.Ops()
        vision = Mock()
        vision.detect_high_quality_warning.return_value = None
        vision.detect_cook_button.return_value = SimpleNamespace(enabled=True, click_point=(1100, 650))
        stove = CookingStoveVision(ops, vision)
        stove.quantity = Mock(side_effect=counts)
        return stove, ops

    def test_a_minus_that_did_not_land_is_pressed_again(self):
        stove, ops = self.stove([5, 5, 2])
        button = SimpleNamespace(enabled=True, click_point=(1100, 650))
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), button, 2)
        self.assertEqual(quantity.count, 2)
        # Read after every run: the first run of − did not land (still 5), the second did (2).
        minus = (QUANTITY_MINUS_HUD_X, 650)
        self.assertEqual(ops.runs, [(minus, 3, 0.12), (minus, 3, 0.12)])
        self.assertEqual(quantity.actions, 6)
        self.assertEqual(ops.logs, ["数量条连点后显示 5 份，目标 2 份，补点第 2 轮。"])

    def test_a_plus_that_no_longer_moves_the_bar_ends_at_the_most_allowed(self):
        stove, ops = self.stove([1, 3, 3])
        button = SimpleNamespace(enabled=True, click_point=(1100, 650))
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), button, 5)
        self.assertEqual(quantity.count, 3)
        plus = (QUANTITY_PLUS_HUD_X, 650)
        self.assertEqual(ops.runs, [(plus, 4, 0.12), (plus, 2, 0.12)])  # 1 → 3, then 3 stays 3

    def test_the_difference_goes_in_one_run_read_once_after_it(self):
        stove, ops = self.stove([5, 2])
        button = SimpleNamespace(enabled=True, click_point=(1100, 650))
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), button, 2)
        self.assertEqual((quantity.count, quantity.state, ops.runs), (2, "read", [((QUANTITY_MINUS_HUD_X, 650), 3, 0.12)]))
        self.assertEqual(stove.quantity.call_count, 2)  # before the run and once after it

    def test_runs_stop_after_three_passes_and_never_pass_twelve_clicks(self):
        from maapetit.agent.next.l2.cooking_stove import QUANTITY_MAX_CLICKS, QUANTITY_PASSES
        stove, ops = self.stove([5] * 10)  # − never lands
        button = SimpleNamespace(enabled=True, click_point=(1100, 650))
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), button, 1)
        self.assertEqual((quantity.count, len(ops.runs)), (5, QUANTITY_PASSES))
        self.assertLessEqual(len(ops.clicks), QUANTITY_MAX_CLICKS)
        stove, ops = self.stove([None] * 10)  # never reads: walk down 5, then up 4
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), button, 5)
        self.assertEqual([times for _, times, _ in ops.runs], [5, 4])
        self.assertEqual((quantity.count, quantity.state), (None, "unread"))

    def test_a_stale_run_is_aimed_again_from_a_new_picture(self):
        stove, ops = self.stove([5, 5, 2])
        answers = [STALE, SENT]
        bases = []

        def click_repeat(x, y, *, times, interval=0.12, basis=None):
            bases.append(basis)
            ops.runs.append(((x, y), times, interval))
            return answers.pop(0)

        ops.click_repeat = click_repeat
        first = Observation(np.zeros((720, 1280, 3), np.uint8))
        button = SimpleNamespace(enabled=True, click_point=(1100, 650))
        quantity = stove.set_quantity(first, button, 2)
        self.assertEqual((quantity.count, quantity.actions), (2, 3))
        self.assertIs(bases[0], first)
        self.assertIsNot(bases[1], first)  # aimed from the picture taken after the refusal

    def test_a_drag_not_sent_falls_back_to_plus_and_an_uncertain_one_is_looked_at(self):
        for state, plus_clicks in ((Sent.NOT_SENT, 1), (Sent.UNCERTAIN, 0), (Sent.SENT, 0)):
            with self.subTest(state=state):
                stove, ops = self.stove([])
                ops.drag = Mock(return_value=Command(state))
                plus = SimpleNamespace(click_point=(986, 650))
                stove.vision.detect_quantity_plus_button.return_value = plus
                stove.vision.detect_quantity_slider_knob.return_value = SimpleNamespace(center=(800, 620),
                                                                                         drag_end=(970, 620))
                observe = Mock(wraps=ops.observe)
                ops.observe = observe
                button = SimpleNamespace(enabled=True, click_point=(1100, 650))
                quantity = stove.maximize(Observation(np.zeros((720, 1280, 3), np.uint8)), button, delay=0, budget=1)
                self.assertEqual((quantity.actions, ops.clicks.count((986, 650))), (1, plus_clicks))
                self.assertEqual(observe.call_count, 1)  # after the drag, or after the + click

    def test_a_batch_still_above_the_target_is_not_cooked(self):
        macros = StoveMacros(BarStove(5), StoveTimings(double_check=0))
        run = CookRun()
        self.assertIsNone(macros._prepare(run, "blue", False, False, 2))
        self.assertEqual(run.stop_reason, "quantity_not_set")
        run = CookRun()
        macros = StoveMacros(BarStove(2), StoveTimings(double_check=0))
        ready = macros._prepare(run, "blue", False, False, 2)
        self.assertEqual(ready.batch if ready is not None else None, 2)
        self.assertEqual(run.stop_reason, "")


class StopTextTest(unittest.TestCase):
    def test_every_stop_reason_reads_as_text(self):
        """The summary and the overlay show ``STOP_TEXT``, never the reason's own name."""
        from maapetit.agent.next.l3.cooking_stove import PREPARE_REQUIRES, QUALITY_STOPS, START_REQUIRES
        from maapetit.agent.next.l4.cooking_auto_cook import STOP_TEXT

        source = (ROOT / "src/maapetit/agent/next/l3/cooking_stove.py").read_text(encoding="utf-8")
        vision = (ROOT / "src/maapetit/agent/cooking_vision.py").read_text(encoding="utf-8")
        reasons = set(re.findall(r'stop_reason = "(\w+)"', source))
        reasons |= set(re.findall(r'"(\w+)" if current is not None else "(\w+)"', source)[0])
        reasons |= set(re.findall(r'blocked_reason="(\w+)"', vision))
        reasons |= {requirement.reason for requirement in PREPARE_REQUIRES + START_REQUIRES} | set(QUALITY_STOPS)
        self.assertGreater(len(reasons), 15)
        self.assertEqual(sorted(reasons - set(STOP_TEXT)), [])
        self.assertEqual([text for text in STOP_TEXT.values() if re.search(r"[A-Za-z_]", text)], [])


class BarRuntime(stable._FakeAutoCookRuntime):
    """The cooking screen with a working batch bar, read by the real ``CookingStoveVision``: −
    and + move it between 1 and what the ingredients allow, the bubble above the knob shows it,
    and 开始烹饪 cooks that many, plays the cutscene and brings the menu back.

    ``bar=None`` is a dish below 掌握: no batch control at all (开始烹饪 alone), and each cook
    makes 1; after ``appear_after`` cooks the bar appears at 1. ``readable=False`` shows the
    bubble but OCR reads nothing in it."""

    BUBBLE = ((828, 620), (872, 640))  # inside the band read above the bar

    def __init__(self, menu, cutscene, *, bar=5, most=5, readable=True, minus_lands=True, reading=None,
                 appear_after=None):
        super().__init__([])
        self.cutscene = cutscene
        self.use(menu)
        self.bar, self.most = bar, most
        self.readable, self.minus_lands, self.reading = readable, minus_lands, reading
        self.appear_after = appear_after
        self.queue = []
        self.cooked = []  # the batch each click of 开始烹饪 cooked
        self.shown = None  # the batch on the last picture taken
        self.on_read = None  # called on every read of the bubble

    def use(self, menu):
        self.plain, self.bubbled = menu, menu.copy()
        cv2.rectangle(self.bubbled, *self.BUBBLE, (87, 205, 251), -1)

    def capture(self):
        if self.queue:
            self.shown = None
            return self.queue.pop(0)
        self.shown = self.bar
        return self.plain if self.bar is None else self.bubbled

    def click(self, x, y, *, post_delay=0.0):
        self.clicks.append((int(x), int(y)))
        if self.bar is None and x < 1000:
            return True  # no batch control there: the click lands on the scene
        if x == QUANTITY_MINUS_HUD_X:
            if not self.minus_lands:
                return False  # refused midway: ``RuntimeOps`` reports it as uncertain
            self.bar = max(1, self.bar - 1)
        elif x == QUANTITY_PLUS_HUD_X:
            self.bar = min(self.most, self.bar + 1)
        elif x > 1000:
            self.cooked.append(self.bar or 1)
            self.queue = [self.cutscene]
            if self.bar is None and self.appear_after is not None and len(self.cooked) >= self.appear_after:
                self.bar = 1  # the dish reached 掌握: the bar appears
        return True

    def ocr(self, *, roi, frame, anchor="world"):
        if frame.shape[0] < 100 and self.shown is not None:  # the bubble, cropped and enlarged
            if self.on_read is not None:
                self.on_read()
            if not self.readable:
                return []
            return [SimpleNamespace(text=self.reading or str(self.shown), score=0.95)]
        return []

    def starts(self):
        return [click for click in self.clicks if click[0] > 1000]

    def adjustments(self):
        return [click for click in self.clicks if click[0] in (QUANTITY_MINUS_HUD_X, QUANTITY_PLUS_HUD_X)]


class PortionsTest(unittest.TestCase):
    """Portions are cooked in rounds of up to 5, the last set to what is left, and a round counts
    what the bar showed on the last picture before its click."""

    @classmethod
    def setUpClass(cls):
        cls.screens = stable.TestCookingVision("test_templates_loaded_and_ready")
        stable.TestCookingVision.setUpClass()
        cls.vision = stable.TestCookingVision.vision

    menu = UpstreamFixesTest.menu

    def runtime(self, **kwargs):
        return BarRuntime(self.menu(), self.screens._make_skip_screen(), **kwargs)

    def cook(self, rt, portions):
        stove = CookingStoveVision(RuntimeOps(rt), self.vision)
        timings = StoveTimings(settle=0, double_check=0, poll=0)
        return StoveMacros(stove, timings).cook(max_portions=portions, wait_for_menu=False)

    def test_twelve_portions_cook_as_five_five_two(self):
        rt = self.runtime()
        run = self.cook(rt, 12)
        self.assertEqual((run.rounds, run.portions, run.stop_reason), (3, 12, "portions_reached"))
        self.assertEqual(rt.cooked, [5, 5, 2])
        self.assertEqual([x for x, _ in rt.clicks].count(QUANTITY_MINUS_HUD_X), 3)

    def test_a_round_counts_what_the_bar_allows_and_the_next_cooks_the_rest(self):
        rt = self.runtime(bar=3, most=3)  # the ingredients allow 3 at a time
        run = self.cook(rt, 5)
        self.assertEqual((run.portions, rt.cooked, run.stop_reason), (5, [3, 2], "portions_reached"))

    def test_a_bar_never_read_with_a_minus_that_does_not_land_is_not_cooked(self):
        from maapetit.agent.next.l2.cooking_stove import QUANTITY_MAX_CLICKS
        rt = self.runtime(readable=False, minus_lands=False)
        run = self.cook(rt, 1)
        self.assertEqual((rt.starts(), rt.cooked, run.rounds, run.portions), ([], [], 0, 0))
        self.assertEqual(run.stop_reason, "quantity_unknown")
        self.assertLessEqual(len(rt.clicks), QUANTITY_MAX_CLICKS)
        self.assertTrue(any("读不出数量条上的份数" in text for text in rt.logs), rt.logs)

    def test_a_bar_misread_as_99_bounds_the_clicks_and_is_not_cooked(self):
        from maapetit.agent.next.l2.cooking_stove import QUANTITY_MAX_CLICKS
        rt = self.runtime(reading="99")
        run = self.cook(rt, 1)
        self.assertEqual((rt.starts(), run.rounds, run.portions), ([], 0, 0))
        self.assertEqual(run.stop_reason, "quantity_unknown")
        self.assertLessEqual(len(rt.clicks), QUANTITY_MAX_CLICKS)  # it was 294 − presses

    def test_a_picture_gone_stale_before_the_click_is_looked_at_again(self):
        """Focus lost between the last check and the click: no click at the old point; the
        round is checked again on fresh pictures and clicked where the button is now."""
        rt = self.runtime(bar=1)
        session = SimpleNamespace(generation=0)
        reads = [0]
        moved = self.menu()
        button = moved[647:689, 1052:1232].copy()
        moved[647:689, 1052:1232] = (120, 130, 140)
        moved[647:689, 1032:1212] = button  # the menu redrawn 20 px to the left when focus comes back

        def lose_focus():
            reads[0] += 1
            if reads[0] == 2:  # the final check's read of the bar
                session.generation += 1
                rt.use(moved)

        rt.on_read = lose_focus
        with patch("maapetit.agent.next.l1.runtime_adapter.active_session", return_value=session):
            run = self.cook(rt, 1)
        self.assertEqual((run.portions, run.stop_reason, rt.cooked), (1, "portions_reached", [1]))
        start, = rt.starts()
        self.assertEqual(start, self.vision.detect_cook_button(moved).click_point)
        self.assertTrue(any("画面已经过期" in text for text in rt.logs), rt.logs)


class SelectedPortionsTest(unittest.TestCase):
    """做当前选中的菜 with 做菜份数: rounds of up to 5 with a bar, 1 a round without one, a stop
    when the bar does not read, and 0 as before (maxed, until the ingredients run out)."""

    @classmethod
    def setUpClass(cls):
        cls.screens = stable.TestCookingVision("test_templates_loaded_and_ready")
        stable.TestCookingVision.setUpClass()
        cls.vision = stable.TestCookingVision.vision

    menu = UpstreamFixesTest.menu
    runtime = PortionsTest.runtime

    def run_single(self, rt, portions, **params):
        from maapetit.agent.next.l4.cooking_auto_cook import run_single
        stove = CookingStoveVision(RuntimeOps(rt), self.vision)
        macros = StoveMacros(stove, StoveTimings(settle=0, double_check=0, poll=0, start_wait=0.2))
        shown = []
        return run_single(macros, shown.append, settings_from({"plan": "", "max_portions": portions, **params}))

    def test_seven_portions_with_a_bar_cook_as_five_and_two(self):
        rt = self.runtime()
        run = self.run_single(rt, 7)
        self.assertEqual((run.rounds, run.portions, run.stop_reason, rt.cooked), (2, 7, "portions_reached", [5, 2]))
        self.assertTrue(any("做 7 份；每轮按剩下的份数调量" in text for text in rt.logs), rt.logs)

    def test_without_a_bar_each_round_makes_one(self):
        rt = self.runtime(bar=None)
        run = self.run_single(rt, 3)
        self.assertEqual((run.rounds, run.portions, run.stop_reason, rt.cooked), (3, 3, "portions_reached", [1, 1, 1]))
        self.assertEqual(rt.adjustments(), [])

    def test_a_bar_that_does_not_read_stops_before_cooking(self):
        rt = self.runtime(readable=False)
        run = self.run_single(rt, 4)
        self.assertEqual((rt.cooked, run.rounds, run.stop_reason), ([], 0, "quantity_unknown"))

    def test_zero_cooks_as_before(self):
        from maapetit.agent.next.l4.cooking_auto_cook import run_single
        stove = Mock()
        stove.cook.return_value = CookRun()
        run_single(stove, lambda *args, **kwargs: None, settings_from({"plan": "", "max_portions": 0}))
        self.assertEqual((stove.cook.call_args.kwargs["max_portions"], stove.cook.call_args.kwargs["auto_max"]), (0, True))
        self.assertIn("不限份数；每轮自动拉满数量", stove.log.call_args.args[0])


class NoBatchControlTest(unittest.TestCase):
    """A dish below 掌握 has no batch control: 开始烹饪 alone, and each cook makes 1. Two pictures
    in a row without any control make a round of 1, counted as 1; a control that is there but
    does not read still stops; each round looks again; the record's word never overrules the
    screen, except that a dish it puts at 掌握 with no control stops."""

    @classmethod
    def setUpClass(cls):
        cls.screens = stable.TestCookingVision("test_templates_loaded_and_ready")
        stable.TestCookingVision.setUpClass()
        cls.vision = stable.TestCookingVision.vision

    menu = UpstreamFixesTest.menu

    def runtime(self, **kwargs):
        return BarRuntime(self.menu(), self.screens._make_skip_screen(), **kwargs)

    def macros(self, rt):
        stove = CookingStoveVision(RuntimeOps(rt), self.vision)
        return StoveMacros(stove, StoveTimings(settle=0, double_check=0, poll=0))

    def state(self, frame, text=""):
        """``CookingStoveVision.batch`` on one picture, with OCR reading ``text`` in the bubble."""
        rt = stable._FakeAutoCookRuntime([frame])
        rt.ocr = lambda *, roi, frame, anchor="world": (
            [SimpleNamespace(text=text, score=0.95)] if text and frame.shape[0] < 100 else [])
        stove = CookingStoveVision(RuntimeOps(rt), self.vision)
        observation = stove.observe()
        button = stove.button(observation)
        assert button is not None
        return stove.batch(observation, button)

    def test_the_three_states_of_the_batch_controls(self):
        from maapetit.agent.next.l2 import Batch

        bubbled = self.menu()
        cv2.rectangle(bubbled, *BarRuntime.BUBBLE, (87, 205, 251), -1)
        plus = self.menu()
        stable._draw_quantity_bar(plus, plus_enabled=True)
        portions = self.menu()  # 可烹饪N份 above 开始烹饪, as while a slot list is open
        cv2.rectangle(portions, (1095, 594), (1195, 640), (225, 240, 250), -1)
        cv2.putText(portions, "5", (1140, 625), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (60, 60, 60), 2)
        self.assertEqual(self.state(self.menu()), Batch("none", 1))
        self.assertEqual(self.state(bubbled, "3"), Batch("read", 3))
        self.assertEqual(self.state(bubbled), Batch("unread"))  # the bubble is there, its count does not read
        self.assertEqual(self.state(plus), Batch("unread"))  # + without a bubble
        self.assertEqual(self.state(portions), Batch("unread"))
        self.assertEqual(self.state(self.menu(enabled=False)), Batch("unread"))  # cannot tell

    def test_after_unlocking_three_portions_cook_as_three_rounds_of_one(self):
        from maapetit.agent.next.l4.cooking_unlock import UnlockOutcome

        rt = self.runtime(bar=None)
        macros = self.macros(rt)
        calls = []
        cook = macros.cook

        def spy(**kwargs):
            calls.append(kwargs.get("bar_expected"))
            return cook(**kwargs)

        macros.cook = spy  # type: ignore[method-assign]
        unlocker = SimpleNamespace(run=lambda *args, **kwargs: UnlockOutcome("unlocked", "已解锁"))
        recipes = Recipes({"田园蔬荟披萨": "signature"})
        result = run_plan(FakeCatalog(), macros, lambda *args: None, RunPlanTest.SETTINGS,  # type: ignore[arg-type]
                          [PlanEntry("田园蔬荟披萨", 3, unlock=True)], recipes, unlocker=unlocker,  # type: ignore[arg-type]
                          proficiency=lambda name: 3)  # the record is not asked about a dish unlocked just now
        self.assertEqual(calls, [False])
        self.assertEqual((rt.cooked, rt.adjustments(), result.endings), ([1, 1, 1], [], ["portions_reached"]))
        self.assertIn("田园蔬荟披萨：3 份（3 轮）", "\n".join(result.lines or []))
        self.assertEqual(sum("每次开火只做 1 份" in text for text in rt.logs), 1)
        self.assertFalse(any("读不出" in text or "没读出来" in text for text in rt.logs), rt.logs)

    def test_controls_that_appear_midway_take_batches_of_five(self):
        rt = self.runtime(bar=None, appear_after=2)
        run = self.macros(rt).cook(max_portions=12, wait_for_menu=False)
        self.assertEqual((rt.cooked, run.portions, run.rounds, run.stop_reason),
                         ([1, 1, 5, 5], 12, 4, "portions_reached"))
        self.assertTrue(any("数量条出现了" in text for text in rt.logs), rt.logs)

    def test_controls_that_are_there_but_do_not_read_still_stop(self):
        rt = self.runtime(readable=False)
        run = self.macros(rt).cook(max_portions=3, wait_for_menu=False)
        self.assertEqual((rt.starts(), run.portions, run.stop_reason), ([], 0, "quantity_unknown"))
        self.assertTrue(any("读不出数量条上的份数" in text for text in rt.logs), rt.logs)

    def test_a_dish_the_record_puts_at_mastered_without_controls_stops(self):
        rt = self.runtime(bar=None)
        run = self.macros(rt).cook(max_portions=3, wait_for_menu=False, bar_expected=True)
        self.assertEqual((rt.starts(), rt.adjustments(), run.stop_reason), ([], [], "batch_bar_missing"))
        self.assertTrue(any("料理记录里这道菜的熟练度已到「掌握」" in text for text in rt.logs), rt.logs)

    def test_a_dish_the_record_puts_below_mastered_with_controls_follows_the_bar(self):
        rt = self.runtime()
        run = self.macros(rt).cook(max_portions=7, wait_for_menu=False, bar_expected=False)
        self.assertEqual((rt.cooked, run.portions, run.stop_reason), ([5, 2], 7, "portions_reached"))
        self.assertTrue(any("画面上却有数量条" in text for text in rt.logs), rt.logs)

    def test_one_picture_without_controls_is_looked_at_again(self):
        """The picture ``set_quantity`` looked at showed the bar; the next one did not: one more."""
        rt = self.runtime(bar=None)
        stove = CookingStoveVision(RuntimeOps(rt), self.vision)
        from maapetit.agent.next.l2.cooking_stove import Quantity
        stove.set_quantity = lambda observation, button, target, **kwargs: Quantity(  # type: ignore[method-assign]
            observation, button, 0, None, 1, "read")
        run = StoveMacros(stove, StoveTimings(settle=0, double_check=0, poll=0)).cook(max_portions=1,
                                                                                      wait_for_menu=False)
        self.assertEqual((rt.cooked, run.stop_reason), ([1], "portions_reached"))
        self.assertTrue(any("再看一帧确认" in text for text in rt.logs), rt.logs)

    def test_without_a_limit_the_selected_dish_cooks_as_before(self):
        """The default path (no portions, no chosen ingredients) neither adjusts nor reads, as the
        stable task with no +: each round is counted, no portions."""
        rt = self.runtime(bar=None)
        run = self.macros(rt).cook(max_rounds=3, wait_for_menu=False)
        self.assertEqual((rt.cooked, run.rounds, run.portions, run.stop_reason),
                         ([1, 1, 1], 3, 0, "max_rounds_reached"))
        self.assertEqual(rt.adjustments(), [])

    def test_chosen_ingredients_fill_one_per_slot_without_controls(self):
        kitchen = CookWithChoicesTest().kitchen(20)
        kitchen.no_bar = True
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=3, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, run.portions, macros.batches), ("portions_reached", 3, [1, 1, 1]))
        self.assertEqual(kitchen.opened, 1)
        self.assertEqual(kitchen.stacks[ChooseIngredientTest.SALMON1][3], 17)


class ProficiencyPriorTest(unittest.TestCase):
    """What the account record says of a dish's batch controls."""

    def test_below_mastered_or_unlocked_just_now_expects_none(self):
        from maapetit.agent.next.l4.cooking_auto_cook import bar_expected
        self.assertEqual([bar_expected(tier) for tier in (None, 0, 1, 2, 4)], [None, False, False, True, True])
        self.assertIs(bar_expected(3, unlocked_now=True), False)

    def test_the_plan_hands_each_dish_its_prior(self):
        class Stove(FakeStove):
            def cook(self, **kwargs):
                self.priors.append(kwargs["bar_expected"])
                return super().cook(**kwargs)

        stove = Stove({}, {})
        stove.priors = []
        catalog = FakeCatalog()
        original = catalog.select_dish

        def select(name, category, names):
            stove.current = name
            return original(name, category, names)

        catalog.select_dish = select
        tiers = {"甲": 1, "乙": 2}
        run_plan(catalog, stove, lambda *args: None, RunPlanTest.SETTINGS,  # type: ignore[arg-type]
                 [PlanEntry(name, 1) for name in "甲乙丙"], RunPlanTest.RECIPES, proficiency=tiers.get)
        self.assertEqual(stove.priors, [False, True, None])

    def test_the_account_record_is_read_once_and_only_what_it_holds_counts(self):
        from maapetit.agent.cuisine_record import CuisineRecordError
        from maapetit.agent.next.l4.cooking_auto_cook import Account

        record = {"recipes": {"甲": {"state": "unlocked", "proficiency": 1},
                              "乙": {"state": "unlocked", "proficiency": None},
                              "丙": {"state": "locked", "proficiency": None},
                              "丁": {"state": "unlocked", "proficiency": True},
                              "戊": {"state": "unlocked", "proficiency": 3}}}
        catalog = SimpleNamespace(account_key=Mock(return_value="CN:123456789"))
        with patch("maapetit.agent.cuisine_record.read_record", return_value=record) as read:
            account = Account(catalog)  # type: ignore[arg-type]
            self.assertEqual([account.proficiency(name) for name in "甲乙丙丁戊己"], [1, None, None, None, 3, None])
        read.assert_called_once_with("CN:123456789")
        catalog.account_key.assert_called_once_with()
        with patch("maapetit.agent.cuisine_record.read_record", side_effect=CuisineRecordError("x")):
            self.assertIsNone(Account(catalog).proficiency("甲"))  # type: ignore[arg-type]


class PlanParseTest(unittest.TestCase):
    RECIPES = Recipes({"菌菇汤": "simple", "天然沙拉": "simple", "海鲜饭": "banquet"})

    def test_text_and_list_plans(self):
        entries, unknown = parse_plan("菌菇汤*3，天然沙拉、 海鲜饭×120份; 不存在的菜, 菌菇汤", self.RECIPES, 5)
        self.assertEqual(entries, [PlanEntry("菌菇汤", 3), PlanEntry("天然沙拉", 5), PlanEntry("海鲜饭", 120)])
        self.assertEqual(unknown, ["不存在的菜"])
        entries, unknown = parse_plan([{"recipe": "天然沙拉", "portions": 5000}, {"recipe": "海鲜饭"}, {"x": 1}],
                                      self.RECIPES, 0)
        self.assertEqual(entries, [PlanEntry("天然沙拉", 999), PlanEntry("海鲜饭", 0)])
        self.assertEqual(parse_plan("", self.RECIPES, 0), ([], []))
        self.assertEqual(parse_plan(None, self.RECIPES, 0), ([], []))

    def test_every_recipe_id_resolves_to_itself(self):
        recipes = Recipes.load()
        self.assertEqual(len(recipes.category), 165)
        self.assertTrue(all(recipes.resolve(name) == name for name in recipes.category))


class FakeCatalog:
    def __init__(self, missing=()):
        self.missing = set(missing)
        self.selected: list[str] = []
        self.entered = 0

    def enter_catalog(self):
        self.entered += 1
        return 8

    def select_dish(self, name, category, names):
        self.selected.append(name)
        return name not in self.missing

    def account_key(self):
        return None


class FakeStove:
    def __init__(self, statuses, runs):
        self.statuses = dict(statuses)
        self.runs = dict(runs)
        self.cooked: list[tuple[str, int]] = []
        self.current = ""
        self.stopped = False
        self.logs: list[str] = []

    def dish_status(self):
        return self.statuses.get(self.current, "cookable")

    def cook(self, *, max_portions, progress, **kwargs):
        self.cooked.append((self.current, max_portions))
        rounds, reason = self.runs.get(self.current, (max_portions, "portions_reached"))
        run = CookRun(rounds=rounds, stop_reason=reason, portions=rounds)
        progress(run)
        return run

    def log(self, text):
        self.logs.append(text)

    @contextlib.contextmanager
    def overlay(self):
        yield lambda *args, **kwargs: None


def parts(catalog, stove, free=None):
    """What ``auto_cook_task`` takes (``wiring.cooking.Kitchen``), from test doubles."""
    return SimpleNamespace(catalog=catalog, stove=stove, free=free)


class SettingsTest(unittest.TestCase):
    def test_star_limit_defaults_to_none_and_ignores_bad_values(self):
        self.assertEqual(settings_from({}).max_stars, 3)
        self.assertEqual(settings_from({"max_stars": 1}).max_stars, 1)
        self.assertEqual(settings_from({"max_stars": "2"}).max_stars, 2)
        for bad in (0, 4, "x", None):
            self.assertEqual(settings_from({"max_stars": bad}).max_stars, 3)


class RunPlanTest(unittest.TestCase):
    SETTINGS = Settings(0, "blue", True, False, None, True)
    RECIPES = Recipes({name: "simple" for name in "甲乙丙丁戊己"})

    def run_plan(self, plan, catalog, stove, settings=SETTINGS):
        original = catalog.select_dish

        def select(name, category, names):
            stove.current = name
            return original(name, category, names)

        catalog.select_dish = select
        return run_plan(catalog, stove, lambda *args: None, settings, plan, self.RECIPES)

    def test_skips_what_cannot_be_cooked_and_cooks_the_rest(self):
        catalog = FakeCatalog(missing={"乙"})
        stove = FakeStove({"丙": "unlearned", "丁": "no_ingredients", "戊": "daily_full"},
                          {"甲": (2, "ingredients_exhausted")})
        plan = [PlanEntry(name, 3) for name in "甲乙丙丁戊"]
        result = self.run_plan(plan, catalog, stove)
        self.assertEqual(stove.cooked, [("甲", 3), ("戊", 3)])
        self.assertEqual(result.rounds, 5)
        self.assertEqual(result.stop_reason, "")
        lines = "\n".join(result.lines or [])
        for text in ("乙：菜谱列表里没有找到", "丙：还没学会", "丁：食材不足", "戊：3 份"):
            self.assertIn(text, lines)
        stove = FakeStove({"戊": "daily_full"}, {})
        settings = Settings(0, "blue", True, True, None, True)
        self.run_plan([PlanEntry("戊", 3)], FakeCatalog(), stove, settings)
        self.assertEqual(stove.cooked, [])

    def test_backpack_ends_the_plan_and_three_quality_stops_too(self):
        stove = FakeStove({}, {"甲": (1, "backpack_full")})
        result = self.run_plan([PlanEntry("甲", 3), PlanEntry("乙", 3)], FakeCatalog(), stove)
        self.assertEqual((result.stop_reason, [name for name, _ in stove.cooked]), ("backpack_full", ["甲"]))
        stove = FakeStove({}, {name: (0, "purple_slot") for name in "甲乙丙丁"})
        result = self.run_plan([PlanEntry(name, 1) for name in "甲乙丙丁"], FakeCatalog(), stove)
        self.assertEqual((result.stop_reason, len(stove.cooked)), ("purple_slot", 3))


class StopTest(unittest.TestCase):
    """A stop ends the task with ``TaskStopped`` and produces no result; L4 logs what was done first."""

    def test_the_cook_loop_raises_instead_of_returning_a_stop_reason(self):
        kitchen = CookWithChoicesTest().kitchen(20)
        macros = KitchenMacros(kitchen)
        original = kitchen.cook

        def cook_then_stop(batch):
            original(batch)
            kitchen.stopped = True

        kitchen.cook = cook_then_stop
        with self.assertRaises(TaskStopped):
            macros.cook(max_portions=10, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])

    def test_the_plan_keeps_what_was_done_and_the_task_logs_it_before_re_raising(self):
        names = list(Recipes.load().category)[:2]

        class Catalog(FakeCatalog):
            @contextlib.contextmanager
            def overlay(self):
                yield lambda *args, **kwargs: None

        class Stove(FakeStove):
            ready = True

            def cook(self, **kwargs):
                run = super().cook(**kwargs)
                self.stopped = True
                return run

        catalog, stove = Catalog(), Stove({}, {})
        original = catalog.select_dish

        def select(name, category, names_):
            stove.current = name
            return original(name, category, names_)

        catalog.select_dish = select
        with self.assertRaises(TaskStopped):
            auto_cook_task(parts(catalog, stove), {"plan": [{"recipe": name, "portions": 2} for name in names]})
        self.assertEqual([name for name, _ in stove.cooked], names[:1])
        self.assertIn("自动做菜已停止", stove.logs[-1])
        self.assertIn(f"{names[0]}：2 份", stove.logs[-1])

        result = PlanResult(lines=[])
        stove = FakeStove({}, {})
        stove.stopped = True
        with self.assertRaises(TaskStopped):
            run_plan(FakeCatalog(), stove, lambda *args: None, RunPlanTest.SETTINGS,  # type: ignore[arg-type]
                     [PlanEntry(names[0], 1)], RunPlanTest.RECIPES, result)
        self.assertEqual(result.lines, [])


class TaskWiringTest(unittest.TestCase):
    def test_task_options_pipeline_and_i18n(self):
        tasks = json.loads((ROOT / "tasks" / "Cooking.json").read_text(encoding="utf-8"))
        options = tasks["option"]
        task = next(item for item in tasks["task"] if item["name"] == "auto_cook_next")
        self.assertEqual(task["entry"], "MaaPetit_AutoCookNext")
        self.assertEqual(task["group"], ["experimental"])
        pipeline = json.loads((ROOT / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8"))
        self.assertEqual(pipeline["MaaPetit_AutoCookNext"]["custom_action"], "maapetit.next.auto_cook")

        def walk(name):
            yield name
            for case in options[name].get("cases", []):
                for child in case.get("option", []):
                    yield from walk(child)

        names = [child for name in task["option"] for child in walk(name)]
        self.assertTrue(all(name.startswith("AutoCookNext_") for name in names), names)
        for name in names:  # every override goes to the refactored node only
            option = options[name]
            for case in option.get("cases", []) + [option]:
                self.assertTrue(set(case.get("pipeline_override", {})) <= {"MaaPetit_AutoCookNext"}, name)
        # The list's own settings, as on the workbench tab, show only with a recipe list.
        scope = {case["name"]: case.get("option", []) for case in options["AutoCookNext_Scope"]["cases"]}
        self.assertEqual(scope, {"selected": ["AutoCookNext_SelectedPortions"],
                                 "plan": ["AutoCookNext_Plan", "AutoCookNext_MaxStars", "AutoCookNext_Reserve"]})
        stars = {case["name"]: case["pipeline_override"]["MaaPetit_AutoCookNext"]["custom_action_param"]["max_stars"]
                 for case in options["AutoCookNext_MaxStars"]["cases"]}
        self.assertEqual((stars, options["AutoCookNext_MaxStars"]["default_case"]), ({"1": 1, "2": 2, "3": 3}, "3"))
        # The list and the reserve are edited like the workbench tab (pick, then enter numbers) and
        # saved as JSON text of the same shape the tab sends; the agent parses both the same way.
        for name, field, kind, empty in (("AutoCookNext_Plan", "plan", "cooking_plan", "[]"),
                                         ("AutoCookNext_Reserve", "reserve", "cooking_reserve", "{}")):
            with self.subTest(option=name):
                field_def, = options[name]["inputs"]
                self.assertEqual((field_def["name"], field_def["input_type"], field_def["default"],
                                  field_def["pipeline_type"]), (field, kind, empty, "string"))
                self.assertNotIn("placeholder", field_def)
                self.assertEqual(field_def["pattern_msg"], f"${'option.' + name}.error")
                override = options[name]["pipeline_override"]["MaaPetit_AutoCookNext"]["custom_action_param"]
                self.assertEqual(override, {field: "{" + field + "}"})
        defaults = pipeline["MaaPetit_AutoCookNext"]["custom_action_param"]
        self.assertEqual((defaults["max_stars"], defaults["reserve"], defaults["plan"]), (3, "", ""))
        # The stable task keeps every option it had.
        stable_task = next(item for item in tasks["task"] if item["name"] == "auto_cook")
        self.assertEqual(stable_task["option"], ["AutoCook_MaxQuality", "AutoCook_MaxBatch", "AutoCook_MaxRounds",
                                                 "AutoCook_MiracleFeastScreenshot"])
        # Portions come from the recipe list (dish*N); the selected dish and dishes without a count
        # cook until the ingredients run out, so the task flow has no separate portions option.
        self.assertNotIn("AutoCookNext_Portions", options)
        self.assertEqual(defaults["max_portions"], 0)

        keys = set(re.findall(r'"\$([^"]+)"', json.dumps([task] + [options[name] for name in names], ensure_ascii=False)))
        for locale in ("zh_cn", "zh_tw", "en_us"):
            text = json.loads((ROOT / "resource" / "i18n" / f"{locale}.json").read_text(encoding="utf-8"))
            self.assertEqual(sorted(key for key in keys if key not in text), [], locale)

    def test_the_selected_dish_takes_its_own_portion_count(self):
        """做菜份数 shows only with the selected dish, so it never meets the list's own counts. It
        is a new name: the removed task-wide AutoCookNext_Portions and _CustomPortions stay gone."""
        tasks = json.loads((ROOT / "tasks" / "Cooking.json").read_text(encoding="utf-8"))
        options = tasks["option"]
        option = options["AutoCookNext_SelectedPortions"]
        self.assertNotIn("AutoCookNext_Portions", options)
        self.assertNotIn("AutoCookNext_CustomPortions", options)
        task = next(item for item in tasks["task"] if item["name"] == "auto_cook_next")
        self.assertNotIn("AutoCookNext_SelectedPortions", task["option"])
        scope = {case["name"]: case.get("option", []) for case in options["AutoCookNext_Scope"]["cases"]}
        self.assertEqual([name for name, shown in scope.items() if "AutoCookNext_SelectedPortions" in shown],
                         ["selected"])
        field, = option["inputs"]
        self.assertEqual((option["type"], field["name"], field["default"], field["pipeline_type"]),
                         ("input", "portions", "0", "int"))
        for value in ("0", "1", "7", "999"):
            self.assertIsNotNone(re.fullmatch(field["verify"], value), value)
        for value in ("", "00", "01", "1000", "-1", "1.5", "x"):
            self.assertIsNone(re.fullmatch(field["verify"], value), value)
        self.assertEqual(option["pipeline_override"], {"MaaPetit_AutoCookNext": {"custom_action_param": {
            "max_portions": "{portions}"}}})
        self.assertEqual(settings_from({"plan": "", "max_portions": 7}).max_portions, 7)
        self.assertEqual(settings_from({"plan": ""}).max_portions, 0)
        keys = set(re.findall(r'"\$([^"]+)"', json.dumps(option, ensure_ascii=False)))
        self.assertEqual(len(keys), 3)
        for locale in ("zh_cn", "zh_tw", "en_us", "ja_jp", "ko_kr", "vi_vn"):
            text = json.loads((ROOT / "resource" / "i18n" / f"{locale}.json").read_text(encoding="utf-8"))
            with self.subTest(locale=locale):
                self.assertEqual(sorted(key for key in keys if not text.get(key)), [])


if __name__ == "__main__":
    unittest.main()


class FakeKitchen:
    """The chosen slot's list as a small state machine. Stacks show what is owned (or, with
    ``remaining``, what no slot holds yet); a slot holds units from stacks; clicking a stack adds
    one to the slot whose list is open when some is not in a slot yet."""

    SLOT, OTHER = (1204, 322), (1204, 414)
    PLUS = (645, 430)

    def __init__(self, stacks, slot, other=(), hide_badge=True, remaining=False):
        self.stacks = {center: list(info) for center, info in stacks.items()}  # name, stars, rank, owned
        self.slot, self.other = list(slot), list(other)
        self.hide_badge = hide_badge
        self.remaining = remaining
        self.active = self.slot  # the slot whose list is open
        self.open = False
        self.opened = 0
        self.popup_at = None
        self.cursor = None
        self.stopped = False
        self.ready = True
        self.clicks = []
        self.tab = 5  # the list opens on the tab used last (谷物, say)
        self.tab_trail = []
        self.tab_of = {"蓝带荷包鱼": 3, "鲑鱼": 3, "黄脚立": 3}  # 水生生物
        self.bar = 5  # the batch bar
        self.no_bar = False  # a dish below 掌握: no batch control, a cook makes 1
        self.starts = 0
        self.logs = []
        self.runs = []  # (point, times) of each run of "+"
        self.records = []  # (reason, details) of each failure record
        self.settles = 0  # walks of the list that waited for it to hold still first
        self.pages = 0  # page turns and seeks, as ``IngredientPicker.pages``
        # Paging (``page_of``): a stack shows only on its own page. A seek lands ``drift`` pages
        # off; each page turn goes in ``turns`` ("down", "top", "seek").
        self.page_of = {}
        self.page = 0
        self.drift = 0
        self.turns = []

    PAGE_STEP = 40  # thumb px per page
    THUMB = 60

    def last_page(self):
        return max(self.page_of.values(), default=0)

    def on_page(self, center):
        return self.page_of.get(center, 0) == self.page

    def now(self):
        return 0.0

    def free(self, center):
        return self.stacks[center][3] - self.slot.count(center) - self.other.count(center)

    # stove side
    def observe(self):
        return Observation(np.zeros((720, 1280, 3), np.uint8))

    def slots(self, observation, tier):
        return SimpleNamespace(slots=[SimpleNamespace(center=self.SLOT, rarity="normal"),
                                      SimpleNamespace(center=self.OTHER, rarity="normal")],
                               allowed=True, blocked_reason="")

    def button(self, observation):
        return None if self.open else SimpleNamespace(enabled=True, dimmed=False, kind="start", click_point=(1154, 668))

    def warning(self, observation, *, structural=False):
        return None

    def holds(self):
        """Portions the slots allow: one unit from each slot per portion."""
        return min(len(self.slot), len(self.other)) if self.other else len(self.slot)

    def set_quantity(self, observation, button, target, **kwargs):
        from maapetit.agent.next.l2.cooking_stove import Quantity
        if self.no_bar:
            return Quantity(observation, button, 0, None, 1, "none")
        self.bar = max(1, min(target, self.holds()))
        return Quantity(observation, button, 1, None, self.bar, "read")

    def quantity(self, observation, button):
        return None if self.no_bar else self.bar

    def batch(self, observation, button):
        from maapetit.agent.next.l2 import Batch
        return Batch("none", 1) if self.no_bar else Batch("read", self.bar)

    def current(self, observation):
        return True

    def start(self, observation, button):
        self.starts += 1
        return SENT

    def wait(self, seconds):
        pass

    def log(self, text):
        self.logs.append(text)

    # picker side
    def names(self):
        """Every ingredient picture's name (``IngredientPicker.names``)."""
        return tuple(dict.fromkeys(name for name, *_ in self.stacks.values()))

    def slot_icon(self, observation, center, candidates):
        from maapetit.agent.next.l2.cooking_picker import SlotIcon
        if center in self.stacks:
            return SlotIcon(self.stacks[center][0], 0.9, 0.3)
        units = self.slot if center == self.SLOT else self.other
        return SlotIcon(self.stacks[units[0]][0] if units else None, 0.9 if units else 0.2, 0.3)

    def slot_counts(self, observation, center):
        units = self.slot if center == self.SLOT else self.other
        if not units:
            return None  # an empty slot shows no count
        return (len(units), min(len(self.slot), len(self.other)) if self.other else len(self.slot))

    def slot_empty(self, observation, center):
        return not (self.slot if center == self.SLOT else self.other)

    def is_open(self, observation):
        return self.open

    def cells(self, observation, names, candidates=(), *, counts=False):
        from maapetit.agent.next.l2.cooking_picker import ListCell

        def shown(center, owned):
            return self.free(center) if self.remaining and owned is not None else owned

        return [ListCell(name if name in names else None, rank, center, stars if name in names else 0,
                         shown(center, owned) if counts and name in names else None)
                for center, (name, stars, rank, owned) in self.stacks.items()
                if (self.tab == 0 or self.tab_of.get(name, 0) == self.tab) and self.on_page(center)]

    def badges(self, observation):
        found = []
        for center in self.stacks:
            if not self.on_page(center):
                continue
            minus = (center[0] + 13, center[1] - 24)
            if (center in self.slot or center in self.other) and not (self.hide_badge and self.cursor == minus):
                found.append((minus, center))
        return found

    def popup(self, observation):
        from maapetit.agent.next.l2.cooking_picker import PopupBar
        return PopupBar((424, 430), self.PLUS, None) if self.popup_at else None

    def scroll(self, observation, *, upward=False):
        if upward:
            if self.page == 0:
                return observation
            self.page = 0
            self.turns.append("top")
        else:
            if self.page >= self.last_page():
                return None
            self.page += 1
            self.turns.append("down")
        self.pages += 1
        return self.observe()

    def thumb(self, observation):
        if not self.last_page():
            return None
        return 140 + self.page * self.PAGE_STEP, 140 + self.page * self.PAGE_STEP + self.THUMB

    def at_top(self, observation):
        return self.page == 0

    def seek(self, observation, top, *, before=0):
        page = max(0, min(self.last_page(), round((top - 140) / self.PAGE_STEP) - before + self.drift))
        if page != self.page:
            self.page = page
            self.pages += 1
            self.turns.append("seek")
        return self.observe()

    def show_tab(self, tab):
        if tab != self.tab:
            self.page = 0  # a new tab opens at its top
        self.tab = tab
        self.tab_trail.append(tab)
        return True

    def settled(self, observation):
        self.settles += 1
        return observation

    def diagnostic(self, reason, observation, details):
        self.problem = reason
        self.records.append((reason, details))

    def click_found(self, observation, locate, *, delay=0.18):
        point = locate(observation)
        return (NOT_SENT, None) if point is None else (self.click(observation, point, delay=delay), point)

    def click(self, observation, point, *, delay=0.18):
        self.clicks.append(point)
        self.cursor = point
        if point in (self.SLOT, self.OTHER):
            self.open = True
            self.opened += 1
            self.active = self.slot if point == self.SLOT else self.other
            return SENT
        active = self.active
        for center in self.stacks:
            if point == (center[0] + 13, center[1] - 24):
                # The badge takes a unit out of the open slot, or else out of the other one.
                for units in (active, self.other if active is self.slot else self.slot):
                    if center in units:
                        units.remove(center)
                        return SENT
            if point == center and self.free(center) > 0 and len(active) < 5:
                active.append(center)
                self.popup_at = center
                return SENT
        if point == self.PLUS and self.popup_at and self.free(self.popup_at) > 0 and len(active) < 5:
            active.append(self.popup_at)
        return SENT

    def press(self, observation, point, times, *, interval=0.12):
        """A run of clicks at one point (the bar's "+"), each as ``click``."""
        self.runs.append((point, times))
        for _ in range(times):
            self.click(observation, point)
        return SENT

    def back(self, observation):
        self.open = False
        self.popup_at = None
        self.active = self.slot
        return SENT

    def cook(self, batch):
        """One round: the slots give ``batch`` units each, and the game refills them from the
        same stacks (it keeps the choice) as far as they go."""
        for units in (self.slot, self.other):
            used = units[:batch]
            for center in used:
                self.stacks[center][3] -= 1
            refill = []
            for center in units:
                if len(refill) < len(units) and self.free(center) + units.count(center) - refill.count(center) > 0:
                    refill.append(center)
            units[:] = refill


class KitchenMacros(StoveMacros):
    """The cook loop over ``FakeKitchen``: the real checks before each click, and a round cooks
    what the batch bar showed on the last picture before it."""

    def __init__(self, kitchen):
        super().__init__(kitchen, slots=SlotMacros(kitchen, kitchen))
        self.kitchen = kitchen
        self.batches = []

    def _round(self, run, ready, command, screenshots, mask_uid):
        self.batches.append(ready.batch)
        self.kitchen.cook(ready.batch)
        run.rounds += 1
        return True


class ChooseIngredientTest(unittest.TestCase):
    CHOICE = SlotChoice(0, "鲑鱼", ("蓝带荷包鱼", "鲑鱼", "黄脚立"),
                        (("蓝带荷包鱼", 3), ("鲑鱼", 3), ("黄脚立", 3)))
    BLUE, SALMON3, SALMON1, SALMON_GOLD, PERCH = (204, 196), (272, 196), (340, 196), (136, 265), (204, 265)

    def kitchen(self, salmon=(10, 10, 10), **kwargs):
        stacks = {self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON3: ("鲑鱼", 3, 0, salmon[0]),
                  self.SALMON1: ("鲑鱼", 1, 0, salmon[1]), self.SALMON_GOLD: ("鲑鱼", 0, 3, salmon[2]),
                  self.PERCH: ("黄脚立", 1, 0, 40)}
        return FakeKitchen(stacks, kwargs.pop("slot", [self.BLUE] * 5), kwargs.pop("other", [self.PERCH] * 5), **kwargs)

    def prepare(self, kitchen, want, need=None, max_rank=1, choice=None, max_stars=3):
        return SlotMacros(kitchen, kitchen).prepare(SlotPlan(choice or self.CHOICE), want, max_rank, need, max_stars)

    def test_takes_the_game_choice_out_although_the_cursor_hides_its_badge(self):
        kitchen = self.kitchen()
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.clicks.count((self.BLUE[0] + 13, self.BLUE[1] - 24)), 5)
        self.assertFalse(kitchen.open)

    def test_fewest_stars_within_the_quality_range_first(self):
        kitchen = self.kitchen()
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 3)  # not the gold 0-star stack, not the 3-star one
        self.assertEqual(kitchen.clicks.count(FakeKitchen.PLUS), 2)

    def test_a_short_stack_is_topped_up_from_the_next(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        self.assertEqual(self.prepare(kitchen, 4), (4, None))
        self.assertEqual(sorted(kitchen.slot), sorted([self.SALMON1] * 2 + [self.SALMON3] * 2))

    def paged(self, salmon_page=8, pages=10):
        """A long 水生生物 tab: the game's choice at the top, the 鲑鱼 stacks ``salmon_page`` pages
        down, the list ``pages`` pages long."""
        kitchen = self.kitchen()
        kitchen.page_of = {self.BLUE: 0, self.SALMON3: salmon_page, self.SALMON1: salmon_page,
                           self.SALMON_GOLD: salmon_page, self.PERCH: pages - 1}
        return kitchen

    def test_the_list_is_walked_once_and_each_stack_found_again_where_it_was_seen(self):
        kitchen = self.paged()
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 3)
        # Down to the first page past the 鲑鱼, back to the game's choice, back to the 鲑鱼. Walking
        # each step from the top took 9 + (1 + 0) + (1 + 8) = 19 page turns.
        self.assertEqual(kitchen.turns, ["down"] * 9 + ["seek", "seek"])
        self.assertTrue(any(text.startswith("选料「鲑鱼」：翻页 11 次") for text in kitchen.logs), kitchen.logs)

    def test_a_seek_that_lands_off_walks_on_or_starts_over(self):
        kitchen = self.paged()
        kitchen.drift = -1  # a page too high: the next page down has it
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.turns[-3:], ["seek", "seek", "down"])
        kitchen = self.paged()
        kitchen.drift = 1  # a page too low: nothing below has it, so from the top
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 3)
        self.assertIn("食材列表在记下的位置附近没找到，从顶上重新找。", kitchen.logs)
        self.assertEqual(kitchen.turns[-9:], ["top"] + ["down"] * 8)

    def test_a_stack_not_found_again_is_named_and_the_next_one_used(self):
        kitchen = self.paged()
        real = kitchen.cells
        calls = [0]

        def cells(observation, names, candidates=(), *, counts=False):
            found = real(observation, names, candidates, counts=counts)
            if kitchen.records or kitchen.clicks.count((self.BLUE[0] + 13, self.BLUE[1] - 24)) < 5:
                return found
            calls[0] += 1  # after the take-out the 1★ stack no longer reads
            return [cell for cell in found if cell.center != self.SALMON1]

        kitchen.cells = cells  # type: ignore[method-assign]
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.slot, [self.SALMON3] * 3)
        self.assertTrue(any("没再找到盘点时看到的「鲑鱼」1★ 那一格" in text for text in kitchen.logs), kitchen.logs)
        self.assertEqual(kitchen.records[-1][0], "指定食材：没再找到「鲑鱼」1★")

    def test_a_later_survey_of_the_same_ingredient_starts_near_its_stacks(self):
        kitchen = self.paged()
        macros = SlotMacros(kitchen, kitchen)
        self.assertEqual(macros.prepare(SlotPlan(self.CHOICE), 3, 1), (3, None))
        kitchen.turns.clear()
        self.assertEqual(macros.prepare(SlotPlan(self.CHOICE), 5, 1), (5, None))
        # Two pages above the 鲑鱼, down past them; then their badges and the stack, on that page.
        self.assertEqual(kitchen.turns[:4], ["seek", "down", "down", "down"])
        self.assertNotIn("top", kitchen.turns)
        self.assertLessEqual(len(kitchen.turns), 6)

    def test_a_slot_above_the_quality_range_stops_and_keeps_its_picture(self):
        # Realtest 2026-12-19: 仅白色 with blue in a slot stopped, with nothing to look at after.
        kitchen = self.kitchen()

        def blue(observation, tier):
            return SimpleNamespace(slots=[SimpleNamespace(center=kitchen.SLOT, rarity="blue"),
                                          SimpleNamespace(center=kitchen.OTHER, rarity="normal")],
                                   allowed=False, blocked_reason="blue_slot")

        kitchen.slots = blue  # type: ignore[method-assign]
        run = KitchenMacros(kitchen).cook(max_portions=2, wait_for_menu=False)
        self.assertEqual((run.stop_reason, run.rounds), ("blue_slot", 0))
        reason, details = kitchen.records[-1]
        self.assertEqual(reason, "blue_slot")
        self.assertEqual(details["slots"], [(kitchen.SLOT, "blue"), (kitchen.OTHER, "normal")])
        self.assertIn("已保存失败现场", kitchen.logs[-1])

    def test_a_later_survey_that_starts_among_the_stacks_goes_back_to_the_top(self):
        kitchen = self.paged()
        macros = SlotMacros(kitchen, kitchen)
        self.assertEqual(macros.prepare(SlotPlan(self.CHOICE), 3, 1), (3, None))
        kitchen.turns.clear()
        kitchen.drift = 2  # the seek lands on the 鲑鱼 page (the list still shows it): some may be above
        self.assertEqual(macros.prepare(SlotPlan(self.CHOICE), 5, 1), (5, None))
        self.assertEqual(kitchen.turns[0], "top")
        self.assertIn("食材列表在记下的位置附近没找到，从顶上重新找。", kitchen.logs)

    def test_stacks_with_the_same_stars_are_both_used(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        kitchen.stacks[(272, 265)] = ["鲑鱼", 1, 0, 10]
        self.assertEqual(self.prepare(kitchen, 4), (4, None))
        self.assertEqual(sorted(kitchen.slot), sorted([self.SALMON1] * 2 + [(272, 265)] * 2))

    def test_more_portions_than_the_stock_are_refused_before_touching_the_slot(self):
        kitchen = self.kitchen(salmon=(0, 3, 10))
        placed, problem = self.prepare(kitchen, 5, need=(5, 5))
        self.assertEqual(placed, 0)
        self.assertIn("只有 3 个", problem)
        self.assertEqual(kitchen.slot, [self.BLUE] * 5)  # the game's choice is left in place
        self.assertFalse(kitchen.open)

    def test_without_a_target_a_short_stock_cooks_what_fits(self):
        kitchen = self.kitchen(salmon=(0, 2, 10))
        self.assertEqual(self.prepare(kitchen, 5), (2, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 2)

    def test_missing_ingredient_is_reported_and_the_list_closed(self):
        kitchen = self.kitchen()
        for center in (self.SALMON3, self.SALMON1, self.SALMON_GOLD):
            del kitchen.stacks[center]
        placed, problem = self.prepare(kitchen, 3)
        self.assertIn("没有找到「鲑鱼」", problem)
        self.assertFalse(kitchen.open)

    def test_a_star_limit_leaves_higher_stars_out_of_the_stock_and_the_slot(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        self.assertEqual(self.prepare(kitchen, 4, max_stars=1), (2, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 2)

    def test_a_star_limit_refuses_portions_beyond_the_stock_within_it(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        placed, problem = self.prepare(kitchen, 4, need=(4, 4), max_stars=2)
        self.assertEqual(placed, 0)
        self.assertIn("品质和星级范围内只有 2 个", problem)
        self.assertEqual(kitchen.slot, [self.BLUE] * 5)

    def keep(self, count):
        """The old format: ``count`` of every star level together."""
        return SlotChoice(0, "鲑鱼", self.CHOICE.candidates, self.CHOICE.tabs, Reserve(total=count))

    def test_a_reserve_counts_every_stack_and_caps_what_goes_in(self):
        # 12 within the range (1★ 2, 3★ 10) and 22 in all, the gold stack too: keeping 19 leaves 3.
        kitchen = self.kitchen(salmon=(10, 2, 10))
        self.assertEqual(self.prepare(kitchen, 5, choice=self.keep(19)), (3, None))
        self.assertEqual(sorted(kitchen.slot), sorted([self.SALMON1] * 2 + [self.SALMON3]))

    def test_a_reserve_refuses_portions_beyond_what_it_leaves(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        placed, problem = self.prepare(kitchen, 5, need=(8, 8), choice=self.keep(15))
        self.assertEqual(placed, 0)
        self.assertIn("共 22 个，要保留 15 个，只能用 7 个", problem)
        self.assertEqual(kitchen.slot, [self.BLUE] * 5)  # the game's choice is left in place
        self.assertEqual(self.prepare(self.kitchen(salmon=(10, 2, 10)), 5, need=(7, 7), choice=self.keep(15)),
                         (5, None))

    def test_a_reserve_that_leaves_the_range_whole_changes_nothing(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        placed, problem = self.prepare(kitchen, 5, need=(13, 13), choice=self.keep(5))
        self.assertIn("品质范围内只有 12 个", problem)

    def test_nothing_left_after_the_reserve(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        placed, problem = self.prepare(kitchen, 5, choice=self.keep(22))
        self.assertEqual(placed, 0)
        self.assertIn("要保留 22 个，没有可以用的了", problem)
        self.assertEqual(kitchen.slot, [self.BLUE] * 5)

    def test_a_reserve_needs_every_count_even_outside_the_range(self):
        kitchen = self.kitchen(salmon=(10, 2, 10))
        kitchen.stacks[self.SALMON_GOLD][3] = None  # the gold stack's count cannot be read
        placed, problem = self.prepare(kitchen, 3, choice=self.keep(1))
        self.assertEqual(placed, 0)
        self.assertIn("读不清「鲑鱼」每一格的库存数量", problem)
        self.assertEqual(self.prepare(kitchen, 3), (3, None))  # without a reserve the range is enough

    def test_only_above_the_quality_range(self):
        kitchen = self.kitchen()
        del kitchen.stacks[self.SALMON3], kitchen.stacks[self.SALMON1]
        self.assertIn("超出品质范围", self.prepare(kitchen, 3)[1])

    def test_works_under_the_ingredients_own_tab(self):
        kitchen = self.kitchen()
        self.assertEqual(self.prepare(kitchen, 3), (3, None))
        self.assertEqual(kitchen.tab_trail, [3])

    def test_falls_back_to_all_when_its_tab_does_not_show_it(self):
        kitchen = self.kitchen()
        wrong = SlotChoice(0, "鲑鱼", self.CHOICE.candidates, (("蓝带荷包鱼", 3), ("鲑鱼", 2)))
        self.assertEqual(self.prepare(kitchen, 3, choice=wrong), (3, None))
        self.assertEqual(kitchen.tab_trail, [2, 0, 3, 0])  # the game choice comes out under its tab

    def test_the_game_choice_is_taken_out_under_its_own_tab(self):
        kitchen = self.kitchen()
        kitchen.tab_of["鲑鱼"] = 6
        choice = SlotChoice(0, "鲑鱼", self.CHOICE.candidates, (("蓝带荷包鱼", 3), ("鲑鱼", 6)))
        self.assertEqual(self.prepare(kitchen, 3, choice=choice), (3, None))
        self.assertEqual(kitchen.tab_trail, [6, 3, 6])
        self.assertEqual(kitchen.slot, [self.SALMON1] * 3)

    def test_an_empty_slot_is_filled(self):
        kitchen = self.kitchen(slot=[])
        self.assertEqual(self.prepare(kitchen, 2), (2, None))
        self.assertEqual(kitchen.slot, [self.SALMON1] * 2)

    def test_the_slot_is_emptied_even_though_an_empty_slot_shows_no_count(self):
        kitchen = self.kitchen(slot=[self.BLUE] * 2)
        self.assertEqual(self.prepare(kitchen, 2), (2, None))
        self.assertNotIn(self.BLUE, kitchen.slot)

    def test_plus_goes_in_one_run_read_once_and_a_short_run_is_made_up(self):
        kitchen = self.kitchen(slot=[])
        self.assertEqual(self.prepare(kitchen, 4), (4, None))
        self.assertEqual(kitchen.runs, [(FakeKitchen.PLUS, 3)])  # the stack's click put in 1, "+" the other 3
        # The game drops a click of a run: the next run asks for what is still missing.
        kitchen = self.kitchen(slot=[])
        real, dropped = kitchen.press, [1]

        def press(observation, point, times, *, interval=0.12):
            short = times - dropped[0]
            dropped[0] = 0
            kitchen.runs.append(("asked", times))
            return real(observation, point, short, interval=interval)

        kitchen.press = press
        self.assertEqual(self.prepare(kitchen, 4), (4, None))
        self.assertEqual([times for label, times in kitchen.runs if label == "asked"], [3, 1])
        self.assertIn("选料连点「+」后槽位里是 3 个，要 4 个，补点第 2 轮。", kitchen.logs)

    def test_each_walk_of_the_list_waits_for_it_to_hold_still_first(self):
        kitchen = self.kitchen(slot=[])
        self.assertEqual(self.prepare(kitchen, 2), (2, None))
        self.assertGreaterEqual(kitchen.settles, 2)  # the survey and the fill each walk the list


class CookWithChoicesTest(unittest.TestCase):
    BLUE, SALMON1, PERCH = ChooseIngredientTest.BLUE, ChooseIngredientTest.SALMON1, ChooseIngredientTest.PERCH

    def kitchen(self, salmon):
        return FakeKitchen({self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON1: ("鲑鱼", 1, 0, salmon),
                            self.PERCH: ("黄脚立", 1, 0, 40)}, [self.BLUE] * 5, [self.PERCH] * 5)

    def test_the_list_is_opened_once_while_the_stack_lasts_and_checked_before_each_start(self):
        kitchen = self.kitchen(20)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=12, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, run.portions, macros.batches), ("portions_reached", 12, [5, 5, 2]))
        self.assertEqual(kitchen.opened, 1)
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 8)

    def test_a_target_above_the_stock_is_refused(self):
        kitchen = self.kitchen(9)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=10, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))
        self.assertIn("只有 9 个", run.notes[-1])

    def test_without_a_target_it_cooks_the_stock_and_stops(self):
        kitchen = self.kitchen(7)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, macros.batches), ("ingredients_exhausted", [5, 2]))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 0)

    def test_a_star_limit_cooks_only_the_stock_within_it(self):
        kitchen = self.kitchen(20)
        kitchen.stacks[ChooseIngredientTest.SALMON3] = ["鲑鱼", 3, 0, 30]
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, max_stars=2, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, sum(macros.batches)), ("ingredients_exhausted", 20))
        self.assertEqual(kitchen.stacks[ChooseIngredientTest.SALMON3][3], 30)

    def test_without_a_target_it_cooks_down_to_the_reserve(self):
        kitchen = self.kitchen(20)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=[ChooseIngredientTest().keep(8)])
        self.assertEqual((run.stop_reason, macros.batches), ("ingredients_exhausted", [5, 5, 2]))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 8)

    def test_a_target_within_the_reserve_is_cooked_and_one_beyond_refused(self):
        kitchen = self.kitchen(20)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=10, wait_for_menu=False, choices=[ChooseIngredientTest().keep(10)])
        self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 10))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 10)
        macros = KitchenMacros(self.kitchen(20))
        run = macros.cook(max_portions=10, wait_for_menu=False, choices=[ChooseIngredientTest().keep(11)])
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))
        self.assertIn("要保留 11 个，只能用 9 个", run.notes[-1])

    def test_a_slot_that_no_longer_shows_the_choice_stops_the_dish(self):
        kitchen = self.kitchen(20)
        macros = KitchenMacros(kitchen)
        original = kitchen.cook

        def cook_and_swap(batch):
            original(batch)
            kitchen.slot[:] = [self.BLUE] * len(kitchen.slot)  # the game put its own choice back

        kitchen.cook = cook_and_swap
        slots = macros.slots
        assert slots is not None
        real, calls = slots.seen, [0]

        def seen(plan, observation):
            calls[0] += 1
            found = real(plan, observation)
            # From the second round on, the slot surely shows the game's own choice at the check.
            return found if calls[0] == 1 else dataclasses.replace(found, icon=SlotIcon("蓝带荷包鱼", 0.9, 0.3))

        slots.seen = seen  # type: ignore[method-assign]
        run = macros.cook(max_portions=10, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 1))
        self.assertEqual(calls[0], 2)  # surely another ingredient: no second look
        # The failure record keeps the picture with what each chosen slot was taken for.
        reason, details = kitchen.records[-1]
        self.assertEqual(reason, "开火前槽位里的食材和指定的不一致")
        self.assertEqual(details["slots"][0]["want"], "鲑鱼")
        self.assertEqual((details["slots"][0]["seen"], details["slots"][0]["sure"]), ("蓝带荷包鱼", True))
        self.assertTrue(any("第 1 格指定「鲑鱼」，认出的是「蓝带荷包鱼」" in text for text in kitchen.logs), kitchen.logs)

    def test_a_slot_icon_one_picture_cannot_tell_is_looked_at_again(self):
        """An unsure icon (the right name, not by enough) gets up to two more pictures; one that
        reads surely lets the round go, three unsure ones stop it with the failure record."""
        for unsure, stops in ((1, False), (3, True)):
            with self.subTest(unsure=unsure):
                kitchen = self.kitchen(20)
                macros = KitchenMacros(kitchen)
                slots = macros.slots
                assert slots is not None
                real, calls = slots.seen, [0]

                def seen(plan, observation, real=real, calls=calls, unsure=unsure):
                    calls[0] += 1
                    found = real(plan, observation)
                    blurry = SlotIcon("鲑鱼", 0.7, 0.03, ranking=(("鲑鱼", 0.7), ("黄脚立", 0.67)))
                    return dataclasses.replace(found, icon=blurry) if calls[0] <= unsure else found

                slots.seen = seen  # type: ignore[method-assign]
                run = macros.cook(max_portions=5, wait_for_menu=False, choices=[ChooseIngredientTest.CHOICE])
                if stops:
                    self.assertEqual((run.stop_reason, run.rounds, calls[0]), ("ingredient_choice_failed", 0, 3))
                    _, details = kitchen.records[-1]
                    self.assertEqual((details["slots"][0]["seen"], details["slots"][0]["sure"]), ("鲑鱼", False))
                    self.assertEqual((details["rechecks"], details["slots"][0]["ranking"]),
                                     (2, [("鲑鱼", 0.7), ("黄脚立", 0.67)]))
                    self.assertTrue(any("认不准（最像「鲑鱼」0.70、「黄脚立」0.67）" in text for text in kitchen.logs))
                else:
                    self.assertEqual((run.stop_reason, run.rounds), ("portions_reached", 1))
                    self.assertTrue(any("再看一帧确认（1/2）" in text for text in kitchen.logs), kitchen.logs)

    # One ingredient chosen for both slots: each portion takes one from each slot.
    def shared(self, salmon, keep=0, remaining=False):
        kitchen = FakeKitchen({self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON1: ("鲑鱼", 1, 0, salmon),
                               self.PERCH: ("黄脚立", 1, 0, 40)}, [self.BLUE] * 5, [self.PERCH] * 5,
                              remaining=remaining)
        base = ChooseIngredientTest.CHOICE
        reserve = keep if isinstance(keep, Reserve) else Reserve(total=keep)
        return kitchen, [SlotChoice(index, "鲑鱼", base.candidates, base.tabs, reserve) for index in (0, 1)]

    def test_a_shared_ingredient_never_cooks_into_its_reserve(self):
        # 10 salmon, keep 6: 4 usable, so 2 portions (2 in each slot), not 4 from each.
        kitchen, choices = self.shared(10, keep=6)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, macros.batches), ("ingredients_exhausted", [2]))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 6)
        # The bar read 2 on the last picture before the one click, and 2 were counted once.
        self.assertEqual((kitchen.starts, run.portions, run.rounds), (1, 2, 1))

    def test_a_shared_ingredient_is_split_between_its_slots(self):
        # 4 salmon make 2 portions; the first slot must not take all 4 and leave the second empty.
        kitchen, choices = self.shared(4)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, macros.batches), ("ingredients_exhausted", [2]))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 0)

    def test_a_shared_ingredient_keeps_the_rounds_first_count_when_the_list_shows_what_is_left(self):
        # Some stacks show what no slot holds yet: after the first slot takes 4 of 8, the second
        # slot's list reads 4. The round goes by the 8 read first.
        kitchen, choices = self.shared(8, remaining=True)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, macros.batches), ("ingredients_exhausted", [4]))
        self.assertEqual(kitchen.stacks[self.SALMON1][3], 0)
        kitchen, choices = self.shared(8, remaining=True)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=4, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, run.portions, macros.batches), ("portions_reached", 4, [4]))
        kitchen, choices = self.shared(7, remaining=True)
        run = KitchenMacros(kitchen).cook(max_portions=4, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))
        self.assertIn("只有 7 个", run.notes[-1])


class LaterRoundsTest(unittest.TestCase):
    """Rounds after the first, when the slots already hold the chosen ingredient again (the game
    refills them from the same stacks). The list may show every unit of a stack, or only what no
    slot holds (``remaining``): either way the units in the slots must not be taken off twice."""

    BLUE, SALMON1, SALMON3, PERCH = (ChooseIngredientTest.BLUE, ChooseIngredientTest.SALMON1,
                                     ChooseIngredientTest.SALMON3, ChooseIngredientTest.PERCH)

    def shared(self, salmon, remaining, reserve=Reserve()):
        return CookWithChoicesTest().shared(salmon, keep=reserve, remaining=remaining)

    def test_two_slots_of_one_ingredient_cook_it_all(self):
        # 20 1★ salmon in both slots: 10 portions. Shown as what is left, the second round's list
        # read 0 (both slots refilled) and the dish stopped after 5.
        for remaining in (False, True):
            with self.subTest(remaining=remaining):
                kitchen, choices = self.shared(20, remaining)
                macros = KitchenMacros(kitchen)
                run = macros.cook(max_portions=0, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.portions, macros.batches), ("ingredients_exhausted", 10, [5, 5]))
                self.assertEqual(kitchen.stacks[self.SALMON1][3], 0)
                kitchen, choices = self.shared(20, remaining)
                run = KitchenMacros(kitchen).cook(max_portions=10, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 10))
                kitchen, choices = self.shared(20, remaining)
                run = KitchenMacros(kitchen).cook(max_portions=11, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))  # still refused

    def test_one_slot_with_a_target_up_to_its_stock(self):
        # 7 1★ and 10 3★: 17 portions. The second round's list leaves out the 2 1★ the slot holds.
        for remaining in (False, True):
            with self.subTest(remaining=remaining):
                kitchen = FakeKitchen({self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON1: ("鲑鱼", 1, 0, 7),
                                       self.SALMON3: ("鲑鱼", 3, 0, 10), self.PERCH: ("黄脚立", 1, 0, 40)},
                                      [self.BLUE] * 5, [self.PERCH] * 5, remaining=remaining)
                run = KitchenMacros(kitchen).cook(max_portions=17, wait_for_menu=False,
                                                  choices=[ChooseIngredientTest.CHOICE])
                self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 17))
                self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON3][3]), (0, 0))

    def test_a_reserve_per_star_level_holds_over_every_round(self):
        # 1★ 10 keeping 4, and 2★ 10, in both slots: 16 usable, 8 portions, 4 1★ left.
        reserve = Reserve((0, 4, 0, 0), (1, 2))
        for remaining in (False, True):
            with self.subTest(remaining=remaining):
                kitchen = StarReserveTest().kitchen(one=10, two=10, remaining=remaining)
                choices = [StarReserveTest().choice(reserve, index) for index in (0, 1)]
                run = KitchenMacros(kitchen).cook(max_portions=0, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.portions), ("ingredients_exhausted", 8))
                self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[StarReserveTest.SALMON2][3]), (4, 0))

    def test_an_old_reserve_holds_over_every_round(self):
        # 20 salmon keeping 6 of all stars together, in both slots: 7 portions, 6 left.
        for remaining in (False, True):
            with self.subTest(remaining=remaining):
                kitchen, choices = self.shared(20, remaining, Reserve(total=6))
                run = KitchenMacros(kitchen).cook(max_portions=0, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.portions), ("ingredients_exhausted", 7))
                self.assertEqual(kitchen.stacks[self.SALMON1][3], 6)


class StarReserveTest(unittest.TestCase):
    """A reserve per star level, and a star range of the ingredient's own, at the stove."""

    BLUE, SALMON1, SALMON2, SALMON3, PERCH = (ChooseIngredientTest.BLUE, ChooseIngredientTest.SALMON1, (272, 265),
                                              ChooseIngredientTest.SALMON3, ChooseIngredientTest.PERCH)

    def kitchen(self, one=10, two=0, three=0, **kwargs):
        stacks = {self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON1: ("鲑鱼", 1, 0, one),
                  self.SALMON2: ("鲑鱼", 2, 0, two), self.SALMON3: ("鲑鱼", 3, 0, three),
                  self.PERCH: ("黄脚立", 1, 0, 40)}
        return FakeKitchen(stacks, [self.BLUE] * 5, [self.PERCH] * 5, **kwargs)

    def choice(self, reserve, index=0):
        base = ChooseIngredientTest.CHOICE
        return SlotChoice(index, "鲑鱼", base.candidates, base.tabs, reserve)

    def test_only_1_star_keeping_4_of_10_uses_6(self):
        kitchen = self.kitchen(one=10, three=10)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=[self.choice(Reserve((0, 4, 0, 0), (1,)))])
        self.assertEqual((run.stop_reason, sum(macros.batches)), ("ingredients_exhausted", 6))
        self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON3][3]), (4, 10))

    def test_a_reserve_of_another_level_does_not_touch_1_star_only(self):
        # However much of 2★ is kept, and however little there is of it, 1★ only still gives 6.
        for keep in (0, 50, 999):
            with self.subTest(keep=keep):
                kitchen = self.kitchen(one=10, two=3)
                macros = KitchenMacros(kitchen)
                run = macros.cook(max_portions=6, wait_for_menu=False,
                                  choices=[self.choice(Reserve((0, 4, keep, 0), (1,)))])
                self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 6))
                self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON2][3]), (4, 3))

    def test_nothing_usable_stops_and_names_the_star_level(self):
        kitchen = self.kitchen(one=207, three=40)
        run = KitchenMacros(kitchen).cook(max_portions=0, wait_for_menu=False,
                                          choices=[self.choice(Reserve((0, 300, 0, 0), (1,)))])
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))
        self.assertIn("「鲑鱼」只用 1★：1★ 共 207 个、留 300 个、可用 0 个，没有可以用的了", run.notes[-1])
        self.assertEqual(kitchen.slot, [self.BLUE] * 5)  # the game's choice is left in place
        # With a target the short level is named too.
        run = KitchenMacros(self.kitchen(one=10, two=10)).cook(
            max_portions=8, wait_for_menu=False, choices=[self.choice(Reserve((0, 4, 9, 0), (1, 2)))])
        self.assertEqual((run.stop_reason, run.rounds), ("ingredient_choice_failed", 0))
        self.assertIn("只用 1★、2★：1★ 共 10 个、留 4 个、可用 6 个；2★ 共 10 个、留 9 个、可用 1 个，只能用 7 个", run.notes[-1])

    def test_each_level_fills_from_the_fewest_stars_up_to_its_reserve(self):
        # 1★ gives 6 above its reserve, then 2★ the rest; 3★ is outside the task's range of 2★ and below.
        kitchen = self.kitchen(one=10, two=10, three=10)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=10, max_stars=2, wait_for_menu=False, choices=[self.choice(Reserve((0, 4, 0, 0)))])
        self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 10))
        self.assertEqual([kitchen.stacks[center][3] for center in (self.SALMON1, self.SALMON2, self.SALMON3)], [4, 6, 10])

    def test_the_ingredients_own_range_replaces_the_tasks(self):
        kitchen = self.kitchen(one=10, three=10)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, max_stars=1, wait_for_menu=False, choices=[self.choice(Reserve(stars=(3,)))])
        self.assertEqual((run.stop_reason, sum(macros.batches)), ("ingredients_exhausted", 10))
        self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON3][3]), (10, 0))

    def test_slots_sharing_an_ingredient_never_take_the_same_units_of_a_level(self):
        # 1★ 10 keeping 4 and 2★ 10: 16 usable, 8 portions. A list that does not show what the first
        # slot took must not let the second slot take 1★ again: it gets the one 1★ left and 2★.
        reserve = Reserve((0, 4, 0, 0), (1, 2))
        choices = [self.choice(reserve, 0), self.choice(reserve, 1)]
        for remaining in (False, True):
            with self.subTest(remaining=remaining):
                kitchen = self.kitchen(one=10, two=10, remaining=remaining)
                run = KitchenMacros(kitchen).cook(max_portions=5, wait_for_menu=False, choices=choices)
                self.assertEqual((run.stop_reason, run.portions), ("portions_reached", 5))
                self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON2][3]), (4, 6))
        kitchen = self.kitchen(one=10, two=10)
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=0, wait_for_menu=False, choices=choices)
        self.assertEqual((run.stop_reason, run.portions, sum(macros.batches)), ("ingredients_exhausted", 8, 8))
        self.assertEqual((kitchen.stacks[self.SALMON1][3], kitchen.stacks[self.SALMON2][3]), (4, 0))

    def test_a_stack_without_stars_is_not_used_when_its_level_cannot_be_told(self):
        kitchen = self.kitchen(one=2)
        kitchen.stacks[(272, 265)] = ["鲑鱼", 0, 0, 10]  # no stars read
        placed, problem = SlotMacros(kitchen, kitchen).prepare(SlotPlan(self.choice(Reserve((0, 1, 0, 0)))), 5)
        self.assertEqual((placed, problem), (1, None))
        self.assertEqual(kitchen.slot, [self.SALMON1])
        kitchen = self.kitchen(one=2)
        kitchen.stacks[(272, 265)] = ["鲑鱼", 0, 0, 10]
        self.assertEqual(SlotMacros(kitchen, kitchen).prepare(SlotPlan(self.choice(Reserve(total=1))), 5), (5, None))

    def test_a_count_the_reserve_of_a_level_needs_must_read(self):
        kitchen = self.kitchen(one=10, two=10)
        kitchen.stacks[ChooseIngredientTest.SALMON_GOLD] = ["鲑鱼", 2, 3, None]  # a 2★ gold stack, count unread
        prepare = SlotMacros(kitchen, kitchen).prepare
        placed, problem = prepare(SlotPlan(self.choice(Reserve((0, 0, 1, 0)))), 5, 1)
        self.assertEqual(placed, 0)
        self.assertIn("读不清「鲑鱼」2★ 每一格的库存数量，无法核对这一级要保留的 1 个", problem)
        # Only 1★ is kept: the 2★ count is not needed.
        self.assertEqual(prepare(SlotPlan(self.choice(Reserve((0, 1, 0, 0)))), 5, 1), (5, None))


class PlanChoicesTest(unittest.TestCase):
    def test_material_ids_become_slot_choices(self):
        recipes = Recipes.load()
        slots = recipes.slots["时鱼汤"]
        fish = next(mid for mid, name in recipes.materials.items() if name == slots[0][0])
        entries, _ = parse_plan([{"recipe": "时鱼汤", "portions": 7, "materials": [fish, None]},
                                 {"recipe": "天然沙拉", "portions": 2, "materials": ["999999"]}], recipes, 0)
        accepts = tuple(dict.fromkeys(slots[0]))
        self.assertEqual(entries[0].choices,
                         (SlotChoice(0, slots[0][0], accepts, tuple((name, recipes.tab(name)) for name in accepts)),))
        self.assertEqual(entries[0].choices[0].tab(slots[0][0]), 3)  # 水生生物
        self.assertEqual(entries[1].choices, ())
        self.assertEqual((entries[0].unknown, entries[1].unknown), ((), (0,)))

    def test_the_workbench_reserve_goes_by_material_id(self):
        recipes = Recipes.load()
        fish = next(mid for mid, name in recipes.materials.items() if name == "鲑鱼")
        keep, notes = parse_reserve({fish: 6, "香菇": "3", "平菇": 0, "999999": 2, "x": "y"}, recipes)
        self.assertEqual(keep, {"鲑鱼": Reserve(total=6), "香菇": Reserve(total=3)})
        self.assertEqual(notes, ["保留数量里有 2 种食材认不出，已忽略"])
        entries, _ = parse_plan([{"recipe": "时鱼汤", "portions": 7, "materials": [fish, None]}], recipes, 0, keep=keep)
        self.assertEqual([(choice.name, choice.reserve) for choice in entries[0].choices], [("鲑鱼", Reserve(total=6))])


class OptionValueTest(unittest.TestCase):
    """The task options' JSON text: the same list and mapping the workbench tab sends."""

    @classmethod
    def setUpClass(cls):
        cls.recipes = Recipes.load()
        cls.ids = {name: mid for mid, name in cls.recipes.materials.items()}

    def plan(self):
        soup = self.recipes.slots["时鱼汤"]
        return [{"recipe": "时鱼汤", "portions": 8, "materials": [self.ids[soup[0][0]], None]},
                {"recipe": "菌菇汤", "portions": 0, "materials": [None, None], "target": "unlock"},
                {"recipe": "天然沙拉", "portions": 3, "materials": []}]

    def test_json_text_reads_as_the_workbench_list(self):
        reserve = {self.ids["鲑鱼"]: 10, self.ids["香菇"]: 0}
        keep, keep_notes = parse_reserve(json.dumps(reserve), self.recipes)
        self.assertEqual((keep, keep_notes), parse_reserve(reserve, self.recipes))
        self.assertEqual(keep, {"鲑鱼": Reserve(total=10)})  # 0 keeps nothing
        notes: list[str] = []
        entries, unknown = parse_plan(json.dumps(self.plan(), ensure_ascii=False), self.recipes, 0, keep=keep, notes=notes)
        self.assertEqual((entries, unknown, notes), (*parse_plan(self.plan(), self.recipes, 0, keep=keep), []))
        self.assertEqual([(entry.recipe, entry.portions, entry.unlock, len(entry.choices)) for entry in entries],
                         [("时鱼汤", 8, False, 1), ("菌菇汤", 0, True, 0), ("天然沙拉", 3, False, 0)])

    def test_empty_and_unreadable_values(self):
        self.assertEqual(parse_plan("[]", self.recipes, 0), ([], []))
        self.assertEqual(parse_plan(" ", self.recipes, 0), ([], []))
        self.assertEqual(parse_reserve("{}", self.recipes), ({}, []))
        for raw in ('[{"recipe": "时鱼汤"', '{"recipe": "时鱼汤"}'):
            notes: list[str] = []
            self.assertEqual(parse_plan(raw, self.recipes, 0, notes=notes), ([], []))
            self.assertEqual(notes, ["菜谱清单的内容读不出来，已忽略"])
        for raw in ("{", "[]"):
            self.assertEqual(parse_reserve(raw, self.recipes), ({}, ["保留数量的内容读不出来，已忽略"]))

    def test_an_unreadable_list_cooks_nothing(self):
        stove = FakeStove({}, {})
        with patch("maapetit.agent.next.l4.cooking_auto_cook.run_single") as single:
            self.assertFalse(auto_cook_task(parts(FakeCatalog(), stove), {"plan": '[{"recipe": '}))
        single.assert_not_called()
        self.assertEqual((stove.cooked, stove.logs), ([], ["菜谱清单的内容读不出来，没有做菜。请在任务选项里清空菜谱清单后重新添加。"]))

    def run_task(self, params):
        """``auto_cook_task`` with nothing cooked: which of the two runs it would start."""
        class Catalog(FakeCatalog):
            @contextlib.contextmanager
            def overlay(self):
                yield lambda *args, **kwargs: None

        class Stove(FakeStove):
            ready = True

        stove = Stove({}, {})
        with patch("maapetit.agent.next.l4.cooking_auto_cook.run_single",
                   return_value=CookRun(stop_reason="ingredients_exhausted")) as single, \
                patch("maapetit.agent.next.l4.cooking_auto_cook.run_plan",
                      side_effect=lambda *args, **kwargs: args[6]) as plan, \
                patch("maapetit.agent.telemetry.record_task_metrics"):
            done = auto_cook_task(parts(Catalog(), stove), params)
        return done, single.called, plan.called, stove.logs

    def test_an_unreadable_reserve_cooks_nothing(self):
        plan = json.dumps(self.plan(), ensure_ascii=False)
        for reserve in ("{", '{"x": 1', "[]", '[{"a": 1}]', 7, "鲑鱼 五个", "鲑鱼*5，香菇"):
            for raw_plan in (plan, ""):
                with self.subTest(reserve=reserve, plan=bool(raw_plan)):
                    done, single, planned, logs = self.run_task({"plan": raw_plan, "reserve": reserve})
                    self.assertEqual((done, single, planned), (False, False, False))
                    self.assertTrue(any("没有做菜" in text for text in logs), logs)
        for reserve in ("", "{}", None, "鲑鱼*5", {self.ids["鲑鱼"]: 2, "999999": 1}):
            with self.subTest(reserve=reserve):
                self.assertEqual(self.run_task({"plan": plan, "reserve": reserve})[:3], (True, False, True))

    def test_a_list_with_nothing_to_cook_never_cooks_the_selected_dish(self):
        for raw in ('[{"recipe": "不存在的菜", "portions": 3}]', '[{"x": 1}]', [{"recipe": "不存在的菜"}],
                    "不存在的菜*3", "，，"):
            with self.subTest(plan=raw):
                done, single, planned, logs = self.run_task({"plan": raw})
                self.assertEqual((done, single, planned), (False, False, False))
                self.assertIn("菜谱清单里没有能做的菜，没有做菜。请检查清单里的菜名。", logs)
        for raw in (None, "", "  ", "[]", []):
            with self.subTest(plan=raw):
                self.assertEqual(self.run_task({"plan": raw})[:3], (True, True, False))

    def test_the_task_options_reach_the_agent_with_unlock_first(self):
        """What the pipeline hands over from the task flow: the node's defaults with each option's
        override filled in, the list and the reserve as JSON text."""
        tasks = json.loads((ROOT / "tasks" / "Cooking.json").read_text(encoding="utf-8"))
        pipeline = json.loads((ROOT / "resource" / "pipeline" / "common.json").read_text(encoding="utf-8"))
        values = {"plan": json.dumps(self.plan(), ensure_ascii=False),
                  "reserve": json.dumps({self.ids["鲑鱼"]: {"stars": [1], "keep": {"1": 4, "2": 0}}})}
        params = dict(pipeline["MaaPetit_AutoCookNext"]["custom_action_param"])
        scope = next(case for case in tasks["option"]["AutoCookNext_Scope"]["cases"] if case["name"] == "plan")
        params.update(scope["pipeline_override"]["MaaPetit_AutoCookNext"]["custom_action_param"])
        for name in scope["option"]:
            option = tasks["option"][name]
            override = (option.get("pipeline_override") or next(
                case for case in option["cases"] if case["name"] == option["default_case"])["pipeline_override"])
            for key, value in override["MaaPetit_AutoCookNext"]["custom_action_param"].items():
                params[key] = values[key] if value == "{" + key + "}" else value

        class Catalog(FakeCatalog):
            @contextlib.contextmanager
            def overlay(self):
                yield lambda *args, **kwargs: None

        class Stove(FakeStove):
            ready = True

        seen = {}

        def capture(catalog, stove, show, settings, plan, recipes, result, *, unlocker=None, keep=None,
                    proficiency=None, account=None):
            seen.update(plan=plan, unlocker=unlocker, keep=keep, proficiency=proficiency)
            return result

        unlocker = object()
        with patch("maapetit.agent.next.l4.cooking_auto_cook.run_plan", capture), \
                patch("maapetit.agent.next.l4.cooking_auto_cook._unlocker", return_value=unlocker), \
                patch("maapetit.agent.telemetry.record_task_metrics"):
            self.assertTrue(auto_cook_task(parts(Catalog(), Stove({}, {}), object()), params))
        self.assertEqual([(entry.recipe, entry.unlock) for entry in seen["plan"]],
                         [("时鱼汤", False), ("菌菇汤", True), ("天然沙拉", False)])
        self.assertIs(seen["unlocker"], unlocker)
        self.assertEqual(seen["keep"], {"鲑鱼": Reserve((0, 4, 0, 0), (1,))})
        self.assertTrue(callable(seen["proficiency"]))


class ReserveFormatTest(unittest.TestCase):
    """The reserve per ingredient and star level, as the workbench and the task option send it."""

    @classmethod
    def setUpClass(cls):
        cls.recipes = Recipes.load()
        cls.ids = {name: mid for mid, name in cls.recipes.materials.items()}

    def test_per_star_level_with_a_star_range_of_its_own(self):
        raw = {self.ids["青鱼"]: {"stars": [1], "keep": {"1": 4, "2": 0, "3": 6}},
               self.ids["鲑鱼"]: {"keep": {"2": 3}},  # no range of its own: the task's
               self.ids["苹果"]: {"keep": {"0": 5}},  # no star levels: kept under "0"
               self.ids["草鱼"]: {"stars": [2, 1, 2]}}
        keep, notes = parse_reserve(raw, self.recipes)
        self.assertEqual(keep, {"青鱼": Reserve((0, 4, 0, 6), (1,)), "鲑鱼": Reserve((0, 0, 3, 0)),
                                "苹果": Reserve((5, 0, 0, 0)), "草鱼": Reserve(stars=(1, 2))})
        self.assertEqual(notes, [])
        self.assertEqual(parse_reserve(json.dumps(raw), self.recipes), (keep, notes))  # the option's JSON text

    def test_nothing_to_honour_is_left_out(self):
        keep, notes = parse_reserve({self.ids["青鱼"]: {"keep": {"1": 0}}, self.ids["鲑鱼"]: {},
                                     self.ids["苹果"]: {"keep": {}}, self.ids["草鱼"]: 0}, self.recipes)
        self.assertEqual((keep, notes), ({}, []))

    def test_the_old_format_still_reads_as_every_level_together(self):
        keep, notes = parse_reserve(json.dumps({self.ids["青鱼"]: 300, self.ids["鲑鱼"]: {"keep": {"1": 2}}}),
                                    self.recipes)
        self.assertEqual(keep, {"青鱼": Reserve(total=300), "鲑鱼": Reserve((0, 2, 0, 0))})
        entries, _ = parse_plan([{"recipe": "时鱼汤", "portions": 3, "materials": [self.ids["青鱼"], self.ids["鲑鱼"]]}],
                                self.recipes, 0, keep=keep)
        self.assertEqual([(choice.name, choice.reserve) for choice in entries[0].choices],
                         [("青鱼", Reserve(total=300)), ("鲑鱼", Reserve((0, 2, 0, 0)))])

    def test_the_chosen_slots_log_their_reserve_per_star_level(self):
        keep = {"青鱼": Reserve((0, 4, 0, 0), (1,))}
        entries, _ = parse_plan([{"recipe": "时鱼汤", "portions": 2, "materials": [self.ids["青鱼"], None]}],
                                self.recipes, 0, keep=keep)
        stove = FakeStove({}, {})
        stove.current = "时鱼汤"
        run_plan(FakeCatalog(), stove, lambda *args, **kwargs: None, RunPlanTest.SETTINGS, entries,
                 Recipes({"时鱼汤": "simple"}), keep=keep)
        self.assertIn("「时鱼汤」指定食材：第 1 格用青鱼（只用 1★，1★ 留 4 个）", stove.logs)


class PlanTextTest(unittest.TestCase):
    """The task option's plan text: dishes, portions, and the ingredients in brackets."""

    @classmethod
    def setUpClass(cls):
        cls.recipes = Recipes.load()

    def parse(self, text, keep=None):
        notes = []
        entries, unknown = parse_plan(text, self.recipes, 5, keep=keep, notes=notes)
        return {entry.recipe: (entry.portions, [(c.index, c.name, c.reserve.total) for c in entry.choices])
                for entry in entries}, unknown, notes

    def test_ingredients_go_to_the_first_free_slot_that_takes_them(self):
        plan, unknown, notes = self.parse("菌菇汤*12（香菇，平菇），天然沙拉（香菇）、时鱼汤（自动，鲑鱼）*7；乡蔬小麦面")
        self.assertEqual(plan, {
            "菌菇汤": (12, [(0, "香菇", 0), (1, "平菇", 0)]),
            "天然沙拉": (5, [(1, "香菇", 0)]),  # the first slot takes fruit and flowers only
            "时鱼汤": (7, [(1, "鲑鱼", 0)]),  # 自动 keeps the first slot for the game
            "乡蔬小麦面": (5, []),
        })
        self.assertEqual((unknown, notes), ([], []))

    def test_a_slot_number_pins_an_ingredient_first(self):
        plan, _, notes = self.parse("时鱼汤(鲑鱼, 1:草鱼)，菌菇汤【第2格=平菇】")
        self.assertEqual(plan["时鱼汤"], (5, [(0, "草鱼", 0), (1, "鲑鱼", 0)]))
        self.assertEqual(plan["菌菇汤"], (5, [(1, "平菇", 0)]))
        self.assertEqual(notes, [])

    def test_traditional_glyphs_and_the_reserve(self):
        keep, notes = parse_reserve("鮭魚*10，香菇 3、草魚：2", self.recipes)
        self.assertEqual((keep, notes), ({"鲑鱼": Reserve(total=10), "香菇": Reserve(total=3), "草鱼": Reserve(total=2)}, []))
        plan, _, _ = self.parse("時魚湯（鮭魚），菌菇湯*2（香菇）", keep)
        self.assertEqual(plan, {"时鱼汤": (5, [(0, "鲑鱼", 10)]), "菌菇汤": (2, [(0, "香菇", 3)])})

    def test_every_item_that_cannot_be_read_is_named(self):
        plan, unknown, notes = self.parse(
            "天然沙拉（苹果，3:李子，鲑鱼，1:李子，苹果果），不存在的菜（香菇），菌菇汤*2，菌菇汤*9（香菇）\n"
            "时鱼汤（鲑鱼，鲑鱼，鲑鱼")
        self.assertEqual(plan["天然沙拉"], (5, [(0, "李子", 0)]))
        self.assertEqual(plan["菌菇汤"], (2, []))
        self.assertEqual(plan["时鱼汤"], (5, [(0, "鲑鱼", 0), (1, "鲑鱼", 0)]))
        self.assertEqual(unknown, ["不存在的菜（香菇）"])
        for text in ("只有 2 个槽位，括号里的「3:李子」已忽略",
                     "能放「苹果」的槽位都已经指定了，括号里的「苹果」已忽略",
                     "没有能放「鲑鱼」的槽位，括号里的「鲑鱼」已忽略",
                     "括号里的「苹果果」不是食材名",
                     "「菌菇汤」出现了不止一次，只按第一次写的做，「菌菇汤*9（香菇）」已忽略",
                     "「时鱼汤（鲑鱼，鲑鱼，鲑鱼」少了右括号",
                     "「时鱼汤」能放「鲑鱼」的槽位都已经指定了"):
            with self.subTest(text=text):
                self.assertTrue(any(text in note for note in notes), notes)

    def test_reserve_text_that_cannot_be_read_is_named(self):
        keep, notes = parse_reserve("鲑鱼x1000，平菇，不存在8，香菇*0", self.recipes)
        self.assertEqual(keep, {"鲑鱼": Reserve(total=999)})
        self.assertEqual(notes, ["保留数量里的「平菇」没写保留几个，已忽略", "保留数量里的「不存在8」认不出是哪种食材，已忽略"])
        self.assertEqual(parse_reserve(None, self.recipes), ({}, []))

    def test_the_log_says_where_a_reserve_does_not_reach(self):
        logs: list[str] = []
        keep = {"鲑鱼": Reserve((0, 4, 0, 6), (1,)), "香菇": Reserve((2, 0, 0, 0)), "青鱼": Reserve(total=3)}
        entries, _ = parse_plan("时鱼汤（鲑鱼）", self.recipes, 0, keep=keep)
        log_reserve(logs.append, keep, entries)
        self.assertIn("鲑鱼：只用 1★，1★ 留 4 个、3★ 留 6 个；香菇：留 2 个；青鱼：所有星级合计留 3 个", logs[0])
        self.assertIn("「青鱼」的保留数量是旧格式", logs[1])
        self.assertIn("「香菇」、「青鱼」没有在清单里指定给槽位", logs[2])


class PickerDetectorsTest(unittest.TestCase):
    """The picker's detectors on drawn stand-ins for the recorded screens."""

    ICONS = ROOT / "resource" / "data" / "cuisine_ingredient_icons.npz"

    class Ops:
        stopped = False

        def __init__(self, text):
            self.text = text

        def read(self, image, roi, **kwargs):
            return [TextHit(self.text, 0.9)] if self.text else []

    def picker(self, text=""):
        from maapetit.agent.next.l2.cooking_picker import IngredientPicker
        from maapetit.agent.next.l2 import ingredient_pictures
        return IngredientPicker(self.Ops(text), None, ingredient_pictures(self.ICONS))  # type: ignore[arg-type]

    def test_a_stack_the_list_reading_misses_is_named_by_its_whole_icon(self):
        from maapetit.agent.next.l2.cooking_picker import SlotIcon
        picker = self.picker()
        base = "maapetit.agent.next.l2.cooking_picker."
        with patch(base + "cell_centers", return_value=[(0, (204, 300), None)]), \
                patch(base + "identify", return_value=None), patch(base + "stack_stars", return_value=1), \
                patch.object(picker, "slot_icon", return_value=SlotIcon("青鱼", 0.9, 0.3)) as whole:
            vivid = np.random.default_rng(2).integers(0, 255, (720, 1280, 3), dtype=np.uint8)
            cells = picker.cells(Observation(vivid), {"青鱼"}, ("青鱼", "草鱼"))
        self.assertEqual([(cell.name, cell.stars) for cell in cells], [("青鱼", 1)])  # no badge over it
        whole.assert_called_once()
        with patch(base + "cell_centers", return_value=[(0, (204, 300), None)]), \
                patch(base + "identify", return_value=None), \
                patch.object(picker, "slot_icon", return_value=SlotIcon("青鱼", 0.5, 0.3)):
            cells = picker.cells(Observation(vivid), {"青鱼"}, ("青鱼", "草鱼"))
        self.assertEqual([cell.name for cell in cells], [None])  # an unsure match names nothing

    def test_the_slot_list_is_known_by_either_title(self):
        observation = Observation(np.zeros((720, 1280, 3), np.uint8))
        for text, open_ in (("需放入水果", True), ("当前菜谱需要苹果", True), ("开始烹饪", False)):
            with self.subTest(text=text):
                self.assertIs(self.picker(text).is_open(observation), open_)

    def test_the_picked_stack_is_taken_from_its_badge_and_greyed_stacks_are_not_guessed(self):
        # Realtest 2026-12-20, a slot that takes 苹果 alone: the picked 苹果 wears a bright ring the
        # ring search misses, and every other stack is greyed out.
        from maapetit.agent.next.l2.cooking_picker import SlotIcon as Icon
        base = "maapetit.agent.next.l2.cooking_picker."
        frame = np.full((720, 1280, 3), 200, np.uint8)
        rng = np.random.default_rng(1)
        frame[150:190, 113:157] = rng.integers(0, 255, (40, 44, 3), dtype=np.uint8)  # a vivid icon at (135, 172)
        observation = Observation(frame)
        picker = self.picker()
        with patch(base + "cell_centers", return_value=[(0, (340, 171), None)]), \
                patch(base + "minus_centers", return_value=[(135 + 13 - 79 - 20, 172 - 24 - 136)]), \
                patch(base + "identify", side_effect=lambda panel, atlas, center, rank:
                      "苹果" if center == (135, 172) else None), \
                patch(base + "stack_stars", return_value=0), \
                patch.object(picker, "slot_icon", return_value=Icon("苹果", 0.9, 0.9)) as whole:
            cells = picker.cells(observation, {"苹果"}, ("苹果",))
        self.assertEqual([(cell.name, cell.center) for cell in cells], [(None, (340, 171)), ("苹果", (135, 172))])
        whole.assert_not_called()  # (340, 171) is flat grey: greyed out, never matched against 苹果 alone

    def test_a_badge_over_a_stack_the_list_edge_cuts_adds_nothing(self):
        # Review of #955 (6ea900eb): the badge sits at the top right, so a stack whose bottom (and
        # count) the list edge cuts still shows one.
        base = "maapetit.agent.next.l2.cooking_picker."
        observation = Observation(np.full((720, 1280, 3), 200, np.uint8))
        picker = self.picker()
        badge = lambda x, y: (x + 13 - 79 - 20, y - 24 - 136)  # noqa: E731 - the badge over a stack at (x, y)
        with patch(base + "cell_centers", return_value=[(0, (135, 590), "bottom")]), \
                patch(base + "minus_centers", return_value=[badge(135, 590), badge(204, 595)]), \
                patch(base + "identify", return_value="苹果"), patch(base + "stack_stars", return_value=0):
            cells = picker.cells(observation, {"苹果"}, ())
        self.assertEqual(cells, [])  # its cut ring was found; the other one crosses the edge

    def test_slot_icon_names_the_ingredient(self):
        picker = self.picker()
        names = list(picker._icons)[:30]
        for name in names[::6]:
            frame = np.full((720, 1280, 3), (90, 140, 110), np.uint8)
            cv2.circle(frame, (1204, 322), 40, (215, 215, 210), -1)
            icon = cv2.resize(picker._icons[name], (50, 50), interpolation=cv2.INTER_AREA).astype(np.float32)
            alpha = icon[..., 3:4] / 255.0
            region = frame[297:347, 1179:1229].astype(np.float32)
            frame[297:347, 1179:1229] = (icon[..., :3] * alpha + region * (1 - alpha)).astype(np.uint8)
            guess = picker.slot_icon(Observation(frame), (1204, 322), names)
            with self.subTest(name=name):
                self.assertEqual(guess.name, name)
                self.assertTrue(guess.sure, guess)

    @staticmethod
    def slot(icon, size):
        """A cooking-screen slot drawn as recorded: a pale disc in a cream rim, the icon about 58 px
        across at 1280x720, and the swap badge over the icon's upper right."""
        frame = np.full((720, 1280, 3), (90, 140, 110), np.uint8)
        cv2.circle(frame, (1204, 322), 40, (236, 246, 250), -1)
        cv2.circle(frame, (1204, 322), 33, (205, 205, 205), -1)
        picture = cv2.resize(icon, (size, size), interpolation=cv2.INTER_AREA).astype(np.float32)
        alpha = picture[..., 3:4] / 255.0
        top, left = 322 - size // 2, 1204 - size // 2
        region = frame[top:top + size, left:left + size].astype(np.float32)
        frame[top:top + size, left:left + size] = (picture[..., :3] * alpha + region * (1 - alpha)).astype(np.uint8)
        cv2.circle(frame, (1228, 298), 12, (240, 248, 252), -1)
        cv2.ellipse(frame, (1228, 298), (7, 7), 0, 200, 340, (40, 60, 80), 3)
        cv2.ellipse(frame, (1228, 298), (7, 7), 0, 20, 160, (40, 60, 80), 3)
        return frame

    def test_pictures_that_differ_only_in_colour_are_told_apart_at_the_slot_size(self):
        """青鱼 and 草鱼 share one picture in other colours. At the size a cooking-screen slot draws
        its icon, the shape score alone left 青鱼 within 0.08 of 草鱼 or behind it, so a slot the
        task had just filled with 青鱼 failed the check before 开始烹饪 (realtest 2026-12-19)."""
        picker = self.picker()
        fish = Recipes.load().slots["时鱼汤"][0]  # every fish: what the dish's slots accept
        for name in ("青鱼", "草鱼"):
            for size in (55, 57, 59):
                with self.subTest(name=name, size=size):
                    guess = picker.slot_icon(Observation(self.slot(picker._icons[name], size)), (1204, 322), fish)
                    self.assertEqual(guess.name, name)
                    self.assertTrue(guess.sure, guess)
        # The verdict on the screen: the plan's slot shows its choice.
        kitchen = SimpleNamespace(slots=lambda observation, tier: SimpleNamespace(
            slots=[SimpleNamespace(center=(1204, 322), rarity="normal")]))
        plan = SlotPlan(SlotChoice(0, "青鱼", tuple(fish)))
        seen = SlotMacros(kitchen, picker).seen(plan, Observation(self.slot(picker._icons["青鱼"], 57)))  # type: ignore[arg-type]
        self.assertIs(seen.verdict, True)
        self.assertEqual(seen.record()["seen"], "青鱼")

    def test_a_picture_far_from_every_twin_is_not_named_surely(self):
        picker = self.picker()
        icon = picker._icons["青鱼"].copy()
        icon[..., :3] = icon[..., 2::-1]  # the same picture, its blue turned red: neither twin's colour
        guess = picker.slot_icon(Observation(self.slot(icon, 57)), (1204, 322), ("青鱼", "草鱼"))
        self.assertIsNotNone(guess.colour_gap)  # the shapes tied, so colour had to decide
        self.assertFalse(guess.sure, guess)

    def test_slot_counts_and_popup_bar(self):
        self.assertEqual(self.picker("5／3").slot_counts(Observation(np.zeros((720, 1280, 3), np.uint8)), (1204, 322)), (5, 3))
        frame = np.full((720, 1280, 3), (120, 150, 170), np.uint8)
        cv2.circle(frame, (645, 430), 18, (50, 50, 60), -1)
        cv2.line(frame, (636, 430), (654, 430), (255, 255, 255), 4)
        cv2.line(frame, (645, 421), (645, 439), (255, 255, 255), 4)
        cv2.rectangle(frame, (440, 400), (472, 424), (95, 200, 234), -1)
        bar = self.picker("②").popup(Observation(frame))
        self.assertIsNotNone(bar)
        assert bar is not None
        self.assertEqual((bar.plus, bar.minus, bar.count), ((645, 430), (424, 430), 2))
        self.assertIsNone(self.picker().popup(Observation(np.full((720, 1280, 3), (120, 150, 170), np.uint8))))

    def test_popup_bar_across_aspect_ratios_and_rejects_noise(self):
        from maapetit.agent.next.l2.cooking_picker import POPUP_SPAN

        def make_frame(
            sx: float,
            sy: float,
            *,
            dark_disc: bool = True,
            solid_block: bool = False,
            vertical_bar: bool = False,
        ) -> np.ndarray:
            base = np.full((720, 1280, 3), (120, 150, 170), np.uint8)
            if dark_disc:
                cv2.circle(base, (645, 430), 18, (50, 50, 60), -1)
            if solid_block:
                cv2.rectangle(base, (636, 421), (654, 439), (255, 255, 255), -1)
            elif vertical_bar:
                cv2.rectangle(base, (643, 421), (647, 439), (255, 255, 255), -1)
            else:
                cv2.line(base, (636, 430), (654, 430), (255, 255, 255), 4)
                cv2.line(base, (645, 421), (645, 439), (255, 255, 255), 4)
            cv2.rectangle(base, (440, 400), (472, 424), (95, 200, 234), -1)
            if sx == 1.0 and sy == 1.0:
                return base
            matrix = np.array([[sx, 0.0, 0.0], [0.0, sy, 360.0 * (1.0 - sy)]], dtype=np.float32)
            return cv2.warpAffine(base, matrix, (1280, 720), flags=cv2.INTER_AREA, borderMode=cv2.BORDER_REPLICATE)

        cases = (
            ("16:9", 1.0, 1.0),
            ("21:9", 0.744, 1.0),
            ("32:9", 0.50, 1.0),
            ("16:10", 1.0, 0.90),
        )
        for label, sx, sy in cases:
            with self.subTest(aspect=label, sx=sx, sy=sy):
                picker = self.picker("②")
                bar = picker.popup(Observation(make_frame(sx, sy), scales=(sx, sy)))
                self.assertIsNotNone(bar, f"expected popup hit for {label}")
                assert bar is not None
                exp_px = round(645 * sx)
                exp_py = round(360 + (430 - 360) * sy)
                self.assertLessEqual(abs(bar.plus[0] - exp_px), 2)
                self.assertLessEqual(abs(bar.plus[1] - exp_py), 2)
                self.assertEqual(bar.minus, (bar.plus[0] - round(POPUP_SPAN * sx), bar.plus[1]))
                self.assertEqual(bar.count, 2)

                # Non-plus shapes and crosses without a dark disc must be rejected.
                self.assertIsNone(picker.popup(Observation(make_frame(sx, sy, dark_disc=False), scales=(sx, sy))))
                self.assertIsNone(picker.popup(Observation(make_frame(sx, sy, solid_block=True), scales=(sx, sy))))
                self.assertIsNone(picker.popup(Observation(make_frame(sx, sy, vertical_bar=True), scales=(sx, sy))))


class PickerPagingTest(unittest.TestCase):
    """The slot list pages the way the stable edition's 菜谱探索 does (foreground wheel first), and
    only once it holds still; the log says which way moved it."""

    class Ops:
        stopped = False

        def __init__(self, thumbs):
            self.thumbs = list(thumbs)  # the thumb on each picture taken, in order
            self.taken = 0
            self.sent = []
            self.drags = []
            self.logs = []
            self.waits = []

        def observe(self):
            frame = np.zeros((720, 1280, 3), np.uint8)
            frame[0, 0, 0] = min(self.taken, len(self.thumbs) - 1)  # which picture this is
            self.taken += 1
            return Observation(frame)

        def native_wheel(self, x, y, *, delta, basis=None):
            self.sent.append("前台滚轮")
            return SENT

        def wheel(self, x, y, *, dy, ticks, basis=None):
            self.sent.append("滚轮")
            return SENT

        def drag(self, start, end, *, duration_ms, end_hold_ms=0, post_delay=0.22, basis=None):
            self.sent.append("拖动")
            self.drags.append((start[1], end[1]))
            return SENT

        def wait(self, seconds):
            self.waits.append(seconds)

        def log(self, text):
            self.logs.append(text)

    def picker(self, thumbs):
        from maapetit.agent.next.l2 import CookingInventoryVision
        from maapetit.agent.next.l2.cooking_picker import IngredientPicker
        ops = self.Ops(thumbs)
        inventory = CookingInventoryVision(ops, SimpleNamespace())  # type: ignore[arg-type]
        return IngredientPicker(ops, inventory, SimpleNamespace(atlas=None, by_name={})), inventory, ops  # type: ignore[arg-type]

    @staticmethod
    def patched(ops):
        return patch("maapetit.agent.next.l2.cooking_inventory.inventory_thumb",
                     side_effect=lambda panel: ops.thumbs[int(panel[0, 0, 0])])

    def test_the_slot_list_pages_with_the_scrollbar_drag_first(self):
        # Realtest 2026-12-19: neither wheel moved the slot list, the drag did.
        picker, _, ops = self.picker([(140, 250), (190, 300)])
        with self.patched(ops):
            self.assertIsNotNone(picker.scroll(ops.observe()))
        self.assertEqual(ops.sent, ["拖动"])
        self.assertEqual(ops.logs, ["食材列表用拖动滑块翻页（滑块 140 → 190）。"])
        self.assertEqual(picker.pages, 1)

    def test_a_way_that_does_not_move_the_list_is_named_and_the_next_one_kept(self):
        picker, _, ops = self.picker([(140, 250), (140, 250), (140, 250), (140, 250), (190, 300), (190, 300),
                                      (240, 350)])
        with self.patched(ops):
            following = picker.scroll(ops.observe())
            assert following is not None
            picker.scroll(following)
        self.assertEqual(ops.sent, ["拖动", "前台滚轮", "前台滚轮"])  # the way that worked goes first after
        self.assertEqual(ops.logs, ["食材列表拖动滑块没有滚动，换一种方式。", "食材列表用前台滚轮翻页（滑块 140 → 190）。"])

    def test_a_page_seen_before_is_reached_with_one_drag_a_little_higher(self):
        picker, _, ops = self.picker([(300, 360), (196, 256), (196, 256)])
        with self.patched(ops), patch("maapetit.agent.next.l2.cooking_picker.cell_centers", return_value=[]):
            picker.seek(ops.observe(), 200)
        self.assertEqual(ops.drags, [(330, 226)])  # thumb top to 200 less SEEK_MARGIN
        self.assertEqual(picker.pages, 1)
        # Two pages before a page near the top: the thumb is dragged past the top.
        picker, _, ops = self.picker([(300, 360), (140, 200), (140, 200)])
        with self.patched(ops), patch("maapetit.agent.next.l2.cooking_picker.cell_centers", return_value=[]):
            picker.seek(ops.observe(), 200, before=2)
        self.assertEqual(ops.drags, [(330, 135)])
        # A target a few px below is left alone (so short a drag may not register): the walk down meets it.
        picker, _, ops = self.picker([(190, 250)])
        with self.patched(ops):
            picker.seek(ops.observe(), 200)
        self.assertEqual((ops.drags, picker.pages), ([], 0))

    def test_the_list_is_paged_only_once_it_holds_still(self):
        picker, _, ops = self.picker([(150, 260), (141, 251), (140, 250), (140, 250)])
        with self.patched(ops), patch("maapetit.agent.next.l2.cooking_picker.cell_centers", return_value=[]):
            settled = picker.settled(ops.observe())
        self.assertEqual(int(settled.frame[0, 0, 0]), 3)  # the first picture that matched the one before
        self.assertEqual(len(ops.waits), 3)
        self.assertEqual(ops.logs, ["食材列表还在动，等了 2 帧，停下后再翻页。"])
        picker, _, ops = self.picker([(140, 250), (140, 250)])
        with self.patched(ops), patch("maapetit.agent.next.l2.cooking_picker.cell_centers", return_value=[]):
            picker.settled(ops.observe())
        self.assertEqual((len(ops.waits), ops.logs), (1, []))  # still at once: one more look, nothing logged


class RoundKitchen(FakeKitchen):
    """``FakeKitchen`` with the cooking screen's clock, focus and 开始烹饪: a click the game
    ignores leaves the menu up, and ``after_click`` changes what else changes after the first."""

    def __init__(self, *args, after_click=None, click_focus_lost=False, lose_focus_after=None, **kwargs):
        super().__init__(*args, **kwargs)
        self.clock = 0.0
        self.generation = 0
        self.after_click = after_click
        self.click_focus_lost = click_focus_lost
        self.lose_focus_after = lose_focus_after  # waits after the first click until focus changes
        self.waits_since_click = None

    def now(self):
        return self.clock

    def wait(self, seconds):
        self.clock += max(seconds, 0.05)
        if self.waits_since_click is not None:
            self.waits_since_click += 1
            if self.waits_since_click == self.lose_focus_after:
                self.generation += 1

    def observe(self):
        return Observation(np.zeros((720, 1280, 3), np.uint8), validity=self.generation)

    def current(self, observation):
        return observation.validity == self.generation

    def backpack_full(self, observation):
        return False

    def skipper(self, *, screenshots):
        return SimpleNamespace(phase="idle")

    def start(self, observation, button):
        if not self.current(observation):
            return STALE
        self.starts += 1
        if self.starts == 1:
            self.waits_since_click = 0
            if self.after_click is not None:
                self.after_click(self)
        return Command(Sent.SENT, focus_lost=self.click_focus_lost and self.starts == 1)



class StartRetryTest(unittest.TestCase):
    """The retry after a click the menu did not react to goes through the same check as the
    first click, and only when nothing could have happened in between."""

    BLUE, SALMON1, PERCH = ChooseIngredientTest.BLUE, ChooseIngredientTest.SALMON1, ChooseIngredientTest.PERCH

    def cook(self, **kwargs):
        kitchen = RoundKitchen({self.BLUE: ("蓝带荷包鱼", 1, 0, 20), self.SALMON1: ("鲑鱼", 1, 0, 20),
                                self.PERCH: ("黄脚立", 1, 0, 40)}, [self.BLUE] * 5, [self.PERCH] * 5, **kwargs)
        run = StoveMacros(kitchen, slots=SlotMacros(kitchen, kitchen)).cook(max_portions=5, wait_for_menu=False,
                                                        choices=[ChooseIngredientTest.CHOICE])
        return kitchen, run

    def test_a_slot_changed_to_another_ingredient_of_the_same_quality_is_not_clicked_again(self):
        def swap(kitchen):
            kitchen.slot[:] = [self.PERCH] * len(kitchen.slot)  # 黄脚立, as plain as the 鲑鱼

        kitchen, run = self.cook(after_click=swap)
        self.assertEqual((kitchen.starts, run.rounds, run.portions), (1, 0, 0))
        self.assertEqual(run.stop_reason, "ingredient_choice_failed")
        self.assertIn("重试前", run.notes[-1])

    def test_a_batch_changed_before_the_retry_is_not_clicked_again(self):
        def lower(kitchen):
            kitchen.bar -= 1

        kitchen, run = self.cook(after_click=lower)
        self.assertEqual((kitchen.starts, run.rounds, run.portions, run.stop_reason), (1, 0, 0, "quantity_not_set"))

    def test_a_focus_change_after_the_click_leaves_the_result_unknown(self):
        for kwargs in ({"click_focus_lost": True}, {"lose_focus_after": 3}):
            with self.subTest(**kwargs):
                kitchen, run = self.cook(**kwargs)
                self.assertEqual((kitchen.starts, run.rounds, run.portions), (1, 0, 0))
                self.assertEqual(run.stop_reason, "cook_start_unknown")
                self.assertTrue(any("核对实际消耗" in text for text in kitchen.logs), kitchen.logs)

    def test_with_nothing_changed_one_retry_is_still_made(self):
        kitchen, run = self.cook()
        self.assertEqual((kitchen.starts, run.rounds, run.stop_reason), (2, 0, "cook_start_no_response"))


class BadValueTest(unittest.TestCase):
    """A value that is there but wrong ends the task before anything is done in the game; left
    out takes the default, and an explicit 0 keeps its meaning."""

    @classmethod
    def setUpClass(cls):
        cls.recipes = Recipes.load()
        cls.salmon = next(mid for mid, name in cls.recipes.materials.items() if name == "鲑鱼")

    def run_task(self, params):
        return OptionValueTest.run_task(self, params)  # type: ignore[arg-type]

    def test_zero_means_until_used_up_or_only_unlock_and_a_missing_count_the_default(self):
        entries, _ = parse_plan([{"recipe": "时鱼汤", "portions": 0}, {"recipe": "菌菇汤", "portions": 0, "target": "unlock"},
                                 {"recipe": "天然沙拉"}, {"recipe": "乡蔬小麦面", "portions": "4"}], self.recipes, 7)
        self.assertEqual([(entry.recipe, entry.portions, entry.unlock) for entry in entries],
                         [("时鱼汤", 0, False), ("菌菇汤", 0, True), ("天然沙拉", 7, False), ("乡蔬小麦面", 4, False)])
        for params in ({"plan": [{"recipe": "时鱼汤", "portions": 0}]},
                       {"plan": [{"recipe": "菌菇汤", "portions": 0, "target": "unlock"}]},
                       {"plan": [{"recipe": "时鱼汤"}], "reserve": {self.salmon: 0}}):
            with self.subTest(params=params):
                self.assertEqual(self.run_task(params)[:3], (True, False, True))

    def test_a_wrong_count_names_the_dish_or_ingredient_and_does_nothing(self):
        for params, name in (({"plan": [{"recipe": "时鱼汤", "portions": -3}]}, "时鱼汤"),
                             ({"plan": json.dumps([{"recipe": "时鱼汤", "portions": "abc"}])}, "时鱼汤"),
                             ({"plan": [{"recipe": "时鱼汤", "portions": True}]}, "时鱼汤"),
                             ({"plan": [{"recipe": "时鱼汤", "portions": 2}], "reserve": {self.salmon: "bad"}}, "鲑鱼"),
                             ({"plan": "", "reserve": json.dumps({self.salmon: -1})}, "鲑鱼"),
                             ({"max_portions": -2}, "份数")):
            with self.subTest(params=params):
                done, single, planned, logs = self.run_task(params)
                self.assertEqual((done, single, planned), (False, False, False))
                self.assertTrue(any(name in text and "不是 0 或正整数" in text for text in logs), logs)
                self.assertIn("任务选项里有不合法的数量或星级，没有做菜。请在任务选项里改正后重新运行。", logs)

    def test_a_wrong_reserve_per_star_level_names_the_ingredient_and_does_nothing(self):
        fish = self.salmon
        apple = next(mid for mid, name in self.recipes.materials.items() if name == "苹果")
        for reserve, why in (({fish: {"stars": []}}, "「鲑鱼」的星级范围「[]」不对"),
                             ({fish: {"stars": [4]}}, "「鲑鱼」的星级范围「[4]」不对"),
                             ({fish: {"stars": ["1"]}}, "「鲑鱼」的星级范围"),
                             ({fish: {"stars": [True]}}, "「鲑鱼」的星级范围"),
                             ({fish: {"stars": 1}}, "「鲑鱼」的星级范围「1」不对"),
                             ({fish: {"keep": {"1": -1}}}, "「鲑鱼」1★ 的数量「-1」不是 0 或正整数"),
                             ({fish: {"keep": {"2": 1.5}}}, "「鲑鱼」2★ 的数量「1.5」不是 0 或正整数"),
                             ({fish: {"keep": {"3": "x"}}}, "「鲑鱼」3★ 的数量「x」不是 0 或正整数"),
                             ({fish: {"keep": {"4": 1}}}, "「鲑鱼」的星级「4」不对，只能是 1、2、3"),
                             ({fish: {"keep": {"0": 1}}}, "「鲑鱼」的星级「0」不对，只能是 1、2、3"),
                             ({fish: {"keep": [1, 2]}}, "「鲑鱼」的「keep」不是按星级填的个数"),
                             ({apple: {"keep": {"1": 2}}}, "「苹果」的星级「1」不对，没有星级的食材只用「0」"),
                             ({apple: {"stars": [1]}}, "「苹果」没有星级，不能设星级范围")):
            for raw in (reserve, json.dumps(reserve)):
                with self.subTest(reserve=raw):
                    done, single, planned, logs = self.run_task({"plan": [{"recipe": "时鱼汤", "portions": 2}],
                                                                 "reserve": raw})
                    self.assertEqual((done, single, planned), (False, False, False))
                    self.assertTrue(any(why in text for text in logs), logs)
                    self.assertIn("任务选项里有不合法的数量或星级，没有做菜。请在任务选项里改正后重新运行。", logs)


class TaskEndingTest(unittest.TestCase):
    """One place decides the task's result for the selected dish and a plan alike."""

    ENDINGS = {
        "done": ("portions_reached", "max_rounds_reached", "ingredients_exhausted", "daily_proficiency_full",
                 "backpack_full"),
        "skipped": ("hq_warning_modal", "blue_slot", "purple_slot", "gold_slot", "no_slots", "unknown_slot",
                    "ingredient_choice_failed"),
        "failed": ("missing_templates", "cooking_ui_not_found", "cooking_ui_closed", "quantity_not_set",
                   "quantity_unknown", "batch_bar_missing", "cook_start_no_response", "hq_confirm_no_response",
                   "round_timeout", "start_stale"),
        "unknown": ("cook_start_unknown",),
    }

    def test_every_stop_reason_has_one_meaning(self):
        from maapetit.agent.next.l4.cooking_auto_cook import STOP_TEXT, outcome
        classified = {reason: kind for kind, reasons in self.ENDINGS.items() for reason in reasons}
        self.assertEqual(sorted(set(STOP_TEXT) - set(classified)), ["manual_stop"])  # a stop raises TaskStopped
        for reason, kind in classified.items():
            with self.subTest(reason=reason):
                self.assertEqual(outcome(reason), kind)

    def test_the_selected_dish_reports_failed_and_unknown_endings(self):
        for kind, reasons in self.ENDINGS.items():
            for reason in reasons:
                with self.subTest(reason=reason):
                    with patch("maapetit.agent.next.l4.cooking_auto_cook.run_single",
                               return_value=CookRun(rounds=1, stop_reason=reason)):
                        done, _, _, logs = self.run_selected()
                    self.assertEqual(done, kind in ("done", "skipped"))
                    self.assertIn("自动做菜结束" if done else "自动做菜未完成", logs[-1])

    def run_selected(self):
        class Catalog(FakeCatalog):
            @contextlib.contextmanager
            def overlay(self):
                yield lambda *args, **kwargs: None

        class Stove(FakeStove):
            ready = True

        stove = Stove({}, {})
        with patch("maapetit.agent.telemetry.record_task_metrics"):
            done = auto_cook_task(parts(Catalog(), stove), {})
        return done, None, None, stove.logs

    def test_a_plan_whose_next_dish_times_out_keeps_what_was_cooked_and_is_not_completed(self):
        names = list(Recipes.load().category)[:3]

        class Catalog(FakeCatalog):
            @contextlib.contextmanager
            def overlay(self):
                yield lambda *args, **kwargs: None

        class Stove(FakeStove):
            ready = True

        catalog, stove = Catalog(), Stove({}, {names[0]: (2, "portions_reached"), names[1]: (0, "round_timeout")})
        original = catalog.select_dish

        def select(name, category, names_):
            stove.current = name
            return original(name, category, names_)

        catalog.select_dish = select
        with patch("maapetit.agent.telemetry.record_task_metrics") as metrics:
            done = auto_cook_task(parts(catalog, stove), {"plan": [{"recipe": name, "portions": 2} for name in names]})
        self.assertFalse(done)
        self.assertEqual([name for name, _ in stove.cooked], names[:2])  # the timed-out dish is not cooked again
        self.assertIn("自动做菜未完成", stove.logs[-1])
        self.assertIn(f"{names[0]}：2 份", stove.logs[-1])
        self.assertIn(f"{names[1]}：0 份（0 轮），等待结算超时", stove.logs[-1])
        self.assertEqual(metrics.call_args.kwargs["rounds"], 2)

    def test_a_plan_that_goes_on_past_a_failed_dish_is_still_not_completed(self):
        stove = FakeStove({}, {"甲": (0, "hq_confirm_no_response")})
        result = RunPlanTest().run_plan([PlanEntry("甲", 1), PlanEntry("乙", 1)], FakeCatalog(), stove)
        from maapetit.agent.next.l4.cooking_auto_cook import completed
        self.assertEqual([name for name, _ in stove.cooked], ["甲", "乙"])  # the plan goes on as before
        self.assertFalse(completed(result.endings))
        stove = FakeStove({}, {"甲": (0, "blue_slot")})
        result = RunPlanTest().run_plan([PlanEntry("甲", 1), PlanEntry("乙", 1)], FakeCatalog(), stove)
        self.assertTrue(completed(result.endings))


class SlotMacrosTest(unittest.TestCase):
    def test_the_slot_macros_never_click_start(self):
        """Choosing ingredients may look at the cooking screen but never cook: only ``StoveMacros``
        clicks 开始烹饪."""
        import ast
        from maapetit.agent.next.l3.cooking_slots import StoveView

        tree = ast.parse((ROOT / "src/maapetit/agent/next/l3/cooking_slots.py").read_text(encoding="utf-8"))
        called = {node.func.attr for node in ast.walk(tree)
                  if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
        self.assertEqual(called & {"start", "start_on", "maximize", "set_quantity"}, set())
        self.assertFalse(any(hasattr(StoveView, name) for name in ("start", "start_on")))


class BudgetTest(unittest.TestCase):
    """The ingredient budget as plain arithmetic (``l3.cooking_budget``): no screen, no state."""

    # 鲑鱼: 3★ ×10 and 1★ ×2 plain, and a gold stack of 10 outside a blue range.
    STACKS = ((3, 0, 10), (1, 0, 2), (0, 3, 10))

    def stock(self, stacks=STACKS, *, max_rank=1, max_stars=3, keep=0, reserve=None):
        from maapetit.agent.next.l3.cooking_budget import read_stock
        return read_stock(stacks, max_rank=max_rank, max_stars=max_stars, reserve=reserve or Reserve(total=keep))

    def test_the_range_and_the_stars_bound_the_stacks_fewest_stars_first(self):
        stock = self.stock()
        self.assertEqual((stock.allowed, stock.in_range, stock.usable, stock.problem), (((1, 0, 2), (3, 0, 10)), 12, 12, None))
        self.assertEqual(self.stock(max_stars=1).usable, 2)
        self.assertEqual(self.stock(max_rank=3).usable, 22)
        self.assertEqual(self.stock(((0, 3, 10),)).problem, "out_of_range")
        self.assertEqual(self.stock(((1, 0, None), (3, 0, 4))).problem, "unreadable")

    def test_a_reserve_counts_every_stack_and_caps_what_may_be_used(self):
        for keep, usable, reserved in ((19, 3, True), (15, 7, True), (5, 12, False), (22, 0, True), (30, 0, True)):
            with self.subTest(keep=keep):
                stock = self.stock(keep=keep)
                self.assertEqual((stock.total, stock.usable, stock.reserved), (22, usable, reserved))
        unread = self.stock(((3, 0, 10), (1, 0, 2), (0, 3, None)), keep=1)
        self.assertEqual((unread.problem, unread.in_range), ("reserve_unreadable", 12))
        self.assertIsNone(self.stock(((3, 0, 10), (1, 0, 2), (0, 3, None))).problem)  # no reserve, no need

    def test_slots_sharing_an_ingredient_split_it(self):
        from maapetit.agent.next.l3.cooking_budget import portions_from_stock, slot_share
        # 10 salmon, keep 6: 4 usable, 2 for each of the two slots, so 2 portions.
        usable = self.stock(((1, 0, 10),), keep=6).usable
        self.assertEqual((usable, slot_share(usable, 2)), (4, 2))
        self.assertEqual(portions_from_stock([(usable, 2), (usable, 2)]), 2)
        self.assertEqual(portions_from_stock([(7, 1), (9, 2)]), 4)
        self.assertEqual(portions_from_stock([(None, 1)]), 0)
        self.assertEqual(slot_share(1, 2), 0)

    def test_each_star_level_gives_what_it_holds_beyond_its_reserve(self):
        # 1★ 10 plain and 2 gold (outside a blue range), 2★ 5, 3★ 8.
        stacks = ((1, 0, 10), (1, 3, 2), (2, 0, 5), (3, 0, 8))
        stock = self.stock(stacks, reserve=Reserve((0, 4, 1, 0)))
        self.assertEqual([(pool.stars, pool.in_range, pool.total, pool.usable) for pool in stock.pools],
                         [(1, 10, 12, 8), (2, 5, 5, 4), (3, 8, None, 8)])  # the gold 1★ counts for its reserve
        self.assertEqual((stock.usable, stock.reserved), (20, True))
        self.assertEqual(self.stock(stacks, reserve=Reserve((0, 30, 0, 0))).usable, 13)  # never below 0 per level
        self.assertEqual(self.stock(stacks, reserve=Reserve((0, 0, 9, 0))).usable, 18)  # only 2★ is short

    def test_the_star_range_of_the_ingredient_or_else_the_tasks(self):
        stacks = ((1, 0, 10), (2, 0, 5), (3, 0, 8))
        self.assertEqual(self.stock(stacks, reserve=Reserve((0, 4, 99, 0), (1,))).usable, 6)  # 2★ kept or not
        self.assertEqual(self.stock(stacks, reserve=Reserve(stars=(1, 3))).usable, 18)
        self.assertEqual(self.stock(stacks, max_stars=1, reserve=Reserve(stars=(3,))).usable, 8)  # its own range wins
        self.assertEqual(self.stock(stacks, max_stars=2, reserve=Reserve((0, 4, 0, 0))).usable, 11)  # else the task's
        self.assertEqual(self.stock(((2, 0, 5),), reserve=Reserve(stars=(1,))).problem, "out_of_range")

    def test_a_material_without_stars_keeps_under_level_0(self):
        stock = self.stock(((0, 0, 10),), reserve=Reserve((4, 0, 0, 0)))
        self.assertEqual((stock.usable, [pool.stars for pool in stock.pools]), (6, [0]))
        # A starred ingredient's stack without stars cannot be told apart: not used with a per-level reserve.
        self.assertEqual(self.stock(((0, 0, 10), (1, 0, 3)), reserve=Reserve((0, 1, 0, 0))).usable, 2)
        self.assertEqual(self.stock(((0, 0, 10), (1, 0, 3))).usable, 13)

    def test_the_old_format_keeps_every_level_together(self):
        stock = self.stock(keep=19)
        self.assertEqual([(pool.stars, pool.total, pool.usable) for pool in stock.pools], [(None, 22, 3)])
        self.assertEqual(Reserve(total=19).describe(), "所有星级合计留 19 个")
        self.assertFalse(Reserve(total=19).by_star)

    def test_a_reserve_reads_for_the_log(self):
        self.assertEqual(Reserve((0, 4, 0, 6), (1,)).describe(), "只用 1★，1★ 留 4 个、3★ 留 6 个")
        self.assertEqual(Reserve(stars=(1, 2)).describe(), "只用 1★、2★")
        self.assertEqual(Reserve((5, 0, 0, 0)).describe(), "留 5 个")
        self.assertTrue(Reserve().empty and Reserve((0, 0, 0, 0), None).empty)
        self.assertFalse(Reserve(stars=(2,)).empty)

    def test_slots_sharing_a_per_level_reserve_split_it(self):
        from maapetit.agent.next.l3.cooking_budget import portions_from_stock, slot_share
        # 1★ 10 keeping 4 and 2★ 3: 9 usable, 4 for each of two slots, so 4 portions.
        usable = self.stock(((1, 0, 10), (2, 0, 3)), reserve=Reserve((0, 4, 0, 0))).usable
        self.assertEqual((usable, slot_share(usable, 2), portions_from_stock([(usable, 2), (usable, 2)])), (9, 4, 4))

    def test_what_the_rounds_took_and_the_larger_of_read_and_bookkeeping(self):
        from maapetit.agent.next.l3.cooking_budget import carry_over, consumed
        self.assertEqual(consumed({1: 5}, 15), {1: 15})  # one pool: every round refills from it
        self.assertEqual(consumed({1: 1, 2: 4}, 5), {1: 1, 2: 4})
        self.assertEqual(consumed({1: 3, 2: 4}, 2), {1: 2, 2: 2})  # not known which went: count both
        self.assertEqual((consumed({1: 5}, 0), consumed({}, 5)), ({}, {}))
        # The read left out what the slots hold (0 of 1★); the bookkeeping knows 10 are there.
        stock = carry_over(self.stock(((1, 0, 0), (2, 0, 5)), reserve=Reserve(stars=(1, 2))), {1: 10, 2: 3})
        self.assertEqual(([pool.usable for pool in stock.pools], stock.usable), ([10, 5], 15))

    def test_what_is_left_and_the_rounds_cap(self):
        from maapetit.agent.next.l3.cooking_budget import portions_left, round_cap
        self.assertEqual(portions_left(target=12, done=10), 2)
        self.assertEqual(portions_left(target=0, done=3, stock_limit=7, cooked=5), 2)
        self.assertIsNone(portions_left(target=0, done=0))
        self.assertEqual([round_cap(left) for left in (12, 7, 2, None)], [5, 5, 2, 5])
        self.assertEqual(round_cap(5, 3, 4), 3)  # the slots hold only 3
        self.assertEqual(round_cap(None, 5, 2), 2)  # the stock allows 2


class StaleAimTest(unittest.TestCase):
    """An input L1 refuses as stale sent nothing: it is aimed again from a new picture, a bounded
    number of times, never at the old point."""

    class Ops:
        stopped = False
        can_move = False

        def __init__(self, stale=0):
            self.stale = stale  # refuse this many clicks first
            self.clicks = []
            self.looks = 0

        def observe(self):
            self.looks += 1
            return Observation(np.zeros((720, 1280, 3), np.uint8), seq=1000 + self.looks)

        def click(self, x, y, *, post_delay=0.45, basis=None):
            assert basis is not None
            if self.stale:
                self.stale -= 1
                return STALE
            self.clicks.append((x, y, basis.seq))
            return SENT

        def click_repeat(self, x, y, *, times, interval=0.12, basis=None):
            assert basis is not None
            if self.stale:
                self.stale -= 1
                return STALE
            self.clicks += [(x, y, basis.seq)] * times
            return SENT

        def wait(self, seconds):
            pass

        def log(self, text):
            pass

    def test_a_stale_click_is_located_again_on_the_new_picture(self):
        from maapetit.agent.next.l2.cooking_picker import aim
        ops = self.Ops(stale=2)
        first = Observation(np.zeros((720, 1280, 3), np.uint8), seq=1)
        command, point = aim(ops, first, lambda seen: (seen.seq, 5), delay=0, action="测试")  # type: ignore[arg-type]
        self.assertTrue(command.sent)
        self.assertEqual((point, ops.looks, ops.clicks), ((1002, 5), 2, [(1002, 5, 1002)]))

    def test_past_its_looks_it_fails_without_clicking_and_the_slot_step_says_why(self):
        from maapetit.agent.next.l2 import DetectionFailed
        from maapetit.agent.next.l2.cooking_picker import aim
        ops = self.Ops(stale=9)
        with self.assertRaises(DetectionFailed) as raised:
            aim(ops, Observation(np.zeros((720, 1280, 3), np.uint8)), lambda seen: (1, 2), delay=0, action="点选食材")  # type: ignore[arg-type]
        self.assertIn("点选食材", str(raised.exception))
        self.assertEqual(ops.clicks, [])
        kitchen = ChooseIngredientTest().kitchen()
        kitchen.click_found = Mock(side_effect=DetectionFailed("点选食材时画面一再过期"))
        placed, problem = SlotMacros(kitchen, kitchen).prepare(SlotPlan(ChooseIngredientTest.CHOICE), 3, 1)
        self.assertEqual((placed, problem), (0, "点选食材时画面一再过期"))

    def test_a_stale_quantity_click_is_aimed_again_and_counted_once(self):
        ops = self.Ops(stale=1)
        vision = Mock()
        vision.detect_high_quality_warning.return_value = None
        vision.detect_cook_button.return_value = SimpleNamespace(enabled=True, click_point=(1100, 650))
        stove = CookingStoveVision(ops, vision)  # type: ignore[arg-type]
        stove.quantity = Mock(side_effect=[3, 3, 2])  # type: ignore[method-assign]
        quantity = stove.set_quantity(Observation(np.zeros((720, 1280, 3), np.uint8)), vision.detect_cook_button(), 2)
        self.assertEqual((quantity.count, quantity.actions), (2, 1))
        self.assertEqual([(x, seq) for x, _, seq in ops.clicks], [(QUANTITY_MINUS_HUD_X, 1001)])  # from the new picture

    def test_the_cancel_on_a_modal_is_aimed_again_from_a_new_picture(self):
        ops = self.Ops(stale=1)
        vision = Mock()
        warning = SimpleNamespace(cancel_point=(530, 588))
        vision.detect_high_quality_warning.side_effect = [warning, None]  # found again, then closed
        stove = CookingStoveVision(ops, vision)  # type: ignore[arg-type]
        stove.dismiss_warning(Observation(np.zeros((720, 1280, 3), np.uint8)), warning)  # type: ignore[arg-type]
        self.assertEqual(ops.clicks, [(530, 588, 1001)])


class StockRecordTest(unittest.TestCase):
    """What cooking uses comes off the inventory record, and the slots left to the game keep the
    reserve (realtest 2026-12-20: 苹果 59, keep 57, plan 0 portions, the game's own 苹果 slot)."""

    KEY = "CN:123456789"

    def setUp(self):
        import tempfile
        from maapetit.agent.cuisine_record import replace_inventory

        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        replace_inventory(self.KEY, {"41012": [3, 0, 5], "30161": [12]}, root=self.root)

    def inventory(self):
        from maapetit.agent.cuisine_record import read_record

        return read_record(self.KEY, self.root)["inventory"]

    def test_use_comes_off_known_levels_and_else_the_lowest_first(self):
        from maapetit.agent.cuisine_record import consume_inventory

        before = self.inventory()
        missing = consume_inventory(self.KEY, {"41012": {1: 2, 0: 4}, "30161": {0: 5}, "99999": {0: 1}},
                                    root=self.root)
        after = self.inventory()
        self.assertEqual(missing, ["99999"])
        self.assertEqual(after["items"], {"41012": [0, 0, 2], "30161": [7]})
        self.assertEqual((after["source"], after["updated_at"]), (before["source"], before["updated_at"]))
        # A known level short of the use goes to 0; nothing more is taken from the others.
        consume_inventory(self.KEY, {"41012": {2: 5}, "30161": {0: 50}}, root=self.root)
        self.assertEqual(self.inventory()["items"], {"41012": [0, 0, 2], "30161": [0]})

    def test_the_account_reads_and_takes_off_its_record(self):
        from maapetit.agent.next.l3 import Used
        from maapetit.agent.next.l4.cooking_auto_cook import Account

        account = Account(SimpleNamespace(account_key=lambda: self.KEY))  # type: ignore[arg-type]
        logs = []
        with patch("maapetit.agent.cuisine_record._root", lambda root=None: self.root):
            self.assertEqual((account.stock("苹果"), account.stock("青鱼"), account.stock("鲑鱼")), (12, 8, None))
            account.consume([Used("苹果", 0, None, 5), Used("青鱼", 0, 3, 2), Used("鲑鱼", 0, None, 1)], logs.append)
            self.assertEqual((account.stock("苹果"), account.stock("青鱼")), (7, 6))
        self.assertEqual(logs, ["库存记录里没有「鲑鱼」的数量，没有扣。"])

    RECIPES = Recipes({"派对": "simple"}, {"派对": [["苹果", "梨"], ["小麦"]]})

    def guard(self, shown, *, portions=0, stock=None, keep=None, choices=()):
        from maapetit.agent.next.l3 import SlotShown
        from maapetit.agent.next.l4.cooking_auto_cook import PlanEntry, guard_slots

        logs = []
        calls = []

        def shown_slots(names):
            calls.append(names)
            return [SlotShown(index, SlotIcon(name, 0.9 if name else 0.2, 0.3), 0) for index, name in enumerate(shown)]

        stove = SimpleNamespace(shown_slots=shown_slots, log=logs.append)
        account = SimpleNamespace(stock=lambda name, rank: (stock or {}).get(name))
        keep = {"苹果": Reserve(total=57)} if keep is None else keep
        result = guard_slots(stove, PlanEntry("派对", portions, tuple(choices)), self.RECIPES, keep,
                             account)  # type: ignore[arg-type]
        return result, logs, calls

    def test_a_slot_the_game_filled_with_a_kept_ingredient_is_taken_over(self):
        (choices, portions, refused), logs, _ = self.guard(["苹果", "小麦"])
        self.assertIsNone(refused)
        self.assertEqual([(choice.index, choice.name, choice.reserve) for choice in choices],
                         [(0, "苹果", Reserve(total=57))])
        self.assertEqual(portions, 0)  # the list read decides how many: 59 less 57 is 2
        self.assertIn("接管这一格按保留放料", logs[0])

    def test_another_ingredient_in_that_slot_holds_the_dish_to_its_record(self):
        for portions, want in ((0, 7), (10, 7), (3, 3)):
            with self.subTest(portions=portions):
                (choices, got, refused), logs, _ = self.guard(["梨", "小麦"], portions=portions, stock={"梨": 7})
                self.assertEqual((choices, got, refused), ((), want, None))
                self.assertIn("这道菜最多做 7 份", logs[0])

    def test_without_a_record_the_slot_is_taken_over_to_read_the_list(self):
        (choices, portions, refused), logs, _ = self.guard(["梨", "小麦"], portions=5)
        self.assertEqual([(choice.index, choice.name) for choice in choices], [(0, "梨")])
        self.assertEqual((portions, refused), (5, None))
        self.assertIn("库存记录里没有它的数量", logs[0])

    def test_nothing_left_or_nothing_read_is_not_cooked(self):
        (_, _, refused), _, _ = self.guard(["梨", "小麦"], stock={"梨": 0})
        self.assertIn("按库存记录只剩 0 个", refused)
        (_, _, refused), _, _ = self.guard([None, "小麦"])
        self.assertIn("第 1 格认不准游戏放的食材", refused)

    def test_slots_that_take_no_kept_ingredient_are_not_looked_at(self):
        (choices, portions, refused), _, calls = self.guard(["苹果", "小麦"], keep={"小米": Reserve(total=3)},
                                                             portions=4)
        self.assertEqual((choices, portions, refused, calls), ((), 4, None, []))
        chosen = (SlotChoice(0, "梨", ("苹果", "梨"), (("苹果", 0), ("梨", 0))),)
        (choices, _, _), _, calls = self.guard(["梨", "小麦"], choices=chosen)
        self.assertEqual((choices, calls), (chosen, []))  # the plan chose that slot already

    def test_each_round_notes_what_each_slot_gave(self):
        kitchen = ChooseIngredientTest().kitchen()
        names = [["蓝带荷包鱼", "鲑鱼", "黄脚立"], ["蓝带荷包鱼", "鲑鱼", "黄脚立"]]
        run = KitchenMacros(kitchen).cook(max_portions=8, wait_for_menu=False, track_use=True, slot_names=names)
        self.assertEqual(run.portions, 8)
        self.assertEqual([(use.name, use.units) for use in run.used],
                         [("蓝带荷包鱼", 5), ("黄脚立", 5), ("蓝带荷包鱼", 3), ("黄脚立", 3)])
        run = KitchenMacros(ChooseIngredientTest().kitchen()).cook(max_portions=8, wait_for_menu=False)
        self.assertEqual(run.used, [])  # not asked for


class ReviewSupplementTest(unittest.TestCase):
    """The three edges of the supplementary review of #955 (6ea900eb), and its two small ones."""

    def test_a_chosen_slot_of_the_same_ingredient_counts_against_its_record(self):
        test = StockRecordTest()
        test.RECIPES = Recipes({"派对": "simple"}, {"派对": [["苹果", "梨"], ["苹果", "梨"]]})
        chosen = (SlotChoice(0, "梨", ("苹果", "梨"), (("苹果", 0), ("梨", 0))),)
        (choices, portions, refused), logs, _ = test.guard(["梨", "梨"], stock={"梨": 10}, choices=chosen)
        self.assertEqual((choices, portions, refused), (chosen, 5, None))  # 2 梨 a dish, not 1
        self.assertIn("每份用 2 个", logs[0])
        (_, _, refused), _, _ = test.guard(["梨", "梨"], stock={"梨": 1}, choices=chosen)
        self.assertIn("只剩 1 个", refused)

    def test_the_selected_dish_matches_every_picture_once_then_what_it_found(self):
        from maapetit.agent.next.l3.cooking_slots import SlotMacros as Slots

        seen = []
        original = Slots.shown

        def spy(self, observation, names=None):
            seen.append(None if names is None else [tuple(accepts) for accepts in names])
            return original(self, observation, names)

        with patch.object(Slots, "shown", spy):
            run = KitchenMacros(ChooseIngredientTest().kitchen()).cook(max_portions=8, wait_for_menu=False,
                                                                       track_use=True)
        self.assertEqual([(use.name, use.units) for use in run.used],
                         [("蓝带荷包鱼", 5), ("黄脚立", 5), ("蓝带荷包鱼", 3), ("黄脚立", 3)])
        self.assertEqual(seen, [None, [("蓝带荷包鱼",), ("黄脚立",)]])

    def test_nothing_to_take_off_leaves_the_record_unwritten(self):
        import tempfile
        from maapetit.agent.cuisine_record import consume_inventory, read_record, record_path, replace_inventory

        with tempfile.TemporaryDirectory() as folder:
            root, key = Path(folder), "CN:123456789"
            replace_inventory(key, {"30161": [12]}, root=root)
            before = (read_record(key, root)["updated_at"], record_path(key, root).stat().st_mtime_ns)
            self.assertEqual(consume_inventory(key, {"99999": {0: 1}}, root=root), ["99999"])
            self.assertEqual((read_record(key, root)["updated_at"], record_path(key, root).stat().st_mtime_ns), before)

    def test_the_account_is_pinned_only_once_its_uid_is_read(self):
        from maapetit.agent.next.l4.cooking_auto_cook import Account

        reads = iter([None, "CN:123456789"])
        account = Account(SimpleNamespace(account_key=lambda: next(reads)))  # type: ignore[arg-type]
        with patch("maapetit.agent.cuisine_record.default_account_key", return_value="default"):
            self.assertEqual([account.key(), account.key(), account.key()], ["default", "CN:123456789", "CN:123456789"])


class ReviewRound3Test(unittest.TestCase):
    """The blocking items and edges of the third review of #955."""

    def test_a_raise_from_the_bookkeeping_is_bounded_by_what_the_slots_hold(self):
        from maapetit.agent.next.l3.cooking_budget import carry_over
        stock = BudgetTest().stock(((0, 0, 6),), reserve=Reserve((6, 0, 0, 0)))  # 6 there, keep 6
        self.assertEqual(stock.usable, 0)
        self.assertEqual(carry_over(stock, {0: 5}, 0).usable, 0)  # another slot takes it too: no raise
        raised = carry_over(stock, {0: 5}, 3)  # the slots hold 3: no more can be hidden from the read
        pool = raised.pools[0]
        self.assertEqual((raised.usable, pool.usable, pool.in_range, pool.total), (3, 3, 9, 9))
        self.assertIn("共 9 个、留 6 个、可用 3 个", pool.describe())

    def test_no_raise_when_a_slot_not_chosen_shows_the_ingredient(self):
        test = ChooseIngredientTest()
        kitchen = test.kitchen(other=[test.SALMON1] * 5)  # the game put 鲑鱼 in the other slot too
        macros = SlotMacros(kitchen, kitchen)
        plan = SlotPlan(test.CHOICE)
        self.assertEqual(macros._holding(kitchen.observe(), [kitchen.SLOT, kitchen.OTHER], plan, 1), 0)
        kitchen.slot[:] = [test.SALMON1] * 3
        self.assertEqual(macros._holding(kitchen.observe(), [kitchen.SLOT, kitchen.OTHER], plan, 2), 8)

    def test_a_list_step_that_fails_still_records_and_closes_the_list(self):
        from maapetit.agent.next.l2 import DetectionFailed
        test = ChooseIngredientTest()
        kitchen = test.kitchen()

        def broken(*args, **kwargs):
            raise DetectionFailed("翻动食材列表时画面一再过期")

        kitchen.cells = broken  # type: ignore[method-assign]
        placed, problem = SlotMacros(kitchen, kitchen).prepare(SlotPlan(test.CHOICE), 3, 1)
        self.assertEqual(placed, 0)
        self.assertIn("画面一再过期", problem)
        self.assertFalse(kitchen.open)  # the list was closed
        self.assertIn("画面一再过期", kitchen.records[-1][0])

    def test_a_stale_badge_click_finds_the_badges_again(self):
        test = ChooseIngredientTest()
        kitchen = test.kitchen()
        real, seen = kitchen.click, []

        def click(observation, point, *, delay=0.18):
            seen.append(point)
            if point == (test.BLUE[0] + 13, test.BLUE[1] - 24) and seen.count(point) == 1:
                return STALE
            return real(observation, point, delay=delay)

        kitchen.click = click  # type: ignore[method-assign]
        badges = kitchen.badges
        looks = []
        kitchen.badges = lambda observation: looks.append(1) or badges(observation)  # type: ignore[method-assign]
        self.assertEqual(test.prepare(kitchen, 3), (3, None))
        self.assertGreaterEqual(len(looks), 2)  # looked for the badges again after the stale click
        self.assertEqual(kitchen.slot, [test.SALMON1] * 3)

    def test_a_walk_that_starts_over_from_the_top_counts_its_stacks_again(self):
        test = ChooseIngredientTest()
        kitchen = test.paged(salmon_page=8)
        kitchen.page_of[test.SALMON3] = 10  # the stacks run over three pages: 8, 9 and 10
        kitchen.page_of[test.PERCH] = 12
        macros = SlotMacros(kitchen, kitchen)
        self.assertEqual(macros.prepare(SlotPlan(test.CHOICE), 3, 1), (3, None))
        kitchen.turns.clear()
        kitchen.drift = -2  # the later survey starts so high its turns run out among the stacks
        self.assertEqual(macros.prepare(SlotPlan(test.CHOICE), 5, 1), (5, None))
        self.assertIn("top", kitchen.turns)
        self.assertGreaterEqual(kitchen.turns.count("down"), 11)  # past all three pages, not cut short at the top

    def test_a_misspelt_reserve_key_is_refused(self):
        recipes = Recipes.load()
        errors = []
        keep, _ = parse_reserve({"41002": {"kepp": {"1": 4}}}, recipes, errors=errors)
        self.assertEqual(keep, {})
        self.assertTrue(any("认不出的设置「kepp」" in error for error in errors), errors)

    def test_an_uncertain_start_is_never_clicked_again(self):
        stove = StoveMacros(SimpleNamespace(current=lambda watch: True))  # type: ignore[arg-type]
        watch = Observation(np.zeros((4, 4, 3), np.uint8))
        self.assertTrue(stove._unchanged(Command(Sent.SENT), watch))
        self.assertFalse(stove._unchanged(Command(Sent.UNCERTAIN), watch))

    def test_the_bar_at_its_most_is_not_taken_for_none(self):
        # Recorded frames: at MAX 5 the + is greyed, the − button is bright and the track yellow.
        vision = CookingStoveVision(SimpleNamespace(), SimpleNamespace())  # type: ignore[arg-type]
        button = SimpleNamespace(click_point=(1154, 668))
        frame = np.zeros((720, 1280, 3), np.uint8)
        observation = Observation(frame)
        self.assertFalse(vision._bar_shown(observation, button))  # type: ignore[arg-type]
        frame[664:673, 782:957] = (40, 200, 240)  # the yellow fill (BGR)
        self.assertTrue(vision._bar_shown(Observation(frame), button))  # type: ignore[arg-type]
        frame = np.zeros((720, 1280, 3), np.uint8)
        cv2.circle(frame, (752, 668), 15, (240, 245, 248), -1)  # the − button's face
        self.assertTrue(vision._bar_shown(Observation(frame), button))  # type: ignore[arg-type]

    def test_the_batch_is_set_after_all_when_the_bar_shows_after_one_picture_without_it(self):
        kitchen = ChooseIngredientTest().kitchen(slot=[], other=[])
        kitchen.other = []
        kitchen.no_bar = True
        real = kitchen.set_quantity

        def set_quantity(observation, button, target, **kwargs):
            result = real(observation, button, target, **kwargs)
            kitchen.no_bar = False  # the bar shows from the next picture on
            return result

        kitchen.set_quantity = set_quantity  # type: ignore[method-assign]
        kitchen.slot[:] = [ChooseIngredientTest.SALMON1] * 5
        macros = KitchenMacros(kitchen)
        run = macros.cook(max_portions=3, wait_for_menu=False)
        self.assertEqual(macros.batches[0], 3)
        self.assertEqual(run.portions, 3)
