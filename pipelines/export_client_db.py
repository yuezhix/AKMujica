"""Slim, physically de-sensitized read-only client DB exporter for Mujica CC Studio (v1.3, P0-1).

Builds ``akmujica_client.db`` for Electron 35 ``node:sqlite`` read-only consumption from the full
AKMujica build database:

* extracts the 8 mandatory combat field groups into compact ``combat_meta_json`` columns
  BEFORE dropping ``raw_json`` (operators / summons / enemies),
* flags contract-usable modules (``is_contract_valid``) and their branch (``module_branch``),
* ships ``ranges`` (falls back to ``<gamedata>/excel/range_table.json``) and Crisis v2 seasons /
  rune trees (falls back to ``<gamedata>/excel/crisis_v2_table.json``),
* keeps every Crisis Contract stage + up to 20 high-difficulty benchmark stages,
* strips raw lakes / drop rates / base skills / items / relics / diff & audit logs,
* runs ``serving.sdk.sanitize_public`` on every mechanic row, blanks override authors, rebuilds a
  clean FTS5 index from sanitized text only, ``VACUUM``s, and finally
* runs a mandatory byte-level privacy gate over the produced file
  (:func:`verify_client_db_privacy`): zero L4 UIDs, zero bilibili links / BV ids, else the file is
  deleted and ``RuntimeError`` raised.

CLI::

    python -m pipelines.export_client_db --source data/akmujica.db \
        --gamedata data/upstream/gamedata_cn/CN/gamedata --output studio/resources/akmujica_client.db
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sqlite3
import zlib
from pathlib import Path
from typing import Any, Callable, Iterable

from akmujica.config import DEFAULT_DB_PATH, PROJECT_ROOT, SOURCES_DIR, load_video_sources, resolve_video_sources_path
from akmujica.hashing import canonical_json, sha256_json, utc_now_iso
from pipelines.l1_gamedata.fetcher import parse_data_version
from pipelines.l1_gamedata.ingestor import parse_crisis_v2_table, parse_range_table
from pipelines.l1_gamedata.levels import extract_level_combat_data
from serving.sdk import L4_LAYER, mask_private_text, sanitize_public

CLIENT_SCHEMA_VERSION = "1.3.0"
CLIENT_USER_VERSION = 130
MAX_BENCHMARK_STAGES = 20
PRTS_LICENSE = (
    "L3_prts mechanics derive from PRTS Wiki (https://prts.wiki) under CC BY-NC-SA 4.0; "
    "keep public_source_url attribution, non-commercial use only."
)
MODE_EXCLUSIVE_MODULE_PREFIXES = ("ISW-", "RA-", "SO-")
MODULE_BRANCH_MAP = {"D": "\u0394", "A": "\u03b1", "B": "\u03b2", "X": "X", "Y": "Y"}
STRIPPED_TABLES = (
    "raw_documents", "drop_rates", "base_skills", "items", "roguelike_relics",
    "entity_diff_log", "conflict_queue", "sync_snapshots", "schema_drift_log",
)
DEFAULT_GAMEDATA_DIR = PROJECT_ROOT / "data" / "upstream" / "gamedata_cn" / "CN" / "gamedata"
DEFAULT_OUTPUT = PROJECT_ROOT / "studio" / "resources" / "akmujica_client.db"

CLIENT_SCHEMA_SQL = """
CREATE TABLE client_meta (
    key     TEXT PRIMARY KEY,
    value   TEXT NOT NULL
);

CREATE TABLE operators (
    char_id              TEXT PRIMARY KEY,
    base_char_id         TEXT,
    server               TEXT NOT NULL DEFAULT 'CN',
    name_zh              TEXT NOT NULL,
    name_en              TEXT,
    appellation          TEXT,
    profession           TEXT NOT NULL,
    sub_profession_id    TEXT NOT NULL,
    rarity               INTEGER NOT NULL,
    position             TEXT NOT NULL,
    is_not_obtainable    INTEGER NOT NULL DEFAULT 0,
    tag_list_json        TEXT NOT NULL DEFAULT '[]',
    potential_ranks_json TEXT NOT NULL DEFAULT '[]',
    combat_meta_json     TEXT NOT NULL DEFAULT '{}',
    content_hash         TEXT NOT NULL
);
CREATE INDEX idx_operators_prof ON operators(profession, sub_profession_id, rarity);
CREATE INDEX idx_operators_name ON operators(name_zh);

CREATE TABLE operator_phases (
    id                        INTEGER PRIMARY KEY AUTOINCREMENT,
    char_id                   TEXT NOT NULL REFERENCES operators(char_id),
    phase_index               INTEGER NOT NULL,
    range_id                  TEXT,
    max_level                 INTEGER NOT NULL DEFAULT 1,
    attributes_keyframes_json TEXT NOT NULL DEFAULT '[]',
    evolve_cost_json          TEXT NOT NULL DEFAULT '[]',
    UNIQUE(char_id, phase_index)
);

CREATE TABLE operator_skills (
    skill_id                    TEXT PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id),
    skill_index                 INTEGER NOT NULL,
    name_zh                     TEXT NOT NULL,
    sp_type                     TEXT NOT NULL,
    skill_type                  TEXT NOT NULL,
    range_id                    TEXT,
    levels_json                 TEXT NOT NULL,
    hidden_blackboard_keys_json TEXT NOT NULL DEFAULT '[]',
    content_hash                TEXT NOT NULL
);
CREATE INDEX idx_operator_skills_char ON operator_skills(char_id, skill_index);

CREATE TABLE operator_talents (
    id                          INTEGER PRIMARY KEY AUTOINCREMENT,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id),
    talent_index                INTEGER NOT NULL,
    name_zh                     TEXT NOT NULL DEFAULT '',
    candidates_json             TEXT NOT NULL DEFAULT '[]',
    hidden_blackboard_keys_json TEXT NOT NULL DEFAULT '[]',
    content_hash                TEXT NOT NULL,
    UNIQUE(char_id, talent_index)
);

CREATE TABLE operator_modules (
    equip_id                    TEXT PRIMARY KEY,
    char_id                     TEXT NOT NULL REFERENCES operators(char_id),
    type_name                   TEXT NOT NULL,
    name_zh                     TEXT NOT NULL,
    is_contract_valid           INTEGER NOT NULL,
    module_branch               TEXT,
    phases_json                 TEXT NOT NULL DEFAULT '[]',
    hidden_blackboard_keys_json TEXT NOT NULL DEFAULT '[]',
    content_hash                TEXT NOT NULL
);
CREATE INDEX idx_operator_modules_char ON operator_modules(char_id, is_contract_valid);

