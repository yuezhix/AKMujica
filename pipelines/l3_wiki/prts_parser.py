"""PRTS Wikitext AST parser (mwparserfromhell) -> entity_mechanics (source_layer='L3_prts').

ADD v1.1 §5.2 子管线 3:
- named parameters of ``{{技能}}`` / ``{{天赋}}`` / ``{{干员模组}}`` / ``{{敌人信息}}``;
- ``{{技能类型|...}}`` tags and ``{{异常效果|...}}`` templates normalized via ``sources/glossary_rules.yaml``;
- every ``※`` note line and ``<ref>`` footnote mounted on its exact ``(entity_type, entity_id, sub_id)`` using the
  AST position: inside an entity template parameter -> that template's sub_id; in body text -> the nearest preceding
  entity template / heading context (``skill_N``, ``talent_N``, ``module_x``, ``phase_N`` or ``general``);
- deterministic ``extraction_rules.patterns`` assign mechanic_code / tags / structured_params.

Nothing here touches the network: ``reparse_raw_prts_documents`` recomputes everything from raw_documents.
Content is CC BY-NC-SA 4.0: every row keeps ``source_url`` + ``source_revid`` for attribution.
"""

from __future__ import annotations

import json
import re
import sqlite3
from dataclasses import dataclass, field
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

import mwparserfromhell
from mwparserfromhell.nodes import (
    Argument,
    Comment,
    ExternalLink,
    Heading,
    HTMLEntity,
    Tag,
    Template,
    Text,
    Wikilink,
)
from mwparserfromhell.wikicode import Wikicode

from akmujica.config import load_glossary_rules, load_upstreams
from akmujica.hashing import make_mech_id
from akmujica.models import EntityMechanicRecord
from pipelines.l2_assets.frames import deprecate_stale_mechanics, upsert_entity_mechanic
from pipelines.l3_wiki.client import PRTS_SOURCE_TYPE

PRTS_SOURCE_LAYER = "L3_prts"
PRTS_LICENSE = "CC BY-NC-SA 4.0"
DEFAULT_PRTS_PAGE_URL = "https://prts.wiki/w/{title}"

ENTITY_TEMPLATES: dict[str, str] = {"技能": "skill", "天赋": "talent", "干员模组": "module", "敌人信息": "enemy"}
SKILL_TYPE_TEMPLATE = "技能类型"
STATUS_TEMPLATE = "异常效果"
_FILE_PREFIXES = ("文件:", "file:", "image:", "图像:", "category:", "分类:", "媒体:", "media:")
_NOTE_LINE_RE = re.compile(r"^[\s*#:;]*※+")
_WS_RE = re.compile(r"[ \t\u3000\xa0]+")
_BUG_RE = re.compile(r"bug|漏洞", re.IGNORECASE)

_CN_DIGITS = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6}


def _to_int(token: str) -> int:
    return _CN_DIGITS[token] if token in _CN_DIGITS else int(token)


# ---------------------------------------------------------------------------
# Rendering helpers (shared with terra_parser)
# ---------------------------------------------------------------------------


def normalize_template_name(name: Any) -> str:
    s = str(name).strip()
    s = re.sub(r"<!--.*?-->", "", s, flags=re.S).strip()
    for prefix in ("Template:", "template:", "模板:", "模板："):
        if s.startswith(prefix):
            s = s[len(prefix):]
    return s.replace("_", " ").strip()


def _positional(t: Template) -> list[Any]:
    return [p for p in t.params if not p.showkey]


