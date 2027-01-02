"""把当前游戏画面定位到离线林区底图。视口和人物标志只在这里解析。"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
import logging
from typing import NoReturn

import cv2

from maapetit.agent.game_view import REFERENCE_SIZE, GameViewport, scale_vertical_roi
from maapetit.agent.img_types import Frame
from maapetit.agent.orchard import (
    NAMEPLATE_CANDIDATE_WIDTH,
    NAMEPLATE_HEIGHT,
    NAMEPLATE_REGULAR_WIDTH,
    OrchardError,
    Point,
    nameplates,
    project,
    register,
)
from maapetit.agent.orchard.map import OX, OY, local_canopy_fit

from .map_player_locator import MapPlayerDetection, MapPlayerLocateState, locate_map_player

_LOGGER = logging.getLogger(__name__)

# 与 map_player_locator 雪地泛光橙箭头兜底下限（0.46 * 0.96）对齐，同时强制要求描边名牌互证。
_ANCHOR_MIN_CONFIDENCE = 0.44
# 1280×720 下 locator 名牌推算点为 +47*scale(≈31.3)，此处名牌锚点为 +37，放宽至 18px 容忍朝向公转偏移。
_ANCHOR_MAX_POS_DIFF = 18.0
_ANCHOR_EXACT_MATCH_DIST = 5.0
_ANCHOR_SHIFT_MATCH_DX = 22.0
_ANCHOR_SHIFT_MATCH_DY = 10.0


@dataclass(frozen=True)
class _AnchorInspection:
    anchor: Point | None
    arrow_count: int
    reason: str
    confidence: float | None = None
    pos_distance: float | None = None
    source: str | None = None
    bbox: tuple[int, int, int, int] | None = None


def map_point(view: GameViewport, x: int, y: int) -> tuple[int, int]:
    """地图拖动的起止点和地标均相对画面中心映射，Runtime 负责换算到设备像素。"""
    return view.panel_x(x), round(360 + (y - 360) * view.vertical_scale)


def reference_view(frame: Frame, view: GameViewport) -> Frame:
    """裁出以中心为锚点的 16:9 参考带。此后的名牌、树冠、遮罩和配准都在该带内计算。"""
    if frame.shape != (REFERENCE_SIZE[1], REFERENCE_SIZE[0], 3):
        raise OrchardError("请先将地图画面归一化为 1280×720 三通道截图")
    x, y = map_point(view, 0, 0)
    right, bottom = map_point(view, *REFERENCE_SIZE)
    if not x and not y and (right, bottom) == REFERENCE_SIZE:
        return frame
    return cv2.resize(frame[y:bottom, x:right], REFERENCE_SIZE)


def _detection_anchor(hit: MapPlayerDetection) -> Point | None:
    if hit.nameplate_bbox is None:
        return None
    x, y, w, h = hit.nameplate_bbox
    return Point(x + w / 2, y + h / 2 + 37)


def _inspect_arrow_anchor(frame: Frame, *, near: Point | None = None) -> _AnchorInspection:
    """复用 M 地图定位器。白色箭头只指示拖图方向，不能用离屏名牌推算落点。"""
    found = locate_map_player(frame, enable_global_fallback=True)
    all_in_view = [d for d in found.all_detections if d.state == MapPlayerLocateState.IN_VIEW]
    visible = all_in_view
    if near is not None:
        visible = [
            d for d in visible
            if near.distance(_detection_anchor(d) or Point(*d.player_pos)) < 85
        ]
    with_arrow = [d for d in visible if d.orange_arrow is not None]
    if not with_arrow:
        if visible:
            hit = visible[0]
            return _AnchorInspection(
                None,
                0,
                "no_orange_arrow",
                confidence=hit.confidence,
                source=hit.source,
                bbox=hit.nameplate_bbox,
            )
        if near is not None and all_in_view:
            return _AnchorInspection(None, 0, f"in_view_near=0/{len(all_in_view)}")
        return _AnchorInspection(None, 0, f"state={found.state.value},in_view=0")

    valid_anchors: list[tuple[MapPlayerDetection, Point, float]] = []
    rejected: list[tuple[str, MapPlayerDetection, float | None]] = []
    for det in with_arrow:
        anchor = _detection_anchor(det)
        if anchor is None:
            rejected.append(("no_nameplate_bbox", det, None))
            continue
        dist = anchor.distance(Point(*det.player_pos))
        if det.confidence < _ANCHOR_MIN_CONFIDENCE:
            rejected.append(("low_confidence", det, dist))
            continue
        if dist > _ANCHOR_MAX_POS_DIFF:
            rejected.append(("anchor_pos_mismatch", det, dist))
            continue
        valid_anchors.append((det, anchor, dist))

    if len(valid_anchors) > 1:
        return _AnchorInspection(
            None,
            len(valid_anchors),
            f"multiple_anchors(in_view={len(visible)},valid={len(valid_anchors)})",
        )
    if len(valid_anchors) == 1:
        hit, anchor, dist = valid_anchors[0]
        return _AnchorInspection(
            anchor,
            1,
            "ok",
            confidence=hit.confidence,
            pos_distance=dist,
            source=hit.source,
            bbox=hit.nameplate_bbox,
        )

    first_reason, hit, dist = rejected[0]
    reason = f"{first_reason}(rejected={len(rejected)})" if len(rejected) > 1 else first_reason
    return _AnchorInspection(
        None,
        0,
        reason,
        confidence=hit.confidence,
        pos_distance=dist,
        source=hit.source,
        bbox=hit.nameplate_bbox,
    )


def arrow_anchor(frame: Frame) -> Point | None:
    """复用 M 地图定位器。白色箭头只指示拖图方向，不能用离屏名牌推算落点。"""
    return _inspect_arrow_anchor(frame).anchor


def _format_player_diagnostics(
    *,
    raw_boxes: list[tuple[int, int, int, int]],
    accepted_boxes: list[tuple[int, int, int, int]],
    uncertain: list[tuple[Point, bool, tuple[int, int, int, int]]],
    inspection: _AnchorInspection | None,
    choices: list[Point],
    near: Point | None,
) -> str:
    shown_raw = raw_boxes[:8]
    raw_suffix = f"...(+{len(raw_boxes) - 8})" if len(raw_boxes) > 8 else ""
    uncertain_items = [
        f"{box}{'(clipped)' if clipped else ''}"
        for _, clipped, box in uncertain[:8]
    ]
    if inspection is None:
        anchor_desc = "skipped"
    else:
        parts = [f"reason={inspection.reason}", f"arrows={inspection.arrow_count}"]
        if inspection.source is not None:
            parts.append(f"source={inspection.source}")
        if inspection.bbox is not None:
            parts.append(f"bbox={inspection.bbox}")
        if inspection.confidence is not None:
            parts.append(f"conf={inspection.confidence:.3f}")
        if inspection.pos_distance is not None:
            parts.append(f"pos_dist={inspection.pos_distance:.1f}")
        if inspection.anchor is not None:
            parts.append(f"anchor=({inspection.anchor.x:.1f},{inspection.anchor.y:.1f})")
            if uncertain:
                min_d = min(p.distance(inspection.anchor) for p, _, _ in uncertain)
                parts.append(f"min_uncertain_dist={min_d:.1f}")
        anchor_desc = ",".join(parts)
    near_desc = f"({near.x:.1f},{near.y:.1f})" if near is not None else "None"
    return (
        f"nameplates={len(raw_boxes)}{shown_raw}{raw_suffix} "
        f"accepted={accepted_boxes} "
        f"uncertain=[{', '.join(uncertain_items)}] "
        f"choices={len(choices)} "
        f"near={near_desc} "
        f"arrow_anchor=({anchor_desc})"
    )


def _raise_player_error(
    *,
    multiple: bool,
    raw_boxes: list[tuple[int, int, int, int]],
    accepted_boxes: list[tuple[int, int, int, int]],
    uncertain: list[tuple[Point, bool, tuple[int, int, int, int]]],
    inspection: _AnchorInspection | None,
    choices: list[Point],
    near: Point | None,
) -> NoReturn:
    message = (
        "地图上的角色标记不唯一，请移开遮挡或调整地图范围"
        if multiple
        else "未在地图上检测到角色标记，请确认地图已完全打开且角色名牌未被遮挡"
    )
    diag = _format_player_diagnostics(
        raw_boxes=raw_boxes,
        accepted_boxes=accepted_boxes,
        uncertain=uncertain,
        inspection=inspection,
        choices=choices,
        near=near,
    )
    _LOGGER.debug("Orchard player marker %s: %s", "ambiguous" if multiple else "missing", diag)
    error = OrchardError(message)
    error.add_note(f"角色标记诊断：{diag}")
    raise error


def player(frame: Frame, *, near: Point | None = None) -> Point:
    min_w, max_w = NAMEPLATE_CANDIDATE_WIDTH
    reg_min_w, reg_max_w = NAMEPLATE_REGULAR_WIDTH
    min_h, max_h = NAMEPLATE_HEIGHT

    raw_boxes = nameplates(frame)
    choices: list[Point] = []
    uncertain: list[tuple[Point, bool, tuple[int, int, int, int]]] = []
    accepted_boxes: list[tuple[int, int, int, int]] = []
    for box in raw_boxes:
        x, y, w, h = box
        if min_w <= w <= max_w and min_h <= h <= max_h:
            p = Point(float(x + w / 2), float(y + h / 2 + 37))
            if near is None or near.distance(p) < 85:
                # 离屏时被固定在边缘的名牌也可能宽度正常。
                inner = 175 < p.x < 1080 and 150 < p.y < 530
                if inner and reg_min_w <= w <= reg_max_w:
                    choices.append(p)
                    accepted_boxes.append(box)
                else:
                    uncertain.append((p, x <= 85 or x + w >= 1180, box))

    inspection: _AnchorInspection | None = None
    if uncertain or not choices:
        inspection = _inspect_arrow_anchor(frame, near=near)
        if inspection.arrow_count > 1:
            _raise_player_error(
                multiple=True,
                raw_boxes=raw_boxes,
                accepted_boxes=accepted_boxes,
                uncertain=uncertain,
                inspection=inspection,
                choices=choices,
                near=near,
            )
        anchor = inspection.anchor
        if anchor is not None:
            already_present = any(
                abs(c.x - anchor.x) < _ANCHOR_SHIFT_MATCH_DX
                and abs(c.y - anchor.y) < _ANCHOR_SHIFT_MATCH_DY
                for c in choices
            )
            if not already_present:
                exact_matches = [
                    p for p, clipped, _ in uncertain
                    if not clipped and p.distance(anchor) < _ANCHOR_EXACT_MATCH_DIST
                ]
                if exact_matches:
                    choices.append(min(exact_matches, key=lambda p: p.distance(anchor)))
                else:
                    # 边缘裁切、亮地偏心或纯雪地漏框时直接纳入互证锚点；若与已有候选分属不同位置则由后续判重拦截。
                    choices.append(anchor)

    if len(choices) == 1:
        return choices[0]

    _raise_player_error(
        multiple=len(choices) > 1,
        raw_boxes=raw_boxes,
        accepted_boxes=accepted_boxes,
        uncertain=uncertain,
        inspection=inspection,
        choices=choices,
        near=near,
    )


def map_open(frame: Frame, view: GameViewport) -> bool:
    """底栏和关闭图标使用两个独立的边缘锚点，在裁取地图参考带前检查。"""
    def crop(roi: tuple[int, int, int, int], anchor: int) -> Frame:
        x, y, w, h = view.hud_roi(scale_vertical_roi(roi, view.vertical_scale, anchor_y=anchor))
        return frame[y:y+h, x:x+w]

    badge = crop((50, 609, 330, 45), 720)
    close = crop((1180, 10, 70, 62), 0)
    orange = (badge[:, :, 2] > 180) & (badge[:, :, 1] > 110) & (badge[:, :, 0] < 150)
    return bool(orange.mean() > .04 and (close.min(axis=2) > 200).mean() > .016)


def locate(base: Frame, current: Frame, goal: Point | None,
           refine: Callable[[Frame, Frame, Point, Frame], Point] | None = None) -> Point:
    """地图平移后用分散的地标配准，排除固定按钮与重复树冠造成的伪匹配。"""
    center = base[200:360, 531:794]
    _, score, _, (x, y) = cv2.minMaxLoc(cv2.matchTemplate(current, center, cv2.TM_CCOEFF_NORMED))
    if score >= .88 and center.std() > 10 and abs(x - 531) <= 8 and abs(y - 200) <= 8:
        mark = player(current, near=goal)
        return Point(mark.x - x + 531, mark.y - y + 200)
    mat = register(base, current)
    mark = player(current)
    result = project(mat, mark)
    if refine is not None and result.distance(mark) > 45:
        result = refine(base, current, mark, mat)
    if goal is not None and result.distance(goal) > 85:
        raise OrchardError("地图位置变化过大")
    return result


@dataclass(frozen=True)
class OrchardLocator:
    base: Frame
    canvas: Frame
    edge_hints: list[Point]

    def position(self, frame: Frame, goal: Point | None = None) -> Point:
        try:
            return locate(self.base, frame, goal, local_canopy_fit)
        except OrchardError:
            hints = [goal] if goal is not None else self.edge_hints
            if not hints:
                raise

        # 同一区域的目标共用一次配准。不同视野都能匹配却给出不同落点时拒绝起步。
        windows: list[tuple[int, int]] = []
        matched: Point | None = None
        for hint in hints:
            x = max(0, min(self.canvas.shape[1] - 1280, round(hint.x + OX) - 640))
            y = max(0, min(self.canvas.shape[0] - 720, round(hint.y + OY) - 360))
            if any(abs(x - u) <= 280 and abs(y - v) <= 110 for u, v in windows):
                continue
            windows.append((x, y))
            patch = self.canvas[y:y+720, x:x+1280]
            try:
                local = locate(patch, frame, None, local_canopy_fit)
            except OrchardError:
                continue
            at = Point(local.x + x - OX, local.y + y - OY)
            if not any(at.distance(p) <= 85 for p in hints):
                continue
            if matched is not None and matched.distance(at) > 5:
                raise OrchardError("地图边缘定位不唯一")
            matched = at
        if matched is None:
            raise OrchardError("人物偏离规划路径或地图边缘无法定位")
        return matched
