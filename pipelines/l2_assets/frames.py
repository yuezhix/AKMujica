"""30 FPS logic-frame attack math, C#/.NET banker's rounding and idempotent DB upsert helpers.

Formula (glossary FRAME_30FPS_ASPD):
    frames = banker_round(base_attack_time * fps / (clamp(attack_speed, min_aspd, max_aspd) / 100))

Decimal arithmetic is used on the *decimal intent* of the inputs (``repr`` of floats) so that ties such as
``1.05 s * 30 = 31.5`` are resolved by round-half-to-even exactly like ``System.Math.Round`` (MidpointRounding.ToEven)
instead of being perturbed by binary floating-point noise.
"""

from __future__ import annotations

import json
import math
import sqlite3
from decimal import ROUND_HALF_EVEN, Decimal
from typing import Any, Iterable

from akmujica.hashing import canonical_json, make_frame_id, utc_now_iso
from akmujica.models import EntityMechanicRecord, FrameDataRecord

LOGIC_FPS = 30
MODERN_MIN_ASPD = 20.0
LEGACY_MIN_ASPD = 10.0
MAX_ASPD = 600.0

Number = int | float | Decimal | str


# ---------------------------------------------------------------------------
# Rounding & frame math
# ---------------------------------------------------------------------------


def _to_decimal(value: Number) -> Decimal:
    """Convert to Decimal preserving the decimal intent of floats (``1.05`` -> ``Decimal('1.05')``)."""
    if isinstance(value, bool):
        raise TypeError("bool is not a valid numeric input")
    if isinstance(value, Decimal):
        dec = value
    elif isinstance(value, int):
        dec = Decimal(value)
    elif isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"non-finite numeric input: {value!r}")
        dec = Decimal(repr(value))
    elif isinstance(value, str):
        dec = Decimal(value.strip())
    else:
        raise TypeError(f"unsupported numeric type: {type(value).__name__}")
    if not dec.is_finite():
        raise ValueError(f"non-finite numeric input: {value!r}")
    return dec


def banker_round(value: float | Decimal | int) -> int:
    """Exact C#/.NET ``Math.Round`` default (round half to even): 0.5->0, 1.5->2, 2.5->2, 3.5->4, -2.5->-2.

    Floats are rounded on their *exact* binary value (``Decimal(float)``), which is precisely what .NET does for
    ``double``; midpoints like ``2.5`` are exactly representable so ties are detected exactly.
    """
    if isinstance(value, bool):
        raise TypeError("bool is not a valid numeric input")
    if isinstance(value, int):
        return int(value)
    if isinstance(value, Decimal):
        dec = value
    else:
        fval = float(value)
        if not math.isfinite(fval):
            raise ValueError(f"cannot round non-finite value {value!r}")
        dec = Decimal(fval)
    if not dec.is_finite():
        raise ValueError(f"cannot round non-finite value {value!r}")
    return int(dec.quantize(Decimal(1), rounding=ROUND_HALF_EVEN))


def clamp_attack_speed(
    attack_speed: Number, min_aspd: Number = MODERN_MIN_ASPD, max_aspd: Number = MAX_ASPD
) -> Decimal:
    lo, hi, aspd = _to_decimal(min_aspd), _to_decimal(max_aspd), _to_decimal(attack_speed)
    if lo <= 0 or hi < lo:
        raise ValueError(f"invalid attack speed bounds [{min_aspd}, {max_aspd}]")
    return min(max(aspd, lo), hi)


def _exact_interval_frames(
    base_attack_time: Number, attack_speed: Number, fps: int, min_aspd: Number, max_aspd: Number
) -> Decimal:
    bat = _to_decimal(base_attack_time)
    if bat <= 0:
        raise ValueError("base_attack_time must be > 0")
    if not isinstance(fps, int) or isinstance(fps, bool) or fps <= 0:
        raise ValueError("fps must be a positive integer")
    aspd = clamp_attack_speed(attack_speed, min_aspd, max_aspd)
    return bat * Decimal(fps) * Decimal(100) / aspd


def compute_attack_interval_frames(
    base_attack_time: float,
    attack_speed: float = 100.0,
    fps: int = LOGIC_FPS,
    min_aspd: float = MODERN_MIN_ASPD,
    max_aspd: float = MAX_ASPD,
) -> int:
    """Integer logic frames between two attacks (modern clamp [20, 600]; pass ``min_aspd=10`` for legacy)."""
    exact = _exact_interval_frames(base_attack_time, attack_speed, fps, min_aspd, max_aspd)
    return max(1, banker_round(exact))


