"""Phase 1 (v1.3) tests: schema upgrades, ranges / crisis v2 / moveMultiplier ingest, combat_meta
extraction, module filtering, byte-level privacy gate and the real-data client DB export."""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import zlib
from pathlib import Path

import pytest

from akmujica.config import DEFAULT_DB_PATH, PROJECT_ROOT, load_video_sources
from akmujica.db import apply_schema_upgrades, connect_db, init_db, table_columns
from pipelines.export_client_db import (
    STRIPPED_TABLES,
    export_client_db,
    extract_enemy_combat_meta,
    extract_operator_combat_meta,
    extract_summon_combat_meta,
    is_crisis_stage,
    module_flags,
    verify_client_db_privacy,
)
from pipelines.l1_gamedata.ingestor import ingest_l1_directory, parse_crisis_v2_table, parse_range_table
from pipelines.l1_gamedata.levels import (
    compact_map_data,
    compact_routes,
    compact_waves,
    extract_move_multiplier,
    ingest_level_files,
)

GAMEDATA_DIR = PROJECT_ROOT / "data" / "upstream" / "gamedata_cn" / "CN" / "gamedata"
UIDS = sorted(load_video_sources().whitelisted_uids())


# ============================================================================
# fixtures
# ============================================================================

RANGE_TABLE = {
    "0-1": {"id": "0-1", "direction": 1, "grids": [{"row": 0, "col": 0}]},
    "1-1": {"id": "1-1", "direction": 1, "grids": [{"row": 0, "col": 0}, {"row": 0, "col": 1}]},
    "3-1": {"id": "3-1", "direction": 1, "grids": [{"row": r, "col": c} for r in (-1, 0, 1) for c in (0, 1, 2)]},
}

CRISIS_V2_TABLE = {
    "seasonInfoDataMap": {
        "crisis_v2_season_5_1": {"seasonId": "crisis_v2_season_5_1", "name": "测试作战", "crisisV2SeasonCode": "#5"},
    },
    "battleCommentRuneData": {
        "Obt/Crisis/V2/level_crisis_v2_05-01": [
            {"key": "env_gbuff_new_with_verify", "selector": {"professionMask": 1023}, "blackboard": [{"key": "atk", "value": 0.1}]}
        ]
    },
    "recalRuneData": {
        "seasons": {
            "recalRune_season_1": {
                "seasonId": "recalRune_season_1",
                "seasonCode": "1",
                "stages": {
                    "level_recalrune_01-01": {
                        "stageId": "level_recalrune_01-01",
                        "levelId": "Obt/Recalrune/level_recalrune_01-01",
                        "runes": {
                            "base": {
                                "runeId": "base", "score": 0, "essential": True, "exclusiveGroupId": None, "runeIcon": "x",
                                "packedRune": {
                                    "id": "base", "points": 0.0, "mutexGroupKey": "base", "description": "敌人生命值+100%",
                                    "runes": [
                                        {"key": "enemy_attribute_mul", "selector": {"professionMask": "NONE"}, "blackboard": [{"key": "max_hp", "value": 2.0}]},
                                        {"key": "global_lifepoint", "selector": {}, "blackboard": [{"key": "value", "value": 1.0}]},
                                    ],
                                },
                            },
                            "rune_hp_3": {
                                "runeId": "rune_hp_3", "score": 3, "exclusiveGroupId": "hp",
                                "packedRune": {
                                    "id": "rune_hp_3", "points": 3.0, "mutexGroupKey": "hp",
                                    "runes": [{"key": "enemy_attribute_mul", "selector": {}, "blackboard": [{"key": "max_hp", "value": 1.2}]}],
                                },
                            },
                        },
                    }
                },
            }
        }
    },
}


