"""Regression tests for the feature-guide dialogs that interrupt AFK fishing (e.g. 「什么是「印象灯塔」？」)."""
from __future__ import annotations

from dataclasses import dataclass
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

import cv2
import numpy as np

from maapetit.agent.daily.runtime import FULL_ROI, OCRHit
from maapetit.agent.fishing_vision import (
    BLOCKING_MODAL_ROI,
    BLOCKING_PROMPT_ROI,
    GUIDE_CONFIRM_BUTTON_POINT,
    _matches_blocking_overlay_texts,
    detect_guide_confirm_popup,
    dismiss_fishing_blocking_popup,
    has_fishing_blocking_popup_cue,
    has_fishing_guide_popup,
    recover_unknown_fishing_overlay,
)

# Measured on a real 16:10 fullscreen capture: pill spans x 535..746, y 565..615 in 1280x720.
_PILL_BOX = (535, 565, 211, 50)
_PILL_BGR = (217, 250, 255)
_DIM_BGR = (25, 50, 60)


def _guide_frame(*, backdrop: tuple[int, int, int] = _DIM_BGR, pill: tuple[int, int, int, int] = _PILL_BOX) -> np.ndarray:
    frame = np.full((720, 1280, 3), backdrop, dtype=np.uint8)
    x, y, w, h = pill
    cv2.rectangle(frame, (x, y), (x + w, y + h), _PILL_BGR, -1)
    return frame


@dataclass(frozen=True)
class _Hit:
    text: str
    box: tuple[int, int, int, int]


class _Replay:
    """Minimal runtime replay: the guide dialog stays until its acknowledgement pill is clicked."""

    stopped = False

    def __init__(self, *, button="学会了", title="什么是「印象灯塔」？", body="「印象灯塔」记录了星球的社交印象。",
                 keep_visible=False, button_box=_PILL_BOX):
        self.popup = _guide_frame()
        self.closed = np.full((720, 1280, 3), (120, 150, 170), dtype=np.uint8)
        self.button = button
        self.title = title
        self.body = body
        self.keep_visible = keep_visible
        self.button_box = button_box
        self.clicks: list[tuple[int, int, bool]] = []
        self.keys: list[object] = []
        self.logs: list[str] = []

    def ocr(self, *, roi, frame):
        if frame is not self.popup:
            return []
        hits: list[_Hit] = []
        if roi == BLOCKING_MODAL_ROI:
            hits.append(_Hit(self.title, (440, 425, 400, 30)))
            hits.append(_Hit(self.body, (300, 470, 680, 60)))
        if roi == BLOCKING_PROMPT_ROI:
            hits.append(_Hit(self.button, self.button_box))
        return [h for h in hits if h.text]

    def click(self, x, y, *, post_delay=0.0, hold_alt=False):
        self.clicks.append((x, y, hold_alt))
        return True

    def press_key(self, key, *, post_delay=0.0):
        self.keys.append(key)

    def capture(self):
        return self.popup if self.keep_visible or not self.clicks else self.closed

    def log(self, message, **kwargs):
        self.logs.append(message)


class GuideConfirmClassifierTests(unittest.TestCase):
    def test_acknowledgement_pill_is_classified_as_guide_confirm(self) -> None:
        for button in ("学会了", "知道了", "我知道了", "明白了", "好的", "Got it"):
            with self.subTest(button=button):
                self.assertEqual(
                    _matches_blocking_overlay_texts(["什么是「印象灯塔」？", button]),
                    "guide_confirm",
                )

    def test_ocr_noise_around_the_pill_label_still_matches(self) -> None:
        for button in (" 学会了 ", "学会了。", "「学会了」"):
            with self.subTest(button=button):
                self.assertEqual(_matches_blocking_overlay_texts([button]), "guide_confirm")

    def test_pill_keyword_inside_body_text_is_not_a_match(self) -> None:
        # Only a whole OCR line may match; a sentence containing the keyword must never click.
        self.assertIsNone(_matches_blocking_overlay_texts(["学会了之后可以前往印象灯塔"]))
        self.assertIsNone(_matches_blocking_overlay_texts(["知道了这件事的来龙去脉"]))

    def test_unsafe_dialogs_next_to_an_acknowledgement_pill_are_rejected(self) -> None:
        for texts in (
            ["购买月卡", "好的"],
            ["续费提醒", "知道了"],
            ["确定退出游戏吗？", "好的"],
            ["取消", "好的"],
            ["分解后不可恢复", "明白了"],
        ):
            with self.subTest(texts=texts):
                self.assertIsNone(_matches_blocking_overlay_texts(texts))

    def test_existing_overlay_kinds_are_unaffected(self) -> None:
        self.assertEqual(
            _matches_blocking_overlay_texts(["种星月卡每日福利", "点击任意处领取奖励"]),
            "monthly_card",
        )
        self.assertEqual(_matches_blocking_overlay_texts(["好友互动总结"]), "friend_summary")


