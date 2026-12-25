"""Quality-gate suite tests: clean DBs pass, deliberately injected failures are caught (ADD v1.1 §7.1)."""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import pytest

from akmujica.db import connect_db, create_snapshot, init_db
from pipelines.qa import evaluate_snapshot_promotion, format_audit_report_markdown, generate_audit_report, run_quality_gates
from pipelines.qa.gates import (
    GATE_DIFF_CONFLICT,
    GATE_ORDER,
    GATE_PRIVACY,
    GATE_REFERENTIAL_INTEGRITY,
    GATE_SCHEMA_DRIFT,
    GateReport,
    check_diff_and_conflicts,
    check_referential_integrity,
    check_schema_drift,
    resolve_snapshot_id,
)
from tests.golden import (
    GOLDEN_PREV_SNAPSHOT_ID,
    GOLDEN_SNAPSHOT_ID,
    GOLDEN_TS,
    build_golden_db,
    inject_without_fk,
    insert_row,
)


@pytest.fixture()
def golden_conn(tmp_path: Path):
    conn = build_golden_db(tmp_path / "golden.db")
    yield conn
    conn.close()


@pytest.fixture()
def empty_conn(tmp_path: Path):
    init_db(tmp_path / "empty.db")
    conn = connect_db(tmp_path / "empty.db")
    yield conn
    conn.close()


def _mech_row(mech_id: str, entity_type: str, entity_id: str, **extra) -> dict:
    row = {
        "mech_id": mech_id, "entity_type": entity_type, "entity_id": entity_id, "mechanic_code": None,
        "mechanic_kind": "formal_mechanic", "summary_zh": "注入", "raw_excerpt": "注入", "source_layer": "L5_manual",
        "verification_status": "draft", "updated_at": GOLDEN_TS,
    }
    row.update(extra)
    return row


def _insert_mech_no_fk(conn: sqlite3.Connection, row: dict) -> None:
    cols = list(row)
    inject_without_fk(
        conn,
        f"INSERT INTO entity_mechanics ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        tuple(row[c] for c in cols),
    )


# ============================================================================
# Clean DBs
# ============================================================================


def test_empty_db_passes_all_four_gates(empty_conn):
    report = run_quality_gates(empty_conn)
    assert isinstance(report, GateReport)
    assert [g.name for g in report.gates] == list(GATE_ORDER)
    assert report.passed, report.to_dict()
    assert report.snapshot_id is None
    assert report.status == "passed"


def test_golden_db_passes_all_four_gates(golden_conn):
    report = run_quality_gates(golden_conn)
    assert report.passed, report.to_dict()
    assert report.snapshot_id == GOLDEN_SNAPSHOT_ID  # latest snapshot resolved automatically
    assert report.failed_gates == []
    for name in GATE_ORDER:
        assert report[name].passed and report[name].errors == []
    assert report[GATE_REFERENTIAL_INTEGRITY].metrics["total_orphans"] == 0
    assert report[GATE_PRIVACY].metrics["video_source_entries"] >= 15
    assert report[GATE_PRIVACY].metrics["l4_rows"] >= 3
    # Non-destructive signals surface as warnings without blocking
    assert report[GATE_SCHEMA_DRIFT].metrics["drift_total"] == 1
    assert report[GATE_DIFF_CONFLICT].metrics["undocumented_changes"] == 1
    assert report[GATE_DIFF_CONFLICT].metrics["open_conflicts"] == 1


def test_gate_report_is_json_serializable(golden_conn):
    payload = run_quality_gates(golden_conn).to_dict()
    roundtrip = json.loads(json.dumps(payload, ensure_ascii=False))
    assert roundtrip["status"] == "passed"
    assert [g["name"] for g in roundtrip["gates"]] == list(GATE_ORDER)
    with pytest.raises(KeyError):
        run_quality_gates(golden_conn).gate("no_such_gate")


def test_resolve_snapshot_id_prefers_explicit_then_latest(golden_conn, empty_conn):
    assert resolve_snapshot_id(golden_conn) == GOLDEN_SNAPSHOT_ID
    assert resolve_snapshot_id(golden_conn, GOLDEN_PREV_SNAPSHOT_ID) == GOLDEN_PREV_SNAPSHOT_ID
    assert resolve_snapshot_id(empty_conn) is None


# ============================================================================
# Gate 1: referential integrity
# ============================================================================


