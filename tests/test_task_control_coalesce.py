from __future__ import annotations

import unittest
from types import SimpleNamespace
from unittest.mock import patch

import task_control


class _CountingTasker:
    def __init__(self) -> None:
        self._stopping = False
        self.queries = 0
        self._handle = 1001

    @property
    def stopping(self) -> bool:
        self.queries += 1
        return self._stopping


class TestTaskControlStopCoalescing(unittest.TestCase):
    def test_default_session_coalesces_stop_queries_within_interval(self) -> None:
        tasker = _CountingTasker()
        context = SimpleNamespace(tasker=tasker, get_node_data=lambda _name: {})
        clock = [10.0]

        with patch("task_control.wall_time.monotonic", side_effect=lambda: clock[0]):
            session = task_control.ForegroundSession(context)
            self.assertGreater(session._stop_poll_interval, 0.0)

            self.assertFalse(session.stopped())
            self.assertEqual(tasker.queries, 1)

            # Repeated calls inside the default coalesce window reuse the cached result.
            clock[0] += session._stop_poll_interval * 0.5
            self.assertFalse(session.stopped())
            self.assertFalse(session.stopped())
            self.assertEqual(tasker.queries, 1)

            # Fresh queries bypass cache immediately.
            self.assertFalse(session.stopped(fresh=True))
            self.assertEqual(tasker.queries, 2)

            # Once the window expires, the next check queries IPC again and sees stopping=True.
            tasker._stopping = True
            clock[0] += session._stop_poll_interval + 0.01
            self.assertTrue(session.stopped())
            self.assertEqual(tasker.queries, 3)

    def test_task_session_resets_stop_cache_between_nodes(self) -> None:
        tasker = _CountingTasker()
        context = SimpleNamespace(tasker=tasker, get_node_data=lambda _name: {})
        clock = [50.0]

        with patch("task_control.wall_time.monotonic", side_effect=lambda: clock[0]):
            with task_control.task_session(context, task_id=42) as session1:
                self.assertFalse(session1.stopped())
                self.assertEqual(tasker.queries, 1)

            # Exiting task_session checks context.tasker.stopping once (query 2) and clears the cache.
            queries_after_first = tasker.queries
            with task_control.task_session(context, task_id=42) as session2:
                self.assertIs(session2, session1)
                self.assertFalse(session2.stopped())
                self.assertEqual(tasker.queries, queries_after_first + 1)


if __name__ == "__main__":
    unittest.main()
