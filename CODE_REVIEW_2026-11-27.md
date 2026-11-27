# PRAgent 深度代码审查（2026-11-27）

> 对象：`E:\PRAgent` 当前工作区。基线是 `b2d4d52`，在它之上还有 38 个已修改文件（+3324/−404）和 11 个未跟踪的新文件，主体是新的 subagent 子系统。
> 方式：只读审查，没有改动任何源码。5 个领域代理并行审查，P1 及以上的问题全部由人工逐条读代码复核。
> 标记：✔ 表示已人工核实；"待验证" 表示只有代码推断、没有实际复现。

## 1. 结论

- **门禁全绿**（本地实测）：`pnpm lint`、`pnpm test` 14/14、`cargo fmt --check`、`cargo clippy --all-targets -D warnings`、`cargo test`（lib 24 + e2e 12 + mcp 3）全部通过。
- **不能直接提交或发布**：
  - 新增的子代理系统有两类缺陷：消息和结果会**静默丢失**，权限会**被放宽**；
  - LLM/MCP/OAuth 的 HTTP 客户端在跟随重定向时会**泄露 API Key**；
  - 11 个新文件还没纳入版本控制，只提交已修改的文件会导致 CI 编译失败。
- **旧修复没有被回退**：抽查了 FIXES_APPLIED.md 中的 P1-9/10、P2-1/3/4/6/7/37 等项，均仍有效。但有 4 处"已修复"并不完整，见第 5 节。

| 严重度 | 数量 |
|---|---:|
| P0 | 0 |
| P1 | 8 |
| P2 | 约 30 |
| P3 | 约 30 |

---

## 2. P1（全部 ✔ 已人工核实）

