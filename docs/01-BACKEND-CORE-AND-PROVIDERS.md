# 01 — Rust 后端核心架构、配置体系与多模型协议规范

## 1. 目录发现与配置文件兼容

### 1.1 Agent 全局目录与项目级目录解析 (`config/paths.rs`)
1. **全局 Agent 目录 (`agent_dir`)**：
   - 若环境变量 `PRAGENT_AGENT_DIR` 非空，使用其路径（支持 `~` 展开；代码中不再读取 `PI_CODING_AGENT_DIR`）；
   - 否则默认：`dirs::home_dir().join(".pragent")`（首次启动可通过 `migrate_legacy_config` 从旧版 `~/.pi/agent/` 单次迁移，写入 `.migrated-from-pi` 标记）。
2. **项目级目录 (`project_dir`)**：
   - 当前会话工作区 `cwd` 下优先使用 `<cwd>/.pi/`；若 `.pi/` 不存在且 `<cwd>/.pragent/` 存在，则回退 `<cwd>/.pragent/`。
3. **关键文件/目录路径**：
   - `<agent_dir>/settings.json`（全局设置）与项目级 `settings.json`（项目级覆盖受安全白名单限制：禁止覆盖 `defaultTools`、`shellPath`、`bashAutoBackgroundSecs`、`subagent`、`computerUse`、`smartContext`、`editMode`、`modelEditModes`、`diagnosticsAfterEdit`、`code*`、`verificationLoop`、`codingMcpHints`、`teamCoordination`、`defaultMaxGoalRounds`、`projectDoc*`、`enableCodexGlobalGuidance`、`schema`、`timeline`、`unknownFields`；`disabledSkills` 按并集合并）
   - `<agent_dir>/models.json`（自定义 Provider / 模型覆盖）
   - `<agent_dir>/auth.json`（凭据索引；Unix 下使用 `0o600`，已保护的 API Key 不以明文写入）
   - `<agent_dir>/sessions/`（`agent_dir.join("sessions")`，独立于 Pi 会话库）
   - `<agent_dir>/skills/` 与 `<cwd>/.pi/skills/`（及兼容 `<cwd>/.agents/skills/`）
   - `<agent_dir>/prompts/` 与 `<cwd>/.pi/prompts/`

---

## 2. 配置文件精确 Schema

### 2.1 `settings.json` (`config/settings.rs`)
所有字段必须使用 `#[serde(rename_all = "camelCase", default)]` 且**保留未知字段**（使用 `#[serde(flatten)] pub extra: HashMap<String, serde_json::Value>`），**极其重要**：这样用户在原生 Pi 里配过 `extensions` / `packages` 等字段时，本软件读写 `settings.json` 不会把原生字段抹掉！

```rust
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct PiSettings {
    pub default_provider: Option<String>,
    pub default_model: Option<String>,
    /// "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    pub default_thinking_level: Option<ThinkingLevel>,
    /// key 为 "provider/modelId"
    pub model_thinking_levels: HashMap<String, ThinkingLevel>,
    pub thinking_budgets: Option<ThinkingBudgets>,
    pub enabled_models: Option<Vec<String>>,
    pub hide_thinking_block: Option<bool>,
    pub compaction: Option<CompactionSettings>,
    pub retry: Option<RetrySettings>,
    /// 保留未建模的扩展字段，写回时不丢失
    #[serde(flatten)]
    pub unknown_fields: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionSettings {
    pub threshold_percent: Option<u32>, // 默认 90（上下文窗口占比）
    pub keep_recent_tokens: Option<u32>,// 默认 20000
    pub model_provider: Option<String>, // 可选专用压缩模型供应商
    pub model_id: Option<String>,       // 可选专用压缩模型 ID
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThinkingBudgets {
    pub minimal: Option<u32>, // 如 1024
    pub low: Option<u32>,     // 如 4096
    pub medium: Option<u32>,  // 如 10240
    pub high: Option<u32>,    // 如 32768
}
```