def _write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def _level(move_multiplier=None) -> dict:
    options = {"characterLimit": 8, "maxLifePoint": 3, "initialCost": 10}
    if move_multiplier is not None:
        options["moveMultiplier"] = move_multiplier
    return {
        "options": options,
        "mapData": {
            "map": [[0, 1, 1], [2, 2, 0]],
            "tiles": [
                {"tileKey": "tile_forbidden", "heightType": "HIGHLAND", "buildableType": "NONE", "passableMask": "FLY_ONLY", "playerSideMask": "ALL", "blackboard": None, "effects": None},
                {"tileKey": "tile_road", "heightType": "LOWLAND", "buildableType": "MELEE", "passableMask": "ALL", "playerSideMask": "ALL", "blackboard": None, "effects": None},
                {"tileKey": "tile_wall", "heightType": "HIGHLAND", "buildableType": "RANGED", "passableMask": "FLY_ONLY", "playerSideMask": "ALL", "blackboard": None, "effects": None},
            ],
        },
        "routes": [
            {
                "motionMode": "WALK", "startPosition": {"row": 0, "col": 0}, "endPosition": {"row": 0, "col": 2},
                "spawnRandomRange": {"x": 0.0, "y": 0.0}, "spawnOffset": {"x": 0.0, "y": 0.0}, "allowDiagonalMove": True,
                "checkpoints": [
                    {"type": "MOVE", "time": 0.0, "position": {"row": 0, "col": 1}, "reachOffset": {"x": 0.0, "y": 0.0}, "randomizeReachOffset": False, "reachDistance": 0.0},
                    {"type": "WAIT_CURRENT_FRAGMENT_TIME", "time": 12.0, "position": {"row": 0, "col": 1}, "reachOffset": {"x": 0.0, "y": 0.0}},
                    {"type": "DISAPPEAR", "time": 0.0, "position": {"row": 0, "col": 1}},
                    {"type": "APPEAR_AT_POS", "time": 0.0, "position": {"row": 0, "col": 2}},
                ],
            },
            None,
        ],
        "enemyDbRefs": [{"useDb": True, "id": "enemy_test_a", "level": 0, "overwrittenData": None}],
        "waves": [
            {
                "preDelay": 0.0, "postDelay": 0.0, "maxTimeWaitingForNextWave": -1.0,
                "fragments": [
                    {"preDelay": 1.0, "actions": [
                        {"actionType": "SPAWN", "key": "enemy_test_a", "count": 3, "preDelay": 5.0, "interval": 2.0, "routeIndex": 0,
                         "hiddenGroup": None, "blockFragment": False, "managedByScheduler": True},
                    ]},
                ],
            }
        ],
        "branches": {"boss_summon": {"phases": [{"preDelay": 0.0, "fragments": [{"preDelay": 0.0, "actions": [
            {"actionType": "SPAWN", "key": "enemy_test_a", "count": 1, "preDelay": 0.0, "interval": 0.0, "routeIndex": 0}]}]}]}},
        "runes": [{"key": "enemy_attribute_mul", "blackboard": [{"key": "max_hp", "value": 1.0}]}],
    }


@pytest.fixture()
def mini_gamedata(tmp_path: Path) -> Path:
    root = tmp_path / "gd"
    excel = root / "gamedata" / "excel"
    _write_json(excel / "range_table.json", RANGE_TABLE)
    _write_json(excel / "stage_table.json", {"stages": {
        "main_test": {"code": "T-1", "name": "测试关", "zoneId": "z", "stageType": "MAIN", "apCost": 6, "levelId": "Obt/Main/level_main_test"},
    }})
    return root


def _db(tmp_path: Path, name: str = "akm.db") -> sqlite3.Connection:
    path = tmp_path / name
    init_db(path)
    return connect_db(path)


# ============================================================================
# schema upgrade (backwards compatible)
# ============================================================================

LEGACY_SUMMONS = """
CREATE TABLE summons (
    summon_id TEXT PRIMARY KEY, owner_char_id TEXT, name_zh TEXT NOT NULL,
    profession TEXT NOT NULL DEFAULT 'TOKEN', sub_profession_id TEXT NOT NULL DEFAULT '',
    phases_json TEXT NOT NULL DEFAULT '[]', skills_json TEXT NOT NULL DEFAULT '[]',
    talents_json TEXT NOT NULL DEFAULT '[]', raw_json TEXT NOT NULL, content_hash TEXT NOT NULL
);
CREATE TABLE stages (
    stage_id TEXT PRIMARY KEY, code TEXT NOT NULL DEFAULT '', name_zh TEXT NOT NULL DEFAULT '',
    zone_id TEXT, stage_type TEXT, danger_level TEXT, ap_cost INTEGER DEFAULT 0, level_id TEXT,
    runes_json TEXT NOT NULL DEFAULT '[]', waves_summary_json TEXT NOT NULL DEFAULT '{}',
    raw_json TEXT NOT NULL, content_hash TEXT NOT NULL
);
INSERT INTO summons (summon_id, name_zh, raw_json, content_hash) VALUES ('token_x', '旧召唤物', '{}', 'h');
INSERT INTO stages (stage_id, code, raw_json, content_hash) VALUES ('main_00-01', '0-1', '{}', 'h');
"""


