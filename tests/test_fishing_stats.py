"""Offline regression tests for catch-name OCR filtering and the fishing stats ledger."""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

import numpy as np

try:
    from tests._support import ensure_runtime_stubs
except ImportError:
    from _support import ensure_runtime_stubs

ensure_runtime_stubs()
import fish_rarity as fr_mod  # noqa: E402
import fishing_stats as fs_mod  # noqa: E402
import fishing_vision as fv_mod  # noqa: E402


@dataclass
class _FakeHit:
    text: str
    box: tuple[int, int, int, int]
    score: float


class _FakeRuntime:
    def __init__(self, responses: dict[tuple[int, int, int, int], list[_FakeHit]], live_frame=None):
        self.responses = responses
        self.live_frame = live_frame
        self.ocr_calls: list[tuple[int, int, int, int]] = []
        self.capture_calls = 0

    def ocr(self, *, roi=None, frame=None):
        del frame
        key = tuple(roi)
        self.ocr_calls.append(key)
        return list(self.responses.get(key, []))

    def capture(self):
        self.capture_calls += 1
        return self.live_frame


class CatchDialogueTests(unittest.TestCase):
    def test_radiant_is_read_on_later_pages_and_one_fish_is_recorded(self) -> None:
        first, second, third, idle = [object() for _ in range(4)]
        text_by_frame = {
            first: ["钓到了尾巴亮黄色的蓝唐王鱼。"],
            second: ["更好的生态让生物焕发了新光彩！"],
            third: ["钓到了尾巴亮黄色的蓝唐王鱼的焕彩个体。"],
        }

        for record_names in (True, False):
            with self.subTest(record_names=record_names):
                captured = iter((second, third, idle))
                reads = []
                skips = []

                def ocr(*, roi, frame):
                    self.assertGreaterEqual(roi[1], fv_mod.DIALOGUE_TEXT_ROI[1])
                    reads.append(frame)
                    return [_FakeHit(txt, (440, 598, 380, 28), 0.99) for txt in text_by_frame[frame]]

                runtime = SimpleNamespace(
                    stopped=False,
                    capture_vertical_scale=0.9,
                    ocr=ocr,
                    sleep=lambda _s: None,
                    capture=lambda: next(captured),
                    press_key=lambda key, **_kw: skips.append(key),
                )
                vision = SimpleNamespace(tool_tab_ready=True, is_tool_visible=lambda frame: frame is idle)
                detect_dialogue = lambda frame: SimpleNamespace(kind="teardrop") if frame in text_by_frame else None
                counts = Counter()
                info = fv_mod.finish_catch_dialogue(
                    runtime, vision, detect_dialogue,
                    dialogue_frame=first, harvest_counts=counts if record_names else None,
                )
                self.assertTrue(info.is_radiant)
                self.assertEqual(info.name, "蓝唐王鱼" if record_names else None)
                self.assertEqual(counts, {"蓝唐王鱼": 1} if record_names else {})
                self.assertEqual(reads, [first, second, third])
                self.assertEqual(skips, ["skip"] * 3)

    def test_waits_for_typing_before_advancing_the_first_page(self) -> None:
        first, complete, idle = [object() for _ in range(3)]
        captured = iter((complete, idle))
        events = []
        def capture():
            frame = next(captured)
            events.append("frame")
            return frame

        def ocr(*, roi, frame):
            events.append("read")
            self.assertIs(frame, complete)
            return [_FakeHit("焕 彩 个体", (470, 598, 210, 28), 0.96)]

        runtime = SimpleNamespace(
            stopped=False, ocr=ocr, sleep=lambda _s: events.append("wait"), capture=capture,
            press_key=lambda *_a, **_kw: events.append("skip"),
        )
        vision = SimpleNamespace(tool_tab_ready=True, is_tool_visible=lambda frame: frame is idle)
        def detect_dialogue(frame):
            if frame is idle:
                return None
            return SimpleNamespace(kind="typing" if frame is first else "teardrop")

        info = fv_mod.finish_catch_dialogue(runtime, vision, detect_dialogue, dialogue_frame=first)
        self.assertTrue(info.is_radiant)
        self.assertEqual(events, ["wait", "frame", "read", "skip", "frame"])


