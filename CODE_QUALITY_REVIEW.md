# PRAgent 代码质量深度审查报告

> 审查日期：2026-11-26  
> 审查对象：`E:\PRAgent`（Tauri 2 + React 19 + Rust 桌面 Coding Agent）  
> 审查方式：只读审查，未修改任何源码；结合 6 个专项审查代理与人工主链路复核  
> 参考文档：`docs/00-OVERVIEW-AND-ROADMAP.md`、`docs/01-BACKEND-CORE-AND-PROVIDERS.md`、`docs/02-TOOLS-SESSION-COMPACTION.md`、`docs/03-TAURI-IPC-AND-PTY.md`、`docs/04-FRONTEND-DSH-UI-SPEC.md`

---

## 1. 执行摘要

### 1.1 总体结论

这是一个**功能覆盖相当完整、架构分层清晰**的桌面 Agent：Rust 侧有独立的 Agent Loop、4 套 LLM 协议适配器、JSONL 树状会话、压缩、Goal Mode、工具与 PTY；前端有完整的聊天、工具卡片、设置、文件树、终端与会话树界面。工程上也有 CI 矩阵、原子写、路径 canonicalize、严格 TypeScript 等明显用心之处。

但本次审查发现了**核心契约级问题**：

> **实现使用了 `~/.pragent` / `PRAGENT_AGENT_DIR` / `.pragent`，而设计文档明确要求 `~/.pi/agent` / `PI_CODING_AGENT_DIR` / `.pi`。这意味着“与原生 Pi 数据无缝互通”的核心目标实际上不成立。**
>
> 同时，`auth.json` 在 Windows 上使用 DPAPI 密文，原生 Pi 无法读取；解密失败还会把内存中的密钥清空，下一次保存时永久覆盖原密文。

此外，**当前 CI 的 Rust 门禁实际是红的**：`cargo clippy --all-targets -- -D warnings` 在 `gemini.rs:167` 直接失败；E2E 的 steer/followup 用例存在稳定可复现的时序竞态；`cargo fmt --check` 有大量差异。按现状不能认为“CI 通过”。

### 1.2 问题统计

| 严重度 | 数量 | 说明 |
|---|---:|---|
| P0 | 1 | 核心产品契约不成立，需先决策再发版 |
| P1 | 14 | 安全、数据丢失、首启不可用、CI 红灯、明显性能退化 |
| P2 | 40 | 特定场景的正确性、安全加固、性能与协议兼容问题 |
| P3 | 21 | 可维护性、可访问性、清理项与工程细节 |

### 1.3 发布判断

**不建议按当前文档宣称的“Pi 100% 兼容”对外发布。** 至少应先处理：

1. P0-1 的路径/环境变量契约；
2. P1-1/P1-2 的凭据数据丢失风险；
3. P1-3 的全新安装无模型问题；
4. P1-4 的 CI 红灯；
5. P1-5/P1-6/P1-7/P1-8 的安全与资源边界问题；
6. P1-9/P1-10/P1-11/P1-12 的核心交互可靠性问题。

---

## 2. 审查范围与方法

### 2.1 覆盖范围

- **Rust 后端**：`src-tauri/src/agent/*`、`session/*`、`llm/*`、`tools/*`、`workspace/*`、`terminal/*`、`config/*`、`commands/*`、`cli/mod.rs`、`lib.rs`、`main.rs`、`error.rs`、`bin/cli.rs`。
- **前端**：`src/App.tsx`、`main.tsx`、5 个 Zustand store、`src/lib/*`、`src/types/ipc.ts`、`components/chat/*`、`components/layout/*`、`components/settings/*`、`components/tools/*`、`components/tree/*`、`components/workbench/*`、样式文件。
- **测试与工程化**：`tests/frontend.test.ts`、`src-tauri/tests/e2e_agent.rs`、`.github/workflows/ci.yml`、`package.json`、`tsconfig.json`、`vite.config.ts`、`Cargo.toml`、`tauri.conf.json`、`capabilities/default.json`。
- **文档与实现对照**：重点核对 `docs/00` 的兼容目标、`docs/01` 的配置与凭据规范、`docs/02` 的会话/工具规范、`docs/03` 的 IPC/PTY 契约。

### 2.2 实际执行的检查

| 命令 | 结果 | 关键信息 |
|---|---|---|
| `pnpm lint`（`tsc --noEmit`） | 通过，exit 0 | 约 2.7s，无类型错误 |
| `pnpm test` | 通过，8/8 | 约 0.44s，仅覆盖工具函数与契约检查 |
| `pnpm build` | 通过，exit 0 | 约 8.6s；`dist` 11.38 MB / 367 文件；有 >500 kB chunk 警告 |
| `cargo check --all-targets` | 通过，exit 0 | 约 13.7s，0 warning |
| `cargo clippy --all-targets -- -D warnings` | **失败，exit 1** | `src-tauri/src/llm/gemini.rs:167` `collapsible_if`，CI 将在此步中断 |
| `cargo test` | **失败，exit 101** | lib 20 pass；e2e 8 pass / 1 fail；失败用例见 P1-4 |
| 单独复跑 `e2e_steer_and_followup_queues_and_skip_pairing` | **可复现失败** | 3 次中 2 次失败；另一轮循环第 1 次失败；断言 `e2e_agent.rs:573` |
| `cargo fmt --check` | **失败，exit 1** | 输出约 2632 行 diff，涉及多个源文件 |
| `pnpm audit --prod` | **1 个低危漏洞** | `katex <0.18.2`：GHSA-238p-pmpm-9mq7 |
| `pnpm outdated` | 10 个过期依赖 | 包括 vite 6→8、TypeScript 5.9→7 等（非立即风险） |

> 说明：本次审查未调用真实 LLM 服务；LLM 协议层结论基于本机 `reqwest 0.12.28`、`eventsource-stream 0.2.3`、`image 0.25.10`、`portable-pty 0.8.1` 源码与 Google/Anthropic/OpenAI 公开协议字段核对。涉及第三方服务最终行为的条目已在正文标注“待验证”。

---

## 3. P0：核心契约问题

### P0-1 Pi 数据目录与环境变量全链路不兼容

**位置**
- `src-tauri/src/config/paths.rs:19-30,38`
- `docs/00-OVERVIEW-AND-ROADMAP.md:5`
- `docs/01-BACKEND-CORE-AND-PROVIDERS.md:7-10`

**证据**

```rust
// paths.rs
if let Ok(custom) = std::env::var("PRAGENT_AGENT_DIR") { ... }
let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
Self { agent_dir: home.join(".pragent") }
...
pub fn project_dir(&self, cwd: &Path) -> PathBuf { cwd.join(".pragent") }
```

