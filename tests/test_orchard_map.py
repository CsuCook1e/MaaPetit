"""局部地图配准、选树和路径的合成样例，无客户端依赖。"""
import json

import cv2
import numpy as np
import pytest

from maapetit.agent.navigation.orchard_view import OrchardLocator, locate, player
from maapetit.agent.orchard import MotionHistory, OrchardError, Point, Pulse, Tree, aligned, movement
from maapetit.agent.orchard.map import (
    Atlas, OX, OY, Selection, candidates, cell, next_stop, publish, sanitized, terrain,
)


def scene():
    frame = np.full((720, 1280, 3), (25, 52, 31), np.uint8)
    cv2.rectangle(frame, (615, 118), (665, 129), (233, 243, 254), -1)
    for x in (622, 658):
        for y in (156, 188, 221, 254, 289):
            cv2.rectangle(frame, (x-11,y-10), (x+11,y+10), (24,101,54), -1)
            cv2.rectangle(frame, (x-10,y+9), (x+10,y+16), (18,22,11), -1)
            cv2.rectangle(frame, (x-9,y-8), (x+8,y), (48,164,85), -1)
    return frame


def test_the_stitched_map_loses_the_uid_corner_but_no_ground():
    clean = sanitized(np.full((720, 1280, 3), 90, np.uint8))
    assert not clean[700:, 1140:].any()
    assert (clean[78:475, 84:1172] == 90).all()


@pytest.mark.parametrize("size", [(2560, 1440), (1920, 1200), (3440, 1440)])
def test_map_landmarks_and_drag_use_the_same_viewport_but_controls_stay_at_the_edges(size):
    from maapetit.agent.game_view import GameViewport
    from maapetit.agent.navigation.orchard_view import map_open, map_point, reference_view

    view = GameViewport(size, 0, size[1])
    raw = np.zeros_like(scene())
    width, height = round(1280 * view.horizontal_scale), round(720 * view.vertical_scale)
    x, y = (1280 - width) // 2, (720 - height) // 2
    raw[y:y+height, x:x+width] = cv2.resize(scene(), (width, height))
    assert not map_open(raw, view)
    # 两个按钮始终贴边，只有中间的地形和名牌使用居中坐标。
    raw[720-round(104*view.vertical_scale):720-round(72*view.vertical_scale),
        round(65*view.horizontal_scale):round(139*view.horizontal_scale)] = (30, 188, 234)
    raw[round(20*view.vertical_scale):round(36*view.vertical_scale),
        1280-round(70*view.horizontal_scale):1280-round(52*view.horizontal_scale)] = 255
    assert map_open(raw, view)
    ref = reference_view(raw, view)
    assert player(ref).distance(player(scene())) < 2
    assert len(candidates(ref)) >= 10
    assert map_point(view, 830, 430) == pytest.approx((x + 830*width/1280, y + 430*height/720), abs=1)


def test_left_approach_is_same_target_as_placeholder():
    original = Tree("T01", Point(640,320), 1, 40.)
    chosen = Tree("T01", original.center, -1, 40.)
    assert aligned(chosen.stand(), chosen, [original])
    assert not aligned(chosen.stand(), chosen, [original, Tree("T02",Point(657,320),1,40.)])


def test_drag_and_static_buttons():
    initial = np.random.default_rng(3).integers(0, 155, (720, 1280, 3), dtype=np.uint8)
    cv2.rectangle(initial, (615, 238), (665, 249), (233, 243, 254), -1)
    other = cv2.warpAffine(initial, np.float32([[1, 0, -281], [0, 1, -79]]), (1280, 720))
    other[490:550,100:435] = initial[490:550,100:435]
    assert locate(initial, other, Point(640, 281)).distance(player(initial)) < 1.
    with pytest.raises(OrchardError):
        locate(initial, np.zeros_like(other), Point(640, 281))


