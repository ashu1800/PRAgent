# PRAgent

一个用 **Rust + Tauri v2** 构建的轻量级原生桌面 Coding Agent。

- **沿用 [Pi](https://github.com/earendil-works/pi) 的部分格式**：使用 JSONL 树状会话，支持 Pi 风格的 Skills、Prompt Templates、`AGENTS.md` 和部分配置。PRAgent 有独立的数据目录，不加载 Pi 的 JS/TS 插件；不保证所有 Pi 版本的会话或扩展上下文都能等价恢复。
- **前端仿 DeepSeek Harness 工作台**：React 19 + TypeScript + Tailwind CSS v4 + Zustand。

## 功能

- **Agent 循环**：流式输出、工具调用、运行中插队引导（steering）、follow-up 队列、中断与指数退避重试
- **队列恢复**：持久化会话里的插队和追问在确认入队前保存。停止、失败或重启后，未消费的消息显示在输入框上方，可编辑、丢弃或手动发送，发送时保留原附件快照。未发送的内容不进入上下文，不随导出或分叉复制；同会话切分支前须先处理。每会话最多 32 条、合计 64 MiB；临时会话不落盘，同一会话不支持多进程同时写入。没有结果回执的工具调用按结果未知处理，不会自动重放。
- **内置工具**：`read`、`write`、`edit`、`bash`，以及 MCP 服务器工具（stdio / Streamable HTTP）
- **[Windows 桌面操作](#windows-桌面操作)**：主会话可在逐次授权后查看和操作指定窗口，支持截图、控件检查、点击、输入、按键和滚动。
- **MCP 按需暴露**：在「设置 → MCP 服务器」为服务器选择默认方式，或展开工具列表逐个覆盖。按需工具不随初始模型请求发送，搜索命中后才加载；隐藏工具不能通过 Agent 调用。
- **子代理**：并行派生、消息收发、冷恢复，权限不超过父代理
- **错误后的子代理**：主运行因供应商错误或内部异常提前结束时，已在运行的子代理继续完成，结果写入各自会话和父会话；用户主动停止仍取消整棵子代理树。
- **LLM 协议**：`anthropic-messages`、`openai-completions`、`openai-responses`、`google-generative-ai`
- **会话**：树状分支（`/tree`、`/fork`）、上下文 Compaction 与 Branch Summary、Plan / Goal 模式、权限模式（full / confirm / readOnly）
- **粘贴文件与文件夹**：从系统文件管理器复制后，在聊天输入框粘贴，可一次插入多个 `@"路径"` 引用。粘贴不读取文件内容，也不遍历目录；发送时只按现有规则附上工作区内可访问的文件，目录和工作区外文件仅以路径引用。普通文本和截图仍可直接粘贴。
- **会话正文搜索**：侧栏可按项目、最后更新时间和归档状态筛选，也可选择搜索旧分支。旧分支结果需确认才切换原会话，不改文件、不发送消息；「编辑后重跑」则创建独立会话并填入草稿。搜索不含附件、推理、工具输出或未落盘内容，最多读取 100 个会话正文、单会话低于 8 MiB、总读取预算 32 MiB，最多返回 30 条。
- **项目资源默认加载**：项目设置、AGENTS.md、Skills 和提示模板默认生效；桌面端不再提供项目信任开关。项目级特权字段仍由全局配置控制，项目 MCP 仍需单独批准。
- **结构化问答**：桌面 Agent 可以暂停并请用户选择一项、勾选多项、输入文字或取消提问。仅当 Agent 明确启用多选时，卡片才显示「可多选」和复选框；回答和取消记录可在会话的工具卡中回看。问答不等于计划或工具审批，CLI / RPC 和子代理不等待此类答复。
- **作业重启恢复**：后台 Shell 作业启动时会在本机记录会话级日志；应用异常退出（崩溃、被强杀或后台超时）后重新打开，未收到结束回执的作业会显示「结果未知」，可查看保留的日志尾部。不会接管进程，也不会自动重放。日志位于临时目录并可能超过 24 小时后被清理；恢复记录保存在本机 agent 目录，含命令与工作目录，随会话删除并最多保留 7 天；Agent 会话本身仍不跨重启续跑。
- **Shell 后台作业**：Agent 可用 `bash(run_in_background: true)` 启动长时间命令。右侧标题栏的后台活动概览显示当前作业；“任务”页不再列出后台作业或已保存的结束回执，异常退出后无回执的作业仍可在该页查看恢复日志。停止单个作业不会打断当前对话；Agent 只能查询或停止自己的会话作业，仍受工具审批约束。结束记录在内存中保留最多 1 小时（全应用最多 100 条），退出后不可重新接管。Agent 主动查询的输出会随工具结果进入会话记录。
  持久化会话额外保留最近 32 条已确认的本机结束回执，仅记录作业和运行 ID、状态、退出码、结束时间及耗时。不保存命令、目录或输出；没有回执不代表成功，也不能用回执重新接管作业。
- **脱敏运行报告**：在「上下文」面板预览并复制最近结束的运行报告。报告由后端生成，含版本、随机运行 ID、协议、错误类别和最多 80 条阶段耗时，不含正文、工具参数、文件路径或错误原文，不上传；退出应用后清除。
- **验证证据**：Agent 可用 `record_verification` 在任务收据里记录复现输入、修前结果、修后结果和状态（通过／未通过／未验证）。这是 Agent 自述的记录，不会自动重跑命令，也不等于独立验收；不要把凭据、令牌或密码写进验证记录。
- **任务收据**：在 Timeline 任务详情或已完成的 Team 卡片展开收据，查看当前分支最近一次关联更新之前、同一轮内记录的 `write` / `edit` 差异和 Shell 输出。Team 按实际完成任务的代理取证，不按当前负责人推断。对常见直接测试命令按已记录的退出码标记通过或失败；没有最终结果的后台作业、取消、超时及无关联历史都不算通过。不会重跑命令，也不代表仓库全部变更。
  Timeline 和 Team 的收据可手动关联工作区文件或不含凭据与查询参数的 HTTPS 链接。关联随当前会话分支保存；移除关联不会删除文件，文件在工作台预览，外部链接只在手动点击时打开。文件关联不是文件快照，也不会自动归属给 Agent。
  具备连续本机快照的内置编辑会另显示历史净差异。打开收据时，同一文件相对最后一次快照的可验证文本变化单独标记，来源未知，不算作 Agent 改动，也不纳入撤销。旧记录、超限或缺失快照仍按原始编辑逐条查看。
- **工作台**：工具卡片（内联 Diff、实时命令输出）、文件树与预览、Git 变更、多 Tab `xterm.js` 终端、Token 统计
- **代码导航**：在「文件」中打开 Rust、Go 或 Python 文件，把光标放在符号内即可跳转定义或查找引用。语义查询能从 `PATH` 启动对应的 `rust-analyzer`、`gopls` 或 `pyright-langserver`；不会下载服务器。仅手动查询时启动，同一工作区和语言最多复用一个空闲进程；文件变化、切换服务或空闲约 45 秒后不再复用。客户端请求 Cargo、Go 离线分析；外部服务器仍可读取项目配置并以当前用户权限运行，不是沙箱或只读保证。缺少服务时可「搜索同名文本」，不会启动外部进程，也不等同于语义引用。只显示可在当前工作区预览的位置。
- **Agent 代码导航**：`code_navigate` 复用上述语言服务器，按工作区相对路径、从 1 开始的行号与 UTF-16 列号查询 `definition` 或 `references`。只返回语义结果，不把同名文本当成引用。确认模式须审批；计划、只读模式不运行该工具。
- **按轮审查**：查看本轮 `write` / `edit` 差异和记录到的 Shell 退出码；支持在 Git 面板取消单文件暂存，不删除工作区改动。
- **Git 差异审查**：在「变更」中选择差异块，可把已暂存／未暂存范围和审查时的行号引用到当前对话草稿，不自动发送、不改变暂存区。提交前仍核对分支、父提交和暂存树；快照过期时说明哪一项已变，并要求重新审查。
- **只读 GitHub PR 检查**：从右侧「变更 → PR 检查」按当前分支或 PR 编号查询，需安装 GitHub CLI 并登录 `github.com`（`gh auth login`）。目标仓库优先取 GitHub `upstream`，否则取 `origin`；按分支查找时还核对跟踪分支和来源仓库。面板显示 PR 头提交的远端检查、文件统计和完整 Diff 的 GitHub 入口；与本地 HEAD 不同时会提示，不把未报告当作通过。只在手动查询时联网，不推送、不更新 PR、不重跑 CI。
- **文件撤销预览**：仅恢复有完整记录的本地内置编辑；不改对话、Git 暂存区或 Shell／MCP 副作用。用于恢复和核对净差异的前后文本快照（每份不超过 256 KiB）仅保存在本机 `file-rewind/` 下，每会话最多记录 256 次、每轮最多撤销 32 次文件操作；删除对应会话时清理，不随会话导出或 fork。
- **会话级 Git worktree**：打开本地仓库根目录后，从侧栏工作区「更多」菜单的「新建独立会话」或会话分支树「派生到独立工作区」选择分支、标签或提交，默认 `HEAD`。会话归原项目；Agent、终端、文件树和 Git 面板使用独立目录与暂存区。详见[使用边界](#独立工作区)。
- **CLI**：`pragent-cli`，可在无界面环境中运行
- **远端工作区**：从「应用 → WSL 工作区预览」或「应用 → SSH 工作区」连接已安装同版本 PRAgent CLI 的 Linux 运行端。文件、Git、手动终端和只读 Agent 使用同一远端目录，不切换本地会话。SSH 需要系统 OpenSSH 和默认身份文件或 `ssh-agent`，手动填入经可信渠道核对的 `ssh-ed25519` 主机公钥；不会放宽主机验证或套用 SSH 用户配置。Agent 使用远端模型，可读工作区但不执行命令或修改文件；断开后对话不保留、不自动重发。

## 构建

需要 Node.js ≥ 22.6（根项目测试使用 `--experimental-strip-types`，CI 使用 Node.js 24）、pnpm 10、Rust stable，以及 [Tauri v2 的系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
pnpm install
```

```bash
pnpm tauri dev
```

```bash
pnpm tauri build
```

运行浏览器行为测试：`pnpm exec playwright install chromium` 后执行 `pnpm test:e2e`。已安装 Chromium 时也可直接通过 `PW_CHROMIUM_PATH` 指定可执行文件。

只构建 CLI：

```bash
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
```

使用 `pragent-cli doctor --json` 输出不含绝对路径、服务商标识、凭据和原始错误的环境检查摘要，可用于排障。

### 独立工作区

PRAgent 在应用数据目录的 `worktrees/` 创建 Git linked worktree 和独立的 `pragent/*` 分支，支持在 Git 面板提交到该分支。不会复制暂存、未提交、未跟踪或被忽略的文件；创建时不运行 checkout hooks 和外部过滤器、不取远程对象、不初始化子模块，因此需要 LFS 或子模块的项目可能还要手动初始化。项目设置仍从原项目加载，项目指令、Skills 和文件则来自实际工作目录。

普通「新会话」仍在原项目目录；普通会话分叉只复制对话，沿用当前工作目录。如要分开改代码，请选「派生到独立工作区」。Worktree 不是进程沙箱，仍与原仓库共享提交对象和本地分支引用。删除或归档会话不会删 worktree、分支或文件；不再需要时可自行用 Git 检查并清理。目录丢失或被替换后可查看历史，但不会回退到原项目执行。

### 模型服务商配置

在「设置 → 模型 → 添加自定义提供商」中填写 Provider ID 和 API 地址，选择 API 协议，并按服务商要求填写 API 密钥。显示名称可选。

点击「获取可用模型」，在列表中勾选要导入的模型，再保存服务商配置。也可手动添加模型 ID，并在模型目录中编辑或移除模型。

### 按模型设置压缩保留量

在 `models.json` 的模型条目中设置 `compactionKeepRecentTokens`（正整数），可以覆盖该模型的压缩保留量。删除该字段后恢复继承：可信工作区的 `compaction.keepRecentTokens` 优先于全局设置，未配置时默认 `20,000`。该值用于自动压缩、桌面和 RPC 手动压缩及溢出恢复，不改变触发阈值。当对话模型的上下文窗口已知时，保留目标不超过窗口的一半，以便给系统提示、工具和回复留出空间。切分优先保持工具调用与结果配对；普通历史不足目标时跳过压缩，遇到实际溢出时则尝试缩小保留量，仍保留最近的完整消息组。

### Windows 桌面操作

在 Windows 桌面版主会话中，可以直接提出「找到测试程序的设置窗口，检查保存按钮，点击后再截图确认结果」。PRAgent 通过原生 Rust 工具操作窗口，无需安装 Freefall、Python 或 MCP 服务。截图理解需要当前模型支持图片。

1. `computer_windows` 列出可见窗口的标题、进程名和临时窗口标识，排除最小化窗口和 Windows Terminal。目标关闭或标识失效时需重新选择。
2. `computer_inspect` 读取 UI Automation 控件信息，`computer_observe` 获取指定窗口的截图。执行 `computer_click` 或 `computer_scroll` 前需先截图，坐标为截图内像素。窗口移动或缩放后需重新截图。
3. `computer_type` 一次输入最多 2,000 个字符，不含控制字符。回车、Tab、Esc、退格、删除和方向键需通过 `computer_key` 单独发送，不支持组合键。滚动每次 1 到 20 格，正数向上，负数向下。

工具只向目标窗口发送后台操作，不注入全局键鼠事件。支持识别 Wry 承载的 WebView2 子窗口和 UWP 的 CoreWindow。应用对后台输入的支持各不相同，操作后应重新检查界面确认结果。

每次调用都需要单独批准，包括列出窗口和截图，完全权限模式也一样。Plan 模式、只读模式、子代理、CLI 和 RPC 不提供这些工具。停止运行会取消待审批和后续操作，已发出的输入无法撤销。

**隐私提醒**　窗口标题、控件文字和截图可能包含敏感内容。批准后，工具结果可随会话保存并发送给当前模型供应商。请先检查目标窗口及内容，避免在含有密钥、密码或私人资料的窗口使用。

**开发验证**　以下用例需要交互式 Windows 桌面，常规 `cargo test` 默认跳过。WebView2 和 Electron 使用临时配置目录与本地测试页，按页面实际内容验证按钮、中文输入、退格和滚动。UWP 用例要求 Windows 计算器处于标准模式且运行前没有打开的计算器窗口，运行时会新开实例，检查算术结果后关闭。实测 Windows 计算器 11.2607.0.0 能接收数字输入，但忽略后台退格键。此时可重新检查控件树并点击界面上的退格按钮。标准键盘没有可滚动区域。

```bash
# Git Bash。将路径换成用于测试的 Electron 可执行文件。
export PRAGENT_TEST_ELECTRON='C:\path\to\electron.exe'
cargo test --manifest-path src-tauri/Cargo.toml --lib tools::computer::native:: -- --ignored --nocapture --test-threads=1
```

也可以把上面的测试过滤条件替换为 `native::fixture_tests`、`native::web_tests::webview2`、`native::web_tests::electron` 或 `native::uwp_tests` 单独运行。只有 Electron 用例需要设置该环境变量。

Windows 后端改编自 [Freefall 的 Rust 客户端](https://github.com/walidboulanouar/freefall/tree/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a/clients/windows)，采用 MIT 许可。

### 插件系统

在「设置 → 插件」选择本地插件包目录，查看清单后安装，再按需启用。启用的插件可以在工作台提供操作面板，也可以贡献斜杠命令和提示模板。

运行可编程命令需要本机的 Node.js 20 或更高版本。插件代码使用当前操作系统用户的权限，请只启用可信来源的包。第三方开发者可以在独立项目编写、打包和测试插件，见[插件 SDK 文档](docs/11-PLUGIN-SDK.md)。

### MCP 工具暴露

桌面、CLI 和 RPC 共用全局 `mcp.json`。旧配置未指定策略时保持 `direct`（始终提供）；桌面新建服务器默认 `deferred`（按需加载）。在某个 `mcpServers` 条目中可设置 `"defaultToolExposure": "deferred"` 和 `"toolExposure": { "tool_name": "hidden" }`，其中 `tool_name` 是服务器报告的原始工具名。

模型可用 `mcp_search` 按名称、说明或服务器 ID 查找延迟工具，每次最多加载 5 个，单次运行最多同时保留 12 个。命中的完整参数定义从下一次模型请求生效，运行结束后重置。`hidden` 工具不出现在模型目录、搜索结果或调用入口；已发送的请求与历史不受设置变更影响。Plan / 只读模式禁用 MCP `tools/call`（包括声明只读的工具），不影响单独开启的只读资源；确认模式仍要求审批。暴露控制的是模型可见性和调用，不会阻止已启用服务器连接；如需停止连接，请禁用服务器。

### MCP OAuth 登录

编辑 HTTP MCP 服务器，勾选「使用 OAuth 登录」，保存后点击「在浏览器中授权」。CLI 可用 `pragent-cli mcp login <服务器 ID>`、`pragent-cli mcp status <服务器 ID>`、`pragent-cli mcp logout <服务器 ID>`。手工配置时，在对应的 `mcpServers` 条目添加 `"oauth": {}`；其中可选 `clientId`（预注册公共客户端）和 `scopes`（空格分隔）。不填 `clientId` 则尝试动态注册。不能同时配置 `Authorization` 请求头；旧的静态请求头配置不变。

PRAgent 发现 MCP 资源和授权服务器元数据，通过系统浏览器、PKCE S256 与 `127.0.0.1` 随机端口回调授权。预注册客户端需允许该回调方式。目前不支持自定义固定回调或自动发布客户端元数据文档。令牌独立保存在全局 `mcp-oauth/`，不写入 `mcp.json` 或会话；Windows 使用当前用户 DPAPI，Unix 使用仅用户可读写的文件。桌面、CLI 和 RPC 可复用授权并处理到期刷新，但 RPC 不发起登录；服务端拒绝后需手动重新授权，失败的 OAuth 工具调用不会自动重放。「清除本机授权」不会撤销服务端令牌或已发请求。

**预注册机密客户端。** 全局 HTTP MCP 支持 `client_secret_basic`（令牌端点使用 Basic 头）和 `client_secret_post`（令牌端点使用表单）。先在服务器设置中选认证方式，填写预注册 `clientId`、`issuer` 和完整 `tokenEndpoint`；手工配置对应的字段为 `oauth.tokenEndpointAuthMethod`、`oauth.clientId`、`oauth.issuer`、`oauth.tokenEndpoint`。请从可信来源核对地址。发现结果必须与固定的发行方和令牌端点匹配；`client_secret_post` 须由服务端元数据显式声明。远程端点必须使用 HTTPS，数字回环 HTTP 仅用于本地服务。

保存设置后，点击「设置客户端密钥」，再发起浏览器授权。密钥使用单独的本机凭证文件，沿用上述存储保护，不显示已有值，不进入 `mcp.json`、浏览器授权 URL 或 MCP 资源服务器请求。只在令牌交换和刷新时发送给固定的令牌端点，且不跟随重定向。更换或移除密钥会清除本机登录令牌；「清除本机授权」只清除令牌，保留客户端密钥。更改资源地址、客户端 ID、认证方式或固定端点时须重新保存密钥。

CLI 使用 `pragent-cli mcp set-client-secret <服务器 ID>`，从重定向的标准输入接收 UTF-8 密钥（可带一个末尾换行；不要把密钥写进命令参数或历史）。`pragent-cli mcp clear-client-secret <服务器 ID>` 移除密钥，`pragent-cli mcp status <服务器 ID>` 只返回是否已配置，不返回密钥。项目 MCP 仍不接受认证凭证。

### MCP 只读资源

在「设置 → MCP 服务器 → 编辑」为可信服务器勾选「允许读取只读资源」，或在对应 `mcpServers` 条目中设置 `"allowResources": true`。默认关闭，要求服务器声明 `resources` 能力（无须提供工具），并沿用其 stdio／Streamable HTTP 连接及认证。展开「只读资源」即可分页浏览资源或 URI 模板；使用模板时请先替换占位符，再手动读取。桌面预览不会把内容发送给 Agent。

```bash
pragent-cli mcp resources <服务器ID> [--cursor <游标>]
pragent-cli mcp templates <服务器ID> [--cursor <游标>]
pragent-cli mcp read <服务器ID> <资源URI>
```

CLI 输出 JSON，使用返回的 `nextCursor` 请求下一页。PRAgent 只把 URI 原样交给所选服务器，不在本机打开 URI。资源只显示纯文本；省略二进制和 MCP Apps，并限制响应大小（2 MiB）、每页条数（50）和预览文本（40 KiB）。Agent 可通过 `list_mcp_resources`、`list_mcp_resource_templates` 和 `read_mcp_resource` 使用已开启的资源；确认模式下，实际向服务器发送的列表与读取请求需要审批。Agent 取得的文本和元数据属于不可信来源，可能发送给模型并随工具结果写入会话；关闭访问不会撤回已发请求或删除历史。

### MCP App 静态预览（实验）

为可信的全局 MCP 服务器勾选「允许 MCP App 静态预览」，或设置 `"allowAppPreviews": true`。此选项默认关闭，与只读资源授权独立。服务器须已连接并声明 `resources` 能力；在设置中展开「MCP App 静态预览」，点击工具旁的「预览」才会读取它通过 `_meta.ui.resourceUri` 声明的 `ui://` 资源。客户端只接受 URI 匹配的单个 `text/html;profile=mcp-app` 内容，HTML 上限 256 KiB。仅 App 可见的工具不能由 Agent 搜索或调用，也不会出现在该预览列表。

预览只显示重新构建的部分文字、列表和表格，不插入原始 HTML，不加载脚本、样式或外部资源，不打开链接，不调用工具。内容不发送给模型或写入会话；从该界面关闭预览或撤销授权后不保留预览。项目 MCP、CLI、RPC 和普通资源接口不提供此入口。**这不是完整的 MCP Apps 宿主**：不协商交互扩展，不支持依赖脚本生成的界面、会话内结果面板、消息桥或交互。

### 可信项目 MCP 配置

可以在工作区根目录提交 `.pi/mcp.json`。先信任该工作区，再在「设置 → MCP 服务器 → 项目 MCP 配置」核对端点并批准当前版本。查看和批准不建立连接。新启动的交互式运行才使用此配置；普通非交互批处理和后台子代理不加载。独立 worktree 必须单独信任和批准。

```json
{
  "mcpServers": {
    "notes": { "url": "https://notes.example.com/mcp", "allowResources": true }
  }
}
```

每个条目只接受 `url` 和可选的 `allowResources`（默认关闭）。支持无凭证的公网 HTTPS，也支持显式数字回环地址上的 HTTP（如 `http://127.0.0.1:8787/mcp`）；不走代理或重定向。项目文件不支持启动命令、环境变量、自定义头、OAuth、URL 凭证、查询参数或链接文件。最多 8 个服务器，文件最大 32 KiB。项目 ID 自动加 `project-` 前缀；如与全局 ID 冲突，保留全局配置。需要凭证的端点仍在全局设置中管理。

项目工具默认按需加载；每次工具调用和发给项目端点的具体资源请求，即使在完全权限模式下也必须单独批准，失败后不会自动重发。Plan／只读模式仍禁止 `tools/call`。文件内容与批准版本不一致、撤销 MCP 授权时，客户端拒绝新的项目请求；已发请求无法撤回。此授权不是操作系统沙箱，不能限制拥有当前用户权限的外部进程。桌面全局管理、OAuth 和 `mcp resources` 等直接访问命令仍只处理全局服务器。

```bash
pragent-cli mcp project status --cwd <工作区>
pragent-cli mcp project approve <status返回的revision> --cwd <工作区>
pragent-cli mcp project revoke --cwd <工作区>
```

## 测试

提交前请运行与 CI 对齐的本地验证门禁（Node.js ≥ 22.6，CI 使用 Node.js 24）：

```bash
pnpm lint
pnpm test
pnpm test:coverage
pnpm build
pnpm test:bundle
```

```bash
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

浏览器 E2E（含可访问性扫描）与视觉冒烟需要先安装 Chromium：

```bash
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:visual
```

只读 CLI JSONL RPC 冒烟：

```bash
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

首个浏览器用例在冷启动 Vite 时可能较慢；Playwright 已设置 120 秒全局超时。MCP 端到端测试需要本机有 Python 3。

## 配置

- 全局配置：`~/.pragent/`（可用 `PRAGENT_AGENT_DIR` 覆盖），包括 `settings.json`、`models.json`、`auth.json` 和 `mcp.json`。
- 项目配置：优先用 `<cwd>/.pi/`；只有该目录不存在时才回退到已有的 `<cwd>/.pragent/`。
- 会话库：默认 `~/.pragent/sessions/`。首次默认启动会尝试从 `~/.pi/agent/` 复制缺失的配置、Skills 和模板，不会迁移会话库，也不会与 Pi 持续同步。
- 导入 Pi 会话时，先运行 `pragent-cli session preflight <session.jsonl>`，只读查看源格式版本、活动分支、其他分支数量及无法恢复的记录，不输出正文或读取旁路数据。支持 v3（最多 32 MiB、50,000 条记录）；旧版本请先用 Pi 迁移副本，未来版本暂不支持。
- 确认预检的 `canImport` 后，用 `pragent-cli session import <session.jsonl> --cwd <本地工作区> --session-dir <目标目录>` 创建副本，再以 `--session <sessionPath>` 打开副本。只复制活动分支中支持的消息、工具结果、压缩等记录；不恢复 Pi 的系统／工具配置、扩展上下文、虚拟模型状态、独立用量或部分供应商元数据。`unavailable` 按类别统计省略内容（`recordMetadata` 可与可恢复记录重叠）；活动分支含上下文编辑、无法读取的普通消息或无效压缩边界时拒绝导入。不要用 `--session` 续写 Pi 原文件。
- RPC 的 `get_state` 返回 `recoveredInputs`。空闲时可用 `{"type":"send_recovered","itemId":"<id>"}` 发送一条，或用 `{"type":"remove_recovered","itemId":"<id>","mode":"steer"}` 丢弃（追问用 `followUp`）。
- CLI 的 JSON／RPC 输出使用[版本化 JSONL 协议](docs/09-CLI-JSONL-PROTOCOL.md)。CI 可以运行 `node scripts/cli-rpc-smoke.mjs` 验证只读查询，无需 API key。
- 项目资源默认加载，不改变原有审批策略，也不是 OS 沙箱。`SYSTEM.md`、`APPEND_SYSTEM.md`、Shell、工具权限和带凭证的 MCP 连接仍由全局配置管理；不会自动加载项目级可执行配置。项目 MCP 另需本机批准。
- 不内置 Provider，模型在 `models.json` 中配置。

## 文档

设计文档在 [`docs/`](docs/)，从 [`00-OVERVIEW-AND-ROADMAP.md`](docs/00-OVERVIEW-AND-ROADMAP.md) 开始读。

## 许可证

[MIT](LICENSE)
