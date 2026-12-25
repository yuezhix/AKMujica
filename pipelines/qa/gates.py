"""Automated 4-Gate Data Quality Suite (ADD v1.1 §7.1, §7.2).

Every candidate snapshot must pass all four gates before it may be promoted:

1. ``referential_integrity``  -- zero orphan child / mechanic records.
2. ``schema_drift_guard``     -- raw_json + JSON columns intact; drift surfaced non-destructively.
3. ``privacy_and_compliance`` -- L4 de-sensitization (YAML + DB + public views) and L3 CC BY-NC-SA attribution.
4. ``diff_and_conflict_audit``-- dark-change / open-conflict summary; stale L5 overrides block promotion.

PRIVACY: gate messages NEVER embed raw ``source_uid`` values or creator identity strings.
Offending records are referenced by ``mech_id`` / entry index / key name only, so a
GateReport can be rendered into public reports without leaking backend identifiers.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from akmujica.config import FORBIDDEN_L4_IDENTITY_KEYS, SOURCES_DIR, VideoSourcesRegistry, load_yaml, resolve_video_sources_path
from akmujica.hashing import utc_now_iso

GATE_REFERENTIAL_INTEGRITY = "referential_integrity"
GATE_SCHEMA_DRIFT = "schema_drift_guard"
GATE_PRIVACY = "privacy_and_compliance"
GATE_DIFF_CONFLICT = "diff_and_conflict_audit"
GATE_ORDER = (GATE_REFERENTIAL_INTEGRITY, GATE_SCHEMA_DRIFT, GATE_PRIVACY, GATE_DIFF_CONFLICT)

# De-sensitized L4 registry contract (ADD v1.1 §3.2): uid + group + priority + duties (+ scope_zh).
ALLOWED_VIDEO_SOURCE_KEYS = frozenset({"uid", "group", "priority", "duties", "scope_zh"})
ALLOWED_VIDEO_REGISTRY_TOP_KEYS = frozenset({"platform", "schema_version", "sources"})
MIN_VIDEO_SOURCE_ENTRIES = 15

PUBLIC_VIEWS = ("v_entity_mechanics_public", "v_operator_effective_profile", "v_stage_effective_enemies")
BACKEND_ONLY_COLUMNS = frozenset({"source_uid"})

# Child tables whose char_id must exist in operators.
OPERATOR_CHILD_TABLES = ("operator_skills", "operator_talents", "operator_modules", "operator_phases")

# entity_mechanics.entity_type -> (table, pk). Orphans are hard errors for the first three,
# warnings for summon/relic (these may be attached before their tables are populated).
MECHANIC_ENTITY_TABLES_STRICT = {
    "operator": ("operators", "char_id"),
    "enemy": ("enemies", "enemy_id"),
    "stage": ("stages", "stage_id"),
}
MECHANIC_ENTITY_TABLES_SOFT = {
    "summon": ("summons", "summon_id"),
    "relic": ("roguelike_relics", "relic_id"),
}

# Core entity tables preserving full upstream payloads in raw_json, with required non-blank fields.
CORE_ENTITY_TABLES: dict[str, dict[str, Any]] = {
    "operators": {"pk": "char_id", "required": ("char_id", "name_zh", "profession", "sub_profession_id", "position")},
    "summons": {"pk": "summon_id", "required": ("summon_id", "name_zh")},
    "enemies": {"pk": "enemy_id", "required": ("enemy_id", "name_zh", "enemy_level")},
    "stages": {"pk": "stage_id", "required": ("stage_id",)},
    "items": {"pk": "item_id", "required": ("item_id", "name_zh")},
    "roguelike_relics": {"pk": "relic_id", "required": ("relic_id", "name_zh")},
    "base_skills": {"pk": "buff_id", "required": ("buff_id", "buff_name")},
}
# Child tables whose *_json columns must also stay parseable.
JSON_CHILD_TABLES: dict[str, str] = {
    "operator_phases": "id",
    "operator_skills": "skill_id",
    "operator_talents": "id",
    "operator_modules": "equip_id",
    "stage_enemy_overrides": "id",
    "entity_mechanics": "mech_id",
}

MAX_LISTED_ITEMS = 50


# ============================================================================
# Report data structures
# ============================================================================


@dataclass
class GateResult:
    name: str
    passed: bool = True
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    metrics: dict[str, Any] = field(default_factory=dict)

    def error(self, message: str) -> None:
        self.errors.append(message)
        self.passed = False

    def warn(self, message: str) -> None:
        self.warnings.append(message)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class GateReport:
    snapshot_id: str | None
    gates: list[GateResult] = field(default_factory=list)
    generated_at: str = field(default_factory=utc_now_iso)

    @property
    def passed(self) -> bool:
        return all(g.passed for g in self.gates)

    @property
    def status(self) -> str:
        return "passed" if self.passed else "failed"

    def gate(self, name: str) -> GateResult:
        for g in self.gates:
            if g.name == name:
                return g
        raise KeyError(name)

    def __getitem__(self, name: str) -> GateResult:
        return self.gate(name)

    @property
    def failed_gates(self) -> list[str]:
        return [g.name for g in self.gates if not g.passed]

    def to_dict(self) -> dict[str, Any]:
        return {
            "snapshot_id": self.snapshot_id,
            "generated_at": self.generated_at,
            "passed": self.passed,
            "status": self.status,
            "failed_gates": self.failed_gates,
            "gates": [g.to_dict() for g in self.gates],
        }


# ============================================================================
# Helpers
# ============================================================================


def _table_exists(conn: sqlite3.Connection, name: str, kinds: tuple[str, ...] = ("table", "view")) -> bool:
    placeholders = ",".join("?" for _ in kinds)
    row = conn.execute(
        f"SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ({placeholders})", (name, *kinds)
    ).fetchone()
    return row is not None


def _columns(conn: sqlite3.Connection, name: str) -> list[str]:
    return [r[1] for r in conn.execute(f"PRAGMA table_info({name})").fetchall()]


def _rows(conn: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[tuple[Any, ...]]:
    return [tuple(r) for r in conn.execute(sql, params).fetchall()]


def _fmt_ids(ids: list[Any]) -> str:
    shown = [str(i) for i in ids[:10]]
    more = f" (+{len(ids) - 10} more)" if len(ids) > 10 else ""
    return ", ".join(shown) + more


def resolve_snapshot_id(conn: sqlite3.Connection, snapshot_id: str | None = None) -> str | None:
    """Return the given snapshot id, or the most recent snapshot when omitted (None if no snapshots)."""
    if snapshot_id:
        return snapshot_id
    if not _table_exists(conn, "sync_snapshots", ("table",)):
        return None
    row = conn.execute(
        "SELECT snapshot_id FROM sync_snapshots ORDER BY created_at DESC, snapshot_id DESC LIMIT 1"
    ).fetchone()
    return row[0] if row else None


def _iter_json_keys(value: Any) -> list[str]:
    keys: list[str] = []
    if isinstance(value, dict):
        for k, v in value.items():
            keys.append(str(k))
            keys.extend(_iter_json_keys(v))
    elif isinstance(value, list):
        for v in value:
            keys.extend(_iter_json_keys(v))
    return keys


def _forbidden_keys_in(value: Any) -> set[str]:
    return {k for k in _iter_json_keys(value) if k.lower() in FORBIDDEN_L4_IDENTITY_KEYS}


# ============================================================================
# Gate 1: Referential integrity
# ============================================================================


def check_referential_integrity(conn: sqlite3.Connection) -> GateResult:
    result = GateResult(GATE_REFERENTIAL_INTEGRITY)
    orphan_counts: dict[str, int] = {}

    for table in OPERATOR_CHILD_TABLES:
        pk = "skill_id" if table == "operator_skills" else "equip_id" if table == "operator_modules" else "id"
        rows = _rows(
            conn,
            f"""
            SELECT c.{pk}, c.char_id FROM {table} c
            LEFT JOIN operators o ON o.char_id = c.char_id
            WHERE o.char_id IS NULL
            ORDER BY c.{pk}
            """,
        )
        orphan_counts[table] = len(rows)
        if rows:
            result.error(
                f"{table}: {len(rows)} orphan row(s) referencing missing operators.char_id "
                f"[{_fmt_ids([f'{r[0]}->{r[1]}' for r in rows])}]"
            )

    for column, parent, parent_pk in (("stage_id", "stages", "stage_id"), ("enemy_id", "enemies", "enemy_id")):
        rows = _rows(
            conn,
            f"""
            SELECT c.id, c.{column} FROM stage_enemy_overrides c
            LEFT JOIN {parent} p ON p.{parent_pk} = c.{column}
            WHERE p.{parent_pk} IS NULL
            ORDER BY c.id
            """,
        )
        key = f"stage_enemy_overrides.{column}"
        orphan_counts[key] = len(rows)
        if rows:
            result.error(
                f"stage_enemy_overrides: {len(rows)} orphan row(s) referencing missing {parent}.{parent_pk} "
                f"[{_fmt_ids([f'#{r[0]}->{r[1]}' for r in rows])}]"
            )

    for entity_type, (parent, parent_pk) in {**MECHANIC_ENTITY_TABLES_STRICT, **MECHANIC_ENTITY_TABLES_SOFT}.items():
        rows = _rows(
            conn,
            f"""
            SELECT m.mech_id, m.entity_id FROM entity_mechanics m
            LEFT JOIN {parent} p ON p.{parent_pk} = m.entity_id
            WHERE m.entity_type = ? AND p.{parent_pk} IS NULL
            ORDER BY m.mech_id
            """,
            (entity_type,),
        )
        key = f"entity_mechanics.{entity_type}"
        orphan_counts[key] = len(rows)
        if rows:
            msg = (
                f"entity_mechanics: {len(rows)} {entity_type} mechanic(s) referencing missing {parent}.{parent_pk} "
                f"[{_fmt_ids([f'{r[0]}->{r[1]}' for r in rows])}]"
            )
            if entity_type in MECHANIC_ENTITY_TABLES_STRICT:
                result.error(msg)
            else:
                result.warn(msg)

    rows = _rows(
        conn,
        """
        SELECT m.mech_id, m.mechanic_code FROM entity_mechanics m
        LEFT JOIN mechanic_glossary g ON g.mechanic_code = m.mechanic_code
        WHERE m.mechanic_code IS NOT NULL AND g.mechanic_code IS NULL
        ORDER BY m.mech_id
        """,
    )
    orphan_counts["entity_mechanics.mechanic_code"] = len(rows)
    if rows:
        result.error(
            f"entity_mechanics: {len(rows)} mechanic(s) with mechanic_code missing from mechanic_glossary "
            f"[{_fmt_ids([f'{r[0]}->{r[1]}' for r in rows])}]"
        )

    result.metrics = {
        "orphan_counts": orphan_counts,
        "total_orphans": sum(v for k, v in orphan_counts.items()),
    }
    return result


# ============================================================================
# Gate 2: Schema drift guard
# ============================================================================


def _json_problem(value: Any, require_non_empty: bool) -> str | None:
    if value is None:
        return "NULL"
    if not isinstance(value, str):
        return f"non-text value ({type(value).__name__})"
    if not value.strip():
        return "empty string"
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError) as exc:
        return f"corrupted JSON ({exc.__class__.__name__})"
    if require_non_empty and isinstance(parsed, (dict, list)) and not parsed:
        return "empty JSON container"
    return None


def check_schema_drift(conn: sqlite3.Connection, snapshot_id: str | None = None) -> GateResult:
    result = GateResult(GATE_SCHEMA_DRIFT)
    checked_rows: dict[str, int] = {}
    corrupted: dict[str, int] = {}

    for table, spec in CORE_ENTITY_TABLES.items():
        if not _table_exists(conn, table, ("table",)):
            result.error(f"{table}: core entity table missing")
            continue
        cols = _columns(conn, table)
        json_cols = [c for c in cols if c.endswith("_json")]
        pk = spec["pk"]
        bad: list[str] = []
        missing: list[str] = []
        n = 0
        select_cols = list(dict.fromkeys([pk, *spec["required"], *json_cols]))
        for row in conn.execute(f"SELECT {', '.join(select_cols)} FROM {table} ORDER BY {pk}"):
            n += 1
            rec = dict(zip(select_cols, tuple(row)))
            key = rec[pk]
            for col in json_cols:
                if col == "raw_json":
                    problem = _json_problem(rec[col], require_non_empty=True)
                elif rec[col] is None:
                    continue  # nullable JSON columns may be NULL
                else:
                    problem = _json_problem(rec[col], require_non_empty=False)
                if problem:
                    bad.append(f"{key}.{col}: {problem}")
            blank = [c for c in spec["required"] if rec.get(c) is None or not str(rec[c]).strip()]
            if blank:
                missing.append(f"{key}: {', '.join(blank)}")
        checked_rows[table] = n
        corrupted[table] = len(bad) + len(missing)
        if bad:
            result.error(f"{table}: {len(bad)} invalid JSON payload(s) [{_fmt_ids(bad)}]")
        if missing:
            result.error(f"{table}: {len(missing)} row(s) missing required fields [{_fmt_ids(missing)}]")

    for table, pk in JSON_CHILD_TABLES.items():
        if not _table_exists(conn, table, ("table",)):
            continue
        json_cols = [c for c in _columns(conn, table) if c.endswith("_json")]
        if not json_cols:
            continue
        bad = []
        n = 0
        for row in conn.execute(f"SELECT {pk}, {', '.join(json_cols)} FROM {table} ORDER BY {pk}"):
            n += 1
            for col, value in zip(json_cols, tuple(row)[1:]):
                if value is None:
                    continue
                problem = _json_problem(value, require_non_empty=False)
                if problem:
                    bad.append(f"{row[0]}.{col}: {problem}")
        checked_rows[table] = n
        corrupted[table] = len(bad)
        if bad:
            result.error(f"{table}: {len(bad)} invalid JSON value(s) [{_fmt_ids(bad)}]")

    # Drift surfaced non-destructively (warnings only).
    if snapshot_id:
        drift_rows = _rows(
            conn,
            "SELECT table_name, drift_kind, field_path FROM schema_drift_log WHERE snapshot_id = ? ORDER BY drift_id",
            (snapshot_id,),
        )
    else:
        drift_rows = _rows(conn, "SELECT table_name, drift_kind, field_path FROM schema_drift_log ORDER BY drift_id")
    by_kind: dict[str, int] = {}
    by_table: dict[str, int] = {}
    for table_name, drift_kind, field_path in drift_rows:
        by_kind[drift_kind] = by_kind.get(drift_kind, 0) + 1
        by_table[table_name] = by_table.get(table_name, 0) + 1
    for table_name, drift_kind, field_path in drift_rows[:MAX_LISTED_ITEMS]:
        result.warn(f"schema drift: {table_name} {drift_kind} {field_path}")
    if len(drift_rows) > MAX_LISTED_ITEMS:
        result.warn(f"schema drift: +{len(drift_rows) - MAX_LISTED_ITEMS} more drift record(s)")

    result.metrics = {
        "checked_rows": checked_rows,
        "invalid_counts": corrupted,
        "drift_total": len(drift_rows),
        "drift_by_kind": by_kind,
        "drift_by_table": by_table,
    }
    return result


# ============================================================================
# Gate 3: Privacy & compliance
# ============================================================================


def audit_video_sources_yaml(
    path: Path | None = None, min_entries: int = MIN_VIDEO_SOURCE_ENTRIES
) -> tuple[list[str], list[str], set[str]]:
    """Audit the de-sensitized L4 registry. Returns (errors, warnings, whitelisted_uids).

    Messages reference entry indexes and key names only -- never uid values or identity strings.
    """
    path = resolve_video_sources_path(path)
    errors: list[str] = []
    warnings: list[str] = []
    uids: set[str] = set()
    if not path.exists():
        return [f"video_sources.yaml not found at {path.name}"], warnings, uids
    try:
        raw = load_yaml(path)
    except Exception as exc:  # pragma: no cover - malformed YAML
        return [f"video_sources.yaml unparseable ({exc.__class__.__name__})"], warnings, uids

    extra_top = set(raw.keys()) - ALLOWED_VIDEO_REGISTRY_TOP_KEYS
    forbidden_top = {k for k in raw.keys() if str(k).lower() in FORBIDDEN_L4_IDENTITY_KEYS}
    if forbidden_top:
        errors.append(f"registry top level: forbidden identity key(s) {sorted(forbidden_top)}")
    if extra_top - forbidden_top:
        errors.append(f"registry top level: non-whitelisted key(s) {sorted(extra_top - forbidden_top)}")

    sources = raw.get("sources")
    if not isinstance(sources, list):
        errors.append("registry: 'sources' must be a list")
        return errors, warnings, uids
    if len(sources) < min_entries:
        errors.append(f"registry: expected >= {min_entries} entries, found {len(sources)}")

    seen: set[str] = set()
    for idx, entry in enumerate(sources):
        if not isinstance(entry, dict):
            errors.append(f"sources[{idx}]: entry is not a mapping")
            continue
        keys = {str(k) for k in entry.keys()}
        forbidden = {k for k in keys if k.lower() in FORBIDDEN_L4_IDENTITY_KEYS}
        nested_forbidden = set()
        for k, v in entry.items():
            nested_forbidden |= _forbidden_keys_in(v)
        if forbidden or nested_forbidden:
            errors.append(f"sources[{idx}]: forbidden identity key(s) {sorted(forbidden | nested_forbidden)}")
        extra = keys - ALLOWED_VIDEO_SOURCE_KEYS - forbidden
        if extra:
            errors.append(f"sources[{idx}]: non-whitelisted key(s) {sorted(extra)}")
        missing = {"uid", "group", "priority", "duties"} - keys
        if missing:
            errors.append(f"sources[{idx}]: missing required key(s) {sorted(missing)}")
        uid = str(entry.get("uid", "")).strip()
        if uid:
            if not uid.isdigit():
                errors.append(f"sources[{idx}]: uid must be numeric")
            elif uid in seen:
                errors.append(f"sources[{idx}]: duplicate uid entry")
            else:
                seen.add(uid)
                uids.add(uid)

    if not errors:
        try:
            VideoSourcesRegistry.model_validate(raw)
        except Exception as exc:
            errors.append(f"registry: pydantic contract validation failed ({exc.__class__.__name__})")
    return errors, warnings, uids


def audit_public_views(conn: sqlite3.Connection) -> tuple[list[str], dict[str, list[str]]]:
    errors: list[str] = []
    view_columns: dict[str, list[str]] = {}
    for view in PUBLIC_VIEWS:
        if not _table_exists(conn, view, ("view",)):
            errors.append(f"{view}: public view missing")
            continue
        cols = _columns(conn, view)
        view_columns[view] = cols
        leaked = sorted(BACKEND_ONLY_COLUMNS.intersection(cols))
        if leaked:
            errors.append(f"{view}: backend-only column(s) {leaked} exposed in public view")
        forbidden = sorted(c for c in cols if c.lower() in FORBIDDEN_L4_IDENTITY_KEYS)
        if forbidden:
            errors.append(f"{view}: identity column(s) {forbidden} exposed in public view")

    if "v_entity_mechanics_public" in view_columns:
        if "public_source_url" not in view_columns["v_entity_mechanics_public"]:
            errors.append("v_entity_mechanics_public: public_source_url column missing")
        else:
            rows = _rows(
                conn,
                """
                SELECT mech_id FROM v_entity_mechanics_public
                WHERE source_layer = 'L4_video' AND public_source_url IS NOT NULL
                ORDER BY mech_id
                """,
            )
            if rows:
                errors.append(
                    f"v_entity_mechanics_public: {len(rows)} L4_video row(s) expose public_source_url "
                    f"[{_fmt_ids([r[0] for r in rows])}]"
                )
    if "v_operator_effective_profile" in view_columns:
        rows = _rows(
            conn,
            """
            SELECT char_id FROM v_operator_effective_profile
            WHERE active_mechanics_json LIKE '%"source_uid"%'
            ORDER BY char_id
            """,
        )
        if rows:
            errors.append(
                f"v_operator_effective_profile: source_uid leaked inside active_mechanics_json "
                f"[{_fmt_ids([r[0] for r in rows])}]"
            )
    return errors, view_columns


def audit_entity_mechanics_provenance(
    conn: sqlite3.Connection, whitelisted_uids: set[str]
) -> tuple[list[str], list[str], dict[str, int]]:
    errors: list[str] = []
    warnings: list[str] = []
    metrics: dict[str, int] = {}

    l4_rows = _rows(
        conn, "SELECT mech_id, source_uid FROM entity_mechanics WHERE source_layer = 'L4_video' ORDER BY mech_id"
    )
    missing_uid = [r[0] for r in l4_rows if r[1] is None or not str(r[1]).strip()]
    bad_uid = [r[0] for r in l4_rows if r[1] is not None and str(r[1]).strip() and str(r[1]).strip() not in whitelisted_uids]
    metrics["l4_rows"] = len(l4_rows)
    metrics["l4_missing_uid"] = len(missing_uid)
    metrics["l4_unwhitelisted_uid"] = len(bad_uid)
    if missing_uid:
        errors.append(f"entity_mechanics: {len(missing_uid)} L4_video row(s) without source_uid [{_fmt_ids(missing_uid)}]")
    if bad_uid:
        errors.append(
            f"entity_mechanics: {len(bad_uid)} L4_video row(s) with non-whitelisted source_uid [{_fmt_ids(bad_uid)}]"
        )

    non_l4_uid = _rows(
        conn,
        """
        SELECT mech_id FROM entity_mechanics
        WHERE source_layer != 'L4_video' AND source_uid IS NOT NULL AND TRIM(source_uid) != ''
        ORDER BY mech_id
        """,
    )
    metrics["non_l4_with_uid"] = len(non_l4_uid)
    if non_l4_uid:
        warnings.append(
            f"entity_mechanics: {len(non_l4_uid)} non-L4 row(s) carry a source_uid [{_fmt_ids([r[0] for r in non_l4_uid])}]"
        )

    l3_rows = _rows(
        conn, "SELECT mech_id, source_url FROM entity_mechanics WHERE source_layer = 'L3_prts' ORDER BY mech_id"
    )
    no_attr = [r[0] for r in l3_rows if r[1] is None or not str(r[1]).strip()]
    off_site = [r[0] for r in l3_rows if r[1] and str(r[1]).strip() and "prts.wiki" not in str(r[1])]
    metrics["l3_prts_rows"] = len(l3_rows)
    metrics["l3_prts_missing_attribution"] = len(no_attr)
    if no_attr:
        errors.append(
            f"entity_mechanics: {len(no_attr)} L3_prts row(s) missing CC BY-NC-SA 4.0 source_url attribution "
            f"[{_fmt_ids(no_attr)}]"
        )
    if off_site:
        warnings.append(
            f"entity_mechanics: {len(off_site)} L3_prts row(s) with source_url outside prts.wiki [{_fmt_ids(off_site)}]"
        )

    leaked: list[str] = []
    for mech_id, params_json, tags_json in _rows(
        conn, "SELECT mech_id, structured_params_json, tags_json FROM entity_mechanics ORDER BY mech_id"
    ):
        for blob in (params_json, tags_json):
            if not blob:
                continue
            try:
                parsed = json.loads(blob)
            except (TypeError, ValueError):
                continue  # Gate 2 reports corrupted JSON
            if _forbidden_keys_in(parsed):
                leaked.append(mech_id)
                break
    metrics["identity_key_leaks"] = len(leaked)
    if leaked:
        errors.append(f"entity_mechanics: {len(leaked)} row(s) embed forbidden identity keys [{_fmt_ids(leaked)}]")
    return errors, warnings, metrics


def check_privacy_compliance(
    conn: sqlite3.Connection,
    video_sources_path: Path | None = None,
    min_video_entries: int = MIN_VIDEO_SOURCE_ENTRIES,
) -> GateResult:
    result = GateResult(GATE_PRIVACY)
    yaml_errors, yaml_warnings, uids = audit_video_sources_yaml(video_sources_path, min_entries=min_video_entries)
    for e in yaml_errors:
        result.error(f"video_sources.yaml: {e}")
    for w in yaml_warnings:
        result.warn(f"video_sources.yaml: {w}")

    view_errors, view_columns = audit_public_views(conn)
    for e in view_errors:
        result.error(e)

    prov_errors, prov_warnings, prov_metrics = audit_entity_mechanics_provenance(conn, uids)
    for e in prov_errors:
        result.error(e)
    for w in prov_warnings:
        result.warn(w)

    result.metrics = {
        "video_source_entries": len(uids),
        "public_views_checked": sorted(view_columns),
        **prov_metrics,
    }
    return result


# ============================================================================
# Gate 4: Diff & conflict audit
# ============================================================================


def find_stale_overrides(conn: sqlite3.Connection) -> list[dict[str, Any]]:
    """Overrides whose watch_entity_hash no longer matches the current target content_hash,
    plus open ``override_stale`` conflicts. Returned items carry no author/identity fields."""
    stale: list[dict[str, Any]] = []
    for override_id, target_table, target_key, watch in _rows(
        conn,
        """
        SELECT override_id, target_table, target_key, watch_entity_hash FROM manual_overrides
        WHERE watch_entity_hash IS NOT NULL AND TRIM(watch_entity_hash) != ''
        ORDER BY override_id
        """,
    ):
        spec = CORE_ENTITY_TABLES.get(target_table)
        if spec is None and target_table in JSON_CHILD_TABLES:
            spec = {"pk": JSON_CHILD_TABLES[target_table]}
        if spec is None or not _table_exists(conn, target_table, ("table",)):
            continue
        hash_col = "effective_hash" if target_table == "stage_enemy_overrides" else "content_hash"
        if hash_col not in _columns(conn, target_table):
            continue
        row = conn.execute(f"SELECT {hash_col} FROM {target_table} WHERE {spec['pk']} = ?", (target_key,)).fetchone()
        current = row[0] if row else None
        if current != watch:
            stale.append(
                {
                    "source": "watch_hash_mismatch",
                    "override_id": override_id,
                    "target_table": target_table,
                    "target_key": target_key,
                    "reason": "target_missing" if row is None else "hash_changed",
                }
            )
    for conflict_id, entity_type, entity_id, sub_id in _rows(
        conn,
        """
        SELECT conflict_id, entity_type, entity_id, sub_id FROM conflict_queue
        WHERE conflict_type = 'override_stale' AND resolution_status = 'open'
        ORDER BY conflict_id
        """,
    ):
        stale.append(
            {
                "source": "conflict_queue",
                "conflict_id": conflict_id,
                "entity_type": entity_type,
                "entity_id": entity_id,
                "sub_id": sub_id,
            }
        )
    return stale


def check_diff_and_conflicts(
    conn: sqlite3.Connection, snapshot_id: str | None = None, fail_on_stale_overrides: bool = True
) -> GateResult:
    result = GateResult(GATE_DIFF_CONFLICT)

    if snapshot_id:
        diff_rows = _rows(
            conn,
            """
            SELECT entity_type, entity_id, change_type FROM entity_diff_log
            WHERE snapshot_id = ? AND is_undocumented_change = 1 ORDER BY diff_id
            """,
            (snapshot_id,),
        )
        total_diffs = conn.execute("SELECT COUNT(*) FROM entity_diff_log WHERE snapshot_id = ?", (snapshot_id,)).fetchone()[0]
    else:
        diff_rows = _rows(
            conn,
            "SELECT entity_type, entity_id, change_type FROM entity_diff_log WHERE is_undocumented_change = 1 ORDER BY diff_id",
        )
        total_diffs = conn.execute("SELECT COUNT(*) FROM entity_diff_log").fetchone()[0]
    undoc_by_type: dict[str, int] = {}
    for entity_type, entity_id, change_type in diff_rows:
        undoc_by_type[entity_type] = undoc_by_type.get(entity_type, 0) + 1
    if diff_rows:
        result.warn(
            f"entity_diff_log: {len(diff_rows)} undocumented L1 change(s) "
            f"[{_fmt_ids([f'{r[0]}:{r[1]}({r[2]})' for r in diff_rows])}]"
        )

    open_rows = _rows(
        conn,
        "SELECT conflict_type, COUNT(*) FROM conflict_queue WHERE resolution_status = 'open' GROUP BY conflict_type ORDER BY conflict_type",
    )
    open_by_type = {r[0]: r[1] for r in open_rows}
    open_total = sum(open_by_type.values())
    for ctype, n in open_by_type.items():
        if ctype != "override_stale":
            result.warn(f"conflict_queue: {n} open {ctype} conflict(s) awaiting review")

    stale = find_stale_overrides(conn)
    if stale:
        labels = [s.get("override_id") or f"conflict#{s.get('conflict_id')}" for s in stale]
        msg = f"stale overrides: {len(stale)} L5 override(s) require re-review [{_fmt_ids(labels)}]"
        if fail_on_stale_overrides:
            result.error(msg)
        else:
            result.warn(msg)

    result.metrics = {
        "diff_total": total_diffs,
        "undocumented_changes": len(diff_rows),
        "undocumented_by_entity_type": undoc_by_type,
        "open_conflicts": open_total,
        "open_conflicts_by_type": open_by_type,
        "stale_overrides": len(stale),
    }
    return result


# ============================================================================
# Orchestration & promotion
# ============================================================================


def run_quality_gates(
    conn: sqlite3.Connection,
    snapshot_id: str | None = None,
    video_sources_path: Path | None = None,
    *,
    min_video_entries: int = MIN_VIDEO_SOURCE_ENTRIES,
    fail_on_stale_overrides: bool = True,
) -> GateReport:
    """Run all four ADD v1.1 §7.1 gates and return an aggregated GateReport (read-only)."""
    sid = resolve_snapshot_id(conn, snapshot_id)
    report = GateReport(snapshot_id=sid)
    report.gates.append(check_referential_integrity(conn))
    report.gates.append(check_schema_drift(conn, sid))
    report.gates.append(check_privacy_compliance(conn, video_sources_path, min_video_entries=min_video_entries))
    report.gates.append(check_diff_and_conflicts(conn, sid, fail_on_stale_overrides=fail_on_stale_overrides))
    return report


def evaluate_snapshot_promotion(
    conn: sqlite3.Connection,
    snapshot_id: str,
    video_sources_path: Path | None = None,
    *,
    update_status: bool = True,
    report: GateReport | None = None,
) -> str:
    """Run the gates for ``snapshot_id`` and return ``'passed'`` or ``'failed'``.

    When ``update_status`` is set the snapshot row is moved to the result status
    (an already ``published`` snapshot is never rewritten).
    """
    report = report or run_quality_gates(conn, snapshot_id, video_sources_path)
    status = report.status
    if update_status:
        row = conn.execute("SELECT status FROM sync_snapshots WHERE snapshot_id = ?", (snapshot_id,)).fetchone()
        if row is not None and row[0] != "published":
            conn.execute("UPDATE sync_snapshots SET status = ? WHERE snapshot_id = ?", (status, snapshot_id))
    return status


__all__ = [
    "ALLOWED_VIDEO_SOURCE_KEYS",
    "GATE_DIFF_CONFLICT",
    "GATE_ORDER",
    "GATE_PRIVACY",
    "GATE_REFERENTIAL_INTEGRITY",
    "GATE_SCHEMA_DRIFT",
    "GateReport",
    "GateResult",
    "PUBLIC_VIEWS",
    "audit_entity_mechanics_provenance",
    "audit_public_views",
    "audit_video_sources_yaml",
    "check_diff_and_conflicts",
    "check_privacy_compliance",
    "check_referential_integrity",
    "check_schema_drift",
    "evaluate_snapshot_promotion",
    "find_stale_overrides",
    "resolve_snapshot_id",
    "run_quality_gates",
]