def render_plain(obj: Any) -> str:
    """Render wikitext AST to readable plain text while keeping template payload words.

    ``{{术语|直接乘算}}`` -> ``直接乘算``; ``[[A|B]]`` -> ``B``; ``<br>`` -> newline; refs/comments/files dropped;
    entity templates (``{{技能}}`` ...) render to nothing because they are separate mounting contexts.
    """
    if obj is None:
        return ""
    if isinstance(obj, str):
        return obj
    if isinstance(obj, Wikicode):
        return "".join(render_plain(n) for n in obj.nodes)
    node = obj
    if isinstance(node, Text):
        return node.value
    if isinstance(node, Template):
        name = normalize_template_name(node.name)
        if name in ENTITY_TEMPLATES:
            return ""
        if name.lower() in ("br", "clear"):
            return "\n"
        positional = _positional(node)
        if name == SKILL_TYPE_TEMPLATE:
            return "/".join(render_plain(p.value).strip() for p in positional)
        if name == STATUS_TEMPLATE and positional:
            return render_plain(positional[0].value)
        if positional:
            return render_plain(positional[-1].value)
        return ""
    if isinstance(node, Tag):
        tname = str(node.tag).strip().lower()
        if tname in ("ref", "references"):
            return ""
        if tname == "br":
            return "\n"
        if tname in ("li", "dt", "dd") and node.wiki_markup:
            inner = render_plain(node.contents) if node.contents is not None else ""
            return f"{node.wiki_markup}{inner}"
        if tname in ("table", "tr", "p", "div", "ul", "ol", "blockquote", "li"):
            inner = render_plain(node.contents) if node.contents is not None else ""
            return f"\n{inner}\n"
        if tname in ("td", "th"):
            inner = render_plain(node.contents) if node.contents is not None else ""
            return f"{inner} "
        if node.self_closing or node.contents is None:
            return ""
        return render_plain(node.contents)
    if isinstance(node, Wikilink):
        title = str(node.title).strip()
        if title.lower().startswith(_FILE_PREFIXES):
            return ""
        if node.text is not None:
            return render_plain(node.text)
        return title.lstrip(":").split("#")[0]
    if isinstance(node, ExternalLink):
        return render_plain(node.title) if node.title else str(node.url)
    if isinstance(node, HTMLEntity):
        return node.normalize()
    if isinstance(node, Comment):
        return ""
    if isinstance(node, Heading):
        return f"\n{render_plain(node.title)}\n"
    if isinstance(node, Argument):
        return render_plain(node.default) if node.default is not None else ""
    return str(node)


def clean_text(text: str) -> str:
    return _WS_RE.sub(" ", text).strip()


# ---------------------------------------------------------------------------
# Deterministic rules
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class CompiledRule:
    regex: re.Pattern[str]
    tag: str
    mechanic_code: str | None
    params: Mapping[str, Any]


@dataclass(frozen=True)
class PrtsRules:
    patterns: tuple[CompiledRule, ...]
    skill_type_tags: Mapping[str, Mapping[str, Any]]
    status_template_map: Mapping[str, Mapping[str, Any]]


def compile_pattern_rules(patterns: Iterable[Mapping[str, Any]], flags: int = 0) -> tuple[CompiledRule, ...]:
    return tuple(
        CompiledRule(
            regex=re.compile(str(p["pattern"]), flags),
            tag=str(p["tag"]),
            mechanic_code=p.get("mechanic_code"),
            params=dict(p.get("params") or {}),
        )
        for p in patterns
    )


def load_prts_rules(path: Path | None = None) -> PrtsRules:
    if path is None:
        return _default_rules()
    return _build_rules(load_glossary_rules(path).extraction_rules)


@lru_cache(maxsize=1)
def _default_rules() -> PrtsRules:
    return _build_rules(load_glossary_rules().extraction_rules)


def _build_rules(cfg: Mapping[str, Any]) -> PrtsRules:
    return PrtsRules(
        patterns=compile_pattern_rules(cfg.get("patterns") or []),
        skill_type_tags=dict(cfg.get("skill_type_tags") or {}),
        status_template_map=dict(cfg.get("status_template_map") or {}),
    )


def apply_extraction_rules(text: str, rules: Iterable[CompiledRule]) -> dict[str, Any]:
    """Apply rules in declaration order. A match fully contained in an earlier accepted match is ignored, so
    ``不可沉默`` never also fires ``可沉默``. First matching rule provides the primary mechanic_code."""
    accepted: list[tuple[int, int]] = []
    tags: list[str] = []
    codes: list[str] = []
    params: dict[str, Any] = {}
    for rule in rules:
        spans = [m.span() for m in rule.regex.finditer(text) if m.end() > m.start()]
        fresh = [s for s in spans if not any(a <= s[0] and s[1] <= b for a, b in accepted)]
        if not fresh:
            continue
        accepted.extend(fresh)
        if rule.tag not in tags:
            tags.append(rule.tag)
        if rule.mechanic_code and rule.mechanic_code not in codes:
            codes.append(rule.mechanic_code)
        for k, v in rule.params.items():
            params.setdefault(k, v)
    return {"tags": tags, "mechanic_code": codes[0] if codes else None, "matched_codes": codes, "params": params}