设计文档写的是：

```text
若环境变量 PI_CODING_AGENT_DIR 非空，使用其路径；
否则默认 dirs::home_dir().join(".pi").join("agent")；
项目级目录是 <cwd>/.pi/。
```

**影响**
- 已有 Pi 用户的 `settings.json`、`models.json`、`auth.json`、`sessions/`、`skills/`、`prompts/` 全部不会被读取，首次启动等价于空配置。
- PRAgent 写入的会话、配置原生 Pi 也看不到，所谓“JSONL 树状会话 / Skills / Prompt Templates 无缝互通”不成立。
- 若这是有意避免与真实 Pi 冲突而改名为 `.pragent`，则必须同步修改 `docs/00`、`docs/01` 与产品对外描述；否则这是实现与规格的直接冲突。

**修复建议**
1. 默认路径改为 `~/.pi/agent`，项目级改为 `<cwd>/.pi`；
2. 优先读取 `PI_CODING_AGENT_DIR`；保留 `PRAGENT_AGENT_DIR` 作为旧版本兼容别名；
3. 启动时检测 `~/.pragent` 并提示/迁移到 `~/.pi/agent`；
4. 增加一个集成测试：用与原生 Pi 相同的目录结构创建配置，确认可读可写。

---

## 4. P1：高优先级问题

### P1-1 `auth.json` 使用 DPAPI 密文，破坏 Pi 互通且有密钥永久丢失风险

**位置**
- `src-tauri/src/config/auth.rs:124-155,224-247`
- `docs/01-BACKEND-CORE-AND-PROVIDERS.md:14,127`

**证据**

```rust
fn protect_secret_for_disk(raw: &str) -> AppResult<String> {
    #[cfg(windows)]
    if let Some(protected) = dpapi::protect(raw) { return Ok(protected); }
    ...
}
fn unprotect_secret_from_disk(stored: &str) -> String {
    if !stored.starts_with(DPAPI_PREFIX) { return stored.to_string(); }
    ...
    tracing::warn!("Failed to decrypt DPAPI credential entry; secret cleared in memory.");
    String::new()   // 失败返回空串
}
```

**影响**
1. `auth.json` 中写的是 `dpapi:v1:...`，原生 Pi/Node 无法解密，读取到的是密文，认证必然失败；
2. 换用户、换机器、漫游配置或 DPAPI 损坏后，`load` 把密钥清空；下一次任何 `AuthStore::save`（改任一 provider、OAuth 登录、refresh）都会把该 provider 的密文永久替换成空串；
3. 文档明确要求 auth.json 保持 Pi 结构、Unix 0600、Windows 默认用户权限，当前实现与文档不一致。

**修复建议**
- 优先恢复为 Pi 明文结构；Unix 使用 0600，Windows 依赖用户目录 ACL；
- 若必须加密，使用独立 sidecar 或系统钥匙串，不要把加密后的值写进 Pi 的 `auth.json`；
- `unprotect` 失败必须返回错误并禁止保存空密钥，至少先写 `.bak`。

### P1-2 OAuth 登录在 auth.json 解析失败时整份覆盖，清空所有已有凭据

**位置**
- `src-tauri/src/config/oauth.rs:237-249`
- `src-tauri/src/config/auth.rs:224-247`

**证据**

```rust
let mut store = AuthStore::load(auth_path).unwrap_or_default();
store.entries.insert(params.provider_id.clone(), AuthCredential::Oauth { ... });
store.save(auth_path)?;
```

`AuthStore::save` 会序列化整个 `entries`，不是单键写入。

**影响**
`auth.json` 只要有一个未知 `type`（例如原生 Pi 新版本新增的 provider 类型）或语法错误，用户登录 provider X 时 `unwrap_or_default()` 得到空 store，写回后 A/B/C 的 key 全部永久丢失。

**修复建议**
- `AuthStore::load(auth_path)?` 失败时中止并提示，不要用空 store 继续；
- 保存时按 `serde_json::Value` 只替换目标 provider；
- 写前保留 `.bak`，并提供恢复入口。

### P1-3 缺少内置默认 Provider/Model 注册表，全新安装无模型可用

**位置**
- `src-tauri/src/config/models.rs:209-249`
- `src-tauri/src/lib.rs:444-452`（测试 `test_no_builtin_providers_by_default` 反而断言“无内置”）
- `docs/01-BACKEND-CORE-AND-PROVIDERS.md:111-117`

**证据**

```rust
let mut list: Vec<ResolvedProvider> = custom.providers.iter().map(...).collect();
...
is_builtin: false,
```

**影响**
- 没有 `models.json` 的新用户得到 `resolvedProviders = []`；
- `session_create` 创建空 provider/model，首次发消息才报“尚未配置模型供应商”；
- 设置页 `/models` 也没有任何可选项，与文档承诺的 anthropic/openai/google/deepseek/openrouter/ollama 内置预设不符。

**修复建议**
- 实现 `builtin_providers()`，先内置再叠加 `models.json` 覆盖，`is_builtin = true`；
- 保留自定义 provider 的现有合并逻辑；
- 删除/反转 `test_no_builtin_providers_by_default`，改成“默认注册表包含 6 个 provider”。

### P1-4 CI 质量门禁实际不可信：clippy 红灯、E2E 竞态、fmt 失败

**位置**
- `.github/workflows/ci.yml:60`（`cargo clippy ... -D warnings`）
- `src-tauri/src/llm/gemini.rs:167`
- `src-tauri/tests/e2e_agent.rs:541-573`
- 整个 `src-tauri/src` 的格式化状态

**证据**

```text
error: this `if` statement can be collapsed
  --> src\llm\gemini.rs:167:25
   = note: `-D clippy::collapsible-if` implied by `-D warnings`
error: could not compile `pragent` (lib) due to 1 previous error
```

E2E 失败：

```text
panicked at tests\e2e_agent.rs:573:5:
second tool call should be skipped on steer
```

原因：测试在收到 `ToolExecStart` 后才把 steering 入队，而 `write` 工具瞬间完成，runner 已经检查过队列；第二次工具调用照常执行。这是测试同步点问题，同时暴露“快速工具下 steering 不能保证拦下后续工具”的语义窗口。

**影响**
- CI 的 Rust job 会在 clippy 步骤直接失败，后续 `cargo test` 不会执行；
- E2E 随机失败让回归信号不可信，且失败后临时目录不会清理；
- `cargo fmt --check` 失败说明代码风格未统一（CI 目前未检查 fmt，但本地/未来门禁会踩雷）。

