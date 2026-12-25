"""Typer + Rich command-line interface for the AKMujica read-only serving layer."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Annotated, Any, Optional

import typer
from rich.console import Console
from rich.table import Table

from akmujica.config import DEFAULT_DB_PATH
from serving.sdk import AKMujicaClient, AKMujicaError, to_jsonable

app = typer.Typer(
    name="akmujica",
    help="AKMujica: Arknights multi-source fused database (read-only query CLI).",
    no_args_is_help=True,
    add_completion=False,
)

DbOption = Annotated[
    Path,
    typer.Option("--db", envvar="AKMUJICA_DB", help="Path to the AKMujica SQLite database."),
]
JsonOption = Annotated[bool, typer.Option("--json", help="Emit machine-readable JSON instead of tables.")]


def _console() -> Console:
    return Console(soft_wrap=True)


def _emit_json(data: Any) -> None:
    typer.echo(json.dumps(to_jsonable(data), ensure_ascii=False, indent=2, default=str))


def _fail(message: str, as_json: bool, code: int = 1) -> None:
    if as_json:
        _emit_json({"error": message})
    else:
        _console().print(f"[bold red]Error:[/bold red] {message}")
    raise typer.Exit(code)


def _client(db: Path, as_json: bool) -> AKMujicaClient:
    client = AKMujicaClient(db)
    if not client.exists():
        _fail(f"database not found: {db} (run `akmujica init --db {db}` first)", as_json)
    return client


def _short(value: Any, width: int = 80) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)
    text = (text or "").replace("\n", " ")
    return text if len(text) <= width else text[: width - 1] + "…"


# ============================================================================
# Commands
# ============================================================================


@app.command()
def init(
    db: DbOption = DEFAULT_DB_PATH,
    seed_glossary: Annotated[bool, typer.Option("--seed-glossary/--no-seed-glossary")] = True,
    rebuild_fts: Annotated[bool, typer.Option("--rebuild-fts/--no-rebuild-fts")] = True,
) -> None:
    """Create (or migrate) the SQLite schema and seed the mechanic glossary."""
    from akmujica.db import db_session, init_db, rebuild_fts_index

    init_db(db, seed_glossary=seed_glossary)
    rows = 0
    if rebuild_fts:
        with db_session(db) as conn:
            rows = rebuild_fts_index(conn)
    _console().print(f"[green]Initialized[/green] {db} (FTS rows: {rows})")


@app.command()
def stats(db: DbOption = DEFAULT_DB_PATH, as_json: JsonOption = False) -> None:
    """Show build and audit counters."""
    try:
        data = _client(db, as_json).get_stats()
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(data)
        return
    table = Table(title="AKMujica Stats")
    table.add_column("Metric", style="cyan")
    table.add_column("Value", justify="right")
    for key, value in data.items():
        if isinstance(value, dict):
            value = ", ".join(f"{k}={v}" for k, v in value.items()) or "-"
        table.add_row(key, str(value if value is not None else "-"))
    _console().print(table)


@app.command()
def search(
    query: Annotated[str, typer.Argument(help="Alias, name, code or free text (e.g. 叔叔, H12-4, 直接乘算).")],
    entity_type: Annotated[Optional[str], typer.Option("--type", "-t", help="Filter by entity type.")] = None,
    limit: Annotated[int, typer.Option("--limit", "-n", min=1, max=500)] = 20,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Alias-First Search across aliases, glossary and the FTS5 index."""
    try:
        hits = _client(db, as_json).search(query, entity_type=entity_type, limit=limit)
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(hits)
        return
    if not hits:
        _console().print(f"[yellow]No results for[/yellow] {query!r}")
        return
    table = Table(title=f"Search: {query}")
    for col in ("Score", "Type", "ID", "Title", "Alias", "Snippet"):
        table.add_column(col)
    for h in hits:
        table.add_row(
            f"{h.score:.1f}", h.entity_type, h.entity_id, h.title, h.matched_alias or "", _short(h.snippet, 60)
        )
    _console().print(table)