def compute_attack_interval_seconds(
    base_attack_time: float,
    attack_speed: float = 100.0,
    fps: int = LOGIC_FPS,
    min_aspd: float = MODERN_MIN_ASPD,
    max_aspd: float = MAX_ASPD,
) -> float:
    return compute_attack_interval_frames(base_attack_time, attack_speed, fps, min_aspd, max_aspd) / fps


def compute_attacks_per_second(
    base_attack_time: float,
    attack_speed: float = 100.0,
    fps: int = LOGIC_FPS,
    min_aspd: float = MODERN_MIN_ASPD,
    max_aspd: float = MAX_ASPD,
) -> float:
    """Effective attacks per second after frame quantization (``fps / frames``)."""
    return fps / compute_attack_interval_frames(base_attack_time, attack_speed, fps, min_aspd, max_aspd)


def compute_aspd_breakpoints(
    base_attack_time: float,
    min_aspd: float = MODERN_MIN_ASPD,
    max_aspd: float = MAX_ASPD,
    fps: int = LOGIC_FPS,
) -> list[dict[str, Any]]:
    """Group every integer attack speed in [min_aspd, max_aspd] into frame-count bands ("攻速档位").

    Returns bands ordered by ascending attack speed (descending frames)::

        {"frames", "attack_speed_min", "attack_speed_max", "interval_sec", "attacks_per_second"}

    ``attack_speed_min`` is the exact integer breakpoint where the band starts.
    """
    lo = math.ceil(float(min_aspd))
    hi = math.floor(float(max_aspd))
    bands: list[dict[str, Any]] = []
    for aspd in range(lo, hi + 1):
        frames = compute_attack_interval_frames(base_attack_time, aspd, fps, min_aspd, max_aspd)
        if bands and bands[-1]["frames"] == frames:
            bands[-1]["attack_speed_max"] = aspd
            continue
        bands.append(
            {
                "frames": frames,
                "attack_speed_min": aspd,
                "attack_speed_max": aspd,
                "interval_sec": frames / fps,
                "attacks_per_second": fps / frames,
            }
        )
    return bands


# ---------------------------------------------------------------------------
# DB upsert helpers (shared by L2 prefab and L3 wiki ingestion)
# ---------------------------------------------------------------------------


def upsert_frame_data(conn: sqlite3.Connection, record: FrameDataRecord) -> str:
    """Idempotent upsert keyed by UNIQUE(entity_type, entity_id, action_name, source_layer); returns frame_id."""
    frame_id = record.frame_id or make_frame_id(
        record.entity_type, record.entity_id, record.action_name, record.source_layer
    )
    conn.execute(
        """
        INSERT INTO frame_data (
            frame_id, entity_type, entity_id, action_name, base_attack_time, attack_frame,
            backswing_frames, total_frames, projectile_speed, splash_radius, source_layer,
            source_ref, verified_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_type, entity_id, action_name, source_layer) DO UPDATE SET
            base_attack_time = COALESCE(excluded.base_attack_time, frame_data.base_attack_time),
            attack_frame = COALESCE(excluded.attack_frame, frame_data.attack_frame),
            backswing_frames = COALESCE(excluded.backswing_frames, frame_data.backswing_frames),
            total_frames = COALESCE(excluded.total_frames, frame_data.total_frames),
            projectile_speed = COALESCE(excluded.projectile_speed, frame_data.projectile_speed),
            splash_radius = COALESCE(excluded.splash_radius, frame_data.splash_radius),
            source_ref = COALESCE(excluded.source_ref, frame_data.source_ref),
            verified_version = COALESCE(excluded.verified_version, frame_data.verified_version)
        """,
        (
            frame_id,
            record.entity_type,
            record.entity_id,
            record.action_name,
            record.base_attack_time,
            record.attack_frame,
            record.backswing_frames,
            record.total_frames,
            record.projectile_speed,
            record.splash_radius,
            record.source_layer,
            record.source_ref,
            record.verified_version,
        ),
    )
    row = conn.execute(
        """
        SELECT frame_id FROM frame_data
        WHERE entity_type = ? AND entity_id = ? AND action_name = ? AND source_layer = ?
        """,
        (record.entity_type, record.entity_id, record.action_name, record.source_layer),
    ).fetchone()
    return str(row[0])


def mechanic_code_exists(conn: sqlite3.Connection, mechanic_code: str | None) -> bool:
    if not mechanic_code:
        return False
    row = conn.execute("SELECT 1 FROM mechanic_glossary WHERE mechanic_code = ?", (mechanic_code,)).fetchone()
    return row is not None


