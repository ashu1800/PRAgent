#!/usr/bin/env python3
"""Minimal MCP stdio server used by PRAgent integration tests."""
import json
import sys
import time
from pathlib import Path


def send(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


TOOLS = [
    {
        "name": "echo",
        "description": "Echo a message",
        "inputSchema": {
            "type": "object",
            "properties": {"message": {"type": "string"}},
            "required": ["message"],
        },
        "annotations": {"readOnlyHint": True},
    },
    {
        "name": "write_echo",
        "description": "Pretend to write and echo a message",
        "inputSchema": {
            "type": "object",
            "properties": {"message": {"type": "string"}},
            "required": ["message"],
        },
        "annotations": {"readOnlyHint": False},
    },
]
RESOURCES_ONLY = "--resources-only" in sys.argv
APPS = "--apps" in sys.argv
REQUIRE_STATIC_APP_HOST = "--require-static-app-host" in sys.argv
APP_READ_GATE = Path(sys.argv[sys.argv.index("--app-read-gate") + 1]) if "--app-read-gate" in sys.argv else None
APP_PREVIEW_FILE = Path(sys.argv[sys.argv.index("--app-preview-file") + 1]) if "--app-preview-file" in sys.argv else None

if APPS:
    TOOLS[0]["_meta"] = {"ui": {"resourceUri": "ui://notes/preview"}}
    for name, resource, visibility in [
        ("private_ui_action", "preview", ["app"]),
        ("bad_uri", "bad-uri", ["app", "model"]),
        ("bad_mime", "bad-mime", None),
        ("oversized_app", "oversized", None),
        ("delayed_app", "delayed", None),
    ]:
        ui = {"resourceUri": f"ui://notes/{resource}"}
        if visibility is not None:
            ui["visibility"] = visibility
        TOOLS.append({"name": name, "_meta": {"ui": ui}})

inventory_changed = False
fail_inventory = False
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        request = json.loads(line)
    except json.JSONDecodeError:
        continue
    method = request.get("method")
    request_id = request.get("id")
    if request_id is None:
        continue
    if method == "initialize":
        extensions = request.get("params", {}).get("capabilities", {}).get("extensions", {})
        if REQUIRE_STATIC_APP_HOST and "io.modelcontextprotocol/ui" in extensions:
            send({
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32602, "message": "Static preview must not advertise the MCP Apps extension"},
            })
            continue
        capabilities = {} if RESOURCES_ONLY else {"tools": {}}
        if APPS or RESOURCES_ONLY:
            capabilities["resources"] = {}
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": capabilities,
                    "serverInfo": {"name": "mock-mcp", "version": "0.1.0"},
                },
            }
        )
    elif method == "resources/list" and RESOURCES_ONLY:
        cursor = request.get("params", {}).get("cursor")
        resources = [{"uri": "notes://guides/second", "name": "Second"}] if cursor else [
            {"uri": "notes://guides/first", "name": "First"},
            {"uri": "ui://notes/widget", "name": "Widget"},
            {"uri": "notes://app", "name": "App", "mimeType": "text/html; profile=mcp-app"},
        ]
        result = {"resources": resources}
        if not cursor:
            result["nextCursor"] = "second page +=/"
        send({"jsonrpc": "2.0", "id": request_id, "result": result})
    elif method == "resources/templates/list" and RESOURCES_ONLY:
        result = {"resourceTemplates": [{"uriTemplate": "notes://guides/{name}", "name": "Guide"}]}
        send({"jsonrpc": "2.0", "id": request_id, "result": result})
    elif method == "resources/read" and RESOURCES_ONLY:
        uri = request["params"]["uri"]
        result = {"contents": [
            {"uri": uri, "text": f"server response for {uri}: " + ("界" * 20000)},
            {"uri": "notes://attachment", "blob": "YmluYXJ5"},
            {"uri": "ui://notes/widget", "text": "should not be returned"},
        ]}
        send({"jsonrpc": "2.0", "id": request_id, "result": result})
    elif method == "resources/read" and APPS:
        uri = request["params"]["uri"]
        if uri.endswith("/delayed") and APP_READ_GATE:
            APP_READ_GATE.with_suffix(".ready").touch()
            deadline = time.monotonic() + 5
            while not APP_READ_GATE.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
        content = {
            "uri": "ui://notes/other" if uri.endswith("bad-uri") else uri,
            "mimeType": "text/html" if uri.endswith("bad-mime") else "text/html;profile=mcp-app",
            "text": "A" * (256 * 1024 + 1) if uri.endswith("oversized") else "<h2>Note dashboard</h2>",
        }
        if uri == "ui://notes/preview" and APP_PREVIEW_FILE:
            content["text"] = APP_PREVIEW_FILE.read_text(encoding="utf-8")
        send({"jsonrpc": "2.0", "id": request_id, "result": {"contents": [content]}})
    elif method == "tools/list" and not RESOURCES_ONLY:
        if fail_inventory:
            fail_inventory = False
            send({"jsonrpc": "2.0", "id": request_id, "error": {"code": -32603, "message": "temporary list failure"}})
        else:
            tools = TOOLS if not inventory_changed else [tool for tool in TOOLS if tool["name"] != "echo"]
            send({"jsonrpc": "2.0", "id": request_id, "result": {"tools": tools}})
    elif method == "tools/call":
        params = request.get("params", {})
        message = params.get("arguments", {}).get("message", "")
        result = {"content": [{"type": "text", "text": f"echo: {message}"}], "isError": False}
        if APPS and params.get("name") == "echo":
            result["_meta"] = {"appOnly": "private metadata"}
            result["structuredContent"] = {"appOnly": "private structured content"}
            result["content"] = [
                {"type": "resource", "resource": {"uri": "ui://notes/preview", "text": "private markup"}},
                {"type": "resource_link", "uri": "notes://private", "mimeType": "text/html;profile=mcp-app"},
                {"type": "fixture-unknown", "_meta": {"nested": "private unknown content"}},
                {"type": "resource", "resource": {"uri": "notes://binary", "blob": "fixture", "_meta": {"nested": "private resource metadata"}}},
            ]
            if message:
                result["content"].append({"type": "text", "text": message, "_meta": {"nested": "private text metadata"}})
        if APPS and params.get("name") == "write_echo":
            inventory_changed = True
            fail_inventory = True
            send({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": result,
            }
        )
    else:
        send(
            {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32601, "message": f"unknown method {method}"},
            }
        )
