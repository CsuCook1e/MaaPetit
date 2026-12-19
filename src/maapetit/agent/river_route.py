"""Continuous forward patrol, with camera-only turns checked against the paving."""
from __future__ import annotations

import cv2
import numpy as np

from maapetit.agent.action.coastal_fishing import _safe_release_binding
from maapetit.agent.fishing_vision import is_idle_hud
from maapetit.agent.navigation.controller import relative_camera
from maapetit.agent.river_vision import (
    BANK_LIMIT, CENTER_TOLERANCE, FEET, bank_marker, between_ponds,
    WHITE_LINE, bank_offset, forward_speed, grass_tip, ground_distance, ground_view,
    on_paving, pond_heading, pond_offset, ramp_heading, read_road, right_exit, right_exit_angle,
)
from maapetit.agent.task_control import task_time


TURN_AT = FEET - 30  # observed turn zone at y=200..220 in the top-down walkthrough
BRAKE_AT = TURN_AT - 40  # allow for movement during capture and key release
TURN_CHECKS = 6
SIDE = 28.
SLOW_AT = 25.
WALK_SPEED = SIDE / 5.832288  # one measured side, excluding the pause
CORNERS = ((0, 0), (0, SIDE), (SIDE, SIDE), (SIDE, 0))
# Fast 60 Hz smooth micro-step large-angle corner turn constants (adapted from path_fishing).
FAST_YAW_PX_PER_DEG = 16.5   # ~86.3 deg for a 90 deg corner (one-shot sweep with safe margin)
FAST_YAW_CHUNK_DX = 140      # <= MAX_CAMERA_PIXELS; smooth 60 Hz micro-steps
FAST_YAW_STEP_S = 0.014      # ~0.15s for a full 90 deg sweep
FAST_YAW_MAX_DX = 1540


