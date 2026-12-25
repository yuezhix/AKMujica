"""Idempotent L1 gamedata ETL (ADD v1.1 §3.1, §4.2, §5.1 Track A, §5.2 sub-pipeline 1).

``ingest_l1_directory`` reads a local gamedata checkout / fetcher cache / flat directory
and idempotently upserts operators, phases, talents, skills, modules, summons, enemies,
stages, items, base skills, roguelike relics and official aliases. Entity ``content_hash``
diffs against existing rows are logged into ``entity_diff_log``; hidden blackboard keys
are emitted into ``entity_mechanics`` (``L1_blackboard`` / ``blackboard_hidden`` /
``BLACKBOARD_HIDDEN`` / ``auto_parsed``); unknown upstream fields go to
``schema_drift_log``; per-file metadata + data version go to ``raw_documents``.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import sqlite3
from pathlib import Path
from typing import Any, Iterable

from akmujica.db import log_entity_diff, record_raw_document
from akmujica.hashing import canonical_json, make_mech_id, sha256_json, sha256_text, utc_now_iso
from pipelines.l1_gamedata.blackboard import analyze_hidden_track, level_label, merge_hidden_summaries
from pipelines.l1_gamedata.drift import (
    KNOWN_CHARACTER_KEYS,
    KNOWN_ENEMY_ATTRIBUTE_KEYS,
    KNOWN_ENEMY_DATA_KEYS,
    KNOWN_ENEMY_LEVEL_TYPES,
    KNOWN_PROFESSIONS,
    KNOWN_SKILL_KEYS,
    KNOWN_SKILL_LEVEL_KEYS,
    KNOWN_SUB_PROFESSIONS,
    detect_schema_drift,
)
from pipelines.l1_gamedata.fetcher import parse_data_version, read_manifest, resolve_local_layout
from pipelines.l1_gamedata.levels import (
    compute_effective_enemy_stats,
    ensure_snapshot,
    ingest_level_files,
    normalize_enemy_data,
)

logger = logging.getLogger(__name__)

EXCEL_TABLES = (
    "character_table.json",
    "char_patch_table.json",
    "char_meta_table.json",
    "skill_table.json",
    "uniequip_table.json",
    "battle_equip_table.json",
    "enemy_handbook_table.json",
    "stage_table.json",
    "item_table.json",
    "building_data.json",
    "roguelike_topic_table.json",
    "range_table.json",
    "crisis_v2_table.json",
)
# Tables whose absence (offline cache without them) is expected and must never fail ingestion.
OPTIONAL_EXCEL_TABLES = frozenset({"char_meta_table.json", "crisis_v2_table.json"})
CRISIS_V2_STAGE_TYPE = "CRISIS_V2"
NON_OPERATOR_PROFESSIONS = frozenset({"TOKEN", "TRAP"})
SP_TYPE_MAP = {1: "INCREASE_WITH_TIME", 2: "INCREASE_WHEN_ATTACK", 4: "INCREASE_WHEN_TAKEN_DAMAGE", 8: "ON_DEPLOY"}
SKILL_TYPE_MAP = {0: "PASSIVE", 1: "MANUAL", 2: "AUTO"}
ENEMY_LEVEL_MAP = {0: "NORMAL", 1: "ELITE", 2: "BOSS"}
PRIMARY_ALIAS_TYPE = {"CN": "official_zh", "EN": "official_en", "JP": "official_jp", "KR": "official_kr"}
UNDOCUMENTED_PATH_RE = re.compile(
    r"(?i)(attribute|keyframe|blackboard|immun|mass_?level|taunt_?level|sp_?data|\.duration|levels_stats)"
)
_MISSING = object()
_DIFF_LIMIT = 80


# ---------------------------------------------------------------------------
# small parsers
# ---------------------------------------------------------------------------


def parse_rarity(value: Any) -> int:
    """``TIER_6`` -> 6; legacy 0-indexed ints (5) -> 6."""
    if isinstance(value, str):
        m = re.search(r"(\d+)", value)
        if value.upper().startswith("TIER") and m:
            return int(m.group(1))
        if value.strip().isdigit():
            return int(value) + 1
        return 0
    if isinstance(value, bool):
        return 0
    if isinstance(value, (int, float)):
        return int(value) + 1
    return 0


def parse_phase(value: Any) -> int:
    if isinstance(value, str):
        m = re.search(r"(\d+)", value)
        return int(m.group(1)) if m else 0
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return int(value)
    return 0


def _enum(value: Any, mapping: dict[int, str], default: str = "") -> str:
    if value is None:
        return default
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return mapping.get(int(value), str(int(value)))
    return str(value)


def _load_json(path: Path | None) -> Any:
    if path is None or not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("failed to load %s: %s", path, exc)
        return None


def _truncate(value: Any, limit: int = 400) -> Any:
    try:
        text = canonical_json(value)
    except (TypeError, ValueError):
        return repr(value)[:limit]
    return value if len(text) <= limit else f"<{type(value).__name__} len={len(text)} sha={sha256_text(text)[:12]}>"


def _flat_diff(old: Any, new: Any, path: str, out: list[tuple[str, Any, Any]]) -> None:
    if isinstance(old, dict) and isinstance(new, dict):
        for k in sorted(set(old) | set(new), key=str):
            _flat_diff(old.get(k, _MISSING), new.get(k, _MISSING), f"{path}.{k}" if path else str(k), out)
    elif isinstance(old, list) and isinstance(new, list) and len(old) == len(new):
        for i, (a, b) in enumerate(zip(old, new)):
            _flat_diff(a, b, f"{path}[{i}]", out)
    elif old != new:
        out.append((path, None if old is _MISSING else old, None if new is _MISSING else new))


# ---------------------------------------------------------------------------
# context & generic entity sync
# ---------------------------------------------------------------------------


class _Ctx:
    def __init__(self, conn: sqlite3.Connection, snapshot_id: str, server: str, data_version: str | None) -> None:
        self.conn = conn
        self.snapshot_id = snapshot_id
        self.server = server
        self.data_version = data_version
        self.now = utc_now_iso()
        self.summary: dict[str, Any] = {}
        self.warnings: list[str] = []
        self.diff_counts = {"added": 0, "modified": 0, "removed": 0, "undocumented": 0}
        self.mech_existing: dict[str, tuple[str | None, str, str]] = {
            r[0]: (r[1], r[2], r[3])
            for r in conn.execute(
                "SELECT mech_id, structured_params_json, verification_status, patch_status "
                "FROM entity_mechanics WHERE source_layer = 'L1_blackboard'"
            )
        }
        self.mech_seen: set[str] = set()
        self.mech_sources: set[str] = set()
        self.mech_counts = {"added": 0, "updated": 0, "unchanged": 0, "deprecated": 0}
        self.drift: list[dict] = []


class _EntitySync:
    def __init__(
        self,
        ctx: _Ctx,
        table: str,
        pk: str,
        entity_type: str,
        json_columns: Iterable[str],
        scope_sql: str = "",
        scope_params: tuple = (),
    ) -> None:
        self.ctx = ctx
        self.table = table
        self.pk = pk
        self.entity_type = entity_type
        self.json_columns = frozenset(json_columns)
        self.existing: dict[str, dict] = {
            r[pk]: dict(r) for r in self._rows(f"SELECT * FROM {table} {scope_sql}", scope_params)
        }
        self.seen: set[str] = set()
        self.counts = {"added": 0, "modified": 0, "unchanged": 0, "removed": 0}

    def _rows(self, sql: str, params: tuple) -> list[dict]:
        cur = self.ctx.conn.execute(sql, params)
        cols = [d[0] for d in cur.description]
        return [dict(zip(cols, row)) for row in cur.fetchall()]

    def _decode(self, row: dict) -> dict:
        out = {}
        for k, v in row.items():
            if k in ("content_hash", "updated_snapshot_id"):
                continue
            if k in self.json_columns and isinstance(v, str):
                try:
                    v = json.loads(v)
                except json.JSONDecodeError:
                    pass
            out[k] = v
        return out

    def upsert(self, row: dict) -> str:
        pk_val = row[self.pk]
        self.seen.add(pk_val)
        basis = {k: v for k, v in row.items() if k not in ("content_hash", "updated_snapshot_id")}
        content_hash = sha256_json(basis)
        old = self.existing.get(pk_val)
        if old is not None and old.get("content_hash") == content_hash:
            self.counts["unchanged"] += 1
            return "unchanged"
        db_row = {k: (canonical_json(v) if k in self.json_columns else v) for k, v in row.items()}
        db_row["content_hash"] = content_hash
        cols = list(db_row)
        updates = ", ".join(f"{c} = excluded.{c}" for c in cols if c != self.pk)
        self.ctx.conn.execute(
            f"INSERT INTO {self.table} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)}) "
            f"ON CONFLICT({self.pk}) DO UPDATE SET {updates}",
            tuple(db_row[c] for c in cols),
        )
        if old is None:
            self.counts["added"] += 1
            self.ctx.diff_counts["added"] += 1
            log_entity_diff(
                self.ctx.conn, self.ctx.snapshot_id, self.entity_type, pk_val, "added",
                {"content_hash": {"old": None, "new": content_hash}},
            )
            return "added"
        changes: list[tuple[str, Any, Any]] = []
        _flat_diff(self._decode(old), basis, "", changes)
        undocumented = any(UNDOCUMENTED_PATH_RE.search(p) for p, _, _ in changes)
        field_diffs = {
            "content_hash": {"old": old.get("content_hash"), "new": content_hash},
            "changes": {p: {"old": _truncate(a), "new": _truncate(b)} for p, a, b in changes[:_DIFF_LIMIT]},
            "total_changes": len(changes),
            "truncated": len(changes) > _DIFF_LIMIT,
        }
        log_entity_diff(self.ctx.conn, self.ctx.snapshot_id, self.entity_type, pk_val, "modified", field_diffs, undocumented)
        self.counts["modified"] += 1
        self.ctx.diff_counts["modified"] += 1
        if undocumented:
            self.ctx.diff_counts["undocumented"] += 1
        return "modified"

    def finalize(self) -> None:
        for pk_val in sorted(set(self.existing) - self.seen):
            still = self.ctx.conn.execute(f"SELECT 1 FROM {self.table} WHERE {self.pk} = ?", (pk_val,)).fetchone()
            log_entity_diff(
                self.ctx.conn, self.ctx.snapshot_id, self.entity_type, pk_val, "removed",
                {"content_hash": {"old": self.existing[pk_val].get("content_hash"), "new": None}},
            )
            if still:
                self.ctx.conn.execute(f"DELETE FROM {self.table} WHERE {self.pk} = ?", (pk_val,))
            self.counts["removed"] += 1
            self.ctx.diff_counts["removed"] += 1


# ---------------------------------------------------------------------------
# hidden blackboard mechanics
# ---------------------------------------------------------------------------


def _ensure_blackboard_glossary(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        INSERT OR IGNORE INTO mechanic_glossary (mechanic_code, name_zh, name_en, category, definition_zh, updated_at)
        VALUES ('BLACKBOARD_HIDDEN', '隐藏 Blackboard 参数', 'Hidden Blackboard Parameter', 'hidden_param',
                '官表 blackboard 中存在但未被前端描述文案引用的参数。', ?)
        """,
        (utc_now_iso(),),
    )