# ---------------------------------------------------------------------------
# Context mapping
# ---------------------------------------------------------------------------

_HEADING_RULES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"第\s*([一二三123])\s*技能|技能\s*([123一二三])(?![0-9])|(?<![0-9])([123一二三])\s*技能|\bS([123])\b"), "skill"),
    (re.compile(r"第\s*([一二三123])\s*天赋|天赋\s*([123一二三])(?![0-9])|(?<![0-9])([123一二三])\s*天赋"), "talent"),
    (re.compile(r"模组\s*[-·]?\s*([XYΔxyδ])(?![A-Za-z])|(?<![A-Za-z])([XYΔxyδ])\s*模组|[A-Z]{3}-([XYΔ])(?![A-Za-z])"), "module"),
    (re.compile(r"第\s*([一二三四五12345])\s*(?:阶段|形态)|(?<![0-9])([一二三四五12345])\s*阶段|阶段\s*([12345])|\bP([12345])\b"), "phase"),
)


def _module_suffix(token: str) -> str:
    return "delta" if token in ("Δ", "δ") else token.lower()


def context_from_heading(title: str) -> str | None:
    """Map a section title to a sub_id (``skill_2``, ``talent_1``, ``module_x``, ``phase_2``) or None."""
    text = clean_text(title)
    for regex, kind in _HEADING_RULES:
        m = regex.search(text)
        if not m:
            continue
        token = next(g for g in m.groups() if g)
        if kind == "module":
            return f"module_{_module_suffix(token)}"
        return f"{kind}_{_to_int(token)}"
    return None


def _module_sub_from_value(value: str) -> str | None:
    v = clean_text(value)
    m = re.search(r"(?:^|[-\s·])([XYΔxyδ])\s*$", v) or re.fullmatch(r"([XYΔxyδ])", v)
    if m:
        return f"module_{_module_suffix(m.group(1))}"
    return None


def _index_from_value(value: str) -> int | None:
    m = re.search(r"([1-9]|[一二三四五])", value or "")
    return _to_int(m.group(1)) if m else None


_SKILL_INDEX_KEYS = ("技能序号", "序号", "技能编号", "编号", "index")
_TALENT_INDEX_KEYS = ("天赋序号", "序号", "天赋编号", "编号", "index")
_MODULE_TYPE_KEYS = ("模组类型", "类型", "分支", "type", "模组代号", "代号")


# ---------------------------------------------------------------------------
# Parse result
# ---------------------------------------------------------------------------


@dataclass
class ParsedNote:
    sub_id: str
    kind: str  # 'note' (※ line) | 'footnote' (<ref>)
    text: str
    raw: str


@dataclass
class PrtsParseResult:
    entity_type: str
    entity_id: str
    page_title: str
    rev_id: str
    source_url: str | None
    skills: list[dict[str, Any]] = field(default_factory=list)
    talents: list[dict[str, Any]] = field(default_factory=list)
    modules: list[dict[str, Any]] = field(default_factory=list)
    enemy_info: list[dict[str, Any]] = field(default_factory=list)
    skill_type_tags: list[dict[str, Any]] = field(default_factory=list)
    statuses: list[dict[str, Any]] = field(default_factory=list)
    notes: list[ParsedNote] = field(default_factory=list)
    mechanics: list[EntityMechanicRecord] = field(default_factory=list)

    def notes_for(self, sub_id: str) -> list[ParsedNote]:
        return [n for n in self.notes if n.sub_id == sub_id]


