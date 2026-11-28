# PRAgent 后端代码审查（2026-11-28）

> 对象：`E:\PRAgent\src-tauri`（Rust 后端，约 3.3 万行），基线为**当前工作区**（含 4 个未提交的后端文件：`llm/mod.rs`、`mcp/client.rs`、`mcp/config.rs`、`subagent/manager.rs`）。
> 方式：只读审查，没有改动任何源码。后端按模块切成 5 个审查域并行审查，**全部 P1 由人工逐条读代码复核并校准严重度**；同时逐条回归核对上一轮（11-27）的 P1/P2。
> 标记：✔ 表示已人工核实；"待验证" 表示只有代码推断、没有实际复现。

## 0. 修复状态（2026-11-28 同日完成）

全部 P1 + P2 + 可机械执行的 P3 已在当前工作区修复（41 个后端文件 +1773/−620，前端 `ipc.ts` +3）。门禁：`cargo fmt --check` ✓、`cargo clippy --all-targets -D warnings` ✓、`cargo test` 连跑 3 次 ✓（lib **69**/69 含 23 个新增单测、e2e 14/14、mcp_e2e 4/4）、`pnpm lint` ✓、`pnpm test` 36/36 ✓。

| 条目 | 状态 | 修复要点 |
|---|---|---|
| P1-1 Gemini 并行同名工具 | ✅ | 无 id 时每个 `functionCall` part 独立（`anon:{seq}`），仅 `willContinue` 续接；真实 SSE 单测 |
| P1-2 session_delete 字符串比对 | ✅ | canonicalize 后比较 `PathBuf` |
| P1-3 流式后重试文本重复 | ✅ | `StreamCollectOutcome::Error` 新增 `emitted_output`，已输出则不重试 |
| P1-4 omit_closing_text 清零 | ✅ | 删除两处工具调用路径的清零；仅向非直接父发消息时重置 |
| P1-5 非图片字节透传 | ✅ | decode 失败返回空 `data`；`agent_cmd.rs` 两处调用加 `is_empty` 守卫 |
| P1-6 测试隔离 | ✅ | 5 个读者测试加 `TEST_ENV_LOCK`。**勘误**：原文"往真实 `~/.pragent/` 写文件"不成立——`bash_logs_dir()` 是 `temp_dir()/pragent-bash-logs`，不读 env；真实竞态路径是 `resolve_workspace_read_path → PiPaths::resolve()` |
| P2-1~P2-9, P2-11~P2-18, P2-20~P2-30, P2-32 | ✅ | 见各组修复 |
| P2-10 agent_prompt TOCTOU | ✅ | 插入 handle 后再 `try_begin_branch_switch` 探测，失败回滚 |
| P2-19 探测响应脱敏 | ✅ | `config_test_provider` 与 `config_fetch_models` 两处错误体改用 `sanitize_error_body` |
| P2-31 按工具名缓存审批 | — | 设计选择，不改 |
| P3 死代码 | ✅ | 删除 `builtin_providers`（285 行）、`estimate_context_tokens`、`mark_root_closing`、`inbox_seq`、`_fork_allows_model_selection`（连带 `subagent_inherits_context`） |
| P3 其余可机械执行项 | ✅ | 饱和加法、`short_id` 12 位、`mask_key`/`is_local`/updater 404/stdin 上限/migrate OnceLock/prompts 1MB/skills hidden/e2e recv 超时等 |
| P3 `extra_headers` 死字段 | ⏭ | 未删：需改 4 个文件，收益低 |
| P3 `response.text()` 流式 / MCP 工具名冲突 / ConPTY 线程泄漏上限 | ⏭ | 改动超最小范围，见各组说明 |
| P3 设计选择类 | — | CSP、capabilities、tokio features、permission_mode 枚举、lib.rs 拆分、按工具名审批：未改 |

**修复引入的契约/行为变化**（发布前需知）：
1. `config_get_state` 返回的 `modelsConfig.providers[*].apiKey` 现恒为 `null`，新增 `hasApiKey: boolean`；`config_save_models` 回写时按 provider id 保留磁盘原值。前端 `ipc.ts` 已加可选字段，`ModelsSettings.tsx` 无需改（UX 已通过 `authStatuses` 表达"已保存"）。
2. `export_html` 拒绝覆盖非本工具生成的已有 `.html`（以 `<meta name="generator" content="pragent">` 识别）。**旧版本导出的文件没有该标记**，重复导出到同一旧文件会被拒，需换文件名。
3. `permission_mode = readOnly` 时 `agent_run_inline_bash` 与 CLI RPC `Bash` 直接拒绝（此前不拦）。
4. OAuth 刷新失败现在返回 `None`（回落到其他 key 来源）而不是返回过期 token；`AuthCredential::Oauth` 新增 `client_secret` 字段（`#[serde(default)]`，旧 auth.json 兼容）。
5. `SessionLine.id` 生成从 8 位改 12 位（`short_id()`），减少长会话的树索引碰撞。
6. `grep`/`find`/文件树不再硬编码跳过 `node_modules`/`target`/`dist`，改为仅依赖 `.gitignore`（`.git` 仍跳过）。无 `.gitignore` 的项目首次遍历会变慢。
7. `entry_count`（会话列表）只统计前 50 行；`updated_at` 改用文件 mtime；重命名后 64KB 内的 `SessionInfo` 会被尾部扫描拾取。

---

## 1. 结论