def _emit_hidden_mechanics(
    ctx: _Ctx,
    entity_type: str,
    entity_id: str,
    sub_id: str,
    source: str,
    label_zh: str,
    hidden: list[dict],
    confidence: float,
) -> None:
    for item in hidden:
        key = item["key"]
        mech_id = make_mech_id(entity_type, entity_id, sub_id, "L1_blackboard", f"{source}|{key.lower()}")
        ctx.mech_seen.add(mech_id)
        params = {"source": source, "key": key, **{k: v for k, v in item.items() if k != "key"}}
        params_json = canonical_json(params)
        tags = ["blackboard_hidden"]
        if item.get("grows"):
            tags.append("hidden_growth")
        if not item.get("fully_hidden", True):
            tags.append("partially_hidden")
        growth_txt = ""
        tracks = item.get("tracks") or [item]
        for tr in tracks:
            pairs = [(lab, v) for lab, v in zip(tr.get("labels") or [], tr.get("values") or []) if v is not None]
            if item.get("grows") and len(pairs) >= 2 and tr.get("growth_kind"):
                growth_txt = f"（{pairs[0][0]}={pairs[0][1]} → {pairs[-1][0]}={pairs[-1][1]}，文案未体现该成长）"
                break
        summary_zh = f"{label_zh}存在描述未引用的隐藏 Blackboard 参数「{key}」{growth_txt}"
        excerpt = canonical_json(
            [{"track": tr.get("track", source), "values": dict(zip(tr.get("labels") or [], tr.get("values") or []))} for tr in tracks]
        )
        existing = ctx.mech_existing.get(mech_id)
        if existing is None:
            ctx.conn.execute(
                """
                INSERT INTO entity_mechanics (
                    mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind, tags_json,
                    structured_params_json, summary_zh, raw_excerpt, source_layer, source_revid,
                    discovered_version, confidence, verification_status, patch_status, updated_at
                ) VALUES (?, ?, ?, ?, 'BLACKBOARD_HIDDEN', 'blackboard_hidden', ?, ?, ?, ?, 'L1_blackboard', ?, ?, ?, 'auto_parsed', 'active', ?)
                """,
                (
                    mech_id, entity_type, entity_id, sub_id, canonical_json(tags), params_json, summary_zh,
                    excerpt, ctx.data_version, ctx.data_version, confidence, ctx.now,
                ),
            )
            ctx.mech_existing[mech_id] = (params_json, "auto_parsed", "active")
            ctx.mech_counts["added"] += 1
        elif existing[0] == params_json and existing[2] == "active":
            ctx.mech_counts["unchanged"] += 1
        else:
            ctx.conn.execute(
                """
                UPDATE entity_mechanics SET
                    tags_json = ?, structured_params_json = ?, summary_zh = ?, raw_excerpt = ?,
                    source_revid = ?, confidence = ?,
                    verification_status = CASE WHEN verification_status = 'verified' AND structured_params_json IS NOT ?
                                               THEN 'needs_recheck' ELSE verification_status END,
                    patch_status = CASE WHEN patch_status = 'deprecated' THEN 'active' ELSE patch_status END,
                    updated_at = ?
                WHERE mech_id = ?
                """,
                (canonical_json(tags), params_json, summary_zh, excerpt, ctx.data_version, confidence, params_json, ctx.now, mech_id),
            )
            ctx.mech_existing[mech_id] = (params_json, existing[1], "active")
            ctx.mech_counts["updated"] += 1


def _deprecate_stale_mechanics(ctx: _Ctx) -> None:
    for mech_id, (params_json, _vs, patch_status) in list(ctx.mech_existing.items()):
        if mech_id in ctx.mech_seen or patch_status != "active":
            continue
        try:
            source = json.loads(params_json or "{}").get("source")
        except json.JSONDecodeError:
            source = None
        if source not in ctx.mech_sources:
            continue
        ctx.conn.execute(
            "UPDATE entity_mechanics SET patch_status = 'deprecated', updated_at = ? WHERE mech_id = ?",
            (ctx.now, mech_id),
        )
        ctx.mech_counts["deprecated"] += 1


# ---------------------------------------------------------------------------
# operators / talents / phases / summons
# ---------------------------------------------------------------------------


