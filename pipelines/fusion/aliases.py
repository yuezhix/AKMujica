"""Community alias seeding, alias resolution and free-text entity normalization (ADD v1.1 §4.2, §5.2, §6.2).

Aliases are stored in ``entity_aliases``. Only game-entity names / community slang are kept here;
NO creator names, nicknames or branded series titles may ever be added.
"""

from __future__ import annotations

import re
import sqlite3
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class CommunityAliasSeed:
    entity_type: str
    canonical_id: str
    official_zh: str
    aliases: tuple[tuple[str, str], ...]  # (alias, alias_type)


# Common community aliases & slang (game entities / modes only).
COMMUNITY_ALIASES: tuple[CommunityAliasSeed, ...] = (
    CommunityAliasSeed("operator", "char_4064_mlynar", "玛恩纳", (("叔叔", "slang"), ("老叔叔", "slang"), ("Mlynar", "official_en"))),
    CommunityAliasSeed("operator", "char_1035_wisdel", "维什戴尔", (("EW", "slang"), ("Wiš'adel", "official_en"), ("Wisadel", "typo"))),
    CommunityAliasSeed("operator", "char_245_cello", "塑心", (("Virtuosa", "official_en"),)),
    CommunityAliasSeed("operator", "char_4133_logos", "逻各斯", (("Logos", "official_en"),)),
    CommunityAliasSeed("operator", "char_003_kalts", "凯尔希", (("Mon3tr", "slang"), ("Kal'tsit", "official_en"))),
    CommunityAliasSeed("operator", "char_291_aglina", "安洁莉娜", (("安洁", "slang"), ("洁哥", "slang"), ("芋圆洁", "slang"), ("Angelina", "official_en"))),
    CommunityAliasSeed("operator", "char_4055_bgsnow", "鸿雪", (("打字机", "slang"), ("Pozëmka", "official_en"))),
    CommunityAliasSeed("operator", "char_4048_doroth", "多萝西", (("Dorothy", "official_en"),)),
    CommunityAliasSeed("operator", "char_1013_chen2", "假日威龙陈", (("水陈", "slang"), ("Ch'en the Holungday", "official_en"))),
    CommunityAliasSeed("operator", "char_1028_texas2", "缄默德克萨斯", (("异德", "slang"), ("Texas the Omertosa", "official_en"))),
    CommunityAliasSeed("operator", "char_350_surtr", "史尔特尔", (("42", "slang"), ("Surtr", "official_en"))),
    CommunityAliasSeed("operator", "char_1012_skadi2", "浊心斯卡蒂", (("浊蒂", "slang"), ("Skadi the Corrupting Heart", "official_en"))),
    CommunityAliasSeed("operator", "char_103_angel", "能天使", (("阿能", "slang"), ("Exusiai", "official_en"))),
    CommunityAliasSeed("operator", "char_180_amgoat", "艾雅法拉", (("小羊", "slang"), ("Eyjafjalla", "official_en"))),
    CommunityAliasSeed("operator", "char_172_svrash", "银灰", (("银老板", "slang"), ("SilverAsh", "official_en"))),
    CommunityAliasSeed("mode", "roguelike_jieyuan", "界园", (("界园肉鸽", "slang"),)),
    CommunityAliasSeed("mode", "garrison", "卫戍协议", (("卫戍", "slang"),)),
    CommunityAliasSeed("mode", "roguelike", "集成战略", (("肉鸽", "slang"),)),
)

_ENTITY_TABLES: dict[str, tuple[str, str, str]] = {
    # entity_type -> (table, id column, zh name column)
    "operator": ("operators", "char_id", "name_zh"),
    "enemy": ("enemies", "enemy_id", "name_zh"),
    "relic": ("roguelike_relics", "relic_id", "name_zh"),
    "stage": ("stages", "stage_id", "name_zh"),
    "summon": ("summons", "summon_id", "name_zh"),
}

_ASCII_WORD = re.compile(r"[A-Za-z0-9]")
_ALIAS_TYPE_ORDER = {"official_zh": 0, "official_en": 1, "official_jp": 2, "official_kr": 3, "slang": 4, "typo": 5, "name": 6, "glossary": 7}


