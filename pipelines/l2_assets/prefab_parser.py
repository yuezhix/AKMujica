"""L2 Track B: Spine animation events + Unity prefab combat parameters -> frame_data / entity_mechanics.

Input contract (output of Ark-Unpacker / UnityPy typetree dumps, already converted to JSON)::

    asset_dir/
      operator/char_xxx/          # nested layout: <entity_type>/<entity_id>/
        char_xxx.skel.json        # Spine JSON export (top-level "animations")
        char_xxx.prefab.json      # UnityPy typetree dump of the battle prefab (any JSON without "animations")
        meta.json                 # optional: {"base_attack_time", "verified_version", "prefab_key"}
      enemy_1007_slime/           # flat layout: entity type inferred from id prefix (char_/enemy_/token_/trap_)

Only entities in ``target_entity_ids`` (the Track A change set: new entities / prefabKey / skillId changes) are
processed when the filter is given, which avoids full re-unpacking of the client assets.
"""

from __future__ import annotations

import json
import re
import sqlite3
from decimal import Decimal
from pathlib import Path
from typing import Any, Iterable

from akmujica.db import record_raw_document
from akmujica.hashing import canonical_json, make_frame_id, make_mech_id, sha256_text
from akmujica.models import EntityMechanicRecord, FrameDataRecord
from pipelines.l2_assets.frames import (
    LOGIC_FPS,
    banker_round,
    upsert_entity_mechanic,
    upsert_frame_data,
)

L2_SOURCE_LAYER = "L2_prefab"
L2_RAW_SOURCE_TYPE = "l2_asset"
DEFAULT_TRIGGER_EVENTS: tuple[str, ...] = ("OnAttack", "OnTrigger", "Trigger", "OnHit")
_ENTITY_TYPE_DIRS = {"operator": "operator", "enemy": "enemy", "summon": "summon"}
_ACTION_NAME_RE = re.compile(r"attack|skill", re.IGNORECASE)


# ---------------------------------------------------------------------------
# Spine
# ---------------------------------------------------------------------------


def _time_to_frame(seconds: Any, fps: int) -> int:
    return banker_round(Decimal(repr(float(seconds))) * fps)


def _max_keyframe_time(obj: Any) -> float:
    """Max ``time`` across every timeline of a Spine animation (bones/slots/deform/events/drawOrder/ik/...)."""
    best = 0.0
    stack = [obj]
    while stack:
        cur = stack.pop()
        if isinstance(cur, dict):
            t = cur.get("time")
            if isinstance(t, (int, float)) and not isinstance(t, bool):
                best = max(best, float(t))
            stack.extend(v for v in cur.values() if isinstance(v, (dict, list)))
        elif isinstance(cur, list):
            stack.extend(v for v in cur if isinstance(v, (dict, list)))
    return best


def _is_trigger(name: str, trigger_names: Iterable[str]) -> bool:
    low = name.strip().lower()
    return any(low == t.lower() for t in trigger_names)


def extract_spine_events(
    skel_json: dict, fps: int = LOGIC_FPS, trigger_events: Iterable[str] = DEFAULT_TRIGGER_EVENTS
) -> dict:
    """Parse a Spine JSON export into per-animation logic-frame timings.

    Returns::

        {
          "fps": 30,
          "animations": {name: {"total_frames", "attack_frame", "trigger_frames", "backswing_frames",
                                 "duration_sec", "events": [{"name", "time", "frame"}]}},
          "primary_action": "Attack" | None,
          "attack_frame", "backswing_frames", "total_frames", "trigger_frames"   # of the primary action
        }

    ``attack_frame`` = first OnAttack/trigger frame (前摇), ``backswing_frames`` = total - last trigger (后摇).
    """
    triggers = tuple(trigger_events)
    animations_raw = skel_json.get("animations") if isinstance(skel_json, dict) else None
    animations: dict[str, dict[str, Any]] = {}
    if isinstance(animations_raw, dict):
        for name in sorted(animations_raw):
            anim = animations_raw[name]
            if not isinstance(anim, dict):
                continue
            duration = _max_keyframe_time(anim)
            total_frames = _time_to_frame(duration, fps)
            events: list[dict[str, Any]] = []
            for ev in anim.get("events") or []:
                if not isinstance(ev, dict):
                    continue
                ev_name = str(ev.get("name", ""))
                ev_time = float(ev.get("time", 0.0) or 0.0)
                events.append({"name": ev_name, "time": ev_time, "frame": _time_to_frame(ev_time, fps)})
            events.sort(key=lambda e: (e["time"], e["name"]))
            trigger_frames = [e["frame"] for e in events if _is_trigger(e["name"], triggers)]
            attack_frame = trigger_frames[0] if trigger_frames else None
            backswing = max(0, total_frames - trigger_frames[-1]) if trigger_frames else None
            animations[name] = {
                "duration_sec": duration,
                "total_frames": total_frames,
                "attack_frame": attack_frame,
                "trigger_frames": trigger_frames,
                "backswing_frames": backswing,
                "events": events,
            }

    primary = _pick_primary_action(animations)
    chosen = animations.get(primary) if primary else None
    return {
        "fps": fps,
        "animations": animations,
        "primary_action": primary,
        "attack_frame": chosen["attack_frame"] if chosen else None,
        "backswing_frames": chosen["backswing_frames"] if chosen else None,
        "total_frames": chosen["total_frames"] if chosen else None,
        "trigger_frames": list(chosen["trigger_frames"]) if chosen else [],
    }


