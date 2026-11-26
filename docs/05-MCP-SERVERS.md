# MCP 服务器

PRAgent 支持把外部 MCP 服务器的工具提供给 Agent 使用。

## 配置文件

路径：`~/.pi/agent/mcp.json`（或 `PRAGENT_AGENT_DIR` / `PI_CODING_AGENT_DIR` 指向目录下的 `mcp.json`）。

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "E:\\Projects"],
      "env": {},
      "cwd": "E:\\Projects"
    },
    "remote-tools": {
      "transport": "http",
      "url": "https://example.com/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

字段说明：

- `transport`：`stdio` 或 `http`（也接受 `streamable-http`）。省略时根据 `command` / `url` 推断。
- `command` / `args` / `env` / `cwd`：stdio 服务器配置。
- `url` / `headers`：Streamable HTTP 服务器配置。
- `disabled`：设为 `true` 时保留配置但不启动。

## 工具命名

MCP 工具会以命名空间形式暴露给模型：

```text
mcp__<server-id>__<tool-name>
```

例如 `mcp__filesystem__read_file`。

## 权限

- `full`：直接执行。
- `confirm`：未声明 `readOnlyHint: true` 的 MCP 工具需要审批。
- `readOnly`：只允许 `readOnlyHint: true` 的 MCP 工具。

## 设置页

`设置 → MCP 服务器` 支持查看连接状态与工具、重连、删除，以及新增/编辑 stdio 或 Streamable HTTP 服务器。保存后配置写入 `mcp.json`。

## 当前传输范围

支持：

- stdio 子进程
- Streamable HTTP（POST JSON-RPC，支持 SSE 响应和 `Mcp-Session-Id`）

暂不包含旧的 HTTP+SSE 双向连接和 OAuth 授权流程；需要鉴权的 HTTP 服务可通过 `headers` 配置静态令牌。
