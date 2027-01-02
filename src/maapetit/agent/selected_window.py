"""The window the user manually selected in the client's 画面与窗口采集 card.

When set, it is authoritative: the client and therefore the connected controller
point at exactly this window, which may be a streaming host (e.g. Moonlight with
class ``SDL_app`` and title ``PetitPlanet - Moonlight``) rather than the game's
own ``UnityWndClass`` window. Class/title safety checks must accept it.

Source order:
1. ``PI_MAAPETIT_SELECTED_WINDOW`` (JSON injected by the host, authoritative);
2. ``settings.selectedWindow`` in ``config/mxu-*.json`` (fallback for launches
   that did not pass the environment, e.g. start_game bootstrap).
"""
from __future__ import annotations

import json
import os
from functools import lru_cache
from typing import Any, cast

from maapetit.agent.client_config import mxu_config
from maapetit.paths import app_root

ENV_KEY = "PI_MAAPETIT_SELECTED_WINDOW"


def _has_identity(value: object) -> bool:
    if not isinstance(value, dict):
        return False
    return any(
        isinstance(item, str) and item.strip()
        for item in (value.get("windowName"), value.get("className"))
    )


def _parse(raw: object) -> dict[str, Any] | None:
    if isinstance(raw, dict):
        value = raw
    elif isinstance(raw, str) and raw.strip():
        try:
            value = json.loads(raw)
        except (ValueError, TypeError):
            return None
    else:
        return None
    if not isinstance(value, dict):
        return None
    handle = value.get("handle")
    if handle is not None and (type(handle) is not int or handle < 0):
        return None
    for key in ("windowName", "className", "processPath"):
        field = value.get(key)
        if field is not None and not isinstance(field, str):
            return None
    process_id = value.get("processId")
    if process_id is not None and (
        type(process_id) is not int or not 0 <= process_id <= 0xFFFFFFFF
    ):
        return None
    if not ((isinstance(handle, int) and handle > 0) or _has_identity(value)):
        return None
    return cast(dict[str, Any], value)


def _from_config() -> dict[str, Any] | None:
    try:
        config = mxu_config(app_root()) or {}
        return _parse((config.get("settings") or {}).get("selectedWindow"))
    except (OSError, ValueError, TypeError, AttributeError):
        return None


@lru_cache(maxsize=1)
def _cached_config_selection() -> dict[str, Any] | None:
    """Read the config fallback once per process.

    The config file is rewritten by the client when the user changes the
    selection, and a task always starts a new Agent process, so one read is
    enough for a run. Reading it on every call would add a disk read to every
    captured frame in automatic mode.
    """
    return _from_config()


@lru_cache(maxsize=1)
def _manual_window_supported() -> bool:
    """Whether this Agent process belongs to a Win32 controller."""
    raw = os.environ.get("PI_CONTROLLER")
    if not raw:
        return False
    try:
        controller = json.loads(raw)
    except (ValueError, TypeError):
        return False
    if not isinstance(controller, dict):
        return False
    controller_type = controller.get("type")
    return isinstance(controller_type, str) and controller_type == "Win32"


def selected_window() -> dict[str, Any] | None:
    """Return the manually selected window identity, or ``None`` for auto mode."""
    # Manual window selection is a Win32-only feature. A stale selection left
    # in the settings must not change capture/navigation for other controllers.
    if not _manual_window_supported():
        return None
    value = _parse(os.environ.get(ENV_KEY))
    if value is not None:
        return value
    return _cached_config_selection()


def _normalize_title(title: object) -> str:
    return str(title or "").strip().lower()


def matches_selected_class_title(class_name: object, title: object) -> bool:
    """Whether a live window's class/title match the saved manual selection.

    Every identity field that was saved (title and/or class name) must match.
    A saved title/class pair must both still be equal, so a parent/menu window
    of the same streaming application does not count as the selected window.
    """
    value = selected_window()
    if not value:
        return False
    saved_title = value.get("windowName")
    saved_class = value.get("className")
    if isinstance(saved_title, str) and saved_title.strip():
        if _normalize_title(saved_title) != _normalize_title(title):
            return False
    if isinstance(saved_class, str) and saved_class.strip():
        if saved_class.strip().lower() != str(class_name or "").strip().lower():
            return False
    return bool(
        (isinstance(saved_title, str) and saved_title.strip())
        or (isinstance(saved_class, str) and saved_class.strip())
    )


def accepts_window(hwnd: object, class_name: object, title: object) -> bool:
    """True when the connected window is the manual selection.

    A saved HWND is not accepted on its own because a closed window's HWND can
    be reused by a different window (such as a parent/menu window). Without any
    saved title/class identity, only the saved HWND is used, which keeps an
    older handle-only selection valid.
    """
    value = selected_window()
    if not value:
        return False
    if not _has_identity(value):
        saved_handle = value.get("handle")
        return type(hwnd) is int and type(saved_handle) is int and hwnd == saved_handle
    return matches_selected_class_title(class_name, title)
