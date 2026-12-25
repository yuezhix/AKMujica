"""Upstream L1 gamedata fetcher (ADD v1.1 §3.1 / §5.1 Track A).

* Primary: ``ArknightsAssets/ArknightsGamedata`` (CN/EN/JP/KR).
* CN fallback: ``Kengxxiao/ArknightsGameData``.
* Fetches the latest upstream commit SHA (GitHub API) + ``data_version.txt`` (raw URL),
  then selectively downloads core excel tables, ``enemy_database.json`` and optional level
  files into a cache dir, skipping unchanged files (commit pin + ETag + sha256 manifest).
* 100% offline mode: pass ``source_dir`` and no network request is made.

Cache layout (consumable by ``ingest_l1_directory(conn, result.root_dir, ...)``)::

    {cache_dir}/{SERVER}/gamedata/excel/*.json
    {cache_dir}/{SERVER}/gamedata/levels/enemydata/enemy_database.json
    {cache_dir}/{SERVER}/gamedata/levels/<level_id lower>.json
    {cache_dir}/{SERVER}/.l1_manifest.json
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Iterable

import httpx

from akmujica.config import load_upstreams

logger = logging.getLogger(__name__)

SUPPORTED_SERVERS = ("CN", "EN", "JP", "KR")
# Optional excel tables: downloaded when available, 404 / offline-missing never fails a sync.
# ``crisis_v2_table.json`` carries Crisis Contract v2 seasons + recalRune packed rune trees.
OPTIONAL_TABLES = ("char_meta_table.json", "crisis_v2_table.json")
MANIFEST_NAME = ".l1_manifest.json"
DEFAULT_USER_AGENT = "AKMujicaBot/0.1 (+https://local.akmujica.dev; non-commercial research)"
SERVER_DIR_ALIASES: dict[str, tuple[str, ...]] = {
    "CN": ("cn", "zh_CN", "zh_cn"),
    "EN": ("en", "en_US", "en_us"),
    "JP": ("jp", "ja_JP", "ja_jp"),
    "KR": ("kr", "ko_KR", "ko_kr"),
}


class L1FetchError(RuntimeError):
    """Raised when no upstream nor local cache could provide the requested tables."""


@dataclass(frozen=True)
class L1Source:
    key: str
    name: str
    raw_base_url: str
    api_base_url: str | None
    branch: str
    excel_prefix: str
    levels_prefix: str
    version_file: str
    enemy_database_path: str
    core_tables: tuple[str, ...]
    optional_tables: tuple[str, ...] = OPTIONAL_TABLES


def _optional_tables(primary_cfg: dict) -> tuple[str, ...]:
    """Config ``optional_tables`` merged with the built-in defaults (order preserved, no dups)."""
    merged: list[str] = []
    for name in list(primary_cfg.get("optional_tables") or ()) + list(OPTIONAL_TABLES):
        if isinstance(name, str) and name and name not in merged:
            merged.append(name)
    return tuple(merged)


@dataclass
class LocalLayout:
    root_dir: Path
    excel_dir: Path | None
    levels_dir: Path | None
    enemy_database: Path | None
    data_version_file: Path | None

    def table(self, name: str) -> Path | None:
        if self.excel_dir is None:
            return None
        path = self.excel_dir / name
        return path if path.is_file() else None


@dataclass
class FetchResult:
    server: str
    source_key: str
    source_name: str
    commit: str | None
    data_version: str | None
    root_dir: Path
    offline: bool = False
    used_cache_fallback: bool = False
    downloaded: list[str] = field(default_factory=list)
    unchanged: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    failed: dict[str, str] = field(default_factory=dict)
    unavailable: list[str] = field(default_factory=list)  # optional tables absent upstream (404)

    def as_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["root_dir"] = str(self.root_dir)
        return data


# ---------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------


def github_api_from_repo_url(repo_url: str | None) -> str | None:
    if not repo_url:
        return None
    m = re.match(r"https?://github\.com/([^/]+)/([^/]+?)(?:\.git)?/?$", repo_url.strip())
    return f"https://api.github.com/repos/{m.group(1)}/{m.group(2)}" if m else None


def parse_data_version(text: str | None) -> str | None:
    """``data_version.txt`` -> ``VersionControl`` value when present, else first non-empty line."""
    if not text:
        return None
    lines = [ln.strip() for ln in text.replace("\r", "").split("\n") if ln.strip()]
    for ln in lines:
        if ln.lower().startswith("versioncontrol:"):
            return ln.split(":", 1)[1].strip() or None
    return lines[0] if lines else None


def resolve_sources(server: str = "CN", upstreams: dict | None = None) -> list[L1Source]:
    """Primary source first; the Kengxxiao backup is only added for CN."""
    server = server.upper()
    cfg = (upstreams or load_upstreams()).get("l1_gamedata", {}) or {}
    sources: list[L1Source] = []
    primary = cfg.get("primary") or {}
    srv = (primary.get("servers") or {}).get(server)
    core = tuple(primary.get("core_tables") or ())
    optional = tuple(t for t in _optional_tables(primary) if t not in core)
    if primary and srv:
        levels_prefix = srv.get("levels_prefix") or srv["excel_prefix"].rsplit("/", 1)[0] + "/levels"
        sources.append(
            L1Source(
                key="primary",
                name=primary.get("name", "primary"),
                raw_base_url=primary["raw_base_url"].rstrip("/"),
                api_base_url=(primary.get("api_base_url") or github_api_from_repo_url(primary.get("repo_url"))),
                branch=primary.get("branch", "master"),
                excel_prefix=srv["excel_prefix"].strip("/"),
                levels_prefix=levels_prefix.strip("/"),
                version_file=(srv.get("version_file") or f"{srv['excel_prefix']}/data_version.txt").strip("/"),
                enemy_database_path=f"{levels_prefix.strip('/')}/"
                + (primary.get("enemy_database_path") or "enemydata/enemy_database.json"),
                core_tables=core,
                optional_tables=optional,
            )
        )
    backup = cfg.get("backup_cn") or {}
    if server == "CN" and backup:
        excel_prefix = backup.get("excel_prefix", "zh_CN/gamedata/excel").strip("/")
        levels_prefix = backup.get("levels_prefix", "zh_CN/gamedata/levels").strip("/")
        sources.append(
            L1Source(
                key="backup_cn",
                name=backup.get("name", "backup_cn"),
                raw_base_url=backup["raw_base_url"].rstrip("/"),
                api_base_url=backup.get("api_base_url") or github_api_from_repo_url(backup.get("repo_url")),
                branch=backup.get("branch", "master"),
                excel_prefix=excel_prefix,
                levels_prefix=levels_prefix,
                version_file=backup.get("version_file", f"{excel_prefix}/data_version.txt"),
                enemy_database_path=f"{levels_prefix}/enemydata/enemy_database.json",
                core_tables=core,
                optional_tables=optional,
            )
        )
    return sources


def resolve_local_layout(source_dir: Path | str, server: str = "CN") -> LocalLayout:
    """Locate excel / levels / enemy_database inside a local checkout, cache dir or flat dir.

    Accepted shapes: flat dir with tables; ``<dir>/excel``; ``<dir>/gamedata/excel``;
    ``<dir>/<server alias>/gamedata/excel`` (``cn``, ``zh_CN``, ...); ``<dir>/<SERVER>/...``.
    """
    root = Path(source_dir)
    aliases = (server.upper(),) + SERVER_DIR_ALIASES.get(server.upper(), ())
    candidates: list[Path] = [root, root / "excel", root / "gamedata" / "excel"]
    for alias in aliases:
        candidates += [root / alias / "gamedata" / "excel", root / alias / "excel", root / alias]
    excel_dir: Path | None = None
    for cand in candidates:
        if cand.is_dir() and any((cand / t).is_file() for t in ("character_table.json", "skill_table.json", "stage_table.json", "enemy_handbook_table.json", "item_table.json")):
            excel_dir = cand
            break
    levels_candidates: list[Path] = []
    if excel_dir is not None:
        levels_candidates.append(excel_dir.parent / "levels")
    levels_candidates += [root / "levels", root / "gamedata" / "levels"]
    levels_dir = next((p for p in levels_candidates if p.is_dir()), None)
    enemy_candidates: list[Path] = []
    if levels_dir is not None:
        enemy_candidates.append(levels_dir / "enemydata" / "enemy_database.json")
    enemy_candidates += [root / "enemydata" / "enemy_database.json", root / "enemy_database.json"]
    if excel_dir is not None:
        enemy_candidates += [excel_dir / "enemy_database.json", excel_dir / "enemydata" / "enemy_database.json"]
    enemy_db = next((p for p in enemy_candidates if p.is_file()), None)
    version_file = None
    for cand in ([excel_dir / "data_version.txt"] if excel_dir else []) + [root / "data_version.txt"]:
        if cand.is_file():
            version_file = cand
            break
    return LocalLayout(root, excel_dir, levels_dir, enemy_db, version_file)


def read_manifest(root_dir: Path | str) -> dict:
    path = Path(root_dir) / MANIFEST_NAME
    if not path.is_file():
        return {"files": {}}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("files", {})
            return data
    except (OSError, json.JSONDecodeError):
        pass
    return {"files": {}}


def _write_atomic(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".part")
    tmp.write_bytes(payload)
    os.replace(tmp, path)


# ---------------------------------------------------------------------------
# fetcher
# ---------------------------------------------------------------------------


class L1GamedataFetcher:
    def __init__(
        self,
        cache_dir: Path | str,
        server: str = "CN",
        upstreams: dict | None = None,
        client: httpx.Client | None = None,
        timeout: float = 60.0,
        github_token: str | None = None,
    ) -> None:
        self.server = server.upper()
        if self.server not in SUPPORTED_SERVERS:
            raise ValueError(f"Unsupported server {server!r}; expected one of {SUPPORTED_SERVERS}")
        self.cache_dir = Path(cache_dir)
        self.upstreams = upstreams or load_upstreams()
        self.user_agent = ((self.upstreams.get("project") or {}).get("user_agent")) or DEFAULT_USER_AGENT
        self.sources = resolve_sources(self.server, self.upstreams)
        self.github_token = github_token if github_token is not None else os.environ.get("GITHUB_TOKEN")
        self._owns_client = client is None
        self.client = client or httpx.Client(timeout=timeout, follow_redirects=True)

    # context manager -----------------------------------------------------
    def close(self) -> None:
        if self._owns_client:
            self.client.close()

    def __enter__(self) -> "L1GamedataFetcher":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    # network primitives --------------------------------------------------
    @property
    def root_dir(self) -> Path:
        return self.cache_dir / self.server

    def _headers(self, api: bool = False) -> dict[str, str]:
        headers = {"User-Agent": self.user_agent}
        if api:
            headers["Accept"] = "application/vnd.github+json"
            if self.github_token:
                headers["Authorization"] = f"Bearer {self.github_token}"
        return headers

    def get_latest_commit(self, source: L1Source) -> str | None:
        if not source.api_base_url:
            return None
        try:
            resp = self.client.get(f"{source.api_base_url}/commits/{source.branch}", headers=self._headers(api=True))
        except httpx.HTTPError as exc:
            logger.warning("commit lookup failed for %s: %s", source.name, exc)
            return None
        if resp.status_code != 200:
            logger.warning("commit lookup for %s returned HTTP %s", source.name, resp.status_code)
            return None
        try:
            sha = resp.json().get("sha")
        except (ValueError, AttributeError):
            return None
        return sha if isinstance(sha, str) and sha else None

    def raw_url(self, source: L1Source, ref: str, repo_path: str) -> str:
        return f"{source.raw_base_url}/{ref}/{repo_path.lstrip('/')}"

    def get_data_version(self, source: L1Source, ref: str) -> str | None:
        """Raises ``httpx.HTTPError`` on transport failure (used as reachability probe)."""
        resp = self.client.get(self.raw_url(source, ref, source.version_file), headers=self._headers())
        if resp.status_code != 200:
            return None
        return parse_data_version(resp.text)

    def _download(
        self,
        source: L1Source,
        ref: str,
        commit: str | None,
        repo_path: str,
        rel_local: str,
        manifest: dict,
        result: FetchResult,
        optional: bool = False,
        force: bool = False,
        optional_table: bool = False,
    ) -> None:
        local = self.root_dir / rel_local
        entry = manifest["files"].get(rel_local) or {}
        if (
            optional_table
            and not force
            and entry.get("missing")
            and commit
            and entry.get("commit") == commit
            and entry.get("source") == source.key
        ):
            result.unavailable.append(rel_local)  # known 404 at this pinned commit: no request
            return
        if (
            not force
            and local.is_file()
            and commit
            and entry.get("commit") == commit
            and entry.get("source") == source.key
        ):
            result.skipped.append(rel_local)
            return
        headers = self._headers()
        if not force and local.is_file() and entry.get("etag"):
            headers["If-None-Match"] = entry["etag"]
        try:
            resp = self.client.get(self.raw_url(source, ref, repo_path), headers=headers)
        except httpx.HTTPError as exc:
            result.failed[rel_local] = f"transport: {exc}"
            return
        if resp.status_code == 304 and local.is_file():
            entry.update({"commit": commit, "source": source.key})
            manifest["files"][rel_local] = entry
            result.unchanged.append(rel_local)
            return
        if resp.status_code == 404 and optional:
            if optional_table:
                result.unavailable.append(rel_local)
                manifest["files"][rel_local] = {"missing": True, "commit": commit, "source": source.key}
            else:
                result.skipped.append(rel_local)
            return
        if resp.status_code != 200:
            result.failed[rel_local] = f"HTTP {resp.status_code}"
            return
        payload = resp.content
        if rel_local.endswith(".json"):
            try:
                json.loads(payload.decode("utf-8-sig"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                result.failed[rel_local] = f"invalid json: {exc}"
                return
        digest = hashlib.sha256(payload).hexdigest()
        new_entry = {"sha256": digest, "etag": resp.headers.get("etag"), "commit": commit, "source": source.key}
        if local.is_file() and entry.get("sha256") == digest:
            manifest["files"][rel_local] = new_entry
            result.unchanged.append(rel_local)
            return
        _write_atomic(local, payload)
        manifest["files"][rel_local] = new_entry
        result.downloaded.append(rel_local)

    # public API -----------------------------------------------------------
    def fetch(
        self,
        tables: Iterable[str] | None = None,
        include_enemy_db: bool = True,
        include_optional: bool = True,
        level_ids: Iterable[str] = (),
        source_dir: Path | str | None = None,
        force: bool = False,
    ) -> FetchResult:
        if source_dir is not None:
            return self.offline_result(source_dir)
        manifest = read_manifest(self.root_dir)
        errors: list[str] = []
        for source in self.sources:
            commit = self.get_latest_commit(source)
            ref = commit or source.branch
            try:
                data_version = self.get_data_version(source, ref)
            except httpx.HTTPError as exc:
                errors.append(f"{source.name}: {exc}")
                continue
            result = FetchResult(self.server, source.key, source.name, commit, data_version, self.root_dir)
            wanted = list(tables) if tables is not None else list(source.core_tables)
            for table in wanted:
                self._download(source, ref, commit, f"{source.excel_prefix}/{table}", f"gamedata/excel/{table}", manifest, result, force=force)
            if include_optional and tables is None:
                for table in source.optional_tables:
                    self._download(source, ref, commit, f"{source.excel_prefix}/{table}", f"gamedata/excel/{table}", manifest, result, optional=True, force=force, optional_table=True)
            if include_enemy_db:
                self._download(source, ref, commit, source.enemy_database_path, "gamedata/levels/enemydata/enemy_database.json", manifest, result, force=force)
            for level_id in level_ids:
                rel = level_id.replace("\\", "/").strip("/").lower()
                rel = rel if rel.endswith(".json") else f"{rel}.json"
                self._download(source, ref, commit, f"{source.levels_prefix}/{rel}", f"gamedata/levels/{rel}", manifest, result, optional=True, force=force)
            core_failed = [t for t in wanted if f"gamedata/excel/{t}" in result.failed]
            if wanted and len(core_failed) == len(wanted):
                errors.append(f"{source.name}: all core tables failed")
                continue
            if data_version:
                _write_atomic(self.root_dir / "gamedata" / "excel" / "data_version.txt", f"VersionControl:{data_version}\n".encode("utf-8"))
            manifest.update({"source": source.key, "source_name": source.name, "commit": commit, "data_version": data_version, "server": self.server})
            _write_atomic(self.root_dir / MANIFEST_NAME, json.dumps(manifest, ensure_ascii=False, indent=1, sort_keys=True).encode("utf-8"))
            return result
        layout = resolve_local_layout(self.root_dir, self.server)
        if layout.excel_dir is not None:
            logger.warning("all upstreams unreachable (%s); falling back to cache %s", errors, self.root_dir)
            result = self.offline_result(self.root_dir)
            result.used_cache_fallback = True
            result.failed = {"upstream": "; ".join(errors)}
            return result
        raise L1FetchError("No L1 upstream reachable and no local cache: " + "; ".join(errors))

    def offline_result(self, source_dir: Path | str) -> FetchResult:
        """Offline mode: describe a local directory without touching the network."""
        layout = resolve_local_layout(source_dir, self.server)
        manifest = read_manifest(source_dir)
        version = manifest.get("data_version")
        if layout.data_version_file is not None:
            version = parse_data_version(layout.data_version_file.read_text(encoding="utf-8-sig")) or version
        return FetchResult(
            server=self.server,
            source_key=manifest.get("source", "local"),
            source_name=manifest.get("source_name", "local"),
            commit=manifest.get("commit"),
            data_version=version,
            root_dir=Path(source_dir),
            offline=True,
        )
