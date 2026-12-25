"""Deterministic compiler for all-operator Chinese simulation primitives and enemy mechanic tags.

Reads `operators` (473), `operator_skills` (958), `operator_talents` (678),
`operator_modules` (932), `entity_mechanics` (2079), and `enemies` (2254)
from `akmujica_client.db`, compiles canonical bilingual simulation primitives
(16 primitive types) with zero-hallucination official blackboard traceability,
RNG risk markers, and Chinese gap/counter tags, validates optional AI-authored
`llm_draft` JSON supplements against official blackboard values, and writes
`operator_primitives` + `enemy_mechanic_tags` directly into the SQLite DB.

Usage:
    python pipelines/compile_operator_primitives.py --db studio/resources/akmujica_client.db
    python pipelines/compile_operator_primitives.py --db ... --llm-drafts drafts.json --export-json out.json
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sqlite3
import sys
from pathlib import Path
from typing import Any

# Canonical 16 simulation primitive types (mirrored in studio/src/sim/primitive_catalog.js)
PRIMITIVE_ZH: dict[str, str] = {
    "CONTROL_SPAN": "控场窗口",
    "DAMAGE_HIT": "爆发打击",
    "DP_GAIN": "产费",
    "ELEMENT_BUILDUP": "元素损伤",
    "DISPLACE_TELEPORT": "位移传送",
    "BUFF_AURA": "光环增益",
    "DEBUFF_SHRED": "削弱增伤",
    "DISPLACE_FORCE": "力度位移",
    "HEAL_SHIELD": "治疗护盾",
    "UNDYING_SANCTUARY": "免死庇护",
    "SP_BATTERY": "技力充能",
    "REDEPLOY_MOD": "再部署修正",
    "AMMO_COUNT": "弹药制结算",
    "STEALTH_REVEAL": "反隐视野",
    "SUMMON_TOKEN": "召唤物协同",
    "CUSTOM_NOTE": "特殊机制备注",
}

ZH_TO_PRIMITIVE: dict[str, str] = {zh: code for code, zh in PRIMITIVE_ZH.items()}
VALID_SOURCES = frozenset({"rule", "llm_draft", "verified"})

TAG_STRIP_RE = re.compile(r"<[^>]+>")
PLACEHOLDER_RE = re.compile(r"\{([^}:]+)(?::[^}]*)?\}")

CONTROL_PATTERNS: list[tuple[str, str, re.Pattern[str], tuple[str, ...]]] = [
    ("stun", "晕眩", re.compile(r"晕眩|眩晕"), ("stun", "stun_duration", "attack@stun", "duration")),
    ("sleep", "沉睡", re.compile(r"沉睡|睡眠"), ("sleep", "attack@sleep", "sleep_duration", "duration")),
    ("root", "束缚", re.compile(r"束缚|无法移动"), ("unmove", "bind", "root", "duration")),
    ("sluggish", "停顿", re.compile(r"停顿|移动速度降低|减速"), ("sluggish", "move_speed", "slow", "duration")),
    ("frozen", "冻结", re.compile(r"冻结|寒冷"), ("frozen", "cold", "freeze", "duration")),
    ("levitate", "浮空", re.compile(r"浮空"), ("levitate", "duration")),
    ("silence", "沉默", re.compile(r"沉默|特殊能力失效"), ("silence", "duration")),
    ("tremble", "战栗", re.compile(r"战栗"), ("tremble", "duration")),
    ("palsy", "麻痹", re.compile(r"麻痹"), ("palsy", "duration")),
    ("feared", "恐惧", re.compile(r"恐惧"), ("feared", "fear", "duration")),
    ("attract", "吸引", re.compile(r"吸引|诱导"), ("attract", "duration")),
]

ELEMENT_PATTERNS: list[tuple[str, str, re.Pattern[str]]] = [
    ("NECROSIS", "凋亡损伤", re.compile(r"凋亡损伤|凋亡爆发")),
    ("BURN", "灼燃损伤", re.compile(r"灼燃损伤|灼燃爆发")),
    ("NERVOUS", "神经损伤", re.compile(r"神经损伤|神经爆发")),
    ("CORROSION", "侵蚀损伤", re.compile(r"侵蚀损伤|侵蚀爆发")),
    ("BLAST", "爆裂损伤", re.compile(r"爆裂损伤|爆裂爆发")),
]

IMMUNITY_ZH_MAP: list[tuple[str, str]] = [
    ("stun", "免晕"),
    ("sleep", "免睡"),
    ("frozen", "免冻"),
    ("silence", "免沉默"),
    ("levitate", "免浮空"),
    ("teleport", "免传送"),
    ("attract", "免吸引"),
    ("palsy", "免麻痹"),
    ("feared", "免恐惧"),
    ("groundBound", "免束缚"),
    ("disarmedCombat", "免缴械"),
]

# DDL for operator_primitives and enemy_mechanic_tags inside akmujica_client.db
PRIMITIVES_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS operator_primitives (
    prim_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    char_id        TEXT NOT NULL REFERENCES operators(char_id),
    scope          TEXT NOT NULL,
    scope_id       TEXT NOT NULL,
    skill_index    INTEGER NOT NULL DEFAULT 0,
    primitive      TEXT NOT NULL,
    primitive_zh   TEXT NOT NULL,
    label_zh       TEXT NOT NULL,
    summary_zh     TEXT NOT NULL,
    on_trigger     TEXT NOT NULL DEFAULT 'activate',
    params_json    TEXT NOT NULL DEFAULT '{}',
    bb_keys_json   TEXT NOT NULL DEFAULT '[]',
    source         TEXT NOT NULL DEFAULT 'rule',
    rng_risk_json  TEXT,
    tags_json      TEXT NOT NULL DEFAULT '[]',
    content_hash   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_op_prim_char ON operator_primitives(char_id);
CREATE INDEX IF NOT EXISTS idx_op_prim_code ON operator_primitives(primitive);
CREATE INDEX IF NOT EXISTS idx_op_prim_scope ON operator_primitives(char_id, scope, skill_index);

CREATE TABLE IF NOT EXISTS enemy_mechanic_tags (
    enemy_id           TEXT PRIMARY KEY REFERENCES enemies(enemy_id),
    tags_json          TEXT NOT NULL DEFAULT '[]',
    summary_zh         TEXT NOT NULL DEFAULT '',
    immunities_zh_json TEXT NOT NULL DEFAULT '[]',
    threat_flags_json  TEXT NOT NULL DEFAULT '{}',
    content_hash       TEXT NOT NULL
);
"""


def strip_markup(text: str | None) -> str:
    if not text:
        return ""
    return TAG_STRIP_RE.sub("", str(text)).replace("\\n", " ").replace("\n", " ").strip()


def safe_json(text: Any, fallback: Any) -> Any:
    if text is None or text == "":
        return fallback
    if not isinstance(text, str):
        return text
    try:
        return json.loads(text)
    except Exception:
        return fallback


def bb_to_dict(bb_list: Any) -> dict[str, float]:
    out: dict[str, float] = {}
    if isinstance(bb_list, dict):
        for k, v in bb_list.items():
            try:
                f = float(v)
                if math.isfinite(f):
                    out[str(k)] = f
            except (TypeError, ValueError):
                pass
        return out
    if not isinstance(bb_list, list):
        return out
    for item in bb_list:
        if not isinstance(item, dict):
            continue
        k = item.get("key")
        if not k:
            continue
        val = item.get("value")
        try:
            f = float(val)
            if math.isfinite(f):
                out[str(k)] = f
        except (TypeError, ValueError):
            pass
    return out