def upsert_entity_mechanic(conn: sqlite3.Connection, record: EntityMechanicRecord) -> str:
    """Idempotent upsert into entity_mechanics keyed by deterministic mech_id.

    - Unknown mechanic codes (not seeded in mechanic_glossary) are nulled to respect the FK and kept in
      ``structured_params.unresolved_mechanic_code``.
    - Human review is never clobbered: ``verified`` rows keep their verification_status.
    - A previously auto-deprecated auto_parsed row that re-appears is re-activated.
    - ``updated_at`` only moves when content actually changed (byte-stable re-runs).
    """
    code = record.mechanic_code
    params = dict(record.structured_params) if record.structured_params is not None else None
    if code and not mechanic_code_exists(conn, code):
        params = dict(params or {})
        params["unresolved_mechanic_code"] = code
        code = None
    tags_json = canonical_json(list(record.tags))
    params_json = canonical_json(params) if params is not None else None
    now = record.updated_at or utc_now_iso()
    conn.execute(
        """
        INSERT INTO entity_mechanics (
            mech_id, entity_type, entity_id, sub_id, mechanic_code, mechanic_kind, tags_json,
            structured_params_json, summary_zh, raw_excerpt, source_layer, source_uid, source_url,
            source_timestamp_sec, source_revid, discovered_version, confidence, verification_status,
            patch_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(mech_id) DO UPDATE SET
            updated_at = CASE
                WHEN entity_mechanics.mechanic_code IS excluded.mechanic_code
                 AND entity_mechanics.mechanic_kind IS excluded.mechanic_kind
                 AND entity_mechanics.tags_json IS excluded.tags_json
                 AND entity_mechanics.structured_params_json IS excluded.structured_params_json
                 AND entity_mechanics.summary_zh IS excluded.summary_zh
                 AND entity_mechanics.raw_excerpt IS excluded.raw_excerpt
                 AND entity_mechanics.source_url IS excluded.source_url
                 AND entity_mechanics.source_revid IS excluded.source_revid
                 AND NOT (entity_mechanics.patch_status = 'deprecated'
                          AND entity_mechanics.verification_status = 'auto_parsed')
                THEN entity_mechanics.updated_at ELSE excluded.updated_at END,
            mechanic_code = excluded.mechanic_code,
            mechanic_kind = excluded.mechanic_kind,
            tags_json = excluded.tags_json,
            structured_params_json = excluded.structured_params_json,
            summary_zh = excluded.summary_zh,
            raw_excerpt = excluded.raw_excerpt,
            source_uid = COALESCE(excluded.source_uid, entity_mechanics.source_uid),
            source_url = excluded.source_url,
            source_timestamp_sec = excluded.source_timestamp_sec,
            source_revid = excluded.source_revid,
            discovered_version = COALESCE(entity_mechanics.discovered_version, excluded.discovered_version),
            confidence = excluded.confidence,
            verification_status = CASE
                WHEN entity_mechanics.verification_status IN ('verified', 'needs_recheck')
                THEN entity_mechanics.verification_status ELSE excluded.verification_status END,
            patch_status = CASE
                WHEN entity_mechanics.patch_status = 'deprecated'
                 AND entity_mechanics.verification_status = 'auto_parsed'
                THEN 'active' ELSE entity_mechanics.patch_status END
        """,
        (
            record.mech_id,
            record.entity_type,
            record.entity_id,
            record.sub_id,
            code,
            record.mechanic_kind,
            tags_json,
            params_json,
            record.summary_zh,
            record.raw_excerpt,
            record.source_layer,
            record.source_uid,
            record.source_url,
            record.source_timestamp_sec,
            record.source_revid,
            record.discovered_version,
            record.confidence,
            record.verification_status,
            record.patch_status,
            now,
        ),
    )
    return record.mech_id


def deprecate_stale_mechanics(
    conn: sqlite3.Connection,
    entity_type: str,
    entity_id: str,
    source_layer: str,
    keep_mech_ids: Iterable[str],
    source_url: str | None = None,
) -> int:
    """Mark auto_parsed rows of one (entity, source_layer[, source_url]) not re-emitted by a re-parse as deprecated.

    Rows touched by humans (verified / needs_recheck) are never auto-deprecated.
    """
    keep = sorted(set(keep_mech_ids))
    sql = """
        UPDATE entity_mechanics
        SET patch_status = 'deprecated', updated_at = ?
        WHERE entity_type = ? AND entity_id = ? AND source_layer = ?
          AND verification_status = 'auto_parsed' AND patch_status = 'active'
    """
    args: list[Any] = [utc_now_iso(), entity_type, entity_id, source_layer]
    if source_url is not None:
        sql += " AND source_url = ?"
        args.append(source_url)
    if keep:
        sql += f" AND mech_id NOT IN ({','.join('?' for _ in keep)})"
        args.extend(keep)
    cur = conn.execute(sql, args)
    return int(cur.rowcount or 0)


def load_json_column(raw: str | None, default: Any = None) -> Any:
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default