def _pick_primary_action(animations: dict[str, dict[str, Any]]) -> str | None:
    with_triggers = [n for n, a in animations.items() if a["trigger_frames"]]
    for name in with_triggers:
        if name.lower() == "attack":
            return name
    attack_like = sorted(n for n in with_triggers if "attack" in n.lower())
    if attack_like:
        return attack_like[0]
    return sorted(with_triggers)[0] if with_triggers else None


# ---------------------------------------------------------------------------
# Prefab
# ---------------------------------------------------------------------------


def _norm_key(key: Any) -> str:
    k = str(key)
    if k.startswith("m_"):
        k = k[2:]
    return k.replace("_", "").replace("-", "").lower()


_PROJECTILE_KEYS = {
    "projectilespeed", "bulletspeed", "flyspeed", "bulletflyspeed", "projectileinitspeed",
    "bulletinitspeed", "projectilevelocity", "bulletvelocity", "missilespeed",
}
_PROJECTILE_CONTEXT = ("bullet", "projectile", "missile")
_PROJECTILE_CONTEXT_KEYS = {"speed", "initspeed", "initialspeed", "velocity", "flyspeed"}
_SPLASH_KEYS = {
    "splashradius", "aoeradius", "explosionradius", "blastradius", "splashrange", "damageradius",
    "spreadradius", "abilityradius",
}
_SPLASH_CONTEXT = ("splash", "explosion", "explode", "aoe", "blast")
_SPLASH_CONTEXT_KEYS = {"radius", "range"}
_TARGETING_KEYS = {
    "targetingpriority", "targetpriority", "targetselecttype", "targetselectmode", "targetingmode",
    "targetsortmode", "targetsorttype", "targetselector", "targetselectpriority",
}
_BUFF_LIST_KEYS = {"buffs", "buffnodes", "bufflist", "attachedbuffs", "buffdatas", "buffdata", "buffconfigs"}
_BUFF_ID_KEYS = ("buffkey", "buffid", "buffname")
_BUFF_NAME_FALLBACK = ("key", "name", "id")
_CALC_KEYS = {
    "formulaitem", "formulaitemtype", "calctype", "modifiertype", "multipliertype", "formulatype",
    "attributemodifiertype", "calcmode",
}
_SILENCEABLE_KEYS = {"silenceable", "issilenceable", "canbesilenced", "cansilence", "affectedbysilence"}
_UNSILENCEABLE_KEYS = {"unsilenceable", "ignoresilence", "immunetosilence", "notaffectedbysilence", "cannotbesilenced"}
_PERSISTENT_KEYS = {
    "persistent", "ispersistent", "keepafterretreat", "keepondeath", "keepafterownerdeath",
    "outofowner", "notremoveonownerdeath", "detachfromowner",
}
_NON_PERSISTENT_KEYS = {"removeonownerdead", "removeonownerdeath", "removewithowner", "removeonretreat"}
_VALUE_KEYS = ("value", "magnitude", "scale", "multiplier")
_SKILL_CONTEXT_KEYS = ("skillindex", "skillid", "skillkey")


