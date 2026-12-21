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

### 1.4 `edit` 工具 (`tools/edit.rs`)
- **JSON Schema**：
  ```json
  {
    "type": "object",
    "properties": {
      "path": { "type": "string", "description": "Path to the file to edit (relative or absolute)" },
      "oldText": { "type": "string", "description": "Exact text to find and replace" },
      "newText": { "type": "string", "description": "Replacement text" },
      "startLine": { "type": "integer", "minimum": 1, "description": "Require a unique exact match starting on this line" },
      "replaceAll": { "type": "boolean", "default": false },
      "edits": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "oldText": { "type": "string" },
            "newText": { "type": "string" },
            "startLine": { "type": "integer", "minimum": 1 },
            "replaceAll": { "type": "boolean", "default": false }
          },
          "required": ["oldText", "newText"]
        }
      }
    },
    "required": ["path"]
  }
  ```
- **核心匹配与容错逻辑（对齐 Pi）**：
  1. **保留原始格式特征**：检测原文件是否带 UTF-8 BOM (`\u{FEFF}`)，检测主要换行符是 `\r\n` (CRLF) 还是 `\n` (LF)。
  2. **统一转 LF 匹配**：将文件内容、参数 `oldText`、`newText` 均标准化为 `\n` 进行匹配：
     - **第一级（精确匹配）**：在全文查找 `oldText`。
     - **第二级（模糊容错匹配）**：若精确匹配 0 次，对每行做行尾空白裁剪（`trim_end`）及常见弯引号/破折号归一化后再做连续行匹配，记录原始字节起止区间。
  3. **唯一性校验**：
     - 匹配 0 次 -> 返回 `is_error = true`：`"Could not find the exact text in {path}. The old text must match exactly including all whitespace and newlines."`
     - 匹配 >1 次 -> 返回 `is_error = true`：`"Found {count} occurrences of the text in {path}. The text must be unique. Please provide more context to make it unique."`
     - 替换后与原内容完全一致 -> 返回 `is_error = true`：`"No changes made to {path}. The replacement produced identical content."`
     - `startLine` 从 1 开始。指定该参数时，只接受从该行开始的唯一精确匹配，匹配可从行内开始并跨行。`startLine` 与 `replaceAll: true` 互斥。
     - 包含 `startLine` 的 `edits` 批次按顺序计算行号，每项以应用前面各项后的文本为准。任一项失败，整批不写入文件。
  4. 写回时保留 UTF-8 BOM 和未编辑片段的换行符，替换文本采用编辑位置的换行风格。
  5. **返回结果与 Diff**：
     - 用 `similar::TextDiff` 生成带上下文的 Unified Diff 及结构化 hunks（含 `firstChangedLine`），存入 `ToolResult.details`。
     - 返回给模型的文本：`Successfully replaced text in {path}.`（或附带简短 diff）。

  例如，`{"path":"src/App.tsx","oldText":"  return (","newText":"  return null;","startLine":42}` 只替换从第 42 行开始的唯一精确匹配。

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
    - 若走 PowerShell，执行参数：`-NoProfile -NonInteractive -Command "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; <command>"`（避免中文乱码）。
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
