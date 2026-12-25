"""Stage-level ``overwrittenData`` & runes expander (ADD v1.1 §5.2, sub-pipeline 2).

Also hosts the shared Arknights ``{m_defined, m_value}`` unwrapping helpers used by the
enemy ingestor so that base enemy levels and stage overrides are merged by one routine.
"""

from __future__ import annotations

import copy
import json
import logging
import sqlite3
from pathlib import Path
from typing import Any

from akmujica.db import record_raw_document
from akmujica.hashing import canonical_json, sha256_json, sha256_text, utc_now_iso

logger = logging.getLogger(__name__)

IMMUNITY_NAME_MAP: dict[str, str] = {
    "stunImmune": "stun",
    "silenceImmune": "silence",
    "sleepImmune": "sleep",
    "frozenImmune": "frozen",
    "levitateImmune": "levitate",
    "disarmedCombatImmune": "disarmedCombat",
    "fearedImmune": "feared",
    "palsyImmune": "palsy",
}
_LIST_FIELDS = ("talentBlackboard", "skills")


# ---------------------------------------------------------------------------
# m_defined / m_value helpers
# ---------------------------------------------------------------------------


def is_wrapped(value: Any) -> bool:
    return isinstance(value, dict) and "m_defined" in value and "m_value" in value and len(value) <= 3


def unwrap(value: Any) -> Any:
    """Return ``m_value`` of a wrapper (regardless of ``m_defined``) or the value itself."""
    return value.get("m_value") if is_wrapped(value) else value


def _defined(value: Any) -> tuple[bool, Any]:
    if is_wrapped(value):
        return bool(value.get("m_defined")), value.get("m_value")
    return value is not None, value


def normalize_enemy_data(enemy_data: dict | None, defined_only: bool = False) -> dict:
    """Clean an ``enemyData`` / ``overwrittenData`` block.

    * ``defined_only=False`` (base level 0): every wrapper contributes its ``m_value``
      (``m_defined=false`` wrappers carry the engine defaults, e.g. immunities ``false``).
    * ``defined_only=True`` (level N / stage overrides): only ``m_defined=true`` wrappers
      and non-null plain values are kept.

    Idempotent on already-clean dicts.
    """
    out: dict[str, Any] = {}
    if not isinstance(enemy_data, dict):
        return out
    for key, raw in enemy_data.items():
        if key in ("immunities", "mass_level", "taunt_level", "level"):
            continue  # derived fields of an already-normalized doc
        if key == "attributes":
            attrs: dict[str, Any] = {}
            if isinstance(raw, dict):
                for attr, wrapped in raw.items():
                    if defined_only:
                        ok, val = _defined(wrapped)
                        if ok:
                            attrs[attr] = val
                    else:
                        val = unwrap(wrapped)
                        if val is not None:
                            attrs[attr] = val
            if attrs or not defined_only:
                out["attributes"] = attrs
            continue
        if defined_only:
            ok, val = _defined(raw)
            if not ok or val is None:
                continue
        else:
            val = unwrap(raw)
            if val is None:
                continue
        out[key] = copy.deepcopy(val)
    return out


def immunities_from_attributes(attributes: dict | None) -> dict[str, bool]:
    attrs = attributes or {}
    result = {short: bool(attrs.get(flag, False)) for flag, short in IMMUNITY_NAME_MAP.items()}
    for flag, val in attrs.items():
        if isinstance(flag, str) and flag.endswith("Immune") and flag not in IMMUNITY_NAME_MAP:
            result[flag[: -len("Immune")]] = bool(val)
    return result


def _merge_keyed_list(base: list | None, override: list | None, key_field: str) -> list:
    base_list = [copy.deepcopy(x) for x in (base or [])]
    if not override:
        return base_list
    index = {item.get(key_field): i for i, item in enumerate(base_list) if isinstance(item, dict)}
    for item in override:
        if not isinstance(item, dict):
            continue
        k = item.get(key_field)
        if k is not None and k in index:
            base_list[index[k]] = copy.deepcopy(item)
        else:
            index[k] = len(base_list)
            base_list.append(copy.deepcopy(item))
    return base_list


