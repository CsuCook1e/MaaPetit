"""Shared ultra-fast (<0.2ms, zero-OCR) hunger & quick-eat food detector for 《星布谷地》.

Kept in a registration-free module so both stationary fishing (`action/fishing.py`)
and resident exploration assist (`daily/exploration.py`) can share it without
re-importing `@agent_action`.

Calibrated from 1280x720 《星布谷地》 screenshots:
- Bottom-right `[Z]` food button:
  - `[Z]` keycap pill at `FOOD_Z_ROI = (1072, 588, 42, 34)`
  - Hunger value `"0"` (bright orange, single hollow digit) at `HUNGER_ZERO_ROI = (1006, 560, 38, 32)`
  - Center icon at `FOOD_SLOT_ROI = (1066, 554, 52, 46)`:
    - Unconfigured slot shows the white crossed spoon-and-fork placeholder (`food_empty.png`)
      -> `food_configured = False`, pressing `Z` does nothing so we must NOT press it.
    - Configured slot shows the equipped dish icon + count -> `food_configured = True`,
      pressing `Z` eats one item and restores hunger.
"""
from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
import math
from pathlib import Path

import cv2
import numpy as np

from daily.runtime import RESOURCE
from task_control import task_time


VK_Z = ord("Z")
VK_ESCAPE = 27

FOOD_Z_ROI = (1072, 588, 42, 34)
HUNGER_ZERO_ROI = (1006, 560, 38, 32)
FOOD_SLOT_ROI = (1066, 554, 52, 46)
# Calibrated from real 1280x720 《星布谷地》 low-stamina tool toast screenshot
# ("没有力气时无法使用工具，试试摇树或烹饪，获得并食用食物。" pill at (410, 162, 462, 46),
# leading "没有力气" glyphs at (432, 173, 66, 24)).
# The toast can shift vertically when the game uses the full 16:10 viewport.
# Keep both crops on the same rows so text must line up with the center of the pill.
LOW_STAMINA_TOAST_ROI = (380, 136, 520, 108)
LOW_STAMINA_STRIP_ROI = (585, LOW_STAMINA_TOAST_ROI[1], 110, LOW_STAMINA_TOAST_ROI[3])
# Calibrated from real 1280x720 《星布谷地》 overeat prompt screenshot:
# - Cream dialogue bubble: "现在似乎还不是很饿，需要吃饭吗？" at (537, 574, 194, 58)
# - Right-side choice capsules: "继续食用" (862, 354, 125, 46) & "取消" (862, 410, 88, 47)
OVEREAT_BUBBLE_ROI = (360, 535, 560, 145)
OVEREAT_CHOICE_ROI = (820, 260, 420, 250)
OVEREAT_CANCEL_KEYWORDS = ("取消",)
OVEREAT_CONTINUE_KEYWORDS = ("继续食用", "确定食用", "确认食用")
OVEREAT_CONFIRM_KEYWORDS = (
    "还不是很饿",
    "不是很饿",
    "似乎还是很饱",
    "还是很饱",
    "即便再吃",
    "需要吃饭吗",
    "无法恢复",
    "无法完全恢复",
    "不会恢复",
    "溢出",
    "继续食用",
    "确定食用",
    "是否食用",
    "确认食用",
    "饱食度已满",
    "体力已满",
    "力气已满",
)

EAT_SETTLE_TIMEOUT_S = 4.2
OVEREAT_TOAST_COOLDOWN_S = 1.2
EAT_POLL_INTERVAL_S = 0.45

Z_KEY_CC_THRESHOLD = 0.80
Z_KEY_SQ_THRESHOLD = 0.78
ZERO_MASK_CC_THRESHOLD = 0.76
EMPTY_SLOT_GRAY_CC_THRESHOLD = 0.78
LOW_STAMINA_TOAST_CC_THRESHOLD = 0.78


def is_overeat_confirm_texts(texts: Iterable[str]) -> bool:
    """Return True if OCR lines indicate the game's full-stamina / overeat confirmation prompt."""
    joined = "".join(t.strip() for t in texts if isinstance(t, str) and t.strip())
    if not joined:
        return False
    return any(kw in joined for kw in OVEREAT_CONFIRM_KEYWORDS)


