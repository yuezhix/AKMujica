"""Deterministic golden DB fixture shared by the golden regression & quality-gate suites (ADD v1.1 §7.1).

All entity payloads here are SYNTHETIC golden fixtures modelled on representative complex
operators / stages. L4 rows reference a whitelisted UID resolved dynamically from
sources/video_sources.yaml -- no UID or creator identity is hard-coded in this package.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

from akmujica.config import load_video_sources
from akmujica.db import connect_db, create_snapshot, init_db, log_entity_diff
from akmujica.hashing import make_frame_id, make_mech_id, sha256_json

GOLDEN_SNAPSHOT_ID = "cn-golden-20260101T000000Z"
GOLDEN_PREV_SNAPSHOT_ID = "cn-golden-20251201T000000Z"
GOLDEN_TS = "2026-01-01T00:00:00Z"
PRTS_BASE = "https://prts.wiki/w/"
UNWHITELISTED_UID = "999999999999"  # synthetic, guaranteed absent from the registry


def whitelisted_uid(index: int = 0) -> str:
    return sorted(load_video_sources().whitelisted_uids())[index]


def _j(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def insert_row(conn: sqlite3.Connection, table: str, row: dict[str, Any]) -> None:
    cols = list(row)
    conn.execute(
        f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        tuple(row[c] for c in cols),
    )


def inject_without_fk(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> None:
    """Deliberately bypass FK enforcement to inject orphan records for failure-case tests."""
    conn.commit()
    conn.execute("PRAGMA foreign_keys = OFF")
    try:
        conn.execute(sql, params)
        conn.commit()
    finally:
        conn.execute("PRAGMA foreign_keys = ON")


# ----------------------------------------------------------------------------
# Golden operators (ADD v1.1 §7.1 #3 - 干员类)
# ----------------------------------------------------------------------------

GOLDEN_OPERATORS: list[dict[str, Any]] = [
    {"char_id": "char_4064_mlynar", "name_zh": "玛恩纳", "name_en": "Mlynar", "profession": "WARRIOR",
     "sub_profession_id": "unyield", "position": "MELEE"},
    {"char_id": "char_1035_wisdel", "name_zh": "维什戴尔", "name_en": "Wis'adel", "profession": "SNIPER",
     "sub_profession_id": "bombarder", "position": "RANGED"},
    {"char_id": "char_245_cello", "name_zh": "塑心", "name_en": "Virtuosa", "profession": "SUPPORT",
     "sub_profession_id": "ritualist", "position": "RANGED"},
    {"char_id": "char_4133_logos", "name_zh": "逻各斯", "name_en": "Logos", "profession": "CASTER",
     "sub_profession_id": "primcaster", "position": "RANGED"},
    {"char_id": "char_003_kalts", "name_zh": "凯尔希", "name_en": "Kal'tsit", "profession": "MEDIC",
     "sub_profession_id": "physician", "position": "RANGED"},
    {"char_id": "char_291_aglina", "name_zh": "安洁莉娜", "name_en": "Angelina", "profession": "SUPPORT",
     "sub_profession_id": "slower", "position": "RANGED"},
    {"char_id": "char_4055_bgsnow", "name_zh": "鸿雪", "name_en": "Pozyomka", "profession": "SNIPER",
     "sub_profession_id": "reaper", "position": "RANGED"},
    {"char_id": "char_4048_doroth", "name_zh": "多萝西", "name_en": "Dorothy", "profession": "SPECIALIST",
     "sub_profession_id": "traper", "position": "MELEE"},
]

GOLDEN_SUMMONS: list[dict[str, Any]] = [
    {"summon_id": "token_kalts_mon3tr", "owner_char_id": "char_003_kalts", "name_zh": "Mon3tr",
     "inherit": {"atk": True, "aspd": False, "module": True}, "base_attack_time": 1.25},
    {"summon_id": "token_wisdel_shadow", "owner_char_id": "char_1035_wisdel", "name_zh": "维什戴尔的残影",
     "inherit": {"atk": True, "aspd": True}, "base_attack_time": 2.0},
    {"summon_id": "token_bgsnow_typewriter", "owner_char_id": "char_4055_bgsnow", "name_zh": "打字机",
     "inherit": {"atk": True, "aspd": True}, "base_attack_time": 1.0},
    {"summon_id": "token_doroth_trap", "owner_char_id": "char_4048_doroth", "name_zh": "共振陷阱",
     "inherit": {"atk": True, "aspd": False}, "base_attack_time": 0.0},
]

NECROSIS_THRESHOLDS = {"NORMAL": 1000, "ELITE": 1000, "BOSS": 2000}

# (char_id, sub_id, mechanic_code, kind, tags, params, layer, verification, patch_status)
GOLDEN_MECHANICS: list[tuple[Any, ...]] = [
    # 1. 玛恩纳: 蓄力 / 嘲讽 / 反伤
    ("char_4064_mlynar", "talent_1", "OVERLOAD_CHARGE", "formal_mechanic", ["蓄力", "蓄力过载"],
     {"charge": True, "charge_stacks_max": 10}, "L3_prts", "auto_parsed", "active"),
    ("char_4064_mlynar", "skill_2", "TARGET_TAUNT", "formal_mechanic", ["嘲讽", "嘲讽权重"],
     {"affects_taunt": True, "taunt_level_delta": 1}, "L3_prts", "auto_parsed", "active"),
    ("char_4064_mlynar", "talent_2", None, "edge_interaction", ["反伤"],
     {"reflect": True, "reflect_damage_type": "true"}, "L4_video", "verified", "active"),
    ("char_4064_mlynar", "skill_3", None, "exploit_bug", ["逃课"],
     {"legacy_exploit": True}, "L4_video", "verified", "patched_fixed"),
    # 2. 维什戴尔: 召唤物 / 迷彩 / 弹药
    ("char_1035_wisdel", "talent_1", "SUMMON_INHERIT", "formal_mechanic", ["召唤物", "召唤物继承"],
     {"summon_related": True, "summon_id": "token_wisdel_shadow"}, "L3_prts", "auto_parsed", "active"),
    ("char_1035_wisdel", "talent_2", "STATUS_CAMOUFLAGE", "formal_mechanic", ["迷彩"],
     {"status": "CAMOUFLAGE"}, "L3_prts", "auto_parsed", "active"),
    ("char_1035_wisdel", "skill_3", "AMMO_MECHANIC", "formal_mechanic", ["弹药", "弹药机制"],
     {"uses_ammo": True, "manual_stop": True}, "L3_prts", "auto_parsed", "active"),
    # 3. 塑心 & 逻各斯: 凋亡损伤与爆条
    ("char_245_cello", "skill_2", "ELEM_NECROSIS", "formal_mechanic", ["凋亡损伤"],
     {"element_type": "necrosis", "burst_threshold": NECROSIS_THRESHOLDS}, "L3_prts", "auto_parsed", "active"),
    ("char_4133_logos", "talent_1", "ELEM_NECROSIS", "formal_mechanic", ["凋亡损伤"],
     {"element_type": "necrosis", "burst_threshold": NECROSIS_THRESHOLDS}, "L3_prts", "auto_parsed", "active"),
    ("char_4133_logos", "skill_3", "BLACKBOARD_HIDDEN", "blackboard_hidden", ["隐藏参数"],
     {"key": "ep_damage_ratio", "values": [0.1, 0.15, 0.2]}, "L1_blackboard", "auto_parsed", "active"),
    # 4. 凯尔希: Mon3tr 召唤物继承 + 治疗优先级
    ("char_003_kalts", "talent_1", "SUMMON_INHERIT", "formal_mechanic", ["召唤物继承", "Mon3tr"],
     {"summon_related": True, "summon_id": "token_kalts_mon3tr", "inherits_module": True}, "L3_prts", "auto_parsed", "active"),
    ("char_003_kalts", "talent_2", None, "edge_interaction", ["优先治疗"],
     {"heal_priority": "summon_first", "summon_id": "token_kalts_mon3tr"}, "L5_manual", "verified", "active"),
    # 5. 安洁莉娜: 全局失重 / 重量位移
    ("char_291_aglina", "talent_1", "SHIFT_WEIGHT_FORCE", "formal_mechanic", ["失重", "重量位移"],
     {"affects_weight_or_shift": True, "weight_delta": -1, "scope": "global"}, "L3_prts", "auto_parsed", "active"),
    # 6. 鸿雪: 打字机继承 + 攻速
    ("char_4055_bgsnow", "talent_1", "SUMMON_INHERIT", "formal_mechanic", ["打字机", "召唤物继承"],
     {"summon_id": "token_bgsnow_typewriter", "inherits_atk": True, "inherits_aspd": True}, "L3_prts", "auto_parsed", "active"),
    ("char_4055_bgsnow", "skill_2", "FRAME_30FPS_ASPD", "formal_mechanic", ["帧数攻速"],
     {"frame_timing": True}, "L4_video", "verified", "active"),
    # 7. 多萝西: 陷阱放置 + 连锁触发
    ("char_4048_doroth", "talent_1", "PERSISTENT_SKILL", "formal_mechanic", ["陷阱", "脱手"],
     {"trap": True, "persistent": True, "trap_summon_id": "token_doroth_trap"}, "L3_prts", "auto_parsed", "active"),
    ("char_4048_doroth", "skill_3", None, "edge_interaction", ["陷阱", "连锁"],
     {"chain_trigger": True, "trap_summon_id": "token_doroth_trap"}, "L4_video", "verified", "active"),
]

# ----------------------------------------------------------------------------
# Golden enemies & high-difficulty stages (ADD v1.1 §7.1 #3 - 关卡与敌人类)
# ----------------------------------------------------------------------------

BASE_IMMUNITIES_NONE = {"stun": False, "silence": False, "sleep": False, "frozen": False, "levitate": False}

GOLDEN_ENEMIES: list[dict[str, Any]] = [
    {"enemy_id": "enemy_golden_heavy_defender", "name_zh": "金标重装防御者", "enemy_level": "ELITE",
     "mass_level": 3, "immunities": dict(BASE_IMMUNITIES_NONE),
     "levels": [{"level": 0, "maxHp": 20000, "atk": 900, "def": 1200, "magicResistance": 20}]},
    {"enemy_id": "enemy_golden_caster_leader", "name_zh": "金标术师队长", "enemy_level": "ELITE",
     "mass_level": 1, "immunities": dict(BASE_IMMUNITIES_NONE),
     "levels": [{"level": 0, "maxHp": 9000, "atk": 700, "def": 300, "magicResistance": 50}]},
    {"enemy_id": "enemy_golden_multiphase_boss", "name_zh": "金标多阶段领袖", "enemy_level": "BOSS",
     "mass_level": 5, "immunities": {**BASE_IMMUNITIES_NONE, "stun": True},
     "levels": [
         {"level": 0, "phase": 1, "maxHp": 60000, "atk": 1500, "def": 800, "magicResistance": 30},
         {"level": 1, "phase": 2, "maxHp": 80000, "atk": 2000, "def": 1000, "magicResistance": 40},
         {"level": 2, "phase": 3, "maxHp": 100000, "atk": 2600, "def": 1200, "magicResistance": 50},
     ]},
]

GOLDEN_STAGES: list[dict[str, Any]] = [
    {"stage_id": "golden_main_h12-4", "code": "H12-4", "name_zh": "金标高难·磨难", "stage_type": "MAIN",
     "danger_level": "精英2 LV.90"},
    {"stage_id": "golden_crisis_risk18", "code": "CC-R18", "name_zh": "金标危机合约·18级", "stage_type": "ACTIVITY",
     "danger_level": "风险18"},
    {"stage_id": "golden_is_final_boss", "code": "IS-EX", "name_zh": "金标集成战略·终局", "stage_type": "ROGUELIKE",
     "danger_level": "难度15"},
]

# (stage_id, enemy_id, level_index, attrs, immunities, blackboard)
GOLDEN_STAGE_OVERRIDES: list[tuple[Any, ...]] = [
    ("golden_main_h12-4", "enemy_golden_heavy_defender", 0,
     {"maxHp": 30000, "def": 1800}, {"frozen": True, "stun": True}, None),
    ("golden_crisis_risk18", "enemy_golden_caster_leader", 0,
     {"atk": 1050, "magicResistance": 70}, {"silence": True, "sleep": True}, {"atk_scale": 1.5}),
    ("golden_crisis_risk18", "enemy_golden_heavy_defender", 0,
     {"maxHp": 40000}, {"levitate": True}, None),
    ("golden_is_final_boss", "enemy_golden_multiphase_boss", 0,
     {"maxHp": 90000}, {"frozen": True, "levitate": True}, {"phase_invincible_sec": 3}),
    ("golden_is_final_boss", "enemy_golden_multiphase_boss", 1,
     {"maxHp": 120000}, {"frozen": True, "levitate": True, "silence": True}, {"phase_invincible_sec": 3}),
    ("golden_is_final_boss", "enemy_golden_multiphase_boss", 2,
     {"maxHp": 150000, "atk": 3200}, {"frozen": True, "levitate": True, "silence": True, "sleep": True},
     {"phase_invincible_sec": 5}),
]

GOLDEN_FRAME_DATA: list[dict[str, Any]] = [
    {"entity_type": "operator", "entity_id": "char_4055_bgsnow", "action_name": "Attack",
     "base_attack_time": 1.6, "attack_frame": 12, "backswing_frames": 8, "total_frames": 48},
    {"entity_type": "summon", "entity_id": "token_bgsnow_typewriter", "action_name": "Attack",
     "base_attack_time": 1.0, "attack_frame": 6, "backswing_frames": 4, "total_frames": 30},
    {"entity_type": "operator", "entity_id": "char_003_kalts", "action_name": "Attack",
     "base_attack_time": 2.85, "attack_frame": 18, "backswing_frames": 10, "total_frames": 86},
    {"entity_type": "summon", "entity_id": "token_kalts_mon3tr", "action_name": "Attack",
     "base_attack_time": 1.25, "attack_frame": 9, "backswing_frames": 7, "total_frames": 38},
]


def operator_raw(op: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": op["name_zh"],  # upstream character_table field (game character name, not a creator)
        "appellation": op["name_en"],
        "profession": op["profession"],
        "subProfessionId": op["sub_profession_id"],
        "rarity": "TIER_6",
        "position": op["position"],
        "phases": [{"maxLevel": 50}, {"maxLevel": 80}, {"maxLevel": 90}],
    }


def build_golden_db(db_path: Path | str) -> sqlite3.Connection:
    """Create a fresh, fully populated golden SQLite DB that passes all four quality gates."""
    init_db(db_path)
    conn = connect_db(db_path)
    create_snapshot(conn, snapshot_id=GOLDEN_PREV_SNAPSHOT_ID, game_data_version="golden-v0", status="published")
    conn.execute("UPDATE sync_snapshots SET created_at = '2025-12-01T00:00:00Z' WHERE snapshot_id = ?",
                 (GOLDEN_PREV_SNAPSHOT_ID,))
    create_snapshot(conn, snapshot_id=GOLDEN_SNAPSHOT_ID, game_data_version="golden-v1", upstream_commit="0" * 40)
    conn.execute("UPDATE sync_snapshots SET created_at = ? WHERE snapshot_id = ?", (GOLDEN_TS, GOLDEN_SNAPSHOT_ID))
    l4_uid = whitelisted_uid(0)

    for op in GOLDEN_OPERATORS:
        raw = operator_raw(op)
        insert_row(conn, "operators", {
            "char_id": op["char_id"], "name_zh": op["name_zh"], "name_en": op["name_en"],
            "profession": op["profession"], "sub_profession_id": op["sub_profession_id"], "rarity": 6,
            "position": op["position"], "raw_json": _j(raw), "content_hash": sha256_json(raw),
            "updated_snapshot_id": GOLDEN_SNAPSHOT_ID,
        })
        for phase_index, max_level in enumerate((50, 80, 90)):
            insert_row(conn, "operator_phases", {
                "char_id": op["char_id"], "phase_index": phase_index, "max_level": max_level,
                "attributes_keyframes_json": _j([{"level": 1}, {"level": max_level}]),
            })
        for skill_index in (1, 2, 3):
            levels = [{"level": lv, "blackboard": [{"key": "atk", "value": 0.1 * lv}]} for lv in range(1, 11)]
            insert_row(conn, "operator_skills", {
                "skill_id": f"skchr_{op['char_id'].split('_', 2)[2]}_{skill_index}", "char_id": op["char_id"],
                "skill_index": skill_index, "name_zh": f"{op['name_zh']}技能{skill_index}",
                "sp_type": "INCREASE_WITH_TIME", "skill_type": "MANUAL", "levels_json": _j(levels),
                "hidden_blackboard_keys_json": _j([]), "content_hash": sha256_json(levels),
            })
        for talent_index in (1, 2):
            cands = [{"phase": 2, "blackboard": [{"key": "value", "value": talent_index}]}]
            insert_row(conn, "operator_talents", {
                "char_id": op["char_id"], "talent_index": talent_index,
                "name_zh": f"{op['name_zh']}天赋{talent_index}", "candidates_json": _j(cands),
                "content_hash": sha256_json(cands),
            })
        mod_phases = [{"equipLevel": lv} for lv in (1, 2, 3)]
        insert_row(conn, "operator_modules", {
            "equip_id": f"uniequip_golden_{op['char_id']}", "char_id": op["char_id"], "type_name": "X",
            "name_zh": f"{op['name_zh']}模组", "phases_json": _j(mod_phases), "content_hash": sha256_json(mod_phases),
        })

    for s in GOLDEN_SUMMONS:
        raw = {"name": s["name_zh"], "profession": "TOKEN", "inherit": s["inherit"],
               "baseAttackTime": s["base_attack_time"]}
        insert_row(conn, "summons", {
            "summon_id": s["summon_id"], "owner_char_id": s["owner_char_id"], "name_zh": s["name_zh"],
            "talents_json": _j([{"inherit": s["inherit"]}]), "raw_json": _j(raw), "content_hash": sha256_json(raw),
        })

    for e in GOLDEN_ENEMIES:
        raw = {"enemyId": e["enemy_id"], "levelType": e["enemy_level"], "massLevel": e["mass_level"],
               "immunities": e["immunities"], "levels": e["levels"]}
        insert_row(conn, "enemies", {
            "enemy_id": e["enemy_id"], "name_zh": e["name_zh"], "enemy_level": e["enemy_level"],
            "race_json": _j([]), "mass_level": e["mass_level"], "taunt_level": 0,
            "immunities_json": _j(e["immunities"]), "levels_stats_json": _j(e["levels"]),
            "raw_json": _j(raw), "content_hash": sha256_json(raw),
        })

    for st in GOLDEN_STAGES:
        raw = {"stageId": st["stage_id"], "code": st["code"], "dangerLevel": st["danger_level"]}
        insert_row(conn, "stages", {
            "stage_id": st["stage_id"], "code": st["code"], "name_zh": st["name_zh"], "stage_type": st["stage_type"],
            "danger_level": st["danger_level"], "level_id": f"Obt/Golden/{st['stage_id']}",
            "runes_json": _j([{"key": "enemy_attribute_mul", "value": 1.2}]),
            "raw_json": _j(raw), "content_hash": sha256_json(raw),
        })

    for stage_id, enemy_id, level_index, attrs, imm, bb in GOLDEN_STAGE_OVERRIDES:
        payload = {"attrs": attrs, "immunities": imm, "blackboard": bb}
        insert_row(conn, "stage_enemy_overrides", {
            "stage_id": stage_id, "enemy_id": enemy_id, "level_index": level_index,
            "overwritten_attrs_json": _j(attrs), "overwritten_immunities_json": _j(imm),
            "overwritten_blackboard_json": _j(bb) if bb is not None else None,
            "effective_hash": sha256_json([stage_id, enemy_id, level_index, payload]),
        })

    for char_id, sub_id, code, kind, tags, params, layer, verification, patch in GOLDEN_MECHANICS:
        fingerprint = sha256_json([code, tags, params])
        is_l4 = layer == "L4_video"
        if layer == "L3_prts":
            url = PRTS_BASE + next(o["name_zh"] for o in GOLDEN_OPERATORS if o["char_id"] == char_id)
        elif is_l4:
            url = f"https://www.bilibili.com/video/BV1golden{int(fingerprint[:8], 16) % 10_000:04d}"
        else:
            url = None
        insert_row(conn, "entity_mechanics", {
            "mech_id": make_mech_id("operator", char_id, sub_id, layer, fingerprint),
            "entity_type": "operator", "entity_id": char_id, "sub_id": sub_id, "mechanic_code": code,
            "mechanic_kind": kind, "tags_json": _j(tags), "structured_params_json": _j(params),
            "summary_zh": f"金标机制：{'、'.join(tags)}", "raw_excerpt": f"※{'、'.join(tags)}",
            "source_layer": layer, "source_uid": l4_uid if is_l4 else None, "source_url": url,
            "source_timestamp_sec": 95 if is_l4 else None,
            "source_revid": "100001" if layer == "L3_prts" else None, "discovered_version": "golden-v1",
            "confidence": 0.9, "verification_status": verification, "patch_status": patch, "updated_at": GOLDEN_TS,
        })

    # Stage-level and enemy-level mechanics (PRTS-attributed).
    for entity_type, entity_id, code, tags in (
        ("enemy", "enemy_golden_multiphase_boss", "SHIELD_BARRIER_ORDER", ["无敌锁血", "转阶段无敌"]),
        ("stage", "golden_crisis_risk18", "STATUS_FROZEN", ["冻结"]),
    ):
        fingerprint = sha256_json([code, tags])
        insert_row(conn, "entity_mechanics", {
            "mech_id": make_mech_id(entity_type, entity_id, "general", "L3_prts", fingerprint),
            "entity_type": entity_type, "entity_id": entity_id, "mechanic_code": code,
            "mechanic_kind": "formal_mechanic", "tags_json": _j(tags), "structured_params_json": _j({"golden": True}),
            "summary_zh": "金标机制", "raw_excerpt": "※金标", "source_layer": "L3_prts",
            "source_url": PRTS_BASE + entity_id, "source_revid": "100002", "discovered_version": "golden-v1",
            "verification_status": "auto_parsed", "updated_at": GOLDEN_TS,
        })

    for fd in GOLDEN_FRAME_DATA:
        insert_row(conn, "frame_data", {
            "frame_id": make_frame_id(fd["entity_type"], fd["entity_id"], fd["action_name"], "L2_prefab"),
            **fd, "source_layer": "L2_prefab", "source_ref": "golden_prefab", "verified_version": "golden-v1",
        })

    # L5 override with a fresh watch hash (NOT stale) on 凯尔希.
    kalts_hash = conn.execute("SELECT content_hash FROM operators WHERE char_id = 'char_003_kalts'").fetchone()[0]
    insert_row(conn, "manual_overrides", {
        "override_id": "ovr_golden_kalts_heal", "target_table": "operators", "target_key": "char_003_kalts",
        "override_mode": "merge", "patch_payload_json": _j({"heal_priority": "summon_first"}),
        "watch_entity_hash": kalts_hash, "reason": "golden fixture", "author": "maintainer", "updated_at": GOLDEN_TS,
    })

    # Non-blocking audit signals: undocumented change, open value conflict, schema drift (current + previous).
    log_entity_diff(conn, GOLDEN_SNAPSHOT_ID, "enemy", "enemy_golden_heavy_defender", "modified",
                    {"def": {"old": 1100, "new": 1200}}, is_undocumented_change=True)
    log_entity_diff(conn, GOLDEN_SNAPSHOT_ID, "operator", "char_4064_mlynar", "modified",
                    {"name_en": {"old": "Mlynar", "new": "Mlynar"}}, is_undocumented_change=False)
    insert_row(conn, "conflict_queue", {
        "entity_type": "operator", "entity_id": "char_4133_logos", "sub_id": "skill_3",
        "conflict_type": "value_mismatch", "left_source": "L1_blackboard:ep_damage_ratio=0.2",
        "right_source": "L3_prts:rev100001", "diff_detail_json": _j({"l1": 0.2, "l3": 0.18}), "created_at": GOLDEN_TS,
    })
    insert_row(conn, "schema_drift_log", {
        "snapshot_id": GOLDEN_SNAPSHOT_ID, "table_name": "operators", "drift_kind": "new_sub_profession",
        "field_path": "subProfessionId", "sample_value": "golden_new_branch", "created_at": GOLDEN_TS,
    })
    insert_row(conn, "schema_drift_log", {
        "snapshot_id": GOLDEN_PREV_SNAPSHOT_ID, "table_name": "enemies", "drift_kind": "new_key",
        "field_path": "immunities.palsy", "sample_value": "true", "created_at": "2025-12-01T00:00:00Z",
    })
    conn.commit()
    return conn


__all__ = [
    "GOLDEN_ENEMIES",
    "GOLDEN_FRAME_DATA",
    "GOLDEN_MECHANICS",
    "GOLDEN_OPERATORS",
    "GOLDEN_PREV_SNAPSHOT_ID",
    "GOLDEN_SNAPSHOT_ID",
    "GOLDEN_STAGES",
    "GOLDEN_STAGE_OVERRIDES",
    "GOLDEN_SUMMONS",
    "NECROSIS_THRESHOLDS",
    "UNWHITELISTED_UID",
    "build_golden_db",
    "inject_without_fk",
    "insert_row",
    "whitelisted_uid",
]
