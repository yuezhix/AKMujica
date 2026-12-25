"""Read-only query SDK for the AKMujica fused SQLite database (ADD v1.1 §6.2).

Every public method returns data that has passed through :func:`sanitize_public`
and :func:`assert_no_private_fields`, guaranteeing that backend-only provenance
(``source_uid``) and L4 private video URLs never reach SDK/CLI/REST/MCP consumers.
Public mechanic data is read exclusively through ``v_entity_mechanics_public`` and
``v_operator_effective_profile``.
"""

from __future__ import annotations

import json
import math
import re
import sqlite3
from contextlib import contextmanager
from decimal import ROUND_HALF_EVEN, Decimal
from pathlib import Path
from typing import Any, Callable, Iterator
from urllib.parse import quote

from akmujica.config import DEFAULT_DB_PATH
from akmujica.models import PublicMechanicView, SearchHit

__all__ = [
    "AKMujicaClient",
    "AKMujicaError",
    "DatabaseNotFoundError",
    "PrivacyViolationError",
    "ASPD_MAX",
    "ASPD_MIN",
    "FPS",
    "assert_no_private_fields",
    "build_fts5_query",
    "compute_attack_interval_frames",
    "escape_like",
    "mask_private_text",
    "sanitize_public",
    "to_jsonable",
]

FPS = 30
ASPD_MIN = 20.0
ASPD_MAX = 600.0
MAX_LIMIT = 500

L4_LAYER = "L4_video"
PRIVATE_KEYS = frozenset({"source_uid"})
# For L4 rows, every URL-ish field plus internal review provenance (bvid / timestamp) is backend-only.
L4_MASKED_SUFFIXES = ("url", "source_ref", "source_revid", "source_timestamp_sec")
MASK_TOKEN = "[L4-private]"

_BILI_URL_RE = re.compile(
    r"(?:https?://)?(?:[\w-]+\.)*(?:bilibili\.com|b23\.tv)(?:/[^\s\"'<>)\]]*)?",
    re.IGNORECASE,
)
_BVID_RE = re.compile(r"(?<![0-9A-Za-z])BV1[0-9A-Za-z]{9}(?![0-9A-Za-z])")


class AKMujicaError(Exception):
    """Base error for the serving layer."""


class DatabaseNotFoundError(AKMujicaError, FileNotFoundError):
    """Raised when the SQLite build artifact does not exist."""


class PrivacyViolationError(AKMujicaError):
    """Raised when a public payload would leak backend-only provenance."""


# ============================================================================
# Privacy helpers
# ============================================================================


def mask_private_text(text: str) -> str:
    """Replace any bilibili video/space URL or BV id with a neutral mask token."""
    if not text:
        return text
    text = _BILI_URL_RE.sub(MASK_TOKEN, text)
    return _BVID_RE.sub(MASK_TOKEN, text)


def sanitize_public(obj: Any) -> Any:
    """Recursively strip backend-only keys and L4 private URLs from a payload."""
    if isinstance(obj, dict):
        is_l4 = obj.get("source_layer") == L4_LAYER
        out: dict[str, Any] = {}
        for key, value in obj.items():
            if key in PRIVATE_KEYS:
                continue
            if is_l4 and isinstance(key, str) and key.lower().endswith(L4_MASKED_SUFFIXES):
                out[key] = None
                continue
            out[key] = sanitize_public(value)
        return out
    if isinstance(obj, (list, tuple)):
        return [sanitize_public(v) for v in obj]
    if isinstance(obj, str):
        return mask_private_text(obj)
    return obj