def test_init_db_upgrades_legacy_database_without_data_loss(tmp_path):
    path = tmp_path / "legacy.db"
    conn = sqlite3.connect(str(path))
    conn.executescript(LEGACY_SUMMONS)
    conn.commit()
    conn.close()
    init_db(path)
    conn = connect_db(path)
    try:
        assert {"position"} <= set(table_columns(conn, "summons"))
        assert {"move_multiplier", "map_data_json", "routes_json", "waves_json"} <= set(table_columns(conn, "stages"))
        for t in ("ranges", "crisis_v2_seasons", "crisis_v2_runes"):
            assert table_columns(conn, t), t
        assert tuple(conn.execute("SELECT name_zh, position FROM summons").fetchone()) == ("旧召唤物", None)
        assert tuple(conn.execute("SELECT code, move_multiplier, map_data_json FROM stages").fetchone()) == ("0-1", 0.5, None)
        assert apply_schema_upgrades(conn) == []  # idempotent
    finally:
        conn.close()
    init_db(path)  # re-running the full migration is a no-op


# ============================================================================
# ranges / crisis v2 ingest
# ============================================================================


def test_parse_range_table():
    rows = {r["range_id"]: r for r in parse_range_table(RANGE_TABLE)}
    assert set(rows) == {"0-1", "1-1", "3-1"}
    assert rows["3-1"]["direction"] == 1 and len(rows["3-1"]["grids_json"]) == 9
    assert parse_range_table(None) == []


def test_ranges_ingest_idempotent_and_crisis_optional(tmp_path, mini_gamedata):
    conn = _db(tmp_path)
    try:
        s1 = ingest_l1_directory(conn, mini_gamedata, "snap-1", ingest_levels=False)
        conn.commit()
        assert s1["entities"]["ranges"]["added"] == 3
        assert s1["files"]["crisis_v2_table.json"] == "missing_optional"
        assert any("crisis_v2_table.json" in w for w in s1["warnings"])
        grids = json.loads(conn.execute("SELECT grids_json FROM ranges WHERE range_id = '1-1'").fetchone()[0])
        assert grids == [{"row": 0, "col": 0}, {"row": 0, "col": 1}]
        s2 = ingest_l1_directory(conn, mini_gamedata, "snap-2", ingest_levels=False)
        assert s2["entities"]["ranges"] == {"added": 0, "modified": 0, "unchanged": 3, "removed": 0}
        assert conn.execute("SELECT COUNT(*) FROM crisis_v2_runes").fetchone()[0] == 0
    finally:
        conn.close()


def test_parse_crisis_v2_table_shapes():
    parsed = parse_crisis_v2_table(CRISIS_V2_TABLE)
    seasons = {s["season_id"]: s for s in parsed["seasons"]}
    assert set(seasons) == {"crisis_v2_season_5_1", "recalRune_season_1"}
    assert seasons["crisis_v2_season_5_1"]["stage_id"] == "level_crisis_v2_05-01"
    assert seasons["crisis_v2_season_5_1"]["name_zh"] == "测试作战"
    runes = {r["rune_id"]: r for r in parsed["runes"]}
    base = runes["level_recalrune_01-01:base"]
    assert base["rune_key"] == "enemy_attribute_mul|global_lifepoint" and base["mutex_group_key"] == "base"
    hp = runes["level_recalrune_01-01:rune_hp_3"]
    assert hp["score"] == 3 and hp["mutex_group_key"] == "hp"
    assert hp["packed_rune_json"]["packedRune"]["runes"][0]["blackboard"][0]["value"] == 1.2
    assert "runeIcon" not in base["packed_rune_json"]
    assert runes["level_crisis_v2_05-01:comment_0"]["rune_key"] == "env_gbuff_new_with_verify"
    stage_ids = {s["stage_id"]: s for s in parsed["stages"]}
    assert stage_ids["level_crisis_v2_05-01"]["level_id"] == "Obt/Crisis/V2/level_crisis_v2_05-01"
    assert stage_ids["level_recalrune_01-01"]["stage_type"] == "CRISIS_V2"
    assert parse_crisis_v2_table({}) == {"seasons": [], "runes": [], "stages": []}
    assert parse_crisis_v2_table(None) == {"seasons": [], "runes": [], "stages": []}