- **门禁全绿（本地实测，修复前）**：`cargo fmt --check`、`cargo clippy --all-targets -D warnings`、`cargo test`（lib 46 + e2e_agent 14 + mcp_e2e 4）全部通过。上一轮"CI 红灯"的问题已不存在。
- **上一轮的 6 个后端 P1 全部已真正修复**（P1-1~P1-6，见第 5 节），修法普遍比建议更完整（如新增 `settling` 表、`RunScope` 持久化、`strictest_permission` 统一入口）。
- **本轮新发现 6 个 P1**，没有 P0。集中在三处：
  - **正确性**：Gemini 并行同名工具调用参数互相覆盖；子代理结算通知重复；
  - **数据/状态**：`session_delete` 用字符串比对定位内存会话，导致上一轮 P1-10 对历史会话**实质回退**（运行中可删文件 + 幽灵文件）；
  - **一致性**：流式输出后重试导致前端文本重复且与 JSONL 不一致。
- **测试隔离**是一个被低估的问题：`cargo test` 首次全量运行即随机失败 1 例，根因是读者测试未持 `TEST_ENV_LOCK`（勘误见第 0 节：并不涉及真实 `~/.pragent/`）。
- 工作区 4 个未提交的小修复方向都正确，但其中 2 个有边界缺陷（见 P2-15、P2-16）。

| 严重度 | 数量 |
|---|---:|
| P0 | 0 |
| P1 | 6 |
| P2 | 24 |
| P3 | 约 35 |

---

## 2. P1（全部 ✔ 已人工核实）

