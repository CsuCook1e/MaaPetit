"""Multi-style paved road tile and on-road functional marker vision for 《星布谷地》(Petit Planet).

Supports:
- Built-in path tile styles across 1/2/3-tile widths (with width-dependent inner lane lines &
  outer curbstones) and 90-degree corners:
  - `square_stone`: 灰色四方砖路
  - `fan_stone`: 浅蓝扇纹石砖
  - `urban_asphalt`: 城市柏油路（路面偏黑，含内浅色边线与外路缘石）
  - `retro_street`: 复古街区路（路面偏红，含内浅粉边线与外路缘石）
  - `multi_road`: 混合道路（城市柏油路 + 复古街区路）
  - `custom`: 用户自定义 HSV 色域（支持 `;` 多段组合与跨 0° 红色色相环绕）
- Built-in task-spot / functional marker styles (selectable independently as user presets):
  - `tan_square`: 米黄方砖（路旁任务点砖）
  - `marker_any` / `marker_arrow` / `marker_double_arrow` / `marker_star`:
    路面上的彩色单箭头、双箭头与星号（粉 / 蓝 / 橙三色，含形状与箭头朝向识别）
  - `marker_pink` / `marker_blue` / `marker_orange`: 按颜色筛选的路面标识
  - `custom`: 用户自定义 HSV 色域
- Active connected-component road isolation, dynamic CIE Lab under-foot anchor calibration,
  multi-width road centerline estimation, 4-fold polygon-edge yaw skew estimation, and
  90-degree corner / dead-end turn planning.
"""
from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any, Mapping, Sequence
import zlib

import cv2
import numpy as np

from maapetit.agent.img_types import Frame, MaskBool


# Canonical 1280x720 top-down tile grid geometry (scales proportionally to 16:10 / 1080p / 4K).
PLAYER_TILE_CENTER_XY: tuple[int, int] = (640, 450)
GRID_STEP_X: int = 100
GRID_STEP_Y: int = 75

CENTER_CELL_HALF_SIZE: tuple[int, int] = (46, 34)
NEIGHBOR_CELL_HALF_SIZE: tuple[int, int] = (43, 29)
OWN_TILE_TOP_DY: int = 62

CENTER_PATH_MIN_RATIO: float = 0.16
NEIGHBOR_PATH_MIN_RATIO: float = 0.10
CALIBRATION_NEAREST_PX: int = 1500

# Multi-width road bounds in canonical 1280x720 pixels (1 tile ~85-120px, 2 tiles ~175-240px, 3 tiles ~270-360px).
MIN_ROAD_RUN_WIDTH_PX: float = 32.0
MAX_ROAD_RUN_WIDTH_PX: float = 410.0

CARDINAL_DIRS: tuple[str, ...] = ("north", "east", "south", "west")
DIR_GRID_DELTA: dict[str, tuple[int, int]] = {
    "north": (0, -1),
    "south": (0, 1),
    "west": (-1, 0),
    "east": (1, 0),
}


@dataclass(frozen=True)
class TileColorRange:
    """Single HSV (+ optional BGR channel-difference) color rule for a floor tile surface."""

    h_min: int
    h_max: int
    s_min: int
    s_max: int
    v_min: int
    v_max: int
    min_g_minus_r: int | None = None
    max_g_minus_r: int | None = None
    min_b_minus_r: int | None = None
    max_b_minus_r: int | None = None
    min_b_minus_g: int | None = None
    max_b_minus_g: int | None = None
    lighting: str = "any"  # "any" | "day_dusk" | "night"

    def match(self, hsv: Frame, bgr: Frame) -> MaskBool:
        h_ch = hsv[:, :, 0]
        s_ch = hsv[:, :, 1]
        v_ch = hsv[:, :, 2]
        if self.h_min <= self.h_max:
            h_ok = (h_ch >= self.h_min) & (h_ch <= self.h_max)
        else:
            # Wrap-around red hue support (e.g. h_min=166, h_max=12).
            h_ok = (h_ch >= self.h_min) | (h_ch <= self.h_max)
        mask = (
            h_ok
            & (s_ch >= self.s_min)
            & (s_ch <= self.s_max)
            & (v_ch >= self.v_min)
            & (v_ch <= self.v_max)
        )
        if self.min_g_minus_r is not None or self.max_g_minus_r is not None:
            g_minus_r = bgr[:, :, 1].astype(np.int16) - bgr[:, :, 2].astype(np.int16)
            if self.min_g_minus_r is not None:
                mask = mask & (g_minus_r >= int(self.min_g_minus_r))
            if self.max_g_minus_r is not None:
                mask = mask & (g_minus_r <= int(self.max_g_minus_r))
        if self.min_b_minus_r is not None or self.max_b_minus_r is not None:
            b_minus_r = bgr[:, :, 0].astype(np.int16) - bgr[:, :, 2].astype(np.int16)
            if self.min_b_minus_r is not None:
                mask = mask & (b_minus_r >= int(self.min_b_minus_r))
            if self.max_b_minus_r is not None:
                mask = mask & (b_minus_r <= int(self.max_b_minus_r))
        if self.min_b_minus_g is not None or self.max_b_minus_g is not None:
            b_minus_g = bgr[:, :, 0].astype(np.int16) - bgr[:, :, 1].astype(np.int16)
            if self.min_b_minus_g is not None:
                mask = mask & (b_minus_g >= int(self.min_b_minus_g))
            if self.max_b_minus_g is not None:
                mask = mask & (b_minus_g <= int(self.max_b_minus_g))
        return mask


@dataclass(frozen=True)
class SingleTileStyle:
    """Visual color signature for a single floor-tile style.

    `border_ranges` (optional) capture width-dependent inner lane stripes and outer curbstones
    that are strictly attached only within `border_attach_radius_px` of validated `ranges` (core)
    components, preventing cross-talk between distinct road styles (e.g. asphalt vs retro brick).
    """

    name: str
    label_zh: str
    ranges: tuple[TileColorRange, ...]
    border_ranges: tuple[TileColorRange, ...] = ()
    border_attach_radius_px: int = 36
    lab_a_tol: int = 16
    lab_b_tol: int = 16
    lab_b_gate: int = 24
    lab_l_tol: int = 58
    fill_holes: bool = True


@dataclass(frozen=True)
class RoadMarkerFilter:
    """Selection filter for on-road colored functional markers (`arrow` / `double_arrow` / `star`)."""

    shapes: tuple[str, ...] = ("arrow", "double_arrow", "star")
    colors: tuple[str, ...] = ("pink", "blue", "orange")


@dataclass(frozen=True)
class PathTilePreset:
    """Resolved path + task-spot/marker visual configuration."""

    name: str
    label_zh: str
    path_styles: tuple[SingleTileStyle, ...]
    task_mode: str = "none"  # "none" | "tile" | "road_marker"
    task_ranges: tuple[TileColorRange, ...] = ()
    marker_filter: RoadMarkerFilter | None = None
    task_min_component_area: int = 160
    task_max_component_area: int = 16000


DEFAULT_PATH_TILE_NAME = "urban_asphalt"
DEFAULT_TASK_MARKER_NAME = "marker_any"


