"""Windows launcher discovery without reading the machine's registry."""
from contextlib import contextmanager, nullcontext
import ntpath
import subprocess
import sys
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest

from maapetit.agent import start_game

from tests._reads import read_in_place

HYP = r"Software\miHoYo\HYP"
HYP_GLOBAL = r"Software\Cognosphere\HYP"


@pytest.fixture
def registry(monkeypatch, tmp_path):
    values = {}

    def has_key(key):
        prefix = key + "\\"
        return any(k == key or k.startswith(prefix) for k, _ in values)

    def open_key(root, key):
        if not has_key(key):
            raise FileNotFoundError(key)
        return nullcontext(key)

    def query(key, name):
        if (key, name) not in values:
            raise FileNotFoundError(key)
        value = values[key, name]
        if isinstance(value, OSError):
            raise value
        return value if isinstance(value, tuple) else (value, 1)

    def children(key):
        prefix = key + "\\"
        return sorted({
            k[len(prefix):].split("\\", 1)[0]
            for k, _ in values
            if k.startswith(prefix)
        })

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    monkeypatch.setitem(sys.modules, "winreg", SimpleNamespace(
        REG_EXPAND_SZ=2, ExpandEnvironmentStrings=ntpath.expandvars,
        HKEY_CURRENT_USER=0, OpenKey=open_key, QueryValueEx=query,
        QueryInfoKey=lambda key: (len(children(key)), 0, 0),
        EnumKey=lambda key, index: children(key)[index],
    ))
    return values


def launcher(folder):
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / "launcher.exe"
    path.touch()
    return path.resolve()


@pytest.mark.parametrize("key", ["1_1", "1_2", "14_2"])
def test_hyp_install_path(registry, tmp_path, key):
    exe = launcher(tmp_path / key)
    registry[HYP + "\\" + key, "InstallPath"] = str(exe.parent)
    assert start_game.resolve_program("") == exe