class GuideConfirmDetectorTests(unittest.TestCase):
    def test_detector_locates_the_pill_on_the_measured_capture(self) -> None:
        xy = detect_guide_confirm_popup(_guide_frame())
        self.assertIsNotNone(xy)
        self.assertAlmostEqual(xy[0], GUIDE_CONFIRM_BUTTON_POINT[0], delta=4)
        self.assertAlmostEqual(xy[1], GUIDE_CONFIRM_BUTTON_POINT[1], delta=4)
        self.assertTrue(has_fishing_guide_popup(_guide_frame()))

    def test_detector_is_resolution_independent(self) -> None:
        frame = _guide_frame()
        for size in ((1920, 1080), (2560, 1440), (1280, 800)):
            with self.subTest(size=size):
                scaled = cv2.resize(frame, size, interpolation=cv2.INTER_LINEAR)
                xy = detect_guide_confirm_popup(scaled)
                self.assertIsNotNone(xy)
                self.assertAlmostEqual(xy[0], 640, delta=12)

    def test_bright_scenery_never_triggers_the_detector(self) -> None:
        self.assertIsNone(detect_guide_confirm_popup(np.full((720, 1280, 3), (200, 220, 235), np.uint8)))
        self.assertIsNone(detect_guide_confirm_popup(np.zeros((720, 1280, 3), np.uint8)))
        self.assertIsNone(detect_guide_confirm_popup(None))
        self.assertIsNone(detect_guide_confirm_popup(np.zeros((40, 60, 3), np.uint8)))

    def test_pill_on_bright_backdrop_and_off_center_pills_are_rejected(self) -> None:
        self.assertIsNone(detect_guide_confirm_popup(_guide_frame(backdrop=(180, 200, 190))))
        self.assertIsNone(detect_guide_confirm_popup(_guide_frame(pill=(100, 565, 211, 50))))
        # A tall bright panel is not an acknowledgement pill.
        self.assertIsNone(detect_guide_confirm_popup(_guide_frame(pill=(535, 420, 211, 190))))

    def test_broad_gate_keeps_social_popups_and_adds_guide_popups(self) -> None:
        self.assertTrue(has_fishing_blocking_popup_cue(_guide_frame()))
        grass = np.full((720, 1280, 3), (120, 145, 70), dtype=np.uint8)
        self.assertFalse(has_fishing_blocking_popup_cue(grass))


class GuideConfirmDismissTests(unittest.TestCase):
    def test_guide_dialog_is_confirmed_and_reported_dismissed(self) -> None:
        runtime = _Replay()
        cleared, newest = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertTrue(cleared)
        self.assertIs(newest, runtime.closed)
        self.assertEqual(runtime.clicks, [(*GUIDE_CONFIRM_BUTTON_POINT, False)])
        self.assertTrue(any("功能引导弹窗" in m for m in runtime.logs))

    def test_pill_is_clicked_at_its_ocr_box_center(self) -> None:
        runtime = _Replay(button_box=(560, 570, 160, 44))
        cleared, _ = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertTrue(cleared)
        self.assertEqual(runtime.clicks, [(640, 592, False)])

    def test_unreadable_pill_text_never_clicks(self) -> None:
        runtime = _Replay(button="")
        cleared, _ = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertFalse(cleared)
        self.assertEqual(runtime.clicks, [])
        self.assertTrue(any("未识别到安全的确认按钮文字" in m for m in runtime.logs))

    def test_unsafe_dialog_is_never_clicked(self) -> None:
        runtime = _Replay(title="确定退出游戏吗？", body="退出后将无法继续挂机")
        cleared, _ = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertFalse(cleared)
        self.assertEqual(runtime.clicks, [])

    def test_stuck_dialog_escalates_to_alt_click_then_escape(self) -> None:
        runtime = _Replay(keep_visible=True)
        cleared, newest = dismiss_fishing_blocking_popup(runtime, runtime.popup)
        self.assertFalse(cleared)
        self.assertIs(newest, runtime.popup)
        self.assertEqual(runtime.clicks[:2], [(*GUIDE_CONFIRM_BUTTON_POINT, False),
                                              (*GUIDE_CONFIRM_BUTTON_POINT, True)])
        self.assertTrue(runtime.keys)