# Built-in path tile catalog:
# Each style is structured with clean lighting-band ranges so daytime and nighttime samples can be
# appended or refined independently without altering downstream segmentation or navigation logic.
PATH_TILE_STYLES: dict[str, SingleTileStyle] = {
    "square_stone": SingleTileStyle(
        name="square_stone",
        label_zh="四方砖路",
        ranges=(
            # Neutral / shaded cool grey (build-menu swatch & tree shade).
            TileColorRange(
                h_min=0,
                h_max=179,
                s_min=0,
                s_max=50,
                v_min=70,
                v_max=226,
                min_g_minus_r=-18,
                max_g_minus_r=16,
                min_b_minus_r=-32,
                lighting="day_dusk",
            ),
            # Sunlit warm beige.
            TileColorRange(
                h_min=18,
                h_max=32,
                s_min=36,
                s_max=80,
                v_min=135,
                v_max=230,
                min_g_minus_r=-16,
                max_g_minus_r=-1,
                min_b_minus_r=-62,
                lighting="day_dusk",
            ),
            # Moonlit dark blue across evening night & deep midnight (synced with upstream #289).
            TileColorRange(
                h_min=100,
                h_max=120,
                s_min=70,
                s_max=215,
                v_min=36,
                v_max=200,
                min_b_minus_r=30,
                min_b_minus_g=20,
                lighting="night",
            ),
            TileColorRange(
                h_min=100,
                h_max=120,
                s_min=70,
                s_max=215,
                v_min=36,
                v_max=200,
                min_b_minus_r=30,
                min_b_minus_g=20,
                lighting="deep_night",
            ),
        ),
        lab_a_tol=6,
        lab_b_tol=10,
        lab_b_gate=30,
    ),
    "fan_stone": SingleTileStyle(
        name="fan_stone",
        label_zh="扇形拼砖路",
        ranges=(
            TileColorRange(
                h_min=36,
                h_max=118,
                s_min=10,
                s_max=76,
                v_min=92,
                v_max=228,
                min_g_minus_r=-4,
                min_b_minus_r=-4,
            ),
            TileColorRange(
                h_min=112,
                h_max=168,
                s_min=18,
                s_max=115,
                v_min=114,
                v_max=228,
                min_g_minus_r=-22,
            ),
            TileColorRange(
                h_min=103,
                h_max=122,
                s_min=35,
                s_max=248,
                v_min=96,
                v_max=255,
                min_g_minus_r=10,
            ),
        ),
        lab_a_tol=17,
        lab_b_tol=17,
        lab_b_gate=25,
    ),
    # 城市柏油路（路面偏黑）：
    # - 黄昏实机标定（1/2/3 格宽 + 折角 + 阴影）：
    #   路面主色 Lab a[135..144] b[115..124], R-B[-6..+15], G-R[-27..-11], B-G[+4..+21], S[37..80], V[42..145]；
    #   2/3 格宽内侧浅色边线与外侧深灰路缘石由核心近邻门控附着。
    # - 夜晚月光实机标定（1/2/3 格宽 + 折角）：
    #   路面偏深靛蓝灰 H[105..126], S[72..155], V[55..138], G-R[-2..+26], B-R[+30..+75], B-G[+22..+55]；
    #   夜晚内侧冰蓝边线与外侧冷灰路缘石同样由核心近邻门控附着，与夜晚复古街区路零串扰。
    # - 预留白天低饱和炭黑-冷灰包络（S <= 36, V 22..160），拿到白天实机样本后可继续细化。
    "urban_asphalt": SingleTileStyle(
        name="urban_asphalt",
        label_zh="城市柏油路",
        ranges=(
            # Dark charcoal & winter-snow dusk asphalt core (V <= 104, S 42..150, H >= 108, G-R <= 6
            # captures both lit & tree-shadowed dusk asphalt while cleanly rejecting pale snow V>=105 /
            # S<=52 and teal-green pond fish shadows H<=106 / G-R>=8).
            TileColorRange(
                h_min=108,
                h_max=179,
                s_min=42,
                s_max=150,
                v_min=22,
                v_max=104,
                min_g_minus_r=-36,
                max_g_minus_r=6,
                min_b_minus_r=-20,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            # Lit golden-hour warm-purple dusk asphalt core (H >= 132, G-R <= -8, B-R <= 14 keeps
            # 1/2/3-wide golden-hour asphalt V=94..154 while rejecting cool lavender snow B-R>=14).
            TileColorRange(
                h_min=132,
                h_max=179,
                s_min=46,
                s_max=120,
                v_min=90,
                v_max=158,
                min_g_minus_r=-36,
                max_g_minus_r=-8,
                min_b_minus_r=-22,
                max_b_minus_r=14,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            # Neutral achromatic dark charcoal (daytime & overcast asphalt; V <= 104 rejects white/grey snow).
            TileColorRange(
                h_min=0,
                h_max=179,
                s_min=0,
                s_max=36,
                v_min=22,
                v_max=104,
                min_g_minus_r=-24,
                max_g_minus_r=10,
                min_b_minus_r=-20,
                min_b_minus_g=-8,
                lighting="day_dusk",
            ),
            # Warm-tinted dusk curbstone wrap-around hue (`H 0..22`, S >= 24 rejects pale snow).
            TileColorRange(
                h_min=0,
                h_max=22,
                s_min=24,
                s_max=72,
                v_min=26,
                v_max=138,
                min_g_minus_r=-26,
                max_g_minus_r=6,
                min_b_minus_r=-18,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            # Midday sunlit olive-charcoal asphalt core (calibrated on 12:00 PM noon captures:
            # V >= 80 cleanly rejects dark dusk moss-green river water V=36..75 while keeping
            # sunlit midday asphalt V=80..162 and rejecting grass S>=140 & bright foam V>=195).
            TileColorRange(
                h_min=34,
                h_max=82,
                s_min=10,
                s_max=60,
                v_min=80,
                v_max=162,
                min_g_minus_r=3,
                max_g_minus_r=18,
                min_b_minus_r=-20,
                max_b_minus_r=10,
                min_b_minus_g=-28,
                max_b_minus_g=2,
                lighting="day_dusk",
            ),
            # Dusk-to-night twilight dark-slate bridge (prevents road drop-out across 17:10-17:30
            # lighting transition while V <= 102 & S >= 64 strictly reject snow and stone plazas).
            TileColorRange(
                h_min=114,
                h_max=128,
                s_min=64,
                s_max=120,
                v_min=40,
                v_max=102,
                min_g_minus_r=-8,
                max_g_minus_r=6,
                min_b_minus_r=12,
                max_b_minus_r=40,
                min_b_minus_g=12,
                lighting="night",
            ),
            # Night moonlit deep navy-slate asphalt core (calibrated on night samples;
            # S >= 102 and V <= 116 cleanly reject night retro curbstones while border_ranges
            # attach ice-blue lane stripes & slate curbstones strictly around asphalt cores).
            TileColorRange(
                h_min=105,
                h_max=120,
                s_min=102,
                s_max=160,
                v_min=52,
                v_max=116,
                min_g_minus_r=6,
                max_g_minus_r=24,
                min_b_minus_r=38,
                min_b_minus_g=26,
                lighting="night",
            ),
            # Early-dawn / misty pre-dawn teal-slate asphalt core (04:00 AM lighting shifts
            # asphalt to H 99..106, S 88..158, V 46..162, B-G +10..+27, G-R +16..+43 while
            # grass sits on the night/deep_night boundary; cleanly rejects dawn river H<=94,
            # waterfall cliff H<=98, pink stone S<=45, left stone plaza S<=86/G-R<=14, and retro brick).
            TileColorRange(
                h_min=99,
                h_max=106,
                s_min=88,
                s_max=158,
                v_min=46,
                v_max=162,
                min_g_minus_r=16,
                max_g_minus_r=43,
                min_b_minus_r=27,
                min_b_minus_g=10,
                lighting="night",
            ),
            TileColorRange(
                h_min=99,
                h_max=106,
                s_min=88,
                s_max=158,
                v_min=46,
                v_max=162,
                min_g_minus_r=16,
                max_g_minus_r=43,
                min_b_minus_r=27,
                min_b_minus_g=10,
                lighting="deep_night",
            ),
            # Deep-midnight indigo-slate bridge (covers late-night / pre-dawn asphalt transition
            # S 102..168, H 105..122, V 40..128 while strictly rejecting river water/cliff B-G<=21,
            # pale stone plazas S<=90 V>=138, and night retro brick B-R<=30).
            TileColorRange(
                h_min=105,
                h_max=122,
                s_min=102,
                s_max=170,
                v_min=40,
                v_max=128,
                min_g_minus_r=-2,
                max_g_minus_r=26,
                min_b_minus_r=36,
                min_b_minus_g=24,
                lighting="deep_night",
            ),
            # Deep-midnight indigo asphalt core (near/mid-field + player-shadowed asphalt:
            # H >= 102, S in [168..215], B-G >= 18 captures deep-shadowed bottom asphalt while
            # rejecting teal/dark river water H <= 100, B-G <= 17 and pale stone shadows S <= 167).
            TileColorRange(
                h_min=102,
                h_max=116,
                s_min=168,
                s_max=215,
                v_min=34,
                v_max=114,
                min_g_minus_r=8,
                max_g_minus_r=38,
                min_b_minus_r=30,
                min_b_minus_g=18,
                lighting="deep_night",
            ),
            # Deep-midnight far-horizon & overlapping-corner asphalt core (moonlit perspective
            # haze lifts V up to ~172 and lowers S to ~142 while keeping B-R >= 72, B-G >= 39,
            # cleanly rejecting left stone plazas S <= 90, B-R <= 50 and pale stone H <= 102, B-G <= 34).
            TileColorRange(
                h_min=103,
                h_max=113,
                s_min=140,
                s_max=202,
                v_min=98,
                v_max=174,
                min_g_minus_r=24,
                max_g_minus_r=50,
                min_b_minus_r=70,
                min_b_minus_g=39,
                lighting="deep_night",
            ),
        ),
        border_ranges=(
            # Cool-slate dusk/day outer curbstone (V <= 104 prevents attaching adjacent snow banks V>=105).
            TileColorRange(
                h_min=98,
                h_max=136,
                s_min=38,
                s_max=96,
                v_min=40,
                v_max=104,
                min_g_minus_r=-16,
                max_g_minus_r=10,
                min_b_minus_r=-10,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            # Warm golden-hour dusk outer curbstone & lavender-rose lane line (H>=134, G-R<=-10,
            # B-R<=10 keeps golden-hour curbs while rejecting cool snow banks B-R>=12).
            TileColorRange(
                h_min=134,
                h_max=179,
                s_min=42,
                s_max=95,
                v_min=40,
                v_max=210,
                min_g_minus_r=-38,
                max_g_minus_r=-10,
                min_b_minus_r=-28,
                max_b_minus_r=10,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            TileColorRange(
                h_min=0,
                h_max=179,
                s_min=0,
                s_max=34,
                v_min=40,
                v_max=104,
                min_g_minus_r=-24,
                max_g_minus_r=10,
                min_b_minus_r=-18,
                min_b_minus_g=-8,
                lighting="day_dusk",
            ),
            TileColorRange(
                h_min=0,
                h_max=24,
                s_min=24,
                s_max=68,
                v_min=45,
                v_max=165,
                min_g_minus_r=-26,
                max_g_minus_r=6,
                min_b_minus_r=-18,
                min_b_minus_g=-6,
                lighting="day_dusk",
            ),
            # Midday sunlit olive-grey outer curbstone & lane edge (V >= 80 rejects dark dusk river
            # water V=36..75 while keeping midday sunlit curbs symmetric).
            TileColorRange(
                h_min=34,
                h_max=78,
                s_min=10,
                s_max=74,
                v_min=80,
                v_max=180,
                min_g_minus_r=1,
                max_g_minus_r=22,
                min_b_minus_r=-32,
                max_b_minus_r=10,
                min_b_minus_g=-38,
                max_b_minus_g=2,
                lighting="day_dusk",
            ),
            # Night bright ice-blue inner lane line & cool slate curbstone (core-proximity gated).
            TileColorRange(
                h_min=102,
                h_max=126,
                s_min=55,
                s_max=165,
                v_min=70,
                v_max=215,
                min_g_minus_r=-4,
                max_g_minus_r=38,
                min_b_minus_r=26,
                min_b_minus_g=20,
                lighting="night",
            ),
            # Early-dawn shadowed outer curbstone & inner lane stripe (core-proximity gated;
            # H 94..106, S >= 86, G-R >= 14 reject left stone plazas & retro brick while capturing
            # both shaded road curbs symmetrically so narrow 1-wide centerlines stay zero-bias).
            TileColorRange(
                h_min=94,
                h_max=106,
                s_min=86,
                s_max=162,
                v_min=42,
                v_max=188,
                min_g_minus_r=14,
                max_g_minus_r=44,
                min_b_minus_r=23,
                min_b_minus_g=4,
                lighting="night",
            ),
            # Deep-midnight slate-blue curbstone & overlapping-corner bright ice-blue lane outline
            # (core-proximity gated; B-G >= 28 blocks green-tinted grass/river ledges).
            TileColorRange(
                h_min=102,
                h_max=115,
                s_min=136,
                s_max=198,
                v_min=52,
                v_max=215,
                min_g_minus_r=16,
                max_g_minus_r=62,
                min_b_minus_r=45,
                min_b_minus_g=28,
                lighting="deep_night",
            ),
            TileColorRange(
                h_min=94,
                h_max=106,
                s_min=86,
                s_max=162,
                v_min=42,
                v_max=188,
                min_g_minus_r=14,
                max_g_minus_r=44,
                min_b_minus_r=23,
                min_b_minus_g=4,
                lighting="deep_night",
            ),
        ),
        border_attach_radius_px=38,
        lab_a_tol=6,
        lab_b_tol=12,
        lab_b_gate=22,
        lab_l_tol=34,
    ),
    # 复古街区路（路面偏红）：
    # - 黄昏实机标定（1/2/3 格宽 + 折角 + 阴影）：
    #   核心砖红 H[166..179, 0..12], S[85..190], V[64..235], G-R <= -38, R-B >= 26, B-G >= -12；
    #   内侧浅灰粉边线与外侧暖灰粉路缘石由核心近邻门控附着。
    # - 夜晚月光实机标定（1/2/3 格宽 + 折角）：
    #   核心转为暗绛紫红 H[136..176], S[48..108], V[62..135], G-R[-38..-12], B-R[-18..+16], B-G[+10..+34]；
    #   夜晚内侧冰蓝灰边线与冷蓝灰路缘石由核心近邻门控附着，绝不误并夜晚柏油路。
    "retro_street": SingleTileStyle(
        name="retro_street",
        label_zh="复古街区路",
        ranges=(
            # Dusk & daytime brick/terracotta red road interior (lit, far-arm bright, and shadowed).
            TileColorRange(
                h_min=166,
                h_max=12,
                s_min=85,
                s_max=190,
                v_min=64,
                v_max=235,
                max_g_minus_r=-38,
                max_b_minus_r=-26,
                min_b_minus_g=-12,
                lighting="day_dusk",
            ),
            # Night moonlit dusty plum-maroon brick interior (calibrated on night samples).
            TileColorRange(
                h_min=135,
                h_max=176,
                s_min=46,
                s_max=108,
                v_min=62,
                v_max=140,
                min_g_minus_r=-38,
                max_g_minus_r=-12,
                min_b_minus_r=-20,
                max_b_minus_r=18,
                min_b_minus_g=10,
                lighting="night",
            ),
            # Deep-midnight lavender-plum brick interior (H >= 116, G-R <= 6, V >= 96 cleanly
            # isolates retro street from grey mortar, dark flower-edged brick, and wood planks).
            TileColorRange(
                h_min=116,
                h_max=136,
                s_min=58,
                s_max=98,
                v_min=96,
                v_max=154,
                min_g_minus_r=-12,
                max_g_minus_r=6,
                min_b_minus_r=24,
                min_b_minus_g=24,
                lighting="deep_night",
            ),
        ),
        border_ranges=(
            # Dusk/day inner pale pinkish-grey border line & outer warm stone curbstones.
            TileColorRange(
                h_min=152,
                h_max=16,
                s_min=36,
                s_max=155,
                v_min=68,
                v_max=232,
                max_g_minus_r=-22,
                max_b_minus_r=-12,
                min_b_minus_g=-10,
                lighting="day_dusk",
            ),
            # Night cool lavender/slate-blue inner border line & outer curbstone (core-proximity gated).
            TileColorRange(
                h_min=102,
                h_max=145,
                s_min=55,
                s_max=185,
                v_min=75,
                v_max=195,
                min_g_minus_r=-18,
                max_g_minus_r=56,
                min_b_minus_r=22,
                min_b_minus_g=20,
                lighting="night",
            ),
            # Deep-midnight bright ice-blue curbstones flanking the retro brick core (core-proximity gated).
            TileColorRange(
                h_min=104,
                h_max=118,
                s_min=95,
                s_max=155,
                v_min=115,
                v_max=225,
                min_g_minus_r=18,
                max_g_minus_r=56,
                min_b_minus_r=58,
                min_b_minus_g=32,
                lighting="deep_night",
            ),
        ),
        border_attach_radius_px=38,
        lab_a_tol=18,
        lab_b_tol=16,
        lab_b_gate=24,
        lab_l_tol=64,
    ),
}

# Built-in adjacent task tiles (non-marker solid tiles beside the road).
TASK_TILE_STYLES: dict[str, SingleTileStyle] = {
    "tan_square": SingleTileStyle(
        name="tan_square",
        label_zh="原始沙土路",
        ranges=(
            TileColorRange(h_min=15, h_max=25, s_min=98, s_max=232, v_min=92, v_max=238, max_g_minus_r=-25),
            TileColorRange(h_min=7, h_max=16, s_min=88, s_max=166, v_min=88, v_max=188, max_g_minus_r=-24),
            TileColorRange(
                h_min=173, h_max=8, s_min=40, s_max=72, v_min=66, v_max=96, min_g_minus_r=-25, max_g_minus_r=-11
            ),
            TileColorRange(
                h_min=168,
                h_max=92,
                s_min=12,
                s_max=54,
                v_min=46,
                v_max=138,
                min_g_minus_r=-18,
                max_g_minus_r=14,
                max_b_minus_g=4,
            ),
        ),
        fill_holes=False,
    ),
}

# Built-in on-road functional marker presets (occupying the task-spot niche on paved roads).
ROAD_MARKER_PRESETS: dict[str, tuple[str, RoadMarkerFilter]] = {
    "marker_any": ("路面彩色标识（箭头/双箭头/星号）", RoadMarkerFilter()),
    "marker_arrow": ("路面彩色单箭头", RoadMarkerFilter(shapes=("arrow",))),
    "marker_double_arrow": ("路面彩色双箭头", RoadMarkerFilter(shapes=("double_arrow",))),
    "marker_star": ("路面彩色星号", RoadMarkerFilter(shapes=("star",))),
    "marker_pink": ("路面粉色标识", RoadMarkerFilter(colors=("pink",))),
    "marker_blue": ("路面蓝色标识", RoadMarkerFilter(colors=("blue",))),
    "marker_orange": ("路面橙色标识", RoadMarkerFilter(colors=("orange",))),
}

# Multi-style composite path aliases selectable by users.
COMPOSITE_PATH_STYLES: dict[str, tuple[str, tuple[str, ...]]] = {
    "multi_road": ("城市柏油路 + 复古街区路", ("urban_asphalt", "retro_street")),
    "all_builtin": ("全部内置路径砖", ("urban_asphalt", "retro_street", "square_stone", "fan_stone")),
}


def register_path_tile_style(style: SingleTileStyle) -> None:
    """Register or override a named built-in path tile style at runtime."""
    PATH_TILE_STYLES[style.name] = style


def parse_custom_hsv_ranges(spec: str | None) -> tuple[TileColorRange, ...]:
    """Parse user custom HSV text like `'38-108, 14-68, 135-226'` (supports `;` for multi-range)."""
    text = str(spec or "").strip()
    if not text:
        return ()
    parsed: list[TileColorRange] = []
    for group in text.split(";"):
        group = group.strip()
        if not group:
            continue
        parts = [p.strip() for p in group.split(",")]
        if len(parts) != 3:
            raise ValueError(f"HSV 色域格式无效（应为 'H最小-H最大, S最小-S最大, V最小-V最大'）：{group}")
        bounds: list[tuple[int, int]] = []
        for idx, token in enumerate(parts):
            max_cap = 179 if idx == 0 else 255
            if "-" not in token:
                val = max(0, min(max_cap, int(token)))
                bounds.append((val, val))
            else:
                lo_s, hi_s = token.split("-", 1)
                lo = max(0, min(max_cap, int(lo_s.strip())))
                hi = max(0, min(max_cap, int(hi_s.strip())))
                if idx > 0 and lo > hi:
                    lo, hi = hi, lo
                bounds.append((lo, hi))
        parsed.append(
            TileColorRange(
                h_min=bounds[0][0],
                h_max=bounds[0][1],
                s_min=bounds[1][0],
                s_max=bounds[1][1],
                v_min=bounds[2][0],
                v_max=bounds[2][1],
            )
        )
    return tuple(parsed)


def _resolve_path_style_list(
    path_tile: str | Sequence[str] | None,
    custom_path_hsv: str | None = None,
) -> tuple[tuple[SingleTileStyle, ...], str, str]:
    if isinstance(path_tile, (list, tuple)):
        tokens = [str(t).strip() for t in path_tile if str(t).strip()]
    else:
        raw = str(path_tile or DEFAULT_PATH_TILE_NAME).strip()
        tokens = [tok.strip() for tok in raw.split(",") if tok.strip()] if "," in raw else [raw]

    if not tokens:
        tokens = [DEFAULT_PATH_TILE_NAME]

    styles: list[SingleTileStyle] = []
    labels: list[str] = []
    for tok in tokens:
        if tok == "custom":
            custom_ranges = parse_custom_hsv_ranges(custom_path_hsv)
            if custom_ranges:
                styles.append(
                    SingleTileStyle(
                        name="custom",
                        label_zh=f"自定义({str(custom_path_hsv or '').strip()})",
                        ranges=custom_ranges,
                    )
                )
                labels.append(styles[-1].label_zh)
            else:
                fallback = PATH_TILE_STYLES[DEFAULT_PATH_TILE_NAME]
                styles.append(fallback)
                labels.append(fallback.label_zh)
        elif tok in COMPOSITE_PATH_STYLES:
            comp_label, member_keys = COMPOSITE_PATH_STYLES[tok]
            for mk in member_keys:
                if mk in PATH_TILE_STYLES and all(s.name != mk for s in styles):
                    styles.append(PATH_TILE_STYLES[mk])
            labels.append(comp_label)
        elif tok in PATH_TILE_STYLES:
            st = PATH_TILE_STYLES[tok]
            if all(s.name != st.name for s in styles):
                styles.append(st)
                labels.append(st.label_zh)
        elif tok in TASK_TILE_STYLES:
            st = TASK_TILE_STYLES[tok]
            if all(s.name != st.name for s in styles):
                styles.append(st)
                labels.append(st.label_zh)

    if not styles:
        fallback = PATH_TILE_STYLES[DEFAULT_PATH_TILE_NAME]
        styles.append(fallback)
        labels.append(fallback.label_zh)
    return (tuple(styles), "+".join(tokens), " / ".join(labels))


def build_path_preset(
    *,
    path_tile: str | Sequence[str] | None = None,
    task_tile: str | None = None,
    custom_path_hsv: str | None = None,
    custom_task_hsv: str | None = None,
    marker_shapes: Sequence[str] | None = None,
    marker_colors: Sequence[str] | None = None,
) -> PathTilePreset:
    """Compose a `PathTilePreset` from user-selected path tile style(s) and task/marker scheme."""
    path_styles, p_name, p_label = _resolve_path_style_list(path_tile, custom_path_hsv=custom_path_hsv)

    t_key = str(task_tile or "none").strip()
    if t_key in ("", "none"):
        return PathTilePreset(
            name=p_name,
            label_zh=p_label,
            path_styles=path_styles,
            task_mode="none",
        )

    if t_key in ROAD_MARKER_PRESETS:
        m_label, base_filter = ROAD_MARKER_PRESETS[t_key]
        shapes = tuple(str(s) for s in marker_shapes) if marker_shapes else base_filter.shapes
        colors = tuple(str(c) for c in marker_colors) if marker_colors else base_filter.colors
        return PathTilePreset(
            name=f"{p_name}__{t_key}",
            label_zh=f"{p_label}（路径）+ {m_label}（功能标识）",
            path_styles=path_styles,
            task_mode="road_marker",
            marker_filter=RoadMarkerFilter(shapes=shapes, colors=colors),
        )

    if t_key == "custom":
        c_ranges = parse_custom_hsv_ranges(custom_task_hsv)
        c_label = f"自定义({str(custom_task_hsv or '').strip() or '无'})"
        return PathTilePreset(
            name=f"{p_name}__custom",
            label_zh=f"{p_label}（路径）+ {c_label}（任务点）",
            path_styles=path_styles,
            task_mode="tile" if c_ranges else "none",
            task_ranges=c_ranges,
        )

    tile_style = TASK_TILE_STYLES.get(t_key) or PATH_TILE_STYLES.get(t_key)
    if tile_style is not None:
        return PathTilePreset(
            name=f"{p_name}__{tile_style.name}",
            label_zh=f"{p_label}（路径）+ {tile_style.label_zh}（任务点）",
            path_styles=path_styles,
            task_mode="tile",
            task_ranges=tile_style.ranges,
        )

    return PathTilePreset(name=p_name, label_zh=p_label, path_styles=path_styles, task_mode="none")


def resolve_path_preset(spec: PathTilePreset | str | Mapping[str, Any] | None = None) -> PathTilePreset:
    if isinstance(spec, PathTilePreset):
        return spec
    if isinstance(spec, Mapping):
        def _opt_str(val: object) -> str | None:
            return val if isinstance(val, str) else None

        def _opt_str_seq(val: object) -> Sequence[str] | None:
            if isinstance(val, str):
                return val
            if isinstance(val, (list, tuple)):
                return tuple(str(item) for item in val)
            return None

        return build_path_preset(
            path_tile=_opt_str_seq(spec.get("path_tile")),
            task_tile=_opt_str(spec.get("task_tile") or spec.get("chop_tile")),
            custom_path_hsv=_opt_str(spec.get("custom_path_hsv")),
            custom_task_hsv=_opt_str(spec.get("custom_task_hsv") or spec.get("custom_chop_hsv")),
            marker_shapes=_opt_str_seq(spec.get("marker_shapes")),
            marker_colors=_opt_str_seq(spec.get("marker_colors")),
        )
    if isinstance(spec, str) and spec.strip():
        return build_path_preset(path_tile=spec.strip())
    return build_path_preset(path_tile=DEFAULT_PATH_TILE_NAME)


def build_path_hud_mask(h: int, w: int) -> Frame:
    """Return uint8 mask (`255` = static HUD corner to ignore), scaling cleanly from 1280x720."""
    hud = np.zeros((h, w), dtype=np.uint8)
    sy = h / 720.0
    sx = w / 1280.0
    # Top-left Esc/ping + quest tracker, and top-right F1..E menu icons (leaving top-center game world open)
    hud[: max(1, int(round(96 * sy))), : max(1, int(round(175 * sx)))] = 255
    hud[: max(1, int(round(76 * sy))), min(w, int(round(735 * sx))) :] = 255
    hud[: max(1, int(round(205 * sy))), : max(1, int(round(235 * sx)))] = 255
    hud[min(h, int(round(635 * sy))) :, : max(1, int(round(205 * sx)))] = 255
    # Tab tool circle + bottom-right action buttons & UID strip
    hud[min(h, int(round(548 * sy))) :, min(w, int(round(1132 * sx))) :] = 255
    hud[min(h, int(round(635 * sy))) :, min(w, int(round(1020 * sx))) :] = 255
    return hud


def build_player_sprite_mask(h: int, w: int, *, include_handheld: bool = True) -> Frame:
    """Return uint8 mask (`255` = 3D character head/torso/boots/handheld tool silhouette)."""
    mask = np.zeros((h, w), dtype=np.uint8)
    sy = h / 720.0
    sx = w / 1280.0
    # Head + torso
    mask[
        max(0, int(round(300 * sy))) : min(h, int(round(396 * sy))),
        max(0, int(round(602 * sx))) : min(w, int(round(686 * sx))),
    ] = 255
    # Legs/boots (+ optional right-hand held lantern/rod/net margin)
    x_right = 744 if include_handheld else 668
    mask[
        max(0, int(round(396 * sy))) : min(h, int(round(466 * sy))),
        max(0, int(round(598 * sx))) : min(w, int(round(x_right * sx))),
    ] = 255
    return mask


def _fill_enclosed_holes(mask: Frame, *, max_hole_area: int) -> Frame:
    """Fill small interior holes (e.g. colored road markers or lane markings) inside `mask`."""
    if max_hole_area <= 0 or not np.any(mask):
        return mask
    h, w = mask.shape[:2]
    inv = cv2.bitwise_not(mask)
    num, labels, stats, _ = cv2.connectedComponentsWithStats(inv, connectivity=4)
    if num <= 1:
        return mask
    xs = stats[1:, cv2.CC_STAT_LEFT]
    ys = stats[1:, cv2.CC_STAT_TOP]
    ws = stats[1:, cv2.CC_STAT_WIDTH]
    hs = stats[1:, cv2.CC_STAT_HEIGHT]
    areas = stats[1:, cv2.CC_STAT_AREA]
    # Never fill exterior background connected to image border.
    interior = (xs > 0) & (ys > 0) & ((xs + ws) < w) & ((ys + hs) < h) & (areas <= max_hole_area)
    if not np.any(interior):
        return mask
    fill_lut = np.zeros(num, dtype=np.bool_)
    fill_lut[1:] = interior
    out = mask.copy()
    out[fill_lut[labels]] = 255
    return out


@dataclass(frozen=True)
class PathLabCalibration:
    """Live CIE Lab anchor sampled from the active road surface near the player's feet."""

    l_ref: int
    a_ref: int
    b_ref: int
    style_name: str


@dataclass(frozen=True)
class RoadMarker:
    """Detected colored functional decal sitting on top of a paved road."""

    shape: str  # "arrow" | "double_arrow" | "star"
    color: str  # "pink" | "blue" | "orange"
    center_xy: tuple[float, float]
    bbox: tuple[int, int, int, int]  # (x, y, w, h)
    area_px: int
    direction: str | None = None  # "up" | "down" | "left" | "right" | None
    confidence: float = 1.0


@dataclass(frozen=True)
class PathCellObservation:
    kind: str  # "none" | "path" | "marker"
    path_ratio: float
    marker_ratio: float
    window_center_xy: tuple[int, int]
    centroid_xy: tuple[float, float] | None


@dataclass(frozen=True)
class ForwardPathView:
    """Multi-width & diagonal-smoothed road patrol observation around the player's standing tile."""

    rail_x: float | None
    road_width_px: float
    estimated_width_tiles: int
    under_foot_ratio: float
    ahead_path_px: int
    far_ahead_path_px: int
    left_turn_px: int
    right_turn_px: int
    skew_deg: float | None
    at_dead_end: bool
    recommended_quarter_turns: int  # 0=straight, +1=right, -1=left, 2=U-turn 180°
    markers: tuple[RoadMarker, ...] = ()
    left_turn_dy: float | None = None
    right_turn_dy: float | None = None
    recommended_turn_deg: float = 0.0  # Smooth 8-dir / continuous corridor turn angle (0, ±45, ±90, ±135, 180)
    corridor_angle_deg: float | None = None
    corridor_width_px: float = 0.0
    heading_err_deg: float | None = None  # Signed angle (+right / -left) of travel corridor axis off camera UP (0°)
    very_far_straight_px: int = 0
    approaching_bend: bool = False  # True 1.5~3 tiles before a corner or dead end (triggers early sprint downshift)
    foot_x: float | None = None  # Standing-row road centerline (decoupled from forward lookahead when yaw is tilted)


def detect_ambient_lighting_mode(bgr: Frame, hsv: Frame | None = None) -> str:
    """Classify frame lighting as `'deep_night'`, `'night'`, or `'day_dusk'` from ambient grass tint.

    Verified on real captures:
    - Midday sunlit grass: bright vivid lime-green (`V >= 145`, `G - B >= 65`, `H in [32..58]`)
    - Dusk grass: `H in [41..46]`, `B - R in [-38..-23]`
    - Evening night / dawn grass: `H in [61..66]`, `B - R in [0..+13]`, `V <= 140`
    - Deep midnight grass: `H in [71..76]`, `B - R in [+24..+38]`
    """
    if bgr is None or bgr.ndim != 3 or not bgr.size:
        return "day_dusk"
    h_img = hsv if hsv is not None else cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    b = bgr[:, :, 0].astype(np.int16)
    g = bgr[:, :, 1].astype(np.int16)
    r = bgr[:, :, 2].astype(np.int16)
    hh = h_img[:, :, 0]
    ss = h_img[:, :, 1]
    vv = h_img[:, :, 2]
    # Bright sunlit daytime grass immediately distinguishes daytime from night even when large
    # green-teal inland rivers dominate the viewport and pull the combined green median toward H~66.
    sunlit_day_grass = (
        (g - b >= 65) & (g - r >= 25) & (ss >= 115) & (vv >= 145) & (hh >= 32) & (hh <= 58)
    )
    if int(np.count_nonzero(sunlit_day_grass)) >= max(4500, int(round(0.025 * bgr.shape[0] * bgr.shape[1]))):
        return "day_dusk"
    # Winter/snow islands at dusk/day have little green grass (leaving dark river & pine pixels
    # with H~55..70 that would falsely flip to `night`); large pale lavender/white snow ground
    # reliably anchors `day_dusk` while deep-night indigo snow (S>=70, B-R>=40) stays in night modes.
    dusk_snow = (
        (vv >= 115) & (ss <= 58) & (b - r >= -6) & (b - r <= 32) & (g - r >= -18) & (b - g >= 6)
    )
    if int(np.count_nonzero(dusk_snow)) >= max(2000, int(round(0.05 * bgr.shape[0] * bgr.shape[1]))):
        return "day_dusk"
    grass = (g - r >= 15) & (g - b >= 10) & (ss >= 75) & (hh >= 35) & (hh <= 85)
    if int(np.count_nonzero(grass)) < 1500:
        return "day_dusk"
    med_h = float(np.median(hh[grass]))
    med_b_minus_r = float(np.median((b - r)[grass]))
    if med_h >= 68.0 and med_b_minus_r >= 16.0:
        return "deep_night"
    if med_h >= 55.0 and med_b_minus_r >= -10.0:
        return "night"
    return "day_dusk"


def _raw_marker_color_masks(
    bgr: Frame,
    hsv: Frame,
    lab: Frame,
    *,
    lighting_mode: str = "day_dusk",
) -> dict[str, MaskBool]:
    hh, ss, vv = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]
    la, lb = lab[:, :, 1], lab[:, :, 2]
    b_ch = bgr[:, :, 0].astype(np.int16)
    g_ch = bgr[:, :, 1].astype(np.int16)
    r_ch = bgr[:, :, 2].astype(np.int16)
    g_minus_r = g_ch - r_ch
    b_minus_r = b_ch - r_ch

    if lighting_mode in ("night", "deep_night"):
        blue_vmin = 132 if lighting_mode == "deep_night" else 115
        return {
            # Night magenta-pink decals (`H 140..172`, `Lab_a >= 152`, `G - R <= -34`, `V >= 108`).
            "pink": (
                (hh >= 138) & (hh <= 174) & (ss >= 80) & (vv >= 108)
                & (la >= 152) & (g_minus_r <= -34)
            ),
            # Night bright cyan/cobalt blue decals: exclude dark asphalt & deep-night slate curbstone.
            "blue": (
                (hh >= 96) & (hh <= 118) & (ss >= 122) & (vv >= blue_vmin) & (lb <= 102)
            ),
            # Night moonlit warm khaki/amber orange decals (`Lab_b >= 126` vs night road `104..119`).
            "orange": (
                (hh >= 6) & (hh <= 28) & (ss >= 34) & (vv >= 92)
                & (lb >= 126) & (b_minus_r <= -10)
            ),
        }

    return {
        # Dusk/day rose-pink decal: distinctly elevated Lab_a (>=169) and neutral-low Lab_b.
        "pink": (hh >= 156) & (hh <= 177) & (ss >= 115) & (vv >= 140) & (la >= 169) & (lb <= 142),
        # Dusk/day cobalt & sky-blue decals: tightened `S >= 70, Lab_b <= 114` rejects shadow-on-white-stripe.
        "blue": (hh >= 95) & (hh <= 128) & (ss >= 70) & (vv >= 92) & (lb <= 114),
        # Dusk/day warm amber/orange decal (`Lab_b <= 175` separates from bright yellow grass flowers).
        "orange": (hh >= 6) & (hh <= 23) & (ss >= 112) & (vv >= 135) & (la >= 142) & (lb >= 153) & (lb <= 176),
    }


def _range_applies_to_lighting(rng: TileColorRange, lighting_mode: str) -> bool:
    return rng.lighting == "any" or rng.lighting == lighting_mode


def _match_single_style_mask(
    bgr: Frame,
    hsv: Frame,
    lab: Frame | None,
    style: SingleTileStyle,
    hud_free: MaskBool,
    calibration: PathLabCalibration | None = None,
    lighting_mode: str = "day_dusk",
) -> Frame:
    h, w = bgr.shape[:2]
    scale = (h * w) / (720.0 * 1280.0)
    sx = w / 1280.0

    core_bool = np.zeros((h, w), dtype=bool)
    for rng in style.ranges:
        if _range_applies_to_lighting(rng, lighting_mode):
            core_bool |= rng.match(hsv, bgr)
    core_bool &= hud_free

    if calibration is not None and calibration.style_name == style.name and lab is not None:
        l_ch = lab[:, :, 0].astype(np.int16)
        a_ch = lab[:, :, 1].astype(np.int16)
        b_ch = lab[:, :, 2].astype(np.int16)
        hh_u8 = hsv[:, :, 0]
        ss_u8 = hsv[:, :, 1]
        vv_u8 = hsv[:, :, 2]
        active_ranges = [rng for rng in style.ranges if _range_applies_to_lighting(rng, lighting_mode)]
        active_s_max = max((rng.s_max for rng in active_ranges), default=255)
        active_s_min = min((rng.s_min for rng in active_ranges), default=0)
        b_i16 = bgr[:, :, 0].astype(np.int16)
        g_i16 = bgr[:, :, 1].astype(np.int16)
        r_i16 = bgr[:, :, 2].astype(np.int16)
        # Gate HSV cross-time false matches against live b_ref, and extend smoothly in Lab
        # while strictly blocking green foliage, pale low-saturation stone plazas, bright snow, and teal water shadows.
        core_bool &= np.abs(b_ch - int(calibration.b_ref)) <= int(style.lab_b_gate)
        non_water_or_grass = ~(
            ((hh_u8 >= 35) & (hh_u8 <= 102) & (ss_u8 >= 115))
            | ((g_i16 - b_i16) >= 8)
            | (
                (style.name == "urban_asphalt")
                & (vv_u8 >= 108)
                & (ss_u8 <= 58)
                & ((b_i16 - r_i16) >= -6)
                & ((b_i16 - g_i16) >= 6)
            )
        )
        lab_ext = (
            (np.abs(a_ch - int(calibration.a_ref)) <= int(style.lab_a_tol))
            & (np.abs(b_ch - int(calibration.b_ref)) <= int(style.lab_b_tol))
            & (np.abs(l_ch - int(calibration.l_ref)) <= int(style.lab_l_tol))
            & (a_ch >= 126)
            & (ss_u8 >= active_s_min)
            & (ss_u8 <= min(255, active_s_max + 8))
            & non_water_or_grass
            & hud_free
        )
        core_bool |= lab_ext

    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    core_u8 = cv2.morphologyEx(core_bool.astype(np.uint8) * 255, cv2.MORPH_OPEN, k_open)

    # Keep only coherent core segments before growing border/curbstone pixels.
    n0, lab0, st0, _ = cv2.connectedComponentsWithStats(core_u8)
    clean_core = np.zeros_like(core_u8)
    min_core = max(90, int(round(260 * scale)))
    for i in range(1, n0):
        if int(st0[i, cv2.CC_STAT_AREA]) >= min_core:
            clean_core[lab0 == i] = 255

    if style.border_ranges and np.any(clean_core):
        border_bool = np.zeros((h, w), dtype=bool)
        for rng in style.border_ranges:
            if _range_applies_to_lighting(rng, lighting_mode):
                border_bool |= rng.match(hsv, bgr)
        border_bool &= hud_free
        rad = max(9, int(round(style.border_attach_radius_px * sx)) | 1)
        near_core = cv2.dilate(clean_core, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (rad, rad))) > 0
        combined = ((clean_core > 0) | (border_bool & near_core)).astype(np.uint8) * 255
    else:
        combined = clean_core

    k_close = cv2.getStructuringElement(cv2.MORPH_RECT, (9, 9))
    combined = cv2.morphologyEx(combined, cv2.MORPH_CLOSE, k_close)

    n1, lab1, st1, _ = cv2.connectedComponentsWithStats(combined)
    out = np.zeros_like(combined)
    min_area = max(500, int(round(1800 * scale)))
    for i in range(1, n1):
        if int(st1[i, cv2.CC_STAT_AREA]) >= min_area:
            out[lab1 == i] = 255

    if style.fill_holes:
        out = _fill_enclosed_holes(out, max_hole_area=max(2000, int(round(8500 * scale))))
    return out


def calibrate_path_lab_anchor(
    frame: Frame | None,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
) -> PathLabCalibration | None:
    """Sample live CIE Lab `(L, a, b)` of the active road surface near the player's feet."""
    if frame is None or frame.ndim != 3 or not frame.size:
        return None
    resolved = resolve_path_preset(preset)
    h, w = frame.shape[:2]
    bgr = frame[:, :, :3]
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    lighting_mode = detect_ambient_lighting_mode(bgr, hsv)
    hud_free = build_path_hud_mask(h, w) == 0
    player_free = build_player_sprite_mask(h, w) == 0

    # Exclude vibrant road markers so they never skew the road Lab median.
    marker_masks = _raw_marker_color_masks(bgr, hsv, lab, lighting_mode=lighting_mode)
    non_marker = ~(marker_masks["pink"] | marker_masks["blue"] | marker_masks["orange"])

    sx, sy = w / 1280.0, h / 720.0
    ox = int(round(origin_xy[0] * sx))
    oy = int(round(origin_xy[1] * sy))
    yy, xx = np.ogrid[:h, :w]
    near = ((xx - ox) ** 2 + (yy - oy) ** 2) <= float((185.0 * max(sx, sy)) ** 2)

    best_style: SingleTileStyle | None = None
    best_pts: MaskBool | None = None
    best_count = 0
    for style in resolved.path_styles:
        seed = np.zeros((h, w), dtype=bool)
        for rng in style.ranges:
            if _range_applies_to_lighting(rng, lighting_mode):
                seed |= rng.match(hsv, bgr)
        pts = seed & hud_free & player_free & non_marker & near
        cnt = int(np.count_nonzero(pts))
        if cnt > best_count:
            best_count = cnt
            best_style = style
            best_pts = pts

    min_pts = max(80, int(round(180 * sx * sy)))
    if best_style is None or best_pts is None or best_count < min_pts:
        return None

    ys, xs = np.nonzero(best_pts)
    keep = max(1, int(round(CALIBRATION_NEAREST_PX * sx * sy)))
    if ys.size > keep:
        d2 = (xs.astype(np.int64) - ox) ** 2 + (ys.astype(np.int64) - oy) ** 2
        nearest = np.argpartition(d2, keep - 1)[:keep]
        ys, xs = ys[nearest], xs[nearest]

    samples = lab[ys, xs]
    return PathLabCalibration(
        l_ref=int(round(float(np.median(samples[:, 0])))),
        a_ref=int(round(float(np.median(samples[:, 1])))),
        b_ref=int(round(float(np.median(samples[:, 2])))),
        style_name=best_style.name,
    )


def _estimate_arrow_direction(cnt: Frame, cx: float, cy: float) -> str | None:
    """Estimate cardinal pointing direction of a triangular/chevron arrow contour."""
    pts = cnt.reshape(-1, 2).astype(np.float64)
    if pts.shape[0] < 3:
        return None
    # The sharpest vertex (furthest from centroid) of an isosceles arrow points toward its tip.
    dx = pts[:, 0] - cx
    dy = pts[:, 1] - cy
    d2 = dx * dx + dy * dy
    tip_idx = int(np.argmax(d2))
    tx, ty = float(dx[tip_idx]), float(dy[tip_idx])
    if math.hypot(tx, ty) < 3.0:
        return None
    if abs(tx) >= abs(ty):
        return "right" if tx > 0.0 else "left"
    return "down" if ty > 0.0 else "up"


def detect_road_markers(
    frame: Frame,
    road_mask: Frame,
    *,
    marker_filter: RoadMarkerFilter | None = None,
    exclude_player: bool = True,
) -> list[RoadMarker]:
    """Detect colored road decals (`arrow`, `double_arrow`, `star` in `pink`, `blue`, `orange`).

    Markers are strictly gated to lie inside `road_mask` so grass yellow flowers, off-road
    decorations, and player sprites never generate false positives.
    """
    if frame is None or frame.ndim != 3 or road_mask is None or not np.any(road_mask):
        return []

    h, w = frame.shape[:2]
    scale = (h * w) / (720.0 * 1280.0)
    sx = w / 1280.0
    bgr = frame[:, :, :3]
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB)
    lighting_mode = detect_ambient_lighting_mode(bgr, hsv)

    hud_free = build_path_hud_mask(h, w) == 0
    pfree = (build_player_sprite_mask(h, w, include_handheld=True) == 0) if exclude_player else np.ones((h, w), dtype=bool)
    on_road = (cv2.dilate(road_mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) > 0) & hud_free & pfree

    raw_colors = _raw_marker_color_masks(bgr, hsv, lab, lighting_mode=lighting_mode)
    allowed_colors = set(marker_filter.colors) if marker_filter is not None else {"pink", "blue", "orange"}
    allowed_shapes = set(marker_filter.shapes) if marker_filter is not None else {"arrow", "double_arrow", "star"}

    min_blob_area = max(75, int(round(115 * scale)))
    max_blob_area = max(min_blob_area + 1, int(round(2400 * scale)))
    min_side = max(8, int(round(10 * sx)))
    max_side = max(min_side + 1, int(round(72 * sx)))

    blobs: list[dict[str, Any]] = []
    k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
    for cname, cmask in raw_colors.items():
        if cname not in allowed_colors:
            continue
        # Close blue slightly wider to heal specular rims on translucent sky-blue decals over red brick.
        k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5) if cname == "blue" else (3, 3))
        u8 = cv2.morphologyEx((cmask & on_road).astype(np.uint8) * 255, cv2.MORPH_OPEN, k_open)
        u8 = cv2.morphologyEx(u8, cv2.MORPH_CLOSE, k_close)
        num, labels, stats, cents = cv2.connectedComponentsWithStats(u8, connectivity=8)
        for lbl in range(1, num):
            area = int(stats[lbl, cv2.CC_STAT_AREA])
            bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
            bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
            if not (min_blob_area <= area <= max_blob_area and min_side <= bw <= max_side and min_side <= bh <= max_side):
                continue
            if max(bw, bh) > 2.15 * max(1, min(bw, bh)):
                continue
            cx, cy = float(cents[lbl][0]), float(cents[lbl][1])
            ix, iy = min(w - 1, max(0, int(round(cx)))), min(h - 1, max(0, int(round(cy))))
            if road_mask[iy, ix] == 0:
                continue
            comp_u8 = (labels == lbl).astype(np.uint8) * 255
            cnts, _ = cv2.findContours(comp_u8, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
            if not cnts:
                continue
            cnt = max(cnts, key=cv2.contourArea)
            c_area = float(cv2.contourArea(cnt))
            if c_area < 65.0 * scale:
                continue
            peri = float(cv2.arcLength(cnt, True))
            hull = cv2.convexHull(cnt)
            hull_a = float(cv2.contourArea(hull))
            sol = c_area / hull_a if hull_a > 1.0 else 0.0
            # Reject hollow lane-border frames (e.g. overlapping-corner concave diamond outlines).
            if sol < 0.58:
                continue
            tri_a, _ = cv2.minEnclosingTriangle(cnt.astype(np.float32))
            tri_fill = c_area / tri_a if tri_a > 1.0 else 1.0
            circ = (4.0 * math.pi * c_area / (peri * peri)) if peri > 1.0 else 0.0
            blobs.append(
                {
                    "color": cname,
                    "cx": cx,
                    "cy": cy,
                    "x": int(stats[lbl, cv2.CC_STAT_LEFT]),
                    "y": int(stats[lbl, cv2.CC_STAT_TOP]),
                    "w": bw,
                    "h": bh,
                    "area": area,
                    "sol": sol,
                    "tri_fill": tri_fill,
                    "circ": circ,
                    "cnt": cnt,
                }
            )

    # Pair adjacent twin same-color triangular halves into `double_arrow`.
    used: set[int] = set()
    markers: list[RoadMarker] = []
    min_pair_dx, max_pair_dx = 14.0 * sx, 54.0 * sx
    min_pair_dy, max_pair_dy = 12.0 * sx, 44.0 * sx
    align_tol = 11.0 * sx

    for i, bi in enumerate(blobs):
        if i in used:
            continue
        best_j: int | None = None
        best_dist = 1e9
        best_axis = "h"
        for j in range(i + 1, len(blobs)):
            if j in used:
                continue
            bj = blobs[j]
            if bi["color"] != bj["color"]:
                continue
            dx = abs(bi["cx"] - bj["cx"])
            dy = abs(bi["cy"] - bj["cy"])
            area_ratio = min(bi["area"], bj["area"]) / float(max(1, max(bi["area"], bj["area"])))
            if area_ratio < 0.50:
                continue
            horiz_pair = min_pair_dx <= dx <= max_pair_dx and dy <= align_tol
            vert_pair = min_pair_dy <= dy <= max_pair_dy and dx <= align_tol
            if not (horiz_pair or vert_pair):
                continue
            # Double-arrow halves are triangles (higher tri_fill than 5-pointed stars).
            if min(bi["tri_fill"], bj["tri_fill"]) < 0.56:
                continue
            dist = math.hypot(dx, dy)
            if dist < best_dist:
                best_dist = dist
                best_j = j
                best_axis = "h" if horiz_pair else "v"

        if best_j is not None:
            bj = blobs[best_j]
            used.add(i)
            used.add(best_j)
            if "double_arrow" not in allowed_shapes:
                continue
            x0 = min(bi["x"], bj["x"])
            y0 = min(bi["y"], bj["y"])
            x1 = max(bi["x"] + bi["w"], bj["x"] + bj["w"])
            y1 = max(bi["y"] + bi["h"], bj["y"] + bj["h"])
            # Vote pointing direction from both twin contours along the pair axis.
            d1 = _estimate_arrow_direction(bi["cnt"], bi["cx"], bi["cy"])
            d2 = _estimate_arrow_direction(bj["cnt"], bj["cx"], bj["cy"])
            direction = d1 if d1 == d2 else (d1 or d2)
            if best_axis == "h" and direction not in ("left", "right"):
                direction = d2 if d2 in ("left", "right") else direction
            elif best_axis == "v" and direction not in ("up", "down"):
                direction = d2 if d2 in ("up", "down") else direction
            markers.append(
                RoadMarker(
                    shape="double_arrow",
                    color=bi["color"],
                    center_xy=(0.5 * (bi["cx"] + bj["cx"]), 0.5 * (bi["cy"] + bj["cy"])),
                    bbox=(x0, y0, x1 - x0, y1 - y0),
                    area_px=bi["area"] + bj["area"],
                    direction=direction,
                    confidence=0.95,
                )
            )
        else:
            used.add(i)
            # 5-pointed stars fill much less of their minimum enclosing triangle than arrows:
            # plump rounded game stars sit at `tri_fill <= 0.61, sol >= 0.78`, while sharper
            # 5-pointed stars sit at `tri_fill <= 0.50, sol >= 0.62`.
            is_star = (
                (bi["tri_fill"] <= 0.61 and bi["sol"] >= 0.78 and bi["circ"] >= 0.44)
                or (bi["tri_fill"] <= 0.50 and bi["sol"] >= 0.62 and bi["circ"] >= 0.40)
            )
            shape = "star" if is_star else "arrow"
            if shape not in allowed_shapes:
                continue
            direction = None if is_star else _estimate_arrow_direction(bi["cnt"], bi["cx"], bi["cy"])
            markers.append(
                RoadMarker(
                    shape=shape,
                    color=bi["color"],
                    center_xy=(bi["cx"], bi["cy"]),
                    bbox=(bi["x"], bi["y"], bi["w"], bi["h"]),
                    area_px=bi["area"],
                    direction=direction,
                    confidence=0.90 if is_star else 0.88,
                )
            )

    markers.sort(key=lambda m: (m.center_xy[1], m.center_xy[0]))
    return markers


_PATH_SEG_CACHE: list[tuple[Any, tuple[Frame, Frame, tuple[RoadMarker, ...]]]] = []
_PATH_SEG_CACHE_SIZE = 3


def segment_path_and_markers(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    detect_markers_always: bool = False,
) -> tuple[Frame, Frame, tuple[RoadMarker, ...]]:
    """Segment `(path_mask, task_marker_mask, road_markers)` from `frame`.

    - `path_mask`: uint8 (`0`/`255`) solid continuous paved road mask (1/2/3-tile widths, borders,
      curbstones, and interior marker holes filled).
    - `task_marker_mask`: uint8 (`0`/`255`) task-spot / functional marker mask matching the active
      `preset.task_mode` (`"tile"` or `"road_marker"`).
    - `road_markers`: detected `RoadMarker` instances when `task_mode == "road_marker"` or
      `detect_markers_always=True`.
    """
    resolved = resolve_path_preset(preset)
    key: Any = None
    try:
        key = (
            frame.shape,
            frame.dtype.str,
            zlib.crc32(np.ascontiguousarray(frame)),
            resolved,
            calibration,
            bool(detect_markers_always),
        )
    except Exception:
        key = None
    if key is not None:
        for cached_key, cached_val in _PATH_SEG_CACHE:
            if cached_key == key:
                return cached_val

    h, w = frame.shape[:2]
    scale = (h * w) / (720.0 * 1280.0)
    bgr = frame[:, :, :3]
    hsv = cv2.cvtColor(bgr, cv2.COLOR_BGR2HSV)
    lighting_mode = detect_ambient_lighting_mode(bgr, hsv)
    lab = cv2.cvtColor(bgr, cv2.COLOR_BGR2LAB) if calibration is not None else None
    hud_free = build_path_hud_mask(h, w) == 0

    path_mask = np.zeros((h, w), dtype=np.uint8)
    for style in resolved.path_styles:
        sm = _match_single_style_mask(
            bgr,
            hsv,
            lab,
            style,
            hud_free,
            calibration=calibration,
            lighting_mode=lighting_mode,
        )
        path_mask = cv2.bitwise_or(path_mask, sm)

    if len(resolved.path_styles) > 1 and np.any(path_mask):
        path_mask = cv2.morphologyEx(
            path_mask,
            cv2.MORPH_CLOSE,
            cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7)),
        )
        path_mask = _fill_enclosed_holes(path_mask, max_hole_area=max(2000, int(round(8500 * scale))))

    markers: tuple[RoadMarker, ...] = ()
    task_mask = np.zeros((h, w), dtype=np.uint8)
    if resolved.task_mode == "road_marker" or detect_markers_always:
        found = detect_road_markers(
            frame,
            path_mask,
            marker_filter=resolved.marker_filter if resolved.task_mode == "road_marker" else None,
        )
        markers = tuple(found)
        if resolved.task_mode == "road_marker":
            for mk in found:
                x, y, bw, bh = mk.bbox
                cv2.rectangle(task_mask, (x, y), (x + bw, y + bh), (255.0,), thickness=-1)
    elif resolved.task_mode == "tile" and resolved.task_ranges:
        pfree = build_player_sprite_mask(h, w) == 0
        t_bool = np.zeros((h, w), dtype=bool)
        for rng in resolved.task_ranges:
            t_bool |= rng.match(hsv, bgr)
        t_bool &= hud_free & pfree & (path_mask == 0)
        k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
        k_close = cv2.getStructuringElement(cv2.MORPH_RECT, (7, 7))
        raw_t = cv2.morphologyEx(t_bool.astype(np.uint8) * 255, cv2.MORPH_OPEN, k_open)
        raw_t = cv2.morphologyEx(raw_t, cv2.MORPH_CLOSE, k_close)
        n_t, lab_t, st_t, _ = cv2.connectedComponentsWithStats(raw_t)
        min_a = max(60, int(round(resolved.task_min_component_area * scale)))
        max_a = max(min_a + 1, int(round(resolved.task_max_component_area * scale)))
        for lbl in range(1, n_t):
            area = int(st_t[lbl, cv2.CC_STAT_AREA])
            if min_a <= area <= max_a:
                task_mask[lab_t == lbl] = 255

    path_mask.flags.writeable = False
    task_mask.flags.writeable = False
    result = (path_mask, task_mask, markers)
    if key is not None:
        _PATH_SEG_CACHE.insert(0, (key, result))
        del _PATH_SEG_CACHE[_PATH_SEG_CACHE_SIZE:]
    return result


