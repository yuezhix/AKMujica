"""Unit & integration tests for incremental `.akpack` delta packaging (`pipelines.export_akpack_delta`)."""

from __future__ import annotations

import base64
import gzip
import json
import sqlite3
import subprocess
from pathlib import Path

import pytest

from akmujica.config import PROJECT_ROOT
from pipelines.export_akpack_delta import (
    MAX_ASSET_ICON_BYTES,
    compute_akpack_content_hash,
    export_akpack_delta,
    js_canonical_json,
)
from pipelines.export_client_db import CLIENT_SCHEMA_SQL

# Minimal valid 20-byte WebP RIFF/VP8X header for asset testing
SAMPLE_WEBP = b"RIFF\x18\x00\x00\x00WEBPVP8L\x0c\x00\x00\x00\x2f\x00\x00\x00\x00\x07\x10\x11\x11\x88\x88\xfe"


def _init_minimal_client_db(db_path: Path, data_version: str = "80.4.0") -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path))
    conn.executescript(CLIENT_SCHEMA_SQL)
    conn.execute("INSERT INTO client_meta(key, value) VALUES ('data_version', ?)", (data_version,))
    conn.execute("INSERT INTO client_meta(key, value) VALUES ('schema_version', '1.3.0')")

    # Base operator present in both old and new DBs
    conn.execute(
        """INSERT INTO operators(
            char_id, name_zh, name_en, profession, sub_profession_id, rarity, position,
            tag_list_json, potential_ranks_json, combat_meta_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "char_002_amiya", "阿米娅", "Amiya", "CASTER", "corecaster", 5, "RANGED",
            "[]", "[]", "{}", "hash_amiya_v1",
        ),
    )
    conn.execute(
        """INSERT INTO enemies(
            enemy_id, name_zh, enemy_level, race_json, mass_level, taunt_level,
            immunities_json, levels_stats_json, combat_meta_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "enemy_1001_base", "源石虫", "NORMAL", "[]", 0, 0,
            "{}", json.dumps([{"level": 0, "rangeRadius": 0.0, "applyWay": "MELEE", "attributes": {"maxHp": 500, "atk": 120}}]),
            json.dumps({"applyWay": "MELEE", "rangeRadius": 0.0}), "hash_base_enemy_v1",
        ),
    )
    conn.commit()
    return conn