**修复建议**
1. 折叠 `gemini.rs:167` 的嵌套 `if`，先让 clippy 变绿；
2. E2E 改为在 `ToolExecStart` 之前/通过可控 mock 延迟注入 steering，或把断言改成“第二个工具未开始”而非文件不存在；
3. 全仓执行 `cargo fmt` 并在 CI 增加 `cargo fmt --check`；
4. 给 E2E 加 `timeout-minutes`，失败时保留/清理临时目录。

### P1-5 bash 实时输出通道无界：10MB 只保护模型侧，不保护前端/Channel

**位置**
- `src-tauri/src/tools/bash.rs:143,188-198`
- `src-tauri/src/agent/runner.rs:836`
- `src/stores/useSessionStore.ts:1029-1041`

**证据**

```rust
// bash.rs：buffer 有 10MB 上限，但每个 4KB 分片仍无条件发送
if guard.len() < MAX_IN_MEMORY_BYTES { ... }
if let Some(ref sender) = tx {
    let chunk = String::from_utf8_lossy(slice).to_string();
    let _ = sender.send(("stdout".to_string(), chunk)); // 无背压、无总量上限
}
```

```ts
// useSessionStore.ts
output: existing.output + ev.chunk, // React state 无上限拼接
```

**影响**
- `timeout` 是可选参数，runner 没有默认工具级超时；
- 模型执行 `yes`、`ping -t`、持续输出的构建/测试命令时，4KB 分片经 `unbounded_channel` 进入 Tauri Channel，前端 `liveTools.output` 线性增长；
- 结果是主进程/WebView 内存暴涨、UI 冻结或崩溃；10MB buffer 完全不保护这条链路。

**修复建议**
- `output_tx` 改为 bounded + `try_send`，满时丢弃并标记截断；
- 实时流总量封顶（如 1–2MB），前端只保留最后 N KB；
- 为 bash 工具增加默认超时（如 120s），允许显式 `timeout` 覆盖；
- 读取线程对输出进行限速/合并，避免每 4KB 一次 IPC。

### P1-6 原子替换丢失原文件权限、ACL 与可执行位

**位置**
- `src-tauri/src/config/mod.rs:39-83`
- `src-tauri/src/tools/write.rs:88`
- `src-tauri/src/tools/edit.rs:151`

**证据**

```rust
// 临时文件固定 0644/0600，之后直接 rename
opts.write(true).create_new(true);
opts.mode(if _private_mode { 0o600 } else { 0o644 });
...
std::fs::rename(&tmp_path, path)
```

**影响**
- Unix 上编辑 `0600` 的 `.env`/密钥文件后变成 `0644`，同机其他用户可读；
- 编辑 `0755` 的 git hook、部署脚本后丢失可执行位；
- `0444` 只读文件也会因 rename 被替换；
- Windows 上新文件继承目录 ACL，原文件显式 ACL/属性丢失。

**修复建议**
- rename 前用 `fs::metadata(path)?.permissions()` 复制 mode（Unix）；
- Windows 复制 DACL（或至少 ReadOnly 属性）；
- 无法保留时明确报错，而不是静默替换。

### P1-7 模型探测接口可把已保存 API Key 发送到任意 `base_url`

**位置**
- `src-tauri/src/commands/config_cmd.rs:147-163,166-174,290-313`

**证据**

```rust
fn resolve_key_for_probe(api_key: Option<String>, provider_id: Option<&str>) -> (Option<String>, String) {
    if let Some(k) = api_key... { return (Some(k), "input"); }
    if let Some(pid) = provider_id... {
        let auth = AuthStore::load(&paths.auth_path()).unwrap_or_default();
        if let Some((k, src)) = auth.resolve_api_key(pid, &models_cfg) {
            return (Some(k), src.to_string());
        }
    }
    ...
}

pub async fn config_fetch_models(base_url: String, ...) {
    let (resolved_key, _) = resolve_key_for_probe(api_key, provider_id.as_deref());
    let (status, body_text, _) = probe_models_endpoint(&base_url, api, resolved_key.as_deref()).await?;
```

`config_test_provider` 同样使用 `resolve_key_for_probe` + 前端传入的 `effective_url`。

**影响**
任何能调用 `config_fetch_models`/`config_test_provider` 的渲染进程代码，都可以传 `base_url=https://attacker.example` 和 `provider_id=<已保存 provider>`，让后端把该 provider 的 API Key 以 Bearer/x-api-key 形式发到攻击者服务器。虽然当前应用没有明显远程 XSS，但这属于把“用户点测试”变成“凭据外带”的高危信任边界。

**修复建议**
- 探测时只允许使用本次输入中显式提供的 key，或只允许 URL 与已保存 provider 的 `base_url` 同源；
- 对保存过的 key 做二次确认；
- 后端维护 provider base_url 白名单，禁止把 stored secret 发给任意 URL；
- 记录/限制探测调用频率。

### P1-8 git diff 跟随符号链接读取工作区外文件（打开工作区即自动触发）

**位置**
- `src-tauri/src/workspace/git.rs:89,100-118,164-208`
- `src/stores/useWorkspaceStore.ts:38-39,88-99`

**证据**

```rust
let full = canon_root.join(&rel_repo_path);
...
let (hunks, added, removed) = compute_file_diff(&canon_root, &rel_repo_path, &code);
...
fn read_text_capped(path: &Path) -> Option<String> {
    let f = std::fs::File::open(path).ok()?; // 跟随 symlink
    ...
}
```

`setCwd` 会自动 `refreshTree` + `refreshGitDiff`。

**影响**
恶意仓库放入 `leak -> /home/u/.ssh/id_rsa`（Windows 启用 symlink 时同理），用户仅打开工作区，Diff 面板就把工作区外文本作为 hunk 展示并经 IPC 进入前端。read/ls/grep 统一使用的 `ensure_within_workspace` 在这里被绕过。

**修复建议**
- 读取前 `canonicalize` 并强制 `starts_with(canon_root)`；
- 直接跳过 symlink，或明确只读其 link 文本；
- 限制变更文件数量与每文件 `git show` 超时。

### P1-9 中断/异常结束时，排队中的 steering / follow-up 用户消息被静默丢弃

**位置**
- `src-tauri/src/agent/runner.rs:288-290,355-357,555-557,621-631,825-828`
- `src-tauri/src/commands/agent_cmd.rs:58-91`
- `src/stores/useSessionStore.ts:94-113`

**证据**

```rust
// agent_cmd.rs：运行中消息只进入 handle.queues
if queue_mode == "followUp" { guard.follow_up.push_back(item); } else { guard.steering.push_back(item); }
...
// runner.rs：取消路径直接返回，不 drain 队列
if handle.cancel.is_cancelled() { return Ok(true); }
...
state.active_runs.remove_if(&session_id, |_, existing| existing.run_id == run_id);
```