> 除上述核心字段外，`PiSettings`（`src-tauri/src/config/settings.rs`）还包含 `schema`（`$schema`）、`disabledSkills`、`defaultTools`、`shellPath`、`bashAutoBackgroundSecs`、`smartContext`、`editMode`、`modelEditModes`、`diagnosticsAfterEdit`、`codeStructure`、`codeStructureIndex`、`codeRefactor`、`verificationLoop`、`codingMcpHints`、`codeAdvisor`、`codeGraph`、`codeDebug`、`teamCoordination`、`computerUse`、`subagent`、`timeline`、`webSearch`、`usageBudget`、`defaultMaxGoalRounds`、`projectDocMaxBytes`、`projectDocFallbackFilenames`、`enableCodexGlobalGuidance`。
>
> **UI 自身私有设置**（主题 `light/dark`、调色板、字体缩放 `12..17px`、左侧栏宽度与折叠、常用工作区历史等）存放在 `<agent_dir>/ui-prefs.json`（`config/ui_prefs.rs`），不写入 `settings.json`。

### 2.2 `models.json` (`config/models.rs`)
支持配置自定义 Provider、中转代理、本地 Ollama/vLLM 以及自定义模型参数：

```rust
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ModelsConfig {
    #[serde(rename = "$schema", skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default)]
    pub providers: HashMap<String, ProviderConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderConfig {
    pub name: Option<String>,
    pub base_url: String,
    /// "anthropic-messages" | "openai-completions" | "openai-responses" | "google-generative-ai"
    pub api: Option<ApiProtocol>,
    /// 支持明文或 "$ENV_VAR" 语法
    pub api_key: Option<String>,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub api_keys: Vec<ApiKeyConfig>,
    /// 仅 IPC 展示用
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub auth_header: Option<bool>,
    pub retry_policy: Option<String>,
    pub retry_status_codes: Option<Vec<u16>>,
    pub retry_status_max_retries: Option<u32>,
    pub compat: Option<OpenAiCompat>,
    #[serde(default)]
    pub models: Vec<ModelDefinition>,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDefinition {
    pub id: String,
    pub name: Option<String>,
    pub api: Option<ApiProtocol>,
    pub api_key_id: Option<String>,
    #[serde(default)]
    pub reasoning: bool,
    pub reasoning_levels: Option<Vec<ReasoningLevelOption>>,
    /// 默认 ["text"]，支持 ["text", "image"]
    pub input: Option<Vec<String>>,
    pub context_window: Option<u32>,
    pub max_tokens: Option<u32>,
    pub compaction_keep_recent_tokens: Option<std::num::NonZeroU32>,
    pub cost: Option<ModelCost>,
    pub headers: Option<HashMap<String, String>>,
    pub compat: Option<OpenAiCompat>,
    #[serde(flatten)]
    pub extra: HashMap<String, serde_json::Value>,
}
```

**模型注册表**：PRAgent **不内置 Provider**，`config_get_state` 只返回 `models.json` 中用户实际配置的 Provider。解析出的 `ResolvedModel` 还携带 `desktop_profile`（`ReadOnly` | `Pixels` | `Relative1000`；视觉模型未指定或未知值时默认 `Relative1000`）。

### 2.3 `auth.json` 与密钥解析优先级 (`config/auth.rs`)
```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AuthCredential {
    ApiKey {
        key: String,
    },
    /// 仅用于兼容旧 auth.json：原样读写，但绝不参与认证。
    #[serde(rename = "oauth")]
    LegacyOauth {
        access_token: Option<String>,
        refresh_token: Option<String>,
        expires_at: Option<i64>,
        token_url: Option<String>,
        client_id: Option<String>,
        client_secret: Option<String>,
        #[serde(flatten)]
        extra: HashMap<String, serde_json::Value>,
    },
}
```
**API Key 解析优先级**：
1. 请求级临时覆盖（若有）
2. `auth.json` 中模型绑定密钥 `{provider}::key:{key_id}`（`resolve_api_key_for_model`；`key_id` 为空或 `"default"` 时直接使用 `{provider}` 主键），再回退对应 `provider_id` 的 `api_key`（网页搜索密钥另存为 `websearch:{engine}`）
3. 标准环境变量（`ANTHROPIC_API_KEY`、`OPENAI_API_KEY`、`GEMINI_API_KEY` / `GOOGLE_API_KEY`、`DEEPSEEK_API_KEY`、`OPENROUTER_API_KEY`）
4. `models.json` 中对应 Provider 的 `apiKey`（若以 `$` 开头则查环境变量，否则取字面量）

