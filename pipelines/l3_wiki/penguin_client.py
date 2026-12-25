"""Rate-limited Penguin Statistics API v2 client and drop_rates synchronisation."""

from __future__ import annotations

import sqlite3
from typing import Any, Iterable

from akmujica.config import load_upstreams
from akmujica.hashing import utc_now_iso
from pipelines.l3_wiki.client import CompliantHttpClient, MAX_RATE_LIMIT_RPS

DEFAULT_PENGUIN_BASE_URL = "https://penguin-stats.io/PenguinStats/api/v2"
_STAGE_SUFFIXES = ("_perm", "_rep")


class PenguinStatsClient(CompliantHttpClient):
    """Penguin Statistics REST v2 client (<= 1 req/s, concurrency 1, UA from upstreams.yaml)."""

    def __init__(self, base_url: str | None = None, **kwargs: Any) -> None:
        cfg = load_upstreams()
        pcfg = cfg.get("l3_wiki", {}).get("penguin_stats", {})
        kwargs.setdefault("user_agent", cfg.get("project", {}).get("user_agent"))
        kwargs.setdefault("rate_limit_rps", float(pcfg.get("rate_limit_rps", MAX_RATE_LIMIT_RPS)))
        super().__init__(**kwargs)
        self.base_url = (base_url or pcfg.get("api_base_url") or DEFAULT_PENGUIN_BASE_URL).rstrip("/")
        self.endpoints = {"matrix": "/result/matrix", "items": "/items", "stages": "/stages"}
        self.endpoints.update(pcfg.get("endpoints") or {})

    def _url(self, name: str) -> str:
        return f"{self.base_url}{self.endpoints[name]}"

    def fetch_matrix(self, server: str = "CN", show_closed_zones: bool = False) -> list[dict[str, Any]]:
        data = self.get_json(
            self._url("matrix"),
            {"server": server, "show_closed_zones": "true" if show_closed_zones else "false"},
        )
        if isinstance(data, dict):
            return list(data.get("matrix") or [])
        return list(data or [])

    def fetch_stages(self, server: str = "CN") -> list[dict[str, Any]]:
        data = self.get_json(self._url("stages"), {"server": server})
        return list(data or []) if not isinstance(data, dict) else list(data.get("stages") or [])


def _stage_cost_lookup(conn: sqlite3.Connection, extra: dict[str, float] | None) -> dict[str, float]:
    costs: dict[str, float] = {}
    for row in conn.execute("SELECT stage_id, ap_cost FROM stages WHERE ap_cost IS NOT NULL AND ap_cost > 0"):
        costs[str(row[0])] = float(row[1])
    if extra:
        for k, v in extra.items():
            if v is not None and float(v) > 0:
                costs.setdefault(k, float(v))
    return costs


def _resolve_cost(stage_id: str, costs: dict[str, float]) -> float | None:
    if stage_id in costs:
        return costs[stage_id]
    for suffix in _STAGE_SUFFIXES:
        if stage_id.endswith(suffix) and stage_id[: -len(suffix)] in costs:
            return costs[stage_id[: -len(suffix)]]
    return None


def compute_sanity_cost(ap_cost: float | None, quantity: int, times: int) -> float | None:
    """Expected sanity per single item drop: ap_cost / (quantity / times)."""
    if ap_cost is None or ap_cost <= 0 or quantity <= 0 or times <= 0:
        return None
    return round(float(ap_cost) * times / quantity, 6)


def _dedupe_entries(entries: Iterable[dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
    """Keep one entry per (stageId, itemId): the open-ended (current) window, else the latest start."""
    best: dict[tuple[str, str], dict[str, Any]] = {}
    for e in entries:
        stage_id, item_id = e.get("stageId"), e.get("itemId")
        if not stage_id or not item_id:
            continue
        key = (str(stage_id), str(item_id))
        cur = best.get(key)
        if cur is None:
            best[key] = e
            continue
        rank_new = (e.get("end") is None, e.get("start") or 0)
        rank_cur = (cur.get("end") is None, cur.get("start") or 0)
        if rank_new > rank_cur:
            best[key] = e
    return best


def sync_drop_rates(
    conn: sqlite3.Connection,
    server: str = "CN",
    matrix_entries: list[dict[str, Any]] | None = None,
    client: PenguinStatsClient | None = None,
    stage_costs: dict[str, float] | None = None,
) -> dict[str, Any]:
    """Upsert Penguin matrix into drop_rates; sanity_cost from stages.ap_cost (or ``stage_costs`` fallback)."""
    if matrix_entries is None:
        own = client is None
        client = client or PenguinStatsClient()
        try:
            matrix_entries = client.fetch_matrix(server=server)
        finally:
            if own:
                client.close()
    costs = _stage_cost_lookup(conn, stage_costs)
    now = utc_now_iso()
    deduped = _dedupe_entries(matrix_entries)
    with_cost = 0
    for (stage_id, item_id), e in sorted(deduped.items()):
        quantity = int(e.get("quantity") or 0)
        times = int(e.get("times") or 0)
        sanity = compute_sanity_cost(_resolve_cost(stage_id, costs), quantity, times)
        if sanity is not None:
            with_cost += 1
        conn.execute(
            """
            INSERT INTO drop_rates (server, stage_id, item_id, quantity, times, sanity_cost, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(server, stage_id, item_id) DO UPDATE SET
                updated_at = CASE
                    WHEN drop_rates.quantity = excluded.quantity AND drop_rates.times = excluded.times
                     AND drop_rates.sanity_cost IS excluded.sanity_cost
                    THEN drop_rates.updated_at ELSE excluded.updated_at END,
                quantity = excluded.quantity,
                times = excluded.times,
                sanity_cost = excluded.sanity_cost
            """,
            (server, stage_id, item_id, quantity, times, sanity, now),
        )
    return {
        "server": server,
        "entries": len(matrix_entries),
        "upserted": len(deduped),
        "with_sanity_cost": with_cost,
    }