@pytest.mark.parametrize("installed", [False, True])
def test_prefer_registered_game_in_separate_directory_tree(registry, tmp_path, installed):
    other = launcher(tmp_path / "other")
    target = launcher(tmp_path / "target")
    game = tmp_path / "games" / "PetitPlanet Game"
    game.mkdir(parents=True)
    if installed:
        (game / "PetitPlanet.exe").touch()
    registry[HYP + r"\1_1", "InstallPath"] = str(other.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(tmp_path / "removed")
    registry[HYP + r"\1_2", "InstallPath"] = str(target.parent)
    registry[HYP + r"\1_2\hyg_cn", "GameInstallPath"] = str(game)
    assert start_game.resolve_program("") == target
    assert start_game.resolve_program(str(other)) == other


def test_game_path_only_and_invalid_entries(registry, tmp_path):
    exe = launcher(tmp_path / "target")
    game = exe.parent / "games" / "PetitPlanet Game"
    game.mkdir(parents=True)
    registry[HYP + r"\1_1", "InstallPath"] = 42
    registry[HYP + r"\1_2", "InstallPath"] = ""
    registry[HYP + r"\14_0\hyg_cn", "GameInstallPath"] = str(game)
    assert start_game.resolve_program("") == exe


def test_legacy_registry_and_config_fallback(registry, tmp_path):
    with pytest.raises(ValueError, match="未找到米哈游官方启动器"):
        start_game.resolve_program("")
    config = tmp_path / "PetitPlanet Launcher" / "config.ini"
    config.parent.mkdir()
    exe = launcher(tmp_path / "configured")
    config.write_text(f"[Download]\ngameDir={exe.parent}\n", encoding="utf-8")
    assert start_game.resolve_program("") == exe
    legacy = launcher(tmp_path / "legacy")
    registry[r"Software\PetitPlanet Launcher", ""] = str(legacy.parent)
    assert start_game.resolve_program("") == legacy


def test_known_key_still_works_when_enumeration_denied(registry, tmp_path, monkeypatch):
    def denied(key):
        raise PermissionError(key)

    monkeypatch.setattr(sys.modules["winreg"], "QueryInfoKey", denied)
    exe = launcher(tmp_path / "original")
    registry[HYP + r"\1_1", "InstallPath"] = str(exe.parent)
    assert start_game.resolve_program("") == exe


@pytest.mark.parametrize("existing", [True, False])
def test_install_path_never_searches_parents(registry, tmp_path, existing):
    unrelated = launcher(tmp_path / "unrelated")
    stale = unrelated.parent / "old"
    if existing:
        stale.mkdir()
    target = launcher(tmp_path / "target")
    registry[HYP + r"\1_1", "InstallPath"] = str(stale)
    registry[HYP + r"\1_2", "InstallPath"] = str(target.parent)
    assert start_game.resolve_program("") == target


def test_installed_game_beats_empty_directory_then_prefers_original_key(registry, tmp_path):
    old = launcher(tmp_path / "old")
    current = launcher(tmp_path / "current")
    for key, exe in [("1_1", old), ("1_2", current)]:
        game = exe.parent / "games" / "PetitPlanet Game"
        game.mkdir(parents=True)
        registry[rf"{HYP}\{key}", "InstallPath"] = str(exe.parent)
        registry[rf"{HYP}\{key}\hyg_cn", "GameInstallPath"] = str(game)
    (current.parent / "games/PetitPlanet Game/PetitPlanet.exe").touch()
    assert start_game.resolve_program("") == current
    (old.parent / "games/PetitPlanet Game/PetitPlanet.exe").touch()
    assert start_game.resolve_program("") == old


@pytest.mark.parametrize("existing", [True, False])
def test_game_path_does_not_search_unrelated_ancestors(registry, tmp_path, existing):
    unrelated = launcher(tmp_path / "unrelated")
    game = unrelated.parent / "games" / "PetitPlanet Game"
    if existing:
        game = game / "deeper"
        game.mkdir(parents=True)
    registry[HYP + r"\1_2\hyg_cn", "GameInstallPath"] = str(game)
    with pytest.raises(ValueError, match="未找到米哈游官方启动器"):
        start_game.resolve_program("")


@pytest.mark.parametrize("expand", [True, False])
def test_quoted_path_after_denied_key(registry, tmp_path, monkeypatch, expand):
    exe = launcher(tmp_path / "miHoYo Launcher")
    registry[HYP + r"\1_1", "InstallPath"] = PermissionError()
    monkeypatch.setenv("HYP_TEST_DIR", str(exe.parent))
    registry[HYP + r"\1_2", "InstallPath"] = ('"%HYP_TEST_DIR%"', 2) if expand else f'"{exe.parent}"'
    assert start_game.resolve_program("") == exe


def test_manual_game_path_takes_priority(registry, tmp_path):
    registry[HYP + r"\1_1", "InstallPath"] = str(launcher(tmp_path / "other").parent)
    exe = launcher(tmp_path / "manual")
    game = exe.parent / "games/PetitPlanet Game/PetitPlanet.exe"
    game.parent.mkdir(parents=True)
    game.touch()
    assert start_game.resolve_program(str(game)) == exe


def test_skip_failed_enumeration_entry(registry, tmp_path, monkeypatch):
    exe = launcher(tmp_path / "target")
    registry[HYP + r"\1_2", "InstallPath"] = str(tmp_path / "removed")
    registry[HYP + r"\1_3", "InstallPath"] = str(exe.parent)

    def enum_key(key, index):
        if index == 0:
            raise PermissionError(key)
        return "1_3"

    monkeypatch.setattr(sys.modules["winreg"], "EnumKey", enum_key)
    assert start_game.resolve_program("") == exe


def test_auto_discovery_excludes_drive_root(registry, tmp_path):
    root = tmp_path.parents[-1]
    registry[HYP + r"\1_2", "InstallPath"] = str(root)
    assert list(start_game._windows_launcher_candidates()) == []
    assert list(start_game._nearby_launchers(root / "games")) == [root / "games/launcher.exe"]


def test_issue_947_hyp_1_2_with_game_and_other_keys(registry, tmp_path):
    target = launcher(tmp_path / "miHoYo Launcher")
    game = target.parent / "games/PetitPlanet Game"
    game.mkdir(parents=True)
    (game / "PetitPlanet.exe").touch()
    registry[HYP + r"\1_2", "InstallPath"] = str(target.parent)
    registry[HYP + r"\1_2\hyg_cn", "GameInstallPath"] = str(game)
    for key in ("14_0", "14_2"):
        registry[rf"{HYP}\{key}", "InstallPath"] = str(launcher(tmp_path / key).parent)
    assert start_game.resolve_program("") == target


@pytest.mark.parametrize("scenario", ["empty", "installed", "shared"])
def test_registered_launcher_beats_inferred_parent(registry, tmp_path, scenario):
    target = launcher(tmp_path / "official")
    unrelated = launcher(tmp_path / "library")
    game = unrelated.parent / "games/PetitPlanet Game"
    game.mkdir(parents=True)
    if scenario != "empty":
        (game / "PetitPlanet.exe").touch()
    registry[HYP + r"\1_1", "InstallPath"] = str(tmp_path / "removed")
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(game)
    registry[HYP + r"\1_2", "InstallPath"] = str(target.parent)
    if scenario == "shared":
        registry[HYP + r"\1_2\hyg_cn", "GameInstallPath"] = str(game)
    assert start_game.resolve_program("") == target


def test_duplicate_missing_launcher_checked_once(registry, tmp_path, monkeypatch):
    stale = tmp_path / "removed" / "launcher.exe"
    for key in ("1_1", "1_2"):
        registry[rf"{HYP}\{key}", "InstallPath"] = str(stale.parent)
    checked = []
    is_file = type(stale).is_file

    def track(path):
        if path == stale:
            checked.append(path)
        return is_file(path)

    monkeypatch.setattr(type(stale), "is_file", track)
    with pytest.raises(ValueError, match="未找到米哈游官方启动器"):
        start_game.resolve_program("")
    assert checked == [stale]


def test_legacy_search_stops_after_two_parents(registry, tmp_path):
    exe = launcher(tmp_path / "official")
    nested = exe.parent / "data/games/PetitPlanet Game"
    nested.mkdir(parents=True)
    registry[r"Software\PetitPlanet Launcher", ""] = str(nested)
    with pytest.raises(ValueError, match="未找到米哈游官方启动器"):
        start_game.resolve_program("")
    registry[r"Software\PetitPlanet Launcher", ""] = str(nested.parent)
    assert start_game.resolve_program("") == exe


def _stub_job(succeeded=True, value=None):
    return SimpleNamespace(wait=lambda: SimpleNamespace(succeeded=succeeded, get=lambda: value))


def _patch_prepare_game_env(monkeypatch, *, clock, setup_cost, game_windows, actions, window_alive=None):
    import maa.controller as maa_controller
    import maa.library as maa_library
    import maa.resource as maa_resource
    import maa.tasker as maa_tasker
    import maapetit.agent.client_config as client_config
    import maapetit.agent.registration as registration

    posted_tasks = []
    action_iter = iter(actions)

    class FakeResource:
        def use_cpu(self):
            pass

        def post_bundle(self, _path):
            return _stub_job(True)

    class FakeController:
        def __init__(self, *args, **kwargs):
            self.args = args

        def set_screenshot_target_short_side(self, _size):
            pass

        def post_connection(self):
            clock["t"] += setup_cost
            return _stub_job(True)

    class FakeTasker:
        @staticmethod
        def set_log_dir(_path):
            pass

        @staticmethod
        def set_save_on_error(_flag):
            pass

        def bind(self, _resource, _controller):
            return True

        def post_task(self, entry, override):
            posted_tasks.append((entry, override))
            current = current_action["value"]
            return _stub_job(True, SimpleNamespace(status=SimpleNamespace(succeeded=current.succeeded)))

        def post_stop(self):
            return _stub_job(True)

    current_action = {"value": None}

    @contextmanager
    def fake_local_registration(_resource):
        act = next(action_iter)
        current_action["value"] = act
        yield {"maapetit.start_game": act}

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(start_game, "_configure_maafw_dir", lambda: None)
    monkeypatch.setattr(start_game, "save_record", lambda _record: None)
    monkeypatch.setattr(start_game, "startup_step", lambda _record, _stage: nullcontext())
    monkeypatch.setattr(start_game, "focus_window", lambda _hwnd: True)
    monkeypatch.setattr(start_game, "game_window", game_windows)
    monkeypatch.setattr(start_game.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(start_game.time, "sleep", lambda dt: clock.__setitem__("t", clock["t"] + dt))
    monkeypatch.setattr(maa_library.Library, "open", staticmethod(lambda _dir: None))
    monkeypatch.setattr(maa_resource, "Resource", FakeResource)
    monkeypatch.setattr(maa_controller, "Win32Controller", FakeController)
    monkeypatch.setattr(maa_tasker, "Tasker", FakeTasker)
    monkeypatch.setattr(client_config, "mxu_config", lambda _root: {})
    monkeypatch.setattr(registration, "local_registration", fake_local_registration)
    if window_alive is not None:
        fake_user32 = SimpleNamespace(IsWindow=window_alive)
        monkeypatch.setattr(start_game, "ctypes", SimpleNamespace(WinDLL=lambda *_a, **_kw: fake_user32))
    return posted_tasks


def _fake_action(*, succeeded=True, elapsed_seconds=1.0, restart_requested=False):
    finished = Event()
    finished.set()
    return SimpleNamespace(
        succeeded=succeeded,
        elapsed_seconds=elapsed_seconds,
        restart_requested=restart_requested,
        callback_finished=finished,
    )


def test_prepare_game_allows_minimum_timeout_30_after_setup_overhead(monkeypatch):
    clock = {"t": 100.0}
    posted = _patch_prepare_game_env(
        monkeypatch,
        clock=clock,
        setup_cost=1.5,
        game_windows=lambda: (101, "UnityWndClass"),
        actions=[_fake_action(succeeded=True, elapsed_seconds=2.0)],
    )
    record = {}
    start_game.prepare_game(30, record)
    assert len(posted) == 1
    entry, override = posted[0]
    assert entry == "MaaPetit_StartGame"
    param = override["MaaPetit_StartGame"]["custom_action_param"]
    assert param == {"timeout": 28, "bootstrap": True, "allow_restart": True}
    assert record["success"] is True
    assert record["stage"] == "ready"


@pytest.mark.parametrize(
    ("remaining_seconds", "setup_cost", "expected_timeout"),
    [
        (10.0, 0.5, 9),
        (10.0, 0.0, 10),
        (0.8, 0.2, 1),
    ],
)
def test_prepare_game_uses_sub_30s_remaining_budget_instead_of_aborting(
    monkeypatch, remaining_seconds, setup_cost, expected_timeout
):
    clock = {"t": 50.0}
    posted = _patch_prepare_game_env(
        monkeypatch,
        clock=clock,
        setup_cost=setup_cost,
        game_windows=lambda: (202, "UnityWndClass"),
        actions=[_fake_action(succeeded=True, elapsed_seconds=0.5)],
    )
    record = {"remaining_seconds": remaining_seconds}
    start_game.prepare_game(900, record)
    assert len(posted) == 1
    param = posted[0][1]["MaaPetit_StartGame"]["custom_action_param"]
    assert param["timeout"] == expected_timeout
    assert param["bootstrap"] is True
    assert record["success"] is True
    assert record["stage"] == "ready"


@pytest.mark.parametrize(
    ("remaining_seconds", "setup_cost"),
    [
        (0.0, 0.0),
        (1.0, 1.5),
    ],
)
def test_prepare_game_aborts_when_remaining_budget_is_exhausted(
    monkeypatch, remaining_seconds, setup_cost
):
    clock = {"t": 10.0}
    posted = _patch_prepare_game_env(
        monkeypatch,
        clock=clock,
        setup_cost=setup_cost,
        game_windows=lambda: (303, "UnityWndClass"),
        actions=[_fake_action(succeeded=True)],
    )
    record = {"remaining_seconds": remaining_seconds}
    with pytest.raises(RuntimeError, match="启动等待时间已用完"):
        start_game.prepare_game(30, record)
    assert posted == []


def test_prepare_game_reconnects_after_hot_update_restart_with_under_30s_left(monkeypatch):
    clock = {"t": 0.0}
    windows = iter([
        (1001, "UnityWndClass"),
        None,
        None,
        (2002, "UnityWndClass"),
    ])
    posted = _patch_prepare_game_env(
        monkeypatch,
        clock=clock,
        setup_cost=1.0,
        game_windows=lambda: next(windows, (2002, "UnityWndClass")),
        actions=[
            _fake_action(succeeded=False, elapsed_seconds=18.0, restart_requested=True),
            _fake_action(succeeded=True, elapsed_seconds=2.0, restart_requested=False),
        ],
        window_alive=lambda hwnd: hwnd != 1001,
    )
    record = {}
    start_game.prepare_game(30, record)
    assert len(posted) == 2
    assert posted[0][1]["MaaPetit_StartGame"]["custom_action_param"]["timeout"] == 29
    # 30 - 1 (setup1) - 18 (action1) - 0.5 (2 sleeps waiting restart) - 1 (setup2) = 9.5 -> 9
    assert posted[1][1]["MaaPetit_StartGame"]["custom_action_param"]["timeout"] == 9
    assert record["success"] is True
    assert record["restarts"] == 1
    assert record["game_hwnd"] == 2002


@pytest.mark.parametrize(
    ("param_json", "expected_timeout"),
    [
        ('{"timeout": 10, "bootstrap": true}', 10),
        ('{"timeout": 1, "bootstrap": true}', 1),
        ('{"timeout": 10}', 30),
    ],
)
def test_start_game_action_bootstrap_allows_sub_30s_timeout_while_standalone_clamps_30(
    monkeypatch, param_json, expected_timeout
):
    from maapetit.agent.action import start_game as sg_action
    from maapetit.agent.network_recovery import NetworkOk

    read_in_place(monkeypatch)
    clock = {"t": 100.0}
    logs = []
    fake_frame = np.zeros((720, 1280, 3), np.uint8)
    fake_rt = SimpleNamespace(
        stopped=False,
        capture=Mock(return_value=fake_frame),
        find_text=Mock(return_value=None),
        click_box=Mock(),
        log=Mock(side_effect=logs.append),
    )
    fake_tasker = SimpleNamespace(stopping=False, post_stop=Mock())
    fake_ctx = SimpleNamespace(tasker=fake_tasker, get_node_data=lambda _n: None)
    fake_guard = SimpleNamespace(
        check_and_recover_or_handback=lambda *_a, **_kw: NetworkOk(frame=fake_frame)
    )
    monkeypatch.setattr(sg_action, "Runtime", lambda *_a, **_kw: fake_rt)
    monkeypatch.setattr(sg_action.NetworkReconnectGuard, "from_context", lambda *_a, **_kw: fake_guard)
    monkeypatch.setattr(sg_action.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(sg_action.time, "sleep", lambda dt: clock.__setitem__("t", clock["t"] + dt))
    monkeypatch.setattr(sg_action.wall_time, "monotonic", lambda: clock["t"])

    action = sg_action.StartGameAction()
    argv = SimpleNamespace(node_name="MaaPetit_StartGame", custom_action_param=param_json)
    ok = action.run(fake_ctx, argv)

    assert ok is False
    assert any(f"超时上限 {expected_timeout} 秒" in msg for msg in logs)
    assert clock["t"] == pytest.approx(100.0 + expected_timeout)


def _patch_launch_game_env(monkeypatch, *, clock):
    import maa.library as maa_library
    import maa.tasker as maa_tasker

    monkeypatch.setattr(start_game, "_configure_maafw_dir", lambda: None)
    monkeypatch.setattr(start_game, "save_record", lambda _record: None)
    monkeypatch.setattr(start_game, "startup_step", lambda _record, _stage: nullcontext())
    monkeypatch.setattr(start_game.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(start_game.time, "sleep", lambda dt: clock.__setitem__("t", clock["t"] + dt))
    monkeypatch.setattr(maa_library.Library, "open", staticmethod(lambda _dir: None))
    monkeypatch.setattr(maa_tasker.Tasker, "set_log_dir", staticmethod(lambda _dir: None))
    monkeypatch.setattr(maa_tasker.Tasker, "set_save_on_error", staticmethod(lambda _flag: None))


@pytest.mark.parametrize(
    ("exe_name", "wait_times_out"),
    [
        ("launcher.exe", False),
        ("hyp.exe", False),
        ("launcher.exe", True),
    ],
)
def test_launch_game_switches_existing_hyp_launcher_to_hyg_cn(
    registry, monkeypatch, tmp_path, exe_name, wait_times_out
):
    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "win32")

    exe = tmp_path / "miHoYo Launcher" / exe_name
    exe.parent.mkdir(parents=True)
    exe.touch()
    game = exe.parent / "games" / "PetitPlanet Game"
    game.mkdir(parents=True)
    (game / "PetitPlanet.exe").touch()
    registry[HYP + r"\1_1", "InstallPath"] = str(exe.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(game)

    events = []
    popen_calls = []

    class FakeProc:
        def wait(self, timeout=None):
            events.append(("wait", timeout))
            clock["t"] += 0.3
            if wait_times_out:
                raise subprocess.TimeoutExpired(cmd=str(exe), timeout=timeout or 0)
            return 0

    def fake_popen(cmd, cwd=None):
        popen_calls.append((cmd, cwd))
        events.append(("popen", cmd))
        return FakeProc()

    class FakeWindows:
        def __init__(self, folder):
            self.folder = folder

        def find(self):
            return 4242

        def foreground(self, hwnd):
            return hwnd == 4242

        def focus(self, hwnd):
            events.append(("focus", hwnd))

    game_checks = iter([None, None, (9001, "UnityWndClass")])

    class FakeRuntime:
        def __init__(self, windows, hwnd):
            self.windows = windows
            self.hwnd = hwnd
            self.image = None
            events.append(("runtime_init", hwnd))

        def button(self):
            events.append(("button", self.hwnd))
            return ("start", (800, 600, 120, 40))

        def action(self, state, box):
            events.append(("action", state))
            return True

    monkeypatch.setattr(start_game.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(start_game, "LauncherWindows", FakeWindows)
    monkeypatch.setattr(start_game, "LauncherRuntime", FakeRuntime)
    monkeypatch.setattr(start_game, "game_window", lambda: next(game_checks, (9001, "UnityWndClass")))

    record = {}
    start_game.launch_game(exe, 30, record)

    assert popen_calls == [([str(exe), "--game=hyg_cn"], str(exe.parent))]
    assert record["hyp_game_biz"] == "hyg_cn"
    assert record["hyp_registry_hive"] == r"HKCU\Software\miHoYo\HYP\1_1"
    assert record["launcher_switched"] is True
    assert record["success"] is True
    assert record["game_hwnd"] == 9001
    # Must invoke --game=hyg_cn switch and wait before focusing and clicking the button.
    order = [name for name, _ in events]
    assert order.index("popen") < order.index("wait") < order.index("focus") < order.index("button") < order.index("action")


def test_launch_game_existing_hyp_switch_error_aborts_without_clicking_wrong_game(
    registry, monkeypatch, tmp_path
):
    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "win32")

    exe = launcher(tmp_path / "AlicePrivate" / "miHoYo Launcher")
    game = exe.parent / "games" / "PetitPlanet Game"
    game.mkdir(parents=True)
    (game / "PetitPlanet.exe").touch()
    registry[HYP + r"\1_1", "InstallPath"] = str(exe.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(game)
    runtime_constructed = []

    class FakeWindows:
        def __init__(self, _folder):
            pass

        def find(self):
            return 4242

    def denied(*_args, **_kwargs):
        raise PermissionError(13, "Access is denied", str(exe))

    monkeypatch.setattr(start_game.subprocess, "Popen", denied)
    monkeypatch.setattr(start_game, "LauncherWindows", FakeWindows)
    monkeypatch.setattr(start_game, "LauncherRuntime", lambda *a, **kw: runtime_constructed.append((a, kw)))
    monkeypatch.setattr(start_game, "game_window", lambda: None)

    with pytest.raises(RuntimeError, match="切换官方启动器至星布谷地页面失败") as exc_info:
        start_game.launch_game(exe, 30, {})
    assert "AlicePrivate" not in str(exc_info.value)
    assert exc_info.value.__cause__ is None
    assert runtime_constructed == []


@pytest.mark.parametrize("scenario", ["game_already_open", "window_already_open", "cold_start"])
def test_launch_game_direct_petitplanet_exe_never_relaunches_when_running(monkeypatch, tmp_path, scenario):
    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "win32")

    game_exe = tmp_path / "games" / "PetitPlanet Game" / "PetitPlanet.exe"
    game_exe.parent.mkdir(parents=True)
    game_exe.touch()

    popen_calls = []

    def fake_popen(cmd, cwd=None):
        popen_calls.append((cmd, cwd))
        return SimpleNamespace(wait=lambda **_kw: 0)

    class FakeWindows:
        def __init__(self, _folder):
            pass

        def find(self):
            return 5555 if scenario == "window_already_open" else None

        def foreground(self, _hwnd):
            return False

        def focus(self, _hwnd):
            pass

    if scenario == "game_already_open":
        game_checks = iter([(7777, "UnityWndClass")])
    else:
        game_checks = iter([None, (7777, "UnityWndClass")])

    monkeypatch.setattr(start_game.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(start_game, "LauncherWindows", FakeWindows)
    monkeypatch.setattr(start_game, "LauncherRuntime", lambda _w, _h: SimpleNamespace(hwnd=_h, image=None))
    monkeypatch.setattr(start_game, "game_window", lambda: next(game_checks, (7777, "UnityWndClass")))

    record = {}
    start_game.launch_game(game_exe, 30, record)

    assert record["success"] is True
    assert record["game_hwnd"] == 7777
    if scenario in {"game_already_open", "window_already_open"}:
        assert popen_calls == []
    else:
        assert popen_calls == [([str(game_exe)], str(game_exe.parent))]


def test_launch_game_macos_existing_launcher_window_does_not_reinvoke_host(monkeypatch):
    from maapetit.agent.mac import host as mac_host

    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "darwin")

    launch_calls = []
    popen_calls = []

    class FakeMacWindows:
        def find(self):
            return 88

        def foreground(self, hwnd):
            return hwnd == 88

        def focus(self, _hwnd):
            pass

    fake_host = SimpleNamespace(
        supports_launcher_ui=True,
        launcher_windows=lambda: FakeMacWindows(),
        launch_game=lambda program: launch_calls.append(program),
    )
    game_checks = iter([None, (99, "MacOS")])

    monkeypatch.setattr(mac_host, "active", lambda: fake_host)
    monkeypatch.setattr(start_game.subprocess, "Popen", lambda *a, **kw: popen_calls.append((a, kw)))
    monkeypatch.setattr(start_game, "LauncherRuntime", lambda _w, _h: SimpleNamespace(hwnd=_h, image=None, button=lambda: None))
    monkeypatch.setattr(start_game, "game_window", lambda: next(game_checks, (99, "MacOS")))

    record = {}
    start_game.launch_game("fake-app", 30, record)

    assert record["success"] is True
    assert record["game_hwnd"] == 99
    assert launch_calls == []
    assert popen_calls == []


def _make_game(folder, exe_name="PetitPlanet.exe"):
    folder.mkdir(parents=True, exist_ok=True)
    if exe_name:
        (folder / exe_name).touch()
    return folder


def _run_launch_game_stub(monkeypatch, exe, *, existing_hwnd=None):
    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "win32")

    popen_calls = []

    def fake_popen(cmd, cwd=None):
        popen_calls.append((cmd, cwd))
        return SimpleNamespace(wait=lambda **_kw: 0)

    class FakeWindows:
        def __init__(self, _folder):
            pass

        def find(self):
            return existing_hwnd

        def foreground(self, hwnd):
            return bool(hwnd)

        def focus(self, _hwnd):
            pass

    game_checks = iter([None, (8080, "UnityWndClass")])
    monkeypatch.setattr(start_game.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(start_game, "LauncherWindows", FakeWindows)
    monkeypatch.setattr(
        start_game,
        "LauncherRuntime",
        lambda _w, _h: SimpleNamespace(hwnd=_h, image=None, button=lambda: None),
    )
    monkeypatch.setattr(start_game, "game_window", lambda: next(game_checks, (8080, "UnityWndClass")))

    record = {}
    start_game.launch_game(exe, 30, record)
    return popen_calls, record


@pytest.mark.parametrize(
    ("reg_root", "ver", "biz", "folder_name"),
    [
        (HYP_GLOBAL, "1_1", "hyg_global", "HoYoPlay"),
        (HYP_GLOBAL, "1_0", "hyg_global", "HoYoPlay"),
        (HYP, "1_1", "hyg_os", "HoYoPlay"),
        (HYP_GLOBAL, "1_2", "petit_os", "HoYoPlay"),
    ],
)
def test_global_hoyoplay_discovery_and_launch_uses_exact_biz(
    registry, monkeypatch, tmp_path, caplog, reg_root, ver, biz, folder_name
):
    exe = launcher(tmp_path / "AlicePrivate" / folder_name)
    game = _make_game(tmp_path / "AlicePrivate" / "Games" / "PetitPlanet Game")
    registry[rf"{reg_root}\{ver}", "InstallPath"] = str(exe.parent)
    registry[rf"{reg_root}\{ver}\{biz}", "GameInstallPath"] = str(game)

    assert start_game.resolve_program("") == exe

    with caplog.at_level("INFO", logger=start_game.__name__):
        popen_calls, record = _run_launch_game_stub(monkeypatch, exe, existing_hwnd=None)

    assert popen_calls == [([str(exe), f"--game={biz}"], str(exe.parent))]
    assert record["hyp_game_biz"] == biz
    assert record["hyp_registry_hive"] == rf"HKCU\{reg_root}\{ver}"
    assert record["hyp_biz_source"] == "registry_launcher_match"
    assert "hyg_cn" not in popen_calls[0][0][1]
    assert any(biz in msg and reg_root in msg for msg in caplog.messages)
    assert all("AlicePrivate" not in msg for msg in caplog.messages)


def test_dual_install_cn_and_global_picks_matching_biz_for_each_launcher(
    registry, monkeypatch, tmp_path
):
    cn_exe = launcher(tmp_path / "miHoYo Launcher")
    cn_game = _make_game(tmp_path / "CN" / "PetitPlanet Game")
    registry[HYP + r"\1_1", "InstallPath"] = str(cn_exe.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(cn_game)

    global_exe = launcher(tmp_path / "HoYoPlay")
    global_game = _make_game(tmp_path / "Global" / "PetitPlanet Game")
    registry[HYP_GLOBAL + r"\1_1", "InstallPath"] = str(global_exe.parent)
    registry[HYP_GLOBAL + r"\1_1\hyg_global", "GameInstallPath"] = str(global_game)

    cn_calls, cn_record = _run_launch_game_stub(monkeypatch, cn_exe, existing_hwnd=1001)
    assert cn_calls == [([str(cn_exe), "--game=hyg_cn"], str(cn_exe.parent))]
    assert cn_record["hyp_game_biz"] == "hyg_cn"
    assert cn_record["hyp_registry_hive"] == r"HKCU\Software\miHoYo\HYP\1_1"
    assert cn_record["launcher_switched"] is True

    global_calls, global_record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=2002)
    assert global_calls == [([str(global_exe), "--game=hyg_global"], str(global_exe.parent))]
    assert global_record["hyp_game_biz"] == "hyg_global"
    assert global_record["hyp_registry_hive"] == r"HKCU\Software\Cognosphere\HYP\1_1"
    assert global_record["launcher_switched"] is True


def test_registry_ignores_unrelated_hoyoplay_games_and_picks_petitplanet(
    registry, monkeypatch, tmp_path
):
    cn_other_exe = launcher(tmp_path / "miHoYo Launcher")
    genshin_cn = _make_game(tmp_path / "Games" / "Genshin Impact game", exe_name="YuanShen.exe")
    registry[HYP + r"\1_1", "InstallPath"] = str(cn_other_exe.parent)
    registry[HYP + r"\1_1\hk4e_cn", "GameInstallPath"] = str(genshin_cn)

    global_exe = launcher(tmp_path / "HoYoPlay")
    genshin_global = _make_game(tmp_path / "Games" / "Genshin Global", exe_name="GenshinImpact.exe")
    hsr_global = _make_game(tmp_path / "Games" / "Star Rail", exe_name="StarRail.exe")
    petit_global = _make_game(tmp_path / "Games" / "CustomFolderName", exe_name="PetitPlanet.exe")
    registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = str(global_exe.parent)
    registry[HYP_GLOBAL + r"\1_0\hk4e_global", "GameInstallPath"] = str(genshin_global)
    registry[HYP_GLOBAL + r"\1_0\hkrpg_global", "GameInstallPath"] = str(hsr_global)
    registry[HYP_GLOBAL + r"\1_0\hyg_global", "GameInstallPath"] = str(petit_global)

    # Auto-discovery must skip CN launcher without PetitPlanet and pick Global HoYoPlay.
    assert start_game.resolve_program("") == global_exe

    popen_calls, record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=None)
    assert popen_calls == [([str(global_exe), "--game=hyg_global"], str(global_exe.parent))]
    assert record["hyp_game_biz"] == "hyg_global"


def test_global_launcher_without_petitplanet_subkey_never_borrows_cn_biz(
    registry, monkeypatch, tmp_path
):
    cn_exe = launcher(tmp_path / "miHoYo Launcher")
    cn_game = _make_game(tmp_path / "CN" / "PetitPlanet Game")
    registry[HYP + r"\1_1", "InstallPath"] = str(cn_exe.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(cn_game)

    global_exe = launcher(tmp_path / "HoYoPlay")
    genshin_global = _make_game(tmp_path / "Games" / "Genshin Global", exe_name="GenshinImpact.exe")
    registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = str(global_exe.parent)
    registry[HYP_GLOBAL + r"\1_0\hk4e_global", "GameInstallPath"] = str(genshin_global)

    cold_calls, cold_record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=None)
    assert cold_calls == [([str(global_exe)], str(global_exe.parent))]
    assert cold_record["hyp_game_biz"] is None
    assert cold_record["hyp_biz_source"] == "registry_hive_without_game"

    existing_calls, existing_record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=3003)
    assert existing_calls == []
    assert existing_record["hyp_game_biz"] is None
    assert existing_record["launcher_switched"] is False


@pytest.mark.parametrize("existing_hwnd", [None, 4004])
def test_fallback_when_no_petitplanet_registry_subkey_exists(
    registry, monkeypatch, tmp_path, caplog, existing_hwnd
):
    global_exe = launcher(tmp_path / "AlicePrivate" / "HoYoPlay")

    with caplog.at_level("INFO", logger=start_game.__name__):
        popen_calls, record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=existing_hwnd)

    assert record["hyp_game_biz"] is None
    assert record["hyp_biz_source"] == "none"
    if existing_hwnd is None:
        assert popen_calls == [([str(global_exe)], str(global_exe.parent))]
    else:
        assert popen_calls == []
        assert record["launcher_switched"] is False
    assert all("AlicePrivate" not in msg for msg in caplog.messages)


def test_ambiguous_dual_install_with_unrecognized_launcher_omits_game_arg(
    registry, monkeypatch, tmp_path
):
    cn_game = _make_game(tmp_path / "CN" / "PetitPlanet Game")
    registry[HYP + r"\1_1", "InstallPath"] = str(tmp_path / "removed-cn")
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(cn_game)

    global_game = _make_game(tmp_path / "Global" / "PetitPlanet Game")
    registry[HYP_GLOBAL + r"\1_1", "InstallPath"] = str(tmp_path / "removed-global")
    registry[HYP_GLOBAL + r"\1_1\hyg_global", "GameInstallPath"] = str(global_game)

    custom_exe = launcher(tmp_path / "PortableLauncher")
    popen_calls, record = _run_launch_game_stub(monkeypatch, custom_exe, existing_hwnd=None)
    assert popen_calls == [([str(custom_exe)], str(custom_exe.parent))]
    assert record["hyp_game_biz"] is None
    assert record["hyp_biz_source"] == "ambiguous"


def test_nested_install_path_dual_install_prefers_exact_and_deepest_ancestor(
    registry, monkeypatch, tmp_path
):
    cn_root = tmp_path / "Games"
    cn_exe = launcher(cn_root)
    cn_game = _make_game(tmp_path / "CNData" / "PetitPlanet Game")
    registry[HYP + r"\1_1", "InstallPath"] = str(cn_root)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(cn_game)

    global_root = cn_root / "HoYoPlay"
    global_exe = launcher(global_root)
    global_hyp = global_root / "1.1.4" / "HYP.exe"
    global_hyp.parent.mkdir(parents=True)
    global_hyp.touch()
    global_game = _make_game(tmp_path / "GlobalData" / "PetitPlanet Game")
    registry[HYP_GLOBAL + r"\1_1", "InstallPath"] = str(global_root)
    registry[HYP_GLOBAL + r"\1_1\hyg_global", "GameInstallPath"] = str(global_game)

    # Exact match beats shallower CN ancestor.
    global_calls, global_record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=None)
    assert global_calls == [([str(global_exe), "--game=hyg_global"], str(global_exe.parent))]
    assert global_record["hyp_game_biz"] == "hyg_global"
    assert global_record["hyp_registry_hive"] == r"HKCU\Software\Cognosphere\HYP\1_1"

    # Deepest ancestor beats shallower CN ancestor for nested HYP.exe.
    hyp_calls, hyp_record = _run_launch_game_stub(monkeypatch, global_hyp, existing_hwnd=None)
    assert hyp_calls == [([str(global_hyp), "--game=hyg_global"], str(global_hyp.parent))]
    assert hyp_record["hyp_game_biz"] == "hyg_global"
    assert hyp_record["hyp_registry_hive"] == r"HKCU\Software\Cognosphere\HYP\1_1"

    # CN root still resolves CN biz.
    cn_calls, cn_record = _run_launch_game_stub(monkeypatch, cn_exe, existing_hwnd=None)
    assert cn_calls == [([str(cn_exe), "--game=hyg_cn"], str(cn_exe.parent))]
    assert cn_record["hyp_game_biz"] == "hyg_cn"