PRAgent 保存的模型和网页搜索 API Key，以及 MCP OAuth 令牌和客户端密钥，使用 Windows DPAPI、macOS 登录钥匙串或 Linux Secret Service。macOS/Linux 文件只保存凭据引用；仅复制这些文件不能恢复密钥。macOS 首次从另一个 PRAgent 可执行文件读取凭据时，系统可能要求授权；Linux 需要当前用户的 D-Bus 会话和已解锁的 Secret Service（如 GNOME Keyring 或 KWallet 的 Secret Service 接口）。服务不可用时，保存报错，不会改写成明文。无桌面 Linux 可通过环境变量提供 API Key。

旧版明文 API Key 仍可读取；重新保存任何 API Key，或运行 `pragent-cli auth migrate`，会保护 PRAgent 的 `auth.json` 中仍为明文的 API Key。旧的 MCP OAuth 令牌在刷新或重新登录时替换；旧客户端密钥请在 MCP 设置中重新保存（然后重新授权）。不要把 `PRAGENT_AGENT_DIR` 指向仍由原生 Pi 使用的配置目录：Pi 不能读取 PRAgent 的受保护凭据。文件的历史备份不在迁移范围内；手写的 `models.json` 中的字面量 `apiKey` 仍是明文，建议改用 `$环境变量名` 或在 PRAgent 设置中保存。

旧 `auth.json` 中的 `oauth` 条目会保留原样，且始终不会作为 Bearer Token 或 API Key 使用。不再需要时可用 `pragent-cli auth logout <provider>` 删除该条目。

---

## 3. 统一消息模型与流事件 (`llm/mod.rs`)

为保证 4 种协议无缝切换与 JSONL 持久化一致，Rust 内部定义严格对齐 Pi `AgentMessage` 的结构：

```rust
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "camelCase")]
pub enum AgentMessage {
    User {
        content: Vec<UserContentPart>,
        timestamp: i64,
    },
    Assistant {
        content: Vec<AssistantContentPart>,
        api: ApiProtocol,
        provider: String,
        model: String,
        usage: Option<TokenUsage>,
        stop_reason: Option<StopReason>, // "stop" | "length" | "toolUse" | "aborted" | "error"
        error_message: Option<String>,
        timestamp: i64,
    },
    ToolResult {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        content: Vec<ToolResultContentPart>,
        #[serde(rename = "isError")]
        is_error: bool,
        details: Option<serde_json::Value>, // 用于前端展示 Diff / 截断提示 / 退出码
        timestamp: i64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AssistantContentPart {
    Text { text: String },
    Thinking {
        thinking: String,
        /// Anthropic/Gemini 多轮 tool_use 回传所需的签名或加密思考状态
        #[serde(skip_serializing_if = "Option::is_none")]
        thinking_signature: Option<String>,
    },
    ToolCall {
        id: String,
        name: String,
        arguments: serde_json::Value,
    },
}
```

### 统一底层流事件 (`LlmStreamEvent`)
```rust
pub enum LlmStreamEvent {
    Start,
    TextDelta { content_index: usize, delta: String },
    ThinkingStart { content_index: usize },
    ThinkingDelta { content_index: usize, delta: String },
    ThinkingSignature { content_index: usize, signature: String },
    ToolCallStart { content_index: usize, id: String, name: String },
    ToolCallArgsDelta { content_index: usize, partial_json: String },
    ToolCallEnd { content_index: usize },
    Usage(TokenUsage), // TokenUsage 另含可选 duration_ms 与 ttft_ms
    Done { stop_reason: StopReason },
    Error { message: String, retryable: bool, retry_after_ms: Option<u64> },
    HttpError { message: String, retryable: bool, retry_after_ms: Option<u64>, status: u16 },
}
```

