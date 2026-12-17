"""Save the fish showcase at its original capture size when available."""
from datetime import datetime
import re
from time import monotonic

import cv2

from maapetit.agent.diagnostics import save_image
from maapetit.agent.game_view import GameFrameSizeError
from maapetit.paths import app_root


SCREENSHOT_DIR = app_root() / "config" / "gold-fish-screenshots"


SHOWCASE_TEXT_TIMEOUT = 4.0
SHOWCASE_POLL_INTERVAL = 0.1


def showcase_deadline():
    return monotonic() + SHOWCASE_TEXT_TIMEOUT


def _wait_for_showcase_frame(runtime, frame, detect_dialogue, capture_frame, pause, deadline):
    while not runtime.stopped:
        hit = detect_dialogue(frame, include_waiting=True)
        if hit is None:
            return None
        if hit.kind == "teardrop":
            return frame
        if hit.kind not in ("typing", "waiting"):
            return None

        remaining = deadline - monotonic()
        if remaining <= 0:
            runtime.log("已等到展示截图时限，保存当前展示帧", detail=True)
            return frame
        if pause(min(SHOWCASE_POLL_INTERVAL, remaining)) is False:
            return None
        try:
            frame = capture_frame() if capture_frame is not None else runtime.capture(stop_on_bad_frame=False)
        except GameFrameSizeError:
            return None
    return None


def _capture_original_frame(controller, showcase_frame):
    width, height = controller.resolution
    if showcase_frame.shape[:2] == (height, width):
        return showcase_frame
    if not controller.set_screenshot_use_raw_size(True):
        return None

    try:
        job = controller.post_screencap().wait()
        frame = controller.cached_image if job.succeeded else None
    except (OSError, RuntimeError):
        return None
    finally:
        if not controller.set_screenshot_use_raw_size(False):
            raise RuntimeError("渔获截图后无法恢复识别用的截图缩放")

    if frame is None or not frame.size or frame.shape[:2] != (height, width):
        return None
    return frame


def save_fish_showcase(
    runtime, frame, detect_dialogue, fish_name=None, *, capture_frame=None, pause=None, deadline=None,
):
    if frame is None or not frame.size:
        return None
    showcase_frame = _wait_for_showcase_frame(
        runtime, frame, detect_dialogue, capture_frame, pause or runtime.sleep,
        showcase_deadline() if deadline is None else deadline,
    )
    if showcase_frame is None:
        return None

    original_frame = _capture_original_frame(runtime.controller, showcase_frame)
    if original_frame is None:
        runtime.log("未能获取原尺寸截图，保存已确认的展示帧", detail=True)
    else:
        showcase_frame = original_frame

    try:
        label = re.sub(r'[^0-9A-Za-z_\u3400-\u9fff-]+', "-", fish_name or "").strip("-")
        label = label[:28] or "渔获展示"
        timestamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        path = save_image(SCREENSHOT_DIR / f"{timestamp}-{label}.png", showcase_frame, full_frame=True)
    except (OSError, ValueError, cv2.error) as error:
        if runtime.stopped:
            return None
        runtime.log(f"渔获展示截图保存失败（{error}）", detail=True)
        return None

    height, width = showcase_frame.shape[:2]
    runtime.log(f"已保存渔获展示截图 {path.name}（{width}×{height}）", detail=True)
    return path
