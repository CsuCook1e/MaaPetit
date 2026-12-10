"""Offline regression tests for resident auto-pickup sub-toggles & blacklist/whitelist filtering."""
from __future__ import annotations

from dataclasses import dataclass
import unittest

import numpy as np

from daily.exploration import (
    DEFAULT_PICKUP_EXACT_LABELS,
    PICKUP_LABEL_HARVEST,
    PICKUP_LABEL_PICK,
    PICKUP_LABEL_SNOWBALL,
    PickupDetector,
    parse_pickup_keywords,
)


@dataclass
class _FakeOcrHit:
    text: str
    box: tuple[int, int, int, int] | None = None


class _FakeRuntime:
    def __init__(self, hits: list[_FakeOcrHit]) -> None:
        self._hits = hits
        self.ocr_calls = 0

    def ocr(self, *, roi=None, frame=None):  # noqa: ANN001, ANN201
        self.ocr_calls += 1
        return list(self._hits)


def _draw_f_and_pickup_frame(
    detector: PickupDetector,
    *,
    bg_bgr: tuple[int, int, int] = (51, 136, 72),
    include_pickup_tpl: bool = True,
    trailing_text_ink: bool = False,
) -> np.ndarray:
    canvas = np.full((720, 1280, 3), bg_bgr, dtype=np.uint8)
    f_tpl = detector._f_tpl
    p_tpl = detector._pickup_tpl
    assert f_tpl is not None and p_tpl is not None
    canvas[437 : 437 + f_tpl.shape[0], 842 : 842 + f_tpl.shape[1]] = f_tpl
    if include_pickup_tpl:
        canvas[428 : 428 + p_tpl.shape[0], 881 : 881 + p_tpl.shape[1]] = p_tpl
        if trailing_text_ink:
            # Extend charcoal pill background to the right of `拾取` and paint cream text strokes.
            canvas[429 : 428 + p_tpl.shape[0] - 1, 939:1005] = (43, 46, 54)
            canvas[436:454, 946:960] = (205, 220, 225)
    return canvas