def _detect_overeat_confirm(runtime, image: np.ndarray) -> tuple[bool, object | None]:
    """Check whether an overeat confirmation prompt is visible and return `(confirmed, cancel_hit)`."""
    choice_hits = runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=image)
    choice_texts = [getattr(h, "text", "") for h in choice_hits]
    has_continue_choice = any(
        any(kw in t for kw in OVEREAT_CONTINUE_KEYWORDS) for t in choice_texts
    )
    cancel_hit = next(
        (
            h
            for h in choice_hits
            if any(kw in getattr(h, "text", "") for kw in OVEREAT_CANCEL_KEYWORDS)
            and getattr(h, "box", None)
        ),
        None,
    )

    confirmed = has_continue_choice
    if not confirmed:
        bubble_hits = runtime.ocr(roi=OVEREAT_BUBBLE_ROI, frame=image)
        bubble_texts = [getattr(h, "text", "") for h in bubble_hits]
        confirmed = is_overeat_confirm_texts((*choice_texts, *bubble_texts))
        if confirmed and cancel_hit is None:
            cancel_hit = next(
                (
                    h
                    for h in bubble_hits
                    if any(kw in getattr(h, "text", "") for kw in OVEREAT_CANCEL_KEYWORDS)
                    and getattr(h, "box", None)
                ),
                None,
            )
    return (confirmed, cancel_hit)


def dismiss_overeat_confirm(runtime, frame: np.ndarray | None = None) -> bool:
    """Detect and cancel the "现在似乎还不是很饿 / 似乎还是很饱" choice dialog without eating.

    In 《星布谷地》 this prompt renders as a standard bottom cream dialogue bubble paired with
    two right-side charcoal choice capsules (`继续食用` and `取消`). Clicking `取消` dismisses
    it cleanly without consuming food.
    """
    image = runtime.capture() if frame is None else frame
    if image is None:
        return False

    confirmed, cancel_hit = _detect_overeat_confirm(runtime, image)
    if not confirmed:
        return False

    # The dialogue bubble can finish fading in ~0.4s before the right-side choice capsules appear.
    # Wait briefly once for the `取消` capsule so we click it cleanly instead of relying on Esc.
    if cancel_hit is None and not getattr(runtime, "stopped", False):
        sleep_fn = getattr(runtime, "sleep", None)
        capture_fn = getattr(runtime, "capture", None)
        if callable(sleep_fn) and callable(capture_fn):
            sleep_fn(0.4)
            if not getattr(runtime, "stopped", False):
                refreshed = capture_fn()
                if refreshed is not None:
                    retry_hits = runtime.ocr(roi=OVEREAT_CHOICE_ROI, frame=refreshed)
                    cancel_hit = next(
                        (
                            h
                            for h in retry_hits
                            if any(kw in getattr(h, "text", "") for kw in OVEREAT_CANCEL_KEYWORDS)
                            and getattr(h, "box", None)
                        ),
                        None,
                    )

    if cancel_hit is not None:
        if runtime.click_box(cancel_hit.box, post_delay=0.35) is False:
            return False
        runtime.log("检测到「还不是很饿」的进食确认框，已自动取消并继续。", detail=True)
        return True
    if runtime.press_key(VK_ESCAPE, post_delay=0.35) is False:
        return False
    runtime.log("检测到「还不是很饿」的进食确认框，已按 Esc 取消并继续。", detail=True)
    return True