def test_crisis_v2_ingest_survives_stage_table_resync(tmp_path, mini_gamedata):
    _write_json(mini_gamedata / "gamedata" / "excel" / "crisis_v2_table.json", CRISIS_V2_TABLE)
    conn = _db(tmp_path)
    try:
        s1 = ingest_l1_directory(conn, mini_gamedata, "snap-1", ingest_levels=False)
        conn.commit()
        assert s1["files"]["crisis_v2_table.json"] == "loaded"
        assert s1["entities"]["crisis_seasons"]["added"] == 2
        assert s1["entities"]["crisis_runes"]["added"] == 3
        assert s1["entities"]["crisis_stages"]["added"] == 2
        types = dict(conn.execute("SELECT stage_id, stage_type FROM stages").fetchall())
        assert types["level_recalrune_01-01"] == "CRISIS_V2" and types["main_test"] == "MAIN"
        s2 = ingest_l1_directory(conn, mini_gamedata, "snap-2", ingest_levels=False)
        assert s2["entities"]["stages"]["removed"] == 0 and s2["entities"]["crisis_stages"]["unchanged"] == 2
        assert conn.execute("SELECT COUNT(*) FROM stages WHERE stage_type = 'CRISIS_V2'").fetchone()[0] == 2
        assert is_crisis_stage("level_recalrune_01-01") and is_crisis_stage("x", "CRISIS_V2") and not is_crisis_stage("main_01-07", "MAIN")
    finally:
        conn.close()


# ============================================================================
# level extraction: moveMultiplier / map / routes / waves
# ============================================================================


def test_move_multiplier_default_and_custom():
    assert extract_move_multiplier(_level()) == 0.5
    assert extract_move_multiplier(_level(0.75)) == 0.75
    assert extract_move_multiplier({}) == 0.5
    assert extract_move_multiplier(None) == 0.5
    assert extract_move_multiplier({"options": {"moveMultiplier": 0}}) == 0.5
    assert extract_move_multiplier({"options": {"moveMultiplier": "fast"}}) == 0.5


def test_compact_map_routes_waves():
    lv = _level()
    md = compact_map_data(lv)
    assert md["width"] == 3 and md["height"] == 2 and len(md["palette"]) == 3
    assert md["palette"][md["grid"][0][1]]["tileKey"] == "tile_road"
    assert "blackboard" not in md["palette"][0]
    routes = compact_routes(lv)
    r0 = routes["routes"][0]
    assert [c["type"] for c in r0["checkpoints"]] == ["MOVE", "WAIT_CURRENT_FRAGMENT_TIME", "DISAPPEAR", "APPEAR_AT_POS"]
    assert r0["checkpoints"][1]["time"] == 12.0
    assert r0["specialCheckpoints"] == ["APPEAR_AT_POS", "DISAPPEAR", "WAIT_CURRENT_FRAGMENT_TIME"]
    assert "spawnOffset" not in r0 and routes["routes"][1] is None
    waves = compact_waves(lv)
    act = waves["waves"][0]["fragments"][0]["actions"][0]
    assert act == {"actionType": "SPAWN", "key": "enemy_test_a", "count": 3, "preDelay": 5.0, "interval": 2.0, "routeIndex": 0}
    assert waves["branches"]["boss_summon"][0]["fragments"][0]["actions"][0]["count"] == 1


@pytest.mark.parametrize("mm,expected", [(None, 0.5), (1.0, 1.0)])
def test_ingest_level_files_populates_stage_combat_columns(tmp_path, mini_gamedata, mm, expected):
    conn = _db(tmp_path)
    try:
        ingest_l1_directory(conn, mini_gamedata, "snap-1", ingest_levels=False)
        levels = tmp_path / "levels"
        _write_json(levels / "obt" / "main" / "level_main_test.json", _level(mm))
        summary = ingest_level_files(conn, levels, "snap-1")
        assert summary["stages_updated"] == 1
        row = conn.execute(
            "SELECT move_multiplier, map_data_json, routes_json, waves_json, waves_summary_json FROM stages WHERE stage_id = 'main_test'"
        ).fetchone()
        assert row[0] == expected
        assert json.loads(row[1])["height"] == 2
        assert json.loads(row[2])["routes"][0]["checkpoints"][2]["type"] == "DISAPPEAR"
        assert json.loads(row[3])["waves"][0]["fragments"][0]["actions"][0]["count"] == 3
        assert json.loads(row[4])["options"]["moveMultiplier"] == expected
    finally:
        conn.close()


# ============================================================================
# combat_meta extraction & module filtering
# ============================================================================