class TestPickupFilter(unittest.TestCase):
    def test_parse_pickup_keywords_delimiters_and_dedup(self) -> None:
        parsed = parse_pickup_keywords("拾取雪球, 采摘、拾取雪球； 清扫  打开")
        self.assertEqual(parsed, ("拾取雪球", "采摘", "清扫", "打开"))
        self.assertEqual(parse_pickup_keywords(""), ())
        self.assertEqual(parse_pickup_keywords(None), ())

    def test_default_exact_pick_rejects_snowball_harvest_and_non_pickup(self) -> None:
        detector = PickupDetector(exact_labels=DEFAULT_PICKUP_EXACT_LABELS)
        self.assertTrue(detector.is_whitelisted("拾取"))
        self.assertFalse(detector.is_whitelisted("拾取雪球"))
        self.assertFalse(detector.is_whitelisted("拾取 · 雪球"))
        self.assertFalse(detector.is_whitelisted("拾取铃铛"))
        self.assertFalse(detector.is_whitelisted("采摘"))
        self.assertFalse(detector.is_whitelisted("（长按）抱收"))
        self.assertFalse(detector.is_whitelisted("打开"))
        self.assertFalse(detector.is_whitelisted("交谈"))
        self.assertFalse(detector.is_whitelisted("坐下"))
        self.assertFalse(detector.is_whitelisted("查看"))

    def test_sub_toggles_enable_harvest_and_snowball_independently(self) -> None:
        harvest_only = PickupDetector(exact_labels=(PICKUP_LABEL_HARVEST,))
        self.assertFalse(harvest_only.is_whitelisted("拾取"))
        self.assertTrue(harvest_only.is_whitelisted("采摘"))
        self.assertFalse(harvest_only.is_whitelisted("拾取雪球"))

        with_snowball = PickupDetector(
            exact_labels=(PICKUP_LABEL_PICK, PICKUP_LABEL_SNOWBALL),
        )
        self.assertTrue(with_snowball.is_whitelisted("拾取"))
        self.assertTrue(with_snowball.is_whitelisted("拾取雪球"))
        self.assertTrue(with_snowball.is_whitelisted("拾取 · 雪球"))
        self.assertFalse(with_snowball.is_whitelisted("采摘"))

    def test_blacklist_overrides_sub_toggles_and_whitelist(self) -> None:
        detector = PickupDetector(
            exact_labels=(PICKUP_LABEL_PICK, PICKUP_LABEL_HARVEST),
            blacklist="拾取, 打开冰箱",
            extra_whitelist="打开, 拾取铃铛",
        )
        self.assertFalse(detector.is_whitelisted("拾取"))
        self.assertFalse(detector.is_whitelisted("拾取铃铛"))
        self.assertTrue(detector.is_whitelisted("采摘"))
        self.assertTrue(detector.is_whitelisted("打开"))
        self.assertFalse(detector.is_whitelisted("打开冰箱"))

    def test_interact_f_template_is_background_invariant_and_respects_pick_toggle(self) -> None:
        detector = PickupDetector(exact_labels=(PICKUP_LABEL_PICK,))
        self.assertIsNotNone(detector._f_tpl)
        self.assertIsNotNone(detector._pickup_tpl)
        f_tpl = detector._f_tpl
        # Every pixel of interact_f.png must be pure charcoal keycap or cream "F" (no green grass rim).
        g_minus_r = f_tpl[:, :, 1].astype(np.int16) - f_tpl[:, :, 2].astype(np.int16)
        self.assertLessEqual(int(g_minus_r.max()), 5)

        for bg_bgr in ((215, 225, 222), (51, 136, 72), (22, 24, 34), (250, 250, 250)):
            canvas = _draw_f_and_pickup_frame(detector, bg_bgr=bg_bgr)
            hit = detector.detect(canvas)
            self.assertIsNotNone(hit, f"expected pickup hit on background {bg_bgr}")
            self.assertEqual(hit.kind, "template")
            self.assertEqual(hit.label, PICKUP_LABEL_PICK)

        # Turning off standard pickup suppresses the fast template path.
        detector.configure_filter(exact_labels=(PICKUP_LABEL_HARVEST,))
        canvas = _draw_f_and_pickup_frame(detector)
        self.assertIsNone(detector.detect(canvas))

    def test_trailing_pill_text_skips_fast_path_and_blocks_split_snowball_ocr(self) -> None:
        detector = PickupDetector(exact_labels=(PICKUP_LABEL_PICK,))
        canvas = _draw_f_and_pickup_frame(detector, trailing_text_ink=True)
        # Even with empty blacklist and split OCR tokens ["拾取", "雪球"], must not trigger as bare "拾取".
        rt_split = _FakeRuntime([
            _FakeOcrHit("拾取", (882, 434, 38, 22)),
            _FakeOcrHit("雪球", (922, 434, 38, 22)),
        ])
        self.assertIsNone(detector.detect(canvas, runtime=rt_split))
        self.assertEqual(rt_split.ocr_calls, 1)

        # Enabling snowball sub-toggle accepts the exact combined label.
        detector.configure_filter(exact_labels=(PICKUP_LABEL_PICK, PICKUP_LABEL_SNOWBALL))
        hit = detector.detect(canvas, runtime=rt_split)
        self.assertIsNotNone(hit)
        self.assertEqual(hit.kind, "ocr")
        self.assertEqual(hit.label, PICKUP_LABEL_SNOWBALL)

    def test_ocr_extracts_harvest_ignoring_distant_background_text(self) -> None:
        detector = PickupDetector(exact_labels=(PICKUP_LABEL_HARVEST,))
        canvas = _draw_f_and_pickup_frame(detector, include_pickup_tpl=False)
        rt = _FakeRuntime([
            _FakeOcrHit("采摘", (882, 434, 38, 22)),
            _FakeOcrHit("莫白", (1010, 434, 36, 22)),
        ])
        hit = detector.detect(canvas, runtime=rt)
        self.assertIsNotNone(hit)
        self.assertEqual(hit.kind, "ocr")
        self.assertEqual(hit.label, PICKUP_LABEL_HARVEST)


if __name__ == "__main__":
    unittest.main()