class _Walker:
    def __init__(self) -> None:
        self.counters = {"skill": 0, "talent": 0, "module": 0, "enemy": 0}
        self.entities: dict[str, list[dict[str, Any]]] = {"skill": [], "talent": [], "module": [], "enemy": []}
        self.notes: list[ParsedNote] = []
        self._note_keys: set[tuple[str, str, str]] = set()
        self.skill_tags: list[dict[str, Any]] = []
        self._tag_keys: set[tuple[str, str]] = set()
        self.statuses: list[dict[str, Any]] = []
        self._status_keys: set[tuple[str, str]] = set()
        self.ref_usages: dict[str, str] = {}
        self.inline_ref_names: set[str] = set()
        self.list_defined_refs: list[tuple[str, str, str]] = []
        self.heading_ctx = "general"

    # -- recorders -------------------------------------------------------------
    def _add_note(self, sub_id: str, kind: str, text: str, raw: str) -> None:
        text = clean_text(text)
        if not text:
            return
        key = (sub_id, kind, text)
        if key in self._note_keys:
            return
        self._note_keys.add(key)
        self.notes.append(ParsedNote(sub_id=sub_id, kind=kind, text=text, raw=clean_text(raw)))

    def _extract_note_lines(self, text: str, ctx: str) -> None:
        for line in text.split("\n"):
            m = _NOTE_LINE_RE.match(line)
            if not m:
                continue
            body = clean_text(line[m.end():])
            if body:
                self._add_note(ctx, "note", body, f"※{body}")

    # -- traversal -------------------------------------------------------------
    def walk_top(self, code: Wikicode) -> None:
        heading_stack: list[tuple[int, str | None]] = []
        heading_ctx = "general"
        current = "general"
        chunk: list[Any] = []

        def flush() -> None:
            if chunk:
                self._process_nodes(list(chunk), current)
                chunk.clear()

        for node in code.nodes:
            if isinstance(node, Heading):
                flush()
                ctx = context_from_heading(render_plain(node.title))
                while heading_stack and heading_stack[-1][0] >= node.level:
                    heading_stack.pop()
                heading_stack.append((node.level, ctx))
                heading_ctx = next((c for _, c in reversed(heading_stack) if c), "general")
                self.heading_ctx = heading_ctx
                current = heading_ctx
                continue
            if isinstance(node, Template) and normalize_template_name(node.name) in ENTITY_TEMPLATES:
                flush()
                current = self._handle_entity_template(node, heading_ctx)
                continue
            chunk.append(node)
        flush()

        for name, text, raw in self.list_defined_refs:
            if name in self.inline_ref_names:
                continue
            self._add_note(self.ref_usages.get(name, "general"), "footnote", text, raw)

    def _process_nodes(self, nodes: list[Any], ctx: str) -> None:
        self._extract_note_lines("".join(render_plain(n) for n in nodes), ctx)
        for n in nodes:
            self._collect(n, ctx)

    def _collect_code(self, code: Wikicode | None, ctx: str) -> None:
        if code is None:
            return
        for n in code.nodes:
            self._collect(n, ctx)

    def _collect(self, node: Any, ctx: str) -> None:
        if isinstance(node, Template):
            name = normalize_template_name(node.name)
            if name in ENTITY_TEMPLATES:
                # nested entity template: own context, does not move the top-level anchor
                self._handle_entity_template(node, self.heading_ctx)
                return
            if name == SKILL_TYPE_TEMPLATE:
                for p in _positional(node):
                    tag = clean_text(render_plain(p.value))
                    if tag and (ctx, tag) not in self._tag_keys:
                        self._tag_keys.add((ctx, tag))
                        self.skill_tags.append({"sub_id": ctx, "tag": tag, "raw": str(node)})
                return
            if name == STATUS_TEMPLATE:
                pos = _positional(node)
                status = clean_text(render_plain(pos[0].value)) if pos else ""
                if status and (ctx, status) not in self._status_keys:
                    self._status_keys.add((ctx, status))
                    self.statuses.append({"sub_id": ctx, "status": status, "raw": str(node)})
                return
            for p in node.params:
                self._collect_code(p.value, ctx)
            return
        if isinstance(node, Tag):
            tname = str(node.tag).strip().lower()
            if tname == "ref":
                self._handle_ref(node, ctx)
                return
            if tname == "references":
                self._handle_references(node)
                return
            self._collect_code(node.contents, ctx)
            return
        if isinstance(node, Wikilink) and node.text is not None:
            self._collect_code(node.text, ctx)

    @staticmethod
    def _ref_name(tag: Tag) -> str | None:
        if tag.has("name"):
            return str(tag.get("name").value).strip().strip("\"'") or None
        return None

    def _handle_ref(self, tag: Tag, ctx: str) -> None:
        name = self._ref_name(tag)
        text = clean_text(render_plain(tag.contents)) if tag.contents is not None else ""
        if text:
            if name:
                self.inline_ref_names.add(name)
            self._add_note(ctx, "footnote", text, text)
            self._collect_code(tag.contents, ctx)
        elif name:
            self.ref_usages.setdefault(name, ctx)

    def _handle_references(self, tag: Tag) -> None:
        if tag.contents is None:
            return
        for ref in tag.contents.filter_tags(recursive=True, matches=lambda t: str(t.tag).strip().lower() == "ref"):
            name = self._ref_name(ref)
            text = clean_text(render_plain(ref.contents)) if ref.contents is not None else ""
            if name and text:
                self.list_defined_refs.append((name, text, text))

    def _handle_entity_template(self, t: Template, heading_ctx: str) -> str:
        kind = ENTITY_TEMPLATES[normalize_template_name(t.name)]
        params: dict[str, str] = {}
        for p in t.params:
            if p.showkey:
                params[clean_text(str(p.name))] = clean_text(render_plain(p.value))
        self.counters[kind] += 1
        n = self.counters[kind]
        if kind == "skill":
            idx = next((_index_from_value(params[k]) for k in _SKILL_INDEX_KEYS if params.get(k)), None)
            sub = f"skill_{idx}" if idx else (heading_ctx if heading_ctx.startswith("skill_") else f"skill_{n}")
        elif kind == "talent":
            idx = next((_index_from_value(params[k]) for k in _TALENT_INDEX_KEYS if params.get(k)), None)
            sub = f"talent_{idx}" if idx else (heading_ctx if heading_ctx.startswith("talent_") else f"talent_{n}")
        elif kind == "module":
            mod = next((_module_sub_from_value(params[k]) for k in _MODULE_TYPE_KEYS if params.get(k)), None)
            sub = mod or (heading_ctx if heading_ctx.startswith("module_") else f"module_{n}")
        else:
            sub = heading_ctx if heading_ctx.startswith("phase_") else "general"
        self.entities[kind].append({"sub_id": sub, "params": params, "template": normalize_template_name(t.name)})
        for p in t.params:
            self._process_nodes(list(p.value.nodes), sub)
        return sub


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def prts_page_url(title: str) -> str:
    try:
        template = load_upstreams().get("l3_wiki", {}).get("prts", {}).get("page_url_template")
    except Exception:  # pragma: no cover
        template = None
    return (template or DEFAULT_PRTS_PAGE_URL).format(title=title.replace(" ", "_"))