def _resolve_canonical_id(conn: sqlite3.Connection, seed: CommunityAliasSeed) -> str:
    """Prefer a real entity id whose official zh name matches; fall back to the canonical id."""
    spec = _ENTITY_TABLES.get(seed.entity_type)
    if spec is None:
        return seed.canonical_id
    table, id_col, name_col = spec
    row = conn.execute(f"SELECT {id_col} AS eid FROM {table} WHERE {id_col} = ?", (seed.canonical_id,)).fetchone()
    if row is not None:
        return row["eid"]
    rows = conn.execute(
        f"SELECT {id_col} AS eid FROM {table} WHERE {name_col} = ? ORDER BY {id_col}", (seed.official_zh,)
    ).fetchall()
    if rows:
        # Prefer ids that look like playable characters over tokens / traps.
        preferred = [r["eid"] for r in rows if str(r["eid"]).startswith("char_")]
        return preferred[0] if preferred else rows[0]["eid"]
    return seed.canonical_id


def _insert_alias(conn: sqlite3.Connection, entity_type: str, entity_id: str, alias: str, alias_type: str) -> int:
    alias = (alias or "").strip()
    if not alias:
        return 0
    cur = conn.execute(
        "INSERT OR IGNORE INTO entity_aliases (entity_type, entity_id, alias, alias_type) VALUES (?, ?, ?, ?)",
        (entity_type, entity_id, alias, alias_type),
    )
    return cur.rowcount if cur.rowcount and cur.rowcount > 0 else 0


def seed_community_aliases(conn: sqlite3.Connection) -> int:
    """Seed community aliases & slang into entity_aliases. Returns number of newly inserted rows."""
    inserted = 0
    for seed in COMMUNITY_ALIASES:
        entity_id = _resolve_canonical_id(conn, seed)
        inserted += _insert_alias(conn, seed.entity_type, entity_id, seed.official_zh, "official_zh")
        for alias, alias_type in seed.aliases:
            inserted += _insert_alias(conn, seed.entity_type, entity_id, alias, alias_type)
    return inserted


def seed_official_aliases(conn: sqlite3.Connection) -> int:
    """Mirror official names from normalized entity tables into entity_aliases (idempotent)."""
    inserted = 0
    for row in conn.execute("SELECT char_id, name_zh, name_en, appellation FROM operators").fetchall():
        inserted += _insert_alias(conn, "operator", row["char_id"], row["name_zh"], "official_zh")
        if row["name_en"]:
            inserted += _insert_alias(conn, "operator", row["char_id"], row["name_en"], "official_en")
        if row["appellation"] and row["appellation"] != row["name_en"]:
            inserted += _insert_alias(conn, "operator", row["char_id"], row["appellation"], "official_en")
    for etype in ("enemy", "relic"):
        table, id_col, name_col = _ENTITY_TABLES[etype]
        for row in conn.execute(f"SELECT {id_col} AS eid, {name_col} AS nm FROM {table}").fetchall():
            inserted += _insert_alias(conn, etype, row["eid"], row["nm"], "official_zh")
    return inserted


def _alias_entries(conn: sqlite3.Connection, include_glossary: bool = False) -> list[dict[str, str]]:
    """All known surface forms -> entity references."""
    entries: list[dict[str, str]] = []
    for row in conn.execute("SELECT entity_type, entity_id, alias, alias_type FROM entity_aliases"):
        entries.append(dict(entity_type=row["entity_type"], entity_id=row["entity_id"], alias=row["alias"], alias_type=row["alias_type"]))
    for row in conn.execute("SELECT char_id, name_zh, name_en FROM operators"):
        entries.append(dict(entity_type="operator", entity_id=row["char_id"], alias=row["name_zh"], alias_type="official_zh"))
        if row["name_en"]:
            entries.append(dict(entity_type="operator", entity_id=row["char_id"], alias=row["name_en"], alias_type="official_en"))
    for etype in ("enemy", "relic"):
        table, id_col, name_col = _ENTITY_TABLES[etype]
        for row in conn.execute(f"SELECT {id_col} AS eid, {name_col} AS nm FROM {table}"):
            entries.append(dict(entity_type=etype, entity_id=row["eid"], alias=row["nm"], alias_type="official_zh"))
    if include_glossary:
        for row in conn.execute("SELECT mechanic_code, name_zh FROM mechanic_glossary"):
            entries.append(dict(entity_type="glossary", entity_id=row["mechanic_code"], alias=row["name_zh"], alias_type="glossary"))
    return [e for e in entries if e["alias"] and e["alias"].strip()]


