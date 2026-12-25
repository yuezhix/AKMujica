"""Schema drift guard for L1 gamedata (non-destructive, never raises on new upstream fields).

Unknown keys / professions / sub-professions / immunity flags are written into
``schema_drift_log`` (deduplicated per snapshot + table + kind + path) so that upstream
format evolution is surfaced for review instead of crashing the ETL.
"""

from __future__ import annotations

import logging
import sqlite3
from typing import Any, Iterable, Mapping

from akmujica.hashing import canonical_json, utc_now_iso

logger = logging.getLogger(__name__)

_MISSING = object()

KNOWN_PROFESSIONS = frozenset(
    {"PIONEER", "WARRIOR", "TANK", "SNIPER", "CASTER", "MEDIC", "SUPPORT", "SPECIAL", "TOKEN", "TRAP"}
)

KNOWN_SUB_PROFESSIONS = frozenset(
    {
        # PIONEER
        "pioneer", "charger", "tactician", "bearer", "agent", "counsellor",
        # WARRIOR
        "centurion", "lord", "instructor", "fighter", "artsfghter", "sword", "musha", "fearless",
        "reaper", "librator", "crusher", "hammer", "primguard",
        # TANK
        "protector", "guardian", "artsprotector", "unyield", "duelist", "fortress", "shotprotector",
        "primprotector", "dreadnought",
        # SNIPER
        "fastshot", "closerange", "aoesniper", "longrange", "reaperrange", "siegesniper", "bombarder",
        "hunter", "loopshooter",
        # CASTER
        "corecaster", "splashcaster", "funnel", "phalanx", "mystic", "chain", "blastcaster",
        "primcaster", "soulcaster",
        # MEDIC
        "physician", "ringhealer", "healer", "wandermedic", "incantationmedic", "chainhealer",
        # SUPPORT
        "slower", "underminer", "bard", "blessing", "summoner", "craftsman", "ritualist",
        # SPECIAL
        "executor", "pusher", "stalker", "hookmaster", "traper", "geek", "merchant", "dollkeeper",
        "skywalker",
        # tokens / traps / placeholders
        "notchar1", "notchar2", "none1", "none2",
    }
)

STANDARD_IMMUNITY_FLAGS = (
    "stunImmune",
    "silenceImmune",
    "sleepImmune",
    "frozenImmune",
    "levitateImmune",
    "disarmedCombatImmune",
    "fearedImmune",
    "palsyImmune",
)
KNOWN_IMMUNITY_FLAGS = frozenset(STANDARD_IMMUNITY_FLAGS + ("attractImmune",))

KNOWN_ENEMY_ATTRIBUTE_KEYS = frozenset(
    {
        "maxHp", "atk", "def", "magicResistance", "cost", "blockCnt", "moveSpeed", "attackSpeed",
        "baseAttackTime", "respawnTime", "hpRecoveryPerSec", "spRecoveryPerSec", "maxDeployCount",
        "maxDeckStackCnt", "tauntLevel", "massLevel", "baseForceLevel", "epDamageResistance",
        "epResistance", "damageHitratePhysical", "damageHitrateMagical", "epBreakRecoverSpeed",
    }
    | KNOWN_IMMUNITY_FLAGS
)

KNOWN_ENEMY_DATA_KEYS = frozenset(
    {
        "name", "description", "prefabKey", "attributes", "applyWay", "motion", "enemyTags",
        "lifePointReduce", "levelType", "rangeRadius", "numOfExtraDrops", "viewRadius",
        "notCountInTotal", "talentBlackboard", "skills", "spData", "applyCameraEffect",
    }
)

KNOWN_CHARACTER_KEYS = frozenset(
    {
        "name", "description", "sortIndex", "spTargetType", "spTargetId", "canUseGeneralPotentialItem",
        "canUseActivityPotentialItem", "potentialItemId", "activityPotentialItemId",
        "classicPotentialItemId", "nationId", "groupId", "teamId", "mainPower", "subPower",
        "displayNumber", "appellation", "position", "tagList", "itemUsage", "itemDesc",
        "itemObtainApproach", "isNotObtainable", "isSpChar", "maxPotentialLevel", "rarity",
        "profession", "subProfessionId", "trait", "phases", "skills", "displayTokenDict", "talents",
        "potentialRanks", "favorKeyFrames", "allSkillLvlup", "tokenKey",
    }
)

KNOWN_SKILL_KEYS = frozenset({"skillId", "iconId", "hidden", "levels"})

KNOWN_SKILL_LEVEL_KEYS = frozenset(
    {
        "name", "rangeId", "description", "skillType", "durationType", "spData", "prefabId",
        "duration", "blackboard",
    }
)

KNOWN_ENEMY_LEVEL_TYPES = frozenset({"NORMAL", "ELITE", "BOSS"})

FIELD_DRIFT_KINDS: dict[str, str] = {
    "profession": "unknown_profession",
    "subProfessionId": "unknown_sub_profession",
    "sub_profession_id": "unknown_sub_profession",
    "attributes": "unknown_attribute_key",
    "immunities": "unknown_immunity_flag",
    "enemyLevel": "unknown_enemy_level",
    "levelType": "unknown_enemy_level",
}