def _as_number(value: Any) -> float | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return None
    return None


def _as_bool(value: Any) -> bool | None:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str) and value.strip().lower() in {"true", "false", "1", "0"}:
        return value.strip().lower() in {"true", "1"}
    return None


def classify_formula_item(raw: Any) -> str:
    """Map Unity AttributeModifier formula enums to multiplier zones (direct_mul / final_mul / ...)."""
    if raw is None:
        return "unknown"
    up = str(raw).strip().upper().replace("-", "_").replace(" ", "_")
    if "FINAL" in up and ("SCALE" in up or "MUL" in up):
        return "final_mul"
    if "FINAL" in up and "ADD" in up:
        return "final_add"
    if "MUL" in up or "SCALE" in up or "DIRECT" in up:
        return "direct_mul"
    if "ADD" in up:
        return "additive"
    return "unknown"


def _is_buff_node(node: dict, parent_key: str) -> bool:
    keys = {_norm_key(k) for k in node}
    if keys.intersection(_BUFF_ID_KEYS):
        return True
    return parent_key in _BUFF_LIST_KEYS


def _parse_buff_node(node: dict) -> dict[str, Any]:
    normalized = {_norm_key(k): v for k, v in node.items()}
    buff_key = None
    for k in _BUFF_ID_KEYS + _BUFF_NAME_FALLBACK:
        if normalized.get(k) not in (None, ""):
            buff_key = str(normalized[k])
            break

    calc_raws: list[Any] = []
    silenceable: bool | None = None
    persistent: bool | None = None
    skill_ref: Any = None

    stack: list[Any] = [node]
    first = True
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, dict):
            if not first and _is_buff_node(cur, ""):
                # nested buff nodes are parsed on their own
                continue
            first = False
            for k, v in cur.items():
                nk = _norm_key(k)
                if nk in _CALC_KEYS and not isinstance(v, (dict, list)):
                    calc_raws.append(v)
                elif nk in _SILENCEABLE_KEYS and silenceable is None:
                    silenceable = _as_bool(v)
                elif nk in _UNSILENCEABLE_KEYS and silenceable is None:
                    b = _as_bool(v)
                    silenceable = None if b is None else not b
                elif nk in _PERSISTENT_KEYS and persistent is None:
                    persistent = _as_bool(v)
                elif nk in _NON_PERSISTENT_KEYS and persistent is None:
                    b = _as_bool(v)
                    persistent = None if b is None else not b
                elif nk in _SKILL_CONTEXT_KEYS and skill_ref is None and not isinstance(v, (dict, list)):
                    skill_ref = v
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            stack.extend(cur)

    calc_types = sorted({classify_formula_item(r) for r in calc_raws} - {"unknown"})
    value = None
    for k in _VALUE_KEYS:
        value = _as_number(normalized.get(k))
        if value is not None:
            break
    return {
        "buff_key": buff_key,
        "calc_types": calc_types,
        "formula_items_raw": [str(r) for r in calc_raws],
        "direct_mul": "direct_mul" in calc_types,
        "final_mul": "final_mul" in calc_types,
        "silenceable": silenceable,
        "persistent": persistent,
        "value": value,
        "skill_ref": None if skill_ref is None else str(skill_ref),
    }