@pytest.mark.parametrize(
    "table,sql,params,needle",
    [
        ("operator_skills",
         "INSERT INTO operator_skills (skill_id, char_id, skill_index, name_zh, sp_type, skill_type, levels_json, content_hash)"
         " VALUES (?, ?, 1, 'x', 'x', 'x', '[]', 'h')", ("skchr_orphan_1", "char_9999_ghost"), "skchr_orphan_1"),
        ("operator_talents",
         "INSERT INTO operator_talents (char_id, talent_index, content_hash) VALUES (?, 1, 'h')",
         ("char_9999_ghost",), "char_9999_ghost"),
        ("operator_modules",
         "INSERT INTO operator_modules (equip_id, char_id, type_name, name_zh, content_hash) VALUES (?, ?, 'X', 'x', 'h')",
         ("uniequip_orphan", "char_9999_ghost"), "uniequip_orphan"),
        ("operator_phases",
         "INSERT INTO operator_phases (char_id, phase_index) VALUES (?, 0)", ("char_9999_ghost",), "char_9999_ghost"),
    ],
)
def test_gate1_detects_orphan_operator_children(golden_conn, table, sql, params, needle):
    inject_without_fk(golden_conn, sql, params)
    result = check_referential_integrity(golden_conn)
    assert not result.passed
    assert result.metrics["orphan_counts"][table] == 1
    assert any(table in e and needle in e for e in result.errors)
    assert not run_quality_gates(golden_conn).passed


@pytest.mark.parametrize("column,value", [("enemy_id", "enemy_ghost"), ("stage_id", "stage_ghost")])
def test_gate1_detects_orphan_stage_enemy_override(golden_conn, column, value):
    stage_id = value if column == "stage_id" else "golden_main_h12-4"
    enemy_id = value if column == "enemy_id" else "enemy_golden_heavy_defender"
    inject_without_fk(
        golden_conn,
        "INSERT INTO stage_enemy_overrides (stage_id, enemy_id, level_index, effective_hash) VALUES (?, ?, 7, 'h')",
        (stage_id, enemy_id),
    )
    result = check_referential_integrity(golden_conn)
    assert not result.passed
    assert result.metrics["orphan_counts"][f"stage_enemy_overrides.{column}"] == 1
    assert any(value in e for e in result.errors)


@pytest.mark.parametrize("entity_type", ["operator", "enemy", "stage"])
def test_gate1_detects_orphan_entity_mechanic(golden_conn, entity_type):
    _insert_mech_no_fk(golden_conn, _mech_row("mech_orphan_entity", entity_type, f"{entity_type}_ghost"))
    result = check_referential_integrity(golden_conn)
    assert not result.passed
    assert result.metrics["orphan_counts"][f"entity_mechanics.{entity_type}"] == 1
    assert any("mech_orphan_entity" in e for e in result.errors)


def test_gate1_detects_unknown_mechanic_code(golden_conn):
    _insert_mech_no_fk(
        golden_conn, _mech_row("mech_bad_code", "operator", "char_4064_mlynar", mechanic_code="NOT_IN_GLOSSARY")
    )
    result = check_referential_integrity(golden_conn)
    assert not result.passed
    assert result.metrics["orphan_counts"]["entity_mechanics.mechanic_code"] == 1
    assert any("NOT_IN_GLOSSARY" in e for e in result.errors)


def test_gate1_summon_mechanic_orphan_is_warning_only(golden_conn):
    insert_row(golden_conn, "entity_mechanics", _mech_row("mech_soft_summon", "summon", "token_not_yet_ingested"))
    result = check_referential_integrity(golden_conn)
    assert result.passed
    assert any("mech_soft_summon" in w for w in result.warnings)


def test_gate1_global_and_mode_mechanics_need_no_parent(golden_conn):
    insert_row(golden_conn, "entity_mechanics", _mech_row("mech_global", "global", "battle_engine"))
    insert_row(golden_conn, "entity_mechanics", _mech_row("mech_mode", "mode", "garrison_protocol"))
    assert check_referential_integrity(golden_conn).passed


# ============================================================================
# Gate 2: schema drift guard
# ============================================================================


@pytest.mark.parametrize("bad_raw,problem", [("{not json", "corrupted JSON"), ("", "empty string"), ("{}", "empty JSON container")])
def test_gate2_fails_on_corrupted_or_empty_raw_json(golden_conn, bad_raw, problem):
    golden_conn.execute("UPDATE operators SET raw_json = ? WHERE char_id = 'char_291_aglina'", (bad_raw,))
    result = check_schema_drift(golden_conn, GOLDEN_SNAPSHOT_ID)
    assert not result.passed
    assert any("char_291_aglina.raw_json" in e and problem in e for e in result.errors)