def test_resume_near_lower_edge_requires_a_local_match_in_reach():
    from maapetit.agent.orchard.map import ATLAS_SIZE
    base = np.zeros_like(scene())
    canvas = np.zeros((*ATLAS_SIZE, 3), np.uint8)
    selection = Selection("demo", [Point(1000, 600)], [])
    patch = np.random.default_rng(17).integers(0, 132, base.shape, dtype=np.uint8)
    canvas[OY+240:OY+960, OX+360:OX+1640] = patch
    live = patch.copy()
    live[333:345, 602:654] = 245
    locator = OrchardLocator(base, canvas, selection.edge_hints)
    assert locator.position(live).distance(Point(988, 616)) < 1
    live = patch.copy()
    live[333:345, 447:499] = 245
    with pytest.raises(OrchardError, match="偏离"):
        locator.position(live)


def test_click_picker_round_trip_and_stale_map(tmp_path):
    a = Atlas(scene())
    page = publish(tmp_path, a, player(scene())).read_text(encoding="utf8")
    state = json.loads(page.split("const data=",1)[1].split(";\n",1)[0])
    code = state["version"] + "|625,220;661,254|651,200"
    selection = Selection.parse(code)
    base, canvas = selection.load(tmp_path)
    assert canvas.shape[0] > base.shape[0] and not base[118:129, 615:665].any()
    assert selection.trees == [Point(625,220),Point(661,254)] and len(selection.blocked) == 1
    (tmp_path/"atlas.png").write_bytes(b"stale")
    with pytest.raises(OrchardError, match="版本"):
        selection.load(tmp_path)


@pytest.mark.parametrize("brightness", [1., .65])
def test_picker_excludes_long_cliff_edges_but_keeps_their_registration_features(brightness):
    frame = scene()
    frame[285:355, 125:470] = (44, 174, 105)
    frame[355:396, 125:470] = (26, 48, 31)
    frame = (frame * brightness).astype(np.uint8)
    assert any(p.x < 440 for p in candidates(frame))
    atlas = Atlas(frame)
    assert not any(155 < p.x < 440 for p in atlas.points)
    for x in (622, 658):
        for y in (156, 188, 221, 254, 289):
            assert any(p.distance(Point(x, y)) < 8 for p in atlas.points)


def test_crown_near_right_crop_does_not_treat_unknown_pixels_as_a_dark_wall():
    frame = scene()
    frame[289:339, 1142:1179] = frame[125:175, 604:641]
    assert any(p.distance(Point(1160, 320)) < 8 for p in candidates(frame))
    assert any(p.distance(Point(1160, 320)) < 8 for p in Atlas(frame).points)


def test_matching_checksum_cannot_authorize_a_truncated_or_wrong_size_map(tmp_path):
    from maapetit.agent.orchard.map import version
    base = cv2.imencode(".png", scene())[1].tobytes()
    (tmp_path / "base.png").write_bytes(base)
    for data in (b"broken", base):
        (tmp_path / "atlas.png").write_bytes(data)
        with pytest.raises(OrchardError, match="扫描"):
            Selection(version(base, data), [Point(620, 155)], []).load(tmp_path)


def test_nameplate_refresh_only_on_stationary_map():
    f = scene()
    atlas = Atlas(f)
    assert not atlas.image[OY+121, OX+625].any()
    later = f.copy()
    later[118:130,615:666] = (25,52,31)
    later[271:283,615:666] = (233,243,254)
    assert not atlas.add(later)
    assert len(atlas.frames) == 1
    assert tuple(atlas.image[OY+121, OX+625]) == (25,52,31)
    assert tuple(atlas.image[OY+275, OX+625]) != (233,243,254)
    assert not atlas.frames[0][0][121,625].any()


def test_ambiguous_labels_are_masked_even_when_no_player_can_be_chosen():
    frame = scene()
    frame[173:185, 250:320] = 244
    frame[695:720, 1130:1280] = 222
    with pytest.raises(OrchardError):
        player(frame)
    clean = Atlas(frame).frames[0][0]
    assert not clean[173:185, 250:320].any()
    assert not clean[118:130, 615:666].any()
    assert not clean[695:, 1130:].any()
    assert frame[175, 250].all()


@pytest.mark.parametrize("bad", [
    "bad", "aaa||", "a|50,100|", "01a23456789b|1,1;2,2|", "01a23456789b|a,b|",
    "01a23456789b|1,1|2,9000", "01a23456789b|1_0,2|", "01a23456789b|10,20|5,-1;",
])
def test_invalid_selection(bad):
    with pytest.raises(OrchardError):
        Selection.parse(bad)