def first_bb(bb: dict[str, float], keys: tuple[str, ...] | list[str]) -> tuple[str | None, float | None]:
    for k in keys:
        if k in bb:
            return k, bb[k]
    # Suffix fallback (e.g. `attack@atk_scale` matching `atk_scale`)
    for k in keys:
        for bk, bv in bb.items():
            if bk.endswith("@" + k) or bk.endswith("." + k) or bk.endswith("_" + k):
                return bk, bv
    return None, None


def render_desc(desc: str, bb: dict[str, float]) -> str:
    """Resolve simple `{key}` / `{key:0%}` placeholders using official blackboard values."""
    clean = strip_markup(desc)
    if not clean:
        return ""

    def repl(m: re.Match[str]) -> str:
        raw_expr = m.group(1).strip()
        neg = raw_expr.startswith("-")
        key = raw_expr[1:] if neg else raw_expr
        if key not in bb:
            return m.group(0)
        val = -bb[key] if neg else bb[key]
        full = m.group(0)
        if "%" in full:
            return f"{round(val * 100, 1):g}%"
        return f"{round(val, 2):g}"

    return PLACEHOLDER_RE.sub(repl, clean)


def detect_rng_risk(desc: str, bb: dict[str, float], sp_type: str = "") -> dict[str, Any] | None:
    if str(sp_type).upper() in ("INCREASE_WHEN_TAKEN_DAMAGE", "4"):
        return {
            "kind": "on_hit_sp",
            "prob": None,
            "noteZh": "受击回复技力（受敌方攻击频率与承伤节奏影响）",
        }
    pk, pv = first_bb(bb, ("prob", "attack@prob", "chance", "probability", "talent_prob"))
    if pk is not None and pv is not None and 0.0 < pv < 0.999:
        return {
            "kind": "prob",
            "prob": round(pv, 4),
            "noteZh": f"概率触发（{round(pv * 100, 1):g}%，官表 {pk}）",
        }
    if re.search(r"概率|几率", desc) and not re.search(r"100%|必定", desc):
        return {
            "kind": "prob",
            "prob": None,
            "noteZh": "包含概率触发机制（实战需考虑凹点）",
        }
    if re.search(r"随机(?:选择|攻击|目标|赋予|触发|获得|落雷|弹射)", desc):
        return {
            "kind": "random_target",
            "prob": None,
            "noteZh": "包含随机索敌/随机效果（存在凹点）",
        }
    return None


