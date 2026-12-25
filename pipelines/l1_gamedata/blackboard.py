"""Deterministic Blackboard hidden-key diff engine (ADD v1.1 §5.2, sub-pipeline 1).

    HiddenKeys = Keys(blackboard) \\ ReferencedKeys(description)

Arknights description templates reference blackboard keys with placeholders such as
``{atk_scale:0%}``, ``{-def:0%}``, ``{attack@prob:0.0}`` or a bare ``{duration}``.
Matching is case-insensitive. A ``prefix@key`` placeholder also counts as a reference
to the bare ``key`` (and vice versa), because upstream tables mix both spellings.

Some upstream descriptions (talents, module upgrade texts) are *pre-rendered* and carry
literal numbers instead of placeholders. For those texts (no placeholder at all) the
engine falls back to deterministic rendered-value matching: a key counts as referenced
when its value appears in the text as an integer, decimal or percentage.
"""

from __future__ import annotations

import math
import re
from typing import Any, Iterable

_TEMPLATE_RE = re.compile(r"\{([^{}]*)\}")
_HAS_LETTER_RE = re.compile(r"[a-z_]", re.IGNORECASE)
_RICH_TAG_RE = re.compile(r"<[@$/][^>]*>|</>")


def _norm(key: str) -> str:
    return key.strip().lower()


def extract_referenced_keys(description: str | None) -> set[str]:
    """Return lower-cased blackboard keys referenced by template placeholders.

    Handles ``{key}``, ``{key:0%}``, ``{-key:0}``, ``{prefix@key:0.0}``; for
    ``prefix@key`` both ``prefix@key`` and the bare ``key`` are returned.
    """
    refs: set[str] = set()
    if not description or not isinstance(description, str):
        return refs
    for match in _TEMPLATE_RE.finditer(description):
        body = match.group(1).strip()
        if not body:
            continue
        key_part = body.split(":", 1)[0].strip().lstrip("-+").strip()
        if not key_part or not _HAS_LETTER_RE.search(key_part):
            continue
        key = key_part.lower()
        refs.add(key)
        if "@" in key:
            suffix = key.rsplit("@", 1)[1].strip()
            if suffix:
                refs.add(suffix)
    return refs


def has_template_placeholders(description: str | None) -> bool:
    return bool(extract_referenced_keys(description))


def is_key_referenced(key: str, referenced: set[str]) -> bool:
    norm = _norm(key)
    if norm in referenced:
        return True
    if "@" in norm and norm.rsplit("@", 1)[1] in referenced:
        return True
    return False


def _fmt_number(value: float) -> str:
    text = f"{value:.4f}".rstrip("0").rstrip(".")
    return text if text not in ("", "-0") else "0"


