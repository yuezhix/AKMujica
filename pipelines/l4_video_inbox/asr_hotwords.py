"""Dynamic Arknights proper-noun / slang hotword compiler for local ASR (FunASR / Whisper).

Sources: operators, enemies, roguelike_relics, mechanic_glossary, entity_aliases, the deterministic
glossary_rules.yaml pattern alternatives and a small static mechanic-slang list. Only game terms are
emitted; creator names are never part of any source table.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path

from akmujica.config import load_glossary_rules

MECHANIC_SLANG_HOTWORDS: tuple[str, ...] = (
    "爆条", "锁面板", "脱手", "吃拐", "乘区", "逃课", "卡位", "攻速档位", "前摇", "后摇", "技力锁", "嘲讽",
    "失重", "凋亡损伤", "灼燃损伤", "元素损伤", "集成战略", "卫戍协议", "肉鸽", "黑板参数", "隐匿", "迷彩",
    "反隐", "无敌帧", "锁血", "召唤物", "蓄力", "过载", "弹药", "斩杀",
)
_REGEX_META = re.compile(r"[.*+?^$()\[\]{}\\|]")
_PAREN_SPLIT = re.compile(r"[（(]([^）)]*)[）)]")
MAX_HOTWORD_LEN = 32


def _clean(term: str | None) -> str:
    return (term or "").strip()


def _glossary_terms(name_zh: str) -> list[str]:
    """'最终乘算（增伤/脆弱/倍率）' -> ['最终乘算', '增伤', '脆弱', '倍率']."""
    terms = []
    base = _PAREN_SPLIT.sub("", name_zh).strip()
    if base:
        terms.append(base)
    for inner in _PAREN_SPLIT.findall(name_zh):
        terms.extend(p.strip() for p in re.split(r"[/、，,]", inner) if p.strip())
    return terms


def _pattern_alternatives() -> list[str]:
    out: list[str] = []
    try:
        rules = load_glossary_rules().extraction_rules.get("patterns", [])
    except Exception:  # noqa: BLE001 - glossary file optional for hotwords
        return out
    for rule in rules:
        for alt in str(rule.get("pattern", "")).split("|"):
            alt = alt.strip()
            if alt and not _REGEX_META.search(alt):
                out.append(alt)
    return out


def build_asr_hotwords(conn: sqlite3.Connection) -> list[str]:
    """Return a de-duplicated, deterministic hotword list (aliases & names first, then mechanics)."""
    ordered: list[str] = []
    seen: set[str] = set()

    def add(term: str | None) -> None:
        t = _clean(term)
        if len(t) < 2 or len(t) > MAX_HOTWORD_LEN or "\n" in t:
            return
        key = t.casefold()
        if key not in seen:
            seen.add(key)
            ordered.append(t)

    for row in conn.execute("SELECT alias FROM entity_aliases ORDER BY entity_type, entity_id, alias_type, alias"):
        add(row["alias"])
    for row in conn.execute("SELECT name_zh, name_en, appellation FROM operators ORDER BY char_id"):
        add(row["name_zh"])
        add(row["name_en"])
        add(row["appellation"])
    for row in conn.execute("SELECT name_zh FROM enemies ORDER BY enemy_id"):
        add(row["name_zh"])
    for row in conn.execute("SELECT name_zh FROM roguelike_relics ORDER BY relic_id"):
        add(row["name_zh"])
    for row in conn.execute("SELECT name_zh, name_en FROM mechanic_glossary ORDER BY mechanic_code"):
        for term in _glossary_terms(row["name_zh"]):
            add(term)
    for term in _pattern_alternatives():
        add(term)
    for term in MECHANIC_SLANG_HOTWORDS:
        add(term)
    return ordered


def export_asr_hotwords(conn: sqlite3.Connection, out_path: Path, weight: int | None = None) -> int:
    """Write a FunASR-style hotword file (one term per line, optional ``term weight``). Returns count."""
    words = build_asr_hotwords(conn)
    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"{w} {int(weight)}" if weight is not None else w for w in words]
    out.write_text("\n".join(lines) + ("\n" if lines else ""), encoding="utf-8")
    return len(words)


def format_whisper_prompt(words: list[str], max_chars: int = 220) -> str:
    """Compact initial_prompt for Whisper (comma separated, truncated to ``max_chars``)."""
    parts: list[str] = []
    length = 0
    for w in words:
        extra = len(w) + (1 if parts else 0)
        if length + extra > max_chars:
            break
        parts.append(w)
        length += extra
    return "，".join(parts)
