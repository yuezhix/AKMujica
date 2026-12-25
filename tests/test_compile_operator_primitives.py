"""Tests for deterministic all-operator Chinese simulation primitive compiler & enemy tags."""

from __future__ import annotations

import gzip
import json
import shutil
import sqlite3
from pathlib import Path

import pytest

from pipelines.compile_operator_primitives import (
    PRIMITIVE_ZH,
    compile_all_primitives,
    validate_llm_draft_entry,
)
from pipelines.export_akpack_delta import export_akpack_delta

CLIENT_DB = Path("studio/resources/akmujica_client.db")


@pytest.mark.skipif(not CLIENT_DB.exists(), reason="studio/resources/akmujica_client.db not present")
def test_compile_all_473_operators_and_2254_enemies(tmp_path: Path) -> None:
    work_db = tmp_path / "test_client.db"
    shutil.copy2(CLIENT_DB, work_db)

    rep = compile_all_primitives(work_db, write_db=True)
    assert rep["ok"] is True
    assert rep["operatorsTotal"] == 473
    assert rep["skillsTotal"] == 958
    assert rep["talentsTotal"] == 678
    # Strictly contract-valid modules only (312 X + 185 Y + 7 Δ = 504; excludes α/β & ORIGINAL)
    assert rep["modulesTotal"] == 504
    # Deterministic rule compiler must cover well above 70%-80% without hallucination
    assert rep["operatorCoveragePct"] >= 85.0
    assert rep["skillCoveragePct"] >= 80.0
    assert rep["enemyTagsTotal"] >= 2200
    assert rep["rngRiskPrimitives"] > 0

    # All 16 canonical primitives should be represented across the 473-operator catalog
    assert set(rep["primitivesByCode"].keys()) == set(PRIMITIVE_ZH.keys())

    # Verify DB persistence & bilingual schema integrity
    conn = sqlite3.connect(str(work_db))
    try:
        prim_cnt = conn.execute("SELECT COUNT(*) FROM operator_primitives").fetchone()[0]
        etag_cnt = conn.execute("SELECT COUNT(*) FROM enemy_mechanic_tags").fetchone()[0]
        assert prim_cnt == rep["primitivesTotal"]
        assert etag_cnt == rep["enemyTagsTotal"]

        # Every stored row has valid canonical primitive & matching Chinese name
        bad_rows = conn.execute(
            "SELECT primitive, primitive_zh FROM operator_primitives WHERE primitive_zh = '' OR label_zh = ''"
        ).fetchall()
        assert bad_rows == []

        # Strictly ZERO non-contract (α/β roguelike/reclamation/garrison) module primitives allowed
        bad_mod_prims = conn.execute(
            """
            SELECT p.char_id, p.scope_id FROM operator_primitives p
            JOIN operator_modules m ON m.equip_id = p.scope_id
            WHERE p.scope = 'module' AND m.is_contract_valid = 0
            """
        ).fetchall()
        assert bad_mod_prims == [], f"non-contract module primitives leaked: {bad_mod_prims}"

        # Spot-check enemy mechanic tags contain readable Chinese immunity / threat tags
        boss_rows = conn.execute(
            "SELECT tags_json, immunities_zh_json FROM enemy_mechanic_tags WHERE summary_zh != '' LIMIT 20"
        ).fetchall()
        assert len(boss_rows) == 20
        for tags_json, imm_json in boss_rows:
            assert isinstance(json.loads(tags_json), list)
            assert isinstance(json.loads(imm_json), list)
    finally:
        conn.close()


def test_llm_draft_gate_enforces_official_blackboard_traceability() -> None:
    bb_lookup = {
        ("char_test_op", "skchr_test_3"): {
            "def_penetrate": 0.45,
            "duration": 15.0,
        }
    }

    # Valid draft traceable to official blackboard (supports Chinese primitiveZh too!)
    ok, errs, rec = validate_llm_draft_entry(
        {
            "charId": "char_test_op",
            "scope": "skill",
            "scopeId": "skchr_test_3",
            "skillIndex": 3,
            "primitiveZh": "削弱增伤",
            "labelZh": "破甲 45% (15秒)",
            "params": {"defShredPct": 0.45, "durationSec": 15.0},
            "bbKeys": ["def_penetrate", "duration"],
        },
        bb_lookup,
    )
    assert ok is True, errs
    assert rec is not None
    assert rec["primitive"] == "DEBUFF_SHRED"
    assert rec["primitiveZh"] == "削弱增伤"
    assert rec["source"] == "llm_draft"

    # Hallucinated multiplier not matching official blackboard MUST be rejected
    ok_bad, errs_bad, rec_bad = validate_llm_draft_entry(
        {
            "charId": "char_test_op",
            "scope": "skill",
            "scopeId": "skchr_test_3",
            "skillIndex": 3,
            "primitive": "DEBUFF_SHRED",
            "params": {"defShredPct": 0.85, "durationSec": 15.0},
            "bbKeys": ["def_penetrate", "duration"],
        },
        bb_lookup,
    )
    assert ok_bad is False
    assert rec_bad is None
    assert any("cannot be traced" in e for e in errs_bad)

    # Missing bbKeys on non-CUSTOM_NOTE draft MUST be rejected
    ok_no_bb, errs_no_bb, _ = validate_llm_draft_entry(
        {
            "charId": "char_test_op",
            "scope": "skill",
            "scopeId": "skchr_test_3",
            "primitive": "DP_GAIN",
            "params": {"amount": 20},
            "bbKeys": [],
        },
        bb_lookup,
    )
    assert ok_no_bb is False
    assert any("bbKeys" in e for e in errs_no_bb)


@pytest.mark.skipif(not CLIENT_DB.exists(), reason="studio/resources/akmujica_client.db not present")
def test_akpack_delta_bundles_operator_primitives_and_enemy_tags(tmp_path: Path) -> None:
    out_pack = tmp_path / "delta_prims.akpack"
    rep = export_akpack_delta(
        new_db=CLIENT_DB,
        output=out_pack,
        char_ids=["char_479_sleach", "char_1042_phatm2"],
        enemy_ids=["enemy_10058_cjfrog"],
        include_assets=False,
    )
    assert rep["counts"]["customOperators"] == 2
    assert rep["counts"]["operatorPrimitives"] > 0
    assert rep["counts"]["enemyMechanicTags"] == 1
    assert rep["privacyGate"]["status"] == "PASS"

    parsed = json.loads(gzip.decompress(out_pack.read_bytes()).decode("utf-8"))
    assert "operatorPrimitives" in parsed
    assert len(parsed["operatorPrimitives"]) == rep["counts"]["operatorPrimitives"]
    assert all(p["primitiveZh"] for p in parsed["operatorPrimitives"])
    assert "enemyMechanicTags" in parsed
    assert parsed["enemyMechanicTags"][0]["enemyId"] == "enemy_10058_cjfrog"
