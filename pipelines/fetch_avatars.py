"""Offline operator avatar pipeline for Mujica CC Studio.

Reads all operator rows (`char_id`, `name_zh`, `profession`) from
`studio/resources/akmujica_client.db` (fallback `data/akmujica.db`), downloads
PNG portraits from `yuanyan3060/ArknightsGameResource` using polite concurrent
requests with retries/backoff, resizes each portrait cleanly to `96x96` WebP
(`quality=84, method=4`), and writes `studio/resources/avatars/manifest.json`.

Usage:
    .venv/Scripts/python.exe -m pipelines.fetch_avatars
    .venv/Scripts/python.exe -m pipelines.fetch_avatars --force --workers 12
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
DEFAULT_OUTPUT_DIR = PROJECT_ROOT / "studio" / "resources" / "avatars"

SOURCE_REPO = "yuanyan3060/ArknightsGameResource"
RAW_AVATAR_BASE = f"https://raw.githubusercontent.com/{SOURCE_REPO}/main/avatar"
USER_AGENT = "AKMujicaBot/0.1"

DEFAULT_SIZE = 96
DEFAULT_QUALITY = 84
DEFAULT_METHOD = 4
DEFAULT_WORKERS = 12
DEFAULT_TIMEOUT = 20.0
DEFAULT_RETRIES = 3

RETRYABLE_STATUS_CODES = {408, 425, 429, 500, 502, 503, 504}


@dataclass(frozen=True)
class OperatorRow:
    char_id: str
    name_zh: str
    profession: str


@dataclass(frozen=True)
class FetchResult:
    char_id: str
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


def load_operators(db_path: Path) -> list[OperatorRow]:
    """Read all operator char_id, name_zh, and profession rows from SQLite."""
    conn = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    try:
        cur = conn.cursor()
        rows = cur.execute(
            "SELECT char_id, COALESCE(name_zh, char_id), COALESCE(profession, '') "
            "FROM operators ORDER BY char_id ASC"
        ).fetchall()
        return [
            OperatorRow(char_id=str(r[0]).strip(), name_zh=str(r[1]), profession=str(r[2]))
            for r in rows
            if r[0] and str(r[0]).strip()
        ]
    finally:
        conn.close()


def candidate_filenames(char_id: str) -> list[str]:
    """Return ordered upstream PNG candidate filenames for a given char_id.

    Tries `{char_id}.png`, `{char_id}_1.png`, `{char_id}_2.png` to handle base
    portraits and alter/elite edge cases (e.g. Amiya alters).
    """
    return [
        f"{char_id}.png",
        f"{char_id}_1.png",
        f"{char_id}_2.png",
    ]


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
    filename: str,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
) -> tuple[bytes | None, str | None]:
    """Download a single candidate PNG with polite retry/backoff.

    Returns `(png_bytes, None)` on HTTP 200, `(None, None)` on clean HTTP 404,
    or `(None, error_message)` if all retries failed.
    """
    url = f"{RAW_AVATAR_BASE}/{quote(filename, safe='')}"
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


def fetch_one_operator(
    op: OperatorRow,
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
    """Fetch and convert a single operator avatar if missing (or when `force=True`)."""
    dst = out_dir / f"{op.char_id}.webp"
    if not force and dst.is_file():
        st_size = dst.stat().st_size
        if st_size > 0:
            return FetchResult(char_id=op.char_id, status="skipped", size_bytes=st_size)

    session = _get_session(pool_size)
    last_err: str | None = None
    for candidate in candidate_filenames(op.char_id):
        png_bytes, err = download_candidate_png(
            session,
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
                char_id=op.char_id,
                status="downloaded",
                variant=candidate,
                size_bytes=len(webp_bytes),
            )
        except Exception as exc:  # noqa: BLE001
            last_err = f"Image conversion failed ({candidate}): {exc}"

    return FetchResult(char_id=op.char_id, status="missing", error=last_err)


def run_fetch_avatars(
    *,
    db_path: str | Path | None = None,
    out_dir: str | Path = DEFAULT_OUTPUT_DIR,
    workers: int = DEFAULT_WORKERS,
    force: bool = False,
    size: int = DEFAULT_SIZE,
    quality: int = DEFAULT_QUALITY,
    method: int = DEFAULT_METHOD,
    timeout: float = DEFAULT_TIMEOUT,
    retries: int = DEFAULT_RETRIES,
    limit: int | None = None,
) -> dict[str, Any]:
    """Download/convert all operator avatars and write `manifest.json`."""
    resolved_db = resolve_db_path(db_path)
    target_dir = Path(out_dir).resolve()
    target_dir.mkdir(parents=True, exist_ok=True)

    operators = load_operators(resolved_db)
    if limit is not None and limit > 0:
        operators = operators[:limit]

    t0 = time.perf_counter()
    downloaded = 0
    skipped = 0
    missing: list[str] = []
    errors: dict[str, str] = {}
    fallback_variants: dict[str, str] = {}

    total = len(operators)
    completed = 0
    effective_workers = max(1, min(int(workers), 32))

    with ThreadPoolExecutor(max_workers=effective_workers) as executor:
        futures = {
            executor.submit(
                fetch_one_operator,
                op,
                target_dir,
                force=force,
                size=size,
                quality=quality,
                method=method,
                timeout=timeout,
                retries=retries,
                pool_size=effective_workers,
            ): op
            for op in operators
        }
        for fut in as_completed(futures):
            res = fut.result()
            completed += 1
            if res.status == "downloaded":
                downloaded += 1
                if res.variant and res.variant != f"{res.char_id}.png":
                    fallback_variants[res.char_id] = res.variant
            elif res.status == "skipped":
                skipped += 1
            else:
                missing.append(res.char_id)
                if res.error:
                    errors[res.char_id] = res.error

            if completed % 50 == 0 or completed == total:
                elapsed = time.perf_counter() - t0
                print(
                    f"[fetch_avatars] {completed}/{total} "
                    f"(downloaded={downloaded}, skipped={skipped}, missing={len(missing)}, "
                    f"{elapsed:.1f}s)",
                    flush=True,
                )

    missing.sort()

    # Compute exact on-disk WebP count and total sizeBytes
    webp_files = sorted(target_dir.glob("*.webp"))
    total_size_bytes = sum(p.stat().st_size for p in webp_files if p.is_file())
    manifest: dict[str, Any] = {
        "count": len(webp_files),
        "totalOperators": total,
        "missing": missing,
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
        "dbPath": str(resolved_db),
        "outDir": str(target_dir),
        "manifestPath": str(manifest_path),
        "totalOperators": total,
        "downloaded": downloaded,
        "skipped": skipped,
        "onDiskCount": len(webp_files),
        "missing": missing,
        "fallbackVariants": fallback_variants,
        "errors": errors,
        "sizeBytes": total_size_bytes,
        "sizeMB": round(total_size_bytes / (1024 * 1024), 3),
        "elapsedSec": round(elapsed, 2),
    }


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Download & optimize offline 96x96 WebP operator avatars for Mujica CC Studio."
    )
    parser.add_argument(
        "--db",
        default=None,
        help="Path to SQLite DB (default: studio/resources/akmujica_client.db, fallback data/akmujica.db)",
    )
    parser.add_argument(
        "--out-dir",
        default=str(DEFAULT_OUTPUT_DIR),
        help="Output directory for .webp avatars and manifest.json",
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
        help=f"Square avatar resolution in px (default: {DEFAULT_SIZE})",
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
        help="Optional limit on number of operators to process (for quick smoke tests)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    summary = run_fetch_avatars(
        db_path=args.db,
        out_dir=args.out_dir,
        workers=args.workers,
        force=args.force,
        size=args.size,
        quality=args.quality,
        method=args.method,
        limit=args.limit,
    )
    print(
        f"[fetch_avatars] DONE: {summary['onDiskCount']}/{summary['totalOperators']} avatars "
        f"({summary['sizeMB']:.2f} MB) in {summary['elapsedSec']:.2f}s | "
        f"downloaded={summary['downloaded']} skipped={summary['skipped']} "
        f"missing={len(summary['missing'])}",
        flush=True,
    )
    if summary["fallbackVariants"]:
        print(
            f"[fetch_avatars] Fallback variants used ({len(summary['fallbackVariants'])}): "
            f"{json.dumps(summary['fallbackVariants'], ensure_ascii=False)}",
            flush=True,
        )
    if summary["missing"]:
        print(
            f"[fetch_avatars] Missing ({len(summary['missing'])}): {summary['missing']}",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