**影响**
用户在运行中输入 steer/follow-up（含图片）后点停止、或 run 因错误结束，这些消息既不入库也不回填输入框，直接消失；正常结束的极窄窗口（`pop_follow_up` 返回 None 到 `remove_if` 之间）也可能丢。

**修复建议**
- run 结束/取消路径统一 re-drain 队列，把剩余 `QueuedInput` 落盘为 User 消息或通过 `RunFinished` 回传前端；
- 确保在 `active_runs.remove_if` 之前完成；
- 前端 `runFinished` 不要无条件清空队列，先处理后端回传的剩余项。

### P1-10 运行中删除会话：文件被删后 run 仍继续 append，重建无 header 的孤儿 JSONL

**位置**
- `src-tauri/src/commands/session_cmd.rs:524-545`
- `src-tauri/src/session/manager.rs:260-270`

**证据**

```rust
// session_delete：取消 active run、移除内存会话、删除文件
for sid in keys {
    if let Some(handle) = state.active_runs.get(&sid) { handle.cancel.cancel(); }
    state.sessions.remove(&sid);
}
if p.exists() { std::fs::remove_file(p)?; } // 无条件删除
```

```rust
// manager.rs：append 会 create(true).append(true) 重新创建文件
OpenOptions::new().create(true).append(true).open(&self.file_path)?;
```

**影响**
- run 任务仍持有 `Arc<SessionManager>`，删除后继续写会把文件重新创建成**首行不是 session header**的非法 JSONL；
- `list_sessions` 解析首行失败会隐藏该会话，但磁盘留下脏文件；
- `try_lock` 只是 best-effort，若删除瞬间 run 正持锁 append，该 sid 不会进 `keys`，内存中的 Arc 未被移除、文件却被删，之后该会话仍可被 prompt 并写坏文件。

**修复建议**
- 删除前检查 `is_running`，有 run 则拒绝删除或先等待 run 结束；
- 不要用 `try_lock` 决定内存移除；
- 在删除前获取并等待运行句柄结束。

### P1-11 会话打开/新建存在竞态，旧请求可覆盖当前会话并切错 workspace

**位置**
- `src/stores/useSessionStore.ts:301-343`
- `src/components/layout/LeftSidebar.tsx:209-215`
- `src/App.tsx:50-63`

**证据**

```ts
// createNewSession 从不递增 openSessionSeq
const loaded = await api.sessionCreate(...);
set({ current: loaded, ... });

// openSession
const reqSeq = ++openSessionSeq;
const loaded = await api.sessionLoad(sessionPath);
if (reqSeq !== openSessionSeq) return loaded; // 过期请求仍把 loaded 返回给调用方
```

**影响**
- 快速点击会话 A 再点“新建会话”时，A 的响应晚到会把当前会话切回 A；
- 快速点 A、B 时，B 先到、A 后到，A 的调用方仍会 `setCwd(loaded.cwd)`，出现“当前会话 B + 文件树/终端/git 显示 A 工作区”；
- CLI `--session` 启动、Composer `/resume` 直接调用 `openSession` 后没有同步 workspace cwd。

**修复建议**
- 把 `openSession/createNewSession/forkFrom/switchBranch` 统一为带请求序号的“切换会话事务”；
- 过期请求返回 `null`，调用方忽略；
- `openSession` 内部统一 `useWorkspaceStore.getState().setCwd(loaded.cwd)`。

### P1-12 GUI 带 CLI 参数启动时 `resumeQuery: null` 会触发 `.trim()` 异常

**位置**
- `src/App.tsx:80`
- `src-tauri/src/cli/mod.rs:106-113`
- `src/types/ipc.ts:198-210`

**证据**

```ts
} else if (startupOpts?.resumeQuery !== undefined) {
  const q = startupOpts.resumeQuery.trim().toLowerCase();
```

`CliStartupOptions` 的 `resume_query: Option<String>` 没有 `skip_serializing_if`，`None` 会序列化为 `"resumeQuery": null`；`null !== undefined` 为真。

**影响**
只要 GUI 带任一 CLI 参数启动（例如 `pragent --cwd E:\repo`），`resumeQuery` 为 null，启动引导阶段抛 `TypeError: Cannot read properties of null (reading 'trim')`，可能直接进入错误界面。

**修复建议**
- 改为 `if (startupOpts?.resumeQuery != null)`；
- 或在 Rust 侧 `#[serde(skip_serializing_if = "Option::is_none")]`；
- 增加 App 启动的单元/集成测试覆盖 `resumeQuery: null`。

### P1-13 长会话没有虚拟化，流式文本每个 token 重新解析整段 Markdown

**位置**
- `src/components/chat/ChatView.tsx:386-400`
- `src/components/chat/ChatView.tsx:44-95`
- `src/components/chat/MarkdownRenderer.tsx:27-98`
- `src/stores/useSessionStore.ts:855-876`

**证据**

```tsx
{entries.map((entry, idx) => (
  <MessageBubble key={entry.id} ... />
))}
```

流式部分每收到一个 `textDelta` 就创建新的 `parts` 数组并触发 `StreamingTurnSection` 重渲染，`ReactMarkdown` 每次重新分词、解析整段累计文本。

**影响**
- 历史消息全部常驻 DOM，长会话（数百到数千条）打开/滚动明显掉帧；
- 单条长回复的流式渲染是 O(n²) 解析，CPU 与输入延迟随文本增长；
- 这是文档中“长会话滚动性能”验收项的直接风险。

**修复建议**
- 消息列表窗口化（react-window/react-virtuoso 或自研窗口）；
- 流式阶段用纯文本/节流 Markdown（50–100ms）；
- 已完成消息的 Markdown 结果做 memo 缓存。

### P1-14 Gemini 3 流式 functionCall 丢弃官方 `id`、忽略 `partialArgs`

**位置**
- `src-tauri/src/llm/gemini.rs:212-233,334-363`

**证据**

```rust
let id = format!("gemini_call_{}", uuid::Uuid::new_v4());
tx.send(ToolCallStart { content_index: idx, id, name });
tx.send(ToolCallArgsDelta { ... });
tx.send(ToolCallEnd { content_index: idx });
```

`functionResponse` 只写 `{name, response}`，没有回传原 `id`。

**影响**
Gemini 3 每个 functionCall 都有唯一 id，官方要求 `functionResponse` 回传同一 id；当前随机 UUID 且不回传，导致并行调用/同名调用无法配对。若 Gemini 3 以 `partialArgs`/`willContinue` 分片，当前会把每个分片当成独立工具调用，造成重复调用、空参数或 JSON 拼接错误。