def perform_safe_eat(
    runtime,
    food_vision: FoodVision,
    ref_frame: np.ndarray | None,
    *,
    max_attempts: int = 2,
    settle_timeout_s: float = EAT_SETTLE_TIMEOUT_S,
    poll_interval_s: float = EAT_POLL_INTERVAL_S,
    stamina_toast_active_fn: Callable[[np.ndarray], bool] | None = None,
    idle_hud_ready_fn: Callable[[np.ndarray], bool] | None = None,
    pre_eat_ready_fn: Callable[[np.ndarray], bool] | None = None,
    pre_eat_timeout_s: float = 2.6,
    pre_eat_settle_s: float = 0.0,
) -> tuple[bool, int, np.ndarray | None]:
    """Press `[Z]` patiently to recover from 0 hunger while preventing double-Z overeat popups.

    Waits for the eating animation (~2-4s) to finish and update the hunger HUD instead of rapidly
    re-pressing `Z`, and cancels any overeat confirmation dialog if one appears.
    When `idle_hud_ready_fn` (e.g. bottom-right `Tab`/rod idle HUD) is provided:
    - Eating does not exit early mid-animation while the tool HUD is still hidden.
    - Full-stamina states where the `[Z]` widget auto-hides still count as recovered once the
      idle tool HUD returns and hunger is no longer `0`.
    When triggered from an OCR low-stamina toast (even if template `low_stamina_toast` missed),
    pass `stamina_toast_active_fn` so recovery requires the toast to actually disappear.

    Returns `(recovered_ok, eats_added, latest_frame)`.
    """
    latest = ref_frame
    ref_st = food_vision.inspect(ref_frame) if ref_frame is not None else None
    started_from_toast = bool(
        stamina_toast_active_fn is not None
        or (
            ref_st is not None
            and getattr(ref_st, "low_stamina_toast", False)
            and not ref_st.hunger_zero
        )
    )

    def _is_gameplay_hud_visible(img, *, z_hud_visible: bool | None = None) -> bool:
        if img is None:
            return False
        if idle_hud_ready_fn is not None:
            return bool(idle_hud_ready_fn(img))
        return food_vision.is_hud_visible(img) if z_hud_visible is None else z_hud_visible

    def _is_recovered(img, st: FoodStatus, *, hud_visible: bool | None = None) -> bool:
        hud_ok = _is_gameplay_hud_visible(img) if hud_visible is None else hud_visible
        if not hud_ok or st.hunger_zero:
            return False
        if started_from_toast and getattr(st, "low_stamina_toast", False):
            return False
        if stamina_toast_active_fn is not None and bool(stamina_toast_active_fn(img)):
            return False
        return True

    def _after_overeat_dismiss() -> tuple[bool, int, np.ndarray | None] | None:
        """Verify state after cancelling an overeat prompt without re-pressing `Z` on full stamina."""
        nonlocal latest
        latest = runtime.capture()
        if latest is None:
            return (False, 0, None)
        hud_ok = _is_gameplay_hud_visible(latest)
        st_after = food_vision.inspect(latest)
        if _is_recovered(latest, st_after, hud_visible=hud_ok):
            return (True, 0, latest)
        if st_after.hunger_zero:
            return None

        # Wait briefly for dialog close animation / stale low-stamina toast fade-out.
        fade_step_s = max(0.15, min(0.4, float(poll_interval_s)))
        max_polls = max(1, int(round(OVEREAT_TOAST_COOLDOWN_S / fade_step_s)))
        fade_deadline = task_time.monotonic() + OVEREAT_TOAST_COOLDOWN_S
        polled_st = st_after
        for _ in range(max_polls):
            if runtime.stopped:
                return (False, 0, latest)
            rem = fade_deadline - task_time.monotonic()
            if rem <= 0:
                break
            runtime.sleep(min(fade_step_s, rem))
            if runtime.stopped:
                return (False, 0, latest)
            polled = runtime.capture()
            if polled is None:
                return (False, 0, None)
            latest = polled
            polled_hud = _is_gameplay_hud_visible(latest)
            polled_st = food_vision.inspect(latest)
            if _is_recovered(latest, polled_st, hud_visible=polled_hud):
                return (True, 0, latest)
            if polled_st.hunger_zero:
                return None

        if started_from_toast:
            return (False, 0, latest)
        # When full stamina auto-hides the `[Z]` widget and no `idle_hud_ready_fn` is available,
        # confirm the overeat prompt actually closed; the game itself already proved hunger > 0.
        if idle_hud_ready_fn is None and not _detect_overeat_confirm(runtime, latest)[0]:
            return (True, 0, latest)
        return (False, 0, latest)

    # Step 0: If an overeat confirmation dialog is already blocking the screen, cancel it first.
    if latest is not None and not food_vision.is_hud_visible(latest) and not _is_gameplay_hud_visible(latest):
        if dismiss_overeat_confirm(runtime, latest):
            settled = _after_overeat_dismiss()
            if settled is not None:
                return settled

    def _wait_pre_eat_ready(attempt_idx: int) -> tuple[bool, int, np.ndarray | None] | None:
        """按 Z 前等待主界面恢复空闲（未在使用工具且无弹窗/地图/对话遮挡），避免吞 Z。

        返回 `None` 表示已就绪可按 Z；返回三元组表示提前结束（已恢复/食物耗尽/停止/超时跳过）。
        仅当调用方显式传入 `pre_eat_ready_fn` 时启用，保持既有 `idle_hud_ready_fn` 行为零变更。
        """
        nonlocal latest
        assert pre_eat_ready_fn is not None
        if latest is None:
            latest = runtime.capture()
            if latest is None:
                return (False, 0, None)
        step_s = max(0.10, min(0.20, float(poll_interval_s)))
        pre_deadline = task_time.monotonic() + max(0.0, float(pre_eat_timeout_s))
        while not runtime.stopped:
            if bool(pre_eat_ready_fn(latest)):
                st_pre = food_vision.inspect(latest)
                if st_pre.hud_visible and not st_pre.food_configured:
                    return (False, 0, latest)
                # 首次尝试允许短暂稳定等待并复抓确认，防止刚松开移动键或界面恰好弹出时误按 Z。
                if attempt_idx == 1 and float(pre_eat_settle_s) > 0.0:
                    runtime.sleep(float(pre_eat_settle_s))
                    if runtime.stopped:
                        return (False, 0, latest)
                    rechk = runtime.capture()
                    if rechk is None:
                        return (False, 0, None)
                    latest = rechk
                    if bool(pre_eat_ready_fn(latest)):
                        st_re = food_vision.inspect(latest)
                        if st_re.hud_visible and not st_re.food_configured:
                            return (False, 0, latest)
                        return None
                else:
                    return None
            else:
                if (
                    not food_vision.is_hud_visible(latest)
                    and not _is_gameplay_hud_visible(latest)
                    and dismiss_overeat_confirm(runtime, latest)
                ):
                    settled_pre = _after_overeat_dismiss()
                    if settled_pre is not None:
                        return settled_pre
                    if latest is None:
                        return (False, 0, None)
                    continue
            rem = pre_deadline - task_time.monotonic()
            if rem <= 0.0:
                break
            runtime.sleep(min(step_s, rem))
            if runtime.stopped:
                return (False, 0, latest)
            nxt = runtime.capture()
            if nxt is None:
                return (False, 0, None)
            latest = nxt
        if not runtime.stopped:
            log_fn = getattr(runtime, "log", None)
            if callable(log_fn):
                log_fn("进食前等待空闲主界面超时（仍在使用工具或存在界面遮挡），本次跳过按 Z。", detail=True)
        return (False, 0, latest)

    for _attempt in range(1, max(1, int(max_attempts)) + 1):
        if runtime.stopped:
            return (False, 0, latest)
        if pre_eat_ready_fn is not None:
            early = _wait_pre_eat_ready(_attempt)
            if early is not None:
                return early
        press_at = task_time.monotonic()
        runtime.press_key(VK_Z, post_delay=0.0)
        deadline = task_time.monotonic() + max(0.5, float(settle_timeout_s))
        saw_modal = False
        saw_eat_anim = False
        toast_wait_polls = 0
        max_toast_wait_polls = max(1, math.ceil(0.9 / max(0.15, float(poll_interval_s))))
        while not runtime.stopped:
            remaining = deadline - task_time.monotonic()
            sleep_s = min(max(0.15, float(poll_interval_s)), max(0.0, remaining))
            if sleep_s > 0:
                runtime.sleep(sleep_s)
            if runtime.stopped:
                return (False, 0, latest)
            latest = runtime.capture()
            z_hud_up = food_vision.is_hud_visible(latest)
            hud_up = _is_gameplay_hud_visible(latest, z_hud_visible=z_hud_up)
            st = food_vision.inspect(latest)
            if (
                (not hud_up)
                or (not z_hud_up)
                or (ref_st is not None and bool(ref_st.hunger_zero) != bool(st.hunger_zero))
            ):
                saw_eat_anim = True
            if _is_recovered(latest, st, hud_visible=hud_up):
                # 由力气不足 toast 触发且启用进食前守卫时，若按 Z 后 <0.9s toast 就自然消失且从未见到
                # HUD 隐藏/饥饿值变化，继续短暂观察避免把工具残余提示淡出误判为吃成功。
                now_poll = task_time.monotonic()
                if (
                    started_from_toast
                    and pre_eat_ready_fn is not None
                    and (not saw_eat_anim)
                    and toast_wait_polls < max_toast_wait_polls
                    and (now_poll - press_at) < 0.9
                    and now_poll < deadline
                ):
                    toast_wait_polls += 1
                    continue
                return (True, 1, latest)
            # If pressing Z opened an overeat confirmation modal (occluding the bottom-right HUD),
            # cancel it immediately and wait for the dialog/toast to settle without double-pressing Z.
            if not z_hud_up and not hud_up:
                if dismiss_overeat_confirm(runtime, latest):
                    saw_modal = True
                    settled = _after_overeat_dismiss()
                    if settled is not None:
                        return settled
                    break
            if task_time.monotonic() >= deadline:
                break
        if saw_modal:
            continue
        # Final check before retrying Z: make sure no confirmation dialog is sitting on screen.
        if latest is not None and dismiss_overeat_confirm(runtime, latest):
            settled = _after_overeat_dismiss()
            if settled is not None:
                return settled
        # Re-check slot before sending a second Z in case food just ran out.
        if latest is not None:
            st_retry = food_vision.inspect(latest)
            if st_retry.hud_visible and not st_retry.food_configured:
                return (False, 0, latest)
    return (False, 0, latest)


