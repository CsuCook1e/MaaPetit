"""Cooperative foreground pause and active-time deadlines for game tasks."""
from __future__ import annotations

from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
import threading
import time as wall_time
import traceback
from weakref import WeakSet

from maapetit.agent.client_config import node_action_params
from maapetit.agent.navigation.models import GameWindowClosed, NavigationError
from maapetit.agent.game_view import GameFrameSizeError, display_profile, require_game_frame
from maapetit.agent.message_log import write_message
from maapetit.agent.diagnostics import FailureEvidence
from maapetit.agent.performance import count


class TaskStopped(NavigationError):
    pass


_ACTIVE = ContextVar("foreground_task", default=None)
REFOCUS_INTERVAL = 3
DEFAULT_STOP_POLL_INTERVAL = 0.1
FOCUS_LOST_DEBOUNCE = 0.15
FOCUS_LOST_POLL_INTERVAL = 0.025
_SESSIONS = OrderedDict()
_RUNNING = {}


def active_session():
    return _ACTIVE.get()


def _adapter_window_alive(adapter) -> bool:
    """Query adapter liveness, falling back to the legacy Win32 handle check."""
    window_alive = getattr(adapter, "window_alive", None)
    if callable(window_alive):
        return bool(window_alive())
    user32 = getattr(adapter, "user32", None)
    hwnd = getattr(adapter, "hwnd", None)
    return bool(user32 is not None and user32.IsWindow(hwnd))


def _adapter_window_minimized(adapter) -> bool:
    """Query adapter minimized state, falling back to the legacy Win32 handle check."""
    minimized = getattr(adapter, "minimized", None)
    if callable(minimized):
        return bool(minimized())
    user32 = getattr(adapter, "user32", None)
    hwnd = getattr(adapter, "hwnd", None)
    is_iconic = getattr(user32, "IsIconic", None)
    return bool(callable(is_iconic) and hwnd and is_iconic(hwnd))


def _adapter_foreground_info(adapter) -> dict[str, object]:
    """Best-effort privacy-safe snapshot of the current OS foreground window."""
    getter = getattr(adapter, "foreground_window_info", None)
    if callable(getter):
        try:
            info = getter()
            if isinstance(info, dict):
                return info
        except Exception:
            return {}
    hwnd = getattr(adapter, "hwnd", None)
    if type(hwnd) is int and hwnd > 0:
        return {
            "expected_hwnd": hwnd,
            "expected_minimized": _adapter_window_minimized(adapter),
        }
    return {}


def _format_hwnd(value: object) -> str:
    if type(value) is int and value > 0:
        return f"0x{value:X}"
    return "none"


def _format_foreground_info(info: dict[str, object]) -> str:
    if not info:
        return "unavailable"
    if info.get("platform") == "linux":
        return f"platform=linux connected={bool(info.get('connected'))}"
    parts: list[str] = []
    if "fg_hwnd" in info:
        parts.append(f"fg_hwnd={_format_hwnd(info.get('fg_hwnd'))}")
    if "fg_class" in info:
        parts.append(f"class={info.get('fg_class') or 'unknown'}")
    if "fg_process" in info:
        parts.append(f"process={info.get('fg_process') or 'unknown'}")
    fg_pid = info.get("fg_pid")
    if type(fg_pid) is int and fg_pid > 0:
        parts.append(f"pid={fg_pid}")
    if info.get("expected_minimized"):
        parts.append("minimized=true")
    return " ".join(parts) if parts else "unavailable"


def active_clock():
    """Return a non-blocking pause-adjusted clock for live telemetry.

    Falls back explicitly to the plain monotonic clock when no task session is
    active, so callers that run outside the agent loop (for example the resident
    helper) keep their previous wall-clock semantics.
    """
    session = active_session()
    return session.active_seconds if session is not None else wall_time.monotonic


