"""Dimensional authority reconciler (ADD v1.1 §3.1 iron rule: per-dimension adjudication, never blind overwrite).

Authority per dimension:

* ``base_stat``   (panel numbers, weight, taunt level ...): L1 > L5 > L2 > L3 > L4
* ``frame``       (attack frames, projectile speed, splash radius): L2 > L5 > L3 > L4 > L1
* ``immunity``    (status immunity flags): L1 > L5 > L3 > L4 > L2
* ``interaction`` (multiplier nature, edge interactions, hidden rules): L5 > L3 > L4 > L1 > L2

The reconciler only READS layer records and writes structured rows into ``conflict_queue``; it never
mutates another layer's mechanic. L5 rulings on the ``interaction`` dimension count as an existing
human adjudication, so they do not re-open conflicts.
"""

from __future__ import annotations

import json
import math
import sqlite3
from typing import Any, Iterable

from akmujica.hashing import canonical_json, sha256_json, utc_now_iso


DIMENSION_AUTHORITY: dict[str, tuple[str, ...]] = {
    "base_stat": ("L1_blackboard", "L5_manual", "L2_prefab", "L3_prts", "L3_terra", "L4_video"),
    "frame": ("L2_prefab", "L5_manual", "L3_prts", "L3_terra", "L4_video", "L1_blackboard"),
    "immunity": ("L1_blackboard", "L5_manual", "L3_prts", "L3_terra", "L4_video", "L2_prefab"),
    "interaction": ("L5_manual", "L3_prts", "L3_terra", "L4_video", "L1_blackboard", "L2_prefab"),
}

FRAME_KEYS = frozenset(
    {
        "base_attack_time", "attack_frame", "backswing_frames", "total_frames", "projectile_speed",
        "splash_radius", "frames", "attack_interval_frames", "windup_frames",
    }
)
BASE_STAT_KEYS = frozenset(
    {
        "atk", "def", "max_hp", "hp", "magic_resistance", "res", "cost", "block_cnt", "respawn_time",
        "attack_speed", "move_speed", "mass_level", "weight", "taunt_level", "hp_recovery_per_sec",
        "sp_cost", "init_sp", "duration",
    }
)
FRAME_DATA_FIELDS = ("base_attack_time", "attack_frame", "backswing_frames", "total_frames", "projectile_speed", "splash_radius")

# Normalized status -> accepted spellings (L1 attribute keys and snake_case params).
IMMUNITY_ALIASES: dict[str, tuple[str, ...]] = {
    "stun": ("stunImmune", "stun_immune", "immune_stun"),
    "silence": ("silenceImmune", "silence_immune", "immune_silence"),
    "sleep": ("sleepImmune", "sleep_immune", "immune_sleep"),
    "frozen": ("frozenImmune", "frozen_immune", "immune_frozen", "freezeImmune", "freeze_immune"),
    "levitate": ("levitateImmune", "levitate_immune", "immune_levitate"),
    "disarmed_combat": ("disarmedCombatImmune", "disarmed_combat_immune"),
    "fear": ("fearedImmune", "fear_immune", "feared_immune"),
    "tremor": ("palsyImmune", "tremor_immune"),
    "attract": ("attractImmune", "attract_immune"),
}
_IMMUNITY_KEY_TO_STATUS = {spelling.lower(): status for status, spellings in IMMUNITY_ALIASES.items() for spelling in spellings}

_REL_TOL = 1e-6
_ABS_TOL = 1e-9


# ----------------------------------------------------------------------------------------------
# Conflict queue helper (shared with overrides.py)
# ----------------------------------------------------------------------------------------------

def insert_conflict(
    conn: sqlite3.Connection,
    entity_type: str,
    entity_id: str,
    sub_id: str | None,
    conflict_type: str,
    left_source: str,
    right_source: str,
    detail: dict[str, Any],
    fingerprint_parts: Iterable[Any] | None = None,
) -> int | None:
    """Insert a structured conflict unless an identical OPEN conflict (same fingerprint) already exists.

    Returns the new conflict_id, or None when deduplicated.
    """
    parts = list(fingerprint_parts) if fingerprint_parts is not None else [detail]
    fingerprint = sha256_json([entity_type, entity_id, sub_id, conflict_type, left_source, right_source, parts])[:32]
    existing = conn.execute(
        """
        SELECT conflict_id FROM conflict_queue
        WHERE resolution_status = 'open' AND conflict_type = ? AND entity_type = ? AND entity_id = ?
          AND json_extract(diff_detail_json, '$.fingerprint') = ?
        """,
        (conflict_type, entity_type, entity_id, fingerprint),
    ).fetchone()
    if existing is not None:
        return None
    payload = {**detail, "fingerprint": fingerprint}
    cur = conn.execute(
        """
        INSERT INTO conflict_queue (
            entity_type, entity_id, sub_id, conflict_type, left_source, right_source,
            diff_detail_json, resolution_status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
        """,
        (entity_type, entity_id, sub_id, conflict_type, left_source, right_source, canonical_json(payload), utc_now_iso()),
    )
    return int(cur.lastrowid)


