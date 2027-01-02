"""Manual game-window selection shared by client and Agent."""
from __future__ import annotations

import json

import pytest

from maapetit.agent import selected_window as sw


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv(sw.ENV_KEY, raising=False)
    monkeypatch.setenv("PI_CONTROLLER", json.dumps({"name": "petit_windows", "type": "Win32"}))
    monkeypatch.setattr(sw, "_from_config", lambda: None)
    sw._cached_config_selection.cache_clear()
    sw._manual_window_supported.cache_clear()
    yield
    sw._cached_config_selection.cache_clear()
    sw._manual_window_supported.cache_clear()


def _select(monkeypatch, **value):
    monkeypatch.setenv(sw.ENV_KEY, json.dumps(value))


def test_no_selection_means_auto(monkeypatch):
    assert sw.selected_window() is None
    assert not sw.accepts_window(1, "SDL_app", "PetitPlanet - Moonlight")


def test_non_win32_controller_ignores_a_stale_selection(monkeypatch):
    _select(monkeypatch, handle=1, windowName="PetitPlanet - Moonlight", className="SDL_app")
    monkeypatch.setenv("PI_CONTROLLER", json.dumps({"name": "petit_adb", "type": "Adb"}))
    assert sw.selected_window() is None
    assert not sw.accepts_window(1, "SDL_app", "PetitPlanet - Moonlight")


def test_blank_identity_is_not_a_valid_selection(monkeypatch):
    _select(monkeypatch, handle=1, windowName="  ", className="")
    assert sw.selected_window() is not None
    assert not sw.matches_selected_class_title("SDL_app", "")


def test_moonlight_window_is_accepted_by_identity(monkeypatch):
    _select(monkeypatch, handle=1, windowName="PetitPlanet - Moonlight", className="SDL_app")
    assert sw.accepts_window(1, "SDL_app", "PetitPlanet - Moonlight")
    # identity still matches after a restart changed the HWND
    assert sw.accepts_window(99, "SDL_app", "PetitPlanet - Moonlight")
    assert not sw.accepts_window(99, "SDL_app", "Something Else")


def test_class_only_selection_is_accepted(monkeypatch):
    _select(monkeypatch, className="SDL_app")
    assert sw.accepts_window(1, "SDL_app", "")


def test_title_matching_trims_and_folds_unicode_case(monkeypatch):
    _select(monkeypatch, windowName="  ÉTÉ - Moonlight ")
    assert sw.accepts_window(1, "SDL_app", "été - moonlight")


def test_saved_handle_alone_is_not_trusted_for_a_reused_hwnd(monkeypatch):
    _select(monkeypatch, handle=1, windowName="PetitPlanet - Moonlight", className="SDL_app")
    # The selected window closed and its HWND was reused by a parent/menu window
    # of the same application: same process, different title.
    assert not sw.accepts_window(1, "SDL_app", "Moonlight V+")
    assert not sw.accepts_window(1, "SDL_app", "")


def test_title_and_class_are_both_required_when_saved(monkeypatch):
    _select(monkeypatch, handle=1, windowName="PetitPlanet - Moonlight", className="SDL_app")
    assert not sw.accepts_window(1, "Qt6121QWindowIcon", "PetitPlanet - Moonlight")
    assert not sw.accepts_window(1, "SDL_app", "elcamx - Moonlight")


def test_handle_only_selection_still_matches_its_handle(monkeypatch):
    _select(monkeypatch, handle=1)
    assert sw.accepts_window(1, "SDL_app", "elcamx - Moonlight")
    assert not sw.accepts_window(2, "SDL_app", "elcamx - Moonlight")


def test_config_file_is_a_fallback(monkeypatch):
    monkeypatch.setattr(
        sw,
        "_from_config",
        lambda: {"handle": 3, "windowName": "PetitPlanet - Moonlight", "className": "SDL_app"},
    )
    assert sw.selected_window()["handle"] == 3
    monkeypatch.setenv(sw.ENV_KEY, json.dumps({"handle": 4, "windowName": "星布谷地"}))
    assert sw.selected_window()["handle"] == 4