**修复建议**
- 读取并持久化 `functionCall.id`；
- 按 call 累积 `partialArgs`，只在 `willContinue=false` 时发 `ToolCallEnd`；
- `functionResponse` 回传原 id，旧版无 id 再退回 name+顺序。

---

## 5. P2：重要问题

### 5.1 会话与数据一致性

| ID | 问题 | 位置 | 影响与修复 |
|---|---|---|---|
| P2-1 | `session_switch_branch` 在不生成分支摘要时只改内存 `active_leaf_id`，不落盘 | `commands/session_cmd.rs:216-305`、`session/manager.rs:174-223` | 重启/重新打开会话后 `active_leaf_id` 回退到文件最后一行，用户选择的分支丢失。建议在切换时追加一个 `SessionInfo`/leaf 标记，或明确禁止“纯查看切换”持久化。 |
| P2-2 | `session_load` 未限制 sessions 目录，可加载任意 `.jsonl` 并随后 append；`session_export_html` 可写任意 `.html`；`config_save_settings` 可按任意 cwd 写 `.pragent/settings.json` | `commands/session_cmd.rs:153-181,470-496`、`commands/config_cmd.rs:33-49` | 与 `session_delete:507-521` 已有的 canonicalize + `starts_with(sessions_dir)` 校验不一致。建议统一做目录白名单，导出路径限定用户选择目录。 |
| P2-3 | `SessionPayload::Unknown` 用 `#[serde(other)]` unit variant，fork 复制时原自定义字段全部丢失 | `session/schema.rs:98-100`、`session/manager.rs:699-709` | 与 docs/02 §2.2 要求“按 Value 保留 id/parentId 链路”相反。建议增加 `Custom(serde_json::Value)` 透传分支。 |
| P2-4 | `open()` 跳过损坏 JSONL 行导致 parentId 链断裂，后续历史被静默截断 | `session/manager.rs:194-214,276-295` | 中间一行损坏即从 leaf 回溯中断，UI 只表现为会话变短。建议保留 id/parentId 骨架降级为 Unknown，或显式告警。 |
| P2-5 | 分支摘要/手动压缩在 await LLM 期间释放锁且不阻止新 run | `commands/session_cmd.rs:216-305,444-458` | 摘要期间用户可跑完一整轮，提交时把 leaf 拉回祖先，新消息变为非活跃分支；建议加“操作中”占位 + leaf CAS 校验。 |
| P2-6 | `agent_run_inline_bash` 先移除 active handle 再落盘 `BashExecution` | `commands/agent_cmd.rs:444-523` | 新 prompt 可插队先追加 User 消息，造成上下文/展示顺序颠倒。建议先 append 再释放句柄。 |
| P2-7 | 压缩后估算忽略 compaction 边界，可能重复触发压缩 | `agent/runner.rs:482-486`、`session/manager.rs:842-862` | runner 弃用 `context_build.estimated_tokens` 自己重算，保留段里的压缩前 usage 仍是旧大值。建议直接使用 build_context 的结果。 |

### 5.2 工具、工作区与安全加固

| ID | 问题 | 位置 | 影响与修复 |
|---|---|---|---|
| P2-8 | bash 的“Full output saved”实际只保存前 10MB 头部，不是尾部 | `tools/bash.rs:188-193,275-277,334-368` | 编译/安装日志超过 10MB 时，真正的尾部报错被丢掉，落盘文件也是头部。建议维护尾部窗口 + 边读边写全量文件。 |
| P2-9 | workspace 文件树不使用 `ignore::WalkBuilder`，硬编码只过滤 5 个目录，且无节点上限 | `workspace/mod.rs:108-181`、docs/03:96 | 打开 `.venv`/`vendor`/`.next`/`Pods` 等大目录时整棵 JSON 化，10 万节点级 IPC 卡死。建议 WalkBuilder + 总节点上限 + 懒加载。 |
| P2-10 | read 图片解码无显式 `image::Limits`，且在 async fn 内同步解码；解码失败回退原始最多 20MB | `tools/read.rs:21-43,175-206` | 1–5MB 的 11000×11000 PNG 可触发约 500MB 分配 + 多秒 Lanczos CPU，阻塞 tokio worker；decode 失败时绕过 3.5MB 上限。建议 `Limits { max_alloc: 64MB, max_image_width/height }` + `spawn_blocking`。 |
| P2-11 | edit 模糊匹配 O(文件行数 × oldText 行数) 且每行分配字符串 | `tools/edit.rs:207-235` | 10MB/20 万行文件配 1000 行 oldText 可产生约 2 亿次比较。建议限制输入大小或使用更高效的匹配。 |
| P2-12 | PTY 在 Unix 关闭只杀 shell 本身，不杀进程组 | `terminal/pty.rs:185-190` | `node server &`、`npm run dev` 等子进程残留。建议 `kill(-pid)` 或 Job Object。 |
| P2-13 | grep/find/ls 先全量收集后截断，百万级目录无内存/时长上限 | `tools/grep.rs:221-262`、`tools/find.rs:168-224`、`tools/ls.rs:58-94` | 建议边遍历边截断。 |
| P2-14 | bash 临时文件永不清理，每次截断留下 ≤10MB `pi-bash-*.log` | `tools/bash.rs:350-363` | 长会话累积占盘；建议按时间/数量清理或改为会话级临时目录。 |

### 5.3 LLM 协议与网络