def _deep_merge(base: Any, override: Any) -> Any:
    if isinstance(base, dict) and isinstance(override, dict):
        merged = copy.deepcopy(base)
        for k, v in override.items():
            merged[k] = _deep_merge(merged.get(k), v) if k in merged else copy.deepcopy(v)
        return merged
    return copy.deepcopy(override)


def compute_effective_enemy_stats(base_enemy: dict, override: dict | None) -> dict:
    """Deep-merge a base enemy level with a (raw or clean) override block.

    * ``attributes``: per-key override (incl. immunity flags, ``massLevel``, ``tauntLevel``).
    * ``talentBlackboard``: merged by ``key``; ``skills``: merged by ``prefabKey``.
    * other dict fields deep-merged, scalars replaced.
    Derived ``immunities`` / ``mass_level`` / ``taunt_level`` are recomputed afterwards.
    """
    base = normalize_enemy_data(base_enemy, defined_only=False)
    ov = normalize_enemy_data(override, defined_only=True) if override else {}
    result = copy.deepcopy(base)
    attrs = dict(result.get("attributes") or {})
    attrs.update(ov.get("attributes") or {})
    result["attributes"] = attrs
    for key, val in ov.items():
        if key == "attributes":
            continue
        if key == "talentBlackboard":
            result[key] = _merge_keyed_list(result.get(key), val, "key")
        elif key == "skills":
            result[key] = _merge_keyed_list(result.get(key), val, "prefabKey")
        elif isinstance(val, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], val)
        else:
            result[key] = copy.deepcopy(val)
    if "level" in (base_enemy or {}):
        result["level"] = base_enemy["level"]
    result["immunities"] = immunities_from_attributes(attrs)
    result["mass_level"] = attrs.get("massLevel")
    result["taunt_level"] = attrs.get("tauntLevel")
    return result


def split_override(override: dict | None) -> tuple[dict | None, dict | None, dict | None]:
    """Split a raw ``overwrittenData`` into (attrs, immunities, blackboard) column payloads."""
    ov = normalize_enemy_data(override, defined_only=True) if override else {}
    attrs: dict[str, Any] = {}
    immunities: dict[str, Any] = {}
    for k, v in (ov.get("attributes") or {}).items():
        if isinstance(k, str) and k.endswith("Immune"):
            immunities[IMMUNITY_NAME_MAP.get(k, k[: -len("Immune")])] = v
        else:
            attrs[k] = v
    for k, v in ov.items():
        if k in ("attributes",) + _LIST_FIELDS:
            continue
        attrs[k] = v
    bb = {k: ov[k] for k in _LIST_FIELDS if k in ov}
    return (attrs or None, immunities or None, bb or None)


# ---------------------------------------------------------------------------
# snapshot helper (shared with ingestor)
# ---------------------------------------------------------------------------


def ensure_snapshot(
    conn: sqlite3.Connection,
    snapshot_id: str,
    server: str = "CN",
    game_data_version: str | None = None,
    upstream_commit: str | None = None,
) -> None:
    """Create the snapshot row if missing; never resets an existing snapshot's status."""
    row = conn.execute("SELECT 1 FROM sync_snapshots WHERE snapshot_id = ?", (snapshot_id,)).fetchone()
    if row is None:
        conn.execute(
            """
            INSERT INTO sync_snapshots (snapshot_id, server, game_data_version, upstream_commit, status, created_at)
            VALUES (?, ?, ?, ?, 'running', ?)
            """,
            (snapshot_id, server, game_data_version, upstream_commit, utc_now_iso()),
        )
    elif game_data_version or upstream_commit:
        conn.execute(
            """
            UPDATE sync_snapshots
            SET game_data_version = COALESCE(?, game_data_version),
                upstream_commit = COALESCE(?, upstream_commit)
            WHERE snapshot_id = ?
            """,
            (game_data_version, upstream_commit, snapshot_id),
        )


# ---------------------------------------------------------------------------
# level files
# ---------------------------------------------------------------------------

_OPTION_KEYS = ("characterLimit", "maxLifePoint", "initialCost", "maxCost", "costIncreaseTime", "moveMultiplier")
DEFAULT_MOVE_MULTIPLIER = 0.5