# ----------------------------------------------------------------------------------------------
# Value helpers
# ----------------------------------------------------------------------------------------------

def classify_dimension(key: str) -> str:
    k = key.lower()
    if k in FRAME_KEYS:
        return "frame"
    if k in BASE_STAT_KEYS:
        return "base_stat"
    if k in _IMMUNITY_KEY_TO_STATUS or k == "immunities":
        return "immunity"
    return "interaction"


def _authority_rank(dimension: str, layer: str) -> int:
    order = DIMENSION_AUTHORITY[dimension]
    return order.index(layer) if layer in order else len(order)


def values_conflict(left: Any, right: Any) -> bool:
    """True when two parameter values disagree (numeric tolerance; bools compared strictly)."""
    if isinstance(left, bool) or isinstance(right, bool):
        return bool(left) != bool(right) if isinstance(left, bool) and isinstance(right, bool) else left != right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return not math.isclose(float(left), float(right), rel_tol=_REL_TOL, abs_tol=_ABS_TOL)
    if isinstance(left, (dict, list)) or isinstance(right, (dict, list)):
        return canonical_json(left) != canonical_json(right)
    return left != right


def _unwrap_flag(value: Any) -> bool | None:
    if isinstance(value, dict):
        if "m_defined" in value and not value.get("m_defined"):
            return None
        value = value.get("m_value", value.get("value"))
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str) and value.lower() in ("true", "false", "1", "0"):
        return value.lower() in ("true", "1")
    return None


def parse_immunities(data: Any) -> dict[str, bool]:
    """Normalize immunity declarations (L1 attributes dict, snake_case params, or list) -> {status: bool}."""
    result: dict[str, bool] = {}
    if data is None:
        return result
    if isinstance(data, str):
        try:
            data = json.loads(data)
        except (TypeError, ValueError):
            return result
    if isinstance(data, list):
        for item in data:
            status = _IMMUNITY_KEY_TO_STATUS.get(str(item).lower(), str(item).lower())
            if status in IMMUNITY_ALIASES:
                result[status] = True
        return result
    if not isinstance(data, dict):
        return result
    for key, value in data.items():
        k = str(key).lower()
        if k == "immunities":
            result.update(parse_immunities(value))
            continue
        status = _IMMUNITY_KEY_TO_STATUS.get(k)
        if status is None and k in IMMUNITY_ALIASES:
            status = k
        if status is None:
            continue
        flag = _unwrap_flag(value)
        if flag is not None:
            result[status] = flag
    return result


