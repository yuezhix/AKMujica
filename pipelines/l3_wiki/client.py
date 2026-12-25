"""Compliant MediaWiki API client for PRTS (prts.wiki) and Terra Wiki (arknights.wiki.gg).

Compliance (ADD v1.1 §5.1 Track C, §7.2):
- hard rate limit <= 1.0 request/second (constructor refuses anything faster), concurrency fixed to 1;
- explicit identifying User-Agent from ``sources/upstreams.yaml``;
- exponential backoff (honouring ``Retry-After``) on HTTP 429 / 5xx, transport errors and ``maxlag``/``ratelimited``;
- MediaWiki ``continue`` pagination; daily runs only use ``list=recentchanges`` cursors.

Clock, sleeper and the ``httpx`` client/transport are injectable so tests run deterministically offline.
"""

from __future__ import annotations

import threading
import time
from typing import Any, Callable, Iterable, Iterator, Sequence

import httpx

from akmujica.config import load_upstreams
from akmujica.db import record_raw_document
from akmujica.hashing import canonical_json

MAX_RATE_LIMIT_RPS = 1.0
PRTS_SOURCE_TYPE = "prts_wiki"
TERRA_SOURCE_TYPE = "terra_wiki"
SITE_SOURCE_TYPES = {"prts": PRTS_SOURCE_TYPE, "terra": TERRA_SOURCE_TYPE}
RETRYABLE_API_ERROR_CODES = frozenset({"maxlag", "ratelimited", "readonly"})
DEFAULT_USER_AGENT = "AKMujicaBot/0.1 (+https://local.akmujica.dev; non-commercial research)"


class MediaWikiError(RuntimeError):
    """Non-retryable (or retries exhausted) API failure."""


def default_user_agent() -> str:
    try:
        ua = load_upstreams().get("project", {}).get("user_agent")
    except Exception:  # pragma: no cover - config missing
        ua = None
    return str(ua) if ua else DEFAULT_USER_AGENT