### P1-1 ✔ Gemini 同一响应中并行调用同名工具，第二个调用的参数覆盖第一个
- **位置**：[gemini.rs:252-254](<E:/PRAgent/src-tauri/src/llm/gemini.rs#L252-L254>)、[gemini.rs:274-277](<E:/PRAgent/src-tauri/src/llm/gemini.rs#L274-L277>)、[gemini.rs:290-297](<E:/PRAgent/src-tauri/src/llm/gemini.rs#L290-L297>)
- **原因**：Gemini 官方 `generateContent` 的 `functionCall` 不返回 `id`，此时 `pending_calls` 的 key 退化为 `name:{name}`。模型并行调用两次 `read`（读两个文件）时两个 part 命中同一个 entry，`args_json` 被整体替换，delta 又基于第一次的 `sent_len` 只发差量。
- **影响**：两个工具调用一个参数错配、一个为空；模型收到错误的工具结果后行为不可预测。Gemini 协议下并行工具调用是常见场景，**这是正确性 bug**。
- **待验证**：Gemini 无 id 时多调用的 `partialArgs` 分片归属规则（官方文档未明确）。
- **修复**：`official_id` 为 `None` 时，每个 `functionCall` part 视为一个新调用（`anon:{seq}`），仅当 part 显式带 `willContinue: true` 时续接上一个。

### P1-2 ✔ `session_delete` 用非规范化字符串比对内存会话，历史会话永远匹配不上
- **位置**：[session_cmd.rs:642-663](<E:/PRAgent/src-tauri/src/commands/session_cmd.rs#L642-L663>)、[manager.rs:229](<E:/PRAgent/src-tauri/src/session/manager.rs#L229>)、[session_cmd.rs:217](<E:/PRAgent/src-tauri/src/commands/session_cmd.rs#L217>)
- **原因**：`session_load` 把 `canonicalize` 后的路径交给 `open()`，`file_path` 存的是 `\\?\C:\...`（Windows verbatim）；`session_delete:645` 用 `to_string_lossy() == session_path` 比对前端传来的原始路径，永远为 false → `keys` 为空 → 跳过运行中检查、跳过内存移除 → 直接 `remove_file`。同文件 `session_load:207` 和 `session_rename_by_path` 都用 canonicalize 比较，只有 delete 遗漏。
- **影响**：(1) 上一轮 P1-10"运行中删除返回明确错误"对经 `session_load` 加载的会话（即列表中全部历史会话）**实质回退**；(2) 删除后内存 `SessionManager` 仍在 `state.sessions`，run 结束的 `flush_queued_inputs` 或任何 append 会通过 `create(true)` **把刚删除的文件重新创建出来**——"删不掉的幽灵会话"。`session_create` 创建的会话能匹配成功，所以容易漏测。
- **修复**：与 `session_load` 一致——先 `canonicalize(&p)`，循环内 `canonicalize(&guard.file_path)` 后比较 `PathBuf`。

### P1-3 ✔ 流式输出部分内容后重试，前端出现重复文本，且与 JSONL 不一致
- **位置**：[runner.rs:1274-1294](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1274-L1294>)、[runner.rs:2512-2522](<E:/PRAgent/src-tauri/src/agent/runner.rs#L2512-L2522>)
- **原因**：适配器在流中途断开时发 `Error { retryable: true }`；此时 `collect_stream_events` 已通过 `channel.send(TextDelta)` 把部分文本推到前端。runner 的重试条件只看 `retryable && attempt < max_attempts`，不知道已经发过内容；重试后模型重新生成，前端把第二段接在第一段后面。JSONL 只保存成功那次。
- **影响**：长回复中途网络抖动 → 用户看到明显重复/拼接错乱的回答；UI 与持久化不一致。
- **修复**：`collect_stream_events` 记录"是否已向 channel 发出任何 TextDelta/ThinkingDelta/ToolCallStart"，随 `StreamCollectOutcome::Error` 返回；runner 在重试前增加 `&& !emitted_output` 条件。或更完整：重试前发 `AgentStreamEvent::RetryReset` 让前端清空当前 entry 的增量。

### P1-4 ✔ `omit_closing_text` 被任意工具调用清零，父代理重复收到子代理最终结果
- **位置**：[manager.rs:1141-1143](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1141-L1143>)、[manager.rs:388-392](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L388-L392>)、[runner.rs:1654-1656](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1654-L1656>)、[runner.rs:1519](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1519>)
- **原因**：子代理 `send_message` 给直接父时置 `true`；但 `runner.rs:1654-1656` 串行路径对**每个非 `send_message` 工具**无条件调用 `mark_child_messaged_other`（实际行为是置 `false`），`1519` 行并行只读批次同样清零。结算时 `manager.rs:967` 读到 `false`，通知再次携带 closing text。
- **触发**：子代理 `send_message(父, "结果是X")` → 同一或下一 turn 调用任意工具（read/bash/edit）→ 结算通知重复携带 "X"。
- **影响**：父代理上下文出现重复结果，浪费 token；与 `with_result_delivery_guidance` 向子代理承诺的语义（"最后动作是给父发消息则结算省略最终回答"）**相反**。`mark_child_messaged_other` 的本意（子代理给**非父**代理发消息时重置）被错误绑到"任意工具调用"事件上，函数名与行为不符。
- **修复**：删除 `runner.rs:1519` 和 `1654-1656` 两处调用；在 `send_message` 的 `if` 之外补 `else if !sender.is_root { store(false) }`（仅当子代理向非直接父发消息时重置）。

### P1-5 ✔ `read` 图片路径：解码失败时仍把原始字节作为 image part 发送给 LLM
- **位置**：[read.rs:41-50](<E:/PRAgent/src-tauri/src/tools/read.rs#L41-L50>)、[read.rs:223-228](<E:/PRAgent/src-tauri/src/tools/read.rs#L223-L228>)
- **原因**：`normalize_image_for_llm` 的两个失败分支（header 解析失败、decode 失败）在 `bytes.len() <= 3.5MB` 时都 `data = bytes.to_vec()`；调用方 `read.rs:223` 只检查 `data.is_empty()`，所以非图片字节会被 base64 后以 `image/png` 发给模型。
- **影响**：工作区有一个扩展名 `.png` 但内容不是图片的文件 → 模型 API 返回 400（无效图片），**整个 turn 失败**。上一轮声称"解码失败不发送原始字节"只对 >3.5MB 成立。
- **修复**：decode 失败时 `data: Vec::new()`，让 `read.rs:223` 返回错误说明；若要保留透传能力，至少校验 `with_guessed_format()` 的格式与扩展名一致。

### P1-6 ✔ 测试隔离：5 个读者测试未持 `TEST_ENV_LOCK` 读 `PRAGENT_AGENT_DIR`，其中一个往真实 `~/.pragent/` 写文件
- **位置**：[lib.rs:285-335](<E:/PRAgent/src-tauri/src/lib.rs#L285-L335>)（唯一写者，持锁）、[paths.rs:22](<E:/PRAgent/src-tauri/src/config/paths.rs#L22>)（`PiPaths::resolve()` 读 env）
- **证据**：本地 `cargo test` 首次全量运行即失败 1 例（`test_prompt_prefix_stability…`），单独重跑及后续 3 次全量均通过——典型 flaky。

  | 测试 | 行号 | 持锁 | 读 env 的路径 |
  |---|---|---|---|
  | `test_prompt_prefix_stability_cache_breakpoints…` | L889 | ❌ | `build_system_prompt` → `discover_skills`/`discover_agents_md_detailed` → `PiPaths::resolve()` |
  | `test_plan_mode_persistence_prompt_injection…` | L1014 | ❌ | L1061 `build_system_prompt` 同上 |
  | `test_cache_ttl_prompt_retention…` | L1879 | ❌ | L1890 `build_system_prompt` 同上 |
  | `test_sandbox_paths_and_untrusted_project_isolation` | L1341 | ❌ | L1408 `load_system_override` |
  | `test_bash_overflow_log_whitelist…` | L1979 | ❌ | L1989 `bash_logs_dir()` → `PiPaths::resolve()`，**并在该目录下 `create_dir_all` + 写文件**（无干扰时即真实 `~/.pragent/bash-logs/`） |

- **影响**：CI/本地随机失败；测试污染真实用户配置目录（测试末尾 `remove_file` 但目录不清理，panic 时残留）。另外 Rust 2021 下 `std::env::set_var` 在多线程中本身是 unsound（标准库文档明确"may cause UB in other threads"），应用层 Mutex 只能保护写者之间互斥，不能保护读者。
- **修复**（推荐按序）：
  1. `bash_logs_dir()` 改为可注入（`bash_logs_dir_with_paths(&PiPaths)`），测试用 `resolve_with_dir(temp)`；
  2. `build_system_prompt` 系列测试改用 `build_system_prompt_with_options` + 新增 `SystemPromptOptions.paths: Option<&PiPaths>` 透传（`discover_skills_with_paths` 等已有 `_with_paths` 变体，只差接线）；
  3. `SessionManager::create` 改用 `create_with_options(&dir, Some(&dir), …)` 不碰 env，然后删除全部 `set_var` 与 `TEST_ENV_LOCK`；
  4. 过渡期最低限度：上述 5 个测试加 `let _guard = TEST_ENV_LOCK.lock().unwrap();`。

---

## 3. P2

### 3.1 子代理与 agent 运行时
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 1 | ✔ [runner.rs:395-425](<E:/PRAgent/src-tauri/src/agent/runner.rs#L395-L425>) | 根 run 的 `run_loop` 无 panic 保护（子代理路径 `manager.rs:870` 已有 `catch_unwind`）。panic 后 `active_runs`/`live_agents` root 条目永久泄漏，后续 `agent_prompt` 永远走 Occupied 分支静默入队——"会话卡死"直到重启 | 与子代理路径对齐用 `catch_unwind` 包裹，或把清理逻辑放进 Drop guard |
| 2 | ✔ [runner.rs:2625-2635](<E:/PRAgent/src-tauri/src/agent/runner.rs#L2625-L2635>) | `flush_queued_inputs` 首次写失败即 `break`，剩余排队用户消息全部丢弃。同文件 `persist_subagent_inbox_items:2654` 已改为 continue，两处不一致 | `break` 改 `continue` 并计数；或失败时把剩余 items push 回队列 |
| 3 | [manager.rs:1704-1712](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1704-L1712>)、[1840-1854](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1840-L1854>) | `build_tree_snapshot` 在 async 上下文对每条 catalog 记录同步 `read_dir` + `SessionManager::open` 全文件解析；`emit_tree_update` 每次子代理启停各调用一次，N 个子代理形成 O(N²) 同步 IO | 一次 `read_dir` 建索引；`SessionManager::open` 用 `spawn_blocking` 或增加轻量打开方式 |
| 4 | [manager.rs:1338-1365](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1338-L1365>) | `interrupt_agent` 对不存在的目标返回 `Ok(())`（LLM 拼错名字→以为已中断）；同文件 `interrupt_from_ui:1389` 对同情况返回 `AGENT_NAME_NOT_FOUND`，两路径不一致 | 对齐 `interrupt_from_ui` |
| 5 | [runner.rs:1138-1140](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1138-L1140>) | `stream_task.await?` 的 `JoinError`（provider 内 panic）直接 `return Err`，已收集的部分 assistant 消息不落盘；前端已渲染的流式文本在 JSONL 中消失 | JoinError 分支改为与 Aborted 分支相同的 partial 落盘逻辑 |

### 3.2 session 持久化与 timeline
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 6 | ✔ [manager.rs:548-571](<E:/PRAgent/src-tauri/src/session/manager.rs#L548-L571>) | `to_loaded_state` 的 `has_usage` 扫全路径 `display_entries`，而 `estimated_tokens`（L507）只看压缩边界之后 → 压缩后首条回复前 UI 上下文用量偏低（每次压缩必现，收到回复即自愈；不影响自动压缩触发） | `has_usage` 改为从 `llm_messages[post_compaction_msg_start..]` 判断 |
| 7 | [manager.rs:1070-1120](<E:/PRAgent/src-tauri/src/session/manager.rs#L1070-L1120>) | `repair_unpaired_tool_calls` 不处理"孤儿 ToolResult"（前面无对应 ToolCall），Anthropic 会直接 400。触发：JSONL 中 assistant 行损坏被跳过、`fork_from` 不跳孤儿。compaction.rs:442 有 `has_unpaired_leading_tool_result`，build_context 侧没有 | 开头加一遍扫描，丢弃或降级孤儿 ToolResult |
| 8 | [manager.rs:204-225](<E:/PRAgent/src-tauri/src/session/manager.rs#L204-L225>) | `open` 对重复 `id` 静默覆盖索引；`active_leaf_id` 永远取最后一个成功解析行（含 Unknown/Label）。`short_id()` 只取 UUID 前 8 位（32 bit），1 万条时碰撞概率约 1.2% | 重复 id 记 warning 并重新生成；`active_leaf_id` 排除 Unknown 类；`short_id()` 用 12 位 |
| 9 | [session_cmd.rs:326-368](<E:/PRAgent/src-tauri/src/commands/session_cmd.rs#L326-L368>) | `session_switch_branch` 的 BranchSummary 失败被 `.ok()` 吞掉，切换照常成功、无提示、不生成摘要，只多写一个空 `SessionInfo` | 区分"未请求摘要"与"摘要失败"，失败时发 warning 事件 |
| 10 | [agent_cmd.rs:57-64](<E:/PRAgent/src-tauri/src/commands/agent_cmd.rs#L57-L64>) | `agent_prompt` 的 `is_branch_switching` 检查与 `active_runs.entry()` 插入非原子，与 `session_switch_branch` 存在极窄 TOCTOU 窗口 | 插入 handle 后再 `try_begin_branch_switch` 探测一次 |
| 11 | [compaction.rs:309-314](<E:/PRAgent/src-tauri/src/session/compaction.rs#L309-L314>) | `commit_compaction_summary` 直接 append 到当前 leaf；若 prepare 与 commit 之间 leaf 被改（手动 compact 期间 `timeline_annotate` 可写入），`first_kept_entry_id` 可能不在新路径上 → `kept_start` 查不到 → 整段保留区被跳过只剩摘要 | commit 前校验 `mgr.active_leaf_id` 仍等于 prepare 时的 leaf |

### 3.3 LLM 与 MCP
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 12 | [runner.rs:727-728](<E:/PRAgent/src-tauri/src/agent/runner.rs#L727-L728>) | MCP 工具结果无大小限制，原样进 session 和下一轮请求（内置工具有截断，MCP 路径绕过全部截断）。数十 MB 结果 → JSONL 膨胀、下一轮必然 overflow、浪费一次 LLM + 压缩调用 | `call_tool` 返回前对文本部分截断，复用 `tools/mod.rs` 的 `truncate_utf8_prefix` |
| 13 | ✔ [client.rs:125-136](<E:/PRAgent/src-tauri/src/mcp/client.rs#L125-L136>)（未提交改动） | HTTP MCP `tools()` TTL：时间戳**先于**刷新更新，`refresh_tools` 失败被 `let _ =` 吞掉且不回滚 → 失败后 30s 内不再重试 | 成功后再写 `*last`；失败保持 `None` 让下次立即重试；`Err` 至少 `warn!` |
| 14 | [client.rs:612-614](<E:/PRAgent/src-tauri/src/mcp/client.rs#L612-L614>) | `parse_http_event_value` 只要看到 `error` 字段就当成当前请求的响应，不校验 `id`；迟到的错误响应被错误归因 | 仅在 `id` 为 `None` 且无 `method` 字段时接受 error；`response_result` 的 error 分支也校验 id |
| 15 | [config.rs:181-191](<E:/PRAgent/src-tauri/src/mcp/config.rs#L181-L191>)（未提交改动） | 新增的"非回环地址拒绝明文 http"只在 `save_mcp_config` 路径生效，`load_mcp_config`/`connect` 不调用 `validate()` → 手动编辑 JSON 可绕过 | `McpServerConnection::connect` 开头调用 `config.validate()?` |
| 16 | [openai_responses.rs:221-233](<E:/PRAgent/src-tauri/src/llm/openai_responses.rs#L221-L233>) | `function_call_arguments.delta` 在 `item_id` 未登记时静默丢弃所有分片（`output_text.delta` 有 `or_insert_with` 兜底，这里没有）。非标准代理会丢工具调用 | 与 `output_text.delta` 对齐加兜底创建 |
| 17 | [openai_chat.rs:336-339](<E:/PRAgent/src-tauri/src/llm/openai_chat.rs#L336-L339>) | 裸续传分片统一归属 `last_pos`；网关在一个 chunk 发 `[{index:0},{index:1}]`、下一 chunk 发两个裸分片时，两个都归到 `index:1`，`index:0` 的续传拼错（上一轮 P2-10 只修了单调用场景，现有单测也只测单调用） | 按"上一帧数组位置序号"配对 |
| 18 | [gemini.rs:158-161](<E:/PRAgent/src-tauri/src/llm/gemini.rs#L158-L161>) | 流内 `error.code` 为字符串（部分代理返回 `"429"`）时 `as_u64()` 返回 None → `retryable: false`，限流错误不重试 | 兼容数字字符串；同时检查 `error.status` |
| 19 | [config_cmd.rs:347](<E:/PRAgent/src-tauri/src/commands/config_cmd.rs#L347>) | 探测失败响应体只截断不脱敏，与其他 4 个适配器已用 `sanitize_error_body` 不一致 | 替换为 `crate::llm::sanitize_error_body(&body_text)` |

### 3.4 tools / workspace / terminal
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 20 | ✔ [edit.rs:159-165](<E:/PRAgent/src-tauri/src/tools/edit.rs#L159-L165>) | `use_crlf_for_insert` 对单行替换（`matched_raw` 不含换行符）回落到全文件占比 `is_crlf`；混合行尾文件经 edit 后行尾逐步被同化，产生无关 diff | 回落分支取紧邻匹配位置之后的原始字节（`without_bom[raw_end..]` 是否以 `\r\n` 开头） |
| 21 | ✔ [git.rs:64-166](<E:/PRAgent/src-tauri/src/workspace/git.rs#L64-L166>)、[workspace_cmd.rs:66-69](<E:/PRAgent/src-tauri/src/commands/workspace_cmd.rs#L66-L69>) | `git_status_and_diff` 在 async Tauri 命令中同步执行 `2+N` 个 git 子进程（每个变更文件一次 `cat-file`）；前端每次工具调用后都触发。大仓库 + 多变更时阻塞 tokio worker 2-5 秒 | `spawn_blocking` 包裹；进阶用单次 `git diff HEAD --unified=0` 替代 N 次 `cat-file` |
| 22 | ✔ [grep.rs:259](<E:/PRAgent/src-tauri/src/tools/grep.rs#L259>)、[find.rs:178](<E:/PRAgent/src-tauri/src/tools/find.rs#L178>)、[workspace/mod.rs:149](<E:/PRAgent/src-tauri/src/workspace/mod.rs#L149>)、[243](<E:/PRAgent/src-tauri/src/workspace/mod.rs#L243>) | 四处硬编码跳过 `target`/`dist`/`node_modules`，与 `.gitignore` 语义重叠；含 `target/` 源码目录的项目会被静默跳过，LLM 得出"文件不存在"的错误结论 | 删除硬编码列表（`ignore` crate 已尊重 `.gitignore`）；担心性能则改为 settings 可配置 |
| 23 | ✔ [pty.rs:92-132](<E:/PRAgent/src-tauri/src/terminal/pty.rs#L92-L132>) | Windows ConPTY shell 退出后若子进程继承了 console 句柄，master 管道收不到 EOF，读线程永不结束 → `PtyInstance` 永不释放、Exit 事件不发（上一轮 P2-18 **仍存在**） | 读线程外增加 `child.try_wait()` 轮询，检测退出后主动 drop master 并发 Exit |
| 24 | [bash.rs:501-504](<E:/PRAgent/src-tauri/src/tools/bash.rs#L501-L504>) | `timeout=0` 未校验下界，`sleep(0)` 立即就绪与 `child.wait()` 竞争，命令被瞬间 kill 并报"timed out after 0 seconds"（schema 声明 `minimum: 1` 但代码不强制） | `.map(\|n\| n.max(1))` |

### 3.5 config / commands / CLI
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 25 | ✔ [config/mod.rs:183](<E:/PRAgent/src-tauri/src/config/mod.rs#L183>)、[models.rs:95](<E:/PRAgent/src-tauri/src/config/models.rs#L95>) | `config_get_state` 把 models.json 的明文 `apiKey` 原样放进 IPC 返回；`auth_statuses` 对 auth.json 做了 `mask_key`，models.json 没有同等处理——暴露面不必要地扩大到渲染进程 | 脱敏为 `None` + `hasApiKey: bool`；`config_save_models` 回写时按 provider id 合并回磁盘原值 |
| 26 | ✔ [oauth.rs:109-113](<E:/PRAgent/src-tauri/src/config/oauth.rs#L109-L113>)、[118](<E:/PRAgent/src-tauri/src/config/oauth.rs#L118>)、[147](<E:/PRAgent/src-tauri/src/config/oauth.rs#L147>) | 回调服务器 `accept` 串行 + 单次 `read` 无超时：本机任意进程连上后不发数据即可挂住整个 180s 窗口；`starts_with("/callback")` 放过 `/callbackXYZ`；state 不匹配直接 `return Err` 终止整个流程 | `timeout(5s, read)`；路径改 `== "/callback"`；state 不匹配写 400 后 `continue` |
| 27 | ✔ [oauth.rs:291-299](<E:/PRAgent/src-tauri/src/config/oauth.rs#L291-L299>)、[310-316](<E:/PRAgent/src-tauri/src/config/oauth.rs#L310-L316>) | `refresh_oauth_if_expired` 不发送 `client_secret`（`AuthCredential::Oauth` 结构体根本没有该字段，登录时的 secret 用过即丢）；刷新失败（4xx）仍返回过期 token 而非 `None`，调用方无法区分 | 结构体增加 `client_secret: Option<String>`；失败返回 `None` 或 `RefreshOutcome` 枚举 |
| 28 | [oauth.rs:267-282](<E:/PRAgent/src-tauri/src/config/oauth.rs#L267-L282>) | `access_token` 若是 `dpapi:v1:` 密文且解密失败，`exp > now + 60` 时会把**密文当 Bearer token** 返回给 LLM 请求 | L282 前加 `if !is_usable_secret(&tok) { return None; }` |
| 29 | ✔ [agent_cmd.rs:483-495](<E:/PRAgent/src-tauri/src/commands/agent_cmd.rs#L483-L495>)、[cli/mod.rs:1734-1814](<E:/PRAgent/src-tauri/src/cli/mod.rs#L1734-L1814>) | `agent_run_inline_bash` 和 CLI RPC `Bash` 全程不读 `permission_mode`。UI 路径是用户显式输入、可视为逃生口；但 RPC 模式下自动化客户端可绕过 `confirm` 直接执行任意命令 | 明确产品语义：至少 `readOnly` 下拒绝；RPC 路径走 `check_tool_approval` |
| 30 | [config_cmd.rs:36-51](<E:/PRAgent/src-tauri/src/commands/config_cmd.rs#L36-L51>) | `config_save_settings(scope="project")` 允许把受限字段（`permission_mode`/`shell_path`/`default_tools`/`subagent`）和任意 `unknown_fields` 写进项目级 settings.json（读取时 `merge_settings` 会过滤，但磁盘上留下误导配置） | project 作用域保存前清空受限字段 |
| 31 | [runner.rs:1853-1859](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1853-L1859>) | `session_approved_tools` 按**工具名**缓存审批：confirm 模式下用户对一次 `bash` 选"本会话允许"后，后续所有 `bash`（含 `rm -rf`）免审 | 设计选择（与 DSH 一致）；前端文案应明确"本会话所有 bash" |
| 32 | [bash.rs:555-618](<E:/PRAgent/src-tauri/src/tools/bash.rs#L555-L618>)、[712-734](<E:/PRAgent/src-tauri/src/tools/bash.rs#L712-L734>) | 两个读线程用同步 `File::write_all` 在 tokio 任务中写日志（每 4KB 一次磁盘写）；`cleanup_old_bash_logs` 每次 bash 调用都同步遍历 `%TEMP%` 根目录；`drop(full_log_file)` 前未 `sync_all` | 改 `tokio::fs::File` + 单写入任务；清理用 `AtomicU64` 节流到每小时一次 |

---

## 4. P3（摘要）

- **子代理**：`create_subagent_child` 失败分支留下孤儿子会话文件（`manager.rs:608-626`）；`mark_root_closing`、`inbox_seq`/`current_inbox_seq`、`_fork_allows_model_selection` 是死代码；`subagent_send_message` 把前端传入的 `root_session_id` 直接当 sender（受 `live_agents` 校验兜底，影响有限）；重试抖动 `timestamp_millis % 250` 不是随机；`handle_timeline_tool` 全程持 `session_arc` 锁且每次 `build_context` 两次。
- **session**：`estimate_context_tokens` 全项目无调用者（死代码）；`manager.rs:1223` 等多处 u64 非饱和加法后 `as u32`；四处独立复制粘贴的 8 位短 id；`read_session_summary` 列表页对每个会话文件全量 `read_to_string`；`export_html` 的 `out_path` 可覆盖任意 `.html`；`goal.rs:261` `(rounds_used + 32).min(2000)` 边界。
- **LLM/MCP**：`parse_retry_after_ms` 不支持 HTTP-date 格式；`sanitize_error_body` 正则只覆盖 `Bearer`/`sk-`/`AIza`，Anthropic `x-api-key` 和自定义 header 裸值不脱敏；`anthropic.rs:292` 流内 error 未脱敏；`openai_chat.rs:37` 硬编码 `provider != "ollama"`；`openai_responses.rs:249` 把整个 reasoning item JSON 当 signature 回传（可能很大）；`gemini.rs:495` `system_prompt` 为空仍发 `systemInstruction`；`tools/list` 遇超时立即无退避重发一次（最坏 240s）；`response.text()` 对保持的 SSE 连接阻塞到 120s；`LlmRequest.extra_headers` 恒为空（死字段）；两个 server id sanitize 后重名时 `execute_tool` 取字典序第一个。
- **tools**：`cmd /C` 路径 `raw_arg("\"{command}\"")` 无转义（只影响显式选 cmd 的用户，`/S /C` 本身无完美方案）；`workspace_pick_directory`/`system_pick_shell` 在 async 命令里调 `blocking_pick_*`；`read.rs` `offset`/`limit` 负数回落默认与 schema `minimum: 1` 不一致；`ls`/`grep`/`find` 三处各自 `canonicalize(&ctx.cwd)` 并回落。
- **config**：`permission_mode` 是 `Option<String>` 无枚举校验，未知值（`"Readonly "`）静默当 full；`merge_settings` 不合并 `timeline`/`schema`/`unknown_fields`；`default_max_goal_rounds` 允许项目级覆盖（项目可设 1000 让 agent 无限循环）；`migrate_legacy_config` 在每次 `PiPaths::resolve()` 都执行两次 stat；`home_dir()` 不可得时静默用 `./.pragent`；`mask_key` 阈值 8 过低；`is_local` 用 `contains("localhost")`（`notlocalhost.evil.com` 被判 local）；`normalize_updater_error_message` 用 `contains("404")` 误报；CLI stdin `read_to_string` 无上限；`config/models.rs:223-506` 约 280 行 `builtin_providers()` 死代码；`tauri.conf.json:26` 生产 CSP 放行 `localhost:*`；`capabilities/default.json` 的 `opener:default` 已含无限制 `allow-open-url`，下面的 `vscode://` 限制形同虚设；`Cargo.toml` `tokio = features=["full"]`；`lib.rs` 测试模块 2077 行与生产代码混在一个文件。
- **测试**：e2e 的 `rx.recv().await` 循环无超时；mock handler 里的 `assert!` 跑在 spawn 任务中 panic 被吞。

---

## 5. 旧问题回归核对（上一轮 11-27 报告）

### 5.1 上一轮 P1（后端部分）
| 旧编号 | 问题 | 状态 | 当前代码证据 |
|---|---|---|---|
| P1-1 | 子代理结束前窗口内消息丢失 | **已修复** | `manager.rs:907-928` 在 `child_lock` 下 drain 收件箱并移出 live 表，残留触发新 epoch 或落盘 |
| P1-2 | 根代理漏收子代理结算 | **已修复** | 新增 `settling` 表（L253）；`has_active_children:382-385` 同时查 live+settling；通知推送后才移出 settling 并 `bump_inbox_signal` |
| P1-3 | 冷恢复绕过权限/工具/MCP | **已修复** | `manager.rs:1216-1234` 检查 `is_enabled()`；`RunScope` 持久化 tools/api_key/mcp_manager；权限取 `strictest_permission` 五路 |
| P1-4 | 孙代理不继承父有效权限 | **已修复** | `manager.rs:561-565` `effective_perm` 纳入 `parent_run_options.permission_mode_override` |
| P1-5 | reqwest 跟随重定向泄露 key | **已修复** | 5 处 Client 均 `Policy::none()`（`registry.rs:21`、`config_cmd.rs:104`、`oauth.rs:184/288`、`mcp/client.rs:481`）；`registry.rs:23` 改 `.expect()` 不再静默回退 |
| P1-6 | git fsmonitor/textconv | **已修复** | `git.rs:26` `-c core.fsmonitor=false`；`272-274` 改 `cat-file blob`；`CREATE_NO_WINDOW` 齐全 |

### 5.2 上一轮 P2（后端部分）
| 旧编号 | 问题 | 状态 | 说明 |
|---|---|---|---|
| P2-1 | 根取消后 straggler 泄漏到下一 run | **已修复** | 推送前校验 `parent_run_id` 与 `closing_roots` |
| P2-2 | 子代理中止不取消孙代理 | **已修复** | `cancel_subtree:416-422`，结算前无条件调用 |
| P2-3 | drain 只取一次快照 | **已修复** | 改为 20ms 重扫 + `closing_roots` 拦截新 spawn |
| P2-4 | 子任务 panic 无 Drop guard | **部分修复** | 子代理路径已有 `catch_unwind`；**根 run 路径仍无保护**（本轮 P2-1） |
| P2-5 | DashMap Ref 跨 await | **已修复** | `list_subagent_models`/`list_agents` 均先 `Arc::clone` 再 drop |
| P2-6 | 表只增不减 | **部分修复** | `unregister_root` 清理 pool 和 idle locks；`settled_children` 保留作冷恢复索引（有意为之，建议注释声明） |
| P2-7 | 重建树丢祖先；async 上同步 IO | **部分修复** | 祖先链已传递完整；同步 `read_dir`/`open` **仍存在**（本轮 P2-3） |
| P2-8 | 收件箱整体 drain 中途失败全丢 | **部分修复** | 子代理侧 `persist_subagent_inbox_items` 已改 continue；用户队列侧 `flush_queued_inputs` **仍 break**（本轮 P2-2） |
| P2-9 | JSONL 半行拼接 | **已修复** | `manager.rs:278-298` 单次 `write_all` + 追加前补 `\n` 隔离残片 |
| P2-10 | OpenAI Chat 分片缺 index 新建调用 | **部分修复** | 新增 `resolve_tool_pos`，单调用正确；多调用交错裸续传仍错配（本轮 P2-17） |
| P2-11 | Windows cmd /C 只杀 cmd | **已修复** | `client.rs:313-329` `Drop for StdioClient` 调 `taskkill /T /F` |
| P2-12 | MCP 超时/404 后永久错误 | **已修复** | `manager.rs:211-216` 15s 后可重连；400/404 触发重新 initialize |
| P2-13 | 错误响应体不截断不脱敏 | **已修复** | 4 个适配器 HTTP 错误路径均 `sanitize_error_body`；遗留 `anthropic.rs:292` 流内和 `config_cmd.rs:347` 探测接口（本轮 P2-19、P3） |
| P2-14 | DPAPI 解密失败覆盖原密文 | **已修复** | `auth.rs:95-98` 保留密文写回；但 Oauth 路径会把密文当 token 返回（本轮 P2-28） |
| P2-15 | Unix 原子写 mode 0644 | **已修复** | `config/mod.rs:69-73` `_private_mode` 时 `& 0o600` |
| P2-16 | OAuth 刷新吞错/无 secret/未校验 URL | **部分修复** | 吞错改为 `error!` ✅、`tok_url` 重校验 ✅；`client_secret` **未修复**（本轮 P2-27） |
| P2-17 | bash >10MB 每 4KB drain | **已修复** | `bash.rs:591-594` 超 2×cap 才 drain |
| P2-18 | ConPTY 收不到 EOF 实例泄漏 | **未修复** | `pty.rs:96-108` 仍仅在 `Ok(0)`/`Err` 时退出（本轮 P2-23） |
| P2-22/23/26 | 流内错误分类 / SAFETY 映射 / 拒绝非 SSE | **已修复** | 四个适配器均已落地 |
| P2-29 | AppError 序列化为字符串 | **未修复** | `error.rs:56` 仍 `serialize_str`（可维护性，非正确性） |
| P2-31 | 配置刷新无 generation | **未修复** | `config_cmd.rs:23-26` 无版本号 |

### 5.3 更早一轮 FIXES_APPLIED 声称已修复的抽查
| 编号 | 状态 | 说明 |
|---|---|---|
| P1-1 auth.json 明文 / dpapi 可读 | **已修复** | — |
| P1-2 OAuth 登录 `AuthStore::load?` | **已修复** | `oauth.rs:243` |
| P1-3 不内置 Provider | **已修复** | 但 `builtin_providers()` 约 280 行成死代码 |
| P1-6 原子替换保留 mode | **已修复** | — |
| P1-7 探测接口只对已配置 URL 带 key | **已修复** | `same_provider_url` 校验 |
| P1-8 git diff 拒绝 symlink | **已修复** | — |
| P1-9 run 结束 flush 队列 | **已修复** | 但有 P2-2 边界缺陷 |
| **P1-10 运行中删除会话返回错误** | **回退** | 对 `session_load` 加载的历史会话失效——本轮 **P1-2** |
| P2-10 图片解码失败不发原始字节 | **部分修复** | 只对 >3.5MB 成立——本轮 **P1-5** |

---

## 6. 工作区未提交改动（4 个后端文件）的审查意见

| 文件 | 改动 | 结论 |
|---|---|---|
| `llm/mod.rs` | `parse_retry_after_ms` 改 `saturating_mul` + 2 个单测 | ✅ 正确 |
| `mcp/config.rs` | 非回环地址拒绝明文 http（loopback 判定含 IPv6） | ✅ 逻辑正确，但只在 save 路径生效（P2-15） |
| `mcp/client.rs` | HTTP MCP 加 30s TTL 的 tools 缓存 | ⚠️ 方向对，但时间戳先于刷新更新、失败不回滚（P2-13） |
| `subagent/manager.rs` | `send_message` 64KB 上限；`interrupt_from_ui` 对已结束目标校验所有权 | ✅ 正确；但 `interrupt_agent`（LLM 路径）对不存在目标仍返回 Ok（P2-4） |

---

## 7. 建议修复顺序

1. **提交前必须修**：
   - **P1-2**（`session_delete` canonicalize）：一行改动，消除运行中删文件 + 幽灵文件；
   - **P1-6**（测试隔离）：至少给 5 个读者测试加 `TEST_ENV_LOCK`，否则 CI 随机红；`test_bash_overflow` 改用 `resolve_with_dir` 停止污染真实 `~/.pragent`；
   - **P1-4**（`omit_closing_text`）：删两行调用即可。
2. **紧随其后**：
   - **P1-1**（Gemini 并行同名工具）：正确性 bug，Gemini 用户必现；
   - **P1-3**（流式后重试文本重复）：加 `emitted_output` 标志；
   - **P1-5**（非图片字节透传）：decode 失败返回空 `data`；
   - P2-1（根 run panic 保护）、P2-2（flush 队列 break）、P2-12（MCP 结果截断）、P2-13（TTL 时间戳顺序）、P2-15（`connect` 调 `validate`）。
3. **一到两周内**：P2-3~P2-11（session/子代理的同步 IO、孤儿 ToolResult、压缩边界）、P2-20~P2-24（edit 行尾、git 阻塞、硬编码跳过、ConPTY）、P2-25~P2-29（apiKey 脱敏、OAuth 回调、client_secret、inline bash 语义）。
4. **持续清理**：P3。优先删死代码（`builtin_providers` 280 行、`estimate_context_tokens`、`extra_headers`、`inbox_seq`）。

---

## 8. 审查边界

- 没有调用真实的 LLM 或 MCP 服务；没有在 macOS/Linux 上实际运行。
- 竞态类问题（P1-2 的幽灵文件、P1-4 的重复通知、P2-10 TOCTOU、P2-11 压缩 leaf 竞态）是通过代码路径分析得出的，**没有写复现测试**。P1-6 的 flaky 在本地实际复现 1 次（首次全量运行），后续 4 次均通过。
- 标"待验证"的条目需要实际运行确认：Gemini 无 id 时多调用的 `partialArgs` 归属规则；Windows ConPTY 子进程继承句柄时 EOF 行为；`cmd /S /C` 对含元字符命令的实际解析。
- 未审查前端代码（除为校准 git 刷新频率和 apiKey 使用方式做的 grep）；未审查 `src-tauri/tests/` 下 3000 行 e2e 测试的实现细节。
- 行号以当前工作区 `read` 输出为准（PowerShell `Measure-Object -Line` 与 `read` 的总行数有差异，报告中一律采用 `read` 行号）。