class CatchOcrFilteringTests(unittest.TestCase):
    def test_extract_catch_name_rejects_single_char_water_noise(self) -> None:
        for noisy in ("一", "二", "心", "福", "中", "1K", "CH", "00"):
            self.assertIsNone(fv_mod.extract_catch_name([noisy]))
        self.assertEqual(fv_mod.extract_catch_name(["红衫鱼"]), "红衫鱼")
        self.assertEqual(fv_mod.extract_catch_name(["沙丁鱼"]), "沙丁鱼")
        self.assertEqual(fv_mod.extract_catch_name(["花鳉 ×1"]), "花鳉")
        self.assertEqual(
            fv_mod.extract_catch_name(["钓到了「红鲤鱼」！"], dialogue_only=True),
            "红鲤鱼",
        )

    def test_filter_catch_ocr_hits_rejects_full_roi_fallback_and_low_score(self) -> None:
        roi = fv_mod.CATCH_TOAST_ROI
        hits = [
            _FakeHit(text="红衫鱼", box=(69, 400, 60, 23), score=0.999),
            _FakeHit(text="一", box=roi, score=0.95),  # full-ROI fallback box
            _FakeHit(text="沙丁鱼", box=(67, 401, 62, 22), score=0.45),  # low score
        ]
        filtered = fv_mod.filter_catch_ocr_hits(hits, roi=roi)
        self.assertEqual(filtered, ["红衫鱼"])

    def test_recognize_catch_name_uses_buffered_toast_without_live_capture(self) -> None:
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = _FakeRuntime(
            {
                fv_mod.CATCH_TOAST_ROI: [
                    _FakeHit(text="沙丁鱼", box=(67, 401, 62, 22), score=0.998),
                ],
            },
            live_frame=dummy_frame,
        )
        name = fv_mod.recognize_catch_name(rt, toast_frames=(dummy_frame,), live_fallback=True)
        self.assertEqual(name, "沙丁鱼")
        self.assertEqual(rt.capture_calls, 0)

    def test_recognize_catch_name_falls_back_to_stacked_roi(self) -> None:
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = _FakeRuntime(
            {
                fv_mod.CATCH_TOAST_ROI: [],
                fv_mod.CATCH_TOAST_STACK_ROI: [
                    _FakeHit(text="红衫鱼", box=(70, 342, 60, 22), score=0.995),
                ],
            },
        )
        name = fv_mod.recognize_catch_name(rt, toast_frames=(dummy_frame,), live_fallback=False)
        self.assertEqual(name, "红衫鱼")

    def test_extract_catch_info_descriptive_and_radiant_dialogues(self) -> None:
        # Real first-time dialogue mentioning a comparison fish ("鲷鱼") in its modifier.
        res1 = fv_mod.extract_catch_info(
            ["上钩了！第一次钓到了和海里的鲷鱼有点像的罗非鱼。"],
            dialogue_only=True,
        )
        self.assertEqual(res1, fv_mod.CatchOcrResult(name="罗非鱼", is_radiant=False))

        # Real first-time dialogue without brackets using em-dash phrasing.
        res2 = fv_mod.extract_catch_info(
            ["呼、哈……钓到了——竟然是少见的白云金丝鱼！"],
            dialogue_only=True,
        )
        self.assertEqual(res2, fv_mod.CatchOcrResult(name="白云金丝鱼", is_radiant=False))

        # Species literally containing "炫彩" must not be misclassified as radiant ("焕彩").
        res3 = fv_mod.extract_catch_info(
            ["上钩了！第一次钓到了薄荷炫彩灯鱼。"],
            dialogue_only=True,
        )
        self.assertEqual(res3, fv_mod.CatchOcrResult(name="薄荷炫彩灯鱼", is_radiant=False))

        # Real radiant ("焕彩个体") dialogue, including multi-line OCR split.
        res4 = fv_mod.extract_catch_info(
            ["更好的生态让生物焕发了新光彩！", "钓到了喜欢啃食螺蛳的青鱼的焕彩个体。"],
            dialogue_only=True,
        )
        self.assertEqual(res4, fv_mod.CatchOcrResult(name="青鱼", is_radiant=True))

        # Radiant variant of "薄荷炫彩灯鱼".
        res5 = fv_mod.extract_catch_info(
            ["更好的生态让生物焕发了新光彩！钓到了薄荷炫彩灯鱼的焕彩个体。"],
            dialogue_only=True,
        )
        self.assertEqual(res5, fv_mod.CatchOcrResult(name="薄荷炫彩灯鱼", is_radiant=True))

        # Future unknown species in radiant dialogue falls back to clause-tail regex.
        res6 = fv_mod.extract_catch_info(
            ["更好的生态让生物焕发了新光彩！钓到了神秘的星海荧光鱼的焕彩个体。"],
            dialogue_only=True,
        )
        self.assertEqual(res6, fv_mod.CatchOcrResult(name="星海荧光鱼", is_radiant=True))

        # Toast with radiant marker preserves clean species name + radiant flag.
        res7 = fv_mod.extract_catch_info(["青鱼（焕彩）"])
        self.assertEqual(res7, fv_mod.CatchOcrResult(name="青鱼", is_radiant=True))

    def test_recognize_catch_info_combines_radiant_dialogue_with_toast_name(self) -> None:
        dummy_frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = _FakeRuntime(
            {
                fv_mod.DIALOGUE_TEXT_ROI: [
                    _FakeHit(text="更好的生态让生物焕发了新光彩！", box=(400, 560, 360, 26), score=0.96),
                ],
                fv_mod.CATCH_TOAST_ROI: [
                    _FakeHit(text="青鱼", box=(68, 400, 48, 22), score=0.99),
                ],
            },
        )
        info = fv_mod.recognize_catch_info(
            rt,
            dialogue_frame=dummy_frame,
            toast_frames=(dummy_frame,),
            live_fallback=False,
        )
        self.assertEqual(info, fv_mod.CatchOcrResult(name="青鱼", is_radiant=True))