| ID | 问题 | 位置 | 影响与修复 |
|---|---|---|---|
| P2-15 | 跨供应商切换会把别家的 thinking signature 原样发给 Anthropic/Gemini | `llm/anthropic.rs:381-397`、`llm/gemini.rs:286-307`、`llm/mod.rs:140-152` | `AgentMessage::Assistant.api` 被 `..` 忽略；会话从 Gemini 切到 Anthropic 会因 invalid signature 400。建议按 `msg.api` 只回传本协议生成的 Thinking。 |
| P2-16 | OpenAI Responses 完全丢弃 reasoning item，未请求 `encrypted_content` | `llm/openai_responses.rs:306-337,362-368` | GPT-5/o 系列多轮工具调用丢失 reasoning 上下文；`store:false` 后更无法重放。建议捕获并回传 reasoning item。 |
| P2-17 | OpenAI Responses 的 `function_call_output` 图片被替换成 `[Image: ...]` 文本 | `llm/openai_responses.rs:343-357` | `read` 工具返回的图片在 Responses 协议下模型看不到。建议输出 `input_image` data URL 数组。 |
| P2-18 | OpenAI Responses 默认 `store=true`，含源码的响应会被服务端留存 | `llm/openai_responses.rs:397-407` | 桌面 Coding Agent 的隐私风险；代码未使用 `previous_response_id`，存储无收益。建议默认显式 `store:false`。 |
| P2-19 | OpenAI Chat 工具增量在缺少 `index` 时全部落到 `tc_pos=0`，多个工具会合并 | `llm/openai_chat.rs:231-237` | 部分 OpenAI 兼容网关不带 index；多个工具调用会串参数。建议按 id/顺序兜底分配 index。 |
| P2-20 | OpenAI Chat 官方推理模型默认 `max_tokens` 字段错误 | `llm/openai_chat.rs:428-439` | o1/o3/gpt-5 Chat Completions 要求 `max_completion_tokens`，否则 400；GUI 无 compat 控件无法修复。建议对推理系列自动切换。 |
| P2-21 | Anthropic 只依赖 `event:` 字段，缺失时全部事件被静默丢弃 | `llm/anthropic.rs:124` | 只发 `data: {"type":...}` 的兼容网关会解析不到。建议回退到 `data.type`。 |
| P2-22 | 流内错误 retryable 分类过窄：缺 `api_error`/`timeout_error`/`server_error` | `llm/anthropic.rs:256-257`、`llm/openai_chat.rs:139-143`、`llm/openai_responses.rs:267-271` | 瞬时 5xx/超时被当不可重试。建议联合判断 type/code/status。 |
| P2-23 | finish_reason 把安全拦截/拒答映射为正常 Stop | `llm/gemini.rs:242-246`、`llm/openai_chat.rs:173-183`、`llm/anthropic.rs:220-224` | `SAFETY`/`content_filter`/`refusal` 显示为成功空回复。建议新增 `StopReason::Error/Refusal` 或发不可重试错误。 |
| P2-24 | `read_timeout(120s)` 是每次读超时，隐藏 reasoning 阶段可能 >120s 无字节 | `llm/registry.rs:16-20` | 触发 Http error 后 runner 整体重试，可能重复计费。建议改为可配置 idle timeout（600s 或 provider 级）。 |
| P2-25 | `Retry-After` 可绕过 `max_delay_ms` 上限且无 jitter | `agent/runner.rs:706-708`、`llm/mod.rs:244-250` | 服务器返回 `3600` 会睡 1 小时；多客户端同时重试。建议 `min(max_delay_ms)` + 全抖动 + HTTP-date。 |
| P2-26 | 四适配器都未检查 `Content-Type`，200 + 非 SSE 错误体会被当 SSE 重试 | `llm/openai_chat.rs:85-130`、`anthropic.rs:87-122`、`openai_responses.rs:80-112`、`gemini.rs:91-125` | 网关返回 HTML/JSON 错误页时误报 “terminated unexpectedly”。建议先按 Content-Type 分类。 |
| P2-27 | `find_resolved_model` 对未登记 model 的 fallback 把 provider 级 `headers` 置空 | `config/models.rs:311-327` | OpenRouter 等依赖自定义头的 provider 鉴权失败。建议 fallback 保留 provider headers。 |
| P2-28 | `enabledModels` 设置未在生产代码生效 | `config/models.rs:381-408` | `is_model_enabled` 只有测试调用，设置形同虚设。建议在选择模型/过滤列表处统一使用。 |

### 5.4 前端与交互

| ID | 问题 | 位置 | 影响与修复 |
|---|---|---|---|
| P2-29 | 后端 `AppError` 序列化为 `{code,message}`，前端多处 `String(e)` 得到 `[object Object]` | `error.rs:73-84`、`useSessionStore.ts:466-490,625,715,781`、`Composer.tsx:711` 等 | 所有会话/审批命令错误丢失具体 message。建议统一 `getErrorMessage(e) = e?.message ?? String(e)`，或 Rust 端序列化为字符串。 |
| P2-30 | 运行中重新打开同一会话，乐观 user 消息与磁盘真实消息重复显示 | `useSessionStore.ts:127-147,567-586`、`runner.rs:331-335` | 临时 `pending-${Date.now()}` 与真实 entry id 不同，`mergePendingEntries` 只按 id 去重。建议按 `(role, text, images)` 或服务端 entry id 去重。 |
| P2-31 | 配置刷新无请求序号，保存基于旧 bundle 快照，可能互相覆盖 | `useConfigStore.ts:27-37`、`SettingsModal.tsx:80-90`、`ModelsSettings.tsx:95-125` | 并发 setCwd/saveSettings/saveModels 时旧响应覆盖新值；连续保存两个 provider 卡片会丢前一次修改。建议 generation + 按 provider 合并。 |
| P2-32 | Terminal spawn 回调在 `terminalId` 初始化前引用它，存在 TDZ 窗口 | `components/workbench/TerminalTab.tsx:35-51` | 若首个 PTY data 事件早于 invoke resolve，回调抛 ReferenceError，首批输出丢失。建议先生成 id 或缓冲到 spawn 完成。 |
| P2-33 | 模态框缺少 `role="dialog"`/焦点陷阱，大量可点击 div 无键盘操作 | `SettingsModal.tsx:92-94`、`SessionTreeModal.tsx:128-130`、`LeftSidebar.tsx:387-390`、`FileTreeTab.tsx:208-215` | 键盘用户无法打开工作区/会话/文件树，读屏软件无法识别模态边界。建议语义化 button + dialog + aria-label。 |
| P2-34 | `AppShell`/`TitleBar` 订阅整个 App store，拖拽工作台每 mousemove 重渲染全树 | `components/layout/AppShell.tsx:35-42`、`TitleBar.tsx:31`、`RightWorkbench.tsx:49` | 拖拽卡顿；建议 selector 拆细，宽度只在 mouseup 持久化。 |
| P2-35 | StatsPills 每个 token 重渲染并重算 metrics | `components/chat/StatsPills.tsx:32-34,169` | 300ms 定时器叠加流式更新；建议拆分选择器/节流。 |
| P2-36 | 工具输出字符串 `existing.output + ev.chunk` O(n²) 拼接 | `useSessionStore.ts:1029-1046,674-689` | 长 bash 输出越滚越慢；建议按字节截断 + 批量 flush。 |
| P2-37 | 每次 run 结束无条件重新解析完整 session JSONL | `useSessionStore.ts:1317-1338`、`commands/session_cmd.rs:164-181` | 长会话每次 run 结束可感知停顿；建议增量合并或缓存。 |
| P2-38 | 滚动监听未节流，每次查询所有 `[data-turn-id]` | `components/chat/ChatView.tsx:229-246` | 长会话滚动主线程压力大；建议节流 + 缓存节点。 |
| P2-39 | 权限快捷切换在默认 `full` 模式下按钮完全不渲染 | `components/chat/Composer.tsx:1013` | 用户无法从 UI 切到 confirm/readOnly；建议始终显示当前权限入口。 |
| P2-40 | 快捷键编辑器允许绑定裸键，全局监听不忽略输入框 | `SettingsModal.tsx:10-19`、`AppShell.tsx:55-159` | 绑定 `Tab`/`A` 后输入框无法正常输入；建议强制 modifier + 输入控件内跳过。 |