def test_gate2_fails_on_corrupted_child_json_column(golden_conn):
    golden_conn.execute("UPDATE operator_skills SET levels_json = '[{broken' WHERE skill_id = 'skchr_mlynar_1'")
    result = check_schema_drift(golden_conn)
    assert not result.passed
    assert any("operator_skills" in e and "skchr_mlynar_1.levels_json" in e for e in result.errors)


def test_gate2_fails_on_corrupted_stage_override_immunities(golden_conn):
    golden_conn.execute("UPDATE stage_enemy_overrides SET overwritten_immunities_json = '{frozen:' WHERE level_index = 2")
    result = check_schema_drift(golden_conn)
    assert not result.passed
    assert any("stage_enemy_overrides" in e for e in result.errors)


def test_gate2_fails_on_missing_required_field(golden_conn):
    golden_conn.execute("UPDATE enemies SET name_zh = '  ' WHERE enemy_id = 'enemy_golden_caster_leader'")
    result = check_schema_drift(golden_conn)
    assert not result.passed
    assert any("missing required fields" in e and "enemy_golden_caster_leader" in e for e in result.errors)


def test_gate2_drift_is_non_destructive_and_snapshot_scoped(golden_conn):
    for i in range(3):
        insert_row(golden_conn, "schema_drift_log", {
            "snapshot_id": GOLDEN_SNAPSHOT_ID, "table_name": "enemies", "drift_kind": "new_immunity_flag",
            "field_path": f"immunities.flag_{i}", "sample_value": "true", "created_at": GOLDEN_TS,
        })
    current = check_schema_drift(golden_conn, GOLDEN_SNAPSHOT_ID)
    assert current.passed  # drift never fails the gate on its own
    assert current.metrics["drift_total"] == 4
    assert current.metrics["drift_by_kind"]["new_immunity_flag"] == 3
    assert sum("schema drift:" in w for w in current.warnings) == 4
    previous = check_schema_drift(golden_conn, GOLDEN_PREV_SNAPSHOT_ID)
    assert previous.metrics["drift_total"] == 1
    assert previous.metrics["drift_by_table"] == {"enemies": 1}
    assert check_schema_drift(golden_conn, None).metrics["drift_total"] == 5


# ============================================================================
# Gate 4: diff & conflict audit + promotion
# ============================================================================


def test_gate4_stale_override_by_hash_change_fails(golden_conn):
    golden_conn.execute("UPDATE operators SET content_hash = 'changed-upstream' WHERE char_id = 'char_003_kalts'")
    result = check_diff_and_conflicts(golden_conn, GOLDEN_SNAPSHOT_ID)
    assert not result.passed
    assert result.metrics["stale_overrides"] == 1
    assert any("ovr_golden_kalts_heal" in e for e in result.errors)
    relaxed = check_diff_and_conflicts(golden_conn, GOLDEN_SNAPSHOT_ID, fail_on_stale_overrides=False)
    assert relaxed.passed and any("ovr_golden_kalts_heal" in w for w in relaxed.warnings)


def test_gate4_override_target_removed_is_stale(golden_conn):
    insert_row(golden_conn, "manual_overrides", {
        "override_id": "ovr_ghost", "target_table": "enemies", "target_key": "enemy_removed",
        "override_mode": "merge", "patch_payload_json": "{}", "watch_entity_hash": "abc",
        "reason": "r", "author": "maintainer", "updated_at": GOLDEN_TS,
    })
    result = check_diff_and_conflicts(golden_conn)
    assert not result.passed and any("ovr_ghost" in e for e in result.errors)


def test_gate4_open_override_stale_conflict_fails_resolved_does_not(golden_conn):
    insert_row(golden_conn, "conflict_queue", {
        "entity_type": "operator", "entity_id": "char_291_aglina", "conflict_type": "override_stale",
        "left_source": "L5_manual", "right_source": "L1_blackboard", "diff_detail_json": "{}", "created_at": GOLDEN_TS,
    })
    result = check_diff_and_conflicts(golden_conn)
    assert not result.passed
    assert result.metrics["open_conflicts_by_type"]["override_stale"] == 1
    golden_conn.execute("UPDATE conflict_queue SET resolution_status = 'resolved' WHERE conflict_type = 'override_stale'")
    assert check_diff_and_conflicts(golden_conn).passed


