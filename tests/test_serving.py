"""Tests for the AKMujica serving layer: SDK, REST API, CLI and MCP server."""

from __future__ import annotations

import io
import json
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from akmujica.db import db_session, init_db, rebuild_fts_index
from akmujica.models import PublicMechanicView, SearchHit
from serving.api import create_app
from serving.cli import app as cli_app
from serving.mcp_server import AKMujicaMCPServer
from serving.sdk import (
    AKMujicaClient,
    DatabaseNotFoundError,
    PrivacyViolationError,
    assert_no_private_fields,
    build_fts5_query,
    compute_attack_interval_frames,
    sanitize_public,
    to_jsonable,
)

NOW = "2026-12-25T00:00:00Z"
SNAP = "cn-20261225T000000Z"
SECRET_UID = "98765432"
SECRET_BVID = "BV1xx411c7mD"
SECRET_URL = f"https://www.bilibili.com/video/{SECRET_BVID}?t=120"
FORBIDDEN_MARKERS = ("source_uid", SECRET_UID, SECRET_BVID, "bilibili.com")


def _dumps(obj: Any) -> str:
    return json.dumps(to_jsonable(obj), ensure_ascii=False, default=str)


def assert_clean(obj: Any) -> None:
    text = obj if isinstance(obj, str) else _dumps(obj)
    for marker in FORBIDDEN_MARKERS:
        assert marker not in text, f"privacy leak: {marker!r} found in output"


# ============================================================================
# Fixture DB
# ============================================================================


