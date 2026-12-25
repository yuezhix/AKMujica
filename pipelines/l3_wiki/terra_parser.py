"""Terra Wiki (arknights.wiki.gg) Wikitext parser -> entity_mechanics (L3_terra) + entity_aliases (English).

Only ``Notes`` / ``Mechanics`` / ``Trivia`` sections (and their sub-sections) are mined. Each list item / line becomes
one mechanic row mounted on ``(entity_type, entity_id, sub_id)`` where sub_id comes from a sub-heading
("Skill 2", "Second talent", "Module X", "Phase 2") or a line prefix ("S2:", "Skill 3 -"). English deterministic
keyword rules are applied first, followed by the shared Chinese glossary rules. Content is CC BY-SA 4.0.
"""

from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping

import mwparserfromhell
from mwparserfromhell.nodes import Heading, Template

from akmujica.config import load_upstreams
from akmujica.hashing import make_mech_id
from akmujica.models import EntityMechanicRecord
from pipelines.l2_assets.frames import deprecate_stale_mechanics, upsert_entity_mechanic
from pipelines.l3_wiki.client import TERRA_SOURCE_TYPE
from pipelines.l3_wiki.prts_parser import (
    CompiledRule,
    EntityLookup,
    apply_extraction_rules,
    build_default_entity_lookup,
    clean_text,
    compile_pattern_rules,
    context_from_heading,
    latest_raw_documents,
    load_prts_rules,
    normalize_template_name,
    render_plain,
    resolve_entity,
)

TERRA_SOURCE_LAYER = "L3_terra"
TERRA_LICENSE = "CC BY-SA 4.0"
DEFAULT_TERRA_PAGE_URL = "https://arknights.wiki.gg/wiki/{title}"
TARGET_SECTIONS = ("notes", "mechanics", "trivia")
_SECTION_RE = re.compile(r"\b(notes?|mechanics?|trivia)\b", re.IGNORECASE)
_LIST_MARKER_RE = re.compile(r"^[\s*#:;]+")
_BUG_RE = re.compile(r"\bbug\b|\bglitch\b|\bexploit\b", re.IGNORECASE)
_ORD = {"first": 1, "second": 2, "third": 3, "1st": 1, "2nd": 2, "3rd": 3}

_SECTION_KIND = {"notes": "edge_interaction", "mechanics": "formal_mechanic", "trivia": "edge_interaction"}
_SECTION_CONFIDENCE = {"notes": 0.7, "mechanics": 0.75, "trivia": 0.5}