def test_gate4_summarizes_undocumented_changes_per_snapshot(golden_conn):
    from akmujica.db import log_entity_diff

    log_entity_diff(golden_conn, GOLDEN_PREV_SNAPSHOT_ID, "operator", "char_4048_doroth", "modified",
                    {"atk": {"old": 1, "new": 2}}, is_undocumented_change=True)
    cur = check_diff_and_conflicts(golden_conn, GOLDEN_SNAPSHOT_ID)
    assert cur.passed
    assert cur.metrics["undocumented_changes"] == 1
    assert cur.metrics["diff_total"] == 2
    assert check_diff_and_conflicts(golden_conn, GOLDEN_PREV_SNAPSHOT_ID).metrics["undocumented_by_entity_type"] == {"operator": 1}
    assert check_diff_and_conflicts(golden_conn, None).metrics["undocumented_changes"] == 2


def test_evaluate_snapshot_promotion_passed_updates_status(golden_conn):
    assert evaluate_snapshot_promotion(golden_conn, GOLDEN_SNAPSHOT_ID) == "passed"
    status = golden_conn.execute("SELECT status FROM sync_snapshots WHERE snapshot_id = ?", (GOLDEN_SNAPSHOT_ID,)).fetchone()[0]
    assert status == "passed"


def test_evaluate_snapshot_promotion_failed_on_any_gate(golden_conn):
    inject_without_fk(golden_conn, "INSERT INTO operator_phases (char_id, phase_index) VALUES ('char_ghost', 0)")
    assert evaluate_snapshot_promotion(golden_conn, GOLDEN_SNAPSHOT_ID) == "failed"
    status = golden_conn.execute("SELECT status FROM sync_snapshots WHERE snapshot_id = ?", (GOLDEN_SNAPSHOT_ID,)).fetchone()[0]
    assert status == "failed"


def test_evaluate_snapshot_promotion_never_rewrites_published_or_when_disabled(golden_conn):
    inject_without_fk(golden_conn, "INSERT INTO operator_phases (char_id, phase_index) VALUES ('char_ghost', 0)")
    assert evaluate_snapshot_promotion(golden_conn, GOLDEN_PREV_SNAPSHOT_ID) == "failed"
    prev = golden_conn.execute("SELECT status FROM sync_snapshots WHERE snapshot_id = ?", (GOLDEN_PREV_SNAPSHOT_ID,)).fetchone()[0]
    assert prev == "published"
    assert evaluate_snapshot_promotion(golden_conn, GOLDEN_SNAPSHOT_ID, update_status=False) == "failed"
    cur = golden_conn.execute("SELECT status FROM sync_snapshots WHERE snapshot_id = ?", (GOLDEN_SNAPSHOT_ID,)).fetchone()[0]
    assert cur == "running"


def test_evaluate_snapshot_promotion_on_fresh_running_snapshot(empty_conn):
    sid = create_snapshot(empty_conn, snapshot_id="cn-fresh")
    assert evaluate_snapshot_promotion(empty_conn, sid) == "passed"


# ============================================================================
# Audit report (gate status rendering)
# ============================================================================


def test_audit_report_reflects_gate_status_and_sections(golden_conn):
    report = generate_audit_report(golden_conn)
    assert report["snapshot"]["snapshot_id"] == GOLDEN_SNAPSHOT_ID
    assert report["gate_status"]["overall"] == "passed"
    assert [g["gate"] for g in report["gate_status"]["gates"]] == list(GATE_ORDER)
    assert report["dark_changes"]["undocumented_total"] == 1
    assert report["dark_changes"]["items"][0]["fields"] == ["def"]
    assert report["conflicts"]["open_total"] == 1
    assert report["schema_drift"]["total"] == 1
    assert report["coverage"]["entity_counts"]["operators"] == 8
    json.dumps(report, ensure_ascii=False)

    md = format_audit_report_markdown(report)
    for heading in ("质量门禁", "暗改摘要", "冲突队列", "过期人工覆写", "Schema 漂移"):
        assert heading in md
    assert "enemy_golden_heavy_defender" in md
    assert "PASSED" in md


def test_audit_report_shows_failed_gate_errors(golden_conn):
    golden_conn.execute("UPDATE operators SET content_hash = 'x' WHERE char_id = 'char_003_kalts'")
    report = generate_audit_report(golden_conn)
    assert report["gate_status"]["overall"] == "failed"
    assert report["gate_status"]["failed_gates"] == [GATE_DIFF_CONFLICT]
    assert report["stale_overrides"]["total"] == 1
    md = format_audit_report_markdown(report)
    assert "FAILED" in md and "ovr_golden_kalts_heal" in md


def test_audit_report_on_empty_db(empty_conn):
    report = generate_audit_report(empty_conn)
    assert report["snapshot"] is None
    assert report["gate_status"]["overall"] == "passed"
    assert "N/A" in format_audit_report_markdown(report)
