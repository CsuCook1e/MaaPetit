"""Top-down coastal patrol auto-fishing state machine for 《星布谷地》(Petit Planet).

Workflow:
1. Camera pitch lock (`最俯视视角`): Push camera pitch down to full top-down view and
   detect which side of the screen holds the deep ocean (`"left"` or `"right"`).
2. Coastline visual-servoing patrol (`沿海岸分界线巡逻`): Walk forward along the beach /
   shallow coral shoal while pure-pursuit camera yaw keeps the deep-water drop-off
   boundary aligned at a steady offset from screen center.
3. Fish spotting & closed-loop aiming (`鱼影发现与抛竿点闭环瞄准`):
   - Continuously scan open deep ocean for dark fish silhouettes and fish schools.
   - When a castable fish enters the mid-screen zone, stop walking and hold Left Mouse
     Button to reveal the 2D cast reticle (camera locks while aiming).
   - Steer the reticle onto the fish with self-calibrating proportional mouse deltas
     until the reticle transitions from dashed (`miss`) to solid glowing ring (`hit`),
     then release immediately to cast.
   - If the fish is out of cast range, drag the reticle onto land (`red`) to cancel
     cleanly (or retract immediately if cast), then continue patrolling.
4. Fishing takeover (`自动咬钩与红线防断线收线`): Hand off to shared `FishingVision` +
   `run_reel_loop` (using top-down water-band bounds), auto-dismiss new-catch dialogue,
   record OCR harvest counts, restore top-down pitch, and resume patrolling.
5. Stall turnaround & stamina guard (`卡阻自动掉头往返 + 零饥饿自动吃食物`):
   - Measure static-shore scrolling motion while walking; clear minor beach rocks with a
     short inland sidestep, and execute a clean 180-degree coastline turnaround (flipping
     `ocean_side`) when blocked by piers, cliffs, or beach ends for infinite patrol.
   - Reuse `FoodVision` zero-hunger auto-eat (`[Z]`) and stop safely on bag full or
     exhausted food.
"""
from __future__ import annotations

from collections import Counter

import numpy as np
from maa.custom_action import CustomAction

from client_config import parse_custom_param
from coastal_ai import analyze_pier_obstacle
from coastal_samples import CoastalSampleCollector, submit_aim_samples
from coastal_vision import (
    COAST_RED_LINE_ROI,
    CoastalAdaptiveTracker,
    CoastalVision,
    FishShadow,
    ShoreFeatures,
    aim_and_cast_reticle,
    detect_runtime_reticle,
    analyze_coastline,
    coastal_scene_motion,
    detect_fish_shadows,
    detect_ocean_side,
    extend_ocean_with_surf,
    extract_shore_features,
    match_shore_progress,
    normalize_fish_target_quality,
    segment_coastal_scene,
    segment_open_ocean,
    select_fish_shadows,
)
from daily.exploration import DialogueDetector
from daily.runtime import Runtime
from game_view import DisplayProfile
from fishing_stats import FishingSessionTracker
from fishing_vision import (
    BAG_FULL_KEYWORDS,
    BiteHit,
    CATCH_TOAST_ROI,
    CENTER_TOAST_ROI,
    DIALOGUE_TEXT_ROI,
    FishingVision,
    MAX_EAT_ATTEMPTS,
    NO_STAMINA_KEYWORDS,
    REJECT_CAST_KEYWORDS,
    detect_incoming_call_popup,
    dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped,
    extract_catch_name,
    format_harvest_summary,
    is_cast_line_active,
    is_idle_hud,
    is_map_overlay_frame,
    recognize_catch_name,
    retract_cast_and_wait,
    run_reel_loop,
)
from food_vision import FoodVision, dismiss_overeat_confirm, perform_safe_eat
from navigation.controller import ForegroundInput, relative_camera
from registration import agent_action
from task_control import task_time


def _cancel_fish_cooldown_s(cancel_reason: str | None) -> float:
    """Return post-cancel patrol cooldown: fast rescan on transient reticle loss, walk past static misses."""
    if cancel_reason == "no_reticle":
        return 0.35
    if cancel_reason == "on_target_miss":
        return 1.5
    return 2.4