def test_only_selected_reachable_stands_and_no_corner_cutting():
    sel = Selection.parse("01a23456789b|82,80;160,80|130,80")
    screen = np.full((OY+240, OX+240, 3), (21,110,44), np.uint8)
    grid, _ = terrain(screen, sel)
    assert not grid[cell(sel.blocked[0])[1], cell(sel.blocked[0])[0]]
    tree, path = next_stop(grid, Point(42,80), {"first":sel.trees[0],"last":sel.trees[1]})
    assert tree.name == "first" and path and tree.center not in path
    grid[:,cell(Point(119,80))[0]] = 0
    with pytest.raises(OrchardError, match="可达"):
        next_stop(grid, Point(42,80), {"last":sel.trees[1]})
    grid[:] = 0
    x,y = cell(Point(42,80))
    grid[y,x] = grid[y+1,x+1] = 1
    with pytest.raises(OrchardError):
        next_stop(grid, Point(42,80), {"target":Point((x+1)*6-OX+12,(y+1)*6-OY-15)})


def test_manual_block_wins_when_it_covers_a_selected_tree():
    image = np.full((OY+240, OX+240, 3), (21, 110, 44), np.uint8)
    target = Point(110, 120)
    with pytest.raises(OrchardError, match="禁行"):
        terrain(image, Selection("demo", [target], [target]))


def test_ms_vectors():
    for heading in (-1,1):
        for interval in (40,93,200):
            pulses = movement(Point(0,0),Point(20,-12),heading,interval)
            assert sum(p.right_ms for p in pulses) == heading*624
            assert sum(p.forward_ms for p in pulses) == heading*424
            assert all(0 < p.duration_ms <= interval for p in pulses)
            assert all(p.right_ms and p.forward_ms for p in pulses)
    assert not movement(Point(0,0),Point(0,0),1,160)
    with pytest.raises(OrchardError):
        Pulse(250, duration_ms=100)


def test_feedback_tracks_only_moved_steps_and_filters_outliers():
    history = MotionHistory()
    tree = Tree("T01",Point(315,340),1,40)
    a = Point(300,340)
    goal = Point(332,340)
    actions = tuple(movement(a,goal,1,160))
    history.record(tree,a,a,actions,1)
    history.record(tree,a,Point(299,295),actions,1)
    history.record(tree,a,goal,actions+(Pulse(dx=10,duration_ms=40),),1)
    assert history.correct(a,goal) == goal
    for turn in range(9):
        history.record(tree,a,Point(334,347),actions,1)
    assert len(history.history)==6
    assert history.history[-1].commands == actions
    corrected = history.correct(a,goal)
    assert 326 < corrected.x < 332 and 332 < corrected.y < 337
    assert history.correct(a,Point(302,341)) == Point(302,341)


def test_selected_tree_keeps_preferred_side_unless_blocked():
    grid = np.ones((200,240), np.uint8)
    goal = Tree("picked",Point(176,205),-1,40)
    selection = {goal.name:goal.center}
    at = Point(171,246)
    tree, _ = next_stop(grid,at,selection,preferred=goal)
    assert tree == goal
    x,y = cell(goal.stand())
    grid[y,x]=0
    alt, _ = next_stop(grid,at,selection,preferred=goal)
    assert alt.center == goal.center and alt.side == 1


def test_shifted_map_needs_distributed_landmarks_and_still_checks_motion_range(monkeypatch):
    from maapetit.agent.orchard import map as orchard_map
    base = np.random.default_rng(19).integers(0, 100, (720, 1280, 3), np.uint8)
    base[85:475, 555:780] = scene()[85:475, 555:780]
    live = cv2.warpAffine(base, np.float32([[1, 0, -259], [0, 1, 47]]), (1280, 720))
    current = player(live)
    with pytest.raises(OrchardError):
        locate(base, live, current)
    # 只在初次定位时解除原始屏幕坐标限制，真实走位仍有离目标的距离上限。
    actual = locate(base, live, None, orchard_map.local_canopy_fit)
    assert actual.distance(player(base)) < 3
    with pytest.raises(OrchardError):
        locate(base, live, Point(230, 215), orchard_map.local_canopy_fit)
    monkeypatch.setattr(orchard_map, "candidates", lambda frame: [Point(635, i) for i in range(92, 375, 24)])
    with pytest.raises(OrchardError):
        locate(base, live, None, orchard_map.local_canopy_fit)


