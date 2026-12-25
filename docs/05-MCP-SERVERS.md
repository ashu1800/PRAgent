# MCP 服务器

[返回首页](../README.md) · [工具可见性](#工具可见性) · [OAuth 登录](#oauth-登录) · [只读资源](#只读资源) · [静态预览](#mcp-app-静态预览) · [项目配置](#项目配置)

PRAgent 通过 Model Context Protocol（MCP）连接外部工具和资源。先确定谁需要使用这条连接：

| 需求 | 在哪里配置 | 连接方式 |
| --- | --- | --- |
| 个人使用，或服务需要凭据 | 「软件设置 → 扩展能力 → MCP」或全局 `mcp.json` | 本地 stdio 子进程、Streamable HTTP，可配置请求头或 OAuth |
| 随代码库分享无凭据的服务地址 | [工作区根目录的 `.pi/mcp.json`](#项目配置) | 仅限符合要求的 HTTP 端点。每个工作区单独批准。 |

## 添加全局服务器

1. 打开「软件设置 → 扩展能力 → MCP」，新增服务器并指定 ID。
2. 对本地服务填写启动命令、参数和必要的环境变量；对 HTTP 服务填写 MCP 端点，按需设置认证。
3. 选择工具的默认可见性，保存后查看连接状态。展开工具列表，可逐项覆盖默认值。需要停止连接时禁用服务器。

桌面、CLI 和 RPC 共用 `~/.pragent/mcp.json`。如果指定了 `PRAGENT_AGENT_DIR`，则使用该目录下的 `mcp.json`。

以下是**全局配置**的结构示例。两个服务均已禁用；请替换本地命令和示例地址，核对来源后再启用。已有配置时只合并所需的 `mcpServers` 条目。

```json
{
  "mcpServers": {
    "local-docs": {
      "command": "node",
      "args": ["/absolute/path/to/docs-server.mjs"],
      "defaultToolExposure": "deferred",
      "disabled": true
    },
    "notes": {
      "url": "https://notes.example.com/mcp",
      "defaultToolExposure": "deferred",
      "toolExposure": { "delete_note": "hidden" },
      "allowResources": true,
      "disabled": true
    }
  }
}
```

- 省略 `transport` 时由 `command` 或 `url` 推断。可显式指定 `stdio` 或 `http`（也接受 `streamable-http`、`streamable_http`；字段亦兼容别名 `type`）。
- stdio 还可设置 `env` 和 `cwd`。启动本地服务会以当前用户权限执行命令，请核对可执行文件及参数。
- Streamable HTTP 支持 JSON-RPC POST、SSE 响应和 `Mcp-Session-Id`。不支持旧式 HTTP+SSE 双向连接。静态请求头使用 `headers`，不要将带凭据的配置提交到项目。

## 工具可见性

可见性决定模型何时能看到工具，不决定工具执行是否需要审批。工具通常以 `mcp__<服务器 ID>__<工具名>` 提供给模型；`toolExposure` 的键使用服务器报告的**原始工具名**，例如 `delete_note`。

| 界面 | 配置值 | 模型行为 |
| --- | --- | --- |
| 始终提供 | `direct` | 初次请求即提供工具定义。旧配置未指定策略时使用此值。 |
| 按需加载 | `deferred` | 模型通过 `mcp_search` 搜索后才加载工具定义。桌面新建服务器默认使用此值。 |
| 隐藏并禁止调用 | `hidden` | 不出现在工具目录或搜索结果中，Agent 不能调用。 |

`mcp_search` 可按名称、说明或服务器 ID 搜索。每次最多加载 5 个工具，一次运行中最多同时保留 12 个按需工具。命中后，完整参数定义从下一次模型请求开始生效，运行结束后重置。搜索不会执行工具或授予权限。

### 编程 MCP 按需提示（codingMcpHints）

在「软件设置 → 智能体」开启「编程 MCP 按需提示」，或在全局 `settings.json` 手动设置 `"codingMcpHints": true`。仅在本地受信项目的完全权限主会话、非计划和非桌面控制模式中生效。默认关闭，项目设置不能开启，关闭时 `mcp_search` 的描述和所有查询行为保持原样。

开启后，`mcp_search` 仅在**当前配置下确实存在可用标准工具**时，才在描述末尾追加中文短提示：对应全局服务器 ID 必须精确为 `playwright` 或 `context7`，工具未被禁用、当前可见且为 `deferred`，并非项目 MCP 工具，原始工具名精确命中下表（相似名称、`hidden`、`direct` 和已失效工具都不会计入）。提示只会列出实际有候选的准确别名 `@playwright` / `@context7`，并提醒文档查询走远程服务、勿发送密钥或隐私内容。

| 精确别名 | 全局服务器 ID | 仅按顺序加载的标准原始工具名 |
| --- | --- | --- |
| `@playwright` | `playwright` | `browser_navigate`、`browser_snapshot`、`browser_click`、`browser_type`、`browser_take_screenshot` |
| `@context7` | `context7` | `resolve-library-id`、`query-docs`、`get-library-docs` |

- 查询去除首尾空白并忽略大小写后必须**精确等于** `@playwright` 或 `@context7`；多写文字或其它别名不会触发分组加载，仍走普通搜索。
- 分组查询只激活对应组的上述标准工具（最多 5 个），沿用一次运行最多同时保留 12 个按需工具的上限和请求隔离规则：从下一次模型请求开始可见，不执行工具、不授予审批、不绕过项目 MCP 或计划/只读模式的既有权限限制。
- 普通查询（包括服务器 ID、工具名和空查询）行为不变；未开启 `codingMcpHints` 时 `@playwright`、`@context7` 也不会被特殊处理。

**手动配置与离线边界。** 此开关只改变本地 `mcp_search` 的提示和按需加载，不会自动安装、下载、认证、连接或启动任何服务。使用前请自行核对来源并按现有[全局配置](#添加全局服务器)格式把服务加入全局 `mcp.json`，确保 ID 精确为 `playwright` 或 `context7`、工具为 `deferred` 且服务器已启用，例如：

```json
{
  "mcpServers": {
    "playwright": {
      "command": "<你已自行安装的 Playwright MCP 启动命令>",
      "args": ["<参数>"],
      "defaultToolExposure": "deferred"
    },
    "context7": {
      "url": "https://<你信任的 Context7 MCP 端点>/mcp",
      "defaultToolExposure": "deferred"
    }
  }
}
```

首次使用前需自行安装、部署和认证。已启用的服务器仍按常规 MCP 流程启动或连接，与是否使用快捷分组无关。启用后也不代表无网络风险：本地 stdio 服务可能启动外部程序，HTTP 端点、Context7 文档查询和浏览器工具都可能访问网络或外部服务，请勿向它们发送密钥、令牌或敏感隐私内容，并继续遵循原有审批和服务器权限。

### 权限

普通本地会话使用完全权限，可以直接调用全局 MCP 工具。每次调用项目 MCP 工具仍需单独批准。

计划模式和受限的只读任务禁止 `tools/call`，包括服务器声明 `readOnlyHint: true` 的工具。计划模式可单独启用[只读资源](#只读资源)。

隐藏工具不会阻止服务器连接。要停止连接，请禁用服务器。设置变更不会撤回已发送的请求，也不会清除历史记录。

## OAuth 登录

仅适用于全局 HTTP 服务器。桌面、CLI 和 RPC 能复用授权并处理到期刷新；RPC 不发起登录。MCP 授权与模型提供商的 API 密钥无关。

1. 编辑 HTTP 服务器，勾选「使用 OAuth 登录」。不能同时配置 `Authorization` 请求头。
2. 保存后点击「在浏览器中授权」，在系统浏览器完成登录。
3. 如服务端拒绝授权，请手动重新登录。失败的工具调用不会自动重放。

手工配置时，在对应 `mcpServers` 条目添加 `"oauth": {}`。公共客户端可指定预注册的 `clientId`，不填则尝试动态注册。`scopes` 是空格分隔的字符串。

CLI 示例，`notes` 代表已启用并配置 OAuth 的服务器 ID：

```bash
pragent-cli mcp login notes
pragent-cli mcp status notes
```

PRAgent 发现 MCP 资源和授权服务器元数据，使用 PKCE S256 与 `127.0.0.1` 随机端口回调。预注册客户端须允许这种回调方式。暂不支持自定义固定回调或自动发布客户端元数据文档。

令牌保存在全局数据目录的 `mcp-oauth/`，不写入 `mcp.json` 或会话。Windows 使用当前用户的 DPAPI（`dpapi:v1:...`）存入 `.token` / `.client` 文件；macOS / Linux 存入系统钥匙串（`com.pragent.desktop`：登录钥匙串 / Secret Service），文件中仅保存 `keyring:v1:<uuid>` 引用。

需要退出时，点击「清除本机授权」或运行 `pragent-cli mcp logout notes`。此操作只清除本机令牌，不撤销服务端令牌或已发请求，也不删除客户端密钥。

### 预注册机密客户端

如果服务要求客户端密钥，请先通过可信渠道核对发行方和令牌端点。

1. 在服务器设置中选择 `client_secret_basic`（Basic 请求头）或 `client_secret_post`（表单）。后者必须由服务端元数据明确声明。
2. 填写预注册的 `clientId`、`issuer` 和完整 `tokenEndpoint`。手工配置对应 `oauth.tokenEndpointAuthMethod`、`oauth.clientId`、`oauth.issuer` 和 `oauth.tokenEndpoint`。发现结果须与固定的发行方和令牌端点匹配。远程端点必须使用 HTTPS，HTTP 仅用于数字回环地址上的本地服务。
3. 保存后点击「设置客户端密钥」，再发起浏览器授权。更改资源地址、客户端 ID、认证方式或固定端点后，需重新保存密钥。

客户端密钥单独保存在本机凭证存储中，保护方式与令牌相同。密钥不显示已有值，不进入 `mcp.json`、浏览器授权 URL 或 MCP 资源请求。它只在令牌交换或刷新时发往固定令牌端点，不跟随重定向。更换或删除密钥会清除本机登录令牌。

| CLI 命令 | 操作 |
| --- | --- |
| `pragent-cli mcp set-client-secret notes` | 从重定向的标准输入读取 UTF-8 密钥，允许一个末尾换行。不要把密钥写入参数或命令历史。 |
| `pragent-cli mcp status notes` | 仅显示密钥是否已配置，不显示密钥内容。 |
| `pragent-cli mcp clear-client-secret notes` | 移除客户端密钥。 |

## 只读资源

在服务器编辑页勾选「允许读取只读资源」，或设置 `"allowResources": true`。默认关闭。服务器需声明 `resources` 能力，不必提供工具。资源访问复用服务器的连接和认证。

**自己预览**：展开「只读资源」，分页浏览资源或 URI 模板。先替换模板占位符，再手动读取。桌面预览不会把内容发送给 Agent。

**交给 Agent 读取**：开启此选项也允许 Agent 通过 `list_mcp_resources`、`list_mcp_resource_templates` 和 `read_mcp_resource` 访问资源。发往项目服务器的列表与读取请求需要逐次批准。文本和元数据来自外部服务，可能随工具结果写入会话并发送给模型。关闭访问不会撤回已发请求或删除历史。

**通过 CLI 查询全局服务**：输出为 JSON，可用返回的 `nextCursor` 请求下一页。请将 URI 换成服务器实际返回的值。

```bash
pragent-cli mcp resources notes
pragent-cli mcp templates notes
pragent-cli mcp resources notes --cursor "<nextCursor>"
pragent-cli mcp read notes "notes://guide/intro"
```

PRAgent 把 URI 原样交给所选服务器，不在本机打开它。资源界面只显示纯文本，省略二进制和 MCP Apps。响应上限 2 MiB，每页最多 50 条，预览文本上限 40 KiB。

> 另：后端 `commands/mcp_cmd.rs` 还注册了 Prompt 查询与资源订阅/通知 IPC（`mcp_list_prompts`、`mcp_get_prompt`、`mcp_subscribe_resource`、`mcp_unsubscribe_resource`、`mcp_subscribed_resources`、`mcp_drain_notifications`），以及项目审批状态/操作 IPC（`mcp_project_status`、`mcp_set_project_approval`）。

## MCP App 静态预览

这是实验性的**静态预览**，不是完整的 MCP Apps 宿主。仅桌面版全局服务器提供；项目 MCP、CLI、RPC 和普通资源接口不提供此入口。

- 勾选「允许 MCP App 静态预览」或设置 `"allowAppPreviews": true`。默认关闭，独立于只读资源授权。服务器须已连接并声明 `resources` 能力。
- 在「MCP App 静态预览」中点击工具旁的「预览」，才会读取 `_meta.ui.resourceUri` 声明的 `ui://` 资源。仅 App 可见的工具不会列出，Agent 也不能搜索或调用。
- 只接受 URI 匹配的单个 `text/html;profile=mcp-app` 内容，HTML 上限 256 KiB。界面重新构建部分文字、列表和表格，不直接插入原始 HTML，不加载脚本、样式和外部资源，不打开链接或调用工具。
- 不支持脚本生成的界面、交互扩展协商、会话内结果面板或消息桥。内容不发送给模型或写入会话，从该界面关闭预览或撤销授权后不保留预览。

## 项目配置

团队可以把无凭据的服务地址提交到工作区根目录的 `.pi/mcp.json`。项目指令和 Skills 默认加载，**项目 MCP 不会因此自动获批**。

```json
{
  "mcpServers": {
    "notes": {
      "url": "https://notes.example.com/mcp",
      "allowResources": true
    }
  }
}
```

### 审核与启用

1. 打开「软件设置 → 扩展能力 → MCP → 项目 MCP 配置」，核对每个端点和资源访问范围，点击「批准此版本」。查看和批准本身不会建立连接。
2. 启动新的交互式运行。项目工具默认按需加载；普通非交互批处理和后台子代理不加载项目 MCP。独立 worktree 要单独批准。
3. 每次调用项目工具或向项目端点发出具体资源请求时都要单独批准。失败后不会自动重发。计划模式和受限的只读任务仍禁止 `tools/call`。

也可在项目根目录用 CLI 审核配置。先运行 `pragent-cli mcp project status --cwd .`，核对端点后，将返回的 `revision` 填入批准命令：

```bash
pragent-cli mcp project approve "<revision>" --cwd .
```

要撤销授权，运行 `pragent-cli mcp project revoke --cwd .`。文件与已批准版本不一致或撤销授权后，客户端拒绝新的项目请求。已发请求无法撤回。此授权不是操作系统沙箱，不能限制其他具有当前用户权限的进程。

### 文件与端点限制

- 只接受不超过 32 KiB 的普通文件，不支持链接文件。最多 8 个服务器；ID 为 1–32 个小写英文字母、数字或连字符。加载后自动加 `project-` 前缀，发生 ID 冲突时保留全局配置。
- 每个条目只接受 `url` 和可选的 `allowResources`（默认关闭）。支持无凭据的公网 HTTPS，或显式数字回环地址上的 HTTP，如 `http://127.0.0.1:8787/mcp`。不走代理或重定向。
- 不支持启动命令、环境变量、自定义请求头、OAuth、URL 凭据或查询参数。需要认证的服务请在全局配置中管理。桌面全局管理、OAuth 和 `mcp resources` 等直接访问命令只处理全局服务器。