def _bridge_player_sprite_gap(
    mask: Frame,
    *,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
) -> Frame:
    """Bridge a 1-wide road cleanly across the player's own occluded sprite box `(y=oy-165..oy+15)`.

    On 1-tile-wide roads (~60-95 px), the 3D character's hat/torso (~70 px wide, ~165 px tall) can
    completely sever the road into an above-head segment and a below-feet segment. Whenever real
    road pixels touch BOTH just above the head AND near the feet in the same vertical column,
    bridging across the sprite silhouette prevents `isolate_active_road_component` from dropping
    the upper road and prevents false `at_dead_end` / `lost_road` triggers.
    """
    if mask is None or not np.any(mask):
        return mask
    h, w = mask.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    ox = int(round(origin_xy[0] * sx))
    oy = int(round(origin_xy[1] * sy))

    col_hw = max(24, int(round(165 * sx)))
    x0, x1 = max(0, ox - col_hw), min(w, ox + col_hw)
    # Above-head band (`y = oy-195..oy-115`) & near-feet band (`y = oy-30..oy+85`)
    top_y0, top_y1 = max(0, oy - int(round(195 * sy))), max(0, oy - int(round(115 * sy)))
    bot_y0, bot_y1 = max(0, oy - int(round(30 * sy))), min(h, oy + int(round(85 * sy)))
    if x1 <= x0 or top_y1 <= top_y0 or bot_y1 <= bot_y0:
        return mask

    bot_patch = mask[bot_y0:bot_y1, x0:x1]
    min_px = max(40, int(round(140 * sx * sy)))
    if int(np.count_nonzero(bot_patch)) < min_px:
        return mask

    bys, bxs = np.nonzero(bot_patch)
    # Lock onto the road column closest to `ox` near the feet, then inspect strictly above that column.
    bot_cx = float(x0) + float(np.median(bxs))
    align_hw = max(24, int(round(75 * sx)))
    tx0, tx1 = max(0, int(round(bot_cx - align_hw))), min(w, int(round(bot_cx + align_hw)))
    if tx1 <= tx0:
        return mask
    top_patch = mask[top_y0:top_y1, tx0:tx1]
    if int(np.count_nonzero(top_patch)) < min_px:
        return mask

    tys, txs = np.nonzero(top_patch)
    top_cx = float(tx0) + float(np.median(txs))
    # Require tight horizontal column alignment (`<= 65 px`) so an unrelated offset patch is never bridged.
    if abs(top_cx - bot_cx) > 65.0 * sx:
        return mask

    top_y = int(top_y0 + int(np.percentile(tys, 85)))
    bot_y = int(bot_y0 + int(np.percentile(bys, 15)))
    if bot_y <= top_y:
        return mask

    top_w = float(np.percentile(txs, 90) - np.percentile(txs, 10))
    bot_w = float(np.percentile(bxs, 90) - np.percentile(bxs, 10))
    bridge_w = max(24, min(int(round(92 * sx)), int(round(0.5 * (top_w + bot_w)))))
    out = mask.copy()
    cv2.line(
        out,
        (int(round(top_cx)), top_y),
        (int(round(bot_cx)), bot_y),
        (255.0,),
        thickness=max(16, bridge_w),
    )
    return out