ENGLISH_PATTERNS: tuple[dict[str, Any], ...] = (
    {"pattern": r"direct(?:ly)?[ -]multipl", "tag": "直接乘算", "mechanic_code": "CALC_DIRECT_MUL", "params": {"calc_type": "direct_mul"}},
    {"pattern": r"final (?:damage )?multipl|separate multiplier|independent multiplier", "tag": "最终乘算", "mechanic_code": "CALC_FINAL_MUL", "params": {"calc_type": "final_mul"}},
    {"pattern": r"banker'?s rounding|round(?:ed|s)? half to even", "tag": "银行家舍入", "mechanic_code": "CALC_ROUND_HALF_EVEN", "params": {"rounding": "half_to_even"}},
    {"pattern": r"snapshot", "tag": "锁面板", "mechanic_code": "SNAPSHOT_PANEL", "params": {"snapshot": True}},
    {"pattern": r"(?:persist|remain)s? (?:even )?after (?:the operator )?(?:is )?(?:retreat|defeat|dies)", "tag": "脱手", "mechanic_code": "PERSISTENT_SKILL", "params": {"persistent": True}},
    {"pattern": r"cannot be silenced|unaffected by silence|not affected by silence|ignores silence", "tag": "不可沉默", "mechanic_code": "STATUS_SILENCE", "params": {"silenceable": False}},
    {"pattern": r"can be silenced|affected by silence|is silenceable", "tag": "可沉默", "mechanic_code": "STATUS_SILENCE", "params": {"silenceable": True}},
    {"pattern": r"sp lock|does not (?:recover|regenerate) sp|cannot (?:gain|recover) sp", "tag": "技力锁", "mechanic_code": "SP_LOCKOUT", "params": {"sp_lockout": True}},
    {"pattern": r"\btaunt", "tag": "嘲讽权重", "mechanic_code": "TARGET_TAUNT", "params": {"affects_taunt": True}},
    {"pattern": r"\bweight\b|\bshift(?:s|ing)?\b|\bpush|\bpull", "tag": "重量位移", "mechanic_code": "SHIFT_WEIGHT_FORCE", "params": {"affects_weight_or_shift": True}},
    {"pattern": r"\bammo\b|ammunition|manually (?:end|stop|deactivat)", "tag": "弹药机制", "mechanic_code": "AMMO_MECHANIC", "params": {"uses_ammo": True}},
    {"pattern": r"overcharge|overload", "tag": "蓄力过载", "mechanic_code": "OVERLOAD_CHARGE", "params": {"charge_or_overload": True}},
    {"pattern": r"necrosis", "tag": "凋亡损伤", "mechanic_code": "ELEM_NECROSIS", "params": {"element_type": "necrosis"}},
    {"pattern": r"\bburn (?:damage|burst|elemental)|\bburn\b", "tag": "灼燃损伤", "mechanic_code": "ELEM_BURN", "params": {"element_type": "burn"}},
    {"pattern": r"levitat", "tag": "浮空", "mechanic_code": "STATUS_LEVITATE", "params": {"status": "LEVITATE"}},
    {"pattern": r"camouflag", "tag": "迷彩", "mechanic_code": "STATUS_CAMOUFLAGE", "params": {"status": "CAMOUFLAGE"}},
    {"pattern": r"invisib|stealth", "tag": "隐匿", "mechanic_code": "STATUS_INVISIBLE", "params": {"status": "INVISIBLE"}},
    {"pattern": r"invulnerab|cannot drop below|hp lock", "tag": "无敌锁血", "mechanic_code": "SHIELD_BARRIER_ORDER", "params": {"invulnerable_or_hp_lock": True}},
    {"pattern": r"\bsummon|inherit", "tag": "召唤物继承", "mechanic_code": "SUMMON_INHERIT", "params": {"summon_related": True}},
    {"pattern": r"\bframes?\b|wind-?up|attack interval|backswing", "tag": "帧数攻速", "mechanic_code": "FRAME_30FPS_ASPD", "params": {"frame_timing": True}},
)

_EN_HEADING_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"\bskill\s*([123])\b|\bS([123])\b|\b(first|second|third|1st|2nd|3rd)\s+skill\b", re.I), "skill"),
    (re.compile(r"\btalent\s*([12])\b|\b(first|second|1st|2nd)\s+talent\b", re.I), "talent"),
    (re.compile(r"\bmodule\s*([XYΔ])\b|(?<![A-Za-z])([XYΔ])[ -]module\b|\b[A-Z]{3}-([XYΔ])\b", re.I), "module"),
    (re.compile(r"\bphase\s*([1-5])\b|\b(first|second|third)\s+phase\b", re.I), "phase"),
)
_LINE_PREFIX_RE = re.compile(
    r"^(?:skill\s*(?P<skill>[123])|S(?P<s>[123])|talent\s*(?P<talent>[12])|T(?P<t>[12])|module\s*(?P<module>[XYΔ])|phase\s*(?P<phase>[1-5]))\s*[:：\-–—]\s*",
    re.I,
)

_ALIAS_KEYS: dict[str, str] = {
    "name": "official_en", "en_name": "official_en", "name_en": "official_en", "english_name": "official_en",
    "enname": "official_en", "cn_name": "official_zh", "name_cn": "official_zh", "zh_name": "official_zh",
    "cnname": "official_zh", "jp_name": "official_jp", "name_jp": "official_jp", "ja_name": "official_jp",
    "jpname": "official_jp", "kr_name": "official_kr", "name_kr": "official_kr", "ko_name": "official_kr",
    "krname": "official_kr", "alias": "slang", "aliases": "slang", "othernames": "slang", "other_names": "slang",
}


def _token_to_int(token: str) -> int:
    return _ORD.get(token.lower(), None) or int(token)


def terra_context_from_heading(title: str) -> str | None:
    text = clean_text(title)
    for regex, kind in _EN_HEADING_RULES:
        m = regex.search(text)
        if m:
            token = next(g for g in m.groups() if g)
            if kind == "module":
                return f"module_{'delta' if token in ('Δ', 'δ') else token.lower()}"
            return f"{kind}_{_token_to_int(token)}"
    return context_from_heading(text)