def extract_prefab_combat_params(prefab_json: dict) -> dict:
    """Tolerant DFS over a UnityPy prefab dump for projectile speed, splash radius, targeting and buff nodes.

    Field names are matched case-insensitively, ignoring ``m_`` / ``_`` prefixes. Context keys are honoured,
    e.g. ``{"bullet": {"speed": 12}}`` -> projectile_speed=12, ``{"explosion": {"radius": 1.2}}`` -> splash.
    """
    result: dict[str, Any] = {
        "projectile_speed": None,
        "splash_radius": None,
        "targeting_priority": None,
        "buff_nodes": [],
    }
    seen_nodes: set[int] = set()

    def visit(obj: Any, parent_key: str, context: tuple[str, ...]) -> None:
        if isinstance(obj, dict):
            if parent_key and id(obj) not in seen_nodes and _is_buff_node(obj, parent_key):
                seen_nodes.add(id(obj))
                result["buff_nodes"].append(_parse_buff_node(obj))
            for key in obj:
                value = obj[key]
                nk = _norm_key(key)
                in_proj = any(c in part for part in context for c in _PROJECTILE_CONTEXT)
                in_splash = any(c in part for part in context for c in _SPLASH_CONTEXT)
                num = _as_number(value)
                if result["projectile_speed"] is None and num is not None and (
                    nk in _PROJECTILE_KEYS or (in_proj and nk in _PROJECTILE_CONTEXT_KEYS)
                ):
                    result["projectile_speed"] = num
                elif result["splash_radius"] is None and num is not None and (
                    nk in _SPLASH_KEYS or (in_splash and nk in _SPLASH_CONTEXT_KEYS)
                ):
                    result["splash_radius"] = num
                elif (
                    result["targeting_priority"] is None
                    and nk in _TARGETING_KEYS
                    and not isinstance(value, (dict, list))
                    and value is not None
                ):
                    result["targeting_priority"] = value
                if isinstance(value, (dict, list)):
                    visit(value, nk, context + (nk,))
        elif isinstance(obj, list):
            for item in obj:
                visit(item, parent_key, context)

    visit(prefab_json, "", ())
    return result


# ---------------------------------------------------------------------------
# Bundle ingestion (Track B)
# ---------------------------------------------------------------------------


def infer_entity_type(entity_id: str) -> str | None:
    if entity_id.startswith("char_"):
        return "operator"
    if entity_id.startswith("enemy_"):
        return "enemy"
    if entity_id.startswith(("token_", "trap_")):
        return "summon"
    return None


def _discover_entity_dirs(asset_dir: Path) -> list[tuple[str, str, Path]]:
    found: list[tuple[str, str, Path]] = []
    for child in sorted(p for p in asset_dir.iterdir() if p.is_dir()):
        if child.name in _ENTITY_TYPE_DIRS:
            for sub in sorted(p for p in child.iterdir() if p.is_dir()):
                found.append((_ENTITY_TYPE_DIRS[child.name], sub.name, sub))
        else:
            etype = infer_entity_type(child.name)
            found.append((etype or "", child.name, child))
    return found


def _find_key_recursive(obj: Any, target: str) -> Any:
    stack = [obj]
    while stack:
        cur = stack.pop(0)
        if isinstance(cur, dict):
            for k, v in cur.items():
                if k == target and not isinstance(v, (dict, list)):
                    return v
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            stack.extend(cur)
    return None


def _lookup_base_attack_time(conn: sqlite3.Connection, entity_type: str, entity_id: str) -> float | None:
    try:
        if entity_type == "operator":
            row = conn.execute(
                """SELECT attributes_keyframes_json FROM operator_phases
                   WHERE char_id = ? ORDER BY phase_index DESC LIMIT 1""",
                (entity_id,),
            ).fetchone()
        elif entity_type == "enemy":
            row = conn.execute("SELECT levels_stats_json FROM enemies WHERE enemy_id = ?", (entity_id,)).fetchone()
        else:
            row = conn.execute("SELECT phases_json FROM summons WHERE summon_id = ?", (entity_id,)).fetchone()
    except sqlite3.Error:
        return None
    if not row or row[0] is None:
        return None
    try:
        data = json.loads(row[0])
    except ValueError:
        return None
    value = _find_key_recursive(data, "baseAttackTime")
    if isinstance(value, dict):  # enemy_database style {"m_defined": true, "m_value": 1.7}
        value = value.get("m_value")
    return _as_number(value)


def _snapshot_version(conn: sqlite3.Connection, snapshot_id: str) -> str:
    row = conn.execute(
        "SELECT game_data_version FROM sync_snapshots WHERE snapshot_id = ?", (snapshot_id,)
    ).fetchone()
    return str(row[0]) if row and row[0] else snapshot_id


def _file_stem(path: Path) -> str:
    name = path.name
    for suffix in (".skel.json", ".prefab.json", ".json"):
        if name.endswith(suffix):
            return name[: -len(suffix)]
    return path.stem


_ZONE_TAGS = {"direct_mul": "直接乘算", "final_mul": "最终乘算"}