def rendered_value_forms(value: Any) -> list[str]:
    """Deterministic textual renderings of a numeric blackboard value."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return []
    if not math.isfinite(float(value)) or float(value) == 0.0:
        return []
    v = abs(float(value))
    forms: list[str] = [_fmt_number(v), f"{_fmt_number(v * 100)}%"]
    return list(dict.fromkeys(forms))


def _value_rendered_in(value: Any, text: str) -> bool:
    for form in rendered_value_forms(value):
        if form.endswith("%"):
            pattern = r"(?<![\d.])" + re.escape(form[:-1]) + r"\s*%"
        else:
            pattern = r"(?<![\d.])" + re.escape(form) + r"(?![\d]|\.\d)"
        if re.search(pattern, text):
            return True
    return False


def extract_hidden_blackboard_keys(
    description: str | None,
    blackboard: list[dict] | None,
    *,
    rendered_value_fallback: bool = True,
) -> list[dict]:
    """Compute ``Keys(blackboard) - ReferencedKeys(description)`` deterministically.

    Returns ``[{"key", "value", ["value_str"], "match_mode"}]`` in blackboard order,
    de-duplicated case-insensitively (first occurrence wins).
    """
    refs = extract_referenced_keys(description)
    use_rendered = rendered_value_fallback and not refs and bool(description)
    text = _RICH_TAG_RE.sub("", description or "") if use_rendered else ""
    out: list[dict] = []
    seen: set[str] = set()
    for entry in blackboard or []:
        if not isinstance(entry, dict):
            continue
        key = entry.get("key")
        if not isinstance(key, str) or not key.strip():
            continue
        norm = _norm(key)
        if norm in seen:
            continue
        seen.add(norm)
        if is_key_referenced(norm, refs):
            continue
        value = entry.get("value")
        if use_rendered and _value_rendered_in(value, text):
            continue
        item: dict[str, Any] = {"key": key.strip(), "value": value}
        if entry.get("valueStr") not in (None, ""):
            item["value_str"] = entry.get("valueStr")
        item["match_mode"] = "rendered_value" if use_rendered else "template"
        out.append(item)
    return out


def level_label(index: int, total: int) -> str:
    """Human label: skills with 10 levels -> Lv1..Lv7, M1..M3; otherwise Lv{n}."""
    if total == 10 and index >= 7:
        return f"M{index - 6}"
    return f"Lv{index + 1}"


def _comparable(value: Any) -> Any:
    if isinstance(value, float):
        return round(value, 6)
    return value


def analyze_hidden_track(levels: list[dict], labels: list[str] | None = None) -> list[dict]:
    """Analyse one progression track (skill Lv1..M3, module Lv1..Lv3, ...).

    Each level is ``{"description": str, "blackboard": [...]}``. Returns one entry per
    key hidden in at least one level::

        {"key", "labels", "values", "hidden_in", "fully_hidden", "grows", "growth_kind"}

    ``values`` is aligned with ``labels`` (``None`` where the key is absent).
    """
    n = len(levels)
    labels = list(labels) if labels and len(labels) == n else [level_label(i, n) for i in range(n)]
    order: list[str] = []
    display: dict[str, str] = {}
    values: dict[str, list[Any]] = {}
    present: dict[str, list[bool]] = {}
    hidden: dict[str, list[bool]] = {}
    for idx, level in enumerate(levels):
        level = level or {}
        bb = level.get("blackboard") or []
        hidden_keys = {_norm(h["key"]) for h in extract_hidden_blackboard_keys(level.get("description"), bb)}
        seen_level: set[str] = set()
        for entry in bb:
            if not isinstance(entry, dict) or not isinstance(entry.get("key"), str) or not entry["key"].strip():
                continue
            norm = _norm(entry["key"])
            if norm in seen_level:
                continue
            seen_level.add(norm)
            if norm not in values:
                order.append(norm)
                display[norm] = entry["key"].strip()
                values[norm] = [None] * n
                present[norm] = [False] * n
                hidden[norm] = [False] * n
            values[norm][idx] = entry.get("value")
            present[norm][idx] = True
            hidden[norm][idx] = norm in hidden_keys

    results: list[dict] = []
    for norm in order:
        hidden_in = [labels[i] for i in range(n) if present[norm][i] and hidden[norm][i]]
        if not hidden_in:
            continue
        present_count = sum(present[norm])
        fully_hidden = len(hidden_in) == present_count
        distinct = {repr(_comparable(v)) for v, p in zip(values[norm], present[norm]) if p}
        growth_kind: str | None = None
        if len(distinct) > 1:
            growth_kind = "value_growth"
        elif n > 1 and 0 < present_count < n:
            growth_kind = "presence_change"
        results.append(
            {
                "key": display[norm],
                "labels": labels,
                "values": values[norm],
                "hidden_in": hidden_in,
                "fully_hidden": fully_hidden,
                "grows": bool(fully_hidden and growth_kind),
                "growth_kind": growth_kind if fully_hidden else None,
            }
        )
    return results


def detect_hidden_growth(levels: list[dict], labels: list[str] | None = None) -> list[dict]:
    """Flag keys whose values change across Lv1..M3 (or module Lv1..Lv3) although the key
    never appears in the description of any level where it is present.

    Returns ``[{"key", "kind", "labels", "values", "first_level", "first_value",
    "last_level", "last_value", "delta"}]``.
    """
    out: list[dict] = []
    for item in analyze_hidden_track(levels, labels):
        if not item["grows"]:
            continue
        pairs = [(lab, v) for lab, v in zip(item["labels"], item["values"]) if v is not None]
        first_level, first_value = pairs[0]
        last_level, last_value = pairs[-1]
        delta = None
        if all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in (first_value, last_value)):
            delta = round(float(last_value) - float(first_value), 6)
        out.append(
            {
                "key": item["key"],
                "kind": item["growth_kind"],
                "labels": item["labels"],
                "values": item["values"],
                "first_level": first_level,
                "first_value": first_value,
                "last_level": last_level,
                "last_value": last_value,
                "delta": delta,
            }
        )
    return out


def merge_hidden_summaries(tracks: Iterable[tuple[str, list[dict]]]) -> list[dict]:
    """Group per-track analyses by key -> ``[{"key", "fully_hidden", "grows", "tracks": [...]}]``."""
    grouped: dict[str, dict] = {}
    order: list[str] = []
    for track_id, items in tracks:
        for item in items:
            norm = _norm(item["key"])
            if norm not in grouped:
                order.append(norm)
                grouped[norm] = {"key": item["key"], "fully_hidden": True, "grows": False, "tracks": []}
            g = grouped[norm]
            g["fully_hidden"] = g["fully_hidden"] and item["fully_hidden"]
            g["grows"] = g["grows"] or item["grows"]
            g["tracks"].append({"track": track_id, **{k: item[k] for k in ("labels", "values", "hidden_in", "growth_kind")}})
    return [grouped[k] for k in order]
