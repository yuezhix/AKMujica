"""Offline skill-icon & enemy-portrait WebP pipeline for Mujica CC Studio.

Reads skill IDs (`operator_skills`) and prioritized enemy IDs (all enemies
referenced across the 33 stages in `stages.waves_json` / `waves_summary_json` /
`stage_enemy_overrides`, PLUS all `BOSS` and `ELITE` enemies from `enemies`)
from `studio/resources/akmujica_client.db` (fallback `data/akmujica.db`).

Maps `skill_id -> iconId` via `data/upstream/gamedata_cn/CN/gamedata/excel/skill_table.json`
when present, fetches crisp PNG assets from `yuanyan3060/ArknightsGameResource`,
resizes with Pillow `LANCZOS` to `64x64` WebP (`quality=84, method=4`), saves
keyed directly by `skill_id` / `enemy_id`, and writes `manifest.json` in both
`studio/resources/skills/` and `studio/resources/enemies/`.

Usage:
    .venv/Scripts/python.exe -m pipelines.fetch_icons
    .venv/Scripts/python.exe -m pipelines.fetch_icons --force --workers 16
    .venv/Scripts/python.exe -m pipelines.fetch_icons --only skills
    .venv/Scripts/python.exe -m pipelines.fetch_icons --all-enemies
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import random
import re
import sqlite3
import sys
import threading
import time
from typing import Any
from urllib.parse import quote

from PIL import Image, ImageOps
import requests
from requests.adapters import HTTPAdapter

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CLIENT_DB = PROJECT_ROOT / "studio" / "resources" / "akmujica_client.db"
FALLBACK_DB = PROJECT_ROOT / "data" / "akmujica.db"
DEFAULT_SKILL_TABLE = (
    PROJECT_ROOT
    / "data"
    / "upstream"
    / "gamedata_cn"
    / "CN"
    / "gamedata"
    / "excel"
    / "skill_table.json"
)
DEFAULT_SKILLS_DIR = PROJECT_ROOT / "studio" / "resources" / "skills"
DEFAULT_ENEMIES_DIR = PROJECT_ROOT / "studio" / "resources" / "enemies"

SOURCE_REPO = "yuanyan3060/ArknightsGameResource"
RAW_SKILL_BASE = f"https://raw.githubusercontent.com/{SOURCE_REPO}/main/skill"
RAW_ENEMY_BASE = f"https://raw.githubusercontent.com/{SOURCE_REPO}/main/enemy"
USER_AGENT = "AKMujicaBot/0.1"

DEFAULT_SIZE = 64
DEFAULT_QUALITY = 84
DEFAULT_METHOD = 4
DEFAULT_WORKERS = 16
DEFAULT_TIMEOUT = 20.0
DEFAULT_RETRIES = 3

RETRYABLE_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}
ENEMY_SUFFIX_RE = re.compile(r"_(?:\d+|[a-z])$")


@dataclass(frozen=True)
class SkillTarget:
    skill_id: str
    icon_id: str


@dataclass(frozen=True)
class EnemyTarget:
    enemy_id: str
    enemy_level: str
    in_stages: bool


@dataclass(frozen=True)
class FetchResult:
    asset_id: str
    status: str  # "downloaded" | "skipped" | "missing"
    variant: str | None = None
    size_bytes: int = 0
    error: str | None = None


def resolve_db_path(explicit_db: str | Path | None = None) -> Path:
    """Resolve SQLite database path: explicit -> studio client DB -> data/akmujica.db."""
    if explicit_db:
        p = Path(explicit_db).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"Database file not found: {p}")
        return p
    if DEFAULT_CLIENT_DB.is_file():
        return DEFAULT_CLIENT_DB
    if FALLBACK_DB.is_file():
        return FALLBACK_DB
    raise FileNotFoundError(
        f"Neither {DEFAULT_CLIENT_DB} nor fallback {FALLBACK_DB} exists."
    )


def load_skill_icon_map(skill_table_path: str | Path | None = None) -> dict[str, str]:
    """Load `skillId -> iconId` mapping from upstream `skill_table.json` if present."""
    path = Path(skill_table_path).expanduser().resolve() if skill_table_path else DEFAULT_SKILL_TABLE
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001
        return {}
    if not isinstance(raw, dict):
        return {}
    mapping: dict[str, str] = {}
    for skill_id, entry in raw.items():
        if isinstance(entry, dict):
            icon_id = entry.get("iconId")
            if isinstance(icon_id, str) and icon_id.strip():
                mapping[str(skill_id).strip()] = icon_id.strip()
    return mapping


def load_skill_targets(db_path: Path, icon_map: dict[str, str]) -> list[SkillTarget]:
    """Read all distinct `skill_id` entries from `operator_skills`."""
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            "SELECT DISTINCT skill_id FROM operator_skills ORDER BY skill_id ASC"
        ).fetchall()
        targets: list[SkillTarget] = []
        for (raw_id,) in rows:
            sid = str(raw_id or "").strip()
            if not sid:
                continue
            icon_id = icon_map.get(sid) or sid
            targets.append(SkillTarget(skill_id=sid, icon_id=icon_id))
        return targets
    finally:
        conn.close()


def _extract_enemy_keys_from_waves(obj: Any, out: set[str]) -> None:
    if isinstance(obj, dict):
        key = obj.get("key")
        if isinstance(key, str) and key.startswith("enemy_"):
            out.add(key.strip())
        for val in obj.values():
            _extract_enemy_keys_from_waves(val, out)
    elif isinstance(obj, list):
        for item in obj:
            _extract_enemy_keys_from_waves(item, out)


def load_enemy_targets(
    db_path: Path,
    *,
    include_all_normal: bool = False,
) -> tuple[list[EnemyTarget], dict[str, int]]:
    """Collect prioritized enemy portrait targets from SQLite.

    Priority order:
      1. ALL enemies referenced by the 33 stages (`stages.waves_json`,
         `stages.waves_summary_json`, and `stage_enemy_overrides`).
      2. ALL `BOSS` enemies in `enemies`.
      3. ALL `ELITE` enemies in `enemies`.
      4. Remaining `NORMAL` enemies only when `include_all_normal=True`.
    """
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        cur = conn.cursor()

        stage_enemy_ids: set[str] = {
            str(r[0]).strip()
            for r in cur.execute("SELECT DISTINCT enemy_id FROM stage_enemy_overrides").fetchall()
            if r[0] and str(r[0]).strip()
        }

        for waves_json, ws_json in cur.execute(
            "SELECT waves_json, waves_summary_json FROM stages"
        ).fetchall():
            if waves_json:
                try:
                    _extract_enemy_keys_from_waves(json.loads(waves_json), stage_enemy_ids)
                except Exception:  # noqa: BLE001
                    pass
            if ws_json:
                try:
                    ws = json.loads(ws_json)
                    if isinstance(ws, dict):
                        for ref in ws.get("enemy_db_refs") or []:
                            if isinstance(ref, dict) and isinstance(ref.get("id"), str):
                                eid = ref["id"].strip()
                                if eid.startswith("enemy_"):
                                    stage_enemy_ids.add(eid)
                        counts = ws.get("enemy_counts")
                        if isinstance(counts, dict):
                            for k in counts:
                                if isinstance(k, str) and k.startswith("enemy_"):
                                    stage_enemy_ids.add(k.strip())
                except Exception:  # noqa: BLE001
                    pass

        all_enemy_rows = cur.execute(
            "SELECT enemy_id, COALESCE(enemy_level, 'NORMAL') FROM enemies ORDER BY enemy_id ASC"
        ).fetchall()
        level_by_id: dict[str, str] = {}
        for eid_raw, level_raw in all_enemy_rows:
            eid = str(eid_raw or "").strip()
            if eid:
                level_by_id[eid] = str(level_raw or "NORMAL").strip().upper()

        boss_elite_ids: set[str] = {
            eid for eid, lv in level_by_id.items() if lv in ("BOSS", "ELITE")
        }

        selected_ids: set[str] = set(stage_enemy_ids) | boss_elite_ids
        if include_all_normal:
            selected_ids |= set(level_by_id.keys())

        def sort_key(eid: str) -> tuple[int, int, str]:
            in_stg = 0 if eid in stage_enemy_ids else 1
            lv = level_by_id.get(eid, "NORMAL")
            lv_rank = 0 if lv == "BOSS" else (1 if lv == "ELITE" else 2)
            return (in_stg, lv_rank, eid)

        targets = [
            EnemyTarget(
                enemy_id=eid,
                enemy_level=level_by_id.get(eid, "NORMAL"),
                in_stages=eid in stage_enemy_ids,
            )
            for eid in sorted(selected_ids, key=sort_key)
        ]

        stats = {
            "totalDbEnemies": len(level_by_id),
            "stageEnemyCount": len(stage_enemy_ids),
            "bossEliteCount": len(boss_elite_ids),
            "totalTargetEnemies": len(targets),
        }
        return targets, stats
    finally:
        conn.close()


def skill_candidate_filenames(target: SkillTarget) -> list[str]:
    """Return ordered upstream PNG candidate filenames for a skill icon."""
    candidates = [f"skill_icon_{target.icon_id}.png"]
    if target.icon_id != target.skill_id:
        fallback = f"skill_icon_{target.skill_id}.png"
        if fallback not in candidates:
            candidates.append(fallback)
    return candidates


def enemy_candidate_filenames(enemy_id: str) -> list[str]:
    """Return ordered upstream PNG candidate filenames for an enemy portrait.

    Tries `{enemy_id}.png` first, then progressively strips variant suffixes
    like `_2`, `_3`, `_1`, `_a`, `_b` while preserving the 3-part base prefix
    (`enemy_<num>_<code>`).
    """
    candidates = [f"{enemy_id}.png"]
    cur = enemy_id
    while cur.count("_") >= 3:
        nxt = ENEMY_SUFFIX_RE.sub("", cur)
        if not nxt or nxt == cur or nxt.count("_") < 2:
            break
        fname = f"{nxt}.png"
        if fname not in candidates:
            candidates.append(fname)
        cur = nxt
    return candidates


_thread_local = threading.local()


def _get_session(pool_size: int) -> requests.Session:
    sess = getattr(_thread_local, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.headers.update(
            {
                "User-Agent": USER_AGENT,
                "Accept": "image/png,image/*;q=0.8,*/*;q=0.5",
            }
        )
        adapter = HTTPAdapter(pool_connections=pool_size, pool_maxsize=pool_size)
        sess.mount("https://", adapter)
        sess.mount("http://", adapter)
        _thread_local.session = sess
    return sess


def download_candidate_png(
    session: requests.Session,
    base_url: str,
    filename: str,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
) -> tuple[bytes | None, str | None]:
    """Download a single candidate PNG with polite retry/backoff.

    Returns `(png_bytes, None)` on HTTP 200, `(None, None)` on clean HTTP 404,
    or `(None, error_message)` if all retries failed.
    """
    url = f"{base_url}/{quote(filename, safe='')}"
    last_err: str | None = None
    for attempt in range(retries):
        try:
            resp = session.get(url, timeout=timeout)
            if resp.status_code == 200 and resp.content:
                return resp.content, None
            if resp.status_code == 404:
                return None, None
            if resp.status_code in RETRYABLE_STATUS_CODES:
                last_err = f"HTTP {resp.status_code}"
                retry_after = resp.headers.get("Retry-After")
                if retry_after and retry_after.isdigit():
                    delay = min(float(retry_after), 15.0)
                else:
                    delay = 0.5 * (2**attempt) + random.uniform(0.05, 0.25)
                if attempt + 1 < retries:
                    time.sleep(delay)
                    continue
                return None, last_err
            return None, f"HTTP {resp.status_code}"
        except requests.RequestException as exc:
            last_err = f"{type(exc).__name__}: {exc}"
            if attempt + 1 < retries:
                time.sleep(0.5 * (2**attempt) + random.uniform(0.05, 0.25))
                continue
            return None, last_err
    return None, last_err


def convert_png_to_webp_bytes(
    png_bytes: bytes,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
) -> bytes:
    """Decode PNG bytes, resize cleanly to `size x size` RGBA/RGB, and encode WebP."""
    with Image.open(io.BytesIO(png_bytes)) as img:
        has_alpha = (
            img.mode in ("RGBA", "LA")
            or (img.mode == "P" and "transparency" in img.info)
        )
        converted = img.convert("RGBA" if has_alpha else "RGB")
        if converted.size != (size, size):
            if converted.width == converted.height:
                resized = converted.resize((size, size), Image.Resampling.LANCZOS)
            else:
                resized = ImageOps.fit(
                    converted,
                    (size, size),
                    method=Image.Resampling.LANCZOS,
                )
        else:
            resized = converted

        out = io.BytesIO()
        resized.save(out, format="WEBP", quality=quality, method=method)
        return out.getvalue()


def write_bytes_atomic(dst: Path, payload: bytes) -> None:
    """Atomically write bytes to `dst` using a unique temporary file in the same directory."""
    tmp = dst.with_name(f".{dst.name}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        with open(tmp, "wb") as fh:
            fh.write(payload)
        os.replace(tmp, dst)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _fetch_one_asset(
    asset_id: str,
    candidates: list[str],
    base_url: str,
    out_dir: Path,
    *,
    force: bool = False,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
    pool_size: int = DEFAULT_WORKERS,
) -> FetchResult:
    dst = out_dir / f"{asset_id}.webp"
    if not force and dst.is_file():
        st_size = dst.stat().st_size
        if st_size > 0:
            return FetchResult(asset_id=asset_id, status="skipped", size_bytes=st_size)

    session = _get_session(pool_size)
    last_err: str | None = None
    for candidate in candidates:
        png_bytes, err = download_candidate_png(
            session,
            base_url,
            candidate,
            timeout=timeout,
            retries=retries,
        )
        if err:
            last_err = err
        if png_bytes is None:
            continue
        try:
            webp_bytes = convert_png_to_webp_bytes(
                png_bytes,
                size=size,
                quality=quality,
                method=method,
            )
            write_bytes_atomic(dst, webp_bytes)
            return FetchResult(
                asset_id=asset_id,
                status="downloaded",
                variant=candidate,
                size_bytes=len(webp_bytes),
            )
        except Exception as exc:  # noqa: BLE001
            last_err = f"Image conversion failed ({candidate}): {exc}"

    return FetchResult(asset_id=asset_id, status="missing", error=last_err)


def run_fetch_skills(
    *,
    db_path: Path,
    skill_table_path: str | Path | None = None,
    out_dir: str | Path = DEFAULT_SKILLS_DIR,
    workers: int = DEFAULT_WORKERS,
    force: bool = False,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
    limit: int | None = None,
) -> dict[str, Any]:
    """Download/convert all operator skill icons and write `skills/manifest.json`."""
    target_dir = Path(out_dir).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)

    icon_map = load_skill_icon_map(skill_table_path)
    targets = load_skill_targets(db_path, icon_map)
    if limit is not None and limit > 0:
        targets = targets[:limit]

    t0 = time.perf_counter()
    downloaded = 0
    skipped = 0
    missing: list[str] = []
    errors: dict[str, str] = {}
    icon_id_mapped: dict[str, str] = {}

    total = len(targets)
    completed = 0
    effective_workers = max(1, min(int(workers), 32))

    with ThreadPoolExecutor(max_workers=effective_workers) as executor:
        futures = {
            executor.submit(
                _fetch_one_asset,
                t.skill_id,
                skill_candidate_filenames(t),
                RAW_SKILL_BASE,
                target_dir,
                force=force,
                size=size,
                quality=quality,
                method=method,
                timeout=timeout,
                retries=retries,
                pool_size=effective_workers,
            ): t
            for t in targets
        }
        for fut in as_completed(futures):
            target = futures[fut]
            res = fut.result()
            completed += 1
            if target.icon_id != target.skill_id:
                icon_id_mapped[target.skill_id] = target.icon_id
            if res.status == "downloaded":
                downloaded += 1
            elif res.status == "skipped":
                skipped += 1
            else:
                missing.append(res.asset_id)
                if res.error:
                    errors[res.asset_id] = res.error

            if completed % 100 == 0 or completed == total:
                elapsed = time.perf_counter() - t0
                print(
                    f"[fetch_icons:skills] {completed}/{total} "
                    f"(downloaded={downloaded}, skipped={skipped}, missing={len(missing)}, "
                    f"{elapsed:.1f}s)",
                    flush=True,
                )

    missing.sort()
    webp_files = sorted(target_dir.glob("*.webp"))
    total_size_bytes = sum(p.stat().st_size for p in webp_files if p.is_file())
    manifest: dict[str, Any] = {
        "kind": "skills",
        "count": len(webp_files),
        "totalSkills": total,
        "missing": missing,
        "iconIdMappedCount": len(icon_id_mapped),
        "size": size,
        "quality": quality,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sizeBytes": total_size_bytes,
        "source": SOURCE_REPO,
    }
    manifest_path = target_dir / "manifest.json"
    write_bytes_atomic(
        manifest_path,
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )

    elapsed = time.perf_counter() - t0
    return {
        "outDir": str(target_dir),
        "manifestPath": str(manifest_path),
        "totalSkills": total,
        "downloaded": downloaded,
        "skipped": skipped,
        "onDiskCount": len(webp_files),
        "missing": missing,
        "iconIdMapped": icon_id_mapped,
        "errors": errors,
        "sizeBytes": total_size_bytes,
        "sizeMB": round(total_size_bytes / (1024 * 1024), 3),
        "elapsedSec": round(elapsed, 2),
    }


def run_fetch_enemies(
    *,
    db_path: Path,
    out_dir: str | Path = DEFAULT_ENEMIES_DIR,
    workers: int = DEFAULT_WORKERS,
    force: bool = False,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
    include_all_normal: bool = False,
    limit: int | None = None,
) -> dict[str, Any]:
    """Download/convert prioritized enemy portraits and write `enemies/manifest.json`."""
    target_dir = Path(out_dir).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)

    targets, target_stats = load_enemy_targets(db_path, include_all_normal=include_all_normal)
    if limit is not None and limit > 0:
        targets = targets[:limit]

    t0 = time.perf_counter()
    downloaded = 0
    skipped = 0
    missing: list[str] = []
    missing_stage_enemies: list[str] = []
    errors: dict[str, str] = {}
    fallback_variants: dict[str, str] = {}

    total = len(targets)
    completed = 0
    effective_workers = max(1, min(int(workers), 32))

    with ThreadPoolExecutor(max_workers=effective_workers) as executor:
        futures = {
            executor.submit(
                _fetch_one_asset,
                t.enemy_id,
                enemy_candidate_filenames(t.enemy_id),
                RAW_ENEMY_BASE,
                target_dir,
                force=force,
                size=size,
                quality=quality,
                method=method,
                timeout=timeout,
                retries=retries,
                pool_size=effective_workers,
            ): t
            for t in targets
        }
        for fut in as_completed(futures):
            target = futures[fut]
            res = fut.result()
            completed += 1
            if res.status == "downloaded":
                downloaded += 1
                if res.variant and res.variant != f"{target.enemy_id}.png":
                    fallback_variants[target.enemy_id] = res.variant
            elif res.status == "skipped":
                skipped += 1
            else:
                missing.append(res.asset_id)
                if target.in_stages:
                    missing_stage_enemies.append(res.asset_id)
                if res.error:
                    errors[res.asset_id] = res.error

            if completed % 100 == 0 or completed == total:
                elapsed = time.perf_counter() - t0
                print(
                    f"[fetch_icons:enemies] {completed}/{total} "
                    f"(downloaded={downloaded}, skipped={skipped}, missing={len(missing)}, "
                    f"{elapsed:.1f}s)",
                    flush=True,
                )

    missing.sort()
    missing_stage_enemies.sort()
    webp_files = sorted(target_dir.glob("*.webp"))
    total_size_bytes = sum(p.stat().st_size for p in webp_files if p.is_file())
    manifest: dict[str, Any] = {
        "kind": "enemies",
        "count": len(webp_files),
        "totalTargetEnemies": total,
        "totalDbEnemies": target_stats["totalDbEnemies"],
        "stageEnemyCount": target_stats["stageEnemyCount"],
        "bossEliteCount": target_stats["bossEliteCount"],
        "missing": missing,
        "missingStageEnemies": missing_stage_enemies,
        "fallbackVariantsCount": len(fallback_variants),
        "size": size,
        "quality": quality,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "sizeBytes": total_size_bytes,
        "source": SOURCE_REPO,
    }
    manifest_path = target_dir / "manifest.json"
    write_bytes_atomic(
        manifest_path,
        (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
    )

    elapsed = time.perf_counter() - t0
    return {
        "outDir": str(target_dir),
        "manifestPath": str(manifest_path),
        "totalTargetEnemies": total,
        "totalDbEnemies": target_stats["totalDbEnemies"],
        "stageEnemyCount": target_stats["stageEnemyCount"],
        "bossEliteCount": target_stats["bossEliteCount"],
        "downloaded": downloaded,
        "skipped": skipped,
        "onDiskCount": len(webp_files),
        "missing": missing,
        "missingStageEnemies": missing_stage_enemies,
        "fallbackVariants": fallback_variants,
        "errors": errors,
        "sizeBytes": total_size_bytes,
        "sizeMB": round(total_size_bytes / (1024 * 1024), 3),
        "elapsedSec": round(elapsed, 2),
    }


def run_fetch_icons(
    *,
    db_path: str | Path | None = None,
    skill_table_path: str | Path | None = None,
    skills_dir: str | Path = DEFAULT_SKILLS_DIR,
    enemies_dir: str | Path = DEFAULT_ENEMIES_DIR,
    workers: int = DEFAULT_WORKERS,
    force: bool = False,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
    only: str = "all",
    include_all_normal: bool = False,
    limit: int | None = None,
) -> dict[str, Any]:
    """Run offline skill-icon and/or enemy-portrait pipelines."""
    resolved_db = resolve_db_path(db_path)
    out: dict[str, Any] = {"dbPath": str(resolved_db)}

    if only in ("all", "skills"):
        out["skills"] = run_fetch_skills(
            db_path=resolved_db,
            skill_table_path=skill_table_path,
            out_dir=skills_dir,
            workers=workers,
            force=force,
            size=size,
            quality=quality,
            method=method,
            timeout=timeout,
            retries=retries,
            limit=limit,
        )

    if only in ("all", "enemies"):
        out["enemies"] = run_fetch_enemies(
            db_path=resolved_db,
            out_dir=enemies_dir,
            workers=workers,
            force=force,
            size=size,
            quality=quality,
            method=method,
            timeout=timeout,
            retries=retries,
            include_all_normal=include_all_normal,
            limit=limit,
        )

    return out


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Download & optimize offline 64x64 WebP skill icons and enemy portraits for Mujica CC Studio."
    )
    parser.add_argument(
        "--db",
        default=None,
        help="Path to SQLite DB (default: studio/resources/akmujica_client.db, fallback data/akmujica.db)",
    )
    parser.add_argument(
        "--skill-table",
        default=str(DEFAULT_SKILL_TABLE),
        help="Optional path to upstream skill_table.json for skillId -> iconId mapping",
    )
    parser.add_argument(
        "--skills-dir",
        default=str(DEFAULT_SKILLS_DIR),
        help="Output directory for skill .webp icons and manifest.json",
    )
    parser.add_argument(
        "--enemies-dir",
        default=str(DEFAULT_ENEMIES_DIR),
        help="Output directory for enemy .webp portraits and manifest.json",
    )
    parser.add_argument(
        "--only",
        choices=("all", "skills", "enemies"),
        default="all",
        help="Which icon set(s) to fetch (default: all)",
    )
    parser.add_argument(
        "--all-enemies",
        action="store_true",
        help="Also fetch non-stage NORMAL enemies (default fetches all 33-stage enemies + all BOSS & ELITE)",
    )
    parser.add_argument(
        "--workers",
        type=int,
        default=DEFAULT_WORKERS,
        help=f"Concurrent download threads (default: {DEFAULT_WORKERS})",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download and overwrite existing .webp files",
    )
    parser.add_argument(
        "--size",
        type=int,
        default=DEFAULT_SIZE,
        help=f"Square icon resolution in px (default: {DEFAULT_SIZE})",
    )
    parser.add_argument(
        "--quality",
        type=int,
        default=DEFAULT_QUALITY,
        help=f"WebP quality 0..100 (default: {DEFAULT_QUALITY})",
    )
    parser.add_argument(
        "--method",
        type=int,
        default=DEFAULT_METHOD,
        help=f"WebP compression method 0..6 (default: {DEFAULT_METHOD})",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Optional limit per category (for quick smoke tests)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    summary = run_fetch_icons(
        db_path=args.db,
        skill_table_path=args.skill_table,
        skills_dir=args.skills_dir,
        enemies_dir=args.enemies_dir,
        workers=args.workers,
        force=args.force,
        size=args.size,
        quality=args.quality,
        method=args.method,
        only=args.only,
        include_all_normal=args.all_enemies,
        limit=args.limit,
    )

    if "skills" in summary:
        s = summary["skills"]
        print(
            f"[fetch_icons] SKILLS DONE: {s['onDiskCount']}/{s['totalSkills']} icons "
            f"({s['sizeMB']:.2f} MB) in {s['elapsedSec']:.2f}s | "
            f"downloaded={s['downloaded']} skipped={s['skipped']} missing={len(s['missing'])}",
            flush=True,
        )
        if s["missing"]:
            print(
                f"[fetch_icons] Missing skills ({len(s['missing'])}): {s['missing'][:20]}",
                flush=True,
            )

    if "enemies" in summary:
        e = summary["enemies"]
        print(
            f"[fetch_icons] ENEMIES DONE: {e['onDiskCount']}/{e['totalTargetEnemies']} portraits "
            f"(stages={e['stageEnemyCount']}, boss+elite={e['bossEliteCount']}, "
            f"{e['sizeMB']:.2f} MB) in {e['elapsedSec']:.2f}s | "
            f"downloaded={e['downloaded']} skipped={e['skipped']} "
            f"fallbackVariants={len(e['fallbackVariants'])} missing={len(e['missing'])}",
            flush=True,
        )
        if e["missingStageEnemies"]:
            print(
                f"[fetch_icons] Missing STAGE enemies ({len(e['missingStageEnemies'])}): "
                f"{e['missingStageEnemies']}",
                flush=True,
            )
        elif e["missing"]:
            print(
                f"[fetch_icons] Missing non-stage enemies ({len(e['missing'])}): "
                f"{e['missing'][:20]}",
                flush=True,
            )

    return 0


if __name__ == "__main__":
    sys.exit(main())