def _clean_blackboard(bb: Any) -> list[dict]:
    out = []
    for e in bb or []:
        if isinstance(e, dict) and e.get("key") is not None:
            item = {"key": e.get("key"), "value": e.get("value")}
            if e.get("valueStr") not in (None, ""):
                item["valueStr"] = e.get("valueStr")
            out.append(item)
    return out


def _token_owner_map(chars: dict[str, dict]) -> dict[str, str]:
    owners: dict[str, str] = {}
    for cid in sorted(chars):
        c = chars[cid]
        keys: list[str] = list((c.get("displayTokenDict") or {}).keys())
        keys += [s.get("overrideTokenKey") for s in c.get("skills") or [] if isinstance(s, dict)]
        for t in c.get("talents") or []:
            for cand in (t or {}).get("candidates") or []:
                keys.append((cand or {}).get("tokenKey"))
        for k in keys:
            if k and k not in owners:
                owners[k] = cid
    return owners


def _talent_rows(char_id: str, char: dict) -> list[dict]:
    rows = []
    for idx, talent in enumerate(char.get("talents") or []):
        cands = []
        tracks = []
        name = ""
        for ci, cand in enumerate((talent or {}).get("candidates") or []):
            if not isinstance(cand, dict):
                continue
            cond = cand.get("unlockCondition") or {}
            clean = {
                "phase": parse_phase(cond.get("phase")),
                "level": cond.get("level"),
                "required_potential_rank": cand.get("requiredPotentialRank", 0),
                "name": cand.get("name"),
                "description": cand.get("description"),
                "range_id": cand.get("rangeId"),
                "prefab_key": cand.get("prefabKey"),
                "token_key": cand.get("tokenKey"),
                "is_hide_talent": bool(cand.get("isHideTalent")),
                "blackboard": _clean_blackboard(cand.get("blackboard")),
            }
            name = name or (cand.get("name") or "")
            cands.append(clean)
            lab = f"E{clean['phase']}P{clean['required_potential_rank'] + 1 if isinstance(clean['required_potential_rank'], int) else 1}"
            tracks.append((f"cand{ci}:{lab}", analyze_hidden_track([{"description": clean["description"], "blackboard": clean["blackboard"]}], [lab])))
        hidden = merge_hidden_summaries(tracks)
        rows.append({"talent_index": idx, "name_zh": name, "candidates": cands, "hidden": hidden})
    return rows


def _phase_rows(char: dict) -> list[dict]:
    rows = []
    for idx, ph in enumerate(char.get("phases") or []):
        ph = ph or {}
        rows.append(
            {
                "phase_index": idx,
                "range_id": ph.get("rangeId"),
                "max_level": int(ph.get("maxLevel") or 1),
                "attributes_keyframes": ph.get("attributesKeyFrames") or [],
                "evolve_cost": ph.get("evolveCost") or [],
            }
        )
    return rows


def _sync_children(ctx: _Ctx, char_id: str, char: dict) -> list[dict]:
    conn = ctx.conn
    phases = _phase_rows(char)
    for p in phases:
        conn.execute(
            """
            INSERT INTO operator_phases (char_id, phase_index, range_id, max_level, attributes_keyframes_json, evolve_cost_json)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(char_id, phase_index) DO UPDATE SET
                range_id = excluded.range_id, max_level = excluded.max_level,
                attributes_keyframes_json = excluded.attributes_keyframes_json,
                evolve_cost_json = excluded.evolve_cost_json
            """,
            (char_id, p["phase_index"], p["range_id"], p["max_level"], canonical_json(p["attributes_keyframes"]), canonical_json(p["evolve_cost"])),
        )
    conn.execute("DELETE FROM operator_phases WHERE char_id = ? AND phase_index >= ?", (char_id, len(phases)))
    talents = _talent_rows(char_id, char)
    for t in talents:
        conn.execute(
            """
            INSERT INTO operator_talents (char_id, talent_index, name_zh, candidates_json, hidden_blackboard_keys_json, content_hash)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(char_id, talent_index) DO UPDATE SET
                name_zh = excluded.name_zh, candidates_json = excluded.candidates_json,
                hidden_blackboard_keys_json = excluded.hidden_blackboard_keys_json,
                content_hash = excluded.content_hash
            """,
            (
                char_id, t["talent_index"], t["name_zh"], canonical_json(t["candidates"]),
                canonical_json(t["hidden"]), sha256_json(t["candidates"]),
            ),
        )
    conn.execute("DELETE FROM operator_talents WHERE char_id = ? AND talent_index >= ?", (char_id, len(talents)))
    return talents


def _ingest_operators(ctx: _Ctx, tables: dict[str, Any]) -> dict[str, dict]:
    char_table = tables.get("character_table.json")
    patch_table = tables.get("char_patch_table.json") or {}
    meta_table = tables.get("char_meta_table.json") or {}
    if not isinstance(char_table, dict):
        return {}
    ctx.drift += detect_schema_drift(
        ctx.conn, ctx.snapshot_id, "character_table", char_table, KNOWN_CHARACTER_KEYS,
        {"profession": KNOWN_PROFESSIONS, "subProfessionId": KNOWN_SUB_PROFESSIONS},
    )
    base_of: dict[str, str] = {}
    for base_id, group in (meta_table.get("spCharGroups") or {}).items():
        for alt in group or []:
            if alt != base_id:
                base_of.setdefault(alt, base_id)
    patch_chars: dict[str, dict] = dict(patch_table.get("patchChars") or {})
    for info_key, info in (patch_table.get("infos") or {}).items():
        default = (info or {}).get("default") or info_key
        for tmpl in (info or {}).get("tmplIds") or []:
            if tmpl != default:
                base_of[tmpl] = default
    if patch_chars:
        ctx.drift += detect_schema_drift(
            ctx.conn, ctx.snapshot_id, "char_patch_table", patch_chars, KNOWN_CHARACTER_KEYS,
            {"profession": KNOWN_PROFESSIONS, "subProfessionId": KNOWN_SUB_PROFESSIONS},
        )

    operators: dict[str, dict] = {}
    tokens: dict[str, dict] = {}
    for cid, char in char_table.items():
        if not isinstance(char, dict):
            continue
        prof = str(char.get("profession") or "")
        if prof in NON_OPERATOR_PROFESSIONS or cid.startswith(("token_", "trap_")):
            tokens[cid] = char
        else:
            operators[cid] = char
    for cid, char in patch_chars.items():
        if isinstance(char, dict) and cid not in operators:
            operators[cid] = char

    sync = _EntitySync(
        ctx, "operators", "char_id", "operator", ("tag_list_json", "potential_ranks_json", "raw_json"),
        "WHERE server = ?", (ctx.server,),
    )
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    aliases: list[tuple[str, str, str, str]] = []
    talents_by_char: dict[str, list[dict]] = {}
    for cid in sorted(operators):
        char = operators[cid]
        name = char.get("name") or cid
        appellation = char.get("appellation")
        sync.upsert(
            {
                "char_id": cid,
                "base_char_id": base_of.get(cid),
                "server": ctx.server,
                "name_zh": name,
                "name_en": appellation if ctx.server == "CN" else (name if ctx.server == "EN" else appellation),
                "appellation": appellation,
                "profession": str(char.get("profession") or "UNKNOWN"),
                "sub_profession_id": str(char.get("subProfessionId") or ""),
                "rarity": parse_rarity(char.get("rarity")),
                "position": str(char.get("position") or "NONE"),
                "is_not_obtainable": 1 if char.get("isNotObtainable") else 0,
                "tag_list_json": char.get("tagList") or [],
                "potential_ranks_json": char.get("potentialRanks") or [],
                "raw_json": char,
                "updated_snapshot_id": ctx.snapshot_id,
            }
        )
        talents_by_char[cid] = _sync_children(ctx, cid, char)
        aliases.append(("operator", cid, name, primary_alias))
        if appellation and appellation != name:
            aliases.append(("operator", cid, appellation, "official_en"))
    ctx.summary["operators"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("operators", sync, "char_patch_table.json" in tables))
    ctx.summary.setdefault("_aliases", []).extend(aliases)

    ctx.mech_sources.add("talent")
    for cid, talents in talents_by_char.items():
        name = operators[cid].get("name") or cid
        for t in talents:
            _emit_hidden_mechanics(
                ctx, "operator", cid, f"talent_{t['talent_index'] + 1}", "talent",
                f"干员「{name}」天赋{t['talent_index'] + 1}「{t['name_zh']}」", t["hidden"], 0.7,
            )

    # summons
    owners = _token_owner_map({**operators})
    ctx.summary["_tokens"] = (tokens, owners)
    return operators