def to_jsonable(obj: Any) -> Any:
    """Convert pydantic models (and containers of them) into plain JSON-able data."""
    if hasattr(obj, "model_dump"):
        return obj.model_dump()
    if isinstance(obj, dict):
        return {k: to_jsonable(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [to_jsonable(v) for v in obj]
    return obj


def assert_no_private_fields(obj: Any, _path: str = "$") -> None:
    """Raise PrivacyViolationError if a payload contains source_uid or L4 private URLs."""
    if hasattr(obj, "model_dump"):
        obj = obj.model_dump()
    if isinstance(obj, dict):
        is_l4 = obj.get("source_layer") == L4_LAYER
        for key, value in obj.items():
            if key in PRIVATE_KEYS:
                raise PrivacyViolationError(f"private key {key!r} exposed at {_path}")
            if is_l4 and isinstance(key, str) and key.lower().endswith(L4_MASKED_SUFFIXES) and value:
                raise PrivacyViolationError(f"L4 private reference exposed at {_path}.{key}")
            assert_no_private_fields(value, f"{_path}.{key}")
    elif isinstance(obj, (list, tuple)):
        for idx, value in enumerate(obj):
            assert_no_private_fields(value, f"{_path}[{idx}]")
    elif isinstance(obj, str):
        if _BILI_URL_RE.search(obj) or _BVID_RE.search(obj):
            raise PrivacyViolationError(f"L4 private video reference exposed at {_path}")


def _public(obj: Any) -> Any:
    clean = sanitize_public(obj)
    assert_no_private_fields(clean)
    return clean


# ============================================================================
# Generic helpers
# ============================================================================


def escape_like(text: str) -> str:
    """Escape LIKE wildcards using backslash (pair with ``ESCAPE '\\'``)."""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def build_fts5_query(query: str, operator: str = "AND") -> str | None:
    """Build a safe FTS5 MATCH expression from arbitrary user input.

    Every whitespace-separated term is wrapped as a quoted phrase (with embedded
    double quotes doubled) and given a prefix ``*`` so FTS5 operators such as
    ``AND``/``OR``/``NOT``/``NEAR``/``^``/``:``/``(`` are treated as literal text.
    Terms without any word character are dropped (they cannot produce tokens).
    """
    terms = [t for t in re.split(r"\s+", query or "") if t and re.search(r"\w", t)]
    if not terms:
        return None
    phrases = ['"' + t.replace('"', '""') + '"*' for t in terms]
    joiner = " OR " if operator.upper() == "OR" else " "
    return joiner.join(phrases)


def compute_attack_interval_frames(base_attack_time: float, attack_speed: float = 100.0) -> int:
    """30 FPS attack interval in logic frames with [20, 600] ASPD clamp and banker's rounding."""
    if base_attack_time is None:
        raise ValueError("base_attack_time is required")
    aspd = float(attack_speed)
    if not math.isfinite(aspd) or not math.isfinite(float(base_attack_time)):
        raise ValueError("attack_speed and base_attack_time must be finite numbers")
    clamped = min(max(aspd, ASPD_MIN), ASPD_MAX)
    raw = Decimal(str(base_attack_time)) * FPS * 100 / Decimal(str(clamped))
    return int(raw.quantize(Decimal(1), rounding=ROUND_HALF_EVEN))


def _loads(text: Any, default: Any = None) -> Any:
    if text is None:
        return default
    if not isinstance(text, (str, bytes)):
        return text
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def _clamp_limit(limit: int | None, default: int) -> int:
    try:
        value = int(limit if limit is not None else default)
    except (TypeError, ValueError):
        value = default
    return max(1, min(value, MAX_LIMIT))


def deep_merge(base: Any, patch: Any) -> Any:
    """Recursively merge dict ``patch`` over ``base``; non-dict values replace."""
    if isinstance(base, dict) and isinstance(patch, dict):
        out = dict(base)
        for key, value in patch.items():
            out[key] = deep_merge(out.get(key), value) if key in out else value
        return out
    return patch


_UNDEFINED = object()


def _unwrap_defined(value: Any, keep_undefined: bool = False) -> Any:
    """Collapse Arknights ``{"m_defined": bool, "m_value": X}`` wrappers into plain values."""
    if isinstance(value, dict):
        if "m_defined" in value and "m_value" in value and set(value) <= {"m_defined", "m_value"}:
            if value["m_defined"] or keep_undefined:
                return _unwrap_defined(value["m_value"], keep_undefined)
            return _UNDEFINED
        out: dict[str, Any] = {}
        for key, item in value.items():
            unwrapped = _unwrap_defined(item, keep_undefined)
            if unwrapped is not _UNDEFINED:
                out[key] = unwrapped
        return out
    if isinstance(value, list):
        items = (_unwrap_defined(item, keep_undefined) for item in value)
        return [item for item in items if item is not _UNDEFINED]
    return value


def _blackboard_to_dict(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return dict(value)
    out: dict[str, Any] = {}
    if isinstance(value, list):
        for entry in value:
            if isinstance(entry, dict) and "key" in entry:
                val = entry.get("value")
                if val is None and entry.get("valueStr") is not None:
                    val = entry.get("valueStr")
                out[str(entry["key"])] = val
    return out


_ENTRY_META_KEYS = {"level", "talentBlackboard", "blackboard", "skills", "spData"}


def _enemy_level_entry(levels: Any, level_index: int) -> dict[str, Any]:
    """Pick the enemy-database entry for ``level_index``, inheriting undefined values from level 0."""
    if isinstance(levels, dict):
        levels = levels.get("Value") or levels.get("levels") or [levels]
    if not isinstance(levels, list) or not levels:
        return {}

    def body(entry: Any) -> dict[str, Any]:
        if not isinstance(entry, dict):
            return {}
        data = entry.get("enemyData")
        return data if isinstance(data, dict) else entry

    base_raw = body(levels[0])
    target_raw: dict[str, Any] | None = None
    for entry in levels:
        if isinstance(entry, dict) and entry.get("level") == level_index:
            target_raw = body(entry)
            break
    if target_raw is None and 0 <= level_index < len(levels):
        target_raw = body(levels[level_index])

    base = _unwrap_defined(base_raw, keep_undefined=True)
    if target_raw is None or target_raw is base_raw:
        return base
    return deep_merge(base, _unwrap_defined(target_raw))


def _split_entry(entry: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    if isinstance(entry.get("attributes"), dict):
        attrs = dict(entry["attributes"])
    else:
        attrs = {k: v for k, v in entry.items() if k not in _ENTRY_META_KEYS and k != "attributes"}
    bb = _blackboard_to_dict(entry.get("talentBlackboard") or entry.get("blackboard"))
    return attrs, bb


# ============================================================================
# Entity resolution
# ============================================================================

_RESOLVERS: dict[str, tuple[str, str, tuple[str, ...]]] = {
    "operator": ("operators", "char_id", ("name_zh", "name_en", "appellation")),
    "enemy": ("enemies", "enemy_id", ("name_zh",)),
    "stage": ("stages", "stage_id", ("code", "name_zh")),
    "item": ("items", "item_id", ("name_zh",)),
    "summon": ("summons", "summon_id", ("name_zh",)),
    "relic": ("roguelike_relics", "relic_id", ("name_zh",)),
}

_ORDER_BY = {
    "operator": "ORDER BY is_not_obtainable ASC, (base_char_id IS NOT NULL) ASC, char_id ASC",
}


def _resolve_entity(conn: sqlite3.Connection, entity_type: str, query: str) -> list[tuple[str, str]]:
    """Resolve a user query to entity ids: exact id > official name/code > entity_aliases."""
    table, id_col, name_cols = _RESOLVERS[entity_type]
    q = (query or "").strip()
    if not q:
        return []
    order = _ORDER_BY.get(entity_type, f"ORDER BY {id_col} ASC")

    rows = conn.execute(f"SELECT {id_col} FROM {table} WHERE {id_col} = ? COLLATE NOCASE {order}", (q,)).fetchall()
    if rows:
        return [(r[0], "id") for r in rows]

    where = " OR ".join(f"{col} = ? COLLATE NOCASE" for col in name_cols)
    rows = conn.execute(f"SELECT {id_col} FROM {table} WHERE {where} {order}", (q,) * len(name_cols)).fetchall()
    if rows:
        return [(r[0], "name") for r in rows]

    rows = conn.execute(
        f"""
        SELECT DISTINCT t.{id_col} FROM entity_aliases a
        JOIN {table} t ON t.{id_col} = a.entity_id
        WHERE a.entity_type = ? AND a.alias = ? COLLATE NOCASE
        ORDER BY t.{id_col}
        """,
        (entity_type, q),
    ).fetchall()
    return [(r[0], "alias") for r in rows]


# ============================================================================
# Client
# ============================================================================


class AKMujicaClient:
    """Read-only client over the AKMujica SQLite build artifact."""

    def __init__(self, db_path: Path | str = DEFAULT_DB_PATH) -> None:
        self.db_path = Path(db_path)

    # ------------------------------------------------------------------ infra

    def _uri(self) -> str:
        posix = self.db_path.resolve().as_posix()
        prefix = "file://" if posix.startswith("/") else "file:///"
        return f"{prefix}{quote(posix, safe='/:')}?mode=ro"

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        if not self.db_path.is_file():
            raise DatabaseNotFoundError(
                f"AKMujica database not found: {self.db_path.name} (run `akmujica init` or a sync pipeline first)"
            )
        conn = sqlite3.connect(self._uri(), uri=True, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA query_only = ON;")
            yield conn
        finally:
            conn.close()

    def exists(self) -> bool:
        return self.db_path.is_file()

    def schema_ready(self) -> bool:
        if not self.exists():
            return False
        try:
            with self._connect() as conn:
                names = {
                    r[0]
                    for r in conn.execute(
                        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
                    )
                }
        except sqlite3.DatabaseError:
            return False
        required = {"operators", "v_entity_mechanics_public", "v_operator_effective_profile", "fts_search_index"}
        return required <= names

    # --------------------------------------------------------------- operators

    def get_operator_profile(self, query: str, include_skill_levels: bool = False) -> dict[str, Any] | None:
        """Resolve an operator by char_id / name / appellation / alias and return its effective profile."""
        with self._connect() as conn:
            resolved = _resolve_entity(conn, "operator", query)
            if not resolved:
                return None
            char_id, matched_by = resolved[0]
            row = conn.execute(
                "SELECT * FROM v_operator_effective_profile WHERE char_id = ?", (char_id,)
            ).fetchone()
            if row is None:
                return None
            data = dict(row)
            json_cols = {
                "tag_list_json": "tag_list",
                "potential_ranks_json": "potential_ranks",
                "skills_summary_json": "skills",
                "modules_summary_json": "modules",
                "frame_data_json": "frame_data",
                "active_mechanics_json": "active_mechanics",
                "overrides_json": "manual_overrides",
            }
            profile: dict[str, Any] = {}
            for key, value in data.items():
                if key in json_cols:
                    profile[json_cols[key]] = _loads(value, [])
                else:
                    profile[key] = value
            profile["is_not_obtainable"] = bool(profile.get("is_not_obtainable"))
            profile["skills"] = sorted(profile.get("skills") or [], key=lambda s: (s.get("skill_index") or 0))
            profile["modules"] = sorted(profile.get("modules") or [], key=lambda m: str(m.get("equip_id")))
            profile["active_mechanics"] = sorted(
                profile.get("active_mechanics") or [],
                key=lambda m: (str(m.get("sub_id")), -(m.get("confidence") or 0), str(m.get("mech_id"))),
            )

            if include_skill_levels:
                levels = {
                    r["skill_id"]: _loads(r["levels_json"], [])
                    for r in conn.execute(
                        "SELECT skill_id, levels_json FROM operator_skills WHERE char_id = ?", (char_id,)
                    )
                }
                for skill in profile["skills"]:
                    skill["levels"] = levels.get(skill.get("skill_id"), [])

            profile["phases"] = [
                {
                    "phase_index": r["phase_index"],
                    "range_id": r["range_id"],
                    "max_level": r["max_level"],
                    "attributes_keyframes": _loads(r["attributes_keyframes_json"], []),
                    "evolve_cost": _loads(r["evolve_cost_json"], []),
                }
                for r in conn.execute(
                    "SELECT * FROM operator_phases WHERE char_id = ? ORDER BY phase_index", (char_id,)
                )
            ]
            profile["talents"] = [
                {
                    "talent_index": r["talent_index"],
                    "name_zh": r["name_zh"],
                    "candidates": _loads(r["candidates_json"], []),
                    "hidden_blackboard_keys": _loads(r["hidden_blackboard_keys_json"], []),
                }
                for r in conn.execute(
                    "SELECT * FROM operator_talents WHERE char_id = ? ORDER BY talent_index", (char_id,)
                )
            ]
            profile["aliases"] = [
                {"alias": r["alias"], "alias_type": r["alias_type"]}
                for r in conn.execute(
                    """
                    SELECT alias, alias_type FROM entity_aliases
                    WHERE entity_type = 'operator' AND entity_id = ?
                    ORDER BY alias_type, alias
                    """,
                    (char_id,),
                )
            ]
            profile["resolved"] = {
                "query": query,
                "matched_by": matched_by,
                "other_candidates": [cid for cid, _ in resolved[1:]],
            }
        return _public(profile)

    # ------------------------------------------------------------------ stages

    def find_stages(self, stage_query: str) -> list[dict[str, Any]]:
        """Resolve a stage query (stage_id, code like H12-4, name, alias) into stage summaries."""
        with self._connect() as conn:
            ids = [sid for sid, _ in _resolve_entity(conn, "stage", stage_query)]
            if not ids:
                return []
            marks = ",".join("?" * len(ids))
            rows = conn.execute(
                f"""
                SELECT stage_id, code, name_zh, zone_id, stage_type, danger_level, ap_cost, level_id, runes_json
                FROM stages WHERE stage_id IN ({marks}) ORDER BY stage_id
                """,
                ids,
            ).fetchall()
        out = []
        for r in rows:
            item = dict(r)
            item["runes"] = _loads(item.pop("runes_json"), [])
            out.append(item)
        return _public(out)

    def get_stage_effective_enemies(self, stage_query: str) -> list[dict[str, Any]]:
        """Return baseline + deep-merged effective enemy data for a stage (from v_stage_effective_enemies)."""
        with self._connect() as conn:
            ids = [sid for sid, _ in _resolve_entity(conn, "stage", stage_query)]
            if not ids:
                return []
            marks = ",".join("?" * len(ids))
            rows = conn.execute(
                f"""
                SELECT * FROM v_stage_effective_enemies
                WHERE stage_id IN ({marks})
                ORDER BY stage_id, enemy_id, level_index
                """,
                ids,
            ).fetchall()
        return _public([self._effective_enemy(dict(r)) for r in rows])

    @staticmethod
    def _effective_enemy(row: dict[str, Any]) -> dict[str, Any]:
        level_index = int(row.get("level_index") or 0)
        entry = _enemy_level_entry(_loads(row.get("base_levels_stats_json"), []), level_index)
        base_attrs, base_bb = _split_entry(entry)
        base_imm = _loads(row.get("base_immunities_json"), {}) or {}

        ov_attrs_raw = _unwrap_defined(_loads(row.get("overwritten_attrs_json"), None))
        ov_bb_extra: dict[str, Any] = {}
        if isinstance(ov_attrs_raw, dict) and isinstance(ov_attrs_raw.get("attributes"), dict):
            ov_bb_extra = _blackboard_to_dict(ov_attrs_raw.get("talentBlackboard"))
            ov_attrs = ov_attrs_raw["attributes"]
        else:
            ov_attrs = ov_attrs_raw if isinstance(ov_attrs_raw, dict) else None
        ov_imm = _unwrap_defined(_loads(row.get("overwritten_immunities_json"), None))
        ov_bb_raw = _unwrap_defined(_loads(row.get("overwritten_blackboard_json"), None))
        ov_bb = {**ov_bb_extra, **_blackboard_to_dict(ov_bb_raw)} or None

        eff_attrs = deep_merge(base_attrs, ov_attrs) if ov_attrs else dict(base_attrs)
        eff_imm = deep_merge(base_imm, ov_imm) if ov_imm else base_imm
        eff_bb = {**base_bb, **(ov_bb or {})}

        base_mass = row.get("base_mass_level")
        base_taunt = row.get("base_taunt_level")
        changed = sorted(k for k in set(eff_attrs) | set(base_attrs) if eff_attrs.get(k) != base_attrs.get(k))
        return {
            "stage_id": row.get("stage_id"),
            "stage_code": row.get("stage_code"),
            "stage_name_zh": row.get("stage_name_zh"),
            "enemy_id": row.get("enemy_id"),
            "enemy_name_zh": row.get("enemy_name_zh"),
            "enemy_level": row.get("enemy_level"),
            "level_index": level_index,
            "effective_hash": row.get("effective_hash"),
            "has_overrides": bool(ov_attrs or ov_imm or ov_bb),
            "changed_attributes": changed,
            "baseline": {
                "mass_level": base_mass,
                "taunt_level": base_taunt,
                "attributes": base_attrs,
                "immunities": base_imm,
                "blackboard": base_bb,
            },
            "overrides": {
                "attributes": ov_attrs or None,
                "immunities": ov_imm or None,
                "blackboard": ov_bb,
            },
            "effective": {
                "mass_level": eff_attrs.get("massLevel", base_mass),
                "taunt_level": eff_attrs.get("tauntLevel", base_taunt),
                "attributes": eff_attrs,
                "immunities": eff_imm,
                "blackboard": eff_bb,
            },
        }

    # ------------------------------------------------------------------ search

    def search(self, query: str, entity_type: str | None = None, limit: int = 20) -> list[SearchHit]:
        """Alias-First Search: aliases & glossary -> official names -> FTS5 (safe) -> LIKE substring fallback."""
        q = (query or "").strip()
        if not q:
            return []
        limit = _clamp_limit(limit, 20)
        et_filter = (entity_type or "").strip() or None
        hits: dict[tuple[str, str, str], dict[str, Any]] = {}

        def add(
            et: str,
            eid: str,
            score: float,
            sub_id: str = "general",
            matched_alias: str | None = None,
            snippet: str = "",
            tags: list[str] | None = None,
        ) -> None:
            if et == "mechanic":
                et = "glossary"
            if et_filter and et != et_filter:
                return
            key = (et, eid, sub_id or "general")
            cur = hits.get(key)
            if cur is None:
                hits[key] = {
                    "score": score,
                    "matched_alias": matched_alias,
                    "snippet": snippet,
                    "tags": list(tags or []),
                }
                return
            if score > cur["score"]:
                cur["score"] = score
                if snippet:
                    cur["snippet"] = snippet
            if matched_alias and not cur["matched_alias"]:
                cur["matched_alias"] = matched_alias
            if not cur["snippet"] and snippet:
                cur["snippet"] = snippet
            for tag in tags or []:
                if tag not in cur["tags"]:
                    cur["tags"].append(tag)

        like = f"%{escape_like(q)}%"
        prefix = f"{escape_like(q)}%"

        with self._connect() as conn:
            self._search_aliases(conn, q, like, prefix, add)
            self._search_glossary(conn, q, like, add)
            self._search_names(conn, q, like, add)
            self._search_fts(conn, q, et_filter, limit, add)
            self._search_like(conn, q, like, et_filter, add)

            ordered = sorted(hits.items(), key=lambda kv: (-kv[1]["score"], kv[0]))[:limit]
            titles: dict[tuple[str, str], str] = {}
            results: list[SearchHit] = []
            for (et, eid, sub_id), info in ordered:
                if (et, eid) not in titles:
                    titles[(et, eid)] = self._display_title(conn, et, eid)
                title = titles[(et, eid)]
                if sub_id != "general":
                    title = f"{title} · {sub_id}"
                snippet = info["snippet"] or (
                    f"别名「{info['matched_alias']}」→ {title}" if info["matched_alias"] else title
                )
                payload = _public(
                    {
                        "entity_type": et,
                        "entity_id": eid,
                        "sub_id": sub_id,
                        "title": title,
                        "matched_alias": info["matched_alias"],
                        "snippet": snippet,
                        "tags": [t for t in info["tags"] if t],
                        "score": round(float(info["score"]), 4),
                    }
                )
                results.append(SearchHit(**payload))
        return results

    @staticmethod
    def _search_aliases(conn: sqlite3.Connection, q: str, like: str, prefix: str, add: Callable[..., None]) -> None:
        for r in conn.execute(
            "SELECT entity_type, entity_id, alias, alias_type FROM entity_aliases WHERE alias = ? COLLATE NOCASE",
            (q,),
        ):
            add(r["entity_type"], r["entity_id"], 100.0, matched_alias=r["alias"], tags=[r["alias_type"]])
        for r in conn.execute(
            """
            SELECT entity_type, entity_id, alias, alias_type,
                   CASE WHEN alias LIKE ?2 ESCAPE '\\' THEN 1 ELSE 0 END AS is_prefix
            FROM entity_aliases
            WHERE alias LIKE ?1 ESCAPE '\\' AND NOT (alias = ?3 COLLATE NOCASE)
            LIMIT 100
            """,
            (like, prefix, q),
        ):
            add(
                r["entity_type"],
                r["entity_id"],
                65.0 if r["is_prefix"] else 60.0,
                matched_alias=r["alias"],
                tags=[r["alias_type"]],
            )

    @staticmethod
    def _search_glossary(conn: sqlite3.Connection, q: str, like: str, add: Callable[..., None]) -> None:
        for r in conn.execute(
            """
            SELECT mechanic_code, name_zh, category FROM mechanic_glossary
            WHERE mechanic_code = ?1 COLLATE NOCASE OR name_zh = ?1 COLLATE NOCASE OR name_en = ?1 COLLATE NOCASE
            """,
            (q,),
        ):
            add("glossary", r["mechanic_code"], 95.0, snippet=r["name_zh"], tags=[r["category"]])
        for r in conn.execute(
            """
            SELECT mechanic_code, name_zh, category,
                   CASE WHEN mechanic_code LIKE ?1 ESCAPE '\\' OR name_zh LIKE ?1 ESCAPE '\\'
                             OR name_en LIKE ?1 ESCAPE '\\' THEN 55.0 ELSE 25.0 END AS score
            FROM mechanic_glossary
            WHERE mechanic_code LIKE ?1 ESCAPE '\\' OR name_zh LIKE ?1 ESCAPE '\\'
               OR name_en LIKE ?1 ESCAPE '\\' OR definition_zh LIKE ?1 ESCAPE '\\'
            LIMIT 100
            """,
            (like,),
        ):
            add("glossary", r["mechanic_code"], r["score"], snippet=r["name_zh"], tags=[r["category"]])

    @staticmethod
    def _search_names(conn: sqlite3.Connection, q: str, like: str, add: Callable[..., None]) -> None:
        specs = [
            ("operator", "operators", "char_id", ("name_zh", "name_en", "appellation"), "name_zh"),
            ("enemy", "enemies", "enemy_id", ("name_zh",), "name_zh"),
            ("stage", "stages", "stage_id", ("code", "name_zh"), "code"),
            ("item", "items", "item_id", ("name_zh",), "name_zh"),
            ("relic", "roguelike_relics", "relic_id", ("name_zh",), "name_zh"),
            ("summon", "summons", "summon_id", ("name_zh",), "name_zh"),
        ]
        for et, table, id_col, cols, label in specs:
            exact = " OR ".join([f"{id_col} = ?1 COLLATE NOCASE"] + [f"{c} = ?1 COLLATE NOCASE" for c in cols])
            for r in conn.execute(f"SELECT {id_col} AS eid, {label} AS label FROM {table} WHERE {exact} LIMIT 50", (q,)):
                add(et, r["eid"], 90.0, snippet=r["label"] or "")
            partial = " OR ".join(f"{c} LIKE ?1 ESCAPE '\\'" for c in cols)
            for r in conn.execute(
                f"SELECT {id_col} AS eid, {label} AS label FROM {table} WHERE {partial} LIMIT 50", (like,)
            ):
                add(et, r["eid"], 50.0, snippet=r["label"] or "")

    @staticmethod
    def _search_fts(
        conn: sqlite3.Connection, q: str, et_filter: str | None, limit: int, add: Callable[..., None]
    ) -> None:
        sql = """
            SELECT entity_type, entity_id, sub_id, tags,
                   bm25(fts_search_index, 0.0, 0.0, 0.0, 10.0, 8.0, 1.0, 2.0) AS rank,
                   snippet(fts_search_index, 5, '[', ']', '…', 16) AS snip
            FROM fts_search_index
            WHERE fts_search_index MATCH ?
        """
        params_tail: list[Any] = []
        if et_filter:
            sql += " AND entity_type = ?"
            params_tail.append(et_filter)
        sql += " ORDER BY rank LIMIT ?"
        params_tail.append(max(limit * 3, 30))

        for op in ("AND", "OR"):
            expr = build_fts5_query(q, op)
            if expr is None:
                return
            try:
                rows = conn.execute(sql, [expr, *params_tail]).fetchall()
            except sqlite3.OperationalError:
                rows = []
            for r in rows:
                rank = r["rank"] if r["rank"] is not None else 0.0
                score = 30.0 + min(15.0, max(0.0, -float(rank)))
                if op == "OR":
                    score -= 5.0
                add(
                    r["entity_type"],
                    r["entity_id"],
                    score,
                    sub_id=r["sub_id"] or "general",
                    snippet=r["snip"] or "",
                    tags=(r["tags"] or "").split(),
                )
            if rows or len(q.split()) < 2:
                return

    @staticmethod
    def _search_like(
        conn: sqlite3.Connection, q: str, like: str, et_filter: str | None, add: Callable[..., None]
    ) -> None:
        sql = """
            SELECT entity_type, entity_id, sub_id, title, aliases, body, tags,
                   CASE WHEN title LIKE ?1 ESCAPE '\\' THEN 35.0
                        WHEN aliases LIKE ?1 ESCAPE '\\' THEN 32.0
                        WHEN tags LIKE ?1 ESCAPE '\\' THEN 22.0
                        ELSE 18.0 END AS score
            FROM fts_search_index
            WHERE (title LIKE ?1 ESCAPE '\\' OR aliases LIKE ?1 ESCAPE '\\'
                   OR body LIKE ?1 ESCAPE '\\' OR tags LIKE ?1 ESCAPE '\\')
        """
        params: list[Any] = [like]
        if et_filter:
            sql += " AND entity_type = ?2"
            params.append(et_filter)
        sql += " LIMIT 300"
        try:
            rows = conn.execute(sql, params).fetchall()
        except sqlite3.OperationalError:
            return
        needle = q.casefold()
        for r in rows:
            snippet = ""
            for field in (r["body"], r["title"], r["aliases"]):
                text = field or ""
                pos = text.casefold().find(needle)
                if pos >= 0:
                    start = max(0, pos - 24)
                    end = min(len(text), pos + len(q) + 40)
                    snippet = ("…" if start else "") + text[start:end] + ("…" if end < len(text) else "")
                    break
            add(
                r["entity_type"],
                r["entity_id"],
                float(r["score"]),
                sub_id=r["sub_id"] or "general",
                snippet=snippet,
                tags=(r["tags"] or "").split(),
            )

    @staticmethod
    def _display_title(conn: sqlite3.Connection, entity_type: str, entity_id: str) -> str:
        queries = {
            "operator": "SELECT name_zh FROM operators WHERE char_id = ?",
            "enemy": "SELECT name_zh FROM enemies WHERE enemy_id = ?",
            "stage": "SELECT TRIM(code || ' ' || name_zh) FROM stages WHERE stage_id = ?",
            "item": "SELECT name_zh FROM items WHERE item_id = ?",
            "relic": "SELECT name_zh FROM roguelike_relics WHERE relic_id = ?",
            "summon": "SELECT name_zh FROM summons WHERE summon_id = ?",
            "glossary": "SELECT name_zh FROM mechanic_glossary WHERE mechanic_code = ?",
        }
        sql = queries.get(entity_type)
        if sql:
            row = conn.execute(sql, (entity_id,)).fetchone()
            if row and row[0]:
                return str(row[0])
        return entity_id

    # --------------------------------------------------------------- mechanics

    def list_mechanics(
        self,
        entity_type: str | None = None,
        entity_id: str | None = None,
        mechanic_code: str | None = None,
        source_layer: str | None = None,
        limit: int = 50,
    ) -> list[PublicMechanicView]:
        """Query active public mechanics strictly via v_entity_mechanics_public."""
        limit = _clamp_limit(limit, 50)
        clauses: list[str] = []
        params: list[Any] = []
        with self._connect() as conn:
            if entity_type:
                clauses.append("entity_type = ?")
                params.append(entity_type)
            if entity_id:
                ids = {entity_id}
                types = [entity_type] if entity_type in _RESOLVERS else (list(_RESOLVERS) if not entity_type else [])
                for et in types:
                    ids.update(eid for eid, _ in _resolve_entity(conn, et, entity_id))
                clauses.append(f"entity_id IN ({','.join('?' * len(ids))})")
                params.extend(sorted(ids))
            if mechanic_code:
                clauses.append("mechanic_code = ? COLLATE NOCASE")
                params.append(mechanic_code)
            if source_layer:
                clauses.append("source_layer = ?")
                params.append(source_layer)
            where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
            rows = conn.execute(
                f"""
                SELECT * FROM v_entity_mechanics_public {where}
                ORDER BY entity_type, entity_id, sub_id, confidence DESC, mech_id
                LIMIT ?
                """,
                [*params, limit],
            ).fetchall()
        out: list[PublicMechanicView] = []
        for r in rows:
            data = dict(r)
            data["tags"] = _loads(data.pop("tags_json", None), []) or []
            params_obj = _loads(data.pop("structured_params_json", None), None)
            if params_obj is not None and not isinstance(params_obj, dict):
                params_obj = {"value": params_obj}
            data["structured_params"] = params_obj
            out.append(PublicMechanicView(**_public(data)))
        return out

    # ---------------------------------------------------------------- glossary

    def get_glossary(self, code_or_query: str | None = None) -> list[dict[str, Any]]:
        """Return glossary entries: all, exact code/name/alias match, or substring search."""
        q = (code_or_query or "").strip()
        base_sql = """
            SELECT g.*, (
                SELECT COUNT(*) FROM v_entity_mechanics_public em WHERE em.mechanic_code = g.mechanic_code
            ) AS active_mechanic_count
            FROM mechanic_glossary g
        """
        with self._connect() as conn:
            if not q:
                rows = conn.execute(base_sql + " ORDER BY g.category, g.mechanic_code").fetchall()
            else:
                rows = conn.execute(
                    base_sql
                    + """
                    WHERE g.mechanic_code = ?1 COLLATE NOCASE OR g.name_zh = ?1 COLLATE NOCASE
                       OR g.name_en = ?1 COLLATE NOCASE
                       OR g.mechanic_code IN (
                           SELECT entity_id FROM entity_aliases
                           WHERE entity_type IN ('glossary', 'mechanic') AND alias = ?1 COLLATE NOCASE
                       )
                    ORDER BY g.mechanic_code
                    """,
                    (q,),
                ).fetchall()
                if not rows:
                    like = f"%{escape_like(q)}%"
                    rows = conn.execute(
                        base_sql
                        + """
                        WHERE g.mechanic_code LIKE ?1 ESCAPE '\\' OR g.name_zh LIKE ?1 ESCAPE '\\'
                           OR g.name_en LIKE ?1 ESCAPE '\\' OR g.definition_zh LIKE ?1 ESCAPE '\\'
                           OR g.category LIKE ?1 ESCAPE '\\'
                        ORDER BY g.category, g.mechanic_code
                        """,
                        (like,),
                    ).fetchall()
        return _public([dict(r) for r in rows])

    # -------------------------------------------------------------- frame data

    def get_frame_data(self, entity_id: str, attack_speed: float = 100.0) -> list[dict[str, Any]]:
        """Stored frame data plus effective 30 FPS attack interval at ``attack_speed`` (clamped to [20, 600])."""
        aspd = float(attack_speed)
        if not math.isfinite(aspd):
            raise ValueError("attack_speed must be a finite number")
        clamped = min(max(aspd, ASPD_MIN), ASPD_MAX)
        with self._connect() as conn:
            ids = {entity_id}
            for et in ("operator", "enemy", "summon"):
                ids.update(eid for eid, _ in _resolve_entity(conn, et, entity_id))
            marks = ",".join("?" * len(ids))
            rows = conn.execute(
                f"""
                SELECT frame_id, entity_type, entity_id, action_name, base_attack_time, attack_frame,
                       backswing_frames, total_frames, projectile_speed, splash_radius, source_layer,
                       source_ref, verified_version
                FROM frame_data WHERE entity_id IN ({marks})
                ORDER BY entity_type, entity_id, action_name, source_layer
                """,
                sorted(ids),
            ).fetchall()
        out = []
        for r in rows:
            item = dict(r)
            bat = item.get("base_attack_time")
            frames = compute_attack_interval_frames(bat, clamped) if bat is not None else None
            item["computed"] = {
                "fps": FPS,
                "requested_attack_speed": aspd,
                "clamped_attack_speed": clamped,
                "effective_attack_interval_frames": frames,
                "effective_attack_interval_sec": round(frames / FPS, 6) if frames is not None else None,
                "rounding": "round_half_even",
                "formula": "round_half_even(base_attack_time * 30 / (clamp(aspd, 20, 600) / 100))",
            }
            out.append(item)
        return _public(out)

    # -------------------------------------------------------------- drop rates

    def get_drop_rates(self, item_query: str, server: str = "CN", limit: int = 20) -> list[dict[str, Any]]:
        """Drop statistics for an item (by id, name, alias or substring), sorted by sanity efficiency."""
        limit = _clamp_limit(limit, 20)
        srv = (server or "CN").strip().upper()
        q = (item_query or "").strip()
        if not q:
            return []
        with self._connect() as conn:
            ids = [iid for iid, _ in _resolve_entity(conn, "item", q)]
            if not ids:
                row = conn.execute("SELECT 1 FROM drop_rates WHERE item_id = ? LIMIT 1", (q,)).fetchone()
                if row:
                    ids = [q]
            if not ids:
                ids = [
                    r[0]
                    for r in conn.execute(
                        "SELECT item_id FROM items WHERE name_zh LIKE ? ESCAPE '\\' ORDER BY item_id LIMIT 10",
                        (f"%{escape_like(q)}%",),
                    )
                ]
            if not ids:
                return []
            marks = ",".join("?" * len(ids))
            rows = conn.execute(
                f"""
                SELECT d.server, d.stage_id, s.code AS stage_code, s.name_zh AS stage_name_zh,
                       d.item_id, i.name_zh AS item_name_zh, d.quantity, d.times,
                       d.sanity_cost AS sanity_cost, s.ap_cost AS stage_ap_cost, d.updated_at
                FROM drop_rates d
                LEFT JOIN stages s ON s.stage_id = d.stage_id
                LEFT JOIN items i ON i.item_id = d.item_id
                WHERE d.server = ? AND d.item_id IN ({marks})
                """,
                [srv, *ids],
            ).fetchall()
        out = []
        for r in rows:
            item = dict(r)
            times = item.get("times") or 0
            rate = (item.get("quantity") or 0) / times if times > 0 else None
            stored_sanity = item.get("sanity_cost")
            stage_ap = item.get("stage_ap_cost")
            item["drop_rate"] = round(rate, 6) if rate is not None else None
            if stored_sanity is not None:
                item["sanity_per_item"] = round(float(stored_sanity), 4)
            elif rate and stage_ap:
                item["sanity_per_item"] = round(float(stage_ap) / rate, 4)
            else:
                item["sanity_per_item"] = None
            out.append(item)
        out.sort(
            key=lambda x: (
                x["sanity_per_item"] is None,
                x["sanity_per_item"] if x["sanity_per_item"] is not None else 0.0,
                -(x["drop_rate"] or 0.0),
                str(x["stage_id"]),
            )
        )
        return _public(out[:limit])

    # ------------------------------------------------------------------- stats

    def get_stats(self) -> dict[str, Any]:
        """Aggregate build/audit counters for dashboards, CLI and MCP."""
        with self._connect() as conn:

            def count(sql: str, params: tuple[Any, ...] = ()) -> int:
                try:
                    return int(conn.execute(sql, params).fetchone()[0])
                except sqlite3.OperationalError:
                    return 0

            by_layer = {
                r["source_layer"]: r["n"]
                for r in conn.execute(
                    "SELECT source_layer, COUNT(*) AS n FROM v_entity_mechanics_public GROUP BY source_layer ORDER BY source_layer"
                )
            }
            latest = conn.execute(
                """
                SELECT snapshot_id, server, game_data_version, status, created_at
                FROM sync_snapshots ORDER BY created_at DESC, snapshot_id DESC LIMIT 1
                """
            ).fetchone()
            stats = {
                "db_file": self.db_path.name,
                "snapshots": count("SELECT COUNT(*) FROM sync_snapshots"),
                "published_snapshots": count("SELECT COUNT(*) FROM sync_snapshots WHERE status = 'published'"),
                "latest_snapshot": dict(latest) if latest else None,
                "operators": count("SELECT COUNT(*) FROM operators"),
                "skills": count("SELECT COUNT(*) FROM operator_skills"),
                "modules": count("SELECT COUNT(*) FROM operator_modules"),
                "summons": count("SELECT COUNT(*) FROM summons"),
                "enemies": count("SELECT COUNT(*) FROM enemies"),
                "stages": count("SELECT COUNT(*) FROM stages"),
                "stage_enemy_overrides": count("SELECT COUNT(*) FROM stage_enemy_overrides"),
                "items": count("SELECT COUNT(*) FROM items"),
                "relics": count("SELECT COUNT(*) FROM roguelike_relics"),
                "aliases": count("SELECT COUNT(*) FROM entity_aliases"),
                "drop_rate_rows": count("SELECT COUNT(*) FROM drop_rates"),
                "frame_data": count("SELECT COUNT(*) FROM frame_data"),
                "active_public_mechanics": sum(by_layer.values()),
                "active_public_mechanics_by_layer": by_layer,
                "glossary_entries": count("SELECT COUNT(*) FROM mechanic_glossary"),
                "open_conflicts": count("SELECT COUNT(*) FROM conflict_queue WHERE resolution_status = 'open'"),
                "undocumented_diffs": count("SELECT COUNT(*) FROM entity_diff_log WHERE is_undocumented_change = 1"),
                "schema_drift": count("SELECT COUNT(*) FROM schema_drift_log"),
                "fts_rows": count("SELECT COUNT(*) FROM fts_search_index"),
            }
        return _public(stats)
