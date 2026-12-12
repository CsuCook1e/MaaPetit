from __future__ import annotations

from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np

from maapetit.agent import coastal_vision as cv_mod
from maapetit.agent import fishing_vision as fv_mod


class CoastalAdaptiveTrackerEncapsulationTests(unittest.TestCase):
    def test_coupled_fields_are_read_only_and_transitions_enforce_bounds(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker(global_scale=0.1)
        self.assertEqual(tracker.global_scale, tracker.MIN_SCALE)
        self.assertIsNone(tracker.reticle_gain)
        self.assertEqual(tracker.verify_reject_streak, 0)
        self.assertEqual(tracker.last_ocean_mode, "init")

        for attr, value in (
            ("global_scale", 1.0),
            ("reticle_gain", (3.0, 3.0)),
            ("verify_reject_streak", 2),
            ("last_ocean_mode", "static"),
            ("ema_v", 50.0),
            ("fallback_streak", 1),
            ("hit_count", 1),
            ("false_positive_count", 1),
        ):
            with self.assertRaises(AttributeError):
                setattr(tracker, attr, value)

        with self.assertRaises(TypeError):
            tracker.branch_bias["primary"] = 9.0  # type: ignore[index]

        tracker.record_reticle_gain(0.05, 99.0)
        self.assertEqual(tracker.reticle_gain, (0.5, 10.0))

        tracker.observe_ai_ocean(has_ocean=True)
        self.assertEqual(tracker.last_ocean_mode, "ai_seg")
        tracker.observe_ai_ocean(has_ocean=False)
        self.assertEqual(tracker.last_ocean_mode, "ai_lost")

        cand = cv_mod.FishShadow(400.0, 300.0, 220, 45.0, (380, 285, 40, 30), 180.0, False, "day_neutral")
        self.assertIsNone(tracker.record_verify_result(verified=False, candidate=cand, now=1.0))
        self.assertEqual(tracker.verify_reject_streak, 1)
        self.assertIsNone(tracker.record_verify_result(verified=True, candidate=cand, now=2.0))
        self.assertEqual(tracker.verify_reject_streak, 0)


class ReticleServoAndAimFsmTests(unittest.TestCase):
    def test_reticle_servo_calibration_clamp_and_rollback(self) -> None:
        tracker = cv_mod.CoastalAdaptiveTracker()
        servo = cv_mod._ReticleServo(tracker, vertical_scale=1.0)
        self.assertFalse(servo.calibrated)

        r0 = cv_mod.CastReticle("miss", 500, 300, 0.9, 0.4, 8, 50)
        moves: list[tuple[int, int]] = []
        servo.send_single(object(), r0, 200, 0, move_fn=lambda _c, dx, dy, **_kw: moves.append((dx, dy)))
        r1 = cv_mod.CastReticle("miss", 600, 300, 0.9, 0.4, 8, 50)
        servo.calibrate(r1)
        self.assertTrue(servo.calibrated)
        self.assertIsNotNone(tracker.reticle_gain)
        assert tracker.reticle_gain is not None
        self.assertAlmostEqual(tracker.reticle_gain[0], 0.55 * 3.2 + 0.45 * 2.0, places=3)

        # Clamped when a large delta barely moves the reticle.
        servo.send_single(object(), r1, 150, 0, move_fn=lambda _c, dx, dy, **_kw: moves.append((dx, dy)))
        self.assertTrue(servo.is_clamped(cv_mod.CastReticle("miss", 602, 300, 0.9, 0.4, 8, 50)))
        self.assertFalse(servo.is_clamped(cv_mod.CastReticle("miss", 630, 300, 0.9, 0.4, 8, 50)))

        # Nudge slips off solid -> rolls back to original solid lock cleanly.
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        rt = SimpleNamespace(controller=object(), sleep=lambda _s: None, capture=lambda: frame)
        seq = iter([
            cv_mod.CastReticle("miss", 620, 300, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
        ])
        nudge_moves: list[tuple[int, int]] = []
        outcome = servo.try_nudge_with_rollback(
            rt,  # type: ignore[arg-type]
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
            40,
            -20,
            detect_reticle=lambda _f, _h: next(seq, None),
            move_fn=lambda _c, dx, dy, **_kw: nudge_moves.append((dx, dy)),
        )
        self.assertIsInstance(outcome, cv_mod._NudgeHit)
        assert isinstance(outcome, cv_mod._NudgeHit)
        self.assertTrue(outcome.rolled_back)
        self.assertEqual(nudge_moves, [(40, -20), (-40, 20)])

        # Nudge slips off both forward and rollback -> _NudgeSlipped.
        seq_fail = iter([
            cv_mod.CastReticle("miss", 620, 300, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("miss", 600, 300, 0.9, 0.4, 8, 50),
        ])
        outcome_fail = servo.try_nudge_with_rollback(
            rt,  # type: ignore[arg-type]
            cv_mod.CastReticle("hit", 600, 300, 0.95, 0.96, 0, 180),
            40,
            0,
            detect_reticle=lambda _f, _h: next(seq_fail, None),
            move_fn=lambda _c, dx, dy, **_kw: None,
        )
        self.assertIsInstance(outcome_fail, cv_mod._NudgeSlipped)

    def test_strict_mode_without_initial_target_cancels_cleanly_on_empty_scan(self) -> None:
        frame = np.zeros((720, 1280, 3), dtype=np.uint8)
        clock = [0.0]

        def _sleep(sec: float) -> None:
            clock[0] += sec

        rt = SimpleNamespace(
            stopped=False,
            controller=object(),
            capture_vertical_scale=1.0,
            capture=lambda: frame,
            sleep=_sleep,
            find_text=lambda *a, **kw: None,
            log=lambda *a, **kw: None,
        )
        adapter = SimpleNamespace(release=lambda: None, check=lambda: None)
        fvision = SimpleNamespace(tool_tab_ready=False, rod_action_ready=False)
        rets = iter([
            cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50),
            cv_mod.CastReticle("red", 900, 570, 0.2, 0.6, 0, 400),
        ])
        coastal = SimpleNamespace(detect_cast_reticle=lambda _f, **_kw: next(rets, None))

        with (
            patch("maapetit.agent.navigation.controller.relative_camera", return_value=True),
            patch("maapetit.agent.task_control.task_time.monotonic", side_effect=lambda: clock[0]),
            patch.object(fv_mod, "set_left_hold", return_value=True),
        ):
            res = cv_mod.aim_and_cast_reticle(
                rt,  # type: ignore[arg-type]
                adapter,  # type: ignore[arg-type]
                coastal,  # type: ignore[arg-type]
                fvision,  # type: ignore[arg-type]
                mode="strict",
                initial_target=None,
                ocean_side="left",
                fish_detector=lambda _f: [],
            )

        self.assertEqual(res.status, "cancelled")
        self.assertEqual(res.cancel_reason, "target_lost")

    def test_gold_only_first_frame_flicker_preserves_first_live_snap_for_camera_shift_reanchor(self) -> None:
        initial_gold = cv_mod.FishShadow(
            260.0, 220.0, 420, 80.0, (240, 200, 40, 40), 380.0, is_gold=True, source="ai_gold",
        )
        nearby_ordinary = cv_mod.FishShadow(
            290.0, 235.0, 320, 50.0, (270, 220, 40, 30), 360.0, is_gold=False, source="ai_fish",
        )
        shifted_gold = cv_mod.FishShadow(
            620.0, 260.0, 430, 82.0, (600, 240, 40, 40), 260.0, is_gold=True, source="ai_gold",
        )
        ret = cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50)
        logs: list[str] = []
        rt = SimpleNamespace(log=lambda msg, **_kw: logs.append(str(msg)))

        # Frame 1: gold fish flickers out while an ordinary fish sits within 75px of the pre-aim
        # coordinates. `preserve_metadata=True` must keep `first_live_snap=True` and
        # `first_snap_miss_streak=1` (while `live_synced` stays False).
        phase0 = cv_mod._ApproachTarget(target=cv_mod._TrackedFish.from_initial(initial_gold, 0.0))
        phase1 = cv_mod._refresh_phase_from_scan(
            phase0,
            ret,
            [nearby_ordinary],
            0.12,
            strict=True,
            track_coastal_target=True,
            quality_policy="gold_only",
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertIsInstance(phase1, cv_mod._ApproachTarget)
        assert isinstance(phase1, cv_mod._ApproachTarget)
        self.assertTrue(phase1.target.first_live_snap)
        self.assertEqual(phase1.target.first_snap_miss_streak, 1)
        self.assertFalse(phase1.target.live_synced)
        self.assertTrue(phase1.target.is_gold)

        # Frame 2: the real gold fish appears ~331px away (>210px snap radius, <=460px re-anchor
        # radius). Because `first_live_snap` and `first_snap_miss_streak=1` were preserved, frame 2
        # hits `next_miss >= 2` and re-anchors cleanly onto the shifted gold fish.
        phase2 = cv_mod._refresh_phase_from_scan(
            phase1,
            ret,
            [shifted_gold],
            0.24,
            strict=True,
            track_coastal_target=True,
            quality_policy="gold_only",
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertIsInstance(phase2, cv_mod._ApproachTarget)
        assert isinstance(phase2, cv_mod._ApproachTarget)
        self.assertAlmostEqual(phase2.target.x, shifted_gold.cx)
        self.assertAlmostEqual(phase2.target.y, shifted_gold.cy)
        self.assertFalse(phase2.target.first_live_snap)
        self.assertEqual(phase2.target.first_snap_miss_streak, 0)
        self.assertTrue(phase2.target.live_synced)
        self.assertTrue(any("已重锚" in m for m in logs))

    def test_awaiting_target_steering_step_enters_water_sweep_in_non_strict_mode(self) -> None:
        servo = cv_mod._ReticleServo(cv_mod.CoastalAdaptiveTracker(), vertical_scale=1.0)
        ret = cv_mod.CastReticle("miss", 500, 320, 0.9, 0.4, 8, 50)
        evidence = cv_mod._AimEvidence(last_frame=np.zeros((720, 1280, 3), dtype=np.uint8))
        rt = SimpleNamespace(log=lambda *_a, **_kw: None)

        non_strict = cv_mod._compute_steering_step(
            cv_mod._AwaitingTarget(),
            ret,
            servo,
            strict=False,
            predictive_lead=False,
            evidence=evidence,
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertEqual(non_strict, cv_mod._SteeringMove(phase=cv_mod._WaterSweep(step=0), move=None))

        strict_res = cv_mod._compute_steering_step(
            cv_mod._AwaitingTarget(),
            ret,
            servo,
            strict=True,
            predictive_lead=False,
            evidence=evidence,
            runtime=rt,  # type: ignore[arg-type]
        )
        self.assertEqual(
            strict_res,
            cv_mod._ExitNeedCancelPull(reason="target_lost", abort_triggered=False, target=None),
        )


if __name__ == "__main__":
    unittest.main()