def isolate_active_road_component(
    path_mask: Frame,
    *,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
    max_attach_dist_px: float = 135.0,
) -> Frame:
    """Keep only the connected road component under/nearest the player's standing tile.

    Prevents parallel neighboring roads or distant roof/stone clutter from polluting road width,
    centerline (`rail_x`), skew estimation, or 90-degree corner turn direction, while bridging
    vertical player-sprite occlusion on narrow 1-tile roads so the road ahead of the head is
    never severed from the road under the feet.
    """
    if path_mask is None or not np.any(path_mask):
        return np.zeros_like(path_mask) if path_mask is not None else np.zeros((1, 1), dtype=np.uint8)
    h, w = path_mask.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    ox = int(round(origin_xy[0] * sx))
    oy = int(round(origin_xy[1] * sy))

    grouped_mask = _bridge_player_sprite_gap(path_mask, origin_xy=origin_xy)
    num, labels, stats, _ = cv2.connectedComponentsWithStats(grouped_mask, connectivity=8)
    if num <= 2:
        return path_mask.copy()

    # Keep ALL road components touching the player's sprite/foot neighborhood (including just above
    # the head for 1-wide roads) while staying strictly inside the player's column to reject far parallel roads.
    foot_r_x = max(20, int(round(88 * sx)))
    foot_r_y = max(18, int(round(76 * sy)))
    patch = labels[
        max(0, oy - int(round(120 * sy))) : min(h, oy + foot_r_y),
        max(0, ox - foot_r_x) : min(w, ox + foot_r_x),
    ]
    nonzero = patch[patch > 0]
    if nonzero.size > 0:
        keep_lbls = np.unique(nonzero)
        lut = np.zeros(num, dtype=np.uint8)
        lut[keep_lbls] = 255
        return cv2.bitwise_and(lut[labels], path_mask)

    # Fallback: closest road component within `max_attach_dist_px` of `(ox, oy)`.
    max_d = max_attach_dist_px * max(sx, sy)
    best_lbl: int | None = None
    best_d = 1e9
    for lbl in range(1, num):
        if int(stats[lbl, cv2.CC_STAT_AREA]) < 150:
            continue
        ys, xs = np.nonzero(labels == lbl)
        d2 = (xs.astype(np.float64) - ox) ** 2 + (ys.astype(np.float64) - oy) ** 2
        min_d = math.sqrt(float(np.min(d2)))
        if min_d <= max_d and min_d < best_d:
            best_d = min_d
            best_lbl = lbl
    if best_lbl is None:
        return path_mask.copy()
    return cv2.bitwise_and(np.where(labels == best_lbl, np.uint8(255), np.uint8(0)), path_mask)


