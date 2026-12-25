"""Unified end-to-end sync & build orchestrator for AKMujica (ADD v1.1).

Coordinates:
  1. SQLite schema initialization & glossary seeding
  2. Track A: L1 Official Gamedata incremental fetch & ingest (+ target high-difficulty level files)
  3. Track C: L3 PRTS Wiki compliant (<= 1 req/s) targeted sync & AST parse + Penguin Stats drop rates
  4. Fusion: Community aliases, L5 Git-versioned manual overrides, anti-rot propagation, reconciler, FTS5 rebuild
  5. QA: 4-Gate quality verification, snapshot promotion, and de-sensitized Markdown/JSON audit report
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from pathlib import Path
from typing import Any, Iterable

from akmujica.config import DATA_DIR, DEFAULT_DB_PATH, OVERRIDES_DIR, load_upstreams
from akmujica.db import (
    create_snapshot,
    db_session,
    init_db,
    rebuild_fts_index,
    update_snapshot_status,
)
from akmujica.hashing import make_snapshot_id
from pipelines.fusion.aliases import seed_community_aliases
from pipelines.fusion.lifecycle import propagate_upstream_changes
from pipelines.fusion.overrides import apply_manual_overrides
from pipelines.fusion.reconciler import reconcile_sources
from pipelines.l1_gamedata.fetcher import L1GamedataFetcher, resolve_local_layout
from pipelines.l1_gamedata.ingestor import ingest_l1_directory
from pipelines.l1_gamedata.levels import ingest_level_files
from pipelines.l3_wiki.client import MediaWikiClient, archive_revisions
from pipelines.l3_wiki.penguin_client import sync_drop_rates
from pipelines.l3_wiki.prts_parser import reparse_raw_prts_documents
from pipelines.qa.audit_report import format_audit_report_markdown, generate_audit_report
from pipelines.qa.gates import evaluate_snapshot_promotion, run_quality_gates

DEFAULT_PRTS_GOLDEN_PAGES = [
    "玛恩纳",
    "维什戴尔",
    "塑心",
    "逻各斯",
    "凯尔希",
    "安洁莉娜",
    "鸿雪",
    "多萝西",
]


def _select_interesting_level_ids(conn: sqlite3.Connection, max_levels: int = 12) -> list[str]:
    """Select Crisis Contract v2 maps (always) + representative high-difficulty / boss level_ids.

    Crisis v2 stages (``stage_type = 'CRISIS_V2'``) are always included and do not count towards
    ``max_levels``; the benchmark set is capped at ``max_levels``.
    """
    crisis: list[str] = []
    try:
        for row in conn.execute(
            "SELECT level_id FROM stages WHERE stage_type = 'CRISIS_V2' AND level_id IS NOT NULL AND level_id != '' "
            "ORDER BY stage_id"
        ):
            lid = str(row["level_id"]).strip()
            if lid and lid not in crisis:
                crisis.append(lid)
    except sqlite3.Error:
        crisis = []
    candidates: list[str] = []
    queries = [
        # Hard / Hell stages (H7-4, H8-4, H11-4, H12-4, etc.)
        "SELECT level_id FROM stages WHERE code IN ('H7-4','H8-4','H10-3','H11-4','H12-4','H13-4','H14-4','7-18','JT8-3','10-17','12-20','14-21') AND level_id IS NOT NULL AND level_id != ''",
        # Fallback: any hard or boss stage with level_id
        "SELECT level_id FROM stages WHERE (code LIKE 'H%-%' OR stage_type = 'MAIN') AND level_id IS NOT NULL AND level_id != '' LIMIT 20",
    ]
    seen: set[str] = set(crisis)
    for sql in queries:
        for row in conn.execute(sql):
            lid = str(row["level_id"]).strip()
            if lid and lid not in seen:
                seen.add(lid)
                candidates.append(lid)
            if len(candidates) >= max_levels:
                return crisis + candidates
    return crisis + candidates


def run_full_sync(
    db_path: Path | str = DEFAULT_DB_PATH,
    cache_dir: Path | str | None = None,
    server: str = "CN",
    source_dir: Path | str | None = None,
    enable_l1: bool = True,
    enable_levels: bool = True,
    max_levels: int = 12,
    enable_prts: bool = True,
    prts_titles: Iterable[str] | None = None,
    enable_penguin: bool = True,
    overrides_dir: Path | str | None = None,
    promote_snapshot: bool = True,
    report_dir: Path | str | None = None,
) -> dict[str, Any]:
    """Run an end-to-end AKMujica database build/sync and return structured summary."""
    db_file = Path(db_path)
    l1_cache = Path(cache_dir) if cache_dir else (DATA_DIR / "upstream" / f"gamedata_{server.lower()}")
    l5_dir = Path(overrides_dir) if overrides_dir else OVERRIDES_DIR
    out_report_dir = Path(report_dir) if report_dir else DATA_DIR

    init_db(db_file, seed_glossary=True)
    summary: dict[str, Any] = {
        "db_path": str(db_file),
        "server": server.upper(),
        "l1": None,
        "levels": None,
        "prts": None,
        "penguin": None,
        "fusion": {},
        "fts_rows": 0,
        "gates": None,
        "snapshot_status": None,
    }

    snapshot_id = make_snapshot_id(server=server.upper())
    summary["snapshot_id"] = snapshot_id

    with db_session(db_file) as conn:
        create_snapshot(conn, server=server.upper(), snapshot_id=snapshot_id, status="running")

        # 1. Track A: L1 Official Gamedata
        fetched_root: Path | None = None
        if enable_l1:
            local_src = Path(source_dir) if source_dir else None
            with L1GamedataFetcher(l1_cache, server=server.upper()) as fetcher:
                fetched = fetcher.fetch(source_dir=local_src)
                fetched_root = fetched.root_dir
                l1_ingest = ingest_l1_directory(
                    conn,
                    fetched.root_dir,
                    snapshot_id=snapshot_id,
                    server=server.upper(),
                    upstream_commit=fetched.commit,
                    ingest_levels=False,
                )
                summary["l1"] = {
                    "commit": fetched.commit,
                    "data_version": fetched.data_version,
                    "source_used": fetched.source_name,
                    "downloaded_files": len(fetched.downloaded),
                    "skipped_files": len(fetched.skipped),
                    "ingest": l1_ingest,
                }

                # Optional targeted high-difficulty level JSONs for real stage_enemy_overrides
                if enable_levels and local_src is None:
                    level_ids = _select_interesting_level_ids(conn, max_levels=max_levels)
                    if level_ids:
                        lvl_fetched = fetcher.fetch(level_ids=level_ids)
                        levels_dir = resolve_local_layout(lvl_fetched.root_dir, server.upper()).levels_dir
                        if levels_dir is not None and levels_dir.exists():
                            summary["levels"] = ingest_level_files(conn, levels_dir, snapshot_id=snapshot_id)
                elif enable_levels and fetched_root is not None:
                    levels_dir = resolve_local_layout(fetched_root, server.upper()).levels_dir
                    if levels_dir is not None and levels_dir.exists():
                        summary["levels"] = ingest_level_files(conn, levels_dir, snapshot_id=snapshot_id)

        # 2. Track C: L3 PRTS Wiki compliant targeted sync (<= 1 req/s)
        if enable_prts:
            titles = list(prts_titles) if prts_titles is not None else list(DEFAULT_PRTS_GOLDEN_PAGES)
            try:
                with MediaWikiClient.for_site("prts") as wiki:
                    revisions = wiki.fetch_page_revisions(titles, batch_size=20)
                archived = archive_revisions(conn, snapshot_id, "prts_wiki", revisions)
                parsed = reparse_raw_prts_documents(conn)
                summary["prts"] = {
                    "requested_titles": len(titles),
                    "fetched_revisions": len(revisions),
                    "archived_docs": len(archived),
                    "parsed": parsed,
                }
            except Exception as exc:  # pragma: no cover - network degraded fallback
                summary["prts"] = {"error": str(exc)}

        # 3. Track C: L3 Penguin Statistics drop rates
        if enable_penguin:
            try:
                summary["penguin"] = sync_drop_rates(conn, server=server.upper())
            except Exception as exc:  # pragma: no cover - network degraded fallback
                summary["penguin"] = {"error": str(exc)}

        # 4. Fusion: Aliases -> L5 Manual Overrides -> Anti-Rot -> Reconciler -> FTS5
        alias_count = seed_community_aliases(conn)
        override_stats = apply_manual_overrides(conn, overrides_dir=l5_dir)
        anti_rot_count = propagate_upstream_changes(conn, snapshot_id)
        reconcile_stats = reconcile_sources(conn, snapshot_id)
        fts_rows = rebuild_fts_index(conn)

        summary["fusion"] = {
            "community_aliases_seeded": alias_count,
            "overrides": override_stats,
            "anti_rot_flagged": anti_rot_count,
            "reconcile": reconcile_stats,
        }
        summary["fts_rows"] = fts_rows

        # 5. QA Gates & Snapshot Promotion & Audit Report
        gate_report = run_quality_gates(conn, snapshot_id=snapshot_id)
        summary["gates"] = gate_report.to_dict()
        if promote_snapshot:
            final_status = evaluate_snapshot_promotion(conn, snapshot_id, update_status=True)
            if final_status == "passed":
                update_snapshot_status(conn, snapshot_id, "published")
                final_status = "published"
            summary["snapshot_status"] = final_status
        else:
            summary["snapshot_status"] = "passed" if gate_report.passed else "failed"

        audit = generate_audit_report(conn, snapshot_id=snapshot_id)
        audit_md = format_audit_report_markdown(audit)
        out_report_dir.mkdir(parents=True, exist_ok=True)
        (out_report_dir / "audit_report.json").write_text(
            json.dumps(audit, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        (out_report_dir / "audit_report.md").write_text(audit_md, encoding="utf-8")
        summary["audit_report_md"] = str(out_report_dir / "audit_report.md")
        summary["audit_report_json"] = str(out_report_dir / "audit_report.json")

    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="AKMujica unified ETL & QA sync runner")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    parser.add_argument("--server", default="CN")
    parser.add_argument("--source-dir", type=Path, default=None, help="Offline L1 gamedata directory")
    parser.add_argument("--skip-l1", action="store_true")
    parser.add_argument("--skip-levels", action="store_true")
    parser.add_argument("--max-levels", type=int, default=12)
    parser.add_argument("--skip-prts", action="store_true")
    parser.add_argument("--skip-penguin", action="store_true")
    args = parser.parse_args(argv)

    result = run_full_sync(
        db_path=args.db,
        server=args.server,
        source_dir=args.source_dir,
        enable_l1=not args.skip_l1,
        enable_levels=not args.skip_levels,
        max_levels=args.max_levels,
        enable_prts=not args.skip_prts,
        enable_penguin=not args.skip_penguin,
    )
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["gates"]["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
