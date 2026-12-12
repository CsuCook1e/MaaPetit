"""Shared capture geometry for game recognition and input coordinates."""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Protocol

import cv2
import numpy as np

from maapetit.agent.img_types import Frame
from maapetit.agent.client_config import node_action_params
from maapetit.agent.navigation.models import NavigationError


DISPLAY_PROFILE_NODE = "MaaPetit_DisplayProfile"
REFERENCE_SIZE = (1280, 720)


class DisplayProfile(StrEnum):
    WINDOWED = "Windowed16x9"
    FULLSCREEN = "Fullscreen16x10"


class GameFrameSizeError(NavigationError):
    pass


class _NodeDataContext(Protocol):
    def get_node_data(self, name: str) -> Any: ...


def display_profile(context: _NodeDataContext) -> DisplayProfile:
    value = node_action_params(context, DISPLAY_PROFILE_NODE).get("profile")
    return DisplayProfile.FULLSCREEN if value == DisplayProfile.FULLSCREEN else DisplayProfile.WINDOWED


@dataclass(frozen=True)
class GameViewport:
    frame_size: tuple[int, int]
    top: int
    height: int

    @property
    def vertical_scale(self) -> float:
        ref_width, ref_height = REFERENCE_SIZE
        return ref_height * self.frame_size[0] / (ref_width * self.height)

    def normalize(self, frame: Frame) -> Frame:
        if self == REFERENCE_VIEWPORT:
            return frame
        content = frame[self.top:self.top + self.height]
        shrink = self.frame_size[0] >= REFERENCE_SIZE[0] and self.height >= REFERENCE_SIZE[1]
        return cv2.resize(content, REFERENCE_SIZE, interpolation=cv2.INTER_AREA if shrink else cv2.INTER_LINEAR)

    def to_capture(self, x: int, y: int) -> tuple[int, int]:
        ref_width, ref_height = REFERENCE_SIZE
        width = self.frame_size[0]
        x = min(ref_width - 1, max(0, int(x)))
        y = min(ref_height - 1, max(0, int(y)))
        return (min(width - 1, round(x * width / ref_width)),
                self.top + min(self.height - 1, round(y * self.height / ref_height)))


REFERENCE_VIEWPORT = GameViewport(REFERENCE_SIZE, 0, REFERENCE_SIZE[1])


def scale_bottom_anchored_roi(
    roi: tuple[int, int, int, int],
    vertical_scale: float,
    *,
    pad_y: int = 0,
) -> tuple[int, int, int, int]:
    """Map a bottom-anchored 1280x720 UI ROI under a non-unit normalized vertical scale."""
    return scale_vertical_roi(roi, vertical_scale, anchor_y=REFERENCE_SIZE[1], pad_y=pad_y)


def scale_vertical_roi(
    roi: tuple[int, int, int, int],
    vertical_scale: float,
    *,
    anchor_y: int,
    pad_y: int = 0,
) -> tuple[int, int, int, int]:
    """Map a 1280x720 UI ROI relative to its vertical anchor in the normalized frame."""
    scale = float(vertical_scale)
    if abs(scale - 1.0) < 1e-6:
        return roi
    scale = max(0.5, min(1.5, scale))
    ref_h = REFERENCE_SIZE[1]
    x, y, w, h = roi
    pad = max(0, int(pad_y))
    y0 = max(0, min(ref_h - 1, round(anchor_y + (y - anchor_y) * scale) - pad))
    y1 = max(y0 + 1, min(ref_h, round(anchor_y + (y + h - anchor_y) * scale) + pad))
    return (x, y0, w, y1 - y0)


def _dark_bar(band: Frame) -> bool:
    height, width = band.shape[:2]
    sample = band[::max(1, height // 8), ::max(1, width // 48), :3]
    bright = np.any(sample > 16, axis=2)
    if np.count_nonzero(bright) <= bright.size // 100:
        return True
    # 兼容落在黑边局部的 FPS/显卡驱动叠层（如 DXVK/Mesa/MangoHUD）：
    # 绝大多数采样列整列全黑（>= 70%）且存在连续纯黑段（>= 1/3 宽）时，仍视为黑边。
    dark_cols = ~np.any(bright, axis=0)
    total_cols = int(dark_cols.size)
    if total_cols == 0 or int(np.count_nonzero(dark_cols)) * 10 < total_cols * 7:
        return False
    padded = np.concatenate(([False], dark_cols, [False]))
    changes = np.flatnonzero(padded[1:] != padded[:-1])
    max_dark_run = int((changes[1::2] - changes[::2]).max()) if changes.size else 0
    return max_dark_run * 3 >= total_cols


def parse_game_frame(
    frame: Frame | None, profile: DisplayProfile = DisplayProfile.WINDOWED,
) -> tuple[GameViewport, Frame]:
    if frame is None or frame.size == 0:
        raise NavigationError("未获取到游戏画面。")
    if frame.ndim != 3 or frame.shape[2] < 3:
        raise NavigationError("游戏截图的颜色格式无效。")
    height, width = frame.shape[:2]
    size = (width, height)
    if size == REFERENCE_SIZE:
        return (REFERENCE_VIEWPORT, frame)
    is_fullscreen_ratio = width * 10 == height * 16
    if profile == DisplayProfile.FULLSCREEN and is_fullscreen_ratio:
        inner_height = round(width * 9 / 16)
        top = (height - inner_height) // 2
        bottom = top + inner_height
        if top >= 2 and bottom + 1 < height and _dark_bar(frame[:top - 1]) and _dark_bar(frame[bottom + 1:]):
            return (GameViewport(size, top, inner_height), frame)
        return (GameViewport(size, 0, height), frame)
    if is_fullscreen_ratio:
        hint = "请在 MaaPetit 的设置 → 任务设置 → 运行行为 → 游戏画面配置中选择「16:10 全屏」。"
    elif profile == DisplayProfile.FULLSCREEN:
        hint = "请将游戏分辨率设为 16:10（例如 2560×1600）并选择全屏。"
    else:
        hint = "请将游戏设为 16:9 窗口模式（推荐 1920×1080 或 1280×720）。"
    raise GameFrameSizeError(f"当前游戏截图为 {width}×{height}，与所选画面配置不符。{hint}")


def require_game_frame(
    frame: Frame | None, profile: DisplayProfile = DisplayProfile.WINDOWED,
) -> GameViewport:
    return parse_game_frame(frame, profile)[0]