def test_step3_cross_hive_and_live_launcher_isolation(registry, monkeypatch, tmp_path):
    # 1. CN path hint must NOT pick explicit global biz (_os) under miHoYo\HYP.
    os_game = _make_game(tmp_path / "OSData" / "PetitPlanet Game")
    registry[HYP + r"\1_1\hyg_os", "GameInstallPath"] = str(os_game)
    cn_exe = launcher(tmp_path / "miHoYo Launcher")
    cn_calls, cn_record = _run_launch_game_stub(monkeypatch, cn_exe, existing_hwnd=None)
    assert cn_calls == [([str(cn_exe)], str(cn_exe.parent))]
    assert cn_record["hyp_game_biz"] is None

    # 2. Global path hint must NOT pick arbitrary non-_cn biz (e.g. hyg_bilibili) under miHoYo\HYP.
    registry.clear()
    bili_game = _make_game(tmp_path / "BiliData" / "PetitPlanet Game")
    registry[HYP + r"\1_1\hyg_bilibili", "GameInstallPath"] = str(bili_game)
    global_exe = launcher(tmp_path / "HoYoPlay")
    global_calls, global_record = _run_launch_game_stub(monkeypatch, global_exe, existing_hwnd=None)
    assert global_calls == [([str(global_exe)], str(global_exe.parent))]
    assert global_record["hyp_game_biz"] is None

    # 3. Neutral custom-folder launcher must NOT steal hyg_cn owned by a different live CN launcher.
    registry.clear()
    live_cn_exe = launcher(tmp_path / "LiveCNLauncher")
    cn_game = _make_game(tmp_path / "CNData" / "PetitPlanet Game")
    registry[HYP + r"\1_1", "InstallPath"] = str(live_cn_exe.parent)
    registry[HYP + r"\1_1\hyg_cn", "GameInstallPath"] = str(cn_game)
    custom_exe = launcher(tmp_path / "CustomClient")
    custom_calls, custom_record = _run_launch_game_stub(monkeypatch, custom_exe, existing_hwnd=None)
    assert custom_calls == [([str(custom_exe)], str(custom_exe.parent))]
    assert custom_record["hyp_game_biz"] is None
    assert custom_record["hyp_biz_source"] == "none"