class ForegroundSession:
    def __init__(self, context):
        self.context = context
        self.display_profile = display_profile(context)
        self._controller = None
        self.adapter = None
        self.inputs = WeakSet()
        self.started = False
        self.paused_seconds = 0.0
        self._pause_started_at = None
        self._pause_lock = threading.Lock()
        self.generation = 0
        self.waiting = False
        self._stop_poll_interval = DEFAULT_STOP_POLL_INTERVAL
        self._stop_checked_at = None
        self._cached_stopping = False
        self._background_observation = False
        self._allow_background = False
        self._observed_foreground = None
        self.frame_validated = False
        self.account_uid = None
        self.account_generation = None
        self.account_mismatch = False
        self._frame_failure = None
        self.evidence = FailureEvidence()

    def register(self, inputs):
        self.inputs.add(inputs)

    @property
    def controller(self):
        # Repeated Tasker.controller queries replace the Agent's native proxy,
        # invalidating controllers already held by Runtime/input adapters.
        # All nested callbacks must use one proxy for the active root scope.
        if self._controller is None:
            self._controller = self.context.tasker.controller
        return self._controller

    def notify(self, message):
        self.context.run_task("MaaPetit_Daily_Message", {
            "MaaPetit_Daily_Message": {"focus": {"Node.Action.Starting": message}}})

    def _begin_pause(self):
        """Start the single shared pause interval; False when another caller owns it."""
        with self._pause_lock:
            if self._pause_started_at is not None:
                return False
            self._pause_started_at = wall_time.monotonic()
            self.waiting = True
            return True

    def _end_pause(self, *, commit: bool = True):
        """Settle the active pause exactly once, including stop/exception exits."""
        with self._pause_lock:
            started_at = self._pause_started_at
            if started_at is not None:
                if commit:
                    self.paused_seconds += max(0.0, wall_time.monotonic() - started_at)
                self._pause_started_at = None
            self.waiting = False

    def _confirm_focus_lost(self, adapter, *, lost_at: float) -> tuple[bool, float, int]:
        """Re-check focus loss across FOCUS_LOST_DEBOUNCE to filter transient flickers.

        Skips waiting immediately when the game window is minimized, closed, or the
        task is stopping. Returns `(confirmed, elapsed_s, samples)`.
        """
        samples = 1
        if FOCUS_LOST_DEBOUNCE <= 0 or _adapter_window_minimized(adapter):
            return True, 0.0, samples
        deadline = lost_at + FOCUS_LOST_DEBOUNCE
        while True:
            remaining = deadline - wall_time.monotonic()
            if remaining <= 1e-6:
                return True, max(0.0, wall_time.monotonic() - lost_at), samples
            wall_time.sleep(min(FOCUS_LOST_POLL_INTERVAL, remaining))
            if self.stopped() or adapter.stopped():
                raise TaskStopped("任务已停止。")
            if not _adapter_window_alive(adapter):
                self.window_closed()
            samples += 1
            if adapter.foreground():
                return False, max(0.0, wall_time.monotonic() - lost_at), samples
            if _adapter_window_minimized(adapter):
                return True, max(0.0, wall_time.monotonic() - lost_at), samples

    def _record_focus_diagnostic(
        self,
        kind: str,
        *,
        initial_fg: dict[str, object],
        confirmed_fg: dict[str, object] | None = None,
        elapsed_s: float,
        samples: int,
    ) -> None:
        """Persist file-only foreground window diagnostics for export/postmortem."""
        elapsed_ms = round(max(0.0, elapsed_s) * 1000)
        expected = _format_hwnd(
            (confirmed_fg or {}).get("expected_hwnd") or initial_fg.get("expected_hwnd")
        )
        initial_text = _format_foreground_info(initial_fg)
        if kind == "focus_lost_debounced":
            detail = (
                f"前台判定短暂失焦已自动忽略（持续 {elapsed_ms}ms，采样 {samples} 次，"
                f"目标 hwnd={expected}；失焦时 {initial_text}）"
            )
            payload: dict[str, object] = {
                "elapsed_ms": elapsed_ms,
                "samples": samples,
                "initial": initial_fg,
            }
        else:
            confirmed_text = _format_foreground_info(confirmed_fg or initial_fg)
            if confirmed_fg and confirmed_text != initial_text:
                detail = (
                    f"确认游戏已离开前台（持续 {elapsed_ms}ms，采样 {samples} 次，"
                    f"目标 hwnd={expected}；初检 {initial_text}；确认时 {confirmed_text}）"
                )
            else:
                detail = (
                    f"确认游戏已离开前台（持续 {elapsed_ms}ms，采样 {samples} 次，"
                    f"目标 hwnd={expected}；当前 {confirmed_text}）"
                )
            payload = {
                "elapsed_ms": elapsed_ms,
                "samples": samples,
                "initial": initial_fg,
                "confirmed": confirmed_fg or initial_fg,
            }
        self.evidence.observe(kind, **payload)
        write_message(detail, None)

    def active_seconds(self):
        """Return a non-blocking pause-adjusted running-time snapshot.

        Unlike `task_time.monotonic()` this never calls `wait()`, so stats can
        flush while a foreground pause is still in progress. The in-flight
        interval is subtracted without being settled here, keeping the value
        continuous when `_end_pause()` later commits it.
        """
        with self._pause_lock:
            now = wall_time.monotonic()
            paused = self.paused_seconds
            if self._pause_started_at is not None:
                paused += now - self._pause_started_at
        return now - paused

    def validate_frame(self, frame):
        """Reject incompatible coordinates once, before any recovery can click."""
        if self._frame_failure:
            raise TaskStopped(self._frame_failure)
        try:
            viewport = require_game_frame(frame, self.display_profile)
        except GameFrameSizeError as error:
            self.evidence.save("frame_size", str(error), image=frame, generation=self.generation)
            message = f"任务已停止：{error}"
            self._frame_failure = message
            write_message(message, message)
            for inputs in list(self.inputs):
                try:
                    inputs.release()
                except Exception:
                    traceback.print_exc()
            try:
                self.notify(message)
            except Exception:
                traceback.print_exc()
            finally:
                try:
                    self.context.tasker.post_stop()
                except Exception:
                    traceback.print_exc()
            raise TaskStopped(message) from error
        self.frame_validated = True
        return viewport

    def _focus_lost_mode(self):
        try:
            mode = str(node_action_params(self.context, "MaaPetit_FocusLost").get("mode") or "pause").strip().lower()
            return mode if mode in {"pause", "return", "background"} else "pause"
        except Exception:
            traceback.print_exc()
            return "pause"

    def _returns_to_game(self):
        return self._focus_lost_mode() == "return"

    def background_mode(self):
        return self._focus_lost_mode() == "background"

    def window_closed(self):
        """Stop the queue: every task after a closed game could only fail too.

        The resident helper handles this itself and waits for the game to return.
        """
        for inputs in list(self.inputs):
            inputs.release()
        if not self._background_observation:
            try:
                self.notify("游戏窗口已关闭，后续任务已停止。重新打开游戏后再运行。")
            except Exception:
                traceback.print_exc()
            finally:
                try:
                    self.context.tasker.post_stop()
                except Exception:
                    traceback.print_exc()
        raise GameWindowClosed("连接的游戏窗口已经关闭，请重新连接。")

    @contextmanager
    def coalesce_stop_queries(self, interval=.05):
        """Bound resident-helper IPC polling without caching window focus."""
        previous = self._stop_poll_interval
        self._stop_poll_interval = interval
        self._stop_checked_at = None
        self._cached_stopping = False
        try:
            yield
        finally:
            self._stop_poll_interval = previous
            self._stop_checked_at = None
            self._cached_stopping = False

    def stopped(self, *, fresh=False):
        if self._frame_failure:
            return True
        now = wall_time.monotonic()
        if (not fresh and self._stop_poll_interval > 0 and self._stop_checked_at is not None
                and (self._cached_stopping or now-self._stop_checked_at < self._stop_poll_interval)):
            count("control.stop_reused")
            return self._cached_stopping
        stopping = bool(self.context.tasker.stopping)
        # Timestamp after the IPC response so slow queries do not immediately repeat.
        self._stop_checked_at = wall_time.monotonic()
        self._cached_stopping = stopping
        count("control.stop_queries")
        return stopping

    @contextmanager
    def background_observation(self):
        """Allow resident-helper captures; physical input still requires focus."""
        previous = self._background_observation
        self._background_observation = True
        self._observed_foreground = None
        self.generation += 1
        try:
            yield
        finally:
            self._background_observation = previous
            self._observed_foreground = None
            self.generation += 1

    def wait(self, adapter=None, *, require_foreground=False, allow_background=False):
        if self.waiting:
            return
        if adapter is None:
            if self.adapter is None:
                from maapetit.agent.navigation.controller import ForegroundInput
                self.adapter = ForegroundInput(self.controller, self.stopped)
            adapter = self.adapter
        if not _adapter_window_alive(adapter):
            self.window_closed()
        bg_capable = bool(
            (allow_background or self._allow_background)
            and not require_foreground
            and not adapter.capture_requires_foreground
        )
        if not self.started:
            if self.stopped():
                raise TaskStopped("任务已停止。")
            self.started = True
            # Keep automatic startup focus for foreground tasks, never steal focus in background UI mode.
            if not self._background_observation and not bg_capable and not adapter.foreground():
                if not adapter.controller.post_key_up(18).wait().succeeded:
                    raise NavigationError("未能自动聚焦游戏，请检查窗口连接。")
                # Give Unity ~180ms after WM_ACTIVATE so Raw Input re-binds and won't swallow the first key
                # (matching the 0.15s foreground stability settle used on mid-task refocus recovery).
                deadline = wall_time.monotonic() + 0.35
                while not adapter.foreground() and wall_time.monotonic() < deadline:
                    if self.stopped() or adapter.stopped():
                        raise TaskStopped("任务已停止。")
                    wall_time.sleep(0.015)
                if adapter.foreground() and not self.stopped():
                    wall_time.sleep(0.18)
        if bg_capable:
            if self.stopped():
                raise TaskStopped("任务已停止。")
            if not adapter.minimized():
                return
            if not self._begin_pause():
                return
            try:
                self.notify("游戏窗口已最小化，任务暂停；恢复窗口后自动继续（无需置于前台）。")
                while adapter.minimized():
                    if self.stopped() or adapter.stopped():
                        raise TaskStopped("任务已停止。")
                    if not _adapter_window_alive(adapter):
                        self.window_closed()
                    wall_time.sleep(0.08)
                self.generation += 1
                self.notify("游戏窗口已恢复，任务继续。")
            finally:
                self._end_pause()
            return
        if self._background_observation and not require_foreground:
            if self.stopped():
                raise TaskStopped("任务已停止。")
            foreground = adapter.foreground()
            if self._observed_foreground is not None and foreground != self._observed_foreground:
                for inputs in list(self.inputs):
                    inputs.release()
                self.generation += 1
            self._observed_foreground = foreground
            return
        if adapter.foreground():
            return
        if self.stopped():
            raise TaskStopped("任务已停止。")
        if not self._begin_pause():
            return
        commit_pause = True
        try:
            with self._pause_lock:
                lost_at = self._pause_started_at
            if lost_at is None:
                lost_at = wall_time.monotonic()
            initial_fg = _adapter_foreground_info(adapter)
            confirmed, elapsed_s, samples = self._confirm_focus_lost(adapter, lost_at=lost_at)
            if not confirmed:
                commit_pause = False
                self._record_focus_diagnostic(
                    "focus_lost_debounced",
                    initial_fg=initial_fg,
                    elapsed_s=elapsed_s,
                    samples=samples,
                )
                return
            confirmed_fg = _adapter_foreground_info(adapter)
            self._record_focus_diagnostic(
                "focus_lost",
                initial_fg=initial_fg,
                confirmed_fg=confirmed_fg,
                elapsed_s=elapsed_s,
                samples=samples,
            )
            for inputs in list(self.inputs):
                inputs.release()
            bring_back = not self._background_observation and self._returns_to_game()
            self.notify("游戏已离开前台，正在切回游戏继续运行。" if bring_back
                        else "游戏已离开前台，任务暂停；切回星布谷地后自动继续。")
            stable_since = None
            refocused_at = None
            while True:
                if self.stopped() or adapter.stopped():
                    raise TaskStopped("任务已停止。")
                if not _adapter_window_alive(adapter):
                    self.window_closed()
                now = wall_time.monotonic()
                if adapter.foreground():
                    stable_since = now if stable_since is None else stable_since
                    if now-stable_since >= .15:
                        break
                else:
                    stable_since = None
                    # Spaced out so a user alt-tabbing away can still reach the stop button.
                    if bring_back and (refocused_at is None or now-refocused_at >= REFOCUS_INTERVAL):
                        refocused_at = now
                        adapter.controller.post_key_up(18).wait()
                wall_time.sleep(.05)
            self.generation += 1
            self.notify("游戏已回到前台，任务继续。")
        finally:
            self._end_pause(commit=commit_pause)