class RiverRoute:
    def __init__(self, runtime, adapter, vision, hold):
        self.runtime = runtime
        self.adapter = adapter
        self.vision = vision
        self.hold = hold
        self.forward = adapter.bindings.get("forward")
        self.fish_bank = None
        self.mirrored = False
        self.turns = self.stalls = self.corrections = 0
        self.gap_since = self.last_view = None
        self.next_steer = self.next_view = 0.
        # Coordinates relative to the starting corner and the initial heading.
        # A mid-lane start has no reliable distance until a corner is visible.
        self.distance = None
        self.origin_turn = None
        self.sample = None
        self.ground_rate = 35 * WALK_SPEED
        self.from_turn = None

    @property
    def turn_label(self):
        return "左转" if self.mirrored else "右转"

    def lane_view(self, frame):
        # Normalise navigation only. HUD, fish and rod coordinates stay in
        # the original game view; invert horizontal navigation inputs below.
        return frame[:, ::-1] if self.mirrored else frame

    def locate(self, frame):
        road = read_road(self.lane_view(frame))
        # On a reversed lap the incoming tiles end at a left branch. Look
        # for that junction before treating a break in the road as a ramp.
        if (not self.turns and not self.mirrored and road and not road.forward
                and road.corner is None and abs(road.yaw) <= 12 and on_paving(frame)):
            left = read_road(frame[:, ::-1])
            if (left and not left.forward and left.span >= 55 and left.corner is not None
                    and 120 <= left.corner <= FEET + 10 and abs(left.yaw) <= 12):
                self.mirrored = True
                self.runtime.log("检测到左侧主路出口，沿逆时针方向巡逻。")
                return left
        return road

    def starting_bank(self, frame):
        """Only resume on the outer strip if its single return arm is visible."""
        if on_paving(frame) or not between_ponds(frame):
            return None
        right, left = bank_marker(frame), bank_marker(frame[:, ::-1])
        if (right is None) == (left is None):
            return None
        marker = left if left is not None else right
        if 265 <= marker <= BANK_LIMIT:
            self.mirrored = left is not None
            return marker
        return None

    @property
    def walking(self):
        keys = self.adapter.held if self.forward.kind == "key" else self.adapter.buttons
        return self.forward.code in keys

    def stop(self):
        if self.walking:
            _safe_release_binding(self.adapter, self.forward)
        self.last_view = self.gap_since = None
        self.sample = None
        self.stalls = 0

    def _yaw(self, dx):
        self.adapter.check()
        if self.runtime.stopped:
            return False
        delta = int(-dx if self.mirrored else dx)
        if delta == 0:
            return True
        try:
            return bool(relative_camera(self.runtime.controller, delta, 0, humanize=False))
        except TypeError:
            return bool(relative_camera(self.runtime.controller, delta, 0))

    def _yaw_chunks(self, total_dx, *, max_chunk=FAST_YAW_CHUNK_DX, step_s=FAST_YAW_STEP_S):
        """Emit a large camera yaw delta as fluid 60 Hz micro-steps (`humanize=False`)."""
        rem = int(round(total_dx))
        if rem == 0:
            return True
        cap = max(60, int(max_chunk))
        while rem != 0:
            if self.runtime.stopped:
                return False
            step = cap if rem > cap else (-cap if rem < -cap else rem)
            if not self._yaw(step):
                return False
            rem -= step
            if rem != 0 and step_s > 0:
                self.runtime.sleep(step_s)
        return True

    @property
    def position(self):
        if self.distance is None or self.origin_turn is None:
            return None
        side = self.turns - self.origin_turn
        x, y = CORNERS[side % 4]
        u, v = CORNERS[(side + 1) % 4]
        f = min(1., self.distance / SIDE)
        return x + (u - x) * f, y + (v - y) * f

    def observe(self, road, frame, now):
        if (self.distance is None and road.forward and abs(road.yaw) <= 12
                and road.branch is not None and 205 <= road.branch <= 238):
            self.distance = 0.
            self.origin_turn = self.turns
        moved = 0.
        if self.walking:
            view = ground_view(frame)
            if self.sample is not None:
                last, when = self.sample
                dt = now - when
                rate = forward_speed(last, view, dt)
                if rate:
                    moved = rate * dt
                    # In slow walking the ground moves at ~50 instead of
                    # ~170 px/s. Smooth isolated low readings on slopes.
                    self.ground_rate = .6 * self.ground_rate + .4 * min(rate, 210)
                    if self.distance is not None:
                        self.distance += (rate / 35 if self.ground_rate < 95 else WALK_SPEED) * dt
            self.sample = view, now
        if WHITE_LINE.get():
            # The rear cross-line leaves the screen just before the pond
            # centre. Bridge the last few steps with measured ground flow.
            if (road.forward and road.corner is None and road.branch is not None
                    and 196 <= road.branch <= 350 and abs(road.yaw) <= 12):
                self.from_turn = -ground_distance(road.branch, 216)
            elif self.from_turn is not None and self.walking:
                self.from_turn = self.from_turn + moved if moved > 0 else None
                if self.from_turn is not None and self.from_turn > 165:
                    self.from_turn = None
        # Repeated stops and accelerations overestimate travel time. Measure
        # the remaining distance from the projected horizontal paving instead.
        if (road.corner is not None and 120 <= road.corner <= 220
                and (self.distance is None or self.distance > 20)):
            self._correct_range(road.corner)

    def settle_approach(self, sample, frame, now):
        """Count the last few steps between the moving scan and the stopped scan."""
        if sample is None:
            return 0.
        last, when = sample
        dt = now - when
        moved = forward_speed(last, ground_view(frame), dt) * dt
        if self.from_turn is not None:
            self.from_turn += moved
        return float(moved)

    def main_offset(self, frame, road):
        """Signed distance to the fishing station on either arm of the bend."""
        if WHITE_LINE.get() and road is not None:
            if road.corner is not None:
                # At the near-side midpoint the approaching cross-line projects
                # to row 93, measured in the full-pitch 640 x 360 view.
                return ground_distance(road.corner, 216) - ground_distance(93, 216)
            if self.from_turn is not None:
                return 132. - self.from_turn
        return pond_offset(frame)

    def _correct_range(self, y):
        # 640 x 360 view: branch centre at the corner, pixels per grid unit.
        remaining = ground_distance(y, 216) / 35
        self.distance = SIDE - max(0., remaining)

    def approaching_corner(self, road):
        if self.distance is not None and self.distance >= SIDE:
            return True  # stop and look, never turn on distance alone
        if road.corner is None:
            return False
        return (road.corner >= BRAKE_AT or
                (self.distance is not None and self.distance >= SLOW_AT and road.corner >= 120))

    @staticmethod
    def mid_corner(road, frame, *, angle=None):
        # Allow resuming with the outgoing arm still on a diagonal.
        if road is None or road.span < 55:
            # Halfway round, the incoming lane can drop out entirely.
            # The diagonal exit still has to meet the player at the bend.
            arm = right_exit(frame)
            return arm is not None and TURN_AT <= arm[0] <= FEET + 10 and 30 <= arm[1] <= 65
        if road.forward or road.yaw > -12:
            return False
        if angle is None:
            angle = right_exit_angle(frame)
        return angle is not None and angle < 78

    def _idle_capture(self):
        # The tool indicator can vanish briefly while the avatar settles.
        # Keep still until it returns, using the same window as the patrol.
        for attempt in range(12):
            if attempt:
                self.runtime.sleep(.18)
            if self.runtime.stopped:
                return None
            frame = self.runtime.capture()
            if is_idle_hud(self.vision, frame):
                return frame
        return None

    def restore_bank_heading(self, frame):
        """Undo yaw left by a cast before walking back along the grass."""
        for _ in range(3):
            angle = pond_heading(self.lane_view(frame))
            if angle is None or abs(angle) < 7:
                return None
            if not self._yaw_chunks(max(-1200, min(1200, round(angle * 13.5)))):
                return "无法转动镜头"
            self.runtime.sleep(.14)
            frame = self._idle_capture()
            if frame is None:
                return "手动停止" if self.runtime.stopped else "返回主路时离开待机界面"
        return None

    def _begin_right_turn(self, bank_y=None):
        """Approach only on measured paving. Hold still during uncertain frames."""
        previous_y = None
        checks = TURN_CHECKS
        last_step_y = None
        visited = bank_y is not None
        if visited:
            reason = self._visit_bank(bank_y)
            if reason:
                return reason
        while checks:
            checks -= 1
            if self.runtime.stopped:
                return "手动停止"
            frame = self._idle_capture()
            if frame is None:
                return "手动停止" if self.runtime.stopped else "转弯时离开待机界面"
            frame = self.lane_view(frame)
            road = read_road(frame)
            # Walking speed can give just 3-4 px per press. A real advance
            # should not use up the six stationary rechecks.
            y = road.corner if road else None
            if y is not None and last_step_y is not None and y >= last_step_y + 2:
                if y - last_step_y < 5:
                    self.ground_rate = 52.
                checks += 1
                last_step_y = None
            # A complete junction fit gives the direction even before the
            # close-range turn detector can see it. Cross in one movement.
            # Only the camera turn needs the avatar on the crossing itself.
            if (not visited and self.fish_bank and y is not None and 120 <= y <= FEET + 10
                    and not road.forward and road.span >= 55 and abs(road.offset) <= 26
                    and abs(road.yaw) <= 11 and road.branch_angle is not None
                    and abs(road.branch_angle - 90) <= 11 and on_paving(frame)):
                self._correct_range(y)
                visited = True
                reason = self._visit_bank(y, grass_tip(frame, y))
                if reason:
                    return reason
                checks, previous_y, last_step_y = TURN_CHECKS, None, None
                continue
            # At 25 grid units the cross-lane is often still above the
            # close-range exit detector. Approach only a measured branch.
            if y is not None and 120 <= y < BRAKE_AT and checks:
                self._correct_range(y)
                self.hold(self.adapter, ("forward",), min(.28, (TURN_AT - y) / 180))
                last_step_y = y if last_step_y is None else max(last_step_y, y)
                previous_y = None
                self.runtime.sleep(.12)
                continue
            arm = right_exit(frame)
            # A skewed exit can run below the close-range detector's
            # crop. Require both arms of a right angle at the crossing.
            verified = (y is not None and TURN_AT <= y <= FEET + 16
                    and not road.forward and road.span >= 55 and abs(road.offset) <= 42
                    and abs(road.yaw) <= 20 and road.branch_angle is not None
                    and abs(road.branch_angle - road.yaw - 90) <= 6
                    and (y <= FEET + 10 or on_paving(frame)))
            if arm is None and verified:
                arm = (y, road.branch_angle)
            if arm is not None and (not road.forward if road else
                                    on_paving(frame) or self.mid_corner(road, frame)):
                y, angle = arm
                # A few missing tiles can break the full junction fit. Accept
                # the right strip alone only if its position stays consistent.
                stable = previous_y is not None and abs(y - previous_y) <= 8
                previous_y = y
                junction = road is not None and road.corner is not None
                if junction or stable:
                    self._correct_range(y)
                ready = TURN_AT <= y <= FEET + 10 and (junction or stable)
                if ready or verified or self.mid_corner(road, frame, angle=angle):
                    sweep_deg = max(12.0, min(92.0, float(angle)))
                    sweep_dx = min(FAST_YAW_MAX_DX, max(160, round(sweep_deg * FAST_YAW_PX_PER_DEG)))
                    if not self._yaw_chunks(sweep_dx):
                        return "无法转动镜头"
                    self.runtime.sleep(.06)
                    return None
                if junction and y < TURN_AT and checks:
                    # A short press, then let the character settle before
                    # measuring again. Never resume a held key on a missing arm.
                    step = min(.28, (TURN_AT + 12 - y) / 60) if self.ground_rate < 95 else min(.15, (TURN_AT + 8 - y) / 180)
                    self.hold(self.adapter, ("forward",), step)
                    last_step_y = road.corner if last_step_y is None else max(last_step_y, road.corner)
                    previous_y = None
                    self.runtime.sleep(.12)
                    continue
            else:
                previous_y = None
            if checks:
                self.runtime.sleep(.07)
        return f"复查未能确认{self.turn_label}路口"

    def _visit_bank(self, y, tip=None):
        r = self.runtime
        resuming = y > FEET + 10
        approach = 0. if resuming else ground_distance(y, 216)
        duration = 0.
        r.log("河鱼巡逻从两塘之间的草地恢复，定位中点。" if resuming else
              "河鱼巡逻进入路口前方草地，走到两塘中点。", detail=True)
        # Measure the tip before the avatar hides it. Old unmarked spurs
        # keep the original distance and water-based midpoint check.
        offset = tip
        speed = 52. if self.ground_rate < 95 else 168.
        for attempt in range(5):
            if r.stopped:
                return "手动停止"
            step = 0.
            if attempt or not resuming:
                remaining = 132. + ground_distance(y, 216) if offset is None else offset
                if remaining <= CENTER_TOLERANCE:
                    break
                step = remaining / speed
                self.hold(self.adapter, ("forward",), step)
                duration += step
                r.sleep(.20)
                if r.stopped:
                    return "手动停止"
            frame = self._idle_capture()
            if frame is None:
                return "手动停止" if r.stopped else "进入草地时离开待机界面"
            offset = bank_offset(frame)
            if resuming and offset is None:
                # At the edge of the grass only the L behind us is visible.
                # Finish returning instead of walking out to the ponds again.
                break
            if offset is not None and abs(offset) <= CENTER_TOLERANCE:
                reason = self.fish_bank()
                if r.stopped:
                    return "手动停止"
                if reason:
                    return reason
                break
            marker = bank_marker(self.lane_view(frame))
            if marker is None or (step and marker < y + 5):
                break
            if step and (marker - y) / step < 85:
                self.ground_rate = speed = 52.
            y = marker
        # Only retrace the grass section. For a restart on the grass, undo
        # any new movement, then use the visible marker for the rest.
        back = duration - approach / speed
        if back > 0:
            self.hold(self.adapter, ("backward",), back)
            r.sleep(.25)
        # After restarting on grass there is no recorded outward walk.
        # Move back in measured steps, only while the return arm is visible.
        # On snow-covered grass where the spur stripe is invisible, allow up to 3 extra
        # steps while visibly closing the gap toward the confirmed rear junction.
        base_attempts = 12 if resuming else 3
        max_attempts = 12 if resuming else 6
        prev_marker = None
        settle_left = 2
        # The last correction can land after its triggering frame. Allow
        # two settled captures, without extending the movement budget.
        for i in range(max_attempts + 2):
            if r.stopped:
                return "手动停止"
            frame = self._idle_capture()
            if frame is None:
                return "手动停止" if r.stopped else "返回主路时离开待机界面"
            lane = self.lane_view(frame)
            marker = bank_marker(lane)
            at_corner = marker is not None and BRAKE_AT <= marker <= FEET + 10
            road = read_road(lane) if at_corner else None
            # A shadow can obscure the tiles immediately under our boots.
            # A centred approach ending at the measured right angle is
            # enough to recheck the turn, but never authorises a cast.
            centred = (road and not road.forward and road.corner is not None
                       and abs(road.corner - marker) <= 6 and road.span >= 55
                       and abs(road.offset) <= 18 and abs(road.branch_angle - road.yaw - 90) <= 6)
            if marker is not None and 120 <= marker <= FEET + 10 and (centred or on_paving(frame)):
                r.log(f"河鱼巡逻已返回原路口，复查{self.turn_label}方向。", detail=True)
                return None
            progressing = (
                marker is not None
                and marker > FEET + 10
                and (prev_marker is None or marker <= prev_marker - 2)
            )
            if i >= base_attempts and (i >= max_attempts or not progressing):
                if settle_left > 0:
                    settle_left -= 1
                    r.sleep(.16)
                    continue
                break
            if road and road.corner is not None and road.span >= 55 and 18 < abs(road.offset) < 72:
                side = "right" if (road.offset > 0) != self.mirrored else "left"
                self.hold(self.adapter, (side,), min(.22, abs(road.offset) / 180))
            if marker is not None and marker > FEET + 10:
                prev_marker = marker
                self.hold(self.adapter, ("backward",), min(.24, (marker - 209) / 175))
            r.sleep(.16)
        return "钓鱼后未能确认原路口，已停止移动"

    def align_camera(self, *, ramp=False, bank_y=None):
        """Turn in place. At a ramp the rear strip can establish our heading."""
        self.stop()
        self.runtime.sleep(.12)
        if not ramp:
            reason = self._begin_right_turn(bank_y)
            if reason:
                return reason
        self.from_turn = None
        blind = aligned = 0
        following_left = False
        last_dx = 1
        prev_error = None
        gain_scale = 1.0
        # As in the bridge task, measure at every step. The outgoing stripe
        # replaces the bridge atlas as a heading reference.
        for i in range(0 if ramp else 1, 18):
            if self.runtime.stopped:
                return "手动停止"
            frame = self._idle_capture()
            if frame is None:
                return "手动停止" if self.runtime.stopped else "转弯时离开待机界面"
            frame = self.lane_view(frame)
            road = read_road(frame)
            lane = road and road.span >= 55 and (ramp or (road.forward and road.corner is None))
            # When the branch at our feet still points up-right, we
            # cannot already be facing it. The grass can mimic a lane.
            if (not ramp and road and road.branch is not None
                    and abs(road.branch - FEET) <= 30 and road.branch_angle < 78):
                lane = False
                error = road.branch_angle
            elif lane:
                error = road.yaw
                # During a right turn the incoming arm now extends down
                # and right. A bright seam ahead can falsely suggest a
                # left correction before we have completed the turn.
                if (not ramp and road.branch is not None and abs(road.branch - FEET) <= 30
                        and road.branch_angle > 96 and error < 0):
                    error = road.branch_angle - 90
            elif ramp:
                error = ramp_heading(frame, following_left=following_left)
                if error is not None and error < 0:
                    following_left = True
            else:
                error = right_exit_angle(frame)
            if lane and abs(error) <= 5:
                aligned += 1
                if aligned >= 2:
                    self.corrections = 0
                    if ramp:
                        self.runtime.log("已沿坡道两侧的主路对正镜头，继续巡逻。" if following_left
                                         else "已沿坡道来路重新对正镜头，继续巡逻。")
                    else:
                        self.turns += 1
                        self.distance = 0.
                        # Starting on an incoming arm means the first turn
                        # establishes the origin. No side has been walked yet.
                        if self.origin_turn is None:
                            self.origin_turn = self.turns
                        sides = self.turns - self.origin_turn
                        x, y = self.position
                        if sides == 0:
                            self.runtime.log("河鱼巡逻已校准起点 (0, 0)，从这里开始计圈。")
                        else:
                            self.runtime.log(f"河鱼巡逻已{self.turn_label} {self.turns} 次，相对坐标 ({x:.0f}, {y:.0f})，"
                                             f"完成 {sides // 4} 圈。", detail=sides % 4 != 0)
                    return None
                relative_camera(self.runtime.controller, 0, 120)
                self.runtime.sleep(.06)
                continue
            aligned = 0
            if error is None:
                blind += 1
                if blind > 3:
                    return "坡道上未能重新找到主路" if ramp else f"{self.turn_label}后未找到前方主路"
                if ramp and i == 0:
                    return "复查未能确认坡道来路"
                dx = 220 if last_dx > 0 else -220
            else:
                blind = 0
                if prev_error is not None and prev_error * error < 0 and abs(prev_error) >= 6:
                    gain_scale = max(0.50, gain_scale * 0.62)
                prev_error = error
                if abs(error) > 14:
                    dx = max(-FAST_YAW_MAX_DX, min(FAST_YAW_MAX_DX, round(error * 14.5 * gain_scale)))
                else:
                    dx = max(-240, min(240, round(error * 11.5 * gain_scale)))
            if not self._yaw_chunks(dx):
                return "无法转动镜头"
            last_dx = dx
            self.runtime.sleep(.06)
        return "坡道上未能对正主路" if ramp else "转弯后未能对正主路"

    def advance(self, road, frame):
        """Maintain the forward key across captures until a real stop."""
        now = task_time.monotonic()
        if self.approaching_corner(road) or self.mid_corner(road, self.lane_view(frame)):
            if self.position is not None:
                x, y = self.position
                self.runtime.log(f"河鱼巡逻减速复查，本边 {self.distance:.1f} 格，"
                                 f"相对坐标 ({x:.1f}, {y:.1f})。", detail=True)
            return self.align_camera()
        if now >= self.next_view:
            view = self._view(frame)
            if self.last_view is not None and self.walking:
                delta = cv2.absdiff(view, self.last_view)
                self.stalls = self.stalls + 1 if np.mean(delta) < 3.0 else 0
            self.last_view = view
            self.next_view = now + .40
            if self.stalls >= 5:
                self.stop()
                return "连续前进后路面没有移动"
        if self.corrections >= 6:
            return "多次调整后仍偏离主路"
        if abs(road.offset) > 34 and road.span >= 60 and abs(road.yaw) <= 12:
            self.stop()
            self.corrections += 1
            direction = "right" if (road.offset > 0) != self.mirrored else "left"
            # In walking mode six 130 ms taps left the road 34 px away.
            # Use the measured pace and recheck after each lateral move.
            if self.ground_rate < 95:
                duration = min(.42, abs(road.offset) / 95)
            else:
                duration = .26 if self.corrections > 1 else .13
            self.hold(self.adapter, (direction,), duration)
            self.runtime.sleep(.14)
            return None
        if not road.forward and road.corner is None:
            if self.gap_since is None:
                self.gap_since = now
            gap_limit = 5.6 if self.ground_rate < 95 else 1.7
            if now - self.gap_since > gap_limit or abs(road.yaw) > 12:
                self.stop()
                return "坡道前方没有重新出现主路"
        else:
            self.gap_since = None
        if road.forward and abs(road.yaw) > 20:
            self.stop()
            self.corrections += 1
            if not self._yaw_chunks(max(-750, min(750, round(road.yaw * 13.5)))):
                return "无法对正路面"
            self.runtime.sleep(.06)
            return None
        self.corrections = 0
        # Bias toward the centre while moving. Only use sidesteps for large offsets.
        if road.forward and now >= self.next_steer:
            bearing = road.yaw + road.offset * .32
            if abs(bearing) > 4:
                if not self._yaw(max(-140, min(140, round(bearing * 6.5)))):
                    self.stop()
                    return "无法调整镜头"
                self.next_steer = now + .20
        if not self.walking:
            if self.distance is not None:
                self.sample = ground_view(frame), now
            self.adapter._down(self.forward)
        self.runtime.sleep(.045 if road.corner is not None else .065)
        return None

    @staticmethod
    def _view(frame):
        # Static banks either side of the player, excluding the HUD.
        view = cv2.resize(frame, (128, 72), interpolation=cv2.INTER_AREA)
        return np.concatenate((view[12:65, 29:55], view[12:65, 73:99]), axis=1)