class RateLimiter:
    """Minimum-interval limiter (1 / rps seconds between request starts). Thread-safe."""

    def __init__(
        self,
        rate_limit_rps: float = MAX_RATE_LIMIT_RPS,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        if rate_limit_rps <= 0:
            raise ValueError("rate_limit_rps must be > 0")
        self.rate_limit_rps = float(rate_limit_rps)
        self.min_interval = 1.0 / self.rate_limit_rps
        self.clock = clock or time.monotonic
        self.sleeper = sleeper or time.sleep
        self._last: float | None = None
        self._lock = threading.Lock()

    def wait(self) -> float:
        """Block until the next request may start; returns the slept duration."""
        with self._lock:
            now = self.clock()
            slept = 0.0
            if self._last is not None:
                delay = self._last + self.min_interval - now
                if delay > 0:
                    self.sleeper(delay)
                    slept = delay
                    now = self.clock()
                self._last = max(now, self._last + self.min_interval)
            else:
                self._last = now
            return slept


class CompliantHttpClient:
    """Shared rate-limited, single-concurrency, retrying JSON GET client."""

    max_concurrency = 1

    def __init__(
        self,
        *,
        user_agent: str | None = None,
        rate_limit_rps: float = MAX_RATE_LIMIT_RPS,
        retry_attempts: int = 4,
        backoff_base_sec: float = 1.5,
        max_backoff_sec: float = 60.0,
        http_client: httpx.Client | None = None,
        transport: httpx.BaseTransport | None = None,
        timeout: float = 30.0,
        clock: Callable[[], float] | None = None,
        sleeper: Callable[[float], None] | None = None,
    ) -> None:
        if rate_limit_rps > MAX_RATE_LIMIT_RPS:
            raise ValueError(
                f"rate_limit_rps={rate_limit_rps} violates the <= {MAX_RATE_LIMIT_RPS} req/s compliance limit"
            )
        self.user_agent = user_agent or default_user_agent()
        self.retry_attempts = max(1, int(retry_attempts))
        self.backoff_base_sec = float(backoff_base_sec)
        self.max_backoff_sec = float(max_backoff_sec)
        self.sleeper = sleeper or time.sleep
        self.rate_limiter = RateLimiter(rate_limit_rps, clock=clock, sleeper=self.sleeper)
        self._headers = {"User-Agent": self.user_agent, "Accept": "application/json"}
        self._owns_client = http_client is None
        self.http = http_client or httpx.Client(
            transport=transport, timeout=timeout, headers=self._headers, follow_redirects=True
        )
        self._request_lock = threading.Lock()  # concurrency = 1
        self.request_count = 0
        self.retry_count = 0

    # -- lifecycle --------------------------------------------------------
    def close(self) -> None:
        if self._owns_client:
            self.http.close()

    def __enter__(self):
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()

    # -- core -------------------------------------------------------------
    def _backoff_delay(self, attempt: int, response: httpx.Response | None) -> float:
        delay = min(self.max_backoff_sec, self.backoff_base_sec * (2**attempt))
        if response is not None:
            retry_after = response.headers.get("Retry-After")
            if retry_after:
                try:
                    delay = max(delay, min(self.max_backoff_sec, float(retry_after)))
                except ValueError:
                    pass
        return delay

    def _check_payload(self, payload: Any) -> tuple[bool, str | None]:
        """Return (retryable_error, error_message) for API-level errors embedded in a 200 response."""
        return False, None

    def get_json(self, url: str, params: dict[str, Any] | None = None) -> Any:
        last_error: str = "unknown error"
        with self._request_lock:
            for attempt in range(self.retry_attempts):
                self.rate_limiter.wait()
                self.request_count += 1
                response: httpx.Response | None = None
                try:
                    response = self.http.get(url, params=params, headers=self._headers)
                except httpx.TransportError as exc:
                    last_error = f"transport error: {exc!r}"
                else:
                    status = response.status_code
                    if status == 429 or 500 <= status < 600:
                        last_error = f"HTTP {status}"
                    elif status >= 400:
                        raise MediaWikiError(f"HTTP {status} for {url}: {response.text[:200]}")
                    else:
                        try:
                            payload = response.json()
                        except ValueError as exc:
                            raise MediaWikiError(f"invalid JSON from {url}: {exc}") from exc
                        retryable, message = self._check_payload(payload)
                        if message is None:
                            return payload
                        if not retryable:
                            raise MediaWikiError(message)
                        last_error = message
                if attempt + 1 < self.retry_attempts:
                    self.retry_count += 1
                    self.sleeper(self._backoff_delay(attempt, response))
        raise MediaWikiError(f"giving up after {self.retry_attempts} attempts: {last_error}")


def _parse_cursor(cursor: str | None) -> tuple[str | None, int]:
    if not cursor:
        return None, 0
    if "|" in cursor:
        ts, _, rcid = cursor.partition("|")
        try:
            return ts or None, int(rcid)
        except ValueError:
            return ts or None, 0
    return cursor, -1


class MediaWikiClient(CompliantHttpClient):
    """MediaWiki Action API client (``action=query`` / ``ask`` (SMW) / ``cargoquery``)."""

    def __init__(
        self,
        api_url: str,
        *,
        page_url_template: str | None = None,
        license: str | None = None,
        source_type: str = PRTS_SOURCE_TYPE,
        maxlag: int | None = 5,
        **kwargs: Any,
    ) -> None:
        super().__init__(**kwargs)
        self.api_url = api_url
        self.page_url_template = page_url_template
        self.license = license
        self.source_type = source_type
        self.maxlag = maxlag

    @classmethod
    def for_site(cls, site: str = "prts", **overrides: Any) -> "MediaWikiClient":
        """Build a client from ``sources/upstreams.yaml`` (``site`` in {'prts', 'terra'})."""
        cfg = load_upstreams()
        site_cfg = cfg.get("l3_wiki", {}).get(site)
        if not site_cfg:
            raise KeyError(f"unknown wiki site {site!r}")
        kwargs: dict[str, Any] = {
            "page_url_template": site_cfg.get("page_url_template"),
            "license": site_cfg.get("license"),
            "source_type": SITE_SOURCE_TYPES.get(site, f"{site}_wiki"),
            "user_agent": cfg.get("project", {}).get("user_agent"),
            "rate_limit_rps": float(site_cfg.get("rate_limit_rps", MAX_RATE_LIMIT_RPS)),
            "retry_attempts": int(site_cfg.get("retry_attempts", 4)),
            "backoff_base_sec": float(site_cfg.get("backoff_base_sec", 1.5)),
        }
        kwargs.update(overrides)
        api_url = kwargs.pop("api_url", site_cfg["api_url"])
        return cls(api_url, **kwargs)

    def page_url(self, title: str) -> str | None:
        if not self.page_url_template:
            return None
        return self.page_url_template.format(title=title.replace(" ", "_"))

    def _check_payload(self, payload: Any) -> tuple[bool, str | None]:
        if isinstance(payload, dict) and isinstance(payload.get("error"), dict):
            err = payload["error"]
            code = str(err.get("code", ""))
            info = err.get("info") or err.get("*") or ""
            return code in RETRYABLE_API_ERROR_CODES, f"MediaWiki API error {code}: {info}"
        return False, None

    def request(self, params: dict[str, Any]) -> dict[str, Any]:
        merged: dict[str, Any] = {"format": "json", "formatversion": "2"}
        if self.maxlag is not None:
            merged["maxlag"] = str(self.maxlag)
        merged.update({k: v for k, v in params.items() if v is not None})
        payload = self.get_json(self.api_url, merged)
        return payload if isinstance(payload, dict) else {"_": payload}

    def query_continue(self, params: dict[str, Any], max_requests: int | None = None) -> Iterator[dict[str, Any]]:
        """Iterate over MediaWiki ``continue`` pages, merging continue tokens into the original params."""
        cont: dict[str, Any] = {}
        done = 0
        while True:
            data = self.request({**params, **cont})
            yield data
            done += 1
            nxt = data.get("continue")
            if not isinstance(nxt, dict) or not nxt:
                return
            if max_requests is not None and done >= max_requests:
                return
            cont = {k: str(v) for k, v in nxt.items()}

    # -- recent changes ----------------------------------------------------
    def fetch_recent_changes(
        self,
        since_cursor: str | None,
        namespaces: Sequence[int] = (0,),
        limit: int = 50,
        max_requests: int | None = None,
    ) -> tuple[list[dict[str, Any]], str | None]:
        """Incremental ``list=recentchanges`` (oldest -> newest) after ``since_cursor``.

        Cursor format: ``"<ISO timestamp>|<rcid>"`` (a bare timestamp is accepted and treated inclusively).
        Returns ``(changes, next_cursor)``; next_cursor is unchanged when nothing new happened.
        """
        start_ts, start_rcid = _parse_cursor(since_cursor)
        params: dict[str, Any] = {
            "action": "query",
            "list": "recentchanges",
            "rcdir": "newer",
            "rcnamespace": "|".join(str(int(ns)) for ns in namespaces),
            "rclimit": str(int(limit)),
            "rcprop": "title|ids|timestamp|sizes|flags",
            "rctype": "edit|new",
        }
        if start_ts:
            params["rcstart"] = start_ts
        changes: list[dict[str, Any]] = []
        seen: set[int] = set()
        for data in self.query_continue(params, max_requests=max_requests):
            for rc in (data.get("query") or {}).get("recentchanges") or []:
                ts = str(rc.get("timestamp", ""))
                rcid = int(rc.get("rcid", 0) or 0)
                if start_ts and (ts, rcid) <= (start_ts, start_rcid):
                    continue
                if rcid in seen and rcid:
                    continue
                seen.add(rcid)
                changes.append(rc)
        changes.sort(key=lambda rc: (str(rc.get("timestamp", "")), int(rc.get("rcid", 0) or 0)))
        if changes:
            last = changes[-1]
            next_cursor = f"{last.get('timestamp')}|{int(last.get('rcid', 0) or 0)}"
        else:
            next_cursor = since_cursor
        return changes, next_cursor

    # -- revisions -----------------------------------------------------------
    def fetch_page_revisions(self, titles: Iterable[str], batch_size: int = 50) -> list[dict[str, Any]]:
        """Fetch latest revision wikitext for titles (batched, continue-aware). Missing pages are skipped."""
        unique: list[str] = []
        for t in titles:
            if t and t not in unique:
                unique.append(t)
        revisions: list[dict[str, Any]] = []
        for i in range(0, len(unique), max(1, batch_size)):
            batch = unique[i : i + batch_size]
            params = {
                "action": "query",
                "prop": "revisions",
                "titles": "|".join(batch),
                "rvprop": "ids|timestamp|content|sha1",
                "rvslots": "main",
                "redirects": "1",
            }
            for data in self.query_continue(params):
                pages = (data.get("query") or {}).get("pages") or []
                if isinstance(pages, dict):  # formatversion=1
                    pages = list(pages.values())
                for page in pages:
                    if page.get("missing") is not None or page.get("invalid") is not None:
                        continue
                    for rev in page.get("revisions") or []:
                        content = None
                        slots = rev.get("slots")
                        if isinstance(slots, dict):
                            main = slots.get("main") or {}
                            content = main.get("content", main.get("*"))
                        if content is None:
                            content = rev.get("content", rev.get("*"))
                        title = str(page.get("title"))
                        revisions.append(
                            {
                                "title": title,
                                "pageid": page.get("pageid"),
                                "ns": page.get("ns"),
                                "revid": rev.get("revid"),
                                "parentid": rev.get("parentid"),
                                "timestamp": rev.get("timestamp"),
                                "sha1": rev.get("sha1"),
                                "content": content,
                                "source_url": self.page_url(title),
                                "license": self.license,
                            }
                        )
        return revisions

    # -- structured queries -----------------------------------------------------
    def ask_smw(self, query: str, max_requests: int | None = None) -> list[dict[str, Any]]:
        """Semantic MediaWiki ``action=ask`` (PRTS) with ``query-continue-offset`` pagination."""
        results: list[dict[str, Any]] = []
        offset: Any = None
        done = 0
        while True:
            q = query if offset is None else f"{query}|offset={offset}"
            data = self.request({"action": "ask", "query": q})
            raw = (data.get("query") or {}).get("results") or []
            if isinstance(raw, dict):
                for title, value in raw.items():
                    results.append({"title": title, **(value if isinstance(value, dict) else {"value": value})})
            else:
                for item in raw:
                    if isinstance(item, dict) and "printouts" in item:
                        results.append({"title": item.get("fulltext"), **item})
                    elif isinstance(item, dict) and len(item) == 1:
                        title, value = next(iter(item.items()))
                        results.append({"title": title, **(value if isinstance(value, dict) else {"value": value})})
            done += 1
            nxt = data.get("query-continue-offset")
            if nxt is None or nxt == offset or (max_requests is not None and done >= max_requests):
                return results
            offset = nxt

    def query_cargo(
        self,
        tables: str | Sequence[str],
        fields: str | Sequence[str],
        where: str | None = None,
        limit: int = 500,
        join_on: str | None = None,
        order_by: str | None = None,
        max_rows: int | None = None,
    ) -> list[dict[str, Any]]:
        """Cargo ``action=cargoquery`` (Terra Wiki) with offset pagination."""
        tables_s = tables if isinstance(tables, str) else ",".join(tables)
        fields_s = fields if isinstance(fields, str) else ",".join(fields)
        rows: list[dict[str, Any]] = []
        offset = 0
        while True:
            params = {
                "action": "cargoquery",
                "tables": tables_s,
                "fields": fields_s,
                "where": where,
                "join_on": join_on,
                "order_by": order_by,
                "limit": str(int(limit)),
                "offset": str(offset),
            }
            data = self.request(params)
            page = data.get("cargoquery") or []
            for item in page:
                row = item.get("title", item) if isinstance(item, dict) else item
                rows.append(row)
                if max_rows is not None and len(rows) >= max_rows:
                    return rows
            if len(page) < limit:
                return rows
            offset += len(page)


def archive_revisions(
    conn: Any, snapshot_id: str, source_type: str, revisions: Iterable[dict[str, Any]]
) -> list[str]:
    """Persist fetched revisions into the immutable raw_documents lake (one row per title+revid)."""
    doc_ids: list[str] = []
    for rev in revisions:
        if rev.get("content") is None or rev.get("revid") is None:
            continue
        payload = canonical_json(
            {
                "title": rev.get("title"),
                "pageid": rev.get("pageid"),
                "ns": rev.get("ns"),
                "revid": rev.get("revid"),
                "parentid": rev.get("parentid"),
                "timestamp": rev.get("timestamp"),
                "sha1": rev.get("sha1"),
                "content": rev.get("content"),
                "source_url": rev.get("source_url"),
                "license": rev.get("license"),
            }
        )
        doc_ids.append(
            record_raw_document(conn, snapshot_id, source_type, str(rev.get("title")), str(rev.get("revid")), payload)
        )
    return doc_ids


def sync_recent_changes(
    conn: Any,
    client: MediaWikiClient,
    snapshot_id: str,
    since_cursor: str | None,
    namespaces: Sequence[int] = (0,),
    limit: int = 50,
) -> dict[str, Any]:
    """Track C daily increment: recentchanges -> latest revisions -> raw_documents. Returns stats + next cursor."""
    changes, next_cursor = client.fetch_recent_changes(since_cursor, namespaces=namespaces, limit=limit)
    titles = sorted({str(c.get("title")) for c in changes if c.get("title")})
    revisions = client.fetch_page_revisions(titles) if titles else []
    doc_ids = archive_revisions(conn, snapshot_id, client.source_type, revisions)
    return {
        "changes": len(changes),
        "titles": titles,
        "archived": len(doc_ids),
        "doc_ids": doc_ids,
        "next_cursor": next_cursor,
    }