---

## 4. 四大 LLM 协议实现细节 (`llm/*.rs`)

### 4.1 `anthropic.rs` (`anthropic-messages`)
- **Endpoint**：`{base_url}/v1/messages`（默认使用 `x-api-key`，若 `auth_header == Some(true)` 改发 `Authorization: Bearer {api_key}`，`Some(false)` 不带鉴权头；附带 `anthropic-version: 2023-06-01` 与按需 `anthropic-beta`）。
- **Prompt Caching**：最多在 `system`、最后一个 `tool`、`messages[len - 3]`（`len >= 3`）和最后一条非 `thinking` 消息上注入 `cache_control: {"type": "ephemeral"}`；`compat.cache_ttl == "1h"` 时附带 `ttl: "1h"` 与 `anthropic-beta: extended-cache-ttl-2025-04-11`。
- **Thinking 映射**：`ThinkingLevel != Off` 且模型支持 `reasoning` 时，设置 `thinking: { type: "enabled", budget_tokens }`（需确保 `max_tokens > budget_tokens`）。
- **Signature 保留**：SSE `content_block_delta` 中的 `signature_delta` 必须保存至 `AssistantContentPart::Thinking.thinking_signature`，**在后续轮次发回 Anthropic 时必须原样带上 `thinking` + `signature` 块**，否则 API 会报 400 校验错误。
- **SSE 事件解析**：`message_start`（读 input/cache tokens）、`content_block_start`（`text` / `thinking` / `tool_use`）、`content_block_delta`（`text_delta` / `thinking_delta` / `signature_delta` / `input_json_delta`）、`message_delta`（`stop_reason` 与 output tokens）、`message_stop`、`error`。

### 4.2 `openai_chat.rs` (`openai-completions`)
- **Endpoint**：`{base_url}/chat/completions`，`Authorization: Bearer {api_key}`，`stream: true`；除非 `compat.supports_usage_in_streaming == Some(false)`，否则发送 `stream_options: { include_usage: true }`（代码中没有针对 `stream_options` 的 400 降级重试；仅在 `desktop_task` 遇 OpenRouter 强制 reasoning 时有 400 重试）。
- **Tool Calling 映射**：将 `AssistantContentPart::ToolCall` 转为 `tool_calls`；将 `AgentMessage::ToolResult` 转为 `role: "tool"`。
- **Reasoning 兼容**：解析 `reasoning_content`、`reasoning`、`thinking`、`thought`、`reasoning_details` 数组，并拆分 `delta.content` 中的 `<think>` / `<thought>` 标签；对所有启用推理的非 OpenAI 端点（`req.model.reasoning && !is_openai_endpoint`）在同轮工具续传时回传 `reasoning_content`。
- **Thinking 参数映射**：按模型 `reasoning_levels` 自定义值映射 `reasoning_effort`（含 `gpt-5` 回退 `"minimal"`、桌面任务低延迟档等）。

### 4.3 `openai_responses.rs` (`openai-responses`)
- **Endpoint**：`{base_url}/responses`。
- **Input 构造**：使用 `instructions` 传 system prompt；`input` 数组映射 `message`、`function_call`、`function_call_output` 及 `reasoning` items。
- **SSE 事件解析**：`response.output_item.added`、`response.output_item.done`、`response.output_text.delta`、`response.reasoning_summary_text.delta`、`response.reasoning_summary_text.done`、`response.reasoning_text.delta`、`response.reasoning_text.done`、`response.reasoning.delta`、`response.function_call_arguments.delta`、`response.function_call_arguments.done`、`response.completed`、`response.incomplete`、`response.failed`、`error`。