def _ingest_summons(ctx: _Ctx, skills_table: dict | None, operator_ids: set[str]) -> None:
    tokens, owners = ctx.summary.pop("_tokens", ({}, {}))
    if not tokens:
        return
    sync = _EntitySync(ctx, "summons", "summon_id", "summon", ("phases_json", "skills_json", "talents_json", "raw_json"))
    skipped = 0
    for tid in sorted(tokens):
        tok = tokens[tid]
        prof = str(tok.get("profession") or "TOKEN")
        if prof == "TRAP" and tid not in owners:
            skipped += 1
            continue
        skills = []
        for s in tok.get("skills") or []:
            sid = (s or {}).get("skillId")
            if not sid:
                continue
            entry = (skills_table or {}).get(sid) or {}
            skills.append({"skill_id": sid, "levels": _skill_levels(entry)})
        owner = owners.get(tid)
        sync.upsert(
            {
                "summon_id": tid,
                "owner_char_id": owner if owner in operator_ids else None,
                "name_zh": tok.get("name") or tid,
                "profession": prof,
                "sub_profession_id": str(tok.get("subProfessionId") or ""),
                "position": str(tok.get("position")) if tok.get("position") else None,
                "phases_json": _phase_rows(tok),
                "skills_json": skills,
                "talents_json": [{"talent_index": t["talent_index"], "candidates": t["candidates"]} for t in _talent_rows(tid, tok)],
                "raw_json": tok,
            }
        )
    sync.counts["skipped_traps"] = skipped
    ctx.summary["summons"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("summons", sync, True))


# ---------------------------------------------------------------------------
# skills / modules
# ---------------------------------------------------------------------------


def _skill_levels(entry: dict) -> list[dict]:
    levels = entry.get("levels") or []
    n = len(levels)
    out = []
    for i, lv in enumerate(levels):
        lv = lv or {}
        out.append(
            {
                "level": i + 1,
                "label": level_label(i, n),
                "name": lv.get("name"),
                "description": lv.get("description"),
                "range_id": lv.get("rangeId"),
                "skill_type": _enum(lv.get("skillType"), SKILL_TYPE_MAP),
                "duration_type": lv.get("durationType"),
                "sp_data": lv.get("spData"),
                "duration": lv.get("duration"),
                "prefab_id": lv.get("prefabId"),
                "blackboard": _clean_blackboard(lv.get("blackboard")),
            }
        )
    return out


def _ingest_skills(ctx: _Ctx, skill_table: dict, operators: dict[str, dict]) -> None:
    ctx.drift += detect_schema_drift(ctx.conn, ctx.snapshot_id, "skill_table", skill_table, KNOWN_SKILL_KEYS, None)
    first_levels = {sid: (e.get("levels") or [{}])[0] for sid, e in skill_table.items() if isinstance(e, dict) and e.get("levels")}
    ctx.drift += detect_schema_drift(ctx.conn, ctx.snapshot_id, "skill_table.levels", first_levels, KNOWN_SKILL_LEVEL_KEYS, None)
    patch_ids = {cid for cid, c in operators.items() if cid not in (ctx.summary.get("_char_table_ids") or set())}
    owner: dict[str, tuple[str, int]] = {}
    for cid in sorted(operators, key=lambda c: (c in patch_ids, c)):
        for idx, s in enumerate(operators[cid].get("skills") or []):
            sid = (s or {}).get("skillId")
            if sid and sid not in owner:
                owner[sid] = (cid, idx + 1)
    sync = _EntitySync(ctx, "operator_skills", "skill_id", "skill", ("levels_json", "hidden_blackboard_keys_json"))
    ctx.mech_sources.add("skill")
    missing = 0
    for sid in sorted(owner):
        entry = skill_table.get(sid)
        if not isinstance(entry, dict):
            missing += 1
            continue
        cid, idx = owner[sid]
        levels = _skill_levels(entry)
        first = levels[0] if levels else {}
        sp = first.get("sp_data") or {}
        hidden = analyze_hidden_track(levels, [lv["label"] for lv in levels])
        sync.upsert(
            {
                "skill_id": sid,
                "char_id": cid,
                "skill_index": idx,
                "name_zh": first.get("name") or sid,
                "sp_type": _enum(sp.get("spType") if isinstance(sp, dict) else None, SP_TYPE_MAP, "UNKNOWN"),
                "skill_type": first.get("skill_type") or "UNKNOWN",
                "range_id": first.get("range_id"),
                "levels_json": levels,
                "hidden_blackboard_keys_json": hidden,
            }
        )
        op_name = operators[cid].get("name") or cid
        _emit_hidden_mechanics(ctx, "operator", cid, sid, "skill", f"干员「{op_name}」技能「{first.get('name') or sid}」", hidden, 0.9)
    sync.counts["missing_in_skill_table"] = missing
    ctx.summary["skills"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("skills", sync, True))


def _module_phases(char: dict, battle: dict | None) -> tuple[list[dict], list[dict]]:
    phases_out: list[dict] = []
    tracks: dict[str, list[dict | None]] = {}
    phases = (battle or {}).get("phases") or []
    n = len(phases)
    trait_desc = char.get("description") or ""
    for li, ph in enumerate(phases):
        ph = ph or {}
        parts_out = []
        for part in ph.get("parts") or []:
            part = part or {}
            target = str(part.get("target") or "")
            trait_bundle = (part.get("overrideTraitDataBundle") or {}).get("candidates") or []
            talent_bundle = (part.get("addOrOverrideTalentDataBundle") or {}).get("candidates") or []
            trait_c, talent_c = [], []
            for ci, c in enumerate(trait_bundle):
                c = c or {}
                desc = c.get("overrideDescripton") or c.get("overrideDescription")
                if not desc:
                    desc = " ".join(x for x in (trait_desc, c.get("additionalDescription")) if x)
                clean = {
                    "description": desc,
                    "additional_description": c.get("additionalDescription"),
                    "unlock_condition": c.get("unlockCondition"),
                    "required_potential_rank": c.get("requiredPotentialRank", 0),
                    "range_id": c.get("rangeId"),
                    "blackboard": _clean_blackboard(c.get("blackboard")),
                }
                trait_c.append(clean)
                tracks.setdefault(f"trait:{ci}", [None] * n)[li] = {"description": desc, "blackboard": clean["blackboard"]}
            for ci, c in enumerate(talent_bundle):
                c = c or {}
                desc = " ".join(x for x in (c.get("description"), c.get("upgradeDescription")) if x)
                clean = {
                    "talent_index": c.get("talentIndex"),
                    "name": c.get("name"),
                    "description": c.get("description"),
                    "upgrade_description": c.get("upgradeDescription"),
                    "unlock_condition": c.get("unlockCondition"),
                    "required_potential_rank": c.get("requiredPotentialRank", 0),
                    "range_id": c.get("rangeId"),
                    "token_key": c.get("tokenKey"),
                    "blackboard": _clean_blackboard(c.get("blackboard")),
                }
                talent_c.append(clean)
                tracks.setdefault(f"talent{c.get('talentIndex')}:{ci}", [None] * n)[li] = {
                    "description": desc, "blackboard": clean["blackboard"],
                }
            parts_out.append(
                {
                    "target": target,
                    "res_key": part.get("resKey"),
                    "is_token": bool(part.get("isToken")),
                    "trait_candidates": trait_c,
                    "talent_candidates": talent_c,
                }
            )
        phases_out.append(
            {
                "equip_level": ph.get("equipLevel", li + 1),
                "attribute_blackboard": _clean_blackboard(ph.get("attributeBlackboard")),
                "token_attribute_blackboard": ph.get("tokenAttributeBlackboard") or {},
                "parts": parts_out,
            }
        )
    labels = [f"Lv{i + 1}" for i in range(n)]
    analyses = []
    for track_id in sorted(tracks):
        lvls = [lv or {"description": None, "blackboard": []} for lv in tracks[track_id]]
        analyses.append((track_id, analyze_hidden_track(lvls, labels)))
    return phases_out, merge_hidden_summaries(analyses)