---

## 6. P3：清理项与可维护性

| ID | 问题 | 位置 | 建议 |
|---|---|---|---|
| P3-1 | `messageEnd` 硬编码 `api: "openai-completions"`，且 provider/model 取当前会话而非 run 快照 | `useSessionStore.ts:1140,1201` | 使用运行模型的实际 api/provider/model，或从后端事件回传。 |
| P3-2 | `messageEnd` 中 assistant entry 与 contextStats 在 updater/currentUpdater 各构造一遍 | `useSessionStore.ts:1111-1216` | 抽出单一构造 helper，减少未来漂移。 |
| P3-3 | `contextStats` 的 `estimatedTokens` 取最后一次 usage，但累计 token 字段跨 run 累加，口径不同 | `useSessionStore.ts:1181-1193` | 明确“当前上下文 / 会话累计”两个字段，避免 UI 混淆。 |
| P3-4 | `ToolApprovalCard`/`PlanReviewCard` 的 feedback 不随 approvalId/reviewId 重置 | `ToolApprovalCard.tsx:11-13`、`PlanReviewCard.tsx:12-14` | 新请求到来时清空 feedback。 |
| P3-5 | 模型编辑器缺少 `xhigh` 推理档位 | `ModelCatalogEditor.tsx:28`、`settings.rs:17` | 补 `xhigh`，避免已有配置保存后丢失。 |
| P3-6 | CSP 只允许 `img-src self/data/blob/asset`，远程 Markdown 图片被拦截 | `tauri.conf.json:26` | 确认产品是否要支持远程图片；若要，补 `https:` 并做代理/尺寸限制。 |
| P3-7 | 中英文硬编码混杂：GoalBanner、Composer、ModelsSettings、THINKING_OPTIONS | `GoalBanner.tsx:96-110`、`Composer.tsx:549-563`、`ModelsSettings.tsx:80` | 统一走 `i18n.ts`，补 key 同步测试。 |
| P3-8 | FileTreeTab 切换 cwd 后可能保留旧目录展开子节点 | `FileTreeTab.tsx:177-184` | cwd 变化时清空本地 children 状态。 |
| P3-9 | ContextStatsTab 压缩按钮忽略 Promise rejection | `ContextStatsTab.tsx:99-104` | catch 并显示错误，避免未处理 rejection。 |
| P3-10 | 终端标签全局共享，不随工作区/会话隔离 | `useTerminalStore.ts` | 切 cwd 时提示或关闭旧 PTY，避免误操作旧目录终端。 |
| P3-11 | `Composer.tsx` 1298 行、`useSessionStore.ts` 1356 行、`ModelsSettings.tsx` 928 行、`StatsPills.tsx` 533 行 | 前端 | 按职责拆分组件/hook，先拆纯展示，不改行为。 |
| P3-12 | `clsx` 依赖无任何 import | `package.json:22` | 删除未使用依赖。 |
| P3-13 | `builtin_tool_definitions`、`apply_plan_mode_guidance`、`find_safe_cut_index` 仅测试/无调用 | `tools/mod.rs:104-106`、`system_prompt.rs:171-173`、`compaction.rs:452` | 删除或标注测试专用，避免误以为存在第二条路径。 |
| P3-14 | `--verbose` 解析但未使用；GUI 分支丢弃 `--system-prompt/--append-system-prompt/--api-key` 等参数 | `cli/mod.rs:72,181,360,106-127`、`main.rs:21-35` | 清理死参数或明确支持并测试。 |
| P3-15 | `init_logging()` 只在 GUI 调用，CLI/headless tracing 丢失 | `lib.rs:24`、`cli/mod.rs` | CLI 入口也初始化日志到 stderr。 |
| P3-16 | `CycleThinkingLevel` 档位数组缺 `Max` | `cli/mod.rs:1456-1465` | 补齐 Off/Minimal/Low/Medium/High/Xhigh/Max。 |
| P3-17 | `lib.rs:85-86` `.expect("error while building PRAgent")`，Windows GUI 子系统无控制台 | `lib.rs:85-86` | 失败时弹原生错误对话框，避免静默退出。 |
| P3-18 | `package.json` 无 `packageManager`/`engines`；本机 pnpm 12.6 vs CI pnpm 10 | `package.json` | 固定 `packageManager` 与 Node 版本，减少环境漂移。 |
| P3-19 | `.gitignore` 缺 `src-tauri/gen` 等生成目录 | `.gitignore` | 补生成目录，避免误提交。 |
| P3-20 | `serde_yaml` 已停止维护，仍作为依赖 | `Cargo.toml:37` | 评估迁移到 `serde_yml` 或直接使用 `serde_json`。 |
| P3-21 | `Cargo.lock`/`pnpm-lock` 正常提交，但依赖版本未定期审计 | 工程 | 在 CI 加 `pnpm audit --prod` 与 `cargo audit`（或 Dependabot）。 |

---

## 7. 分维度评价

| 维度 | 评级 | 说明 |
|---|---|---|
| 架构与模块边界 | B- | Rust 模块划分清晰，Agent Loop/LLM/工具/会话/命令分层合理；但核心路径契约（Pi 目录）与文档脱节，`cli/mod.rs`、`Composer.tsx` 等单文件过大。 |
| 正确性 | C+ | 主流程、工具配对、压缩切点处理有不少细致设计；但 steering 队列丢失、运行中删除会话、分支持久化、会话切换竞态等会造成真实数据/状态问题。 |
| 安全性 | C | 路径 canonicalize、项目设置安全不变量、Markdown 链接白名单做得不错；但凭据外带、DPAPI 数据丢失、git symlink 越界、bash 输出无界是明显短板。 |
| 并发与一致性 | C- | 单会话互斥与锁中毒处理较好；但删除/压缩/分支摘要/配置刷新存在多个 await 窗口竞态。 |
| 性能 | D+ | 长会话无虚拟化、流式 Markdown O(n²)、同步 fs/git 阻塞 async、bash 实时输出无界，均会影响实际使用。 |
| 前端可维护性 | B- | 组件拆分整体清晰，类型契约检查与 i18n 同步测试是亮点；但超大组件、全 store 订阅、错误对象处理与可访问性需要补课。 |
| 测试与工程化 | D | CI 矩阵设计好，但当前 clippy 红灯、E2E 竞态、fmt 失败、覆盖结构单薄（前端 8 个用例、Rust 模块内几乎无单测）。 |
| 文档与实现一致性 | D | Pi 路径、内置模型、项目 SYSTEM.md、工具无沙箱设计、token 统计等多处与文档不一致，必须统一口径。 |