# Route checkpoint types that change timing semantics (kept verbatim in routes_json):
#   WAIT_CURRENT_FRAGMENT_TIME = absolute fragment-clock barrier, DISAPPEAR / APPEAR_AT_POS =
#   burrow / teleport segments (untargetable).
_ROUTE_SPECIAL_CHECKPOINTS = frozenset(
    {"WAIT_FOR_SECONDS", "WAIT_FOR_PLAY_TIME", "WAIT_CURRENT_FRAGMENT_TIME", "WAIT_CURRENT_WAVE_TIME",
     "DISAPPEAR", "APPEAR_AT_POS", "PATROL_MOVE", "ALERT"}
)
_ACTION_OPTIONAL_KEYS = (
    "hiddenGroup", "randomSpawnGroupKey", "randomSpawnGroupPackKey", "weight", "blockFragment",
    "dontBlockWave", "isUnharmfulAndAlwaysCountAsKilled", "forceBlockWaveInBranch",
)


def extract_move_multiplier(level: dict | None) -> float:
    """``options.moveMultiplier`` (engine default ``0.5``: panel speed 1.0 = 0.5 tile/s = 60 f/tile)."""
    options = (level or {}).get("options") if isinstance(level, dict) else None
    value = options.get("moveMultiplier") if isinstance(options, dict) else None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return DEFAULT_MOVE_MULTIPLIER
    return float(value)


def _nonzero_vec(v: Any) -> Any:
    if isinstance(v, dict) and any(isinstance(x, (int, float)) and x for x in v.values()):
        return v
    return None


def compact_map_data(level: dict | None) -> dict | None:
    """Compact ``mapData``: tile palette + row-major index grid (+ predefined units).

    ``grid[row][col]`` indexes ``palette``; ``row`` 0 is the top row exactly as in ``mapData.map``
    (game coordinates use ``row = height - 1 - index``, consumers convert as needed).
    """
    md = (level or {}).get("mapData") if isinstance(level, dict) else None
    if not isinstance(md, dict) or not isinstance(md.get("map"), list):
        return None
    tiles = md.get("tiles") or []
    palette: list[dict] = []
    palette_index: dict[str, int] = {}
    tile_to_palette: list[int] = []
    for t in tiles:
        t = t or {}
        entry = {
            "tileKey": t.get("tileKey"),
            "heightType": t.get("heightType"),
            "buildableType": t.get("buildableType"),
            "passableMask": t.get("passableMask"),
        }
        if t.get("playerSideMask") not in (None, "ALL"):
            entry["playerSideMask"] = t.get("playerSideMask")
        if t.get("blackboard"):
            entry["blackboard"] = t.get("blackboard")
        if t.get("effects"):
            entry["effects"] = t.get("effects")
        key = canonical_json(entry)
        if key not in palette_index:
            palette_index[key] = len(palette)
            palette.append(entry)
        tile_to_palette.append(palette_index[key])
    grid: list[list[int]] = []
    for row in md.get("map") or []:
        out_row = []
        for idx in row or []:
            try:
                out_row.append(tile_to_palette[int(idx)])
            except (TypeError, ValueError, IndexError):
                out_row.append(-1)
        grid.append(out_row)
    result: dict[str, Any] = {
        "width": max((len(r) for r in grid), default=0),
        "height": len(grid),
        "palette": palette,
        "grid": grid,
    }
    for key in ("blockEdges", "tags", "effects"):
        if md.get(key):
            result[key] = md.get(key)
    predefines = []
    pre = level.get("predefines") if isinstance(level.get("predefines"), dict) else {}
    for group in ("characterInsts", "tokenInsts", "characterCards", "tokenCards"):
        for inst in pre.get(group) or []:
            if not isinstance(inst, dict):
                continue
            predefines.append(
                {
                    "group": group,
                    "key": ((inst.get("inst") or {}).get("characterKey")),
                    "position": inst.get("position"),
                    "direction": inst.get("direction"),
                    "hidden": bool(inst.get("hidden")),
                    "initialCnt": inst.get("initialCnt"),
                }
            )
    if predefines:
        result["predefines"] = predefines
    return result