def _ingest_modules(ctx: _Ctx, uniequip: dict, battle_equip: dict | None, operators: dict[str, dict], operator_ids: set[str]) -> None:
    equip_dict = uniequip.get("equipDict") if isinstance(uniequip.get("equipDict"), dict) else uniequip
    sync = _EntitySync(ctx, "operator_modules", "equip_id", "module", ("phases_json", "hidden_blackboard_keys_json"))
    ctx.mech_sources.add("module")
    orphan = 0
    for eid in sorted(equip_dict):
        eq = equip_dict[eid]
        if not isinstance(eq, dict) or not eq.get("charId"):
            continue
        cid = eq["charId"]
        if cid not in operator_ids:
            orphan += 1
            continue
        t1, t2 = eq.get("typeName1") or "", eq.get("typeName2")
        type_name = f"{t1}-{t2}" if t2 else (t1 or str(eq.get("type") or ""))
        phases, hidden = _module_phases(operators.get(cid) or {}, (battle_equip or {}).get(eid))
        sync.upsert(
            {
                "equip_id": eid,
                "char_id": cid,
                "type_name": type_name,
                "name_zh": eq.get("uniEquipName") or eid,
                "phases_json": phases,
                "hidden_blackboard_keys_json": hidden,
            }
        )
        op_name = (operators.get(cid) or {}).get("name") or cid
        _emit_hidden_mechanics(ctx, "operator", cid, eid, "module", f"干员「{op_name}」模组「{eq.get('uniEquipName') or eid}」", hidden, 0.7)
    sync.counts["orphan_modules"] = orphan
    ctx.summary["modules"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("modules", sync, True))


# ---------------------------------------------------------------------------
# enemies
# ---------------------------------------------------------------------------


def _enemy_db_entries(enemy_db: Any) -> dict[str, list[dict]]:
    out: dict[str, list[dict]] = {}
    if not isinstance(enemy_db, dict):
        return out
    raw = enemy_db.get("enemies", enemy_db)
    if isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict) and item.get("Key"):
                out[item["Key"]] = list(item.get("Value") or [])
    elif isinstance(raw, dict):
        for k, v in raw.items():
            if isinstance(v, list):
                out[k] = v
    return out


def normalize_enemy_levels(levels_raw: list[dict]) -> list[dict]:
    """Expand ``enemy_database`` levels: level 0 is complete, level N is a sparse diff."""
    ordered = sorted((lv for lv in levels_raw if isinstance(lv, dict)), key=lambda lv: int(lv.get("level") or 0))
    if not ordered:
        return []
    base = normalize_enemy_data(ordered[0].get("enemyData"), defined_only=False)
    base["level"] = int(ordered[0].get("level") or 0)
    out = [compute_effective_enemy_stats(base, None)]
    for lv in ordered[1:]:
        out.append(compute_effective_enemy_stats({**base, "level": int(lv.get("level") or 0)}, lv.get("enemyData")))
    return out


def _ingest_enemies(ctx: _Ctx, enemy_db: Any, handbook: Any) -> None:
    db_entries = _enemy_db_entries(enemy_db)
    hb: dict[str, dict] = {}
    if isinstance(handbook, dict):
        hb_raw = handbook.get("enemyData") if isinstance(handbook.get("enemyData"), dict) else handbook
        hb = {k: v for k, v in hb_raw.items() if isinstance(v, dict) and (v.get("enemyId") or k.startswith("enemy_"))}
    if not db_entries and not hb:
        return
    level0_raw = {
        eid: (sorted(levels, key=lambda lv: int((lv or {}).get("level") or 0))[0] or {}).get("enemyData") or {}
        for eid, levels in db_entries.items() if levels
    }
    ctx.drift += detect_schema_drift(
        ctx.conn, ctx.snapshot_id, "enemy_database", level0_raw, KNOWN_ENEMY_DATA_KEYS,
        {"attributes": KNOWN_ENEMY_ATTRIBUTE_KEYS, "levelType": KNOWN_ENEMY_LEVEL_TYPES},
    )
    if hb:
        ctx.drift += detect_schema_drift(ctx.conn, ctx.snapshot_id, "enemy_handbook_table", hb, None, {"enemyLevel": KNOWN_ENEMY_LEVEL_TYPES})
    sync = _EntitySync(ctx, "enemies", "enemy_id", "enemy", ("race_json", "immunities_json", "levels_stats_json", "raw_json"))
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    aliases = []
    for eid in sorted(set(db_entries) | set(hb)):
        levels = normalize_enemy_levels(db_entries.get(eid) or [])
        lv0 = levels[0] if levels else {}
        h = hb.get(eid) or {}
        name = h.get("name") or lv0.get("name") or eid
        level_type = h.get("enemyLevel") or lv0.get("levelType") or "NORMAL"
        race = h.get("enemyTags") or lv0.get("enemyTags")
        sync.upsert(
            {
                "enemy_id": eid,
                "name_zh": name,
                "enemy_level": _enum(level_type, ENEMY_LEVEL_MAP, "NORMAL"),
                "race_json": list(race) if race else None,
                "mass_level": lv0.get("mass_level"),
                "taunt_level": lv0.get("taunt_level") if lv0.get("taunt_level") is not None else 0,
                "immunities_json": lv0.get("immunities") or {},
                "levels_stats_json": levels,
                "raw_json": {"database": db_entries.get(eid), "handbook": h or None},
            }
        )
        aliases.append(("enemy", eid, name, primary_alias))
    ctx.summary["enemies"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("enemies", sync, bool(db_entries) and bool(hb)))
    ctx.summary.setdefault("_aliases", []).extend(aliases)


# ---------------------------------------------------------------------------
# stages / items / base skills / relics
# ---------------------------------------------------------------------------


def _ingest_stages(ctx: _Ctx, stage_table: dict) -> None:
    stages = stage_table.get("stages") if isinstance(stage_table.get("stages"), dict) else {}
    # Crisis v2 stages are owned by ``_ingest_crisis_v2`` (not part of stage_table.json).
    sync = _EntitySync(
        ctx, "stages", "stage_id", "stage", ("raw_json",),
        "WHERE stage_type IS NULL OR stage_type != ?", (CRISIS_V2_STAGE_TYPE,),
    )
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    aliases = []
    for sid in sorted(stages):
        st = stages[sid]
        if not isinstance(st, dict):
            continue
        try:
            ap = int(st.get("apCost") or 0)
        except (TypeError, ValueError):
            ap = 0
        sync.upsert(
            {
                "stage_id": sid,
                "code": st.get("code") or "",
                "name_zh": st.get("name") or "",
                "zone_id": st.get("zoneId"),
                "stage_type": None if st.get("stageType") is None else str(st.get("stageType")),
                "danger_level": st.get("dangerLevel"),
                "ap_cost": ap,
                "level_id": st.get("levelId"),
                "raw_json": st,
            }
        )
        if st.get("code"):
            aliases.append(("stage", sid, st["code"], primary_alias))
        if st.get("name"):
            aliases.append(("stage", sid, st["name"], primary_alias))
    ctx.summary["stages"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("stages", sync, True))
    ctx.summary.setdefault("_aliases", []).extend(aliases)