def make_prim(
    char_id: str,
    scope: str,
    scope_id: str,
    skill_index: int,
    primitive: str,
    label_zh: str,
    summary_zh: str,
    params: dict[str, Any],
    bb_keys: list[str],
    on_trigger: str = "activate",
    source: str = "rule",
    rng_risk: dict[str, Any] | None = None,
    tags: list[str] | None = None,
) -> dict[str, Any]:
    prim_zh = PRIMITIVE_ZH[primitive]
    clean_keys = sorted({str(k) for k in bb_keys if k})
    clean_tags = sorted({str(t) for t in (tags or []) if t})
    rec = {
        "charId": char_id,
        "scope": scope,
        "scopeId": scope_id,
        "skillIndex": int(skill_index),
        "primitive": primitive,
        "primitiveZh": prim_zh,
        "labelZh": label_zh.strip() or prim_zh,
        "summaryZh": summary_zh.strip() or label_zh.strip() or prim_zh,
        "on": on_trigger,
        "params": params,
        "bbKeys": clean_keys,
        "source": source,
        "rngRisk": rng_risk,
        "tags": clean_tags,
    }
    digest = hashlib.sha1(json.dumps(rec, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:16]
    rec["contentHash"] = digest
    return rec


def _extract_force_level(desc: str, bb: dict[str, float]) -> int:
    fk, fv = first_bb(bb, ("force", "force_level", "push_force", "pull_force"))
    if fv is not None and fv >= 0:
        return int(round(fv))
    if "极大力度" in desc:
        return 4
    if "大力" in desc:
        return 3
    if "较大力" in desc:
        return 2
    if "中等力" in desc:
        return 1
    return 0


def compile_text_and_bb_primitives(
    *,
    char_id: str,
    profession: str,
    sub_profession: str,
    scope: str,
    scope_id: str,
    skill_index: int,
    name_zh: str,
    desc_raw: str,
    bb: dict[str, float],
    duration: float = 0.0,
    sp_type: str = "",
    skill_type: str = "",
    token_key: str | None = None,
) -> list[dict[str, Any]]:
    """Deterministically compile bilingual primitives from one skill / talent / module."""
    desc = render_desc(desc_raw, bb)
    rng_risk = detect_rng_risk(desc, bb, sp_type=sp_type)
    on_default = "passive" if scope in ("talent", "module") else ("hit" if duration > 0 else "activate")
    out: list[dict[str, Any]] = []

    # 1. AMMO_COUNT (弹药制结算)
    if "弹药" in desc or "ammo" in bb or "bullet" in bb:
        ak, av = first_bb(bb, ("ammo", "bullet", "max_cnt", "cnt", "times", "attack@times"))
        ammo_val = int(round(av)) if (av is not None and av > 0) else None
        if ammo_val is None:
            m = re.search(r"装有(\d+)发弹药|(\d+)发弹药", desc)
            if m:
                ammo_val = int(m.group(1) or m.group(2))
        if ammo_val and ammo_val > 0:
            manual_cancel = ("手动关闭" in desc) or ("可随时停止" in desc)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "AMMO_COUNT",
                f"弹药 {ammo_val} 发" + ("（可手动关）" if manual_cancel else ""),
                f"{name_zh}：弹药制结算（{ammo_val} 发，无目标不消耗）",
                {"ammo": ammo_val, "manualCancel": manual_cancel},
                [ak] if ak else [],
                on_trigger="activate",
                rng_risk=rng_risk,
                tags=["弹药", "弹药制"],
            ))

    # 2. DP_GAIN (产费)
    if re.search(r"部署费用|费用", desc) and re.search(r"回复|获得|恢复|产生|额外获得|返还", desc) and not re.search(r"撤退时返还", desc):
        dk, dv = first_bb(bb, ("value", "cost", "dp", "cost_return", "add_cost"))
        dp_val = abs(dv) if (dv is not None and abs(dv) > 0) else None
        if dp_val is None:
            m = re.search(r"(?:回复|获得|恢复)(\d+)点部署费用", desc)
            if m:
                dp_val = float(m.group(1))
        if dp_val and dp_val > 0:
            if "持续时间内" in desc and duration > 0:
                params = {"total": round(dp_val, 2), "overSec": round(duration, 2)}
                label = f"持续产费 +{dp_val:g}（{duration:g}秒）"
                on_t = "activate"
            elif re.search(r"击倒|消灭|击杀", desc):
                params = {"onKill": round(dp_val, 2)}
                label = f"击杀产费 +{dp_val:g}"
                on_t = "hit"
            elif re.search(r"每次攻击|攻击时|命中", desc):
                params = {"perHit": round(dp_val, 2)}
                label = f"攻击产费 +{dp_val:g}"
                on_t = "hit"
            else:
                params = {"amount": round(dp_val, 2)}
                label = f"立即产费 +{dp_val:g}"
                on_t = "activate"
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "DP_GAIN",
                label, f"{name_zh}：{label}", params, [dk] if dk else [],
                on_trigger=on_t, rng_risk=rng_risk,
                tags=["产费", "初动产费" if profession == "PIONEER" else "产费", "回费"],
            ))

    # 3. REDEPLOY_MOD (再部署修正 / 撤退返费)
    if re.search(r"再部署时间|撤退时返还", desc):
        params: dict[str, Any] = {}
        keys: list[str] = []
        bits: list[str] = []
        tags = ["再部署"]
        rk, rv = first_bb(bb, ("respawn_time", "respawn_time_scale", "respawn_time_add"))
        if rk and rv is not None and rv != 0:
            keys.append(rk)
            if abs(rv) <= 1.0 and ("%" in desc or "scale" in rk):
                mul = round(1.0 + rv if rv < 0 else (1.0 - rv if "减少" in desc or "缩短" in desc else rv), 3)
                params["respawnMul"] = max(0.1, mul)
                bits.append(f"再部署时间×{params['respawnMul']:g}")
            else:
                delta = -abs(rv) if ("减少" in desc or "缩短" in desc or rv < 0) else abs(rv)
                params["respawnDeltaSec"] = round(delta, 2)
                bits.append(f"再部署{delta:+g}秒")
        if re.search(r"撤退时返还", desc):
            ck, cv = first_bb(bb, ("cost_return", "retreat_cost", "cost_ratio", "ratio"))
            if "全部" in desc or "全额" in desc or (cv is not None and cv >= 0.99):
                params["fullRefundOnRetreat"] = True
                bits.append("撤退全额返费")
            elif cv is not None and 0 < cv <= 1:
                params["retreatRefundRatio"] = round(cv, 3)
                bits.append(f"撤退返费{round(cv * 100):g}%")
            else:
                params["retreatRefundRatio"] = 0.8
                bits.append("撤退高额返费")
            if ck:
                keys.append(ck)
            tags.append("撤退返费")
        if params:
            label = " / ".join(bits)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "REDEPLOY_MOD",
                label, f"{name_zh}：{label}", params, keys,
                on_trigger="passive", rng_risk=rng_risk, tags=tags,
            ))

    # 4. STEALTH_REVEAL (反隐视野)
    if re.search(r"隐匿效果失效|解除.*隐匿|显形|失去隐匿|反隐", desc):
        rk, rv = first_bb(bb, ("range_radius", "radius", "duration"))
        params = {"always": scope in ("talent", "module")}
        if rk and rv is not None and "duration" not in rk:
            params["radius"] = round(abs(rv), 2)
        if duration > 0:
            params["durationSec"] = round(duration, 2)
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "STEALTH_REVEAL",
            "反隐视野（破除隐匿）",
            f"{name_zh}：使范围内敌方单位隐匿效果失效",
            params, [rk] if rk else [],
            on_trigger="passive" if scope in ("talent", "module") else "activate",
            rng_risk=rng_risk, tags=["反隐", "反隐视野", "破隐"],
        ))

    # 5. ELEMENT_BUILDUP (元素损伤)
    for el_code, el_zh, el_re in ELEMENT_PATTERNS:
        if el_re.search(desc):
            ek, ev = first_bb(bb, ("ep_damage_ratio", "ep_damage_scale", "ep_damage_ratio_token", "element_damage", "ep_damage"))
            params = {"element": el_code}
            keys = [ek] if ek else []
            if ev is not None and ev > 0:
                if ev <= 5.0:
                    params["atkRatio"] = round(ev, 4)
                    label = f"{el_zh} {round(ev * 100, 1):g}%攻"
                else:
                    params["flat"] = round(ev, 2)
                    label = f"{el_zh} +{ev:g}"
            else:
                params["atkRatio"] = 0.25
                label = f"{el_zh}累积"
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "ELEMENT_BUILDUP",
                label, f"{name_zh}：造成{label}（跨传统物法免控）",
                params, keys, on_trigger=on_default, rng_risk=rng_risk,
                tags=["元素损伤", "跨免疫元素", el_zh.replace("损伤", "")],
            ))

    # 6. DISPLACE_TELEPORT (位移传送)
    if re.search(r"传送回|传送至|拉回至|回到.*格|拉至自身", desc):
        mode = "SOW_RETURN" if re.search(r"传送回|拉回至|回到", desc) else "PULL_TO_SELF"
        dk, dv = first_bb(bb, ("max_distance", "distance", "range_radius", "radius"))
        params = {"mode": mode}
        if dv is not None and dv > 0:
            params["maxDistance" if mode == "SOW_RETURN" else "radius"] = round(dv, 2)
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "DISPLACE_TELEPORT",
            "回溯传送" if mode == "SOW_RETURN" else "强制传送拉人",
            f"{name_zh}：{'强制将目标传送回标记点' if mode == 'SOW_RETURN' else '强制将目标传送拉至身前'}",
            params, [dk] if dk else [], on_trigger="activate", rng_risk=rng_risk,
            tags=["传送", "位移", "位移传送"],
        ))

    # 7. DISPLACE_FORCE (力度位移：推拉)
    if re.search(r"(?:较小|中等|较大|大|极大)力(?:度)?(?:推|拉)|推开|推走|拖拽|拉近", desc):
        direction = "pull" if re.search(r"拉近|拖拽|向自身|拉动", desc) else "push"
        force_lv = _extract_force_level(desc, bb)
        fk, _ = first_bb(bb, ("force", "force_level", "push_force", "pull_force"))
        dir_zh = "拉动" if direction == "pull" else "推动"
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "DISPLACE_FORCE",
            f"{dir_zh}（力度 {force_lv}）",
            f"{name_zh}：以力度 {force_lv} {dir_zh}目标（按敌人重量判定实际位移）",
            {"direction": direction, "forceLevel": force_lv},
            [fk] if fk else [], on_trigger="activate" if duration <= 0 else "hit",
            rng_risk=rng_risk, tags=["推拉", "力度位移", "位移", dir_zh],
        ))

    # 8. CONTROL_SPAN (控场窗口)
    for st_code, st_zh, st_re, bb_cands in CONTROL_PATTERNS:
        if not st_re.search(desc):
            continue
        # Avoid false positive when only talking about "免疫晕眩/抵抗晕眩"
        if re.search(rf"(?:免疫|抵抗|解除|不会受到){st_zh}", desc) and not re.search(rf"(?:使|令|造成|附加|陷入|进入|目标|敌人)[^，。]{{0,12}}{st_zh}", desc):
            continue
        ck, cv = first_bb(bb, bb_cands)
        dur_sec = None
        if cv is not None and cv > 0 and ck != "move_speed":
            dur_sec = round(cv, 2)
        else:
            m = re.search(rf"{st_zh}[^0-9]{{0,6}}(\d+(?:\.\d+)?)秒|(\d+(?:\.\d+)?)秒[^，。]{{0,4}}{st_zh}", desc)
            if m:
                dur_sec = float(m.group(1) or m.group(2))
            elif duration > 0 and st_code in ("sluggish", "root", "sleep", "silence"):
                dur_sec = round(min(duration, 6.0), 2)
            else:
                dur_sec = 1.5
        side = "friendly" if re.search(rf"友方[^，。]{{0,10}}{st_zh}|自身[^，。]{{0,6}}{st_zh}", desc) and not re.search(rf"敌[人方][^，。]{{0,10}}{st_zh}", desc) else "enemy"
        params = {"side": side, "status": st_code, "durationSec": dur_sec}
        label = f"{'友方' if side == 'friendly' else ''}{st_zh} {dur_sec:g}秒"
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "CONTROL_SPAN",
            label, f"{name_zh}：施加{label}", params, [ck] if ck else [],
            on_trigger="activate" if (duration <= 0 or side == "friendly") else "hit",
            rng_risk=rng_risk,
            tags=["控场", st_zh, "永控" if (dur_sec >= 4.0 or duration >= 15.0) else "控场"],
        ))

    # 9. DEBUFF_SHRED (削弱增伤：减防 / 减法抗 / 脆弱 / 虚弱 / 增伤乘区)
    shred_params: dict[str, Any] = {}
    shred_keys: list[str] = []
    shred_bits: list[str] = []
    shred_tags: list[str] = []

    if re.search(r"防御力(?:降低|下降|-)|无视(?:目标)?[^，。]{0,8}防御", desc):
        k_pct, v_pct = first_bb(bb, ("def_penetrate", "def_shred_pct", "def_scale", "def"))
        k_flat, v_flat = first_bb(bb, ("def_penetrate_fixed", "def_shred_flat"))
        if k_flat and v_flat is not None and abs(v_flat) > 0:
            shred_params["defShredFlat"] = round(abs(v_flat), 1)
            shred_keys.append(k_flat)
            shred_bits.append(f"减防-{abs(v_flat):g}")
        elif k_pct and v_pct is not None and abs(v_pct) > 0:
            if abs(v_pct) <= 1.0:
                shred_params["defShredPct"] = round(abs(v_pct), 4)
                shred_bits.append(f"减防-{round(abs(v_pct) * 100, 1):g}%")
            else:
                shred_params["defShredFlat"] = round(abs(v_pct), 1)
                shred_bits.append(f"减防-{abs(v_pct):g}")
            shred_keys.append(k_pct)
        shred_tags.extend(["破甲", "减防"])

    if re.search(r"法术抗性(?:降低|下降|-)|无视(?:目标)?[^，。]{0,8}法术抗性", desc):
        k_flat, v_flat = first_bb(bb, ("magic_resist_penetrate_fixed", "magic_resistance"))
        k_pct, v_pct = first_bb(bb, ("magic_resist_penetrate", "res_shred_pct"))
        if k_pct and v_pct is not None and 0 < abs(v_pct) <= 1.0:
            shred_params["resShredPct"] = round(abs(v_pct), 4)
            shred_keys.append(k_pct)
            shred_bits.append(f"减法抗-{round(abs(v_pct) * 100, 1):g}%")
        elif k_flat and v_flat is not None and abs(v_flat) > 0:
            if abs(v_flat) <= 1.0 and "%" in desc:
                shred_params["resShredPct"] = round(abs(v_flat), 4)
                shred_bits.append(f"减法抗-{round(abs(v_flat) * 100, 1):g}%")
            else:
                shred_params["resShredFlat"] = round(abs(v_flat), 1)
                shred_bits.append(f"减法抗-{abs(v_flat):g}")
            shred_keys.append(k_flat)
        shred_tags.extend(["减法抗", "减抗"])

    if re.search(r"脆弱", desc):
        fk, fv = first_bb(bb, ("fragile", "damage_scale", "scale", "value", "dmg_scale"))
        if fv is not None and abs(fv) > 0:
            val = fv - 1.0 if fv > 1.0 else abs(fv)
            if 0 < val <= 3.0:
                shred_params["fragile"] = round(val, 4)
                if fk:
                    shred_keys.append(fk)
                shred_bits.append(f"脆弱+{round(val * 100, 1):g}%")
                shred_tags.append("脆弱")

    if re.search(r"虚弱|敌方.*攻击力(?:降低|下降)", desc):
        wk, wv = first_bb(bb, ("weaken", "atk", "atk_down", "value"))
        if wv is not None and 0 < abs(wv) <= 1.0:
            shred_params["weaken"] = round(abs(wv), 4)
            if wk:
                shred_keys.append(wk)
            shred_bits.append(f"虚弱-{round(abs(wv) * 100, 1):g}%")
            shred_tags.append("虚弱")

    if re.search(r"受到的(?:物理|法术|元素|所有)?伤害(?:提升|提高|增加)", desc) and "fragile" not in shred_params:
        ak, av = first_bb(bb, ("damage_scale", "dmg_scale", "scale", "value", "atk_scale"))
        if av is not None and abs(av) > 0:
            val = av - 1.0 if av > 1.0 else abs(av)
            if 0 < val <= 3.0:
                shred_params["dmgAmp"] = round(val, 4)
                if ak:
                    shred_keys.append(ak)
                shred_bits.append(f"增伤+{round(val * 100, 1):g}%")
                shred_tags.append("增伤")

    if shred_params:
        dk, dv = first_bb(bb, ("duration", "buff_time", "debuff_duration"))
        shred_params["durationSec"] = round(dv, 2) if (dv is not None and dv > 0) else round(duration if duration > 0 else 5.0, 2)
        if dk:
            shred_keys.append(dk)
        label = " / ".join(shred_bits)
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "DEBUFF_SHRED",
            label, f"{name_zh}：{label}", shred_params, shred_keys,
            on_trigger=on_default, rng_risk=rng_risk,
            tags=["削弱增伤"] + shred_tags,
        ))

    # 10. UNDYING_SANCTUARY (免死庇护 / 锁血 / 闪避)
    if re.search(r"生命值不低于|抵挡.*致命|不屈|免死|庇护|受到的(?:物理|法术|所有)?伤害降低|闪避", desc):
        us_params: dict[str, Any] = {}
        us_keys: list[str] = []
        us_bits: list[str] = []
        us_tags = ["免死庇护"]
        if re.search(r"生命值不低于|抵挡.*致命|不屈|免死|锁血", desc):
            uk, uv = first_bb(bb, ("duration", "undying_duration", "buff_time"))
            sec = round(uv, 2) if (uv is not None and uv > 0) else round(duration if duration > 0 else 5.0, 2)
            us_params["undyingSec"] = sec
            if uk:
                us_keys.append(uk)
            us_bits.append(f"锁血免死 {sec:g}秒")
            us_tags.extend(["免死", "锁血"])
        if re.search(r"庇护|受到的(?:物理|法术|所有)?伤害降低", desc):
            sk, sv = first_bb(bb, ("damage_resistance", "sanctuary", "damage_reduce", "scale", "value"))
            if sv is not None and 0 < abs(sv) < 1.0:
                us_params["sanctuary"] = round(abs(sv), 4)
                if sk:
                    us_keys.append(sk)
                us_bits.append(f"庇护减伤 {round(abs(sv) * 100, 1):g}%")
                us_tags.extend(["庇护", "减伤"])
        if re.search(r"物理闪避|法术闪避|闪避", desc):
            dk, dv = first_bb(bb, ("prob", "dodge", "physical_dodge", "magic_dodge"))
            if dv is not None and 0 < abs(dv) <= 1.0:
                us_params["dodgePhysical"] = round(abs(dv), 4)
                if dk:
                    us_keys.append(dk)
                us_bits.append(f"闪避 {round(abs(dv) * 100, 1):g}%")
                us_tags.append("闪避")
        if us_params:
            us_params["targetScope"] = "allies" if re.search(r"友方|周围|范围内.*干员", desc) else "self"
            label = " / ".join(us_bits)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "UNDYING_SANCTUARY",
                label, f"{name_zh}：{label}", us_params, us_keys,
                on_trigger="activate" if scope == "skill" else "passive",
                rng_risk=rng_risk, tags=us_tags,
            ))

    # 11. SP_BATTERY (技力充能 / 技力拐)
    if re.search(r"回复[^，。]{0,6}技力|技力回复速度|初始技力|获得[^，。]{0,6}技力", desc):
        sp_params: dict[str, Any] = {}
        sp_keys: list[str] = []
        sp_bits: list[str] = []
        target_scope = "allies" if re.search(r"友方|队友|全体|其他|范围内|编入队伍.*干员|所有【", desc) else "self"
        sp_params["targetScope"] = target_scope
        if re.search(r"初始技力", desc):
            ik, iv = first_bb(bb, ("sp", "init_sp", "value"))
            if iv is not None and iv > 0:
                sp_params["initSpAdd"] = round(iv, 2)
                if ik:
                    sp_keys.append(ik)
                sp_bits.append(f"初动技力+{iv:g}")
        elif re.search(r"技力回复速度", desc):
            rk, rv = first_bb(bb, ("sp_recovery_per_sec", "sp_rate", "sp", "value"))
            if rv is not None and rv > 0:
                sp_params["spRateAdd"] = round(rv, 3)
                if rk:
                    sp_keys.append(rk)
                sp_bits.append(f"技力回转+{round(rv * 100, 1):g}%" if rv <= 2.0 else f"技力回转+{rv:g}")
        else:
            sk, sv = first_bb(bb, ("sp", "sp_add", "value", "amiya_t_1[atk].sp"))
            if sv is not None and sv > 0:
                sp_params["spAmount"] = round(sv, 2)
                if sk:
                    sp_keys.append(sk)
                sp_bits.append(f"{'队友' if target_scope == 'allies' else '自身'}技力+{sv:g}")
        if sp_bits:
            label = " / ".join(sp_bits)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "SP_BATTERY",
                label, f"{name_zh}：{label}", sp_params, sp_keys,
                on_trigger="activate" if scope == "skill" else "passive",
                rng_risk=rng_risk,
                tags=["技力充能", "技力拐" if target_scope == "allies" else "自回技力"],
            ))

    # 12. HEAL_SHIELD (治疗护盾)
    if re.search(r"治疗|恢复[^，。]{0,8}生命|护盾|屏障", desc) and not re.search(r"无法被治疗", desc):
        hs_params: dict[str, Any] = {}
        hs_keys: list[str] = []
        hs_bits: list[str] = []
        hs_tags = []
        if re.search(r"护盾|屏障", desc):
            sk, sv = first_bb(bb, ("shield", "shield_ratio", "max_hp", "atk_scale", "value"))
            if sv is not None and sv > 0:
                if sv <= 5.0:
                    hs_params["shieldAtkRatio"] = round(sv, 3)
                    hs_bits.append(f"护盾 {round(sv * 100, 1):g}%")
                else:
                    hs_params["shieldAmount"] = round(sv, 1)
                    hs_bits.append(f"护盾 {sv:g}")
                if sk:
                    hs_keys.append(sk)
                hs_tags.append("护盾")
        if re.search(r"治疗|恢复[^，。]{0,8}生命", desc):
            hk, hv = first_bb(bb, ("heal_scale", "hp_ratio", "hp_recovery_per_sec", "atk_scale", "heal"))
            if hv is not None and hv > 0:
                hs_params["healScale"] = round(hv, 3)
                if hk:
                    hs_keys.append(hk)
                hs_bits.append(f"治疗倍率 {round(hv * 100, 1):g}%" if hv <= 5.0 else f"回复 {hv:g}")
                hs_tags.append("治疗")
        if hs_params:
            label = " / ".join(hs_bits)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "HEAL_SHIELD",
                label, f"{name_zh}：{label}", hs_params, hs_keys,
                on_trigger="activate", rng_risk=rng_risk,
                tags=["治疗护盾"] + hs_tags,
            ))

    # 13. SUMMON_TOKEN (召唤物协同)
    if token_key or re.search(r"可以使用(?:并部署)?召唤物|部署.*召唤物|部署.*装置|召唤一个|水形|触手|机械水獭|无人机", desc):
        ck, cv = first_bb(bb, ("cnt", "max_cnt", "max_deploy_count", "token_cnt"))
        max_cnt = int(round(cv)) if (cv is not None and 0 < cv <= 10) else 1
        no_slot = bool(re.search(r"不消耗部署人数|不占用部署人数", desc))
        params = {"tokenKey": token_key or "", "maxCount": max_cnt, "occupyDeployLimit": not no_slot}
        label = f"召唤物×{max_cnt}" + ("（不占部署位）" if no_slot else "")
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "SUMMON_TOKEN",
            label, f"{name_zh}：{label}", params, [ck] if ck else [],
            on_trigger="passive" if scope != "skill" else "activate",
            rng_risk=rng_risk, tags=["召唤", "召唤物"],
        ))

    # 14. BUFF_AURA (光环增益：面向友方/阵营/职业的攻速/攻击/防御/血量拐)
    if re.search(r"(?:所有|全体|范围内|周围|编入队伍)[^，。]{0,14}(?:友方|干员|单位)[^，。]{0,14}(?:攻击力|攻击速度|防御力|生命上限|最大生命)", desc):
        au_params: dict[str, Any] = {}
        au_keys: list[str] = []
        au_bits: list[str] = []
        k_atk, v_atk = first_bb(bb, ("atk", "e_atk"))
        k_aspd, v_aspd = first_bb(bb, ("attack_speed", "e_attack_speed"))
        k_hp, v_hp = first_bb(bb, ("max_hp",))
        k_def, v_def = first_bb(bb, ("def",))
        if k_atk and v_atk and v_atk > 0:
            au_params["atkPct"] = round(v_atk, 4)
            au_keys.append(k_atk)
            au_bits.append(f"友方攻击+{round(v_atk * 100, 1):g}%" if v_atk <= 5 else f"友方攻击+{v_atk:g}")
        if k_aspd and v_aspd and v_aspd > 0:
            au_params["attackSpeed"] = round(v_aspd, 1)
            au_keys.append(k_aspd)
            au_bits.append(f"友方攻速+{v_aspd:g}")
        if k_hp and v_hp and v_hp > 0:
            au_params["maxHp"] = round(v_hp, 4)
            au_keys.append(k_hp)
            au_bits.append(f"友方生命+{round(v_hp * 100, 1):g}%" if v_hp <= 5 else f"友方生命+{v_hp:g}")
        if k_def and v_def and v_def > 0:
            au_params["def"] = round(v_def, 4)
            au_keys.append(k_def)
            au_bits.append(f"友方防御+{round(v_def * 100, 1):g}%" if v_def <= 5 else f"友方防御+{v_def:g}")
        if au_params:
            au_params["kind"] = "ALLY_ASPD" if ("attackSpeed" in au_params and "atkPct" not in au_params) else "ALLY_ATK"
            label = " / ".join(au_bits)
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "BUFF_AURA",
                label, f"{name_zh}：{label}", au_params, au_keys,
                on_trigger="passive", rng_risk=rng_risk,
                tags=["光环", "增益", "拐"],
            ))

    # 15. DAMAGE_HIT (爆发打击 — 仅对技能或明确攻击倍率/真伤生效)
    if scope == "skill" and (
        any(k in bb for k in ("atk", "atk_scale", "attack@atk_scale", "attack@atk_scale_s1", "attack@atk_scale_s2", "attack@atk_scale_s3", "damage_scale"))
        or re.search(r"真实伤害|法术伤害|物理伤害|攻击力\+|连击|连发", desc)
    ):
        dmg_type = "TRUE" if "真实伤害" in desc else ("ARTS" if ("法术伤害" in desc or profession == "CASTER") else "PHYSICAL")
        k_scale, v_scale = first_bb(bb, ("atk_scale", "attack@atk_scale", "attack@atk_scale_s3", "attack@atk_scale_s2", "attack@atk_scale_s1", "damage_scale"))
        k_atk, v_atk = first_bb(bb, ("atk", "e_atk"))
        k_tgt, v_tgt = first_bb(bb, ("max_target", "attack@max_target", "attack@max_target_s2"))
        k_times, v_times = first_bb(bb, ("times", "attack@times"))
        dmg_params: dict[str, Any] = {"damageType": dmg_type}
        dmg_keys: list[str] = []
        dmg_bits: list[str] = []
        if k_scale and v_scale is not None and v_scale > 0:
            dmg_params["atkScale"] = round(v_scale, 4)
            dmg_keys.append(k_scale)
            dmg_bits.append(f"{round(v_scale * 100, 1):g}%倍率")
        if k_atk and v_atk is not None and v_atk > 0:
            dmg_params["atkPct"] = round(v_atk, 4)
            dmg_keys.append(k_atk)
            dmg_bits.append(f"攻击+{round(v_atk * 100, 1):g}%")
        if k_tgt and v_tgt is not None and v_tgt > 1:
            dmg_params["maxTargets"] = int(round(v_tgt))
            dmg_keys.append(k_tgt)
            dmg_bits.append(f"{int(round(v_tgt))}目标")
        if k_times and v_times is not None and v_times > 1:
            dmg_params["hits"] = int(round(v_times))
            dmg_keys.append(k_times)
            dmg_bits.append(f"{int(round(v_times))}连击")
        if dmg_bits or dmg_type == "TRUE":
            dt_zh = {"TRUE": "真伤", "ARTS": "法伤", "PHYSICAL": "物伤"}[dmg_type]
            label = f"{dt_zh} " + (" / ".join(dmg_bits) if dmg_bits else "爆发")
            tags = ["爆发", "输出"] + (["真伤", "破甲"] if dmg_type == "TRUE" else ([dt_zh]))
            if dmg_params.get("maxTargets", 1) >= 2:
                tags.append("多目标")
            out.append(make_prim(
                char_id, scope, scope_id, skill_index, "DAMAGE_HIT",
                label, f"{name_zh}：{label}", dmg_params, dmg_keys,
                on_trigger="activate" if duration <= 0 else "hit",
                rng_risk=rng_risk, tags=tags,
            ))

    # 16. Honest fallback CUSTOM_NOTE if nothing structured was extracted from non-trivial text
    if not out and desc and len(desc) >= 4 and desc != "？？？？？":
        short = desc[:72] + ("…" if len(desc) > 72 else "")
        out.append(make_prim(
            char_id, scope, scope_id, skill_index, "CUSTOM_NOTE",
            f"机制备注 · {name_zh or scope}",
            short,
            {"noteZh": short, "needsReview": True},
            list(bb.keys())[:8],
            on_trigger="passive",
            rng_risk=rng_risk,
            tags=["特殊机制"],
        ))

    return out


