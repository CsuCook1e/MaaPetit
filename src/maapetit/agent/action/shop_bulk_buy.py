"""Automated bulk purchase of meat, egg, and milk in 《星布谷地》(Petit Planet) grocery shop."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import re
from typing import Any

import cv2
import numpy as np
from maa.custom_action import CustomAction

from maapetit.agent.client_config import parse_custom_param
from maapetit.agent.cooking_vision import CookingVision
from maapetit.agent.daily.runtime import RESOURCE, Runtime
from maapetit.agent.network_recovery import NetworkReconnectGuard
from maapetit.agent.registration import agent_action
from maapetit.agent.task_control import task_time
from maapetit.agent.telemetry import record_task_metrics

ITEM_ORDER = ("meat", "egg", "milk")
ITEM_CN_NAME = {
    "meat": "肉",
    "egg": "蛋",
    "milk": "奶",
}
ITEM_EXACT_NAMES: dict[str, frozenset[str]] = {
    "meat": frozenset(("肉", "meat")),
    "egg": frozenset(("蛋", "egg")),
    "milk": frozenset(("奶", "milk")),
}

GROCERY_TAB_KEYWORDS = ("杂货小物", "Groceries", "Sundries", "General")
NON_GROCERY_SHOP_TAB_KEYWORDS = (
    "备忘所需",
    "缤纷园艺",
    "星球建设",
    "Gardening",
    "Planet",
    "Memo",
    "Wishlist",
)
MODAL_HEADER_TITLES = ("购买物品", "purchase item", "purchase")
MODAL_BUY_BUTTON_LABELS = frozenset(("购买", "buy"))
MODAL_FORBIDDEN_KEYWORDS = (
    "充值",
    "兑换",
    "不足",
    "前往",
    "支付",
    "续费",
    "付款",
    "星钻",
    "星石",
    "点券",
    "结晶",
    "祈愿",
    "抽取",
    "解锁",
    "补足",
    "限购",
    "¥",
    "￥",
    "top up",
    "top-up",
    "recharge",
    "exchange",
    "convert",
    "insufficient",
    "not enough",
    "payment",
)
REWARD_OVERLAY_KEYWORDS = (
    "获得物品",
    "点击屏幕继续",
    "点击继续",
    "Item Obtained",
    "Items Obtained",
    "Tap to continue",
    "Click to continue",
)
SAFE_DISMISS_XY = (640, 675)
TOP_TAB_BAR_ROI = (80, 0, 1120, 145)
BUY_SETTLE_TIMEOUT_SEC = 5.0
REWARD_CONFIRM_GRACE_AFTER_CLOSE_SEC = 2.2
_LABEL_STRIP_RE = re.compile(r"[\s:：·•【】\[\]()（）]+")
_STOCK_NUM_RE = re.compile(r"[x×*]?\d+")


def _clean_ocr_label(text: str) -> str:
    return _LABEL_STRIP_RE.sub("", str(text or "")).casefold()


@dataclass(frozen=True)
class CardMatch:
    item_key: str
    center_xy: tuple[int, int]
    score: float
    sold_out: bool


@dataclass(frozen=True)
class PurchaseModal:
    bbox: tuple[int, int, int, int]
    slider_left_xy: tuple[int, int]
    slider_right_xy: tuple[int, int]
    plus_btn_xy: tuple[int, int]
    cancel_xy: tuple[int, int]
    buy_xy: tuple[int, int]
    preview_roi: tuple[int, int, int, int]
    header_roi: tuple[int, int, int, int]
    title_roi: tuple[int, int, int, int]
    coin_roi: tuple[int, int, int, int]


class ShopBulkBuyVision:
    """Visual detector for grocery item cards, purchase quantity modal, and reward overlay."""

    def __init__(self, image_root: Path | None = None) -> None:
        base_dir = (image_root or RESOURCE) / "image" / "exploration"
        self._templates: dict[str, tuple[np.ndarray, np.ndarray, np.ndarray]] = {}
        self._cooking_vision: CookingVision | None = None
        missing: list[str] = []
        for key in ITEM_ORDER:
            tpl_path = base_dir / f"shop_{key}_icon.png"
            if not tpl_path.is_file():
                missing.append(str(tpl_path))
                continue
            raw = cv2.imdecode(np.fromfile(str(tpl_path), dtype=np.uint8), cv2.IMREAD_UNCHANGED)
            if raw is None or raw.ndim != 3 or raw.shape[2] != 4:
                missing.append(f"{tpl_path}(invalid)")
                continue
            bgr = np.ascontiguousarray(raw[:, :, :3])
            alpha = np.ascontiguousarray(raw[:, :, 3])
            mask3 = np.ascontiguousarray(cv2.merge([alpha, alpha, alpha]))
            self._templates[key] = (bgr, alpha, mask3)
        self.ready = len(self._templates) == len(ITEM_ORDER) and not missing

    def get_cooking_vision(self) -> CookingVision:
        if self._cooking_vision is None:
            self._cooking_vision = CookingVision()
        return self._cooking_vision

    @staticmethod
    def _detect_card_footers(frame: np.ndarray) -> list[tuple[int, int, int, int]]:
        b = frame[:, :, 0].astype(np.int16)
        g = frame[:, :, 1].astype(np.int16)
        r = frame[:, :, 2].astype(np.int16)
        footer_mask = (
            (r >= 45)
            & (r <= 82)
            & (g >= 45)
            & (g <= 82)
            & (b >= 42)
            & (b <= 80)
            & (np.abs(r - g) < 15)
            & (np.abs(r - b) < 16)
        )
        num_labels, _, stats, _ = cv2.connectedComponentsWithStats(footer_mask.astype(np.uint8))
        footers: list[tuple[int, int, int, int]] = []
        for idx in range(1, num_labels):
            fx, fy, fw, fh, area = (int(v) for v in stats[idx])
            if 105 <= fw <= 245 and 28 <= fh <= 80 and area >= 2200:
                footers.append((fx, fy, fw, fh))
        footers.sort(key=lambda c: (c[1] // 80, c[0]))
        return footers

    def _score_roi_bgr(
        self, roi: np.ndarray, scales: tuple[float, ...]
    ) -> dict[str, tuple[float, tuple[int, int], tuple[int, int]]]:
        """Return `{item_key: (best_score, center_xy_in_roi, (tw, th))}` using BGR matching."""
        rh, rw = roi.shape[:2]
        out: dict[str, tuple[float, tuple[int, int], tuple[int, int]]] = {}
        for key in ITEM_ORDER:
            tpl_bgr, _, _ = self._templates[key]
            bh, bw = tpl_bgr.shape[:2]
            best_score = -1.0
            best_center = (rw // 2, rh // 2)
            best_wh = (bw, bh)
            for s in scales:
                tw = max(12, int(round(bw * s)))
                th = max(12, int(round(bh * s)))
                if tw >= rw or th >= rh:
                    continue
                interp = cv2.INTER_AREA if s < 1.0 else cv2.INTER_LINEAR
                rt = cv2.resize(tpl_bgr, (tw, th), interpolation=interp)
                res = cv2.matchTemplate(roi, rt, cv2.TM_CCOEFF_NORMED)
                res = np.nan_to_num(res, nan=-1.0, posinf=-1.0, neginf=-1.0)
                _, mv, _, ml = cv2.minMaxLoc(res)
                mv_f = float(mv)
                if mv_f > best_score:
                    best_score = mv_f
                    best_center = (int(ml[0]) + tw // 2, int(ml[1]) + th // 2)
                    best_wh = (tw, th)
            out[key] = (best_score, best_center, best_wh)
        return out

    def find_item_card(self, frame: np.ndarray | None, item_key: str) -> CardMatch | None:
        if (
            not self.ready
            or item_key not in self._templates
            or frame is None
            or getattr(frame, "ndim", 0) != 3
            or frame.shape[2] < 3
        ):
            return None

        fh, fw_img = frame.shape[:2]
        footers = self._detect_card_footers(frame)
        median_fw = float(np.median([c[2] for c in footers])) if footers else 150.4

        best_match: CardMatch | None = None
        for fx, fy, fw, _ in footers:
            eff_fw = min(float(fw), median_fw * 1.06)
            by0 = max(0, fy - int(round(0.95 * eff_fw)))
            by1 = min(fh, max(by0 + 16, fy - int(round(0.14 * eff_fw))))
            bx0 = max(0, fx + int(round(0.05 * eff_fw)))
            bx1 = min(fw_img, max(bx0 + 16, fx + int(round(0.95 * eff_fw))))
            if by1 - by0 < 40 or bx1 - bx0 < 40:
                continue
            card_roi = frame[by0:by1, bx0:bx1, :3]
            sold_out = float(card_roi.mean()) < 162.0

            base_s = eff_fw / 150.4
            scales = (0.88 * base_s, 0.95 * base_s, 1.00 * base_s, 1.08 * base_s)
            scores = self._score_roi_bgr(card_roi, scales)
            target_score, _, _ = scores[item_key]
            other_best = max(scores[k][0] for k in ITEM_ORDER if k != item_key)
            if target_score >= 0.76 and (target_score - other_best) >= 0.15:
                card_cx = min(fw_img - 1, max(0, fx + int(round(eff_fw)) // 2))
                card_cy = min(fh - 1, max(0, (by0 + fy) // 2))
                if best_match is None or target_score > best_match.score:
                    best_match = CardMatch(
                        item_key=item_key,
                        center_xy=(card_cx, card_cy),
                        score=target_score,
                        sold_out=sold_out,
                    )

        if best_match is not None:
            return best_match

        # Fallback: direct multi-scale grid search in case yellow highlight border merged the footer
        gx0 = max(0, int(round(fw_img * 0.06)))
        gx1 = min(fw_img, int(round(fw_img * 0.96)))
        gy0 = max(0, int(round(fh * 0.10)))
        gy1 = min(fh, int(round(fh * 0.92)))
        grid_roi = frame[gy0:gy1, gx0:gx1, :3]
        if grid_roi.shape[0] < 60 or grid_roi.shape[1] < 60:
            return None

        target_scores = self._score_roi_bgr(grid_roi, (0.80, 0.90, 1.00, 1.10, 1.25))
        t_score, (tcx, tcy), (tw, th) = target_scores[item_key]
        if t_score < 0.76:
            return None

        px0 = max(0, tcx - tw // 2 - 8)
        px1 = min(grid_roi.shape[1], tcx + tw // 2 + 8)
        py0 = max(0, tcy - th // 2 - 8)
        py1 = min(grid_roi.shape[0], tcy + th // 2 + 8)
        local_patch = grid_roi[py0:py1, px0:px1]
        local_scores = self._score_roi_bgr(local_patch, (0.95, 1.00, 1.05))
        other_best = max(local_scores[k][0] for k in ITEM_ORDER if k != item_key)
        if (t_score - other_best) < 0.15:
            return None

        sold_out = float(local_patch.mean()) < 162.0
        return CardMatch(
            item_key=item_key,
            center_xy=(gx0 + tcx, gy0 + tcy),
            score=t_score,
            sold_out=sold_out,
        )

    @staticmethod
    def is_tab_underlined(frame: np.ndarray | None, tab_box: tuple[int, int, int, int]) -> bool:
        """Check whether the cream active-tab indicator pill sits directly under `tab_box`."""
        if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
            return False
        fh, fw_img = frame.shape[:2]
        bx, by, bw, bh = tab_box
        ux0 = max(0, bx - 20)
        ux1 = min(fw_img, bx + bw + 20)
        uy0 = min(fh, max(0, by + bh))
        uy1 = min(fh, by + bh + 36)
        if ux1 - ux0 < 20 or uy1 - uy0 < 6:
            return False
        band = frame[uy0:uy1, ux0:ux1, :3].astype(np.int16)
        bb, bg, br = band[:, :, 0], band[:, :, 1], band[:, :, 2]
        bright = (br >= 225) & (bg >= 220) & (bb >= 185) & ((br - bb) <= 55)
        max_row = float(bright.mean(axis=1).max()) if bright.size else 0.0
        return max_row >= 0.55 and float(bright.mean()) >= 0.10

    @staticmethod
    def _find_cream_dialog_bbox(
        frame: np.ndarray | None,
        *,
        min_w: int = 450,
        max_w: int = 1050,
        min_h: int = 260,
        max_h: int = 650,
    ) -> tuple[int, int, int, int] | None:
        if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
            return None
        b = frame[:, :, 0].astype(np.int16)
        g = frame[:, :, 1].astype(np.int16)
        r = frame[:, :, 2].astype(np.int16)
        cream = (r > 222) & (g > 218) & (b > 198) & (np.abs(r - g) < 16) & ((r - b) >= 8) & ((r - b) <= 42)
        num_labels, _, stats, _ = cv2.connectedComponentsWithStats(cream.astype(np.uint8))
        if num_labels <= 1:
            return None

        best_bbox: tuple[int, int, int, int] | None = None
        best_area = 0
        for idx in range(1, num_labels):
            x0, y0, mw, mh, area = (int(v) for v in stats[idx])
            if not (min_w <= mw <= max_w and min_h <= mh <= max_h):
                continue
            aspect = float(mw) / float(max(1, mh))
            if not (1.45 <= aspect <= 2.15):
                continue
            if area > best_area:
                best_area = area
                best_bbox = (x0, y0, mw, mh)
        return best_bbox

    @staticmethod
    def _has_two_separated_buttons(frame: np.ndarray, bbox: tuple[int, int, int, int]) -> bool:
        fh, fw_img = frame.shape[:2]
        x0, y0, mw, mh = bbox
        cancel_xy = (int(round(x0 + 0.313 * mw)), int(round(y0 + 0.902 * mh)))
        buy_xy = (int(round(x0 + 0.696 * mw)), int(round(y0 + 0.902 * mh)))
        for cx, cy in (cancel_xy, buy_xy):
            hw = max(12, int(round(0.08 * mw)))
            hh = max(8, int(round(0.04 * mh)))
            bx0, bx1 = max(0, cx - hw), min(fw_img, cx + hw)
            by0, by1 = max(0, cy - hh), min(fh, cy + hh)
            patch = frame[by0:by1, bx0:bx1, :3]
            if patch.size == 0:
                return False
            dark_ratio = float(((patch[:, :, 0] < 85) & (patch[:, :, 1] < 85) & (patch[:, :, 2] < 85)).mean())
            if dark_ratio < 0.45:
                return False

        # Reject single wide/centered buttons by requiring a cream gap between the two buttons.
        gap_cx = int(round(x0 + 0.50 * mw))
        gap_cy = int(round(y0 + 0.902 * mh))
        ghw = max(8, int(round(0.04 * mw)))
        ghh = max(6, int(round(0.03 * mh)))
        gx0, gx1 = max(0, gap_cx - ghw), min(fw_img, gap_cx + ghw)
        gy0, gy1 = max(0, gap_cy - ghh), min(fh, gap_cy + ghh)
        gap_patch = frame[gy0:gy1, gx0:gx1, :3]
        if gap_patch.size == 0:
            return False
        gap_dark = float(((gap_patch[:, :, 0] < 85) & (gap_patch[:, :, 1] < 85) & (gap_patch[:, :, 2] < 85)).mean())
        return gap_dark < 0.25

    @classmethod
    def detect_unexpected_dialog_cancel(cls, frame: np.ndarray | None) -> tuple[int, int] | None:
        """Detect a non-purchase cream dialog: returns left Cancel XY for 2-button modals, or (-1, -1)."""
        bbox = cls._find_cream_dialog_bbox(frame, min_w=380, max_w=1080, min_h=200, max_h=650)
        if bbox is None or frame is None:
            return None
        if cls._has_two_separated_buttons(frame, bbox):
            x0, y0, mw, mh = bbox
            return (int(round(x0 + 0.313 * mw)), int(round(y0 + 0.902 * mh)))
        return (-1, -1)

    @classmethod
    def detect_purchase_modal(cls, frame: np.ndarray | None) -> PurchaseModal | None:
        best_bbox = cls._find_cream_dialog_bbox(frame, min_w=450, max_w=1050, min_h=260, max_h=650)
        if best_bbox is None or frame is None:
            return None

        fh, fw_img = frame.shape[:2]
        x0, y0, mw, mh = best_bbox
        aspect = float(mw) / float(max(1, mh))
        if not (1.45 <= aspect <= 1.98):
            return None

        if not cls._has_two_separated_buttons(frame, best_bbox):
            return None

        # 1. Verify dark brown-grey modal header wings directly above `y0`
        hy0 = max(0, y0 - int(round(0.095 * mh)))
        hy1 = max(0, y0 - 2)
        if hy1 - hy0 < 10:
            return None
        for rx0, rx1 in ((0.08, 0.32), (0.68, 0.88)):
            wx0 = max(0, int(round(x0 + rx0 * mw)))
            wx1 = min(fw_img, int(round(x0 + rx1 * mw)))
            wing = frame[hy0:hy1, wx0:wx1, :3].astype(np.int16)
            if wing.size == 0:
                return None
            wb, wg, wr = wing[:, :, 0], wing[:, :, 1], wing[:, :, 2]
            spread = np.maximum(np.maximum(wr, wg), wb) - np.minimum(np.minimum(wr, wg), wb)
            hdr_ok = float(
                ((wb >= 35) & (wb <= 98) & (wg >= 35) & (wg <= 98) & (wr >= 35) & (wr <= 102) & (spread <= 22)).mean()
            )
            if hdr_ok < 0.55:
                return None

        # 2. Verify left teal circular item plate (absent on plain confirm/exchange popups)
        pcx = int(round(x0 + 0.20 * mw))
        pcy = int(round(y0 + 0.45 * mh))
        prx = max(16, int(round(0.085 * mw)))
        pry = max(16, int(round(0.145 * mh)))
        proi = frame[max(0, pcy - pry) : min(fh, pcy + pry), max(0, pcx - prx) : min(fw_img, pcx + prx), :3].astype(
            np.int16
        )
        if proi.size == 0:
            return None
        pb, pg, pr = proi[:, :, 0], proi[:, :, 1], proi[:, :, 2]
        teal_ratio = float(((pb > pr + 16) & (pg > pr + 8) & (pb >= 120) & (pr <= 165)).mean())
        if teal_ratio < 0.12:
            return None

        # 3. Verify warm gold coin currency indicator in total cost row (rejects gem/cash popups)
        cx0 = max(0, int(round(x0 + 0.68 * mw)))
        cx1 = min(fw_img, int(round(x0 + 0.92 * mw)))
        cy0 = max(0, int(round(y0 + 0.64 * mh)))
        cy1 = min(fh, int(round(y0 + 0.78 * mh)))
        croi = frame[cy0:cy1, cx0:cx1, :3].astype(np.int16)
        if croi.size == 0:
            return None
        cb, cg, cr = croi[:, :, 0], croi[:, :, 1], croi[:, :, 2]
        gold_ratio = float(((cr >= 185) & (cg >= 130) & (cb <= 125) & ((cr - cb) >= 75)).mean())
        if gold_ratio < 0.015:
            return None

        cancel_xy = (int(round(x0 + 0.313 * mw)), int(round(y0 + 0.902 * mh)))
        buy_xy = (int(round(x0 + 0.696 * mw)), int(round(y0 + 0.902 * mh)))
        hx0 = max(0, int(round(x0 + 0.28 * mw)))
        hy_roi = max(0, y0 - int(round(0.115 * mh)))
        hw_roi = max(20, min(fw_img - hx0, int(round(0.44 * mw))))
        hh_roi = max(16, min(fh - hy_roi, int(round(0.12 * mh))))

        return PurchaseModal(
            bbox=best_bbox,
            slider_left_xy=(int(round(x0 + 0.558 * mw)), int(round(y0 + 0.552 * mh))),
            slider_right_xy=(int(round(x0 + 0.832 * mw)), int(round(y0 + 0.552 * mh))),
            plus_btn_xy=(int(round(x0 + 0.880 * mw)), int(round(y0 + 0.552 * mh))),
            cancel_xy=cancel_xy,
            buy_xy=buy_xy,
            preview_roi=(
                max(0, int(round(x0 + 0.04 * mw))),
                max(0, int(round(y0 + 0.18 * mh))),
                max(20, min(fw_img - max(0, int(round(x0 + 0.04 * mw))), int(round(0.32 * mw)))),
                max(20, min(fh - max(0, int(round(y0 + 0.18 * mh))), int(round(0.56 * mh)))),
            ),
            header_roi=(hx0, hy_roi, hw_roi, hh_roi),
            title_roi=(
                max(0, int(round(x0 + 0.35 * mw))),
                max(0, int(round(y0 + 0.02 * mh))),
                max(20, min(fw_img - max(0, int(round(x0 + 0.35 * mw))), int(round(0.35 * mw)))),
                max(20, min(fh - max(0, int(round(y0 + 0.02 * mh))), int(round(0.24 * mh)))),
            ),
            coin_roi=(cx0, cy0, max(20, cx1 - cx0), max(16, cy1 - cy0)),
        )

    @staticmethod
    def is_slider_at_max(frame: np.ndarray | None, modal: PurchaseModal) -> bool:
        """Fail-closed check: require BOTH full yellow slider track AND greyed-out `[+]` button."""
        if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
            return False
        fh, fw_img = frame.shape[:2]
        x0, y0, mw, mh = modal.bbox

        sx0 = max(0, int(round(x0 + 0.72 * mw)))
        sx1 = min(fw_img, int(round(x0 + 0.83 * mw)))
        sy0 = max(0, int(round(y0 + 0.51 * mh)))
        sy1 = min(fh, int(round(y0 + 0.59 * mh)))
        bar = frame[sy0:sy1, sx0:sx1, :3].astype(np.int16)
        if bar.size == 0:
            return False
        sb, sg, sr = bar[:, :, 0], bar[:, :, 1], bar[:, :, 2]
        yel_ratio = float(((sr > 210) & (sg > 170) & (sb < 140) & ((sr - sb) > 80)).mean())
        dark_track_ratio = float(((sr < 85) & (sg < 85) & (sb < 85)).mean())
        if yel_ratio < 0.30 or dark_track_ratio > 0.10:
            return False

        px0 = max(0, int(round(x0 + 0.855 * mw)))
        px1 = min(fw_img, int(round(x0 + 0.905 * mw)))
        py0 = max(0, int(round(y0 + 0.51 * mh)))
        py1 = min(fh, int(round(y0 + 0.59 * mh)))
        plus = frame[py0:py1, px0:px1, :3].astype(np.int16)
        if plus.size == 0:
            return False
        plb, plg, plr = plus[:, :, 0], plus[:, :, 1], plus[:, :, 2]
        plus_dark = float(((plr < 85) & (plg < 85) & (plb < 85)).mean())
        plus_grey = float(
            ((plr >= 100) & (plr <= 175) & (np.abs(plr - plg) <= 18) & (np.abs(plr - plb) <= 18)).mean()
        )
        return plus_dark < 0.08 and plus_grey >= 0.15

    def match_modal_preview(self, frame: np.ndarray | None, modal: PurchaseModal, item_key: str) -> bool:
        """Strictly match left circular preview icon using BGR+alpha template matching."""
        if (
            not self.ready
            or item_key not in self._templates
            or frame is None
            or getattr(frame, "ndim", 0) != 3
            or frame.shape[2] < 3
        ):
            return False

        px, py, pw, ph = modal.preview_roi
        fh, fw_img = frame.shape[:2]
        preview = frame[max(0, py) : min(fh, py + ph), max(0, px) : min(fw_img, px + pw), :3]
        if preview.shape[0] < 24 or preview.shape[1] < 24:
            return False

        scores: dict[str, float] = {}
        for key in ITEM_ORDER:
            tpl_bgr, alpha, _ = self._templates[key]
            bh, bw = tpl_bgr.shape[:2]
            best = 0.0
            for s in np.linspace(0.85, 1.45, 13):
                tw = max(12, int(round(bw * float(s))))
                th = max(12, int(round(bh * float(s))))
                if tw >= preview.shape[1] or th >= preview.shape[0]:
                    continue
                interp = cv2.INTER_AREA if s < 1.0 else cv2.INTER_LINEAR
                rt = cv2.resize(tpl_bgr, (tw, th), interpolation=interp)
                rm = (cv2.resize(alpha, (tw, th), interpolation=cv2.INTER_NEAREST) >= 128).astype(np.uint8) * 255
                rm3 = cv2.merge([rm, rm, rm])
                cc_map = cv2.matchTemplate(preview, rt, cv2.TM_CCOEFF_NORMED, mask=rm3)
                cc_map = np.nan_to_num(cc_map, nan=0.0, posinf=0.0, neginf=0.0)
                _, cc_val, _, max_loc = cv2.minMaxLoc(cc_map)
                lx, ly = int(max_loc[0]), int(max_loc[1])
                patch = preview[ly : ly + th, lx : lx + tw]
                sq_map = cv2.matchTemplate(patch, rt, cv2.TM_SQDIFF_NORMED, mask=rm3)
                sq_val = 1.0 - float(np.nan_to_num(sq_map[0, 0], nan=1.0, posinf=1.0, neginf=1.0))
                combined = min(float(cc_val), sq_val)
                if combined > best:
                    best = combined
            scores[key] = best

        target_score = scores[item_key]
        best_other = max(scores[k] for k in ITEM_ORDER if k != item_key)
        return target_score >= 0.72 and (target_score - best_other) >= 0.08

    def validate_modal_for_item(
        self,
        frame: np.ndarray | None,
        modal: PurchaseModal,
        item_key: str,
        runtime=None,
    ) -> tuple[bool, str]:
        """Validate preview icon, modal header, exact item name, Buy label, and absence of forbidden terms."""
        if not self.match_modal_preview(frame, modal, item_key):
            return (False, "preview_mismatch")

        if runtime is None or frame is None:
            return (True, "")

        fh, fw_img = frame.shape[:2]
        x0, y0, mw, mh = modal.bbox
        fx0 = max(0, x0)
        fy0 = max(0, y0 - int(round(0.12 * mh)))
        full_modal_roi = (
            fx0,
            fy0,
            max(1, min(fw_img, x0 + mw) - fx0),
            max(1, min(fh, y0 + mh) - fy0),
        )

        if callable(getattr(runtime, "ocr", None)):
            hits = runtime.ocr(roi=full_modal_roi, frame=frame)
            if not hits:
                return (False, "modal_ocr_empty")

            for hit in hits:
                lowered = str(hit.text).casefold()
                if any(kw in lowered for kw in MODAL_FORBIDDEN_KEYWORDS):
                    return (False, "forbidden_modal_keyword")

            header_hits = [h for h in hits if h.center[1] <= y0 + 0.06 * mh]
            if not any(any(t in str(h.text).casefold() for t in MODAL_HEADER_TITLES) for h in header_hits):
                return (False, "modal_header_mismatch")

            title_hits = [
                h
                for h in hits
                if (y0 <= h.center[1] <= y0 + 0.30 * mh) and (x0 + 0.30 * mw <= h.center[0] <= x0 + 0.85 * mw)
            ]
            name_labels: list[str] = []
            for h in title_hits:
                cleaned = _clean_ocr_label(h.text)
                if not cleaned or _STOCK_NUM_RE.fullmatch(cleaned):
                    continue
                name_labels.append(cleaned)
            expected_names = ITEM_EXACT_NAMES[item_key]
            if not name_labels or any(lbl not in expected_names for lbl in name_labels):
                return (False, "item_name_mismatch")

            buy_hits = [
                h
                for h in hits
                if abs(h.center[0] - modal.buy_xy[0]) <= 0.16 * mw
                and abs(h.center[1] - modal.buy_xy[1]) <= 0.08 * mh
            ]
            if not buy_hits or any(_clean_ocr_label(h.text) not in MODAL_BUY_BUTTON_LABELS for h in buy_hits):
                return (False, "buy_button_mismatch")

            return (True, "")

        if callable(getattr(runtime, "find_text", None)):
            if runtime.find_text(MODAL_FORBIDDEN_KEYWORDS, roi=full_modal_roi, frame=frame, ignore_case=True) is not None:
                return (False, "forbidden_modal_keyword")
            if runtime.find_text(("购买物品", "Purchase Item", "Purchase"), roi=modal.header_roi, frame=frame, ignore_case=True) is None:
                return (False, "modal_header_mismatch")
            if runtime.find_text(tuple(ITEM_EXACT_NAMES[item_key]), roi=modal.title_roi, frame=frame, exact=True, ignore_case=True) is None:
                return (False, "item_name_mismatch")

        return (True, "")

    def verify_modal_item(
        self,
        frame: np.ndarray | None,
        modal: PurchaseModal,
        item_key: str,
        runtime=None,
    ) -> bool:
        ok, _ = self.validate_modal_for_item(frame, modal, item_key, runtime=runtime)
        return ok

    @staticmethod
    def is_reward_overlay(frame: np.ndarray | None, cooking_vision=None, runtime=None) -> bool:
        if frame is None or getattr(frame, "ndim", 0) != 3 or frame.shape[2] < 3:
            return False

        fh, fw = frame.shape[:2]
        if cooking_vision is None:
            try:
                cooking_vision = CookingVision()
            except Exception:
                cooking_vision = None

        if cooking_vision is not None and getattr(cooking_vision, "reward_ready", False):
            chk = frame
            if fh != 720 and fh > 0:
                new_w = max(320, int(round(fw * (720.0 / float(fh)))))
                chk = cv2.resize(
                    frame[:, :, :3],
                    (new_w, 720),
                    interpolation=cv2.INTER_AREA if fh > 720 else cv2.INTER_LINEAR,
                )
            if cooking_vision.detect_reward(chk) is not None or cooking_vision.detect_reward_title(chk) is not None:
                return True

        # Structural fallback: darkened backdrop + golden top banner + bottom cream prompt
        top_banner = frame[int(fh * 0.14) : int(fh * 0.23), int(fw * 0.42) : int(fw * 0.68), :3]
        bottom_prompt = frame[int(fh * 0.89) : int(fh * 0.96), int(fw * 0.40) : int(fw * 0.60), :3]
        corners = frame[0 : max(8, int(fh * 0.08)), 0 : max(8, int(fw * 0.08)), :3]
        if top_banner.size > 0 and bottom_prompt.size > 0 and corners.size > 0:
            dark_bg = float(corners.mean()) < 105.0
            tb = top_banner[:, :, 0].astype(np.int16)
            tg = top_banner[:, :, 1].astype(np.int16)
            tr = top_banner[:, :, 2].astype(np.int16)
            gold_ratio = float(((tr > 205) & (tg > 180) & (tb < 150) & ((tr - tb) > 75)).mean())
            bp = bottom_prompt
            cream_ratio = float(((bp[:, :, 2] > 180) & (bp[:, :, 1] > 175) & (bp[:, :, 0] > 155)).mean())
            if dark_bg and gold_ratio >= 0.025 and cream_ratio >= 0.015:
                return True

        if runtime is not None and callable(getattr(runtime, "find_text", None)):
            if runtime.find_text(REWARD_OVERLAY_KEYWORDS, roi=(260, 80, 760, 620), frame=frame, ignore_case=True) is not None:
                return True

        return False


def _parse_shop_params(params: dict[str, Any]) -> tuple[list[str], int]:
    raw_items = params.get("items")
    selected: list[str] = []
    if isinstance(raw_items, dict):
        selected = [k for k in ITEM_ORDER if bool(raw_items.get(k, False))]
    elif isinstance(raw_items, (list, tuple)):
        selected = [k for k in ITEM_ORDER if k in raw_items]
    elif not params.get("from_ui", False):
        selected = list(ITEM_ORDER)

    if bool(params.get("use_custom_loops", False)):
        raw_loops = params.get("custom_loops", 10)
    else:
        raw_loops = params.get("loops", 10)
    try:
        loops = int(str(raw_loops).strip())
    except (TypeError, ValueError):
        loops = 10
    loops = max(1, min(999, loops))
    return (selected, loops)


@dataclass(frozen=True)
class ShopBulkBuyResult:
    succeeded: bool
    loops: int
    total_deals: int
    counts: dict[str, int]
    stop_reason: str = ""


def _frame_has_forbidden_text(runtime, frame: np.ndarray) -> bool:
    if runtime is None or not callable(getattr(runtime, "find_text", None)):
        return False
    return runtime.find_text(MODAL_FORBIDDEN_KEYWORDS, roi=(180, 70, 920, 580), frame=frame, ignore_case=True) is not None


def _ensure_grocery_tab_active(
    runtime: Runtime,
    vision: ShopBulkBuyVision,
    frame: np.ndarray,
    *,
    allow_switch: bool = True,
) -> tuple[bool, np.ndarray, str]:
    """Ensure the shop is specifically on the active Groceries (`杂货小物`) tab."""
    if not callable(getattr(runtime, "find_text", None)):
        return (any(vision.find_item_card(frame, k) is not None for k in ITEM_ORDER), frame, "")

    tab_hit = runtime.find_text(GROCERY_TAB_KEYWORDS, roi=TOP_TAB_BAR_ROI, frame=frame, ignore_case=True)
    if tab_hit is not None:
        if vision.is_tab_underlined(frame, tab_hit.box):
            return (True, frame, "")
        if allow_switch and callable(getattr(runtime, "click_box", None)):
            runtime.click_box(tab_hit.box, post_delay=0.55)
            frame = runtime.capture()
            tab_hit2 = runtime.find_text(GROCERY_TAB_KEYWORDS, roi=TOP_TAB_BAR_ROI, frame=frame, ignore_case=True)
            if tab_hit2 is not None and vision.is_tab_underlined(frame, tab_hit2.box):
                return (True, frame, "")
        return (False, frame, "wrong_shop_tab")

    if runtime.find_text(NON_GROCERY_SHOP_TAB_KEYWORDS, roi=TOP_TAB_BAR_ROI, frame=frame, ignore_case=True) is not None:
        return (False, frame, "wrong_shop_tab")

    # Unit tests or headless fakes without tab labels rendered fall back to visible grocery cards.
    if any(vision.find_item_card(frame, k) is not None for k in ITEM_ORDER):
        return (True, frame, "")
    return (False, frame, "shop_not_found")


def _cancel_if_safe(runtime: Runtime, vision: ShopBulkBuyVision, frame: np.ndarray | None) -> bool:
    """Close only verified 2-button dialogs via their left Cancel button; never click single-button alerts."""
    if frame is None:
        return False
    modal = vision.detect_purchase_modal(frame)
    if modal is not None:
        runtime.click(modal.cancel_xy[0], modal.cancel_xy[1], post_delay=0.35)
        return True
    cancel_xy = vision.detect_unexpected_dialog_cancel(frame)
    if cancel_xy is not None and cancel_xy[0] >= 0:
        runtime.click(cancel_xy[0], cancel_xy[1], post_delay=0.35)
        return True
    return False


def run_shop_bulk_buy(
    runtime: Runtime,
    params: dict[str, Any],
    *,
    vision: ShopBulkBuyVision | None = None,
    cooking_vision=None,
    network_guard: NetworkReconnectGuard | None = None,
) -> ShopBulkBuyResult:
    """Execute the bulk grocery purchase state machine on `runtime`."""
    vision = vision or ShopBulkBuyVision()
    if not vision.ready:
        runtime.log("缺少商店批量购买食材模板（resource/image/exploration/shop_*_icon.png），任务无法启动。")
        return ShopBulkBuyResult(False, 0, 0, {}, stop_reason="missing_templates")

    cooking_vision = cooking_vision if cooking_vision is not None else vision.get_cooking_vision()
    if network_guard is None and getattr(runtime, "context", None) is not None:
        network_guard = NetworkReconnectGuard.from_context(runtime.context, params=params)

    selected_items, loops = _parse_shop_params(params or {})
    if not selected_items:
        runtime.log("未勾选任何要购买的食材（肉 / 蛋 / 奶），商店批量购买安全结束。")
        return ShopBulkBuyResult(True, loops, 0, {}, stop_reason="no_items_selected")

    completed_counts: dict[str, int] = {k: 0 for k in selected_items}
    items_cn = "、".join(ITEM_CN_NAME[k] for k in selected_items)
    runtime.log(f"商店批量购买食材已启动：将依次购买【{items_cn}】，每种循环 {loops} 次（单次拉满 10 份）。")

    def _check_network(curr_frame: np.ndarray, *, recover_to_shop: bool = False) -> tuple[bool, np.ndarray, str]:
        if network_guard is None:
            return (True, curr_frame, "")
        net_res = network_guard.check_and_recover(runtime, curr_frame, require_visual_hint=True)
        if net_res.fatal:
            return (False, curr_frame, "network_disconnect")
        if net_res.status == "stopped" or runtime.stopped:
            return (False, curr_frame, "manual_stop")
        if net_res.recovered:
            after_frame = runtime.capture()
            if not recover_to_shop:
                return (False, after_frame, "network_reconnected_shop_closed")
            in_shop, checked_frame, _ = _ensure_grocery_tab_active(runtime, vision, after_frame, allow_switch=True)
            if not in_shop:
                return (False, checked_frame, "network_reconnected_shop_closed")
            return (True, checked_frame, "")
        return (True, curr_frame, "")

    # 1. Pre-flight: network recovery + clean residual reward/dialog overlays
    frame = runtime.capture()
    net_ok, frame, net_reason = _check_network(frame, recover_to_shop=True)
    if not net_ok:
        runtime.log("商店批量购买前检测到网络异常或已退回主世界，任务已安全停止。")
        return ShopBulkBuyResult(False, loops, 0, completed_counts, stop_reason=net_reason)

    for _ in range(3):
        if runtime.stopped:
            return ShopBulkBuyResult(False, loops, 0, completed_counts, stop_reason="manual_stop")
        if vision.is_reward_overlay(frame, cooking_vision=cooking_vision, runtime=runtime):
            runtime.log("检测到残留「获得物品」结算画面，先点击关闭。", detail=True)
            runtime.click(SAFE_DISMISS_XY[0], SAFE_DISMISS_XY[1], post_delay=0.50)
            frame = runtime.capture()
            continue
        if _cancel_if_safe(runtime, vision, frame):
            runtime.log("检测到残留弹窗，已点击「取消」回到商店。", detail=True)
            frame = runtime.capture()
            continue
        break

    # 2. Strictly confirm we are on the Groceries (`杂货小物`) tab before any card interaction
    tab_ok, frame, tab_reason = _ensure_grocery_tab_active(runtime, vision, frame, allow_switch=True)
    if not tab_ok:
        if tab_reason == "wrong_shop_tab":
            runtime.log("当前不在「杂货小物」商店页签且未能切换成功，为防误买其他页签商品已停止任务。")
        else:
            runtime.log("未检测到杂货商店界面，请先在游戏内打开商店「杂货小物」页面后再运行。")
        return ShopBulkBuyResult(False, loops, 0, completed_counts, stop_reason=tab_reason or "shop_not_found")

    abort_reason = ""
    scroll_offset = 0

    for item_key in selected_items:
        if runtime.stopped or abort_reason:
            break
        item_name = ITEM_CN_NAME[item_key]

        # Reset list scroll back to top before searching for the next item so top items are never missed
        if scroll_offset > 0:
            runtime.log(f"切换目标【{item_name}】前先将商品列表滚回顶部。", detail=True)
            runtime.scroll(640, 380, dy=240 * scroll_offset, steps=3 * scroll_offset, post_delay=0.45)
            scroll_offset = 0

        scrolled_down_once = False
        scrolled_top_once = False

        for round_idx in range(1, loops + 1):
            if runtime.stopped or abort_reason:
                break

            frame = runtime.capture()
            net_ok, frame, net_reason = _check_network(frame, recover_to_shop=True)
            if not net_ok:
                abort_reason = net_reason
                break

            card = vision.find_item_card(frame, item_key)
            if card is None and not scrolled_down_once:
                scrolled_down_once = True
                runtime.log(f"当前视野未找到「{item_name}」商品卡片，向下滚动一次查找。", detail=True)
                runtime.scroll(640, 380, dy=-240, steps=3, post_delay=0.45)
                scroll_offset += 1
                frame = runtime.capture()
                card = vision.find_item_card(frame, item_key)

            if card is None and not scrolled_top_once:
                scrolled_top_once = True
                up_steps = max(2, scroll_offset or 2)
                runtime.log(f"向下未找到「{item_name}」，尝试滚回列表顶部复查。", detail=True)
                runtime.scroll(640, 380, dy=240 * up_steps, steps=3 * up_steps, post_delay=0.45)
                scroll_offset = 0
                frame = runtime.capture()
                card = vision.find_item_card(frame, item_key)

            if card is None:
                runtime.log(f"未在商店页面识别到「{item_name}」商品卡片，跳过该项。")
                break
            if card.sold_out:
                runtime.log(f"检测到「{item_name}」已售罄，跳过该项。")
                break

            # Open purchase modal
            runtime.click(card.center_xy[0], card.center_xy[1], post_delay=0.35)
            modal: PurchaseModal | None = None
            modal_frame = None
            modal_deadline = task_time.monotonic() + 2.8
            retried_open = False
            while not runtime.stopped:
                chk = runtime.capture()
                net_ok, chk, net_reason = _check_network(chk, recover_to_shop=False)
                if not net_ok:
                    abort_reason = net_reason
                    break
                m = vision.detect_purchase_modal(chk)
                if m is not None:
                    modal = m
                    modal_frame = chk
                    break
                unexpected_cancel = vision.detect_unexpected_dialog_cancel(chk)
                if unexpected_cancel is not None or _frame_has_forbidden_text(runtime, chk):
                    if unexpected_cancel is not None and unexpected_cancel[0] >= 0:
                        runtime.click(unexpected_cancel[0], unexpected_cancel[1], post_delay=0.35)
                    abort_reason = "forbidden_modal"
                    runtime.log(f"点击「{item_name}」后出现非预期的兑换/充值或提醒弹窗，已中止购买。")
                    break
                now_m = task_time.monotonic()
                if not retried_open and (modal_deadline - now_m) <= 1.6:
                    retried_open = True
                    runtime.click(card.center_xy[0], card.center_xy[1], post_delay=0.30)
                if now_m >= modal_deadline:
                    break
                runtime.sleep(0.20)

            if abort_reason:
                break
            if modal is None or modal_frame is None:
                abort_reason = "modal_open_timeout"
                runtime.log(f"点击「{item_name}」后未弹出有效的购买窗口（第 {round_idx}/{loops} 次），安全停止。")
                break

            # Mandatory per-round check: icon preview + header title + exact item name + Buy label + no forbidden terms
            valid_ok, valid_reason = vision.validate_modal_for_item(modal_frame, modal, item_key, runtime=runtime)
            if not valid_ok:
                runtime.click(modal.cancel_xy[0], modal.cancel_xy[1], post_delay=0.40)
                abort_reason = "forbidden_modal" if valid_reason == "forbidden_modal_keyword" else "modal_verify_failed"
                runtime.log(
                    f"第 {round_idx}/{loops} 轮弹窗安全校验未通过（{valid_reason}，目标「{item_name}」），"
                    "为防误买已取消弹窗并中止任务。"
                )
                break

            # Drag slider to max (10) and strictly verify (retry once + mandatory re-verify before clicking Buy)
            runtime.swipe(
                modal.slider_left_xy[0],
                modal.slider_left_xy[1],
                modal.slider_right_xy[0],
                modal.slider_right_xy[1],
                duration_ms=120,
                end_hold_ms=60,
                post_delay=0.15,
            )
            slider_frame = runtime.capture()
            post_modal = vision.detect_purchase_modal(slider_frame)
            slider_ok = post_modal is not None and vision.is_slider_at_max(slider_frame, post_modal)
            if not slider_ok:
                runtime.click(modal.slider_right_xy[0], modal.slider_right_xy[1], post_delay=0.10)
                runtime.click(modal.plus_btn_xy[0], modal.plus_btn_xy[1], post_delay=0.10)
                runtime.swipe(
                    modal.slider_left_xy[0],
                    modal.slider_left_xy[1],
                    modal.slider_right_xy[0],
                    modal.slider_right_xy[1],
                    duration_ms=120,
                    end_hold_ms=60,
                    post_delay=0.15,
                )
                slider_frame = runtime.capture()
                post_modal = vision.detect_purchase_modal(slider_frame)
                slider_ok = post_modal is not None and vision.is_slider_at_max(slider_frame, post_modal)

            if not slider_ok or post_modal is None:
                _cancel_if_safe(runtime, vision, slider_frame)
                abort_reason = "slider_not_max"
                runtime.log(f"购买「{item_name}」第 {round_idx}/{loops} 轮未能确认数量滑块已拉满，为防异常购买已取消并停止。")
                break

            # Re-verify preview icon on post-slider frame right before clicking Buy
            if not vision.match_modal_preview(slider_frame, post_modal, item_key):
                runtime.click(post_modal.cancel_xy[0], post_modal.cancel_xy[1], post_delay=0.40)
                abort_reason = "modal_verify_failed"
                runtime.log(f"拉满滑块后复核「{item_name}」预览图异常，已取消弹窗并中止。")
                break

            # Click Buy EXACTLY ONCE per round (never double-click on slow network) and wait for confirmed reward
            runtime.click(post_modal.buy_xy[0], post_modal.buy_xy[1], post_delay=0.25)
            buy_deadline = task_time.monotonic() + BUY_SETTLE_TIMEOUT_SEC
            modal_closed_at: float | None = None
            saw_reward = False
            while not runtime.stopped:
                chk = runtime.capture()
                net_ok, chk, net_reason = _check_network(chk, recover_to_shop=False)
                if not net_ok:
                    abort_reason = net_reason
                    break

                if vision.is_reward_overlay(chk, cooking_vision=cooking_vision, runtime=runtime):
                    saw_reward = True
                    break

                still_modal = vision.detect_purchase_modal(chk)
                now_b = task_time.monotonic()
                if still_modal is not None:
                    if _frame_has_forbidden_text(runtime, chk):
                        runtime.click(still_modal.cancel_xy[0], still_modal.cancel_xy[1], post_delay=0.35)
                        abort_reason = "insufficient_or_rejected"
                        break
                    if now_b >= buy_deadline:
                        runtime.click(still_modal.cancel_xy[0], still_modal.cancel_xy[1], post_delay=0.35)
                        abort_reason = "insufficient_or_rejected"
                        break
                else:
                    unexpected_cancel = vision.detect_unexpected_dialog_cancel(chk)
                    if unexpected_cancel is not None or _frame_has_forbidden_text(runtime, chk):
                        if unexpected_cancel is not None and unexpected_cancel[0] >= 0:
                            runtime.click(unexpected_cancel[0], unexpected_cancel[1], post_delay=0.35)
                        abort_reason = "insufficient_or_rejected"
                        break
                    if modal_closed_at is None:
                        modal_closed_at = now_b
                    if now_b >= buy_deadline or (now_b - modal_closed_at) >= REWARD_CONFIRM_GRACE_AFTER_CLOSE_SEC:
                        abort_reason = "reward_not_confirmed"
                        break

                runtime.sleep(0.18)

            if abort_reason == "insufficient_or_rejected":
                runtime.log(f"购买「{item_name}」第 {round_idx}/{loops} 轮未能成交（可能金币不足、限购或触发提示框），已安全中止。")
                break
            if abort_reason == "reward_not_confirmed":
                runtime.log(f"购买「{item_name}」第 {round_idx}/{loops} 轮弹窗消失但未检测到「获得物品」结算确认，未计入成交并已停止。")
                break
            if abort_reason or not saw_reward:
                if not abort_reason and runtime.stopped:
                    abort_reason = "manual_stop"
                break

            # Confirmed deal! Increment only after reward overlay was observed
            completed_counts[item_key] += 1

            # Dismiss "获得物品" overlay ONLY while reward overlay is visibly present
            dismiss_deadline = task_time.monotonic() + 3.0
            dismiss_clicks = 0
            dismissed_clean = False
            while not runtime.stopped and task_time.monotonic() < dismiss_deadline:
                chk = runtime.capture()
                if vision.is_reward_overlay(chk, cooking_vision=cooking_vision, runtime=runtime):
                    if dismiss_clicks >= 5:
                        break
                    dismiss_clicks += 1
                    runtime.click(SAFE_DISMISS_XY[0], SAFE_DISMISS_XY[1], post_delay=0.32)
                    continue
                dismissed_clean = True
                break

            if not dismissed_clean and not runtime.stopped:
                abort_reason = "reward_dismiss_timeout"
                runtime.log(f"购买「{item_name}」第 {round_idx}/{loops} 轮关闭「获得物品」结算画面超时，已停止。")
                break

            if round_idx % 5 == 0 or round_idx == loops:
                runtime.log(f"【{item_name}】已购买 {round_idx}/{loops} 次。")

    total_deals = sum(completed_counts.values())
    parts = [f"{ITEM_CN_NAME[k]} ×{completed_counts[k]} 次" for k in selected_items]
    summary = "、".join(parts)
    if runtime.stopped and not abort_reason:
        abort_reason = "manual_stop"
    if abort_reason:
        if abort_reason == "manual_stop":
            runtime.log(f"商店批量购买已手动停止：{summary}（共成交 {total_deals} 次）。")
        else:
            runtime.log(f"商店批量购买异常中止（{abort_reason}）：{summary}（共成交 {total_deals} 次）。")
        return ShopBulkBuyResult(False, loops, total_deals, completed_counts, stop_reason=abort_reason)

    runtime.log(f"商店批量购买完成：{summary}（共成交 {total_deals} 次）。")
    return ShopBulkBuyResult(True, loops, total_deals, completed_counts, stop_reason="")


@agent_action("maapetit.shop_bulk_buy")
class ShopBulkBuyAction(CustomAction):
    """Standalone bulk grocery purchase loop for 《星布谷地》."""

    def run(self, context, argv):
        params = parse_custom_param(getattr(argv, "custom_action_param", None), "商店批量购买参数")
        runtime = Runtime(context, allow_background=False)
        vision = ShopBulkBuyVision()
        cooking_vision = CookingVision()
        network_guard = NetworkReconnectGuard.from_context(getattr(runtime, "context", context), params=params)
        result = run_shop_bulk_buy(
            runtime,
            params,
            vision=vision,
            cooking_vision=cooking_vision,
            network_guard=network_guard,
        )

        record_task_metrics(
            loops=result.loops,
            total_deals=result.total_deals,
            meat_deals=result.counts.get("meat", 0),
            egg_deals=result.counts.get("egg", 0),
            milk_deals=result.counts.get("milk", 0),
            stop_reason=result.stop_reason,
        )
        return result.succeeded