def _ingest_items(ctx: _Ctx, item_table: dict) -> None:
    items = item_table.get("items") if isinstance(item_table.get("items"), dict) else {}
    sync = _EntitySync(ctx, "items", "item_id", "item", ("raw_json",))
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    aliases = []
    for iid in sorted(items):
        it = items[iid]
        if not isinstance(it, dict):
            continue
        sync.upsert(
            {
                "item_id": iid,
                "name_zh": it.get("name") or iid,
                "rarity": parse_rarity(it.get("rarity")),
                "classify_type": str(it.get("classifyType") or ""),
                "item_type": str(it.get("itemType") or ""),
                "description": it.get("description"),
                "raw_json": it,
            }
        )
        if it.get("name"):
            aliases.append(("item", iid, it["name"], primary_alias))
    ctx.summary["items"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("items", sync, True))
    ctx.summary.setdefault("_aliases", []).extend(aliases)


def _ingest_base_skills(ctx: _Ctx, building: dict, operator_ids: set[str]) -> None:
    buffs = building.get("buffs") if isinstance(building.get("buffs"), dict) else {}
    owner: dict[str, tuple[str, int, int]] = {}
    for cid in sorted(building.get("chars") or {}):
        for slot in (building["chars"][cid] or {}).get("buffChar") or []:
            for bd in (slot or {}).get("buffData") or []:
                bid = (bd or {}).get("buffId")
                if bid and bid not in owner:
                    cond = bd.get("cond") or {}
                    owner[bid] = (cid, parse_phase(cond.get("phase")), int(cond.get("level") or 1))
    sync = _EntitySync(ctx, "base_skills", "buff_id", "base_skill", ("raw_json",))
    for bid in sorted(buffs):
        b = buffs[bid]
        if not isinstance(b, dict):
            continue
        cid, phase, level = owner.get(bid, (None, 0, 1))
        sync.upsert(
            {
                "buff_id": bid,
                "char_id": cid if cid in operator_ids else None,
                "buff_name": b.get("buffName") or bid,
                "room_type": str(b.get("roomType") or ""),
                "description": b.get("description"),
                "cond_phase": phase,
                "cond_level": level,
                "raw_json": b,
            }
        )
    ctx.summary["base_skills"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("base_skills", sync, True))


def _ingest_relics(ctx: _Ctx, rogue: dict) -> None:
    details = rogue.get("details") if isinstance(rogue.get("details"), dict) else {}
    sync = _EntitySync(ctx, "roguelike_relics", "relic_id", "relic", ("blackboard_json", "raw_json"))
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    aliases = []
    for topic_id in sorted(details):
        detail = details[topic_id] or {}
        items = detail.get("items") or {}
        relic_buffs = detail.get("relics") or {}
        for rid in sorted(items):
            it = items[rid]
            if not isinstance(it, dict) or str(it.get("type") or "").upper() != "RELIC":
                continue
            buffs = (relic_buffs.get(rid) or {}).get("buffs") or []
            sync.upsert(
                {
                    "relic_id": rid,
                    "topic_id": topic_id,
                    "name_zh": it.get("name") or rid,
                    "usage": it.get("usage"),
                    "description": it.get("description"),
                    "blackboard_json": buffs,
                    "raw_json": {"item": it, "relic": relic_buffs.get(rid)},
                }
            )
            if it.get("name"):
                aliases.append(("relic", rid, it["name"], primary_alias))
    ctx.summary["relics"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("relics", sync, True))
    ctx.summary.setdefault("_aliases", []).extend(aliases)


# ---------------------------------------------------------------------------
# ranges / crisis v2
# ---------------------------------------------------------------------------


def parse_range_table(range_table: Any) -> list[dict]:
    """``range_table.json`` -> ``[{range_id, direction, grids_json}]`` (grids as ``[{row, col}]``)."""
    rows: list[dict] = []
    if not isinstance(range_table, dict):
        return rows
    for rid in sorted(range_table):
        entry = range_table[rid]
        if not isinstance(entry, dict):
            continue
        grids = [
            {"row": g.get("row"), "col": g.get("col")}
            for g in entry.get("grids") or []
            if isinstance(g, dict)
        ]
        direction = entry.get("direction")
        rows.append(
            {
                "range_id": entry.get("id") or rid,
                "direction": int(direction) if isinstance(direction, (int, float)) and not isinstance(direction, bool) else None,
                "grids_json": grids,
            }
        )
    return rows


def _ingest_ranges(ctx: _Ctx, range_table: dict) -> None:
    sync = _EntitySync(ctx, "ranges", "range_id", "range", ("grids_json",))
    for row in parse_range_table(range_table):
        sync.upsert(row)
    ctx.summary["ranges"] = sync.counts
    ctx.summary.setdefault("_syncs", []).append(("ranges", sync, True))


_CRISIS_SEASON_RE = re.compile(r"crisis_v2_season_(\d+)_(\d+)")


def _level_stem(level_id: str | None) -> str | None:
    if not level_id:
        return None
    return str(level_id).replace("\\", "/").rsplit("/", 1)[-1]


def _rune_keys(runes: Any) -> str:
    keys: list[str] = []
    for r in runes or []:
        k = (r or {}).get("key") if isinstance(r, dict) else None
        if k and k not in keys:
            keys.append(str(k))
    return "|".join(keys)


