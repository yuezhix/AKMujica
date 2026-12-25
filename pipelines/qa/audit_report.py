"""Daily dark-change / conflict / schema-drift / gate-status audit report (ADD v1.1 §7.1 #4, §7.2).

STRICT DE-SENSITIZATION: the report dict and its Markdown rendering never contain
``source_uid`` values, whitelisted L4 UIDs, creator identity keys, override authors,
or Bilibili profile URLs. All free-text fields pass through :func:`redact_text`.
"""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from typing import Any

from akmujica.config import FORBIDDEN_L4_IDENTITY_KEYS
from akmujica.hashing import utc_now_iso
from pipelines.qa.gates import (
    GATE_ORDER,
    audit_video_sources_yaml,
    find_stale_overrides,
    resolve_snapshot_id,
    run_quality_gates,
)

REPORT_VERSION = "1.0"
REDACTED_UID = "[REDACTED_UID]"
REDACTED = "[REDACTED]"
MAX_ITEMS = 100
MAX_SAMPLE_LEN = 120

_GENERIC_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"(?:https?://)?space\.bilibili\.com/[^\s|)\]]*", re.IGNORECASE), "[REDACTED_URL]"),
    (re.compile(r"(?i)\b(source_uid|mid|uid)\b(\s*[:=]\s*[\"']?)\d+"), r"\1\2" + REDACTED_UID),
    (
        re.compile(
            r"(?i)[\"']?\b(" + "|".join(sorted(FORBIDDEN_L4_IDENTITY_KEYS, key=len, reverse=True)) + r")\b[\"']?\s*[:=]\s*(?!\[REDACTED)[\"']?[^,;}\]\s\"']+[\"']?"
        ),
        r"\1=" + REDACTED,
    ),
)


def redact_text(value: Any, uids: set[str] | frozenset[str] = frozenset()) -> str:
    """Remove whitelisted UIDs, bilibili profile URLs, uid=... and identity key/value pairs."""
    text = "" if value is None else str(value)
    for pattern, repl in _GENERIC_PATTERNS:
        text = pattern.sub(repl, text)
    for uid in sorted(uids, key=len, reverse=True):
        if uid:
            text = re.sub(rf"(?<!\d){re.escape(uid)}(?!\d)", REDACTED_UID, text)
    return text


def _truncate(text: str, limit: int = MAX_SAMPLE_LEN) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _field_names(field_diffs_json: str | None) -> list[str]:
    if not field_diffs_json:
        return []
    try:
        parsed = json.loads(field_diffs_json)
    except (TypeError, ValueError):
        return ["<unparseable>"]
    if isinstance(parsed, dict):
        return sorted(str(k) for k in parsed.keys() if str(k).lower() not in FORBIDDEN_L4_IDENTITY_KEYS)
    if isinstance(parsed, list):
        names = []
        for item in parsed:
            if isinstance(item, dict) and "field" in item:
                names.append(str(item["field"]))
        return sorted(set(names))
    return []


def _snapshot_info(conn: sqlite3.Connection, snapshot_id: str | None) -> dict[str, Any] | None:
    if not snapshot_id:
        return None
    row = conn.execute(
        """
        SELECT snapshot_id, server, game_data_version, upstream_commit, status, created_at
        FROM sync_snapshots WHERE snapshot_id = ?
        """,
        (snapshot_id,),
    ).fetchone()
    if row is None:
        return {"snapshot_id": snapshot_id, "status": "unknown"}
    keys = ("snapshot_id", "server", "game_data_version", "upstream_commit", "status", "created_at")
    return dict(zip(keys, tuple(row)))


