"""Offline unit + integration tests for the L1 gamedata pipeline (no network access)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import httpx
import pytest

from akmujica.db import connect_db, init_db
from pipelines.l1_gamedata.blackboard import (
    analyze_hidden_track,
    detect_hidden_growth,
    extract_hidden_blackboard_keys,
    extract_referenced_keys,
    level_label,
)
from pipelines.l1_gamedata.drift import detect_schema_drift
from pipelines.l1_gamedata.fetcher import (
    L1FetchError,
    L1GamedataFetcher,
    parse_data_version,
    resolve_local_layout,
    resolve_sources,
)
from pipelines.l1_gamedata.ingestor import ingest_l1_directory, ingest_localized_aliases, parse_rarity, run_l1_sync
from pipelines.l1_gamedata.levels import compute_effective_enemy_stats, ingest_level_files, split_override

DATA_VERSION_TXT = "12/01/2026 10:00:00\nVersionControl:26-12-01-10-00-00-abc123\n"


def W(defined: bool, value):
    return {"m_defined": defined, "m_value": value}


# ---------------------------------------------------------------------------
# fixture builders
# ---------------------------------------------------------------------------


def _skill_levels_amiya3(hp_overrides: dict[int, float] | None = None, description: str | None = None) -> list[dict]:
    levels = []
    for i in range(10):
        hp_ratio = 0.1 if i < 7 else round(0.1 + 0.1 * (i - 6), 2)
        if hp_overrides and i in hp_overrides:
            hp_ratio = hp_overrides[i]
        levels.append(
            {
                "name": "奇美拉",
                "rangeId": "3-1",
                "description": description or "攻击力+{atk:0%}，攻击{ATTACK@TIMES}次，持续{duration}秒",
                "skillType": "MANUAL",
                "durationType": "NONE",
                "spData": {"spType": "INCREASE_WITH_TIME", "spCost": 100 - i, "initSp": 10},
                "prefabId": "skchr_amiya_3",
                "duration": 30.0,
                "blackboard": [
                    {"key": "atk", "value": round(0.5 + 0.1 * i, 2)},
                    {"key": "times", "value": 2},
                    {"key": "hp_ratio", "value": hp_ratio},
                    {"key": "max_target", "value": 1},
                ],
            }
        )
    return levels


def _char(name, prof, sub, rarity, skills, **extra):
    base = {
        "name": name,
        "description": "攻击造成<@ba.kw>法术伤害</>",
        "appellation": extra.pop("appellation", name.upper()),
        "position": "RANGED",
        "tagList": ["输出"],
        "isNotObtainable": False,
        "rarity": rarity,
        "profession": prof,
        "subProfessionId": sub,
        "trait": None,
        "phases": [
            {"rangeId": "3-1", "maxLevel": 50, "attributesKeyFrames": [{"level": 1, "data": {"maxHp": 700, "atk": 270}}], "evolveCost": None},
            {"rangeId": "3-1", "maxLevel": 70, "attributesKeyFrames": [{"level": 1, "data": {"maxHp": 900, "atk": 350}}], "evolveCost": [{"id": "4001", "count": 1}]},
        ],
        "skills": [{"skillId": s} for s in skills],
        "displayTokenDict": None,
        "talents": [],
        "potentialRanks": [{"type": "BUFF", "description": "部署费用-1"}],
    }
    base.update(extra)
    return base


def build_gamedata(root: Path) -> Path:
    """Write a miniature ArknightsGamedata-like tree: <root>/cn/gamedata/{excel,levels}."""
    excel = root / "cn" / "gamedata" / "excel"
    levels = root / "cn" / "gamedata" / "levels"
    (levels / "enemydata").mkdir(parents=True)
    (levels / "obt" / "main").mkdir(parents=True)
    (levels / "activities" / "act_x").mkdir(parents=True)
    excel.mkdir(parents=True, exist_ok=True)

    amiya = _char(
        "阿米娅", "CASTER", "corecaster", "TIER_5", ["skchr_amiya_3"], appellation="Amiya",
        talents=[
            {
                "candidates": [
                    {
                        "unlockCondition": {"phase": "PHASE_1", "level": 1},
                        "requiredPotentialRank": 0,
                        "name": "情绪吸收",
                        "description": "攻击敌人时额外回复技力，攻击力<@ba.vup>+8%</>",
                        "rangeId": None,
                        "blackboard": [{"key": "atk", "value": 0.08}, {"key": "max_stack_cnt", "value": 3}],
                        "tokenKey": None,
                        "isHideTalent": False,
                    }
                ]
            }
        ],
    )
    newop = _char(
        "新干员", "WARRIOR", "newsub", 3, ["skchr_newop_1"], appellation="Newbie",
        displayTokenDict={"token_10001_drone": True}, brandNewField={"x": 1},
    )
    alter = _char("异格者", "SNIPER", "fastshot", "TIER_6", [], appellation="Alter")
    drone = _char("无人机", "TOKEN", "notchar1", "TIER_1", ["sktok_drone_1"], appellation=None)
    crate = _char("木箱", "TRAP", "notchar2", "TIER_1", [], appellation=None)
    character_table = {
        "char_002_amiya": amiya,
        "char_9001_newop": newop,
        "char_4000_alter": alter,
        "token_10001_drone": drone,
        "trap_001_crate": crate,
    }
    amiya2 = _char("阿米娅", "WARRIOR", "sword", "TIER_5", ["skchr_amiya2_1"], appellation="Amiya")
    char_patch_table = {
        "infos": {"char_002_amiya": {"tmplIds": ["char_002_amiya", "char_1001_amiya2"], "default": "char_002_amiya"}},
        "patchChars": {"char_1001_amiya2": amiya2},
    }
    char_meta_table = {"spCharGroups": {"char_9001_newop": ["char_9001_newop", "char_4000_alter"]}}
    skill_table = {
        "skchr_amiya_3": {"skillId": "skchr_amiya_3", "iconId": None, "hidden": False, "levels": _skill_levels_amiya3()},
        "skchr_newop_1": {
            "skillId": "skchr_newop_1",
            "levels": [
                {"name": "冲锋", "description": "攻击力+{atk:0%}", "skillType": 2, "spData": {"spType": 2, "spCost": 4},
                 "duration": 0, "blackboard": [{"key": "atk", "value": 0.2 + 0.1 * i}]}
                for i in range(3)
            ],
        },
        "skchr_amiya2_1": {
            "skillId": "skchr_amiya2_1",
            "levels": [{"name": "影卫", "description": "{-def:0%}", "skillType": "AUTO", "spData": {"spType": "INCREASE_WHEN_ATTACK"},
                        "blackboard": [{"key": "def", "value": -0.3}]}],
        },
        "sktok_drone_1": {"skillId": "sktok_drone_1", "levels": [{"name": "侦查", "description": "", "blackboard": []}]},
    }
    uniequip_table = {
        "equipDict": {
            "uniequip_001_amiya": {"uniEquipId": "uniequip_001_amiya", "uniEquipName": "阿米娅的证章", "typeName1": "ORIGINAL", "typeName2": None, "charId": "char_002_amiya", "type": "INITIAL"},
            "uniequip_002_amiya": {"uniEquipId": "uniequip_002_amiya", "uniEquipName": "奇美拉模组", "typeName1": "CCR", "typeName2": "X", "charId": "char_002_amiya", "type": "ADVANCED"},
            "uniequip_999_ghost": {"uniEquipId": "uniequip_999_ghost", "uniEquipName": "幽灵", "typeName1": "GHO", "typeName2": "Y", "charId": "char_9999_nobody", "type": "ADVANCED"},
        },
        "charEquip": {"char_002_amiya": ["uniequip_001_amiya", "uniequip_002_amiya"]},
    }
    battle_equip_table = {
        "uniequip_002_amiya": {
            "phases": [
                {
                    "equipLevel": lv,
                    "parts": [
                        {
                            "resKey": None,
                            "target": "TRAIT",
                            "isToken": False,
                            "addOrOverrideTalentDataBundle": {"candidates": None},
                            "overrideTraitDataBundle": {
                                "candidates": [
                                    {
                                        "additionalDescription": "攻击力提升至{atk_scale:0%}",
                                        "unlockCondition": {"phase": "PHASE_2", "level": 1},
                                        "requiredPotentialRank": 0,
                                        "blackboard": [{"key": "atk_scale", "value": 1.1}, {"key": "sp_bonus", "value": float(lv)}],
                                        "overrideDescripton": None,
                                        "prefabKey": None,
                                        "rangeId": None,
                                    }
                                ]
                            },
                        }
                    ],
                    "attributeBlackboard": [{"key": "atk", "value": 30 + 10 * lv}],
                    "tokenAttributeBlackboard": {},
                }
                for lv in (1, 2, 3)
            ]
        }
    }
    slime_lv0 = {
        "name": W(True, "源石虫"),
        "description": W(True, "普通的源石虫"),
        "prefabKey": W(True, "enemy_1007_slime"),
        "attributes": {
            "maxHp": W(True, 1000),
            "atk": W(True, 100),
            "def": W(True, 0),
            "magicResistance": W(True, 0.0),
            "massLevel": W(True, 1),
            "tauntLevel": W(False, 0),
            "stunImmune": W(False, False),
            "silenceImmune": W(False, False),
            "sleepImmune": W(False, False),
            "frozenImmune": W(False, False),
            "levitateImmune": W(False, False),
            "disarmedCombatImmune": W(False, False),
            "fearedImmune": W(False, False),
            "palsyImmune": W(False, False),
            "newWeirdImmune": W(True, True),
        },
        "levelType": W(True, "NORMAL"),
        "enemyTags": W(True, ["infection"]),
        "talentBlackboard": None,
        "skills": None,
        "spData": None,
    }
    boss_lv0 = {
        "name": W(True, "暴君"),
        "attributes": {
            "maxHp": W(True, 30000),
            "atk": W(True, 1200),
            "def": W(True, 800),
            "massLevel": W(True, 5),
            "tauntLevel": W(True, 1),
            "stunImmune": W(True, True),
            "silenceImmune": W(True, True),
            "frozenImmune": W(True, True),
        },
        "levelType": W(True, "BOSS"),
        "talentBlackboard": [{"key": "atk_up", "value": 0.5}],
        "skills": [{"prefabKey": "smash", "priority": 1, "cooldown": 10, "initCooldown": 5, "spCost": 0, "blackboard": [{"key": "range", "value": 1.5}]}],
    }
    enemy_database = {
        "enemies": [
            {
                "Key": "enemy_1007_slime",
                "Value": [
                    {"level": 0, "enemyData": slime_lv0},
                    {"level": 1, "enemyData": {"name": W(False, None), "attributes": {"maxHp": W(True, 2000), "atk": W(False, 0)}, "talentBlackboard": None}},
                ],
            },
            {"Key": "enemy_1500_boss", "Value": [{"level": 0, "enemyData": boss_lv0}]},
        ]
    }
    enemy_handbook_table = {
        "levelInfoList": [],
        "enemyData": {
            "enemy_1007_slime": {"enemyId": "enemy_1007_slime", "name": "源石虫", "enemyLevel": "NORMAL", "enemyTags": ["infection"]},
            "enemy_1500_boss": {"enemyId": "enemy_1500_boss", "name": "暴君", "enemyLevel": "BOSS", "enemyTags": None},
        },
        "raceData": {},
    }
    stage_table = {
        "stages": {
            "main_01-07": {"stageId": "main_01-07", "levelId": "Obt/Main/level_main_01-07", "zoneId": "main_1", "code": "1-7",
                           "name": "暴君", "stageType": "MAIN", "dangerLevel": "精英1 LV.1", "apCost": 6},
            "main_01-08": {"stageId": "main_01-08", "levelId": "Obt/Main/level_main_01-08", "zoneId": "main_1", "code": "1-8",
                           "name": "无水", "stageType": "MAIN", "dangerLevel": None, "apCost": 6},
        }
    }
    item_table = {
        "items": {
            "30011": {"itemId": "30011", "name": "源岩", "rarity": "TIER_1", "classifyType": "MATERIAL", "itemType": "MATERIAL", "description": "石头"},
            "30012": {"itemId": "30012", "name": "固源岩", "rarity": 1, "classifyType": "MATERIAL", "itemType": "MATERIAL", "description": "石头2"},
        }
    }
    building_data = {
        "buffs": {
            "manu_prod_spd[000]": {"buffId": "manu_prod_spd[000]", "buffName": "标准化·α", "roomType": "MANUFACTURE", "description": "制造站生产力+15%"},
            "orphan_buff": {"buffId": "orphan_buff", "buffName": "孤儿", "roomType": "TRADING", "description": "?"},
        },
        "chars": {
            "char_002_amiya": {"charId": "char_002_amiya", "buffChar": [{"buffData": [{"buffId": "manu_prod_spd[000]", "cond": {"phase": "PHASE_1", "level": 30}}]}]}
        },
    }
    roguelike_topic_table = {
        "topics": {"rogue_1": {"name": "傀影与猩红孤钻"}},
        "details": {
            "rogue_1": {
                "items": {
                    "rogue_1_relic_a01": {"id": "rogue_1_relic_a01", "name": "金酒之杯", "type": "RELIC", "usage": "生命值上限+1", "description": "古老的杯子"},
                    "rogue_1_recruit_ticket_all": {"id": "rogue_1_recruit_ticket_all", "name": "招募券", "type": "RECRUIT_TICKET"},
                },
                "relics": {"rogue_1_relic_a01": {"id": "rogue_1_relic_a01", "buffs": [{"key": "max_hp", "blackboard": [{"key": "value", "value": 1}]}]}},
            }
        },
    }
    tables = {
        "character_table.json": character_table,
        "char_patch_table.json": char_patch_table,
        "char_meta_table.json": char_meta_table,
        "skill_table.json": skill_table,
        "uniequip_table.json": uniequip_table,
        "battle_equip_table.json": battle_equip_table,
        "enemy_handbook_table.json": enemy_handbook_table,
        "stage_table.json": stage_table,
        "item_table.json": item_table,
        "building_data.json": building_data,
        "roguelike_topic_table.json": roguelike_topic_table,
    }
    for name, data in tables.items():
        write_json(excel / name, data)
    (excel / "data_version.txt").write_text(DATA_VERSION_TXT, encoding="utf-8")
    write_json(levels / "enemydata" / "enemy_database.json", enemy_database)
    level_main = {
        "options": {"characterLimit": 8, "maxLifePoint": 3, "initialCost": 10},
        "runes": [{"difficultyMask": "ALL", "key": "enemy_attribute_mul", "blackboard": [{"key": "atk", "value": 1.2}]}],
        "enemyDbRefs": [
            {"useDb": True, "id": "enemy_1007_slime", "level": 0, "overwrittenData": {
                "name": W(False, None),
                "attributes": {"frozenImmune": W(True, True), "maxHp": W(True, 5000), "atk": W(False, 0)},
                "talentBlackboard": [{"key": "dmg", "value": 2}],
            }},
            {"useDb": True, "id": "enemy_1500_boss", "level": 0, "overwrittenData": None},
            {"useDb": True, "id": "enemy_9999_missing", "level": 0, "overwrittenData": None},
        ],
        "waves": [
            {"fragments": [{"actions": [
                {"actionType": "SPAWN", "key": "enemy_1007_slime", "count": 3},
                {"actionType": "SPAWN", "key": "enemy_1500_boss", "count": 1},
                {"actionType": "STORY", "key": "story", "count": 9},
            ]}]},
            {"fragments": [{"actions": [{"actionType": "SPAWN", "key": "enemy_1007_slime", "count": 2}]}]},
        ],
    }
    write_json(levels / "obt" / "main" / "level_main_01-07.json", level_main)
    write_json(levels / "activities" / "act_x" / "level_act_x_01.json", {"enemyDbRefs": [], "waves": []})
    return root


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


@pytest.fixture()
def db(tmp_path: Path):
    db_path = tmp_path / "test.db"
    init_db(db_path)
    conn = connect_db(db_path)
    yield conn
    conn.close()


@pytest.fixture()
def gamedata(tmp_path: Path) -> Path:
    return build_gamedata(tmp_path / "gd")


def excel_dir(root: Path) -> Path:
    return root / "cn" / "gamedata" / "excel"


def count(conn: sqlite3.Connection, sql: str, params: tuple = ()) -> int:
    return conn.execute(sql, params).fetchone()[0]


# ---------------------------------------------------------------------------
# blackboard
# ---------------------------------------------------------------------------


def test_extract_referenced_keys_handles_all_template_forms():
    desc = "攻击力+{ATK:0%}，防御{-def:0%}，概率{attack@prob:0.0}，持续{duration}秒，<@ba.vup>{ max_target }</>"
    refs = extract_referenced_keys(desc)
    assert {"atk", "def", "attack@prob", "prob", "duration", "max_target"} <= refs
    assert extract_referenced_keys(None) == set()
    assert extract_referenced_keys("没有占位符 {} {:0%} {123}") == set()


def test_extract_hidden_blackboard_keys_template_mode():
    desc = "攻击力+{atk:0%}，攻击{attack@times}次"
    bb = [
        {"key": "atk", "value": 0.5},
        {"key": "times", "value": 2},
        {"key": "ATTACK@prob", "value": 0.3},
        {"key": "hp_ratio", "value": 0.1},
        {"key": "HP_RATIO", "value": 0.2},  # case-insensitive duplicate
        {"key": "attack@times", "value": 2},
        {"value": 1},
    ]
    hidden = extract_hidden_blackboard_keys(desc, bb)
    assert [h["key"] for h in hidden] == ["ATTACK@prob", "hp_ratio"]
    assert all(h["match_mode"] == "template" for h in hidden)
    assert hidden[1]["value"] == 0.1


def test_extract_hidden_blackboard_keys_rendered_value_fallback():
    desc = "攻击力<@ba.vup>+8%</>，最多叠加5层"
    bb = [{"key": "atk", "value": 0.08}, {"key": "max_stack_cnt", "value": 5}, {"key": "interval", "value": 1.5}]
    hidden = extract_hidden_blackboard_keys(desc, bb)
    assert [h["key"] for h in hidden] == ["interval"]
    assert hidden[0]["match_mode"] == "rendered_value"
    # fallback disabled -> pure set difference
    assert len(extract_hidden_blackboard_keys(desc, bb, rendered_value_fallback=False)) == 3


def test_detect_hidden_growth_flags_m3_hidden_growth_only():
    levels = _skill_levels_amiya3()
    labels = [level_label(i, 10) for i in range(10)]
    assert labels[6] == "Lv7" and labels[9] == "M3"
    growth = detect_hidden_growth(levels)
    assert [g["key"] for g in growth] == ["hp_ratio"]
    g = growth[0]
    assert g["kind"] == "value_growth"
    assert g["first_level"] == "Lv1" and g["first_value"] == 0.1
    assert g["last_level"] == "M3" and g["last_value"] == 0.4
    assert g["delta"] == pytest.approx(0.3)
    track = {t["key"]: t for t in analyze_hidden_track(levels)}
    assert set(track) == {"hp_ratio", "max_target"}  # atk/times are referenced
    assert track["max_target"]["grows"] is False and track["max_target"]["fully_hidden"] is True


def test_detect_hidden_growth_module_presence_change():
    levels = [
        {"description": "{atk_scale:0%}", "blackboard": [{"key": "atk_scale", "value": 1.1}]},
        {"description": "{atk_scale:0%}", "blackboard": [{"key": "atk_scale", "value": 1.1}, {"key": "sp_bonus", "value": 1}]},
        {"description": "{atk_scale:0%}", "blackboard": [{"key": "atk_scale", "value": 1.2}, {"key": "sp_bonus", "value": 1}]},
    ]
    growth = detect_hidden_growth(levels, ["Lv1", "Lv2", "Lv3"])
    assert [(g["key"], g["kind"]) for g in growth] == [("sp_bonus", "presence_change")]
    assert growth[0]["values"] == [None, 1, 1]
    assert detect_hidden_growth([]) == []


# ---------------------------------------------------------------------------
# levels helpers
# ---------------------------------------------------------------------------


def test_compute_effective_enemy_stats_resolves_m_defined_overrides():
    base = {
        "level": 0,
        "attributes": {"maxHp": 1000, "atk": 100, "massLevel": 1, "frozenImmune": False, "stunImmune": False},
        "talentBlackboard": [{"key": "dmg", "value": 1}, {"key": "range", "value": 2}],
        "skills": [{"prefabKey": "smash", "cooldown": 10}],
        "motion": "WALK",
    }
    override = {
        "attributes": {
            "maxHp": W(True, 5000),
            "atk": W(False, 9999),
            "frozenImmune": W(True, True),
            "massLevel": W(True, 3),
            "tauntLevel": W(True, -1),
        },
        "talentBlackboard": [{"key": "dmg", "value": 3}, {"key": "extra", "value": 7}],
        "skills": [{"prefabKey": "smash", "cooldown": 5}, {"prefabKey": "roar", "cooldown": 20}],
        "motion": W(False, "FLY"),
        "lifePointReduce": W(True, 2),
    }
    eff = compute_effective_enemy_stats(base, override)
    assert eff["attributes"]["maxHp"] == 5000
    assert eff["attributes"]["atk"] == 100  # m_defined=false ignored
    assert eff["immunities"]["frozen"] is True and eff["immunities"]["stun"] is False
    assert eff["mass_level"] == 3 and eff["taunt_level"] == -1
    assert eff["motion"] == "WALK" and eff["lifePointReduce"] == 2
    assert {e["key"]: e["value"] for e in eff["talentBlackboard"]} == {"dmg": 3, "range": 2, "extra": 7}
    assert {s["prefabKey"]: s["cooldown"] for s in eff["skills"]} == {"smash": 5, "roar": 20}
    assert eff["level"] == 0
    assert base["attributes"]["maxHp"] == 1000  # no mutation
    # idempotent / None override
    assert compute_effective_enemy_stats(eff, None)["attributes"] == eff["attributes"]
    attrs, immun, bb = split_override(override)
    assert attrs == {"maxHp": 5000, "massLevel": 3, "tauntLevel": -1, "lifePointReduce": 2}
    assert immun == {"frozen": True}
    assert set(bb) == {"talentBlackboard", "skills"}
    assert split_override(None) == (None, None, None)


# ---------------------------------------------------------------------------
# drift
# ---------------------------------------------------------------------------


def test_detect_schema_drift_logs_unknowns_non_destructively(db):
    db.execute("INSERT INTO sync_snapshots (snapshot_id, server, status, created_at) VALUES ('s1', 'CN', 'running', 'now')")
    records = {
        "char_a": {"name": "a", "profession": "CASTER", "subProfessionId": "corecaster"},
        "char_b": {"name": "b", "profession": "BARD", "subProfessionId": "newsub", "shinyField": [1, 2]},
        "char_c": {"name": "c", "profession": "BARD", "subProfessionId": "corecaster", "attributes": {"maxHp": W(True, 1), "glitchImmune": W(True, True), "oddStat": 3}},
        "char_d": None,
        "char_e": 42,
    }
    known_enums = {
        "profession": {"CASTER"},
        "subProfessionId": {"corecaster"},
        "attributes": {"maxHp"},
    }
    findings = detect_schema_drift(db, "s1", "character_table", records, {"name", "profession", "subProfessionId", "attributes"}, known_enums)
    kinds = {(f["drift_kind"], f["field_path"]) for f in findings}
    assert ("unknown_key", "shinyField") in kinds
    assert ("unknown_profession", "profession=BARD") in kinds
    assert ("unknown_sub_profession", "subProfessionId=newsub") in kinds
    assert ("unknown_immunity_flag", "attributes.glitchImmune") in kinds
    assert ("unknown_attribute_key", "attributes.oddStat") in kinds
    assert ("unexpected_record_type", "NoneType") in kinds and ("unexpected_record_type", "int") in kinds
    prof = next(f for f in findings if f["field_path"] == "profession=BARD")
    assert prof["count"] == 2 and prof["is_new"] is True
    rows = count(db, "SELECT COUNT(*) FROM schema_drift_log WHERE snapshot_id = 's1'")
    assert rows == len(findings)
    # idempotent: rerun inserts nothing new
    again = detect_schema_drift(db, "s1", "character_table", records, {"name", "profession", "subProfessionId", "attributes"}, known_enums)
    assert all(not f["is_new"] for f in again)
    assert count(db, "SELECT COUNT(*) FROM schema_drift_log") == rows
    # pure mode + garbage input never raises
    assert detect_schema_drift(None, "s1", "t", None, {"a"}, {"x": {1}}) == []
    assert detect_schema_drift(None, "s1", "t", [{"x": {"unhashable": []}}], None, {"x": {1}, "bad": object()})


# ---------------------------------------------------------------------------
# full ingest
# ---------------------------------------------------------------------------


def test_full_ingest_populates_all_tables(db, gamedata):
    summary = ingest_l1_directory(db, gamedata, "snap-1", server="CN", upstream_commit="deadbeef")
    db.commit()

    assert summary["data_version"] == "26-12-01-10-00-00-abc123"
    snap = db.execute("SELECT * FROM sync_snapshots WHERE snapshot_id = 'snap-1'").fetchone()
    assert snap["game_data_version"] == "26-12-01-10-00-00-abc123" and snap["upstream_commit"] == "deadbeef"
    assert summary["files"]["enemy_database.json"] == "loaded"

    # operators: amiya, newop, alter (via char_meta), amiya2 (patch)
    ops = {r["char_id"]: r for r in db.execute("SELECT * FROM operators")}
    assert set(ops) == {"char_002_amiya", "char_9001_newop", "char_4000_alter", "char_1001_amiya2"}
    assert ops["char_1001_amiya2"]["base_char_id"] == "char_002_amiya"
    assert ops["char_1001_amiya2"]["profession"] == "WARRIOR"
    assert ops["char_4000_alter"]["base_char_id"] == "char_9001_newop"
    assert ops["char_002_amiya"]["base_char_id"] is None
    assert ops["char_002_amiya"]["rarity"] == 5 and ops["char_9001_newop"]["rarity"] == 4 and ops["char_4000_alter"]["rarity"] == 6
    assert ops["char_002_amiya"]["name_en"] == "Amiya"
    assert ops["char_002_amiya"]["updated_snapshot_id"] == "snap-1"
    assert count(db, "SELECT COUNT(*) FROM operator_phases WHERE char_id = 'char_002_amiya'") == 2
    talent = db.execute("SELECT * FROM operator_talents WHERE char_id = 'char_002_amiya'").fetchone()
    assert talent["name_zh"] == "情绪吸收"
    assert [h["key"] for h in json.loads(talent["hidden_blackboard_keys_json"])] == ["max_stack_cnt"]

    # skills
    skills = {r["skill_id"]: r for r in db.execute("SELECT * FROM operator_skills")}
    assert set(skills) == {"skchr_amiya_3", "skchr_newop_1", "skchr_amiya2_1"}
    s3 = skills["skchr_amiya_3"]
    assert (s3["char_id"], s3["skill_index"], s3["sp_type"], s3["skill_type"]) == ("char_002_amiya", 1, "INCREASE_WITH_TIME", "MANUAL")
    assert skills["skchr_newop_1"]["sp_type"] == "INCREASE_WHEN_ATTACK" and skills["skchr_newop_1"]["skill_type"] == "AUTO"
    hidden = {h["key"]: h for h in json.loads(s3["hidden_blackboard_keys_json"])}
    assert set(hidden) == {"hp_ratio", "max_target"}
    assert hidden["hp_ratio"]["grows"] is True and hidden["hp_ratio"]["values"][-1] == 0.4
    levels = json.loads(s3["levels_json"])
    assert len(levels) == 10 and levels[9]["label"] == "M3"
    assert json.loads(skills["skchr_amiya2_1"]["hidden_blackboard_keys_json"]) == []

    # hidden mechanics
    mechs = db.execute(
        "SELECT * FROM entity_mechanics WHERE source_layer = 'L1_blackboard' AND entity_id = 'char_002_amiya' AND sub_id = 'skchr_amiya_3'"
    ).fetchall()
    assert {json.loads(m["structured_params_json"])["key"] for m in mechs} == {"hp_ratio", "max_target"}
    for m in mechs:
        assert (m["mechanic_kind"], m["mechanic_code"], m["verification_status"], m["patch_status"]) == (
            "blackboard_hidden", "BLACKBOARD_HIDDEN", "auto_parsed", "active")
        assert m["entity_type"] == "operator" and m["discovered_version"] == "26-12-01-10-00-00-abc123"
    hp = next(m for m in mechs if "hp_ratio" in m["structured_params_json"])
    assert "hidden_growth" in json.loads(hp["tags_json"]) and "M3=0.4" in hp["summary_zh"]
    assert count(db, "SELECT COUNT(*) FROM entity_mechanics WHERE sub_id = 'talent_1' AND entity_id = 'char_002_amiya'") == 1

    # modules
    mods = {r["equip_id"]: r for r in db.execute("SELECT * FROM operator_modules")}
    assert set(mods) == {"uniequip_001_amiya", "uniequip_002_amiya"}  # orphan skipped
    assert summary["entities"]["modules"]["orphan_modules"] == 1
    m2 = mods["uniequip_002_amiya"]
    assert m2["type_name"] == "CCR-X" and m2["name_zh"] == "奇美拉模组"
    phases = json.loads(m2["phases_json"])
    assert [p["equip_level"] for p in phases] == [1, 2, 3]
    assert phases[2]["attribute_blackboard"] == [{"key": "atk", "value": 60}]
    mhidden = json.loads(m2["hidden_blackboard_keys_json"])
    assert [(h["key"], h["grows"]) for h in mhidden] == [("sp_bonus", True)]
    assert count(db, "SELECT COUNT(*) FROM entity_mechanics WHERE sub_id = 'uniequip_002_amiya'") == 1

    # summons
    summons = {r["summon_id"]: r for r in db.execute("SELECT * FROM summons")}
    assert set(summons) == {"token_10001_drone"}
    assert summons["token_10001_drone"]["owner_char_id"] == "char_9001_newop"
    assert json.loads(summons["token_10001_drone"]["skills_json"])[0]["skill_id"] == "sktok_drone_1"
    assert summary["entities"]["summons"]["skipped_traps"] == 1

    # enemies
    slime = db.execute("SELECT * FROM enemies WHERE enemy_id = 'enemy_1007_slime'").fetchone()
    assert slime["name_zh"] == "源石虫" and slime["enemy_level"] == "NORMAL" and slime["mass_level"] == 1 and slime["taunt_level"] == 0
    imm = json.loads(slime["immunities_json"])
    assert {k: imm[k] for k in ("stun", "silence", "sleep", "frozen", "levitate", "disarmedCombat", "feared", "palsy")} == dict.fromkeys(
        ("stun", "silence", "sleep", "frozen", "levitate", "disarmedCombat", "feared", "palsy"), False)
    assert imm["newWeird"] is True
    assert json.loads(slime["race_json"]) == ["infection"]
    lv = json.loads(slime["levels_stats_json"])
    assert [x["level"] for x in lv] == [0, 1]
    assert lv[1]["attributes"]["maxHp"] == 2000 and lv[1]["attributes"]["atk"] == 100 and lv[1]["name"] == "源石虫"
    boss = db.execute("SELECT * FROM enemies WHERE enemy_id = 'enemy_1500_boss'").fetchone()
    assert boss["enemy_level"] == "BOSS" and boss["taunt_level"] == 1 and boss["mass_level"] == 5
    bimm = json.loads(boss["immunities_json"])
    assert bimm["stun"] and bimm["silence"] and bimm["frozen"] and not bimm["sleep"]
    assert json.loads(boss["levels_stats_json"])[0]["talentBlackboard"] == [{"key": "atk_up", "value": 0.5}]

    # stages / items / base skills / relics
    st = db.execute("SELECT * FROM stages WHERE stage_id = 'main_01-07'").fetchone()
    assert (st["code"], st["name_zh"], st["ap_cost"], st["level_id"]) == ("1-7", "暴君", 6, "Obt/Main/level_main_01-07")
    items = {r["item_id"]: r for r in db.execute("SELECT * FROM items")}
    assert items["30011"]["rarity"] == 1 and items["30012"]["rarity"] == 2 and items["30011"]["classify_type"] == "MATERIAL"
    bs = {r["buff_id"]: r for r in db.execute("SELECT * FROM base_skills")}
    assert bs["manu_prod_spd[000]"]["char_id"] == "char_002_amiya"
    assert (bs["manu_prod_spd[000]"]["cond_phase"], bs["manu_prod_spd[000]"]["cond_level"]) == (1, 30)
    assert bs["orphan_buff"]["char_id"] is None
    relics = db.execute("SELECT * FROM roguelike_relics").fetchall()
    assert [r["relic_id"] for r in relics] == ["rogue_1_relic_a01"]
    assert relics[0]["topic_id"] == "rogue_1" and json.loads(relics[0]["blackboard_json"])[0]["key"] == "max_hp"

    # aliases
    aliases = {(r["entity_type"], r["entity_id"], r["alias"], r["alias_type"]) for r in db.execute("SELECT * FROM entity_aliases")}
    assert ("operator", "char_002_amiya", "阿米娅", "official_zh") in aliases
    assert ("operator", "char_002_amiya", "Amiya", "official_en") in aliases
    assert ("enemy", "enemy_1500_boss", "暴君", "official_zh") in aliases
    assert ("stage", "main_01-07", "1-7", "official_zh") in aliases
    assert ("item", "30011", "源岩", "official_zh") in aliases
    assert ("relic", "rogue_1_relic_a01", "金酒之杯", "official_zh") in aliases

    # raw documents
    raw = {r["source_key"]: r for r in db.execute("SELECT * FROM raw_documents")}
    assert "CN/character_table.json" in raw and "CN/enemy_database.json" in raw and "CN/data_version.txt" in raw
    meta = json.loads(raw["CN/character_table.json"]["raw_payload"])
    assert meta["upstream_commit"] == "deadbeef" and meta["entries"] == 5
    assert raw["CN/data_version.txt"]["rev_id"] == "deadbeef"

    # diff log: every entity added once
    assert count(db, "SELECT COUNT(*) FROM entity_diff_log WHERE change_type != 'added'") == 0
    assert count(db, "SELECT COUNT(*) FROM entity_diff_log WHERE entity_type = 'operator'") == 4

    # drift
    drift = {(r["table_name"], r["drift_kind"], r["field_path"]) for r in db.execute("SELECT * FROM schema_drift_log")}
    assert ("character_table", "unknown_key", "brandNewField") in drift
    assert ("character_table", "unknown_sub_profession", "subProfessionId=newsub") in drift
    assert ("enemy_database", "unknown_immunity_flag", "attributes.newWeirdImmune") in drift

    # levels: runes + waves + overwrittenData
    lv_sum = summary["levels"]
    assert lv_sum["levels_parsed"] == 2 and lv_sum["unmatched_levels"] == ["activities/act_x/level_act_x_01"]
    assert lv_sum["missing_enemies"] == ["enemy_9999_missing"]
    assert json.loads(st["runes_json"])[0]["key"] == "enemy_attribute_mul"
    waves = json.loads(st["waves_summary_json"])
    assert waves["wave_count"] == 2 and waves["enemy_total"] == 6
    assert waves["enemy_counts"] == {"enemy_1007_slime": 5, "enemy_1500_boss": 1}
    assert waves["options"]["characterLimit"] == 8
    ov = db.execute("SELECT * FROM stage_enemy_overrides WHERE stage_id = 'main_01-07' AND enemy_id = 'enemy_1007_slime'").fetchone()
    assert json.loads(ov["overwritten_immunities_json"]) == {"frozen": True}
    assert json.loads(ov["overwritten_attrs_json"]) == {"maxHp": 5000}
    assert json.loads(ov["overwritten_blackboard_json"]) == {"talentBlackboard": [{"key": "dmg", "value": 2}]}
    boss_ov = db.execute("SELECT * FROM stage_enemy_overrides WHERE enemy_id = 'enemy_1500_boss'").fetchone()
    assert boss_ov["overwritten_attrs_json"] is None and boss_ov["overwritten_immunities_json"] is None
    # the classic pitfall: handbook says not frozen-immune, the stage says immune
    view = db.execute("SELECT * FROM v_stage_effective_enemies WHERE enemy_id = 'enemy_1007_slime'").fetchone()
    assert json.loads(view["base_immunities_json"])["frozen"] is False
    assert json.loads(view["overwritten_immunities_json"])["frozen"] is True
    assert view["stage_code"] == "1-7"


def test_ingest_is_idempotent(db, gamedata):
    first = ingest_l1_directory(db, gamedata, "snap-1")
    db.commit()
    tables = ["operators", "operator_phases", "operator_talents", "operator_skills", "operator_modules", "summons", "enemies",
              "stages", "stage_enemy_overrides", "items", "base_skills", "roguelike_relics", "entity_aliases",
              "entity_mechanics", "entity_diff_log", "raw_documents", "schema_drift_log"]
    before = {t: count(db, f"SELECT COUNT(*) FROM {t}") for t in tables}
    hashes = {r[0]: r[1] for r in db.execute("SELECT skill_id, content_hash FROM operator_skills")}
    eff = {r[0]: r[1] for r in db.execute("SELECT id, effective_hash FROM stage_enemy_overrides")}

    second = ingest_l1_directory(db, gamedata, "snap-1")
    db.commit()
    after = {t: count(db, f"SELECT COUNT(*) FROM {t}") for t in tables}
    assert after == before
    assert second["diffs"] == {"added": 0, "modified": 0, "removed": 0, "undocumented": 0}
    assert second["mechanics"]["added"] == 0 and second["mechanics"]["updated"] == 0 and second["mechanics"]["deprecated"] == 0
    assert second["mechanics"]["unchanged"] == first["mechanics"]["added"]
    assert second["levels"]["overrides_upserted"] == 0 and second["levels"]["overrides_unchanged"] == 2
    assert {r[0]: r[1] for r in db.execute("SELECT skill_id, content_hash FROM operator_skills")} == hashes
    assert {r[0]: r[1] for r in db.execute("SELECT id, effective_hash FROM stage_enemy_overrides")} == eff

    # a new snapshot over unchanged data logs no diffs either
    third = ingest_l1_directory(db, gamedata, "snap-2")
    db.commit()
    assert third["diffs"]["added"] == third["diffs"]["modified"] == third["diffs"]["removed"] == 0
    assert count(db, "SELECT COUNT(*) FROM entity_diff_log WHERE snapshot_id = 'snap-2'") == 0


def test_diff_logging_modified_removed_and_undocumented(db, gamedata):
    ingest_l1_directory(db, gamedata, "snap-1")
    db.commit()
    # a human verified one hidden-key mechanic before the patch
    db.execute(
        "UPDATE entity_mechanics SET verification_status = 'verified' WHERE sub_id = 'skchr_amiya_3' AND structured_params_json LIKE '%hp_ratio%'"
    )
    db.commit()

    ex = excel_dir(gamedata)
    skills = read_json(ex / "skill_table.json")
    skills["skchr_amiya_3"]["levels"] = _skill_levels_amiya3(hp_overrides={9: 0.5})  # silent M3 buff
    write_json(ex / "skill_table.json", skills)
    items = read_json(ex / "item_table.json")
    items["items"]["30011"]["name"] = "源岩·改"  # cosmetic rename
    del items["items"]["30012"]  # removal
    write_json(ex / "item_table.json", items)
    edb_path = gamedata / "cn" / "gamedata" / "levels" / "enemydata" / "enemy_database.json"
    edb = read_json(edb_path)
    edb["enemies"][0]["Value"][0]["enemyData"]["attributes"]["stunImmune"] = W(True, True)  # silent immunity change
    write_json(edb_path, edb)

    summary = ingest_l1_directory(db, gamedata, "snap-2")
    db.commit()
    rows = {(r["entity_type"], r["entity_id"], r["change_type"]): r for r in db.execute("SELECT * FROM entity_diff_log WHERE snapshot_id = 'snap-2'")}
    assert set(rows) == {
        ("skill", "skchr_amiya_3", "modified"),
        ("item", "30011", "modified"),
        ("item", "30012", "removed"),
        ("enemy", "enemy_1007_slime", "modified"),
    }
    assert rows[("skill", "skchr_amiya_3", "modified")]["is_undocumented_change"] == 1
    assert rows[("enemy", "enemy_1007_slime", "modified")]["is_undocumented_change"] == 1
    assert rows[("item", "30011", "modified")]["is_undocumented_change"] == 0
    assert rows[("item", "30012", "removed")]["is_undocumented_change"] == 0
    sk_diff = json.loads(rows[("skill", "skchr_amiya_3", "modified")]["field_diffs_json"])
    assert sk_diff["changes"]["levels_json[9].blackboard[2].value"] == {"old": 0.4, "new": 0.5}
    en_diff = json.loads(rows[("enemy", "enemy_1007_slime", "modified")]["field_diffs_json"])
    assert en_diff["changes"]["immunities_json.stun"] == {"old": False, "new": True}
    assert summary["diffs"] == {"added": 0, "modified": 3, "removed": 1, "undocumented": 2}
    assert count(db, "SELECT COUNT(*) FROM items WHERE item_id = '30012'") == 0
    assert db.execute("SELECT name_zh FROM items WHERE item_id = '30011'").fetchone()[0] == "源岩·改"
    assert count(db, "SELECT COUNT(*) FROM entity_aliases WHERE entity_id = '30011' AND alias = '源岩'") == 0
    # verified mechanic whose blackboard values moved -> needs_recheck
    m = db.execute("SELECT * FROM entity_mechanics WHERE sub_id = 'skchr_amiya_3' AND structured_params_json LIKE '%hp_ratio%'").fetchone()
    assert m["verification_status"] == "needs_recheck" and "M3=0.5" in m["summary_zh"]
    assert summary["mechanics"]["updated"] == 1


def test_stale_hidden_key_is_deprecated_when_description_starts_referencing_it(db, gamedata):
    ingest_l1_directory(db, gamedata, "snap-1")
    ex = excel_dir(gamedata)
    skills = read_json(ex / "skill_table.json")
    skills["skchr_amiya_3"]["levels"] = _skill_levels_amiya3(description="攻击力+{atk:0%}，{times}次，生命低于{hp_ratio:0%}时")
    write_json(ex / "skill_table.json", skills)
    summary = ingest_l1_directory(db, gamedata, "snap-2")
    db.commit()
    assert summary["mechanics"]["deprecated"] == 1
    status = {
        json.loads(r["structured_params_json"])["key"]: r["patch_status"]
        for r in db.execute("SELECT * FROM entity_mechanics WHERE sub_id = 'skchr_amiya_3'")
    }
    assert status == {"hp_ratio": "deprecated", "max_target": "active"}
    public = count(db, "SELECT COUNT(*) FROM v_entity_mechanics_public WHERE sub_id = 'skchr_amiya_3'")
    assert public == 1


def test_partial_source_set_never_deletes(db, gamedata, tmp_path):
    ingest_l1_directory(db, gamedata, "snap-1")
    db.commit()
    partial = tmp_path / "partial"
    write_json(partial / "character_table.json", read_json(excel_dir(gamedata) / "character_table.json"))
    summary = ingest_l1_directory(db, partial, "snap-2")
    db.commit()
    assert count(db, "SELECT COUNT(*) FROM operators") == 4  # patch char survives (no char_patch_table)
    assert count(db, "SELECT COUNT(*) FROM operator_skills") == 3
    assert any("partial" in w for w in summary["warnings"])
    assert summary["files"]["skill_table.json"] == "missing"


def test_ingest_level_files_idempotent_and_prunes_stale_refs(db, gamedata):
    ingest_l1_directory(db, gamedata, "snap-1", ingest_levels=False)
    assert count(db, "SELECT COUNT(*) FROM stage_enemy_overrides") == 0
    levels_dir = gamedata / "cn" / "gamedata" / "levels"
    s1 = ingest_level_files(db, levels_dir, "snap-1")
    assert s1["overrides_upserted"] == 2 and s1["stages_updated"] == 1
    s2 = ingest_level_files(db, levels_dir, "snap-1")
    assert s2["overrides_upserted"] == 0 and s2["overrides_unchanged"] == 2
    lf = levels_dir / "obt" / "main" / "level_main_01-07.json"
    level = read_json(lf)
    level["enemyDbRefs"] = [r for r in level["enemyDbRefs"] if r["id"] != "enemy_1500_boss"]
    level["enemyDbRefs"][0]["overwrittenData"]["attributes"]["sleepImmune"] = W(True, True)
    write_json(lf, level)
    s3 = ingest_level_files(db, levels_dir, "snap-1")
    assert s3["overrides_removed"] == 1 and s3["overrides_upserted"] == 1
    ov = db.execute("SELECT overwritten_immunities_json FROM stage_enemy_overrides WHERE enemy_id = 'enemy_1007_slime'").fetchone()[0]
    assert json.loads(ov) == {"frozen": True, "sleep": True}
    assert ingest_level_files(db, levels_dir / "nope", "snap-1")["errors"]


def test_localized_aliases_and_layout(db, gamedata, tmp_path):
    ingest_l1_directory(db, gamedata, "snap-1")
    en = tmp_path / "en_root" / "en" / "gamedata" / "excel"
    write_json(en / "character_table.json", {"char_002_amiya": {"name": "Amiya (EN)"}, "char_x_unknown": {"name": "Ghost"}})
    write_json(en / "enemy_handbook_table.json", {"enemyData": {"enemy_1500_boss": {"name": "The Tyrant"}}})
    write_json(en / "item_table.json", {"items": {"30011": {"name": "Orirock"}}})
    layout = resolve_local_layout(tmp_path / "en_root", "EN")
    assert layout.excel_dir == en
    res = ingest_localized_aliases(db, tmp_path / "en_root", "EN")
    assert res["inserted"] == 3
    assert db.execute("SELECT name_en FROM operators WHERE char_id = 'char_002_amiya'").fetchone()[0] == "Amiya (EN)"
    assert count(db, "SELECT COUNT(*) FROM entity_aliases WHERE alias = 'Ghost'") == 0
    assert count(db, "SELECT COUNT(*) FROM entity_aliases WHERE alias = 'The Tyrant' AND alias_type = 'official_en'") == 1


def test_parse_rarity_variants():
    assert parse_rarity("TIER_6") == 6 and parse_rarity(5) == 6 and parse_rarity(0) == 1 and parse_rarity(None) == 0


# ---------------------------------------------------------------------------
# fetcher (offline via MockTransport)
# ---------------------------------------------------------------------------

TEST_UPSTREAMS = {
    "project": {"user_agent": "AKMujicaTest/1.0"},
    "l1_gamedata": {
        "primary": {
            "name": "prim",
            "raw_base_url": "https://raw.test/prim",
            "api_base_url": "https://api.test/repos/o/prim",
            "branch": "master",
            "servers": {"CN": {"excel_prefix": "cn/gamedata/excel", "levels_prefix": "cn/gamedata/levels",
                               "version_file": "cn/gamedata/excel/data_version.txt"}},
            "core_tables": ["character_table.json", "skill_table.json"],
            "enemy_database_path": "enemydata/enemy_database.json",
        },
        "backup_cn": {
            "name": "backup",
            "repo_url": "https://github.com/o/backup.git",
            "raw_base_url": "https://raw.test/backup",
            "branch": "master",
            "excel_prefix": "zh_CN/gamedata/excel",
            "levels_prefix": "zh_CN/gamedata/levels",
        },
    },
}


class FakeUpstream:
    def __init__(self, gamedata_root: Path):
        self.root = gamedata_root / "cn" / "gamedata"
        self.commit = "c0ffee1"
        self.requests: list[httpx.Request] = []
        self.down_hosts: set[str] = set()

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        assert request.headers["user-agent"] == "AKMujicaTest/1.0"
        url = str(request.url)
        for host in self.down_hosts:
            if host in url:
                raise httpx.ConnectError("down", request=request)
        if url.startswith("https://api.test/repos/o/prim/commits/") or url.startswith("https://api.github.com/repos/o/backup/commits/"):
            return httpx.Response(200, json={"sha": self.commit})
        for base, prefix in (("https://raw.test/prim/", "cn/gamedata/"), ("https://raw.test/backup/", "zh_CN/gamedata/")):
            if url.startswith(base):
                rest = url[len(base):].split("/", 1)[1]
                if not rest.startswith(prefix):
                    return httpx.Response(404)
                local = self.root / rest[len(prefix):]
                if not local.is_file():
                    return httpx.Response(404)
                body = local.read_bytes()
                etag = '"' + str(hash(body)) + '"'
                if request.headers.get("if-none-match") == etag:
                    return httpx.Response(304, headers={"etag": etag})
                return httpx.Response(200, content=body, headers={"etag": etag})
        return httpx.Response(404)

    def raw_requests(self) -> list[str]:
        return [str(r.url) for r in self.requests if "raw.test" in str(r.url)]


def make_fetcher(tmp_path: Path, fake: FakeUpstream) -> L1GamedataFetcher:
    client = httpx.Client(transport=httpx.MockTransport(fake.handler))
    return L1GamedataFetcher(tmp_path / "cache", server="CN", upstreams=TEST_UPSTREAMS, client=client, github_token="")


def test_resolve_sources_from_repo_config():
    cn = resolve_sources("CN")
    assert [s.key for s in cn] == ["primary", "backup_cn"]
    assert cn[0].name == "ArknightsAssets/ArknightsGamedata" and cn[0].excel_prefix == "cn/gamedata/excel"
    assert cn[0].enemy_database_path == "cn/gamedata/levels/enemydata/enemy_database.json"
    assert cn[1].api_base_url == "https://api.github.com/repos/Kengxxiao/ArknightsGameData"
    assert cn[1].version_file == "zh_CN/gamedata/excel/data_version.txt"
    assert [s.key for s in resolve_sources("EN")] == ["primary"]
    assert "character_table.json" in cn[0].core_tables
    assert parse_data_version(DATA_VERSION_TXT) == "26-12-01-10-00-00-abc123"
    assert parse_data_version("plain\n") == "plain" and parse_data_version("") is None


def test_fetcher_downloads_then_skips_unchanged(tmp_path, gamedata):
    fake = FakeUpstream(gamedata)
    with make_fetcher(tmp_path, fake) as f:
        r1 = f.fetch(level_ids=["Obt/Main/level_main_01-07", "Obt/Main/level_nope"])
    assert r1.source_key == "primary" and r1.commit == "c0ffee1"
    assert r1.data_version == "26-12-01-10-00-00-abc123"
    assert set(r1.downloaded) == {
        "gamedata/excel/character_table.json",
        "gamedata/excel/skill_table.json",
        "gamedata/excel/char_meta_table.json",
        "gamedata/levels/enemydata/enemy_database.json",
        "gamedata/levels/obt/main/level_main_01-07.json",
    }
    assert "gamedata/levels/obt/main/level_nope.json" in r1.skipped and not r1.failed
    assert all("/c0ffee1/" in u for u in fake.raw_requests())  # pinned to the commit SHA
    assert (r1.root_dir / "gamedata" / "excel" / "character_table.json").is_file()

    # same commit -> no raw downloads at all except the version probe
    fake.requests.clear()
    with make_fetcher(tmp_path, fake) as f:
        r2 = f.fetch(level_ids=["Obt/Main/level_main_01-07"])
    assert r2.downloaded == [] and len(r2.skipped) == 5
    assert [u for u in fake.raw_requests() if not u.endswith("data_version.txt")] == []

    # new commit, identical content -> ETag 304 / unchanged
    fake.commit = "c0ffee2"
    with make_fetcher(tmp_path, fake) as f:
        r3 = f.fetch()
    assert r3.downloaded == [] and len(r3.unchanged) == 4

    # new commit with modified content -> only that file is downloaded
    fake.commit = "c0ffee3"
    st = gamedata / "cn" / "gamedata" / "excel" / "skill_table.json"
    data = read_json(st)
    data["new_skill"] = {"skillId": "new_skill", "levels": []}
    write_json(st, data)
    with make_fetcher(tmp_path, fake) as f:
        r4 = f.fetch()
    assert r4.downloaded == ["gamedata/excel/skill_table.json"]

    # the cache is directly ingestible offline
    conn_path = tmp_path / "fetch.db"
    init_db(conn_path)
    conn = connect_db(conn_path)
    try:
        summary = ingest_l1_directory(conn, r4.root_dir, "snap-f")
        assert summary["upstream_commit"] == "c0ffee3"
        assert summary["data_version"] == "26-12-01-10-00-00-abc123"
        assert count(conn, "SELECT COUNT(*) FROM operator_skills") == 2  # no char_patch_table in the fetched subset
        assert count(conn, "SELECT COUNT(*) FROM enemies") == 2
    finally:
        conn.close()


def test_fetcher_falls_back_to_backup_then_cache_then_errors(tmp_path, gamedata):
    # Kengxxiao-style layout for the backup
    zh = gamedata / "zh_CN"
    fake = FakeUpstream(gamedata)
    fake.down_hosts.add("raw.test/prim")
    with make_fetcher(tmp_path, fake) as f:
        r = f.fetch()
    assert r.source_key == "backup_cn" and r.source_name == "backup"
    assert "gamedata/excel/character_table.json" in r.downloaded
    assert not zh.exists()

    fake.down_hosts.add("raw.test/backup")
    with make_fetcher(tmp_path, fake) as f:
        cached = f.fetch()
    assert cached.used_cache_fallback and cached.offline and "upstream" in cached.failed
    assert cached.commit == "c0ffee1"

    empty = tmp_path / "empty"
    client = httpx.Client(transport=httpx.MockTransport(fake.handler))
    with L1GamedataFetcher(empty, server="CN", upstreams=TEST_UPSTREAMS, client=client) as f:
        with pytest.raises(L1FetchError):
            f.fetch()


def test_fetcher_offline_source_dir_makes_no_requests(tmp_path, gamedata, db):
    def boom(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must never run
        raise AssertionError(f"network used: {request.url}")

    client = httpx.Client(transport=httpx.MockTransport(boom))
    with L1GamedataFetcher(tmp_path / "cache", upstreams=TEST_UPSTREAMS, client=client) as f:
        r = f.fetch(source_dir=gamedata)
    assert r.offline and r.data_version == "26-12-01-10-00-00-abc123" and r.root_dir == gamedata
    with pytest.raises(ValueError):
        L1GamedataFetcher(tmp_path / "c", server="TW", upstreams=TEST_UPSTREAMS, client=client)

    out = run_l1_sync(db, tmp_path / "cache", source_dir=gamedata, snapshot_id="snap-sync",
                      fetcher_kwargs={"upstreams": TEST_UPSTREAMS, "client": client})
    assert out["fetch"]["offline"] is True
    assert out["ingest"]["entities"]["operators"]["added"] == 4
    assert count(db, "SELECT COUNT(*) FROM stage_enemy_overrides") == 2