### 4.4 `gemini.rs` (`google-generative-ai`)
- **Endpoint**：`{base_url}/models/{model}:streamGenerateContent?alt=sse`（默认使用 `x-goog-api-key`，若 `auth_header == Some(true)` 改发 `Authorization: Bearer {api_key}`，`Some(false)` 不带鉴权头）。
- **请求体**：`systemInstruction`、`contents`（注意 Gemini 要求 `role` 仅 `"user"` / `"model"`，工具返回 `functionResponse` 放在 `"user"` 角色下，工具调用 `functionCall` 放在 `"model"` 角色下）、`tools: [{ functionDeclarations }]`、`generationConfig.thinkingConfig`（按 `thinkingLevel` 映射 `thinkingBudget` 或 `thinkingLevel`）。
- **Thought Signature**：Gemini 2.5/3 思考与工具调用若返回 `thoughtSignature`，同样存入 `thinking_signature` 并在后续轮次原样回传到对应 part 上！

---

## 5. Agent Loop 状态机 (`agent/runner.rs`)

严格对齐 Pi 的执行循环，支持 **单会话并发互斥 + Steering 插队 + Follow-up 排队**：

```text
[Idle]
  │ 用户发送 prompt (或触发 continue)
  ▼
[RunningTurn] ──(检查是否需 Auto-Compaction)──► [Compacting] ──► 完成后继续
  │
  ├─► 1. 线性化当前分支消息 -> 转换适配目标 Provider 格式 -> 调用 LlmProvider::stream()
  │     ├─ 收到增量 Delta -> 实时推送 Tauri Channel 给前端 + 累加当前 AssistantMessage
  │     ├─ 收到 Abort -> 标记 stop_reason="aborted"，保存部分消息，退出到 [Idle]
  │     └─ 收到可重试错误 (408/429/500/502/503/504/529/网络抖动) -> 按全局 `settings.retry` 或供应商 `retryPolicy` / `retryStatusCodes` / `retryStatusMaxRetries` 退避重试（默认最多 3 次，通知前端 Retry 状态）
  │
  │  此外循环还处理：紧急上下文溢出自动压缩重试（含 `CompactionProgress` 实时进度）、Plan Mode 审批（`PlanReviewRequested`）、工具审批（`ToolApprovalRequested`）、用户提问（`UserQuestionRequested`）、Goal / Todo / Subagent / Team / Timeline 状态更新与 Computer Use 状态事件。
  │
  ├─► 2. 落盘 AssistantMessage 到 SessionManager (JSONL append)
  │
  ├─► 3. 检查 AssistantMessage 中的 ToolCalls：
  │     ├─ 若无 ToolCalls：
  │     │    ├─ 检查 FollowUpQueue 是否有消息 -> 若有，弹出作为下一条 UserMessage，回到步骤 1
  │     │    └─ 否则结束 Run -> [Idle]
  │     │
  │     └─ 若有 ToolCalls（按顺序逐个执行）：
  │          ├─ 执行工具 i（实时通过 Channel 推送 ToolOutputDelta）
  │          ├─ 落盘 ToolResult 到 SessionManager
  │          ├─ ★ 检查 SteeringQueue 是否有新消息！
  │          │    ├─ 若有 Steering 消息：
  │          │    │    ├─ 对尚未执行的剩余 ToolCalls (i+1..N) 生成 is_error=true 的 "Skipped due to queued user message." ToolResult 落盘（保证工具调用/结果配对合法！）
  │          │    │    ├─ 弹出所有 Steering 消息追加为 UserMessage 落盘
  │          │    │    └─ 立即跳回步骤 1 开始下一轮 LLM 请求
  │          └─ 全部工具执行完 -> 回到步骤 1 继续让 LLM 总结或发起下一批工具
```

### 关键细节说明
- **为什么未执行的 ToolCalls 必须补 `Skipped` ToolResult？**：Anthropic、OpenAI、Gemini 均强制要求每个 `tool_use` / `tool_call` 后紧跟对应 ID 的 `tool_result`。Steering 插队跳过剩余工具时补齐错误结果，是保证后续上下文永远不会报 API 400 的铁律。
- **Steering 与 Follow-up 队列操作**：
  - 当 Agent 正在运行时，用户在前端输入框正常发送默认走 `steer`（也可按快捷键如 `Alt+Enter` 或点击下拉选择 `Follow-up`）。
  - 前端 `QueueBanner` 展示当前排队消息，支持用户在触发前撤回/编辑回输入框。
