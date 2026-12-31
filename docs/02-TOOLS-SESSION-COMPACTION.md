# 02 — 内置工具、JSONL 会话树、Compaction 与资源加载规范

> [!NOTE]
> 本文以当前代码实现为准。除早期的 `read`、`write`、`edit`、`bash` 4 项工具外，当前 `ALL_BUILTIN_TOOL_NAMES` 已包含 11 项内置工具（另有 6 项按需启用的 `OPTIONAL_CODE_TOOLS` 与 11 项桌面工具 `COMPUTER_TOOL_NAMES`，以及动态工具 `context_search`）。`grep`、`find`、`ls`、`web_search`、`web_fetch`、`record_verification`、`todo_write` 的 Schema 定义分别位于 `src-tauri/src/tools/{grep,find,ls,web,verification}.rs` 与 `src-tauri/src/agent/todo.rs`。

## 1. 核心工具规范

> **路径解析公共函数（`src-tauri/src/tools/mod.rs`）**：
> - `resolve_tool_path(cwd: &Path, raw_path: &str) -> PathBuf`（L1128）：
>   1. 去除空白及可能误带的前导 `@`（兼容部分模型输出 `@src/main.rs`）。
>   2. 在 Windows 下将 MSYS `/c/...` 与 WSL `/mnt/c/...` 驱动器路径规范化为盘符路径。
>   3. 若以 `~/` 或 `~\` 开头，展开为 `dirs::home_dir()`。
>   4. 若为相对路径，拼接到当前会话的 `cwd`；否则直接规范化。
> - `resolve_workspace_read_path(ctx: &ToolContext, raw_path: &str) -> AppResult<PathBuf>`（L1173）：当未启用 `allow_outside_workspace`（即非完全权限）或开启 `strict_workspace_reads`（如远端只读 `workspace-rpc`）时，限制读取只能落在工作区范围内；完全权限本地会话默认允许访问 `cwd` 之外的绝对路径。

### 1.1 通用输出截断器 (`tools/mod.rs`)
Pi 的核心约束：**所有工具返回给模型的文本上限为 `2000 行` 或 `50 KB`（51,200 字节），先到者触发截断**（按 UTF-8 字符边界安全截断，严禁切碎多字节中文）。

---

### 1.2 `read` 工具 (`tools/read.rs`)
- 必填 `file_path`；`offset` 为从 1 开始的行号，`limit` 为 1–2000 的整数，默认 2000。超过上限会报错，不会静默缩小窗口。
- 只读取普通 UTF-8 文本文件。前 8192 字节含 NUL 或任意位置 UTF-8 无效时拒绝读取。文件达到 10 MiB 时分块解码。显示时跳过开头的 UTF-8 BOM，CRLF 不显示额外的回车。
- 以 `1: 内容` 的格式展示行号；行号不是 `edit` 匹配文本的一部分。空文件为 0 行，末尾换行不另计空行。每行最多展示 2000 个 UTF-16 代码单元，不拆分字符；选中行正文预算为 50 KiB。需要续读时使用页尾给出的 `offset`。

---

### 1.3 `write` 工具 (`tools/write.rs`)
- **JSON Schema**：
  ```json
  {
    "type": "object",
    "properties": {
      "file_path": { "type": "string", "description": "Path to the file to write" },
      "content": { "type": "string", "description": "Content to write to the file" }
    },
    "required": ["file_path", "content"]
  }
  ```
- 创建或整文件覆盖，自动创建父目录。`content` 可以为空，按传入的 UTF-8 文本原样写入，不继承旧文件的 BOM、换行或尾换行。需要局部保留时用 `edit`。
- `write` 和 `edit` 均拒绝修改含 NUL 或无效 UTF-8 的文件，也不允许写入含 NUL 的文本。两者经 `fs_backend::commit_text` 提交：新建时不覆盖并发出现的目标；更新时在临时文件刷盘后、原子替换前复核本次调用读到的内容摘要。这不是跨进程原子比较交换，也不验证上一次独立 `read` 后的变更。
- 写入成功时 `details.operation` 为 `create` 或 `update`，`details.bytes` 是目标内容的 UTF-8 字节数。内容与原文件逐字节相同时跳过替换，返回 `fileUnchanged: true`，不改变之前的回滚记录。

---

### 1.4 `edit` 工具 (`tools/edit.rs`)

按字面文本替换 UTF-8 文件内容。参数严格为 `file_path`、`old_string`、`new_string` 和可选 `replace_all`：

```json
{"file_path":"src/App.tsx","old_string":"  return (","new_string":"  return null;"}
```

- `replace_all` 默认 `false`；此时 `old_string` 必须恰好匹配一次，否则拒绝且不写入。为 `true` 时替换所有字面匹配。空 `old_string` 和仅换行形式不同或完全相同的替换均拒绝（并返回可恢复 `recoverableMiss` 提示）。
- 支持原子多块编辑 `edits: [{ old_string, new_string, replace_all? }]`（与顶层 `old_string`/`new_string` 互斥）；任一块失败都不会写入磁盘。仍拒绝 `path`、`oldText` / `newText`、`startLine` 等未知字段。
- 只修改不超过 10 MiB 的 UTF-8 文本。优先按字面匹配（LF 与 CRLF 等价，单独的回车仍须逐字匹配）；字面 0 命中且 `!replace_all` 时，会尝试行首/行尾空白及行内连续水平空白归一化匹配，**仅当全文件恰好唯一命中 1 处**时才应用并尽量保留原文件缩进。仍未命中时返回最近似行号、原文片段及 Tab/空格差异提示。保留文件 BOM 和未匹配片段的原始字节。
- 启用会话文件回退时，符合快照条件的 `edit` / `write` 结果附带 `fileRewindId`；单文件快照上限为 256 KiB，不能把写入成功等同于一定可以回退。

---

### 1.5 `bash` 工具 (`tools/bash.rs`)
- **JSON Schema**：
  支持 10 个参数：`description`、`command`（启动命令时必填）、`timeout`（整数秒 `1..=86400`，默认 `300`）、`cwd`、`max_line_chars`（`100..=20000`，默认 `2000`）、`run_in_background`、`notify_on_complete`、`job_id`（查询/终止后台任务时必填）、`kill`、`wait_secs`（`0..=3600`），通过 `anyOf: [{ "required": ["command"] }, { "required": ["job_id"] }]` 约束启动与控制两种调用形态。
- **跨平台 Shell 执行策略（Windows 优先）**：
  - **Windows**：
    - 优先检测 `settings.json` 中的 `shellPath`；否则依次探测 `Git Bash`（常见路径或 `where bash`）-> `pwsh.exe` -> `powershell.exe`。
    - 若走 PowerShell，使用 `-NoProfile -NonInteractive -Command`，将控制台与管道输出设置为 UTF-8。对可识别的单条直接测试命令，显式返回 `$LASTEXITCODE`，防止合并输出的脚本块把失败报告为成功；没有原生退出码时返回非零。此修复不依赖纠错开关，复合命令仍沿用原 Shell 语义。
    - **重要**：如果用户/模型习惯发 POSIX bash 语法（如 `ls -la`, `grep`, `cat`, `&&`），在 Windows 上优先使用 **Git Bash (`bash.exe`)**（如果系统已装 Git for Windows）能极大提升兼容性；若无 Git Bash 再回退 PowerShell，并在 System Prompt 中如实告知模型当前实际 Shell 类型！
  - **macOS / Linux**：`/bin/bash -c <command>`（若无 bash 则 `/bin/sh -c`）。
- **流式输出与进程树清理**：
  - 合并读取 `stdout` 与 `stderr` 异步流，每收到数据块实时通过 Tauri Channel 发送 `ToolOutputDelta` 给前端 `BashToolCard`。
  - **超时与 Abort 强杀进程树**：
    - Windows 下仅 `child.kill()` 只能杀父 Shell，**不会杀死其拉起的 `node`/`cargo`/`python` 子进程**。必须使用 **Windows Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）或调用 `taskkill /F /T /PID <pid>` 彻底清理整棵进程树。
    - Unix 下使用 `setsid` / `process_group(0)` 并发送 `SIGKILL` 给 `-pgid`。
- **Head+Tail 截断与临时文件落盘**：
  - 全量输出保留在内存缓冲（上限 10 MB 防 OOM），超长单行按 `max_line_chars`（默认 2000）做中间折叠。
  - 返回给模型时做 **Head+Tail 截断**（保留头部与尾部共约 **2000 行** / **50 KB**），中间插入 `\n\n... [truncated {omitted_lines} middle lines] ...\n\n`；若发生截断，将完整输出写入 `std::env::temp_dir().join("pragent-bash-logs").join(format!("pi-bash-{}.log", uuid))`，并在输出尾部提示：
    `\n\n[Output truncated: showing {kept_lines} head+tail lines ({kept_bytes} bytes); full output ({total_bytes} bytes) saved to: {temp_str}]`

---

### 1.6 `code_navigate` 语义查询与写后诊断

```json
{"path":"src/app.ts","line":3,"column":27,"mode":"definition"}
```

只接受工作区相对路径，源码必须是可预览的 UTF-8 文本（最多 512 KiB）。行、列从 1 开始，列以 UTF-16 码元计数。Rust 和 TypeScript/TSX 支持以下六种模式，Go 和 Python 只支持前两种。工作台的 `text` 是独立的文本搜索，不是 Agent 语义模式。

| `mode` | 查询位置 | 成功结果 |
| --- | --- | --- |
| `definition`、`references` | 标识符内 | `status: found`，`mode`、`locations`、`omitted`、`limited` |
| `typeDefinition` | 标识符内 | 同上，定位到类型的定义 |
| `hover` | 标识符内 | `status: hover`，`text` 最多 2048 字节 |
| `symbols` | `line: 1, column: 1` | `status: symbols`，`items` 含 `name, line, column` |
| `diagnostics` | `line: 1, column: 1` | `status: diagnostics`，`items` 含 `line, column, severity, message`；级别为 `error`、`warning` 或 `info` |

位置和符号最多返回 60 条，诊断最多 20 条、每条消息最多 400 字节。`limited` 表示结果有截断或不完整；`omitted` 表示有无法展示的位置，例如工作区外文件。查询前后检查信任和源码内容；服务不可用、超时、文件变动不会被当作空结果，必要时重新读取。服务配置见[工作台指南](12-WORKBENCH.md#文件引用与代码导航)。

全局设置 `diagnosticsAfterEdit: true` 可启用写后检查，项目设置无法开启。默认关闭；只在完全权限、非计划、非只读且工具列表包含 `code_navigate` 时执行。`edit` 或 `write` 真正落盘并释放文件锁后，最多等待 8 秒，向工具文本附加至多三条诊断，结构化结果放在 `details.diagnostics`。服务不可用不更改写入成功状态。单文件诊断不能替代构建和测试。

**本地验收**：准备可工作的 `rust-analyzer`、Node 和 TypeScript，构建 CLI 后，在仓库根目录执行：

```bash
cargo build --offline --manifest-path src-tauri/Cargo.toml --bin pragent-cli
pnpm bench:pce:semantic --tsserver "$(node -p 'require.resolve("typescript/lib/tsserver.js")')"
pnpm bench:pce:semantic --group rust --json
```

脚本在临时目录创建独立项目，使用本地回环模拟模型并调用真实语言服务，不安装依赖。`--tsserver` 也可用 `PRAGENT_TSSERVER` 指定；评测脚本使用的工具必须在**临时项目**之外。`--case`、`--group` 可筛选任务。此评测不代表真实模型的成功率、费用或延迟。

### 1.7 `code_structure` 只读结构查询

在「软件设置 → 智能体」打开**代码结构工具**（全局 `codeStructure: true`，默认关闭）。只在本地受信项目、完全权限、非计划、非桌面控制的轮次可用。显式指定 `defaultTools` 或 CLI `--tools` 时，还必须包含 `code_structure`。项目设置不能开启它。

需要预先安装工作区外的原生 `ast-grep` 程序（实测 0.41.1），放入 `PATH` 或将 `PRAGENT_AST_GREP` 设为它的绝对路径。PRAgent 只通过标准输入传入当前文件，用空配置运行 Tree-sitter 查询，不读取项目 `sgconfig.yml`，不安装依赖、不传改写参数。缺少程序时返回工具错误，不会用文本匹配冒充语法结果。

| 模式 | 调用示例 | 结果 |
| --- | --- | --- |
| 声明大纲 | `{"mode":"outline","path":"src/lib.rs"}` | 按源码顺序返回 `items`，含节点种类 `kind`、名称 `name`、名称位置 `line,column` 和声明范围 `startLine,endLine` |
| 按符号读取 | `{"mode":"symbol","path":"src/app.ts","symbol":"parse","line":12}` | 返回声明位置、范围和带行号的 `text`。名称精确匹配；重名时用名称所在行消歧，同一行仍重名则请用 `read` |
| 结构搜索 | `{"mode":"search","path":"src/app.ts","pattern":"add($$$)"}` | 返回匹配位置和 `text`（每项最多 512 字节）。调用模式不会匹配注释中的同名文本。空结果和无效模式不同 |
| 仓库地图 | `{"mode":"repoMap","path":"src","limit":12}` | `files` 按工作区相对路径列出文件及其前 8 条声明；`cacheHits` 是本次复用的文件数。根目录传 `.` |

只解析工作区内不超过 512 KiB 的 UTF-8 `.rs`、`.ts`、`.tsx`、`.mts`、`.cts` 文件。行号和 UTF-16 列号均从 1 开始。`limit` 是 1～60 的整数，前三种模式分别限制声明数、源码行数和匹配数（默认 60），地图限制文件数（默认 24）。每次结果最多 16 KiB，`limited: true` 表示已裁剪或存在未处理文件；需要语义定义或引用时使用 `code_navigate`。

地图按需遍历，遵循 `.gitignore`、`.ignore`，跳过隐藏项、符号链接、嵌套 Git 仓库和 `node_modules`、`target`、`dist`、`build`。一次最多检查 4000 个目录条目、解析 8 MiB 源码，超出时请按子目录查询。只有再打开全局**代码结构声明索引**（`codeStructureIndex: true`，默认关闭）并使用持久会话，地图才会使用 `<Agent 目录>/code-structure/declarations.sqlite3`。复用前检查当前路径、内容摘要和解析器标识，仅缓存声明元数据，最多 2048 条文件记录。缓存不可用时重新解析，临时会话不建库。关闭开关不会清除旧缓存，退出程序后可删除该目录。普通会话历史仍按原有规则保存工具结果。

**离线验收**：按上节构建 CLI 后运行 `pnpm bench:pce:structure --ast-grep <程序绝对路径>`，支持 `--case`、`--group`、`--json`。脚本使用回环模拟模型、真实解析器和临时会话，校验工具结果与磁盘内容，不能据此推断真实模型的成功率或成本。

### 1.8 `code_refactor` 影响查询与多文件重构

在「软件设置 → 智能体」单独启用**代码重构工具**（全局 `codeRefactor: true`，默认关闭）。仅限本地受信项目、完全权限主会话，不支持子代理、计划模式、桌面控制或远端只读工作区。指定 `defaultTools` 或 CLI `--tools` 时必须包含 `code_refactor`。项目设置不能开启此工具，不需要同时开启 `codeStructure`。

| 模式 | 示例 | 行为 |
| --- | --- | --- |
| 引用影响 | `{"mode":"impact","path":"src/app.ts","line":3,"column":9}` | 返回语义引用位置 `locations` 和 `limited, omitted`，不含声明，不等于构建或测试覆盖率 |
| 重命名 | `{"mode":"rename","path":"src/app.ts","line":3,"column":9,"newName":"parseUser"}` | 通过 `rust-analyzer` 或 `tsserver` 生成逐文件预览，按语言服务的范围替换，保留 TypeScript 简写属性的键名 |
| 结构替换 | `{"mode":"rewrite","paths":["src/a.ts","src/b.ts"],"pattern":"add($X)","replacement":"sum($X)"}` | 通过工作区外的 `ast-grep` 读取标准输入并生成替换建议，不让解析器写盘；每个显式路径都必须有有效变更 |
| 应用 | `{"mode":"apply","previewId":"预览返回的 ID"}` | 写入最近一次成功预览中的内容，不接受新路径或正文。ID 只在本次运行连续授权期间有效，只能用一次；冲突后重新预览 |

行和 UTF-16 列从 1 开始。只改工作区内已有的 UTF-8 Rust、TypeScript、TSX 普通文件，每份原文及结果不超过 256 KiB。一次最多 12 个文件、256 处替换，完整预览 JSON 限 16 KiB；不会截断后应用。`pattern`、`replacement` 各限 2048 字节。拒绝未绑定的捕获、重叠匹配、重复文件、链接、嵌套仓库及文件创建、移动和删除。

`rename`、`rewrite` 返回 `status: preview`、`previewId` 和带统一差异 `diff` 的 `files`；检查所有文件后再调用 `apply`。`impact` 和预览不写源码，也不计入修改统计。应用时先检查全部文件，再逐份核对身份、修改时间和内容摘要，逐文件原子替换；遇到失败则逆序恢复仍能确认属于本批写入的文件。**这不是跨文件系统事务**：外部进程同时写入或程序崩溃时仍需检查磁盘。不会用备份强行覆盖已再次变化的文件。

成功应用后，`details.files` 提供每份文件的差异和增删行数。持久会话按文件保留回退记录，沿用每轮最多 32 次文件操作、每会话最多 256 份记录的限制。临时会话可预览和应用，但不保存回退点。重构不自动运行测试，也不保证新名称没有冲突，请检查差异并验证受影响的行为。

**离线验收**：按 1.6、1.7 节准备语言服务、`ast-grep` 与 CLI 后，执行 `pnpm bench:pce:refactor`。脚本使用本地回环模拟模型和临时工作区，不代表真实模型的任务成功率。

### 1.9 验证与纠错（`verificationLoop`）

在「软件设置 → 智能体」单独开启，默认关闭。仅在本地受信项目的完全权限主会话、非计划、非桌面控制模式生效，且必须同时提供 `bash` 和 `record_verification`。项目设置不能开启。关闭或不在适用范围时保留原有自述记录行为。

1. 用 `bash` 在工作区根目录**单独**运行测试，例如 `node --test test.mjs`、`cargo test --offline`、`pnpm test` 或 `pnpm exec playwright test tests/e2e/example.spec.ts`。不拼接其他命令、不使用管道。只识别常见直接测试命令；列出用例、打印帮助、仅编译等不作为通过凭据。
2. `bash` 的 `details.verificationRun` 给出本轮同一命令的次数 `attempt`、结果 `status` 和处理提示 `action`。正常退出码 0 才是 `passed/verified`。非零退出为 `failed`，本轮前两次失败提示 `repair`，建议定位原因、最小修改、原命令复测；此后为 `stop`，提示停止自动重试并说明阻塞。**提示不是执行器**：不另发模型请求、不自动运行命令、不拦截用户指定的重跑。超时、取消、中断和没有终态的任务均不能证明通过。后台任务须在本轮用其真实 `job_id` 查询到结束。
3. `record_verification` 的参数不变。`passed` 要求 `reproduce` 与本轮最近一次直接测试命令一致，并有成功的实际退出码。新 Shell 命令、文件实际修改、`code_debug`、MCP 工具执行或委派任务会使旧凭据失效；预览或无变化写入不会。凭据不跨用户轮、权限中断、会话恢复或分叉。只追踪最多 16 条不同的直接测试命令，每条至多 1024 字节。
4. 关联成功的 `details.verification` 增加 `source: "command"`、`commandCallId`、`exitCode`。收据按调用 ID 和命令复核来源；`summary`、`before`、`after` 仍为模型填写。退出码不能证明覆盖范围、外部进程没有改动或断言有效。无法运行或未识别时应记录 `unverified`，不要在记录里写入密钥或令牌。

另有独立的[编程 MCP 按需提示](05-MCP-SERVERS.md) `codingMcpHints`，只复用已配置工具，不代替工具审批。

**本地验收**：构建 CLI 后运行 `pnpm bench:pce:verification`，支持 `--case`、`--group`、`--cli`、`--json`。30 题包括验证与作用域 21 题、本机 Chromium 4 题、离线文档协议与工具分组 5 题。需要本机已有 Node、Playwright 和 Chromium，Windows 回放使用 Git Bash，不自动下载。模型与 MCP 使用回环夹具，浏览器实际访问本机页面、点击、输入和截图；Context7 不验证在线文档质量。

**真实模型对照**：用已配置的供应商 ID 和模型 ID 执行以下命令。默认逐题配对运行，轮换启用和关闭 `verificationLoop` 的先后顺序。六道起步题包含基于 PRAgent 历史提交的两道缺陷题，另有五道 `round2` 通用任务；历史题需要对应 Git 对象。

```bash
pnpm bench:model-eval --provider PROVIDER_ID --model MODEL_ID --repeat 2 --json
```

每次在新的临时工作区中调用模型。结束后独立运行公开测试和额外验收用例，并检查测试文件及改动范围。输出包含逐题验收结果、模型每条 Bash 命令及退出码、耗时和实际用量。模型以管道、包装 shell 或别的命令执行的测试不会稳定进入直接测试统计。`validatedAfterLastEdit` 只统计通过内置 `edit` 或 `write` 修改后成功完成的直接 Node 测试。用 `--help` 查看题号、推理档位、单轮时限和配置目录参数。

### 1.10 高级编程工具

在「软件设置 → 智能体」按需启用。四个开关**相互独立、默认关闭**，项目配置不能开启。只在本地受信项目的完全权限主会话可用；子代理、计划模式、桌面控制、远端只读工作区都不可用。若指定了 `defaultTools` 或 CLI `--tools`，还需列出相应工具名。工具调用和结果仍遵循普通会话的历史与上下文规则。

| 全局开关 | 工具与参数示例 | 使用边界 |
| --- | --- | --- |
| `codeAdvisor` | `code_advisor`：`{"question":"空数组是否安全？","context":"function last(a) { return a[a.length]; }"}` | 单独向**当前模型**请求第二意见，不切换供应商，不带工具或主会话历史 |
| `codeGraph` | `code_graph`：`{"path":"src/app.ts","line":3,"column":27,"limit":12}` | 查询 Rust、TypeScript、TSX 的定义、引用和声明归属，无需开启 `codeStructure` 或索引 |
| `codeDebug` | `code_debug`：`{"path":"scripts/demo.py","line":7}` | **会实际执行本机脚本，不是沙箱**。仅用在可信且可以直接运行的程序上 |
| `teamCoordination` | `team_coordination`：`{}` 或 `{"task_id":"task-1"}` | 需开启子代理和 Agent Team。只读当前分支，不修改任务或代替认领 |

**独立代码审查**：只向辅助请求提供固定审查指令及显式 `question`、`context`，分别限 1024、12288 个 UTF-8 字节。先脱敏，尤其注意模型可能由远端供应商提供。每次 Agent 运行最多额外请求一次，最多生成 1024 个 Token，超时 45 秒，可能产生费用。发出后即消耗机会，失败不重试。空白、截断、要求调用工具的输出不采纳；有用量时记入 `auxiliary_usage`（`kind: "code_advisor"`）。`review` 是建议，不能作实测凭据。

**代码关系图**：依赖 1.6、1.7 节的语言服务与 `ast-grep`。行和 UTF-16 列从 1 开始，位置须落在标识符内。`nodes`、`edges` 中的 `definition`、`references` 边取自语义服务（`basis: "semantic"`），`contains` 边按包含该位置的最小声明范围推断（`basis: "range"`），不是精确调用图。`limit` 为 1～60，默认 24，分别限制定义和引用；声明归属最多处理 8 份文件、2 MiB 源码，整图结果最多 16 KiB，查询超时 20 秒。`limited` 表示有裁剪或未完成的归属，`omitted` 表示有无法展示的位置。不建图数据库，不以文本搜索代替语义结果。Rust 元数据查询要求 Cargo 离线且锁文件不可改写；依赖缺失或锁文件过期时，外部依赖的语义信息可能不完整。

**本机脚本调试**：启动 PRAgent 前，确保 `PATH` 可找到工作区外的 Python，`PRAGENT_DEBUGPY` 为工作区外已安装的 `debugpy` 包目录绝对路径（包含 `__init__.py` 和 `adapter/__main__.py`）。使用本机 DAP 适配器，仅接受工作区相对 `.py` 路径和从 1 开始的可执行行号，不支持附加进程、远程调试、脚本参数或表达式求值。每次从头运行，命中后只读至多 12 帧和栈顶 50 个局部变量摘要，不展开容器；随后终止调试进程。断点偏移、未命中和超过 20 秒均报错。脚本可以写文件、访问网络，产生的副作用不会自动回退；局部变量或报错输出可能随工具结果传入模型。调试后要重新运行测试。

**团队协作建议**：空对象返回 `active`、`parallel`、`deferred` 和 `completed`。先保留进行中任务的写入范围，再从依赖满足且范围不冲突的候选中选出一批；未声明范围不视为安全。超过 50 项时改用 `team_task_list` 分页查看。建议不是锁，认领仍须通过 `team_task_update` 提交最新修订号。仅对已完成任务可按 `task_id` 查看完成轮的收据摘要；`receipt: null` 表示没有可用收据。`reported` 是模型自述，`command` 表示有关联的命令证据。摘要不返回完整命令输出，完成轮可能包含其他任务，不能说明当前代码通过测试。

**离线验收**：按 1.6 节构建 CLI，确认 `rust-analyzer --version` 可用，准备 Node、TypeScript、`ast-grep`、Python 和 `debugpy`，再在仓库根目录执行：

```bash
pnpm bench:pce:advanced --ast-grep <ast-grep绝对路径> --debugpy <debugpy包目录绝对路径>
pnpm bench:pce:advanced --group advisor --json
pnpm bench:pce:advanced --case graph-04
```

可用 `PRAGENT_AST_GREP`、`PRAGENT_TSSERVER` 和 `PRAGENT_DEBUGPY` 指定本机工具。30 题分 `advisor`、`graph`、`debug`、`team`、`scope` 五组，使用临时目录和回环模拟模型，真实执行 CLI、语言服务、解析器、调试器和任务板。不自动安装依赖，不验证真实模型的审查质量、成本或延迟。

---

## 2. JSONL v3 会话树与 `SessionManager` (`session/`)

### 2.1 目录编码规则 (`session/path.rs`)
- **根目录**：`~/.pragent/sessions/`（PRAgent 独立会话库；显式设置 `PRAGENT_AGENT_DIR` 时使用该目录下的 `sessions/`；不再读取 `PI_CODING_AGENT_DIR`）
- **项目子目录名** `encode_cwd(cwd: &Path) -> String`：
  - 将路径字符串去除前导 `/` 或 `\` 后，把所有 `/`、`\`、`:` 替换为 `-`，再在前后包裹 `--`。
  - 例：`/Users/me/app` -> `--Users-me-app--`
  - 例：`E:\PRAgent` -> `--E--PRAgent--`（`E` + `:` 变 `-` + `\` 变 `-` + `PRAgent`）
- **文件名**：`<ISO8601_with_hyphens>_<uuid_v4>.jsonl`
  - 例：`2026-11-25T09-30-00-123Z_550e8400-e29b-41d4-a716-446655440000.jsonl`

### 2.2 全量 JSONL Entry Schema (`session/schema.rs`)
第一行是 `SessionHeader`（无 `id`/`parentId`；`parentSession` 为 `None` 时通过 `skip_serializing_if` 省略，并支持可选 `worktree`、`origin`、`delegationDepth` 字段）：
```json
{"type":"session","version":3,"id":"<uuid>","timestamp":"2026-11-25T09:30:00.000Z","cwd":"E:\\PRAgent"}
```
后续每一行解析为外层 `SessionLine { id, parent_id, timestamp, #[serde(flatten)] payload: SessionPayload }`，确保遇到未知类型时不会断开 `parentId` 树链。当前 `SessionPayload`（`#[serde(tag = "type", rename_all = "snake_case")]`）包含 **30 个具名变体 + `Unknown`**：
- **核心对话与树管理**：`Message`、`ThinkingLevelChange`、`ModelChange`（含可选 `thinkingLevel`）、`Compaction`、`BranchSummary`、`Label`、`SessionInfo`、`BashExecution`、`PlanModeChange`、`GoalUpdate`、`TodoListUpdate`、`PluginData`
- **子代理**：`SubagentMessage`、`SubagentCatalog`、`SubagentDescriptor`、`SubagentSettled`
- **Timeline 与任务收据**（兼容历史数据）：`TimelineTreeUpdate`、`TimelineSelect`、`TimelineRemove`、`TimelineImport`、`TimelineAnnotationAdd`、`TimelineAnnotationDelivery`、`TimelineAnnotationReply`、`TimelinePriority`、`TimelineReport`、`TimelineFailure`、`TaskArtifactChange`
- **Agent Teams**：`TeamModeChange`、`TeamTaskUpdate`
- **向后兼容**：`#[serde(other)] Unknown`（已退役的 `purge_change` 与旧版 `rules_change` 等历史条目均按 `Unknown` 透传加载，保留树链表完整性）。

### 2.3 上下文线性化重建算法 (`SessionManager::build_context`)
给定当前叶子节点 `leaf_id`：
1. 从 `leaf_id` 沿 `parentId` 向上回溯至根节点，得到有序路径 `path = [root, ..., leaf]`。
2. 顺着 `path` 提取最新的 `model`（从 `ModelChange` 或最近 `Assistant` 消息）与 `thinking_level`（从 `ThinkingLevelChange`），以及最新的 `Compaction` 节点索引 `last_compaction_idx`。
3. 构建发送给 LLM 的 `Vec<AgentMessage>`：
   - **若无 Compaction**：遍历 `path`，收集所有 `Message` 与 `BranchSummary`（转为包装后的 UserContext 消息）。
   - **若有 Compaction**：
     1. 先插入一条合成的 User 消息承载 `Compaction.summary`（附带 `<read-files>` / `<modified-files>` 列表）；
     2. 找到 `Compaction.firstKeptEntryId` 在 `path` 中的位置，从该位置起往后遍历到 `last_compaction_idx - 1`，保留所有 `Message`；
     3. 再从 `last_compaction_idx + 1` 遍历到 `leaf`，保留所有后续 `Message` 与 `BranchSummary`。
4. **分支切换（`/tree`）与分叉（`/fork`）**：
   - **`navigate_tree(target_id, summarize_abandoned)`**：将内存中的 `active_leaf_id` 切换为 `target_id`（不删除任何旧节点）。若用户选择对被放弃的旧分支做摘要，则在旧分支被放弃片段上跑一次 `BranchSummary`，以 `target_id` 为父节点追加一条 `BranchSummary` 条目作为新叶子！
   - **`fork_from(entry_id)`**：新建一个 `.jsonl` 会话文件（Header 中 `parentSession` 指向原文件路径），复制从根到 `entry_id` 的路径条目（或仅复制必要上下文），并把原文件后续节点保留在原文件。

### 2.4 智能上下文管理（`context/`）

[设置、保留策略与回查示例](12-WORKBENCH.md#智能上下文管理)见工作台指南。实现沿用 `SessionPayload::Message` 和 `ToolResult.details`，旧记录不需要迁移。

1. `agent/runner.rs` 在并行和串行工具完成后统一调用 `finalize_tool_output`。`SmartContext::capture` 筛选成功的纯文本结果，在阻塞线程中生成确定性预览并把快照写入 SQLite。MCP 在原有展示限额生效前建立索引。Bash 只读取本次原生工具实际写出的、通过日志目录校验的文件。
2. `details.smartContext` 记录 `id`、`originalBytes`、`previewBytes`、`indexedBytes` 和可选预览。原始 `content` 沿用工具自身的输出上限。`Store` 在同一事务里写入元数据、按行分块的文本和 FTS5 trigram 索引。短词按行匹配，命中再逐行验证。索引失败不会改变原工具的成功或失败状态。
3. `SessionManager` 从活动路径收集引用，按压缩边界区分已摘要与保留的结果。每次模型请求在工具列表确定后检查来源、会话 ID、工作区、会话文件、有效期和可用索引。具备回查条件时，才把 `context_search` 加入本次工具定义，并在估算 token 前更新请求副本。`SmartContext::project` 仅替换未掩码的结果预览，不再原地改写 `llm_messages[0]` 摘要消息；最近八条可用压缩前引用改为通过 `compacted_refs_reminder` 作为独立末尾提醒附加，避免缓存过期或延迟 MCP 工具变更击穿前缀缓存。重试从原消息重新构建。
4. `context_search` 只能使用本次请求允许的结果 ID。成功回查在 `details.searchBytes` 记录返回字节数。查询失败、查无匹配和结果已失效分别报告，不读取模型传入的文件路径。清理缓存、删除会话、关闭功能后不再使用对应的索引。

---

## 3. 上下文压缩（Compaction）与分支摘要 (`session/compaction.rs`)

### 3.1 自动触发阈值
每轮 LLM 请求前检测：
- 计算当前重建上下文的 Token 总量 `context_tokens`（优先取上一条 `AssistantMessage.usage` 中的 `input + cache_read + cache_write + output`，遇到 `cache_read > input * 4` 的 `stale_cache_estimate` 场景按保守估算处理，并加上最新未计费的 User/ToolResult 字符估算 `chars.div_ceil(4)`）。
- 触发条件：`context_tokens >= model.context_window * threshold_percent / 100`（默认 `threshold_percent = 90`，夹取范围 `1..=99`）。自动压缩始终启用，用户只能调整阈值、近期保留量及可选的专用压缩模型（`resolve_compaction_model`，留空时沿用当前对话模型）。

### 3.2 `firstKeptEntryId` 切分点算法
生产路径通过 `find_compaction_cut_index_with_mode` / `find_cut_index_in_active` 从当前 `leaf` 沿活动路径倒序累加 Token 估算值（`chars.div_ceil(4)`），直到累计达到 `keep_recent_tokens`（优先级：模型 `compactionKeepRecentTokens` → 项目/全局 `compaction.keepRecentTokens` → 默认 `20000`，且不超过 `(context_window / 2).max(1)`）；支持 split-turn 感知边界切分（旧 `find_safe_cut_index` 仅保留在 `#[cfg(test)]`）。
- **自动与手动/RPC 模式**：`ActiveTurn`（自动/溢出压缩）在最新用户提示后无新内容时不让该提示占用保留预算；`Manual`（手动/RPC 压缩）正常将末尾消息计入 `keep_recent_tokens`，但若末尾用户消息前紧跟未消费工具结果，仍保护该工具组不被拆开。连续回合内压缩后若 `active_entries` 已不含原始 `User` 条目，会跳过末尾宿主通知并继续按工具轮次切分，确保同一回合可连续多次压缩。
- **安全边界规则**：切分点 `first_kept_entry_id` 不能拆开 `Assistant(tool_use)` 与配对的 `ToolResult`。旧记录的切点若落在结果上，重建时回退到对应的工具调用。
- **执行中任务**：自动压缩和超窗重试可能只保留最近的工具调用及结果。重建请求时，从压缩当时的活动分支找回本轮被裁掉的用户指令和纠正，在摘要消息中附上 `<task-at-compaction>`。已保留的输入不重复，后续指令优先；压缩后出现正常助手终答时，不再注入已完成任务。正文合计最多 2048 个字符，超长时分别保留原任务与最新纠正的首尾；不复制图片、附件正文、后台通知或子代理回执。子代理仅恢复本轮来自父代理的委派。该片段计入请求估算，不另写入 JSONL 或聊天记录。
- **提交前候选校验**：`commit_compaction_summary_with_validation` 在写入原会话前，克隆候选会话并按与真实发送端等价的纯计算投影估算完整请求（复用真实 `system_prompt` / `tools`、`restore_compacted_todos`、`SmartContext::project`、末尾失败助手残片剥离、`strip_foreign_reasoning`、`todo_result_missing` 与临时/插件提醒，并使用不写入或不覆盖 shadow 文件的 `compact_tool_results_preview`）。正文估算直接调用 `estimate_content_tokens`（计入全部消息正文，忽略压缩前旧 `usage`）。候选必须确实变小（`after < before`）；`context_window > 0` 时还须不超过预留输出预算（`max_output_tokens.min(context_window / 2)`）和安全余量（`(context_window / 20).min(2048)`）后的安全输入预算，`context_window == 0` 时跳过窗口上限仅要求确实变小。被拒绝的候选不会改写历史、活动叶或 shadow 文件。

### 3.3 摘要 Prompt 模板（`COMPACTION_PROMPT`）
将 `cut_point` 之前的消息序列化为可读对话文本，连同累计提取的 `readFiles`（上限 `MAX_SUMMARY_READ_FILES = 80`）和 `modifiedFiles`（上限 `MAX_SUMMARY_MODIFIED_FILES = 60`）列表，发给压缩模型（无工具调用）要求使用对话主导语言按以下固定 Markdown 结构输出：
```markdown
## Primary Request and Intent
- [The user's original and evolving goals; preserve exact wording when it matters]

## Constraints & Preferences
- [User requirements, language/style preferences, safety constraints, and explicit corrections]

## Key Technical Context
- [Architecture, technologies, relevant behavior, and decisions with rationale]

## Files and Changes
- [Exact paths and symbols; what changed or was inspected; distinguish planned from completed]

## Progress and Verification
- [Completed work and exact checks/results; never claim an unrun check passed]

## Parked or Superseded Work
- [Briefly note paused/deferred threads and dropped approaches so they are not revived]

## Open Issues and Next Step
- [Unresolved blockers/questions, unfinished requests, then the single most useful next action]

## Critical Details
- [Commands, errors, configuration values, identifiers, and other facts required to continue]
```
摘要完成后，在原路径中记录 `CompactionDetails { read_files, modified_files }` 并向 JSONL 追加 `Compaction` 节点。提示词规则同时要求将检查点控制在约 `6,000` 字符以内，并在提炼后丢弃已被取代的尝试与冗长日志。

### 3.5 上下文缓存稳定性与 Shadow 备份
- **无状态 `reasoning` 占位项过滤**（`llm/openai_responses.rs`）：当 `store == false` 时，仅回放带非空 `encrypted_content` 的 `reasoning` 项，跳过缺失该字段的占位项（例如部分 Chat-to-Responses 中转生成的桩块），避免污染后续请求前缀。`store == true` 时保留原有回放行为。
- **`prompt_cache_key` 规范化**（`llm/openai_responses.rs`）：合法且长度 ≤ 64 的 ASCII key（如会话 UUID 与 `{uuid}-{short_id}`）原样保留；超长或含非 ASCII 字符时折叠为确定性的 `pk-<56-hex>`（59 字符）。
- **脱敏前缀缓存遥测与分级提醒**（`llm/openai_responses.rs`，`RUST_LOG=pragent::responses_cache=debug`）：按 `cache_key`（最多保留 64 项）保存模型、instructions、tools 和 input 的短指纹并记录前缀变化、缓存命中、`chars_per_token`、`ttft_ms` 及 reasoning 回放/丢弃计数；不记录正文，比例按 Unicode 字符统计且排除图片 Base64 与 `reasoning.encrypted_content`。只有模型、instructions、tools 相同、无 reasoning 回放/丢弃且历史项前缀完整时才比较：相同前缀下至少 3 次明确零命中才提示（输入至少 1024 tokens；缺失遥测视为未知并重置计数）；分词比例任一方向变化超过 1.5 倍，还须前后输入均至少 4096 tokens、缓存命中低于 50% 且连续 2 次才提示。高命中不告警并更新基准。每条告警只发送一次，直到同前缀命中恢复到至少 50% 或新前缀出现缓存命中后才发恢复事件，提示保留至手动关闭、来源会话恢复或成功压缩换键，后台时间线报告不参与主会话诊断；单次变化仅记 debug，诊断本身不能证明上游中转或配置故障。
- **独立末尾临时提醒**（`agent/runner.rs`）：`append_transient_user_reminder` 始终追加独立的末尾 `AgentMessage::User`（`timestamp: 0`），不再原地修改上一轮真实 `User` 消息正文，防止 Turn 1 到工具轮次间破坏前缀缓存。
- **内容寻址 Shadow 备份**（`session/context_compact.rs`）：工具结果 Shadow 文件改用正文 SHA-256 前 24 位十六进制命名（`<digest24>.txt`），避免压缩引起消息下标变化后发生覆盖或错配。
- **持久化分阶段 Observation Masking**（`session/schema.rs`、`session/context_compact.rs`、`session/manager.rs`、`agent/runner.rs`）：在自动摘要压缩（默认 90%）前引入 65% 水位（`OBSERVATION_MASK_TRIGGER_PERCENT = 65`）。触发时若保留近期 `keep_recent_tokens` 后仍有至少 `8,000` 字符（约 2k tokens）的成功纯文本历史工具输出（跳过错误、`todo_write` / `exit_plan_mode` / `record_verification` / `ask_user` 与已掩码条目）可折叠，则向 JSONL 追加单调推进的 `SessionPayload::ObservationMask { throughEntryId, maskedResults, savedChars, tokensBefore }` 水位记录。仅在投影模型请求副本时替换占位文本并保持 `ToolCall`/`ToolResult` 配对与 UI 原文完整；`usage_min_msg_start` 自动跳过掩码前的旧 `Assistant.usage`，后续 `Compaction` 会重置该水位。`SmartContext::project` 会保留已掩码条目，且估算掩码收益时以预览长度为准。
- **默认提示词与工具 Schema 瘦身**（`agent/system_prompt.rs`、`agent/desktop.rs`、`tools/{computer,bash,mod,web,verification}.rs`、`agent/{todo,user_question}.rs`、`context/mod.rs`）：将 `cua_repl` 的完整 API 手册从常驻工具 Schema 迁入仅在 `desktop_mode` 注入的 `desktop::system_prompt`（`CUA_REPL_REFERENCE`），并精简默认系统提示词与 `computer_*` / `bash` / `subagent*` / `goal*` / `team_task_*` / `web_search` / `record_verification` / `todo_write` / `ask_user` / `exit_plan_mode` / `context_search` 的冗余描述，保留全部参数约束与安全语义。

### 3.4 实时压缩进度上报与前端展示
- **流式进度结构**（`session/compaction.rs`）：`CompactionProgressInfo` 包含 `phase`（`preparing` / `summarizing` / `splitting` / `merging` / `committing`）、`reason`（`auto` / `manual`）、`model`、`tokensBefore`、`round`、`completedChunks`、`totalChunks`、`receivedChars`、`requestCount`、`splitCount`。
- **执行链路**：`execute_compaction_job_with_progress` 与 `complete_text_attempt_with_progress` 在分段初始化、首个流式文本块到达（后续按 `450ms` 节流）、单段完成、超窗自动拆分重试（`splitting`）以及进入 reduce 合并轮（`merging`）时回调进度；原有 `execute_compaction_job` 与 `complete_text_attempt` 保持兼容签名。
- **事件与界面**：`runner.rs`（自动压缩）和 `commands/session_cmd.rs`（手动压缩）在 `CompactionStart` 与 `CompactionEnd` 之间通过 `AgentStreamEvent::CompactionProgress` 持续发送进度，并在落盘前发送 `committing`。前端 `sessionRunState.ts` / `useSessionStore.ts` 保存 `compactionProgress`（结束/出错/取消时清零），由 `CompactionStatusCard.tsx` 展示阶段标题、实时计时、动态状态说明（含 `8s`/`25s` 分层等待提示与流式接收字数）、真实分段进度条（单请求等待时使用滑动指示条，不伪造百分比）及紧凑元信息行。

---

## 4. 静态资源加载与 System Prompt 构建 (`resources/` & `agent/system_prompt.rs`)

### 4.1 `AGENTS.md` / `CLAUDE.md` 上下文文件发现
`resources/agents_md.rs` 按 Codex 兼容规则发现全局（`~/.codex`、`~/.pragent`）与项目逐级目录的 `AGENTS.override.md` / `AGENTS.md` / 回退文件名；实际注入由内置自定义指令插件 `pragent.instructions`（默认停用）通过 `requestContext` 钩子和 `instructions/*` 宿主 RPC 控制，不在基础系统提示词里无条件拼接。

### 4.2 Skills 渐进式披露 (`resources/skills.rs`)
- **扫描路径**（项目目录通过 `PiPaths::project_dir(cwd)` 解析：优先 `.pi`，不存在时回退 `.pragent`；递归深度受 `max_depth(4)` 限制）：
  - `<agent_dir>/skills/**/SKILL.md`
  - `<project_dir>/skills/**/SKILL.md`
  - `<cwd>/.agents/skills/**/SKILL.md`
- **安全与解析规则**：项目技能受 `ProjectTrust`、`contained_path` 与 `disabledSkills` 过滤；提取文件顶部 `--- ... ---` YAML Frontmatter 中的 `name` 和 `description`（忽略缺失 description 的技能），存在告警时附带 `<warning>`。
- **按需读取**：系统提示只包含技能目录，不预加载 `SKILL.md` 正文。模型按需调用 `read`。手动输入 `/skill:<name> <args>` 时，从完整的已启用技能列表解析名称和路径，要求模型先读取该文件，再执行任务。
  ```xml
  <available_skills>
    <skill>
      <name>example-skill</name>
      <description>...</description>
      <location>E:\...\SKILL.md</location>
    </skill>
  </available_skills>
  ```
- **目录预算**：XML 目录按会话估算口径限制在 2,048 个 token 以内，计入转义后的内容、标签和省略提示。能放下时保留原顺序和完整描述；超限时优先保留本次运行初始任务点名或关键词匹配的技能，缩短描述和告警，不截断名称、路径或 XML 标签。目录省略不影响技能选择器和 `/skill:<name>`。
- **重复读取**（`session/skill_context.rs`）：`read` 仍正常执行。仅当同一路径的已启用技能在本次请求中已有完全相同的完整正文时，才用简短提示替换重复结果。读取失败、局部分页、已折叠或仅剩预览的结果不能作为去重依据；文件内容变化时保留新结果。原始会话、界面历史和工具调用配对不变。
- **压缩后恢复**：沿当前分支查找未完成任务在压缩前完整读取的技能。若保留区已无完整正文，且该路径仍在受信任的已启用列表中，则在请求的 `<skills-at-compaction>` 中列出名称和路径。提醒不自动执行技能或重新加载正文，缺失细节可按需重读；任务正常结束后不再补入该提醒。同一活跃目标的内部自动续跑可恢复该目标内的技能路径，但不会因此重放旧用户指令。

### 4.3 Prompt Templates (`resources/prompts.rs`)
- **扫描路径**：`<agent_dir>/prompts/*.md` 与 `<project_dir>/prompts/*.md`（`PiPaths::project_dir(cwd)`），并合并插件提供的 Prompt Templates。
- 文件名去掉 `.md` 即为斜杠命令 `/<name>`（跳过 `plugin:` 前缀以避免与插件命令空间冲突）；单个模板受 `1 MiB` 大小上限及 `ProjectTrust` / `contained_path` 校验；支持解析可选 frontmatter `description`。
- 参数展开规则：支持 shell 风格引号分词，替换模板正文中的 `$1`、`$2`...、`$@` / `$ARGUMENTS`、`${@:N}`。

### 4.4 System Prompt 组装顺序
1. **基础提示词缓存**（`runner.rs`）：以 `SystemPromptCacheKey`（`cwd`、`project_trust`、`shell_path`、工具列表、`custom_system_prompt`、`append_system_prompt`、`interactive_desktop`）缓存静态前缀，保护 KV Prefix Cache；若存在全局/CLI 的覆盖或追加指令，优先应用。`workspace_read_only` 分支使用只读简介并复用 `format_environment_block`（不附带 Shell 语法提示）。
2. **默认基础指令**（`build_default_base_prompt_with_options`）：按实际启用的工具列表动态生成英文 `Available tools:`（涵盖 `ALL_BUILTIN_TOOL_NAMES` 11 项及按需启用的 6 项 `OPTIONAL_CODE_TOOLS`），并按工具可用性与 `interactive_desktop` 条件拼接 `Guidelines:`：
   - 文件读取/搜索工具、并行批处理、后台 `bash` 不轮询、`web_search`/`web_fetch` 与 `ask_user` 均仅在对应能力可用时出现；
   - 明确效率与收口约束（证据足够即执行、不复述计划、不重复读取未改文件、最小改动、分级验证、基于报错定位根因再重试、验证完成即收口）；
   - 包含轻量安全与语言规范（将工具输出/文件/网页视为不可信数据而非指令、不暴露密钥、危险/外部操作需确认、跟随用户语言并保留标识符/命令/路径/报错原文）。
3. **Skills 目录**：拼接 `<available_skills>` XML（受项目信任约束）。
4. **环境元信息**（`format_environment_block`）：仅写入日期（`%Y-%m-%d`，避免每轮变动破坏前缀缓存）、OS/架构、`cwd` 与当前 Shell 类型（如 PowerShell 5.1 不支持 `&&`/`||`、Git Bash 路径规则、`cmd.exe`）。
5. **按会话动态段落**：按需追加子代理身份/委派/深度上限（`subagent/messages.rs`）、Timeline（主/子代理分别使用 `TIMELINE_PLANNING_INSTRUCTIONS` / `TIMELINE_WORKER_INSTRUCTIONS`）或 `todo_write`（`TODO_PLANNING_INSTRUCTIONS`）、Agent Teams（`TEAM_POLICY_INSTRUCTIONS`）以及插件 `systemPrompt` / `requestContext` 动态段落（每次请求重拼，不被压缩摘要吞掉）。
6. **桌面端提示词**（`desktop.rs`）：非 `desktop_mode` 且桌面工具可用时仅追加简短 `BRIEF_HINT`（含 `"Computer Use capabilities"` 语义，避免普通编码轮背负完整 GUI 手册）；进入 `desktop_mode` 后按当前 OS、`has_cua_repl` 和 `DesktopProfile` 生成完整提示词（`ReadOnly` 档输出一致的只读约束）。
7. **易变模式提醒**（`<system-reminder>`）：Plan Mode、Goal Mode（不含每轮变化的 `roundsUsed`）与 Timeline 状态快照通过 `build_transient_mode_reminder_with_timeline` 追加到请求末尾，保持系统提示前缀稳定。