CREATE TABLE summons (
    summon_id           TEXT PRIMARY KEY,
    owner_char_id       TEXT,
    name_zh             TEXT NOT NULL,
    profession          TEXT NOT NULL DEFAULT 'TOKEN',
    sub_profession_id   TEXT NOT NULL DEFAULT '',
    position            TEXT,
    phases_json         TEXT NOT NULL DEFAULT '[]',
    skills_json         TEXT NOT NULL DEFAULT '[]',
    talents_json        TEXT NOT NULL DEFAULT '[]',
    combat_meta_json    TEXT NOT NULL DEFAULT '{}',
    content_hash        TEXT NOT NULL
);
CREATE INDEX idx_summons_owner ON summons(owner_char_id);

CREATE TABLE enemies (
    enemy_id            TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    enemy_level         TEXT NOT NULL DEFAULT 'NORMAL',
    race_json           TEXT,
    mass_level          INTEGER,
    taunt_level         INTEGER DEFAULT 0,
    immunities_json     TEXT NOT NULL DEFAULT '{}',
    levels_stats_json   TEXT NOT NULL DEFAULT '[]',
    combat_meta_json    TEXT NOT NULL DEFAULT '{}',
    content_hash        TEXT NOT NULL
);
CREATE INDEX idx_enemies_level ON enemies(enemy_level, name_zh);

CREATE TABLE stages (
    stage_id            TEXT PRIMARY KEY,
    code                TEXT NOT NULL DEFAULT '',
    name_zh             TEXT NOT NULL DEFAULT '',
    zone_id             TEXT,
    stage_type          TEXT,
    danger_level        TEXT,
    ap_cost             INTEGER DEFAULT 0,
    level_id            TEXT,
    is_crisis           INTEGER NOT NULL DEFAULT 0,
    runes_json          TEXT NOT NULL DEFAULT '[]',
    waves_summary_json  TEXT NOT NULL DEFAULT '{}',
    move_multiplier     REAL NOT NULL DEFAULT 0.5,
    map_data_json       TEXT,
    routes_json         TEXT,
    waves_json          TEXT,
    content_hash        TEXT NOT NULL
);
CREATE INDEX idx_stages_code ON stages(code);

CREATE TABLE stage_enemy_overrides (
    id                          INTEGER PRIMARY KEY AUTOINCREMENT,
    stage_id                    TEXT NOT NULL REFERENCES stages(stage_id),
    enemy_id                    TEXT NOT NULL REFERENCES enemies(enemy_id),
    level_index                 INTEGER NOT NULL DEFAULT 0,
    overwritten_attrs_json      TEXT,
    overwritten_immunities_json TEXT,
    overwritten_blackboard_json TEXT,
    effective_hash              TEXT NOT NULL,
    UNIQUE(stage_id, enemy_id, level_index)
);
CREATE INDEX idx_stage_enemy_overrides_stage ON stage_enemy_overrides(stage_id, enemy_id);

