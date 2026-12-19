"""Clockwise, full-pitch river patrol for the marked four-pond farm."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
import math

import numpy as np

from maapetit.agent.action.coastal_fishing import CoastalFishingAction
from maapetit.agent.claim_assist import (
    CollectionAssistVision, HudFootprintsClaimState, maybe_claim_hud_footprints,
)
from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.coastal_footprints_schedule import DailyFootprintsSlot
from maapetit.agent.coastal_vision import (
    COAST_RED_LINE_ROI, COASTAL_FISH_MAX_Y, ESCAPE_RECAST_LIMIT, RECAST_SEARCH_RADIUS_PX,
    CoastalAdaptiveTracker, CoastalVision,
    aim_and_cast_reticle, detect_runtime_reticle, match_fish_shadow,
    normalize_fish_target_quality, reacquire_nearby_fish, resolve_coastal_cast_strategy,
    select_fish_shadows,
)
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_shared import (
    CastCaught, CastDurationReached, CastEscaped, CastMiss, CastNetworkFailed,
    CastNetworkRecovered, CastReelPolicy, CastStamina, CastStopped, FallbackEatRecovered,
    FallbackEatStopped, FishingModeConfig, StaminaExhausted, ensure_stamina,
    finish_cast_and_reel, pitch_to_top_down, try_fallback_eat,
)
from maapetit.agent.fishing_stats import FishingSessionTracker
from maapetit.agent.fishing_stop import (
    FishingStopController, parse_fishing_stop_policy, stop_after_fish_escape,
)
from maapetit.agent.fishing_vision import (
    FishingVision, detect_incoming_call_popup, dismiss_fishing_blocking_popup,
    ensure_fishing_rod_equipped, has_fishing_blocking_popup_cue, is_idle_hud,
    recognize_catch_info,
)
from maapetit.agent.food_vision import FoodVision
from maapetit.agent.game_view import DisplayProfile
from maapetit.agent.inland_fishing_vision import (
    INLAND_AI_ESCAPE_CONF_FISH, INLAND_LOWER_READY_MIN_Y, INLAND_READY_MAX_DIST_PX,
    detect_inland_bobber, detect_inland_bobber_ripple,
)
from maapetit.agent.network_recovery import (
    NetworkFatal, NetworkRecovered, NetworkReconnectGuard, NetworkStopped,
)
from maapetit.agent.navigation.controller import relative_camera
from maapetit.agent.registration import agent_action
from maapetit.agent.river_route import RiverRoute
from maapetit.agent.river_vision import (
    CENTER_TOLERANCE, FEET, PondFrame, RIVER_PATROL_ACTIVE, bank_fish, bank_heading, drop_fish,
    foot_line_offset, pond_heading, bank_offset, WHITE_LINE, get_river_detector, grass_tip_behind,
    on_paving, pond_water_mask, ramp_heading, read_road, river_fish, river_weak_fish,
    side_spur_heading, slanted_bank_heading,
)
from maapetit.agent.task_control import active_clock, task_time


_RIVER_MODE = FishingModeConfig(mode_label="河鱼巡逻钓鱼")
_RIVER_CAST_REEL_POLICY = CastReelPolicy(
    unconfirmed_cast_log_fmt="第 {cast_idx} 次抛竿未确认入水，恢复巡逻。",
    escaped_retract_log_fmt="第 {cast_idx} 竿落点附近鱼影已游走，提前收竿重寻。",
    incomplete_reel_log_fmt="第 {cast_idx} 竿收线未完成（{reel_outcome}），恢复巡逻。",
    red_line_bounds=COAST_RED_LINE_ROI,
    check_line_snap=True,
)
# Ordinary AI targets only. Keep the lower-level scan for tracking a cast.
RIVER_FISH_MIN_PERCENT = 27.0
_STATIONARY_FAST_CONFIRM_PERCENT = 48.0
RIVER_CAST_REACH = 570.0  # Measured rightward reach on the four-pond farm is ~573 px.
BANK_RESCAN_SECONDS = 0.09
RECAST_CONFIRMED_RADIUS = 300.0  # Two strong matches on the same side.
STRONG_FISH_PERCENT = 65.0
MATCH_RADIUS = 75.0

# Pond ripple-guard and early-retract timing (ported from upstream #649 / #665 / #805).
_RIPPLE_CHECK_AFTER_S = 1.0
_RIPPLE_SPLASH_END_S = 1.35
_ESCAPE_CHECK_AFTER_S = 2.6
_ESCAPE_CHECK_INTERVAL_S = 0.35
_ESCAPE_STALE_CHECK_AFTER_S = 7.5
_ESCAPE_EMPTY_CHECK_AFTER_S = 11.5
_ESCAPE_CHECK_RADIUS_PX = 115.0
_ESCAPE_STALE_RADIUS_PX = 75.0
_ESCAPE_APPROACHING_MAX_RADIUS_PX = 175.0
_ESCAPE_APPROACHING_MIN_STEP_PX = 12.0
_ESCAPE_MISS_STREAK = 3
_ESCAPE_EMPTY_MISS_STREAK = 5
_ESCAPE_MIN_WATER_PX_FOR_EMPTY = 10000
_ESCAPE_WEAK_CONF_FISH = 0.16


@dataclass
class _PendingCatchOcr:
    """Buffered normal catch whose harvest OCR + ledger write is pipelined into the next bite wait."""

    cast_idx: int
    toast_frames: tuple
    patrol_frame: object
    is_gold: bool
    rarity: str | None
    red_pauses: int
    casts: int


@dataclass
class _RiverAimWindow:
    """Shorten ordinary aim timeout after a streak of quick hits; keep full time for gold/far targets."""

    recent: deque[float] = field(default_factory=lambda: deque(maxlen=6))

    @staticmethod
    def eligible(target) -> bool:
        return (
            not target.is_gold
            and target.dist_to_player <= INLAND_READY_MAX_DIST_PX
            and target.cy < INLAND_LOWER_READY_MIN_Y
        )

    def timeout(self, target) -> float:
        if not self.eligible(target) or len(self.recent) < 4:
            return 4.5
        return min(4.5, max(2.6, max(self.recent) + 0.9))

    def observe(self, target, result, elapsed: float) -> None:
        if result.cancel_reason == "timeout":
            self.recent.clear()
        elif self.eligible(target) and result.status == "hit_cast" and elapsed > 0:
            self.recent.append(elapsed)


def _make_river_escape_checker(
    detect_fish,
    drop_xy: tuple[int, int] | None,
    *,
    detect_weak_fish,
    runtime: Runtime | None = None,
    gold_target: bool = False,
):
    """Build `(check_escape, reset_escape)` with bobber ripple guard and weak-fish recheck."""
    no_fish_streak = 0
    last_check_at: float | None = None
    prev_nearest_dist: float | None = None
    anchored_bobber_xy: tuple[int, int] | None = None
    pending_bobber_xy: tuple[int, int] | None = None
    ripple_seen = False
    landing_ring = False
    splash_seen = remote_logged = False
    recent_water = None
    water_at = -1.0
    next_ripple_at = _RIPPLE_CHECK_AFTER_S
    previous_water_view = None
    pending_escape = False
    empty_streak = 0

    def _reset() -> None:
        nonlocal no_fish_streak, prev_nearest_dist, previous_water_view, pending_escape, empty_streak
        nonlocal pending_bobber_xy, recent_water
        recent_water = None
        no_fish_streak = empty_streak = 0
        prev_nearest_dist = previous_water_view = pending_bobber_xy = None
        pending_escape = False

    def _decision(ready: bool) -> bool:
        nonlocal pending_escape
        pending_escape = ready
        return False

    def _contact(frame, water, elapsed: float) -> bool:
        nonlocal ripple_seen, landing_ring, splash_seen
        center = anchored_bobber_xy or drop_xy
        if center is None:
            return False
        ring = detect_inland_bobber_ripple(frame, water, center)
        if not ring and drop_xy is not None and math.dist(center, drop_xy) > 45:
            ring = detect_inland_bobber_ripple(frame, water, drop_xy)
        if ring and not splash_seen:
            splash_seen = True
            landing_ring = elapsed < _RIPPLE_SPLASH_END_S
            if landing_ring and runtime is not None:
                runtime.log(f"记录浮漂首圈落水波纹（{elapsed:.1f}s），继续观察后续波纹。", detail=True)
        if not ring:
            landing_ring = False
        elif not landing_ring:
            ripple_seen = True
            if runtime is not None:
                runtime.log(f"浮漂周围检测到水波纹（{elapsed:.1f}s），本竿不再按鱼影游走提前收竿，继续等咬钩。", detail=True)
        return ripple_seen

    def _check(frame, now_b: float, bite_start: float) -> bool:
        nonlocal no_fish_streak, last_check_at, prev_nearest_dist, anchored_bobber_xy, pending_bobber_xy
        nonlocal ripple_seen, next_ripple_at, recent_water, water_at, remote_logged
        nonlocal previous_water_view, pending_escape, empty_streak
        if ripple_seen or drop_xy is None:
            return False
        elapsed = now_b - bite_start
        if elapsed < _ESCAPE_CHECK_AFTER_S:
            due = elapsed >= next_ripple_at
        else:
            due = pending_escape or last_check_at is None or now_b - last_check_at >= _ESCAPE_CHECK_INTERVAL_S
        if not due:
            if recent_water is not None and now_b - water_at <= _ESCAPE_CHECK_INTERVAL_S:
                _contact(frame, recent_water, elapsed)
            return False

        h, w = frame.shape[:2]
        view = frame[h // 6:7 * h // 8:3, w // 8:7 * w // 8:3]
        if previous_water_view is not None and np.array_equal(view, previous_water_view):
            return False
        previous_water_view = view.copy()
        confirming = pending_escape
        pending_escape = False
        if elapsed >= _ESCAPE_CHECK_AFTER_S:
            last_check_at = now_b

        water_mask = pond_water_mask(frame)
        water_px = int(np.count_nonzero(water_mask))
        if water_px >= 2000:
            if anchored_bobber_xy is None:
                cand = detect_inland_bobber(frame, water_mask)
                if cand is not None and math.dist(cand, drop_xy) > _ESCAPE_CHECK_RADIUS_PX:
                    if not remote_logged and runtime is not None:
                        runtime.log(f"浮漂候选 {cand} 超出落点 {drop_xy} 保护范围，继续按原落点复核。", detail=True)
                        remote_logged = True
                    cand = None
                if cand is not None:
                    near_drop = math.hypot(cand[0] - drop_xy[0], cand[1] - drop_xy[1]) <= 90.0
                    confirmed_static = (
                        pending_bobber_xy is not None
                        and math.hypot(cand[0] - pending_bobber_xy[0], cand[1] - pending_bobber_xy[1]) <= 30.0
                    )
                    if confirmed_static:
                        anchored_bobber_xy = cand
                        no_fish_streak = empty_streak = 0
                        confirming = False
                        prev_nearest_dist = None
                        if runtime is not None and not near_drop:
                            runtime.log(
                                f"实测浮标位置 ({cand[0]},{cand[1]}) 与瞄准落点 ({drop_xy[0]},{drop_xy[1]}) 偏差较大，已改用真实浮标监控脱钩。",
                                detail=True,
                            )
                    else:
                        pending_bobber_xy = cand
                else:
                    pending_bobber_xy = None
            recent_water, water_at = water_mask, now_b
            if _contact(frame, water_mask, elapsed):
                return False
        else:
            water_mask = None

        if elapsed < _ESCAPE_CHECK_AFTER_S:
            next_ripple_at = elapsed + (0.12 if landing_ring else 0.25)
            return False
        if water_mask is None:
            _reset()
            return False

        ref_xy = anchored_bobber_xy if anchored_bobber_xy is not None else drop_xy
        dx0, dy0 = ref_xy
        if confirming and detect_weak_fish is not None:
            candidates = detect_weak_fish(frame, water_mask, ref_xy)
            detected = []
            for fish in candidates:
                if (
                    fish.is_gold
                    or fish.source == "river_drop"
                    or fish.peak_contrast >= 100.0 * INLAND_AI_ESCAPE_CONF_FISH
                ):
                    detected.append(fish)
                elif math.hypot(fish.cx - dx0, fish.cy - dy0) <= _ESCAPE_STALE_RADIUS_PX:
                    if runtime is not None:
                        runtime.log("收竿前在浮漂附近复核到较弱鱼影，继续等咬钩。", detail=True)
                    no_fish_streak = empty_streak = 0
                    prev_nearest_dist = None
                    return False
        else:
            detected = detect_fish(frame, water_mask, ref_xy)

        if not detected:
            no_fish_streak = 0
            prev_nearest_dist = None
            if water_px < _ESCAPE_MIN_WATER_PX_FOR_EMPTY:
                no_fish_streak = empty_streak = 0
                return False
            if elapsed < _ESCAPE_EMPTY_CHECK_AFTER_S:
                return False
            empty_streak += 1
            if confirming and empty_streak > _ESCAPE_EMPTY_MISS_STREAK:
                return True
            return _decision(empty_streak >= _ESCAPE_EMPTY_MISS_STREAK)

        empty_streak = 0
        nearest_dist = min(math.hypot(f.cx - dx0, f.cy - dy0) for f in detected)
        stale = elapsed >= _ESCAPE_STALE_CHECK_AFTER_S and not gold_target
        eff_radius = _ESCAPE_STALE_RADIUS_PX if stale else _ESCAPE_CHECK_RADIUS_PX
        if nearest_dist <= eff_radius:
            if landing_ring and nearest_dist <= _ESCAPE_STALE_RADIUS_PX:
                ripple_seen = True
                if runtime is not None:
                    runtime.log(f"连续波纹且浮漂附近已确认鱼影（{elapsed:.1f}s），继续等咬钩。", detail=True)
            no_fish_streak = 0
            prev_nearest_dist = nearest_dist
            return False

        approaching = (
            not stale
            and nearest_dist <= _ESCAPE_APPROACHING_MAX_RADIUS_PX
            and prev_nearest_dist is not None
            and (prev_nearest_dist - nearest_dist) >= _ESCAPE_APPROACHING_MIN_STEP_PX
        )
        prev_nearest_dist = nearest_dist
        if approaching:
            no_fish_streak = 0
            return False
        no_fish_streak += 1
        required = _ESCAPE_MISS_STREAK + int(gold_target)
        if confirming and no_fish_streak > required:
            return True
        return _decision(no_fish_streak >= required)

    return (_check, _reset)


@agent_action("maapetit.river_fishing")
class RiverFishingAction(CoastalFishingAction):
    cast_reach = RIVER_CAST_REACH

    @classmethod
    def _is_reachable_fish(cls, fish) -> bool:
        return 115.0 <= fish.cy <= COASTAL_FISH_MAX_Y and fish.dist_to_player <= cls.cast_reach

    def run(self, context, argv):
        runtime = Runtime(context)
        params = parse_custom_param(argv.custom_action_param)
        policy = parse_fishing_stop_policy(params, mode="coastal")
        if policy.is_invalid_custom:
            runtime.log("请填写钓获条数或最长执行时长。")
            return False
        patrol = RiverPatrol(self, runtime, params, FishingStopController(policy))
        token = RIVER_PATROL_ACTIVE.set(True)
        line_token = WHITE_LINE.set(params.get("white_line", True))
        try:
            return patrol.run()
        finally:
            WHITE_LINE.reset(line_token)
            RIVER_PATROL_ACTIVE.reset(token)
            patrol.adapter.release()
            patrol.finish()


class RiverPatrol:
    def __init__(self, action, runtime, params, stop):
        self.action = action
        self.runtime = runtime
        self.adapter = runtime._foreground_input()
        self.vision = FishingVision(fullscreen=runtime.display_profile == DisplayProfile.FULLSCREEN)
        self.aim = CoastalVision()
        self.tracker = CoastalAdaptiveTracker()
        self.dialogue = DialogueDetector(vertical_scale_fn=lambda: runtime.capture_vertical_scale)
        self.food = FoodVision()
        self.network = NetworkReconnectGuard.from_context(runtime.context, params=params)
        self.route = RiverRoute(runtime, self.adapter, self.vision, action._hold_keys_timed)
        if params.get("sprint_mode", "smart") == "smart":
            self.route.enable_sprint()
        self.stop = stop
        self.quality = normalize_fish_target_quality(params.get("target_quality", "all"))
        self.strategy = resolve_coastal_cast_strategy(params.get("cast_strategy"))
        self.bite_timeout = max(8.0, min(40.0, float(params.get("bite_timeout", 18.0))))
        self.reel_timeout = max(15.0, min(60.0, float(params.get("reel_timeout", 45.0))))
        self.auto_eat = bool(params.get("auto_eat", True))
        self.stop_on_escape = params.get("stop_on_escape") is True
        self.footprints = CollectionAssistVision() if params.get("auto_claim_footprints") else None
        self.slot = DailyFootprintsSlot()
        self.claims = HudFootprintsClaimState()
        # The existing desktop client groups patrol statistics under coastal.
        # Keep the specific route in session metadata for later filtering.
        self.stats = FishingSessionTracker(
            "coastal", record_harvest=bool(params.get("record_harvest", True)),
            meta={"route": "river_patrol", "target_quality": self.quality,
                  "cast_strategy": self.strategy.key}, clock=active_clock(),
        )
        self.reason = ""
        self.completed = False
        self.on_bank = False
        self.facing = None
        self.recheck_after_catch = False
        self.empty_scan = None
        self.cancelled_target = None
        self.check_return = False
        self.quick_returns = 0
        self.aim_window = _RiverAimWindow()
        self._pending_ocr: deque[_PendingCatchOcr] = deque()
        self.next_pitch = self.next_hunger = self.skip_fish_until = 0.

    @property
    def _effective_catches(self) -> int:
        return self.stats.catches + len(self._pending_ocr)

    def _flush_pending_ocr(self, max_items: int | None = None) -> None:
        """Run buffered catch OCR + ledger writes on the main thread (typically during next bite wait)."""
        r, st = self.runtime, self.stats
        processed = 0
        while self._pending_ocr and (max_items is None or processed < max_items):
            item = self._pending_ocr.popleft()
            processed += 1
            caught_name = None
            caught_radiant = False
            if st.record_harvest and item.toast_frames:
                try:
                    info = recognize_catch_info(
                        r,
                        toast_frames=item.toast_frames,
                        live_fallback=False,
                    )
                    caught_name = info.name
                    caught_radiant = info.is_radiant
                except Exception:
                    caught_name = None
                    caught_radiant = False
            name_tag = f"（{caught_name}）" if caught_name else ""
            radiant_tag = "【焕彩】" if caught_radiant else ""
            r.log(
                f"第 {item.cast_idx} 竿成功收竿{name_tag}{radiant_tag}（红线控线 {item.red_pauses} 次）。",
                detail=True,
            )
            st.try_detect_account(r, frame=item.patrol_frame)
            st.record_catch(
                caught_name if st.record_harvest else None,
                is_gold=item.is_gold,
                rarity=item.rarity,
                is_radiant=caught_radiant,
                is_new=False,
                red_pauses=item.red_pauses,
                casts=item.casts,
            )

    def finish(self):
        self._flush_pending_ocr()
        status = "completed" if self.completed else "interrupted"
        if self.runtime.stopped:
            status = "stopped"
        turns = {"left_turns" if self.route.mirrored else "right_turns": self.route.turns}
        self.stats.finish(status=status, stop_reason=self.reason or ("手动停止" if self.runtime.stopped else ""),
                          meta={**turns, "quick_returns": self.quick_returns, **self.stop.stats_meta()})
        reason = (self.reason + "。") if self.reason else ""
        self.runtime.log(f"河鱼巡逻结束。{reason}{self.route.turn_label} {self.route.turns} 次，"
                         f"抛竿 {self.stats.casts} 次，钓获 {self.stats.catches} 条。")

    def _pitch(self, steps=12):
        pitch_to_top_down(self.runtime, self.adapter, _RIVER_MODE, steps=steps, dy_step=240)
        self.next_pitch = task_time.monotonic() + 2.

    def _scan(self, frame, *, min_y=0):
        select = (self._select_targets if min_y <= 0 else
                  lambda fishes: [f for f in self._select_targets(fishes) if f.cy >= min_y])
        return river_fish(frame, self.tracker, select_targets=select)

    def _aim_scan(self, frame):
        return river_fish(frame, self.tracker, select_targets=self._select_targets, aiming=True)

    def _scan_gold(self, frame):
        return river_fish(frame, self.tracker, select_targets=self._select_targets, gold_lock=True, aiming=True)

    def _drop_scan(self, frame, drop_xy, water_mask=None):
        hits = drop_fish(frame, drop_xy, river_fish(frame, self.tracker, select_targets=self._select_targets, water_mask=water_mask))
        if hits and hits[0].source == "river_drop":
            self.runtime.log(f"夜间落点复查发现小鱼影 ({hits[0].cx:.0f}, {hits[0].cy:.0f})。", detail=True)
        return hits

    def _select_targets(self, fishes):
        candidates = [fish for fish in fishes
                      if self.action._is_reachable_fish(fish)
                      and (fish.source != "ai_fish" or fish.peak_contrast >= RIVER_FISH_MIN_PERCENT)]
        return select_fish_shadows(candidates, target_quality=self.quality)

    def _can_fish(self, frame, road=None):
        # The approach frame can lead the stopped frame by part of a tile.
        # Confirmation, facing and recasts always use the stationary centre.
        if self.on_bank:
            distance = bank_offset(frame)
            return distance is not None and abs(distance) <= CENTER_TOLERANCE
        road = road or read_road(self.route.lane_view(frame))
        if road is None or abs(road.yaw) > 12 or not on_paving(frame, pond_centre=True):
            return False
        distance = self.route.main_offset(frame, road)
        if distance is None:
            return False
        if self.route.walking:
            # At running speed (~180 ground px/s), vision + key-release + braking
            # coasts ~35-42 ground px (~0.18-0.22 s). Lead early so braking lands
            # near the pond centre instead of overshooting past it.
            lead = self.route.ground_rate * .18
            return -12. <= distance <= lead + 26.
        # Once stationary on the main lane, tolerate residual braking coast and
        # 16:10 corner-projection bias while staying well clear of the corner.
        if road.corner is not None and road.corner > 125.:
            return False
        return -42. <= distance <= 36.

    def _targets(self, frame, road=None):
        if not self._can_fish(frame, road):
            return []
        return self._pond_targets(frame)

    def _pond_targets(self, frame):
        # At the midpoint of a paved lane the next pair of ponds is above
        # this band. The outer grass strip ends at the wall, with no pair beyond.
        min_y = 0 if self.on_bank else 260
        pond = frame if isinstance(frame, PondFrame) else PondFrame(frame)
        detections = self._scan(pond, min_y=min_y)
        targets = [
            f for f in self._select_targets(detections)
            if f.cy >= min_y and not pond.on_footpath(f) and not pond.weak_ripple(f)
        ]
        if not targets:
            self.empty_scan = (pond.raw, detections)
        if self.quality == "gold_only" or (targets and not self.on_bank):
            return targets
        for fish in self._select_targets(bank_fish(pond, COASTAL_FISH_MAX_Y)):
            if fish.cy >= min_y and not match_fish_shadow(targets, (fish.cx, fish.cy), max_distance=80.):
                targets.append(fish)
        return targets

    def _centre_for_edge_fish(self, frame, *, fresh=None, original=None):
        """Move toward the stripe once for a fish just beyond normal range."""
        if (not WHITE_LINE.get() or self.route.walking
                or self.runtime.stopped or not self._can_fish(frame)):
            return False
        dx = foot_line_offset(frame)
        if dx is None or not 6 <= abs(dx) <= 26:
            return False

        def outside(hits):
            return select_fish_shadows([
                h for h in hits
                if (h.cx - 640) * dx > 0 and 260 <= h.cy <= COASTAL_FISH_MAX_Y
                and self.action.cast_reach < h.dist_to_player <= 605
                and (h.is_gold or h.peak_contrast >= STRONG_FISH_PERCENT)
            ], target_quality=self.quality)

        # Reuse only the availability check for this exact idle image.
        # Reacquisition, matching after a move and aim all use fresh scans.
        cached, self.empty_scan = self.empty_scan, None
        same = original is None and cached is not None and cached[0] is frame
        candidates = outside(cached[1] if same else self._scan(frame))
        if not candidates:
            return False
        if fresh is None:
            self.runtime.sleep(.08)
            fresh = self.runtime.capture()
        if not is_idle_hud(self.vision, fresh) or not self._can_fish(fresh):
            return False
        fish = self._confirm_target(candidates, outside(self._scan(fresh)))
        if fish is None or self.runtime.stopped or self.stop.is_duration_reached():
            return False
        if original is not None and not match_fish_shadow(
                [fish], (original.cx, original.cy), max_distance=RECAST_SEARCH_RADIUS_PX,
                is_gold=original.is_gold):
            return False
        side = "right" if dx > 0 else "left"
        self.runtime.log(
            f"河鱼巡逻{'右' if dx > 0 else '左'}塘边缘鱼影距角色 {fish.dist_to_player:.0f} 像素，向白线靠近后复查。",
            detail=True,
        )
        self.route.hold(self.adapter, (side,), min(.16, (abs(dx) + 14) / 170))
        self.facing = side
        self.runtime.sleep(.20)
        # Discard the distant coordinates. The next pair of captures must
        # satisfy the normal footing, reach and matching checks.
        return True

    def _filter_targets(self, targets, skipped=None):
        if skipped:
            # After the ordinary recasts have failed, try other targets in
            # this visit without repeatedly casting into the same school.
            targets = [f for f in targets if not match_fish_shadow(
                skipped, (f.cx, f.cy), max_distance=125., is_gold=f.is_gold)]
        if self.cancelled_target and not self.on_bank:
            old, until = self.cancelled_target
            if task_time.monotonic() < until:
                targets = [f for f in targets if not match_fish_shadow(
                    [old], (f.cx, f.cy), max_distance=125., is_gold=f.is_gold)]
            else:
                self.cancelled_target = None
        return targets

    @staticmethod
    def _confirm_target(previous, current, *, dy_coast=0., was_walking=False):
        if not previous or not current:
            return None
        radius = 95. if was_walking else 75.
        for fish in previous:
            if dy_coast > 0.:
                hit = match_fish_shadow(current, (fish.cx, fish.cy + dy_coast),
                                        max_distance=radius, is_gold=fish.is_gold)
                if hit is not None:
                    return hit
            hit = match_fish_shadow(current, (fish.cx, fish.cy),
                                    max_distance=75., is_gold=fish.is_gold)
            if hit is not None:
                return hit
        return None

    def _try_fish(self, frame, skipped=None, *, road=None):
        """Return True when a second capture has invalidated the old navigation frame."""
        self.empty_scan = None
        targets = self._filter_targets(self._targets(frame, road), skipped)
        # After a main-lane catch the next school can disappear for a
        # frame. Give it one more stationary scan before walking away.
        retry = self.recheck_after_catch and not self.on_bank
        self.recheck_after_catch = False
        if not targets:
            if retry:
                if self._centre_for_edge_fish(frame):
                    return True
                self.runtime.sleep(.12)
            return retry
        was_walking = self.route.walking
        sample = self.route.sample
        self.route.stop()
        fast_stationary = (
            not was_walking
            and (retry or self.on_bank)
            and targets[0].source in ("ai_fish", "ai_gold")
            and (targets[0].is_gold or targets[0].peak_contrast >= _STATIONARY_FAST_CONFIRM_PERCENT)
        )
        if fast_stationary:
            confirmed = targets[0]
            fresh = frame
            confirm_msg = f"同站高置信单帧锁定{'左' if confirmed.cx < 640 else '右'}侧鱼影（{confirmed.peak_contrast:.0f}%），立即瞄准。"
        else:
            self.runtime.sleep(.16 if was_walking else (.04 if self.facing is not None else .06))
            fresh = self.runtime.capture()
            if not is_idle_hud(self.vision, fresh):
                return True
            coast = self.route.settle_approach(sample, fresh, task_time.monotonic()) if was_walking else 0.
            dy_coast = max(0., min(110., coast * 2.))
            # A moving school can drop out during braking. Other candidates
            # from the same pair of frames still have a valid two-frame match.
            current = self._filter_targets(self._targets(fresh), skipped)
            confirmed = self._confirm_target(targets, current, dy_coast=dy_coast, was_walking=was_walking)
            if confirmed is None and was_walking and not self.on_bank and self._can_fish(fresh):
                # Already stopped inside the pond station: take one settled frame
                # so a single-frame flicker or extra coast does not skip the pond.
                self.runtime.sleep(.10)
                settled = self.runtime.capture()
                if not is_idle_hud(self.vision, settled):
                    return True
                current2 = self._filter_targets(self._targets(settled), skipped)
                confirmed = (self._confirm_target(current, current2)
                             or self._confirm_target(targets, current2, dy_coast=dy_coast, was_walking=True))
                if confirmed is not None:
                    fresh = settled
            if confirmed is None:
                if not retry and self._can_fish(fresh):
                    self.skip_fish_until = task_time.monotonic() + .55
                return True
            confirm_msg = f"两帧确认{'左' if confirmed.cx < 640 else '右'}侧鱼影，停步瞄准。"
        if self.runtime.stopped or self.stop.is_duration_reached():
            return True
        self.runtime.log(confirm_msg, detail=True)
        # Face the pond without yawing the camera. Keep this facing until
        # we move or switch banks. _fish rechecks the footing after the tap.
        side = "left" if confirmed.cx < 640 else "right"
        moved_facing = False
        if side != self.facing:
            self.route.hold(self.adapter, (side,), .05)
            self.runtime.sleep(.09)
            self.facing = side
            moved_facing = True
        caught = self._effective_catches
        quick = self._fish(confirmed, fresh, skip_first_footing_check=not moved_facing)
        self.recheck_after_catch = not self.on_bank and self._effective_catches > caught
        if skipped is not None and self._effective_catches == caught:
            skipped.append(confirmed)
        if not self.reason and not self.runtime.stopped and not self.stop.check(self._effective_catches):
            if quick is True:
                # Clean first-try catch: verify idle HUD + station directly on the next
                # _idle_frame() call to skip the redundant pitch step when still aligned.
                self.check_return = True
                self.runtime.sleep(.08)
            elif self._effective_catches > caught:
                # Idle HUD already confirmed across two reel-exit frames; overlap the single
                # top-down pitch nudge with a compact settle window (~0.08s vs 0.37s).
                self.adapter.check()
                relative_camera(self.runtime.controller, 0, 240, humanize=False)
                self.runtime.sleep(.08)
                self.next_pitch = task_time.monotonic() + 2.
            else:
                self.runtime.sleep(.25)
                self._pitch(steps=1)
        return True

    def _fish_bank(self, first_frame=None):
        """Fish only within the confirmed visit to the centre of the outer ponds."""
        r = self.runtime
        self.on_bank = True
        self.facing = None
        before = self._effective_catches
        misses = 0
        shifted = False
        skipped = []
        frame = None
        try:
            while not r.stopped and not self.reason:
                miss_limit = 2 if self._effective_catches == before else 3
                if misses >= miss_limit:
                    break
                if self.stop.check(self._effective_catches):
                    break
                # The route just verified the idle HUD and the station.
                # Reuse it for the initial check when no blocking popup is visible.
                frame, first_frame = first_frame, None
                if (frame is None or has_fishing_blocking_popup_cue(frame)
                        or detect_incoming_call_popup(frame) is not None):
                    frame = self._idle_frame()
                if frame is None:
                    break
                caught = self._effective_catches
                self._try_fish(frame, skipped)
                misses = 0 if self._effective_catches > caught else misses + 1
                next_limit = 2 if self._effective_catches == before else 3
                if misses >= next_limit and not shifted and not skipped and self._centre_for_edge_fish(frame):
                    shifted = True
                    misses = 0
                if 0 < misses < next_limit:
                    r.sleep(BANK_RESCAN_SECONDS if WHITE_LINE.get() else .12)
        finally:
            self.on_bank = False
            self.facing = None
        if not r.stopped and not self.reason:
            r.log(f"河鱼巡逻平地钓获 {self._effective_catches - before} 条，准备退回主路。", detail=True)
            miss_limit = 2 if self._effective_catches == before else 3
            if WHITE_LINE.get():
                # The last target check can move the camera after its input frame.
                self.reason = self.route.restore_bank_heading() or ""
            elif misses >= miss_limit:
                self.reason = self.route.restore_bank_heading(frame) or ""
        return self.reason

    def _cast_once(self, fish, *, initial_frame=None):
        r = self.runtime
        direct = self.strategy.direct_first_move
        if direct:
            self.tracker.begin_flick(r, "pond")
        aim_start = task_time.monotonic()
        aim = aim_and_cast_reticle(
            r, self.adapter, self.aim, self.vision, mode="strict", initial_target=fish,
            # Without a reticle the horizontal cancel sweep rotates the
            # walking camera. Pull down along the already-maxed pitch.
            ocean_side="left" if fish.cx < 640 else "right", cancel_direction="down",
            fallback_hold_s=0.14,
            timeout_s=self.aim_window.timeout(fish),
            fish_detector=self._scan_gold if fish.is_gold else self._aim_scan,
            target_quality=self.quality, tracker=self.tracker,
            abort_check=self.stop.make_duration_abort_check(),
            verify_fish_before_release=self.strategy.verify_fish_before_release,
            predictive_lead=self.strategy.predictive_lead,
            direct_first_move=direct,
            unhide_upward_on_miss=True,
            initial_frame=initial_frame,
        )
        self.aim_window.observe(fish, aim, task_time.monotonic() - aim_start)
        if direct:
            self.tracker.finish_flick(r, aim)
        if aim.status == "stopped" or r.stopped:
            return CastStopped()
        if aim.status == "cancelled":
            if fish.is_gold:
                cause = {"on_target_miss": "六向微扫结束", "timeout": "瞄准超时",
                         "out_of_range": "超出抛竿距离", "no_reticle": "落点标记丢失",
                         "target_lost": "鱼影丢失"}.get(aim.cancel_reason, "瞄准中止")
                r.log(f"河鱼巡逻：金边鱼未下钩，{cause}。")
            return None
        if aim.status == "stamina":
            return CastStamina(frame=aim.frame)
        check_escape, reset_escape = _make_river_escape_checker(
            lambda frame, water, ref_xy: self._drop_scan(frame, ref_xy, water_mask=water),
            aim.drop_xy,
            detect_weak_fish=lambda frame, water, ref_xy: river_weak_fish(
                frame, water, ref_xy, conf_fish=_ESCAPE_WEAK_CONF_FISH,
            ),
            runtime=r,
            gold_target=fish.is_gold,
        )
        return finish_cast_and_reel(
            r, self.adapter, self.vision, self.dialogue, self.food,
            policy=_RIVER_CAST_REEL_POLICY,
            bite_timeout=self.bite_timeout, reel_timeout=self.reel_timeout,
            record_harvest=self.stats.record_harvest,
            cast_idx=self.stats.casts + 1,
            detect_reticle=lambda img: detect_runtime_reticle(self.aim, r, img),
            duration_expired_fn=self.stop.is_duration_reached,
            network_guard=self.network,
            check_escape=check_escape,
            reset_escape=reset_escape,
            defer_harvest_ocr=self.stats.record_harvest,
            on_bite_wait_idle=lambda _elapsed: self._flush_pending_ocr(max_items=1),
            bite_poll_s=0.030,
            reel_poll_s=0.030,
        )

    def _reacquire_cast(self, fish, recovery):
        # Reuse the first two of the coastal routine's three captures. If
        # both missed a fish just outside reach, the last check sees the
        # new position. A distant sighting never authorises a recast.
        attempt = 0
        previous = []

        def candidates(frame):
            nonlocal attempt, previous
            attempt += 1
            hits = self._targets(frame)
            if attempt == 2 and not hits and recovery is not None:
                self._centre_for_edge_fish(recovery, fresh=frame, original=fish)
            # Keep the original immediate match. A fish that swam a little
            # farther needs two strong observations in the original pond.
            nearby, outer = [], []
            for h in hits:
                distance_sq = (h.cx - fish.cx)**2 + (h.cy - fish.cy)**2
                if distance_sq <= RECAST_SEARCH_RADIUS_PX**2:
                    nearby.append(h)
                elif (distance_sq <= RECAST_CONFIRMED_RADIUS**2 and (h.cx - 640) * (fish.cx - 640) > 0
                      and h.is_gold == fish.is_gold and (h.is_gold or h.peak_contrast >= STRONG_FISH_PERCENT)):
                    outer.append(h)
                    if match_fish_shadow(previous, (h.cx, h.cy), max_distance=MATCH_RADIUS):
                        nearby.append(h)
            previous = outer
            return nearby

        return reacquire_nearby_fish(self.runtime, fish, candidates, first_frame=recovery,
                                     search_radius_px=RECAST_CONFIRMED_RADIUS)

    def _fish(self, fish, patrol_frame, *, skip_first_footing_check=False):
        """Return True only for a clean, first-try catch without a showcase."""
        r, st = self.runtime, self.stats
        recasts = recoveries = 0
        escaped_index = None
        first_attempt = True
        while not r.stopped and not self.stop.is_duration_reached():
            # The character may have coasted past the end of a tile since
            # the previous capture. Recheck before pressing the cast button
            # unless we stayed stationary without changing facing.
            if first_attempt and skip_first_footing_check:
                cast_frame = patrol_frame
            else:
                cast_frame = r.capture()
                if not self._can_fish(cast_frame):
                    break
            first_attempt = False
            outcome = self._cast_once(fish, initial_frame=cast_frame)
            if isinstance(outcome, CastCaught):
                st.casts += 1
                self.stop.note_catch()
                if outcome.pending_toast_frames:
                    self._pending_ocr.append(
                        _PendingCatchOcr(
                            cast_idx=st.casts,
                            toast_frames=outcome.pending_toast_frames,
                            patrol_frame=patrol_frame,
                            is_gold=fish.is_gold,
                            rarity=outcome.rarity,
                            red_pauses=outcome.red_pauses,
                            casts=st.casts,
                        )
                    )
                    if len(self._pending_ocr) > 2:
                        self._flush_pending_ocr(max_items=1)
                    return not (outcome.is_new or recasts or recoveries)
                self._flush_pending_ocr()
                st.try_detect_account(r, frame=patrol_frame)
                st.record_catch(outcome.name if st.record_harvest else None, is_gold=fish.is_gold,
                                rarity=outcome.rarity, is_radiant=outcome.is_radiant,
                                is_new=outcome.is_new, casts=st.casts)
                return not (outcome.is_new or recasts or recoveries)
            if r.stopped or isinstance(outcome, (CastStopped, CastDurationReached)):
                return
            if isinstance(outcome, CastNetworkFailed):
                self.reason = outcome.message or "网络重连失败"
                return
            if isinstance(outcome, CastNetworkRecovered):
                if not ensure_fishing_rod_equipped(r, self.adapter, self.vision):
                    self.reason = "重连后未能装备鱼竿"
                return
            if isinstance(outcome, CastStamina):
                eat = try_fallback_eat(
                    r, self.food, outcome.frame if outcome.frame is not None else patrol_frame,
                    auto_eat=self.auto_eat, exhausted_recoveries=recoveries, mode=_RIVER_MODE,
                    reason="抛竿时体力不足", fishing_vision=self.vision, adapter=self.adapter,
                    dialogue_detector=self.dialogue,
                )
                if isinstance(eat, FallbackEatStopped) or r.stopped:
                    return
                if not isinstance(eat, FallbackEatRecovered):
                    self.reason = "体力不足"
                    return
                recoveries = eat.next_recoveries
                st.eats += eat.eaten
                fresh = reacquire_nearby_fish(r, fish, self._targets)
                if fresh is None:
                    return
                fish = fresh[0]
                continue
            if outcome is None:
                if not self.on_bank:
                    self.cancelled_target = (fish, task_time.monotonic() + 1.4)
                return
            st.casts += 1
            if isinstance(outcome, CastMiss) and outcome.stopped:
                return
            recovery = outcome.frame
            if isinstance(outcome, CastEscaped):
                st.escaped += 1
                escaped_index = st.casts
                if recovery is None and not r.stopped:
                    idle = r.capture()
                    if is_idle_hud(self.vision, idle):
                        recovery = idle
            else:
                st.timeouts += 1
            limit = ESCAPE_RECAST_LIMIT if escaped_index is not None else 1
            if recovery is None or recasts >= limit or self.stop.is_duration_reached():
                break
            fresh = self._reacquire_cast(fish, recovery)
            if fresh is None:
                break
            recasts += 1
            fish = fresh[0]
            r.log(f"第 {st.casts} 竿后重新找到鱼影，原地补抛 {recasts}/{limit}。", detail=True)
        if r.stopped:
            return
        if escaped_index is not None:
            st.try_detect_account(r, frame=patrol_frame)
            st.record_unrecovered_escape(casts=st.casts, escaped=st.escaped, timeouts=st.timeouts)
            if self.stop_on_escape:
                self.reason = "跑鱼"
                stop_after_fish_escape(r, self.adapter, escaped_index)
        self.skip_fish_until = task_time.monotonic() + 1.6

    def _idle_frame(self):
        r = self.runtime
        if self.check_return and not r.stopped:
            self.check_return = False
            frame = r.capture()
            if (is_idle_hud(self.vision, frame)
                    and not has_fishing_blocking_popup_cue(frame)
                    and detect_incoming_call_popup(frame) is None
                    and self._can_fish(frame)):
                self.quick_returns += 1
                self.next_pitch = task_time.monotonic() + 2.
                return frame
            r.sleep(.20)
            self._pitch(steps=1)
        for attempt in range(12):
            if r.stopped:
                return None
            frame = r.capture()
            # The rod HUD remains visible during a call, but safe eating
            # cannot proceed until the red hang-up button disappears.
            call = detect_incoming_call_popup(frame)
            if call is not None:
                self.route.stop()
                if attempt in (0, 6) and not r.stopped:
                    r.log("河鱼巡逻检测到友邻来电，挂断后重新检查待机画面。")
                    r.click(*call, post_delay=.45, hold_alt=True)
                else:
                    r.sleep(.18)
                continue
            if is_idle_hud(self.vision, frame) and not has_fishing_blocking_popup_cue(frame):
                return frame
            self.route.stop()
            if attempt in (0, 6):
                net = self.network.check_and_recover(
                    r, frame, fishing_vision=self.vision, adapter=self.adapter, require_visual_hint=True,
                    dismiss_overlay_fn=lambda img: bool(dismiss_fishing_blocking_popup(r, img)[0]),
                )
                if isinstance(net, (NetworkFatal, NetworkStopped)):
                    self.reason = net.message if isinstance(net, NetworkFatal) else "手动停止"
                    return None
                if isinstance(net, NetworkRecovered):
                    if not ensure_fishing_rod_equipped(r, self.adapter, self.vision):
                        self.reason = "重连后未能装备鱼竿"
                        return None
                    self._pitch()
                elif dismiss_fishing_blocking_popup(r, frame)[0]:
                    self._pitch()
            r.sleep(.18)
        self.reason = "未恢复钓鱼待机界面"
        return None

    def run(self):
        r = self.runtime
        if not self.vision.bite_ready or not self.aim.reticle_ready:
            self.reason = "缺少咬钩或抛竿模板"
            return False
        if not ensure_fishing_rod_equipped(r, self.adapter, self.vision):
            self.reason = "未能装备鱼竿"
            return False
        detector = get_river_detector()
        if detector is not None:
            r.log(f"河鱼巡逻已加载 {detector.model_path.name}（{detector.backend}）。")
        else:
            r.log("未加载河鱼模型，本次巡逻沿用原鱼影识别。")
        self.stop.start()
        self._pitch()
        self.route.fish_bank = self._fish_bank
        guide = "土路白线" if WHITE_LINE.get() else "浅色砖路"
        r.log(f"河鱼巡逻已拉到最高俯视，沿{guide}按 28×28 方形巡逻，根据路口方向转弯。")
        if self.route.sprint is not None:
            r.log("河鱼巡逻已启用智能弯道控速，定位路口后在钓点之间加速。")
        started = False
        missing = 0
        while not r.stopped and not self.reason:
            reached = self.stop.check(self._effective_catches)
            if reached:
                self._flush_pending_ocr()
                self.reason, self.completed = reached, True
                break
            frame = self._idle_frame()
            if frame is None:
                break
            now = task_time.monotonic()
            if now >= self.next_pitch:
                relative_camera(r.controller, 0, 120)
                self.next_pitch = now + 2.
            road = self.route.locate(frame)
            behind = (road and not road.forward and road.corner is not None
                      and FEET + 10 < road.corner <= 302 and road.span >= 36)
            if road is None or behind:
                self.route.sync_speed(None, frame, now)
            if not started and (road is None or behind or not road.forward) and missing == 0 and not on_paving(frame):
                if WHITE_LINE.get() and road is None:
                    side = side_spur_heading(frame)
                    if side is not None:
                        self.reason = self.route.restart_facing_pond(frame, side) or ""
                        missing += 1
                        continue
                # After an interrupted return, the two arms of the junction
                # can be diagonal at the bottom of the frame.
                angle = pond_heading(frame)
                rear = road.branch_angle - 90 if behind else bank_heading(frame)
                if rear is None and WHITE_LINE.get() and angle is not None and abs(angle) >= 7:
                    rear = slanted_bank_heading(frame, starting=True)
                    if rear is None:
                        left = slanted_bank_heading(frame[:, ::-1], starting=True)
                        if left is not None:
                            rear = -left
                if rear is None and road is None:
                    rear = ramp_heading(frame)
                if angle is not None and rear is not None and abs(angle) >= 7 and abs(angle - rear) < 12:
                    self.reason = self.route.restore_bank_heading(frame) or ""
                    missing += 1
                    continue
            if not started or road is None or behind:
                # Near the corner the two ponds no longer flank the boots,
                # but both arms of the L behind us are still measurable.
                bank_y = (road.corner if behind and abs(road.branch_angle - 90) <= 11 and not on_paving(frame)
                          else self.route.starting_bank(frame))
                if bank_y is not None:
                    self.route.stop()
                    if not started:
                        self.stats.try_detect_account(r, frame=frame)
                        started = True
                    self.reason = self.route.align_camera(bank_y=bank_y) or ""
                    missing = 0
                    continue
                if (not started and missing < 2 and road is None
                        and WHITE_LINE.get() and not on_paving(frame) and grass_tip_behind(frame)):
                    self.route.stop()
                    if r.stopped:
                        break
                    r.log("检测到脚后草地白线延伸至画面外，短退后复查路口。")
                    self.route.hold(self.adapter, ("backward",), .26)
                    r.sleep(.25)
                    missing += 1
                    continue
            # Restart at a ramp entrance where only the approach is visible.
            # Require a centred lane behind us, paving at our feet and no
            # right exit. The normal 1.7 s limit for the gap still applies.
            at_ramp = (not started and road and not road.forward and road.branch is None
                       and road.span >= 70 and abs(road.offset) <= 18 and abs(road.yaw) <= 5
                       and on_paving(frame))
            valid_start = started or (road and (
                self.route.needs_ramp_alignment(road)
                or (road.span >= 55 and (
                    road.forward or road.corner or at_ramp
                    or self.route.mid_corner(road, self.route.lane_view(frame))
                ))
            ))
            if road is None or not valid_start:
                self.route.stop()
                missing += 1
                lane = self.route.lane_view(frame)
                partial = not started and missing == 2 and self.route.mid_corner(road, lane)
                if missing == 2 and (partial or ramp_heading(lane) is not None):
                    r.log("检测到斜向出口，原地继续转弯。" if partial else f"检测到横向{guide}，原地校正坡道方向。")
                    self.reason = self.route.align_camera(ramp=not partial) or ""
                    if self.reason or r.stopped:
                        break
                    if not started:
                        self.stats.try_detect_account(r, frame=frame)
                        started = True
                    missing = 0
                    continue
                if missing >= 4:
                    self.reason = (f"巡逻途中连续 4 帧未找到{guide}" if started else
                                   f"未找到{guide}，请站在{guide}中间并沿直路对正前方")
                    break
                r.sleep(.14)
                continue
            missing = 0
            self.route.observe(road, frame, now)
            # Release before fish detection and OCR so they cannot carry a
            # held forward key through a junction on a slower frame.
            if self.route.walking and self.route.approaching_corner(road):
                tip = self.route.moving_spur_tip(road, frame)
                if tip is not None and not r.stopped and not self.stop.is_duration_reached():
                    self.facing = None
                    self.reason = self.route.align_camera(bank_y=road.corner, glide=(tip, now)) or ""
                    continue
                self.route.stop()
            self.route.sync_speed(road, frame, now)
            if not started:
                self.stats.try_detect_account(r, frame=frame)
                started = True
            if self.footprints is not None and self.footprints.ready and self.slot.take(r):
                self.route.stop()
                result = maybe_claim_hud_footprints(r, frame, self.footprints, self.claims,
                                                   adapter=self.adapter, now_fn=task_time.monotonic)
                if result.triggered:
                    self._pitch()
                    continue
            if now >= self.next_hunger:
                self.next_hunger = now + 1.
                stamina = ensure_stamina(
                    r, self.adapter, self.food, frame, auto_eat=self.auto_eat, mode=_RIVER_MODE,
                    fishing_vision=self.vision, dialogue_detector=self.dialogue,
                )
                if isinstance(stamina, StaminaExhausted):
                    self.reason = stamina.stop_reason or "体力不足或没有食物"
                    break
                frame = stamina.frame
                self.stats.eats += stamina.eats_added
                if stamina.released:
                    self.route.stop()
                    self.next_hunger = now + 5.
                    self._pitch()
                    continue
            if now >= self.skip_fish_until and self._try_fish(frame, road=road):
                continue
            if not r.stopped and not self.stop.is_duration_reached():
                self.facing = None
                self.reason = self.route.advance(road, frame) or ""
        self.route.stop()
        return self.completed