@pytest.mark.parametrize("is_launcher", [True, False])
def test_cold_start_popen_error_redacts_path_and_strips_cause(
    registry, monkeypatch, tmp_path, is_launcher
):
    clock = {"t": 0.0}
    _patch_launch_game_env(monkeypatch, clock=clock)
    monkeypatch.setattr(sys, "platform", "win32")

    if is_launcher:
        exe = launcher(tmp_path / "AlicePrivate" / "HoYoPlay")
        game = _make_game(exe.parent / "games" / "PetitPlanet Game")
        registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = str(exe.parent)
        registry[HYP_GLOBAL + r"\1_0\hyg_global", "GameInstallPath"] = str(game)
        expected_msg = "启动官方启动器失败"
    else:
        exe = tmp_path / "AlicePrivate" / "games" / "PetitPlanet Game" / "PetitPlanet.exe"
        exe.parent.mkdir(parents=True)
        exe.touch()
        expected_msg = "启动游戏程序失败"

    def denied(*_args, **_kwargs):
        raise PermissionError(13, "Access is denied", str(exe))

    monkeypatch.setattr(start_game.subprocess, "Popen", denied)

    with pytest.raises(RuntimeError, match=expected_msg) as exc_info:
        start_game._launch_windows_program(exe, existing_launcher=False, timeout=30)
    assert "AlicePrivate" not in str(exc_info.value)
    assert exc_info.value.__cause__ is None


