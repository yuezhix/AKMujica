"""SQLite connection, schema initialization, provenance helpers, and FTS5 indexing."""

from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from akmujica.config import DEFAULT_DB_PATH, SCHEMAS_DIR, load_glossary_rules
from akmujica.hashing import canonical_json, make_doc_id, make_snapshot_id, sha256_text, utc_now_iso


def connect_db(db_path: Path | str = DEFAULT_DB_PATH) -> sqlite3.Connection:
    path = Path(db_path)
    if str(db_path) != ":memory:":
        path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    if str(db_path) != ":memory:":
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
    return conn


@contextmanager
def db_session(db_path: Path | str = DEFAULT_DB_PATH) -> Iterator[sqlite3.Connection]:
    conn = connect_db(db_path)
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db(db_path: Path | str = DEFAULT_DB_PATH, seed_glossary: bool = True) -> Path:
    """Apply all SQLite migrations in schemas/sqlite/ and optionally seed mechanic_glossary.

    Safe on pre-existing databases: ``CREATE ... IF NOT EXISTS`` scripts add new tables and
    :func:`apply_schema_upgrades` adds missing columns in place (no data is wiped).
    """
    sql_dir = SCHEMAS_DIR / "sqlite"
    sql_files = sorted(sql_dir.glob("*.sql"))
    if not sql_files:
        raise FileNotFoundError(f"No SQLite migration scripts found in {sql_dir}")
    with db_session(db_path) as conn:
        for sql_file in sql_files:
            conn.executescript(sql_file.read_text(encoding="utf-8"))
        apply_schema_upgrades(conn)
        if seed_glossary:
            seed_mechanic_glossary(conn)
    return Path(db_path)


# Columns added after v1.1. Each entry is (column, SQLite column definition); definitions must be
# legal for ``ALTER TABLE ... ADD COLUMN`` (NOT NULL only together with a constant DEFAULT).
SCHEMA_COLUMN_UPGRADES: dict[str, tuple[tuple[str, str], ...]] = {
    "summons": (("position", "TEXT"),),
    "stages": (
        ("move_multiplier", "REAL NOT NULL DEFAULT 0.5"),
        ("map_data_json", "TEXT"),
        ("routes_json", "TEXT"),
        ("waves_json", "TEXT"),
    ),
}


def table_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]


def apply_schema_upgrades(conn: sqlite3.Connection) -> list[str]:
    """Idempotently ``ALTER TABLE ADD COLUMN`` every missing post-v1.1 column.

    Returns the list of ``table.column`` names that were added (empty when already current).
    Tables that do not exist yet are skipped (the init script creates them complete).
    """
    added: list[str] = []
    for table, columns in SCHEMA_COLUMN_UPGRADES.items():
        existing = set(table_columns(conn, table))
        if not existing:
            continue
        for column, definition in columns:
            if column in existing:
                continue
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")
            added.append(f"{table}.{column}")
    return added


def seed_mechanic_glossary(conn: sqlite3.Connection) -> int:
    cfg = load_glossary_rules()
    now = utc_now_iso()
    count = 0
    for item in cfg.glossary:
        conn.execute(
            """
            INSERT INTO mechanic_glossary (
                mechanic_code, name_zh, name_en, category, state_machine_key,
                definition_zh, formula_expr, source_url, source_revid, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(mechanic_code) DO UPDATE SET
                name_zh = excluded.name_zh,
                name_en = excluded.name_en,
                category = excluded.category,
                state_machine_key = excluded.state_machine_key,
                definition_zh = excluded.definition_zh,
                formula_expr = excluded.formula_expr,
                source_url = COALESCE(excluded.source_url, mechanic_glossary.source_url),
                source_revid = COALESCE(excluded.source_revid, mechanic_glossary.source_revid),
                updated_at = excluded.updated_at
            """,
            (
                item.mechanic_code,
                item.name_zh,
                item.name_en,
                item.category,
                item.state_machine_key,
                item.definition_zh,
                item.formula_expr,
                item.source_url,
                item.source_revid,
                now,
            ),
        )
        count += 1
    return count


def create_snapshot(
    conn: sqlite3.Connection,
    server: str = "CN",
    game_data_version: str | None = None,
    upstream_commit: str | None = None,
    prts_rc_cursor: str | None = None,
    terra_rc_cursor: str | None = None,
    snapshot_id: str | None = None,
    status: str = "running",
) -> str:
    sid = snapshot_id or make_snapshot_id(server=server)
    conn.execute(
        """
        INSERT INTO sync_snapshots (
            snapshot_id, server, game_data_version, upstream_commit,
            prts_rc_cursor, terra_rc_cursor, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(snapshot_id) DO UPDATE SET
            game_data_version = COALESCE(excluded.game_data_version, sync_snapshots.game_data_version),
            upstream_commit = COALESCE(excluded.upstream_commit, sync_snapshots.upstream_commit),
            prts_rc_cursor = COALESCE(excluded.prts_rc_cursor, sync_snapshots.prts_rc_cursor),
            terra_rc_cursor = COALESCE(excluded.terra_rc_cursor, sync_snapshots.terra_rc_cursor),
            status = excluded.status
        """,
        (
            sid,
            server,
            game_data_version,
            upstream_commit,
            prts_rc_cursor,
            terra_rc_cursor,
            status,
            utc_now_iso(),
        ),
    )
    return sid


