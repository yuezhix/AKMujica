"""De-sensitized L4 review-draft generator & human approval gate (ADD v1.1 §5.2 sub-pipeline 4, §5.3).

* Drafts are written to ``overrides/video_inbox/<bvid>_draft.yaml`` with ``verification_status: draft``.
* Drafts contain ONLY ``source_uid`` + ``source_url`` + ``source_timestamp_sec`` provenance; no creator
  names, no video title / description (titles may carry branded series names).
* Nothing is written to ``entity_mechanics`` until a human calls :func:`approve_video_draft`, which only
  promotes candidates explicitly marked ``decision: approve`` with a human-written ``summary_zh``.
"""

from __future__ import annotations

import re
import sqlite3
from pathlib import Path
from typing import Any

import yaml

from akmujica.config import OVERRIDES_DIR, load_glossary_rules
from akmujica.hashing import canonical_json, make_mech_id, utc_now_iso
from pipelines.fusion.aliases import normalize_text_entities
from pipelines.l4_video_inbox.inbox import BVID_RE, find_forbidden_identity_keys, validate_uid

VIDEO_INBOX_DIR = OVERRIDES_DIR / "video_inbox"
DRAFT_SCHEMA_VERSION = "1.0"
PENDING_PREFIX = "【待审】"
DEFAULT_KIND_BY_GROUP = {
    "edge_interaction": "edge_interaction",
    "frame_formula": "formal_mechanic",
    "mode_pool_rng": "mode_specific",
    "enemy_skill_template": "formal_mechanic",
}
EXPLOIT_HINT_RE = re.compile(r"逃课|卡位|卡bug|bug|BUG|Bug|异常判定|穿模|非预期")
ENTITY_TYPES = frozenset({"operator", "enemy", "stage", "relic", "summon", "mode", "global"})
MECHANIC_KINDS = frozenset({"formal_mechanic", "blackboard_hidden", "edge_interaction", "exploit_bug", "mode_specific"})
MAX_EXCERPTS = 3


def compile_extraction_rules() -> list[tuple[re.Pattern[str], dict[str, Any]]]:
    rules = load_glossary_rules().extraction_rules.get("patterns", [])
    return [(re.compile(rule["pattern"]), rule) for rule in rules]


def video_url(bvid: str, timestamp_sec: int | None = None) -> str:
    base = f"https://www.bilibili.com/video/{bvid}"
    return f"{base}?t={int(timestamp_sec)}" if timestamp_sec else base


def extract_candidates(
    conn: sqlite3.Connection,
    segments: list[dict[str, Any]],
    default_kind: str = "edge_interaction",
    context_text: str = "",
) -> list[dict[str, Any]]:
    """Deterministic rule-dictionary extraction + alias normalization over transcript segments.

    Entity context carries forward from previous segments (spoken transcripts rarely repeat names).
    One candidate per (entity, mechanic_code); up to MAX_EXCERPTS excerpts are kept.
    """
    rules = compile_extraction_rules()
    context_entities = [(m["entity_type"], m["entity_id"]) for m in normalize_text_entities(conn, context_text)] if context_text else []
    carried: list[tuple[str, str]] = list(dict.fromkeys(context_entities))
    candidates: dict[tuple[str | None, str | None, str], dict[str, Any]] = {}
    for seg in segments:
        text = seg.get("text") or ""
        if not text:
            continue
        mentions = normalize_text_entities(conn, text)
        seg_entities = list(dict.fromkeys((m["entity_type"], m["entity_id"]) for m in mentions))
        aliases = sorted({m["surface"] for m in mentions})
        if seg_entities:
            carried = seg_entities
        hits = [(rx, rule) for rx, rule in rules if rx.search(text)]
        if not hits:
            continue
        targets: list[tuple[str | None, str | None]] = list(carried) or [(None, None)]
        kind = "exploit_bug" if EXPLOIT_HINT_RE.search(text) else default_kind
        ts = int(seg.get("start") or 0)
        for etype, eid in targets:
            for _rx, rule in hits:
                key = (etype, eid, rule["mechanic_code"])
                cand = candidates.get(key)
                if cand is None:
                    cand = {
                        "candidate_id": f"c{len(candidates) + 1:03d}",
                        "decision": "pending",
                        "entity_type": etype,
                        "entity_id": eid,
                        "sub_id": "general",
                        "mechanic_code": rule["mechanic_code"],
                        "mechanic_kind": kind,
                        "tags": [],
                        "structured_params": {},
                        "summary_zh": f"{PENDING_PREFIX}{eid or '未识别实体'} 涉及「{rule['tag']}」机制（{ts}s），请人工核对并改写摘要。",
                        "raw_excerpt": [],
                        "source_timestamp_sec": ts,
                        "matched_aliases": [],
                        "needs_entity": eid is None,
                    }
                    candidates[key] = cand
                if rule["tag"] not in cand["tags"]:
                    cand["tags"].append(rule["tag"])
                for pk, pv in (rule.get("params") or {}).items():
                    cand["structured_params"].setdefault(pk, pv)
                if kind == "exploit_bug":
                    cand["mechanic_kind"] = "exploit_bug"
                if text not in cand["raw_excerpt"] and len(cand["raw_excerpt"]) < MAX_EXCERPTS:
                    cand["raw_excerpt"].append(text)
                for a in aliases:
                    if a not in cand["matched_aliases"]:
                        cand["matched_aliases"].append(a)
    out = []
    for cand in candidates.values():
        cand["raw_excerpt"] = "\n".join(cand["raw_excerpt"])
        out.append(cand)
    return out


