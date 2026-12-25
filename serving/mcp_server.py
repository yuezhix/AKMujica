"""Zero-extra-dependency MCP server (JSON-RPC 2.0 over stdio) for AKMujica.

Transport: newline-delimited JSON messages on stdin/stdout (MCP stdio transport).
All logs go to stderr. Every tool/resource payload passes the SDK privacy guard,
so ``source_uid`` and L4 private video URLs are never returned to AI clients.
"""

from __future__ import annotations

import json
import sys
import traceback
from pathlib import Path
from typing import Any, Callable, TextIO
from urllib.parse import unquote

from akmujica.config import DEFAULT_DB_PATH
from serving.sdk import (
    AKMujicaClient,
    AKMujicaError,
    PrivacyViolationError,
    assert_no_private_fields,
    to_jsonable,
)

SERVER_NAME = "akmujica"
SERVER_VERSION = "0.1.0"
SUPPORTED_PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]

PARSE_ERROR = -32700
INVALID_REQUEST = -32600
METHOD_NOT_FOUND = -32601
INVALID_PARAMS = -32602
INTERNAL_ERROR = -32603

_READ_ONLY = {"readOnlyHint": True, "destructiveHint": False, "idempotentHint": True, "openWorldHint": False}


class _ToolArgError(ValueError):
    pass


def _str_arg(args: dict[str, Any], name: str, required: bool = True) -> str | None:
    value = args.get(name)
    if value is None or (isinstance(value, str) and not value.strip()):
        if required:
            raise _ToolArgError(f"missing required argument: {name}")
        return None
    if not isinstance(value, (str, int, float)):
        raise _ToolArgError(f"argument {name} must be a string")
    return str(value)


def _int_arg(args: dict[str, Any], name: str, default: int, lo: int = 1, hi: int = 200) -> int:
    value = args.get(name, default)
    if value is None:
        return default
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise _ToolArgError(f"argument {name} must be an integer") from exc
    return max(lo, min(number, hi))


TOOLS: list[dict[str, Any]] = [
    {
        "name": "ak_search_knowledge",
        "title": "Search Arknights knowledge",
        "description": "Alias-First search over AKMujica: community aliases/slang (e.g. 叔叔, EW), official names, "
        "stage codes (H12-4), mechanic glossary terms (直接乘算) and the FTS5 mechanic index.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Free text, alias, name or code."},
                "entity_type": {
                    "type": "string",
                    "description": "Optional filter: operator, enemy, stage, item, relic, summon, glossary, ...",
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
            },
            "required": ["query"],
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_operator_profile",
        "title": "Get operator effective profile",
        "description": "Effective operator profile: base data, phases, skills, talents, modules, frame data, "
        "active public hidden mechanics and manual overrides. Accepts char_id, name, appellation or alias.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "char_id, name_zh, name_en, appellation or alias."},
                "include_skill_levels": {"type": "boolean", "default": False},
            },
            "required": ["query"],
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_stage_enemies",
        "title": "Get stage effective enemies",
        "description": "Enemies of a stage with baseline stats, stage-level overwrittenData overrides and the "
        "deep-merged effective attributes / immunities / blackboard.",
        "inputSchema": {
            "type": "object",
            "properties": {"stage": {"type": "string", "description": "stage_id, code (e.g. H12-4), name or alias."}},
            "required": ["stage"],
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_mechanic_glossary",
        "title": "Get mechanic glossary",
        "description": "Deterministic mechanic glossary (damage multiplier zones, 30 FPS attack speed, SP rules, ...). "
        "Omit query to list all entries.",
        "inputSchema": {
            "type": "object",
            "properties": {"query": {"type": "string", "description": "Mechanic code, name or keyword."}},
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_drop_rates",
        "title": "Get item drop rates",
        "description": "Stage drop statistics for an item, sorted by sanity cost per item.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "item": {"type": "string", "description": "Item id, name or alias."},
                "server": {"type": "string", "default": "CN"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 100, "default": 20},
            },
            "required": ["item"],
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_db_stats",
        "title": "Get database stats",
        "description": "Build and audit counters: snapshots, entities, active mechanics by source layer, conflicts, "
        "undocumented diffs and schema drift.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_list_mechanics",
        "title": "List active public mechanics",
        "description": "Active public hidden mechanics filtered by entity, mechanic code or source layer.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity_type": {"type": "string"},
                "entity_id": {"type": "string", "description": "Entity id, name or alias."},
                "mechanic_code": {"type": "string"},
                "source_layer": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 50},
            },
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
    {
        "name": "ak_get_frame_data",
        "title": "Get frame data",
        "description": "Stored frame data plus effective 30 FPS attack interval at a given attack speed "
        "(clamped to [20, 600], banker's rounding).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "entity": {"type": "string", "description": "Entity id, name or alias."},
                "attack_speed": {"type": "number", "default": 100},
            },
            "required": ["entity"],
            "additionalProperties": False,
        },
        "annotations": _READ_ONLY,
    },
]