@dataclass
class TerraParseResult:
    entity_type: str
    entity_id: str
    page_title: str
    rev_id: str
    source_url: str | None
    items: list[dict[str, Any]] = field(default_factory=list)  # {"section","sub_id","text"}
    aliases: list[tuple[str, str]] = field(default_factory=list)  # (alias, alias_type)
    mechanics: list[EntityMechanicRecord] = field(default_factory=list)


def terra_page_url(title: str) -> str:
    try:
        template = load_upstreams().get("l3_wiki", {}).get("terra", {}).get("page_url_template")
    except Exception:  # pragma: no cover
        template = None
    return (template or DEFAULT_TERRA_PAGE_URL).format(title=title.replace(" ", "_"))


def _terra_rules() -> tuple[CompiledRule, ...]:
    return compile_pattern_rules(ENGLISH_PATTERNS, flags=re.IGNORECASE) + tuple(load_prts_rules().patterns)


def extract_terra_aliases(wikitext: str, page_title: str) -> list[tuple[str, str]]:
    """English (and other official) names from the page title and infobox-like template parameters."""
    aliases: list[tuple[str, str]] = []

    def add(alias: str, alias_type: str) -> None:
        a = clean_text(alias)
        if a and (a, alias_type) not in aliases and all(a != x for x, _ in aliases):
            aliases.append((a, alias_type))

    if page_title:
        add(page_title.replace("_", " "), "official_en")
    code = mwparserfromhell.parse(wikitext or "")
    for t in code.filter_templates(recursive=True):
        name = normalize_template_name(t.name).lower()
        if "infobox" not in name and name not in ("operator", "enemy", "character", "operator info", "enemy info"):
            continue
        for p in t.params:
            if not p.showkey:
                continue
            key = clean_text(str(p.name)).lower().replace(" ", "_")
            alias_type = _ALIAS_KEYS.get(key)
            if not alias_type:
                continue
            value = clean_text(render_plain(p.value))
            if not value:
                continue
            parts = re.split(r"[,;/、，]", value) if alias_type == "slang" else [value]
            for part in parts:
                add(part, alias_type)
    return aliases


def parse_terra_wikitext(
    wikitext: str,
    entity_type: str,
    entity_id: str,
    page_title: str,
    rev_id: str | int,
    *,
    source_url: str | None = None,
    discovered_version: str | None = None,
) -> TerraParseResult:
    code = mwparserfromhell.parse(wikitext or "")
    result = TerraParseResult(
        entity_type=entity_type,
        entity_id=entity_id,
        page_title=page_title,
        rev_id=str(rev_id),
        source_url=source_url or terra_page_url(page_title),
    )
    stack: list[tuple[int, str | None, str | None]] = []  # (level, section_kind, sub_ctx)
    section: str | None = None
    ctx = "general"
    chunk: list[Any] = []
    seen: set[tuple[str, str, str]] = set()

    def flush() -> None:
        if not chunk or section is None:
            chunk.clear()
            return
        text = "".join(render_plain(n) for n in chunk)
        for line in text.split("\n"):
            body = clean_text(_LIST_MARKER_RE.sub("", line))
            if len(body) < 4:
                continue
            sub = ctx
            m = _LINE_PREFIX_RE.match(body)
            if m:
                g = m.groupdict()
                if g["skill"] or g["s"]:
                    sub = f"skill_{g['skill'] or g['s']}"
                elif g["talent"] or g["t"]:
                    sub = f"talent_{g['talent'] or g['t']}"
                elif g["module"]:
                    tok = g["module"]
                    sub = f"module_{'delta' if tok in ('Δ', 'δ') else tok.lower()}"
                elif g["phase"]:
                    sub = f"phase_{g['phase']}"
            key = (section, sub, body)
            if key in seen:
                continue
            seen.add(key)
            result.items.append({"section": section, "sub_id": sub, "text": body})
        chunk.clear()

    for node in code.nodes:
        if isinstance(node, Heading):
            flush()
            title = clean_text(render_plain(node.title))
            sm = _SECTION_RE.search(title)
            kind = sm.group(1).lower().rstrip("s") if sm else None
            kind = {"note": "notes", "mechanic": "mechanics", "trivia": "trivia", "trivi": "trivia"}.get(kind or "", kind)
            while stack and stack[-1][0] >= node.level:
                stack.pop()
            stack.append((node.level, kind, terra_context_from_heading(title)))
            section = next((k for _, k, _ in reversed(stack) if k), None)
            ctx = next((c for _, _, c in reversed(stack) if c), "general")
            continue
        if isinstance(node, Template) and section is None:
            continue
        chunk.append(node)
    flush()

    rules = _terra_rules()
    for item in result.items:
        matched = apply_extraction_rules(item["text"], rules)
        sec = item["section"]
        kind = "exploit_bug" if _BUG_RE.search(item["text"]) else _SECTION_KIND.get(sec, "edge_interaction")
        result.mechanics.append(
            EntityMechanicRecord(
                mech_id=make_mech_id(entity_type, entity_id, item["sub_id"], TERRA_SOURCE_LAYER, f"{sec}|{item['text']}"),
                entity_type=entity_type,  # type: ignore[arg-type]
                entity_id=entity_id,
                sub_id=item["sub_id"],
                mechanic_code=matched["mechanic_code"],
                mechanic_kind=kind,  # type: ignore[arg-type]
                tags=matched["tags"],
                structured_params={
                    **matched["params"],
                    "section": sec,
                    "matched_codes": matched["matched_codes"],
                    "language": "en",
                    "license": TERRA_LICENSE,
                    "page_title": page_title,
                },
                summary_zh=item["text"],
                raw_excerpt=item["text"],
                source_layer=TERRA_SOURCE_LAYER,  # type: ignore[arg-type]
                source_url=result.source_url,
                source_revid=result.rev_id,
                discovered_version=discovered_version,
                confidence=_SECTION_CONFIDENCE.get(sec, 0.6),
                verification_status="auto_parsed",
            )
        )
    result.aliases = extract_terra_aliases(wikitext, page_title)
    return result


