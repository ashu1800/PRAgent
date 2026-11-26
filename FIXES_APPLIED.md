# PRAgent 修复进度

> 状态日期：2026-11-26  
> 对应审查报告：[CODE_QUALITY_REVIEW.md](<E:/PRAgent/CODE_QUALITY_REVIEW.md>)  
> 本文件记录本轮实际修改；审查报告保留原始问题清单，不随修复改写。  
> 会话库独立：PRAgent 默认会话目录为 `~/.pragent/sessions`，不再扫描/共享 Pi 的 `~/.pi/agent/sessions`；显式设置 `PRAGENT_AGENT_DIR`/`PI_CODING_AGENT_DIR` 时使用该目录下的 `sessions/`。

## 1. 当前结论

- **P0：1/1 已修复**
- **P1：14/14 已修复**
- **P2：除 P2-2（导出路径产品决策）外已修复**
- **P3：已处理 P3-1/2/4/5/7/8/12/13/14/15/16/18/19；其余为产品/架构或维护性低优先级项**

## 2. P0 / P1 完成清单

| 编号 | 状态 | 修复内容 |
|---|---|---|
| P0-1 | 已修复 | `PiPaths` 配置默认改为 `~/.pi/agent` 与 `<cwd>/.pi`；会话库单独使用 `~/.pragent/sessions`；支持 `PI_CODING_AGENT_DIR`，保留 `PRAGENT_AGENT_DIR` 和旧目录回退；前端文案同步 |
| P1-1 | 已修复 | `auth.json` 恢复 Pi 兼容明文写入；旧 `dpapi:v1:` 仍可读取，下次保存迁移为明文 |
| P1-2 | 已修复 | OAuth 登录改用 `AuthStore::load(auth_path)?`，解析失败不再用空 store 覆盖全部凭据 |
| P1-3 | 已修复 | 新增 Anthropic/OpenAI/Google/DeepSeek/OpenRouter/Ollama 六个内置 Provider 与默认模型；`models.json` 可覆盖 |
| P1-4 | 已修复 | 修复 `gemini.rs` clippy；steer E2E 改为启动前注入队列，消除竞态；全仓 `cargo fmt`；CI 门禁已实测通过 |
| P1-5 | 已修复 | bash 实时流 2MB 上限；默认 300s 超时；前端 live output 2MB 截断 |
| P1-6 | 已修复 | 原子替换保留原 Unix mode 与 Windows 只读属性 |
| P1-7 | 已修复 | 探测接口只有在请求 URL 与已配置 base URL 一致时才读取已存 Key；任意 URL 不再携带 stored secret |
| P1-8 | 已修复 | git diff 拒绝 symlink，并校验 canonical path 位于仓库根内 |
| P1-9 | 已修复 | run 结束/取消/异常统一 flush 未消费的 steering/follow-up 到 session |
| P1-10 | 已修复 | 运行中删除会话返回明确错误；改为 async 锁定位内存会话，避免 try_lock 漏项 |
| P1-11 | 已修复 | createNewSession/openSession 共用请求序号；过期请求不再覆盖当前会话或 workspace |
| P1-12 | 已修复 | `resumeQuery: null` 改为 `!= null` 判断，类型同步为 `string \| null` |
| P1-13 | 已修复（窗口化） | 最近 300 条窗口渲染 + `content-visibility`；流式 Markdown 80ms 节流，避免每 token 重解析 |
| P1-14 | 已修复 | Gemini functionCall 保留官方 id、累积 `partialArgs`、functionResponse 回传 id；Gemini 3 使用 `thinkingLevel` |

## 3. P2 已修复