def _buff_mechanic_records(
    entity_type: str,
    entity_id: str,
    params: dict[str, Any],
    prefab_ref: str,
    version: str,
) -> list[EntityMechanicRecord]:
    records: list[EntityMechanicRecord] = []
    for node in params.get("buff_nodes", []):
        tags: list[str] = []
        code: str | None = None
        if node["direct_mul"]:
            tags.append(_ZONE_TAGS["direct_mul"])
            code = code or "CALC_DIRECT_MUL"
        if node["final_mul"]:
            tags.append(_ZONE_TAGS["final_mul"])
            code = code or "CALC_FINAL_MUL"
        if node["silenceable"] is not None:
            tags.append("可沉默" if node["silenceable"] else "不可沉默")
            code = code or "STATUS_SILENCE"
        if node["persistent"]:
            tags.append("脱手")
            code = code or "PERSISTENT_SKILL"
        if not tags:
            continue
        sub_id = "general"
        ref = node.get("skill_ref")
        if ref is not None:
            m = re.search(r"(\d+)\s*$", ref)
            if m and ref.isdigit():
                sub_id = f"skill_{int(ref) + 1}"  # skillIndex is 0-based in prefabs
            elif m:
                sub_id = f"skill_{int(m.group(1))}"
        structured = {**node, "prefab_ref": prefab_ref}
        fingerprint = f"buff|{node.get('buff_key')}|{canonical_json(sorted(tags))}"
        key_label = node.get("buff_key") or "<anonymous>"
        records.append(
            EntityMechanicRecord(
                mech_id=make_mech_id(entity_type, entity_id, sub_id, L2_SOURCE_LAYER, fingerprint),
                entity_type=entity_type,  # type: ignore[arg-type]
                entity_id=entity_id,
                sub_id=sub_id,
                mechanic_code=code,
                mechanic_kind="formal_mechanic",
                tags=tags,
                structured_params=structured,
                summary_zh=f"Buff 节点 {key_label}：{'、'.join(tags)}",
                raw_excerpt=canonical_json(node),
                source_layer=L2_SOURCE_LAYER,  # type: ignore[arg-type]
                source_url=None,
                source_revid=version,
                discovered_version=version,
                confidence=0.9,
                verification_status="auto_parsed",
            )
        )
    tp = params.get("targeting_priority")
    if tp is not None:
        records.append(
            EntityMechanicRecord(
                mech_id=make_mech_id(entity_type, entity_id, "general", L2_SOURCE_LAYER, "targeting_priority"),
                entity_type=entity_type,  # type: ignore[arg-type]
                entity_id=entity_id,
                sub_id="general",
                mechanic_code="TARGET_TAUNT",
                mechanic_kind="formal_mechanic",
                tags=["索敌优先级"],
                structured_params={"targeting_priority": tp, "prefab_ref": prefab_ref},
                summary_zh=f"预制体索敌优先级：{tp}",
                raw_excerpt=canonical_json({"targeting_priority": tp}),
                source_layer=L2_SOURCE_LAYER,  # type: ignore[arg-type]
                source_revid=version,
                discovered_version=version,
                confidence=0.9,
                verification_status="auto_parsed",
            )
        )
    return records