def _load_params(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _changed_entities(conn: sqlite3.Connection, snapshot_id: str) -> dict[tuple[str, str], dict[str, Any]]:
    changed: dict[tuple[str, str], dict[str, Any]] = {}
    for row in conn.execute(
        """
        SELECT entity_type, entity_id, change_type, field_diffs_json, is_undocumented_change
        FROM entity_diff_log WHERE snapshot_id = ? AND change_type IN ('modified', 'removed')
        """,
        (snapshot_id,),
    ):
        etype = {"operators": "operator", "enemies": "enemy", "stages": "stage"}.get(row["entity_type"], row["entity_type"])
        info = changed.setdefault((etype, row["entity_id"]), {"undocumented": False, "field_diffs": [], "change_types": set()})
        info["undocumented"] = info["undocumented"] or bool(row["is_undocumented_change"])
        info["change_types"].add(row["change_type"])
        try:
            info["field_diffs"].append(json.loads(row["field_diffs_json"]))
        except (TypeError, ValueError):
            info["field_diffs"].append(row["field_diffs_json"])
    return changed


def _conflict_type(left: dict[str, Any], right: dict[str, Any], changed: dict[tuple[str, str], dict[str, Any]]) -> str:
    key = (left["entity_type"], left["entity_id"])
    info = changed.get(key)
    if info is not None and (left["mechanic_kind"] == "exploit_bug" or right["mechanic_kind"] == "exploit_bug"):
        return "bug_maybe_fixed"
    if info is not None and info["undocumented"]:
        return "undocumented_buff_nerf"
    return "value_mismatch"


# ----------------------------------------------------------------------------------------------
# Reconciler
# ----------------------------------------------------------------------------------------------

def reconcile_sources(conn: sqlite3.Connection, snapshot_id: str) -> dict[str, Any]:
    """Compare L1..L5 dimensions and queue structured conflicts. Never overwrites any layer's data."""
    changed = _changed_entities(conn, snapshot_id)
    by_type: dict[str, int] = {"value_mismatch": 0, "undocumented_buff_nerf": 0, "bug_maybe_fixed": 0}
    resolved: list[dict[str, Any]] = []
    conflicted_mechs: set[str] = set()
    inserted = 0

    def _queue(etype: str, eid: str, sub: str | None, ctype: str, left: str, right: str, detail: dict[str, Any], fp: list[Any]) -> None:
        nonlocal inserted
        cid = insert_conflict(conn, etype, eid, sub, ctype, left, right, {**detail, "snapshot_id": snapshot_id}, fp)
        if cid is not None:
            inserted += 1
            by_type[ctype] = by_type.get(ctype, 0) + 1

    mechanics = [
        dict(row)
        for row in conn.execute(
            """
            SELECT mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind,
                   structured_params_json, source_layer, verification_status, patch_status
            FROM entity_mechanics
            WHERE patch_status IN ('active', 'suspected_fixed') AND verification_status != 'draft'
            ORDER BY mech_id
            """
        )
    ]
    for mech in mechanics:
        mech["params"] = _load_params(mech.pop("structured_params_json"))

    # 1) Cross-layer parameter comparison per (entity, sub_id, mechanic_code), per key & dimension.
    groups: dict[tuple[str, str, str, str], list[dict[str, Any]]] = {}
    for mech in mechanics:
        if mech["mechanic_code"]:
            groups.setdefault((mech["entity_type"], mech["entity_id"], mech["sub_id"], mech["mechanic_code"]), []).append(mech)
    groups_compared = 0
    for (etype, eid, sub, code), members in sorted(groups.items()):
        if len({m["source_layer"] for m in members}) < 2:
            continue
        groups_compared += 1
        keys = sorted({k for m in members for k in m["params"]})
        for key in keys:
            holders = [m for m in members if key in m["params"]]
            if len({m["source_layer"] for m in holders}) < 2:
                continue
            dimension = classify_dimension(key)
            holders.sort(key=lambda m: (_authority_rank(dimension, m["source_layer"]), m["mech_id"]))
            winner = holders[0]
            resolved.append(
                dict(entity_type=etype, entity_id=eid, sub_id=sub, mechanic_code=code, key=key, dimension=dimension,
                     winner_layer=winner["source_layer"], winner_mech_id=winner["mech_id"], value=winner["params"][key])
            )
            for other in holders[1:]:
                if other["source_layer"] == winner["source_layer"]:
                    continue
                if not values_conflict(winner["params"][key], other["params"][key]):
                    continue
                if dimension == "interaction" and "L5_manual" in (winner["source_layer"], other["source_layer"]):
                    continue  # already adjudicated by a human L5 ruling
                ctype = _conflict_type(winner, other, changed)
                detail = dict(
                    dimension=dimension, key=key, mechanic_code=code,
                    left_value=winner["params"][key], right_value=other["params"][key],
                    left_mech_id=winner["mech_id"], right_mech_id=other["mech_id"],
                    authority_winner=winner["source_layer"],
                )
                _queue(etype, eid, sub, ctype, winner["source_layer"], other["source_layer"], detail,
                       [code, key, winner["mech_id"], other["mech_id"], winner["params"][key], other["params"][key]])
                conflicted_mechs.update({winner["mech_id"], other["mech_id"]})

    # 2) Immunity flags: mechanics claims vs L1 enemy attributes.
    enemy_immunities: dict[str, dict[str, bool]] = {}
    for row in conn.execute("SELECT enemy_id, immunities_json FROM enemies"):
        enemy_immunities[row["enemy_id"]] = parse_immunities(row["immunities_json"])
    for mech in mechanics:
        if mech["entity_type"] != "enemy" or mech["source_layer"] == "L1_blackboard":
            continue
        baseline = enemy_immunities.get(mech["entity_id"])
        if baseline is None:
            continue
        claims = parse_immunities(mech["params"])
        for status, claimed in sorted(claims.items()):
            if status not in baseline or baseline[status] == claimed:
                continue
            l1_view = dict(entity_type=mech["entity_type"], entity_id=mech["entity_id"], mechanic_kind="formal_mechanic")
            ctype = _conflict_type(l1_view, mech, changed)
            detail = dict(dimension="immunity", key=status, left_value=baseline[status], right_value=claimed,
                          right_mech_id=mech["mech_id"], authority_winner="L1_blackboard")
            _queue(mech["entity_type"], mech["entity_id"], mech["sub_id"], ctype, "L1_blackboard", mech["source_layer"],
                   detail, ["immunity", status, mech["mech_id"], baseline[status], claimed])
            conflicted_mechs.add(mech["mech_id"])

    # 3) Frame data: L2 is authoritative, other layers compared field by field.
    frame_groups: dict[tuple[str, str, str], list[dict[str, Any]]] = {}
    for row in conn.execute("SELECT * FROM frame_data ORDER BY frame_id"):
        frame_groups.setdefault((row["entity_type"], row["entity_id"], row["action_name"]), []).append(dict(row))
    for (etype, eid, action), rows in sorted(frame_groups.items()):
        if len(rows) < 2:
            continue
        rows.sort(key=lambda r: _authority_rank("frame", r["source_layer"]))
        winner = rows[0]
        for other in rows[1:]:
            for field in FRAME_DATA_FIELDS:
                lv, rv = winner.get(field), other.get(field)
                if lv is None or rv is None or not values_conflict(lv, rv):
                    continue
                detail = dict(dimension="frame", key=field, action_name=action, left_value=lv, right_value=rv,
                              left_frame_id=winner["frame_id"], right_frame_id=other["frame_id"],
                              authority_winner=winner["source_layer"])
                _queue(etype, eid, action, "value_mismatch", winner["source_layer"], other["source_layer"], detail,
                       ["frame", action, field, winner["frame_id"], other["frame_id"], lv, rv])

    # 4) Snapshot-level signals: undocumented L1 changes & exploit bugs on changed entities.
    for (etype, eid), info in sorted(changed.items()):
        linked = [m for m in mechanics if m["entity_type"] == etype and m["entity_id"] == eid]
        if not linked:
            continue
        for mech in linked:
            if mech["mechanic_kind"] == "exploit_bug" and mech["mech_id"] not in conflicted_mechs:
                detail = dict(reason="linked entity changed upstream; exploit may have been fixed",
                              right_mech_id=mech["mech_id"], field_diffs=info["field_diffs"],
                              change_types=sorted(info["change_types"]))
                _queue(etype, eid, mech["sub_id"], "bug_maybe_fixed", "L1_blackboard", mech["source_layer"], detail,
                       ["bug_maybe_fixed", mech["mech_id"], info["field_diffs"]])
        if info["undocumented"]:
            interpreted = [m for m in linked if m["source_layer"] in ("L3_prts", "L3_terra", "L4_video", "L5_manual")]
            if interpreted:
                layers = sorted({m["source_layer"] for m in interpreted})
                detail = dict(reason="undocumented L1 change affects documented mechanics",
                              linked_mech_ids=sorted(m["mech_id"] for m in interpreted), field_diffs=info["field_diffs"])
                _queue(etype, eid, None, "undocumented_buff_nerf", "L1_blackboard", "+".join(layers), detail,
                       ["undocumented", detail["linked_mech_ids"], info["field_diffs"]])

    return {
        "snapshot_id": snapshot_id,
        "conflicts_inserted": inserted,
        "by_type": by_type,
        "groups_compared": groups_compared,
        "resolved_dimensions": resolved,
    }


def effective_param(conn: sqlite3.Connection, entity_type: str, entity_id: str, mechanic_code: str, key: str, sub_id: str = "general") -> dict[str, Any] | None:
    """Return the authority-winning value of one parameter across layers (read-only)."""
    dimension = classify_dimension(key)
    best: tuple[int, str, Any, str] | None = None
    for row in conn.execute(
        """
        SELECT mech_id, source_layer, structured_params_json FROM entity_mechanics
        WHERE entity_type = ? AND entity_id = ? AND sub_id = ? AND mechanic_code = ?
          AND patch_status IN ('active', 'suspected_fixed') AND verification_status != 'draft'
        """,
        (entity_type, entity_id, sub_id, mechanic_code),
    ):
        params = _load_params(row["structured_params_json"])
        if key not in params:
            continue
        rank = _authority_rank(dimension, row["source_layer"])
        cand = (rank, row["mech_id"], params[key], row["source_layer"])
        if best is None or cand[:2] < best[:2]:
            best = cand
    if best is None:
        return None
    return {"value": best[2], "source_layer": best[3], "mech_id": best[1], "dimension": dimension}