def update_snapshot_status(
    conn: sqlite3.Connection,
    snapshot_id: str,
    status: str,
    prts_rc_cursor: str | None = None,
    terra_rc_cursor: str | None = None,
) -> None:
    conn.execute(
        """
        UPDATE sync_snapshots
        SET status = ?,
            prts_rc_cursor = COALESCE(?, prts_rc_cursor),
            terra_rc_cursor = COALESCE(?, terra_rc_cursor)
        WHERE snapshot_id = ?
        """,
        (status, prts_rc_cursor, terra_rc_cursor, snapshot_id),
    )


def record_raw_document(
    conn: sqlite3.Connection,
    snapshot_id: str,
    source_type: str,
    source_key: str,
    rev_id: str,
    raw_payload: str,
) -> str:
    doc_id = make_doc_id(source_type, source_key, rev_id)
    content_hash = sha256_text(raw_payload)
    conn.execute(
        """
        INSERT OR IGNORE INTO raw_documents (
            doc_id, snapshot_id, source_type, source_key, rev_id,
            content_hash, raw_payload, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (doc_id, snapshot_id, source_type, source_key, rev_id, content_hash, raw_payload, utc_now_iso()),
    )
    return doc_id


def log_entity_diff(
    conn: sqlite3.Connection,
    snapshot_id: str,
    entity_type: str,
    entity_id: str,
    change_type: str,
    field_diffs: dict[str, Any],
    is_undocumented_change: bool = False,
) -> None:
    conn.execute(
        """
        INSERT INTO entity_diff_log (
            snapshot_id, entity_type, entity_id, change_type,
            field_diffs_json, is_undocumented_change, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (
            snapshot_id,
            entity_type,
            entity_id,
            change_type,
            canonical_json(field_diffs),
            1 if is_undocumented_change else 0,
            utc_now_iso(),
        ),
    )


def rebuild_fts_index(conn: sqlite3.Connection) -> int:
    """Rebuild FTS5 search index from operators, enemies, stages, relics, glossary, and active public mechanics."""
    conn.execute("DELETE FROM fts_search_index;")

    alias_map: dict[tuple[str, str], list[str]] = {}
    for row in conn.execute("SELECT entity_type, entity_id, alias FROM entity_aliases"):
        alias_map.setdefault((row["entity_type"], row["entity_id"]), []).append(row["alias"])

    inserted = 0

    for row in conn.execute(
        "SELECT char_id, name_zh, name_en, appellation, profession, sub_profession_id, tag_list_json FROM operators"
    ):
        aliases = " ".join(alias_map.get(("operator", row["char_id"]), []))
        title = " ".join(x for x in (row["name_zh"], row["name_en"], row["appellation"]) if x)
        tags = " ".join(json.loads(row["tag_list_json"] or "[]"))
        body = f"{row['profession']} {row['sub_profession_id']} {tags}"
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("operator", row["char_id"], "general", title, aliases, body, tags),
        )
        inserted += 1

    for row in conn.execute("SELECT enemy_id, name_zh, enemy_level, race_json FROM enemies"):
        aliases = " ".join(alias_map.get(("enemy", row["enemy_id"]), []))
        parsed_race = json.loads(row["race_json"]) if row["race_json"] else None
        if isinstance(parsed_race, list):
            races = " ".join(str(x) for x in parsed_race if x is not None)
        elif isinstance(parsed_race, str):
            races = parsed_race
        else:
            races = ""
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("enemy", row["enemy_id"], "general", row["name_zh"], aliases, f"{row['enemy_level']} {races}", row["enemy_level"]),
        )
        inserted += 1

    for row in conn.execute("SELECT stage_id, code, name_zh, stage_type FROM stages"):
        aliases = " ".join(alias_map.get(("stage", row["stage_id"]), []))
        title = f"{row['code']} {row['name_zh']}".strip()
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("stage", row["stage_id"], "general", title, aliases, row["stage_type"] or "", row["code"]),
        )
        inserted += 1

    for row in conn.execute("SELECT relic_id, name_zh, usage, description FROM roguelike_relics"):
        aliases = " ".join(alias_map.get(("relic", row["relic_id"]), []))
        body = " ".join(x for x in (row["usage"], row["description"]) if x)
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("relic", row["relic_id"], "general", row["name_zh"], aliases, body, ""),
        )
        inserted += 1

    for row in conn.execute(
        "SELECT mechanic_code, name_zh, name_en, category, definition_zh, formula_expr FROM mechanic_glossary"
    ):
        title = " ".join(x for x in (row["mechanic_code"], row["name_zh"], row["name_en"]) if x)
        body = " ".join(x for x in (row["definition_zh"], row["formula_expr"]) if x)
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("glossary", row["mechanic_code"], "general", title, "", body, row["category"]),
        )
        inserted += 1

    for row in conn.execute(
        """
        SELECT mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind,
               tags_json, summary_zh, raw_excerpt
        FROM v_entity_mechanics_public
        """
    ):
        aliases = " ".join(alias_map.get((row["entity_type"], row["entity_id"]), []))
        tags = " ".join(json.loads(row["tags_json"] or "[]"))
        title = f"{row['entity_id']} {row['sub_id']} {row['mechanic_code'] or ''}".strip()
        body = f"{row['summary_zh']} {row['raw_excerpt']}"
        conn.execute(
            "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (row["entity_type"], row["entity_id"], row["sub_id"], title, aliases, body, tags),
        )
        inserted += 1

    return inserted