def _add_new_release_entities(conn: sqlite3.Connection) -> None:
    conn.execute("INSERT OR REPLACE INTO client_meta(key, value) VALUES ('data_version', '80.5.0')")
    # New 6-star operator
    conn.execute(
        """INSERT INTO operators(
            char_id, name_zh, name_en, appellation, profession, sub_profession_id, rarity, position,
            tag_list_json, potential_ranks_json, combat_meta_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "char_4999_starfall", "星陨", "Starfall", "Starfall", "SNIPER", "deadeye", 6, "RANGED",
            json.dumps(["输出", "热更"]),
            json.dumps([{"type": "BUFF", "buff": {"attributes": {"attributeModifiers": [{"attributeType": "COST", "value": -1}]}}}]),
            json.dumps({"nationId": "rhodes", "favorKeyFrames": [{"level": 0, "data": {}}, {"level": 50, "data": {"atk": 80}}]}),
            "hash_starfall_v1",
        ),
    )
    conn.execute(
        """INSERT INTO operator_phases(char_id, phase_index, range_id, max_level, attributes_keyframes_json, evolve_cost_json)
        VALUES (?, ?, ?, ?, ?, ?)""",
        (
            "char_4999_starfall", 2, "3-1", 90,
            json.dumps([
                {"level": 1, "data": {"maxHp": 1300, "atk": 800, "def": 140, "cost": 22, "blockCnt": 1, "baseAttackTime": 2.7, "attackSpeed": 100.0, "respawnTime": 70}},
                {"level": 90, "data": {"maxHp": 1680, "atk": 1150, "def": 180, "cost": 22, "blockCnt": 1, "baseAttackTime": 2.7, "attackSpeed": 100.0, "respawnTime": 70}},
            ]),
            "[]",
        ),
    )
    conn.execute(
        """INSERT INTO operator_skills(skill_id, char_id, skill_index, name_zh, sp_type, skill_type, range_id, levels_json, content_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "skchr_starfall_3", "char_4999_starfall", 3, "星轨裁决", "INCREASE_WITH_TIME", "MANUAL", "3-1",
            json.dumps([{"name": "星轨裁决", "duration": 25.0, "spData": {"spType": "INCREASE_WITH_TIME", "spCost": 40, "initSp": 20, "maxChargeTime": 1}, "blackboard": [{"key": "atk", "value": 2.2}]}] * 10),
            "hash_sk_starfall_3",
        ),
    )
    conn.execute(
        """INSERT INTO entity_aliases(entity_type, entity_id, alias, alias_type) VALUES ('operator', 'char_4999_starfall', '星星', 'slang')"""
    )

    # New ranged BOSS enemy
    conn.execute(
        """INSERT INTO enemies(
            enemy_id, name_zh, enemy_level, race_json, mass_level, taunt_level,
            immunities_json, levels_stats_json, combat_meta_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "enemy_9999_abyss_boss", "深渊咏者", "BOSS", json.dumps(["SEABORN"]), 5, 0,
            json.dumps({"sleep": True, "teleport": True}),
            json.dumps([{"level": 0, "rangeRadius": 3.2, "applyWay": "RANGED", "motion": "WALK", "attributes": {"maxHp": 120000, "atk": 1400, "def": 800, "magicResistance": 50.0, "moveSpeed": 0.6}}]),
            json.dumps({"applyWay": "RANGED", "rangeRadius": 3.2, "motion": "WALK"}),
            "hash_abyss_boss_v1",
        ),
    )

    # New crisis stage + override + crisis rune tree
    conn.execute(
        """INSERT INTO stages(
            stage_id, code, name_zh, level_id, is_crisis, move_multiplier,
            map_data_json, routes_json, waves_json, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "level_crisis_v2_99-01", "CC#99", "深渊试炼", "obt/crisis/v2/level_crisis_v2_99-01", 1, 0.5,
            json.dumps({"width": 4, "height": 3, "grid": [[0, 1, 1, 2], [0, 1, 1, 2], [0, 1, 1, 2]], "palette": [{"tileKey": "tile_start", "buildableType": "NONE"}, {"tileKey": "tile_road", "buildableType": "MELEE"}, {"tileKey": "tile_end", "buildableType": "NONE"}]}),
            json.dumps([]),
            json.dumps([]),
            "hash_stage_99_v1",
        ),
    )
    conn.execute(
        """INSERT INTO stage_enemy_overrides(stage_id, enemy_id, level_index, overwritten_attrs_json, effective_hash)
        VALUES (?, ?, ?, ?, ?)""",
        ("level_crisis_v2_99-01", "enemy_9999_abyss_boss", 0, json.dumps({"maxHp": 150000}), "eff_hash_1"),
    )
    conn.execute(
        """INSERT INTO crisis_v2_seasons(season_id, name_zh, stage_id, raw_json, content_hash)
        VALUES (?, ?, ?, ?, ?)""",
        ("crisis_v2_season_99", "危机合约 #99", "level_crisis_v2_99-01", "{}", "hash_season_99"),
    )
    conn.execute(
        """INSERT INTO crisis_v2_runes(rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json, content_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
        (
            "level_crisis_v2_99-01:boss_range_2", "crisis_v2_season_99", "level_crisis_v2_99-01",
            "enemy_attackradius_mul", 2, "boss_range",
            json.dumps({"packedRune": {"id": "boss_range_2", "points": 2, "description": "<深渊咏者>射程×1.5", "runes": [{"key": "enemy_attackradius_mul", "blackboard": [{"key": "enemy", "value": 0, "valueStr": "enemy_9999_abyss_boss"}, {"key": "scale", "value": 1.5}]}]}}),
            "hash_rune_99",
        ),
    )
    conn.commit()


def test_delta_diff_mode_packs_only_changed_entities_and_webp_icons(tmp_path: Path) -> None:
    old_db = tmp_path / "old.db"
    new_db = tmp_path / "new.db"
    conn_old = _init_minimal_client_db(old_db, "80.4.0")
    conn_old.close()
    conn_new = _init_minimal_client_db(new_db, "80.4.0")
    _add_new_release_entities(conn_new)
    conn_new.close()

    # Stage valid + invalid WebP icons
    assets_dir = tmp_path / "resources"
    for sub in ("avatars", "skills", "enemies"):
        (assets_dir / sub).mkdir(parents=True)
    (assets_dir / "avatars" / "char_4999_starfall.webp").write_bytes(SAMPLE_WEBP)
    (assets_dir / "avatars" / "char_002_amiya.webp").write_bytes(SAMPLE_WEBP)  # unchanged op -> must NOT be packed!
    (assets_dir / "skills" / "skchr_starfall_3.webp").write_bytes(SAMPLE_WEBP)
    (assets_dir / "enemies" / "enemy_9999_abyss_boss.webp").write_bytes(SAMPLE_WEBP)

    out_pack = tmp_path / "delta_80.5.akpack"
    summary = export_akpack_delta(
        old_db=old_db,
        new_db=new_db,
        assets_dir=assets_dir,
        output=out_pack,
    )

    assert out_pack.is_file()
    assert summary["counts"] == {"customOperators": 1, "enemies": 1, "stages": 1, "crisisRuneTrees": 1}
    assert summary["assetCounts"] == {"avatars": 1, "skills": 1, "enemies": 1}
    assert summary["privacyGate"]["status"] == "PASS"
    assert summary["privacyGate"]["hits"] == 0

    raw = gzip.decompress(out_pack.read_bytes())
    pack = json.loads(raw.decode("utf-8"))
    assert pack["format"] == "akpack"
    assert pack["formatVersion"] == 1
    assert [o["charId"] for o in pack["customOperators"]] == ["char_4999_starfall"]
    assert [e["enemyId"] for e in pack["enemies"]] == ["enemy_9999_abyss_boss"]
    assert pack["enemies"][0]["levelsStats"][0]["rangeRadius"] == 3.2
    assert [s["stage"]["stageId"] for s in pack["stages"]] == ["level_crisis_v2_99-01"]
    assert "char_4999_starfall" in pack["assets"]["avatars"]
    assert "char_002_amiya" not in pack["assets"]["avatars"]
    assert base64.b64decode(pack["assets"]["avatars"]["char_4999_starfall"]) == SAMPLE_WEBP

    # Verify JS canonical hash compatibility (100.0 -> 100 normalization)
    payload = {k: v for k, v in pack.items() if k not in ("format", "formatVersion", "createdAt", "contentHash")}
    assert pack["contentHash"] == compute_akpack_content_hash(payload)
    assert "100.0" not in js_canonical_json(payload)

    # Cross-language verification with real studio/src/io/akpack.js if node is present
    js_check = subprocess.run(
        [
            "node",
            "-e",
            (
                "const fs=require('fs');const io=require('./studio/src/io');"
                f"const r=io.parseAkpack(fs.readFileSync({json.dumps(str(out_pack))}),{{withReport:true}});"
                "if(r.warnings.length) throw new Error(JSON.stringify(r.warnings));"
                "console.log('HASH_MATCH_OK', r.pack.contentHash);"
            ),
        ],
        cwd=str(PROJECT_ROOT),
        capture_output=True,
        text=True,
        check=True,
    )
    assert f"HASH_MATCH_OK {pack['contentHash']}" in js_check.stdout


def test_delta_privacy_gate_blocks_leaked_bvid_and_uid(tmp_path: Path) -> None:
    new_db = tmp_path / "dirty.db"
    conn = _init_minimal_client_db(new_db)
    _add_new_release_entities(conn)
    # Inject a BV ID directly into stage name (simulating raw unmasked data)
    conn.execute("UPDATE stages SET name_zh = '参考 BV1xx411c7mD 作业' WHERE stage_id = 'level_crisis_v2_99-01'")
    conn.commit()
    conn.close()

    out_pack = tmp_path / "should_not_exist.akpack"
    with pytest.raises(RuntimeError, match="privacy gate FAILED"):
        export_akpack_delta(
            new_db=new_db,
            stage_ids=["level_crisis_v2_99-01"],
            include_assets=False,
            output=out_pack,
        )
    assert not out_pack.exists()


def test_delta_skips_invalid_and_oversized_webp_assets(tmp_path: Path) -> None:
    new_db = tmp_path / "new.db"
    conn = _init_minimal_client_db(new_db)
    _add_new_release_entities(conn)
    conn.close()

    assets_dir = tmp_path / "resources"
    (assets_dir / "avatars").mkdir(parents=True)
    (assets_dir / "enemies").mkdir(parents=True)
    (assets_dir / "avatars" / "char_4999_starfall.webp").write_bytes(b"NOT_A_WEBP_FILE")
    (assets_dir / "enemies" / "enemy_9999_abyss_boss.webp").write_bytes(
        b"RIFF\x00\x00\x00\x00WEBP" + (b"\x00" * (MAX_ASSET_ICON_BYTES + 64))
    )

    out_pack = tmp_path / "delta_warn.akpack"
    summary = export_akpack_delta(
        new_db=new_db,
        char_ids=["char_4999_starfall"],
        enemy_ids=["enemy_9999_abyss_boss"],
        assets_dir=assets_dir,
        output=out_pack,
    )
    assert summary["assetCounts"] == {"avatars": 0, "skills": 0, "enemies": 0}
    assert len(summary["warnings"]) == 2