| 编号 | 修复内容 |
|---|---|
| P2-1 | 无摘要切分支时追加 `SessionInfo` 标记载体，重启后 active leaf 可恢复 |
| P2-2（部分） | `session_load` 增加 sessions 目录 canonical 校验；`session_export_html` 的导出路径仍由用户选择 |
| P2-3 | `SessionLine.raw_payload` 保留 unknown 扩展行原始 JSON；`fork_from` 原样写回；新增回归测试 |
| P2-4 | `SessionManager.load_warnings` 记录损坏行，`SessionLoadedState.loadWarnings` 传给前端并展示警告 |
| P2-5 | 分支切换增加 `branch_switches` 互斥标记；摘要 await 期间拒绝新 run，并阻止并发分支切换 |
| P2-6 | inline bash 先落盘 `BashExecution`，再释放 active handle |
| P2-7 | 自动压缩直接使用 `build_context.estimated_tokens`，避免旧 usage 重复触发 |
| P2-8 | bash 完整输出边读边写临时文件；内存只保留尾部 10MB，截断提示指向完整日志 |
| P2-9 | 文件树改用 `WalkBuilder` 尊重 `.gitignore`，跳过 symlink，节点上限 5000 |
| P2-10 | 图片解码改为 `spawn_blocking` + `image::Limits`（64MB/12000px 上限），解码失败不发送原始超大字节 |
| P2-11 | edit 模糊匹配预归一化 haystack，去掉每行重复分配 |
| P2-12 | Unix PTY 关闭改为 `kill -9 -<pid>`，杀进程组 |
| P2-13 | grep 增加 20,000 文件上限；find 增加 200,000 遍历条目上限 |
| P2-14 | 启动 bash 时清理 24 小时前的 `pi-bash-*.log` |
| P2-15 | Anthropic/Gemini 只回传本协议生成的 thinking signature |
| P2-16 | OpenAI Responses reasoning item 序列化到 thinking signature，补充 `include:["reasoning.encrypted_content"]` 并原样回传 |
| P2-17 | OpenAI Responses 的 tool result 图片改为 `input_image` 数组，不再变成占位文本 |
| P2-18 | OpenAI Responses 默认 `store:false`，只有显式 compat 才开启 |
| P2-19 | OpenAI Chat 工具增量缺 `index` 时按 id/name 分配稳定位置，避免多个工具合并 |
| P2-20 | OpenAI Chat 推理模型自动使用 `max_completion_tokens` |
| P2-21 | Anthropic SSE 缺失 `event:` 时回退到 `data.type` |
| P2-22 | Anthropic/OpenAI/Responses 流内错误补充 `api_error`/`timeout_error`/`server_error` 可重试分类 |
| P2-23 | Gemini/OpenAI/Anthropic 的 SAFETY/content_filter/refusal 映射为错误而非正常 Stop |
| P2-24 | provider 读超时 120s → 600s，适配长 reasoning |
| P2-25 | Retry-After 受 `max_delay_ms` 上限约束并加入 0–249ms 抖动 |
| P2-26 | 四个适配器拒绝 HTTP 200 但非 SSE 的响应（代理错误页） |
| P2-27 | `find_resolved_model` fallback 保留 provider headers |
| P2-28 | `config_get_state` 按 `enabledModels` 过滤 resolved providers |
| P2-29 | `AppError` 序列化为字符串，前端不再显示 `[object Object]` |
| P2-30 | pending user 消息按 text + 图片数去重，避免重新打开会话时重复显示 |
| P2-31 | 配置刷新加 generation；ModelsSettings 保存使用最新 store bundle，减少旧快照覆盖 |
| P2-32 | Terminal spawn 先缓冲 data/exit，等 terminalId 确定后投递，消除 TDZ |
| P2-33 | 设置/会话树 modal 增加 `useFocusTrap` 焦点陷阱、dialog/aria；文件树/侧栏/树节点补 button 语义与键盘操作；关闭按钮补 aria-label |
| P2-34 | AppShell/TitleBar 改为细粒度 store selector，避免整个 store 重渲染 |
| P2-35 | StatsPills 不再订阅完整 streaming 对象，改为 300ms 定时读取最新状态 |
| P2-36 | live tool/live inline bash 输出统一 2MB 截断 |
| P2-37 | `session_load` 优先复用同一路径的内存 manager，runFinished 不再全量重解析 JSONL |
| P2-38 | 聊天滚动监听改 requestAnimationFrame 节流 |
| P2-39 | 权限切换按钮在 full 模式也显示 |
| P2-40 | 全局快捷键在输入框内忽略裸键，保留带修饰键快捷键 |

## 4. 本轮未完成 / 后续

| 编号 | 状态 | 原因 / 建议 |
|---|---|---|
| P2-2（部分） | 部分 | `session_export_html` 目标路径仍由用户显式选择；是否限制到固定导出目录需产品决策 |
| P3 其余 | 部分 | P3-1/2/4/5/7/8/12/13/14/15/16/18/19 已处理；P3-3（口径说明）、P3-6（远程图片 CSP 产品决策）、P3-9（store 已捕获 compact 错误）、P3-10（终端隔离产品决策）、P3-11（大文件拆分）、P3-17（GUI 崩溃弹窗）、P3-20（serde_yaml 迁移）、P3-21（CI 依赖审计）暂缓 |

## 5. 验证记录

```text
cargo fmt --check                         通过
cargo clippy --all-targets -- -D warnings 通过
cargo test                                21 lib + 9 e2e 全部通过
pnpm lint                                 通过
pnpm test                                 8/8 通过
pnpm build                                通过（仍有 >500kB chunk 警告，非本轮引入）
```

## 6. 变更范围提示

- 后端：`src-tauri/src/config/{paths,auth,oauth,models,mod}.rs`、`llm/{mod,registry,anthropic,openai_chat,openai_responses,gemini}.rs`、`agent/runner.rs`、`commands/{session_cmd,agent_cmd,config_cmd}.rs`、`tools/{bash,edit,read}.rs`、`workspace/{mod,git}.rs`、`terminal/pty.rs`、`session/manager.rs`、`error.rs`、`lib.rs`、`tests/e2e_agent.rs`。
- 前端：`App.tsx`、`types/ipc.ts`、`lib/i18n.ts`、`stores/{useSessionStore,useConfigStore}.ts`、`components/chat/{ChatView,Composer,MarkdownRenderer}.tsx`、`components/layout/{AppShell,TitleBar}.tsx`、`components/settings/{SettingsModal,ModelsSettings}.tsx`、`components/tree/SessionTreeModal.tsx`、`components/workbench/{TerminalTab,FileTreeTab}.tsx`。
- 工程：`.gitignore`。
