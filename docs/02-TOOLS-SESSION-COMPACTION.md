# 02 — 4 大核心工具、JSONL 会话树、Compaction 与资源加载规范

## 1. 4 大内置工具规范（严格对齐 Pi，全程零审批直通）

> **路径解析公共函数 `resolve_path(cwd: &Path, raw: &str) -> PathBuf`**：
> 1. 去除可能误带的前导 `@`（兼容部分模型输出 `@src/main.rs`）。
> 2. 若以 `~/` 或 `~\` 开头，展开为 `dirs::home_dir()`。
> 3. 若为相对路径，拼接到当前会话的 `cwd`；否则直接规范化。
> 4. **注意**：保持 Pi 的无沙箱设计，允许模型读取或编辑 `cwd` 之外的绝对路径（如 `~/.pi/agent/` 或其他关联仓库）。

### 1.1 通用输出截断器 (`tools/mod.rs`)
Pi 的核心约束：**所有工具返回给模型的文本上限为 `2000 行` 或 `50 KB`（51,200 字节），先到者触发截断**（按 UTF-8 字符边界安全截断，严禁切碎多字节中文）。

---

### 1.2 `read` 工具 (`tools/read.rs`)
- **JSON Schema**：
  ```json
  {
    "type": "object",
    "properties": {
      "path": { "type": "string", "description": "Path to the file to read (relative or absolute)" },
      "offset": { "type": "integer", "minimum": 1, "description": "Line number to start reading from (1-indexed)" },
      "limit": { "type": "integer", "minimum": 1, "description": "Maximum number of lines to read" }
    },
    "required": ["path"]
  }
  ```
- **文本文件处理**：
  1. 读取文件（UTF-8；若含非 UTF-8 字节提示二进制文件无法以文本读取）。
  2. 按行切分，`offset` 默认 `1`（若 `offset > total_lines`，返回明确错误）。
  3. 仅截取从 `offset - 1` 开始、最多 `limit`（默认 2000）行，且累计字节不超过 50 KB（若首行本身就超过 50 KB，截断该行并提示）。
  4. **Head 截断提示**：若未读到文件末尾，在输出末尾附加：
     `\n\n[Showing lines {start}-{end} of {total}. Use offset={end + 1} to continue.]`
- **图片文件处理**（`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`）：
  - 若当前模型 `input` 支持 `"image"`：读取字节转 Base64，返回 `ToolResultContentPart::Image { data, mime_type }` + 简短文本说明（如 `"Read image file [image/png]"`）。
  - 若模型不支持图片：返回文本提示说明该文件为图片且当前模型不支持视觉输入。

---

### 1.3 `write` 工具 (`tools/write.rs`)
- **JSON Schema**：
  ```json
  {
    "type": "object",
    "properties": {
      "path": { "type": "string", "description": "Path to the file to write (relative or absolute)" },
      "content": { "type": "string", "description": "Content to write to the file" }
    },
    "required": ["path", "content"]
  }
  ```
- **执行逻辑**：
  1. 自动 `create_dir_all(parent)`。
  2. 若文件已存在，读取旧内容用 `similar` 生成 Unified Diff 存入 `details`（供前端 `WriteToolCard` 展示，不占用模型返回文本 Token）。
  3. 原子写入（写临时文件后 rename 或直接 `tokio::fs::write`）。
  4. 返回文本：`Successfully wrote {byte_len} bytes to {display_path}`。

---

### 1.4 `edit` 工具 (`tools/edit.rs`、`tools/edit/snapshot.rs`)

在「设置 → Agent → 文件编辑方式」选择全局模式。全局 `settings.json` 示例：

```json
{
  "editMode": "auto",
  "modelEditModes": { "my-provider/my-model": "snapshot" }
}
```

- `auto`（默认）：只有显式配置为 `snapshot` 的 `provider/model` 使用快照，其余使用精确替换。`exact` 或 `snapshot` 强制指定全局模式，优先于模型配置。项目设置不能覆盖这些选择。
- 两种模式沿用同一工具名，每次请求只向模型提供一种参数结构。缺少 `read` 或 `edit` 时不启用快照；计划模式和只读会话沿用原权限限制。此设置不改变 `write`、Shell 或 MCP 的权限。
- 只修改不超过 10 MiB 的 UTF-8 文本。批次全部成功才原子写入；保留 BOM 和未编辑片段的换行符。无实际变化返回成功与 `fileUnchanged: true`，不写入。Diff、结构化 hunks、任务证据及可用时的文件回退记录沿用同一提交路径。

**精确替换**

```json
{"path":"src/App.tsx","edits":[{"oldText":"  return (","newText":"  return null;","startLine":42}]}
```

- 即使只有一次替换也使用 `edits`。后端兼容旧的顶层 `oldText` / `newText` 参数。不要复制 `read` 的行号前缀。
- 精确子串优先匹配；没有精确匹配时可以对完整行的尾部空白、标点或统一缩进差异做有限容错。歧义或重叠时不猜测。单次替换的 `startLine` 是 1 起首选位置，未命中时仅接受其他位置唯一的精确匹配。配合 `replaceAll: true` 则从这一行开始替换全部匹配。
- 按输入顺序应用，每一步看到前面步骤完成后的文本。子串匹配不会自动调整后续行缩进，需检查 Diff。

**行号快照**

```json
{"path":"src/App.tsx","revision":"r0123456789ab","edits":[
  {"op":"before","start":4,"end":4,"content":"  prepare();"},
  {"op":"replace","start":9,"end":10,"content":"  return null;"}
]}
```

- 使用本次运行的 `read` 或 `grep` 内容结果中的 `[revision=…]` 值。短标签只用于引用；写入时在文件锁内比对规范路径和含 BOM、换行的完整文件摘要。标签不能跨运行、恢复或分叉复用。成功写入后需重新读取。
- `start`、`end` 是**原文件** 1 起闭区间，不随批内修改偏移。`before`、`after` 用同一个起止行作锚点，`delete` 的 `content` 必须是空字符串。`replace` 和插入传整行内容，不带行号或末尾换行。范围重叠或同一位置重复插入会整批拒绝。
- 只有当前模型请求中完整显示的文件行可以修改。Smart Context 摘录的外层行号不是文件行号；摘要、折叠片段及被裁掉的行不能授权编辑。缺少标签或内容时用 `read` 指定 `offset`、`limit` 重新读取。过期时重新读取并重新定位，不能猜行号。
- 每次运行保留最多 64 个文件页；一次 `grep` 最多复核前 32 个匹配文件、总共 16 MiB。其他匹配结果仍可搜索，编辑前需重新读取。

**离线回放**

在仓库根目录先执行 `cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli`，再运行：

```bash
pnpm bench:pce
pnpm bench:pce --suite r0 --first-pass-only
pnpm bench:pce --suite snapshot --protocol openai-responses --json
```

`--protocol` 支持 `openai-completions`（默认）、`openai-responses`、`anthropic-messages` 和 `google-generative-ai`。`--case`、`--group` 可按题号和组过滤。脚本用临时工作区和回环地址模拟模型，真实执行 CLI，独立核对工具事件、拒写原因、目标文件及禁改文件字节。R0 的 `single-09` 保留首次缩进错误及显式重读纠正；`--first-pass-only` 会暴露首次失败并返回非零。模拟用量和耗时不能替代真实模型的成功率、成本或延迟对照。

---

### 1.5 `bash` 工具 (`tools/bash.rs`)
- **JSON Schema**：
  ```json
  {
    "type": "object",
    "properties": {
      "command": { "type": "string", "description": "Bash command to execute" },
      "timeout": { "type": "integer", "description": "Timeout in seconds (optional)" }
    },
    "required": ["command"]
  }
  ```
- **跨平台 Shell 执行策略（Windows 优先）**：
  - **Windows**：
    - 优先检测 `settings.json` 中的 `shellPath`；否则依次探测 `Git Bash`（常见路径或 `where bash`）-> `pwsh.exe` -> `powershell.exe`。
    - 若走 PowerShell，使用 `-NoProfile -NonInteractive -Command`，将控制台与管道输出设置为 UTF-8。对可识别的单条直接测试命令，显式返回 `$LASTEXITCODE`，防止合并输出的脚本块把失败报告为成功；没有原生退出码时返回非零。此修复不依赖纠错开关，复合命令仍沿用原 Shell 语义。
    - **重要**：如果用户/模型习惯发 POSIX bash 语法（如 `ls -la`, `grep`, `cat`, `&&`），在 Windows 上优先使用 **Git Bash (`bash.exe`)**（如果系统已装 Git for Windows）能极大提升 Pi 原生提示词兼容性；若无 Git Bash 再回退 PowerShell，并在 System Prompt 中如实告知模型当前实际 Shell 类型！
  - **macOS / Linux**：`/bin/bash -c <command>`（若无 bash 则 `/bin/sh -c`）。
- **流式输出与进程树清理**：
  - 合并读取 `stdout` 与 `stderr` 异步流，每收到数据块实时通过 Tauri Channel 发送 `ToolOutputDelta` 给前端 `BashToolCard`。
  - **超时与 Abort 强杀进程树**：
    - Windows 下仅 `child.kill()` 只能杀父 Shell，**不会杀死其拉起的 `node`/`cargo`/`python` 子进程**。必须使用 **Windows Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）或调用 `taskkill /F /T /PID <pid>` 彻底清理整棵进程树。
    - Unix 下使用 `setsid` / `process_group(0)` 并发送 `SIGKILL` 给 `-pgid`。
- **Tail 截断与临时文件落盘**：
  - 全量输出保留在内存缓冲（上限如 10 MB 防 OOM）。
  - 返回给模型时做 **Tail 截断**（保留最后 **2000 行** 或最后 **50 KB**）：若发生截断，将完整输出写入 `std::env::temp_dir().join(format!("pi-bash-{}.log", uuid))`，并在输出尾部提示：
    `\n\n[Output truncated: showing last {kept_lines} of {total_lines} lines ({kept_bytes} of {total_bytes}). Full output saved to: {temp_path}]`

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

在「软件设置 → Agent」打开**代码结构工具**（全局 `codeStructure: true`，默认关闭）。只在本地受信项目、完全权限、非计划、非桌面控制的轮次可用。显式指定 `defaultTools` 或 CLI `--tools` 时，还必须包含 `code_structure`。项目设置不能开启它。

需要预先安装工作区外的原生 `ast-grep` 程序（实测 0.41.1），放入 `PATH` 或将 `PRAGENT_AST_GREP` 设为它的绝对路径。PRAgent 只通过标准输入传入当前文件，用空配置运行 Tree-sitter 查询，不读取项目 `sgconfig.yml`，不安装依赖、不传改写参数。缺少程序时返回工具错误，不会用文本匹配冒充语法结果。

| 模式 | 调用示例 | 结果 |
| --- | --- | --- |
| 声明大纲 | `{"mode":"outline","path":"src/lib.rs"}` | 按源码顺序返回 `items`，含节点种类 `kind`、名称 `name`、名称位置 `line,column` 和声明范围 `startLine,endLine` |
| 按符号读取 | `{"mode":"symbol","path":"src/app.ts","symbol":"parse","line":12}` | 返回声明位置、范围和带行号的 `text`。名称精确匹配；重名时用名称所在行消歧，同一行仍重名则请用 `read` |
| 结构搜索 | `{"mode":"search","path":"src/app.ts","pattern":"add($$$)"}` | 返回匹配位置和 `text`（每项最多 512 字节）。调用模式不会匹配注释中的同名文本。空结果和无效模式不同 |
| 仓库地图 | `{"mode":"repoMap","path":"src","limit":12}` | `files` 按工作区相对路径列出文件及其前 8 条声明；`cacheHits` 是本次复用的文件数。根目录传 `.` |

只解析工作区内不超过 512 KiB 的 UTF-8 `.rs`、`.ts`、`.tsx`、`.mts`、`.cts` 文件。行号和 UTF-16 列号均从 1 开始。`limit` 是 1～60 的整数，前三种模式分别限制声明数、源码行数和匹配数（默认 60），地图限制文件数（默认 24）。每次结果最多 16 KiB，`limited: true` 表示已裁剪或存在未处理文件。结构结果不提供编辑快照，按行号快照修改前仍须 `read`；需要语义定义或引用时使用 `code_navigate`。

地图按需遍历，遵循 `.gitignore`、`.ignore`，跳过隐藏项、符号链接、嵌套 Git 仓库和 `node_modules`、`target`、`dist`、`build`。一次最多检查 4000 个目录条目、解析 8 MiB 源码，超出时请按子目录查询。只有再打开全局**代码结构声明索引**（`codeStructureIndex: true`，默认关闭）并使用持久会话，地图才会使用 `<Agent 目录>/code-structure/declarations.sqlite3`。复用前检查当前路径、内容摘要和解析器标识，仅缓存声明元数据，最多 2048 条文件记录。缓存不可用时重新解析，临时会话不建库。关闭开关不会清除旧缓存，退出程序后可删除该目录。普通会话历史仍按原有规则保存工具结果。

**离线验收**：按上节构建 CLI 后运行 `pnpm bench:pce:structure --ast-grep <程序绝对路径>`，支持 `--case`、`--group`、`--json`。脚本使用回环模拟模型、真实解析器和临时会话，校验工具结果与磁盘内容，不能据此推断真实模型的成功率或成本。

### 1.8 `code_refactor` 影响查询与多文件重构

在「软件设置 → Agent」单独启用**代码重构工具**（全局 `codeRefactor: true`，默认关闭）。仅限本地受信项目、完全权限主会话，不支持子代理、计划模式、桌面控制或远端只读工作区。指定 `defaultTools` 或 CLI `--tools` 时必须包含 `code_refactor`。项目设置不能开启此工具，不需要同时开启 `codeStructure`。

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

在「软件设置 → Agent」单独开启，默认关闭。仅在本地受信项目的完全权限主会话、非计划、非桌面控制模式生效，且必须同时提供 `bash` 和 `record_verification`。项目设置不能开启。关闭或不在适用范围时保留原有自述记录行为。

1. 用 `bash` 在工作区根目录**单独**运行测试，例如 `node --test test.mjs`、`cargo test --offline`、`pnpm test` 或 `pnpm exec playwright test tests/e2e/example.spec.ts`。不拼接其他命令、不使用管道。只识别常见直接测试命令；列出用例、打印帮助、仅编译等不作为通过凭据。
2. `bash` 的 `details.verificationRun` 给出本轮同一命令的次数 `attempt`、结果 `status` 和处理提示 `action`。正常退出码 0 才是 `passed/verified`。非零退出为 `failed`，本轮前两次失败提示 `repair`，建议定位原因、最小修改、原命令复测；此后为 `stop`，提示停止自动重试并说明阻塞。**提示不是执行器**：不另发模型请求、不自动运行命令、不拦截用户指定的重跑。超时、取消、中断和没有终态的任务均不能证明通过。后台任务须在本轮用其真实 `job_id` 查询到结束。
3. `record_verification` 的参数不变。`passed` 要求 `reproduce` 与本轮最近一次直接测试命令一致，并有成功的实际退出码。新 Shell 命令、文件实际修改、`code_debug`、MCP 工具执行或委派任务会使旧凭据失效；预览或无变化写入不会。凭据不跨用户轮、权限中断、会话恢复或分叉。只追踪最多 16 条不同的直接测试命令，每条至多 1024 字节。
4. 关联成功的 `details.verification` 增加 `source: "command"`、`commandCallId`、`exitCode`。收据按调用 ID 和命令复核来源；`summary`、`before`、`after` 仍为模型填写。退出码不能证明覆盖范围、外部进程没有改动或断言有效。无法运行或未识别时应记录 `unverified`，不要在记录里写入密钥或令牌。

另有独立的[编程 MCP 按需提示](05-MCP-SERVERS.md) `codingMcpHints`，只复用已配置工具，不代替工具审批。

**本地验收**：构建 CLI 后运行 `pnpm bench:pce:verification`，支持 `--case`、`--group`、`--cli`、`--json`。30 题包括验证与作用域 21 题、本机 Chromium 4 题、离线文档协议与工具分组 5 题。需要本机已有 Node、Playwright 和 Chromium，Windows 回放使用 Git Bash，不自动下载。模型与 MCP 使用回环夹具，浏览器实际访问本机页面、点击、输入和截图；Context7 不验证在线文档质量。

### 1.10 高级编程工具

在「软件设置 → Agent」按需启用。四个开关**相互独立、默认关闭**，项目配置不能开启。只在本地受信项目的完全权限主会话可用；子代理、计划模式、桌面控制、远端只读工作区都不可用。若指定了 `defaultTools` 或 CLI `--tools`，还需列出相应工具名。工具调用和结果仍遵循普通会话的历史与上下文规则。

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
- **根目录**：`~/.pragent/sessions/`（PRAgent 独立会话库；显式设置 `PRAGENT_AGENT_DIR`/`PI_CODING_AGENT_DIR` 时使用该目录下的 `sessions/`）
- **项目子目录名** `encode_cwd(cwd: &Path) -> String`：
  - 将路径字符串去除前导 `/` 或 `\` 后，把所有 `/`、`\`、`:` 替换为 `-`，再在前后包裹 `--`。
  - 例：`/Users/me/app` -> `--Users-me-app--`
  - 例：`E:\PRAgent` -> `--E--PRAgent--`（`E` + `:` 变 `-` + `\` 变 `-` + `PRAgent`）
- **文件名**：`<ISO8601_with_hyphens>_<uuid_v4>.jsonl`
  - 例：`2026-11-25T09-30-00-123Z_550e8400-e29b-41d4-a716-446655440000.jsonl`

### 2.2 全量 JSONL Entry Schema (`session/schema.rs`)
第一行必须是 Header（无 `id`/`parentId`）：
```json
{"type":"session","version":3,"id":"<uuid>","timestamp":"2026-11-25T09:30:00.000Z","cwd":"E:\\PRAgent","parentSession":null}
```
后续每一行均为带 `id`（8 位 hex 或 UUID）和 `parentId`（`Option<String>`，根节点为 `null`）的 `SessionEntry`：
```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SessionEntry {
    Message {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        message: AgentMessage,
    },
    ThinkingLevelChange {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "thinkingLevel")]
        thinking_level: ThinkingLevel,
    },
    ModelChange {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
    },
    Compaction {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        summary: String,
        #[serde(rename = "firstKeptEntryId")]
        first_kept_entry_id: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        details: Option<CompactionDetails>,
    },
    BranchSummary {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "fromId")]
        from_id: String,
        summary: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        details: Option<CompactionDetails>,
    },
    Label {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "targetId")]
        target_id: String,
        label: Option<String>,
    },
    SessionInfo {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        name: Option<String>,
    },
    /// 未知/原生自定义扩展条目：反序列化透传，防止读取原生 Pi 会话崩溃
    #[serde(other)]
    Unknown,
}
```
> **关键兼容性设计**：读取 JSONL 时若遇到插件留下的 `custom` / `custom_message` 条目，按 `serde_json::Value` 保留其 `id` 和 `parentId` 链路关系（即使不渲染内容，也**不能断掉 `parentId` 指针链**！因此建议用外层结构体 `{ id, parentId, timestamp, #[serde(flatten)] payload }` 解析，确保树链表永不断裂）。

### 2.3 上下文线性化重建算法 (`build_session_context`)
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
3. `SessionManager` 从活动路径收集引用，按压缩边界区分已摘要与保留的结果。每次模型请求在工具列表确定后检查来源、会话 ID、工作区、会话文件、有效期和可用索引。具备回查条件时，才把 `context_search` 加入本次工具定义，并在估算 token 前更新请求副本。压缩摘要可附带最近八条可用引用，重试从原消息重新构建。
4. `context_search` 只能使用本次请求允许的结果 ID。成功回查在 `details.searchBytes` 记录返回字节数。查询失败、查无匹配和结果已失效分别报告，不读取模型传入的文件路径。清理缓存、删除会话、关闭功能后不再使用对应的索引。

---

## 3. 上下文压缩（Compaction）与分支摘要 (`session/compaction.rs`)

### 3.1 自动触发阈值
每轮 LLM 请求前检测：
- 计算当前重建上下文的 Token 总量 `context_tokens`（优先取上一条 `AssistantMessage.usage` 中的 `input + cache_read + cache_write + output`，加上最新未计费的 User/ToolResult 字符估算 `chars / 4`）。
- 触发条件：`context_tokens >= model.context_window * threshold_percent / 100`（默认 `threshold_percent = 90`）。自动压缩始终启用，用户只能调整阈值与近期保留量。

### 3.2 `firstKeptEntryId` 切分点算法
从当前 `leaf` 沿 `path` 倒序累加 Token 估算值（`chars / 4`），直到累计达到 `keep_recent_tokens`（默认 `20000`）：
- **安全边界规则**：切分点 `first_kept_entry_id` **不能落在 `Assistant(tool_use)` 与其配对 `ToolResult` 之间**！若落在 ToolResult 上，必须继续往前移动到对应的 `UserMessage` 或该 Turn 的起点，保证被保留部分的上下文完整合法。

### 3.3 摘要 Prompt 模板（对齐 Pi）
将 `cut_point` 之前的消息序列化为可读对话文本，连同累计提取的 `readFiles` / `modifiedFiles` 列表，发给当前模型（无工具调用）要求按以下固定 Markdown 结构输出：
```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Constraints, preferences, rules mentioned by user]

## Progress
### Done
- [x] [Completed tasks]
### In Progress
- [ ] [Current task]
### Blocked
- [Issues or blockers]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [Immediate next action]

## Critical Context
- [File paths, function names, test commands, or details needed to continue]
```
摘要完成后，在原路径中记录 `CompactionDetails { read_files, modified_files }` 并向 JSONL 追加 `Compaction` 节点。

---

## 4. 静态资源加载与 System Prompt 构建 (`resources/` & `agent/system_prompt.rs`)

### 4.1 `AGENTS.md` / `CLAUDE.md` 上下文文件发现
按顺序收集并去重（越具体越靠后）：
1. 全局：`<agent_dir>/AGENTS.md`（若无则检查 `CLAUDE.md`）
2. 从文件系统根目录（或 Git 仓库根目录）逐级向下到 `cwd` 的每一级目录中的 `AGENTS.md` / `CLAUDE.md`。

### 4.2 Skills 渐进式披露 (`resources/skills.rs`)
- **扫描路径**：
  - `<agent_dir>/skills/**/SKILL.md`
  - `<cwd>/.pi/skills/**/SKILL.md`
  - `<cwd>/.agents/skills/**/SKILL.md`
- **解析规则**：提取文件顶部 `--- ... ---` YAML Frontmatter 中的 `name` 和 `description`（仅校验有效字段，忽略缺失 description 的技能）。
- **System Prompt 注入**：**不把整个 `SKILL.md` 正文塞进 System Prompt**，而是注入如下 XML 目录摘要，告知模型需要时调用 `read` 工具读取全文；同时支持用户在前端输入 `/skill:<name> <args>` 时直接展开或提示读取对应技能路径：
  ```xml
  <available_skills>
    <skill>
      <name>example-skill</name>
      <description>...</description>
      <location>E:\...\SKILL.md</location>
    </skill>
  </available_skills>
  ```

### 4.3 Prompt Templates (`resources/prompts.rs`)
- **扫描路径**：`<agent_dir>/prompts/*.md` 与 `<cwd>/.pi/prompts/*.md`。
- 文件名去掉 `.md` 即为斜杠命令 `/<name>`；支持解析可选 frontmatter `description`。
- 参数展开规则（与 Pi 一致）：支持 shell 风格引号分词，替换模板正文中的 `$1`、`$2`...、`$@` / `$ARGUMENTS`、`${@:N}`。

### 4.4 System Prompt 组装顺序
1. **自定义覆盖检查**：若 `<cwd>/.pi/SYSTEM.md` 或 `<agent_dir>/SYSTEM.md` 存在，替代默认基础角色指令；若存在 `APPEND_SYSTEM.md`，追加到默认指令后。
2. **默认基础指令（对齐 Pi）**：精简声明可用 4 个工具（`read`, `write`, `edit`, `bash`）及最佳实践（修改前先 `read`、优先用 `edit` 局部修改而非全量 `write`、输出路径与行号简洁准确）。
3. **Project Context**：拼接发现的 `AGENTS.md` 内容。
4. **Skills 目录**：拼接 `<available_skills>` XML。
5. **环境元信息**：当前日期时间、`cwd`、操作系统与实际 Shell 环境（例如 `Windows (PowerShell)` 或 `Windows (Git Bash)`）。