@app.command()
def operator(
    query: Annotated[str, typer.Argument(help="char_id, Chinese/English name, appellation or alias.")],
    skill_levels: Annotated[bool, typer.Option("--skill-levels", help="Include per-level skill data.")] = False,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Show an operator's effective profile."""
    try:
        profile = _client(db, as_json).get_operator_profile(query, include_skill_levels=skill_levels)
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if profile is None:
        _fail(f"operator not found: {query}", as_json)
        return
    if as_json:
        _emit_json(profile)
        return
    con = _console()
    con.print(
        f"[bold]{profile['name_zh']}[/bold] ({profile.get('name_en') or '-'}) "
        f"[dim]{profile['char_id']}[/dim]  ★{profile['rarity']}  {profile['profession']}/{profile['sub_profession_id']}"
        f"  {profile['position']}"
    )
    if profile["aliases"]:
        con.print("Aliases: " + ", ".join(a["alias"] for a in profile["aliases"]))
    if profile["skills"]:
        t = Table(title="Skills")
        for col in ("#", "ID", "Name", "SP", "Type", "Hidden keys"):
            t.add_column(col)
        for s in profile["skills"]:
            t.add_row(
                str(s.get("skill_index")),
                str(s.get("skill_id")),
                str(s.get("name_zh")),
                str(s.get("sp_type")),
                str(s.get("skill_type")),
                ", ".join(s.get("hidden_blackboard_keys") or []),
            )
        con.print(t)
    if profile["talents"]:
        con.print("Talents: " + ", ".join(t["name_zh"] or f"#{t['talent_index']}" for t in profile["talents"]))
    if profile["modules"]:
        con.print("Modules: " + ", ".join(f"{m['type_name']} {m['name_zh']}" for m in profile["modules"]))
    if profile["active_mechanics"]:
        t = Table(title="Active mechanics")
        for col in ("Sub", "Code", "Kind", "Layer", "Conf", "Summary"):
            t.add_column(col)
        for m in profile["active_mechanics"]:
            t.add_row(
                str(m.get("sub_id")),
                str(m.get("mechanic_code") or ""),
                str(m.get("mechanic_kind")),
                str(m.get("source_layer")),
                f"{m.get('confidence') or 0:.2f}",
                _short(m.get("summary_zh"), 60),
            )
        con.print(t)


@app.command()
def stage(
    query: Annotated[str, typer.Argument(help="stage_id, stage code (e.g. H12-4), name or alias.")],
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Show effective (override-merged) enemies of a stage."""
    try:
        client = _client(db, as_json)
        stages = client.find_stages(query)
        enemies = client.get_stage_effective_enemies(query) if stages else []
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if not stages:
        _fail(f"stage not found: {query}", as_json)
        return
    if as_json:
        _emit_json({"query": query, "stages": stages, "count": len(enemies), "enemies": enemies})
        return
    t = Table(title=f"Stage {query}: effective enemies")
    for col in ("Stage", "Enemy", "Name", "Lv", "Overrides", "Effective attrs", "Immunities"):
        t.add_column(col)
    for e in enemies:
        imm = e["effective"]["immunities"]
        imm_text = ", ".join(k for k, v in imm.items() if v) if isinstance(imm, dict) else _short(imm, 30)
        t.add_row(
            str(e["stage_code"] or e["stage_id"]),
            e["enemy_id"],
            e["enemy_name_zh"],
            str(e["level_index"]),
            ", ".join(e["changed_attributes"]) or ("yes" if e["has_overrides"] else "-"),
            _short(e["effective"]["attributes"], 50),
            imm_text or "-",
        )
    _console().print(t)


@app.command()
def mechanics(
    entity_type: Annotated[Optional[str], typer.Option("--entity-type", "-t")] = None,
    entity_id: Annotated[Optional[str], typer.Option("--entity", "-e", help="Entity id, name or alias.")] = None,
    mechanic_code: Annotated[Optional[str], typer.Option("--code", "-c")] = None,
    source_layer: Annotated[Optional[str], typer.Option("--layer", "-l")] = None,
    limit: Annotated[int, typer.Option("--limit", "-n", min=1, max=500)] = 50,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """List active public mechanics (v_entity_mechanics_public)."""
    try:
        rows = _client(db, as_json).list_mechanics(
            entity_type=entity_type,
            entity_id=entity_id,
            mechanic_code=mechanic_code,
            source_layer=source_layer,
            limit=limit,
        )
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(rows)
        return
    t = Table(title="Active public mechanics")
    for col in ("Entity", "Sub", "Code", "Kind", "Layer", "Status", "Summary"):
        t.add_column(col)
    for m in rows:
        t.add_row(
            f"{m.entity_type}:{m.entity_id}",
            m.sub_id,
            m.mechanic_code or "",
            m.mechanic_kind,
            m.source_layer,
            m.verification_status,
            _short(m.summary_zh, 60),
        )
    _console().print(t)


@app.command()
def glossary(
    query: Annotated[Optional[str], typer.Argument(help="Mechanic code, name or keyword.")] = None,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Show mechanic glossary entries."""
    try:
        rows = _client(db, as_json).get_glossary(query)
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(rows)
        return
    t = Table(title="Mechanic glossary")
    for col in ("Code", "Name", "Category", "Definition", "Formula"):
        t.add_column(col)
    for g in rows:
        t.add_row(
            g["mechanic_code"], g["name_zh"], g["category"], _short(g["definition_zh"], 60), g.get("formula_expr") or ""
        )
    _console().print(t)


@app.command()
def drops(
    item: Annotated[str, typer.Argument(help="Item id, name or alias.")],
    server: Annotated[str, typer.Option("--server", "-s")] = "CN",
    limit: Annotated[int, typer.Option("--limit", "-n", min=1, max=500)] = 20,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Show drop rates for an item, sorted by sanity per item."""
    try:
        rows = _client(db, as_json).get_drop_rates(item, server=server, limit=limit)
    except AKMujicaError as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(rows)
        return
    t = Table(title=f"Drops: {item} ({server.upper()})")
    for col in ("Stage", "Item", "Rate", "Sanity", "Sanity/item", "Samples"):
        t.add_column(col)
    for d in rows:
        t.add_row(
            str(d.get("stage_code") or d["stage_id"]),
            str(d.get("item_name_zh") or d["item_id"]),
            f"{d['drop_rate']:.2%}" if d["drop_rate"] is not None else "-",
            str(d.get("sanity_cost") if d.get("sanity_cost") is not None else "-"),
            f"{d['sanity_per_item']:.2f}" if d["sanity_per_item"] is not None else "-",
            str(d["times"]),
        )
    _console().print(t)


@app.command()
def frames(
    entity: Annotated[str, typer.Argument(help="Entity id, name or alias.")],
    attack_speed: Annotated[float, typer.Option("--aspd", "-a", help="Attack speed (clamped to [20, 600]).")] = 100.0,
    db: DbOption = DEFAULT_DB_PATH,
    as_json: JsonOption = False,
) -> None:
    """Show frame data and effective 30 FPS attack intervals."""
    try:
        rows = _client(db, as_json).get_frame_data(entity, attack_speed=attack_speed)
    except (AKMujicaError, ValueError) as exc:
        _fail(str(exc), as_json)
        return
    if as_json:
        _emit_json(rows)
        return
    t = Table(title=f"Frame data: {entity} @ ASPD {attack_speed:g}")
    for col in ("Entity", "Action", "BAT", "Atk frame", "Layer", "Interval (frames)", "Interval (s)"):
        t.add_column(col)
    for f in rows:
        c = f["computed"]
        t.add_row(
            f["entity_id"],
            f["action_name"],
            str(f["base_attack_time"]),
            str(f["attack_frame"]),
            f["source_layer"],
            str(c["effective_attack_interval_frames"]),
            str(c["effective_attack_interval_sec"]),
        )
    _console().print(t)


@app.command("serve-api")
def serve_api(
    db: DbOption = DEFAULT_DB_PATH,
    host: Annotated[str, typer.Option("--host")] = "127.0.0.1",
    port: Annotated[int, typer.Option("--port")] = 8000,
) -> None:
    """Run the read-only FastAPI REST service."""
    import uvicorn

    from serving.api import create_app

    uvicorn.run(create_app(db), host=host, port=port)


@app.command("serve-mcp")
def serve_mcp(db: DbOption = DEFAULT_DB_PATH) -> None:
    """Run the MCP server over stdio (JSON-RPC 2.0, newline-delimited)."""
    from serving.mcp_server import AKMujicaMCPServer

    AKMujicaMCPServer(db).run_stdio()


def main() -> None:
    app()


if __name__ == "__main__":
    main()