@contextmanager
def task_session(context, task_id):
    parent = active_session()
    if parent is not None:
        yield parent
        return
    tasker = getattr(context, "tasker", None)
    if tasker is None:
        yield None
        return
    handle = getattr(tasker, "_handle", None)
    handle = getattr(handle, "value", handle)
    tasker_key = handle if type(handle) is int else id(tasker)
    if tasker_key in _RUNNING:
        # Native nested callbacks can arrive on another Python thread.
        # They must share their waiting parent's input gate and active clock.
        session = _RUNNING[tasker_key]
        token = _ACTIVE.set(session)
        try:
            yield session
        finally:
            _ACTIVE.reset(token)
        return
    key = (tasker_key, task_id)
    session = _SESSIONS.get(key)
    if session is None:
        session = ForegroundSession(context)
        _SESSIONS[key] = session
        while len(_SESSIONS) > 16:
            _SESSIONS.popitem(last=False)
    else:
        _SESSIONS.move_to_end(key)
        session.context = context
    token = _ACTIVE.set(session)
    _RUNNING[tasker_key] = session
    try:
        yield session
    finally:
        try:
            for inputs in list(session.inputs):
                inputs.release()
            if session._frame_failure or context.tasker.stopping:
                _SESSIONS.pop(key, None)
        finally:
            # Native proxy/context lifetimes end with the callback. Persist
            # only pause accounting across successive pipeline nodes.
            session.inputs.clear()
            session._allow_background = False
            session._stop_checked_at = None
            session._cached_stopping = False
            session.evidence.release_frame()
            session.frame_validated = False
            session.adapter = session._controller = session.context = None
            _RUNNING.pop(tasker_key, None)
            _ACTIVE.reset(token)


class TaskTime:
    def monotonic(self):
        session = active_session()
        if session is None:
            return wall_time.monotonic()
        session.wait()
        return session.active_seconds()

    def sleep(self, seconds):
        if active_session() is None:
            return wall_time.sleep(seconds)
        deadline = self.monotonic()+seconds
        while True:
            if active_session().stopped():
                raise TaskStopped("任务已停止。")
            remaining = deadline-self.monotonic()
            if remaining <= 0:
                return
            wall_time.sleep(min(.05, remaining))

    def __getattr__(self, name):
        return getattr(wall_time, name)


task_time = TaskTime()