### P1-1 ✔ 子代理结束前的窗口内，发给它的消息会丢失，但发送方收到"成功"
- **位置**：[manager.rs:767-803](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L767-L803>)、[manager.rs:955-973](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L955-L973>)、[runner.rs:2072](<E:/PRAgent/src-tauri/src/agent/runner.rs#L2072>)
- **原因**：
  - 子代理的 run 返回后，还要经过 `clear_sink`、`forward_task.await`、获取会话锁等多个 await，才在 803 行从 `live_agents` 移除，这段过程不持有 `child_lock`。
  - 在这期间，`send_message` 仍会走"存活"分支，把消息推进一个之后再也不会被排空的收件箱，并返回 `Ok(msg_id)`。
  - `flush_queued_inputs` 只落盘 steering 和 follow-up，不处理 `subagent_inbox`。
- **修复**：
  1. 在 `run_child_epoch` 里持有 `child_lock(child_id)`，依次执行"从 live 表移除"和"排空收件箱"。如果排空出了残留消息，就落盘为 `SubagentMessage` 并冷恢复。
  2. `flush_queued_inputs` 同时落盘 `subagent_inbox`，作为兜底。

### P1-2 ✔ 根代理可能漏收子代理的最终结算结果
- **位置**：[manager.rs:304-311](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L304-L311>)、[manager.rs:803-840](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L803-L840>)、[runner.rs:1021-1138](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1021-L1138>)
- **原因**：
  - `has_active_children` 只检查 `live_agents`。
  - 子代理先在 803 行从 live 表移除，到 837 行才推送结算通知。
  - 根代理如果在这两步之间判定"没有活跃子代理"，就会经 1089 行到 1138 行返回，结算通知被留在收件箱里，没人处理。
- **影响**：委派任务的结果丢失，但 UI 显示 run 正常完成。
- **修复**：
  - 改成先推送通知、再从 live 表移除、最后对根执行 `bump_inbox_signal()`；
  - 或者在根上维护一个"待结算计数"；
  - 同时加上 P1-1 中的 flush 兜底。

### P1-3 ✔ 冷恢复子代理时，绕过当前的权限、工具集和 MCP 限制
- **位置**：[manager.rs:1007-1014](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1007-L1014>)、[manager.rs:1069-1077](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1069-L1077>)
- **原因**：
  - 恢复时 `tools_override: None`、`api_key_override: None`，MCP 总是开启。
  - 权限沿用子代理创建时记录的 `descriptor_perm`，不随后续设置变化。
- **影响**：根代理已经进入 plan/readOnly 模式后，用 `send_message` 唤醒一个当初以 `full` 权限创建的子代理，这个子代理仍能写文件、执行 bash。
- **另外**：冷恢复也不检查 `subagent.enabled`（[manager.rs:1024-1029](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L1024-L1029>)）。
- **修复**：
  - 在 descriptor 中持久化 tools、MCP 开关和 key 来源；
  - 恢复时权限取 `strictest(descriptor, 当前 settings, 发送方有效权限 / plan_mode)`；
  - 恢复前检查 `is_enabled()`。

### P1-4 ✔ 孙代理不继承父代理的有效权限（需要 `maxDepth ≥ 2`）
- **位置**：[manager.rs:486-493](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L486-L493>)
- **原因**：`effective_perm` 只看全局 `permission_mode` 和父会话的 plan_mode，不看父代理自己的 `permission_mode_override`。
- **触发链路**：plan 模式的根派生出 readOnly 的子代理 A；A 的会话本身不是 plan 模式，所以 A 再派生的孙代理拿到 `full`。另外，readOnly 模式下 `subagent` 工具不算"可修改的工具"（[runner.rs:1184-1185](<E:/PRAgent/src-tauri/src/agent/runner.rs#L1184-L1185>)），所以 A 能调用它。
- **已排除的情况**：根代理的 override 始终是 `None`（[runner.rs:284](<E:/PRAgent/src-tauri/src/agent/runner.rs#L284>)），所以默认深度 1 不会触发。
- **修复**：取 `strictest(父 override, settings, plan→readOnly)`。

### P1-5 ✔ 跟随 HTTP 重定向时，API Key 和自定义 header 会发给第三方主机
- **位置**：5 个 reqwest Client 都没有设置 `redirect` 策略：
  - [registry.rs:16](<E:/PRAgent/src-tauri/src/llm/registry.rs#L16>)
  - [config_cmd.rs:100](<E:/PRAgent/src-tauri/src/commands/config_cmd.rs#L100>)
  - [oauth.rs:182](<E:/PRAgent/src-tauri/src/config/oauth.rs#L182>)、[oauth.rs:285](<E:/PRAgent/src-tauri/src/config/oauth.rs#L285>)
  - [mcp/client.rs:423](<E:/PRAgent/src-tauri/src/mcp/client.rs#L423>)
- **原因**：reqwest 默认最多跟随 10 次重定向，跨主机时只剥离 `Authorization`、`Cookie` 等标准头。下面这些都会原样发给重定向目标：
  - `x-api-key`（Anthropic）
  - `x-goog-api-key`（Gemini）
  - models.json 和 MCP 中配置的自定义 header
  - OAuth token 请求在 307/308 时重发的 form（code、verifier、client_secret）
- **连带影响**：旧修复 P1-7 的"同 URL 才携带 key"校验也能借此被绕过。
- **修复**：所有 builder 加 `.redirect(reqwest::redirect::Policy::none())`；需要跟随时用只允许同源的自定义策略。另外 registry.rs:20 构建失败时会静默回退到 `Client::new()`，一并去掉。

### P1-6 ✔ 打开带恶意 `.git/config` 的目录时，git 会自动执行其中的命令（威胁模型有限）
- **位置**：[git.rs:40](<E:/PRAgent/src-tauri/src/workspace/git.rs#L40>)、57、88、[git.rs:270-272](<E:/PRAgent/src-tauri/src/workspace/git.rs#L270-L272>)
- **原因**：Changes 面板刷新时会自动执行 `git status` 和 `git show`，没有任何防护：`core.fsmonitor=<cmd>` 会被执行，`show` 也可能触发 textconv。
- **前提**：`.git/config` 不会随 clone 传播，攻击者需要通过压缩包或共享目录投递完整的仓库目录。
- **修复**：所有 git 调用加 `-c core.fsmonitor=false`；`show` 改用 `git cat-file blob` 或加 `--no-textconv`。

### P1-7 ✔ 流式输出时 Markdown 每帧都完整解析一遍，代码块每帧都被卸载重建
- **位置**：[MarkdownRenderer.tsx:62-151](<E:/PRAgent/src/components/chat/MarkdownRenderer.tsx#L62-L151>)、[useSmoothStreamText.ts:84-86](<E:/PRAgent/src/lib/useSmoothStreamText.ts#L84-L86>)
- **原因**：
  - `useSmoothStreamText` 每帧调用 `setDisplayedLen`，其 state 属于 MarkdownRenderer，导致整个组件每帧重渲染。
  - `<ReactMarkdown>` 没有 memo，所以 45ms 的节流形同虚设。
  - `components` 和插件数组内联在 JSX 里，每次渲染都是新的组件类型，所有 `CodeBlock` 随之重新挂载并重跑 Shiki 高亮，"已复制"等状态也会丢失。
- **影响**：随着长度增长，总开销按平方增长。长回答、公式和表格会明显卡顿，比改动前的 80ms 防抖更差。
- **修复**：只改一个文件：
  - 把 `components`、`remarkPlugins`、`rehypePlugins` 提到模块顶层作为常量；
  - 用 `useMemo(() => <ReactMarkdown …>{renderedContent}</ReactMarkdown>, [renderedContent])` 包住渲染结果。

### P1-8 ✔ 11 个新文件未纳入版本控制，只提交已修改文件会导致编译失败
- **位置**：`lib.rs` 和 `commands/mod.rs` 已经声明了 `subagent`、`subagent_cmd` 模块。
- **未跟踪文件**：
  - `src-tauri/src/subagent/`（5 个文件）
  - `src-tauri/src/commands/subagent_cmd.rs`
  - `SubagentInspectorModal.tsx`
  - `components/ui/FormControls.tsx`
  - `streamSmoothing.ts`、`useSmoothStreamText.ts`、`useStreamingTextHighlight.ts`
- **已确认**：这些文件没有被 `.gitignore` 误忽略。提交前执行 `git add -A`，并用 `git status` 核对。

---

## 3. P2

### 3.1 子代理系统
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 1 | ✔ [manager.rs:262-265](<E:/PRAgent/src-tauri/src/subagent/manager.rs#L262-L265>)、320-348 | 根代理取消后，最多阻塞 10 秒等待子代理退出。超时后，`unregister_root` 清掉 `closing_roots`，遗留子代理的结算结果可能被推入同一会话的**下一次** run | 结算时校验父 handle 的 `run_id`；考虑先向前端发出 RunFinished |
| 2 | runner.rs:1015-1016、378-381 | 子代理被中止时不会取消它的孙代理。孙代理变成孤儿，占用槽位、消耗 token，结算通知也会丢 | 子代理结束时排空自己的子树 |
| 3 | manager.rs:320-348 | `drain_descendants_of` 只取一次快照，清理期间新创建的孙代理不在其中，永远不会被 cancel | 每轮循环重新扫描；插入 live 表后再检查一次 `closing_roots` |
| 4 | manager.rs:767-803 | 子任务 panic 时没有 drop guard，live 条目泄漏，父代理永久等待 | 用 Drop guard 保证执行 remove 并发出通知 |
| 5 | manager.rs:1211-1220 | `list_subagent_models` 跨 `.await` 持有 DashMap 的 `Ref`，有阻塞或死锁风险 | 先 `Arc::clone`，再 await |
| 6 | manager.rs:594/231/224/604/1003 | `settled_children`、`child_locks`、`root_pools`、`state.sessions` 中的子会话只增不减。删除父会话后，子会话的 JSONL 文件成为孤儿 | 根代理 unregister 或会话删除时一并清理 |
| 7 | manager.rs:1490-1494、1586-1600 | 从文件重建子代理树时，深度 ≥3 会丢失中间祖先；状态一律被标为 completed；在 async 线程上同步 `read_dir` 和 open | 传递完整的 ancestors；catalog 中记录子文件路径；用 `spawn_blocking` 包裹 IO |
| 8 | runner.rs:2117-2127 | 收件箱是整体 drain 出来的，中途落盘失败时剩余条目全部丢失 | 逐条 `pop_front`，或在失败时 `push_front` 放回 |

### 3.2 会话、LLM、工具、配置
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 9 | session/manager.rs:271-281 | JSONL 用 `writeln!` 分多次写入。崩溃留下半行后，下一次追加会拼到这半行后面，又坏一行，并打断 `parentId` 链 | 拼好整行后一次 `write_all`；打开时若文件末尾不是 `\n` 先补一个 |
| 10 | openai_chat.rs:262-279 | 参数续传分片缺少 index、id、name 时，每个分片都会新建一个工具调用（旧修复 P2-19 只修了一半） | 记录 `last_tool_pos`，把无标识的分片追加到最近一个工具调用 |
| 11 | mcp/client.rs:288-299 | Windows 上用 `cmd /C` 包装命令，`kill_on_drop` 只能杀掉 cmd 本身，npx/node 进程残留 | 使用 Job Object，或在关闭时执行 `taskkill /T /F` |
| 12 | mcp/manager.rs:98-103,189-195 | 一次超时或 404 之后，服务器永久停在错误状态；404 时也不会重新 initialize | 错误状态加 TTL 和退避重试；收到 404 时重新初始化 |
| 13 | anthropic.rs:77、openai_chat.rs:76、openai_responses.rs:71、gemini.rs:94、mcp/client.rs:446 | HTTP 错误响应体不截断，直接写入 JSONL 和 UI | 截断到约 2KB，并脱敏 `sk-…`/Bearer |
| 14 | config/auth.rs:87-97 | DPAPI 解密失败时返回空串，下一次 save 会把它写回磁盘，原密文永久丢失（旧修复 P1-1 没有覆盖这条路径） | 解密失败时保留原密文，save 时原样写回 |
| 15 | config/mod.rs:44-65 | Unix 下原子写会套用文件原有的 mode，0644 的 auth.json 写完仍然是 0644 | private 模式下 mode 取 `existing & 0o600` |
| 16 | config/oauth.rs:299-331 | 刷新 token 时用 `let _ = store.save()` 吞掉错误，丢失服务端轮换的 refresh_token；刷新请求不带 client_secret；`tok_url` 没有重新校验 | save 失败时返回错误；复用 `validate_oauth_endpoint_url` |
| 17 | tools/bash.rs:221-258 | 输出超过 10MB 后，每读 4KB 都要 `drain` 一次整块缓冲，复杂度为平方级 | 改用 `VecDeque`，或超过 2×cap 时一次性截断 |
| 18 | terminal/pty.rs:92-132 | Windows ConPTY 在 shell 退出后可能收不到 EOF，Exit 事件不会发出，实例泄漏（待验证） | 增加 waiter 线程执行 `child.wait()` |
| 19 | capabilities/default.json | `opener:allow-open-path` 似乎没有 scope 限制（待验证） | 限定为工作区路径或白名单扩展名 |

### 3.3 前端
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 20 | ✔ [SubagentInspectorModal.tsx:49-92](<E:/PRAgent/src/components/chat/SubagentInspectorModal.tsx#L49-L92>) | 旧请求的结果会覆盖新的 transcript；切换子代理时不清空旧内容；`setInterval` 不等上次请求完成就发下一次，请求会堆积 | 用请求序号丢弃过期结果；切换时 `setTranscript(null)`；改为完成后再 `setTimeout` |
| 21 | useSmoothStreamText.ts:27-37 | 在渲染期修改 ref，但 state 没有同步，思考内容换段时会先跳出一段字再回退 | 调用方加 `key`，或改用"渲染期调整 state"的写法 |
| 22 | SessionPanel.tsx、ToolCard.tsx:247-365 | `role="button"` 的行里嵌套了 `<button>`，键盘触发的是外层动作 | 外层 `onKeyDown` 开头加 `if (e.target !== e.currentTarget) return;` |
| 23 | useSessionStore.ts `refreshSubagentTree` | 子代理树刷新没有防乱序，旧结果会覆盖后端推送的新状态 | 加请求序号，或使用快照版本号 |
| 24 | MessageBubble.tsx | 通知气泡把 `currentSessionId` 当作 rootSessionId 传入（待验证） | 与 ToolCard 一致，先从树中查出真正的 root |
| 25 | SubagentInspectorModal.tsx:94-153 | 缺少 dialog 语义和焦点陷阱，在窗口级监听 Esc，拖选文字到遮罩外松开会误关闭 | 复用 `useFocusTrap`，遮罩改为判断 `onMouseDown` 的 target |
| 26 | SettingsModal.tsx 子代理数字输入框 | label 没有和输入框关联；值没变也会写入设置 | 补 `htmlFor`/`id`；未变化时不保存 |

### 3.4 测试与 CI
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 27 | e2e_agent.rs:599、2168、2330 等 | 所有 `rx.recv().await` 循环都没有超时，测试挂住时 CI 会一直挂到 job 超时 | 用 `tokio::time::timeout` 包一层辅助函数 |
| 28 | e2e_agent.rs:2221-2245 | mock handler 里的 `assert!` 跑在 spawn 的任务中，panic 被吞掉，原始断言信息丢失 | handler 只记录请求，断言放到主任务中做 |
| 29 | ✔ [ci.yml](<E:/PRAgent/.github/workflows/ci.yml>) | 没有 `cargo fmt --check`（toolchain 也没装 rustfmt）、没有 `setup-python`（缺 python 时 mcp_e2e 会跳过并显示通过）、没有依赖审计 | 补上这三步；CI 环境下缺 python 时让测试失败 |
| 30 | e2e_agent.rs | subagent 用例缺少：interrupt 授权、槽位释放后复用、显式 `DEPTH_EXCEEDED` 断言、错误路径、`enabled=false`、跨进程冷恢复；abort/parallel 用例依赖时序，请求次数硬编码 | 先给 P1-1、P1-2 补回归用例 |

---

## 4. P3（摘要）

- **子代理**：
  - `interrupt_agent` 对不存在的目标返回 Ok；
  - `subagent_send_message` 的 `root_session_id` 可以填任意 live 子代理的 id，冒充发送方，且消息不限长度；
  - `subagent_cmd` 忽略 `agent_dir_override`；
  - 创建失败后留下孤儿子会话文件；
  - `inbox_seq`、`mark_root_closing` 等是死代码；
  - `_fork_allows_model_selection` 参数没有使用，`subagent_fork` 总是会被下发；
  - token 估算漏算子代理的工具定义和提示词。
- **后端**：
  - Retry-After 中 `secs*1000` 可能溢出；
  - MCP SSE 多行 `data:` 没有拼接，非回环地址允许明文 http，每次调用前都先 `tools/list`；
  - `cmd /C` 拼接参数时没有转义；
  - OAuth 回调的 accept 是串行的，单次读取没有超时；
  - Windows 下 taskkill、git、rg 没有设置 `CREATE_NO_WINDOW`，会闪出控制台窗口；
  - bash 允许 `timeout=0`；
  - 生产 CSP 仍放行 `localhost:*`；
  - 多个 async 命令内做同步 IO；
  - `mask_key` 对短 key 露出过多，`is_local` 用 `contains("localhost")` 判断。
- **前端**：
  - 增量合批在只有工具参数的批次也会提前写入 `firstTokenAt`，中止或删除会话时没有清理 `pendingDeltaBuckets`；
  - `subagentTrees` 永不清理；
  - ChatView 同时用 `useLayoutEffect` 和 `ResizeObserver` 两次贴底；
  - ThinkingBlock 的 updater 有副作用，不支持键盘回看，没有遵循 reduced-motion；
  - 少量硬编码英文（`inspect`、`tree`、stopReason）；
  - Markdown 中的远程图片会直接加载（IP 泄露，存量问题）。
- **工程**：
  - katex 低危漏洞 GHSA-238p-pmpm-9mq7，需要升级到 ≥0.18.2；
  - `index` chunk 571kB，可以懒加载各个 Modal 和 xterm，shiki 改用 core 版本加白名单；
  - `engines` 应改为 `>=22.6`（`--experimental-strip-types` 的要求）；
  - 建议加 `.gitattributes`（`* text=auto eol=lf`）；
  - `.gitignore` 可补上 `.env*`、`*.log`、`__pycache__/`。

---

## 5. 与 FIXES_APPLIED.md 不一致之处

| 条目 | 文件中声称 | 实际情况 |
|---|---|---|
| P1-1 | auth.json 恢复明文，dpapi 可读 | DPAPI 解密失败的路径仍会清空密钥并在保存时写回（P2-14） |
| P1-7 | 探测接口只对已配置的 URL 带 key | 可以借 30x 重定向绕过（P1-5） |
| P2-19 | 缺 index 时分配稳定位置 | 无标识的续传分片仍会各自新建工具调用（P2-10） |
| P1-4 / 验证记录 | "CI 门禁已实测通过"，含 fmt | CI 中没有 fmt 步骤，"fmt 通过"只是本地结果 |

---

## 6. 已确认没有问题的部分

- **并发控制**：
  - `Notify` 等待循环先创建 `notified()` 再检查条件，不会丢失唤醒；
  - `ActivationPool::reserve` 在锁内先比较再插入，是原子的；`max_depth` 每次 spawn 都会检查；
  - std Mutex 统一用 `unwrap_or_else(into_inner)` 处理中毒。
- **项目级配置**：项目级 settings 不能覆盖 `subagent`、`permission_mode`、`shell_path`、`default_tools`，并有测试覆盖。
- **会话兼容与导出**：
  - 新增的 schema 字段都带 `#[serde(default)]`，旧会话可以正常读取；旧版本读到新会话中的未知条目时会保留 `raw_payload`；
  - 导出 HTML 时 `escape_html` 覆盖 5 个字符，`sender_name` 已转义。
- **路径边界**：
  - transcript 路径先 canonicalize 再校验前缀；
  - 工作区路径按组件比较 canonical 路径；
  - MCP 配置只从全局读取，不读项目级。
- **OAuth**：state 校验、PKCE S256、回环地址加随机端口，均正确。
- **前端安全与契约**：
  - Markdown 只放行 http/https/mailto 外链，没有启用 `rehype-raw`；Shiki 输出的 HTML 已转义；
  - Rust 与 TS 的 subagent 相关结构和事件字段一致，Tauri 命令参数一致。

---

## 7. 建议修复顺序

1. **提交前必须修**：
   - P1-8：把新文件一起纳入版本控制；
   - P1-1、P1-2：先在 `flush_queued_inputs` 加收件箱兜底，然后调整"移出 live 表"和"推送通知"的顺序并加锁，各补一个回归测试；
   - P1-3、P1-4：统一权限取 `strictest(...)`，冷恢复前检查 `enabled`；
   - P1-5：5 处 `Policy::none()`，各改一行。
2. **紧随其后**：
   - P1-7：只改 MarkdownRenderer 一个文件；
   - P1-6：git 调用加 `-c core.fsmonitor=false`；
   - CI 补 fmt、python、审计（P2-29），e2e 加超时（P2-27）。
3. **一到两周内**：P2-1 到 P2-8（子代理生命周期与泄漏）、P2-9（JSONL 半行）、P2-14 到 P2-16（凭据）、P2-10（OpenAI Chat 分片）。
4. **持续清理**：其余 P2 和 P3。

## 8. 审查边界

- 没有调用真实的 LLM 或 MCP 服务，没有在 macOS/Linux 上实际运行。
- 竞态类问题（P1-1、P1-2、P2-1 到 P2-3）是通过代码路径分析得出的，没有写复现测试。
- 标"待验证"的条目需要实际运行确认。