def _sort_key(item: dict[str, Any]) -> tuple[int, str, str]:
    return (_ALIAS_TYPE_ORDER.get(item.get("alias_type", ""), 9), item["entity_type"], item["entity_id"])


def resolve_alias(conn: sqlite3.Connection, query: str) -> list[dict[str, Any]]:
    """Resolve a query (official name, alias, slang, typo or mechanic code) to entity references."""
    q = (query or "").strip()
    if not q:
        return []
    qf = q.casefold()
    results: dict[tuple[str, str], dict[str, Any]] = {}
    for entry in _alias_entries(conn, include_glossary=True):
        if entry["alias"].strip().casefold() == qf:
            key = (entry["entity_type"], entry["entity_id"])
            current = results.get(key)
            if current is None or _sort_key(entry) < _sort_key(current):
                results[key] = {**entry, "matched_by": "alias"}
    # Direct id lookups (char_xxx / enemy_xxx / mechanic codes).
    for etype, (table, id_col, _name) in _ENTITY_TABLES.items():
        row = conn.execute(f"SELECT {id_col} AS eid FROM {table} WHERE {id_col} = ?", (q,)).fetchone()
        if row is not None:
            results.setdefault((etype, row["eid"]), dict(entity_type=etype, entity_id=row["eid"], alias=q, alias_type="id", matched_by="id"))
    row = conn.execute("SELECT mechanic_code FROM mechanic_glossary WHERE upper(mechanic_code) = upper(?)", (q,)).fetchone()
    if row is not None:
        results.setdefault(("glossary", row["mechanic_code"]), dict(entity_type="glossary", entity_id=row["mechanic_code"], alias=q, alias_type="id", matched_by="id"))
    return sorted(results.values(), key=_sort_key)


def _is_ascii_alias(alias: str) -> bool:
    return bool(_ASCII_WORD.search(alias)) and all(ord(ch) < 128 for ch in alias)


def normalize_text_entities(conn: sqlite3.Connection, text: str, include_glossary: bool = False) -> list[dict[str, Any]]:
    """Find entity mentions in free text via longest-match-first, non-overlapping alias scanning.

    ASCII aliases (e.g. ``EW``, ``42``, ``Mon3tr``) require word boundaries and match case-insensitively.
    Single-character aliases are ignored to avoid false positives. Returns mentions in text order.
    """
    if not text:
        return []
    by_alias: dict[str, list[dict[str, str]]] = {}
    for entry in _alias_entries(conn, include_glossary=include_glossary):
        alias = entry["alias"].strip()
        if len(alias) < 2:
            continue
        key = alias.lower() if _is_ascii_alias(alias) else alias
        bucket = by_alias.setdefault(key, [])
        if not any(b["entity_type"] == entry["entity_type"] and b["entity_id"] == entry["entity_id"] for b in bucket):
            bucket.append({**entry, "alias": alias})
    if not by_alias:
        return []
    by_first: dict[str, list[str]] = {}
    for key in by_alias:
        by_first.setdefault(key[0], []).append(key)
    for keys in by_first.values():
        keys.sort(key=len, reverse=True)

    # Length-preserving fold: only ASCII letters are lowered so indices stay aligned with ``text``.
    folded = "".join(ch.lower() if ord(ch) < 128 else ch for ch in text)
    mentions: list[dict[str, Any]] = []
    i = 0
    n = len(text)
    while i < n:
        matched_key: str | None = None
        for source in (text, folded):
            for key in by_first.get(source[i], ()):
                ascii_alias = _is_ascii_alias(key)
                # ASCII keys are stored lowered and must be matched against the folded text.
                if ascii_alias and source is text:
                    continue
                if not source.startswith(key, i):
                    continue
                if ascii_alias:
                    before = text[i - 1] if i > 0 else ""
                    after = text[i + len(key)] if i + len(key) < n else ""
                    if (before and _ASCII_WORD.match(before)) or (after and _ASCII_WORD.match(after)):
                        continue
                if matched_key is None or len(key) > len(matched_key):
                    matched_key = key
                break
        if matched_key is None:
            i += 1
            continue
        end = i + len(matched_key)
        for entry in sorted(by_alias[matched_key], key=_sort_key):
            mentions.append(
                dict(
                    entity_type=entry["entity_type"],
                    entity_id=entry["entity_id"],
                    alias=entry["alias"],
                    alias_type=entry["alias_type"],
                    surface=text[i:end],
                    start=i,
                    end=end,
                )
            )
        i = end
    return mentions