def _get_path(record: Mapping[str, Any], path: str) -> Any:
    cur: Any = record
    for part in path.split("."):
        if isinstance(cur, Mapping) and part in cur:
            cur = cur[part]
        else:
            return _MISSING
    if isinstance(cur, Mapping) and set(cur.keys()) >= {"m_defined", "m_value"} and len(cur) <= 3:
        return cur.get("m_value")
    return cur


def _sample(value: Any, limit: int = 200) -> str:
    try:
        text = canonical_json(value)
    except (TypeError, ValueError):
        text = repr(value)
    return text if len(text) <= limit else text[: limit - 3] + "..."


def _iter_records(records: Any) -> Iterable[tuple[str | None, Any]]:
    if records is None:
        return []
    if isinstance(records, Mapping):
        return ((str(k), v) for k, v in records.items())
    return ((None, r) for r in records)


def detect_schema_drift(
    conn: sqlite3.Connection | None,
    snapshot_id: str,
    table_name: str,
    records: Any,
    known_keys: Iterable[str] | None = None,
    known_enums: Mapping[str, Iterable[Any]] | None = None,
) -> list[dict]:
    """Detect upstream drift and log it into ``schema_drift_log``. Never raises.

    * ``records``: list of dicts or ``{record_id: dict}``.
    * ``known_keys``: allowed top-level keys (``None`` disables the check).
    * ``known_enums``: ``{dotted_field: allowed}``. Scalar values must be in ``allowed``;
      dict values must only carry allowed sub-keys (e.g. enemy ``attributes`` immunity
      flags); list values must only carry allowed items.

    Returns ``[{"table_name", "drift_kind", "field_path", "sample_value", "count",
    "first_record", "is_new"}]`` (one entry per distinct finding).
    """
    findings: dict[tuple[str, str], dict] = {}
    known_key_set = frozenset(known_keys) if known_keys is not None else None
    enum_sets: dict[str, frozenset] = {}
    for field, allowed in (known_enums or {}).items():
        try:
            enum_sets[field] = frozenset(allowed)
        except TypeError:
            continue

    def add(kind: str, path: str, value: Any, rid: str | None) -> None:
        key = (kind, path)
        if key in findings:
            findings[key]["count"] += 1
            return
        findings[key] = {
            "table_name": table_name,
            "drift_kind": kind,
            "field_path": path,
            "sample_value": _sample(value),
            "count": 1,
            "first_record": rid,
            "is_new": False,
        }

    try:
        for rid, rec in _iter_records(records):
            try:
                if not isinstance(rec, Mapping):
                    add("unexpected_record_type", type(rec).__name__, None, rid)
                    continue
                if known_key_set is not None:
                    for k in rec.keys():
                        if k not in known_key_set:
                            add("unknown_key", str(k), rec[k], rid)
                for field, allowed in enum_sets.items():
                    val = _get_path(rec, field)
                    if val is _MISSING or val is None:
                        continue
                    base_kind = FIELD_DRIFT_KINDS.get(field, "unknown_enum")
                    if isinstance(val, Mapping):
                        for sub, sub_val in val.items():
                            if sub in allowed:
                                continue
                            kind = "unknown_immunity_flag" if str(sub).endswith("Immune") else (
                                base_kind if base_kind != "unknown_enum" else "unknown_nested_key"
                            )
                            add(kind, f"{field}.{sub}", sub_val, rid)
                    elif isinstance(val, (list, tuple)):
                        for item in val:
                            try:
                                ok = item in allowed
                            except TypeError:
                                ok = True
                            if not ok:
                                add(base_kind, f"{field}={item}", item, rid)
                    else:
                        try:
                            ok = val in allowed
                        except TypeError:
                            ok = False
                        if not ok:
                            add(base_kind, f"{field}={val}", val, rid)
            except Exception as exc:  # pragma: no cover - defensive
                logger.warning("schema drift check failed on %s/%s: %s", table_name, rid, exc)
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning("schema drift iteration failed on %s: %s", table_name, exc)

    results = sorted(findings.values(), key=lambda f: (f["drift_kind"], f["field_path"]))
    if conn is None or not results:
        return results
    now = utc_now_iso()
    for f in results:
        try:
            exists = conn.execute(
                """
                SELECT 1 FROM schema_drift_log
                WHERE snapshot_id = ? AND table_name = ? AND drift_kind = ? AND field_path = ?
                LIMIT 1
                """,
                (snapshot_id, table_name, f["drift_kind"], f["field_path"]),
            ).fetchone()
            if exists:
                continue
            conn.execute(
                """
                INSERT INTO schema_drift_log (snapshot_id, table_name, drift_kind, field_path, sample_value, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (snapshot_id, table_name, f["drift_kind"], f["field_path"], f["sample_value"], now),
            )
            f["is_new"] = True
        except sqlite3.Error as exc:
            logger.warning("schema drift log write failed (%s): %s", f["field_path"], exc)
    return results
