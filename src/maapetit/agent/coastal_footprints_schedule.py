"""Allow one coastal Footprints check per day from 05:57 until the daily reset."""
from maapetit.agent.daily.clock import server_now
from maapetit.agent.file_io import read_json, write_json
from maapetit.paths import app_root


STATE_PATH = app_root() / "config" / "coastal_footprints_check.json"


class DailyFootprintsSlot:
    def __init__(self, path=STATE_PATH):
        self.path = path
        self.checked_day = None

    def take(self, runtime, now=None):
        current = server_now(now)
        if not (5, 57) <= (current.hour, current.minute) < (6, 0):
            return False

        day = current.date().isoformat()
        if self.checked_day == day or runtime.stopped:
            return False
        self.checked_day = day
        if read_json(self.path) == day:
            return False

        try:
            write_json(self.path, day)
        except OSError as error:
            runtime.log(f"无法记录络米足迹的每日检查状态（{error}），已跳过本次领取。", detail=True)
            return False

        runtime.log(f"海岸巡逻在 {current:%H:%M} 检查络米足迹奖励。", detail=True)
        return True