def test_axis_calibration_does_not_apply_vertical_speed_to_a_side_step():
    history = MotionHistory()
    start, end = Point(300, 300), Point(300, 330)
    walk = tuple(movement(start, end, 1, 150))
    tree = Tree("A", Point(315, 340), 1, 40)
    history.record(tree, start, Point(300, 336), walk, 1)
    assert history.correct(start, end) == end
    history.record(tree, start, Point(300, 336), walk, 1)
    assert history.correct(start, end).y == pytest.approx(325)
    assert history.correct(start, Point(330, 300)) == Point(330, 300)
    history.record(tree, start, Point(300, 322), walk, 1)
    assert history.correct(start, end) == end


def test_reference_view_rejects_raw_frames_before_cropping():
    from maapetit.agent.game_view import GameViewport
    from maapetit.agent.navigation.orchard_view import reference_view
    for w, h in ((2560, 1440), (1920, 1200)):
        with pytest.raises(OrchardError, match="1280"):
            reference_view(np.zeros((h, w, 3), np.uint8), GameViewport((w, h), 0, h))


def test_registration_descriptor_support_excludes_crops_and_hidden_labels():
    from maapetit.agent.orchard import registration_mask
    from maapetit.agent.orchard.map import sanitized

    f = scene()
    valid = sanitized(f)
    for frame in (f, valid):
        mask = registration_mask(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY))
        assert mask[380, 638] and mask[402, 1000]
        assert not mask[:90].any() and not mask[548:].any()
        assert not mask[:, 1160:].any() and not mask[463:, :482].any()
        assert not mask[:, :96].any()
    assert not mask[116:132, 554:722].any()


@pytest.mark.parametrize("edge", [(-120, 310), (1380, 180), (380, -110), (450, 714)])
def test_edge_registration_finds_the_selected_patch_not_just_the_first_tree(edge):
    from maapetit.agent.orchard.map import ATLAS_SIZE

    base = np.zeros_like(scene())
    canvas = np.zeros((*ATLAS_SIZE, 3), np.uint8)
    x, y = edge
    view = np.random.default_rng(38).integers(15, 128, base.shape, dtype=np.uint8)
    canvas[OY+y-360:OY+y+360, OX+x-640:OX+x+640] = view
    view[316:328, 613:667] = 240
    sel = Selection("demo", [Point(1490, 800), Point(x, y)], [])
    assert OrchardLocator(base, canvas, sel.edge_hints).position(view).distance(Point(x, y)) < 3


def test_picker_progress_is_optional_and_bad_local_data_is_left_alone(tmp_path):
    from maapetit.agent.orchard.map import update_progress
    file = publish(tmp_path, Atlas(scene()), Point(645, 270))
    original = file.read_bytes()
    def state():
        return json.loads(file.read_text("utf8").split("const data=", 1)[1].split(";\n", 1)[0])

    token = state()["version"]
    for literal in ("自动砍树", "Auto Tree Chopping", "no_receipt", "verified", "wood credited"):
        assert literal not in original.decode("utf8")
    update_progress(tmp_path, "other", "2026-01-01", [])
    assert file.read_bytes() == original
    marks = [[625, 155, "done", 2]]
    update_progress(tmp_path, token, "2026-01-01", marks, legend={"done": ("已访问", "</script>")})
    assert state()["progress"]["trees"] == marks and state()["points"]
    assert state()["progress"]["legend"]["done"] == ["已访问", "</script>"]
    assert "</script>\"]" not in file.read_text("utf8")
    for raw in (b"const data={", b"<html>", b"const data=\xff"):
        file.write_bytes(raw)
        update_progress(tmp_path, token, "2026-01-01", marks)
        assert file.read_bytes() == raw