---

## 8. 建议修复顺序

### 8.1 发版前必须完成（P0 + 关键 P1）

1. **P0-1** 统一 Pi 路径/环境变量；若决定不兼容 Pi，先改文档与产品文案。
2. **P1-1/P1-2** 恢复 auth.json 兼容格式，禁止解密失败后的空值覆盖，OAuth 保存改为单键更新。
3. **P1-3** 内置默认模型注册表，保证全新安装可对话。
4. **P1-4** 修复 clippy、E2E 竞态、运行 `cargo fmt`，让 CI 变绿。
5. **P1-5/P1-6/P1-7/P1-8** bash 输出封顶、权限保留、探测 Key 不外出、git symlink 边界。
6. **P1-9/P1-10/P1-11/P1-12** steering 队列存活、删除会话与 run 串行化、会话切换事务化、启动 null 修复。

### 8.2 一到两周

- P2-1 ~ P2-7：会话持久化、Unknown 字段、损坏行、压缩/摘要竞态、内联 bash 顺序、压缩估算。
- P2-8 ~ P2-14：bash 全量输出、文件树 gitignore、图片解码限额、edit 性能、PTY 进程组、临时文件清理。
- P2-15 ~ P2-28：LLM 协议修复（优先 Gemini 3/Responses/Anthropic 兼容网关）。
- P2-29 ~ P2-40：前端错误提示、重复消息、配置竞态、Terminal TDZ、可访问性、性能。

### 8.3 持续清理

- P3 全部；优先删未使用依赖/死代码，统一 i18n，拆超大文件，补 `packageManager`/`engines`/生成目录忽略。
- 为 `session/manager.rs`、`agent/runner.rs`、四个 `llm/*` 适配器增加模块内单测；前端补 store/关键组件测试；引入覆盖率统计（不要求 100%，但需覆盖核心状态机）。

---

## 9. 已验证的优点

1. **路径边界**：`workspace::ensure_within_workspace` / `ensure_write_path_within_workspace` 对 `..`、绝对路径、Windows 盘符/UNC、符号链接/junction 逃逸做了 canonicalize + 组件级前缀校验（`workspace/mod.rs:36-106`）；read/write/edit/ls/find/grep 统一使用。
2. **原子写**：`write_file_atomic` 同目录临时文件 + `sync_all` + rename；Windows `MoveFileExW` 带 `MOVEFILE_REPLACE_EXISTING|WRITE_THROUGH` 与 5 次共享冲突重试（`config/mod.rs:22-129`）。**注意 P1-6 的权限保留问题仍需修。**
3. **Markdown/外链安全**：`MarkdownRenderer` 外链只允许 `http/https/mailto` 并通过 `openUrl` 打开；Shiki HTML 来自代码高亮且转义；未发现 `javascript:`/`file:` 外链风险（`MarkdownRenderer.tsx:13-21,41-56`）。
4. **SSE 基础解析**：`eventsource-stream` 处理跨 chunk 半 UTF-8、多事件、多行 data、注释和空 data；四个适配器都在发送与读取外层监听 CancellationToken。
5. **配置安全不变量**：`merge_settings` 明确阻断项目级覆盖 `default_tools`/`permission_mode`/`shell_path`（`settings.rs:163-166`）；凭据解析顺序 auth.json → env → models.json 与文档一致，`mask_key` 只露前 4+后 4。
6. **测试工程**：`e2e_agent.rs` 用本地 MockServer 覆盖 OpenAI/Anthropic/Responses/Gemini、工具写读、steering、abort、compaction、plan/goal、OAuth、权限模式；CI 三平台矩阵 + clippy 设计合理，只是当前执行结果未达标。
7. **前端契约检查**：`tests/frontend.test.ts` 自动检查 Tauri command 注册与 i18n key/占位符同步，是很好的低成本防漂移手段。

---

## 10. 附录

### 10.1 文档与实现的关键冲突

| 文档要求 | 实现 | 位置 |
|---|---|---|
| `PI_CODING_AGENT_DIR`，默认 `~/.pi/agent`、项目 `.pi` | `PRAGENT_AGENT_DIR`，默认 `~/.pragent`、项目 `.pragent` | `docs/01:7-10` vs `paths.rs:19-30,38` |
| auth.json 保持原生 Pi 结构，Unix 0600，Windows 默认权限 | Windows DPAPI 密文 `dpapi:v1:...` | `docs/01:14,127` vs `auth.rs:124-155` |
| 内置 6 个 Provider/Model 预设 | 无内置，`is_builtin=false` | `docs/01:111-117` vs `models.rs:209-249` |
| 项目级 `.pi/SYSTEM.md` / `APPEND_SYSTEM.md` 覆盖 | 只读全局，项目覆盖被安全策略忽略 | `docs/02:299` vs `agents_md.rs:69-86` |
| 工具无沙箱设计，允许 cwd 外绝对路径 | read/write/edit/ls/find/grep 严格限制在工作区 | `docs/02:9` vs `workspace/mod.rs:36-106` |
| JSONL 自定义条目保留 id/parentId 链路 | `#[serde(other)] Unknown` 丢全部字段 | `docs/02:210` vs `schema.rs:98-100` |

> 这些不是“实现一定错”：有些是安全上更保守的选择。但当前文档仍按旧契约写，用户/后续维护者会被误导。必须二选一：改实现或改文档。

### 10.2 审查边界与未验证项

- 未调用真实 LLM API；Gemini 3 `functionCall.id`/`thinkingLevel`、Anthropic `redacted_thinking`、OpenAI Responses reasoning 等结论依据公开协议字段与本地 crate 行为，建议用真实 key 做一轮协议回归。
- 未在 macOS/Linux 实机运行；Windows 文件 ACL、DPAPI、PTY taskkill 的行为以代码与依赖源码阅读为主。
- 未做性能基准；长会话/大仓库的性能结论为静态代码分析 + 结构判断，建议补基准测试后再量化。
- 未审计二进制依赖/供应链（仅 `pnpm audit` 与 Cargo 依赖清单层面）。

---

**结论：工程质量有亮点，但当前状态下“可运行”不等于“可交付”。先修 P0/P1，再谈体验优化。**