def _compact_route(route: Any) -> dict | None:
    if not isinstance(route, dict):
        return None
    checkpoints = []
    for cp in route.get("checkpoints") or []:
        if not isinstance(cp, dict):
            continue
        item: dict[str, Any] = {"type": cp.get("type"), "time": cp.get("time", 0.0), "position": cp.get("position")}
        if _nonzero_vec(cp.get("reachOffset")):
            item["reachOffset"] = cp.get("reachOffset")
        if cp.get("randomizeReachOffset"):
            item["randomizeReachOffset"] = True
        if cp.get("reachDistance"):
            item["reachDistance"] = cp.get("reachDistance")
        checkpoints.append(item)
    out: dict[str, Any] = {
        "motionMode": route.get("motionMode"),
        "startPosition": route.get("startPosition"),
        "endPosition": route.get("endPosition"),
        "checkpoints": checkpoints,
        "allowDiagonalMove": bool(route.get("allowDiagonalMove")),
    }
    for key in ("spawnRandomRange", "spawnOffset"):
        if _nonzero_vec(route.get(key)):
            out[key] = route.get(key)
    for key in ("visitEveryTileCenter", "visitEveryNodeCenter", "visitEveryCheckPoint"):
        if route.get(key):
            out[key] = True
    special = sorted({c["type"] for c in checkpoints if c.get("type") in _ROUTE_SPECIAL_CHECKPOINTS})
    if special:
        out["specialCheckpoints"] = special
    return out


def compact_routes(level: dict | None) -> dict | None:
    """``{"routes": [...], "extra_routes": [...]}`` index-aligned with ``action.routeIndex``."""
    if not isinstance(level, dict) or not (level.get("routes") or level.get("extraRoutes")):
        return None
    return {
        "routes": [_compact_route(r) for r in level.get("routes") or []],
        "extra_routes": [_compact_route(r) for r in level.get("extraRoutes") or []],
    }


def _compact_action(act: dict) -> dict:
    out: dict[str, Any] = {
        "actionType": act.get("actionType"),
        "key": act.get("key"),
        "count": act.get("count", 0),
        "preDelay": act.get("preDelay", 0.0),
        "interval": act.get("interval", 0.0),
        "routeIndex": act.get("routeIndex", 0),
    }
    for key in _ACTION_OPTIONAL_KEYS:
        val = act.get(key)
        if val not in (None, False, 0, ""):
            out[key] = val
    if act.get("managedByScheduler") is False:
        out["managedByScheduler"] = False
    return out


def _compact_wave_list(waves: Any) -> list[dict]:
    out = []
    for wave in waves or []:
        if not isinstance(wave, dict):
            continue
        frags = []
        for frag in wave.get("fragments") or []:
            if not isinstance(frag, dict):
                continue
            frags.append(
                {
                    "preDelay": frag.get("preDelay", 0.0),
                    "actions": [_compact_action(a) for a in frag.get("actions") or [] if isinstance(a, dict)],
                }
            )
        item = {"preDelay": wave.get("preDelay", 0.0), "postDelay": wave.get("postDelay", 0.0), "fragments": frags}
        if wave.get("maxTimeWaitingForNextWave") not in (None, -1, -1.0):
            item["maxTimeWaitingForNextWave"] = wave.get("maxTimeWaitingForNextWave")
        out.append(item)
    return out


def compact_waves(level: dict | None) -> dict | None:
    """``{"waves": [...], "branches": {name: [phases...]}}`` compact spawn sequence."""
    if not isinstance(level, dict) or not level.get("waves"):
        return None
    branches: dict[str, Any] = {}
    for name, branch in (level.get("branches") or {}).items():
        if isinstance(branch, dict):
            branches[name] = _compact_wave_list(branch.get("phases"))
    return {"waves": _compact_wave_list(level.get("waves")), "branches": branches}


def extract_level_combat_data(level: dict | None) -> dict[str, Any]:
    """All stage columns derived from one level JSON (shared by ingestor, exporter and tests)."""
    return {
        "move_multiplier": extract_move_multiplier(level),
        "map_data": compact_map_data(level),
        "routes": compact_routes(level),
        "waves": compact_waves(level),
    }


