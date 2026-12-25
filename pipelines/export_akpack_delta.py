"""Incremental `.akpack` delta packager for Mujica CC Studio.

Builds a lightweight, privacy-gated, SHA-256 verified `.akpack` hot-update bundle so
strategists can distribute newly added operators, enemies, stages, crisis rune trees, and
their offline `.webp` icons to guild members in seconds without shipping a full installer.

Supports two selection modes (and any combination of them):
  1. **DB diff mode** (``--old-db`` + ``--new-db``): compares ``content_hash`` / presence
     across operators, enemies, stages, crisis seasons, and crisis runes.
  2. **Explicit IDs mode** (``--char-ids`` / ``--enemy-ids`` / ``--stage-ids`` / ``--season-ids``):
     packs targeted entities directly from ``--new-db`` (either slim ``akmujica_client.db``
     or full ``data/akmujica.db``).

Examples::

    # Diff old vs new client DB and pack all changes + matching .webp icons
    python -m pipelines.export_akpack_delta \\
        --old-db old_akmujica_client.db \\
        --new-db studio/resources/akmujica_client.db \\
        --assets-dir studio/resources \\
        --output studio/userdata/akpacks/delta_update.akpack

    # Rapid day-1 hotfix for a new banner operator + new crisis stage
    python -m pipelines.export_akpack_delta \\
        --new-db studio/resources/akmujica_client.db \\
        --char-ids char_4056_titi,char_1042_phatm2 \\
        --stage-ids level_recalrune_02-04 \\
        --assets-dir studio/resources \\
        --output studio/userdata/akpacks/hotfix_day1.akpack
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import math
import os
import re
import sqlite3
from pathlib import Path
from typing import Any, Iterable

from akmujica.config import PROJECT_ROOT, SOURCES_DIR, resolve_video_sources_path
from akmujica.hashing import utc_now_iso
from pipelines.export_client_db import (
    DEFAULT_OUTPUT as DEFAULT_CLIENT_DB,
    _loads,
    _privacy_patterns,
    _sanitize_mechanic,
    _src_columns,
    extract_enemy_combat_meta,
    extract_operator_combat_meta,
    extract_summon_combat_meta,
    module_flags,
    scan_bytes_for_privacy,
)
from serving.sdk import mask_private_text

AKPACK_FORMAT = "akpack"
AKPACK_FORMAT_VERSION = 1
MAX_ASSET_ICON_BYTES = 256 * 1024
MAX_ASSET_TOTAL_BYTES = 20 * 1024 * 1024
PRIVACY_KEYS = frozenset({"uid", "source_uid", "sourceuid"})
PRIVACY_TEXT_RE = re.compile(r"bilibili\.com|b23\.tv|space\.bilibili", re.IGNORECASE)
PRIVACY_STRIP_RE = re.compile(
    r"(?:https?://)?(?:[\w-]+\.)*(?:bilibili\.com|b23\.tv)(?:[/?#][^\s\"'<>]*)?|space\.bilibili[^\s\"'<>]*",
    re.IGNORECASE,
)
ASSET_ID_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
SKILL_ASSET_ID_RE = re.compile(r"^[A-Za-z0-9_.\[\]-]+$")
DEFAULT_ASSETS_DIR = PROJECT_ROOT / "studio" / "resources"


def _js_normalize(value: Any) -> Any:
    """Normalize Python values so canonical JSON matches JS ``JSON.stringify`` byte-for-byte.

    Specifically:
    - Integer-valued floats (``1.0``, ``-0.0``) become ``int`` so ``1.0`` encodes as ``1``,
      matching JavaScript's ``Number`` serialization.
    - Non-finite floats (NaN / Inf) become ``None`` (JSON ``null``).
    """
    if isinstance(value, bool) or value is None or isinstance(value, (int, str)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        if value.is_integer():
            return int(value)
        return value
    if isinstance(value, list):
        return [_js_normalize(v) for v in value]
    if isinstance(value, tuple):
        return [_js_normalize(v) for v in value]
    if isinstance(value, dict):
        return {str(k): _js_normalize(v) for k, v in value.items()}
    return value


def js_canonical_json(value: Any) -> str:
    return json.dumps(_js_normalize(value), ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def compute_akpack_content_hash(payload: dict[str, Any]) -> str:
    return hashlib.sha256(js_canonical_json(payload).encode("utf-8")).hexdigest()


def _strip_privacy_obj(value: Any) -> Any:
    if isinstance(value, str):
        if not PRIVACY_TEXT_RE.search(value):
            return value
        cleaned = re.sub(r"[ \t]{2,}", " ", PRIVACY_STRIP_RE.sub("", value)).strip()
        return "" if PRIVACY_TEXT_RE.search(cleaned) else cleaned
    if isinstance(value, list):
        return [_strip_privacy_obj(v) for v in value]
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k, v in value.items():
            ks = str(k)
            if ks.lower() in PRIVACY_KEYS or PRIVACY_TEXT_RE.search(ks):
                continue
            out[ks] = _strip_privacy_obj(v)
        return out
    return value


def _table_hashes(conn: sqlite3.Connection, table: str, id_col: str) -> dict[str, str]:
    cols = _src_columns(conn, table)
    if id_col not in cols:
        return {}
    if "content_hash" in cols:
        return {str(r[0]): str(r[1] or "") for r in conn.execute(f"SELECT {id_col}, content_hash FROM {table}")}
    return {str(r[0]): "" for r in conn.execute(f"SELECT {id_col} FROM {table}")}


def _db_version(conn: sqlite3.Connection) -> str:
    cols = _src_columns(conn, "client_meta")
    if "key" in cols and "value" in cols:
        row = conn.execute("SELECT value FROM client_meta WHERE key = 'data_version'").fetchone()
        if row and row[0]:
            return str(row[0])
    if "game_data_version" in _src_columns(conn, "sync_snapshots"):
        row = conn.execute(
            "SELECT game_data_version FROM sync_snapshots WHERE game_data_version IS NOT NULL ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        if row and row[0]:
            return str(row[0])
    return "unknown"


def _strip_rich_tags(text: str | None) -> str:
    return re.sub(r"<[^>]+>", "", str(text or "")).replace("\r\n", "\n").strip()


def _normalize_immunities(raw_imm: Any, base_attrs: dict[str, Any]) -> dict[str, bool]:
    src = raw_imm if isinstance(raw_imm, dict) else {}
    a = base_attrs if isinstance(base_attrs, dict) else {}
    out: dict[str, bool] = {}
    pairs = (
        ("sleep", "sleepImmune"),
        ("stun", "stunImmune"),
        ("frozen", "frozenImmune"),
        ("silence", "silenceImmune"),
        ("levitate", "levitateImmune"),
        ("attract", "attractImmune"),
        ("teleport", "teleportImmune"),
        ("palsy", "palsyImmune"),
        ("feared", "fearedImmune"),
        ("groundBound", "groundBoundImmune"),
        ("disarmedCombat", "disarmedCombatImmune"),
        ("isolate", "isolateImmune"),
    )
    for short_k, long_k in pairs:
        val = bool(src.get(short_k) or src.get(long_k) or a.get(long_k) or a.get(short_k))
        out[short_k] = val
        out[long_k] = val
    return out


# ============================================================================
# Entity Extractors (work on both slim client DB and full build DB)
# ============================================================================


def extract_operator_bundle(conn: sqlite3.Connection, char_id: str) -> dict[str, Any] | None:
    op_cols = _src_columns(conn, "operators")
    row = conn.execute("SELECT * FROM operators WHERE char_id = ?", (char_id,)).fetchone()
    if row is None:
        return None
    col_names = [d[0] for d in conn.execute("SELECT * FROM operators LIMIT 0").description]
    rec = dict(zip(col_names, row))

    if "combat_meta_json" in op_cols and rec.get("combat_meta_json"):
        combat_meta = _loads(rec.get("combat_meta_json"), {}) or {}
    elif "raw_json" in op_cols and rec.get("raw_json"):
        combat_meta = extract_operator_combat_meta(_loads(rec.get("raw_json"), {}) or {})
    else:
        combat_meta = {}

    skills_meta_by_id = {
        sm["skillId"]: sm
        for sm in (combat_meta.get("skills_meta") or [])
        if isinstance(sm, dict) and sm.get("skillId")
    }

    phases = []
    if _src_columns(conn, "operator_phases"):
        for r in conn.execute(
            "SELECT phase_index, range_id, max_level, attributes_keyframes_json, evolve_cost_json "
            "FROM operator_phases WHERE char_id = ? ORDER BY phase_index ASC",
            (char_id,),
        ):
            phases.append(
                {
                    "phaseIndex": int(r[0]),
                    "rangeId": r[1],
                    "maxLevel": int(r[2] or 1),
                    "attributesKeyFrames": _loads(r[3], []) or [],
                    "evolveCost": _loads(r[4], []) or [],
                }
            )

    skills = []
    if _src_columns(conn, "operator_skills"):
        for r in conn.execute(
            "SELECT skill_id, skill_index, name_zh, sp_type, skill_type, range_id, levels_json, hidden_blackboard_keys_json "
            "FROM operator_skills WHERE char_id = ? ORDER BY skill_index ASC",
            (char_id,),
        ):
            meta_ref = skills_meta_by_id.get(r[0], {})
            skills.append(
                {
                    "skillId": r[0],
                    "skillIndex": int(r[1]),
                    "nameZh": r[2] or "",
                    "spType": r[3] or "INCREASE_WITH_TIME",
                    "skillType": r[4] or "MANUAL",
                    "rangeId": r[5],
                    "levels": _loads(r[6], []) or [],
                    "hiddenBlackboardKeys": _loads(r[7], []) or [],
                    "overrideTokenKey": meta_ref.get("overrideTokenKey"),
                    "unlockCond": meta_ref.get("unlockCond"),
                }
            )

    talents = []
    if _src_columns(conn, "operator_talents"):
        for r in conn.execute(
            "SELECT talent_index, name_zh, candidates_json, hidden_blackboard_keys_json "
            "FROM operator_talents WHERE char_id = ? ORDER BY talent_index ASC",
            (char_id,),
        ):
            talents.append(
                {
                    "talentIndex": int(r[0]),
                    "nameZh": r[1] or "",
                    "candidates": _loads(r[2], []) or [],
                    "hiddenBlackboardKeys": _loads(r[3], []) or [],
                }
            )

    modules = []
    mod_cols = _src_columns(conn, "operator_modules")
    if mod_cols:
        has_valid = "is_contract_valid" in mod_cols
        has_branch = "module_branch" in mod_cols
        sel = (
            "equip_id, type_name, name_zh, phases_json, hidden_blackboard_keys_json"
            + (", is_contract_valid" if has_valid else ", NULL")
            + (", module_branch" if has_branch else ", NULL")
        )
        for r in conn.execute(f"SELECT {sel} FROM operator_modules WHERE char_id = ? ORDER BY equip_id ASC", (char_id,)):
            valid, branch = module_flags(r[1])
            if has_valid and r[5] is not None:
                valid = int(bool(r[5]))
            if has_branch and r[6] is not None:
                branch = r[6]
            modules.append(
                {
                    "equipId": r[0],
                    "typeName": r[1] or "",
                    "nameZh": r[2] or "",
                    "isContractValid": bool(valid),
                    "branch": branch,
                    "phases": _loads(r[3], []) or [],
                    "hiddenBlackboardKeys": _loads(r[4], []) or [],
                }
            )

    summons = []
    sm_cols = _src_columns(conn, "summons")
    if sm_cols:
        raw_or_meta = "combat_meta_json" if "combat_meta_json" in sm_cols else ("raw_json" if "raw_json" in sm_cols else "'{}'")
        pos_col = "position" if "position" in sm_cols else "NULL"
        for r in conn.execute(
            f"SELECT summon_id, owner_char_id, name_zh, profession, sub_profession_id, {pos_col}, phases_json, skills_json, talents_json, {raw_or_meta} "
            "FROM summons WHERE owner_char_id = ? ORDER BY summon_id ASC",
            (char_id,),
        ):
            cm = _loads(r[9], {}) or {}
            if "combat_meta_json" not in sm_cols and "raw_json" in sm_cols:
                cm = extract_summon_combat_meta(cm)
            summons.append(
                {
                    "summonId": r[0],
                    "ownerCharId": r[1],
                    "nameZh": r[2] or "",
                    "profession": r[3] or "TOKEN",
                    "subProfessionId": r[4] or "",
                    "position": r[5] or cm.get("position"),
                    "phases": _loads(r[6], []) or [],
                    "skills": _loads(r[7], []) or [],
                    "talents": _loads(r[8], []) or [],
                    "combatMeta": cm,
                }
            )

    aliases = []
    if _src_columns(conn, "entity_aliases"):
        for r in conn.execute(
            "SELECT alias, alias_type FROM entity_aliases WHERE entity_type = 'operator' AND entity_id = ? ORDER BY alias ASC",
            (char_id,),
        ):
            aliases.append({"alias": r[0], "aliasType": r[1]})

    mechanics = []
    mech_cols = _src_columns(conn, "entity_mechanics")
    if mech_cols:
        m_names = [
            c
            for c in (
                "mech_id", "entity_type", "entity_id", "sub_id", "mechanic_code", "mechanic_kind",
                "tags_json", "structured_params_json", "summary_zh", "raw_excerpt",
                "source_layer", "source_uid", "source_url", "source_timestamp_sec",
                "source_revid", "discovered_version", "confidence", "verification_status",
                "patch_status", "updated_at",
            )
            if c in mech_cols
        ]
        for r in conn.execute(
            f"SELECT {', '.join(m_names)} FROM entity_mechanics WHERE entity_type = 'operator' AND entity_id = ? AND patch_status = 'active'",
            (char_id,),
        ):
            san = _sanitize_mechanic(dict(zip(m_names, r)))
            mechanics.append(
                {
                    "mechId": san.get("mech_id"),
                    "entityType": san.get("entity_type"),
                    "entityId": san.get("entity_id"),
                    "subId": san.get("sub_id"),
                    "mechanicCode": san.get("mechanic_code"),
                    "mechanicKind": san.get("mechanic_kind"),
                    "tags": _loads(san.get("tags_json"), []) or [],
                    "structuredParams": _loads(san.get("structured_params_json"), None),
                    "summaryZh": san.get("summary_zh") or "",
                    "rawExcerpt": san.get("raw_excerpt") or "",
                    "sourceLayer": san.get("source_layer") or "",
                    "sourceUrl": san.get("source_url"),
                    "sourceRevid": san.get("source_revid"),
                    "discoveredVersion": san.get("discovered_version"),
                    "confidence": float(san.get("confidence") or 0.8),
                    "verificationStatus": san.get("verification_status") or "",
                    "patchStatus": san.get("patch_status") or "active",
                    "updatedAt": san.get("updated_at") or "",
                }
            )

    potential_ranks = _loads(rec.get("potential_ranks_json"), []) or []
    favor_kf = combat_meta.get("favorKeyFrames") if isinstance(combat_meta.get("favorKeyFrames"), list) else []
    factions = {
        "nationId": combat_meta.get("nationId"),
        "groupId": combat_meta.get("groupId"),
        "teamId": combat_meta.get("teamId"),
        "subPower": combat_meta.get("subPower"),
    }

    return {
        "charId": rec["char_id"],
        "baseCharId": rec.get("base_char_id"),
        "nameZh": rec.get("name_zh") or rec["char_id"],
        "nameEn": rec.get("name_en") or "",
        "appellation": rec.get("appellation") or "",
        "profession": rec.get("profession") or "WARRIOR",
        "subProfessionId": rec.get("sub_profession_id") or "",
        "rarity": int(rec.get("rarity") or 6),
        "position": rec.get("position") or "MELEE",
        "isNotObtainable": bool(rec.get("is_not_obtainable")),
        "tags": _loads(rec.get("tag_list_json"), []) or [],
        "factions": factions,
        "potentialRanks": potential_ranks,
        "favorKeyFrames": favor_kf,
        "trait": combat_meta.get("trait"),
        "combatMeta": combat_meta,
        "phases": phases,
        "skills": skills,
        "talents": talents,
        "modules": [m for m in modules if m["isContractValid"]],
        "allModules": modules,
        "summons": summons,
        "aliases": aliases,
        "mechanics": mechanics,
        "source": "akpack_delta",
    }


def extract_enemy_record(conn: sqlite3.Connection, enemy_id: str) -> dict[str, Any] | None:
    en_cols = _src_columns(conn, "enemies")
    row = conn.execute("SELECT * FROM enemies WHERE enemy_id = ?", (enemy_id,)).fetchone()
    if row is None:
        return None
    col_names = [d[0] for d in conn.execute("SELECT * FROM enemies LIMIT 0").description]
    rec = dict(zip(col_names, row))

    levels_stats = _loads(rec.get("levels_stats_json"), []) or []
    lv0 = levels_stats[0] if levels_stats and isinstance(levels_stats[0], dict) else {}
    base_attrs = lv0.get("attributes") if isinstance(lv0.get("attributes"), dict) else {}
    raw_imm = _loads(rec.get("immunities_json"), {}) or {}
    immunities = _normalize_immunities(raw_imm, base_attrs)

    if "combat_meta_json" in en_cols and rec.get("combat_meta_json"):
        combat_meta = _loads(rec.get("combat_meta_json"), {}) or {}
    elif "raw_json" in en_cols and rec.get("raw_json"):
        combat_meta = extract_enemy_combat_meta(_loads(rec.get("raw_json"), {}) or {}, levels_stats)
    else:
        combat_meta = {
            "applyWay": lv0.get("applyWay"),
            "motion": lv0.get("motion"),
            "lifePointReduce": lv0.get("lifePointReduce"),
            "rangeRadius": lv0.get("rangeRadius"),
        }

    return {
        "enemyId": rec["enemy_id"],
        "nameZh": rec.get("name_zh") or rec["enemy_id"],
        "enemyLevel": rec.get("enemy_level") or "NORMAL",
        "races": _loads(rec.get("race_json"), []) or [],
        "massLevel": int(rec["mass_level"]) if rec.get("mass_level") is not None else 0,
        "tauntLevel": int(rec["taunt_level"]) if rec.get("taunt_level") is not None else 0,
        "immunities": immunities,
        "levelsStats": levels_stats,
        "attributes": dict(base_attrs),
        "combatMeta": combat_meta,
        "source": "akpack_delta",
    }


def _normalize_crisis_rune_row(row: tuple) -> dict[str, Any]:
    rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_json = row
    packed = _loads(packed_json, {}) or {}
    inner = packed.get("packedRune") if isinstance(packed.get("packedRune"), dict) else None
    sub_runes = (
        inner.get("runes")
        if inner and isinstance(inner.get("runes"), list)
        else (packed.get("runes") if isinstance(packed.get("runes"), list) else ([packed] if packed.get("key") else []))
    )
    first_sub = sub_runes[0] if sub_runes and isinstance(sub_runes[0], dict) else {}
    raw_desc = (inner.get("description") if inner else None) or packed.get("description") or ""
    eff_score = int(score) if score is not None else int((inner or {}).get("points") or packed.get("score") or 0)
    mutex = mutex_group_key or packed.get("exclusiveGroupId") or (inner.get("mutexGroupKey") if inner else None)
    bb = first_sub.get("blackboard") if isinstance(first_sub.get("blackboard"), list) else (
        packed.get("blackboard") if isinstance(packed.get("blackboard"), list) else []
    )
    out: dict[str, Any] = {
        "runeId": rune_id,
        "shortId": packed.get("runeId") or (inner.get("id") if inner else None) or str(rune_id).split(":")[-1],
        "seasonId": season_id,
        "stageId": stage_id,
        "key": rune_key or first_sub.get("key") or packed.get("key") or "",
        "runeKey": rune_key or first_sub.get("key") or packed.get("key") or "",
        "score": eff_score,
        "mutexGroupKey": mutex,
        "essential": bool(packed.get("essential")),
        "sortId": int(packed.get("sortId") or 0),
        "description": mask_private_text(raw_desc),
        "descriptionPlain": mask_private_text(_strip_rich_tags(raw_desc)),
        "blackboard": bb,
        "selector": first_sub.get("selector") or packed.get("selector"),
        "runes": sub_runes,
    }
    if inner is not None:
        out["packedRune"] = inner
    return out


def extract_stage_bundle(conn: sqlite3.Connection, stage_id: str) -> tuple[dict[str, Any] | None, list[str]]:
    row = conn.execute("SELECT * FROM stages WHERE stage_id = ?", (stage_id,)).fetchone()
    if row is None:
        return None, []
    col_names = [d[0] for d in conn.execute("SELECT * FROM stages LIMIT 0").description]
    rec = dict(zip(col_names, row))

    raw_map = _loads(rec.get("map_data_json"), None)
    if isinstance(raw_map, dict):
        grid = raw_map.get("grid") if isinstance(raw_map.get("grid"), list) else (raw_map.get("map") or [])
        palette = raw_map.get("palette") if isinstance(raw_map.get("palette"), list) else (raw_map.get("tiles") or [])
        map_data = {
            "width": int(raw_map.get("width") or (max((len(r) for r in grid), default=0))),
            "height": int(raw_map.get("height") or len(grid)),
            "grid": grid,
            "palette": palette,
            "predefines": raw_map.get("predefines"),
        }
    else:
        map_data = {"width": 0, "height": 0, "grid": [], "palette": [], "predefines": None}

    parsed_routes = _loads(rec.get("routes_json"), [])
    routes = parsed_routes if isinstance(parsed_routes, list) else ((parsed_routes or {}).get("routes") or [])
    extra_routes = (parsed_routes or {}).get("extra_routes", []) if isinstance(parsed_routes, dict) else []

    parsed_waves = _loads(rec.get("waves_json"), [])
    waves = parsed_waves if isinstance(parsed_waves, list) else ((parsed_waves or {}).get("waves") or [])
    branches = (parsed_waves or {}).get("branches", {}) if isinstance(parsed_waves, dict) else {}

    move_mul = float(rec.get("move_multiplier")) if rec.get("move_multiplier") is not None else 0.5
    innate_runes = _loads(rec.get("runes_json"), []) or []
    waves_summary = _loads(rec.get("waves_summary_json"), {}) or {}

    overrides = []
    ref_enemy_ids: list[str] = []
    if _src_columns(conn, "stage_enemy_overrides"):
        for o in conn.execute(
            "SELECT enemy_id, level_index, overwritten_attrs_json, overwritten_immunities_json, overwritten_blackboard_json "
            "FROM stage_enemy_overrides WHERE stage_id = ? ORDER BY enemy_id ASC, level_index ASC",
            (stage_id,),
        ):
            ref_enemy_ids.append(o[0])
            overrides.append(
                {
                    "stageId": stage_id,
                    "enemyId": o[0],
                    "levelIndex": int(o[1] or 0),
                    "overwrittenAttrs": _loads(o[2], None),
                    "overwrittenImmunities": _loads(o[3], None),
                    "overwrittenBlackboard": _loads(o[4], None),
                }
            )

    crisis_runes = []
    if _src_columns(conn, "crisis_v2_runes"):
        for r in conn.execute(
            "SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json "
            "FROM crisis_v2_runes WHERE stage_id = ? ORDER BY score ASC, rune_id ASC",
            (stage_id,),
        ):
            crisis_runes.append(_normalize_crisis_rune_row(r))

    bundle = {
        "stage": {
            "stageId": rec["stage_id"],
            "code": rec.get("code") or rec["stage_id"],
            "name": rec.get("name_zh") or rec.get("code") or rec["stage_id"],
            "nameZh": rec.get("name_zh") or rec.get("code") or rec["stage_id"],
            "zoneId": rec.get("zone_id"),
            "stageType": rec.get("stage_type"),
            "dangerLevel": rec.get("danger_level"),
            "levelId": rec.get("level_id"),
            "isCrisis": bool(rec.get("is_crisis")),
            "moveMultiplier": move_mul,
            "options": {
                "initialCost": 10,
                "maxCost": 99,
                "costIncreaseTime": 1,
                "moveMultiplier": move_mul,
            },
            "innateRunes": innate_runes,
            "wavesSummary": waves_summary,
            "source": "akpack_delta",
        },
        "mapData": map_data,
        "routes": routes,
        "extraRoutes": extra_routes,
        "waves": waves,
        "branches": branches,
        "moveMultiplier": move_mul,
        "overrides": overrides,
        "enemies": [],
        "crisisRunes": crisis_runes,
    }
    return bundle, sorted(set(ref_enemy_ids))


def extract_crisis_rune_trees(
    conn: sqlite3.Connection,
    season_ids: set[str],
    stage_ids: set[str],
    changed_rune_ids: set[str],
) -> list[dict[str, Any]]:
    if not _src_columns(conn, "crisis_v2_runes"):
        return []
    grouped: dict[tuple[str | None, str], list[dict[str, Any]]] = {}
    for r in conn.execute(
        "SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json "
        "FROM crisis_v2_runes ORDER BY season_id ASC, stage_id ASC, score ASC, rune_id ASC"
    ):
        rid, sid, stid = r[0], r[1], r[2]
        if not (
            (sid and sid in season_ids)
            or (stid and stid in stage_ids)
            or (rid in changed_rune_ids)
        ):
            continue
        if not stid:
            continue
        grouped.setdefault((sid, stid), []).append(_normalize_crisis_rune_row(r))

    # When a tree is touched by even one changed rune, include the complete stage rune tree
    # so replacing that (seasonId, stageId) tree on the client never drops sibling runes!
    trees: list[dict[str, Any]] = []
    for (sid, stid) in sorted(grouped.keys(), key=lambda x: (x[0] or "", x[1])):
        rows = conn.execute(
            "SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json "
            "FROM crisis_v2_runes WHERE stage_id = ? AND (? IS NULL OR season_id = ?) "
            "ORDER BY score ASC, rune_id ASC",
            (stid, sid, sid),
        ).fetchall()
        trees.append(
            {
                "seasonId": sid,
                "stageId": stid,
                "runes": [_normalize_crisis_rune_row(r) for r in rows],
            }
        )
    return trees


# ============================================================================
# Offline WebP Asset Collector
# ============================================================================


def _is_valid_webp(data: bytes) -> bool:
    return len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP"


def collect_delta_assets(
    assets_dir: Path | None,
    char_ids: Iterable[str],
    skill_ids: Iterable[str],
    enemy_ids: Iterable[str],
) -> tuple[dict[str, dict[str, str]], dict[str, int], list[str]]:
    assets: dict[str, dict[str, str]] = {"avatars": {}, "skills": {}, "enemies": {}}
    counts = {"avatars": 0, "skills": 0, "enemies": 0}
    warnings: list[str] = []
    if assets_dir is None or not assets_dir.is_dir():
        return assets, counts, warnings

    total_bytes = 0
    spec = (
        ("avatars", sorted(set(char_ids)), ASSET_ID_RE),
        ("skills", sorted(set(skill_ids)), SKILL_ASSET_ID_RE),
        ("enemies", sorted(set(enemy_ids)), ASSET_ID_RE),
    )
    for kind, ids, pat in spec:
        kind_dir = assets_dir / kind
        if not kind_dir.is_dir():
            continue
        for item_id in ids:
            clean_id = str(item_id or "").strip()
            if not clean_id or not pat.match(clean_id) or ".." in clean_id:
                continue
            fp = kind_dir / f"{clean_id}.webp"
            if not fp.is_file():
                continue
            raw = fp.read_bytes()
            if not _is_valid_webp(raw):
                warnings.append(f"skip invalid WebP: {fp.name}")
                continue
            if len(raw) > MAX_ASSET_ICON_BYTES:
                warnings.append(f"skip oversized WebP ({len(raw)}B): {fp.name}")
                continue
            if total_bytes + len(raw) > MAX_ASSET_TOTAL_BYTES:
                warnings.append(f"asset total budget reached ({MAX_ASSET_TOTAL_BYTES}B); skipped {fp.name}")
                continue
            total_bytes += len(raw)
            assets[kind][clean_id] = base64.b64encode(raw).decode("ascii")
            counts[kind] += 1

    # Drop empty buckets to keep payload compact
    compact_assets = {k: v for k, v in assets.items() if v}
    return compact_assets, counts, warnings


# ============================================================================
# Delta Pack Builder + Privacy Gate
# ============================================================================


def _parse_id_list(values: list[str] | None) -> set[str]:
    out: set[str] = set()
    for v in values or []:
        for part in str(v).split(","):
            s = part.strip()
            if s:
                out.add(s)
    return out


def export_akpack_delta(
    new_db: Path | str = DEFAULT_CLIENT_DB,
    output: Path | str = PROJECT_ROOT / "studio" / "userdata" / "akpacks" / "delta.akpack",
    old_db: Path | str | None = None,
    char_ids: Iterable[str] | None = None,
    enemy_ids: Iterable[str] | None = None,
    stage_ids: Iterable[str] | None = None,
    season_ids: Iterable[str] | None = None,
    assets_dir: Path | str | None = DEFAULT_ASSETS_DIR,
    include_assets: bool = True,
    include_stage_enemies: bool = True,
    gzip_output: bool = True,
    title: str | None = None,
    video_sources: Path | str | None = None,
) -> dict[str, Any]:
    """Generate a portable, privacy-gated incremental `.akpack` hot-update bundle."""
    new_db_path = Path(new_db)
    if not new_db_path.is_file():
        raise FileNotFoundError(f"new DB not found: {new_db_path}")
    old_db_path = Path(old_db) if old_db else None
    if old_db_path is not None and not old_db_path.is_file():
        raise FileNotFoundError(f"old DB not found: {old_db_path}")

    sel_chars = set(char_ids or ())
    sel_enemies = set(enemy_ids or ())
    sel_stages = set(stage_ids or ())
    sel_seasons = set(season_ids or ())
    changed_runes: set[str] = set()

    new_conn = sqlite3.connect(f"file:{new_db_path.resolve().as_posix()}?mode=ro", uri=True)
    old_conn = (
        sqlite3.connect(f"file:{old_db_path.resolve().as_posix()}?mode=ro", uri=True)
        if old_db_path is not None
        else None
    )
    try:
        new_ver = _db_version(new_conn)
        old_ver = _db_version(old_conn) if old_conn is not None else None

        # 1. Diff mode: detect new/modified rows by content_hash
        if old_conn is not None:
            for table, id_col, target_set in (
                ("operators", "char_id", sel_chars),
                ("enemies", "enemy_id", sel_enemies),
                ("stages", "stage_id", sel_stages),
                ("crisis_v2_seasons", "season_id", sel_seasons),
                ("crisis_v2_runes", "rune_id", changed_runes),
            ):
                old_map = _table_hashes(old_conn, table, id_col)
                new_map = _table_hashes(new_conn, table, id_col)
                for eid, h in new_map.items():
                    if eid not in old_map or (h and old_map[eid] != h):
                        target_set.add(eid)

        # Expand selected seasons -> their stages
        if sel_seasons and _src_columns(new_conn, "crisis_v2_runes"):
            marks = ",".join("?" for _ in sel_seasons)
            for (stid,) in new_conn.execute(
                f"SELECT DISTINCT stage_id FROM crisis_v2_runes WHERE season_id IN ({marks}) AND stage_id IS NOT NULL",
                tuple(sorted(sel_seasons)),
            ):
                sel_stages.add(stid)

        # 2. Extract stages (and collect their referenced enemies)
        stages_out: list[dict[str, Any]] = []
        stage_linked_enemies: set[str] = set()
        for sid in sorted(sel_stages):
            bundle, ref_eids = extract_stage_bundle(new_conn, sid)
            if bundle is not None:
                stages_out.append(bundle)
                if include_stage_enemies:
                    stage_linked_enemies.update(ref_eids)

        all_enemy_ids = sel_enemies | stage_linked_enemies

        # 3. Extract operators & enemies
        custom_operators: list[dict[str, Any]] = []
        skill_ids_for_assets: set[str] = set()
        for cid in sorted(sel_chars):
            op = extract_operator_bundle(new_conn, cid)
            if op is not None:
                custom_operators.append(op)
                for sk in op.get("skills") or []:
                    if sk.get("skillId"):
                        skill_ids_for_assets.add(sk["skillId"])

        enemies_out: list[dict[str, Any]] = []
        for eid in sorted(all_enemy_ids):
            en = extract_enemy_record(new_conn, eid)
            if en is not None:
                enemies_out.append(en)

        # 3b. Extract compiled bilingual operator primitives & enemy mechanic tags if present
        operator_primitives_out: list[dict[str, Any]] = []
        if sel_chars and _src_columns(new_conn, "operator_primitives"):
            placeholders = ",".join("?" for _ in sel_chars)
            rows = new_conn.execute(
                f"SELECT char_id, scope, scope_id, skill_index, primitive, primitive_zh, label_zh, summary_zh, "
                f"on_trigger, params_json, bb_keys_json, source, rng_risk_json, tags_json "
                f"FROM operator_primitives WHERE char_id IN ({placeholders}) ORDER BY char_id, scope, skill_index, prim_id",
                sorted(sel_chars),
            ).fetchall()
            for (cid, scope, scope_id, skill_idx, prim, prim_zh, label_zh, summary_zh,
                 on_trig, params_j, bb_keys_j, src_flag, rng_j, tags_j) in rows:
                operator_primitives_out.append({
                    "charId": cid,
                    "scope": scope,
                    "scopeId": scope_id,
                    "skillIndex": int(skill_idx),
                    "primitive": prim,
                    "primitiveZh": prim_zh,
                    "labelZh": label_zh,
                    "summaryZh": summary_zh,
                    "on": on_trig,
                    "params": json.loads(params_j or "{}"),
                    "bbKeys": json.loads(bb_keys_j or "[]"),
                    "source": src_flag,
                    "rngRisk": json.loads(rng_j) if rng_j else None,
                    "tags": json.loads(tags_j or "[]"),
                })

        enemy_tags_out: list[dict[str, Any]] = []
        if all_enemy_ids and _src_columns(new_conn, "enemy_mechanic_tags"):
            placeholders = ",".join("?" for _ in all_enemy_ids)
            rows = new_conn.execute(
                f"SELECT enemy_id, tags_json, summary_zh, immunities_zh_json, threat_flags_json "
                f"FROM enemy_mechanic_tags WHERE enemy_id IN ({placeholders}) ORDER BY enemy_id",
                sorted(all_enemy_ids),
            ).fetchall()
            for (eid, tags_j, summary_zh, imm_zh_j, flags_j) in rows:
                enemy_tags_out.append({
                    "enemyId": eid,
                    "tags": json.loads(tags_j or "[]"),
                    "summaryZh": summary_zh or "",
                    "immunitiesZh": json.loads(imm_zh_j or "[]"),
                    "threatFlags": json.loads(flags_j or "{}"),
                })

        # 4. Extract crisis rune trees
        rune_trees = extract_crisis_rune_trees(new_conn, sel_seasons, sel_stages, changed_runes)
    finally:
        new_conn.close()
        if old_conn is not None:
            old_conn.close()

    # 5. Collect offline WebP icons for exported operators / skills / enemies
    assets_path = Path(assets_dir) if (include_assets and assets_dir) else None
    assets_map, asset_counts, asset_warnings = collect_delta_assets(
        assets_path,
        [op["charId"] for op in custom_operators],
        skill_ids_for_assets,
        [en["enemyId"] for en in enemies_out],
    )

    payload: dict[str, Any] = {
        "meta": {
            "title": title or (f"Mujica 增量热更包 ({old_ver} -> {new_ver})" if old_ver else f"Mujica 增量热更包 ({new_ver})"),
            "generator": "pipelines.export_akpack_delta",
            "fromDbVersion": old_ver,
            "toDbVersion": new_ver,
            "mode": "diff" if old_db_path else "explicit",
        },
        "stages": stages_out,
        "crisisRuneTrees": rune_trees,
        "operatorPresets": [],
        "windupFrames": [],
        "playbooks": [],
    }
    if custom_operators:
        payload["customOperators"] = custom_operators
    if enemies_out:
        payload["enemies"] = enemies_out
    if operator_primitives_out:
        payload["operatorPrimitives"] = operator_primitives_out
    if enemy_tags_out:
        payload["enemyMechanicTags"] = enemy_tags_out
    if assets_map:
        payload["assets"] = assets_map

    # Strip any privacy fields/links and normalize numbers to JS canonical representation
    clean_payload = _js_normalize(_strip_privacy_obj(payload))
    content_hash = compute_akpack_content_hash(clean_payload)

    pack = {
        "format": AKPACK_FORMAT,
        "formatVersion": AKPACK_FORMAT_VERSION,
        "createdAt": utc_now_iso(),
        "contentHash": content_hash,
        **clean_payload,
    }
    raw_json_bytes = json.dumps(pack, ensure_ascii=False, separators=(",", ":")).encode("utf-8")

    # Mandatory byte-level privacy gate over the uncompressed JSON bytes
    video_yaml = resolve_video_sources_path(Path(video_sources) if video_sources else None)
    patterns = _privacy_patterns(video_yaml)
    hits = scan_bytes_for_privacy(raw_json_bytes, patterns)
    if hits:
        labels = sorted({h["pattern"] for h in hits})
        raise RuntimeError(f"akpack delta privacy gate FAILED: {len(hits)} hit(s) for {labels}")

    out_path = Path(output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    wire_bytes = gzip.compress(raw_json_bytes, compresslevel=9) if gzip_output else raw_json_bytes
    tmp_path = out_path.with_name(out_path.name + ".tmp")
    tmp_path.write_bytes(wire_bytes)
    os.replace(tmp_path, out_path)

    counts_summary: dict[str, int] = {
        "customOperators": len(custom_operators),
        "enemies": len(enemies_out),
        "stages": len(stages_out),
        "crisisRuneTrees": len(rune_trees),
    }
    if operator_primitives_out:
        counts_summary["operatorPrimitives"] = len(operator_primitives_out)
    if enemy_tags_out:
        counts_summary["enemyMechanicTags"] = len(enemy_tags_out)

    return {
        "output": str(out_path),
        "format": AKPACK_FORMAT,
        "formatVersion": AKPACK_FORMAT_VERSION,
        "contentHash": content_hash,
        "gzip": gzip_output,
        "rawSizeBytes": len(raw_json_bytes),
        "wireSizeBytes": len(wire_bytes),
        "fromDbVersion": old_ver,
        "toDbVersion": new_ver,
        "counts": counts_summary,
        "assetCounts": asset_counts,
        "warnings": asset_warnings,
        "privacyGate": {
            "status": "PASS",
            "hits": 0,
            "bytesScanned": len(raw_json_bytes),
            "patterns": len(patterns),
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Build an incremental, privacy-gated .akpack hot-update bundle for Mujica CC Studio"
    )
    parser.add_argument("--old-db", type=Path, default=None, help="Previous client/build DB to diff against")
    parser.add_argument("--new-db", type=Path, default=DEFAULT_CLIENT_DB, help="New client/build DB to extract from")
    parser.add_argument("--char-ids", action="append", default=[], help="Comma-separated operator char_ids to pack")
    parser.add_argument("--enemy-ids", action="append", default=[], help="Comma-separated enemy_ids to pack")
    parser.add_argument("--stage-ids", action="append", default=[], help="Comma-separated stage_ids to pack")
    parser.add_argument("--season-ids", action="append", default=[], help="Comma-separated crisis season_ids to pack")
    parser.add_argument("--assets-dir", type=Path, default=DEFAULT_ASSETS_DIR, help="Directory containing avatars/skills/enemies .webp files")
    parser.add_argument("--no-assets", action="store_true", help="Do not embed .webp icon assets")
    parser.add_argument("--no-stage-enemies", action="store_true", help="Do not auto-include stage_enemy_overrides enemies")
    parser.add_argument("--no-gzip", action="store_true", help="Write plain JSON .akpack instead of gzip")
    parser.add_argument("--title", type=str, default=None, help="Human-readable pack title")
    parser.add_argument("--video-sources", type=Path, default=None, help="Override video_sources.yaml for privacy gate")
    parser.add_argument("--output", "-o", type=Path, required=True, help="Destination .akpack path")
    args = parser.parse_args(argv)

    summary = export_akpack_delta(
        new_db=args.new_db,
        output=args.output,
        old_db=args.old_db,
        char_ids=_parse_id_list(args.char_ids),
        enemy_ids=_parse_id_list(args.enemy_ids),
        stage_ids=_parse_id_list(args.stage_ids),
        season_ids=_parse_id_list(args.season_ids),
        assets_dir=args.assets_dir,
        include_assets=not args.no_assets,
        include_stage_enemies=not args.no_stage_enemies,
        gzip_output=not args.no_gzip,
        title=args.title,
        video_sources=args.video_sources,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