@pytest.mark.parametrize("x,y", [(835, 99), (863, 107), (1110, 310)])
def test_white_arrow_is_a_pan_hint_not_a_character_position(x, y):
    from tests.test_map_player_locator import _blank_map, _draw_off_screen_marker

    f = _blank_map(1280, 720)
    _draw_off_screen_marker(f, x, y, arrow_offset=(54, 0) if x > 1000 else (0, -30),
                            arrow_angle_deg=0. if x > 1000 else -90., scale=.77)
    with pytest.raises(OrchardError):
        player(f)


@pytest.mark.parametrize("x,y", [(1170, 340), (850, 140)])
def test_edge_player_needs_a_real_in_view_marker(x, y):
    from tests.test_map_player_locator import _blank_map, _draw_in_view_player

    f = _blank_map(1280, 720)
    _draw_in_view_player(f, x, y, scale=.77)
    assert player(f).distance(Point(x, y)) < 4


@pytest.mark.parametrize("glyphs", [2, 3, 11])
def test_short_or_long_name_needs_a_matching_player_arrow(glyphs):
    from tests.test_map_player_locator import _blank_map, _draw_in_view_player, _draw_nameplate

    f = _blank_map(1280, 720)
    _draw_nameplate(f, 575, 254, glyph_count=glyphs, scale=.77)
    with pytest.raises(OrchardError, match="未在地图上检测到角色标记"):
        player(f)
    _draw_in_view_player(f, 575, 290, scale=.77, facing_screen_deg=20, with_nameplate=False)
    assert player(f).distance(Point(575, 292)) < 2
    with pytest.raises(OrchardError, match="未在地图上检测到角色标记"):
        player(f, near=Point(882, 410))


@pytest.mark.parametrize("mode", [
    "snow_standard_arrow",
    "snow_washed_arrow",
    "snow_bright_glyph_fallback",
    "snow_stage2_washed_fallback",
    "yellow_field_narrow",
    "pale_yellow_merged",
    "yellow_field_shifted_box",
])
def test_two_char_narrow_nameplate_on_snow_and_yellow_field(mode):
    from maapetit.agent.navigation.map_player_locator import locate_map_player
    from maapetit.agent.orchard import nameplates
    from tests.test_map_player_locator import _draw_in_view_player, _draw_nameplate, _draw_triangle

    scale720 = 720.0 / 1080.0
    if mode.startswith("snow"):
        bg = (242, 245, 248) if mode in ("snow_bright_glyph_fallback", "snow_stage2_washed_fallback") else (238, 244, 240)
    elif mode == "pale_yellow_merged":
        bg = (172, 205, 225)
    else:
        bg = (120, 195, 225)

    frame = np.full((720, 1280, 3), bg, np.uint8)
    if mode in ("snow_bright_glyph_fallback", "snow_stage2_washed_fallback"):
        for idx in range(2):
            gx = 630 + idx * 11
            cv2.rectangle(frame, (gx - 2, 293), (gx + 10, 309), (24, 48, 86), -1)
            cv2.rectangle(frame, (gx, 295), (gx + 8, 307), (250, 252, 255), -1)
    else:
        _draw_nameplate(frame, 640, 300, glyph_count=2, scale=scale720)

    if mode == "yellow_field_shifted_box":
        # 紧邻右侧亮斑使膨胀框宽度落入窄名牌区间但中心偏移超过 5px，应通过橙箭头回正到描边名牌中心。
        cv2.rectangle(frame, (653, 297), (663, 304), (175, 195, 210), -1)
        boxes = nameplates(frame)
        assert len(boxes) == 1 and boxes[0][2] < 45

    if mode == "snow_washed_arrow":
        _draw_triangle(
            frame, (640.0, 346.0), 90.0,
            tip_len=14.0 * scale720, base_half=11.0 * scale720,
            fill_bgr=(115, 168, 246),
        )
    elif mode == "snow_stage2_washed_fallback":
        _draw_triangle(
            frame, (640.0, 346.0), 90.0,
            tip_len=14.0 * scale720, base_half=11.0 * scale720,
            fill_bgr=(114, 156, 204),
        )
        res = locate_map_player(frame, enable_global_fallback=True)
        assert res.primary is not None and res.primary.source == "snow_orange_plate_anchor"
        assert 0.44 <= res.primary.confidence < 0.54
    else:
        _draw_in_view_player(frame, 640, 337, scale=scale720, facing_screen_deg=20, with_nameplate=False)

    if mode == "yellow_field_narrow":
        boxes = nameplates(frame)
        assert len(boxes) == 1 and boxes[0][2] < 45

    found = player(frame)
    assert found.distance(Point(640, 338)) < 3.5