@dataclass(frozen=True)
class FoodStatus:
    hud_visible: bool
    hunger_zero: bool
    food_configured: bool
    zero_score: float = 0.0
    empty_score: float = 0.0
    low_stamina_toast: bool = False
    toast_score: float = 0.0

    @property
    def should_eat(self) -> bool:
        return (
            self.hud_visible
            and (self.hunger_zero or self.low_stamina_toast)
            and self.food_configured
        )


class FoodVision:
    """Fast (<0.2ms, zero-OCR) dual-track detector for auto-eating (`Z`).

    Triggers when the bottom-right `[Z]` quick-eat food slot is visible and configured AND either:
    1. Hunger displays bright orange `0` (`hunger_zero`), OR
    2. The top-center dark toast `"没有力气..."` appears when remaining stamina is non-zero
       but insufficient for a tool action like multi-tile watering (`low_stamina_toast`).
    """

    def __init__(self, image_root: Path = RESOURCE / "image" / "exploration"):
        self._image_root = image_root
        self._z_tpl = self._load_bgr("food_z_key.png")
        self._empty_gray = self._load_gray("food_empty.png")
        self._zero_mask = self._load_gray("food_zero_mask.png")
        self._no_stamina_gray = self._load_gray("food_no_stamina.png")

    def _load_bgr(self, filename: str) -> np.ndarray | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_COLOR)
        return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 3 else None

    def _load_gray(self, filename: str) -> np.ndarray | None:
        path = self._image_root / filename
        if not path.is_file():
            return None
        raw = cv2.imdecode(np.fromfile(str(path), dtype=np.uint8), cv2.IMREAD_GRAYSCALE)
        return np.ascontiguousarray(raw) if raw is not None and raw.ndim == 2 else None

    @property
    def ready(self) -> bool:
        return self._z_tpl is not None and self._empty_gray is not None and self._zero_mask is not None

    @property
    def toast_ready(self) -> bool:
        return self._no_stamina_gray is not None

    def _match_low_stamina_toast(self, frame: np.ndarray) -> float:
        """Match the stamina text and confirm the charcoal pill at the same height."""
        reference = self._no_stamina_gray
        if reference is None:
            return 0.0

        sx, sy, sw, sh = LOW_STAMINA_STRIP_ROI
        strip = frame[sy:sy + sh, sx:sx + sw]
        b = strip[:, :, 0].astype(np.int16)
        g = strip[:, :, 1].astype(np.int16)
        r = strip[:, :, 2].astype(np.int16)
        dark = (b < 118) & (g < 118) & (r < 122) & (np.abs(r - b) < 35)
        if float(dark.mean()) < 0.16:
            return 0.0

        rx, ry, rw, rh = LOW_STAMINA_TOAST_ROI
        crop_gray = cv2.cvtColor(frame[ry:ry + rh, rx:rx + rw], cv2.COLOR_BGR2GRAY)
        height, width = reference.shape
        compact = cv2.resize(reference, (width, round(height * 0.90)), interpolation=cv2.INTER_LINEAR)
        best = 0.0
        for template in (reference, compact):
            th, tw = template.shape
            result = cv2.matchTemplate(crop_gray, template, cv2.TM_CCOEFF_NORMED)
            valid = np.where(np.isfinite(result) & (result <= 1.01), result, 0.0)
            _, score, _, (lx, ly) = cv2.minMaxLoc(valid)
            if score < LOW_STAMINA_TOAST_CC_THRESHOLD:
                best = max(best, score)
                continue
            if float(dark[ly:ly + th].mean()) < 0.45:
                continue
            patch = crop_gray[ly:ly + th, lx:lx + tw]
            margin = np.concatenate([patch[:3, :].ravel(), patch[-3:, :].ravel()])
            if float(np.median(margin)) > 115.0:
                continue
            if float(np.percentile(patch, 96) - np.percentile(patch, 15)) < 65.0:
                continue
            best = max(best, score)
        return best

    def _match_hunger_zero(self, frame: np.ndarray) -> float:
        """Return correlation score (>= ZERO_MASK_CC_THRESHOLD) if hunger displays orange `0`, else 0.0."""
        if self._zero_mask is None:
            return 0.0
        rx, ry, rw, rh = HUNGER_ZERO_ROI
        roi = frame[ry : ry + rh, rx : rx + rw]
        hsv = cv2.cvtColor(roi, cv2.COLOR_BGR2HSV)
        orange = (
            (hsv[:, :, 0] >= 4)
            & (hsv[:, :, 0] <= 22)
            & (hsv[:, :, 1] >= 135)
            & (hsv[:, :, 2] >= 135)
        )
        px_count = int(np.count_nonzero(orange))
        # Single orange "0" at 1280x720 has ~85 pixels; fast-reject everything else in <0.03ms.
        if px_count < 45 or px_count > 135:
            return 0.0
        ys, xs = np.nonzero(orange)
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        bw, bh = x1 - x0 + 1, y1 - y0 + 1
        # Reject multi-digit numbers (e.g. "10" / "20" have width >= 18px) or random blobs.
        if not (7 <= bw <= 16 and 11 <= bh <= 21):
            return 0.0
        # Confirm hollow center of "0".
        cx0 = x0 + max(1, bw // 3)
        cx1 = x1 - max(1, bw // 3) + 1
        cy0 = y0 + max(2, bh // 3)
        cy1 = y1 - max(2, bh // 3) + 1
        if cx1 > cx0 and cy1 > cy0 and float(np.mean(orange[cy0:cy1, cx0:cx1])) > 0.35:
            return 0.0
        mask_u8 = orange.astype(np.uint8) * 255
        if mask_u8.shape[0] < self._zero_mask.shape[0] or mask_u8.shape[1] < self._zero_mask.shape[1]:
            return 0.0
        res = cv2.matchTemplate(mask_u8, self._zero_mask, cv2.TM_CCOEFF_NORMED)
        res = np.where(np.isfinite(res) & (res <= 1.01), res, 0.0)
        return float(cv2.minMaxLoc(res)[1])

    def is_hud_visible(self, frame: np.ndarray | None) -> bool:
        """Return True if the bottom-right `[Z]` quick-eat keycap HUD is visible."""
        if frame is None or frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280:
            return False
        return self._has_z_keycap(frame)

    def _has_z_keycap(self, frame: np.ndarray) -> bool:
        if self._z_tpl is None:
            return False
        rx, ry, rw, rh = FOOD_Z_ROI
        crop = frame[ry : ry + rh, rx : rx + rw]
        th, tw = self._z_tpl.shape[:2]
        if crop.shape[0] < th or crop.shape[1] < tw:
            return False
        cc_map = cv2.matchTemplate(crop, self._z_tpl, cv2.TM_CCOEFF_NORMED)
        _, cc_val, _, cc_loc = cv2.minMaxLoc(cc_map)
        if float(cc_val) < Z_KEY_CC_THRESHOLD:
            return False
        lx, ly = int(cc_loc[0]), int(cc_loc[1])
        patch = crop[ly : ly + th, lx : lx + tw]
        sq_score = 1.0 - float(cv2.matchTemplate(patch, self._z_tpl, cv2.TM_SQDIFF_NORMED)[0, 0])
        return sq_score >= Z_KEY_SQ_THRESHOLD

    def _empty_slot_score(self, frame: np.ndarray) -> float:
        """Grayscale NCC against the crossed spoon-and-fork placeholder (invariant to translucent bg tint)."""
        if self._empty_gray is None:
            return 0.0
        rx, ry, rw, rh = FOOD_SLOT_ROI
        crop_gray = cv2.cvtColor(frame[ry : ry + rh, rx : rx + rw], cv2.COLOR_BGR2GRAY)
        th, tw = self._empty_gray.shape[:2]
        if crop_gray.shape[0] < th or crop_gray.shape[1] < tw:
            return 0.0
        res = cv2.matchTemplate(crop_gray, self._empty_gray, cv2.TM_CCOEFF_NORMED)
        res = np.where(np.isfinite(res) & (res <= 1.01), res, 0.0)
        return float(cv2.minMaxLoc(res)[1])

    def inspect(self, frame: np.ndarray | None) -> FoodStatus:
        """Inspect whether hunger is 0 or a low-stamina toast is shown and `[Z]` has food equipped."""
        if frame is None or frame.ndim != 3 or frame.shape[0] < 720 or frame.shape[1] < 1280 or not self.ready:
            return FoodStatus(False, False, False)

        # Stage 1 (dual-track):
        # - Track 1 (<0.03ms): bright orange "0" hunger gauge.
        # - Track 2 (<0.05ms reject): top-center "没有力气..." toast for non-zero low stamina
        #   (e.g. watering multiple tiles with 3 stamina left).
        zero_score = self._match_hunger_zero(frame)
        hunger_zero = zero_score >= ZERO_MASK_CC_THRESHOLD
        toast_score = 0.0
        low_stamina_toast = False
        if not hunger_zero:
            toast_score = self._match_low_stamina_toast(frame)
            low_stamina_toast = toast_score >= LOW_STAMINA_TOAST_CC_THRESHOLD
        if not hunger_zero and not low_stamina_toast:
            return FoodStatus(False, False, False, zero_score=zero_score, toast_score=toast_score)

        # Stage 2: confirm opaque `[Z]` keycap is visible right next to the hunger gauge.
        if not self._has_z_keycap(frame):
            return FoodStatus(
                False,
                hunger_zero,
                False,
                zero_score=zero_score,
                low_stamina_toast=low_stamina_toast,
                toast_score=toast_score,
            )

        # Stage 3: distinguish configured food icon vs unconfigured crossed spoon-and-fork placeholder.
        empty_score = self._empty_slot_score(frame)
        configured = empty_score < EMPTY_SLOT_GRAY_CC_THRESHOLD
        return FoodStatus(
            hud_visible=True,
            hunger_zero=hunger_zero,
            food_configured=configured,
            zero_score=zero_score,
            empty_score=empty_score,
            low_stamina_toast=low_stamina_toast,
            toast_score=toast_score,
        )
