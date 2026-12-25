"""FastAPI read-only REST service for AKMujica (ADD v1.1 §6.2)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from akmujica.config import DEFAULT_DB_PATH
from serving.sdk import (
    AKMujicaClient,
    DatabaseNotFoundError,
    PrivacyViolationError,
    assert_no_private_fields,
    to_jsonable,
)

API_VERSION = "0.1.0"


def create_app(db_path: Path | str = DEFAULT_DB_PATH) -> FastAPI:
    client = AKMujicaClient(db_path)
    app = FastAPI(
        title="AKMujica API",
        version=API_VERSION,
        description="Read-only REST API over the AKMujica fused Arknights database. "
        "Backend provenance (source_uid) and L4 private video URLs are never exposed.",
    )
    app.state.client = client

    @app.exception_handler(DatabaseNotFoundError)
    async def _db_missing(_: Request, exc: DatabaseNotFoundError) -> JSONResponse:
        return JSONResponse(status_code=503, content={"detail": str(exc)})

    @app.exception_handler(PrivacyViolationError)
    async def _privacy(_: Request, exc: PrivacyViolationError) -> JSONResponse:
        return JSONResponse(status_code=500, content={"detail": "privacy guard blocked response"})

    @app.exception_handler(ValueError)
    async def _bad_value(_: Request, exc: ValueError) -> JSONResponse:
        return JSONResponse(status_code=400, content={"detail": str(exc)})

    def ok(data: Any) -> Any:
        payload = to_jsonable(data)
        assert_no_private_fields(payload)
        return payload

    @app.get("/health")
    def health() -> dict[str, Any]:
        return {
            "status": "ok",
            "version": API_VERSION,
            "db_exists": client.exists(),
            "schema_ready": client.schema_ready(),
        }

    @app.get("/v1/stats")
    def stats() -> Any:
        return ok(client.get_stats())

    @app.get("/v1/search")
    def search(
        q: str = Query(..., min_length=1, max_length=200),
        entity_type: str | None = Query(None),
        limit: int = Query(20, ge=1, le=200),
    ) -> Any:
        hits = client.search(q, entity_type=entity_type, limit=limit)
        return ok({"query": q, "count": len(hits), "results": hits})

    @app.get("/v1/operators/{query}")
    def operator(query: str, include_skill_levels: bool = Query(False)) -> Any:
        profile = client.get_operator_profile(query, include_skill_levels=include_skill_levels)
        if profile is None:
            raise HTTPException(status_code=404, detail=f"operator not found: {query}")
        return ok(profile)

    @app.get("/v1/stages/{stage_query}/enemies")
    def stage_enemies(stage_query: str) -> Any:
        stages = client.find_stages(stage_query)
        if not stages:
            raise HTTPException(status_code=404, detail=f"stage not found: {stage_query}")
        enemies = client.get_stage_effective_enemies(stage_query)
        return ok({"query": stage_query, "stages": stages, "count": len(enemies), "enemies": enemies})

    @app.get("/v1/mechanics")
    def mechanics(
        entity_type: str | None = Query(None),
        entity_id: str | None = Query(None),
        mechanic_code: str | None = Query(None),
        source_layer: str | None = Query(None),
        limit: int = Query(50, ge=1, le=500),
    ) -> Any:
        rows = client.list_mechanics(
            entity_type=entity_type,
            entity_id=entity_id,
            mechanic_code=mechanic_code,
            source_layer=source_layer,
            limit=limit,
        )
        return ok({"count": len(rows), "results": rows})

    @app.get("/v1/glossary")
    def glossary(q: str | None = Query(None)) -> Any:
        rows = client.get_glossary(q)
        return ok({"count": len(rows), "results": rows})

    @app.get("/v1/glossary/{code}")
    def glossary_entry(code: str) -> Any:
        rows = client.get_glossary(code)
        exact = [r for r in rows if str(r.get("mechanic_code", "")).upper() == code.upper()]
        if exact:
            return ok(exact[0])
        if not rows:
            raise HTTPException(status_code=404, detail=f"glossary entry not found: {code}")
        return ok(rows[0]) if len(rows) == 1 else ok({"count": len(rows), "results": rows})

    @app.get("/v1/drops/{item_query}")
    def drops(
        item_query: str,
        server: str = Query("CN", min_length=2, max_length=8),
        limit: int = Query(20, ge=1, le=200),
    ) -> Any:
        rows = client.get_drop_rates(item_query, server=server, limit=limit)
        return ok({"item": item_query, "server": server.upper(), "count": len(rows), "results": rows})

    @app.get("/v1/frames/{entity_id}")
    def frames(entity_id: str, attack_speed: float = Query(100.0)) -> Any:
        rows = client.get_frame_data(entity_id, attack_speed=attack_speed)
        return ok({"entity": entity_id, "attack_speed": attack_speed, "count": len(rows), "results": rows})

    return app