@agent_action("maapetit.coastal_fishing")
class CoastalFishingAction(CustomAction):
    """Autonomous top-down coastal patrol fishing loop for 《星布谷地》."""

    @staticmethod
    def _is_zero_hunger(food_vision: FoodVision, frame) -> bool:
        if not food_vision.ready:
            return False
        st = food_vision.inspect(frame)
        return st.hud_visible and st.hunger_zero

    def _record_catch_ocr(
        self,
        runtime: Runtime,
        counts: Counter[str],
        *,
        dialogue_frame=None,
        toast_frames=(),
        live_fallback: bool = True,
    ) -> str | None:
        name = recognize_catch_name(
            runtime,
            dialogue_frame=dialogue_frame,
            toast_frames=toast_frames,
            live_fallback=live_fallback,
        )
        if name:
            counts[name] += 1
            return name
        return None

    def _ensure_stamina(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        food_vision: FoodVision,
        frame,
        *,
        auto_eat: bool,
    ) -> tuple[bool, int, object]:
        """Ensure character is not at 0 hunger before continuing.

        Returns `(can_continue, eats_added, latest_frame)`.
        """
        if not food_vision.ready:
            return (True, 0, frame)
        food_st = food_vision.inspect(frame)
        if not (food_st.hud_visible and food_st.hunger_zero):
            return (True, 0, frame)

        adapter.release()
        if not auto_eat:
            runtime.log("检测到饥饿值为 0 且未开启自动吃食物，海岸巡逻钓鱼安全停止。")
            return (False, 0, frame)
        if not food_st.food_configured:
            runtime.log("检测到饥饿值为 0，但快捷栏未配置食物，海岸巡逻钓鱼安全停止。")
            return (False, 0, frame)

        ate_ok, eaten_now, latest = perform_safe_eat(
            runtime,
            food_vision,
            frame,
            max_attempts=MAX_EAT_ATTEMPTS,
        )
        if ate_ok:
            if eaten_now > 0:
                runtime.log("检测到饥饿值为 0，已自动按 Z 补充食物。", detail=True)
            return (True, eaten_now, latest)
        runtime.log("连续 2 次按 Z 后饥饿值仍为 0（餐食已耗尽或处于冷却），海岸巡逻钓鱼安全停止。")
        return (False, 0, latest)

    def _try_fallback_eat(
        self,
        runtime: Runtime,
        food_vision: FoodVision,
        ref_frame,
        *,
        auto_eat: bool,
        exhausted_recoveries: int,
        reason: str,
    ) -> tuple[bool, bool, int]:
        if not auto_eat or exhausted_recoveries >= MAX_EAT_ATTEMPTS:
            runtime.log(f"{reason}，海岸巡逻钓鱼安全停止。")
            return (False, False, exhausted_recoveries)
        st_now = food_vision.inspect(ref_frame) if food_vision.ready else None
        if st_now is not None and st_now.hud_visible and not st_now.food_configured:
            runtime.log("检测到角色没有力气且快捷栏未配置食物，海岸巡逻钓鱼安全停止。")
            return (False, False, exhausted_recoveries)
        next_recoveries = exhausted_recoveries + 1
        toast_chk = (
            (lambda f: runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=f) is not None)
            if callable(getattr(runtime, "find_text", None))
            else None
        )
        ate_ok, _, _ = perform_safe_eat(
            runtime,
            food_vision,
            ref_frame,
            max_attempts=1,
            stamina_toast_active_fn=toast_chk,
        )
        return (True, ate_ok, next_recoveries)

    @staticmethod
    def _dismiss_stuck_map_overlay(runtime: Runtime, frame: np.ndarray | None) -> bool:
        """Close an accidentally lingering `M` world map safely: press `M` first, click close only if OCR re-confirms."""
        if frame is None or not is_map_overlay_frame(frame):
            return False
        if not callable(getattr(runtime, "find_text", None)):
            return False
        from navigation.beacon_nav import MAP_CLOSE_PT, VK_M, _is_map_open

        if not _is_map_open(runtime, frame):
            return False
        runtime.log("检测到 M 地图意外滞留（OCR 二次确认），优先按 M 键关闭恢复巡逻。", detail=True)
        runtime.press_key(VK_M, post_delay=0.38)
        if not runtime.stopped:
            after_m = runtime.capture()
            if after_m is not None and _is_map_open(runtime, after_m):
                runtime.click(MAP_CLOSE_PT[0], MAP_CLOSE_PT[1], post_delay=0.32)
        return True

    def _pitch_to_top_down(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        *,
        steps: int = 7,
        dy_step: int = 200,
    ) -> None:
        """Push third-person camera pitch smoothly down to the maximum top-down angle."""
        adapter.check()
        for _ in range(steps):
            if runtime.stopped:
                return
            relative_camera(runtime.controller, 0, dy_step)
            runtime.sleep(0.03)
        runtime.sleep(0.12)

    def _verify_fish_multi_angle(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        target_quality: str = "all",
        tracker: CoastalAdaptiveTracker | None = None,
    ) -> tuple[FishShadow | None, int]:
        """Confirm a fish shadow from a shifted camera angle before committing to cast.

        Briefly yaws slightly toward the ocean (which shifts specular reflections and wave
        shadows differently from a real submerged fish silhouette), checks that a real
        fish shadow persists in open deep ocean, and returns `(verified_fish, yaw_applied)`.
        """
        adapter.check()
        # 1. Confirm after walking momentum settles.
        runtime.sleep(0.15)
        frame1 = runtime.capture()
        raw_f1 = (
            detect_fish_shadows(frame1, tracker=tracker)
            if tracker is not None
            else detect_fish_shadows(frame1)
        )
        f1 = select_fish_shadows(
            [
                f
                for f in raw_f1
                if 125.0 <= f.cy <= 560.0 and f.dist_to_player <= 520.0
            ],
            target_quality=target_quality,
        )
        if not f1:
            return (None, 0)

        # 2. Shift viewing angle slightly toward the ocean side to confirm from a second angle.
        # Allow one brief re-capture (0.10s) if breaking surf momentarily hides the fish on frame2.
        yaw_dx = -65 if ocean_side == "left" else 65
        relative_camera(runtime.controller, yaw_dx, 0)
        for attempt in range(2):
            runtime.sleep(0.12 if attempt == 0 else 0.10)
            if runtime.stopped:
                return (None, yaw_dx)
            frame2 = runtime.capture()
            raw_f2 = (
                detect_fish_shadows(frame2, tracker=tracker)
                if tracker is not None
                else detect_fish_shadows(frame2)
            )
            f2 = select_fish_shadows(
                [
                    f
                    for f in raw_f2
                    if 115.0 <= f.cy <= 575.0 and f.dist_to_player <= 535.0
                ],
                target_quality=target_quality,
            )
            if f2:
                return (f2[0], yaw_dx)

        # No fish confirmed at second angle -> restore original coastline yaw and keep patrolling.
        relative_camera(runtime.controller, -yaw_dx, 0)
        runtime.sleep(0.08)
        return (None, 0)

    def _finish_cast_and_reel(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        vision: FishingVision,
        detector: DialogueDetector,
        food_vision: FoodVision,
        *,
        bite_timeout: float,
        reel_timeout: float,
        auto_eat: bool,
        record_harvest: bool,
        harvest_counts: Counter[str],
        cast_idx: int,
        drop_xy: tuple[int, int] | None = None,
        tracker: CoastalAdaptiveTracker | None = None,
        detect_reticle=None,
    ) -> tuple[str, int]:
        """Confirm cast, wait for golden hook bite, reel in, and dismiss catch dialogue.

        Returns `(outcome, eats_added)` where outcome is `"caught" | "miss" | "stop" | "stopped"`.
        """
        eats_added = 0
        # 1. Confirm cast entered fishing state (bottom-right Tab disappears).
        cast_confirm_deadline = task_time.monotonic() + 2.2
        cast_confirmed = not vision.tool_tab_ready
        exhausted_toast = False
        check_frame = runtime.capture()
        while task_time.monotonic() < cast_confirm_deadline and not runtime.stopped:
            runtime.sleep(0.12)
            check_frame = runtime.capture()
            if vision.tool_tab_ready and not vision.is_tool_visible(check_frame):
                if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame) is not None:
                    exhausted_toast = True
                else:
                    cast_confirmed = True
                break

        if runtime.stopped:
            return ("stopped", eats_added)

        if not exhausted_toast and not cast_confirmed:
            check_frame = runtime.capture()
            if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame) is not None:
                exhausted_toast = True

        if exhausted_toast:
            cont, ate_ok, _ = self._try_fallback_eat(
                runtime,
                food_vision,
                check_frame,
                auto_eat=auto_eat,
                exhausted_recoveries=0,
                reason="检测到角色没有力气无法抛竿",
            )
            if not cont:
                return ("stop", eats_added)
            if ate_ok:
                eats_added += 1
            return ("miss", eats_added)

        if not cast_confirmed:
            if runtime.find_text(REJECT_CAST_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame) is not None:
                runtime.log("本次抛竿提示距离水面过远，恢复巡逻。", detail=True)
            else:
                runtime.log(f"第 {cast_idx} 次抛竿未确认入水，恢复巡逻。", detail=True)
            runtime.sleep(0.45)
            return ("miss", eats_added)

        # 2. Wait for golden hook bite icon (with early retract if target fish clearly swam away).
        bite_deadline = task_time.monotonic() + bite_timeout
        bite_start = task_time.monotonic()
        bite_hit: BiteHit | None = None
        early_dialogue = False
        cast_cancelled = False
        cancelled_by_stamina = False
        escaped_retract = False
        tab_return_streak = 0
        no_nearby_fish_streak = 0
        last_escape_check_at = bite_start
        frame = check_frame

        while task_time.monotonic() < bite_deadline and not runtime.stopped:
            frame = runtime.capture()
            now_b = task_time.monotonic()
            hit = vision.detect_bite(frame)
            if hit is not None:
                bite_hit = hit
                break
            if detector.detect(frame) is not None:
                early_dialogue = True
                break
            if vision.tool_tab_ready and (now_b - bite_start) >= 1.8:
                if vision.is_tool_visible(frame):
                    tab_return_streak += 1
                    if tab_return_streak >= 3:
                        cast_cancelled = True
                        if (
                            self._is_zero_hunger(food_vision, frame)
                            or runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame) is not None
                        ):
                            cancelled_by_stamina = True
                        break
                else:
                    tab_return_streak = 0

            # Real bites on hooked fish arrive in ~4.5-7.5s. If >= 7.5s pass and no fish shadow
            # remains anywhere near the bobber drop point for 3 checks, the fish swam away -> retract early.
            if drop_xy is not None and (now_b - bite_start) >= 7.5 and (now_b - last_escape_check_at) >= 0.45:
                last_escape_check_at = now_b
                dx0, dy0 = drop_xy
                ocean_b = (
                    segment_open_ocean(frame, tracker=tracker)
                    if tracker is not None
                    else segment_open_ocean(frame)
                )
                detected_b = (
                    detect_fish_shadows(frame, ocean_mask=ocean_b, tracker=tracker)
                    if tracker is not None
                    else detect_fish_shadows(frame, ocean_mask=ocean_b)
                )
                nearby = [
                    f
                    for f in detected_b
                    if ((f.cx - dx0) ** 2 + (f.cy - dy0) ** 2) ** 0.5 <= 185.0
                ]
                if not nearby:
                    no_nearby_fish_streak += 1
                    if no_nearby_fish_streak >= 3:
                        escaped_retract = True
                        break
                else:
                    no_nearby_fish_streak = 0
            runtime.sleep(0.06)

        if runtime.stopped:
            return ("stopped", eats_added)

        if cast_cancelled:
            if cancelled_by_stamina:
                cont, ate_ok, _ = self._try_fallback_eat(
                    runtime,
                    food_vision,
                    frame,
                    auto_eat=auto_eat,
                    exhausted_recoveries=0,
                    reason="检测到角色没有力气导致抛竿中断",
                )
                if not cont:
                    return ("stop", eats_added)
                if ate_ok:
                    eats_added += 1
            return ("miss", eats_added)

        if bite_hit is None and not early_dialogue:
            if escaped_retract:
                runtime.log(f"第 {cast_idx} 竿落点附近鱼影已游走，提前收竿重寻。", detail=True)
            else:
                runtime.log(f"第 {cast_idx} 竿等待 {bite_timeout:.0f}s 未咬钩，收竿继续巡逻。", detail=True)
            retract_cast_and_wait(runtime, adapter, vision)
            return ("escaped" if escaped_retract else "miss", eats_added)

        # 3. Reel in with top-down red-line bounds.
        reel_outcome = "new_catch" if early_dialogue else "timeout"
        red_pauses = 0
        dialogue_catch_frame = frame if early_dialogue else None
        toast_catch_frames: tuple = ()
        if bite_hit is not None:
            runtime.log(
                f"第 {cast_idx} 竿检测到咬钩图标（scale={bite_hit.scale:.2f}），自动收线。",
                detail=True,
            )
            reel_result = run_reel_loop(
                adapter,
                vision,
                capture_frame=runtime.capture,
                sleep_fn=runtime.sleep,
                is_stopped=lambda: runtime.stopped,
                now_fn=task_time.monotonic,
                detect_dialogue=detector.detect,
                detect_reticle=detect_reticle,
                reel_timeout=reel_timeout,
                allow_background=False,
                red_line_bounds=COAST_RED_LINE_ROI,
            )
            reel_outcome = reel_result.outcome
            red_pauses = reel_result.red_events
            if reel_result.dialogue_frame is not None:
                dialogue_catch_frame = reel_result.dialogue_frame
            toast_catch_frames = reel_result.catch_toast_frames

        if runtime.stopped or reel_outcome == "stopped":
            return ("stopped", eats_added)

        # 4. Dismiss new-catch dialogue & record harvest name.
        if reel_outcome == "new_catch":
            caught_name = (
                self._record_catch_ocr(
                    runtime,
                    harvest_counts,
                    dialogue_frame=dialogue_catch_frame,
                    toast_frames=toast_catch_frames,
                    live_fallback=False,
                )
                if record_harvest
                else None
            )
            name_tag = f"「{caught_name}」" if caught_name else ""
            runtime.log(f"第 {cast_idx} 竿触发新图鉴/渔获气泡{name_tag}（红线控线 {red_pauses} 次）。", detail=True)
            for _ in range(8):
                if runtime.stopped:
                    return ("stopped", eats_added)
                runtime.press_key("skip", post_delay=0.45)
                after = runtime.capture()
                if vision.tool_tab_ready and vision.is_tool_visible(after):
                    break
                if detector.detect(after) is None:
                    runtime.sleep(0.35)
                    if detector.detect(runtime.capture()) is None:
                        break
            if record_harvest and caught_name is None:
                self._record_catch_ocr(runtime, harvest_counts, live_fallback=True)
            return ("caught", eats_added)

        if reel_outcome == "caught":
            caught_name = None
            if record_harvest:
                if not toast_catch_frames:
                    runtime.sleep(0.25)
                caught_name = self._record_catch_ocr(
                    runtime,
                    harvest_counts,
                    toast_frames=toast_catch_frames,
                    live_fallback=not bool(toast_catch_frames),
                )
            name_tag = f"（{caught_name}）" if caught_name else ""
            runtime.log(f"第 {cast_idx} 竿成功收竿{name_tag}（红线控线 {red_pauses} 次）。", detail=True)
            return ("caught", eats_added)

        runtime.log(f"第 {cast_idx} 竿收线未完成（{reel_outcome}），恢复巡逻。", detail=True)
        return ("miss", eats_added)

    @staticmethod
    def _hold_keys_timed(
        adapter: ForegroundInput,
        key_names: tuple[str, ...],
        duration_s: float,
    ) -> None:
        """Hold one or more movement bindings simultaneously for `duration_s`, always releasing cleanly."""
        bindings = [b for name in key_names if (b := adapter.bindings.get(name)) is not None]
        if not bindings:
            return
        pressed = []
        try:
            for b in bindings:
                adapter._down(b)
                pressed.append(b)
            adapter.wait(duration_s, restore=False)
        finally:
            for b in reversed(pressed):
                adapter._up(b)

    @staticmethod
    def _walk_guarded(
        runtime: Runtime,
        adapter: ForegroundInput,
        key_names: tuple[str, ...],
        max_duration_s: float,
        *,
        ocean_side: str | None = None,
        tracker: CoastalAdaptiveTracker | None = None,
        stop_on_ocean: bool = False,
        stop_on_front_ocean: bool = False,
        stop_if_ocean_lost: bool = False,
        step_s: float = 0.12,
    ) -> str:
        """Hold movement keys up to `max_duration_s`, aborting early on obstacle stall or ocean boundary.

        Returns `"stopped" | "ocean" | "ocean_lost" | "stalled" | "done"`.
        """
        bindings = [b for name in key_names if (b := adapter.bindings.get(name)) is not None]
        if not bindings:
            return "done"
        max_steps = max(1, int(round(max_duration_s / max(0.05, step_s))))
        prev_f = runtime.capture()
        stall_ticks = 0
        pressed = []
        t0 = task_time.monotonic()
        try:
            for b in bindings:
                adapter._down(b)
                pressed.append(b)
            for step_i in range(max_steps):
                if runtime.stopped:
                    return "stopped"
                runtime.sleep(step_s)
                if runtime.stopped:
                    return "stopped"
                cur_f = runtime.capture()
                oc = None
                if stop_on_ocean or stop_on_front_ocean:
                    oc, _ = segment_coastal_scene(cur_f, tracker=tracker)
                    oh, ow = oc.shape[:2]
                    front_corridor = oc[: int(oh * 0.58), int(ow * 0.25) : int(ow * 0.75)]
                    if stop_on_front_ocean and float(np.mean(front_corridor > 0)) >= 0.22:
                        return "ocean"
                    if stop_on_ocean:
                        if ocean_side in ("left", "right"):
                            side_half = oc[:, : ow // 2] if ocean_side == "left" else oc[:, ow // 2 :]
                            if (
                                float(np.mean(side_half > 0)) >= 0.06
                                or float(np.mean(front_corridor > 0)) >= 0.06
                            ):
                                return "ocean"
                        elif float(np.mean(oc > 0)) >= 0.05:
                            return "ocean"
                elif stop_if_ocean_lost:
                    oc = (
                        segment_open_ocean(cur_f, tracker=tracker)
                        if tracker is not None
                        else segment_open_ocean(cur_f)
                    )
                    if float(np.mean(oc > 0)) < 0.06:
                        return "ocean_lost"
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc)
                prev_f = cur_f
                # Ignore the initial ~0.25s character turn-around animation (especially when
                # pressing backward/strafe) so smooth beaches never abort retreats prematurely.
                if step_i >= 2 and mot < 1.25:
                    stall_ticks += 1
                    if stall_ticks >= 4:
                        return "stalled"
                else:
                    stall_ticks = 0
                if (task_time.monotonic() - t0) >= max_duration_s:
                    break
        finally:
            for b in reversed(pressed):
                adapter._up(b)
        return "done"

    def _reacquire_lost_coast(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        last_ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker | None = None,
    ) -> tuple[str | None, bool]:
        """Recover when deep ocean completely leaves view (e.g., wide shoal or inland drift).

        1. First scans 360 deg in place (zero blind forward steps) to catch simple camera
           misalignment or post-cast orientation shifts.
        2. If no ocean is visible anywhere around the player, probes up to 4 outward headings
           (starting toward `last_ocean_side`, then rotating 90 deg per leg) with motion-guarded
           walking: stops immediately on spotting ocean, or backs off and sidesteps around
           blocking boulders instead of grinding into them.
        3. Returns `(None, False)` if all probes fail so patrol stops safely instead of looping.
        """
        adapter.release()
        scan_sign = -1 if last_ocean_side == "left" else 1

        def _align_side_on_ocean(frame, ocean_mask) -> str:
            side = detect_ocean_side(frame, ocean_mask=ocean_mask)
            if side is not None:
                return side
            # Ocean is centered directly ahead/behind: turn ~90 deg away from last_ocean_side
            # so the deep water sits cleanly along our flank.
            for _ in range(3):
                if runtime.stopped:
                    return last_ocean_side
                relative_camera(runtime.controller, -scan_sign * 240, 0)
                runtime.sleep(0.08)
            chk_f = runtime.capture()
            chk_oc, _ = segment_coastal_scene(chk_f, tracker=tracker)
            return detect_ocean_side(chk_f, ocean_mask=chk_oc) or last_ocean_side

        def _scan_360() -> tuple[str | None, bool]:
            for _ in range(12):
                if runtime.stopped:
                    return (None, False)
                relative_camera(runtime.controller, scan_sign * 240, 0)
                runtime.sleep(0.08)
                f = runtime.capture()
                oc, _ = segment_coastal_scene(f, tracker=tracker)
                if float(np.mean(oc > 0)) >= 0.05:
                    return (_align_side_on_ocean(f, oc), True)
            return (None, False)

        # 1. Clean in-place 360-degree camera scan first.
        found_side, ok = _scan_360()
        if ok or runtime.stopped:
            return (found_side, ok)

        # 2. Outward guarded escape probes (start toward last_ocean_side, then +90 deg each leg).
        for probe_idx in range(4):
            if runtime.stopped:
                return (None, False)
            # Rotate ~90 deg toward next candidate direction, watching for ocean on every yaw step.
            for _ in range(3):
                if runtime.stopped:
                    return (None, False)
                relative_camera(runtime.controller, scan_sign * 240, 0)
                runtime.sleep(0.08)
                f_turn = runtime.capture()
                oc_turn, _ = segment_coastal_scene(f_turn, tracker=tracker)
                if float(np.mean(oc_turn > 0)) >= 0.05:
                    self._pitch_to_top_down(runtime, adapter, steps=3, dy_step=160)
                    return (_align_side_on_ocean(f_turn, oc_turn), True)

            walk_res = self._walk_guarded(
                runtime,
                adapter,
                ("forward",),
                2.2,
                ocean_side=None,
                tracker=tracker,
                stop_on_ocean=True,
            )
            if walk_res == "stopped" or runtime.stopped:
                return (None, False)
            if walk_res == "ocean":
                f_hit = runtime.capture()
                oc_hit, _ = segment_coastal_scene(f_hit, tracker=tracker)
                self._pitch_to_top_down(runtime, adapter, steps=3, dy_step=160)
                return (_align_side_on_ocean(f_hit, oc_hit), True)
            if walk_res == "stalled":
                # Blocked by a boulder/tree/fence: immediately back off and sidestep around it.
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward",),
                    0.55,
                    ocean_side=None,
                    tracker=tracker,
                )
                if runtime.stopped:
                    return (None, False)
                strafe_key = "right" if probe_idx % 2 == 0 else "left"
                strafe_res = self._walk_guarded(
                    runtime,
                    adapter,
                    (strafe_key,),
                    0.85,
                    ocean_side=None,
                    tracker=tracker,
                    stop_on_ocean=True,
                )
                if strafe_res == "stopped" or runtime.stopped:
                    return (None, False)
                if strafe_res == "ocean":
                    f_hit = runtime.capture()
                    oc_hit, _ = segment_coastal_scene(f_hit, tracker=tracker)
                    self._pitch_to_top_down(runtime, adapter, steps=3, dy_step=160)
                    return (_align_side_on_ocean(f_hit, oc_hit), True)

        return (None, False)

    def _bypass_pier_obstacle(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker | None = None,
        near_feet_px: int = 0,
    ) -> bool:
        """Proactively glide around a wooden coastal pier while continuously watching the pier mask.

        Single continuous closed-loop visual-servoing pass (zero camera rotation, zero blind
        timers) relative to the live pier bounding box around the player at `(640, 420)`:
          - While pier is ahead and its inland edge overlaps our lane: glide diagonally
            (`forward + inland`) to keep the pier in view while clearing the ramp tip; pause
            `forward` briefly only if the pier gets close (`pier_bottom_y >= 260`) before
            horizontal clearance is reached so we never bump the wooden side curb.
          - Once horizontally clear (`clearance >= 75 px`): walk straight `forward` hugging
            the ramp tip until the pier's trailing edge (`pier_top_y`) visibly passes behind
            the player's feet (`>= 445 px`).
          - Immediately glide diagonally back seaward (`forward + seaward`) onto the normal
            shoreline offset (`ocean_ratio >= 0.14` and `steer_err_x` on lane).

        Returns True when the pier is cleared and the shoreline is re-acquired; returns False
        if physically blocked so the caller falls back to `_turn_around`.
        """
        adapter.release()
        fwd_b = adapter.bindings.get("forward")
        inland_key = "right" if ocean_side == "left" else "left"
        seaward_key = "left" if ocean_side == "left" else "right"
        inland_b = adapter.bindings.get(inland_key)
        seaward_b = adapter.bindings.get(seaward_key)
        if fwd_b is None or inland_b is None or seaward_b is None:
            return False

        player_x = 640.0
        player_feet_y = 420.0
        clear_margin_x = 75.0
        hug_min_x = 50.0
        close_pause_y = 265.0

        def _inland_clearance(p_st) -> float | None:
            if ocean_side == "left":
                return (player_x - p_st.pier_right_x) if p_st.pier_right_x is not None else None
            return (p_st.pier_left_x - player_x) if p_st.pier_left_x is not None else None

        # 0. If already snagged at player feet, step diagonally back-inland briefly first.
        if near_feet_px >= 2500:
            self._hold_keys_timed(adapter, ("backward", inland_key), 0.30)
            if runtime.stopped:
                return False

        held_set: set = set()

        def _set_keys(want: set) -> None:
            for b in list(held_set - want):
                adapter._up(b)
                held_set.remove(b)
            for b in list(want - held_set):
                adapter._down(b)
                held_set.add(b)

        # 1. Continuous pier-watching glide: clear ramp tip and walk right past the pier.
        stalled = False
        seen_pier_beside = False
        cleared_pier = False
        forward_s = 0.0
        prev_f = runtime.capture()
        stall_ticks = 0
        t_last = task_time.monotonic()
        t_start = t_last

        try:
            while not runtime.stopped:
                cur_f = runtime.capture()
                now_t = task_time.monotonic()
                dt = max(0.0, now_t - t_last)
                t_last = now_t
                if fwd_b in held_set:
                    forward_s += dt

                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                p_st = analyze_pier_obstacle(pr_c)
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                prev_f = cur_f

                has_pier = p_st.total_px >= 3500
                if has_pier and p_st.pier_bottom_y is not None and p_st.pier_bottom_y >= 310.0:
                    seen_pier_beside = True

                # Done passing pier once its trailing edge visibly slips behind player's feet,
                # OR it scrolled off the bottom after passing beside us, OR fallback forward time met.
                trailing_passed = (
                    has_pier
                    and p_st.pier_top_y is not None
                    and p_st.pier_top_y >= player_feet_y + 20.0
                    and forward_s >= 0.45
                )
                exited_after_pass = (
                    not has_pier
                    and ((seen_pier_beside and forward_s >= 0.65) or forward_s >= 1.75)
                )
                if trailing_passed or exited_after_pass:
                    cleared_pier = True
                    break

                clr = _inland_clearance(p_st)
                if not has_pier:
                    # Pier temporarily out of side view while passing -> walk straight forward.
                    want = {fwd_b}
                else:
                    pier_close = (
                        p_st.blocking_center
                        or (p_st.pier_bottom_y is not None and p_st.pier_bottom_y >= close_pause_y)
                    )
                    if clr is not None and clr < hug_min_x:
                        # Still overlapping the pier ramp horizontally: pause forward only when
                        # close so we sidestep cleanly; otherwise glide diagonally forward+inland.
                        want = {inland_b} if pier_close else {fwd_b, inland_b}
                    elif clr is not None and clr < clear_margin_x and inland_b in held_set:
                        # Hysteresis band: keep feathering inland until full 75px margin is reached.
                        want = {fwd_b, inland_b}
                    else:
                        # Horizontally clear of the ramp tip -> walk straight past the pier!
                        want = {fwd_b}

                _set_keys(want)

                if mot < 1.3 and (now_t - t_start) >= 0.25:
                    stall_ticks += 1
                else:
                    stall_ticks = 0
                if stall_ticks >= 6:
                    stalled = True
                    break
                if (now_t - t_start) >= 6.0:
                    break
                runtime.sleep(0.10)

            if runtime.stopped or stalled or not cleared_pier:
                return False

            # 2. Smooth diagonal return (`forward + seaward`) back onto the normal shoreline lane
            #    right past the pier, guarding against ever clipping the pier or walking into water.
            reacquired = False
            ret_stall = 0
            t_ret = task_time.monotonic()
            while not runtime.stopped:
                cur_f = runtime.capture()
                now_t = task_time.monotonic()
                oc_c, pr_c = segment_coastal_scene(cur_f, tracker=tracker)
                coast_c = analyze_coastline(
                    cur_f,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=oc_c,
                )
                p_st = analyze_pier_obstacle(pr_c)
                mot = coastal_scene_motion(prev_f, cur_f, ocean_side=ocean_side, ocean_mask=oc_c)
                prev_f = cur_f

                on_lane = (
                    coast_c.steer_err_x is not None
                    and (
                        (ocean_side == "left" and coast_c.steer_err_x >= -65.0)
                        or (ocean_side == "right" and coast_c.steer_err_x <= 65.0)
                    )
                )
                if (
                    (coast_c.ocean_ratio >= 0.14 and on_lane)
                    or coast_c.front_ocean_ratio >= 0.28
                ) and not p_st.blocking_center:
                    reacquired = True
                    break

                # If pier is still somehow close ahead on the seaward side, hold pure forward first.
                pier_still_blocking = (
                    p_st.total_px >= 3500
                    and p_st.pier_top_y is not None
                    and p_st.pier_top_y < player_feet_y
                    and p_st.blocking_center
                )
                _set_keys({fwd_b} if pier_still_blocking else {fwd_b, seaward_b})

                if mot < 1.3 and (now_t - t_ret) >= 0.25:
                    ret_stall += 1
                else:
                    ret_stall = 0
                if ret_stall >= 6 or (now_t - t_ret) >= 3.0:
                    break
                runtime.sleep(0.10)
        finally:
            try:
                _set_keys(set())
            finally:
                adapter.release()

        if runtime.stopped:
            return False

        final_f = runtime.capture()
        final_oc, _ = segment_coastal_scene(final_f, tracker=tracker)
        final_coast = analyze_coastline(
            final_f,
            ocean_side,
            desired_offset_px=desired_offset_px,
            ocean_mask=final_oc,
        )
        return reacquired or final_coast.ocean_ratio >= 0.05

    def _turn_around(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        old_ocean_side: str,
        *,
        desired_offset_px: float,
        tracker: CoastalAdaptiveTracker | None = None,
        recovery_level: int = 0,
    ) -> str:
        """Back away from pier/end-of-beach obstacles and rotate ~180 deg onto the opposite coastline.

        Uses three planet-agnostic geometric safeguards:
        1. Escalating inland clearance (`recovery_level` 0 -> 1 -> 2+) to pull cleanly out of
           45-deg diagonal boulder wedges, 90-deg wooden pier L-corners, and concave rock coves.
        2. Sensitivity-invariant reverse-coastline lock requiring both low front-center ocean
           and dry inland half (`inland_ocean_ratio < 0.14`) plus hold-to-verify confirmation,
           preventing premature 65-110 deg stops caused by open ocean visible through transparent
           AirWalls or past pier decks.
        3. Best-heading rewind fallback if a full sweep finishes without strict lock so the
           camera never spins 360 deg back into the same dead end.
        """
        adapter.release()
        new_side = "right" if old_ocean_side == "left" else "left"
        inland_key = "right" if old_ocean_side == "left" else "left"
        # Turn toward the old ocean side (left when old ocean was on left, right when on right):
        # sweeps across open water until the opposite dry-inland / ocean-side orientation aligns.
        turn_sign = -1 if old_ocean_side == "left" else 1
        step_dx = 175

        if recovery_level <= 0:
            # Back straight out along the proven-clear arrival sand path first, then take a brief
            # collision- & sea-guarded inland sidestep so we clear pier/rock edges without ever
            # wedging into an inland cliff/snow-bank boulder crack.
            self._walk_guarded(
                runtime,
                adapter,
                ("backward",),
                0.95,
                ocean_side=old_ocean_side,
                tracker=tracker,
            )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    (inland_key,),
                    0.30,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            min_steps = 4
        elif recovery_level == 1:
            # Re-stalled shortly after a turnaround (concave boulder cove / snow-cliff wedge):
            # retreat straight further along open sand first, then apply a guarded diagonal/inland
            # clearance that aborts immediately on rock contact or if the ocean leaves view.
            self._walk_guarded(
                runtime,
                adapter,
                ("backward",),
                1.10,
                ocean_side=old_ocean_side,
                tracker=tracker,
            )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward", inland_key),
                    0.55,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    (inland_key,),
                    0.35,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            min_steps = 4
        else:
            # Persistent corner lock / player furniture pocket: guarded diagonal retreat, turn ~80 deg
            # inland, guarded walk out (stopping immediately on rock collision or lost ocean), then
            # rotate back toward the reverse coast.
            back_res = self._walk_guarded(
                runtime,
                adapter,
                ("backward", inland_key),
                0.95,
                ocean_side=old_ocean_side,
                tracker=tracker,
                stop_if_ocean_lost=True,
            )
            if back_res == "stalled" and not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("backward",),
                    0.75,
                    ocean_side=old_ocean_side,
                    tracker=tracker,
                )
            for _ in range(4):
                if runtime.stopped:
                    return new_side
                relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.075)
            if not runtime.stopped:
                self._walk_guarded(
                    runtime,
                    adapter,
                    ("forward",),
                    1.05,
                    ocean_side=None,
                    tracker=tracker,
                    stop_if_ocean_lost=True,
                )
            for _ in range(3):
                if runtime.stopped:
                    return new_side
                relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.075)
            min_steps = 1

        best_step: int | None = None
        best_score = float("inf")
        total_steps = 0
        locked = False
        max_steps = 18

        for step in range(1, max_steps + 1):
            if runtime.stopped:
                return new_side
            relative_camera(runtime.controller, turn_sign * step_dx, 0)
            total_steps = step
            runtime.sleep(0.085)
            if step >= min_steps:
                frame = runtime.capture()
                ocean = (
                    segment_open_ocean(frame, tracker=tracker)
                    if tracker is not None
                    else segment_open_ocean(frame)
                )
                steer_ocean = extend_ocean_with_surf(frame, ocean)
                coast = analyze_coastline(
                    frame,
                    new_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=steer_ocean,
                )
                if coast.has_ahead_coast and coast.steer_err_x is not None:
                    score = (
                        abs(coast.steer_err_x)
                        + 320.0 * max(0.0, coast.inland_ocean_ratio - 0.10)
                        + 260.0 * max(0.0, coast.front_ocean_ratio - 0.50)
                    )
                    if score < best_score:
                        best_score = score
                        best_step = step
                    if (
                        abs(coast.steer_err_x) <= 165.0
                        and coast.front_ocean_ratio < 0.55
                        and coast.inland_ocean_ratio < 0.14
                    ):
                        # Hold-to-verify on a fresh frame without sending another blind turn step.
                        runtime.sleep(0.06)
                        if runtime.stopped:
                            return new_side
                        frame2 = runtime.capture()
                        ocean2 = (
                            segment_open_ocean(frame2, tracker=tracker)
                            if tracker is not None
                            else segment_open_ocean(frame2)
                        )
                        steer_ocean2 = extend_ocean_with_surf(frame2, ocean2)
                        coast2 = analyze_coastline(
                            frame2,
                            new_side,
                            desired_offset_px=desired_offset_px,
                            ocean_mask=steer_ocean2,
                        )
                        if (
                            coast2.has_ahead_coast
                            and coast2.steer_err_x is not None
                            and abs(coast2.steer_err_x) <= 185.0
                            and coast2.front_ocean_ratio < 0.58
                            and coast2.inland_ocean_ratio < 0.18
                        ):
                            locked = True
                            break

        if not locked and best_step is not None and best_step < total_steps:
            for _ in range(total_steps - best_step):
                if runtime.stopped:
                    return new_side
                relative_camera(runtime.controller, -turn_sign * step_dx, 0)
                runtime.sleep(0.06)

        self._last_turnaround_found_coast = bool(locked or best_step is not None)
        self._pitch_to_top_down(runtime, adapter, steps=3, dy_step=160)
        side_cn = "右侧" if new_side == "right" else "左侧"
        if not self._last_turnaround_found_coast:
            runtime.log("掉头环顾暂未看到深海，准备启动绕障寻海恢复。", detail=True)
        elif recovery_level > 0:
            runtime.log(f"检测到死角反复受阻，已升级脱困并掉头沿反方向继续巡逻（海面位于{side_cn}）。")
        else:
            runtime.log(f"检测到海岸尽头或障碍，已掉头沿反方向继续巡逻（海面位于{side_cn}）。")
        return new_side

    def _try_inland_edge_nudge(
        self,
        runtime: Runtime,
        adapter: ForegroundInput,
        ocean_side: str,
        *,
        tracker: CoastalAdaptiveTracker | None = None,
    ) -> bool:
        """Step briefly inland and clear minor shoreline collider bumps before falling back to a U-turn.

        Every movement step uses motion- and ocean-guarded walking so real dead-end rocks,
        cliffs, or narrow coves abort immediately and let the caller run a full 180-deg turnaround.
        """
        adapter.release()
        inland_key = "right" if ocean_side == "left" else "left"
        inland_yaw = 55 if ocean_side == "left" else -55

        res = self._walk_guarded(
            runtime,
            adapter,
            ("backward", inland_key),
            0.30,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        if runtime.stopped or res != "done":
            return False

        res = self._walk_guarded(
            runtime,
            adapter,
            (inland_key,),
            0.35,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        if runtime.stopped or res != "done":
            return False

        relative_camera(runtime.controller, inland_yaw, 0)
        runtime.sleep(0.06)
        if runtime.stopped:
            return False

        res = self._walk_guarded(
            runtime,
            adapter,
            ("forward",),
            0.85,
            ocean_side=ocean_side,
            tracker=tracker,
            stop_if_ocean_lost=True,
        )
        return (not runtime.stopped) and res == "done"

    def run(self, context, argv):
        runtime = Runtime(context)
        fishing_vision = FishingVision(fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN)
        coastal_vision = CoastalVision()
        adaptive_tracker = CoastalAdaptiveTracker()
        detector = DialogueDetector()
        food_vision = FoodVision()
        sampler = CoastalSampleCollector()
        adapter = runtime._foreground_input()

        params = parse_custom_param(argv.custom_action_param)
        max_catches = max(0, min(500, int(params.get("max_catches", 0))))
        bite_timeout = max(8.0, min(40.0, float(params.get("bite_timeout", 18.0))))
        reel_timeout = max(15.0, min(60.0, float(params.get("reel_timeout", 45.0))))
        auto_eat = bool(params.get("auto_eat", True))
        record_harvest = bool(params.get("record_harvest", True))
        target_quality = normalize_fish_target_quality(params.get("target_quality", "all"))
        desired_offset_px = max(-40.0, min(260.0, float(params.get("coast_offset_px", 45.0))))

        if not fishing_vision.bite_ready:
            runtime.log("缺少咬钩图标模板 resource/image/fishing/bite_icon.png，无法启动海岸巡逻钓鱼。")
            return False
        if not coastal_vision.reticle_ready:
            runtime.log("缺少抛竿落点模板 resource/image/fishing/cast_bobber_*.png，无法启动海岸巡逻钓鱼。")
            return False

        target_note = "无限巡逻" if max_catches == 0 else f"目标 {max_catches} 条"
        quality_note = (
            " + 仅钓金边高品质鱼"
            if target_quality == "gold_only"
            else (" + 优先金边高品质鱼" if target_quality == "gold_priority" else "")
        )
        eat_note = " + 零饥饿自动吃食物" if (auto_eat and food_vision.ready) else ""
        runtime.log(f"开始海岸巡逻自动钓鱼（{target_note}，最俯视循海岸线 + 落点闭环瞄准{quality_note}{eat_note}）……")

        fwd_b = adapter.bindings.get("forward")

        casts = 0
        catches = 0
        gold_catches = 0
        eats = 0
        turnarounds = 0
        pier_bypasses = 0
        pier_seen_ticks = 0
        pier_bypass_cooldown_until = 0.0
        aim_cancels = 0
        cancel_reasons: Counter[str] = Counter()
        escaped = 0
        misses = 0
        stop_reason = ""
        harvest_counts: Counter[str] = Counter()
        stats_tracker = FishingSessionTracker(
            "coastal",
            record_harvest=record_harvest,
            meta={"target_quality": target_quality},
        )

        walking = False
        walk_time = 0.0
        last_loop_at = task_time.monotonic()
        stall_ticks = 0
        place_warned = False
        lost_coast_ticks = 0
        turn_in_place_ticks = 0
        last_turnaround_walk = -999.0
        last_inland_nudge_walk = -999.0
        quick_stall_streak = 0
        fish_confirm_streak = 0
        fish_miss_grace = 0
        skip_fish_until = 0.0
        prev_motion_frame = None
        prev_motion_at = 0.0
        place_history: list[tuple[float, ShoreFeatures]] = []
        last_place_sample_walk = -1.0
        stall_grace_until = 0.0
        last_bag_check_at = 0.0
        last_incoming_call_check_at = 0.0
        last_pitch_keep_at = task_time.monotonic()
        last_fish_seen_at = last_pitch_keep_at
        last_no_fish_hint_at = last_pitch_keep_at
        last_err_x = 0.0
        retract_attempts = 0
        rejected_verify_count = 0

        try:
            # Auto-equip fishing rod via Tab tool wheel if holding another tool at startup.
            if not ensure_fishing_rod_equipped(runtime, adapter, fishing_vision):
                return False
            if runtime.stopped:
                return False

            # Lock camera down to full top-down angle and detect initial ocean side.
            self._pitch_to_top_down(runtime, adapter, steps=7, dy_step=200)
            if runtime.stopped:
                return False

            init_frame = runtime.capture()
            init_ocean = segment_open_ocean(init_frame, tracker=adaptive_tracker)
            ocean_side = detect_ocean_side(init_frame, ocean_mask=init_ocean)
            matched_startup_frame = init_frame
            if ocean_side is None:
                # Player may be facing inland or straight down the beach; sweep 360deg before giving up.
                for _ in range(10):
                    if runtime.stopped:
                        return False
                    adapter.check()
                    relative_camera(runtime.controller, 320, 0)
                    runtime.sleep(0.14)
                    scan_frame = runtime.capture()
                    scan_ocean = segment_open_ocean(scan_frame, tracker=adaptive_tracker)
                    candidate_side = detect_ocean_side(scan_frame, ocean_mask=scan_ocean)
                    if candidate_side is not None:
                        ocean_side = candidate_side
                        matched_startup_frame = scan_frame
                        break
            if ocean_side is None:
                sampler.submit(init_frame, "ocean_not_found", meta={"frame_kind": "startup"}, priority=True)
                runtime.log("未在视野中识别到海岸深水区：海岸巡逻仅适用于海边沙滩；淡水河塘请改用「定点自动钓鱼」，星空街市请使用「星空街市绕桥自动钓鱼」。")
                return False
            sampler.submit(matched_startup_frame, "startup_ocean", meta={"frame_kind": "startup", "ocean_side": ocean_side})
            side_cn = "左侧" if ocean_side == "left" else "右侧"
            runtime.log(f"已锁定最俯视视角，检测到海面位于画面{side_cn}，开始沿海岸线巡逻。", detail=True)
            last_loop_at = task_time.monotonic()
            last_fish_seen_at = last_loop_at
            last_no_fish_hint_at = last_loop_at
            stall_grace_until = last_loop_at + 2.0

            while not runtime.stopped:
                if max_catches > 0 and catches >= max_catches:
                    break

                adapter.check()
                frame = runtime.capture()
                now = task_time.monotonic()
                dt_loop = max(0.0, min(0.5, now - last_loop_at))
                last_loop_at = now
                if walking:
                    walk_time += dt_loop

                # 1. Periodic bag full / rod durability stop guard (scoped to toast ROI to avoid full-screen OCR stalls).
                if now - last_bag_check_at >= 3.0:
                    last_bag_check_at = now
                    if runtime.find_text(BAG_FULL_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame) is not None:
                        runtime.log("检测到背包已满或钓具状态提示，海岸巡逻钓鱼安全停止。")
                        break

                # 2. Dismiss lingering catch/dialogue bubble or "还不是很饿" overeat confirmation choice.
                d_hit = detector.detect(frame)
                if d_hit is not None:
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    if d_hit.kind == "choice" and dismiss_overeat_confirm(runtime, frame):
                        prev_motion_frame = None
                        place_history.clear()
                        place_warned = False
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue
                    runtime.press_key("skip", post_delay=0.45)
                    prev_motion_frame = None
                    place_history.clear()
                    place_warned = False
                    continue

                # 2.1 Auto-dismiss top-right incoming friend-call capsule (1.5s throttled, <0.1ms OpenCV).
                if (now - last_incoming_call_check_at) >= 1.5:
                    last_incoming_call_check_at = now
                    call_xy = detect_incoming_call_popup(frame)
                    if call_xy is not None:
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        runtime.log("检测到右上角「友邻来电」弹窗，自动按住 Alt 点击挂断恢复巡逻。")
                        runtime.click(call_xy[0], call_xy[1], post_delay=0.45, hold_alt=True)
                        if runtime.stopped:
                            return False
                        self._pitch_to_top_down(runtime, adapter, steps=2, dy_step=160)
                        prev_motion_frame = None
                        turn_in_place_ticks = 0
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue

                # 3. Pre-patrol zero-hunger check.
                can_cont, eat_inc, frame = self._ensure_stamina(
                    runtime, adapter, food_vision, frame, auto_eat=auto_eat
                )
                eats += eat_inc
                if not can_cont:
                    break
                if eat_inc > 0:
                    walking = False
                    prev_motion_frame = None
                    place_history.clear()
                    place_warned = False
                    stall_ticks = 0
                    # Allow eating animation to finish (it temporarily hides Tab) before
                    # checking for lingering casts or walking stall.
                    stall_grace_until = task_time.monotonic() + 3.2
                    if fishing_vision.tool_tab_ready or fishing_vision.rod_action_ready:
                        eat_settle_until = task_time.monotonic() + 1.8
                        while task_time.monotonic() < eat_settle_until and not runtime.stopped:
                            if is_idle_hud(fishing_vision, frame):
                                break
                            runtime.sleep(0.15)
                            frame = runtime.capture()
                    continue

                # 4. Guard against blocking popups (06:00 monthly card / overeat confirm) or lingering cast line.
                hud_checkable = bool(fishing_vision.tool_tab_ready or fishing_vision.rod_action_ready)
                if hud_checkable and not is_idle_hud(fishing_vision, frame):
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    runtime.sleep(0.22)
                    rechk = runtime.capture()
                    if not runtime.stopped and self._dismiss_stuck_map_overlay(runtime, rechk):
                        prev_motion_frame = None
                        stall_ticks = 0
                        fish_confirm_streak = 0
                        stall_grace_until = task_time.monotonic() + 2.0
                        continue
                    if (
                        not runtime.stopped
                        and detector.detect(rechk) is None
                        and not is_idle_hud(fishing_vision, rechk)
                    ):
                        cleared, _ = dismiss_fishing_blocking_popup(runtime, rechk)
                        if cleared:
                            retract_attempts = 0
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_grace_until = task_time.monotonic() + 2.5
                            continue
                        # Only click LMB to retract when the shifted active-cast rod icon confirms
                        # the line is actually in the water; never click during eating/UI fade animations
                        # (which would accidentally cast an idle rod and trigger a cast/retract loop).
                        if not is_cast_line_active(fishing_vision, rechk):
                            runtime.sleep(0.25)
                            continue
                        retract_attempts += 1
                        runtime.log("检测到鱼线仍处于抛出状态，先自动收竿再继续巡逻。", detail=True)
                        retracted = retract_cast_and_wait(
                            runtime, adapter, fishing_vision, timeout_s=2.6, retries=1
                        )
                        if retracted:
                            retract_attempts = 0
                        elif retract_attempts >= 2:
                            # If clicking still didn't restore the idle HUD (e.g. cast animation
                            # just landed or UI momentarily hid HUD), pause briefly then allow retry
                            # instead of deadlocking forever.
                            runtime.sleep(1.2)
                            retract_attempts = 0
                        prev_motion_frame = None
                        stall_ticks = 0
                        fish_confirm_streak = 0
                        continue
                else:
                    retract_attempts = 0

                # 5. Non-blocking periodic downward pitch keep-down (never stops walking or loops on bright surf foam).
                if now - last_pitch_keep_at >= 6.0:
                    relative_camera(runtime.controller, 0, 120)
                    last_pitch_keep_at = now

                ocean, pier_mask = segment_coastal_scene(frame, tracker=adaptive_tracker)
                if adaptive_tracker.last_ocean_mode == "ema_tracked" and adaptive_tracker.fallback_streak == 1:
                    runtime.log(
                        f"当前海面处于光照过渡带，已切换跨帧 EMA 连续追踪（V≈{adaptive_tracker.ema_v:.0f}）。",
                        detail=True,
                    )
                sampler.maybe_capture_lighting_shift(frame)

                # 6. Scan open ocean for castable fish shadows.
                raw_fishes = (
                    detect_fish_shadows(
                        frame,
                        ocean_mask=ocean,
                        tracker=adaptive_tracker,
                        pier_mask=pier_mask,
                    )
                    if now >= skip_fish_until
                    else []
                )
                fishes = select_fish_shadows(raw_fishes, target_quality=target_quality)
                castable = [
                    f
                    for f in fishes
                    if 130.0 <= f.cy <= 565.0 and f.dist_to_player <= 515.0
                ]
                if castable:
                    best_fish = castable[0]
                    # If fish is still far ahead near top of screen, keep walking closer first.
                    if best_fish.cy >= 180.0 or best_fish.dist_to_player <= 400.0:
                        fish_miss_grace = 0
                        fish_confirm_streak += 1
                        if fish_confirm_streak == 1:
                            # Stop walking on the first close sighting so momentum & steering
                            # don't carry the player past the fish before frame 2 confirms it.
                            if walking and (best_fish.cy >= 230.0 or best_fish.dist_to_player <= 400.0):
                                adapter._up(fwd_b)
                                walking = False
                                runtime.sleep(0.08)
                                continue
                        if fish_confirm_streak >= 2:
                            fish_confirm_streak = 0
                            fish_miss_grace = 0
                            if walking:
                                adapter._up(fwd_b)
                                walking = False

                            verified_fish, verify_yaw = self._verify_fish_multi_angle(
                                runtime,
                                adapter,
                                ocean_side,
                                target_quality=target_quality,
                                tracker=adaptive_tracker,
                            )
                            if runtime.stopped:
                                return False
                            verify_note = adaptive_tracker.record_verify_result(
                                verified=verified_fish is not None,
                                candidate=best_fish,
                                now=task_time.monotonic(),
                            )
                            if verify_note:
                                runtime.log(verify_note, detail=True)
                            if verified_fish is None:
                                rejected_verify_count += 1
                                runtime.log("换视角二次确认未见符合条件的鱼影（疑似水面反光或目标游走），继续沿海岸巡逻。", detail=True)
                                skip_fish_until = task_time.monotonic() + 0.55
                                prev_motion_frame = None
                                continue
                            best_fish = verified_fish
                            last_fish_seen_at = task_time.monotonic()
                            last_no_fish_hint_at = last_fish_seen_at
                            rejected_verify_count = 0
                            pre_aim_frame = runtime.capture()
                            if best_fish.is_gold:
                                gold_meta = {
                                    "frame_kind": "pre_aim",
                                    "target_xy": [round(float(best_fish.cx), 1), round(float(best_fish.cy), 1)],
                                    "box": [int(v) for v in best_fish.box],
                                    "source": str(best_fish.source),
                                    "is_gold": True,
                                    "ocean_side": ocean_side,
                                }
                                if best_fish.source in ("ai_fish", "ai_gold"):
                                    gold_meta["ai_conf"] = round(float(best_fish.peak_contrast) / 100.0, 3)
                                sampler.submit(pre_aim_frame, "gold_fish", meta=gold_meta, priority=True)

                            gold_tag = "金边高品质" if best_fish.is_gold else ""
                            runtime.log(
                                f"多视角确认{gold_tag}鱼影（位置 {int(best_fish.cx)},{int(best_fish.cy)}，面积 {best_fish.area_px}），开始闭环瞄准抛竿。",
                                detail=True,
                            )
                            aim_res = aim_and_cast_reticle(
                                runtime,
                                adapter,
                                coastal_vision,
                                fishing_vision,
                                mode="strict",
                                initial_target=best_fish,
                                ocean_side=ocean_side,
                                target_quality=target_quality,
                                tracker=adaptive_tracker,
                            )
                            last_bag_check_at = 0.0
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_ticks = 0
                            lost_coast_ticks = 0

                            if aim_res.status == "stopped" or runtime.stopped:
                                return False
                            aim_extra_meta = {
                                "target_quality": target_quality,
                                "ocean_side": ocean_side,
                                "ocean_mode": adaptive_tracker.last_ocean_mode,
                            }
                            if aim_res.status != "stamina":
                                adapt_note = adaptive_tracker.record_aim_outcome(
                                    aim_res,
                                    candidate=best_fish,
                                    now=task_time.monotonic(),
                                )
                                if adapt_note:
                                    runtime.log(adapt_note, detail=True)
                                if aim_res.status != "hit_cast":
                                    submit_aim_samples(
                                        sampler,
                                        aim_res,
                                        pre_aim_frame=pre_aim_frame,
                                        target=best_fish,
                                        extra_meta=aim_extra_meta,
                                    )
                            if aim_res.status == "stamina":
                                if verify_yaw:
                                    relative_camera(runtime.controller, -verify_yaw, 0)
                                cont, ate_ok, _ = self._try_fallback_eat(
                                    runtime,
                                    food_vision,
                                    aim_res.frame,
                                    auto_eat=auto_eat,
                                    exhausted_recoveries=0,
                                    reason="抛竿时检测到角色没有力气",
                                )
                                if not cont:
                                    break
                                if ate_ok:
                                    eats += 1
                                    stall_grace_until = task_time.monotonic() + 3.2
                                continue
                            if aim_res.status == "cancelled":
                                aim_cancels += 1
                                cancel_reasons[str(aim_res.cancel_reason or "timeout")] += 1
                                if verify_yaw:
                                    relative_camera(runtime.controller, -verify_yaw, 0)
                                    runtime.sleep(0.08)
                                # Resume scanning quickly after transient reticle loss; walk past
                                # confirmed static misses or unreachable targets before re-attempting.
                                skip_fish_until = task_time.monotonic() + _cancel_fish_cooldown_s(
                                    aim_res.cancel_reason
                                )
                                continue

                            casts += 1
                            outcome, eat_inc = self._finish_cast_and_reel(
                                runtime,
                                adapter,
                                fishing_vision,
                                detector,
                                food_vision,
                                bite_timeout=bite_timeout,
                                reel_timeout=reel_timeout,
                                auto_eat=auto_eat,
                                record_harvest=record_harvest,
                                harvest_counts=harvest_counts,
                                cast_idx=casts,
                                drop_xy=aim_res.drop_xy,
                                tracker=adaptive_tracker,
                                detect_reticle=(
                                    (lambda img: detect_runtime_reticle(coastal_vision, runtime, img))
                                    if coastal_vision.reticle_ready
                                    else None
                                ),
                            )
                            eats += eat_inc
                            if outcome == "stopped" or runtime.stopped:
                                return False
                            submit_aim_samples(
                                sampler,
                                aim_res,
                                pre_aim_frame=pre_aim_frame,
                                target=best_fish,
                                bite_outcome=outcome,
                                extra_meta=aim_extra_meta,
                            )
                            if outcome == "stop":
                                break
                            if outcome == "caught":
                                catches += 1
                                if best_fish.is_gold:
                                    gold_catches += 1
                                stats_tracker.sync(
                                    casts=casts,
                                    catches=catches,
                                    gold_catches=gold_catches,
                                    eats=eats,
                                    escaped=escaped,
                                    timeouts=misses,
                                    fish=harvest_counts,
                                    meta={"target_quality": target_quality, "turnarounds": turnarounds},
                                )
                                stats_tracker.flush(force=True)
                            elif outcome == "escaped":
                                escaped += 1
                                # Fish swam away: brief cooldown so if it is still nearby we can re-aim quickly.
                                skip_fish_until = task_time.monotonic() + 0.45
                            else:
                                misses += 1
                                skip_fish_until = task_time.monotonic() + 1.8

                            # Restore coastline yaw & top-down pitch after catch animation before resuming patrol.
                            runtime.sleep(0.45)
                            if verify_yaw:
                                relative_camera(runtime.controller, -verify_yaw, 0)
                                runtime.sleep(0.08)
                            self._pitch_to_top_down(runtime, adapter, steps=3, dy_step=160)
                            stall_grace_until = task_time.monotonic() + 2.5
                            continue
                else:
                    if fish_confirm_streak > 0 and fish_miss_grace < 1:
                        fish_miss_grace += 1
                    else:
                        fish_confirm_streak = 0
                        fish_miss_grace = 0

                # 6. Coastline visual-servoing steering (pure pursuit along surf/waterline boundary).
                # Extend deep-ocean mask across attached bright cool-white surf foam for steering
                # only (fish detection still uses the strict deep-water `ocean` mask) so wide sunlit
                # surf bands never steer the player into the invisible water collider.
                steer_ocean = extend_ocean_with_surf(frame, ocean, pier_mask=pier_mask)
                coast = analyze_coastline(
                    frame,
                    ocean_side,
                    desired_offset_px=desired_offset_px,
                    ocean_mask=steer_ocean,
                )
                patrol_adapt_note = adaptive_tracker.record_patrol_tick(
                    now,
                    ocean_ratio=coast.ocean_ratio,
                    had_candidates=bool(raw_fishes) or (now < skip_fish_until),
                )
                if patrol_adapt_note:
                    runtime.log(patrol_adapt_note, detail=True)

                # Periodic actionable diagnostic hint if patrolling for a long stretch without confirming fish.
                if (now - last_fish_seen_at) >= 45.0 and (now - last_no_fish_hint_at) >= 60.0:
                    last_no_fish_hint_at = now
                    quality_label = {
                        "all": "全部鱼影",
                        "gold_priority": "优先金边",
                        "gold_only": "仅钓金边",
                    }.get(target_quality, "全部鱼影")
                    reject_note = (
                        f"，近段二次确认过滤 {rejected_verify_count} 次"
                        if rejected_verify_count > 0
                        else ""
                    )
                    adapt_tag = adaptive_tracker.diagnostic_tag()
                    adapt_suffix = f"，{adapt_tag}" if adapt_tag else ""
                    runtime.log(
                        f"已沿海岸巡逻 {int(now - last_fish_seen_at)}s 暂未确认可抛竿鱼影"
                        f"（当前深海占比 {coast.ocean_ratio * 100:.0f}%，目标策略：{quality_label}{reject_note}{adapt_suffix}）；"
                        "如附近明显有鱼却走过，请确认已关闭 HDR/画面滤镜、将视角滚轮拉远，并确保位于海边沙滩。"
                    )
                    sampler.submit(
                        frame,
                        "lighting_shift",
                        meta={
                            "sub_event": "no_fish_patrol",
                            "frame_kind": "patrol",
                            "no_fish_s": int(now - last_fish_seen_at),
                            "ocean_ratio": round(float(coast.ocean_ratio), 3),
                            "rejected_verify": int(rejected_verify_count),
                            "target_quality": target_quality,
                            "ocean_side": ocean_side,
                        },
                        priority=True,
                    )

                def _do_turnaround(*, sample_frame=None) -> bool:
                    nonlocal walking, ocean_side, turnarounds, lost_coast_ticks, stall_ticks
                    nonlocal turn_in_place_ticks, place_warned, prev_motion_frame, stall_grace_until
                    nonlocal last_turnaround_walk, quick_stall_streak
                    if sample_frame is not None:
                        sampler.submit(sample_frame, "turnaround", meta={"frame_kind": "patrol", "ocean_side": ocean_side})
                    walking = False
                    if (walk_time - last_turnaround_walk) <= 9.0:
                        quick_stall_streak = min(3, quick_stall_streak + 1)
                    else:
                        quick_stall_streak = 0
                    last_turnaround_walk = walk_time
                    ocean_side = self._turn_around(
                        runtime,
                        adapter,
                        ocean_side,
                        desired_offset_px=desired_offset_px,
                        tracker=adaptive_tracker,
                        recovery_level=quick_stall_streak,
                    )
                    turnarounds += 1
                    lost_coast_ticks = 0
                    stall_ticks = 0
                    turn_in_place_ticks = 0
                    place_history.clear()
                    place_warned = False
                    prev_motion_frame = None
                    stall_grace_until = task_time.monotonic() + 1.8
                    if not getattr(self, "_last_turnaround_found_coast", True) and not runtime.stopped:
                        rec_side, rec_ok = self._reacquire_lost_coast(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=adaptive_tracker,
                        )
                        if rec_ok and rec_side is not None:
                            ocean_side = rec_side
                            quick_stall_streak = 0
                            stall_grace_until = task_time.monotonic() + 2.0
                            return True
                        if not runtime.stopped:
                            sampler.submit(
                                sample_frame if sample_frame is not None else frame,
                                "ocean_not_found",
                                meta={"sub_event": "lost_coast_abort", "frame_kind": "patrol", "ocean_side": ocean_side},
                                priority=True,
                            )
                            runtime.log("掉头后视野内仍未重新发现海面，海岸巡逻安全停止，避免在障碍物处卡住。")
                        return False
                    return True

                # 6.5. Proactive wooden-pier bypass: steer inland around approaching piers before bumping & stalling.
                pier_state = analyze_pier_obstacle(pier_mask)
                if pier_state.detected and now >= pier_bypass_cooldown_until:
                    pier_seen_ticks += 1
                    if pier_seen_ticks >= 2:
                        pier_seen_ticks = 0
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        runtime.log(
                            f"检测到前方木码头（前方像素 {pier_state.ahead_px // 1000}k），主动向内陆绕行避让。",
                            detail=True,
                        )
                        bypassed = self._bypass_pier_obstacle(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=adaptive_tracker,
                            near_feet_px=pier_state.near_feet_px,
                        )
                        if runtime.stopped:
                            return False
                        sampler.submit(
                            frame,
                            "turnaround",
                            meta={
                                "sub_event": "pier_bypass_ok" if bypassed else "pier_bypass_blocked",
                                "frame_kind": "patrol",
                                "ocean_side": ocean_side,
                                "pier_ahead_px": int(pier_state.ahead_px),
                                "pier_near_px": int(pier_state.near_feet_px),
                            },
                            priority=True,
                        )
                        pier_bypass_cooldown_until = task_time.monotonic() + 10.0
                        if bypassed:
                            pier_bypasses += 1
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            place_history.clear()
                            place_warned = False
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 2.2
                            runtime.log("已绕过前方码头并回到海岸线，继续同向巡逻。", detail=True)
                            continue
                        runtime.log("码头内陆绕行受阻，回退为安全掉头。", detail=True)
                        if not _do_turnaround(sample_frame=frame):
                            break
                        continue
                else:
                    pier_seen_ticks = 0

                if coast.ocean_ratio < 0.03 or coast.steer_err_x is None:
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    if turn_in_place_ticks >= 3 and lost_coast_ticks == 0:
                        # Already rotated ~60-80 deg seaward at a sharp corner; take at most one
                        # more gentle seaward turn before probing so we stay near ~85-90 deg.
                        lost_coast_ticks = 4
                        turn_in_place_ticks = 0
                    else:
                        lost_coast_ticks += 1
                    # Rotate up to ~80-85 deg (4 ticks x 165px; 90 deg ~= 720px) toward the
                    # expected ocean side BEFORE walking forward so 90-deg outward corners swing
                    # the coastline right back into view without walking diagonally into shallow
                    # inland shoals, and only probe seaward if open water is still out of sight.
                    if lost_coast_ticks == 5:
                        probe_res = self._walk_guarded(
                            runtime,
                            adapter,
                            ("forward",),
                            2.0,
                            ocean_side=ocean_side,
                            tracker=adaptive_tracker,
                            stop_on_ocean=True,
                        )
                        if runtime.stopped:
                            return False
                        if probe_res == "ocean":
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 1.4
                            align_inland_dx = 160 if ocean_side == "left" else -160
                            relative_camera(runtime.controller, align_inland_dx, 0)
                            runtime.sleep(0.08)
                            continue
                        if probe_res == "stalled":
                            # Blocked by an inland boulder/cliff while probing seaward -> recover now.
                            lost_coast_ticks = 7
                    if lost_coast_ticks >= 7:
                        lost_coast_ticks = 0
                        runtime.log("视野内暂未看到深海，正在原地环顾并尝试绕障返回海岸线……", detail=True)
                        rec_side, rec_ok = self._reacquire_lost_coast(
                            runtime,
                            adapter,
                            ocean_side,
                            desired_offset_px=desired_offset_px,
                            tracker=adaptive_tracker,
                        )
                        if runtime.stopped:
                            return False
                        if rec_ok and rec_side is not None:
                            ocean_side = rec_side
                            prev_motion_frame = None
                            place_history.clear()
                            place_warned = False
                            stall_ticks = 0
                            quick_stall_streak = 0
                            stall_grace_until = task_time.monotonic() + 2.0
                            runtime.log(
                                f"已重新找到海岸线（海面位于{'左侧' if ocean_side == 'left' else '右侧'}），继续巡逻。",
                                detail=True,
                            )
                            continue
                        sampler.submit(
                            frame,
                            "ocean_not_found",
                            meta={"sub_event": "lost_coast_abort", "frame_kind": "patrol", "ocean_side": ocean_side},
                            priority=True,
                        )
                        runtime.log("已偏离海岸较远且周围未重新发现海面，海岸巡逻安全停止，避免在障碍物处卡住。")
                        break
                    # Gently yaw in place toward the expected ocean side to re-acquire shoreline.
                    search_dx = -165 if ocean_side == "left" else 165
                    relative_camera(runtime.controller, search_dx, 0)
                    runtime.sleep(0.10)
                    continue
                lost_coast_ticks = 0

                err_x = coast.steer_err_x
                if coast.front_ocean_ratio >= 0.68:
                    # Deep ocean filling the center-forward corridor (facing too head-on into the
                    # water collider or approaching a transparent end AirWall): bias smoothly inland
                    # while still allowing a gentle ~15-18 deg shoreline-hugging glide angle.
                    inland_sign = 1.0 if ocean_side == "left" else -1.0
                    if err_x * inland_sign < 145.0:
                        err_x = inland_sign * max(abs(err_x), 165.0)

                if abs(err_x) > 215.0:
                    # Sharp bend (90-deg outward shoal corner / cape / bay): rotate in place first
                    # (~4-5 ticks ~= 80-95 deg) before stepping forward so outward 90-deg corners
                    # re-lock onto the continuing coastline without marching diagonally into wide
                    # inland shallows. Only step seaward at tick 5 if the ocean is still far off.
                    if walking:
                        adapter._up(fwd_b)
                        walking = False
                    dx = int(max(-260, min(260, round(err_x * 0.50))))
                    relative_camera(runtime.controller, dx, 0)
                    last_err_x = err_x
                    prev_motion_frame = None
                    turn_in_place_ticks += 1
                    turning_seaward = (
                        (ocean_side == "left" and err_x < -215.0)
                        or (ocean_side == "right" and err_x > 215.0)
                    )
                    if (
                        turn_in_place_ticks == 5
                        and turning_seaward
                        and coast.ocean_ratio >= 0.03
                        and coast.front_ocean_ratio < 0.25
                    ):
                        step_res = self._walk_guarded(
                            runtime,
                            adapter,
                            ("forward",),
                            1.25,
                            ocean_side=ocean_side,
                            tracker=adaptive_tracker,
                            stop_on_front_ocean=True,
                        )
                        if runtime.stopped:
                            return False
                        if step_res == "ocean":
                            turn_in_place_ticks = 0
                            prev_motion_frame = None
                        elif step_res == "stalled":
                            if not _do_turnaround(sample_frame=frame):
                                break
                        continue
                    if turn_in_place_ticks >= 10:
                        if not _do_turnaround(sample_frame=frame):
                            break
                        continue
                    runtime.sleep(0.10)
                    continue
                turn_in_place_ticks = 0

                if abs(err_x) > 38.0:
                    gain = 0.20 if (last_err_x * err_x < 0 and abs(last_err_x) < 180.0) else 0.28
                    dx = int(max(-145, min(145, round(err_x * gain))))
                    if abs(dx) >= 12:
                        relative_camera(runtime.controller, dx, 0)
                last_err_x = err_x

                # 7. Hold forward key to patrol along the shoreline.
                if not walking:
                    adapter._down(fwd_b)
                    walking = True
                    prev_motion_frame = frame
                    prev_motion_at = now
                    stall_ticks = 0

                # 8. Dual-layer stall & loop-closure detection with post-action grace period:
                #    - Rolling rotation/slide-invariant ORB visual odometry (`place_history`, indexed
                #      by pure walking time): catches pier stalls, diagonal boulder wall sliding, AND
                #      left-right ping-pong oscillations (even across 15deg yaw + 300px lateral sway)
                #      while tracking normal walking (`+34..55 px/s`) with sub-pixel accuracy.
                #    - Short-term (0.40s x 5 = ~2.0s) strict dry-shore diff as fallback on smooth piers.
                trigger_turnaround = False
                if now < stall_grace_until:
                    prev_motion_frame = frame
                    prev_motion_at = now
                    place_history.clear()
                    last_place_sample_walk = walk_time
                    place_warned = False
                    stall_ticks = 0
                else:
                    if not place_history or walk_time - last_place_sample_walk >= 0.65:
                        curr_feat = extract_shore_features(frame, ocean_mask=ocean)
                        stagnant_match: tuple[float, int, float, float] | None = None
                        for old_wt, old_feat in place_history:
                            dt_w = walk_time - old_wt
                            if dt_w < 1.8:
                                continue
                            matched, n_in, dy_px, dx_px, _ = match_shore_progress(old_feat, curr_feat)
                            if matched and (dy_px / dt_w) <= 20.0:
                                stagnant_match = (dt_w, n_in, dy_px, dx_px)
                                break
                        if stagnant_match is not None:
                            dt_w, n_in, dy_px, dx_px = stagnant_match
                            hard_pinned = n_in >= 20 and dy_px <= 12.0 and abs(dx_px) <= 18.0
                            if place_warned or hard_pinned:
                                runtime.log(
                                    f"视觉地标持续未前进（{dt_w:.1f}s 内纵向位移 {dy_px:+.0f}px，横向 {dx_px:+.0f}px，匹配 {n_in} 点），触发掉头。",
                                    detail=True,
                                )
                                trigger_turnaround = True
                            else:
                                place_warned = True
                        else:
                            place_warned = False
                        place_history.append((walk_time, curr_feat))
                        place_history = [item for item in place_history if walk_time - item[0] <= 7.5]
                        last_place_sample_walk = walk_time

                    if not trigger_turnaround:
                        if prev_motion_frame is None:
                            prev_motion_frame = frame
                            prev_motion_at = now
                        elif now - prev_motion_at >= 0.40:
                            motion = coastal_scene_motion(
                                prev_motion_frame,
                                frame,
                                ocean_side=ocean_side,
                                ocean_mask=ocean,
                            )
                            prev_motion_frame = frame
                            prev_motion_at = now
                            if motion < 1.8 or (not coast.has_ahead_coast and motion < 2.8):
                                stall_ticks += 1
                            else:
                                stall_ticks = 0
                            if stall_ticks >= 5:
                                trigger_turnaround = True

                if trigger_turnaround:
                    if (
                        quick_stall_streak == 0
                        and coast.ocean_ratio >= 0.08
                        and (walk_time - last_inland_nudge_walk) >= 6.0
                    ):
                        if walking:
                            adapter._up(fwd_b)
                            walking = False
                        last_inland_nudge_walk = walk_time
                        nudged = self._try_inland_edge_nudge(
                            runtime,
                            adapter,
                            ocean_side,
                            tracker=adaptive_tracker,
                        )
                        if runtime.stopped:
                            return False
                        if nudged:
                            stall_ticks = 0
                            lost_coast_ticks = 0
                            turn_in_place_ticks = 0
                            place_history.clear()
                            place_warned = False
                            prev_motion_frame = None
                            stall_grace_until = task_time.monotonic() + 1.6
                            runtime.log(
                                "贴海前行轻微受阻，已向内陆轻绕一小步越过障碍并继续同向巡逻。",
                                detail=True,
                            )
                            continue
                    if not _do_turnaround(sample_frame=frame):
                        break
                    continue

                runtime.sleep(0.08)
        finally:
            stats_tracker.finish(
                status="stopped" if runtime.stopped else "completed",
                stop_reason=stop_reason or ("手动停止" if runtime.stopped else ""),
                casts=casts,
                catches=catches,
                gold_catches=gold_catches,
                eats=eats,
                escaped=escaped,
                timeouts=misses,
                fish=harvest_counts,
                meta={
                    "target_quality": target_quality,
                    "turnarounds": turnarounds,
                    "pier_bypasses": pier_bypasses,
                },
            )
            from telemetry import record_task_metrics

            record_task_metrics(
                mode="coastal",
                casts=casts,
                catches=catches,
                gold_catches=gold_catches,
                eats=eats,
                turnarounds=turnarounds,
                pier_bypasses=pier_bypasses,
                target_quality=target_quality,
                walk_s=round(walk_time, 1),
                aim_cancels=aim_cancels,
                cancel_reasons=dict(cancel_reasons),
                escaped=escaped,
                misses=misses,
            )
            adapter.release()

        gold_note_end = f"（含金边 {gold_catches} 次）" if gold_catches > 0 else ""
        eat_note_end = f"，自动进食 {eats} 次" if eats > 0 else ""
        turn_note_end = f"，折返 {turnarounds} 次" if turnarounds > 0 else ""
        harvest_summary = format_harvest_summary(harvest_counts, catches)
        harvest_note = f"；渔获统计：{harvest_summary}" if harvest_summary else ""
        runtime.log(
            f"海岸巡逻自动钓鱼结束：共抛竿 {casts} 次，完成收竿 {catches} 次{gold_note_end}{turn_note_end}{eat_note_end}{harvest_note}。"
        )
        return True