def estimate_path_skew_deg(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
) -> float | None:
    """Estimate signed horizontal camera yaw skew (`[-45, +45]` deg) from active road polygon edges."""
    path_mask, _, _ = segment_path_and_markers(frame, preset=preset, calibration=calibration)
    active = isolate_active_road_component(path_mask, origin_xy=origin_xy)
    h, w = active.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    ox = float(origin_xy[0]) * sx
    oy = float(origin_xy[1]) * sy
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)

    y0, y1 = max(0, int(round(h * 0.14))), min(h, int(round(h * 0.96)))
    x0, x1 = max(0, int(round(w * 0.05))), min(w, int(round(w * 0.95)))
    band = np.zeros_like(active)
    band[y0:y1, x0:x1] = active[y0:y1, x0:x1]
    if int(np.count_nonzero(band)) < int(round(420 * sx * sy)):
        return None

    contours, _ = cv2.findContours(band, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    sum_cos4 = 0.0
    sum_sin4 = 0.0
    total_len = 0.0
    min_seg = max(16.0, 24.0 * sx)
    for cnt in contours:
        if float(cv2.contourArea(cnt)) < 400.0 * sx * sy:
            continue
        pts = cnt.reshape(-1, 2).astype(np.float32)
        g_pts = np.empty_like(pts)
        g_pts[:, 0] = (pts[:, 0] - ox) / max(sx, 1e-6)
        g_pts[:, 1] = ((pts[:, 1] - oy) / max(sy, 1e-6)) / foreshorten
        poly = cv2.approxPolyDP(g_pts, epsilon=4.5, closed=True).reshape(-1, 2)
        if len(poly) < 3:
            continue
        for idx in range(len(poly)):
            p0 = poly[idx]
            p1 = poly[(idx + 1) % len(poly)]
            dx = float(p1[0] - p0[0])
            dy = float(p1[1] - p0[1])
            seg_len = math.hypot(dx, dy)
            if seg_len < min_seg:
                continue
            ang4 = 4.0 * math.atan2(dy, dx)
            sum_cos4 += seg_len * math.cos(ang4)
            sum_sin4 += seg_len * math.sin(ang4)
            total_len += seg_len

    if total_len < 30.0 or math.hypot(sum_cos4, sum_sin4) < 0.15 * total_len:
        return None
    return float(math.degrees(0.25 * math.atan2(sum_sin4, sum_cos4)))


def smooth_active_path_corridor(
    active_mask: Frame,
    *,
    origin_xy: tuple[int, int] | None = PLAYER_TILE_CENTER_XY,
) -> Frame:
    """Merge consecutive Z-bends / staircase turns into a smooth wide diagonal or cardinal corridor.

    Applies sprite-gap bridging (preserving narrow 1-tile roads under the character's head/torso)
    + foreshortening-matched ~1.55-tile morphological closing + Gaussian envelope smoothing at
    quarter resolution (`320x180`), and unions the raw `active_mask` back in so thin 1-wide roads
    are never eroded away by Gaussian smoothing.
    """
    if active_mask is None or not np.any(active_mask):
        return np.zeros_like(active_mask) if active_mask is not None else np.zeros((1, 1), dtype=np.uint8)
    h, w = active_mask.shape[:2]
    src = _bridge_player_sprite_gap(active_mask, origin_xy=origin_xy) if origin_xy is not None else active_mask
    qw, qh = max(1, w // 4), max(1, h // 4)
    sx4, sy4 = qw / 320.0, qh / 180.0
    small = cv2.resize(src, (qw, qh), interpolation=cv2.INTER_AREA)
    small = np.where(small >= 80, np.uint8(255), np.uint8(0))
    kw = max(7, int(round(37 * sx4)) | 1)
    kh = max(7, int(round(33 * sy4)) | 1)
    closed = cv2.morphologyEx(small, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (kw, kh)))
    blurred = cv2.GaussianBlur(closed, (0, 0), sigmaX=max(1.5, 6.5 * sx4), sigmaY=max(1.5, 5.5 * sy4))
    sm_small = np.where(blurred >= 112, np.uint8(255), np.uint8(0))
    sm_full = cv2.resize(sm_small, (w, h), interpolation=cv2.INTER_NEAREST)
    return cv2.bitwise_or(sm_full, src)


def _wrap_deg_180(deg: float) -> float:
    return float(((deg + 180.0) % 360.0) - 180.0)


def _estimate_corridor_heading_deg(
    smooth: Frame,
    *,
    ox: float,
    oy: float,
    sx: float,
    sy: float,
    anchor_x: float,
    max_top_dy_ref: int = -245,
    max_bot_dy_ref: int = 115,
) -> float | None:
    """Estimate signed travel-axis heading error (`+` = leans right, `-` = leans left) of `smooth`.

    Uses a robust Theil-Sen median slope over uniform-width corridor slices so:
    - Straight tilted roads (`±5°..±48°`) report their exact angle off screen UP (`0°`);
    - Consecutive Z-bend staircases fused into a wide diagonal corridor report the smooth corridor's
      travel direction (zero jitter from 90° individual tile teeth);
    - Perpendicular 90° L/T-turn horizontal bars (`width > 1.38 * base_w`) are automatically excluded
      so approaching a corner never twists the camera prematurely.
    """
    h, w = smooth.shape[:2]
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)
    c0 = max(0, int(round(ox - 420.0 * sx)))
    c1 = min(w, int(round(ox + 420.0 * sx)))
    r0 = max(0, int(round(oy + max_top_dy_ref * sy)))
    r1 = min(h, int(round(oy + max_bot_dy_ref * sy)))
    step_r = max(2, int(round(4.0 * sy)))
    min_rw = MIN_ROAD_RUN_WIDTH_PX * sx
    max_rw = 560.0 * sx
    gap_tol = max(3, int(round(6.0 * sx)))

    raw_rows: list[tuple[float, float, float]] = []
    for row in range(r0, r1, step_r):
        xs = np.flatnonzero(smooth[row, c0:c1])
        if xs.size < max(8, int(round(12.0 * sx))):
            continue
        splits = np.flatnonzero(np.diff(xs) > gap_tol) + 1
        best_c: float | None = None
        best_w = 0.0
        best_d = 1e9
        for run in np.split(xs, splits):
            rw = float(run[-1] - run[0] + 1)
            if rw < min_rw or rw > max_rw:
                continue
            if int(run[0]) <= 0 and int(run[-1]) >= (c1 - c0) - 1:
                continue
            rc = float(c0) + 0.5 * float(run[0] + run[-1])
            dist = abs(rc - float(anchor_x))
            if dist < best_d:
                best_d = dist
                best_c = rc
                best_w = rw
        if best_c is not None:
            raw_rows.append((float(row), best_c, best_w))

    if len(raw_rows) < 6:
        return None

    widths = np.array([item[2] for item in raw_rows], dtype=np.float32)
    base_w = float(np.percentile(widths, 35))
    lo_w = 0.55 * base_w
    hi_w = 1.38 * base_w
    clean = [(ry, rx) for ry, rx, rw in raw_rows if lo_w <= rw <= hi_w]
    if len(clean) < 6:
        return None

    # Keep the contiguous centerline segment closest to the player's standing row `oy` so an
    # unrelated horizontal side arm or split never skews the slope.
    jump_cap = max(36.0 * sx, 0.42 * base_w)
    segments: list[list[tuple[float, float]]] = [[clean[0]]]
    for pt in clean[1:]:
        prev_y, prev_x = segments[-1][-1]
        if abs(pt[1] - prev_x) > jump_cap or abs(pt[0] - prev_y) > 48.0 * sy:
            segments.append([pt])
        else:
            segments[-1].append(pt)
    best_seg = max(
        segments,
        key=lambda seg: (
            len(seg) >= 6,
            (seg[-1][0] - seg[0][0]) / max(sy, 1e-6)
            - 0.35 * min(abs(p[0] - oy) / max(sy, 1e-6) for p in seg),
        ),
    )
    if len(best_seg) < 6 or (best_seg[-1][0] - best_seg[0][0]) < 55.0 * sy:
        return None

    # Rectify 3D top-down camera perspective convergence (`y_vp = -900` in canonical 720p,
    # calibrated from real parallel multi-lane captures) so lateral off-center placement (`x != ox`)
    # NEVER injects a fake clockwise/counterclockwise yaw lean into the heading servo!
    y_vp = -900.0 * sy
    vp_depth = max(1.0, float(oy) - y_vp)
    min_dy = 38.0 * sy
    slopes: list[float] = []
    n_pts = len(best_seg)
    stride = max(1, n_pts // 28)
    sampled = best_seg[::stride]
    if sampled[-1] != best_seg[-1]:
        sampled.append(best_seg[-1])
    for i in range(len(sampled)):
        yi, xi = sampled[i]
        xi_rect = float(ox) + (xi - float(ox)) * (vp_depth / max(1.0, yi - y_vp))
        for j in range(i + 1, len(sampled)):
            yj, xj = sampled[j]
            dy_px = yj - yi
            if dy_px < min_dy:
                continue
            xj_rect = float(ox) + (xj - float(ox)) * (vp_depth / max(1.0, yj - y_vp))
            dx_world = (xi_rect - xj_rect) / max(sx, 1e-6)
            dfwd_world = (dy_px / max(sy, 1e-6)) / foreshorten
            slopes.append(dx_world / max(dfwd_world, 1e-6))
    if not slopes:
        return None
    ang = math.degrees(math.atan2(float(np.median(slopes)), 1.0))
    return round(float(ang), 1) if abs(ang) <= 52.0 else None


def observe_path_forward_view(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
    detect_markers: bool = False,
    ignore_back_side: str | None = None,
    steps_since_turn: int = 99,
    last_turn_deg: float = 0.0,
    precomputed_path_mask: Frame | None = None,
    compute_skew: bool = True,
) -> ForwardPathView:
    """Analyze the active paved road & merged diagonal Z-corridor around the player."""
    if precomputed_path_mask is not None and not detect_markers:
        path_mask = precomputed_path_mask
        markers: tuple[RoadMarker, ...] = ()
    else:
        path_mask, _, markers = segment_path_and_markers(
            frame,
            preset=preset,
            calibration=calibration,
            detect_markers_always=detect_markers,
        )
    active = isolate_active_road_component(path_mask, origin_xy=origin_xy)
    h, w = active.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    scale = sx * sy
    ox = int(round(origin_xy[0] * sx))
    oy = int(round(origin_xy[1] * sy))
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)

    # Trim the rear incoming side-leg right after a turn (`steps_since_turn <= 1`) BEFORE corridor
    # smoothing so tight 1-tile Z-bends / U-bends never fuse the incoming leg with the next arm ahead.
    active_for_smooth = active
    if steps_since_turn <= 1 and ignore_back_side in ("left", "right"):
        active_for_smooth = active.copy()
        y_cut = max(0, oy - int(round((48 if steps_since_turn <= 0 else 8) * sy)))
        if ignore_back_side == "right":
            x_cut = min(w, ox + int(round(62 * sx)))
            active_for_smooth[y_cut:, x_cut:] = 0
        else:
            x_cut = max(0, ox - int(round(62 * sx)))
            active_for_smooth[y_cut:, :x_cut] = 0
    smooth = smooth_active_path_corridor(active_for_smooth, origin_xy=origin_xy)

    sprite = build_player_sprite_mask(h, w, include_handheld=False) > 0
    path_free = (active > 0) & (~sprite)

    # Under-foot ratio inside the canonical player cell (evaluated on smoothed corridor so Z-notch corners stay solid).
    chw, chh = int(round(CENTER_CELL_HALF_SIZE[0] * sx)), int(round(CENTER_CELL_HALF_SIZE[1] * sy))
    foot_box = smooth[max(0, oy - chh) : min(h, oy + chh), max(0, ox - chw) : min(w, ox + chw)]
    under_foot_ratio = float(np.count_nonzero(foot_box)) / float(max(1, foot_box.size))

    # Smoothed wide-corridor row scan: pure-pursuit steering centerline (`steer_x`) & corridor width.
    c0 = max(0, ox - int(round(380 * sx)))
    c1 = min(w, ox + int(round(380 * sx)))
    min_rw = MIN_ROAD_RUN_WIDTH_PX * sx
    max_rw = 560.0 * sx

    def _scan_smooth_band(dy0_ref: int, dy1_ref: int) -> tuple[list[float], list[float], list[float]]:
        r0 = max(0, oy + int(round(dy0_ref * sy)))
        r1 = min(h, oy + int(round(dy1_ref * sy)))
        ys_out: list[float] = []
        centers: list[float] = []
        widths: list[float] = []
        step_r = max(1, int(round(3 * sy)))
        for row in range(r0, r1, step_r):
            xs = np.flatnonzero(smooth[row, c0:c1])
            if xs.size < max(8, int(round(12 * sx))):
                continue
            splits = np.flatnonzero(np.diff(xs) > max(3, int(round(6 * sx)))) + 1
            best_c: float | None = None
            best_w = 0.0
            best_d = 1e9
            for run in np.split(xs, splits):
                rw = float(run[-1] - run[0] + 1)
                if rw < min_rw or rw > max_rw:
                    continue
                if int(run[0]) <= 0 and int(run[-1]) >= (c1 - c0) - 1:
                    continue
                rc = float(c0) + 0.5 * float(run[0] + run[-1])
                dist = abs(rc - float(ox))
                if dist < best_d:
                    best_d = dist
                    best_c = rc
                    best_w = rw
            if best_c is not None:
                ys_out.append(float(row))
                centers.append(best_c)
                widths.append(best_w)
        return (ys_out, centers, widths)

    near_y, near_c, near_w = _scan_smooth_band(-75, 85)
    _, look_c, look_w = _scan_smooth_band(-180, -55)
    _, wide_c, wide_w = _scan_smooth_band(-110, 200)

    # Interpolate `foot_x` symmetrically to the exact player standing row `y = oy` over
    # uniform-width road slices (`rw <= 1.38 * base_w`, rejecting horizontal L/Z-turn bars),
    # eliminating both corner pull and asymmetric-band lag on tilted roads.
    foot_x: float | None = None
    if len(near_c) >= 3:
        nw_arr = np.array(near_w, dtype=np.float32)
        base_nw = float(np.percentile(nw_arr, 35))
        uni_near = [
            (ry, rc)
            for ry, rc, rw in zip(near_y, near_c, near_w)
            if rw <= max(base_nw * 1.38, base_nw + 35.0 * sx)
        ]
        if len(uni_near) < 3:
            uni_near = list(zip(near_y, near_c))
        above_pts = [(ry, rc) for ry, rc in uni_near if ry <= float(oy) - 4.0 * sy]
        below_pts = [(ry, rc) for ry, rc in uni_near if ry >= float(oy) + 4.0 * sy]
        if len(above_pts) >= 2 and len(below_pts) >= 2:
            ya = float(np.median([p[0] for p in above_pts]))
            xa = float(np.median([p[1] for p in above_pts]))
            yb = float(np.median([p[0] for p in below_pts]))
            xb = float(np.median([p[1] for p in below_pts]))
            if (yb - ya) >= 12.0 * sy and abs(xb - xa) <= 120.0 * sx:
                foot_x = xa + (xb - xa) * ((float(oy) - ya) / (yb - ya))
        if foot_x is None:
            foot_x = float(np.median([p[1] for p in uni_near]))
    look_x = float(np.median(look_c)) if len(look_c) >= 3 else None

    corridor_width_px = 0.0
    rail_x: float | None = None
    if foot_x is not None and look_x is not None:
        nw_med = float(np.median(near_w))
        lw_med = float(np.median(look_w))
        # Blend pure-pursuit lookahead (60%) with standing center (40%) for smooth diagonal glide.
        rail_x = 0.60 * look_x + 0.40 * foot_x
        corridor_width_px = lw_med if lw_med < 0.72 * nw_med else 0.5 * (nw_med + lw_med)
    elif look_x is not None:
        rail_x = look_x
        corridor_width_px = float(np.median(look_w))
    elif foot_x is not None:
        rail_x = foot_x
        corridor_width_px = float(np.median(near_w))
    elif len(wide_c) >= 3:
        rail_x = float(np.median(wide_c))
        corridor_width_px = float(np.median(wide_w))

    # Also estimate raw un-smoothed tile width & incoming leg center behind feet for 1/2/3-tile L-corners.
    raw_centers: list[float] = []
    raw_widths: list[float] = []
    for row in range(max(0, oy + int(round(36 * sy))), min(h, oy + int(round(125 * sy))), max(1, int(round(3 * sy)))):
        xs = np.flatnonzero(path_free[row, c0:c1])
        if xs.size >= max(10, int(round(12 * sx))):
            splits = np.flatnonzero(np.diff(xs) > max(3, int(round(4 * sx)))) + 1
            best_rc: float | None = None
            best_rw = 0.0
            best_rd = 1e9
            for run in np.split(xs, splits):
                rw = float(run[-1] - run[0] + 1)
                if min_rw <= rw <= MAX_ROAD_RUN_WIDTH_PX * sx:
                    rc = float(c0) + 0.5 * float(run[0] + run[-1])
                    if abs(rc - float(ox)) < best_rd:
                        best_rd = abs(rc - float(ox))
                        best_rc = rc
                        best_rw = rw
            if best_rc is not None:
                raw_centers.append(best_rc)
                raw_widths.append(best_rw)
    behind_raw_x = float(np.median(raw_centers)) if len(raw_centers) >= 3 else None
    road_width_px = float(np.median(raw_widths)) if len(raw_widths) >= 3 else corridor_width_px
    est_tiles = max(1, min(3, int(round(road_width_px / max(1.0, 105.0 * sx))))) if road_width_px > 0 else 0

    # Anchor corridor ray analysis on the road's own local center `(anchor_x, oy)`.
    if look_x is None and behind_raw_x is not None:
        anchor_x = behind_raw_x
    elif look_x is not None and foot_x is not None and float(np.median(look_w)) < 0.70 * float(np.median(near_w)):
        anchor_x = look_x
    elif behind_raw_x is not None and foot_x is not None and abs(foot_x - behind_raw_x) > 0.35 * road_width_px:
        anchor_x = behind_raw_x
    elif foot_x is not None:
        anchor_x = foot_x
    elif rail_x is not None:
        anchor_x = rail_x
    else:
        ys_s, xs_s = np.nonzero(smooth)
        if xs_s.size > 0:
            d2 = ((xs_s - ox) / max(sx, 1e-6)) ** 2 + ((ys_s - oy) / max(sy, 1e-6)) ** 2
            idx_min = int(np.argmin(d2))
            anchor_x = float(xs_s[idx_min]) if d2[idx_min] <= 320.0 ** 2 else float(ox)
        else:
            anchor_x = float(ox)

    # Forward continuity on the smoothed corridor (extending slightly above the player's hat to `oy-195`
    # so narrow 1-wide roads stay solid even if the sprite partially occludes `oy-155..oy-45`).
    half_scan = max(62.0 * sx, min(165.0 * sx, 0.5 * corridor_width_px if corridor_width_px > 0 else 82.0 * sx))
    ax0, ax1 = max(0, int(round(anchor_x - half_scan))), min(w, int(round(anchor_x + half_scan)))
    ay0, ay1 = max(0, oy - int(round(195 * sy))), max(0, oy - int(round(45 * sy)))
    ahead_raw = int(np.count_nonzero(smooth[ay0:ay1, ax0:ax1])) if ax1 > ax0 and ay1 > ay0 else 0
    ahead_path_px = int(round(ahead_raw / max(scale, 1e-6)))

    fy0, fy1 = max(0, oy - int(round(285 * sy))), max(0, oy - int(round(155 * sy)))
    far_raw = int(np.count_nonzero(smooth[fy0:fy1, ax0:ax1])) if ax1 > ax0 and fy1 > fy0 else 0
    far_ahead_path_px = int(round(far_raw / max(scale, 1e-6)))

    narrow_half = max(55.0 * sx, min(95.0 * sx, 0.38 * corridor_width_px if corridor_width_px > 0 else 68.0 * sx))
    nx0, nx1 = max(0, int(round(anchor_x - narrow_half))), min(w, int(round(anchor_x + narrow_half)))
    vfy0, vfy1 = max(0, oy - int(round(300 * sy))), max(0, oy - int(round(205 * sy)))
    very_far_raw = int(np.count_nonzero(smooth[vfy0:vfy1, nx0:nx1])) if nx1 > nx0 and vfy1 > vfy0 else 0
    very_far_straight_px = int(round(very_far_raw / max(scale, 1e-6)))

    # Far-horizon straight check (`y in [105..195]` in 720p, ~2.5-3.5 tiles ahead) detects upcoming
    # corners and dead ends early enough for sprint mode to downshift cleanly BEFORE reaching the bend.
    hy0, hy1 = max(int(round(102 * sy)), oy - int(round(348 * sy))), max(int(round(106 * sy)), oy - int(round(256 * sy)))
    horizon_raw = int(np.count_nonzero(smooth[hy0:hy1, nx0:nx1])) if nx1 > nx0 and hy1 > hy0 else 0
    horizon_straight_px = int(round(horizon_raw / max(scale, 1e-6)))

    # Keep left_turn_px / right_turn_px / turn_dy telemetry for backward compatibility & logging.
    side_margin = max(int(round(105 * sx)), int(round(0.5 * road_width_px + 20.0 * sx)))
    side_span = int(round(280 * sx))
    sy0 = max(0, oy - int(round(265 * sy)))
    sy1_full = min(h, oy + int(round(34 * sy)))
    if steps_since_turn <= 0:
        sy1_back = max(sy0, oy - int(round(48 * sy)))
    elif steps_since_turn == 1:
        sy1_back = max(sy0, oy - int(round(8 * sy)))
    else:
        sy1_back = sy1_full
    sy1_r = sy1_back if ignore_back_side == "right" else sy1_full
    sy1_l = sy1_back if ignore_back_side == "left" else sy1_full

    rx0, rx1 = min(w, int(round(anchor_x)) + side_margin), min(w, int(round(anchor_x)) + side_margin + side_span)
    lx0, lx1 = max(0, int(round(anchor_x)) - side_margin - side_span), max(0, int(round(anchor_x)) - side_margin)
    right_patch = path_free[sy0:sy1_r, rx0:rx1] if rx1 > rx0 and sy1_r > sy0 else None
    left_patch = path_free[sy0:sy1_l, lx0:lx1] if lx1 > lx0 and sy1_l > sy0 else None
    right_raw = int(np.count_nonzero(right_patch)) if right_patch is not None else 0
    left_raw = int(np.count_nonzero(left_patch)) if left_patch is not None else 0
    right_turn_px = int(round(right_raw / max(scale, 1e-6)))
    left_turn_px = int(round(left_raw / max(scale, 1e-6)))

    right_turn_dy: float | None = None
    if right_patch is not None and right_raw >= max(80, int(round(200 * scale))):
        rys = np.nonzero(right_patch)[0]
        right_turn_dy = float((float(np.median(rys)) + float(sy0) - float(oy)) / max(sy, 1e-6))
    left_turn_dy: float | None = None
    if left_patch is not None and left_raw >= max(80, int(round(200 * scale))):
        lys = np.nonzero(left_patch)[0]
        left_turn_dy = float((float(np.median(lys)) + float(sy0) - float(oy)) / max(sy, 1e-6))

    # Outgoing 8-direction / continuous ray analysis on the smoothed wide corridor (`0, ±45, ±90, ±135`).
    incoming_deg: float | None = 180.0
    if steps_since_turn <= 0:
        if 25.0 <= abs(last_turn_deg) < 165.0:
            incoming_deg = _wrap_deg_180(180.0 - float(last_turn_deg))
        elif ignore_back_side == "right":
            incoming_deg = 90.0
        elif ignore_back_side == "left":
            incoming_deg = -90.0

    sh, sw = max(1, h // 2), max(1, w // 2)
    sm_half = cv2.resize(smooth, (sw, sh), interpolation=cv2.INTER_NEAREST)
    ys_h, xs_h = np.nonzero(sm_half)
    corridor_angle_deg: float | None = None
    corridor_arm_dy: float | None = None
    best_ray_px = 0
    fwd_ray_px = 0
    if xs_h.size >= 25:
        gx = (xs_h.astype(np.float32) * 2.0 - float(anchor_x)) / max(sx, 1e-6)
        gy_screen = (ys_h.astype(np.float32) * 2.0 - float(oy)) / max(sy, 1e-6)
        gy = gy_screen / foreshorten
        r = np.hypot(gx, gy)
        theta = np.degrees(np.arctan2(gx, -gy))
        valid = (r >= 82.0) & (r <= 295.0) & (np.abs(theta) <= 152.0)
        if incoming_deg is not None:
            diff_in = np.abs(((theta - incoming_deg + 180.0) % 360.0) - 180.0)
            valid &= diff_in > 42.0
        th_v = theta[valid]
        gy_scr_v = gy_screen[valid]
        if th_v.size >= 20:
            norm_f = 4.0 / max(scale, 1e-6)
            fwd_ray_px = int(round(np.count_nonzero(np.abs(th_v) <= 22.0) * norm_f))
            # Vectorized O(N) 360-bin circular sliding-window histogram (`±22°` half-width).
            bins = np.mod(np.floor(th_v + 180.5).astype(np.int32), 360)
            hist = np.bincount(bins, minlength=360)
            hist2 = np.concatenate((hist, hist, hist))
            csum = np.empty(hist2.size + 1, dtype=np.int32)
            csum[0] = 0
            np.cumsum(hist2, out=csum[1:])
            cand_c = np.arange(-144, 147, 4, dtype=np.int32)
            idx_c = cand_c + 540  # shifted into middle copy `[360..719]`
            counts = csum[idx_c + 23] - csum[idx_c - 22]
            best_i = int(np.argmax(counts))
            best_cnt = int(counts[best_i])
            best_c = float(cand_c[best_i])
            best_ray_px = int(round(best_cnt * norm_f))
            in_best = np.abs(((th_v - best_c + 180.0) % 360.0) - 180.0) <= 25.0
            if np.any(in_best):
                rads = np.radians(th_v[in_best])
                corridor_angle_deg = float(
                    math.degrees(math.atan2(float(np.mean(np.sin(rads))), float(np.mean(np.cos(rads)))))
                )
                corridor_arm_dy = float(np.median(gy_scr_v[in_best]))

    # Unified wide-corridor turn vs straight-diagonal glide decision:
    # 1. Distinguish clean perpendicular 90° L-corners (`horizon_straight_px < 450` and a wide
    #    horizontal side arm `span_x >= 1.35 * span_y`) from 45° diagonal Z-staircases:
    #    - Perpendicular L-corners trigger slightly early (`arm_dy >= -105 px`) so braking momentum
    #      glides the player dead-center onto the corner tile (zero cliff/wall impact!) and snap
    #      to exact `±90.0°` instead of under-turning at `±65°` from the ray centroid angle.
    # 2. Whenever the corridor continues straight (`|angle| <= 33°` or strong `0°` ray past any
    #    side arm), keep `recommended_turn_deg = 0.0` for zero-jitter glide.
    dom_side_right = right_turn_px >= left_turn_px
    dom_side_px = right_turn_px if dom_side_right else left_turn_px
    dom_side_dy = right_turn_dy if dom_side_right else left_turn_dy
    dom_patch = right_patch if dom_side_right else left_patch
    is_perp_l_corner = False
    if dom_patch is not None and dom_side_px >= 2400 and horizon_straight_px < 450:
        pys, pxs = np.nonzero(dom_patch)
        if pxs.size >= 40:
            arm_span_x = float(int(pxs.max()) - int(pxs.min()) + 1) / max(sx, 1e-6)
            arm_span_y = float(int(pys.max()) - int(pys.min()) + 1) / max(sy, 1e-6)
            if arm_span_x >= 1.35 * max(1.0, arm_span_y):
                is_perp_l_corner = True

    at_dead_end = False
    recommended_turn_deg = 0.0
    perp_ready = (
        is_perp_l_corner
        and dom_side_dy is not None
        and dom_side_dy >= -135.0
        and very_far_straight_px < 400
    )
    straight_continues = (
        (very_far_straight_px >= 900 and not perp_ready)
        or (
            fwd_ray_px >= 2000
            and best_ray_px > 0
            and fwd_ray_px >= 0.65 * best_ray_px
            and not perp_ready
        )
    )
    if straight_continues:
        recommended_turn_deg = 0.0
    elif perp_ready:
        recommended_turn_deg = 90.0 if dom_side_right else -90.0
    elif corridor_angle_deg is not None and abs(corridor_angle_deg) > 33.0 and best_ray_px >= 1650:
        # If the bend is still > 1.2 tiles ahead while a solid straight approach leg leads up to it, step closer first.
        arm_dy_check = right_turn_dy if corridor_angle_deg > 0 else left_turn_dy
        if (
            abs(corridor_angle_deg) <= 115.0
            and arm_dy_check is not None
            and arm_dy_check < -115.0
            and ahead_path_px >= 1400
            and far_ahead_path_px >= 1200
        ):
            recommended_turn_deg = 0.0
        elif is_perp_l_corner and 52.0 <= abs(corridor_angle_deg) <= 128.0:
            recommended_turn_deg = 90.0 if corridor_angle_deg > 0.0 else -90.0
        else:
            recommended_turn_deg = round(corridor_angle_deg, 1)
    elif ahead_path_px >= 580 or fwd_ray_px >= 1100:
        recommended_turn_deg = 0.0
    else:
        at_dead_end = True
        recommended_turn_deg = 180.0

    if at_dead_end or abs(recommended_turn_deg) >= 155.0:
        recommended_turns = 2
    elif abs(recommended_turn_deg) <= 33.0:
        recommended_turns = 0
    else:
        recommended_turns = 1 if recommended_turn_deg > 0.0 else -1

    # Estimate parallel travel-direction heading error (`heading_err_deg`) from the smoothed corridor
    # centerline so the camera can glide smoothly parallel to the road/diagonal corridor without
    # jittering on 90° tile notches or getting pulled early by an upcoming 90° L-turn arm.
    corner_top_dy = -245
    if (left_turn_px >= 1600 or right_turn_px >= 1600) and corridor_angle_deg is not None and abs(corridor_angle_deg) > 55.0:
        arm_dy_lim = right_turn_dy if right_turn_px >= left_turn_px else left_turn_dy
        if arm_dy_lim is not None and arm_dy_lim < -20.0:
            corner_top_dy = max(-245, min(-40, int(round(arm_dy_lim + 28.0))))
    heading_err_deg = _estimate_corridor_heading_deg(
        smooth,
        ox=float(ox),
        oy=float(oy),
        sx=sx,
        sy=sy,
        anchor_x=float(anchor_x),
        max_top_dy_ref=corner_top_dy,
    )
    if (
        heading_err_deg is None
        and corridor_angle_deg is not None
        and abs(corridor_angle_deg) <= 48.0
        and best_ray_px >= 1400
    ):
        heading_err_deg = round(float(corridor_angle_deg), 1)

    skew_deg = (
        estimate_path_skew_deg(frame, preset=preset, calibration=calibration, origin_xy=origin_xy)
        if compute_skew
        else heading_err_deg
    )

    # Anticipate corners or dead ends 2~3.5 tiles ahead so sprint mode automatically downshifts
    # to normal walk speed BEFORE reaching the turn (preventing momentum overshoot).
    approaching_bend = bool(
        at_dead_end
        or abs(recommended_turn_deg) > 33.0
        or horizon_straight_px < 1200
        or very_far_straight_px < 1050
        or far_ahead_path_px < 1700
        or (max(left_turn_px, right_turn_px) >= 1400 and horizon_straight_px < 2400)
        or (heading_err_deg is not None and abs(heading_err_deg) > 16.0)
    )

    return ForwardPathView(
        rail_x=(rail_x / sx) if rail_x is not None else None,
        road_width_px=road_width_px / sx,
        estimated_width_tiles=est_tiles,
        under_foot_ratio=under_foot_ratio,
        ahead_path_px=ahead_path_px,
        far_ahead_path_px=far_ahead_path_px,
        left_turn_px=left_turn_px,
        right_turn_px=right_turn_px,
        skew_deg=skew_deg,
        at_dead_end=at_dead_end,
        recommended_quarter_turns=recommended_turns,
        markers=markers,
        left_turn_dy=left_turn_dy if left_turn_dy is not None else (corridor_arm_dy if recommended_turn_deg < 0 else None),
        right_turn_dy=right_turn_dy if right_turn_dy is not None else (corridor_arm_dy if recommended_turn_deg > 0 else None),
        recommended_turn_deg=recommended_turn_deg,
        corridor_angle_deg=round(corridor_angle_deg, 1) if corridor_angle_deg is not None else None,
        corridor_width_px=corridor_width_px / sx,
        heading_err_deg=heading_err_deg,
        very_far_straight_px=very_far_straight_px,
        approaching_bend=approaching_bend,
        foot_x=(foot_x / sx) if foot_x is not None else ((rail_x / sx) if rail_x is not None else None),
    )


def choose_initial_path_turn_deg(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
    precomputed_path_mask: Frame | None = None,
) -> float:
    """At startup, pick smooth camera turn angle (`-180..+180` deg, supporting `0/±45/±90/±135/180`)
    so either an orthogonal road or a merged consecutive Z-bend diagonal wide path runs strictly
    parallel to the camera's forward axis (`0°` straight UP).

    Anchors on the road's own local center (`anchor_x`) and strongly prefers keeping the user's
    intended forward direction (`[-105°, +105°]`) so standing off-center or on a sprite-occluded
    1-wide road never spins the player 180° backwards toward the rear leg!
    """
    if precomputed_path_mask is not None:
        path_mask = precomputed_path_mask
    else:
        path_mask, _, _ = segment_path_and_markers(frame, preset=preset, calibration=calibration)
    active = isolate_active_road_component(path_mask, origin_xy=origin_xy)
    smooth = smooth_active_path_corridor(active, origin_xy=origin_xy)
    h, w = smooth.shape[:2]
    sx, sy = w / 1280.0, h / 720.0
    scale = sx * sy
    ox = float(origin_xy[0]) * sx
    oy = float(origin_xy[1]) * sy
    foreshorten = float(GRID_STEP_Y) / float(GRID_STEP_X)

    # Anchor ray analysis on the road's own local center near `oy` (not `ox`) so standing slightly
    # left/right of a straight-up road never makes it look like a ±90° sideways arm!
    anchor_x = ox
    c0, c1 = max(0, int(round(ox - 380.0 * sx))), min(w, int(round(ox + 380.0 * sx)))
    r0, r1 = max(0, int(round(oy - 120.0 * sy))), min(h, int(round(oy + 120.0 * sy)))
    local_cs: list[float] = []
    min_rw, max_rw = MIN_ROAD_RUN_WIDTH_PX * sx, 560.0 * sx
    for row in range(r0, r1, max(2, int(round(4.0 * sy)))):
        xs = np.flatnonzero(smooth[row, c0:c1])
        if xs.size < max(8, int(round(12.0 * sx))):
            continue
        splits = np.flatnonzero(np.diff(xs) > max(3, int(round(6.0 * sx)))) + 1
        best_c: float | None = None
        best_d = 1e9
        for run in np.split(xs, splits):
            rw = float(run[-1] - run[0] + 1)
            if rw < min_rw or rw > max_rw:
                continue
            if int(run[0]) <= 0 and int(run[-1]) >= (c1 - c0) - 1:
                continue
            rc = float(c0) + 0.5 * float(run[0] + run[-1])
            if abs(rc - ox) < best_d:
                best_d = abs(rc - ox)
                best_c = rc
        if best_c is not None:
            local_cs.append(best_c)
    if len(local_cs) >= 3:
        anchor_x = float(np.median(local_cs))

    # Direct ahead check around `anchor_x` (`oy-220..oy-45`): if a valid road already extends ahead,
    # NEVER spin 180° backwards! Just fine-align parallel down to ±5°.
    ah_x0, ah_x1 = max(0, int(round(anchor_x - 85.0 * sx))), min(w, int(round(anchor_x + 85.0 * sx)))
    ah_y0, ah_y1 = max(0, int(round(oy - 220.0 * sy))), max(0, int(round(oy - 45.0 * sy)))
    ahead_box_px = int(round(int(np.count_nonzero(smooth[ah_y0:ah_y1, ah_x0:ah_x1])) / max(scale, 1e-6))) if ah_x1 > ah_x0 and ah_y1 > ah_y0 else 0

    sh, sw = max(1, h // 2), max(1, w // 2)
    sm_half = cv2.resize(smooth, (sw, sh), interpolation=cv2.INTER_NEAREST)
    ys_h, xs_h = np.nonzero(sm_half)
    if xs_h.size < 25:
        return 0.0

    gx = (xs_h.astype(np.float32) * 2.0 - anchor_x) / max(sx, 1e-6)
    gy = ((ys_h.astype(np.float32) * 2.0 - oy) / max(sy, 1e-6)) / foreshorten
    r = np.hypot(gx, gy)
    theta = np.degrees(np.arctan2(gx, -gy))
    ring = (r >= 75.0) & (r <= 295.0)
    th_r = theta[ring]
    if th_r.size < 25:
        return 0.0

    norm_f = 4.0 / max(scale, 1e-6)
    fwd_px = int(round(np.count_nonzero(np.abs(th_r) <= 30.0) * norm_f))
    if ahead_box_px >= 1400 or fwd_px >= 1400:
        fine = _estimate_corridor_heading_deg(smooth, ox=ox, oy=oy, sx=sx, sy=sy, anchor_x=anchor_x)
        if fine is None:
            in_fwd = np.abs(th_r) <= 38.0
            if np.any(in_fwd):
                rads_f = np.radians(th_r[in_fwd])
                fine = float(math.degrees(math.atan2(float(np.mean(np.sin(rads_f))), float(np.mean(np.cos(rads_f))))))
        return 0.0 if fine is None or abs(fine) < 5.0 else round(float(fine), 1)

    bins = np.mod(np.floor(th_r + 180.5).astype(np.int32), 360)
    hist = np.bincount(bins, minlength=360)
    hist2 = np.concatenate((hist, hist, hist))
    csum = np.empty(hist2.size + 1, dtype=np.int32)
    csum[0] = 0
    np.cumsum(hist2, out=csum[1:])

    # Prefer the front hemisphere (`[-105°, +105°]`) first; only turn backwards (`> 105°`) if front is empty.
    front_c = np.arange(-105, 106, 5, dtype=np.int32)
    front_counts = csum[front_c + 540 + 25] - csum[front_c + 540 - 24]
    fi = int(np.argmax(front_counts))
    front_px = int(round(int(front_counts[fi]) * norm_f))
    if front_px >= 1000:
        best_c = float(front_c[fi])
    else:
        all_c = np.arange(-180, 180, 5, dtype=np.int32)
        all_counts = csum[all_c + 540 + 25] - csum[all_c + 540 - 24]
        ai = int(np.argmax(all_counts))
        if int(round(int(all_counts[ai]) * norm_f)) < 900:
            return 0.0
        best_c = float(all_c[ai])

    in_best = np.abs(((th_r - best_c + 180.0) % 360.0) - 180.0) <= 26.0
    rads = np.radians(th_r[in_best])
    ang = float(math.degrees(math.atan2(float(np.mean(np.sin(rads))), float(np.mean(np.cos(rads))))))
    return 0.0 if abs(ang) < 5.0 else round(ang, 1)


def choose_initial_path_quarter_turns(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    origin_xy: tuple[int, int] = PLAYER_TILE_CENTER_XY,
) -> int:
    """At startup, pick camera quarter-turns (`0`, `+1`, `-1`, `2`) so the road runs UP the screen."""
    ang = choose_initial_path_turn_deg(frame, preset=preset, calibration=calibration, origin_xy=origin_xy)
    if abs(ang) <= 33.0:
        return 0
    if abs(ang) >= 145.0:
        return 2
    return 1 if ang > 0.0 else -1


# ---------------------------------------------------------------------------
# High-frequency (~14 Hz) cropped half-resolution Pure-Pursuit path tracking
# ---------------------------------------------------------------------------
# Crops ONLY the path-steering ROI horizontally to `[15%..85%]` (`x in [96..544]` at 640x360 =
# `x in [192..1088]` in canonical 1280p, `±448 px` / ~4 tiles left & right), while fish-shadow
# detection (`detect_pathside_fish_shadows`) always keeps the FULL uncropped viewport.
STEER_CANONICAL_W: int = 640
STEER_CANONICAL_H: int = 360
STEER_ROI_X0: int = 96
STEER_ROI_X1: int = 544
STEER_ROI_Y0: int = 36
STEER_ROI_Y1: int = 342
STEER_ORIGIN_X: float = 320.0
STEER_ORIGIN_Y: float = 225.0


@dataclass(frozen=True)
class PurePursuitView:
    """High-frequency (`~14 Hz`) cropped pure-pursuit road steering & corner-arc observation."""

    steer_err_x: float | None       # Lookahead aim offset in canonical 1280p px (`-` left, `+` right)
    foot_err_x: float | None        # Standing-row road center offset (`foot_x - 640`, canonical 1280p px)
    lane_width_px: float            # Estimated road width near player boots (canonical 1280p px)
    under_foot_ratio: float         # Road coverage inside player standing cell `[0..1]`
    ahead_road_ok: bool             # True while road continues directly ahead (blocks cliff/grass/water slam)
    approaching_bend: bool          # True 1.5~3 tiles before a bend or dead end (triggers early sprint downshift)
    need_pivot: bool                # True when `W` should briefly pause for smooth closed-loop corner pivot
    pivot_dir: int                  # Suggested pivot direction (`-1` left, `+1` right, `0` none)
    at_dead_end: bool               # True when road ends ahead with no left/right outgoing branch
    corner_bar_dy: float | None     # Signed vertical offset (720p px, negative = ahead) to perpendicular corner arm
    far_straight_px: int            # Normalized straight road area 2~3 tiles ahead (for sprint auto-restore)
    road_px: int                    # Normalized total road pixels inside steering ROI (canonical 1280x720)
    lighting_mode: str              # Detected or cached ambient lighting mode
    side_bias_dir: int = 0          # Side (`-1` left / `+1` right) with more visible road pixels for lost-road scan
    upcoming_corner_dir: int = 0    # Pre-armed upcoming 90° L-corner direction (`-1` left, `+1` right, `0` none)


def _match_range_fast(
    hsv: Frame,
    g_minus_r: Frame,
    b_minus_r: Frame,
    b_minus_g: Frame,
    rng: TileColorRange,
) -> MaskBool:
    """SIMD `cv2.inRange` + precomputed BGR diffs (~8x faster than repeated int16 casts)."""
    if rng.h_min <= rng.h_max:
        lo = np.array((rng.h_min, rng.s_min, rng.v_min), dtype=np.uint8)
        hi = np.array((rng.h_max, rng.s_max, rng.v_max), dtype=np.uint8)
        mask = cv2.inRange(hsv, lo, hi) > 0
    else:
        lo1 = np.array((rng.h_min, rng.s_min, rng.v_min), dtype=np.uint8)
        hi1 = np.array((179, rng.s_max, rng.v_max), dtype=np.uint8)
        lo2 = np.array((0, rng.s_min, rng.v_min), dtype=np.uint8)
        hi2 = np.array((rng.h_max, rng.s_max, rng.v_max), dtype=np.uint8)
        m1 = cv2.inRange(hsv, lo1, hi1)
        m2 = cv2.inRange(hsv, lo2, hi2)
        mask = cv2.bitwise_or(m1, m2) > 0
    if rng.min_g_minus_r is not None:
        mask &= g_minus_r >= int(rng.min_g_minus_r)
    if rng.max_g_minus_r is not None:
        mask &= g_minus_r <= int(rng.max_g_minus_r)
    if rng.min_b_minus_r is not None:
        mask &= b_minus_r >= int(rng.min_b_minus_r)
    if rng.max_b_minus_r is not None:
        mask &= b_minus_r <= int(rng.max_b_minus_r)
    if rng.min_b_minus_g is not None:
        mask &= b_minus_g >= int(rng.min_b_minus_g)
    if rng.max_b_minus_g is not None:
        mask &= b_minus_g <= int(rng.max_b_minus_g)
    return mask


def _match_style_roi_fast(
    bgr_roi: Frame,
    hsv_roi: Frame,
    lab_roi: Frame | None,
    g_minus_r: Frame,
    b_minus_r: Frame,
    b_minus_g: Frame,
    style: SingleTileStyle,
    calibration: PathLabCalibration | None,
    lighting_mode: str,
) -> Frame:
    """Fast `640x360`-scaled color + Lab + border segmentation on the cropped steering ROI."""
    rh, rw = bgr_roi.shape[:2]
    core_bool: MaskBool = np.zeros((rh, rw), dtype=bool)
    for rng in style.ranges:
        if _range_applies_to_lighting(rng, lighting_mode):
            core_bool |= _match_range_fast(hsv_roi, g_minus_r, b_minus_r, b_minus_g, rng)

    if calibration is not None and calibration.style_name == style.name and lab_roi is not None:
        l_ch = lab_roi[:, :, 0].astype(np.int16)
        a_ch = lab_roi[:, :, 1].astype(np.int16)
        b_ch = lab_roi[:, :, 2].astype(np.int16)
        hh_u8 = hsv_roi[:, :, 0]
        ss_u8 = hsv_roi[:, :, 1]
        active_ranges = [rng for rng in style.ranges if _range_applies_to_lighting(rng, lighting_mode)]
        active_s_max = max((rng.s_max for rng in active_ranges), default=255)
        active_s_min = min((rng.s_min for rng in active_ranges), default=0)
        core_bool &= np.abs(b_ch - int(calibration.b_ref)) <= int(style.lab_b_gate)
        non_water_or_grass = ~(
            ((hh_u8 >= 35) & (hh_u8 <= 102) & (ss_u8 >= 115))
            | (b_minus_g <= -8)
        )
        lab_ext = (
            (np.abs(a_ch - int(calibration.a_ref)) <= int(style.lab_a_tol))
            & (np.abs(b_ch - int(calibration.b_ref)) <= int(style.lab_b_tol))
            & (np.abs(l_ch - int(calibration.l_ref)) <= int(style.lab_l_tol))
            & (a_ch >= 126)
            & (ss_u8 >= active_s_min)
            & (ss_u8 <= min(255, active_s_max + 8))
            & non_water_or_grass
        )
        core_bool |= lab_ext

    k_open = cv2.getStructuringElement(cv2.MORPH_RECT, (3, 3))
    core_u8 = cv2.morphologyEx(core_bool.astype(np.uint8) * 255, cv2.MORPH_OPEN, k_open)

    n0, lab0, st0, _ = cv2.connectedComponentsWithStats(core_u8)
    clean_core = np.zeros_like(core_u8)
    if n0 > 1:
        keep0 = np.zeros(n0, dtype=np.bool_)
        keep0[1:] = st0[1:, cv2.CC_STAT_AREA] >= 65
        if np.any(keep0):
            clean_core[keep0[lab0]] = 255

    if style.border_ranges and np.any(clean_core):
        border_bool: MaskBool = np.zeros((rh, rw), dtype=bool)
        for rng in style.border_ranges:
            if _range_applies_to_lighting(rng, lighting_mode):
                border_bool |= _match_range_fast(hsv_roi, g_minus_r, b_minus_r, b_minus_g, rng)
        rad = max(7, int(round(style.border_attach_radius_px * 0.5)) | 1)
        # Separable rectangular dilate is ~15x faster than a 19x19 2D ellipse kernel in OpenCV.
        near_core = cv2.dilate(clean_core, cv2.getStructuringElement(cv2.MORPH_RECT, (rad, rad))) > 0
        combined = ((clean_core > 0) | (border_bool & near_core)).astype(np.uint8) * 255
    else:
        combined = clean_core

    combined = cv2.morphologyEx(combined, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5)))
    n1, lab1, st1, _ = cv2.connectedComponentsWithStats(combined)
    out = np.zeros_like(combined)
    if n1 > 1:
        keep1 = np.zeros(n1, dtype=np.bool_)
        keep1[1:] = st1[1:, cv2.CC_STAT_AREA] >= 380
        if np.any(keep1):
            out[keep1[lab1]] = 255

    if style.fill_holes and np.any(out):
        out = _fill_enclosed_holes(out, max_hole_area=2100)
    return out