def summarize_waves(level: dict, level_key: str | None = None) -> dict:
    waves = level.get("waves") or []
    counts: dict[str, int] = {}
    total = 0
    random_groups = False
    for wave in waves:
        for frag in (wave or {}).get("fragments") or []:
            for act in (frag or {}).get("actions") or []:
                if not isinstance(act, dict):
                    continue
                if act.get("actionType") not in ("SPAWN", 0):
                    continue
                key = act.get("key")
                if not key:
                    continue
                try:
                    cnt = int(act.get("count") or 0)
                except (TypeError, ValueError):
                    cnt = 0
                counts[key] = counts.get(key, 0) + cnt
                total += cnt
                if act.get("randomSpawnGroupKey") or act.get("hiddenGroup"):
                    random_groups = True
    refs = sorted({r.get("id") for r in level.get("enemyDbRefs") or [] if isinstance(r, dict) and r.get("id")})
    options = level.get("options") or {}
    opts = {k: options[k] for k in _OPTION_KEYS if isinstance(options, dict) and k in options}
    opts["moveMultiplier"] = extract_move_multiplier(level)
    return {
        "level_key": level_key,
        "wave_count": len(waves),
        "enemy_total": total,
        "enemy_counts": dict(sorted(counts.items())),
        "enemy_db_refs": refs,
        "has_random_or_hidden_groups": random_groups,
        "options": opts,
    }


def _level_key(path: Path, levels_dir: Path) -> str:
    rel = path.relative_to(levels_dir).as_posix()
    return rel[: -len(".json")].lower() if rel.lower().endswith(".json") else rel.lower()


def _stage_columns(conn: sqlite3.Connection) -> list[str]:
    return [r[1] for r in conn.execute("PRAGMA table_info(stages)").fetchall()]


def _load_enemy_base(conn: sqlite3.Connection) -> dict[str, list[dict]]:
    base: dict[str, list[dict]] = {}
    for row in conn.execute("SELECT enemy_id, levels_stats_json FROM enemies"):
        try:
            base[row[0]] = json.loads(row[1] or "[]")
        except json.JSONDecodeError:
            base[row[0]] = []
    return base


def _pick_level(levels: list[dict], level_index: int) -> dict:
    for lv in levels:
        if isinstance(lv, dict) and lv.get("level") == level_index:
            return lv
    for lv in levels:
        if isinstance(lv, dict) and lv.get("level") == 0:
            return lv
    return levels[0] if levels else {}