def parse_crisis_v2_table(table: Any) -> dict[str, list[dict]]:
    """Normalize ``crisis_v2_table.json`` into ``{"seasons", "runes", "stages"}`` row lists.

    * ``seasonInfoDataMap`` -> one season row per Crisis Contract v2 season; its permanent map
      (``Obt/Crisis/V2/level_crisis_v2_NN-01``) becomes a ``CRISIS_V2`` stage and the global
      ``battleCommentRuneData`` env runes become rune rows (score 0).
    * ``recalRuneData.seasons`` -> one season row per recalRune season; each of its stages becomes
      a ``CRISIS_V2`` stage and every ``packedRune`` becomes a rune row
      (``rune_id = <stage_id>:<runeId>``, ``rune_key`` = ``|``-joined ``rune.key`` operators).

    Tolerant of missing sections: an empty / unexpected table yields empty lists.
    """
    out: dict[str, list[dict]] = {"seasons": [], "runes": [], "stages": []}
    if not isinstance(table, dict):
        return out
    comments = table.get("battleCommentRuneData") if isinstance(table.get("battleCommentRuneData"), dict) else {}
    comment_by_stem = {(_level_stem(k) or "").lower(): (k, v) for k, v in comments.items()}
    seasons = table.get("seasonInfoDataMap") if isinstance(table.get("seasonInfoDataMap"), dict) else {}
    for sid in sorted(seasons):
        info = seasons[sid]
        if not isinstance(info, dict):
            continue
        m = _CRISIS_SEASON_RE.search(sid)
        stem = f"level_crisis_v2_{int(m.group(1)):02d}-{int(m.group(2)):02d}" if m else None
        level_id, comment_runes = (comment_by_stem.get(stem) if stem else None) or (None, None)
        if stem and level_id is None:
            level_id = f"Obt/Crisis/V2/{stem}"
        stage_id = stem
        out["seasons"].append(
            {
                "season_id": info.get("seasonId") or sid,
                "name_zh": info.get("name"),
                "stage_id": stage_id,
                "raw_json": {**info, "kind": "crisis_v2", "level_id": level_id},
            }
        )
        if stage_id:
            out["stages"].append(
                {
                    "stage_id": stage_id,
                    "code": info.get("crisisV2SeasonCode") or stage_id,
                    "name_zh": info.get("name") or "",
                    "zone_id": info.get("seasonId") or sid,
                    "stage_type": CRISIS_V2_STAGE_TYPE,
                    "danger_level": None,
                    "ap_cost": 0,
                    "level_id": level_id,
                    "raw_json": {"kind": "crisis_v2", "season_id": info.get("seasonId") or sid, "level_id": level_id},
                }
            )
        for i, rune in enumerate(comment_runes or []):
            if not isinstance(rune, dict) or not rune.get("key"):
                continue
            out["runes"].append(
                {
                    "rune_id": f"{stage_id}:comment_{i}",
                    "season_id": info.get("seasonId") or sid,
                    "stage_id": stage_id,
                    "rune_key": str(rune["key"]),
                    "score": 0,
                    "mutex_group_key": None,
                    "packed_rune_json": {"kind": "battle_comment", **rune},
                }
            )
    recal = table.get("recalRuneData") if isinstance(table.get("recalRuneData"), dict) else {}
    recal_seasons = recal.get("seasons") if isinstance(recal.get("seasons"), dict) else {}
    for rsid in sorted(recal_seasons):
        season = recal_seasons[rsid]
        if not isinstance(season, dict):
            continue
        season_id = season.get("seasonId") or rsid
        stages = season.get("stages") if isinstance(season.get("stages"), dict) else {}
        stage_ids = sorted(stages)
        out["seasons"].append(
            {
                "season_id": season_id,
                "name_zh": f"recalRune #{season.get('seasonCode') or season_id}",
                "stage_id": stage_ids[0] if stage_ids else None,
                "raw_json": {
                    **{k: v for k, v in season.items() if k != "stages"},
                    "kind": "recal_rune",
                    "stage_ids": stage_ids,
                },
            }
        )
        for idx, st_key in enumerate(stage_ids, start=1):
            st = stages[st_key] or {}
            stage_id = st.get("stageId") or st_key
            out["stages"].append(
                {
                    "stage_id": stage_id,
                    "code": (_level_stem(st.get("levelId")) or stage_id).replace("level_", "", 1),
                    "name_zh": f"recalRune #{season.get('seasonCode') or season_id}-{idx}",
                    "zone_id": season_id,
                    "stage_type": CRISIS_V2_STAGE_TYPE,
                    "danger_level": None,
                    "ap_cost": 0,
                    "level_id": st.get("levelId"),
                    "raw_json": {
                        "kind": "recal_rune",
                        "season_id": season_id,
                        **{k: v for k, v in st.items() if k != "runes"},
                    },
                }
            )
            runes = st.get("runes") if isinstance(st.get("runes"), dict) else {}
            for rid in sorted(runes):
                entry = runes[rid]
                if not isinstance(entry, dict):
                    continue
                packed = entry.get("packedRune") if isinstance(entry.get("packedRune"), dict) else {}
                try:
                    score = int(entry.get("score") or 0)
                except (TypeError, ValueError):
                    score = 0
                out["runes"].append(
                    {
                        "rune_id": f"{stage_id}:{entry.get('runeId') or rid}",
                        "season_id": season_id,
                        "stage_id": stage_id,
                        "rune_key": _rune_keys(packed.get("runes")) or str(packed.get("id") or rid),
                        "score": score,
                        "mutex_group_key": packed.get("mutexGroupKey") or entry.get("exclusiveGroupId"),
                        "packed_rune_json": {k: v for k, v in entry.items() if k != "runeIcon"},
                    }
                )
    return out


def _ingest_crisis_v2(ctx: _Ctx, table: dict) -> None:
    parsed = parse_crisis_v2_table(table)
    primary_alias = PRIMARY_ALIAS_TYPE.get(ctx.server, "official_zh")
    stage_sync = _EntitySync(
        ctx, "stages", "stage_id", "stage", ("raw_json",), "WHERE stage_type = ?", (CRISIS_V2_STAGE_TYPE,)
    )
    aliases = []
    for st in parsed["stages"]:
        stage_sync.upsert(st)
        if st.get("code"):
            aliases.append(("stage", st["stage_id"], st["code"], primary_alias))
    season_sync = _EntitySync(ctx, "crisis_v2_seasons", "season_id", "crisis_season", ("raw_json",))
    for row in parsed["seasons"]:
        season_sync.upsert(row)
    rune_sync = _EntitySync(ctx, "crisis_v2_runes", "rune_id", "crisis_rune", ("packed_rune_json",))
    for row in parsed["runes"]:
        rune_sync.upsert(row)
    ctx.summary["crisis_stages"] = stage_sync.counts
    ctx.summary["crisis_seasons"] = season_sync.counts
    ctx.summary["crisis_runes"] = rune_sync.counts
    ctx.summary.setdefault("_syncs", []).extend(
        [("crisis_runes", rune_sync, True), ("crisis_seasons", season_sync, True), ("crisis_stages", stage_sync, True)]
    )
    ctx.summary.setdefault("_aliases", []).extend(aliases)


# ---------------------------------------------------------------------------
# aliases
# ---------------------------------------------------------------------------


def upsert_aliases(conn: sqlite3.Connection, aliases: Iterable[tuple[str, str, str, str]], stale_types: Iterable[str] = ()) -> dict:
    """Insert official aliases; drop stale aliases of ``stale_types`` for touched entities."""
    inserted = removed = 0
    current: dict[tuple[str, str, str], set[str]] = {}
    for etype, eid, alias, atype in aliases:
        alias = (alias or "").strip()
        if not alias:
            continue
        current.setdefault((etype, eid, atype), set()).add(alias)
        cur = conn.execute(
            "INSERT INTO entity_aliases (entity_type, entity_id, alias, alias_type) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(entity_type, entity_id, alias) DO NOTHING",
            (etype, eid, alias, atype),
        )
        inserted += max(cur.rowcount, 0)
    stale = set(stale_types)
    for (etype, eid, atype), names in current.items():
        if atype not in stale:
            continue
        for row in conn.execute(
            "SELECT id, alias FROM entity_aliases WHERE entity_type = ? AND entity_id = ? AND alias_type = ?",
            (etype, eid, atype),
        ).fetchall():
            if row[1] not in names:
                conn.execute("DELETE FROM entity_aliases WHERE id = ?", (row[0],))
                removed += 1
    return {"inserted": inserted, "removed": removed}


# ---------------------------------------------------------------------------
# public entry points
# ---------------------------------------------------------------------------


def _file_sha(path: Path) -> tuple[str, int]:
    h = hashlib.sha256()
    size = 0
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
            size += len(chunk)
    return h.hexdigest(), size