def _record(
    result: PrtsParseResult,
    sub_id: str,
    fingerprint: str,
    *,
    mechanic_code: str | None,
    mechanic_kind: str,
    tags: list[str],
    params: dict[str, Any],
    summary: str,
    raw: str,
    confidence: float,
    discovered_version: str | None,
) -> EntityMechanicRecord:
    return EntityMechanicRecord(
        mech_id=make_mech_id(result.entity_type, result.entity_id, sub_id, PRTS_SOURCE_LAYER, fingerprint),
        entity_type=result.entity_type,  # type: ignore[arg-type]
        entity_id=result.entity_id,
        sub_id=sub_id,
        mechanic_code=mechanic_code,
        mechanic_kind=mechanic_kind,  # type: ignore[arg-type]
        tags=tags,
        structured_params=params,
        summary_zh=summary,
        raw_excerpt=raw,
        source_layer=PRTS_SOURCE_LAYER,  # type: ignore[arg-type]
        source_url=result.source_url,
        source_revid=result.rev_id,
        discovered_version=discovered_version,
        confidence=confidence,
        verification_status="auto_parsed",
    )


def parse_prts_wikitext(
    wikitext: str,
    entity_type: str,
    entity_id: str,
    page_title: str,
    rev_id: str | int,
    *,
    source_url: str | None = None,
    rules: PrtsRules | None = None,
    discovered_version: str | None = None,
) -> PrtsParseResult:
    """Parse one PRTS page revision into structured templates, mounted notes and EntityMechanicRecords."""
    rules = rules or load_prts_rules()
    code = mwparserfromhell.parse(wikitext or "")
    walker = _Walker()
    walker.walk_top(code)

    result = PrtsParseResult(
        entity_type=entity_type,
        entity_id=entity_id,
        page_title=page_title,
        rev_id=str(rev_id),
        source_url=source_url or prts_page_url(page_title),
        skills=walker.entities["skill"],
        talents=walker.entities["talent"],
        modules=walker.entities["module"],
        enemy_info=walker.entities["enemy"],
        skill_type_tags=walker.skill_tags,
        statuses=walker.statuses,
        notes=walker.notes,
    )
    base_params = {"license": PRTS_LICENSE, "page_title": page_title}
    records: list[EntityMechanicRecord] = []

    for item in walker.skill_tags:
        tag = item["tag"]
        spec = rules.skill_type_tags.get(tag) or {}
        records.append(
            _record(
                result,
                item["sub_id"],
                f"skill_type|{tag}",
                mechanic_code=spec.get("mechanic_code"),
                mechanic_kind="formal_mechanic",
                tags=[str(spec.get("tag") or tag)],
                params={**dict(spec.get("params") or {}), "skill_type_tag": tag, **base_params},
                summary=f"技能类型标签：{tag}",
                raw=item["raw"],
                confidence=0.85,
                discovered_version=discovered_version,
            )
        )

    for item in walker.statuses:
        status = item["status"]
        spec = rules.status_template_map.get(status) or {}
        records.append(
            _record(
                result,
                item["sub_id"],
                f"status|{status}",
                mechanic_code=spec.get("mechanic_code"),
                mechanic_kind="formal_mechanic",
                tags=[status],
                params={"status": status, "state_machine_key": spec.get("state_machine_key"), **base_params},
                summary=f"涉及异常效果：{status}",
                raw=item["raw"],
                confidence=0.85,
                discovered_version=discovered_version,
            )
        )

    for note in walker.notes:
        matched = apply_extraction_rules(note.text, rules.patterns)
        records.append(
            _record(
                result,
                note.sub_id,
                f"{note.kind}|{note.text}",
                mechanic_code=matched["mechanic_code"],
                mechanic_kind="exploit_bug" if _BUG_RE.search(note.text) else "formal_mechanic",
                tags=matched["tags"],
                params={
                    **matched["params"],
                    "note_type": note.kind,
                    "matched_codes": matched["matched_codes"],
                    **base_params,
                },
                summary=note.text,
                raw=note.raw,
                confidence=0.8,
                discovered_version=discovered_version,
            )
        )

    result.mechanics = records
    return result