def test_nested_hyp_exe_and_case_slash_install_path_resolution(registry, tmp_path):
    # Case A: InstallPath uses different casing and forward slashes; nested HYP.exe resolves via InstallPath.
    root = tmp_path / "HoYoPlay"
    launcher(root)
    hyp_exe = root / "1.1.4" / "HYP.exe"
    hyp_exe.parent.mkdir(parents=True)
    hyp_exe.touch()
    game = _make_game(root / "games" / "PetitPlanet Game")

    slash_path = str(root).replace("\\", "/").swapcase()
    registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = slash_path
    registry[HYP_GLOBAL + r"\1_1\hyg_global", "GameInstallPath"] = str(game)

    res = start_game._resolve_hyp_game_biz(hyp_exe)
    assert res.biz == "hyg_global"
    assert res.source == "registry_game_nearby"

    # Case B: No InstallPath at all; Step 2 checks parent of nested HYP.exe next to launcher.exe.
    registry.clear()
    registry[HYP_GLOBAL + r"\1_1\hyg_global", "GameInstallPath"] = str(game)
    res2 = start_game._resolve_hyp_game_biz(hyp_exe)
    assert res2.biz == "hyg_global"
    assert res2.source == "registry_game_nearby"


def test_step2_never_matches_drive_root_as_nearby_launcher(registry, tmp_path):
    drive_root = tmp_path.parents[-1]
    game = _make_game(tmp_path / "games" / "PetitPlanet Game")
    registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = str(launcher(tmp_path / "OtherLauncher").parent)
    registry[HYP_GLOBAL + r"\1_0\hyg_global", "GameInstallPath"] = str(game)

    res = start_game._resolve_hyp_game_biz(drive_root / "launcher.exe")
    assert res.biz is None
    assert res.source == "none"