def ingest_l1_directory(
    conn: sqlite3.Connection,
    source_dir: Path,
    snapshot_id: str,
    server: str = "CN",
    upstream_commit: str | None = None,
    ingest_levels: bool = True,
) -> dict:
    """Idempotent offline ETL of one L1 gamedata directory into the SQLite contract schema."""
    server = server.upper()
    layout = resolve_local_layout(Path(source_dir), server)
    manifest = read_manifest(source_dir)
    data_version = None
    if layout.data_version_file is not None:
        data_version = parse_data_version(layout.data_version_file.read_text(encoding="utf-8-sig"))
    data_version = data_version or manifest.get("data_version")
    upstream_commit = upstream_commit or manifest.get("commit")

    conn.execute("SAVEPOINT l1_ingest")
    try:
        ensure_snapshot(conn, snapshot_id, server, data_version, upstream_commit)
        _ensure_blackboard_glossary(conn)
        ctx = _Ctx(conn, snapshot_id, server, data_version)
        rev = upstream_commit or data_version
        tables: dict[str, Any] = {}
        files: dict[str, str] = {}
        paths = {name: layout.table(name) for name in EXCEL_TABLES}
        paths["enemy_database.json"] = layout.enemy_database
        for name, path in paths.items():
            if path is None:
                files[name] = "missing_optional" if name in OPTIONAL_EXCEL_TABLES else "missing"
                continue
            data = _load_json(path)
            if data is None:
                files[name] = "invalid"
                continue
            tables[name] = data
            files[name] = "loaded"
            digest, size = _file_sha(path)
            record_raw_document(
                conn, snapshot_id, "gamedata_json", f"{server}/{name}", digest,
                canonical_json({
                    "server": server, "file": name, "sha256": digest, "bytes": size,
                    "data_version": data_version, "upstream_commit": upstream_commit,
                    "entries": len(data) if isinstance(data, (dict, list)) else None,
                }),
            )
        if layout.data_version_file is not None:
            text = layout.data_version_file.read_text(encoding="utf-8-sig")
            record_raw_document(conn, snapshot_id, "gamedata_version", f"{server}/data_version.txt", rev or sha256_text(text), text)

        char_table = tables.get("character_table.json")
        ctx.summary["_char_table_ids"] = set(char_table) if isinstance(char_table, dict) else set()
        operators = _ingest_operators(ctx, tables)
        operator_ids = {r[0] for r in conn.execute("SELECT char_id FROM operators")}
        skill_table = tables.get("skill_table.json") if isinstance(tables.get("skill_table.json"), dict) else None
        if operators:
            _ingest_summons(ctx, skill_table, operator_ids)
        if skill_table is not None and operators:
            _ingest_skills(ctx, skill_table, operators)
        if isinstance(tables.get("uniequip_table.json"), dict) and operators:
            _ingest_modules(ctx, tables["uniequip_table.json"], tables.get("battle_equip_table.json"), operators, operator_ids)
        if "enemy_database.json" in tables or "enemy_handbook_table.json" in tables:
            _ingest_enemies(ctx, tables.get("enemy_database.json"), tables.get("enemy_handbook_table.json"))
        if isinstance(tables.get("stage_table.json"), dict):
            _ingest_stages(ctx, tables["stage_table.json"])
        if isinstance(tables.get("item_table.json"), dict):
            _ingest_items(ctx, tables["item_table.json"])
        if isinstance(tables.get("building_data.json"), dict):
            _ingest_base_skills(ctx, tables["building_data.json"], operator_ids)
        if isinstance(tables.get("roguelike_topic_table.json"), dict):
            _ingest_relics(ctx, tables["roguelike_topic_table.json"])
        if isinstance(tables.get("range_table.json"), dict):
            _ingest_ranges(ctx, tables["range_table.json"])
        if isinstance(tables.get("crisis_v2_table.json"), dict):
            _ingest_crisis_v2(ctx, tables["crisis_v2_table.json"])
        else:
            ctx.warnings.append("crisis_v2_table.json: optional table absent, crisis v2 ingest skipped")

        ctx.summary["aliases"] = upsert_aliases(
            conn, ctx.summary.pop("_aliases", []), stale_types=(PRIMARY_ALIAS_TYPE.get(server, "official_zh"),)
        )

        # removals: children before parents; skip when the source set is partial
        syncs = ctx.summary.pop("_syncs", [])
        order = [
            "skills", "modules", "summons", "base_skills", "relics", "items",
            "crisis_runes", "crisis_seasons", "crisis_stages", "stages", "enemies", "operators", "ranges",
        ]
        for name in order:
            for sname, sync, complete in syncs:
                if sname != name:
                    continue
                if complete:
                    sync.finalize()
                else:
                    ctx.warnings.append(f"{sname}: removal detection skipped (partial source set)")
                ctx.summary[sname] = sync.counts
        _deprecate_stale_mechanics(ctx)
        ctx.summary.pop("_char_table_ids", None)
        ctx.summary.pop("_tokens", None)

        levels_summary = None
        if ingest_levels and layout.levels_dir is not None:
            levels_summary = ingest_level_files(conn, layout.levels_dir, snapshot_id)
        conn.execute("RELEASE SAVEPOINT l1_ingest")
    except Exception:
        conn.execute("ROLLBACK TO SAVEPOINT l1_ingest")
        conn.execute("RELEASE SAVEPOINT l1_ingest")
        raise

    result = {
        "snapshot_id": snapshot_id,
        "server": server,
        "data_version": data_version,
        "upstream_commit": upstream_commit,
        "source": {
            "root": str(layout.root_dir),
            "excel_dir": str(layout.excel_dir) if layout.excel_dir else None,
            "levels_dir": str(layout.levels_dir) if layout.levels_dir else None,
            "enemy_database": str(layout.enemy_database) if layout.enemy_database else None,
        },
        "files": files,
        "entities": ctx.summary,
        "diffs": ctx.diff_counts,
        "mechanics": ctx.mech_counts,
        "drift": [
            {k: d[k] for k in ("table_name", "drift_kind", "field_path", "count", "is_new")} for d in ctx.drift
        ],
        "levels": levels_summary,
        "warnings": ctx.warnings,
    }
    return result


def ingest_localized_aliases(conn: sqlite3.Connection, source_dir: Path, server: str) -> dict:
    """Add EN/JP/KR official names as aliases of already-ingested (CN canonical) entities."""
    server = server.upper()
    atype = PRIMARY_ALIAS_TYPE.get(server)
    if atype is None:
        raise ValueError(f"unsupported server {server}")
    layout = resolve_local_layout(Path(source_dir), server)
    aliases: list[tuple[str, str, str, str]] = []

    def known(table: str, pk: str) -> set[str]:
        return {r[0] for r in conn.execute(f"SELECT {pk} FROM {table}")}

    ops = known("operators", "char_id")
    chars = dict(_load_json(layout.table("character_table.json")) or {})
    chars.update((_load_json(layout.table("char_patch_table.json")) or {}).get("patchChars") or {})
    for cid, c in chars.items():
        if cid in ops and isinstance(c, dict) and c.get("name"):
            aliases.append(("operator", cid, c["name"], atype))
            if server == "EN":
                conn.execute("UPDATE operators SET name_en = ? WHERE char_id = ?", (c["name"], cid))
    hb = _load_json(layout.table("enemy_handbook_table.json")) or {}
    hb = hb.get("enemyData") if isinstance(hb.get("enemyData"), dict) else hb
    enemies = known("enemies", "enemy_id")
    for eid, e in hb.items():
        if eid in enemies and isinstance(e, dict) and e.get("name"):
            aliases.append(("enemy", eid, e["name"], atype))
    items_known = known("items", "item_id")
    for iid, it in ((_load_json(layout.table("item_table.json")) or {}).get("items") or {}).items():
        if iid in items_known and isinstance(it, dict) and it.get("name"):
            aliases.append(("item", iid, it["name"], atype))
    stages_known = known("stages", "stage_id")
    for sid, st in ((_load_json(layout.table("stage_table.json")) or {}).get("stages") or {}).items():
        if sid in stages_known and isinstance(st, dict) and st.get("name"):
            aliases.append(("stage", sid, st["name"], atype))
    return upsert_aliases(conn, aliases, stale_types=(atype,) if server != "EN" else ())


def run_l1_sync(
    conn: sqlite3.Connection,
    cache_dir: Path,
    server: str = "CN",
    snapshot_id: str | None = None,
    source_dir: Path | None = None,
    level_ids: Iterable[str] = (),
    fetcher_kwargs: dict | None = None,
) -> dict:
    """Fetch (or use ``source_dir`` offline) then ingest. Returns ``{"fetch", "ingest"}``."""
    from akmujica.hashing import make_snapshot_id
    from pipelines.l1_gamedata.fetcher import L1GamedataFetcher

    with L1GamedataFetcher(cache_dir, server=server, **(fetcher_kwargs or {})) as fetcher:
        fetched = fetcher.fetch(level_ids=level_ids, source_dir=source_dir)
    sid = snapshot_id or make_snapshot_id(server=server)
    ingest = ingest_l1_directory(conn, fetched.root_dir, sid, server=server, upstream_commit=fetched.commit)
    return {"fetch": fetched.as_dict(), "ingest": ingest}