def segment_path_for_steering(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    lighting_mode: str | None = None,
) -> tuple[Frame, str]:
    """Segment paved path mask inside the horizontally narrowed `640x360` steering ROI (`< 5 ms`).

    Slices `[15%..85%]` width and `[10%..95%]` height directly from `frame` BEFORE resizing, so
    path steering processes ~7.5x fewer pixels than full `1280x800` while leaving fish-shadow
    detection completely uncropped. Returns `(mask_640x360, lighting_mode)`.
    """
    resolved = resolve_path_preset(preset)
    h, w = frame.shape[:2]
    src_x0 = max(0, int(round(w * (STEER_ROI_X0 / float(STEER_CANONICAL_W)))))
    src_x1 = min(w, int(round(w * (STEER_ROI_X1 / float(STEER_CANONICAL_W)))))
    src_y0 = max(0, int(round(h * (STEER_ROI_Y0 / float(STEER_CANONICAL_H)))))
    src_y1 = min(h, int(round(h * (STEER_ROI_Y1 / float(STEER_CANONICAL_H)))))
    roi_w = STEER_ROI_X1 - STEER_ROI_X0
    roi_h = STEER_ROI_Y1 - STEER_ROI_Y0
    if src_x1 <= src_x0 or src_y1 <= src_y0:
        return (np.zeros((STEER_CANONICAL_H, STEER_CANONICAL_W), dtype=np.uint8), lighting_mode or "day_dusk")

    crop = frame[src_y0:src_y1, src_x0:src_x1, :3]
    bgr_roi = (
        crop
        if (crop.shape[1] == roi_w and crop.shape[0] == roi_h)
        else cv2.resize(crop, (roi_w, roi_h), interpolation=cv2.INTER_LINEAR)
    )
    hsv_roi = cv2.cvtColor(bgr_roi, cv2.COLOR_BGR2HSV)
    eff_light = lighting_mode if lighting_mode is not None else detect_ambient_lighting_mode(bgr_roi, hsv_roi)
    lab_roi = cv2.cvtColor(bgr_roi, cv2.COLOR_BGR2LAB) if calibration is not None else None
    b_i16 = bgr_roi[:, :, 0].astype(np.int16)
    g_i16 = bgr_roi[:, :, 1].astype(np.int16)
    r_i16 = bgr_roi[:, :, 2].astype(np.int16)
    g_minus_r = g_i16 - r_i16
    b_minus_r = b_i16 - r_i16
    b_minus_g = b_i16 - g_i16

    roi_mask = np.zeros((roi_h, roi_w), dtype=np.uint8)
    for style in resolved.path_styles:
        roi_mask = cv2.bitwise_or(
            roi_mask,
            _match_style_roi_fast(
                bgr_roi,
                hsv_roi,
                lab_roi,
                g_minus_r,
                b_minus_r,
                b_minus_g,
                style,
                calibration,
                eff_light,
            ),
        )

    # Clear the tiny HUD corner overlap that may protrude into the top-left quest list or bottom-right Tab wheel.
    full_mask = np.zeros((STEER_CANONICAL_H, STEER_CANONICAL_W), dtype=np.uint8)
    full_mask[STEER_ROI_Y0:STEER_ROI_Y1, STEER_ROI_X0:STEER_ROI_X1] = roi_mask
    full_mask[:102, :118] = 0
    full_mask[274:, 540:] = 0
    return (full_mask, eff_light)