def test_operator_combat_meta_extraction():
    raw = {
        "nationId": "yan", "groupId": "sui", "teamId": None, "subPower": None,
        "mainPower": {"nationId": "yan", "groupId": "sui", "teamId": None},
        "trait": {"candidates": [{"blackboard": [{"key": "atk", "value": 2.0}, {"key": "max_stack_cnt", "value": 40.0}]}]},
        "favorKeyFrames": [{"level": 0, "data": {"atk": 0, "def": 0}}, {"level": 50, "data": {"atk": 50, "def": 60, "maxHp": 0}}],
        "skills": [
            {"skillId": "sk_1", "overrideTokenKey": None, "unlockCond": {"phase": "PHASE_0", "level": 1},
             "levelUpCostCond": [{"unlockCond": {"phase": "PHASE_2", "level": 1}, "lvlUpTime": 28800, "levelUpCost": [{"id": "3303"}]}]},
            {"skillId": "sk_2", "overrideTokenKey": "token_bait", "unlockCond": {"phase": "PHASE_1", "level": 1}},
        ],
        "phases": [{"rangeId": "1-1"}],
    }
    meta = extract_operator_combat_meta(raw)
    assert meta["nationId"] == "yan" and meta["groupId"] == "sui" and "teamId" in meta and "subPower" in meta
    assert meta["favorKeyFrames"][-1] == {"level": 50, "data": {"atk": 50, "def": 60}}
    assert meta["trait"]["candidates"][0]["blackboard"][1]["key"] == "max_stack_cnt"
    assert [s["overrideTokenKey"] for s in meta["skills_meta"]] == [None, "token_bait"]
    assert meta["skills_meta"][0]["levelUpCostCond"] == [{"unlockCond": {"phase": "PHASE_2", "level": 1}, "lvlUpTime": 28800}]
    assert extract_operator_combat_meta(None)["favorKeyFrames"] == []


def test_summon_and_enemy_combat_meta_extraction():
    tok = {"position": "MELEE", "favorKeyFrames": None, "phases": [{"rangeId": "0-1", "maxLevel": 1, "attributesKeyFrames": [{"level": 1, "data": {"atk": 100}}]}],
           "talents": [{"candidates": [{"name": "t", "blackboard": [{"key": "x", "value": 1}]}]}], "skills": [{"skillId": "sktok_1"}]}
    sm = extract_summon_combat_meta(tok)
    assert sm["position"] == "MELEE" and sm["phases"][0]["rangeId"] == "0-1"
    assert sm["talents"][0]["candidates"][0]["blackboard"] == [{"key": "x", "value": 1}] and sm["skills"][0]["skillId"] == "sktok_1"
    raw_enemy = {
        "handbook": {"damageType": ["MAGIC"], "linkEnemies": ["enemy_boss_p2"], "isInvalidKilled": True, "abilityList": [{"text": "a"}]},
        "database": [{"level": 0, "enemyData": {"applyWay": {"m_defined": True, "m_value": "RANGED"}, "motion": {"m_defined": True, "m_value": "WALK"}}}],
    }
    em = extract_enemy_combat_meta(raw_enemy, None)
    assert em["damageType"] == ["MAGIC"] and em["linkEnemies"] == ["enemy_boss_p2"] and em["isInvalidKilled"] is True
    assert em["applyWay"] == "RANGED" and em["motion"] == "WALK" and em["abilityList"] == [{"text": "a"}]
    em2 = extract_enemy_combat_meta({"handbook": None}, [{"applyWay": "MELEE", "motion": "FLY"}])
    assert em2["damageType"] == [] and em2["linkEnemies"] == [] and em2["motion"] == "FLY"


@pytest.mark.parametrize(
    "type_name,valid,branch",
    [
        ("ORIGINAL", 0, "ORIGINAL"),
        ("ISW-A", 0, "\u03b1"),
        ("RA-A", 0, "\u03b1"),
        ("SO-A", 0, "\u03b1"),
        ("SO-B", 0, "\u03b2"),
        ("MAR-X", 1, "X"),
        ("CCR-Y", 1, "Y"),
        ("SPC-D", 1, "\u0394"),
        ("RAN-X", 1, "X"),  # RA- prefix must not swallow RAN-
        ("SOL-Y", 1, "Y"),  # SO- prefix must not swallow SOL-
    ],
)
def test_module_flags(type_name, valid, branch):
    assert module_flags(type_name) == (valid, branch)


# ============================================================================
# privacy byte gate
# ============================================================================


def _text_db(path: Path, text: str) -> Path:
    conn = sqlite3.connect(str(path))
    conn.execute("CREATE TABLE t (v TEXT)")
    conn.execute("INSERT INTO t VALUES (?)", (text,))
    conn.commit()
    conn.close()
    return path