def test_non_windows_without_winreg_returns_none_gracefully(monkeypatch, tmp_path):
    monkeypatch.setitem(sys.modules, "winreg", None)
    exe = launcher(tmp_path / "HoYoPlay")
    res = start_game._resolve_hyp_game_biz(exe)
    assert res.biz is None
    assert res.source == "none"


def test_game_biz_resolution_when_biz_enumeration_denied(registry, monkeypatch, tmp_path):
    exe = launcher(tmp_path / "HoYoPlay")
    game = _make_game(exe.parent / "games" / "PetitPlanet Game")
    registry[HYP_GLOBAL + r"\1_0", "InstallPath"] = str(exe.parent)
    registry[HYP_GLOBAL + r"\1_0\hyg_global", "GameInstallPath"] = str(game)

    real_query_info = sys.modules["winreg"].QueryInfoKey

    def deny_version_enum(key):
        if key == HYP_GLOBAL + r"\1_0":
            raise PermissionError(key)
        return real_query_info(key)

    monkeypatch.setattr(sys.modules["winreg"], "QueryInfoKey", deny_version_enum)

    assert start_game.resolve_program("") == exe
    popen_calls, record = _run_launch_game_stub(monkeypatch, exe, existing_hwnd=None)
    assert popen_calls == [([str(exe), "--game=hyg_global"], str(exe.parent))]
    assert record["hyp_game_biz"] == "hyg_global"