class FishingStatsLedgerTests(unittest.TestCase):
    def test_live_upsert_and_totals_recomputation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracker = fs_mod.FishingSessionTracker(
                "coastal",
                record_harvest=True,
                meta={"target_quality": "gold_priority"},
                root=root,
                min_flush_interval_s=0.0,
            )
            tracker.record_catch("红衫鱼", is_gold=False, casts=1, red_pauses=0)
            tracker.record_catch("沙丁鱼", is_gold=True, is_new=True, casts=2, red_pauses=2)
            tracker.record_catch(None, is_gold=False, casts=3, red_pauses=1)
            tracker.finish(
                status="completed",
                casts=4,
                eats=1,
                escaped=1,
                timeouts=0,
                meta={"turnarounds": 2},
            )

            path = fs_mod.stats_path(root)
            self.assertTrue(path.is_file())
            doc = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(doc["schema_version"], 1)
            self.assertEqual(len(doc["days"]), 1)

            day_doc = next(iter(doc["days"].values()))
            self.assertEqual(len(day_doc["sessions"]), 1)
            session = day_doc["sessions"][0]
            self.assertEqual(session["status"], "completed")
            self.assertEqual(session["casts"], 4)
            self.assertEqual(session["catches"], 3)
            self.assertEqual(session["gold_catches"], 1)
            self.assertEqual(session["new_catches"], 1)
            self.assertEqual(session["unidentified_catches"], 1)
            self.assertEqual(session["fish"], {"红衫鱼": 1, "沙丁鱼": 1})

            totals = doc["totals"]
            self.assertEqual(totals["total_catches"], 3)
            self.assertEqual(totals["total_gold_catches"], 1)
            self.assertEqual(totals["total_unidentified_catches"], 1)
            self.assertEqual(totals["fish"]["红衫鱼"]["count"], 1)
            self.assertEqual(totals["by_mode"]["coastal"]["catches"], 3)

    def test_empty_session_is_not_written(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracker = fs_mod.FishingSessionTracker("assist", root=root)
            self.assertFalse(tracker.finish(status="completed", casts=0, catches=0))
            self.assertFalse(fs_mod.stats_path(root).exists())

    def test_purple_and_gold_fish_rarity_tracking_and_summary(self) -> None:
        from collections import Counter

        # Known species & OCR aliases resolve cleanly; ordinary species ignore false glare hints.
        self.assertEqual(fr_mod.resolve_fish_rarity("青衣鱼"), "gold")
        self.assertEqual(fr_mod.resolve_fish_rarity("月亮鱼"), "gold")
        self.assertEqual(fr_mod.resolve_fish_rarity("东星斑"), "purple")
        self.assertEqual(fr_mod.resolve_fish_rarity("赤紅"), "purple")
        self.assertEqual(fr_mod.resolve_fish_rarity("虎河豚"), "purple")
        self.assertIsNone(fr_mod.resolve_fish_rarity("沙丁鱼", observed_rarity="gold"))
        self.assertIsNone(fr_mod.resolve_fish_rarity("鮭鱼", observed_rarity="purple"))
        # Unknown future species honor runtime toast-badge rarity.
        self.assertEqual(fr_mod.resolve_fish_rarity("星海幻鲸", observed_rarity="gold"), "gold")
        self.assertEqual(fr_mod.resolve_fish_rarity("星海紫鳐", observed_rarity="purple"), "purple")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracker = fs_mod.FishingSessionTracker(
                "coastal",
                record_harvest=True,
                root=root,
                min_flush_interval_s=0.0,
            )
            tracker.record_catch("沙丁鱼", rarity="normal", casts=1)
            tracker.record_catch("东星斑", rarity="purple", casts=2)
            tracker.record_catch("赤紅", casts=3)
            tracker.record_catch("青衣鱼", is_gold=True, rarity="gold", casts=4)
            tracker.record_catch("星海幻鲸", rarity="gold", casts=5)
            tracker.record_catch(None, rarity="purple", casts=6)
            tracker.finish(status="completed", casts=6)

            doc = json.loads(fs_mod.stats_path(root).read_text(encoding="utf-8"))
            day_doc = next(iter(doc["days"].values()))
            session = day_doc["sessions"][0]
            self.assertEqual(session["purple_catches"], 3)
            self.assertEqual(session["gold_rarity_catches"], 2)
            self.assertEqual(
                session["fish_rarity"],
                {"东星斑": "purple", "赤紅": "purple", "青衣鱼": "gold", "星海幻鲸": "gold"},
            )
            self.assertEqual(day_doc["summary"]["purple_catches"], 3)
            self.assertEqual(day_doc["summary"]["gold_rarity_catches"], 2)
            self.assertEqual(doc["totals"]["total_purple_catches"], 3)
            self.assertEqual(doc["totals"]["total_gold_rarity_catches"], 2)
            self.assertEqual(doc["totals"]["fish"]["青衣鱼"]["rarity"], "gold")
            self.assertEqual(doc["totals"]["fish"]["东星斑"]["rarity"], "purple")
            self.assertEqual(doc["totals"]["fish"]["星海幻鲸"]["rarity"], "gold")
            self.assertNotIn("rarity", doc["totals"]["fish"]["沙丁鱼"])

            summary = fv_mod.format_harvest_summary(
                Counter({"沙丁鱼": 5, "东星斑": 2, "青衣鱼": 1, "星海幻鲸": 1}),
                total_catches=9,
                fish_rarity=tracker.fish_rarity,
            )
            self.assertIn("青衣鱼[金] ×1", summary)
            self.assertIn("星海幻鲸[金] ×1", summary)
            self.assertIn("东星斑[紫] ×2", summary)
            self.assertIn("沙丁鱼 ×5", summary)
            self.assertLess(summary.index("青衣鱼[金]"), summary.index("东星斑[紫]"))
            self.assertLess(summary.index("东星斑[紫]"), summary.index("沙丁鱼"))

    def test_python_and_typescript_fish_rarity_catalogs_stay_in_sync(self) -> None:
        import re

        ts_path = Path(__file__).resolve().parents[1] / "client" / "src" / "utils" / "fishRarity.ts"
        ts_src = ts_path.read_text(encoding="utf-8")

        def _extract_set(const_name: str) -> set[str]:
            match = re.search(rf"const {const_name} = new Set<string>\(\[(.*?)\]\);", ts_src, re.S)
            self.assertIsNotNone(match, f"Missing {const_name} in fishRarity.ts")
            assert match is not None
            return set(re.findall(r"'([^']+)'", match.group(1)))

        self.assertEqual(_extract_set("GOLD_FISH_NAMES"), set(fr_mod.GOLD_FISH_NAMES))
        self.assertEqual(_extract_set("PURPLE_FISH_NAMES"), set(fr_mod.PURPLE_FISH_NAMES))
        self.assertEqual(_extract_set("NORMAL_FISH_NAMES"), set(fr_mod.NORMAL_FISH_NAMES))
        self.assertFalse(fr_mod.GOLD_FISH_NAMES & fr_mod.PURPLE_FISH_NAMES)
        self.assertFalse(fr_mod.GOLD_FISH_NAMES & fr_mod.NORMAL_FISH_NAMES)
        self.assertFalse(fr_mod.PURPLE_FISH_NAMES & fr_mod.NORMAL_FISH_NAMES)
        self.assertGreaterEqual(len(fr_mod.ALL_KNOWN_FISH_NAMES), 184)

    def test_radiant_catch_tracking_and_totals_aggregation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tracker = fs_mod.FishingSessionTracker(
                "spot",
                record_harvest=True,
                root=root,
                min_flush_interval_s=0.0,
            )
            tracker.record_catch("青鱼", is_new=True, is_radiant=True, casts=1)
            tracker.record_catch("青鱼", casts=2)
            tracker.record_catch("东星斑", is_gold=True, is_radiant=True, casts=3)
            tracker.record_catch(None, is_radiant=True, casts=4)
            tracker.finish(status="completed", casts=4)

            # Second session via coastal sync + note_catch_radiant.
            tracker2 = fs_mod.FishingSessionTracker(
                "coastal",
                record_harvest=True,
                root=root,
                min_flush_interval_s=0.0,
            )
            tracker2.note_catch_radiant("青鱼")
            tracker2.finish(status="completed", casts=2, catches=1, fish={"青鱼": 1})

            doc = json.loads(fs_mod.stats_path(root).read_text(encoding="utf-8"))
            day_doc = next(iter(doc["days"].values()))
            self.assertEqual(day_doc["summary"]["radiant_catches"], 4)
            self.assertEqual(day_doc["radiant_fish"], {"青鱼": 2, "东星斑": 1})
            self.assertEqual(doc["totals"]["total_radiant_catches"], 4)
            self.assertEqual(doc["totals"]["fish"]["青鱼"]["count"], 3)
            self.assertEqual(doc["totals"]["fish"]["青鱼"]["radiant_count"], 2)
            self.assertEqual(doc["totals"]["fish"]["东星斑"]["radiant_count"], 1)
            self.assertEqual(doc["totals"]["by_mode"]["spot"]["radiant_catches"], 3)
            self.assertEqual(doc["totals"]["by_mode"]["coastal"]["radiant_catches"], 1)


if __name__ == "__main__":
    unittest.main()