CREATE TABLE ranges (
    range_id            TEXT PRIMARY KEY,
    direction           INTEGER,
    grids_json          TEXT NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE crisis_v2_seasons (
    season_id           TEXT PRIMARY KEY,
    name_zh             TEXT,
    stage_id            TEXT,
    raw_json            TEXT NOT NULL,
    content_hash        TEXT NOT NULL
);

CREATE TABLE crisis_v2_runes (
    rune_id             TEXT PRIMARY KEY,
    season_id           TEXT,
    stage_id            TEXT,
    rune_key            TEXT NOT NULL,
    score               INTEGER DEFAULT 0,
    mutex_group_key     TEXT,
    packed_rune_json    TEXT NOT NULL,
    content_hash        TEXT NOT NULL
);
CREATE INDEX idx_crisis_v2_runes_season ON crisis_v2_runes(season_id, stage_id);

CREATE TABLE mechanic_glossary (
    mechanic_code       TEXT PRIMARY KEY,
    name_zh             TEXT NOT NULL,
    name_en             TEXT,
    category            TEXT NOT NULL,
    state_machine_key   TEXT,
    definition_zh       TEXT NOT NULL,
    formula_expr        TEXT,
    source_url          TEXT,
    source_revid        TEXT,
    updated_at          TEXT NOT NULL
);

CREATE TABLE entity_mechanics (
    mech_id                 TEXT PRIMARY KEY,
    entity_type             TEXT NOT NULL,
    entity_id               TEXT NOT NULL,
    sub_id                  TEXT NOT NULL DEFAULT 'general',
    mechanic_code           TEXT,
    mechanic_kind           TEXT NOT NULL,
    tags_json               TEXT NOT NULL DEFAULT '[]',
    structured_params_json  TEXT,
    summary_zh              TEXT NOT NULL,
    raw_excerpt             TEXT NOT NULL,
    source_layer            TEXT NOT NULL,
    source_uid              TEXT,
    source_url              TEXT,
    source_timestamp_sec    INTEGER,
    source_revid            TEXT,
    discovered_version      TEXT,
    confidence              REAL NOT NULL DEFAULT 0.8,
    verification_status     TEXT NOT NULL,
    patch_status            TEXT NOT NULL DEFAULT 'active',
    updated_at              TEXT NOT NULL
);
CREATE INDEX idx_entity_mechanics_lookup ON entity_mechanics(entity_type, entity_id, sub_id, patch_status);

CREATE TABLE frame_data (
    frame_id            TEXT PRIMARY KEY,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    action_name         TEXT NOT NULL,
    base_attack_time    REAL,
    attack_frame        INTEGER,
    backswing_frames    INTEGER,
    total_frames        INTEGER,
    projectile_speed    REAL,
    splash_radius       REAL,
    source_layer        TEXT NOT NULL,
    source_ref          TEXT,
    verified_version    TEXT
);
CREATE INDEX idx_frame_data_entity ON frame_data(entity_type, entity_id);

CREATE TABLE entity_aliases (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type         TEXT NOT NULL,
    entity_id           TEXT NOT NULL,
    alias               TEXT NOT NULL,
    alias_type          TEXT NOT NULL,
    UNIQUE(entity_type, entity_id, alias)
);
CREATE INDEX idx_aliases_lookup ON entity_aliases(alias);
CREATE INDEX idx_aliases_entity ON entity_aliases(entity_type, entity_id);

CREATE TABLE manual_overrides (
    override_id         TEXT PRIMARY KEY,
    target_table        TEXT NOT NULL,
    target_key          TEXT NOT NULL,
    override_mode       TEXT NOT NULL,
    patch_payload_json  TEXT NOT NULL,
    watch_entity_hash   TEXT,
    reason              TEXT NOT NULL,
    author              TEXT NOT NULL DEFAULT '',
    updated_at          TEXT NOT NULL
);

CREATE VIRTUAL TABLE fts_search_index USING fts5(
    entity_type UNINDEXED,
    entity_id UNINDEXED,
    sub_id UNINDEXED,
    title,
    aliases,
    body,
    tags,
    tokenize = 'unicode61'
);

CREATE VIEW v_entity_mechanics_public AS
SELECT
    mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind, tags_json,
    structured_params_json, summary_zh, raw_excerpt, source_layer,
    CASE WHEN source_layer = 'L4_video' THEN NULL ELSE source_url END AS public_source_url,
    source_timestamp_sec, source_revid, discovered_version, confidence,
    verification_status, patch_status, updated_at
FROM entity_mechanics
WHERE patch_status = 'active';

CREATE VIEW v_stage_effective_enemies AS
SELECT
    seo.id AS override_row_id, seo.stage_id, st.code AS stage_code, st.name_zh AS stage_name_zh,
    seo.enemy_id, e.name_zh AS enemy_name_zh, e.enemy_level, seo.level_index,
    e.mass_level AS base_mass_level, e.taunt_level AS base_taunt_level,
    e.immunities_json AS base_immunities_json, e.levels_stats_json AS base_levels_stats_json,
    seo.overwritten_attrs_json, seo.overwritten_immunities_json, seo.overwritten_blackboard_json,
    seo.effective_hash
FROM stage_enemy_overrides seo
JOIN enemies e ON e.enemy_id = seo.enemy_id
JOIN stages st ON st.stage_id = seo.stage_id;
"""


# ============================================================================
# Pure extraction helpers (unit-tested)
# ============================================================================


def _loads(value: Any, default: Any = None) -> Any:
    if value is None:
        return default
    if isinstance(value, (dict, list)):
        return value
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return default


def module_flags(type_name: str | None) -> tuple[int, str | None]:
    """``(is_contract_valid, module_branch)`` for an ``operator_modules.type_name``.

    ``ORIGINAL`` (empty badge) and mode-exclusive ``ISW-*`` (Integrated Strategies), ``RA-*``
    (Reclamation Algorithm), ``SO-*`` (Garrison/卫戍) modules are not usable in Crisis Contracts.
    Branch: ``*-D`` -> ``Δ``, ``*-X`` -> ``X``, ``*-Y`` -> ``Y``, ``ORIGINAL`` -> ``ORIGINAL``.
    """
    name = (type_name or "").strip()
    upper = name.upper()
    if not name or upper == "ORIGINAL":
        return 0, "ORIGINAL" if upper == "ORIGINAL" else None
    suffix = upper.rsplit("-", 1)[-1] if "-" in upper else None
    branch = MODULE_BRANCH_MAP.get(suffix, suffix) if suffix else None
    if upper.startswith(MODE_EXCLUSIVE_MODULE_PREFIXES):
        return 0, branch
    return 1, branch


def compact_favor_key_frames(frames: Any) -> list[dict]:
    """Trust (信赖) keyframes with zero-valued attributes dropped (``[]`` when absent)."""
    out: list[dict] = []
    for f in frames or []:
        if not isinstance(f, dict):
            continue
        data = f.get("data") if isinstance(f.get("data"), dict) else {}
        out.append(
            {
                "level": f.get("level"),
                "data": {k: v for k, v in data.items() if v not in (None, 0, 0.0, False, "")},
            }
        )
    return out


def _skill_meta(skills: Any) -> list[dict]:
    out = []
    for s in skills or []:
        if not isinstance(s, dict) or not s.get("skillId"):
            continue
        out.append(
            {
                "skillId": s.get("skillId"),
                "overridePrefabKey": s.get("overridePrefabKey"),
                "overrideTokenKey": s.get("overrideTokenKey"),
                "unlockCond": s.get("unlockCond"),
                "levelUpCostCond": [
                    {"unlockCond": c.get("unlockCond"), "lvlUpTime": c.get("lvlUpTime")}
                    for c in s.get("levelUpCostCond") or []
                    if isinstance(c, dict)
                ],
            }
        )
    return out


def extract_operator_combat_meta(raw: dict | None) -> dict:
    """Compact combat-critical fields of a ``character_table`` entry (operators.raw_json)."""
    raw = raw if isinstance(raw, dict) else {}
    main_power = raw.get("mainPower") if isinstance(raw.get("mainPower"), dict) else {}
    return {
        "nationId": raw.get("nationId", main_power.get("nationId")),
        "groupId": raw.get("groupId", main_power.get("groupId")),
        "teamId": raw.get("teamId", main_power.get("teamId")),
        "mainPower": main_power or None,
        "subPower": raw.get("subPower"),
        "favorKeyFrames": compact_favor_key_frames(raw.get("favorKeyFrames")),
        "trait": raw.get("trait"),
        "maxPotentialLevel": raw.get("maxPotentialLevel"),
        "isSpChar": bool(raw.get("isSpChar")),
        "displayTokenKeys": sorted((raw.get("displayTokenDict") or {}).keys()),
        "skills_meta": _skill_meta(raw.get("skills")),
        "allSkillLvlup": [
            {"unlockCond": s.get("unlockCond")} for s in raw.get("allSkillLvlup") or [] if isinstance(s, dict)
        ],
    }


def extract_summon_combat_meta(raw: dict | None) -> dict:
    """Compact combat fields of a token / trap entry (summons.raw_json)."""
    raw = raw if isinstance(raw, dict) else {}
    phases = []
    for ph in raw.get("phases") or []:
        if isinstance(ph, dict):
            phases.append(
                {
                    "rangeId": ph.get("rangeId"),
                    "maxLevel": ph.get("maxLevel"),
                    "attributesKeyFrames": ph.get("attributesKeyFrames") or [],
                }
            )
    talents = []
    for t in raw.get("talents") or []:
        cands = []
        for c in (t or {}).get("candidates") or []:
            if not isinstance(c, dict):
                continue
            cands.append(
                {
                    "unlockCondition": c.get("unlockCondition"),
                    "requiredPotentialRank": c.get("requiredPotentialRank", 0),
                    "prefabKey": c.get("prefabKey"),
                    "name": c.get("name"),
                    "rangeId": c.get("rangeId"),
                    "tokenKey": c.get("tokenKey"),
                    "blackboard": c.get("blackboard") or [],
                }
            )
        talents.append({"candidates": cands})
    skills = [
        {
            "skillId": s.get("skillId"),
            "overridePrefabKey": s.get("overridePrefabKey"),
            "overrideTokenKey": s.get("overrideTokenKey"),
            "unlockCond": s.get("unlockCond"),
        }
        for s in raw.get("skills") or []
        if isinstance(s, dict) and s.get("skillId")
    ]
    return {
        "position": raw.get("position"),
        "favorKeyFrames": compact_favor_key_frames(raw.get("favorKeyFrames")),
        "trait": raw.get("trait"),
        "phases": phases,
        "talents": talents,
        "skills": skills,
    }


def _first_level(levels_stats: Any, raw_database: Any) -> dict:
    levels = levels_stats if isinstance(levels_stats, list) else []
    if levels and isinstance(levels[0], dict):
        return levels[0]
    for lv in raw_database or []:
        data = (lv or {}).get("enemyData") if isinstance(lv, dict) else None
        if isinstance(data, dict):
            return {k: (v.get("m_value") if isinstance(v, dict) and "m_value" in v else v) for k, v in data.items()}
    return {}


def extract_enemy_combat_meta(raw: dict | None, levels_stats: Any = None) -> dict:
    """Compact combat fields of an enemy (enemies.raw_json = ``{database, handbook}``)."""
    raw = raw if isinstance(raw, dict) else {}
    hb = raw.get("handbook") if isinstance(raw.get("handbook"), dict) else {}
    lv0 = _first_level(levels_stats, raw.get("database"))
    damage_type = hb.get("damageType")
    if isinstance(damage_type, str):
        damage_type = [damage_type]
    return {
        "damageType": list(damage_type or []),
        "attackType": hb.get("attackType"),
        "linkEnemies": hb.get("linkEnemies") if hb.get("linkEnemies") is not None else [],
        "isInvalidKilled": bool(hb.get("isInvalidKilled")),
        "abilityList": hb.get("abilityList") if hb.get("abilityList") is not None else [],
        "applyWay": lv0.get("applyWay"),
        "motion": lv0.get("motion"),
        "lifePointReduce": lv0.get("lifePointReduce"),
        "rangeRadius": lv0.get("rangeRadius"),
        "notCountInTotal": bool(lv0.get("notCountInTotal")),
        "enemyIndex": hb.get("enemyIndex"),
        "hideInHandbook": bool(hb.get("hideInHandbook")),
    }


def is_crisis_stage(stage_id: str | None, stage_type: str | None = None, level_id: str | None = None) -> bool:
    sid = (stage_id or "").lower()
    lid = (level_id or "").lower().replace("\\", "/")
    return (
        (stage_type or "").upper() == "CRISIS_V2"
        or sid.startswith(("crisis", "rune"))
        or "recalrune" in sid
        or "level_crisis" in sid
        or "/crisis/" in lid
        or "/recalrune/" in lid
        or "/rune/" in lid
    )


# ============================================================================
# Privacy gate
# ============================================================================

_STATIC_PATTERNS: tuple[tuple[str, re.Pattern[bytes]], ...] = (
    ("bilibili.com", re.compile(rb"bilibili\.com", re.IGNORECASE)),
    ("b23.tv", re.compile(rb"b23\.tv", re.IGNORECASE)),
    ("space.bilibili", re.compile(rb"space\.bilibili", re.IGNORECASE)),
    ("bvid", re.compile(rb"BV1[0-9A-Za-z]{9}")),
)


def _privacy_patterns(video_sources_yaml: Path | str | None) -> list[tuple[str, re.Pattern[bytes]]]:
    registry = load_video_sources(Path(video_sources_yaml) if video_sources_yaml else None)
    uids = sorted(registry.whitelisted_uids())
    if not uids:
        raise RuntimeError("privacy gate: video_sources.yaml lists no UIDs to scan for")
    patterns = [
        (f"uid:{uid}", re.compile(rb"(?<![0-9])" + re.escape(uid.encode("ascii")) + rb"(?![0-9])"))
        for uid in uids
    ]
    return patterns + list(_STATIC_PATTERNS)


def scan_bytes_for_privacy(data: bytes, patterns: Iterable[tuple[str, re.Pattern[bytes]]]) -> list[dict]:
    hits = []
    for label, pat in patterns:
        for m in pat.finditer(data):
            hits.append({"pattern": label, "offset": m.start()})
            if len(hits) > 200:
                return hits
    return hits


def verify_client_db_privacy(
    db_path: Path | str,
    video_sources_yaml: Path | str | None = None,
    delete_on_fail: bool = True,
) -> dict:
    """Byte-level privacy gate over the raw ``.db`` file (and any journal side files).

    Asserts zero occurrences of every L4 UID in ``video_sources.yaml`` (digit-bounded), of
    ``bilibili.com`` / ``b23.tv`` / ``space.bilibili`` and of ``BV1[0-9A-Za-z]{9}``. On any hit the
    file(s) are deleted (``delete_on_fail``) and ``RuntimeError`` is raised.
    """
    path = Path(db_path)
    if not path.is_file():
        raise FileNotFoundError(path)
    patterns = _privacy_patterns(video_sources_yaml)
    targets = [path] + [Path(str(path) + s) for s in ("-wal", "-journal", "-shm") if Path(str(path) + s).is_file()]
    hits: list[dict] = []
    scanned = 0
    for target in targets:
        data = target.read_bytes()
        scanned += len(data)
        for hit in scan_bytes_for_privacy(data, patterns):
            hits.append({**hit, "file": target.name})
    result = {
        "status": "PASS" if not hits else "FAIL",
        "hits": len(hits),
        "details": hits[:50],
        "bytes_scanned": scanned,
        "patterns": len(patterns),
        "uids_checked": sum(1 for label, _ in patterns if label.startswith("uid:")),
    }
    if hits:
        if delete_on_fail:
            for target in targets:
                try:
                    target.unlink()
                except OSError:
                    pass
        labels = sorted({h["pattern"] for h in hits})
        raise RuntimeError(f"client DB privacy gate FAILED: {len(hits)} hit(s) for {labels}; output deleted")
    return result


# ============================================================================
# Export
# ============================================================================


def _src_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    try:
        return {r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()}
    except sqlite3.Error:
        return set()


def _dst_columns(conn: sqlite3.Connection, table: str) -> list[str]:
    return [r[1] for r in conn.execute(f"PRAGMA table_info({table})").fetchall()]


def _mask(value: Any) -> Any:
    return mask_private_text(value) if isinstance(value, str) else value


def _insert(dst: sqlite3.Connection, table: str, row: dict) -> None:
    cols = list(row)
    dst.execute(
        f"INSERT OR REPLACE INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' for _ in cols)})",
        tuple(_mask(row[c]) for c in cols),
    )


def _copy_table(
    src: sqlite3.Connection,
    dst: sqlite3.Connection,
    table: str,
    where: str = "",
    params: tuple = (),
    transform: Callable[[dict], dict | None] | None = None,
) -> int:
    """Copy the intersection of source/destination columns, masking every text value."""
    src_cols = _src_columns(src, table)
    if not src_cols:
        return 0
    dst_cols = _dst_columns(dst, table)
    common = [c for c in dst_cols if c in src_cols]
    n = 0
    for r in src.execute(f"SELECT {', '.join(common)} FROM {table} {where}", params):
        row = dict(zip(common, r))
        if transform is not None:
            row = transform(row)
            if row is None:
                continue
        _insert(dst, table, row)
        n += 1
    return n


def _load_json_file(path: Path | None) -> Any:
    if path is None or not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def _excel_dir(gamedata: Path | None) -> Path | None:
    if gamedata is None:
        return None
    for cand in (gamedata / "excel", gamedata / "gamedata" / "excel", gamedata):
        if (cand / "range_table.json").is_file() or (cand / "character_table.json").is_file():
            return cand
    return gamedata / "excel"


def _levels_dir(gamedata: Path | None) -> Path | None:
    if gamedata is None:
        return None
    for cand in (gamedata / "levels", gamedata / "gamedata" / "levels"):
        if cand.is_dir():
            return cand
    return None


def select_client_stages(src: sqlite3.Connection, max_benchmark: int = MAX_BENCHMARK_STAGES) -> tuple[list[str], list[str]]:
    """``(crisis_stage_ids, benchmark_stage_ids)``: every Crisis Contract stage + top-N benchmarks.

    Benchmarks prefer stages with ``map_data_json`` then ``stage_enemy_overrides``, then hard /
    tough / challenge stages (newest first).
    """
    cols = _src_columns(src, "stages")
    has_map = "map_data_json" in cols
    crisis: list[str] = []
    others: list[tuple] = []
    override_counts = {
        r[0]: r[1] for r in src.execute("SELECT stage_id, COUNT(*) FROM stage_enemy_overrides GROUP BY stage_id")
    } if _src_columns(src, "stage_enemy_overrides") else {}
    sel = "stage_id, stage_type, level_id, code" + (", map_data_json IS NOT NULL" if has_map else ", 0")
    for sid, stype, lid, code, map_ok in src.execute(f"SELECT {sel} FROM stages ORDER BY stage_id"):
        if is_crisis_stage(sid, stype, lid):
            crisis.append(sid)
            continue
        low = (sid or "").lower()
        hard = low.startswith(("hard_", "tough_")) or bool(re.match(r"^H\d+-\d+$", code or ""))
        score = (1 if map_ok else 0, 1 if override_counts.get(sid) else 0, 1 if hard else 0)
        if any(score):
            others.append((score, sid))
    others.sort(key=lambda x: (x[0], x[1]), reverse=True)
    return crisis, [sid for _, sid in others[: max(0, max_benchmark)]]


def _data_version(src: sqlite3.Connection, excel: Path | None) -> tuple[str | None, str | None, str | None]:
    version = commit = snapshot = None
    if _src_columns(src, "sync_snapshots"):
        row = src.execute(
            "SELECT game_data_version, upstream_commit, snapshot_id FROM sync_snapshots "
            "WHERE game_data_version IS NOT NULL ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        if row:
            version, commit, snapshot = row[0], row[1], row[2]
    if version is None and excel is not None and (excel / "data_version.txt").is_file():
        version = parse_data_version((excel / "data_version.txt").read_text(encoding="utf-8-sig"))
    return version, commit, snapshot


def _sanitize_mechanic(row: dict) -> dict:
    clean = sanitize_public(dict(row))
    clean["source_uid"] = None
    url = clean.get("source_url")
    if row.get("source_layer") == L4_LAYER or (isinstance(url, str) and mask_private_text(url) != url):
        clean["source_url"] = None
    if row.get("source_layer") == L4_LAYER:
        clean["source_revid"] = None
        clean["source_timestamp_sec"] = None
    sp = row.get("structured_params_json")
    if sp:
        parsed = _loads(sp)
        clean["structured_params_json"] = canonical_json(sanitize_public(parsed)) if parsed is not None else mask_private_text(sp)
    return clean


def _sanitize_json_text(text: Any) -> Any:
    if not isinstance(text, str):
        return text
    parsed = _loads(text)
    if parsed is None:
        return mask_private_text(text)
    return canonical_json(sanitize_public(parsed))


def _rebuild_client_fts(dst: sqlite3.Connection) -> int:
    dst.execute("DELETE FROM fts_search_index")
    alias_map: dict[tuple[str, str], list[str]] = {}
    for et, eid, alias in dst.execute("SELECT entity_type, entity_id, alias FROM entity_aliases"):
        alias_map.setdefault((et, eid), []).append(alias)
    rows: list[tuple] = []

    def add(et: str, eid: str, sub: str, title: str, body: str, tags: str) -> None:
        rows.append(
            (et, eid, sub, mask_private_text(title or ""), mask_private_text(" ".join(alias_map.get((et, eid), []))),
             mask_private_text(body or ""), mask_private_text(tags or ""))
        )

    for cid, nz, ne, ap, prof, sub, tags in dst.execute(
        "SELECT char_id, name_zh, name_en, appellation, profession, sub_profession_id, tag_list_json FROM operators"
    ):
        tag_txt = " ".join(str(t) for t in _loads(tags, []) or [])
        add("operator", cid, "general", " ".join(x for x in (nz, ne, ap) if x), f"{prof} {sub} {tag_txt}", tag_txt)
    for sid, nz, prof, pos in dst.execute("SELECT summon_id, name_zh, profession, position FROM summons"):
        add("summon", sid, "general", nz, f"{prof} {pos or ''}", prof)
    for eid, nz, lvl, race in dst.execute("SELECT enemy_id, name_zh, enemy_level, race_json FROM enemies"):
        parsed = _loads(race)
        races = " ".join(str(x) for x in parsed if x is not None) if isinstance(parsed, list) else (parsed if isinstance(parsed, str) else "")
        add("enemy", eid, "general", nz, f"{lvl} {races}", lvl)
    for sid, code, nz, stype in dst.execute("SELECT stage_id, code, name_zh, stage_type FROM stages"):
        add("stage", sid, "general", f"{code} {nz}".strip(), stype or "", code)
    for code, nz, ne, cat, defn, formula in dst.execute(
        "SELECT mechanic_code, name_zh, name_en, category, definition_zh, formula_expr FROM mechanic_glossary"
    ):
        add("glossary", code, "general", " ".join(x for x in (code, nz, ne) if x), " ".join(x for x in (defn, formula) if x), cat)
    for et, eid, sub, mcode, tags, summary, excerpt in dst.execute(
        "SELECT entity_type, entity_id, sub_id, mechanic_code, tags_json, summary_zh, raw_excerpt "
        "FROM v_entity_mechanics_public"
    ):
        tag_txt = " ".join(str(t) for t in _loads(tags, []) or [])
        add(et, eid, sub, f"{eid} {sub} {mcode or ''}".strip(), f"{summary} {excerpt}", tag_txt)
    for rid, sid, key, packed in dst.execute("SELECT rune_id, season_id, rune_key, packed_rune_json FROM crisis_v2_runes"):
        p = _loads(packed, {}) or {}
        desc = ((p.get("packedRune") or {}).get("description")) if isinstance(p, dict) else None
        add("crisis_rune", rid, sid or "general", rid, f"{key} {desc or ''}", key)
    dst.executemany(
        "INSERT INTO fts_search_index (entity_type, entity_id, sub_id, title, aliases, body, tags) VALUES (?, ?, ?, ?, ?, ?, ?)",
        rows,
    )
    dst.execute("INSERT INTO fts_search_index(fts_search_index) VALUES ('optimize')")
    return len(rows)


def export_client_db(
    source: Path | str = DEFAULT_DB_PATH,
    output: Path | str = DEFAULT_OUTPUT,
    gamedata: Path | str | None = DEFAULT_GAMEDATA_DIR,
    video_sources: Path | str | None = None,
    max_benchmark_stages: int = MAX_BENCHMARK_STAGES,
) -> dict:
    """Build, sanitize, VACUUM and privacy-gate the slim client DB. Returns a summary dict."""
    source = Path(source)
    output = Path(output)
    gamedata_dir = Path(gamedata) if gamedata else None
    excel = _excel_dir(gamedata_dir)
    levels_dir = _levels_dir(gamedata_dir)
    video_yaml = resolve_video_sources_path(Path(video_sources) if video_sources else None)
    if not source.is_file():
        raise FileNotFoundError(f"source DB not found: {source}")
    output.parent.mkdir(parents=True, exist_ok=True)
    tmp = output.with_name(output.name + ".tmp")
    for p in (tmp, Path(str(tmp) + "-journal"), Path(str(tmp) + "-wal"), Path(str(tmp) + "-shm")):
        if p.exists():
            p.unlink()

    src = sqlite3.connect(f"file:{source.resolve().as_posix()}?mode=ro", uri=True)
    dst = sqlite3.connect(str(tmp))
    counts: dict[str, int] = {}
    notes: list[str] = []
    try:
        dst.execute("PRAGMA journal_mode = DELETE")
        dst.execute("PRAGMA page_size = 4096")
        dst.executescript(CLIENT_SCHEMA_SQL)
        dst.execute("BEGIN")

        # ---------------- operators (+ combat_meta) ----------------
        op_cols = _src_columns(src, "operators")
        raw_sel = "raw_json" if "raw_json" in op_cols else "'{}'"
        operator_raw: dict[str, dict] = {}
        dst_op_cols = [c for c in _dst_columns(dst, "operators") if c != "combat_meta_json"]
        sel_cols = [c for c in dst_op_cols if c in op_cols]
        for r in src.execute(f"SELECT {', '.join(sel_cols)}, {raw_sel} FROM operators"):
            row = dict(zip(sel_cols, r[:-1]))
            raw = _loads(r[-1], {}) or {}
            operator_raw[row["char_id"]] = raw
            row["combat_meta_json"] = canonical_json(extract_operator_combat_meta(raw))
            _insert(dst, "operators", row)
        counts["operators"] = len(operator_raw)

        # phases: copy, then backfill any phase missing from raw character data (E0/E1/E2 complete)
        counts["operator_phases"] = _copy_table(src, dst, "operator_phases")
        have = {(c, i) for c, i in dst.execute("SELECT char_id, phase_index FROM operator_phases")}
        backfilled = 0
        for cid, raw in operator_raw.items():
            for idx, ph in enumerate(raw.get("phases") or []):
                if (cid, idx) in have or not isinstance(ph, dict):
                    continue
                _insert(dst, "operator_phases", {
                    "char_id": cid, "phase_index": idx, "range_id": ph.get("rangeId"),
                    "max_level": int(ph.get("maxLevel") or 1),
                    "attributes_keyframes_json": canonical_json(ph.get("attributesKeyFrames") or []),
                    "evolve_cost_json": canonical_json(ph.get("evolveCost") or []),
                })
                backfilled += 1
        counts["operator_phases"] += backfilled
        counts["operator_skills"] = _copy_table(src, dst, "operator_skills")
        counts["operator_talents"] = _copy_table(src, dst, "operator_talents")

        def _module(row: dict) -> dict:
            valid, branch = module_flags(row.get("type_name"))
            row["is_contract_valid"] = valid
            row["module_branch"] = branch
            return row

        mod_cols = _src_columns(src, "operator_modules")
        dst_mod = [c for c in _dst_columns(dst, "operator_modules") if c in mod_cols]
        n = 0
        for r in src.execute(f"SELECT {', '.join(dst_mod)} FROM operator_modules"):
            _insert(dst, "operator_modules", _module(dict(zip(dst_mod, r))))
            n += 1
        counts["operator_modules"] = n

        # ---------------- summons ----------------
        sm_cols = _src_columns(src, "summons")
        base = [c for c in _dst_columns(dst, "summons") if c in sm_cols and c not in ("combat_meta_json", "position")]
        raw_sel = "raw_json" if "raw_json" in sm_cols else "'{}'"
        pos_sel = "position" if "position" in sm_cols else "NULL"
        n = 0
        for r in src.execute(f"SELECT {', '.join(base)}, {pos_sel}, {raw_sel} FROM summons"):
            row = dict(zip(base, r[:-2]))
            raw = _loads(r[-1], {}) or {}
            meta = extract_summon_combat_meta(raw)
            row["position"] = r[-2] or meta.get("position")
            meta["position"] = row["position"]
            row["combat_meta_json"] = canonical_json(meta)
            _insert(dst, "summons", row)
            n += 1
        counts["summons"] = n

        # ---------------- enemies ----------------
        en_cols = _src_columns(src, "enemies")
        base = [c for c in _dst_columns(dst, "enemies") if c in en_cols and c != "combat_meta_json"]
        raw_sel = "raw_json" if "raw_json" in en_cols else "'{}'"
        n = 0
        for r in src.execute(f"SELECT {', '.join(base)}, {raw_sel} FROM enemies"):
            row = dict(zip(base, r[:-1]))
            raw = _loads(r[-1], {}) or {}
            row["combat_meta_json"] = canonical_json(extract_enemy_combat_meta(raw, _loads(row.get("levels_stats_json"), [])))
            _insert(dst, "enemies", row)
            n += 1
        counts["enemies"] = n

        # ---------------- ranges ----------------
        range_rows: list[dict] = []
        if _src_columns(src, "ranges"):
            for rid, direction, grids, chash in src.execute("SELECT range_id, direction, grids_json, content_hash FROM ranges"):
                range_rows.append({"range_id": rid, "direction": direction, "grids_json": grids, "content_hash": chash})
        if not range_rows:
            table = _load_json_file(excel / "range_table.json" if excel else None)
            for row in parse_range_table(table):
                row = {**row, "grids_json": canonical_json(row["grids_json"])}
                row["content_hash"] = sha256_json({k: _loads(v, v) if k == "grids_json" else v for k, v in row.items()})
                range_rows.append(row)
            if range_rows:
                notes.append("ranges loaded directly from gamedata range_table.json")
        for row in range_rows:
            _insert(dst, "ranges", row)
        counts["ranges"] = len(range_rows)

        # ---------------- crisis v2 ----------------
        seasons: list[dict] = []
        runes: list[dict] = []
        crisis_stage_rows: list[dict] = []
        if _src_columns(src, "crisis_v2_seasons"):
            seasons = [dict(zip(("season_id", "name_zh", "stage_id", "raw_json", "content_hash"), r)) for r in src.execute(
                "SELECT season_id, name_zh, stage_id, raw_json, content_hash FROM crisis_v2_seasons")]
        if _src_columns(src, "crisis_v2_runes"):
            runes = [dict(zip(("rune_id", "season_id", "stage_id", "rune_key", "score", "mutex_group_key", "packed_rune_json", "content_hash"), r))
                     for r in src.execute("SELECT rune_id, season_id, stage_id, rune_key, score, mutex_group_key, packed_rune_json, content_hash FROM crisis_v2_runes")]
        if not seasons and not runes:
            table = _load_json_file(excel / "crisis_v2_table.json" if excel else None)
            if table is not None:
                parsed = parse_crisis_v2_table(table)
                for row in parsed["seasons"]:
                    seasons.append({**row, "raw_json": canonical_json(row["raw_json"]), "content_hash": sha256_json(row)})
                for row in parsed["runes"]:
                    runes.append({**row, "packed_rune_json": canonical_json(row["packed_rune_json"]), "content_hash": sha256_json(row)})
                crisis_stage_rows = parsed["stages"]
                notes.append("crisis_v2 loaded directly from gamedata crisis_v2_table.json")
            else:
                notes.append("crisis_v2_table.json unavailable (optional): crisis tables empty")
        for row in seasons:
            _insert(dst, "crisis_v2_seasons", row)
        for row in runes:
            _insert(dst, "crisis_v2_runes", row)
        counts["crisis_v2_seasons"] = len(seasons)
        counts["crisis_v2_runes"] = len(runes)

        # ---------------- stages (crisis + capped benchmarks) ----------------
        crisis_ids, bench_ids = select_client_stages(src, max_benchmark_stages)
        keep = crisis_ids + bench_ids
        st_cols = _src_columns(src, "stages")
        base = [c for c in _dst_columns(dst, "stages") if c in st_cols]
        stage_level: dict[str, str | None] = {}
        if keep:
            marks = ",".join("?" for _ in keep)
            for r in src.execute(f"SELECT {', '.join(base)} FROM stages WHERE stage_id IN ({marks})", keep):
                row = dict(zip(base, r))
                row["is_crisis"] = 1 if row["stage_id"] in crisis_ids else 0
                row.setdefault("move_multiplier", 0.5)
                if row.get("move_multiplier") is None:
                    row["move_multiplier"] = 0.5
                stage_level[row["stage_id"]] = row.get("level_id")
                _insert(dst, "stages", row)
        for st in crisis_stage_rows:  # source DB predates crisis ingest: add stage shells from gamedata
            if st["stage_id"] in stage_level:
                continue
            row = {k: st.get(k) for k in ("stage_id", "code", "name_zh", "zone_id", "stage_type", "danger_level", "ap_cost", "level_id")}
            row.update({"is_crisis": 1, "move_multiplier": 0.5, "content_hash": sha256_json(st)})
            stage_level[row["stage_id"]] = row.get("level_id")
            crisis_ids.append(row["stage_id"])
            _insert(dst, "stages", row)
        # fill map/routes/waves from cached level files when the source has none
        level_filled = 0
        if levels_dir is not None:
            for sid, lid in stage_level.items():
                if not lid:
                    continue
                has = dst.execute("SELECT map_data_json IS NOT NULL FROM stages WHERE stage_id = ?", (sid,)).fetchone()[0]
                if has:
                    continue
                level = _load_json_file(levels_dir / (str(lid).replace("\\", "/").lower() + ".json"))
                if not isinstance(level, dict):
                    continue
                combat = extract_level_combat_data(level)
                dst.execute(
                    "UPDATE stages SET move_multiplier = ?, map_data_json = ?, routes_json = ?, waves_json = ?, "
                    "runes_json = CASE WHEN runes_json = '[]' THEN ? ELSE runes_json END WHERE stage_id = ?",
                    (combat["move_multiplier"],
                     canonical_json(combat["map_data"]) if combat["map_data"] is not None else None,
                     canonical_json(combat["routes"]) if combat["routes"] is not None else None,
                     canonical_json(combat["waves"]) if combat["waves"] is not None else None,
                     canonical_json(level.get("runes") or []), sid),
                )
                level_filled += 1
        if level_filled:
            notes.append(f"{level_filled} stage(s) map/routes/waves filled from cached level files")
        counts["stages"] = len(stage_level)
        counts["stages_crisis"] = len(crisis_ids)
        counts["stages_benchmark"] = len(bench_ids)
        kept = set(stage_level)
        counts["stage_enemy_overrides"] = _copy_table(
            src, dst, "stage_enemy_overrides", transform=lambda r: r if r.get("stage_id") in kept else None
        )

        # ---------------- knowledge (sanitized) ----------------
        counts["mechanic_glossary"] = _copy_table(src, dst, "mechanic_glossary", transform=lambda r: {
            **r, "source_url": None if (isinstance(r.get("source_url"), str) and mask_private_text(r["source_url"]) != r["source_url"]) else r.get("source_url")
        })
        counts["entity_mechanics"] = _copy_table(src, dst, "entity_mechanics", transform=_sanitize_mechanic)
        counts["frame_data"] = _copy_table(src, dst, "frame_data", transform=lambda r: {
            **sanitize_public(r), "source_ref": None if r.get("source_layer") == L4_LAYER else _mask(r.get("source_ref"))
        })
        counts["manual_overrides"] = _copy_table(src, dst, "manual_overrides", transform=lambda r: {
            **r, "author": "", "reason": _mask(r.get("reason") or ""), "patch_payload_json": _sanitize_json_text(r.get("patch_payload_json"))
        })
        present = {
            "operator": set(operator_raw),
            "enemy": {x[0] for x in dst.execute("SELECT enemy_id FROM enemies")},
            "summon": {x[0] for x in dst.execute("SELECT summon_id FROM summons")},
            "stage": kept,
            "glossary": {x[0] for x in dst.execute("SELECT mechanic_code FROM mechanic_glossary")},
        }
        counts["entity_aliases"] = _copy_table(
            src, dst, "entity_aliases",
            transform=lambda r: {k: v for k, v in r.items() if k != "id"} if r.get("entity_id") in present.get(r.get("entity_type"), set()) else None,
        )

        # ---------------- meta + FTS ----------------
        version, commit, snapshot = _data_version(src, excel)
        counts["fts_search_index"] = _rebuild_client_fts(dst)
        meta = {
            "data_version": version or "unknown",
            "exported_at": utc_now_iso(),
            "schema_version": CLIENT_SCHEMA_VERSION,
            "prts_license": PRTS_LICENSE,
            "upstream_commit": commit or "",
            "source_snapshot_id": snapshot or "",
            "server": "CN",
            "stripped_tables": ",".join(STRIPPED_TABLES),
            "stripped_columns": "operators.raw_json,summons.raw_json,enemies.raw_json,stages.raw_json",
            "max_benchmark_stages": str(max_benchmark_stages),
            "counts_json": canonical_json(counts),
        }
        for k, v in meta.items():
            dst.execute("INSERT OR REPLACE INTO client_meta (key, value) VALUES (?, ?)", (k, str(v)))
        dst.execute(f"PRAGMA user_version = {CLIENT_USER_VERSION}")
        dst.commit()
        dst.execute("PRAGMA journal_mode = DELETE")
        dst.execute("VACUUM")
        dst.execute("ANALYZE")
        dst.commit()
        integrity = dst.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise RuntimeError(f"client DB integrity_check failed: {integrity}")
    except Exception:
        dst.close()
        src.close()
        for p in (tmp, Path(str(tmp) + "-journal")):
            if p.exists():
                p.unlink()
        raise
    dst.close()
    src.close()

    # Compile deterministic bilingual operator simulation primitives & enemy mechanic tags
    from pipelines.compile_operator_primitives import compile_all_primitives
    prim_report = compile_all_primitives(tmp, write_db=True)
    counts["operator_primitives"] = prim_report["primitivesTotal"]
    counts["enemy_mechanic_tags"] = prim_report["enemyTagsTotal"]

    privacy = verify_client_db_privacy(tmp, video_yaml, delete_on_fail=True)
    os.replace(tmp, output)
    raw_bytes = output.read_bytes()
    summary = {
        "output": str(output),
        "raw_size_bytes": len(raw_bytes),
        "deflate_size_bytes": len(zlib.compress(raw_bytes, 9)),
        "counts": counts,
        "privacy_gate": privacy,
        "data_version": version,
        "notes": notes,
    }
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export the slim de-sensitized Mujica CC Studio client DB")
    parser.add_argument("--source", type=Path, default=DEFAULT_DB_PATH)
    parser.add_argument("--gamedata", type=Path, default=DEFAULT_GAMEDATA_DIR)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--video-sources", type=Path, default=None)
    parser.add_argument("--max-benchmark-stages", type=int, default=MAX_BENCHMARK_STAGES)
    args = parser.parse_args(argv)
    summary = export_client_db(
        source=args.source,
        output=args.output,
        gamedata=args.gamedata,
        video_sources=args.video_sources,
        max_benchmark_stages=args.max_benchmark_stages,
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
