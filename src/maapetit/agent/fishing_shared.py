"""Shared runtime helpers for fixed-spot, coastal patrol, and bazaar bridge fishing actions.

Centralizes shared runtime mechanics across `fishing`, `coastal_fishing`, and
`bazaar_bridge_fishing` while preserving all mode-specific vision thresholds,
HSV/ROI boxes, timing constants, and public action registrations.
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, fields
import sys
from typing import Any, Callable, Mapping, Sequence

import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent import debug_hud, fishing_vision as _fv, food_vision as _food_v
from maapetit.agent.daily.exploration import DialogueDetector
from maapetit.agent.daily.runtime import Runtime
from maapetit.agent.fishing_vision import (
    BiteHit,
    CENTER_TOAST_ROI,
    FishingVision,
    MAX_EAT_ATTEMPTS,
    NO_STAMINA_KEYWORDS,
)
from maapetit.agent.food_vision import FoodVision
from maapetit.agent.navigation import controller as _nav_ctrl
from maapetit.agent.navigation.controller import ForegroundInput
from maapetit.agent.network_recovery import NetworkReconnectGuard
from maapetit.agent.task_control import task_time


@dataclass(frozen=True)
class FishingRuntimeHooks:
    """Injectable runtime callables that preserve caller-module monkeypatching."""

    dismiss_fishing_blocking_popup: Callable[..., Any] = _fv.dismiss_fishing_blocking_popup
    finish_catch_dialogue: Callable[..., Any] = _fv.finish_catch_dialogue
    has_fishing_blocking_popup_cue: Callable[..., bool] = _fv.has_fishing_blocking_popup_cue
    inspect_catch_toast_rarity: Callable[..., tuple[str | None, tuple[int, int, int] | None]] = _fv.inspect_catch_toast_rarity
    is_cast_line_active: Callable[..., bool] = _fv.is_cast_line_active
    is_idle_hud: Callable[..., bool] = _fv.is_idle_hud
    make_idle_hud_ready_fn: Callable[..., Any] = _fv.make_idle_hud_ready_fn
    make_pre_eat_ready_fn: Callable[..., Any] = _fv.make_pre_eat_ready_fn
    perform_safe_eat: Callable[..., tuple[bool, int, np.ndarray | None]] = _food_v.perform_safe_eat
    recognize_catch_info: Callable[..., Any] = _fv.recognize_catch_info
    relative_camera: Callable[..., Any] = _nav_ctrl.relative_camera
    retract_cast_and_wait: Callable[..., bool] = _fv.retract_cast_and_wait
    retract_if_line_still_active: Callable[..., Any] = _fv.retract_if_line_still_active
    run_reel_loop: Callable[..., Any] = _fv.run_reel_loop

    @classmethod
    def from_namespace(cls, namespace: Mapping[str, Any]) -> FishingRuntimeHooks:
        return cls(**{f.name: namespace[f.name] for f in fields(cls) if f.name in namespace})


DEFAULT_HOOKS = FishingRuntimeHooks()
_HOOK_FIELD_NAMES = frozenset(f.name for f in fields(FishingRuntimeHooks))


def _resolve_hooks(hooks: FishingRuntimeHooks | None) -> FishingRuntimeHooks:
    return hooks if hooks is not None else DEFAULT_HOOKS


def _unpack_popup_result(pop_res: Any) -> tuple[bool, Any]:
    if isinstance(pop_res, tuple):
        return (bool(pop_res[0]) if len(pop_res) >= 1 else False, pop_res[1] if len(pop_res) >= 2 else None)
    return (bool(pop_res), None)


def is_zero_hunger(food_vision: FoodVision, frame: np.ndarray) -> bool:
    """Return True when the food HUD is visible and hunger is depleted."""
    if not food_vision.ready:
        return False
    st = food_vision.inspect(frame)
    return bool(st.hud_visible and st.hunger_zero)


def record_catch_info(
    runtime: Runtime, counts: Counter[str], *, dialogue_frame: np.ndarray | None = None,
    toast_frames: Sequence[np.ndarray] = (), live_fallback: bool = True, hooks: FishingRuntimeHooks | None = None,
):
    """Recognize catch info via OCR and increment `counts` when a fish name is detected."""
    info = _resolve_hooks(hooks).recognize_catch_info(
        runtime, dialogue_frame=dialogue_frame, toast_frames=toast_frames, live_fallback=live_fallback,
    )
    if info.name:
        counts[info.name] += 1
    return info


def pitch_to_top_down(
    runtime: Runtime, adapter: ForegroundInput, *, steps: int, dy_step: int, settle_s: float,
    hooks: FishingRuntimeHooks | None = None,
) -> None:
    """Push third-person camera pitch smoothly down to the maximum top-down angle."""
    h = _resolve_hooks(hooks)
    adapter.check()
    for _ in range(steps):
        if runtime.stopped:
            return
        h.relative_camera(runtime.controller, 0, dy_step)
        runtime.sleep(0.03)
    runtime.sleep(settle_s)


def ensure_stamina(
    runtime: Runtime, adapter: ForegroundInput, food_vision: FoodVision, frame: np.ndarray, *,
    auto_eat: bool, mode_label: str, fishing_vision: FishingVision | None = None,
    dialogue_detector: DialogueDetector | None = None, hooks: FishingRuntimeHooks | None = None,
) -> tuple[bool, int, np.ndarray | None, bool]:
    """Ensure character is not at 0 hunger; returns `(can_continue, eats_added, latest_frame, released)`."""
    h = _resolve_hooks(hooks)
    if not food_vision.ready:
        return (True, 0, frame, False)
    food_st = food_vision.inspect(frame)
    if not (food_st.hud_visible and food_st.hunger_zero):
        return (True, 0, frame, False)
    adapter.release()
    if not auto_eat:
        runtime.log(f"检测到饥饿值为 0 且未开启自动吃食物，{mode_label}安全停止。")
        return (False, 0, frame, True)
    if not food_st.food_configured:
        runtime.log(f"检测到饥饿值为 0，但快捷栏未配置食物，{mode_label}安全停止。")
        return (False, 0, frame, True)
    ate_ok, eaten_now, latest = h.perform_safe_eat(
        runtime, food_vision, frame, max_attempts=MAX_EAT_ATTEMPTS,
        idle_hud_ready_fn=h.make_idle_hud_ready_fn(fishing_vision),
        pre_eat_ready_fn=h.make_pre_eat_ready_fn(fishing_vision, dialogue_detector=dialogue_detector),
        pre_eat_settle_s=0.12,
    )
    if ate_ok:
        if eaten_now > 0:
            runtime.log("检测到饥饿值为 0，已自动按 Z 补充食物。", detail=True)
        return (True, eaten_now, latest, True)
    runtime.log(f"连续 2 次按 Z 后饥饿值仍为 0（餐食已耗尽或处于冷却），{mode_label}安全停止。")
    return (False, 0, latest, True)


@dataclass(frozen=True)
class FallbackEatResult:
    should_continue: bool
    recovered: bool
    eaten: int
    next_recoveries: int


def try_fallback_eat(
    runtime: Runtime, food_vision: FoodVision, ref_frame: np.ndarray | None, *,
    auto_eat: bool, exhausted_recoveries: int, reason: str, mode_label: str,
    continue_on_unconfirmed: bool = False, fishing_vision: FishingVision | None = None,
    adapter: ForegroundInput | None = None, dialogue_detector: DialogueDetector | None = None,
    hooks: FishingRuntimeHooks | None = None,
) -> FallbackEatResult:
    """Attempt one fallback `[Z]` eat after a stamina toast."""
    h = _resolve_hooks(hooks)
    if adapter is not None:
        adapter.release()
    if not auto_eat or exhausted_recoveries >= MAX_EAT_ATTEMPTS:
        runtime.log(f"{reason}，{mode_label}安全停止。")
        return FallbackEatResult(False, False, 0, exhausted_recoveries)
    st_now = food_vision.inspect(ref_frame) if (food_vision.ready and ref_frame is not None) else None
    if st_now is not None and st_now.hud_visible and not st_now.food_configured:
        runtime.log(f"检测到角色没有力气且快捷栏未配置食物，{mode_label}安全停止。")
        return FallbackEatResult(False, False, 0, exhausted_recoveries)
    ref_frame = h.retract_if_line_still_active(
        runtime, adapter, fishing_vision, ref_frame, retract_fn=h.retract_cast_and_wait,
    )
    if runtime.stopped:
        return FallbackEatResult(False, False, 0, exhausted_recoveries)
    next_recoveries = exhausted_recoveries + 1
    toast_chk = (
        (lambda f: runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=f, ignore_case=True) is not None)
        if callable(getattr(runtime, "find_text", None)) else None
    )
    recovered, eaten, _ = h.perform_safe_eat(
        runtime, food_vision, ref_frame, max_attempts=1, stamina_toast_active_fn=toast_chk,
        idle_hud_ready_fn=h.make_idle_hud_ready_fn(fishing_vision),
        pre_eat_ready_fn=h.make_pre_eat_ready_fn(fishing_vision, dialogue_detector=dialogue_detector),
        pre_eat_settle_s=0.12 if adapter is not None else 0.0,
    )
    if continue_on_unconfirmed:
        return FallbackEatResult(True, bool(recovered), int(eaten), next_recoveries)
    if not recovered and not runtime.stopped:
        runtime.log(f"进食后未能确认体力恢复，{mode_label}安全停止。")
    return FallbackEatResult(bool(recovered), bool(recovered), int(eaten), next_recoveries)


def make_overlay_dismisser(runtime: Runtime, *, hooks: FishingRuntimeHooks | None = None) -> Callable[[np.ndarray], bool]:
    """Build a single-arg overlay dismisser for `NetworkReconnectGuard` and `run_reel_loop`."""
    h = _resolve_hooks(hooks)
    return lambda img: _unpack_popup_result(h.dismiss_fishing_blocking_popup(runtime, img))[0]


def check_network_guard(
    network_guard: NetworkReconnectGuard, runtime: Runtime, frame: np.ndarray,
    vision: FishingVision, adapter: ForegroundInput, *,
    require_visual_hint: bool = True, dismiss_overlay_fn: Callable[[np.ndarray], bool] | None = None,
    hooks: FishingRuntimeHooks | None = None,
):
    """Run `network_guard.check_and_recover` with the standard fishing overlay dismisser."""
    overlay_fn = dismiss_overlay_fn if dismiss_overlay_fn is not None else make_overlay_dismisser(runtime, hooks=hooks)
    return network_guard.check_and_recover(
        runtime, frame, fishing_vision=vision, adapter=adapter,
        require_visual_hint=require_visual_hint, dismiss_overlay_fn=overlay_fn,
    )


def make_reel_network_checker(
    runtime: Runtime, adapter: ForegroundInput, vision: FishingVision,
    network_guard: NetworkReconnectGuard | None, *, on_fatal: Callable[[str], None] | None = None,
    dismiss_overlay_fn: Callable[[np.ndarray], bool] | None = None, hooks: FishingRuntimeHooks | None = None,
) -> Callable[[np.ndarray], str | None] | None:
    """Build the `check_network_disconnect` callback passed to `run_reel_loop`."""
    if network_guard is None:
        return None
    overlay_fn = dismiss_overlay_fn if dismiss_overlay_fn is not None else make_overlay_dismisser(runtime, hooks=hooks)

    def _check(img: np.ndarray) -> str | None:
        net_res = check_network_guard(
            network_guard, runtime, img, vision, adapter, require_visual_hint=True, dismiss_overlay_fn=overlay_fn,
        )
        if net_res.fatal:
            if on_fatal is not None:
                on_fatal(net_res.message)
            return "failed"
        if net_res.recovered:
            return "recovered"
        return "stopped" if net_res.status == "stopped" else None

    return _check


@dataclass(frozen=True)
class CastConfirmResult:
    status: str  # "confirmed" | "stamina" | "unconfirmed" | "stopped"
    frame: np.ndarray | None = None


def confirm_cast_entered(
    runtime: Runtime, vision: FishingVision, *, initial_frame: np.ndarray | None = None,
    timeout_s: float = 2.2, poll_s: float = 0.12,
) -> CastConfirmResult:
    """Confirm that a cast entered the fishing state (bottom-right Tab disappears)."""
    check_frame = initial_frame if initial_frame is not None else runtime.capture()
    if runtime.stopped:
        return CastConfirmResult("stopped", None)
    if not vision.tool_tab_ready:
        return CastConfirmResult("confirmed", check_frame)
    cast_confirm_deadline = task_time.monotonic() + timeout_s
    cast_confirmed = False
    exhausted_toast = False
    while task_time.monotonic() < cast_confirm_deadline and not runtime.stopped:
        runtime.sleep(poll_s)
        check_frame = runtime.capture()
        if not vision.is_tool_visible(check_frame):
            if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame, ignore_case=True) is not None:
                exhausted_toast = True
            else:
                cast_confirmed = True
            break
    if runtime.stopped:
        return CastConfirmResult("stopped", None)
    if not exhausted_toast and not cast_confirmed:
        check_frame = runtime.capture()
        if runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=check_frame, ignore_case=True) is not None:
            exhausted_toast = True
    if exhausted_toast:
        return CastConfirmResult("stamina", check_frame)
    if not cast_confirmed:
        return CastConfirmResult("unconfirmed", check_frame)
    return CastConfirmResult("confirmed", check_frame)


@dataclass(frozen=True)
class BiteWaitResult:
    status: str
    bite_hit: BiteHit | None = None
    frame: np.ndarray | None = None
    network_error: str = ""
    cast_cancelled: bool = False
    duration_expired_waiting: bool = False


def wait_for_bite(
    runtime: Runtime, adapter: ForegroundInput, vision: FishingVision, detector: DialogueDetector,
    food_vision: FoodVision, *, initial_frame: np.ndarray | None, bite_timeout: float,
    duration_expired_fn: Callable[[], bool] | None = None,
    network_guard: NetworkReconnectGuard | None = None,
    check_escape: Callable[[np.ndarray, float, float], bool] | None = None,
    reset_escape: Callable[[], None] | None = None, hooks: FishingRuntimeHooks | None = None,
) -> BiteWaitResult:
    """Wait for the golden hook bite icon while monitoring popups, network disconnects, and escape."""
    h = _resolve_hooks(hooks)
    bite_deadline = task_time.monotonic() + bite_timeout
    bite_start = task_time.monotonic()
    bite_hit: BiteHit | None = None
    early_dialogue = cast_cancelled = cancelled_by_stamina = escaped_retract = duration_expired_waiting = False
    tab_return_streak = occluded_hud_streak = 0
    last_popup_check_at = last_net_check_at = bite_start
    frame = initial_frame
    dismiss_overlay = make_overlay_dismisser(runtime, hooks=h)

    while task_time.monotonic() < bite_deadline and not runtime.stopped:
        if duration_expired_fn is not None and duration_expired_fn():
            duration_expired_waiting = True
            break
        frame = runtime.capture()
        now_b = task_time.monotonic()
        if network_guard is not None and (now_b - last_net_check_at) >= 1.0:
            last_net_check_at = now_b
            net_res = check_network_guard(network_guard, runtime, frame, vision, adapter, dismiss_overlay_fn=dismiss_overlay)
            if net_res.fatal:
                return BiteWaitResult("network_failed", frame=frame, network_error=net_res.message)
            if net_res.status == "stopped":
                return BiteWaitResult("stopped")
            if net_res.recovered:
                return BiteWaitResult("network_recovered", frame=net_res.frame)

        hit = vision.detect_bite(frame)
        if hit is not None:
            bite_hit = hit
            if debug_hud.is_active():
                cc_v = float(getattr(hit, "cc_score", 0.0) or 0.0)
                sq_v = float(getattr(hit, "sq_score", 0.0) or 0.0)
                sc_v = float(getattr(hit, "scale", 1.0) or 1.0)
                debug_hud.update_fishing(
                    phase="bite_detected",
                    phase_label="检测到咬钩",
                    detail=f"咬钩命中 (cc={cc_v:.2f}, sq={sq_v:.2f}, scale={sc_v:.2f})",
                    bite={
                        "elapsed_s": max(0.0, now_b - bite_start),
                        "timeout_s": bite_timeout,
                        "cc_score": cc_v,
                        "sq_score": sq_v,
                        "scale": sc_v,
                        "hit": True,
                        "fish_present": True,
                    },
                    force=True,
                )
            break
        if detector.detect(frame) is not None:
            early_dialogue = True
            break

        if (now_b - last_popup_check_at) >= 1.2:
            last_popup_check_at = now_b
            popup_hit = h.has_fishing_blocking_popup_cue(frame)
            rod_occluded = False
            if (
                not popup_hit and getattr(vision, "rod_action_ready", False)
                and not h.is_idle_hud(vision, frame) and not h.is_cast_line_active(vision, frame)
            ):
                occluded_hud_streak += 1
                rod_occluded = occluded_hud_streak >= 2
            else:
                occluded_hud_streak = 0
            if popup_hit or rod_occluded:
                cleared, after_pop = _unpack_popup_result(h.dismiss_fishing_blocking_popup(runtime, frame))
                occluded_hud_streak = 0
                if cleared:
                    tab_return_streak = 0
                    if reset_escape is not None:
                        reset_escape()
                    if after_pop is not None:
                        frame = after_pop
                    continue
                last_popup_check_at = now_b + 3.8

        if vision.tool_tab_ready and (now_b - bite_start) >= 1.8:
            if vision.is_tool_visible(frame):
                tab_return_streak += 1
                if tab_return_streak >= 3:
                    if network_guard is not None:
                        tab_net = check_network_guard(network_guard, runtime, frame, vision, adapter, dismiss_overlay_fn=dismiss_overlay)
                        if tab_net.fatal:
                            return BiteWaitResult("network_failed", frame=frame, network_error=tab_net.message)
                        if tab_net.status == "stopped":
                            return BiteWaitResult("stopped")
                        if tab_net.recovered:
                            return BiteWaitResult("network_recovered", frame=tab_net.frame)
                    if (
                        getattr(vision, "rod_action_ready", False)
                        and callable(getattr(vision, "is_fishing_rod_equipped", None))
                        and not vision.is_fishing_rod_equipped(frame)
                    ):
                        cleared_tab, _ = _unpack_popup_result(h.dismiss_fishing_blocking_popup(runtime, frame))
                        if cleared_tab:
                            tab_return_streak = occluded_hud_streak = 0
                            continue
                    cast_cancelled = True
                    if (
                        is_zero_hunger(food_vision, frame)
                        or runtime.find_text(NO_STAMINA_KEYWORDS, roi=CENTER_TOAST_ROI, frame=frame, ignore_case=True) is not None
                    ):
                        cancelled_by_stamina = True
                    break
            else:
                tab_return_streak = 0

        if check_escape is not None and check_escape(frame, now_b, bite_start):
            escaped_retract = True
            if debug_hud.is_active():
                debug_hud.update_fishing(
                    phase="retreating",
                    phase_label="丢失鱼影回退",
                    detail="落点附近鱼影已游走，提前收竿重寻",
                    clear_timer=True,
                    fish_shadow={"state": "retreating", "retreat_reason": "鱼影游走"},
                    force=True,
                )
            break
        if debug_hud.is_active():
            debug_hud.update_fishing(
                phase="waiting_bite",
                phase_label="等待咬钩中",
                detail="监控咬钩图标与落点鱼影中",
                timer_label="等咬钩超时",
                elapsed_s=max(0.0, now_b - bite_start),
                timeout_s=bite_timeout,
                bite={
                    "elapsed_s": max(0.0, now_b - bite_start),
                    "timeout_s": bite_timeout,
                    "tab_streak": tab_return_streak,
                    "hit": False,
                },
            )
        runtime.sleep(0.06)

    if runtime.stopped:
        return BiteWaitResult("stopped")
    if cast_cancelled:
        if duration_expired_waiting or (duration_expired_fn is not None and duration_expired_fn()):
            return BiteWaitResult("duration_reached", frame=frame, cast_cancelled=True, duration_expired_waiting=duration_expired_waiting)
        return BiteWaitResult("stamina" if cancelled_by_stamina else "cancelled", frame=frame, cast_cancelled=True)
    if duration_expired_waiting or (bite_hit is None and not early_dialogue and duration_expired_fn is not None and duration_expired_fn()):
        return BiteWaitResult("duration_reached", frame=frame, cast_cancelled=False, duration_expired_waiting=duration_expired_waiting)
    if bite_hit is not None:
        return BiteWaitResult("bite", bite_hit=bite_hit, frame=frame)
    if early_dialogue:
        return BiteWaitResult("early_dialogue", frame=frame)
    if not escaped_retract and debug_hud.is_active():
        debug_hud.update_fishing(
            phase="bite_timeout",
            phase_label="等咬钩超时",
            detail=f"等待 {bite_timeout:.0f}s 未咬钩，收竿重寻",
            clear_timer=True,
            fish_shadow={"state": "retreating", "retreat_reason": "等咬钩超时"},
            force=True,
        )
    return BiteWaitResult("escaped" if escaped_retract else "timeout", frame=frame)


@dataclass(frozen=True)
class CastReelPolicy:
    unconfirmed_cast_log_fmt: str
    escaped_retract_log_fmt: str
    incomplete_reel_log_fmt: str
    red_line_bounds: tuple[float, float, float, float]


@dataclass(frozen=True)
class CastReelResult:
    outcome: str
    frame: np.ndarray | None = None
    last_catch_info: tuple[str | None, str | None, tuple[int, int, int] | None] = (None, None, None)
    last_catch_radiant: bool = False
    last_catch_new: bool = False
    network_error: str = ""
    stopped: bool = False


def settle_catch_outcome(
    runtime: Runtime, vision: FishingVision, detector: DialogueDetector, *,
    reel_outcome: str, cast_idx: int, red_pauses: int, record_harvest: bool, harvest_counts: Counter[str],
    dialogue_frame: np.ndarray | None = None, toast_frames: Sequence[np.ndarray] = (),
    new_catch_log_suffix: str = "",
    incomplete_reel_log_fmt: str | None = None, hooks: FishingRuntimeHooks | None = None,
) -> CastReelResult:
    """Settle a completed reel (`new_catch` / `caught` / incomplete) with dialogue dismissal and OCR."""
    h = _resolve_hooks(hooks)
    if reel_outcome == "new_catch":
        catch_rarity, catch_badge_bgr = h.inspect_catch_toast_rarity(toast_frames)
        catch_info = h.finish_catch_dialogue(
            runtime, vision, detector.detect, dialogue_frame=dialogue_frame, toast_frames=toast_frames,
            harvest_counts=harvest_counts if record_harvest else None,
        )
        caught_name, caught_radiant = catch_info.name, catch_info.is_radiant
        name_tag = f"「{caught_name}」" if caught_name else ""
        radiant_tag = "【焕彩】" if caught_radiant else ""
        runtime.log(
            f"第 {cast_idx} 竿触发新图鉴/渔获气泡{name_tag}{radiant_tag}（红线控线 {red_pauses} 次）{new_catch_log_suffix}。",
            detail=True,
        )
        return CastReelResult(
            "caught",
            last_catch_info=(caught_name, catch_rarity, catch_badge_bgr),
            last_catch_radiant=caught_radiant,
            last_catch_new=True,
            stopped=bool(runtime.stopped),
        )

    if reel_outcome == "caught":
        catch_rarity, catch_badge_bgr = h.inspect_catch_toast_rarity(toast_frames)
        caught_name, caught_radiant = None, False
        if record_harvest:
            if not toast_frames:
                runtime.sleep(0.25)
            catch_info = record_catch_info(
                runtime, harvest_counts, toast_frames=toast_frames, live_fallback=not bool(toast_frames), hooks=h,
            )
            caught_name, caught_radiant = catch_info.name, catch_info.is_radiant
        name_tag = f"（{caught_name}）" if caught_name else ""
        radiant_tag = "【焕彩】" if caught_radiant else ""
        runtime.log(f"第 {cast_idx} 竿成功收竿{name_tag}{radiant_tag}（红线控线 {red_pauses} 次）。", detail=True)
        return CastReelResult(
            "caught",
            last_catch_info=(caught_name, catch_rarity, catch_badge_bgr),
            last_catch_radiant=caught_radiant,
            last_catch_new=False,
            stopped=bool(runtime.stopped),
        )

    if incomplete_reel_log_fmt is not None:
        runtime.log(incomplete_reel_log_fmt.format(cast_idx=cast_idx, reel_outcome=reel_outcome), detail=True)
    return CastReelResult("miss", stopped=bool(runtime.stopped))


def finish_cast_and_reel(
    runtime: Runtime, adapter: ForegroundInput, vision: FishingVision, detector: DialogueDetector,
    food_vision: FoodVision, *, policy: CastReelPolicy, bite_timeout: float, reel_timeout: float,
    record_harvest: bool, harvest_counts: Counter[str], cast_idx: int,
    detect_reticle: Callable[[np.ndarray], Any] | None = None, duration_expired_fn: Callable[[], bool] | None = None,
    network_guard: NetworkReconnectGuard | None = None,
    check_escape: Callable[[np.ndarray, float, float], bool] | None = None,
    reset_escape: Callable[[], None] | None = None, hooks: FishingRuntimeHooks | None = None,
) -> CastReelResult:
    """Confirm cast, wait for bite, reel in with red-line guard, and settle catch dialogue/OCR."""
    h = _resolve_hooks(hooks)
    confirm = confirm_cast_entered(runtime, vision)
    if confirm.status in ("stopped", "stamina"):
        return CastReelResult(confirm.status, frame=confirm.frame)
    if confirm.status == "unconfirmed":
        runtime.log(policy.unconfirmed_cast_log_fmt.format(cast_idx=cast_idx), detail=True)
        runtime.sleep(0.45)
        return CastReelResult("miss")

    bite_res = wait_for_bite(
        runtime, adapter, vision, detector, food_vision, initial_frame=confirm.frame,
        bite_timeout=bite_timeout, duration_expired_fn=duration_expired_fn, network_guard=network_guard,
        check_escape=check_escape, reset_escape=reset_escape, hooks=h,
    )
    if bite_res.status in ("stopped", "network_failed", "network_recovered", "stamina"):
        return CastReelResult(bite_res.status, frame=bite_res.frame if bite_res.status != "stopped" else None, network_error=bite_res.network_error)
    if bite_res.status == "cancelled":
        return CastReelResult("miss")
    if bite_res.status == "duration_reached":
        if not bite_res.cast_cancelled:
            h.retract_cast_and_wait(runtime, adapter, vision)
        return CastReelResult("duration_reached")
    if bite_res.status in ("escaped", "timeout"):
        escaped_retract = bite_res.status == "escaped"
        runtime.log(
            policy.escaped_retract_log_fmt.format(cast_idx=cast_idx)
            if escaped_retract else f"第 {cast_idx} 竿等待 {bite_timeout:.0f}s 未咬钩，收竿重寻。",
            detail=True,
        )
        outcome = "escaped" if escaped_retract else "miss"
        if h.retract_cast_and_wait(runtime, adapter, vision) and not runtime.stopped:
            idle_frame = runtime.capture()
            if h.is_idle_hud(vision, idle_frame):
                return CastReelResult(outcome, frame=idle_frame)
        return CastReelResult(outcome)

    early_dialogue = bite_res.status == "early_dialogue"
    bite_hit = bite_res.bite_hit
    reel_outcome = "new_catch" if early_dialogue else "timeout"
    red_pauses = 0
    dialogue_catch_frame = bite_res.frame if early_dialogue else None
    toast_catch_frames: Sequence[np.ndarray] = ()
    network_error = ""

    if bite_hit is not None:
        runtime.log(f"第 {cast_idx} 竿检测到咬钩图标（scale={bite_hit.scale:.2f}），自动收线。", detail=True)
        dismiss_overlay = make_overlay_dismisser(runtime, hooks=h)

        def _on_fatal(msg: str) -> None:
            nonlocal network_error
            network_error = msg

        reel_result = h.run_reel_loop(
            adapter, vision, capture_frame=runtime.capture, sleep_fn=runtime.sleep,
            is_stopped=lambda: runtime.stopped, now_fn=task_time.monotonic,
            detect_dialogue=detector.detect, detect_reticle=detect_reticle,
            reel_timeout=reel_timeout, allow_background=False, red_line_bounds=policy.red_line_bounds,
            dismiss_blocking_popup=dismiss_overlay,
            check_network_disconnect=make_reel_network_checker(
                runtime, adapter, vision, network_guard, on_fatal=_on_fatal, dismiss_overlay_fn=dismiss_overlay, hooks=h,
            ),
        )
        reel_outcome = reel_result.outcome
        red_pauses = reel_result.red_events
        if reel_result.dialogue_frame is not None:
            dialogue_catch_frame = reel_result.dialogue_frame
        toast_catch_frames = reel_result.catch_toast_frames

    if runtime.stopped or reel_outcome == "stopped":
        return CastReelResult("stopped")
    if reel_outcome in ("network_failed", "network_recovered"):
        return CastReelResult(reel_outcome, network_error=network_error)

    return settle_catch_outcome(
        runtime, vision, detector, reel_outcome=reel_outcome, cast_idx=cast_idx, red_pauses=red_pauses,
        record_harvest=record_harvest, harvest_counts=harvest_counts, dialogue_frame=dialogue_catch_frame,
        toast_frames=toast_catch_frames,
        incomplete_reel_log_fmt=policy.incomplete_reel_log_fmt, hooks=h,
    )


class BaseFishingAction(CustomAction):
    """Shared base class for fishing actions providing common HUD, OCR, stamina, and pitch helpers."""

    _FISHING_MODE_LABEL: str = "自动钓鱼"
    _PITCH_DEFAULT_STEPS: int = 12
    _PITCH_DEFAULT_DY: int = 240
    _PITCH_SETTLE_S: float = 0.12

    @classmethod
    def _runtime_hooks(cls) -> FishingRuntimeHooks:
        for base in cls.__mro__:
            if base is BaseFishingAction or not issubclass(base, BaseFishingAction):
                continue
            mod = sys.modules.get(base.__module__)
            if mod is None:
                continue
            ns = vars(mod)
            if any(name in ns for name in _HOOK_FIELD_NAMES):
                return FishingRuntimeHooks.from_namespace(ns)
        return DEFAULT_HOOKS

    def _ensure_stamina(self, runtime: Runtime, adapter: ForegroundInput, food_vision: FoodVision, frame: np.ndarray, *, auto_eat: bool, fishing_vision: FishingVision | None = None, dialogue_detector: DialogueDetector | None = None) -> tuple[bool, int, np.ndarray | None]:
        can_continue, eats_added, latest, released = ensure_stamina(
            runtime, adapter, food_vision, frame, auto_eat=auto_eat, mode_label=self._FISHING_MODE_LABEL,
            fishing_vision=fishing_vision, dialogue_detector=dialogue_detector, hooks=self._runtime_hooks(),
        )
        self._last_ensure_stamina_released = released
        return (can_continue, eats_added, latest)

    def _pitch_to_top_down(self, runtime: Runtime, adapter: ForegroundInput, *, steps: int | None = None, dy_step: int | None = None) -> None:
        pitch_to_top_down(
            runtime, adapter,
            steps=self._PITCH_DEFAULT_STEPS if steps is None else steps,
            dy_step=self._PITCH_DEFAULT_DY if dy_step is None else dy_step,
            settle_s=self._PITCH_SETTLE_S, hooks=self._runtime_hooks(),
        )