RESOURCES: list[dict[str, Any]] = [
    {
        "uri": "akmujica://stats",
        "name": "db-stats",
        "title": "AKMujica database stats",
        "description": "Build and audit counters.",
        "mimeType": "application/json",
    },
    {
        "uri": "akmujica://glossary",
        "name": "mechanic-glossary",
        "title": "Mechanic glossary",
        "description": "All deterministic mechanic glossary entries.",
        "mimeType": "application/json",
    },
]

RESOURCE_TEMPLATES: list[dict[str, Any]] = [
    {
        "uriTemplate": "akmujica://operator/{query}",
        "name": "operator-profile",
        "description": "Operator effective profile by char_id, name or alias.",
        "mimeType": "application/json",
    },
    {
        "uriTemplate": "akmujica://stage/{query}/enemies",
        "name": "stage-enemies",
        "description": "Effective enemies of a stage by stage_id or code.",
        "mimeType": "application/json",
    },
    {
        "uriTemplate": "akmujica://glossary/{code}",
        "name": "glossary-entry",
        "description": "Glossary entries by mechanic code or keyword.",
        "mimeType": "application/json",
    },
]


class AKMujicaMCPServer:
    """Minimal MCP server implementing initialize / tools / resources over JSON-RPC 2.0."""

    def __init__(self, db_path: Path | str = DEFAULT_DB_PATH) -> None:
        self.client = AKMujicaClient(db_path)
        self.initialized = False
        self.protocol_version = LATEST_PROTOCOL_VERSION
        self._tools: dict[str, Callable[[dict[str, Any]], Any]] = {
            "ak_search_knowledge": self._tool_search,
            "ak_get_operator_profile": self._tool_operator,
            "ak_get_stage_enemies": self._tool_stage,
            "ak_get_mechanic_glossary": self._tool_glossary,
            "ak_get_drop_rates": self._tool_drops,
            "ak_get_db_stats": self._tool_stats,
            "ak_list_mechanics": self._tool_mechanics,
            "ak_get_frame_data": self._tool_frames,
        }

    # ------------------------------------------------------------- JSON-RPC

    @staticmethod
    def _result(req_id: Any, result: Any) -> dict[str, Any]:
        return {"jsonrpc": "2.0", "id": req_id, "result": result}

    @staticmethod
    def _error(req_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
        err: dict[str, Any] = {"code": code, "message": message}
        if data is not None:
            err["data"] = data
        return {"jsonrpc": "2.0", "id": req_id, "error": err}

    def handle_request(self, request: dict[str, Any]) -> dict[str, Any] | None:
        """Handle one JSON-RPC message. Returns None for notifications and client responses."""
        if not isinstance(request, dict):
            return self._error(None, INVALID_REQUEST, "Invalid Request: expected a JSON object")
        req_id = request.get("id")
        is_notification = "id" not in request
        method = request.get("method")

        if request.get("jsonrpc") != "2.0":
            return None if is_notification else self._error(req_id, INVALID_REQUEST, "Invalid Request: jsonrpc must be '2.0'")
        if method is None and ("result" in request or "error" in request):
            return None  # response to a server-initiated request; we never send any
        if not isinstance(method, str):
            return None if is_notification else self._error(req_id, INVALID_REQUEST, "Invalid Request: missing method")

        params = request.get("params") or {}
        if not isinstance(params, dict):
            return None if is_notification else self._error(req_id, INVALID_PARAMS, "params must be an object")

        if is_notification:
            if method == "notifications/initialized":
                self.initialized = True
            return None

        handlers: dict[str, Callable[[dict[str, Any]], Any]] = {
            "initialize": self._initialize,
            "ping": lambda _p: {},
            "tools/list": lambda _p: {"tools": TOOLS},
            "tools/call": self._tools_call,
            "resources/list": lambda _p: {"resources": RESOURCES},
            "resources/templates/list": lambda _p: {"resourceTemplates": RESOURCE_TEMPLATES},
            "resources/read": self._resources_read,
            "prompts/list": lambda _p: {"prompts": []},
        }
        handler = handlers.get(method)
        if handler is None:
            return self._error(req_id, METHOD_NOT_FOUND, f"Method not found: {method}")
        try:
            return self._result(req_id, handler(params))
        except _JsonRpcError as exc:
            return self._error(req_id, exc.code, str(exc), exc.data)
        except PrivacyViolationError:
            return self._error(req_id, INTERNAL_ERROR, "privacy guard blocked response")
        except Exception as exc:  # noqa: BLE001 - never crash the stdio loop
            traceback.print_exc(file=sys.stderr)
            return self._error(req_id, INTERNAL_ERROR, f"Internal error: {type(exc).__name__}")

    # ------------------------------------------------------------- lifecycle

    def _initialize(self, params: dict[str, Any]) -> dict[str, Any]:
        requested = params.get("protocolVersion")
        self.protocol_version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else LATEST_PROTOCOL_VERSION
        return {
            "protocolVersion": self.protocol_version,
            "capabilities": {
                "tools": {"listChanged": False},
                "resources": {"subscribe": False, "listChanged": False},
            },
            "serverInfo": {"name": SERVER_NAME, "title": "AKMujica Arknights Knowledge DB", "version": SERVER_VERSION},
            "instructions": "Read-only Arknights fused database. Use ak_search_knowledge first to resolve aliases, "
            "then ak_get_operator_profile / ak_get_stage_enemies / ak_get_mechanic_glossary for details.",
        }

    # ----------------------------------------------------------------- tools

    def _tools_call(self, params: dict[str, Any]) -> dict[str, Any]:
        name = params.get("name")
        args = params.get("arguments") or {}
        if not isinstance(name, str) or name not in self._tools:
            raise _JsonRpcError(INVALID_PARAMS, f"Unknown tool: {name}")
        if not isinstance(args, dict):
            raise _JsonRpcError(INVALID_PARAMS, "arguments must be an object")
        try:
            data = to_jsonable(self._tools[name](args))
            assert_no_private_fields(data)
        except PrivacyViolationError:
            raise
        except (_ToolArgError, ValueError, AKMujicaError) as exc:
            return {"content": [{"type": "text", "text": f"Error: {exc}"}], "isError": True}
        structured = data if isinstance(data, dict) else {"result": data}
        return {
            "content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False, default=str)}],
            "structuredContent": structured,
            "isError": False,
        }

    def _tool_search(self, args: dict[str, Any]) -> Any:
        query = _str_arg(args, "query")
        hits = self.client.search(query, entity_type=_str_arg(args, "entity_type", False), limit=_int_arg(args, "limit", 20, hi=100))
        return {"query": query, "count": len(hits), "results": hits}

    def _tool_operator(self, args: dict[str, Any]) -> Any:
        query = _str_arg(args, "query")
        profile = self.client.get_operator_profile(query, include_skill_levels=bool(args.get("include_skill_levels")))
        if profile is None:
            raise _ToolArgError(f"operator not found: {query}")
        return profile

    def _tool_stage(self, args: dict[str, Any]) -> Any:
        query = _str_arg(args, "stage")
        stages = self.client.find_stages(query)
        if not stages:
            raise _ToolArgError(f"stage not found: {query}")
        enemies = self.client.get_stage_effective_enemies(query)
        return {"query": query, "stages": stages, "count": len(enemies), "enemies": enemies}

    def _tool_glossary(self, args: dict[str, Any]) -> Any:
        rows = self.client.get_glossary(_str_arg(args, "query", False))
        return {"count": len(rows), "results": rows}

    def _tool_drops(self, args: dict[str, Any]) -> Any:
        item = _str_arg(args, "item")
        server = (_str_arg(args, "server", False) or "CN").upper()
        rows = self.client.get_drop_rates(item, server=server, limit=_int_arg(args, "limit", 20, hi=100))
        return {"item": item, "server": server, "count": len(rows), "results": rows}

    def _tool_stats(self, _args: dict[str, Any]) -> Any:
        return self.client.get_stats()

    def _tool_mechanics(self, args: dict[str, Any]) -> Any:
        rows = self.client.list_mechanics(
            entity_type=_str_arg(args, "entity_type", False),
            entity_id=_str_arg(args, "entity_id", False),
            mechanic_code=_str_arg(args, "mechanic_code", False),
            source_layer=_str_arg(args, "source_layer", False),
            limit=_int_arg(args, "limit", 50),
        )
        return {"count": len(rows), "results": rows}

    def _tool_frames(self, args: dict[str, Any]) -> Any:
        entity = _str_arg(args, "entity")
        try:
            aspd = float(args.get("attack_speed", 100.0))
        except (TypeError, ValueError) as exc:
            raise _ToolArgError("attack_speed must be a number") from exc
        rows = self.client.get_frame_data(entity, attack_speed=aspd)
        return {"entity": entity, "attack_speed": aspd, "count": len(rows), "results": rows}

    # ------------------------------------------------------------- resources

    def _resources_read(self, params: dict[str, Any]) -> dict[str, Any]:
        uri = params.get("uri")
        if not isinstance(uri, str) or not uri.startswith("akmujica://"):
            raise _JsonRpcError(INVALID_PARAMS, f"Unknown resource: {uri}")
        path = uri[len("akmujica://") :].strip("/")
        parts = [unquote(p) for p in path.split("/")] if path else []
        try:
            data: Any
            if parts == ["stats"]:
                data = self.client.get_stats()
            elif parts == ["glossary"]:
                data = self.client.get_glossary(None)
            elif len(parts) == 2 and parts[0] == "glossary":
                data = self.client.get_glossary(parts[1])
            elif len(parts) == 2 and parts[0] == "operator":
                data = self.client.get_operator_profile(parts[1])
                if data is None:
                    raise _JsonRpcError(-32002, f"Resource not found: {uri}", {"uri": uri})
            elif len(parts) == 3 and parts[0] == "stage" and parts[2] == "enemies":
                if not self.client.find_stages(parts[1]):
                    raise _JsonRpcError(-32002, f"Resource not found: {uri}", {"uri": uri})
                data = self.client.get_stage_effective_enemies(parts[1])
            else:
                raise _JsonRpcError(-32002, f"Resource not found: {uri}", {"uri": uri})
        except AKMujicaError as exc:
            raise _JsonRpcError(INTERNAL_ERROR, str(exc)) from exc
        payload = to_jsonable(data)
        assert_no_private_fields(payload)
        return {
            "contents": [
                {"uri": uri, "mimeType": "application/json", "text": json.dumps(payload, ensure_ascii=False, default=str)}
            ]
        }

    # ----------------------------------------------------------------- stdio

    def handle_message(self, message: Any) -> Any:
        """Handle a decoded JSON message (single object or batch list)."""
        if isinstance(message, list):
            if not message:
                return self._error(None, INVALID_REQUEST, "Invalid Request: empty batch")
            responses = [r for r in (self.handle_request(m) for m in message) if r is not None]
            return responses or None
        return self.handle_request(message)

    def handle_line(self, line: str) -> str | None:
        line = line.strip()
        if not line:
            return None
        try:
            message = json.loads(line)
        except ValueError:
            return json.dumps(self._error(None, PARSE_ERROR, "Parse error"), ensure_ascii=False)
        response = self.handle_message(message)
        return None if response is None else json.dumps(response, ensure_ascii=False, default=str)

    def run_stdio(self, stdin: TextIO | None = None, stdout: TextIO | None = None) -> None:
        """Serve newline-delimited JSON-RPC until EOF."""
        if stdin is None:
            stdin = sys.stdin
            if hasattr(stdin, "reconfigure"):
                stdin.reconfigure(encoding="utf-8", errors="replace")
        if stdout is None:
            stdout = sys.stdout
            if hasattr(stdout, "reconfigure"):
                stdout.reconfigure(encoding="utf-8", newline="\n")
        for line in stdin:
            out = self.handle_line(line)
            if out is not None:
                stdout.write(out + "\n")
                stdout.flush()


class _JsonRpcError(Exception):
    def __init__(self, code: int, message: str, data: Any = None) -> None:
        super().__init__(message)
        self.code = code
        self.data = data


def main(db_path: Path | str = DEFAULT_DB_PATH) -> None:
    AKMujicaMCPServer(db_path).run_stdio()


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_DB_PATH)