def compile_enemy_mechanic_tag(row: sqlite3.Row) -> dict[str, Any]:
    enemy_id = row["enemy_id"]
    name_zh = row["name_zh"] or enemy_id
    level = str(row["enemy_level"] or "NORMAL").upper()
    mass = int(row["mass_level"] or 0)
    taunt = int(row["taunt_level"] or 0)
    imm = safe_json(row["immunities_json"], {}) or {}
    meta = safe_json(row["combat_meta_json"], {}) or {}
    lv_stats = safe_json(row["levels_stats_json"], []) or []
    attrs = (lv_stats[0].get("attributes") if lv_stats and isinstance(lv_stats[0], dict) else {}) or {}

    ability_texts = [
        strip_markup(item.get("text", ""))
        for item in (meta.get("abilityList") or [])
        if isinstance(item, dict) and item.get("text")
    ]
    full_text = "；".join(t for t in ability_texts if t)

    immunities_zh: list[str] = []
    for key, zh in IMMUNITY_ZH_MAP:
        if imm.get(key) is True or imm.get(f"{key}Immune") is True:
            immunities_zh.append(zh)

    tags: list[str] = []
    threat_flags: dict[str, Any] = {}

    if level == "BOSS":
        tags.append("领袖")
    elif level == "ELITE":
        tags.append("精英")

    apply_way = str(meta.get("applyWay") or "").upper()
    motion = str(meta.get("motion") or "WALK").upper()
    rng_rad = float(meta.get("rangeRadius") or 0.0)
    if motion == "FLY":
        tags.append("飞行单位")
        threat_flags["flying"] = True
    if apply_way == "RANGED" or rng_rad >= 1.2:
        tags.append("远程")
        if rng_rad >= 3.5:
            tags.append(f"超远射程({rng_rad:g}格)")
            threat_flags["longRange"] = round(rng_rad, 2)
    elif apply_way == "MELEE":
        tags.append("近战")

    dmg_types = meta.get("damageType") or []
    if "MAGIC" in dmg_types or "ARTS" in dmg_types:
        tags.append("法术攻击")
    if "TRUE" in dmg_types:
        tags.append("真实伤害")
        threat_flags["trueDamage"] = True

    def_val = float(attrs.get("def") or 0)
    res_val = float(attrs.get("magicResistance") or 0)
    if def_val >= 1000:
        tags.append("高护甲")
        threat_flags["highDef"] = int(round(def_val))
    if res_val >= 50:
        tags.append("高法抗")
        threat_flags["highRes"] = round(res_val, 1)
    if mass >= 4:
        tags.append(f"高重量({mass})")
        threat_flags["heavy"] = mass
    if taunt != 0:
        tags.append(f"嘲讽({taunt:+d})")

    # Keyword-based mechanic tags from official abilityList
    kw_rules: list[tuple[str, str, str]] = [
        (r"隐匿|迷彩", "隐匿/迷彩", "stealth"),
        (r"第二形态|重生|复活|形态切换|锁血|无敌", "多阶段/无敌", "multiPhase"),
        (r"自爆|倒下时.*伤害|死亡时.*爆炸", "亡语自爆", "deathBurst"),
        (r"元素损伤|凋亡|灼燃|神经|侵蚀|爆裂", "元素损伤", "elementDamage"),
        (r"防御力降低|法术抗性降低|破甲", "削弱我方", "debuffsAllies"),
        (r"无法被阻挡|不可阻挡", "不可阻挡", "unblockable"),
        (r"晕眩|冻结|沉睡|麻痹|战栗|恐惧", "控场威胁", "controlsAllies"),
        (r"护盾|屏障|抵挡", "护盾/抵挡", "hasShield"),
        (r"召唤|分身|产生", "召唤单位", "summons"),
        (r"反伤|反弹", "反伤", "reflect"),
    ]
    for pat, tag_zh, flag_key in kw_rules:
        if re.search(pat, full_text):
            tags.append(tag_zh)
            threat_flags[flag_key] = True

    # Include top immunity badges directly in tags for fast search
    for iz in immunities_zh[:4]:
        tags.append(iz)

    dedup_tags = list(dict.fromkeys(tags))
    summary = " · ".join(dedup_tags[:6])
    if full_text:
        short_ab = full_text[:90] + ("…" if len(full_text) > 90 else "")
        summary = f"{summary}｜{short_ab}" if summary else short_ab

    rec = {
        "enemyId": enemy_id,
        "nameZh": name_zh,
        "tags": dedup_tags,
        "immunitiesZh": immunities_zh,
        "threatFlags": threat_flags,
        "summaryZh": summary,
    }
    rec["contentHash"] = hashlib.sha1(json.dumps(rec, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()[:16]
    return rec


def validate_llm_draft_entry(
    draft: dict[str, Any],
    bb_lookup: dict[tuple[str, str], dict[str, float]],
) -> tuple[bool, list[str], dict[str, Any] | None]:
    """Strict gate for AI-authored `llm_draft` primitive supplements."""
    errors: list[str] = []
    if not isinstance(draft, dict):
        return False, ["draft must be a dict"], None
    char_id = str(draft.get("charId") or "").strip()
    scope = str(draft.get("scope") or "skill").strip()
    scope_id = str(draft.get("scopeId") or "").strip()
    raw_prim = str(draft.get("primitive") or draft.get("primitiveZh") or "").strip()
    prim = raw_prim if raw_prim in PRIMITIVE_ZH else ZH_TO_PRIMITIVE.get(raw_prim, "")
    if not char_id:
        errors.append("missing charId")
    if not scope_id:
        errors.append("missing scopeId")
    if not prim:
        errors.append(f"unknown primitive: {raw_prim}")
    params = draft.get("params") if isinstance(draft.get("params"), dict) else {}
    bb_keys = [str(k) for k in (draft.get("bbKeys") or []) if k]

    # Traceability check against official blackboard for non-CUSTOM_NOTE drafts
    if prim and prim != "CUSTOM_NOTE":
        official_bb = bb_lookup.get((char_id, scope_id), {})
        if not bb_keys:
            errors.append(f"{char_id}/{scope_id}: llm_draft must provide official bbKeys")
        else:
            missing = [k for k in bb_keys if k not in official_bb]
            if missing:
                errors.append(f"{char_id}/{scope_id}: bbKeys not in official blackboard: {missing}")
            else:
                bb_vals = [abs(official_bb[k]) for k in bb_keys]
                check_fields = (
                    "atkScale", "atkPct", "defShredPct", "defShredFlat",
                    "resShredPct", "resShredFlat", "fragile", "weaken",
                    "dmgAmp", "durationSec", "amount", "total", "ammo",
                    "spAmount", "sanctuary", "undyingSec",
                )
                for cf in check_fields:
                    if cf not in params or not isinstance(params[cf], (int, float)):
                        continue
                    v = abs(float(params[cf]))
                    ok = any(
                        abs(bv - v) <= 1e-3
                        or abs(bv * 100 - v) <= 1e-2
                        or abs(bv / 100 - v) <= 1e-4
                        or abs(abs(1.0 - bv) - v) <= 1e-3
                        for bv in bb_vals
                    )
                    if not ok:
                        errors.append(f"{char_id}/{scope_id}: param {cf}={params[cf]} cannot be traced to official bb {bb_vals}")

    if errors:
        return False, errors, None

    rec = make_prim(
        char_id=char_id,
        scope=scope,
        scope_id=scope_id,
        skill_index=int(draft.get("skillIndex") or 0),
        primitive=prim,
        label_zh=str(draft.get("labelZh") or PRIMITIVE_ZH[prim]),
        summary_zh=str(draft.get("summaryZh") or draft.get("labelZh") or PRIMITIVE_ZH[prim]),
        params=params,
        bb_keys=bb_keys,
        on_trigger=str(draft.get("on") or "activate"),
        source="llm_draft",
        rng_risk=draft.get("rngRisk"),
        tags=list(draft.get("tags") or []),
    )
    return True, [], rec


def compile_all_primitives(
    db_path: Path | str,
    *,
    llm_drafts: list[dict[str, Any]] | None = None,
    write_db: bool = True,
) -> dict[str, Any]:
    """Compile primitives for all operators & mechanic tags for all enemies in `db_path`."""
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        ops = conn.execute(
            "SELECT char_id, name_zh, profession, sub_profession_id, rarity, combat_meta_json FROM operators ORDER BY char_id"
        ).fetchall()
        skills_rows = conn.execute(
            "SELECT skill_id, char_id, skill_index, name_zh, sp_type, skill_type, levels_json FROM operator_skills ORDER BY char_id, skill_index"
        ).fetchall()
        talents_rows = conn.execute(
            "SELECT char_id, talent_index, name_zh, candidates_json FROM operator_talents ORDER BY char_id, talent_index"
        ).fetchall()
        modules_rows = conn.execute(
            "SELECT equip_id, char_id, name_zh, type_name, module_branch, is_contract_valid, phases_json "
            "FROM operator_modules WHERE is_contract_valid = 1 ORDER BY char_id, equip_id"
        ).fetchall()
        enemies_rows = conn.execute(
            "SELECT enemy_id, name_zh, enemy_level, mass_level, taunt_level, immunities_json, levels_stats_json, combat_meta_json FROM enemies ORDER BY enemy_id"
        ).fetchall()

        op_by_id = {r["char_id"]: r for r in ops}
        all_primitives: list[dict[str, Any]] = []
        bb_lookup: dict[tuple[str, str], dict[str, float]] = {}

        ops_with_rule_prims: set[str] = set()
        skills_with_structured: set[str] = set()

        # 1. Skills (958)
        for sr in skills_rows:
            char_id = sr["char_id"]
            op = op_by_id.get(char_id)
            if not op:
                continue
            levels = safe_json(sr["levels_json"], []) or []
            top_lv = levels[-1] if levels else {}
            bb = bb_to_dict(top_lv.get("blackboard") if isinstance(top_lv, dict) else [])
            bb_lookup[(char_id, sr["skill_id"])] = bb
            dur = float(top_lv.get("duration") or 0.0) if isinstance(top_lv, dict) else 0.0
            desc = str(top_lv.get("description") or "") if isinstance(top_lv, dict) else ""
            # Check override_token_key in combat_meta_json
            cmeta = safe_json(op["combat_meta_json"], {}) or {}
            token_key = None
            for sk_meta in (cmeta.get("skills") or []):
                if isinstance(sk_meta, dict) and sk_meta.get("skillId") == sr["skill_id"]:
                    token_key = sk_meta.get("overrideTokenKey")
                    break

            compiled = compile_text_and_bb_primitives(
                char_id=char_id,
                profession=str(op["profession"] or ""),
                sub_profession=str(op["sub_profession_id"] or ""),
                scope="skill",
                scope_id=sr["skill_id"],
                skill_index=int(sr["skill_index"] or 1),
                name_zh=sr["name_zh"] or sr["skill_id"],
                desc_raw=desc,
                bb=bb,
                duration=dur,
                sp_type=str(sr["sp_type"] or ""),
                skill_type=str(sr["skill_type"] or ""),
                token_key=token_key,
            )
            all_primitives.extend(compiled)
            if any(p["primitive"] != "CUSTOM_NOTE" for p in compiled):
                ops_with_rule_prims.add(char_id)
                skills_with_structured.add(sr["skill_id"])

        # 2. Talents (678)
        for tr in talents_rows:
            char_id = tr["char_id"]
            op = op_by_id.get(char_id)
            if not op:
                continue
            cands = safe_json(tr["candidates_json"], []) or []
            top_cand = None
            for c in reversed(cands):
                if isinstance(c, dict) and not c.get("is_hide_talent"):
                    top_cand = c
                    break
            if not top_cand and cands:
                top_cand = cands[-1] if isinstance(cands[-1], dict) else {}
            if not top_cand:
                continue
            bb = bb_to_dict(top_cand.get("blackboard") or [])
            scope_id = f"talent_{int(tr['talent_index']) + 1}"
            bb_lookup[(char_id, scope_id)] = bb
            compiled = compile_text_and_bb_primitives(
                char_id=char_id,
                profession=str(op["profession"] or ""),
                sub_profession=str(op["sub_profession_id"] or ""),
                scope="talent",
                scope_id=scope_id,
                skill_index=0,
                name_zh=str(top_cand.get("name") or tr["name_zh"] or scope_id),
                desc_raw=str(top_cand.get("description") or ""),
                bb=bb,
                token_key=top_cand.get("token_key"),
            )
            all_primitives.extend(compiled)
            if any(p["primitive"] != "CUSTOM_NOTE" for p in compiled):
                ops_with_rule_prims.add(char_id)

        # 3. Contract-valid Modules ONLY (X / Y / Δ; strictly excludes ISW-/RA-/SO- α/β & ORIGINAL)
        for mr in modules_rows:
            char_id = mr["char_id"]
            op = op_by_id.get(char_id)
            if not op:
                continue
            branch = mr["module_branch"] or ""
            branch_tag = f"模组{branch}" if branch else "模组"
            phases = safe_json(mr["phases_json"], []) or []
            if not phases:
                continue
            top_phase = phases[-1] if isinstance(phases[-1], dict) else {}
            parts = top_phase.get("parts") or []
            merged_bb: dict[str, float] = {}
            desc_chunks: list[str] = []
            for part in parts:
                if not isinstance(part, dict):
                    continue
                for tc in (part.get("trait_candidates") or []):
                    if isinstance(tc, dict):
                        merged_bb.update(bb_to_dict(tc.get("blackboard") or []))
                        txt = tc.get("additional_description") or tc.get("description") or ""
                        if txt:
                            desc_chunks.append(str(txt))
                for tl in (part.get("talent_candidates") or []):
                    if isinstance(tl, dict):
                        merged_bb.update(bb_to_dict(tl.get("blackboard") or []))
                        txt = tl.get("upgrade_description") or tl.get("description") or ""
                        if txt:
                            desc_chunks.append(str(txt))
            if not desc_chunks:
                continue
            bb_lookup[(char_id, mr["equip_id"])] = merged_bb
            compiled = compile_text_and_bb_primitives(
                char_id=char_id,
                profession=str(op["profession"] or ""),
                sub_profession=str(op["sub_profession_id"] or ""),
                scope="module",
                scope_id=mr["equip_id"],
                skill_index=0,
                name_zh=f"[{branch_tag}] {mr['name_zh'] or mr['equip_id']}",
                desc_raw="；".join(desc_chunks),
                bb=merged_bb,
            )
            # Only retain structured module primitives (skip noisy duplicate CUSTOM_NOTE on vanilla trait text)
            structured_mod = []
            for p in compiled:
                if p["primitive"] == "CUSTOM_NOTE":
                    continue
                if branch:
                    p["labelZh"] = f"[{branch_tag}] {p['labelZh']}"
                    if branch_tag not in p["tags"]:
                        p["tags"] = sorted(set(p["tags"] + [branch_tag]))
                structured_mod.append(p)
            all_primitives.extend(structured_mod)
            if structured_mod:
                ops_with_rule_prims.add(char_id)

        # 4. Validate & merge optional AI `llm_draft` supplements through strict gate
        draft_accepted = 0
        draft_rejected: list[dict[str, Any]] = []
        for idx, draft in enumerate(llm_drafts or []):
            ok, errs, rec = validate_llm_draft_entry(draft, bb_lookup)
            if ok and rec is not None:
                all_primitives.append(rec)
                draft_accepted += 1
            else:
                draft_rejected.append({"index": idx, "errors": errs})

        # 5. Compile Enemy Mechanic Tags (2254)
        enemy_tags = [compile_enemy_mechanic_tag(er) for er in enemies_rows]

        # 6. Persist into SQLite DB if requested
        if write_db:
            conn.executescript(PRIMITIVES_SCHEMA_SQL)
            conn.execute("DELETE FROM operator_primitives")
            conn.executemany(
                """
                INSERT INTO operator_primitives (
                    char_id, scope, scope_id, skill_index,
                    primitive, primitive_zh, label_zh, summary_zh,
                    on_trigger, params_json, bb_keys_json, source,
                    rng_risk_json, tags_json, content_hash
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        p["charId"], p["scope"], p["scopeId"], p["skillIndex"],
                        p["primitive"], p["primitiveZh"], p["labelZh"], p["summaryZh"],
                        p["on"],
                        json.dumps(p["params"], ensure_ascii=False, sort_keys=True),
                        json.dumps(p["bbKeys"], ensure_ascii=False),
                        p["source"],
                        json.dumps(p["rngRisk"], ensure_ascii=False) if p["rngRisk"] else None,
                        json.dumps(p["tags"], ensure_ascii=False),
                        p["contentHash"],
                    )
                    for p in all_primitives
                ],
            )
            conn.execute("DELETE FROM enemy_mechanic_tags")
            conn.executemany(
                """
                INSERT INTO enemy_mechanic_tags (
                    enemy_id, tags_json, summary_zh, immunities_zh_json, threat_flags_json, content_hash
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                [
                    (
                        e["enemyId"],
                        json.dumps(e["tags"], ensure_ascii=False),
                        e["summaryZh"],
                        json.dumps(e["immunitiesZh"], ensure_ascii=False),
                        json.dumps(e["threatFlags"], ensure_ascii=False, sort_keys=True),
                        e["contentHash"],
                    )
                    for e in enemy_tags
                ],
            )
            conn.executemany(
                "INSERT OR REPLACE INTO client_meta(key, value) VALUES(?, ?)",
                [
                    ("primitives_schema_version", "1"),
                    ("operator_primitives_count", str(len(all_primitives))),
                    ("enemy_mechanic_tags_count", str(len(enemy_tags))),
                ],
            )
            conn.commit()

        by_code: dict[str, int] = {}
        rng_count = 0
        for p in all_primitives:
            by_code[p["primitive"]] = by_code.get(p["primitive"], 0) + 1
            if p.get("rngRisk"):
                rng_count += 1

        return {
            "ok": True,
            "dbPath": str(db_path),
            "written": write_db,
            "operatorsTotal": len(ops),
            "operatorsCoveredStructured": len(ops_with_rule_prims),
            "operatorCoveragePct": round(100.0 * len(ops_with_rule_prims) / max(1, len(ops)), 2),
            "skillsTotal": len(skills_rows),
            "skillsCoveredStructured": len(skills_with_structured),
            "skillCoveragePct": round(100.0 * len(skills_with_structured) / max(1, len(skills_rows)), 2),
            "talentsTotal": len(talents_rows),
            "modulesTotal": len(modules_rows),
            "primitivesTotal": len(all_primitives),
            "primitivesByCode": dict(sorted(by_code.items(), key=lambda kv: -kv[1])),
            "rngRiskPrimitives": rng_count,
            "llmDraftsAccepted": draft_accepted,
            "llmDraftsRejected": draft_rejected,
            "enemyTagsTotal": len(enemy_tags),
            "primitives": all_primitives,
            "enemyTags": enemy_tags,
        }
    finally:
        conn.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Compile bilingual operator simulation primitives & enemy mechanic tags.")
    parser.add_argument("--db", default="studio/resources/akmujica_client.db", help="Target akmujica_client.db SQLite file")
    parser.add_argument("--llm-drafts", default=None, help="Optional JSON file containing AI llm_draft supplements")
    parser.add_argument("--export-json", default=None, help="Optional JSON path to dump compiled primitives summary")
    parser.add_argument("--dry-run", action="store_true", help="Compile & report without modifying the SQLite database")
    args = parser.parse_args(argv)

    drafts = None
    if args.llm_drafts:
        drafts = json.loads(Path(args.llm_drafts).read_text(encoding="utf-8"))
        if isinstance(drafts, dict) and "operatorPrimitives" in drafts:
            drafts = drafts["operatorPrimitives"]

    report = compile_all_primitives(args.db, llm_drafts=drafts, write_db=not args.dry_run)
    slim = {k: v for k, v in report.items() if k not in ("primitives", "enemyTags")}
    if args.export_json:
        Path(args.export_json).write_text(json.dumps(slim, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(slim, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
