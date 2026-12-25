"""Deterministic hashing and timestamp utilities for AKMujica."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def canonical_json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def sha256_json(data: Any) -> str:
    return sha256_text(canonical_json(data))


def make_doc_id(source_type: str, source_key: str, rev_id: str) -> str:
    return sha256_text(f"{source_type}|{source_key}|{rev_id}")


def make_mech_id(
    entity_type: str,
    entity_id: str,
    sub_id: str,
    source_layer: str,
    fingerprint: str,
) -> str:
    digest = sha256_text(f"{entity_type}|{entity_id}|{sub_id}|{source_layer}|{fingerprint}")
    return f"mech_{digest[:20]}"


def make_frame_id(entity_type: str, entity_id: str, action_name: str, source_layer: str) -> str:
    digest = sha256_text(f"{entity_type}|{entity_id}|{action_name}|{source_layer}")
    return f"frm_{digest[:20]}"


def make_snapshot_id(server: str = "CN", suffix: str | None = None) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    base = f"{server.lower()}-{stamp}"
    return f"{base}-{suffix}" if suffix else base
