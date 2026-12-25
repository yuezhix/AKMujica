"""L5 manual override compiler & applier (ADD v1.1 §3.1, §4.2 Domain 5).

YAML layout (``overrides/<operators|enemies|modes|stages|relics|summons>/*.yaml``)::

    schema_version: "1.0"
    entity_type: operator            # optional when ``target_table`` given
    target_key: char_4064_mlynar
    author: maintainer
    watch_entity_hash: null          # optional sha of the L1 entity row this ruling was written against
    overrides:
      - override_id: l5_char_4064_mlynar_charge
        override_mode: merge         # merge | replace | deprecate
        sub_id: trait
        mechanic_code: OVERLOAD_CHARGE
        mechanic_kind: formal_mechanic
        tags: [...]
        structured_params: {...}
        summary_zh: ...
        raw_excerpt: ...
        reason: ...

Multi-entity files use ``entries: [{target_key, entity_type, overrides: [...]}, ...]``.

``overrides/video_inbox/`` holds unapproved L4 drafts and is NEVER loaded here.

Semantics:

* ``merge``     -> L5 record = best lower-layer record (same entity/sub_id/code) params + patch params.
* ``replace``   -> L5 record = patch only.
* ``deprecate`` -> archive matching lower-layer mechanics (lifecycle-checked), no L5 record.

The L5 record is regenerated from YAML on every run (verification_status='verified'), unless its
``watch_entity_hash`` no longer matches the current entity ``content_hash``: then an
``override_stale`` conflict is queued and the linked mechanics are set to ``needs_recheck``.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any

import yaml

from akmujica.config import OVERRIDES_DIR, PROJECT_ROOT
from akmujica.hashing import canonical_json, make_mech_id, utc_now_iso
from akmujica.models import ManualOverrideSpec
from pipelines.fusion.lifecycle import LIVE_PATCH_STATUSES, deprecate_mechanic, flag_needs_recheck
from pipelines.fusion.reconciler import insert_conflict

OVERRIDE_SUBDIRS = ("operators", "enemies", "modes", "stages", "relics", "summons")
EXCLUDED_DIR_NAMES = frozenset({"video_inbox"})

TABLE_FOR_ENTITY = {
    "operator": "operators",
    "enemy": "enemies",
    "stage": "stages",
    "relic": "roguelike_relics",
    "summon": "summons",
    "mode": "modes",
    "global": "global",
}
ENTITY_FOR_TABLE = {v: k for k, v in TABLE_FOR_ENTITY.items()}
ENTITY_FOR_SUBDIR = {"operators": "operator", "enemies": "enemy", "modes": "mode", "stages": "stage", "relics": "relic", "summons": "summon"}
HASH_LOOKUP = {
    "operators": "char_id",
    "enemies": "enemy_id",
    "stages": "stage_id",
    "roguelike_relics": "relic_id",
    "summons": "summon_id",
}
MECHANIC_KINDS = frozenset({"formal_mechanic", "blackboard_hidden", "edge_interaction", "exploit_bug", "mode_specific"})
# Lower-layer preference when building a merge base.
MERGE_BASE_ORDER = ("L3_prts", "L3_terra", "L1_blackboard", "L2_prefab", "L4_video")

_PATCH_FIELDS = (
    "sub_id", "mechanic_code", "mechanic_kind", "tags", "structured_params", "summary_zh", "raw_excerpt",
    "discovered_version", "confidence", "source_url",
)
_SELECTOR_FIELDS = ("target_mech_ids", "target_sub_id", "target_mechanic_code", "target_source_layers")


def discover_override_files(overrides_dir: Path | None = None) -> list[Path]:
    """List L5 YAML files under the allowed subdirectories, excluding ``video_inbox`` drafts."""
    root = Path(overrides_dir or OVERRIDES_DIR)
    files: list[Path] = []
    for sub in OVERRIDE_SUBDIRS:
        base = root / sub
        if not base.is_dir():
            continue
        for path in sorted(list(base.rglob("*.yaml")) + list(base.rglob("*.yml"))):
            rel_parts = path.relative_to(root).parts
            if EXCLUDED_DIR_NAMES.intersection(rel_parts):
                continue
            files.append(path)
    return files


def _display_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(PROJECT_ROOT).as_posix()
    except ValueError:
        return path.name


def load_override_file(path: Path) -> list[dict[str, Any]]:
    """Parse one YAML file into normalized override items. Raises ValueError on malformed content."""
    with path.open("r", encoding="utf-8") as fh:
        raw = yaml.safe_load(fh) or {}
    if not isinstance(raw, dict):
        raise ValueError(f"{path.name}: top-level YAML must be a mapping")
    subdir_entity = None
    for part in path.parts[::-1]:
        if part in ENTITY_FOR_SUBDIR:
            subdir_entity = ENTITY_FOR_SUBDIR[part]
            break
    defaults = {k: raw.get(k) for k in ("entity_type", "target_table", "target_key", "author", "watch_entity_hash", "reason")}
    entries = raw.get("entries")
    if entries is None:
        entries = [raw]
    if not isinstance(entries, list):
        raise ValueError(f"{path.name}: 'entries' must be a list")

    items: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError(f"{path.name}: each entry must be a mapping")
        ctx = {k: entry.get(k, defaults.get(k)) for k in defaults}
        entity_type = ctx["entity_type"] or ENTITY_FOR_TABLE.get(ctx["target_table"] or "") or subdir_entity
        if entity_type not in TABLE_FOR_ENTITY:
            raise ValueError(f"{path.name}: unknown entity_type {entity_type!r}")
        target_table = ctx["target_table"] or TABLE_FOR_ENTITY[entity_type]
        target_key = ctx["target_key"]
        if not target_key:
            raise ValueError(f"{path.name}: target_key is required")
        overrides = entry.get("overrides")
        if not isinstance(overrides, list) or not overrides:
            raise ValueError(f"{path.name}: entry {target_key!r} needs a non-empty 'overrides' list")
        for ov in overrides:
            if not isinstance(ov, dict):
                raise ValueError(f"{path.name}: override items must be mappings")
            mode = ov.get("override_mode", "merge")
            patch = {k: ov[k] for k in _PATCH_FIELDS if k in ov}
            patch.setdefault("sub_id", "general")
            selector = {k: ov[k] for k in _SELECTOR_FIELDS if k in ov}
            payload = {**patch, **({"selector": selector} if selector else {})}
            spec = ManualOverrideSpec(
                override_id=str(ov.get("override_id") or ""),
                target_table=target_table,
                target_key=str(target_key),
                override_mode=mode,
                patch_payload=payload,
                watch_entity_hash=ov.get("watch_entity_hash", ctx["watch_entity_hash"]),
                reason=str(ov.get("reason") or ctx["reason"] or ""),
                author=str(ov.get("author") or ctx["author"] or "maintainer"),
            )
            if not spec.override_id:
                raise ValueError(f"{path.name}: override_id is required")
            if not spec.reason:
                raise ValueError(f"{path.name}: override {spec.override_id!r} requires a reason")
            if mode in ("merge", "replace"):
                kind = patch.get("mechanic_kind", "formal_mechanic")
                if kind not in MECHANIC_KINDS:
                    raise ValueError(f"{path.name}: override {spec.override_id!r} has invalid mechanic_kind {kind!r}")
                if mode == "replace" and not patch.get("summary_zh"):
                    raise ValueError(f"{path.name}: replace override {spec.override_id!r} requires summary_zh")
                if patch.get("structured_params") is not None and not isinstance(patch["structured_params"], dict):
                    raise ValueError(f"{path.name}: structured_params of {spec.override_id!r} must be a mapping")
            items.append({"spec": spec, "entity_type": entity_type, "patch": patch, "selector": selector, "file": _display_path(path)})
    return items


def _current_entity_hash(conn: sqlite3.Connection, target_table: str, target_key: str) -> str | None:
    id_col = HASH_LOOKUP.get(target_table)
    if id_col is None:
        return None
    row = conn.execute(f"SELECT content_hash FROM {target_table} WHERE {id_col} = ?", (target_key,)).fetchone()
    return row["content_hash"] if row is not None else None


def _upsert_override_row(conn: sqlite3.Connection, spec: ManualOverrideSpec, now: str) -> None:
    conn.execute(
        """
        INSERT INTO manual_overrides (
            override_id, target_table, target_key, override_mode, patch_payload_json,
            watch_entity_hash, reason, author, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(override_id) DO UPDATE SET
            target_table = excluded.target_table,
            target_key = excluded.target_key,
            override_mode = excluded.override_mode,
            patch_payload_json = excluded.patch_payload_json,
            watch_entity_hash = excluded.watch_entity_hash,
            reason = excluded.reason,
            author = excluded.author,
            updated_at = excluded.updated_at
        """,
        (
            spec.override_id, spec.target_table, spec.target_key, spec.override_mode,
            canonical_json(spec.patch_payload), spec.watch_entity_hash, spec.reason, spec.author, now,
        ),
    )


def _merge_base(conn: sqlite3.Connection, entity_type: str, entity_id: str, sub_id: str, code: str | None) -> sqlite3.Row | None:
    if not code:
        return None
    rows = conn.execute(
        """
        SELECT * FROM entity_mechanics
        WHERE entity_type = ? AND entity_id = ? AND sub_id = ? AND mechanic_code = ?
          AND source_layer != 'L5_manual' AND patch_status = 'active' AND verification_status != 'draft'
        """,
        (entity_type, entity_id, sub_id, code),
    ).fetchall()
    if not rows:
        return None
    rows = sorted(rows, key=lambda r: (MERGE_BASE_ORDER.index(r["source_layer"]) if r["source_layer"] in MERGE_BASE_ORDER else 99, r["mech_id"]))
    return rows[0]


def _apply_upsert(conn: sqlite3.Connection, item: dict[str, Any], stale: bool, glossary: set[str], now: str) -> str:
    spec: ManualOverrideSpec = item["spec"]
    patch = item["patch"]
    etype, eid = item["entity_type"], spec.target_key
    sub_id = str(patch.get("sub_id") or "general")
    code = patch.get("mechanic_code")
    if code is not None and code not in glossary:
        raise ValueError(f"override {spec.override_id!r}: mechanic_code {code!r} not in mechanic_glossary")

    params: dict[str, Any] = {}
    tags: list[str] = []
    summary = patch.get("summary_zh")
    excerpt = patch.get("raw_excerpt")
    kind = patch.get("mechanic_kind", "formal_mechanic")
    if spec.override_mode == "merge":
        base = _merge_base(conn, etype, eid, sub_id, code)
        if base is not None:
            params.update(json.loads(base["structured_params_json"] or "{}") or {})
            tags.extend(json.loads(base["tags_json"] or "[]"))
            summary = summary or base["summary_zh"]
            excerpt = excerpt or base["raw_excerpt"]
            kind = patch.get("mechanic_kind", base["mechanic_kind"])
    params.update(patch.get("structured_params") or {})
    for tag in patch.get("tags") or []:
        if tag not in tags:
            tags.append(tag)
    if not summary:
        raise ValueError(f"override {spec.override_id!r}: summary_zh required (no lower-layer base to merge)")
    excerpt = excerpt or summary

    mech_id = make_mech_id(etype, eid, sub_id, "L5_manual", spec.override_id)
    status = "needs_recheck" if stale else "verified"
    conn.execute(
        """
        INSERT INTO entity_mechanics (
            mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind, tags_json,
            structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid, source_url,
            source_timestamp_sec, source_revid, discovered_version, confidence, verification_status,
            patch_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'L5_manual', NULL, ?, NULL, ?, ?, ?, ?, 'active', ?)
        ON CONFLICT(mech_id) DO UPDATE SET
            mechanic_code = excluded.mechanic_code,
            mechanic_kind = excluded.mechanic_kind,
            tags_json = excluded.tags_json,
            structured_params_json = excluded.structured_params_json,
            summary_zh = excluded.summary_zh,
            raw_excerpt = excluded.raw_excerpt,
            source_url = excluded.source_url,
            source_revid = excluded.source_revid,
            discovered_version = excluded.discovered_version,
            confidence = excluded.confidence,
            verification_status = excluded.verification_status,
            patch_status = 'active',
            updated_at = excluded.updated_at
        """,
        (
            mech_id, etype, eid, sub_id, code, kind, canonical_json(tags),
            canonical_json(params) if params else None, summary, excerpt,
            patch.get("source_url"), f"override:{spec.override_id}", patch.get("discovered_version"),
            float(patch.get("confidence", 0.95)), status, now,
        ),
    )
    return mech_id


def _deprecate_targets(conn: sqlite3.Connection, item: dict[str, Any]) -> list[str]:
    spec: ManualOverrideSpec = item["spec"]
    selector = item["selector"]
    live = ",".join("?" for _ in LIVE_PATCH_STATUSES)
    if selector.get("target_mech_ids"):
        ids = [str(x) for x in selector["target_mech_ids"]]
        marks = ",".join("?" for _ in ids)
        rows = conn.execute(
            f"SELECT mech_id FROM entity_mechanics WHERE mech_id IN ({marks}) AND entity_id = ? AND patch_status IN ({live})",
            (*ids, spec.target_key, *LIVE_PATCH_STATUSES),
        ).fetchall()
    else:
        sql = (
            f"SELECT mech_id FROM entity_mechanics WHERE entity_type = ? AND entity_id = ? "
            f"AND source_layer != 'L5_manual' AND patch_status IN ({live})"
        )
        params: list[Any] = [item["entity_type"], spec.target_key, *LIVE_PATCH_STATUSES]
        sub = selector.get("target_sub_id") or item["patch"].get("sub_id")
        if sub and sub != "*":
            sql += " AND sub_id = ?"
            params.append(sub)
        code = selector.get("target_mechanic_code") or item["patch"].get("mechanic_code")
        if code:
            sql += " AND mechanic_code = ?"
            params.append(code)
        layers = selector.get("target_source_layers")
        if layers:
            sql += f" AND source_layer IN ({','.join('?' for _ in layers)})"
            params.extend(layers)
        if not (code or layers or (sub and sub not in ("*", "general"))):
            raise ValueError(f"deprecate override {spec.override_id!r} needs a selector (mech ids, sub_id, code or layers)")
        rows = conn.execute(sql, params).fetchall()
    out = []
    for row in rows:
        if deprecate_mechanic(conn, row["mech_id"], authority="L5_manual"):
            out.append(row["mech_id"])
    return out


def apply_manual_overrides(conn: sqlite3.Connection, overrides_dir: Path | None = None, prune: bool = False) -> dict[str, Any]:
    """Compile L5 YAML into manual_overrides and patch entity_mechanics (L5_manual / verified).

    ``prune=True`` removes manual_overrides rows (and archives their L5 mechanics) whose YAML is gone.
    """
    now = utc_now_iso()
    glossary = {r["mechanic_code"] for r in conn.execute("SELECT mechanic_code FROM mechanic_glossary")}
    result: dict[str, Any] = {
        "files": [], "overrides_upserted": 0, "mechanics_upserted": [], "mechanics_deprecated": [],
        "stale": [], "errors": [], "pruned": [],
    }
    seen_ids: set[str] = set()
    for path in discover_override_files(overrides_dir):
        try:
            items = load_override_file(path)
        except (ValueError, yaml.YAMLError, Exception) as exc:  # noqa: BLE001 - report & continue per file
            result["errors"].append({"file": _display_path(path), "error": str(exc)})
            continue
        result["files"].append(_display_path(path))
        for item in items:
            spec: ManualOverrideSpec = item["spec"]
            if spec.override_id in seen_ids:
                result["errors"].append({"file": item["file"], "override_id": spec.override_id, "error": "duplicate override_id"})
                continue
            seen_ids.add(spec.override_id)
            try:
                current_hash = _current_entity_hash(conn, spec.target_table, spec.target_key)
                stale = bool(spec.watch_entity_hash and current_hash and spec.watch_entity_hash != current_hash)
                _upsert_override_row(conn, spec, now)
                result["overrides_upserted"] += 1
                linked: list[str] = []
                if spec.override_mode in ("merge", "replace"):
                    mech_id = _apply_upsert(conn, item, stale, glossary, now)
                    result["mechanics_upserted"].append(mech_id)
                    linked.append(mech_id)
                elif not stale:
                    result["mechanics_deprecated"].extend(_deprecate_targets(conn, item))
                if stale:
                    # Also push lower-layer mechanics on the same dimension back to review.
                    code = item["patch"].get("mechanic_code")
                    sql = (
                        "SELECT mech_id FROM entity_mechanics WHERE entity_type = ? AND entity_id = ? "
                        "AND source_layer != 'L5_manual' AND patch_status IN ('active', 'suspected_fixed')"
                    )
                    params: list[Any] = [item["entity_type"], spec.target_key]
                    if code:
                        sql += " AND mechanic_code = ?"
                        params.append(code)
                    for row in conn.execute(sql, params).fetchall():
                        if flag_needs_recheck(conn, row["mech_id"]):
                            linked.append(row["mech_id"])
                    insert_conflict(
                        conn, item["entity_type"], spec.target_key, item["patch"].get("sub_id"), "override_stale",
                        "L5_manual", "L1_blackboard",
                        {"override_id": spec.override_id, "watch_entity_hash": spec.watch_entity_hash,
                         "current_entity_hash": current_hash, "linked_mech_ids": sorted(linked), "file": item["file"]},
                        ["override_stale", spec.override_id, spec.watch_entity_hash, current_hash],
                    )
                    result["stale"].append(spec.override_id)
            except (ValueError, sqlite3.DatabaseError) as exc:
                result["errors"].append({"file": item["file"], "override_id": spec.override_id, "error": str(exc)})

    if prune:
        for row in conn.execute("SELECT override_id FROM manual_overrides").fetchall():
            if row["override_id"] in seen_ids:
                continue
            for mech in conn.execute(
                "SELECT mech_id FROM entity_mechanics WHERE source_layer = 'L5_manual' AND source_revid = ? AND patch_status != 'deprecated'",
                (f"override:{row['override_id']}",),
            ).fetchall():
                deprecate_mechanic(conn, mech["mech_id"], authority="L5_manual")
            conn.execute("DELETE FROM manual_overrides WHERE override_id = ?", (row["override_id"],))
            result["pruned"].append(row["override_id"])
    return result