def test_privacy_gate_passes_clean_file(tmp_path):
    db = _text_db(tmp_path / "clean.db", "PRTS https://prts.wiki/w/凯尔希 hash a1b2c3 1234567890123")
    result = verify_client_db_privacy(db)
    assert result["status"] == "PASS" and result["hits"] == 0 and result["uids_checked"] == len(UIDS) == 15
    assert db.exists()


@pytest.mark.parametrize(
    "leak",
    [
        f"视频来源 uid={UIDS[0]}",
        "see https://www.bilibili.com/video/xyz",
        "short link b23.tv/abcd",
        "space.bilibili mirror",
        "BV1xx411c7mD",
    ],
)
def test_privacy_gate_catches_injected_leak_and_deletes(tmp_path, leak):
    db = _text_db(tmp_path / "leak.db", f"prefix {leak} suffix")
    with pytest.raises(RuntimeError, match="privacy gate FAILED"):
        verify_client_db_privacy(db)
    assert not db.exists()


# ============================================================================
# synthetic end-to-end export (sanitization + gate inside the pipeline)
# ============================================================================


def _seed_source(path: Path, leak_uid: bool = False) -> None:
    init_db(path)
    conn = connect_db(path)
    raw_op = {"nationId": "rhodes", "groupId": None, "teamId": None, "subPower": None,
              "favorKeyFrames": [{"level": 50, "data": {"atk": 30}}], "skills": [], "phases": [{"rangeId": "1-1", "maxLevel": 50, "attributesKeyFrames": []}]}
    conn.execute(
        "INSERT INTO operators (char_id, name_zh, profession, sub_profession_id, rarity, position, raw_json, content_hash, updated_snapshot_id) "
        "VALUES ('char_t', '测试干员', 'WARRIOR', 'sword', 6, 'MELEE', ?, 'h', 's')", (json.dumps(raw_op),),
    )
    for eid, tn in (("uniequip_001_t", "ORIGINAL"), ("uniequip_002_t", "SWO-X"), ("uniequip_003_t", "ISW-A")):
        conn.execute("INSERT INTO operator_modules (equip_id, char_id, type_name, name_zh, content_hash) VALUES (?, 'char_t', ?, ?, 'h')", (eid, tn, eid))
    conn.execute(
        "INSERT INTO enemies (enemy_id, name_zh, raw_json, content_hash) VALUES ('enemy_t', '测试敌人', ?, 'h')",
        (json.dumps({"handbook": {"damageType": ["PHYSIC"], "linkEnemies": []}, "database": []}),),
    )
    summary = f"视频实测（uid {UIDS[1]}）" if leak_uid else "视频实测见 https://www.bilibili.com/video/BV1xx411c7mD 第 3 分钟"
    conn.execute(
        """INSERT INTO entity_mechanics (mech_id, entity_type, entity_id, mechanic_kind, summary_zh, raw_excerpt, source_layer,
           source_uid, source_url, source_timestamp_sec, source_revid, verification_status, updated_at)
           VALUES ('m1', 'operator', 'char_t', 'edge_interaction', ?, 'b23.tv/xyz', 'L4_video', ?, 'https://space.bilibili.com/1', 30, 'BV1xx411c7mD', 'verified', 't')""",
        (summary, UIDS[0]),
    )
    conn.execute(
        """INSERT INTO manual_overrides (override_id, target_table, target_key, override_mode, patch_payload_json, reason, author, updated_at)
           VALUES ('o1', 'operators', 'char_t', 'merge', '{"note": "https://b23.tv/abc"}', '人工裁决', 'maintainer_secret', 't')"""
    )
    conn.commit()
    conn.close()