def ingest_l2_asset_bundle(
    conn: sqlite3.Connection,
    asset_dir: Path,
    snapshot_id: str,
    target_entity_ids: set[str] | None = None,
    fps: int = LOGIC_FPS,
) -> dict:
    """On-demand Track B ingestion. Archives raw JSON into raw_documents and upserts frame_data /
    entity_mechanics with ``source_layer='L2_prefab'``. Idempotent; returns ingestion stats."""
    asset_dir = Path(asset_dir)
    stats: dict[str, Any] = {
        "entities": [],
        "frame_records": 0,
        "mechanics": 0,
        "raw_documents": 0,
        "skipped": [],
        "errors": [],
    }
    if not asset_dir.is_dir():
        stats["errors"].append(f"asset_dir not found: {asset_dir}")
        return stats
    version = _snapshot_version(conn, snapshot_id)

    for entity_type, entity_id, entity_path in _discover_entity_dirs(asset_dir):
        if target_entity_ids is not None and entity_id not in target_entity_ids:
            continue
        meta: dict[str, Any] = {}
        spines: list[tuple[Path, dict]] = []
        prefabs: list[tuple[Path, dict]] = []
        for jf in sorted(entity_path.rglob("*.json")):
            try:
                payload_text = jf.read_text(encoding="utf-8-sig")
                data = json.loads(payload_text)
            except (OSError, ValueError) as exc:
                stats["errors"].append(f"{jf.relative_to(asset_dir).as_posix()}: {exc}")
                continue
            if jf.name == "meta.json":
                meta = data if isinstance(data, dict) else {}
                continue
            rel = jf.relative_to(asset_dir).as_posix()
            content_hash = sha256_text(payload_text)
            record_raw_document(conn, snapshot_id, L2_RAW_SOURCE_TYPE, rel, content_hash[:16], payload_text)
            stats["raw_documents"] += 1
            if isinstance(data, dict) and isinstance(data.get("animations"), dict):
                spines.append((jf, data))
            elif isinstance(data, (dict, list)):
                prefabs.append((jf, data if isinstance(data, dict) else {"items": data}))

        entity_type = str(meta.get("entity_type") or entity_type)
        entity_id = str(meta.get("entity_id") or entity_id)
        if entity_type not in ("operator", "enemy", "summon"):
            stats["skipped"].append(entity_id)
            continue
        if not spines and not prefabs:
            stats["skipped"].append(entity_id)
            continue

        combat: dict[str, Any] = {"projectile_speed": None, "splash_radius": None, "targeting_priority": None, "buff_nodes": []}
        prefab_refs: list[str] = []
        for pf_path, pf_data in prefabs:
            params = extract_prefab_combat_params(pf_data)
            prefab_refs.append(pf_path.relative_to(asset_dir).as_posix())
            for key in ("projectile_speed", "splash_radius", "targeting_priority"):
                if combat[key] is None and params[key] is not None:
                    combat[key] = params[key]
            combat["buff_nodes"].extend(params["buff_nodes"])

        bat = _as_number(meta.get("base_attack_time"))
        if bat is None:
            bat = _lookup_base_attack_time(conn, entity_type, entity_id)
        verified_version = str(meta.get("verified_version") or version)

        for sp_path, sp_data in spines:
            events = extract_spine_events(sp_data, fps=fps)
            rel = sp_path.relative_to(asset_dir).as_posix()
            stem = _file_stem(sp_path)
            for anim_name, anim in events["animations"].items():
                if not anim["trigger_frames"] and not _ACTION_NAME_RE.search(anim_name):
                    continue
                action = anim_name if len(spines) == 1 else f"{stem}/{anim_name}"
                is_attack = "attack" in anim_name.lower() or anim_name == events["primary_action"]
                rec = FrameDataRecord(
                    frame_id=make_frame_id(entity_type, entity_id, action, L2_SOURCE_LAYER),
                    entity_type=entity_type,  # type: ignore[arg-type]
                    entity_id=entity_id,
                    action_name=action,
                    base_attack_time=bat if is_attack else None,
                    attack_frame=anim["attack_frame"],
                    backswing_frames=anim["backswing_frames"],
                    total_frames=anim["total_frames"],
                    projectile_speed=combat["projectile_speed"],
                    splash_radius=combat["splash_radius"],
                    source_layer=L2_SOURCE_LAYER,  # type: ignore[arg-type]
                    source_ref=f"{rel}#{anim_name}",
                    verified_version=verified_version,
                )
                upsert_frame_data(conn, rec)
                stats["frame_records"] += 1

        if not spines and (combat["projectile_speed"] is not None or combat["splash_radius"] is not None):
            rec = FrameDataRecord(
                frame_id=make_frame_id(entity_type, entity_id, "Attack", L2_SOURCE_LAYER),
                entity_type=entity_type,  # type: ignore[arg-type]
                entity_id=entity_id,
                action_name="Attack",
                base_attack_time=bat,
                projectile_speed=combat["projectile_speed"],
                splash_radius=combat["splash_radius"],
                source_layer=L2_SOURCE_LAYER,  # type: ignore[arg-type]
                source_ref=";".join(prefab_refs) or None,
                verified_version=verified_version,
            )
            upsert_frame_data(conn, rec)
            stats["frame_records"] += 1

        for mrec in _buff_mechanic_records(entity_type, entity_id, combat, ";".join(prefab_refs), version):
            upsert_entity_mechanic(conn, mrec)
            stats["mechanics"] += 1
        stats["entities"].append(entity_id)

    return stats