def ingest_level_files(conn: sqlite3.Connection, levels_dir: Path, snapshot_id: str) -> dict:
    """Scan ``levels/**/*.json``: update stage runes / waves summary and expand
    ``enemyDbRefs[].overwrittenData`` into ``stage_enemy_overrides`` (idempotent)."""
    levels_dir = Path(levels_dir)
    summary: dict[str, Any] = {
        "files_scanned": 0,
        "levels_parsed": 0,
        "stages_updated": 0,
        "overrides_upserted": 0,
        "overrides_unchanged": 0,
        "overrides_removed": 0,
        "unmatched_levels": [],
        "missing_enemies": [],
        "errors": [],
    }
    if not levels_dir.is_dir():
        summary["errors"].append(f"levels_dir not found: {levels_dir}")
        return summary
    ensure_snapshot(conn, snapshot_id)

    stage_map: dict[str, list[str]] = {}
    stage_ids: set[str] = set()
    for row in conn.execute("SELECT stage_id, level_id FROM stages"):
        stage_ids.add(row[0])
        if row[1]:
            stage_map.setdefault(str(row[1]).replace("\\", "/").lower(), []).append(row[0])
    enemy_base = _load_enemy_base(conn)
    missing: set[str] = set()

    for path in sorted(levels_dir.rglob("*.json")):
        rel_parts = [p.lower() for p in path.relative_to(levels_dir).parts]
        if "enemydata" in rel_parts:
            continue
        summary["files_scanned"] += 1
        try:
            text = path.read_text(encoding="utf-8-sig")
            level = json.loads(text)
        except (OSError, json.JSONDecodeError) as exc:
            summary["errors"].append(f"{path.name}: {exc}")
            continue
        if not isinstance(level, dict) or ("enemyDbRefs" not in level and "waves" not in level):
            continue
        summary["levels_parsed"] += 1
        key = _level_key(path, levels_dir)
        targets = list(stage_map.get(key, []))
        inner = level.get("levelId")
        if isinstance(inner, str) and inner:
            targets += stage_map.get(inner.replace("\\", "/").lower(), [])
        if not targets and path.stem in stage_ids:
            targets.append(path.stem)
        targets = sorted(set(targets))
        record_raw_document(
            conn,
            snapshot_id,
            "gamedata_level",
            key,
            sha256_text(text),
            canonical_json({"level_key": key, "sha256": sha256_text(text), "bytes": len(text.encode("utf-8"))}),
        )
        if not targets:
            summary["unmatched_levels"].append(key)
            continue

        runes = level.get("runes") or []
        waves_summary = summarize_waves(level, key)
        combat = extract_level_combat_data(level)
        stage_cols = set(_stage_columns(conn))

        refs: dict[tuple[str, int], dict | None] = {}
        for ref in level.get("enemyDbRefs") or []:
            if not isinstance(ref, dict) or not ref.get("id"):
                continue
            try:
                lvl = int(ref.get("level") or 0)
            except (TypeError, ValueError):
                lvl = 0
            refs[(ref["id"], lvl)] = ref.get("overwrittenData")

        for stage_id in targets:
            conn.execute(
                "UPDATE stages SET runes_json = ?, waves_summary_json = ? WHERE stage_id = ?",
                (canonical_json(runes), canonical_json(waves_summary), stage_id),
            )
            if {"move_multiplier", "map_data_json", "routes_json", "waves_json"} <= stage_cols:
                conn.execute(
                    "UPDATE stages SET move_multiplier = ?, map_data_json = ?, routes_json = ?, waves_json = ? "
                    "WHERE stage_id = ?",
                    (
                        combat["move_multiplier"],
                        canonical_json(combat["map_data"]) if combat["map_data"] is not None else None,
                        canonical_json(combat["routes"]) if combat["routes"] is not None else None,
                        canonical_json(combat["waves"]) if combat["waves"] is not None else None,
                        stage_id,
                    ),
                )
            summary["stages_updated"] += 1
            existing = {
                (r[0], r[1]): r[2]
                for r in conn.execute(
                    "SELECT enemy_id, level_index, effective_hash FROM stage_enemy_overrides WHERE stage_id = ?",
                    (stage_id,),
                )
            }
            kept: set[tuple[str, int]] = set()
            for (enemy_id, lvl), override in sorted(refs.items(), key=lambda kv: (kv[0][0], kv[0][1])):
                if enemy_id not in enemy_base:
                    missing.add(enemy_id)
                    continue
                base_level = _pick_level(enemy_base[enemy_id], lvl)
                effective = compute_effective_enemy_stats(base_level, override)
                attrs, immun, bb = split_override(override)
                eff_hash = sha256_json({"enemy_id": enemy_id, "level_index": lvl, "effective": effective})
                kept.add((enemy_id, lvl))
                if existing.get((enemy_id, lvl)) == eff_hash:
                    summary["overrides_unchanged"] += 1
                    continue
                conn.execute(
                    """
                    INSERT INTO stage_enemy_overrides (
                        stage_id, enemy_id, level_index, overwritten_attrs_json,
                        overwritten_immunities_json, overwritten_blackboard_json, effective_hash
                    ) VALUES (?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(stage_id, enemy_id, level_index) DO UPDATE SET
                        overwritten_attrs_json = excluded.overwritten_attrs_json,
                        overwritten_immunities_json = excluded.overwritten_immunities_json,
                        overwritten_blackboard_json = excluded.overwritten_blackboard_json,
                        effective_hash = excluded.effective_hash
                    """,
                    (
                        stage_id,
                        enemy_id,
                        lvl,
                        canonical_json(attrs) if attrs is not None else None,
                        canonical_json(immun) if immun is not None else None,
                        canonical_json(bb) if bb is not None else None,
                        eff_hash,
                    ),
                )
                summary["overrides_upserted"] += 1
            for stale in set(existing) - kept:
                conn.execute(
                    "DELETE FROM stage_enemy_overrides WHERE stage_id = ? AND enemy_id = ? AND level_index = ?",
                    (stage_id, stale[0], stale[1]),
                )
                summary["overrides_removed"] += 1

    summary["missing_enemies"] = sorted(missing)
    return summary
