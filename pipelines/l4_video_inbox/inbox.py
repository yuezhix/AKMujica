"""De-sensitized L4 video inbox ingestion (ADD v1.1 §3.2, §5.1 Track D, §5.2 sub-pipeline 4, §7.2).

Hard rules enforced here:

* NO crawling, NO anti-bot/-352/captcha bypass: this module only accepts payloads the user has
  locally obtained (favorites / BV list hand-in) and passes in explicitly.
* Only whitelisted numeric ``uid`` from ``sources/video_sources.yaml`` are accepted.
* Every creator identity field (name / nickname / uname / owner.name / author / creator / handle /
  avatar / sign ...) is stripped recursively; free text is scrubbed of @mentions, bracketed branding
  and self-introductions. Only ``uid`` + ``bvid`` (+ ``cid``) are retained as backend provenance.
* Subtitles must be verified to belong to the expected ``cid`` (prevents cross-video subtitle mixups).
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Iterable, Mapping
from typing import Any
from urllib.parse import parse_qs, urlparse

from akmujica.config import FORBIDDEN_L4_IDENTITY_KEYS, VideoSourceEntry, VideoSourcesRegistry, load_video_sources
from akmujica.db import create_snapshot, record_raw_document
from akmujica.hashing import canonical_json, make_snapshot_id, sha256_text
from pipelines.fusion.aliases import normalize_text_entities
from pipelines.fusion.lifecycle import flag_suspected_fixed

FORBIDDEN_IDENTITY_FIELDS: frozenset[str] = frozenset(
    {k.lower() for k in FORBIDDEN_L4_IDENTITY_KEYS}
    | {
        "name", "nickname", "nick", "uname", "up_name", "upname", "owner_name", "author", "author_name",
        "creator", "creator_name", "handle", "column_name", "series", "series_title", "season_title",
        "face", "avatar", "sign", "staff", "member", "vip", "official", "official_verify", "nameplate",
        "pendant", "fans_medal", "user_sailing", "real_name",
    }
)
FIX_KEYWORDS: tuple[str, ...] = ("已修复", "热更修复", "已失效", "已被修复", "已经修复", "已经失效")
BVID_RE = re.compile(r"^BV[0-9A-Za-z]{10}$")

# Top-level metadata keys retained after recursive stripping (whitelist projection).
ALLOWED_META_KEYS = ("bvid", "aid", "cid", "title", "desc", "pubdate", "ctime", "duration", "pages", "tname", "tags", "dynamic")
_REDACTED = "[已去敏]"
_MENTION_RE = re.compile(r"@[^\s@:：,，。!！?？]{1,32}")
_BRANDING_RE = re.compile(r"【[^】]{0,40}】|〖[^〗]{0,40}〗|『[^』]{0,40}』")
_SELF_INTRO_RE = re.compile(r"((?:大家好|哈喽|你们好|各位好)[啊呀鸭]?[，,!！~\s]*(?:我是|这里是))([^，,。！!？?\s]{1,16})")
_CHANNEL_RE = re.compile(r"(欢迎(?:收看|来到|观看))([^，,。！!？?\s]{1,20})")


# ----------------------------------------------------------------------------------------------
# De-sensitization
# ----------------------------------------------------------------------------------------------

def strip_identity_fields(obj: Any) -> Any:
    """Recursively drop every forbidden identity key (case-insensitive) from dicts / lists."""
    if isinstance(obj, Mapping):
        return {k: strip_identity_fields(v) for k, v in obj.items() if str(k).lower() not in FORBIDDEN_IDENTITY_FIELDS}
    if isinstance(obj, (list, tuple)):
        return [strip_identity_fields(v) for v in obj]
    return obj


def collect_identity_values(obj: Any, depth: int = 0) -> set[str]:
    """Harvest string values held under forbidden identity keys (e.g. owner.name) so free text can be
    redacted of them. The harvested values are used transiently and NEVER persisted."""
    found: set[str] = set()
    if depth > 8:
        return found
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            if str(k).lower() in FORBIDDEN_IDENTITY_FIELDS and str(k).lower() not in ("face", "avatar"):
                if isinstance(v, str) and len(v.strip()) >= 2:
                    found.add(v.strip())
                elif isinstance(v, (Mapping, list, tuple)):
                    found |= {s for s in _all_strings(v) if len(s) >= 2}
            elif isinstance(v, (Mapping, list, tuple)):
                found |= collect_identity_values(v, depth + 1)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            found |= collect_identity_values(v, depth + 1)
    return found


def _all_strings(obj: Any) -> set[str]:
    if isinstance(obj, str):
        return {obj.strip()}
    if isinstance(obj, Mapping):
        out: set[str] = set()
        for k, v in obj.items():
            if str(k).lower() in ("name", "uname", "nickname", "nick", "handle"):
                out |= _all_strings(v)
            elif isinstance(v, (Mapping, list, tuple)):
                out |= _all_strings(v)
        return out
    if isinstance(obj, (list, tuple)):
        out = set()
        for v in obj:
            out |= _all_strings(v)
        return out
    return set()


def find_forbidden_identity_keys(obj: Any, path: str = "") -> list[str]:
    """Return dotted paths of any forbidden identity keys still present (empty list == clean)."""
    found: list[str] = []
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            p = f"{path}.{k}" if path else str(k)
            if str(k).lower() in FORBIDDEN_IDENTITY_FIELDS:
                found.append(p)
            found.extend(find_forbidden_identity_keys(v, p))
    elif isinstance(obj, (list, tuple)):
        for i, v in enumerate(obj):
            found.extend(find_forbidden_identity_keys(v, f"{path}[{i}]"))
    return found


def scrub_text(text: Any, redact_terms: Iterable[str] = ()) -> str:
    """Remove creator identity traces from free text: @mentions, bracketed branding, self-intros."""
    if text is None:
        return ""
    out = str(text)
    for term in sorted({t for t in redact_terms if t and t.strip()}, key=len, reverse=True):
        out = out.replace(term, _REDACTED)
    out = _MENTION_RE.sub("", out)
    out = _BRANDING_RE.sub("", out)
    out = _SELF_INTRO_RE.sub(lambda m: m.group(1) + _REDACTED, out)
    out = _CHANNEL_RE.sub(lambda m: m.group(1) + _REDACTED, out)
    return re.sub(r"[ \t]{2,}", " ", out).strip()


# ----------------------------------------------------------------------------------------------
# Whitelist & cid validation
# ----------------------------------------------------------------------------------------------

def validate_uid(
    uid: Any,
    registry: VideoSourcesRegistry | None = None,
    allow_unlisted: bool = False,
) -> VideoSourceEntry | None:
    """Return the whitelist entry for ``uid``; raise ValueError for unregistered uids unless allow_unlisted."""
    uid_str = "" if uid is None or isinstance(uid, bool) else str(uid).strip()
    if not uid_str.isdigit():
        raise ValueError(f"uid must be a numeric string, got {uid!r}")
    reg = registry or load_video_sources()
    entry = reg.get_by_uid(uid_str)
    if entry is None and not allow_unlisted:
        raise ValueError(f"uid {uid_str} is not registered in the video_sources.yaml whitelist")
    return entry


def _norm_cid(value: Any) -> str | None:
    if value is None or isinstance(value, bool):
        return None
    s = str(value).strip()
    return s if s.isdigit() and int(s) > 0 else None


def _meta_cids(meta: Any, depth: int = 0) -> list[str]:
    found: list[str] = []
    if depth > 5:
        return found
    if isinstance(meta, Mapping):
        for k, v in meta.items():
            if str(k).lower() in ("cid", "subtitle_cid", "video_cid"):
                found.append(_norm_cid(v) or f"invalid:{v!r}")
            elif isinstance(v, (Mapping, list, tuple)):
                found.extend(_meta_cids(v, depth + 1))
    elif isinstance(meta, (list, tuple)):
        for v in meta:
            found.extend(_meta_cids(v, depth + 1))
    return found


def validate_subtitle_cid(expected_cid: int | str, subtitle_url: str, subtitle_meta: dict | None = None) -> bool:
    """Strictly verify a subtitle link / metadata belongs to ``expected_cid``.

    * any explicit ``cid``/``oid`` query parameter in the URL must equal the expected cid;
    * any ``cid`` declared in ``subtitle_meta`` (recursively) must equal the expected cid;
    * and there must be positive evidence: the cid appears in the URL (query or path digits, as in
      ``ai_subtitle/prod/{aid}{cid}{hash}``) or the metadata declares the matching cid.
    """
    expected = _norm_cid(expected_cid)
    if expected is None:
        return False
    url = (subtitle_url or "").strip()
    url_evidence = False
    if url:
        normalized = url if "://" in url else ("https:" + url if url.startswith("//") else "https://" + url)
        try:
            parsed = urlparse(normalized)
        except ValueError:
            return False
        query = parse_qs(parsed.query)
        query_cids = [v for key, vals in query.items() if key.lower() in ("cid", "oid") for v in vals]
        for qc in query_cids:
            if _norm_cid(qc) != expected:
                return False
        if query_cids:
            url_evidence = True
        elif any(expected in run for run in re.findall(r"\d+", parsed.path)):
            url_evidence = True
    meta_evidence = False
    if subtitle_meta:
        cids = _meta_cids(subtitle_meta)
        if any(c != expected for c in cids):
            return False
        meta_evidence = bool(cids)
    return url_evidence or meta_evidence


# ----------------------------------------------------------------------------------------------
# Pinned comment fix / invalidation detection
# ----------------------------------------------------------------------------------------------

def detect_fix_keywords(text: str | None) -> list[str]:
    """Return the fix/invalidation keywords present in a pinned comment (in declaration order)."""
    if not text:
        return []
    return [kw for kw in FIX_KEYWORDS if kw in text]


def flag_mechanics_for_fix(conn: sqlite3.Connection, bvid: str, pinned_comment: str | None) -> list[str]:
    """Flag mechanics invalidated by a publisher pinned-comment erratum.

    Targets: (a) L4 mechanics sourced from this ``bvid``; (b) live edge_interaction / exploit_bug
    mechanics of entities mentioned (via aliases) in the pinned comment. Verified/auto_parsed rows go to
    ``needs_recheck``; live rows become ``suspected_fixed``.
    """
    if not detect_fix_keywords(pinned_comment):
        return []
    candidates: list[str] = []
    for row in conn.execute(
        """
        SELECT mech_id FROM entity_mechanics
        WHERE source_layer = 'L4_video' AND instr(COALESCE(source_url, ''), ?) > 0
          AND patch_status IN ('active', 'suspected_fixed')
        ORDER BY mech_id
        """,
        (bvid,),
    ):
        candidates.append(row["mech_id"])
    for mention in normalize_text_entities(conn, pinned_comment or ""):
        for row in conn.execute(
            """
            SELECT mech_id FROM entity_mechanics
            WHERE entity_type = ? AND entity_id = ? AND mechanic_kind IN ('edge_interaction', 'exploit_bug')
              AND patch_status IN ('active', 'suspected_fixed')
            ORDER BY mech_id
            """,
            (mention["entity_type"], mention["entity_id"]),
        ):
            if row["mech_id"] not in candidates:
                candidates.append(row["mech_id"])
    flagged = []
    for mech_id in candidates:
        if flag_suspected_fixed(conn, mech_id):
            flagged.append(mech_id)
    return flagged


# ----------------------------------------------------------------------------------------------
# Ingestion
# ----------------------------------------------------------------------------------------------

def _pinned_text(pinned: Any) -> str | None:
    if pinned is None:
        return None
    if isinstance(pinned, str):
        return pinned
    if isinstance(pinned, Mapping):
        content = pinned.get("content")
        if isinstance(content, Mapping):
            return str(content.get("message") or "")
        if isinstance(content, str):
            return content
        for key in ("message", "text"):
            if isinstance(pinned.get(key), str):
                return pinned[key]
    return None


def normalize_transcript(transcript: Any, redact_terms: Iterable[str] = ()) -> list[dict[str, Any]]:
    """Normalize Bilibili subtitle JSON (``body`` with from/to/content), segment lists or plain text."""
    if transcript is None:
        return []
    if isinstance(transcript, str):
        items: list[Any] = [{"start": 0, "end": None, "text": transcript}]
    elif isinstance(transcript, Mapping):
        items = list(transcript.get("body") or transcript.get("segments") or [])
    else:
        items = list(transcript)
    segments: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, str):
            item = {"start": 0, "text": item}
        if not isinstance(item, Mapping):
            continue
        text = item.get("content", item.get("text"))
        if not text:
            continue
        start = item.get("from", item.get("start", 0)) or 0
        end = item.get("to", item.get("end"))
        segments.append(
            {
                "start": float(start),
                "end": float(end) if end is not None else None,
                "text": scrub_text(text, redact_terms),
            }
        )
    return segments


def build_desensitized_meta(data: Mapping[str, Any], uid: str, entry: VideoSourceEntry | None, redact_terms: Iterable[str] = ()) -> dict[str, Any]:
    terms = list(redact_terms)
    stripped = strip_identity_fields(dict(data))
    meta: dict[str, Any] = {k: stripped[k] for k in ALLOWED_META_KEYS if k in stripped}
    for key in ("title", "desc", "dynamic"):
        if key in meta:
            meta[key] = scrub_text(meta[key], terms)
    if isinstance(meta.get("pages"), list):
        pages = []
        for page in meta["pages"]:
            if isinstance(page, Mapping):
                pages.append({k: (scrub_text(v, terms) if k == "part" else v) for k, v in page.items() if k in ("cid", "page", "part", "duration")})
        meta["pages"] = pages
    if isinstance(meta.get("tags"), list):
        meta["tags"] = [scrub_text(t if isinstance(t, str) else (t.get("tag_name") if isinstance(t, Mapping) else ""), terms) for t in meta["tags"]]
        meta["tags"] = [t for t in meta["tags"] if t]
    meta["uid"] = uid
    if entry is not None:
        meta["group"] = entry.group
        meta["duties"] = list(entry.duties)
    leftovers = find_forbidden_identity_keys(meta)
    if leftovers:  # defense in depth; should be unreachable
        raise ValueError(f"de-sensitization failed, forbidden keys remain: {leftovers}")
    return meta


def ingest_video(
    conn: sqlite3.Connection,
    payload: Mapping[str, Any],
    snapshot_id: str | None = None,
    *,
    transcript: Any = None,
    transcript_source: str = "subtitle",
    subtitle_url: str | None = None,
    subtitle_meta: dict | None = None,
    pinned_comment: Any = None,
    registry: VideoSourcesRegistry | None = None,
    allow_unlisted: bool = False,
    redact_terms: Iterable[str] = (),
) -> dict[str, Any]:
    """Archive one hand-delivered video (metadata + optional transcript) into raw_documents, de-sensitized.

    ``transcript_source`` is ``"subtitle"`` (CC / ai-zh subtitle; cid verification mandatory) or ``"asr"``
    (local FunASR / Whisper output on the user's own audio extraction; no subtitle link to verify).
    """
    data: Mapping[str, Any] = payload
    inner = payload.get("data") if isinstance(payload, Mapping) else None
    if isinstance(inner, Mapping) and "bvid" in inner:
        data = inner
    owner = data.get("owner") if isinstance(data.get("owner"), Mapping) else {}
    uid_raw = data.get("uid", data.get("mid", owner.get("mid")))
    entry = validate_uid(uid_raw, registry, allow_unlisted=allow_unlisted)
    uid = str(uid_raw).strip()
    if owner.get("mid") is not None and str(owner.get("mid")).strip() != uid:
        raise ValueError("owner.mid does not match declared uid")

    bvid = str(data.get("bvid") or "").strip()
    if not BVID_RE.match(bvid):
        raise ValueError(f"invalid bvid {bvid!r}")
    cid = _norm_cid(data.get("cid"))
    if cid is None and isinstance(data.get("pages"), list) and data["pages"]:
        first = data["pages"][0]
        cid = _norm_cid(first.get("cid")) if isinstance(first, Mapping) else None

    terms = list(redact_terms) + sorted(collect_identity_values(payload))
    if isinstance(pinned_comment, Mapping):
        terms += sorted(collect_identity_values(pinned_comment))
    segments: list[dict[str, Any]] = []
    subtitle_verified = False
    if transcript is not None:
        if transcript_source not in ("subtitle", "asr"):
            raise ValueError(f"transcript_source must be 'subtitle' or 'asr', got {transcript_source!r}")
        if cid is None:
            raise ValueError("cid is required to attach a transcript")
        if transcript_source == "subtitle":
            if not validate_subtitle_cid(cid, subtitle_url or "", subtitle_meta):
                raise ValueError(f"subtitle does not belong to cid {cid}; refusing cross-video transcript")
            subtitle_verified = True
        segments = normalize_transcript(transcript, terms)

    pinned_raw = pinned_comment if pinned_comment is not None else data.get("pinned_comment")
    pinned = scrub_text(_pinned_text(pinned_raw), terms) if pinned_raw is not None else None

    meta = build_desensitized_meta(data, uid, entry, terms)
    meta["cid"] = cid
    if pinned is not None:
        meta["pinned_comment"] = pinned

    sid = snapshot_id or create_snapshot(conn, server="CN", snapshot_id=make_snapshot_id("CN", "l4inbox"))
    meta_json = canonical_json(meta)
    meta_doc = record_raw_document(conn, sid, "bili_meta", bvid, sha256_text(meta_json)[:16], meta_json)

    transcript_doc = None
    if transcript is not None:
        tr_payload = {
            "bvid": bvid,
            "cid": cid,
            "uid": uid,
            "transcript_source": transcript_source,
            "subtitle_verified": subtitle_verified,
            "segments": segments,
        }
        tr_json = canonical_json(tr_payload)
        transcript_doc = record_raw_document(conn, sid, "bili_transcript", f"{bvid}:{cid}", sha256_text(tr_json)[:16], tr_json)

    fix_keywords = detect_fix_keywords(pinned)
    flagged = flag_mechanics_for_fix(conn, bvid, pinned) if fix_keywords else []

    return {
        "snapshot_id": sid,
        "bvid": bvid,
        "cid": cid,
        "uid": uid,
        "group": entry.group if entry else None,
        "duties": list(entry.duties) if entry else [],
        "whitelisted": entry is not None,
        "meta": meta,
        "segments": segments,
        "subtitle_verified": subtitle_verified,
        "meta_doc_id": meta_doc,
        "transcript_doc_id": transcript_doc,
        "fix_keywords": fix_keywords,
        "flagged_mech_ids": flagged,
    }