def build_video_draft(conn: sqlite3.Connection, inbox_record: dict[str, Any]) -> dict[str, Any]:
    """Build the de-sensitized draft mapping from an :func:`ingest_video` result."""
    bvid = inbox_record["bvid"]
    if not BVID_RE.match(str(bvid)):
        raise ValueError(f"invalid bvid {bvid!r}")
    group = inbox_record.get("group")
    default_kind = DEFAULT_KIND_BY_GROUP.get(group or "", "edge_interaction")
    meta = inbox_record.get("meta") or {}
    # Entity context from (already scrubbed) title only for alias resolution; title itself is NOT stored.
    context = " ".join(str(meta.get(k) or "") for k in ("title",))
    candidates = extract_candidates(conn, inbox_record.get("segments") or [], default_kind, context)
    draft = {
        "draft_schema": DRAFT_SCHEMA_VERSION,
        "verification_status": "draft",
        "bvid": bvid,
        "cid": inbox_record.get("cid"),
        "source_uid": str(inbox_record["uid"]),
        "source_url": video_url(bvid),
        "group": group,
        "duties": list(inbox_record.get("duties") or []),
        "subtitle_verified": bool(inbox_record.get("subtitle_verified")),
        "fix_flags": list(inbox_record.get("fix_keywords") or []),
        "generated_at": utc_now_iso(),
        "review": {"status": "pending", "reviewer": None, "reviewed_at": None, "promoted_mech_ids": []},
        "candidates": candidates,
    }
    leftovers = find_forbidden_identity_keys(draft)
    if leftovers:
        raise ValueError(f"draft contains forbidden identity keys: {leftovers}")
    return draft


def _dump(draft: dict[str, Any], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    header = "# L4 video review draft (de-sensitized). NEVER add creator names. verification_status stays 'draft'.\n"
    path.write_text(header + yaml.safe_dump(draft, allow_unicode=True, sort_keys=False), encoding="utf-8")


def generate_video_draft(conn: sqlite3.Connection, inbox_record: dict[str, Any], out_dir: Path | None = None) -> Path:
    """Write ``<out_dir>/<bvid>_draft.yaml`` (default ``overrides/video_inbox``) and return its path."""
    draft = build_video_draft(conn, inbox_record)
    path = Path(out_dir or VIDEO_INBOX_DIR) / f"{draft['bvid']}_draft.yaml"
    _dump(draft, path)
    return path


def load_video_draft(path: Path) -> dict[str, Any]:
    with Path(path).open("r", encoding="utf-8") as fh:
        data = yaml.safe_load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"{path}: draft must be a mapping")
    return data