def generate_audit_report(
    conn: sqlite3.Connection,
    snapshot_id: str | None = None,
    video_sources_path: Path | None = None,
) -> dict[str, Any]:
    """Build a JSON-serializable, de-sensitized audit report for ``snapshot_id`` (latest if omitted)."""
    sid = resolve_snapshot_id(conn, snapshot_id)
    _, _, uids = audit_video_sources_yaml(video_sources_path)
    # Also redact any UID that exists in the DB (whitelisted or not) -- never echo raw UIDs.
    uids = set(uids) | {
        str(r[0]).strip()
        for r in conn.execute("SELECT DISTINCT source_uid FROM entity_mechanics WHERE source_uid IS NOT NULL")
        if str(r[0]).strip()
    }

    def red(v: Any) -> str:
        return redact_text(v, uids)

    gate_report = run_quality_gates(conn, sid, video_sources_path)
    gates = []
    for g in gate_report.gates:
        gates.append(
            {
                "gate": g.name,
                "passed": g.passed,
                "error_count": len(g.errors),
                "warning_count": len(g.warnings),
                "errors": [red(e) for e in g.errors],
                "warnings": [red(w) for w in g.warnings[:MAX_ITEMS]],
            }
        )

    # --- Dark changes (undocumented L1 adjustments) ---
    params: tuple[Any, ...] = ()
    where = "WHERE is_undocumented_change = 1"
    if sid:
        where += " AND snapshot_id = ?"
        params = (sid,)
    diff_rows = conn.execute(
        f"""
        SELECT entity_type, entity_id, change_type, field_diffs_json, created_at
        FROM entity_diff_log {where} ORDER BY diff_id
        """,
        params,
    ).fetchall()
    dark_by_type: dict[str, int] = {}
    dark_items = []
    for entity_type, entity_id, change_type, field_diffs_json, created_at in (tuple(r) for r in diff_rows):
        dark_by_type[entity_type] = dark_by_type.get(entity_type, 0) + 1
        if len(dark_items) < MAX_ITEMS:
            dark_items.append(
                {
                    "entity_type": red(entity_type),
                    "entity_id": red(entity_id),
                    "change_type": change_type,
                    "fields": [red(f) for f in _field_names(field_diffs_json)],
                    "created_at": created_at,
                }
            )
    all_diff_count = conn.execute(
        "SELECT COUNT(*) FROM entity_diff_log" + (" WHERE snapshot_id = ?" if sid else ""), (sid,) if sid else ()
    ).fetchone()[0]

    # --- Open conflicts ---
    conflict_rows = conn.execute(
        """
        SELECT conflict_id, entity_type, entity_id, sub_id, conflict_type, left_source, right_source, created_at
        FROM conflict_queue WHERE resolution_status = 'open' ORDER BY conflict_id
        """
    ).fetchall()
    conflicts_by_type: dict[str, int] = {}
    conflict_items = []
    for cid, etype, eid, sub_id, ctype, left, right, created_at in (tuple(r) for r in conflict_rows):
        conflicts_by_type[ctype] = conflicts_by_type.get(ctype, 0) + 1
        if len(conflict_items) < MAX_ITEMS:
            conflict_items.append(
                {
                    "conflict_id": cid,
                    "entity_type": red(etype),
                    "entity_id": red(eid),
                    "sub_id": red(sub_id) if sub_id is not None else None,
                    "conflict_type": ctype,
                    "left_source": _truncate(red(left)),
                    "right_source": _truncate(red(right)),
                    "created_at": created_at,
                }
            )

    # --- Stale overrides (no author / identity fields) ---
    stale_items = [{k: (red(v) if isinstance(v, str) else v) for k, v in s.items()} for s in find_stale_overrides(conn)]

    # --- Schema drift ---
    drift_sql = "SELECT table_name, drift_kind, field_path, sample_value FROM schema_drift_log"
    drift_rows = conn.execute(
        drift_sql + (" WHERE snapshot_id = ?" if sid else "") + " ORDER BY drift_id", (sid,) if sid else ()
    ).fetchall()
    drift_by_table: dict[str, int] = {}
    drift_items = []
    for table_name, drift_kind, field_path, sample in (tuple(r) for r in drift_rows):
        drift_by_table[table_name] = drift_by_table.get(table_name, 0) + 1
        if len(drift_items) < MAX_ITEMS:
            drift_items.append(
                {
                    "table_name": table_name,
                    "drift_kind": red(drift_kind),
                    "field_path": red(field_path),
                    "sample_value": _truncate(red(sample)) if sample is not None else None,
                }
            )

    # --- Coverage counters ---
    entity_counts = {}
    for table in ("operators", "summons", "enemies", "stages", "stage_enemy_overrides", "items", "entity_mechanics"):
        entity_counts[table] = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    mechanics_by_layer = {
        r[0]: r[1]
        for r in conn.execute(
            "SELECT source_layer, COUNT(*) FROM entity_mechanics GROUP BY source_layer ORDER BY source_layer"
        )
    }

    return {
        "report_version": REPORT_VERSION,
        "generated_at": utc_now_iso(),
        "snapshot": _snapshot_info(conn, sid),
        "gate_status": {
            "overall": gate_report.status,
            "failed_gates": gate_report.failed_gates,
            "gates": gates,
        },
        "dark_changes": {
            "total_diffs": all_diff_count,
            "undocumented_total": len(diff_rows),
            "by_entity_type": dark_by_type,
            "items": dark_items,
        },
        "conflicts": {
            "open_total": len(conflict_rows),
            "by_type": conflicts_by_type,
            "items": conflict_items,
        },
        "stale_overrides": {"total": len(stale_items), "items": stale_items[:MAX_ITEMS]},
        "schema_drift": {
            "total": len(drift_rows),
            "by_table": drift_by_table,
            "items": drift_items,
        },
        "coverage": {"entity_counts": entity_counts, "mechanics_by_layer": mechanics_by_layer},
        "privacy": {
            "desensitized": True,
            "policy": "No creator identity strings, raw UIDs, override authors or profile URLs are included.",
        },
    }