def test_synthetic_export_sanitizes_and_strips(tmp_path, mini_gamedata):
    src = tmp_path / "src.db"
    _seed_source(src)
    out = tmp_path / "out" / "client.db"
    summary = export_client_db(src, out, gamedata=mini_gamedata / "gamedata")
    assert summary["privacy_gate"]["status"] == "PASS" and out.exists()
    assert summary["counts"]["ranges"] == 3  # loaded straight from gamedata range_table.json
    conn = sqlite3.connect(str(out))
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
        assert not (set(STRIPPED_TABLES) & tables)
        for t in ("operators", "summons", "enemies", "stages"):
            assert "raw_json" not in [r[1] for r in conn.execute(f"PRAGMA table_info({t})")]
        m = conn.execute("SELECT summary_zh, raw_excerpt, source_uid, source_url, source_revid, source_timestamp_sec FROM entity_mechanics").fetchone()
        assert "bilibili" not in m[0] and "b23" not in m[1] and m[2:] == (None, None, None, None)
        assert conn.execute("SELECT author FROM manual_overrides").fetchone()[0] == ""
        assert "b23" not in conn.execute("SELECT patch_payload_json FROM manual_overrides").fetchone()[0]
        flags = dict((r[0], (r[1], r[2])) for r in conn.execute("SELECT type_name, is_contract_valid, module_branch FROM operator_modules"))
        assert flags == {"ORIGINAL": (0, "ORIGINAL"), "SWO-X": (1, "X"), "ISW-A": (0, "\u03b1")}
        meta = dict(conn.execute("SELECT key, value FROM client_meta").fetchall())
        assert {"data_version", "exported_at", "schema_version", "prts_license"} <= set(meta)
        assert json.loads(conn.execute("SELECT combat_meta_json FROM operators").fetchone()[0])["favorKeyFrames"][0]["data"] == {"atk": 30}
        assert conn.execute("SELECT COUNT(*) FROM operator_phases").fetchone()[0] == 1  # backfilled from raw phases
        assert conn.execute("SELECT COUNT(*) FROM fts_search_index WHERE fts_search_index MATCH 'bilibili'").fetchone()[0] == 0
        assert conn.execute("PRAGMA journal_mode").fetchone()[0] == "delete"
    finally:
        conn.close()
    assert not Path(str(out) + "-wal").exists()


def test_synthetic_export_with_unmaskable_uid_leak_is_blocked(tmp_path, mini_gamedata):
    src = tmp_path / "src.db"
    _seed_source(src, leak_uid=True)
    out = tmp_path / "client.db"
    with pytest.raises(RuntimeError, match="privacy gate FAILED"):
        export_client_db(src, out, gamedata=mini_gamedata / "gamedata")
    assert not out.exists() and not Path(str(out) + ".tmp").exists()


# ============================================================================
# real-data integration (data/akmujica.db)
# ============================================================================


@pytest.fixture(scope="module")
def real_export(tmp_path_factory):
    src = Path(DEFAULT_DB_PATH)
    if not src.exists():
        pytest.skip("live DB data/akmujica.db not built")
    out = tmp_path_factory.mktemp("client") / "akmujica_client.db"
    summary = export_client_db(src, out, gamedata=GAMEDATA_DIR if GAMEDATA_DIR.exists() else None)
    conn = sqlite3.connect(f"file:{out.as_posix()}?mode=ro", uri=True)
    yield out, summary, conn
    conn.close()


def _op_meta(conn, char_id: str) -> dict:
    row = conn.execute("SELECT combat_meta_json FROM operators WHERE char_id = ?", (char_id,)).fetchone()
    assert row is not None, char_id
    return json.loads(row[0])


def test_real_phatm2_override_token_key(real_export):
    _, _, conn = real_export
    meta = _op_meta(conn, "char_1042_phatm2")
    assert any(s.get("overrideTokenKey") for s in meta["skills_meta"])


def test_real_leizi2_base_trait_max_stack(real_export):
    _, _, conn = real_export
    trait = _op_meta(conn, "char_1043_leizi2")["trait"]
    keys = {bb["key"]: bb["value"] for c in trait["candidates"] for bb in c.get("blackboard") or []}
    assert keys.get("max_stack_cnt") == 40.0 and keys.get("atk") == 2.0


@pytest.mark.parametrize("char_id", ["char_2025_shu", "char_4056_titi"])
def test_real_faction_fields_and_favor(real_export, char_id):
    _, _, conn = real_export
    meta = _op_meta(conn, char_id)
    assert {"nationId", "groupId", "teamId", "subPower"} <= set(meta)
    assert meta["nationId"]
    assert any(f["data"] for f in meta["favorKeyFrames"])


def test_real_bpipe_favor(real_export):
    _, _, conn = real_export
    frames = _op_meta(conn, "char_222_bpipe")["favorKeyFrames"]
    assert frames and any(f["data"].get("atk", 0) > 0 for f in frames)


def test_real_operator_phases_complete(real_export):
    _, _, conn = real_export
    rows = conn.execute(
        "SELECT phase_index, range_id, max_level, attributes_keyframes_json FROM operator_phases "
        "WHERE char_id = 'char_2025_shu' ORDER BY phase_index"
    ).fetchall()
    assert [r[0] for r in rows] == [0, 1, 2]
    assert all(r[1] and r[2] > 1 and json.loads(r[3]) for r in rows)