def write_terra_result(conn: sqlite3.Connection, result: TerraParseResult, deprecate_stale: bool = True) -> dict[str, int]:
    ids = [upsert_entity_mechanic(conn, rec) for rec in result.mechanics]
    deprecated = 0
    if deprecate_stale:
        deprecated = deprecate_stale_mechanics(
            conn, result.entity_type, result.entity_id, TERRA_SOURCE_LAYER, ids, source_url=result.source_url
        )
    aliases_added = 0
    for alias, alias_type in result.aliases:
        cur = conn.execute(
            """INSERT OR IGNORE INTO entity_aliases (entity_type, entity_id, alias, alias_type)
               VALUES (?, ?, ?, ?)""",
            (result.entity_type, result.entity_id, alias, alias_type),
        )
        aliases_added += int(cur.rowcount or 0)
    return {"written": len(ids), "deprecated": deprecated, "aliases_added": aliases_added}


def ingest_terra_page(
    conn: sqlite3.Connection,
    wikitext: str,
    entity_type: str,
    entity_id: str,
    page_title: str,
    rev_id: str | int,
    **kwargs: Any,
) -> TerraParseResult:
    result = parse_terra_wikitext(wikitext, entity_type, entity_id, page_title, rev_id, **kwargs)
    write_terra_result(conn, result)
    return result


def reparse_raw_terra_documents(
    conn: sqlite3.Connection,
    entity_lookup: EntityLookup | None = None,
    source_types: Iterable[str] = (TERRA_SOURCE_TYPE,),
) -> dict[str, Any]:
    """Offline recomputation of L3_terra mechanics + aliases from raw_documents."""
    default_index: Mapping[str, list[tuple[str, str]]] = (
        build_default_entity_lookup(conn, language="en") if entity_lookup is None else {}
    )
    stats: dict[str, Any] = {"documents": 0, "parsed": 0, "mechanics_written": 0, "aliases_added": 0, "skipped": []}
    for doc in latest_raw_documents(conn, source_types):
        stats["documents"] += 1
        resolved = resolve_entity(doc["title"], doc["content"], entity_lookup, default_index)
        if resolved is None:
            stats["skipped"].append(doc["title"])
            continue
        result = parse_terra_wikitext(
            doc["content"], resolved[0], resolved[1], doc["title"], doc["rev_id"], source_url=doc.get("source_url")
        )
        written = write_terra_result(conn, result)
        stats["parsed"] += 1
        stats["mechanics_written"] += written["written"]
        stats["aliases_added"] += written["aliases_added"]
    return stats