@pytest.mark.parametrize("case", ["blank", "snow_empty", "off_screen", "narrow_no_arrow", "outside_near"])
def test_missing_player_marker_reports_distinct_error_and_diagnostics(caplog, case):
    import logging
    from tests.test_map_player_locator import _blank_map, _draw_in_view_player, _draw_nameplate, _draw_off_screen_marker

    if case == "snow_empty":
        frame = np.full((720, 1280, 3), (238, 244, 240), np.uint8)
    else:
        frame = _blank_map(1280, 720)
    near = None
    if case == "off_screen":
        _draw_off_screen_marker(frame, 1110, 310, arrow_offset=(54, 0), arrow_angle_deg=0.0, scale=.77)
    elif case == "narrow_no_arrow":
        _draw_nameplate(frame, 640, 300, glyph_count=2, scale=720.0 / 1080.0)
    elif case == "outside_near":
        _draw_nameplate(frame, 575, 254, glyph_count=2, scale=.77)
        _draw_in_view_player(frame, 575, 290, scale=.77, facing_screen_deg=20, with_nameplate=False)
        near = Point(882, 410)

    with caplog.at_level(logging.DEBUG, logger="maapetit.agent.navigation.orchard_view"):
        with pytest.raises(OrchardError) as caught:
            player(frame, near=near)

    message = str(caught.value)
    assert "未在地图上检测到角色标记" in message
    assert "不唯一" not in message
    notes = "".join(getattr(caught.value, "__notes__", ()))
    assert "nameplates=" in notes and "arrow_anchor=" in notes
    if case == "outside_near":
        assert "in_view_near=0/1" in notes
    assert any(rec.levelno == logging.DEBUG and "nameplates=" in rec.message for rec in caplog.records)


@pytest.mark.parametrize("case", ["two_regular", "two_narrow_on_snow", "regular_plus_narrow"])
def test_multiple_player_markers_still_report_ambiguous_error(caplog, case):
    import logging
    from tests.test_map_player_locator import _blank_map, _draw_in_view_player, _draw_nameplate

    scale720 = 720.0 / 1080.0
    if case == "two_regular":
        frame = scene()
        frame[173:185, 250:320] = 244
    elif case == "two_narrow_on_snow":
        frame = np.full((720, 1280, 3), (238, 244, 240), np.uint8)
        for cx in (440, 840):
            _draw_nameplate(frame, cx, 300, glyph_count=2, scale=scale720)
            _draw_in_view_player(frame, cx, 337, scale=scale720, facing_screen_deg=20, with_nameplate=False)
    else:
        frame = _blank_map(1280, 720)
        _draw_in_view_player(frame, 440, 337, scale=scale720, facing_screen_deg=20, with_nameplate=True)
        _draw_nameplate(frame, 840, 300, glyph_count=2, scale=scale720)
        _draw_in_view_player(frame, 840, 337, scale=scale720, facing_screen_deg=20, with_nameplate=False)

    with caplog.at_level(logging.DEBUG, logger="maapetit.agent.navigation.orchard_view"):
        with pytest.raises(OrchardError) as caught:
            player(frame)

    message = str(caught.value)
    assert "地图上的角色标记不唯一" in message
    assert "未在地图上检测到" not in message
    assert any(rec.levelno == logging.DEBUG and "ambiguous" in rec.message and "nameplates=" in rec.message
               for rec in caplog.records)