def observe_path_pure_pursuit(
    frame: Frame,
    preset: PathTilePreset | str | Mapping[str, Any] | None = None,
    *,
    calibration: PathLabCalibration | None = None,
    lighting_mode: str | None = None,
    ignore_back_side: str | None = None,
    steps_since_turn: int = 99,
    precomputed_steer_mask: Frame | None = None,
) -> PurePursuitView:
    """Compute high-frequency (`~14 Hz`) stair-step pure-pursuit steering & corner-arc state.

    Combines:
    - Cropped half-resolution (`640x360`, `x in [96..544]`) multi-style road segmentation (`< 5 ms`);
    - Dynamic lane-width estimation + upward stair-step centerline tracking (`bend_error` style)
      with perspective rectification (`y_vp = -450` at 640x360) so straight walking, gentle curves,
      and wide-road/45° Z-bend arcs flow smoothly with `W` continuously held;
    - Narrow-road (1-wide) anti-cut-corner guard + universal road-ahead-ends cliff/grass/water
      protection: triggers a brief smooth closed-loop pivot ONLY when the road straight ahead ends
      or curves sharply (`|err| > pivot_thresh`), resuming `W` as soon as the outgoing leg enters
      the drivable cone instead of waiting through a rigid full-stop 90° sequence.
    """
    if precomputed_steer_mask is not None:
        raw_mask = (
            precomputed_steer_mask
            if precomputed_steer_mask.shape[:2] == (STEER_CANONICAL_H, STEER_CANONICAL_W)
            else cv2.resize(
                precomputed_steer_mask,
                (STEER_CANONICAL_W, STEER_CANONICAL_H),
                interpolation=cv2.INTER_NEAREST,
            )
        )
        eff_light = lighting_mode or "day_dusk"
    else:
        raw_mask, eff_light = segment_path_for_steering(
            frame,
            preset=preset,
            calibration=calibration,
            lighting_mode=lighting_mode,
        )

    road_px_norm = int(np.count_nonzero(raw_mask)) * 4
    ox = int(STEER_ORIGIN_X)
    oy = int(STEER_ORIGIN_Y)

    left_vis = int(np.count_nonzero(raw_mask[70:290, STEER_ROI_X0:ox]))
    right_vis = int(np.count_nonzero(raw_mask[70:290, ox:STEER_ROI_X1]))
    side_bias_dir = 0 if (left_vis + right_vis) < 120 else (1 if right_vis >= left_vis else -1)

    if road_px_norm < 800:
        return PurePursuitView(
            steer_err_x=None,
            foot_err_x=None,
            lane_width_px=0.0,
            under_foot_ratio=0.0,
            ahead_road_ok=False,
            approaching_bend=True,
            need_pivot=False,
            pivot_dir=side_bias_dir,
            at_dead_end=False,
            corner_bar_dy=None,
            far_straight_px=0,
            road_px=road_px_norm,
            lighting_mode=eff_light,
            side_bias_dir=side_bias_dir,
        )

    # Isolate the road component under/nearest the player's boots and bridge 1-wide sprite occlusion.
    active = isolate_active_road_component(raw_mask, origin_xy=PLAYER_TILE_CENTER_XY)
    active = _bridge_player_sprite_gap(active, origin_xy=PLAYER_TILE_CENTER_XY)

    # Trim the old rear incoming side leg right after a turn (`steps_since_turn <= 1`).
    if steps_since_turn <= 1 and ignore_back_side in ("left", "right"):
        active = active.copy()
        y_cut = max(0, oy - (24 if steps_since_turn <= 0 else 6))
        if ignore_back_side == "right":
            active[y_cut:, min(STEER_CANONICAL_W, ox + 32) :] = 0
        else:
            active[y_cut:, : max(0, ox - 32)] = 0

    # Light closing heals small 1-wide edge notches & marker cutouts without puffing walls outward.
    active = cv2.morphologyEx(active, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))

    foot_box = active[oy - 17 : oy + 17, ox - 23 : ox + 23]
    under_foot_ratio = float(np.count_nonzero(foot_box)) / float(max(1, foot_box.size))

    # 1. Measure standing-row road center `foot_x_640` and dynamic lane width `base_w_640`.
    def _row_runs(y_row: int, x_lo: int, x_hi: int, min_w: int = 12, max_w: int = 230) -> list[tuple[float, float]]:
        band = active[max(0, y_row - 2) : min(STEER_CANONICAL_H, y_row + 3), x_lo:x_hi]
        if band.size == 0:
            return []
        cols = np.flatnonzero(band.mean(axis=0) > 105.0)
        if cols.size < min_w:
            return []
        splits = np.flatnonzero(np.diff(cols) > 4) + 1
        out_runs: list[tuple[float, float]] = []
        for run in np.split(cols, splits):
            rw = float(run[-1] - run[0] + 1)
            if min_w <= rw <= max_w:
                rc = float(x_lo) + 0.5 * float(run[0] + run[-1])
                out_runs.append((rc, rw))
        return out_runs

    near_samples: list[tuple[float, float, float]] = []
    for yr in range(oy - 32, min(STEER_ROI_Y1 - 4, oy + 52), 5):
        runs = _row_runs(yr, STEER_ROI_X0, STEER_ROI_X1, min_w=14, max_w=240)
        if runs:
            rc, rw = min(runs, key=lambda item: abs(item[0] - STEER_ORIGIN_X))
            near_samples.append((float(yr), rc, rw))

    foot_x_640: float | None = None
    base_w_640 = 54.0
    if len(near_samples) >= 2:
        ws = np.array([s[2] for s in near_samples], dtype=np.float32)
        base_w_640 = float(np.percentile(ws, 35))
        uni = [s for s in near_samples if s[2] <= max(base_w_640 * 1.42, base_w_640 + 18.0)]
        if len(uni) < 2:
            uni = near_samples
        above = [(y, x) for y, x, _ in uni if y <= STEER_ORIGIN_Y - 3.0]
        below = [(y, x) for y, x, _ in uni if y >= STEER_ORIGIN_Y + 3.0]
        if len(above) >= 1 and len(below) >= 1:
            ya, xa = float(np.median([p[0] for p in above])), float(np.median([p[1] for p in above]))
            yb, xb = float(np.median([p[0] for p in below])), float(np.median([p[1] for p in below]))
            if (yb - ya) >= 8.0 and abs(xb - xa) <= 65.0:
                foot_x_640 = xa + (xb - xa) * ((STEER_ORIGIN_Y - ya) / (yb - ya))
        if foot_x_640 is None:
            foot_x_640 = float(np.median([s[1] for s in uni]))

    lane_width_px = 2.0 * base_w_640 if near_samples else 0.0
    is_narrow_road = lane_width_px < 148.0
    allowance_640 = float(np.clip(base_w_640 * 1.65, 56.0, 215.0))
    anchor_x = foot_x_640 if foot_x_640 is not None else STEER_ORIGIN_X
    ax_i = int(round(anchor_x))
    # Clamp ahead-continuity probes to player corridor (`±75 px` at 640p = `±150 px` in 1280p) so a
    # distant parallel road 300px away can NEVER fake `ahead_road_ok=True` when a foreground wall
    # hides the player's own road and open river sits directly ahead!
    probe_x = int(round(max(STEER_ORIGIN_X - 75.0, min(STEER_ORIGIN_X + 75.0, anchor_x))))

    # 2. Universal ahead-continuity & cliff/grass/water wall-protection probes.
    ahead_hw = int(round(max(24.0, min(65.0, 0.45 * base_w_640))))
    ax0 = max(STEER_ROI_X0, probe_x - ahead_hw)
    ax1 = min(STEER_ROI_X1, probe_x + ahead_hw)
    # Near-ahead strip (`y_720 = 300..404`, ~0.5..1.5 tiles ahead) & mid-ahead strip (`y_720 = 240..330`).
    near_ahead_px = int(np.count_nonzero(active[150:202, ax0:ax1])) * 4 if ax1 > ax0 else 0
    mid_ahead_px = int(np.count_nonzero(active[120:165, ax0:ax1])) * 4 if ax1 > ax0 else 0
    far_straight_px = int(np.count_nonzero(active[75:122, ax0:ax1])) * 4 if ax1 > ax0 else 0
    horizon_px = int(np.count_nonzero(active[50:97, ax0:ax1])) * 4 if ax1 > ax0 else 0

    # Foreground-wall occlusion guard: when ZERO road is visible under the player's feet (`uf < 0.03`)
    # AND the nearest detected strip is a distant parallel road (`> 170 px` away in 1280p) with no
    # road directly ahead of the player (`near_ahead_px < 450`), return `steer_err_x=None` so steering
    # NEVER ping-pongs wildly between two distant parallel roads across a river!
    foot_err_preview = 2.0 * (foot_x_640 - STEER_ORIGIN_X) if foot_x_640 is not None else None
    if (
        under_foot_ratio < 0.03
        and near_ahead_px < 450
        and (foot_err_preview is None or abs(foot_err_preview) > 170.0)
    ):
        return PurePursuitView(
            steer_err_x=None,
            foot_err_x=round(foot_err_preview, 1) if foot_err_preview is not None else None,
            lane_width_px=round(lane_width_px, 1),
            under_foot_ratio=round(under_foot_ratio, 3),
            ahead_road_ok=False,
            approaching_bend=True,
            need_pivot=False,
            pivot_dir=side_bias_dir,
            at_dead_end=False,
            corner_bar_dy=None,
            far_straight_px=0,
            road_px=road_px_norm,
            lighting_mode=eff_light,
            side_bias_dir=side_bias_dir,
            upcoming_corner_dir=0,
        )

    # Side arm detection (`left` / `right` outgoing branches, excluding rear incoming leg after turn).
    side_m = max(48, int(round(0.5 * base_w_640 + 12.0)))
    sy0 = max(STEER_ROI_Y0, oy - 134)
    sy1_full = min(STEER_ROI_Y1, oy + 45)
    sy1_back = max(sy0, oy - (24 if steps_since_turn <= 0 else 6)) if steps_since_turn <= 1 else sy1_full
    sy1_r = sy1_back if ignore_back_side == "right" else sy1_full
    sy1_l = sy1_back if ignore_back_side == "left" else sy1_full
    rx0, rx1 = min(STEER_ROI_X1, ax_i + side_m), min(STEER_ROI_X1, ax_i + side_m + 145)
    lx0, lx1 = max(STEER_ROI_X0, ax_i - side_m - 145), max(STEER_ROI_X0, ax_i - side_m)
    r_patch = active[sy0:sy1_r, rx0:rx1] if rx1 > rx0 and sy1_r > sy0 else None
    l_patch = active[sy0:sy1_l, lx0:lx1] if lx1 > lx0 and sy1_l > sy0 else None
    r_arm_px = (int(np.count_nonzero(r_patch)) * 4) if r_patch is not None else 0
    l_arm_px = (int(np.count_nonzero(l_patch)) * 4) if l_patch is not None else 0

    def _arm_geom(patch: Frame | None) -> tuple[float | None, bool]:
        if patch is None or int(np.count_nonzero(patch)) < 90:
            return (None, False)
        pys, pxs = np.nonzero(patch)
        dy_720 = 2.0 * (float(np.median(pys)) + float(sy0) - STEER_ORIGIN_Y)
        span_x = float(int(pxs.max()) - int(pxs.min()) + 1)
        span_y = float(int(pys.max()) - int(pys.min()) + 1)
        return (dy_720, span_x >= 1.32 * max(1.0, span_y))

    r_arm_dy, r_arm_horiz = _arm_geom(r_patch)
    l_arm_dy, l_arm_horiz = _arm_geom(l_patch)
    dom_right = r_arm_px >= l_arm_px
    dom_arm_px = r_arm_px if dom_right else l_arm_px
    dom_arm_dy = r_arm_dy if dom_right else l_arm_dy
    dom_arm_horiz = r_arm_horiz if dom_right else l_arm_horiz
    dom_arm_dir = (1 if dom_right else -1) if dom_arm_px >= 1400 else 0
    is_perp_l_corner = bool(dom_arm_px >= 2200 and dom_arm_horiz and horizon_px < 480)

    # 3. Upward stair-step centerline chase (`bend_error` adapted to 1/2/3-wide roads).
    stair_pts: list[tuple[float, float]] = []
    corner_bar_dy_720: float | None = (
        dom_arm_dy if (is_perp_l_corner or (dom_arm_dir != 0 and far_straight_px < 420)) else None
    )
    corner_bar_dir: int = dom_arm_dir if (is_perp_l_corner or (dom_arm_dir != 0 and far_straight_px < 420)) else 0
    prev_x = anchor_x
    for idx_y, yr in enumerate((212, 190, 168, 146, 124, 102)):
        win_hw = 135 if is_narrow_road else 175
        wx0 = max(STEER_ROI_X0, int(round(prev_x)) - win_hw)
        wx1 = min(STEER_ROI_X1, int(round(prev_x)) + win_hw)
        runs = _row_runs(yr, wx0, wx1, min_w=12, max_w=360)
        if not runs:
            if stair_pts:
                break
            continue
        lane_runs = [r for r in runs if r[1] <= allowance_640]
        if lane_runs:
            rc, _ = min(lane_runs, key=lambda item: abs(item[0] - prev_x))
            step_tol = 52.0 if idx_y == 0 else (62.0 if is_narrow_road else 86.0)
            if abs(rc - prev_x) <= step_tol:
                stair_pts.append((float(yr), rc))
                prev_x = rc
                continue
        # Wide horizontal L-corner blob (`w > allowance_640`): record turn bias instead of going blind!
        wide_runs = [r for r in runs if r[1] > allowance_640]
        if wide_runs:
            wrc, _ = min(wide_runs, key=lambda item: abs(item[0] - prev_x))
            if corner_bar_dy_720 is None:
                corner_bar_dy_720 = 2.0 * (float(yr) - STEER_ORIGIN_Y)
            if corner_bar_dir == 0 and abs(wrc - prev_x) >= 12.0:
                corner_bar_dir = 1 if wrc > prev_x else -1
        break

    # Perspective-rectify x around screen center (`y_vp = -450` at 640x360) so lateral offset stays true.
    def _rect_x(x_640: float, y_640: float) -> float:
        return STEER_ORIGIN_X + (x_640 - STEER_ORIGIN_X) * (675.0 / max(120.0, y_640 + 450.0))

    # 4. Compute continuous Pure-Pursuit lookahead aim error `steer_err_x` (canonical 1280p px).
    steer_err_x: float | None = None
    if stair_pts:
        near_y, near_x = stair_pts[min(1, len(stair_pts) - 1)]
        mid_y, mid_x = stair_pts[min(3, len(stair_pts) - 1)]
        far_y, far_x = stair_pts[-1]
        near_r = _rect_x(near_x, near_y)
        mid_r = _rect_x(mid_x, mid_y)
        far_r = _rect_x(far_x, far_y)
        foot_r = foot_x_640 if foot_x_640 is not None else near_r
        bend_gap = abs(far_r - near_r)
        if is_narrow_road:
            # 1-wide narrow road: stay dead-centered on approach (never cut inner grass tip early!),
            # and gently blend far curvature when tracking a real diagonal/curve without a 90° L-wall.
            if is_perp_l_corner:
                aim_640 = 0.48 * foot_r + 0.52 * near_r
                # Subtle 12°-15° apex pre-lead once entering the corner mouth (`-175 <= dy < -130`).
                if dom_arm_dy is not None and -175.0 <= dom_arm_dy < -130.0 and dom_arm_dir != 0:
                    aim_640 += float(dom_arm_dir) * 22.0
            elif bend_gap >= 22.0 and (far_r - STEER_ORIGIN_X) * (mid_r - STEER_ORIGIN_X) >= 0.0:
                aim_640 = 0.25 * near_r + 0.75 * far_r
            else:
                aim_640 = 0.42 * foot_r + 0.58 * mid_r
        else:
            # 2-3 wide road or merged Z-corridor: aggressive pure-pursuit bend anticipation (`red_path` style).
            if bend_gap >= 17.0:
                aim_640 = 0.20 * near_r + 0.80 * far_r
            else:
                aim_640 = 0.30 * foot_r + 0.70 * mid_r
        steer_err_x = round(2.0 * (aim_640 - STEER_ORIGIN_X), 1)
    else:
        # Big-blob L-corner fallback (`red_path` trick): read upper road rows directly so we never go blind,
        # EXCEPT while still approaching a distant narrow 90° corner (`dom_arm_dy < -135` with road still ahead),
        # where keeping `foot_x_640` prevents premature +300px swerving into the grass before the corner mouth!
        if is_narrow_road and corner_bar_dy_720 is not None and corner_bar_dy_720 < -135.0 and near_ahead_px >= 950:
            steer_err_x = round(2.0 * (anchor_x - STEER_ORIGIN_X), 1)
        else:
            upper_xs: list[float] = []
            for yr in (96, 114, 132, 150):
                runs = _row_runs(yr, STEER_ROI_X0, STEER_ROI_X1, min_w=10, max_w=420)
                if runs:
                    best_r = max(runs, key=lambda item: item[1])
                    upper_xs.append(_rect_x(best_r[0], float(yr)))
            if upper_xs:
                steer_err_x = round(2.0 * (float(np.median(upper_xs)) - STEER_ORIGIN_X), 1)
            elif dom_arm_dir != 0:
                steer_err_x = float(dom_arm_dir) * 260.0

    # 5. Universal road-ahead continuity & smooth rolling corner-turn trigger:
    #    - If `stair_pts` continuously tracked the road centerline 2+ tiles ahead (`len >= 4, y <= 150`),
    #      even a 15°-25° tilted straightaway is clearly open ahead (prevents mistaking a tilted
    #      straightaway after a U-turn for a bogus 3rd 90° corner!).
    stair_clear_ahead = bool(len(stair_pts) >= 4 and stair_pts[-1][0] <= 150.0)
    ahead_road_ok = bool(
        (near_ahead_px >= 950 and (mid_ahead_px >= 750 or far_straight_px >= 700))
        or stair_clear_ahead
    )
    approaching_bend = bool(
        (not ahead_road_ok)
        or horizon_px < 1050
        or far_straight_px < 950
        or (dom_arm_px >= 1400 and horizon_px < 2200)
        or (steer_err_x is not None and abs(steer_err_x) > 105.0)
    )

    at_dead_end = bool(
        (not ahead_road_ok)
        and far_straight_px < 320
        and max(l_arm_px, r_arm_px) < 1400
        and under_foot_ratio >= 0.05
    )

    # Trigger 1-shot rolling corner turn ONLY when right at the corner mouth (`dom_arm_dy >= -96` so a
    # ~0.21s continuous-W 88° sweep traces a ~36px radius arc squarely inside the paved corner tile):
    # - Perpendicular L-corner arm at corner mouth (`dom_arm_dy >= -96` & `far_straight_px < 420`), OR
    # - Straight road truly blocked AND a horizontal/close turn arm exists (`dom_arm_dy >= -105`),
    #   NEVER firing on a distant `cdy=-200` vertical tilted straightaway!
    perp_pivot_ready = bool(
        is_perp_l_corner
        and dom_arm_dy is not None
        and dom_arm_dy >= -96.0
        and far_straight_px < 420
    )
    blocked_with_arm = bool(
        (not ahead_road_ok)
        and dom_arm_dir != 0
        and dom_arm_dy is not None
        and dom_arm_dy >= -105.0
        and (dom_arm_horiz or dom_arm_dy >= -60.0)
        and far_straight_px < 450
    )
    distant_corner_ahead = bool(
        (ahead_road_ok or near_ahead_px >= 1400)
        and corner_bar_dy_720 is not None
        and corner_bar_dy_720 < -105.0
    )
    wide_err_pivot = bool(
        (not distant_corner_ahead)
        and (not stair_clear_ahead)
        and steer_err_x is not None
        and abs(steer_err_x) > 195.0
        and (not ahead_road_ok)
    )

    need_pivot = bool((not at_dead_end) and (perp_pivot_ready or blocked_with_arm or wide_err_pivot))
    pivot_dir = 0
    if need_pivot:
        if dom_arm_dir != 0:
            pivot_dir = dom_arm_dir
        elif corner_bar_dir != 0:
            pivot_dir = corner_bar_dir
        elif steer_err_x is not None and abs(steer_err_x) > 1.0:
            pivot_dir = 1 if steer_err_x > 0.0 else -1
        else:
            pivot_dir = side_bias_dir
        if steer_err_x is None or (pivot_dir != 0 and abs(steer_err_x) < 160.0):
            steer_err_x = float(pivot_dir) * 250.0

    foot_err_x = round(2.0 * (foot_x_640 - STEER_ORIGIN_X), 1) if foot_x_640 is not None else None
    upcoming_corner_dir = (
        dom_arm_dir
        if (
            dom_arm_dir != 0
            and dom_arm_px >= 1600
            and dom_arm_horiz
            and horizon_px < 1200
            and dom_arm_dy is not None
            and -260.0 <= dom_arm_dy <= -60.0
        )
        else 0
    )

    return PurePursuitView(
        steer_err_x=steer_err_x,
        foot_err_x=foot_err_x,
        lane_width_px=round(lane_width_px, 1),
        under_foot_ratio=round(under_foot_ratio, 3),
        ahead_road_ok=ahead_road_ok,
        approaching_bend=approaching_bend,
        need_pivot=need_pivot,
        pivot_dir=pivot_dir,
        at_dead_end=at_dead_end,
        corner_bar_dy=round(corner_bar_dy_720, 1) if corner_bar_dy_720 is not None else None,
        far_straight_px=far_straight_px,
        road_px=road_px_norm,
        lighting_mode=eff_light,
        side_bias_dir=side_bias_dir,
        upcoming_corner_dir=upcoming_corner_dir,
    )