def write_prts_result(conn: sqlite3.Connection, result: PrtsParseResult, deprecate_stale: bool = True) -> dict[str, int]:
    """Idempotently upsert parsed mechanics; auto-parsed rows no longer present on the page get deprecated."""
    ids = [upsert_entity_mechanic(conn, rec) for rec in result.mechanics]
    deprecated = 0
    if deprecate_stale:
        deprecated = deprecate_stale_mechanics(
            conn, result.entity_type, result.entity_id, PRTS_SOURCE_LAYER, ids, source_url=result.source_url
        )
    return {"written": len(ids), "deprecated": deprecated}


def ingest_prts_page(
    conn: sqlite3.Connection,
    wikitext: str,
    entity_type: str,
    entity_id: str,
    page_title: str,
    rev_id: str | int,
    **kwargs: Any,
) -> PrtsParseResult:
    result = parse_prts_wikitext(wikitext, entity_type, entity_id, page_title, rev_id, **kwargs)
    write_prts_result(conn, result)
    return result


# ---------------------------------------------------------------------------
# Offline re-parse from raw_documents
# ---------------------------------------------------------------------------

EntityLookup = Callable[[str], "tuple[str, str] | None"] | Mapping[str, "tuple[str, str]"]


def _rev_sort_key(rev_id: str) -> tuple[int, int | str]:
    try:
        return (1, int(rev_id))
    except (TypeError, ValueError):
        return (0, str(rev_id))