def test_unanchored_orange_blobs_never_cause_false_ambiguity(monkeypatch):
    from maapetit.agent.navigation import orchard_view
    from maapetit.agent.navigation.map_player_locator import (
        MapOrangeArrowInfo,
        MapPlayerDetection,
        MapPlayerLocateFrameResult,
        MapPlayerLocateState,
    )
    from tests.test_map_player_locator import _blank_map

    def _fake_arrow(cx: float, cy: float) -> MapOrangeArrowInfo:
        return MapOrangeArrowInfo(
            bbox=(int(cx) - 8, int(cy) - 8, 16, 16),
            centroid=(cx, cy),
            tip=(cx + 6.0, cy),
            facing_vec=(1.0, 0.0),
            facing_angle_deg=0.0,
            compass_heading_deg=90.0,
            area=90,
            base_len=14.0,
            height_len=10.0,
            solidity=0.92,
            mean_h=12.0,
            mean_s=210.0,
            mean_v=240.0,
            mean_lab_a=160.0,
            edge_sharpness=25.0,
            is_blurred=False,
            confidence=0.88,
        )

    blank = _blank_map(1280, 720)
    # (a) 两个无名牌孤立橙色噪点 -> 应报「未检测到」而非「不唯一」。
    two_unanchored = MapPlayerLocateFrameResult(
        state=MapPlayerLocateState.IN_VIEW,
        primary=None,
        all_detections=(
            MapPlayerDetection(
                state=MapPlayerLocateState.IN_VIEW,
                player_pos=(420.0, 320.0),
                nameplate_bbox=None,
                orange_arrow=_fake_arrow(430.0, 320.0),
                confidence=0.85,
                source="global_orange_fallback",
            ),
            MapPlayerDetection(
                state=MapPlayerLocateState.IN_VIEW,
                player_pos=(820.0, 320.0),
                nameplate_bbox=None,
                orange_arrow=_fake_arrow(830.0, 320.0),
                confidence=0.85,
                source="global_orange_fallback",
            ),
        ),
        candidate_plate_count=0,
        frame_width=1280,
        frame_height=720,
    )
    monkeypatch.setattr(orchard_view, "locate_map_player", lambda *a, **k: two_unanchored)
    with pytest.raises(OrchardError, match="未在地图上检测到角色标记") as caught:
        player(blank)
    assert "no_nameplate_bbox(rejected=2)" in "".join(caught.value.__notes__)

    # (b) 1 个雪地互证真玩家 + 1 个无名牌孤立橙色噪点 -> 过滤噪点并准确定位真玩家。
    snow_plus_stray = MapPlayerLocateFrameResult(
        state=MapPlayerLocateState.IN_VIEW,
        primary=None,
        all_detections=(
            MapPlayerDetection(
                state=MapPlayerLocateState.IN_VIEW,
                player_pos=(640.0, 336.0),
                nameplate_bbox=(628, 293, 24, 17),
                orange_arrow=_fake_arrow(648.0, 336.0),
                confidence=0.86,
                source="snow_orange_plate_anchor",
            ),
            two_unanchored.all_detections[1],
        ),
        candidate_plate_count=0,
        frame_width=1280,
        frame_height=720,
    )
    monkeypatch.setattr(orchard_view, "locate_map_player", lambda *a, **k: snow_plus_stray)
    assert player(blank).distance(Point(640.0, 338.5)) < 1.0


def test_distinct_verified_snow_anchor_with_regular_candidate_reports_ambiguous(monkeypatch):
    from maapetit.agent.navigation import orchard_view
    from maapetit.agent.navigation.map_player_locator import (
        MapOrangeArrowInfo,
        MapPlayerDetection,
        MapPlayerLocateFrameResult,
        MapPlayerLocateState,
    )

    # A 处有常规白框（无橙箭头），某处有无关窄噪点触发 uncertain，B 处另有互证雪地玩家锚点 -> 必须报不唯一而非静默返回 A。
    frame = scene()
    frame[410:422, 900:922] = 245  # 无关窄噪点进入 uncertain
    fake_arrow = MapOrangeArrowInfo(
        bbox=(352, 322, 16, 16),
        centroid=(360.0, 330.0),
        tip=(366.0, 330.0),
        facing_vec=(1.0, 0.0),
        facing_angle_deg=0.0,
        compass_heading_deg=90.0,
        area=90,
        base_len=14.0,
        height_len=10.0,
        solidity=0.92,
        mean_h=12.0,
        mean_s=210.0,
        mean_v=240.0,
        mean_lab_a=160.0,
        edge_sharpness=25.0,
        is_blurred=False,
        confidence=0.90,
    )
    distinct_snow = MapPlayerLocateFrameResult(
        state=MapPlayerLocateState.IN_VIEW,
        primary=None,
        all_detections=(
            MapPlayerDetection(
                state=MapPlayerLocateState.IN_VIEW,
                player_pos=(352.0, 330.0),
                nameplate_bbox=(340, 286, 24, 17),
                orange_arrow=fake_arrow,
                confidence=0.88,
                source="snow_orange_plate_anchor",
            ),
        ),
        candidate_plate_count=0,
        frame_width=1280,
        frame_height=720,
    )
    monkeypatch.setattr(orchard_view, "locate_map_player", lambda *a, **k: distinct_snow)
    with pytest.raises(OrchardError, match="地图上的角色标记不唯一"):
        player(frame)