def approve_video_draft(conn: sqlite3.Connection, draft_path: Path, reviewer: str) -> list[str]:
    """Promote human-approved draft candidates into entity_mechanics (L4_video / verified).

    Requirements: draft still ``verification_status: draft``; whitelisted ``source_uid``; no identity keys;
    each promoted candidate has ``decision: approve``, a resolved entity and a human-written summary.
    ``source_uid`` is stored only in the backend table (public views never project it).
    """
    reviewer = (reviewer or "").strip()
    if not reviewer:
        raise ValueError("reviewer is required for approval")
    draft = load_video_draft(Path(draft_path))
    if draft.get("verification_status") != "draft":
        raise ValueError("only drafts with verification_status='draft' can be approved")
    leftovers = find_forbidden_identity_keys(draft)
    if leftovers:
        raise ValueError(f"draft contains forbidden identity keys: {leftovers}")
    bvid = str(draft.get("bvid") or "")
    if not BVID_RE.match(bvid):
        raise ValueError(f"invalid bvid {bvid!r}")
    uid = str(draft.get("source_uid") or "")
    validate_uid(uid, allow_unlisted=False)

    approved = [c for c in draft.get("candidates") or [] if isinstance(c, dict) and c.get("decision") == "approve"]
    if not approved:
        raise ValueError("no candidates marked 'decision: approve'")
    glossary = {r["mechanic_code"] for r in conn.execute("SELECT mechanic_code FROM mechanic_glossary")}
    now = utc_now_iso()
    promoted: list[str] = []
    for cand in approved:
        cid = cand.get("candidate_id", "?")
        etype, eid = cand.get("entity_type"), cand.get("entity_id")
        if etype not in ENTITY_TYPES or not eid:
            raise ValueError(f"candidate {cid}: entity_type/entity_id must be resolved before approval")
        summary = str(cand.get("summary_zh") or "").strip()
        if not summary or summary.startswith(PENDING_PREFIX):
            raise ValueError(f"candidate {cid}: summary_zh must be rewritten by the reviewer")
        kind = cand.get("mechanic_kind") or "edge_interaction"
        if kind not in MECHANIC_KINDS:
            raise ValueError(f"candidate {cid}: invalid mechanic_kind {kind!r}")
        code = cand.get("mechanic_code")
        if code is not None and code not in glossary:
            raise ValueError(f"candidate {cid}: unknown mechanic_code {code!r}")
        params = cand.get("structured_params") or {}
        if not isinstance(params, dict):
            raise ValueError(f"candidate {cid}: structured_params must be a mapping")
        sub_id = str(cand.get("sub_id") or "general")
        ts = cand.get("source_timestamp_sec")
        ts = int(ts) if ts is not None else None
        excerpt = cand.get("raw_excerpt") or summary
        if isinstance(excerpt, list):
            excerpt = "\n".join(str(x) for x in excerpt)
        mech_id = make_mech_id(etype, eid, sub_id, "L4_video", f"{bvid}|{cid}|{code}")
        conn.execute(
            """
            INSERT INTO entity_mechanics (
                mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind, tags_json,
                structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid, source_url,
                source_timestamp_sec, source_revid, discovered_version, confidence, verification_status,
                patch_status, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'L4_video', ?, ?, ?, NULL, ?, ?, 'verified', 'active', ?)
            ON CONFLICT(mech_id) DO UPDATE SET
                mechanic_kind = excluded.mechanic_kind,
                tags_json = excluded.tags_json,
                structured_params_json = excluded.structured_params_json,
                summary_zh = excluded.summary_zh,
                raw_excerpt = excluded.raw_excerpt,
                source_timestamp_sec = excluded.source_timestamp_sec,
                discovered_version = excluded.discovered_version,
                confidence = excluded.confidence,
                updated_at = excluded.updated_at
            """,
            (
                mech_id, etype, eid, sub_id, code, kind, canonical_json(list(cand.get("tags") or [])),
                canonical_json(params) if params else None, summary, str(excerpt), uid, video_url(bvid, ts), ts,
                cand.get("discovered_version"), float(cand.get("confidence", 0.85)), now,
            ),
        )
        promoted.append(mech_id)

    draft["review"] = {"status": "approved", "reviewer": reviewer, "reviewed_at": now, "promoted_mech_ids": promoted}
    _dump(draft, Path(draft_path))
    return promoted


def pending_drafts(inbox_dir: Path | None = None) -> list[Path]:
    """List drafts awaiting review."""
    out = []
    for path in sorted(Path(inbox_dir or VIDEO_INBOX_DIR).glob("*_draft.yaml")):
        try:
            if (load_video_draft(path).get("review") or {}).get("status") != "approved":
                out.append(path)
        except (ValueError, yaml.YAMLError):
            out.append(path)
    return out


__all__ = [
    "approve_video_draft",
    "build_video_draft",
    "extract_candidates",
    "generate_video_draft",
    "load_video_draft",
    "pending_drafts",
    "video_url",
]
