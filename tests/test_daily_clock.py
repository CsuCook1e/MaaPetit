"""Offline checks for the server clock shared by daily records and the client."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import unittest

from daily.clock import next_daily_reset, server_day_key, server_week_key


class TestDailyClock(unittest.TestCase):
    def test_day_key_uses_server_reset_from_any_input_timezone(self):
        before = datetime.fromisoformat("2026-12-07T05:59:00+08:00")
        after = before + timedelta(minutes=1)
        for zone in (timezone.utc, timezone(timedelta(hours=-5)), before.tzinfo):
            with self.subTest(zone=zone):
                self.assertEqual(server_day_key(before.astimezone(zone)), "2026-12-06")
                self.assertEqual(server_day_key(after.astimezone(zone)), "2026-12-07")
                self.assertEqual(next_daily_reset(before.astimezone(zone)), after)

    def test_week_key_switches_at_monday_server_reset(self):
        monday_reset = datetime.fromisoformat("2026-12-06T22:00:00+00:00")
        self.assertEqual(server_week_key(monday_reset - timedelta(minutes=1)), "2026-W49")
        self.assertEqual(server_week_key(monday_reset), "2026-W50")