def latest_raw_documents(conn: sqlite3.Connection, source_types: Iterable[str]) -> list[dict[str, Any]]:
    types = list(source_types)
    if not types:
        return []
    rows = conn.execute(
        f"""SELECT source_type, source_key, rev_id, raw_payload, snapshot_id FROM raw_documents
            WHERE source_type IN ({','.join('?' for _ in types)})""",
        types,
    ).fetchall()
    latest: dict[tuple[str, str], Any] = {}
    for row in rows:
        key = (row[0], row[1])
        if key not in latest or _rev_sort_key(row[2]) > _rev_sort_key(latest[key][2]):
            latest[key] = row
    docs = []
    for key in sorted(latest):
        row = latest[key]
        try:
            payload = json.loads(row[3])
            if not isinstance(payload, dict):
                raise ValueError
        except ValueError:
            payload = {"content": row[3]}
        docs.append(
            {
                "source_type": row[0],
                "title": str(payload.get("title") or row[1]),
                "rev_id": str(payload.get("revid") or row[2]),
                "content": payload.get("content") or "",
                "source_url": payload.get("source_url"),
                "timestamp": payload.get("timestamp"),
                "snapshot_id": row[4],
            }
        )
    return docs


def build_default_entity_lookup(conn: sqlite3.Connection, language: str = "zh") -> dict[str, list[tuple[str, str]]]:
    """Title -> candidate (entity_type, entity_id) from operators/enemies/summons names + official aliases."""
    index: dict[str, list[tuple[str, str]]] = {}

    def add(name: Any, etype: str, eid: Any) -> None:
        if name:
            lst = index.setdefault(str(name).strip(), [])
            if (etype, str(eid)) not in lst:
                lst.append((etype, str(eid)))

    if language == "zh":
        queries = [
            ("SELECT name_zh, char_id FROM operators", "operator"),
            ("SELECT name_zh, enemy_id FROM enemies", "enemy"),
            ("SELECT name_zh, summon_id FROM summons", "summon"),
        ]
        alias_types = ("official_zh",)
    else:
        queries = [("SELECT name_en, char_id FROM operators", "operator")]
        alias_types = ("official_en",)
    for sql, etype in queries:
        for row in conn.execute(sql):
            add(row[0], etype, row[1])
    for row in conn.execute(
        f"SELECT alias, entity_type, entity_id FROM entity_aliases WHERE alias_type IN ({','.join('?' for _ in alias_types)})",
        alias_types,
    ):
        if row[1] in ("operator", "enemy", "summon", "stage", "relic", "mode", "global"):
            add(row[0], row[1], row[2])
    return index


def resolve_entity(
    title: str,
    content: str,
    entity_lookup: EntityLookup | None,
    default_index: Mapping[str, list[tuple[str, str]]],
    prefer_enemy_template: str = "敌人信息",
) -> tuple[str, str] | None:
    if entity_lookup is not None:
        hit = entity_lookup(title) if callable(entity_lookup) else entity_lookup.get(title)
        if hit:
            return (str(hit[0]), str(hit[1]))
        return None
    candidates = default_index.get(title.strip()) or default_index.get(title.replace("_", " ").strip()) or []
    if not candidates:
        return None
    if len(candidates) > 1 and prefer_enemy_template in (content or ""):
        for c in candidates:
            if c[0] == "enemy":
                return c
    return candidates[0]


def reparse_raw_prts_documents(
    conn: sqlite3.Connection,
    entity_lookup: EntityLookup | None = None,
    source_types: Iterable[str] = (PRTS_SOURCE_TYPE,),
    rules: PrtsRules | None = None,
) -> dict[str, Any]:
    """100% offline recomputation of L3_prts mechanics from the latest archived revision of each page."""
    rules = rules or load_prts_rules()
    default_index = build_default_entity_lookup(conn) if entity_lookup is None else {}
    stats: dict[str, Any] = {"documents": 0, "parsed": 0, "mechanics_written": 0, "deprecated": 0, "skipped": []}
    for doc in latest_raw_documents(conn, source_types):
        stats["documents"] += 1
        resolved = resolve_entity(doc["title"], doc["content"], entity_lookup, default_index)
        if resolved is None:
            stats["skipped"].append(doc["title"])
            continue
        result = parse_prts_wikitext(
            doc["content"],
            resolved[0],
            resolved[1],
            doc["title"],
            doc["rev_id"],
            source_url=doc.get("source_url"),
            rules=rules,
        )
        written = write_prts_result(conn, result)
        stats["parsed"] += 1
        stats["mechanics_written"] += written["written"]
        stats["deprecated"] += written["deprecated"]
    return stats
