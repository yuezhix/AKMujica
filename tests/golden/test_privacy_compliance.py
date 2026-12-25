"""Privacy & compliance (Gate 3) and de-sensitized audit report tests (ADD v1.1 §3.2, §7.2).

Only synthetic placeholder identity strings (e.g. "fake_nick") are used, and only to prove they are rejected.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import yaml

from akmujica.config import FORBIDDEN_L4_IDENTITY_KEYS, SOURCES_DIR, load_video_sources, resolve_video_sources_path
from pipelines.qa import format_audit_report_markdown, generate_audit_report, run_quality_gates
from pipelines.qa.audit_report import redact_text
from pipelines.qa.gates import (
    ALLOWED_VIDEO_SOURCE_KEYS,
    GATE_PRIVACY,
    PUBLIC_VIEWS,
    audit_public_views,
    audit_video_sources_yaml,
    check_privacy_compliance,
)
from tests.golden import GOLDEN_TS, UNWHITELISTED_UID, build_golden_db, insert_row, whitelisted_uid

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FAKE_NICK = "fake_nick"


@pytest.fixture()
def golden_conn(tmp_path: Path):
    conn = build_golden_db(tmp_path / "golden.db")
    yield conn
    conn.close()


@pytest.fixture()
def registry_raw() -> dict:
    return yaml.safe_load(resolve_video_sources_path().read_text(encoding="utf-8"))


def _write_yaml(tmp_path: Path, data: dict, name: str = "video_sources.yaml") -> Path:
    path = tmp_path / name
    path.write_text(yaml.safe_dump(data, allow_unicode=True, sort_keys=False), encoding="utf-8")
    return path


def _all_uids() -> set[str]:
    return load_video_sources().whitelisted_uids()


def _l4_row(mech_id: str, uid: str | None, **extra) -> dict:
    row = {
        "mech_id": mech_id, "entity_type": "operator", "entity_id": "char_4064_mlynar", "sub_id": "skill_1",
        "mechanic_code": None, "mechanic_kind": "edge_interaction", "summary_zh": "注入",
        "raw_excerpt": "注入", "source_layer": "L4_video", "source_uid": uid,
        "source_url": "https://www.bilibili.com/video/BV1inject0001", "source_timestamp_sec": 12,
        "verification_status": "draft", "updated_at": GOLDEN_TS,
    }
    row.update(extra)
    return row


# ============================================================================
# sources/video_sources.yaml de-sensitization audit
# ============================================================================


def test_real_registry_is_desensitized_with_15_plus_entries(registry_raw):
    errors, warnings, uids = audit_video_sources_yaml()
    assert errors == [], errors
    assert len(registry_raw["sources"]) >= 15
    assert len(uids) == len(registry_raw["sources"])  # unique
    for entry in registry_raw["sources"]:
        assert set(entry) <= ALLOWED_VIDEO_SOURCE_KEYS
        assert not (set(k.lower() for k in entry) & FORBIDDEN_L4_IDENTITY_KEYS)
        assert str(entry["uid"]).isdigit()
    assert set(registry_raw) <= {"platform", "schema_version", "sources"}


@pytest.mark.parametrize("forbidden_key", sorted(FORBIDDEN_L4_IDENTITY_KEYS))
def test_registry_with_leaked_forbidden_key_is_rejected(tmp_path, registry_raw, forbidden_key):
    registry_raw["sources"][3][forbidden_key] = FAKE_NICK
    path = _write_yaml(tmp_path, registry_raw)
    errors, _, _ = audit_video_sources_yaml(path)
    assert any("sources[3]" in e and forbidden_key in e for e in errors)
    assert all(FAKE_NICK not in e for e in errors)  # messages never echo identity values
    with pytest.raises(ValueError):
        load_video_sources(path)  # shared loader contract agrees


def test_registry_leak_fails_privacy_gate_end_to_end(tmp_path, golden_conn, registry_raw):
    registry_raw["sources"][0]["nickname"] = FAKE_NICK
    path = _write_yaml(tmp_path, registry_raw)
    report = run_quality_gates(golden_conn, video_sources_path=path)
    assert not report.passed
    assert report.failed_gates == [GATE_PRIVACY]
    dumped = json.dumps(report.to_dict(), ensure_ascii=False)
    assert FAKE_NICK not in dumped


def test_registry_nested_forbidden_key_is_rejected(tmp_path, registry_raw):
    registry_raw["sources"][1]["duties"] = [{"creator_name": FAKE_NICK}]
    errors, _, _ = audit_video_sources_yaml(_write_yaml(tmp_path, registry_raw))
    assert any("sources[1]" in e and "creator_name" in e for e in errors)


def test_registry_non_whitelisted_key_is_rejected(tmp_path, registry_raw):
    registry_raw["sources"][2]["homepage"] = "https://example.invalid/profile"
    errors, _, _ = audit_video_sources_yaml(_write_yaml(tmp_path, registry_raw))
    assert any("sources[2]" in e and "homepage" in e for e in errors)


def test_registry_top_level_forbidden_key_is_rejected(tmp_path, registry_raw):
    registry_raw["handle"] = FAKE_NICK
    errors, _, _ = audit_video_sources_yaml(_write_yaml(tmp_path, registry_raw))
    assert any("top level" in e and "handle" in e for e in errors)


def test_registry_too_few_entries_is_rejected(tmp_path, registry_raw):
    registry_raw["sources"] = registry_raw["sources"][:5]
    errors, _, _ = audit_video_sources_yaml(_write_yaml(tmp_path, registry_raw))
    assert any(">= 15" in e for e in errors)


def test_registry_duplicate_and_non_numeric_uid_rejected(tmp_path, registry_raw):
    registry_raw["sources"][4]["uid"] = registry_raw["sources"][5]["uid"]
    registry_raw["sources"][6]["uid"] = "not-a-number"
    errors, _, _ = audit_video_sources_yaml(_write_yaml(tmp_path, registry_raw))
    assert any("duplicate uid" in e for e in errors)
    assert any("sources[6]" in e and "numeric" in e for e in errors)
    assert all(str(registry_raw["sources"][5]["uid"]) not in e for e in errors)


def test_registry_missing_file_is_error(tmp_path):
    errors, _, uids = audit_video_sources_yaml(tmp_path / "missing.yaml")
    assert errors and not uids


# ============================================================================
# Public SQLite views
# ============================================================================


def test_public_views_never_project_source_uid(golden_conn):
    errors, view_columns = audit_public_views(golden_conn)
    assert errors == []
    assert set(view_columns) == set(PUBLIC_VIEWS)
    for view, cols in view_columns.items():
        assert "source_uid" not in cols, view
    assert "public_source_url" in view_columns["v_entity_mechanics_public"]
    assert "source_url" not in view_columns["v_entity_mechanics_public"]


def test_public_mechanics_view_nulls_l4_urls(golden_conn):
    rows = golden_conn.execute(
        "SELECT source_layer, public_source_url FROM v_entity_mechanics_public WHERE source_layer = 'L4_video'"
    ).fetchall()
    assert len(rows) >= 3
    assert all(r["public_source_url"] is None for r in rows)
    l3 = golden_conn.execute(
        "SELECT public_source_url FROM v_entity_mechanics_public WHERE source_layer = 'L3_prts'"
    ).fetchall()
    assert l3 and all(r[0].startswith("https://prts.wiki/") for r in l3)


def test_operator_profile_view_has_no_uid_values_or_keys(golden_conn):
    uids = _all_uids()
    for row in golden_conn.execute("SELECT * FROM v_operator_effective_profile"):
        blob = json.dumps(dict(row), ensure_ascii=False)
        assert "source_uid" not in blob
        assert not any(re.search(rf"(?<!\d){u}(?!\d)", blob) for u in uids)
        for mech in json.loads(row["active_mechanics_json"]):
            if mech["source_layer"] == "L4_video":
                assert mech["public_source_url"] is None


def test_injected_leaky_view_column_fails_gate(golden_conn):
    golden_conn.execute("DROP VIEW v_entity_mechanics_public")
    golden_conn.execute(
        "CREATE VIEW v_entity_mechanics_public AS SELECT mech_id, entity_type, entity_id, sub_id, mechanic_code,"
        " mechanic_kind, tags_json, structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid,"
        " source_url AS public_source_url, source_timestamp_sec, source_revid, discovered_version, confidence,"
        " verification_status, patch_status, updated_at FROM entity_mechanics WHERE patch_status = 'active'"
    )
    result = check_privacy_compliance(golden_conn)
    assert not result.passed
    assert any("v_entity_mechanics_public" in e and "source_uid" in e for e in result.errors)
    assert any("L4_video" in e and "public_source_url" in e for e in result.errors)
    assert not any(u in json.dumps(result.to_dict()) for u in _all_uids())


def test_missing_public_view_fails_gate(golden_conn):
    golden_conn.execute("DROP VIEW v_stage_effective_enemies")
    result = check_privacy_compliance(golden_conn)
    assert not result.passed and any("v_stage_effective_enemies" in e and "missing" in e for e in result.errors)


# ============================================================================
# entity_mechanics provenance (L4 whitelist + L3 CC BY-NC-SA attribution)
# ============================================================================


def test_golden_l4_rows_use_whitelisted_uid(golden_conn):
    uids = _all_uids()
    rows = golden_conn.execute("SELECT source_uid FROM entity_mechanics WHERE source_layer = 'L4_video'").fetchall()
    assert rows and all(r[0] in uids for r in rows)


def test_unwhitelisted_l4_uid_fails_gate_without_echoing_uid(golden_conn):
    assert UNWHITELISTED_UID not in _all_uids()
    insert_row(golden_conn, "entity_mechanics", _l4_row("mech_unlisted_uid", UNWHITELISTED_UID))
    report = run_quality_gates(golden_conn)
    assert report.failed_gates == [GATE_PRIVACY]
    errors = report[GATE_PRIVACY].errors
    assert any("non-whitelisted source_uid" in e and "mech_unlisted_uid" in e for e in errors)
    assert UNWHITELISTED_UID not in json.dumps(report.to_dict())
    assert report[GATE_PRIVACY].metrics["l4_unwhitelisted_uid"] == 1


def test_l4_row_without_uid_fails_gate(golden_conn):
    insert_row(golden_conn, "entity_mechanics", _l4_row("mech_no_uid", None))
    result = check_privacy_compliance(golden_conn)
    assert not result.passed and any("without source_uid" in e and "mech_no_uid" in e for e in result.errors)


def test_l4_whitelist_is_driven_by_registry_file(tmp_path, golden_conn, registry_raw):
    insert_row(golden_conn, "entity_mechanics", _l4_row("mech_custom", UNWHITELISTED_UID))
    golden_uid = whitelisted_uid(0)
    for entry in registry_raw["sources"]:
        if str(entry["uid"]) == golden_uid:
            entry["uid"] = UNWHITELISTED_UID  # swap registration
    result = check_privacy_compliance(golden_conn, _write_yaml(tmp_path, registry_raw))
    assert not any("mech_custom" in e for e in result.errors)
    # Golden L4 rows still carry the now-unregistered uid and must be flagged.
    assert result.metrics["l4_unwhitelisted_uid"] == 4
    assert any("non-whitelisted source_uid" in e for e in result.errors)


@pytest.mark.parametrize("bad_url", [None, "", "   "])
def test_l3_prts_row_missing_cc_attribution_fails_gate(golden_conn, bad_url):
    insert_row(golden_conn, "entity_mechanics", {
        "mech_id": "mech_l3_no_url", "entity_type": "operator", "entity_id": "char_245_cello",
        "mechanic_kind": "formal_mechanic", "summary_zh": "注入", "raw_excerpt": "※注入", "source_layer": "L3_prts",
        "source_url": bad_url, "verification_status": "auto_parsed", "updated_at": GOLDEN_TS,
    })
    result = check_privacy_compliance(golden_conn)
    assert not result.passed
    assert any("CC BY-NC-SA 4.0" in e and "mech_l3_no_url" in e for e in result.errors)
    assert result.metrics["l3_prts_missing_attribution"] == 1


def test_l3_prts_offsite_url_is_warning(golden_conn):
    golden_conn.execute(
        "UPDATE entity_mechanics SET source_url = 'https://mirror.example/x' WHERE mech_id ="
        " (SELECT mech_id FROM entity_mechanics WHERE source_layer = 'L3_prts' ORDER BY mech_id LIMIT 1)"
    )
    result = check_privacy_compliance(golden_conn)
    assert result.passed and any("outside prts.wiki" in w for w in result.warnings)


def test_identity_key_inside_structured_params_fails_gate(golden_conn):
    insert_row(golden_conn, "entity_mechanics", _l4_row(
        "mech_nick_leak", whitelisted_uid(0), structured_params_json=json.dumps({"meta": {"nickname": FAKE_NICK}}),
    ))
    result = check_privacy_compliance(golden_conn)
    assert not result.passed
    assert any("forbidden identity keys" in e and "mech_nick_leak" in e for e in result.errors)
    assert FAKE_NICK not in json.dumps(result.to_dict())


# ============================================================================
# De-sensitized audit report
# ============================================================================


def test_redact_text_strips_uids_urls_and_identity_pairs():
    uid = whitelisted_uid(1)
    text = (
        f"L4_video:{uid}:BV1x | https://space.bilibili.com/{uid}/video | uid={UNWHITELISTED_UID} "
        f"nickname: {FAKE_NICK} source_uid: 123456"
    )
    out = redact_text(text, {uid})
    assert uid not in out and UNWHITELISTED_UID not in out and FAKE_NICK not in out and "123456" not in out
    assert "space.bilibili.com" not in out
    assert "char_4064_mlynar" == redact_text("char_4064_mlynar", {uid})


def test_audit_report_markdown_is_fully_desensitized(golden_conn):
    uid = whitelisted_uid(2)
    insert_row(golden_conn, "entity_mechanics", _l4_row("mech_unlisted_for_report", UNWHITELISTED_UID))
    insert_row(golden_conn, "conflict_queue", {
        "entity_type": "operator", "entity_id": "char_1035_wisdel", "sub_id": "skill_3",
        "conflict_type": "bug_maybe_fixed", "left_source": f"L4_video:uid={uid}:BV1abc@95s",
        "right_source": f"L4_video:{UNWHITELISTED_UID} nickname={FAKE_NICK}",
        "diff_detail_json": "{}", "created_at": GOLDEN_TS,
    })
    insert_row(golden_conn, "schema_drift_log", {
        "snapshot_id": "cn-golden-20260101T000000Z", "table_name": "entity_mechanics", "drift_kind": "new_key",
        "field_path": "source_meta.creator", "sample_value": f"https://space.bilibili.com/{uid} creator: {FAKE_NICK}",
        "created_at": GOLDEN_TS,
    })
    insert_row(golden_conn, "manual_overrides", {
        "override_id": "ovr_stale_for_report", "target_table": "operators", "target_key": "char_291_aglina",
        "override_mode": "merge", "patch_payload_json": "{}", "watch_entity_hash": "outdated",
        "reason": "r", "author": FAKE_NICK, "updated_at": GOLDEN_TS,
    })

    report = generate_audit_report(golden_conn)
    md = format_audit_report_markdown(report)
    dumped = json.dumps(report, ensure_ascii=False)

    assert report["gate_status"]["overall"] == "failed"
    assert set(report["gate_status"]["failed_gates"]) == {GATE_PRIVACY, "diff_and_conflict_audit"}
    assert report["conflicts"]["open_total"] == 2
    assert "ovr_stale_for_report" in md and "mech_unlisted_for_report" in md

    for blob in (md, dumped):
        assert FAKE_NICK not in blob
        assert "source_uid\":" not in blob
        assert "space.bilibili.com" not in blob
        for u in _all_uids() | {UNWHITELISTED_UID}:
            assert not re.search(rf"(?<!\d){u}(?!\d)", blob), "raw UID leaked into public report"
    assert "[REDACTED_UID]" in md


def test_audit_report_keys_contain_no_identity_fields(golden_conn):
    report = generate_audit_report(golden_conn)

    def walk(v):
        if isinstance(v, dict):
            for k, x in v.items():
                assert k.lower() not in FORBIDDEN_L4_IDENTITY_KEYS | {"source_uid", "author"}, k
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    walk(report)


# ============================================================================
# Self-audit: QA sources never hard-code registry UIDs or identity strings
# ============================================================================


def test_qa_sources_do_not_hardcode_registry_uids():
    uids = _all_uids()
    files = list((PROJECT_ROOT / "pipelines" / "qa").glob("*.py")) + list((PROJECT_ROOT / "tests" / "golden").glob("*.py"))
    assert files
    for f in files:
        text = f.read_text(encoding="utf-8")
        for u in uids:
            assert not re.search(rf"(?<!\d){u}(?!\d)", text), f"{f.name} hard-codes a registry UID"