def test_real_enemies_damage_type_and_links(real_export):
    _, _, conn = real_export
    metas = [json.loads(r[0]) for r in conn.execute("SELECT combat_meta_json FROM enemies")]
    assert len(metas) > 2000
    assert all("damageType" in m and "linkEnemies" in m for m in metas)
    kinds = {d for m in metas for d in m["damageType"]}
    assert {"PHYSIC", "MAGIC"} <= kinds


def test_real_summons_position(real_export):
    _, _, conn = real_export
    rows = conn.execute("SELECT position, combat_meta_json FROM summons").fetchall()
    assert rows and all(r[0] for r in rows)
    assert {"MELEE", "RANGED"} <= {r[0] for r in rows}
    assert all(json.loads(r[1])["position"] == r[0] for r in rows)


def test_real_ranges_and_modules(real_export):
    _, _, conn = real_export
    assert conn.execute("SELECT COUNT(*) FROM ranges").fetchone()[0] >= 70
    bad = conn.execute(
        "SELECT COUNT(*) FROM operator_modules WHERE is_contract_valid = 1 AND "
        "(type_name = 'ORIGINAL' OR type_name LIKE 'ISW-%' OR type_name LIKE 'RA-%' OR type_name LIKE 'SO-%')"
    ).fetchone()[0]
    assert bad == 0
    assert conn.execute("SELECT COUNT(*) FROM operator_modules WHERE type_name = 'ORIGINAL' AND is_contract_valid = 0").fetchone()[0] > 300
    assert conn.execute("SELECT COUNT(*) FROM operator_modules WHERE is_contract_valid = 1").fetchone()[0] > 400
    for tn, br in conn.execute("SELECT type_name, module_branch FROM operator_modules WHERE type_name LIKE '%-D'"):
        assert br == "\u0394", tn


def test_real_stage_cap_and_strip(real_export):
    _, summary, conn = real_export
    counts = summary["counts"]
    assert counts["stages_benchmark"] <= 20
    assert counts["stages"] == counts["stages_crisis"] + counts["stages_benchmark"]
    assert conn.execute("SELECT COUNT(*) FROM stages WHERE is_crisis = 1").fetchone()[0] == counts["stages_crisis"]
    tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert not (set(STRIPPED_TABLES) & tables)
    assert conn.execute("SELECT COUNT(*) FROM entity_mechanics WHERE source_uid IS NOT NULL").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM manual_overrides WHERE author != ''").fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM stages WHERE move_multiplier IS NULL").fetchone()[0] == 0


def test_real_size_budget_and_privacy(real_export):
    out, summary, _ = real_export
    raw = out.read_bytes()
    assert len(raw) < 35 * 1024 * 1024
    assert len(zlib.compress(raw, 9)) < 6 * 1024 * 1024
    assert summary["privacy_gate"]["status"] == "PASS" and summary["privacy_gate"]["hits"] == 0
    assert verify_client_db_privacy(out, delete_on_fail=False)["status"] == "PASS"


def test_real_node_sqlite_read_only(real_export):
    out, _, _ = real_export
    node = shutil.which("node")
    if node is None:
        pytest.skip("node not installed")
    script = (
        "const { DatabaseSync } = require('node:sqlite');"
        "const db = new DatabaseSync(process.argv[1], { readOnly: true });"
        "const n = db.prepare('SELECT COUNT(*) AS n FROM operators').get().n;"
        "const r = db.prepare('SELECT COUNT(*) AS n FROM ranges').get().n;"
        "const f = db.prepare(\"SELECT COUNT(*) AS n FROM fts_search_index WHERE fts_search_index MATCH 'enemy'\").get().n;"
        "let blocked = false; try { db.exec(\"INSERT INTO client_meta VALUES ('x','y')\"); } catch (e) { blocked = true; }"
        "console.log(JSON.stringify({ n, r, f, blocked })); db.close();"
    )
    proc = subprocess.run([node, "-e", script, str(out)], capture_output=True, text=True, timeout=60)
    if proc.returncode != 0 and "node:sqlite" in proc.stderr:
        pytest.skip(f"node lacks node:sqlite: {proc.stderr[:200]}")
    assert proc.returncode == 0, proc.stderr
    res = json.loads(proc.stdout.strip().splitlines()[-1])
    assert res["n"] > 400 and res["r"] >= 70 and res["blocked"] is True