class UnknownFishingOverlayTests(unittest.TestCase):
    def setUp(self) -> None:
        self.blocked = np.zeros((720, 1280, 3), dtype=np.uint8)
        self.idle = np.ones_like(self.blocked)
        self.box = (1110, 642, 48, 25)
        self.runtime = SimpleNamespace(
            stopped=False, ocr=Mock(return_value=[]), click=Mock(return_value=True),
            sleep=Mock(), capture=Mock(return_value=self.blocked),
        )

    def recover(self) -> bool:
        return recover_unknown_fishing_overlay(
            self.runtime, self.blocked, is_blocked=lambda frame: frame is not self.idle,
        )

    def test_guide_can_advance_and_recover_on_the_fifth_click(self) -> None:
        self.runtime.ocr.side_effect = [
            [OCRHit(label, self.box)] for label in ("下一个", "下一步", "继续", "Next", "Skip")
        ]
        self.runtime.capture.side_effect = [self.blocked] * 4 + [self.idle]
        self.assertTrue(self.recover())
        self.assertEqual(self.runtime.click.call_count, 5)
        self.runtime.click.assert_called_with(1134, 654, post_delay=0.45, hold_alt=True)
        self.assertEqual(self.runtime.ocr.call_args.kwargs["roi"], FULL_ROI)

    def test_stacked_guide_is_skipped_before_claiming_monthly_card(self) -> None:
        monthly = np.full_like(self.blocked, 20)
        title = OCRHit("种星月卡每日福利", (630, 270, 160, 25))
        skip = OCRHit("跳过", self.box)
        claim = OCRHit("点击任意处领取奖励", (540, 675, 200, 25))
        ordinary_continue = OCRHit("继续", (600, 564, 55, 26))

        def ocr(*, roi, frame):
            if roi == BLOCKING_MODAL_ROI:
                return [title]
            if roi == BLOCKING_PROMPT_ROI:
                return [claim]
            return [title, claim, skip, ordinary_continue] if frame is self.blocked else [title, claim]

        self.runtime.ocr.side_effect = ocr
        cleared, frame = dismiss_fishing_blocking_popup(
            self.runtime, self.blocked, defer_monthly_card_with_skip=True,
        )
        self.assertFalse(cleared)
        self.assertIs(frame, self.blocked)
        self.runtime.click.assert_not_called()

        self.runtime.capture.side_effect = [monthly, self.idle]
        self.assertTrue(self.recover())
        self.assertEqual(
            [call.args for call in self.runtime.click.call_args_list],
            [(1134, 654), (640, 675)],
        )

    def test_monthly_card_is_never_clicked_while_skip_remains_visible(self) -> None:
        self.runtime.ocr.return_value = [
            OCRHit("种星月卡每日福利", (630, 270, 160, 25)), OCRHit("Skip", self.box),
        ]
        self.assertFalse(self.recover())
        self.assertEqual([call.args for call in self.runtime.click.call_args_list], [(1134, 654)] * 5)

    def test_click_blank_to_close_uses_the_confirmed_prompt_position(self) -> None:
        self.runtime.ocr.return_value = [OCRHit("点击空白处关闭。", (540, 638, 200, 26))]
        self.runtime.capture.return_value = self.idle
        self.assertTrue(self.recover())
        self.runtime.click.assert_called_once_with(640, 651, post_delay=0.45, hold_alt=True)
        self.runtime.capture.assert_called_once_with()

    def test_unresolved_overlay_stops_after_five_attempts(self) -> None:
        self.runtime.ocr.return_value = [OCRHit("跳过", self.box)]
        self.assertFalse(self.recover())
        self.assertEqual(self.runtime.click.call_count, 5)
        self.assertEqual(self.runtime.capture.call_count, 5)

    def test_unsafe_or_ambiguous_words_are_never_clicked(self) -> None:
        skip = OCRHit("跳过", self.box)
        close_prompt = OCRHit("点击空白处关闭", (540, 638, 200, 26))
        for hits in (
            [], [OCRHit("点击继续下一步", self.box)], [OCRHit("Skip", self.box, 0.4)],
            [OCRHit("说明：点击空白处关闭后继续", close_prompt.box)],
            [close_prompt, OCRHit("支付", (540, 110, 80, 25))],
            [close_prompt, skip],
            [skip, OCRHit("支付", (540, 110, 80, 25))],
            [skip, OCRHit("Delete items", (540, 110, 80, 25))],
            [skip, OCRHit("继续", (620, 550, 60, 25))],
        ):
            with self.subTest(hits=hits):
                self.runtime.ocr.return_value = hits
                self.runtime.ocr.reset_mock()
                self.assertFalse(self.recover())
                self.assertEqual(self.runtime.ocr.call_count, 5)
                self.runtime.click.assert_not_called()

    def test_manual_stop_after_ocr_prevents_clicking(self) -> None:
        def stop_during_ocr(**_):
            self.runtime.stopped = True
            return [OCRHit("跳过", self.box)]

        self.runtime.ocr.side_effect = stop_during_ocr
        self.assertFalse(self.recover())
        self.runtime.click.assert_not_called()
        self.runtime.capture.assert_not_called()


if __name__ == "__main__":
    unittest.main()
