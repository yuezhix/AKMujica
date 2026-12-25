"""Hidden-mechanic lifecycle & anti-staleness state machine (ADD v1.1 §5.3).

Two orthogonal columns describe a mechanic's state in ``entity_mechanics``:

* ``verification_status``: draft | ai_extracted | auto_parsed | verified | needs_recheck
* ``patch_status``:        active | suspected_fixed | patched_fixed | deprecated

Legal verification transitions (§5.3 diagram)::

    draft        -> verified        (human review)
    ai_extracted -> verified        (human review + raw excerpt)
    auto_parsed  -> verified        (cross-source agreement / human confirm)
    auto_parsed  -> needs_recheck   (linked L1 change / cross-source conflict)
    verified     -> needs_recheck   (linked L1 change / fix announcement / pinned erratum)
    needs_recheck-> verified        (recheck confirms mechanic still works)

Patch-status rules:

* ``active -> suspected_fixed`` is always allowed (fix keyword / conflict signal).
* ``suspected_fixed -> active`` only together with a confirmed ``verified`` state.
* ``-> patched_fixed`` / ``-> deprecated`` require the (resulting) verification status to be
  ``needs_recheck`` (the diagram only reaches those terminal states from ``needs_recheck``).
* ``patched_fixed`` and ``deprecated`` are terminal archives: no further changes.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from akmujica.hashing import utc_now_iso


VERIFICATION_STATUSES = frozenset({"draft", "ai_extracted", "auto_parsed", "verified", "needs_recheck"})
PATCH_STATUSES = frozenset({"active", "suspected_fixed", "patched_fixed", "deprecated"})
TERMINAL_PATCH_STATUSES = frozenset({"patched_fixed", "deprecated"})
LIVE_PATCH_STATUSES = ("active", "suspected_fixed")

VERIFICATION_TRANSITIONS: dict[str, frozenset[str]] = {
    "draft": frozenset({"verified"}),
    "ai_extracted": frozenset({"verified"}),
    "auto_parsed": frozenset({"verified", "needs_recheck"}),
    "verified": frozenset({"needs_recheck"}),
    "needs_recheck": frozenset({"verified"}),
}

# Statuses that may be pushed to needs_recheck automatically by upstream changes (§5.3).
RECHECKABLE_STATUSES = ("verified", "auto_parsed")

# Normalization of entity_diff_log entity_type spellings written by upstream pipelines.
_DIFF_ENTITY_TYPE_ALIASES = {
    "operators": "operator",
    "char": "operator",
    "character": "operator",
    "enemies": "enemy",
    "stages": "stage",
    "roguelike_relics": "relic",
    "relics": "relic",
    "summons": "summon",
    "token": "summon",
    "modes": "mode",
}
# Sub-entity diffs (skill / talent / module) resolve to their owning operator.
_SUB_ENTITY_TABLES = {
    "skill": ("operator_skills", "skill_id"),
    "operator_skill": ("operator_skills", "skill_id"),
    "operator_skills": ("operator_skills", "skill_id"),
    "module": ("operator_modules", "equip_id"),
    "operator_module": ("operator_modules", "equip_id"),
    "operator_modules": ("operator_modules", "equip_id"),
}


def check_transition(
    current_verification: str,
    current_patch: str,
    new_verification_status: str | None = None,
    new_patch_status: str | None = None,
) -> tuple[str, str]:
    """Validate a lifecycle transition and return the resulting (verification, patch) pair.

    Raises ValueError on any illegal transition.
    """
    if current_verification not in VERIFICATION_STATUSES:
        raise ValueError(f"unknown current verification_status {current_verification!r}")
    if current_patch not in PATCH_STATUSES:
        raise ValueError(f"unknown current patch_status {current_patch!r}")
    if new_verification_status is not None and new_verification_status not in VERIFICATION_STATUSES:
        raise ValueError(f"unknown verification_status {new_verification_status!r}")
    if new_patch_status is not None and new_patch_status not in PATCH_STATUSES:
        raise ValueError(f"unknown patch_status {new_patch_status!r}")

    v_changes = new_verification_status is not None and new_verification_status != current_verification
    p_changes = new_patch_status is not None and new_patch_status != current_patch

    if current_patch in TERMINAL_PATCH_STATUSES and (v_changes or p_changes):
        raise ValueError(
            f"mechanic is archived with terminal patch_status={current_patch!r}; no further transitions allowed"
        )

    eff_v = new_verification_status or current_verification
    eff_p = new_patch_status or current_patch

    if v_changes and new_verification_status not in VERIFICATION_TRANSITIONS[current_verification]:
        raise ValueError(
            f"illegal verification transition {current_verification!r} -> {new_verification_status!r}"
        )

    if p_changes:
        if new_patch_status == "suspected_fixed":
            if current_patch != "active":
                raise ValueError(f"illegal patch transition {current_patch!r} -> 'suspected_fixed'")
        elif new_patch_status == "active":
            if current_patch != "suspected_fixed" or eff_v != "verified":
                raise ValueError(
                    "patch_status may only return to 'active' from 'suspected_fixed' "
                    "together with a confirmed verification_status='verified'"
                )
        elif new_patch_status in TERMINAL_PATCH_STATUSES:
            if eff_v != "needs_recheck":
                raise ValueError(
                    f"patch_status {new_patch_status!r} is only reachable from verification_status='needs_recheck' "
                    f"(resulting status would be {eff_v!r})"
                )

    if eff_p == "suspected_fixed" and eff_v == "verified":
        raise ValueError(
            "a suspected_fixed mechanic cannot be 'verified'; confirm via needs_recheck -> verified + patch 'active'"
        )
    return eff_v, eff_p


def _get_mechanic(conn: sqlite3.Connection, mech_id: str) -> sqlite3.Row:
    row = conn.execute(
        "SELECT mech_id, verification_status, patch_status FROM entity_mechanics WHERE mech_id = ?",
        (mech_id,),
    ).fetchone()
    if row is None:
        raise KeyError(f"mechanic {mech_id!r} not found")
    return row


def transition_mechanic_status(
    conn: sqlite3.Connection,
    mech_id: str,
    new_verification_status: str | None = None,
    new_patch_status: str | None = None,
) -> dict[str, Any]:
    """Apply a legal lifecycle transition to one mechanic; raise ValueError if illegal."""
    if new_verification_status is None and new_patch_status is None:
        raise ValueError("at least one of new_verification_status / new_patch_status is required")
    row = _get_mechanic(conn, mech_id)
    eff_v, eff_p = check_transition(
        row["verification_status"], row["patch_status"], new_verification_status, new_patch_status
    )
    changed = eff_v != row["verification_status"] or eff_p != row["patch_status"]
    if changed:
        conn.execute(
            "UPDATE entity_mechanics SET verification_status = ?, patch_status = ?, updated_at = ? WHERE mech_id = ?",
            (eff_v, eff_p, utc_now_iso(), mech_id),
        )
    return {
        "mech_id": mech_id,
        "previous": {"verification_status": row["verification_status"], "patch_status": row["patch_status"]},
        "verification_status": eff_v,
        "patch_status": eff_p,
        "changed": changed,
    }


def flag_needs_recheck(conn: sqlite3.Connection, mech_id: str, suspected_fixed: bool = False) -> bool:
    """Best-effort legal flagging used by upstream signals (L1 diff, pinned erratum, conflicts).

    * verified / auto_parsed -> needs_recheck
    * if ``suspected_fixed``: active -> suspected_fixed (also for draft / ai_extracted / needs_recheck)
    Archived (terminal) mechanics are left untouched. Returns True when the row changed.
    """
    row = _get_mechanic(conn, mech_id)
    cur_v, cur_p = row["verification_status"], row["patch_status"]
    if cur_p in TERMINAL_PATCH_STATUSES:
        return False
    new_v = "needs_recheck" if cur_v in RECHECKABLE_STATUSES else None
    new_p = "suspected_fixed" if (suspected_fixed and cur_p == "active") else None
    if new_v is None and new_p is None:
        return False
    return transition_mechanic_status(conn, mech_id, new_v, new_p)["changed"]


def flag_suspected_fixed(conn: sqlite3.Connection, mech_id: str) -> bool:
    """Flag a mechanic after a fix/invalidation signal (e.g. pinned comment "已修复")."""
    return flag_needs_recheck(conn, mech_id, suspected_fixed=True)


def deprecate_mechanic(conn: sqlite3.Connection, mech_id: str, authority: str = "L5_manual") -> bool:
    """Archive a mechanic as ``deprecated``.

    Recheckable/needs_recheck mechanics go through the regular path (-> needs_recheck -> deprecated).
    Unreviewed draft / ai_extracted rows may only be archived directly by an L5 human ruling,
    which itself constitutes the review (ADD v1.1 §3.1: L5 is the final cross-source arbiter).
    """
    row = _get_mechanic(conn, mech_id)
    cur_v, cur_p = row["verification_status"], row["patch_status"]
    if cur_p == "deprecated":
        return False
    if cur_p in TERMINAL_PATCH_STATUSES:
        raise ValueError(f"mechanic {mech_id!r} already archived as {cur_p!r}")
    if cur_v in ("verified", "auto_parsed"):
        return transition_mechanic_status(conn, mech_id, "needs_recheck", "deprecated")["changed"]
    if cur_v == "needs_recheck":
        return transition_mechanic_status(conn, mech_id, None, "deprecated")["changed"]
    if authority != "L5_manual":
        raise ValueError(f"only an L5_manual ruling may deprecate an unreviewed {cur_v!r} mechanic")
    conn.execute(
        "UPDATE entity_mechanics SET patch_status = 'deprecated', updated_at = ? WHERE mech_id = ?",
        (utc_now_iso(), mech_id),
    )
    return True


def _resolve_diff_targets(conn: sqlite3.Connection, entity_type: str, entity_id: str) -> list[tuple[str, str, str | None]]:
    """Map an entity_diff_log row to (entity_type, entity_id, sub_id-or-None) mechanic selectors."""
    et = (entity_type or "").strip().lower()
    if et in _SUB_ENTITY_TABLES:
        table, key = _SUB_ENTITY_TABLES[et]
        owner = conn.execute(f"SELECT char_id FROM {table} WHERE {key} = ?", (entity_id,)).fetchone()
        targets: list[tuple[str, str, str | None]] = [("operator", entity_id, None)]
        if owner is not None:
            targets.append(("operator", owner["char_id"], entity_id))
        return targets
    et = _DIFF_ENTITY_TYPE_ALIASES.get(et, et)
    return [(et, entity_id, None)]


def propagate_upstream_changes(conn: sqlite3.Connection, snapshot_id: str) -> int:
    """Move live verified/auto_parsed mechanics to needs_recheck for entities modified/removed in a snapshot.

    Returns the number of mechanics transitioned.
    """
    diffs = conn.execute(
        """
        SELECT DISTINCT entity_type, entity_id FROM entity_diff_log
        WHERE snapshot_id = ? AND change_type IN ('modified', 'removed')
        """,
        (snapshot_id,),
    ).fetchall()
    placeholders = ",".join("?" for _ in RECHECKABLE_STATUSES)
    live = ",".join("?" for _ in LIVE_PATCH_STATUSES)
    mech_ids: list[str] = []
    seen: set[str] = set()
    for diff in diffs:
        for etype, eid, sub_id in _resolve_diff_targets(conn, diff["entity_type"], diff["entity_id"]):
            sql = (
                f"SELECT mech_id FROM entity_mechanics WHERE entity_type = ? AND entity_id = ? "
                f"AND verification_status IN ({placeholders}) AND patch_status IN ({live})"
            )
            params: list[Any] = [etype, eid, *RECHECKABLE_STATUSES, *LIVE_PATCH_STATUSES]
            if sub_id is not None:
                sql += " AND sub_id = ?"
                params.append(sub_id)
            for row in conn.execute(sql, params).fetchall():
                if row["mech_id"] not in seen:
                    seen.add(row["mech_id"])
                    mech_ids.append(row["mech_id"])
    count = 0
    for mech_id in mech_ids:
        if transition_mechanic_status(conn, mech_id, "needs_recheck")["changed"]:
            count += 1
    return count