def _seed(conn) -> None:
    j = lambda v: json.dumps(v, ensure_ascii=False)  # noqa: E731
    conn.execute(
        "INSERT INTO sync_snapshots (snapshot_id, server, game_data_version, status, created_at) VALUES (?,?,?,?,?)",
        (SNAP, "CN", "26-12-20-10-00-00", "published", NOW),
    )
    operators = [
        ("char_172_svrash", "银灰", "SilverAsh", "SilverAsh", "WARRIOR", "lord", 5, "MELEE", ["输出", "支援"]),
        ("char_1035_wisdel", "维什戴尔", "Wis'adel", "Wis'adel", "SNIPER", "bombarder", 5, "RANGED", ["输出", "群攻"]),
    ]
    for cid, zh, en, app_, prof, sub, rar, pos, tags in operators:
        conn.execute(
            """INSERT INTO operators (char_id, name_zh, name_en, appellation, profession, sub_profession_id, rarity,
               position, tag_list_json, potential_ranks_json, raw_json, content_hash, updated_snapshot_id)
               VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
            (cid, zh, en, app_, prof, sub, rar, pos, j(tags), "[]", "{}", f"h_{cid}", SNAP),
        )
    conn.execute(
        """INSERT INTO operator_phases (char_id, phase_index, range_id, max_level, attributes_keyframes_json)
           VALUES (?,?,?,?,?)""",
        ("char_172_svrash", 0, "1-1", 50, j([{"level": 1, "data": {"maxHp": 1500, "atk": 380}}])),
    )
    conn.execute(
        """INSERT INTO operator_phases (char_id, phase_index, range_id, max_level, attributes_keyframes_json)
           VALUES (?,?,?,?,?)""",
        ("char_172_svrash", 2, "1-1", 90, j([{"level": 90, "data": {"maxHp": 2600, "atk": 713}}])),
    )
    conn.execute(
        """INSERT INTO operator_talents (char_id, talent_index, name_zh, candidates_json, content_hash)
           VALUES (?,?,?,?,?)""",
        ("char_172_svrash", 0, "领袖", j([{"blackboard": [{"key": "atk", "value": 0.2}]}]), "ht0"),
    )
    conn.execute(
        """INSERT INTO operator_skills (skill_id, char_id, skill_index, name_zh, sp_type, skill_type, range_id,
           levels_json, hidden_blackboard_keys_json, content_hash) VALUES (?,?,?,?,?,?,?,?,?,?)""",
        ("skchr_svrash_3", "char_172_svrash", 2, "真银斩", "INCREASE_WITH_TIME", "MANUAL", "y-1",
         j([{"level": 10, "blackboard": [{"key": "atk", "value": 2.0}]}]), j(["attack@max_target"]), "hs3"),
    )
    conn.execute(
        """INSERT INTO operator_modules (equip_id, char_id, type_name, name_zh, content_hash) VALUES (?,?,?,?,?)""",
        ("uniequip_002_svrash", "char_172_svrash", "LRD-X", "银灰的模组", "hm"),
    )
    aliases = [
        ("operator", "char_172_svrash", "叔叔", "slang"),
        ("operator", "char_172_svrash", "银老板", "slang"),
        ("operator", "char_172_svrash", "シルバーアッシュ", "official_jp"),
        ("operator", "char_1035_wisdel", "EW", "slang"),
        ("stage", "hard_12-04", "十二章磨难四", "slang"),
        ("item", "30012", "石头", "slang"),
    ]
    conn.executemany(
        "INSERT INTO entity_aliases (entity_type, entity_id, alias, alias_type) VALUES (?,?,?,?)", aliases
    )
    mech = """INSERT INTO entity_mechanics (mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind,
              tags_json, structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid, source_url,
              source_timestamp_sec, source_revid, discovered_version, confidence, verification_status,
              patch_status, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"""
    conn.execute(
        mech,
        ("mech_l1_svrash", "operator", "char_172_svrash", "skchr_svrash_3", "CALC_DIRECT_MUL", "blackboard_hidden",
         j(["隐藏参数"]), j({"key": "attack@max_target", "value": 6}), "真银斩最多同时攻击 6 个目标",
         "blackboard attack@max_target=6", "L1_blackboard", None, None, None, None, "v1", 1.0, "auto_parsed",
         "active", NOW),
    )
    conn.execute(
        mech,
        ("mech_l3_svrash", "operator", "char_172_svrash", "general", "CALC_FINAL_MUL", "formal_mechanic",
         j(["乘区"]), None, "银灰天赋攻击力加成属于直接加算", "PRTS 词条摘录", "L3_prts", None,
         "https://prts.wiki/w/银灰", None, "12345", "v1", 0.9, "verified", "active", NOW),
    )
    conn.execute(
        mech,
        ("mech_l4_wisdel", "operator", "char_1035_wisdel", "general", "CALC_FINAL_MUL", "edge_interaction",
         j(["视频情报", "逃课"]), j({"window_frames": 3}),
         f"维什戴尔召唤物爆炸可越过高台判定 见{SECRET_BVID}", f"视频 {SECRET_URL} 字幕摘录：爆炸判定窗口 3 帧",
         "L4_video", SECRET_UID, SECRET_URL, 120, SECRET_BVID, "v1", 0.6, "ai_extracted", "active", NOW),
    )
    conn.execute(
        mech,
        ("mech_old_fixed", "operator", "char_172_svrash", "general", None, "exploit_bug", "[]", None,
         "已修复的旧 BUG", "old", "L4_video", SECRET_UID, SECRET_URL, 10, None, "v0", 0.5, "verified",
         "patched_fixed", NOW),
    )
    conn.execute(
        """INSERT INTO frame_data (frame_id, entity_type, entity_id, action_name, base_attack_time, attack_frame,
           backswing_frames, total_frames, source_layer, source_ref, verified_version) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
        ("frm_svrash_atk", "operator", "char_172_svrash", "Attack", 1.3, 12, 8, 39, "L2_prefab", "prefab://svrash", "v1"),
    )
    conn.execute(
        """INSERT INTO frame_data (frame_id, entity_type, entity_id, action_name, base_attack_time, attack_frame,
           source_layer, source_ref) VALUES (?,?,?,?,?,?,?,?)""",
        ("frm_wisdel_atk", "operator", "char_1035_wisdel", "Attack", 1.15, 10, "L4_video", f"{SECRET_BVID}@t=120"),
    )
    levels = [
        {
            "level": 0,
            "enemyData": {
                "attributes": {
                    "maxHp": {"m_defined": True, "m_value": 30000},
                    "atk": {"m_defined": True, "m_value": 1200},
                    "def": {"m_defined": True, "m_value": 800},
                    "magicResistance": {"m_defined": True, "m_value": 50.0},
                    "massLevel": {"m_defined": True, "m_value": 5},
                },
                "talentBlackboard": [{"key": "atk_scale", "value": 1.5}, {"key": "range", "value": 2.0}],
            },
        },
        {
            "level": 1,
            "enemyData": {
                "attributes": {
                    "maxHp": {"m_defined": True, "m_value": 45000},
                    "atk": {"m_defined": False, "m_value": 0},
                },
            },
        },
    ]
    conn.execute(
        """INSERT INTO enemies (enemy_id, name_zh, enemy_level, race_json, mass_level, taunt_level, immunities_json,
           levels_stats_json, raw_json, content_hash) VALUES (?,?,?,?,?,?,?,?,?,?)""",
        ("enemy_1536_ncrmcr", "凋零骑士", "BOSS", j(["坍缩体"]), 5, 0,
         j({"stunImmune": False, "silenceImmune": True, "sleepImmune": False}), j(levels), "{}", "he1"),
    )
    conn.execute(
        """INSERT INTO enemies (enemy_id, name_zh, enemy_level, mass_level, immunities_json, levels_stats_json,
           raw_json, content_hash) VALUES (?,?,?,?,?,?,?,?)""",
        ("enemy_1007_slime", "源石虫", "NORMAL", 0, "{}", j([{"level": 0, "maxHp": 550, "atk": 130}]), "{}", "he2"),
    )
    for sid, code, name, ap in (("hard_12-04", "H12-4", "磨难险地", 21), ("main_01-07", "1-7", "暴君", 6)):
        conn.execute(
            "INSERT INTO stages (stage_id, code, name_zh, stage_type, ap_cost, raw_json, content_hash) VALUES (?,?,?,?,?,?,?)",
            (sid, code, name, "MAIN", ap, "{}", f"hs_{sid}"),
        )
    conn.execute(
        """INSERT INTO stage_enemy_overrides (stage_id, enemy_id, level_index, overwritten_attrs_json,
           overwritten_immunities_json, overwritten_blackboard_json, effective_hash) VALUES (?,?,?,?,?,?,?)""",
        ("hard_12-04", "enemy_1536_ncrmcr", 1,
         j({"def": {"m_defined": True, "m_value": 1500}, "magicResistance": {"m_defined": False, "m_value": 0}}),
         j({"stunImmune": True}), j([{"key": "atk_scale", "value": 2.5}]), "eff1"),
    )
    conn.execute(
        """INSERT INTO stage_enemy_overrides (stage_id, enemy_id, level_index, effective_hash) VALUES (?,?,?,?)""",
        ("hard_12-04", "enemy_1007_slime", 0, "eff2"),
    )
    conn.execute(
        "INSERT INTO items (item_id, name_zh, rarity, raw_json, content_hash) VALUES (?,?,?,?,?)",
        ("30012", "固源岩", 1, "{}", "hi1"),
    )
    conn.executemany(
        """INSERT INTO drop_rates (server, stage_id, item_id, quantity, times, sanity_cost, updated_at)
           VALUES (?,?,?,?,?,?,?)""",
        [
            ("CN", "main_01-07", "30012", 1000, 1000, None, NOW),
            ("CN", "hard_12-04", "30012", 50, 100, None, NOW),
            ("US", "main_01-07", "30012", 900, 1000, 6, NOW),
        ],
    )
    conn.execute(
        """INSERT INTO conflict_queue (entity_type, entity_id, conflict_type, left_source, right_source,
           diff_detail_json, created_at) VALUES (?,?,?,?,?,?,?)""",
        ("operator", "char_172_svrash", "value_mismatch", "L1", "L3_prts", "{}", NOW),
    )
    conn.execute(
        """INSERT INTO entity_diff_log (snapshot_id, entity_type, entity_id, change_type, field_diffs_json,
           is_undocumented_change, created_at) VALUES (?,?,?,?,?,?,?)""",
        (SNAP, "operator", "char_172_svrash", "modified", "{}", 1, NOW),
    )
    conn.execute(
        """INSERT INTO schema_drift_log (snapshot_id, table_name, drift_kind, field_path, created_at)
           VALUES (?,?,?,?,?)""",
        (SNAP, "operators", "new_key", "$.newField", NOW),
    )
    rebuild_fts_index(conn)


@pytest.fixture()
def db_path(tmp_path: Path) -> Path:
    path = tmp_path / "akmujica_test.db"
    init_db(path, seed_glossary=True)
    with db_session(path) as conn:
        _seed(conn)
    return path


@pytest.fixture()
def client(db_path: Path) -> AKMujicaClient:
    return AKMujicaClient(db_path)


# ============================================================================
# Pure helpers
# ============================================================================


@pytest.mark.parametrize(
    ("bat", "aspd", "expected"),
    [
        (1.3, 100, 39),
        (1.3, 115, 34),  # 33.91 -> 34
        (1.15, 100, 34),  # 34.5 -> 34 (half to even, not 35)
        (1.05, 100, 32),  # 31.5 -> 32 (half to even)
        (1.3, 1000, 6),  # clamp 600 -> 6.5 -> 6
        (1.3, 5, 195),  # clamp 20 -> 195
        (1.0, 120, 25),
    ],
)
def test_attack_interval_frames(bat: float, aspd: float, expected: int) -> None:
    assert compute_attack_interval_frames(bat, aspd) == expected


def test_attack_interval_rejects_nan() -> None:
    with pytest.raises(ValueError):
        compute_attack_interval_frames(1.0, float("nan"))


@pytest.mark.parametrize("raw", ['AND OR NOT', '"', 'a"b', "NEAR(x y)", "col:val", "^start", "foo*", "(", ""])
def test_build_fts5_query_is_quoted(raw: str) -> None:
    expr = build_fts5_query(raw)
    if expr is None:
        return
    for part in expr.split(" "):
        assert part.startswith('"') and part.endswith('"*')


def test_sanitize_and_assert_helpers() -> None:
    dirty = {
        "source_uid": "1",
        "nested": [{"source_layer": "L4_video", "source_url": SECRET_URL, "public_source_url": "x", "text": "ok"}],
        "note": f"see {SECRET_URL} and {SECRET_BVID}",
    }
    with pytest.raises(PrivacyViolationError):
        assert_no_private_fields(dirty)
    clean = sanitize_public(dirty)
    assert_no_private_fields(clean)
    assert "source_uid" not in clean
    assert clean["nested"][0]["source_url"] is None
    assert_clean(clean)


# ============================================================================
# SDK
# ============================================================================


def test_missing_db_raises(tmp_path: Path) -> None:
    missing = tmp_path / "nope.db"
    c = AKMujicaClient(missing)
    with pytest.raises(DatabaseNotFoundError):
        c.get_stats()
    assert not missing.exists(), "read-only client must not create database files"


def test_client_is_read_only(client: AKMujicaClient) -> None:
    import sqlite3

    with client._connect() as conn:
        with pytest.raises(sqlite3.OperationalError):
            conn.execute("DELETE FROM operators")


@pytest.mark.parametrize(
    ("query", "char_id", "matched_by"),
    [
        ("char_172_svrash", "char_172_svrash", "id"),
        ("银灰", "char_172_svrash", "name"),
        ("silverash", "char_172_svrash", "name"),
        ("叔叔", "char_172_svrash", "alias"),
        ("ew", "char_1035_wisdel", "alias"),
        ("Wis'adel", "char_1035_wisdel", "name"),
    ],
)
def test_operator_profile_resolution(client: AKMujicaClient, query: str, char_id: str, matched_by: str) -> None:
    profile = client.get_operator_profile(query)
    assert profile is not None
    assert profile["char_id"] == char_id
    assert profile["resolved"]["matched_by"] == matched_by


def test_operator_profile_content(client: AKMujicaClient) -> None:
    p = client.get_operator_profile("叔叔", include_skill_levels=True)
    assert p is not None
    assert p["name_zh"] == "银灰" and p["rarity"] == 5
    assert p["tag_list"] == ["输出", "支援"]
    assert [ph["phase_index"] for ph in p["phases"]] == [0, 2]
    assert p["phases"][1]["attributes_keyframes"][0]["data"]["atk"] == 713
    assert p["talents"][0]["name_zh"] == "领袖"
    assert p["skills"][0]["skill_id"] == "skchr_svrash_3"
    assert p["skills"][0]["hidden_blackboard_keys"] == ["attack@max_target"]
    assert p["skills"][0]["levels"][0]["level"] == 10
    assert p["modules"][0]["type_name"] == "LRD-X"
    assert p["frame_data"][0]["base_attack_time"] == 1.3
    assert {a["alias"] for a in p["aliases"]} >= {"叔叔", "银老板"}
    mech_ids = {m["mech_id"] for m in p["active_mechanics"]}
    assert mech_ids == {"mech_l1_svrash", "mech_l3_svrash"}  # patched_fixed excluded
    assert_clean(p)


def test_operator_profile_l4_masked(client: AKMujicaClient) -> None:
    p = client.get_operator_profile("EW")
    assert p is not None
    l4 = [m for m in p["active_mechanics"] if m["source_layer"] == "L4_video"]
    assert len(l4) == 1
    assert l4[0]["public_source_url"] is None
    assert "[L4-private]" in l4[0]["summary_zh"]
    assert_clean(p)


def test_operator_not_found(client: AKMujicaClient) -> None:
    assert client.get_operator_profile("不存在的干员") is None
    assert client.get_operator_profile("") is None


def test_search_alias_first(client: AKMujicaClient) -> None:
    hits = client.search("叔叔")
    assert hits and isinstance(hits[0], SearchHit)
    assert hits[0].entity_type == "operator" and hits[0].entity_id == "char_172_svrash"
    assert hits[0].matched_alias == "叔叔"
    assert hits[0].title == "银灰"

    ew = client.search("ew")
    assert ew[0].entity_id == "char_1035_wisdel" and ew[0].matched_alias == "EW"


def test_search_cjk_substring_fallback(client: AKMujicaClient) -> None:
    hits = client.search("戴尔")
    assert any(h.entity_id == "char_1035_wisdel" for h in hits)
    hits = client.search("磨难")
    assert any(h.entity_type == "stage" and h.entity_id == "hard_12-04" for h in hits)
    hits = client.search("越过高台")  # only inside an L4 mechanic summary
    assert any(h.entity_id == "char_1035_wisdel" for h in hits)
    assert_clean(hits)


def test_search_glossary_and_codes(client: AKMujicaClient) -> None:
    hits = client.search("直接乘算")
    assert hits[0].entity_type == "glossary" and hits[0].entity_id == "CALC_DIRECT_MUL"
    hits = client.search("H12-4")
    assert hits[0].entity_type == "stage" and hits[0].entity_id == "hard_12-04"
    hits = client.search("SilverAsh")
    assert hits[0].entity_id == "char_172_svrash"


def test_search_entity_type_filter_and_limit(client: AKMujicaClient) -> None:
    hits = client.search("银灰", entity_type="glossary")
    assert all(h.entity_type == "glossary" for h in hits)
    hits = client.search("乘算", limit=1)
    assert len(hits) == 1


@pytest.mark.parametrize(
    "query",
    ['AND', 'OR NOT', '"', '""unbalanced', "NEAR(", "a:b", "^", "*", "(()", "'; DROP TABLE operators; --",
     "%", "_", "\\", "银灰 OR", "title:银灰", "-", "+", "{x}", "  "],
)
def test_search_never_raises(client: AKMujicaClient, query: str) -> None:
    hits = client.search(query)
    assert isinstance(hits, list)
    assert_clean(hits)


def test_search_like_wildcards_escaped(client: AKMujicaClient) -> None:
    assert client.search("%") == [] or all("%" in (h.snippet + h.title) for h in client.search("%"))


def test_stage_effective_enemies(client: AKMujicaClient) -> None:
    rows = client.get_stage_effective_enemies("h12-4")
    assert len(rows) == 2
    boss = next(r for r in rows if r["enemy_id"] == "enemy_1536_ncrmcr")
    assert boss["stage_code"] == "H12-4" and boss["level_index"] == 1
    # baseline level 1 inherits undefined atk from level 0
    assert boss["baseline"]["attributes"]["maxHp"] == 45000
    assert boss["baseline"]["attributes"]["atk"] == 1200
    assert boss["baseline"]["attributes"]["def"] == 800
    assert boss["baseline"]["blackboard"]["atk_scale"] == 1.5
    # overrides: only m_defined=True values apply
    assert boss["overrides"]["attributes"] == {"def": 1500}
    assert boss["effective"]["attributes"]["def"] == 1500
    assert boss["effective"]["attributes"]["magicResistance"] == 50.0
    assert boss["effective"]["immunities"]["stunImmune"] is True
    assert boss["effective"]["immunities"]["silenceImmune"] is True
    assert boss["baseline"]["immunities"]["stunImmune"] is False
    assert boss["effective"]["blackboard"] == {"atk_scale": 2.5, "range": 2.0}
    assert boss["effective"]["mass_level"] == 5
    assert boss["changed_attributes"] == ["def"]
    assert boss["has_overrides"] is True

    slime = next(r for r in rows if r["enemy_id"] == "enemy_1007_slime")
    assert slime["has_overrides"] is False
    assert slime["effective"]["attributes"] == {"maxHp": 550, "atk": 130}

    assert client.get_stage_effective_enemies("hard_12-04") == rows
    assert client.get_stage_effective_enemies("十二章磨难四") == rows
    assert client.get_stage_effective_enemies("H99-9") == []


def test_list_mechanics_public_view(client: AKMujicaClient) -> None:
    rows = client.list_mechanics()
    assert rows and all(isinstance(r, PublicMechanicView) for r in rows)
    assert {r.mech_id for r in rows} == {"mech_l1_svrash", "mech_l3_svrash", "mech_l4_wisdel"}
    l4 = client.list_mechanics(source_layer="L4_video")
    assert len(l4) == 1
    assert l4[0].public_source_url is None
    assert l4[0].source_revid is None and l4[0].source_timestamp_sec is None
    assert l4[0].structured_params == {"window_frames": 3}
    assert "[L4-private]" in l4[0].raw_excerpt
    by_alias = client.list_mechanics(entity_id="叔叔")
    assert {r.mech_id for r in by_alias} == {"mech_l1_svrash", "mech_l3_svrash"}
    by_code = client.list_mechanics(mechanic_code="calc_final_mul")
    assert {r.mech_id for r in by_code} == {"mech_l3_svrash", "mech_l4_wisdel"}
    l3 = client.list_mechanics(source_layer="L3_prts")
    assert l3[0].public_source_url == "https://prts.wiki/w/银灰"
    assert_clean(rows)


def test_glossary(client: AKMujicaClient) -> None:
    all_rows = client.get_glossary()
    assert len(all_rows) >= 5
    exact = client.get_glossary("frame_30fps_aspd")
    assert len(exact) == 1 and exact[0]["mechanic_code"] == "FRAME_30FPS_ASPD"
    by_name = client.get_glossary("直接乘算")
    assert by_name[0]["mechanic_code"] == "CALC_DIRECT_MUL"
    assert by_name[0]["active_mechanic_count"] == 1
    fuzzy = client.get_glossary("乘算")
    assert {"CALC_DIRECT_MUL"} <= {g["mechanic_code"] for g in fuzzy}
    assert client.get_glossary("zzzz-not-a-term") == []


def test_frame_data(client: AKMujicaClient) -> None:
    rows = client.get_frame_data("银灰", attack_speed=115)
    assert len(rows) == 1
    c = rows[0]["computed"]
    assert c["effective_attack_interval_frames"] == 34
    assert c["clamped_attack_speed"] == 115
    clamped = client.get_frame_data("char_172_svrash", attack_speed=9999)[0]["computed"]
    assert clamped["clamped_attack_speed"] == 600 and clamped["effective_attack_interval_frames"] == 6
    ew = client.get_frame_data("EW")[0]
    assert ew["computed"]["effective_attack_interval_frames"] == 34  # 34.5 -> 34
    assert ew["source_ref"] is None  # L4 source_ref masked
    assert_clean(ew)
    with pytest.raises(ValueError):
        client.get_frame_data("银灰", attack_speed=float("inf"))


def test_drop_rates(client: AKMujicaClient) -> None:
    rows = client.get_drop_rates("固源岩")
    assert [r["stage_id"] for r in rows] == ["main_01-07", "hard_12-04"]
    assert rows[0]["drop_rate"] == 1.0 and rows[0]["sanity_per_item"] == 6.0
    assert rows[1]["drop_rate"] == 0.5 and rows[1]["sanity_per_item"] == 42.0
    assert client.get_drop_rates("石头") == rows
    assert client.get_drop_rates("30012", limit=1) == rows[:1]
    us = client.get_drop_rates("源岩", server="us")
    assert len(us) == 1 and us[0]["server"] == "US"
    # Stored drop_rates.sanity_cost already represents sanity per single drop (no double division).
    assert us[0]["sanity_per_item"] == 6.0
    assert client.get_drop_rates("不存在") == []


def test_stats(client: AKMujicaClient) -> None:
    s = client.get_stats()
    assert s["snapshots"] == 1 and s["operators"] == 2 and s["skills"] == 1 and s["modules"] == 1
    assert s["enemies"] == 2 and s["stages"] == 2 and s["stage_enemy_overrides"] == 2
    assert s["active_public_mechanics"] == 3
    assert s["active_public_mechanics_by_layer"] == {"L1_blackboard": 1, "L3_prts": 1, "L4_video": 1}
    assert s["glossary_entries"] >= 5
    assert s["open_conflicts"] == 1 and s["undocumented_diffs"] == 1 and s["schema_drift"] == 1
    assert s["latest_snapshot"]["snapshot_id"] == SNAP
    assert s["fts_rows"] > 0


def test_sdk_global_privacy_sweep(client: AKMujicaClient) -> None:
    outputs = [
        client.get_operator_profile("EW", include_skill_levels=True),
        client.get_operator_profile("叔叔"),
        client.search("维什戴尔"),
        client.search("视频情报"),
        client.search("爆炸"),
        client.list_mechanics(limit=500),
        client.get_frame_data("char_1035_wisdel"),
        client.get_stats(),
        client.get_glossary(),
    ]
    for out in outputs:
        assert_clean(out)
        assert_no_private_fields(to_jsonable(out))


# ============================================================================
# REST API
# ============================================================================


@pytest.fixture()
def api(db_path: Path) -> TestClient:
    return TestClient(create_app(db_path))


def test_api_health_and_stats(api: TestClient) -> None:
    r = api.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok" and r.json()["schema_ready"] is True
    r = api.get("/v1/stats")
    assert r.status_code == 200 and r.json()["operators"] == 2


def test_api_search(api: TestClient) -> None:
    r = api.get("/v1/search", params={"q": "叔叔"})
    assert r.status_code == 200
    body = r.json()
    assert body["results"][0]["entity_id"] == "char_172_svrash"
    r = api.get("/v1/search", params={"q": '"NEAR( AND', "limit": 5})
    assert r.status_code == 200
    r = api.get("/v1/search", params={"q": "乘算", "entity_type": "glossary"})
    assert all(h["entity_type"] == "glossary" for h in r.json()["results"])
    assert api.get("/v1/search").status_code == 422
    assert api.get("/v1/search", params={"q": "x", "limit": 0}).status_code == 422


def test_api_operator(api: TestClient) -> None:
    r = api.get("/v1/operators/EW")
    assert r.status_code == 200
    assert r.json()["char_id"] == "char_1035_wisdel"
    assert_clean(r.text)
    assert api.get("/v1/operators/银灰").json()["name_en"] == "SilverAsh"
    r = api.get("/v1/operators/nobody")
    assert r.status_code == 404


def test_api_stage(api: TestClient) -> None:
    r = api.get("/v1/stages/H12-4/enemies")
    assert r.status_code == 200
    body = r.json()
    assert body["count"] == 2 and body["stages"][0]["stage_id"] == "hard_12-04"
    boss = next(e for e in body["enemies"] if e["enemy_id"] == "enemy_1536_ncrmcr")
    assert boss["effective"]["attributes"]["def"] == 1500
    assert api.get("/v1/stages/H99-9/enemies").status_code == 404


def test_api_mechanics(api: TestClient) -> None:
    r = api.get("/v1/mechanics", params={"source_layer": "L4_video"})
    assert r.status_code == 200
    body = r.json()
    assert body["count"] == 1 and body["results"][0]["public_source_url"] is None
    assert_clean(r.text)
    r = api.get("/v1/mechanics", params={"entity_type": "operator", "entity_id": "char_172_svrash"})
    assert r.json()["count"] == 2
    r = api.get("/v1/mechanics", params={"mechanic_code": "CALC_DIRECT_MUL"})
    assert r.json()["results"][0]["mech_id"] == "mech_l1_svrash"


def test_api_glossary_and_drops_and_frames(api: TestClient) -> None:
    r = api.get("/v1/glossary")
    assert r.status_code == 200 and r.json()["count"] >= 5
    r = api.get("/v1/glossary/CALC_DIRECT_MUL")
    assert r.status_code == 200 and r.json()["mechanic_code"] == "CALC_DIRECT_MUL"
    assert api.get("/v1/glossary/NO_SUCH_CODE_XYZ").status_code == 404
    r = api.get("/v1/drops/固源岩", params={"server": "CN"})
    assert r.status_code == 200 and r.json()["results"][0]["stage_id"] == "main_01-07"
    r = api.get("/v1/frames/银灰", params={"attack_speed": 115})
    assert r.json()["results"][0]["computed"]["effective_attack_interval_frames"] == 34


def test_api_missing_db(tmp_path: Path) -> None:
    api = TestClient(create_app(tmp_path / "missing.db"))
    assert api.get("/health").json()["db_exists"] is False
    assert api.get("/v1/stats").status_code == 503


def test_api_global_privacy_sweep(api: TestClient) -> None:
    for url in (
        "/v1/operators/EW",
        "/v1/operators/char_1035_wisdel",
        "/v1/search?q=维什戴尔",
        "/v1/search?q=爆炸",
        "/v1/mechanics?limit=500",
        "/v1/frames/EW",
        "/v1/stats",
    ):
        r = api.get(url)
        assert r.status_code == 200, url
        assert_clean(r.text)


# ============================================================================
# CLI
# ============================================================================

runner = CliRunner()


def _cli(*args: str) -> Any:
    return runner.invoke(cli_app, list(args))


def test_cli_init_creates_db(tmp_path: Path) -> None:
    path = tmp_path / "fresh.db"
    res = _cli("init", "--db", str(path))
    assert res.exit_code == 0, res.output
    assert path.exists()
    res = _cli("stats", "--db", str(path), "--json")
    assert res.exit_code == 0
    assert json.loads(res.output)["glossary_entries"] >= 5


def test_cli_json_commands(db_path: Path) -> None:
    db = str(db_path)
    res = _cli("search", "叔叔", "--db", db, "--json")
    assert res.exit_code == 0, res.output
    assert json.loads(res.output)[0]["entity_id"] == "char_172_svrash"

    res = _cli("operator", "EW", "--db", db, "--json")
    assert res.exit_code == 0, res.output
    assert json.loads(res.output)["char_id"] == "char_1035_wisdel"
    assert_clean(res.output)

    res = _cli("stage", "H12-4", "--db", db, "--json")
    assert res.exit_code == 0, res.output
    assert json.loads(res.output)["count"] == 2

    res = _cli("mechanics", "--layer", "L4_video", "--db", db, "--json")
    assert res.exit_code == 0, res.output
    data = json.loads(res.output)
    assert len(data) == 1 and data[0]["public_source_url"] is None
    assert_clean(res.output)

    res = _cli("glossary", "FRAME_30FPS_ASPD", "--db", db, "--json")
    assert res.exit_code == 0 and json.loads(res.output)[0]["mechanic_code"] == "FRAME_30FPS_ASPD"

    res = _cli("drops", "固源岩", "--db", db, "--json")
    assert res.exit_code == 0 and json.loads(res.output)[0]["sanity_per_item"] == 6.0

    res = _cli("frames", "银灰", "--aspd", "115", "--db", db, "--json")
    assert res.exit_code == 0 and json.loads(res.output)[0]["computed"]["effective_attack_interval_frames"] == 34

    res = _cli("stats", "--db", db, "--json")
    assert res.exit_code == 0 and json.loads(res.output)["operators"] == 2


def test_cli_rich_output(db_path: Path) -> None:
    db = str(db_path)
    for args in (
        ("stats",),
        ("search", "叔叔"),
        ("operator", "叔叔"),
        ("operator", "EW"),
        ("stage", "H12-4"),
        ("mechanics",),
        ("glossary",),
        ("drops", "固源岩"),
        ("frames", "EW"),
    ):
        res = _cli(*args, "--db", db)
        assert res.exit_code == 0, (args, res.output)
        assert_clean(res.output)
    assert "银灰" in _cli("operator", "叔叔", "--db", db).output


def test_cli_errors(db_path: Path, tmp_path: Path) -> None:
    res = _cli("operator", "nobody", "--db", str(db_path), "--json")
    assert res.exit_code == 1 and "error" in json.loads(res.output)
    res = _cli("stage", "H99-9", "--db", str(db_path))
    assert res.exit_code == 1
    res = _cli("stats", "--db", str(tmp_path / "missing.db"), "--json")
    assert res.exit_code == 1 and "not found" in json.loads(res.output)["error"]
    assert not (tmp_path / "missing.db").exists()


def test_cli_lists_all_commands() -> None:
    res = _cli("--help")
    assert res.exit_code == 0
    for cmd in ("init", "stats", "search", "operator", "stage", "mechanics", "glossary", "drops", "serve-api", "serve-mcp"):
        assert cmd in res.output


# ============================================================================
# MCP server
# ============================================================================


@pytest.fixture()
def mcp(db_path: Path) -> AKMujicaMCPServer:
    return AKMujicaMCPServer(db_path)


def _rpc(server: AKMujicaMCPServer, method: str, params: dict | None = None, req_id: int = 1) -> dict:
    req: dict[str, Any] = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        req["params"] = params
    resp = server.handle_request(req)
    assert resp is not None and resp["id"] == req_id and resp["jsonrpc"] == "2.0"
    return resp


def _call(server: AKMujicaMCPServer, name: str, args: dict | None = None) -> dict:
    resp = _rpc(server, "tools/call", {"name": name, "arguments": args or {}})
    assert "result" in resp, resp
    return resp["result"]


def test_mcp_initialize_and_lifecycle(mcp: AKMujicaMCPServer) -> None:
    resp = _rpc(mcp, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "t"}})
    result = resp["result"]
    assert result["protocolVersion"] == "2024-11-05"
    assert result["serverInfo"]["name"] == "akmujica"
    assert "tools" in result["capabilities"] and "resources" in result["capabilities"]
    assert mcp.handle_request({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    assert mcp.initialized is True
    unknown = _rpc(mcp, "initialize", {"protocolVersion": "1999-01-01"})
    assert unknown["result"]["protocolVersion"] == "2025-06-18"
    assert _rpc(mcp, "ping")["result"] == {}


def test_mcp_tools_list(mcp: AKMujicaMCPServer) -> None:
    tools = _rpc(mcp, "tools/list")["result"]["tools"]
    names = {t["name"] for t in tools}
    assert names >= {
        "ak_search_knowledge",
        "ak_get_operator_profile",
        "ak_get_stage_enemies",
        "ak_get_mechanic_glossary",
        "ak_get_drop_rates",
        "ak_get_db_stats",
    }
    for t in tools:
        assert t["inputSchema"]["type"] == "object" and t["description"]


def test_mcp_tools_call(mcp: AKMujicaMCPServer) -> None:
    res = _call(mcp, "ak_search_knowledge", {"query": "叔叔"})
    assert res["isError"] is False
    payload = json.loads(res["content"][0]["text"])
    assert payload["results"][0]["entity_id"] == "char_172_svrash"
    assert res["structuredContent"] == payload

    res = _call(mcp, "ak_get_operator_profile", {"query": "EW"})
    assert res["isError"] is False and res["structuredContent"]["char_id"] == "char_1035_wisdel"

    res = _call(mcp, "ak_get_stage_enemies", {"stage": "H12-4"})
    assert res["structuredContent"]["count"] == 2

    res = _call(mcp, "ak_get_mechanic_glossary", {"query": "直接乘算"})
    assert res["structuredContent"]["results"][0]["mechanic_code"] == "CALC_DIRECT_MUL"

    res = _call(mcp, "ak_get_drop_rates", {"item": "固源岩", "server": "cn"})
    assert res["structuredContent"]["results"][0]["stage_id"] == "main_01-07"

    res = _call(mcp, "ak_get_db_stats")
    assert res["structuredContent"]["operators"] == 2

    res = _call(mcp, "ak_list_mechanics", {"source_layer": "L4_video"})
    assert res["structuredContent"]["count"] == 1

    res = _call(mcp, "ak_get_frame_data", {"entity": "银灰", "attack_speed": 115})
    assert res["structuredContent"]["results"][0]["computed"]["effective_attack_interval_frames"] == 34


def test_mcp_tool_errors(mcp: AKMujicaMCPServer) -> None:
    res = _call(mcp, "ak_get_operator_profile", {"query": "nobody"})
    assert res["isError"] is True
    res = _call(mcp, "ak_search_knowledge", {})
    assert res["isError"] is True and "query" in res["content"][0]["text"]
    resp = _rpc(mcp, "tools/call", {"name": "ak_drop_tables", "arguments": {}})
    assert resp["error"]["code"] == -32602
    resp = _rpc(mcp, "no/such/method")
    assert resp["error"]["code"] == -32601
    bad = mcp.handle_request({"jsonrpc": "1.0", "id": 9, "method": "ping"})
    assert bad is not None and bad["error"]["code"] == -32600


def test_mcp_resources(mcp: AKMujicaMCPServer) -> None:
    resources = _rpc(mcp, "resources/list")["result"]["resources"]
    uris = {r["uri"] for r in resources}
    assert {"akmujica://stats", "akmujica://glossary"} <= uris
    for uri in ("akmujica://stats", "akmujica://glossary", "akmujica://operator/EW", "akmujica://stage/H12-4/enemies"):
        resp = _rpc(mcp, "resources/read", {"uri": uri})
        content = resp["result"]["contents"][0]
        assert content["uri"] == uri and content["mimeType"] == "application/json"
        json.loads(content["text"])
        assert_clean(content["text"])
    resp = _rpc(mcp, "resources/read", {"uri": "akmujica://operator/nobody"})
    assert "error" in resp
    templates = _rpc(mcp, "resources/templates/list")["result"]["resourceTemplates"]
    assert templates


def test_mcp_privacy_sweep(mcp: AKMujicaMCPServer) -> None:
    calls = [
        ("ak_get_operator_profile", {"query": "EW", "include_skill_levels": True}),
        ("ak_get_operator_profile", {"query": "char_1035_wisdel"}),
        ("ak_search_knowledge", {"query": "维什戴尔"}),
        ("ak_search_knowledge", {"query": "爆炸"}),
        ("ak_list_mechanics", {"limit": 200}),
        ("ak_get_frame_data", {"entity": "EW"}),
        ("ak_get_db_stats", {}),
    ]
    for name, args in calls:
        resp = _rpc(mcp, "tools/call", {"name": name, "arguments": args})
        assert_clean(json.dumps(resp, ensure_ascii=False))


def test_mcp_run_stdio(mcp: AKMujicaMCPServer) -> None:
    lines = [
        json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}}),
        json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
        "",
        "{not json",
        json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/call",
                    "params": {"name": "ak_search_knowledge", "arguments": {"query": "EW"}}}, ensure_ascii=False),
        json.dumps([{"jsonrpc": "2.0", "id": 3, "method": "ping"}, {"jsonrpc": "2.0", "method": "notifications/x"}]),
    ]
    stdin = io.StringIO("\n".join(lines) + "\n")
    stdout = io.StringIO()
    mcp.run_stdio(stdin=stdin, stdout=stdout)
    out = [json.loads(line) for line in stdout.getvalue().splitlines()]
    assert len(out) == 4
    assert out[0]["id"] == 1 and out[0]["result"]["protocolVersion"] == "2025-06-18"
    assert out[1]["error"]["code"] == -32700 and out[1]["id"] is None
    assert out[2]["id"] == 2 and out[2]["result"]["structuredContent"]["results"][0]["entity_id"] == "char_1035_wisdel"
    assert out[3] == [{"jsonrpc": "2.0", "id": 3, "result": {}}]
    assert_clean(stdout.getvalue())