@pytest.mark.parametrize("cx", [92, 1172])
def test_edge_clipped_narrow_nameplate_verifies_with_arrow_anchor(cx):
    from tests.test_map_player_locator import _blank_map, _draw_in_view_player, _draw_nameplate

    scale720 = 720.0 / 1080.0
    frame = _blank_map(1280, 720)
    _draw_nameplate(frame, cx, 300, glyph_count=2, scale=scale720)
    _draw_in_view_player(frame, cx, 337, scale=scale720, facing_screen_deg=20, with_nameplate=False)
    assert player(frame).distance(Point(cx, 338)) < 3.5


def test_bottom_nameplate_hint_accepts_narrow_two_char_nameplate():
    from maapetit.agent.orchard import bottom_nameplate_hint
    from tests.test_map_player_locator import _blank_map, _draw_nameplate

    frame = _blank_map(1280, 720)
    assert not bottom_nameplate_hint(frame, Point(960, 610))
    _draw_nameplate(frame, 960, 588, glyph_count=2, scale=720.0 / 1080.0)
    assert bottom_nameplate_hint(frame, Point(960, 610))
    assert not bottom_nameplate_hint(frame, Point(640, 610))


def test_bottom_nameplate_hint_rejects_tabs_edges_unstroked_highlights_and_wide_bars():
    from maapetit.agent.orchard import bottom_nameplate_hint
    from tests.test_map_player_locator import _blank_map, _draw_nameplate

    # 1. 左下页签区的两字白字（x < 450, y = 552..588）与左右固定边缘（x < 85 / x >= 1180）必须被屏蔽。
    tabs_frame = _blank_map(1280, 720)
    _draw_nameplate(tabs_frame, 240, 570, glyph_count=2, scale=720.0 / 1080.0)
    _draw_nameplate(tabs_frame, 55, 590, glyph_count=2, scale=720.0 / 1080.0)
    _draw_nameplate(tabs_frame, 1215, 590, glyph_count=2, scale=720.0 / 1080.0)
    assert not bottom_nameplate_hint(tabs_frame, Point(240, 610))
    assert not bottom_nameplate_hint(tabs_frame, Point(55, 610))
    assert not bottom_nameplate_hint(tabs_frame, Point(1215, 610))

    # 2. 头像区无深描边亮斑（亮背景或深背景纯色白块/亮边弧线）不得触发误拖。
    light_portrait = np.full((720, 1280, 3), (155, 162, 166), np.uint8)
    cv2.rectangle(light_portrait, (950, 582), (972, 594), (240, 244, 248), -1)
    assert not bottom_nameplate_hint(light_portrait, Point(960, 610))

    rim_portrait = np.full((720, 1280, 3), (140, 155, 160), np.uint8)
    cv2.ellipse(rim_portrait, (960, 610), (16, 16), 0, 200, 340, (240, 244, 248), 2)
    assert not bottom_nameplate_hint(rim_portrait, Point(960, 610))

    dark_solid_highlight = _blank_map(1280, 720)
    cv2.rectangle(dark_solid_highlight, (950, 582), (972, 594), (240, 244, 248), -1)
    assert not bottom_nameplate_hint(dark_solid_highlight, Point(960, 610))

    # 3. 超过 120px 的宽底栏条（121..190px）不得被当作名牌。
    wide_dock = _blank_map(1280, 720)
    wide_dock[585:598, 880:1030] = 245
    assert not bottom_nameplate_hint(wide_dock, Point(955, 610))