def _md_cell(value: Any) -> str:
    text = "" if value is None else str(value)
    return redact_text(text).replace("|", "\\|").replace("\n", " ")


def format_audit_report_markdown(report: dict[str, Any]) -> str:
    """Render a public, de-sensitized Markdown daily report."""
    lines: list[str] = []
    snap = report.get("snapshot") or {}
    gate_status = report.get("gate_status", {})
    overall = gate_status.get("overall", "unknown")
    badge = "✅ PASSED" if overall == "passed" else "❌ FAILED" if overall == "failed" else overall

    lines.append("# AKMujica 每日审计报告 (Daily Audit Report)")
    lines.append("")
    lines.append(f"- 生成时间 Generated: `{_md_cell(report.get('generated_at'))}`")
    lines.append(f"- 快照 Snapshot: `{_md_cell(snap.get('snapshot_id') or 'N/A')}`")
    if snap.get("game_data_version"):
        lines.append(f"- 数据版本 Data version: `{_md_cell(snap.get('game_data_version'))}`")
    if snap.get("status"):
        lines.append(f"- 快照状态 Snapshot status: `{_md_cell(snap.get('status'))}`")
    lines.append(f"- 门禁总结论 Gate verdict: **{badge}**")
    lines.append("")

    lines.append("## 1. 质量门禁 Quality Gates")
    lines.append("")
    lines.append("| Gate | Result | Errors | Warnings |")
    lines.append("| :--- | :--- | ---: | ---: |")
    gates = {g["gate"]: g for g in gate_status.get("gates", [])}
    ordered = [gates[n] for n in GATE_ORDER if n in gates] + [g for n, g in gates.items() if n not in GATE_ORDER]
    for g in ordered:
        lines.append(
            f"| `{_md_cell(g['gate'])}` | {'PASS' if g['passed'] else 'FAIL'} | {g['error_count']} | {g['warning_count']} |"
        )
    for g in ordered:
        if g["errors"]:
            lines.append("")
            lines.append(f"**{_md_cell(g['gate'])} errors:**")
            for e in g["errors"]:
                lines.append(f"- {_md_cell(e)}")
    lines.append("")

    dark = report.get("dark_changes", {})
    lines.append("## 2. 暗改摘要 Undocumented L1 Changes")
    lines.append("")
    lines.append(f"本快照共 {dark.get('total_diffs', 0)} 条实体变更，其中未公告数值调整 **{dark.get('undocumented_total', 0)}** 条。")
    if dark.get("items"):
        lines.append("")
        lines.append("| Entity Type | Entity ID | Change | Fields |")
        lines.append("| :--- | :--- | :--- | :--- |")
        for it in dark["items"]:
            lines.append(
                f"| {_md_cell(it['entity_type'])} | `{_md_cell(it['entity_id'])}` | {_md_cell(it['change_type'])} | "
                f"{_md_cell(', '.join(it['fields']))} |"
            )
    lines.append("")

    conflicts = report.get("conflicts", {})
    lines.append("## 3. 冲突队列 Open Conflicts")
    lines.append("")
    lines.append(f"待处理冲突 **{conflicts.get('open_total', 0)}** 条。")
    if conflicts.get("by_type"):
        lines.append("")
        for ctype, n in sorted(conflicts["by_type"].items()):
            lines.append(f"- `{_md_cell(ctype)}`: {n}")
    if conflicts.get("items"):
        lines.append("")
        lines.append("| # | Type | Entity | Sub | Left | Right |")
        lines.append("| ---: | :--- | :--- | :--- | :--- | :--- |")
        for it in conflicts["items"]:
            lines.append(
                f"| {it['conflict_id']} | {_md_cell(it['conflict_type'])} | {_md_cell(it['entity_type'])}:`{_md_cell(it['entity_id'])}` | "
                f"{_md_cell(it.get('sub_id') or '')} | {_md_cell(it['left_source'])} | {_md_cell(it['right_source'])} |"
            )
    lines.append("")

    stale = report.get("stale_overrides", {})
    lines.append("## 4. 过期人工覆写 Stale Overrides")
    lines.append("")
    lines.append(f"需复核的 L5 覆写 **{stale.get('total', 0)}** 条。")
    for it in stale.get("items", []):
        label = it.get("override_id") or f"conflict#{it.get('conflict_id')}"
        target = it.get("target_table") or it.get("entity_type") or ""
        key = it.get("target_key") or it.get("entity_id") or ""
        lines.append(f"- `{_md_cell(label)}` → {_md_cell(target)}:`{_md_cell(key)}` ({_md_cell(it.get('reason') or it.get('source'))})")
    lines.append("")

    drift = report.get("schema_drift", {})
    lines.append("## 5. Schema 漂移 Schema Drift")
    lines.append("")
    lines.append(f"漂移记录 **{drift.get('total', 0)}** 条（非破坏性入库，原始字段保存在 raw_json）。")
    if drift.get("items"):
        lines.append("")
        lines.append("| Table | Kind | Field Path | Sample |")
        lines.append("| :--- | :--- | :--- | :--- |")
        for it in drift["items"]:
            lines.append(
                f"| {_md_cell(it['table_name'])} | {_md_cell(it['drift_kind'])} | `{_md_cell(it['field_path'])}` | "
                f"{_md_cell(it.get('sample_value') or '')} |"
            )
    lines.append("")

    coverage = report.get("coverage", {})
    if coverage:
        lines.append("## 6. 覆盖统计 Coverage")
        lines.append("")
        for table, n in coverage.get("entity_counts", {}).items():
            lines.append(f"- {table}: {n}")
        layers = coverage.get("mechanics_by_layer", {})
        if layers:
            lines.append("- mechanics by layer: " + ", ".join(f"{k}={v}" for k, v in sorted(layers.items())))
        lines.append("")

    lines.append("---")
    lines.append("_本报告已去敏处理：不含任何视频情报源身份标识或后台溯源 ID；PRTS 内容遵循 CC BY-NC-SA 4.0。_")
    return "\n".join(lines) + "\n"


__all__ = ["generate_audit_report", "format_audit_report_markdown", "redact_text"]
