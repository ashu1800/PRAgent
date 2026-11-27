# PRAgent 前端深度审查（2026-11-27）

> 范围：`src/` 全部 60 个文件（约 1.9 万行），以及 `index.html`、`vite.config.ts`、`tauri.conf.json`（CSP）、`capabilities/default.json`。
> 方法：
> - 4 路并行只读审查：状态层/IPC、聊天渲染/流式、输入/交互、布局/设置/工作台/安全。
> - 实际运行：`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm audit --prod`。
> - 关键条目由主审人工复核源码，已复核的标 ✔。
> - 本文只列新发现，或旧报告（`CODE_REVIEW_2026-11-27.md`、`CODE_QUALITY_REVIEW.md`）里仍未解决的条目。

## 1. 结论

| 级别 | 数量 | 说明 |
|---|---|---|
| P0 | 0 | 没有发现数据丢失或可利用的安全问题 |
| P1 | 5 | 1 个功能完全失效，1 个竞态导致会话错位，3 个长会话交互问题 |
| P2 | 26 | 竞态、重复提交、状态丢失、权限 scope、表单覆盖等 |
| P3 | 约 30 | 可访问性、i18n、清理、工程项 |

**基线检查**
- `tsc --noEmit` 通过。
- 前端测试 16/16 通过。
- `pnpm build` 通过，但 `index` chunk 有 582 kB（gzip 后 162 kB）。
- `pnpm audit` 报告 1 个低危漏洞：katex 0.16.47，GHSA-238p-pmpm-9mq7，需升级到 0.18.2 及以上。

**总体评价**
- 上一轮修复的质量不错：会话打开与新建的序号保护、Markdown 渲染 memo、子代理检查器防乱序、审批卡片防重复点击、`role=button` 键盘守卫，都已核实生效。
- 剩余问题集中在三处：
  1. 一些异步 action 还没加序号保护（分支切换、复刻、删除、列表、资源）。
  2. 300 条窗口化之后的滚动、导航与 memo 链。
  3. Tauri 权限 scope 配置不全。

**修复进度（2026-11-27 更新）**
- 图例：✅ 已修复；◐ 部分修复；无标记表示未修复。
- 已修复：P1-1 至 P1-5；P2-1、2、3、8–15、17、18、19、21、22、23、24、26。均通过 `pnpm lint`、`pnpm test`（18/18）、`pnpm build`、`cargo clippy -D warnings`，并已在实机上逐项验证。
- 部分修复：P2-20。流式期间已不再高亮、不写缓存；Shiki 缓存按字节限制上限还没做。
- 未修复：
  - P2-4、5、6、7、16：标“待验证”，需先写最小复现，确认后端事件时序。
  - P2-25：需要改后端，也涉及产品决定。
  - `text-muted` 对比度、标题栏双击（待验证）。
  - 第 4 节全部 P3。
- 行为变化：
  - MCP 编辑框里有值的项显示为 `********`，要清空某项得删掉整行。
  - 不在白名单里的图片格式（如 SVG、HEIC）会直接提示不支持。

## 2. P1

### P1-1 ✔ “在资源管理器中打开”全部失效（已修复）
- **位置**：[capabilities/default.json:17](<E:/PRAgent/src-tauri/capabilities/default.json#L17>)；调用点在 [TitleBar.tsx:165](<E:/PRAgent/src/components/layout/TitleBar.tsx#L165>)，以及 [LeftSidebar.tsx:296](<E:/PRAgent/src/components/layout/LeftSidebar.tsx#L296>)、[:357](<E:/PRAgent/src/components/layout/LeftSidebar.tsx#L357>)。
- **原因**：
  - `opener:allow-open-path` 没有配置 scope。
  - opener 2.7.3 的 `is_path_allowed` 要求 `self.allowed.iter().any(...)`（scope.rs），allowed 列表为空时一律返回 `ForbiddenPath`（commands.rs:65-68）。
  - 前端只 `console.error`，用户看不到任何提示。
- **修复**：
  - 改用 `revealItemInDir`。`opener:default` 已包含 `allow-reveal-item-in-dir`，语义也更贴切。
  - 或者给 `allow-open-path` 配置 `$HOME/**` 这类 scope。

### P1-2 ✔ 切换分支 / 复刻时没有防乱序，视图会被拉回旧会话（已修复）
- **位置**：[useSessionStore.ts:676-701](<E:/PRAgent/src/stores/useSessionStore.ts#L676-L701>)
- **触发**：
  1. 切换分支并勾选“总结被放弃分支”。这一步要调用 LLM，需要几秒。
  2. 在等待期间打开会话 B。
- **影响**：
  - 结果返回后，代码无条件执行 `current: loaded`，视图跳回 A。
  - 输入框里留着的是 B 的草稿，之后发送会发到 A。
- **修复**：两处都加上 `const reqSeq = ++openSessionSeq`，返回后用 `if (reqSeq !== openSessionSeq) return` 丢弃过期结果。

### P1-3 ✔ 导航栏跳转到窗口外的 turn 时没有反应（已修复）
- **位置**：
  - [ChatView.tsx:482](<E:/PRAgent/src/components/chat/ChatView.tsx#L482>)：传给导航栏的是全量 `entries`；
  - [:290](<E:/PRAgent/src/components/chat/ChatView.tsx#L290>)：只渲染最后 300 条；
  - [:365-373](<E:/PRAgent/src/components/chat/ChatView.tsx#L365-L373>)：`querySelector` 找不到目标时什么也不做。
- **触发**：会话超过 300 条后，点击导航栏上较早的点。
- **修复**：找不到目标时先 `setShowAllEntries(true)`，等 layout effect 渲染完再滚动过去。

### P1-4 ✔ 流式输出时很难手动向上滚（已修复）
- **位置**：
  - [ChatView.tsx:323-353](<E:/PRAgent/src/components/chat/ChatView.tsx#L323-L353>)：同步贴底、2 次 rAF、`ResizeObserver` 三路贴底；
  - [:60-65](<E:/PRAgent/src/components/chat/ChatView.tsx#L60-L65>)：另一处贴底；
  - [:293-300](<E:/PRAgent/src/components/chat/ChatView.tsx#L293-L300>)：`autoStick` 要等 rAF 之后按 64px 阈值判断。
- **影响**：内容每 45ms 增长一次，`ResizeObserver` 每次都把滚动条拉回底部。用触控板小幅滚动时（单次滚动距离 <64px），`autoStick` 永远变不成 false。体感需要实机确认。
- **修复**：
  - 在 `wheel`、`touchstart`、`keydown` 等用户主动操作时，立即把 `autoStick` 置为 false；
  - 贴底只保留 `ResizeObserver` 一条路径。旧报告 §4 的“两次贴底”与此合并。

### P1-5 ✔ memo 链失效，ChatView 每次重渲染都要重算全部 300 条（已修复）
- **位置**：
  - [ChatView.tsx:290-291](<E:/PRAgent/src/components/chat/ChatView.tsx#L290-L291>)：`slice` 和 `groupEntriesIntoTurns` 没有 memo；
  - [:192-205](<E:/PRAgent/src/components/chat/ChatView.tsx#L192-L205>)：`toolResultMap` 依赖整个 `current`；
  - `TaskTurn.tsx:77`：没有 `memo`；`TaskTurn.tsx:108-113`：每次渲染都重跑 `planProcessSegments`。
- **触发**：滚动跨过 turn 边界（`setActiveTurnId`）、每条消息落盘、`liveInlineBash` 有输出。
- **影响**：长会话滚动和运行时卡顿。具体量级需要用 profiler 确认。
- **修复**：
  - 用 `useMemo([entries, showAllEntries])` 包住分组结果；
  - `TaskTurn` 加 `memo`；
  - `toolResultMap` 改为结构共享，或者每个条目只传入自己对应的结果。

## 3. P2

### 3.1 状态层与 IPC
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 1 ✅ | ✔ [useSessionStore.ts:522-547](<E:/PRAgent/src/stores/useSessionStore.ts#L522-L547>) | `deleteSession` 用 await 之前拿到的 `cur` 做比较：删 A 的过程中打开了 B，B 会被清空；删除非当前会话时，不清理 `runStates`、`draftsBySession`、`activeRunSessionIds`；所有删除都不清理 `subagentTrees`、`pendingDeltaBuckets`；迟到的流事件会把 `runStates` 重新建出来 | 在 set 内部改判 `s.current?.sessionId`；按 sessionId 清理全部 6 处；维护一个 `deletedSessionIds` 集合，拦截迟到事件 |
| 2 ✅ | useSessionStore.ts:416-423 | `loadSessionList` 没有序号保护。多个 `runFinished`、删除、重命名并发时，旧列表会覆盖新列表，已删除的会话会重新出现 | 加 `listSeq` |
| 3 ✅ | useConfigStore.ts:46-53 | `refreshResources` 没有防乱序。快速切换工作区后，B 会显示 A 的 skills 和模板 | 参照 `refreshConfig` 的写法加序号 |
| 4 | useSessionStore.ts:364-373 | #23 的残留：版本号只校验请求时用的键，但写入时同时写了 `rootSessionId` 键，旧快照可能覆盖根会话的新树（待验证） | 改为全局写入序号 |
| 5 | useSessionStore.ts:780 / agent_cmd.rs:64-97 | `sendPrompt` 忽略后端返回的 `queued:true`，界面可能一直显示“运行中”。是否成立取决于后端的事件时序（待验证） | 收到 `queued` 时撤销乐观条目，并改走 steer 的展示 |
| 6 | useSessionStore.ts:895-899 | `abortRun` 完全依赖 `runFinished` 事件，事件通道失效时会卡在运行状态（待验证） | 加 3s 超时，超时后在本地兜底重置 |
| 7 | useAppStore.ts:359-381 | 多数 setter 都会立即调用 `persistPrefs`，并发写入时旧快照可能最后落盘（待验证） | 统一走已有的 `schedulePersistPrefs` 防抖，或串行化 |

### 3.2 输入区与交互
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 8 ✅ | ✔ [Composer.tsx:587](<E:/PRAgent/src/components/chat/Composer.tsx#L587>)、[:654](<E:/PRAgent/src/components/chat/Composer.tsx#L654>)、[:681](<E:/PRAgent/src/components/chat/Composer.tsx#L681>) | `handleSubmit` 没有“提交中”标记，而 `createNewSession` 和 `setPlanMode` 的 await 都发生在清空草稿之前。连按两次 Enter 会重复发送，或者留下一个空的孤儿会话（useSessionStore.ts:450 只丢弃结果，不清理后端已建的会话） | 加 `submittingRef`，在 finally 中复位 |
| 9 ✅ | ✔ [Composer.tsx:554](<E:/PRAgent/src/components/chat/Composer.tsx#L554>)、[:590-607](<E:/PRAgent/src/components/chat/Composer.tsx#L590-L607>) | 输入 `/goal edit` 不带参数时，trim 之后会落入 `/goal ` 分支，目标被设成字面量 `"edit"`，并立刻开始运行 | 先单独拦截 `raw === "/goal edit"` |
| 10 ✅ | Composer.tsx:317-327 | 图片在 `FileReader.onload` 里写入的是“当时的”当前会话，读取期间切换会话会把图片串到别的会话 | 开头记下 `sid`，onload 时校验 |
| 11 ✅ | Composer.tsx:317、984 | 图片没有大小、数量、格式白名单校验，也没有 `onerror`；大图的 base64 会常驻 store，每次按键都要重新拼接 | 只允许 png/jpeg/webp/gif，单张上限 10MB，限制数量，并给出提示 |
| 12 ✅ | SubagentInspectorModal.tsx:298、169-179 | 遮罩用 `onClick` 关闭，拖选文字时在遮罩上松开会误关闭；Esc 监听挂在 window 上，用 IME 取消候选词时也会关闭，并清空草稿 | 只有 mousedown 和 click 的 target 都是遮罩时才关闭；Esc 在 dialog 内处理，并跳过组合输入 |
| 13 ✅ | SubagentInspectorModal.tsx:507 | Enter 只判断了 `isComposing`，macOS 的 WKWebView 上用 IME 选词时按回车会直接发送 | 与 Composer 保持一致，补上 `keyCode === 229` |
| 14 ✅ | QueueBanner.tsx:17-22 | 撤回排队消息时，会直接覆盖正在编辑的草稿；没有 catch，也没有防重复点击 | 草稿非空时改为追加；补上 catch 和 pending 状态 |
| 15 ✅ | GoalBanner.tsx:96-118 | 双击“继续”会发出两次 continue | 加 `busy` 状态 |
| 16 | Composer.tsx:688-698 | 发送出错后回滚，草稿可能写到另一个会话里（待验证） | 回滚时写入发送时记下的 sid |

### 3.3 聊天渲染
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 17 ✅ | ChatView.tsx:290、chatTurns.ts:26 | 窗口按条目截断，而不是按 turn 截断：首个 turn 会被截掉一半；运行中每多一条，首个 turn 的 key 就变一次，导致重新挂载、展开状态丢失 | 先对全量分组（memo），再取最后 N 个 turn |
| 18 ✅ | TurnNavigator.tsx:22-29、ChatView.tsx:276-289 vs chatTurns.ts:11 | turn 边界的判断口径不一致：子代理通知在导航栏上会产生点不动的点；已完成的 turn 会把中途的通知集中提到顶部（TaskTurn.tsx:104、160） | 统一复用 `isUserTurnBoundary` |
| 19 ✅ | ✔ [MarkdownRenderer.tsx:128-142](<E:/PRAgent/src/components/chat/MarkdownRenderer.tsx#L128-L142>) | 只覆盖了 `code`，没有覆盖 `pre`，实际 DOM 是 `<pre><div>…<pre>`；没有语言标注的单行围栏代码块会被误判成行内代码 | 改为在 `pre` 层渲染 `CodeBlock` |
| 20 ◐ | MarkdownRenderer.tsx:212、241-247；shiki.ts:24-25、81 | 流式输出时，120ms 防抖不断被重置，高亮一闪一闪；Shiki 缓存的 key 带完整代码，中间态把缓存挤满，最坏情况占用数十 MB；读取时也不刷新 LRU 顺序 | 流式期间不高亮、不写缓存；缓存按字节设上限 |
| 21 ✅ | ToolCallGroup.tsx:123-124、ChatView.tsx:72-97、MessageBubble.tsx:513-560 | 1 个调用和多个调用渲染成不同的组件类型，key 用的是下标；流式消息落盘时整段重新挂载，用户展开的内容、“已复制”状态都会丢失 | key 改用首个 `toolCallId`，并统一外层容器 |

### 3.4 布局、设置、工作台与权限
| # | 位置 | 问题 | 修复 |
|---|---|---|---|
| 22 ✅ | ✔ [AppShell.tsx:56-64](<E:/PRAgent/src/components/layout/AppShell.tsx#L56-L64>)、[:155-157](<E:/PRAgent/src/components/layout/AppShell.tsx#L155-L157>) | 在可编辑元素里也会放行 Esc，`inTerminal` 只在两个分支里判断。运行中在终端 vim 或标题栏重命名框里按 Esc，会中止 Agent；Ctrl+B/P/N 在终端里会被执行两次 | 焦点在终端时一律跳过；abort 时要求焦点不在可编辑元素内 |
| 23 ✅ | ✔ [TitleBar.tsx:167](<E:/PRAgent/src/components/layout/TitleBar.tsx#L167>) | `vscode://` 不在 `opener:default` 允许的 URL 范围内（只允许 mailto/tel/http/https），“用 VS Code 打开”会失效 | 加上 `opener:allow-open-url`，并把 scope 设为 `vscode://file/*` |
| 24 ✅ | SettingsModal.tsx:128、370-444 | 用闭包里的旧 `globalSettings` 合并；4 个输入框无论值是否变化，blur 时都会保存，连续按 Tab 会互相回滚 | 值没变就直接 return；合并时用 `getState()` 读取最新值 |
| 25 | TerminalTab.tsx:83-88；lib.rs:100-104 | 终端不随工作区隔离（`tab.cwd` 从未使用）；页面重载时只在 `RunEvent::Exit` 里 kill，会留下孤儿 PTY | 前端启动时先清理一次已有 PTY；切换工作区时给出提示 |
| 26 ✅ | McpSettings.tsx:61-68、84-87、335-372 | 编辑时把 env 值和 Authorization header 以明文回填；command、url 不做校验；没有 `=` 的行和重复的 key 会被静默丢弃 | 敏感值做掩码，只在修改后才覆盖；补上校验和错误提示 |
| — | tokens.css:29、85、185 | `text-muted` 对比度只有 2.3–2.9，低于 WCAG 4.5；而它大量用在 11px 的说明文字上 | 加深这个颜色 token |
| — | TitleBar.tsx:423 | Tauri 的 drag.js 在 Windows 上已经处理了双击最大化，`onDoubleClick` 再切换一次，可能出现双击后窗口没有变化（待验证） | 删掉 `onDoubleClick` |

## 4. P3（摘要）

- **性能与体积**
  - `index` 有 582 kB，可以懒加载 Settings、SessionTree、SubagentInspector 这些弹窗和 xterm；
  - shiki 改用 `shiki/core` 加语言白名单，并换成 JS 正则引擎，省掉 622 kB 的 wasm；
  - 工作台拖拽调宽时，每次 mousemove 都写 store，并对每个终端发一次 resize IPC（RightWorkbench.tsx:33-37）；
  - 滚动时每帧对所有 turn 调用 `getBoundingClientRect`（ChatView.tsx:310-318），建议改用 IntersectionObserver；
  - 输入框自适应高度用的是 `useEffect`，会闪一帧（Composer.tsx:197-203）；
  - `@` 补全没有防抖（Composer.tsx:264-291）。
- **渲染**
  - katex 没有设置 `maxSize`/`maxExpand`（MarkdownRenderer.tsx:64），超大尺寸的公式可以撑爆布局；
  - Markdown 没有覆盖 `img`。生产环境下 CSP 会拦截远程图片，所以不存在 IP 泄露，但用户会看到破图图标，建议改为显示成链接；
  - 链接只拦截了 `onClick`，中键点击没有拦截（待验证）；
  - ThinkingBlock 的 updater 里有副作用（:143-153），不能用键盘回看，`animate-spin`/`animate-pulse` 没有遵循 reduced-motion；
  - `useSmoothStreamText` 在渲染期修改 ref；
  - 一条消息有多个文本段时，附件展开状态在各段之间共享。
- **状态**
  - `subagentTrees`、`subagentTreeEpoch`、`runStates`、`draftsBySession` 只增不减；
  - `firstTokenAt` 不区分增量类型（影响很小）；
  - 读 localStorage 时没有 try/catch，而且是在模块加载阶段执行，出错时会发生在 ErrorBoundary 之外，直接白屏；
  - `hydrateFromPrefs` 和 index.html 都没有限制字号范围（12–17）；
  - Rust 端的 `Option` 字段在 TS 里写成了 `?:`，应改为 `T | null`；`SessionSummary` 缺少 `origin`、`parentSession`；
  - 多处 `.catch(() => {})` 把错误静默吞掉；
  - `matchMedia` 的监听在 HMR 时会重复注册；
  - `useWorkspaceStore.setCwd` 里有死代码，`expandDir` 没有校验 cwd；
  - 启动失败后点“重试”会把用户从当前会话拉走（App.tsx:165）。
- **交互与可访问性**
  - 图片预览、ModelEffortSelector 打开时焦点不移入、关闭时不归还；
  - 补全弹层缺少 combobox 和 listbox 语义；
  - 没有工作区时，输入卡片只能用鼠标点；
  - 权限循环切换会从 readOnly 一步跳到 full，而且只写全局层；
  - GoalBanner 按 Enter 和失焦可能各提交一次；
  - 终端 tab、应用菜单、拖拽手柄缺少语义和键盘支持；
  - 设置项的 label 没有和输入框关联；把输入框清空后失焦，会写入默认值；
  - 快捷键录制没有冲突检测，还允许绑定单个字母。
- **其他**
  - 运行中执行 `/compact` 会清空草稿，但什么也不做；
  - Diff 在 `null` 时（加载中或出错）显示“无改动”；
  - ErrorBoundary 用了不存在的 `bg-base` token，背景是透明的，而且没有局部 boundary；
  - 终端 web-links 打开链接前没有经过 `isSafeExternalUrl`（opener 的 scope 会兜底）；
  - `ThinkingLevelSlider.tsx` 没有任何地方引用，是死代码；
  - 硬编码文案：THINKING_OPTIONS、`"Copy failed"`、`"done"`、stopReason、ToolCard 的 create/update、`"Drag to reorder"`、TitleBar 中的 Ctrl+B。
- **工程**
  - katex 升级到 0.18.2 及以上；
  - `engines` 改为 `>=22.6`（`--experimental-strip-types` 要求的版本）；
  - 补上 `.gitattributes`（`* text=auto eol=lf`），本次运行 git 时出现了大量 CRLF 警告；
  - `.gitignore` 补上 `.env*`、`*.log`；
  - 生产 CSP 里的 `localhost:*` 应该移到 `devCsp`（前端没有任何 fetch 或 WebSocket）；
  - 7 个新前端文件还没有纳入版本控制（ProcessSegmentRow、SubagentInspectorModal、ui/、processSegments、streamSmoothing、useSmoothStreamText、useStreamingTextHighlight）。

## 5. 旧报告条目核实

| 条目 | 状态 |
|---|---|
| CODE_REVIEW P1-7：Markdown 每帧解析 | 已修复。还剩每 45ms 做一次全量解析，列为 P3 |
| §3.3 #20：检查器过期请求 | 已修复 |
| §3.3 #21：换段时跳字 | 已修复，残留的是渲染期修改 ref |
| §3.3 #22：嵌套 button 的键盘问题 | 已修复 |
| §3.3 #23：子代理树乱序 | 基本修复，残留见 P2-4 |
| §3.3 #24：通知的 rootSessionId | 已修复 |
| §3.3 #25：检查器的 dialog 语义 | 部分修复，残留见 P2-12 |
| §3.3 #26：设置的 label 和无变化也保存 | 子代理两个输入框已修复，其余 4 个仍存在（P2-24） |
| §3.2 #19：open-path 没有 scope | 仍存在，实际是功能失效，升级为 **P1-1** |
| §4：远程图片导致 IP 泄露 | 生产环境不成立（`img-src` 不允许远程源），改为 UX 问题 |
| §4：两次贴底、ThinkingBlock、`subagentTrees`、`pendingDeltaBuckets`、硬编码英文 | 仍存在 |
| QUALITY P2-39、P3-4、P3-8 | 已修复 |
| QUALITY P3-6、P3-7、P3-10 | 仍存在或部分存在 |

## 6. 已确认没有问题的部分

- **CSP 与内联资源**：index.html 的内联脚本由 tauri-codegen 在构建时计算 sha256 并注入 CSP，不会被拦截。`dist/index.html` 里没有内联 `<style>`，不会触发 style-src 的 nonce，`'unsafe-inline'` 仍然有效。
- **主题持久化**：内联脚本和 store 用的 localStorage key 一致。
- **i18n**：`Record<I18nKey,string>` 能在编译期保证中英文 key 一致。
- **序号保护**：`openSession`/`createNewSession`/`refreshConfig` 和 workspace 的 tree/preview/diff 都有序号保护。
- **Markdown 安全**：链接有协议白名单，并通过 opener 打开；没有启用 rehype-raw；Shiki 的输出已经转义。
- **IME**：Composer、审批卡片、GoalBanner 都正确处理了 IME（`isComposing || 229`）。
- **资源清理**：xterm 的 dispose 和 resize 节流正确；终端的 pendingChunks 有上限；各处 interval 都有清理。
- **敏感信息**：API Key 和 OAuth secret 使用 password 输入框。

## 7. 建议修复顺序

1. **P1-1、P2-23**：只改 capabilities 加两个调用点，几行代码，恢复两个失效的功能。
2. **P1-2、P2-1/2/3**：统一给异步 action 加请求序号，集中在 useSessionStore 和 useConfigStore 两个文件。
3. **P2-8、P2-9、P2-22**：提交防重入、`/goal edit` 拦截、Esc 快捷键作用范围，都是小改动，但用户直接能感受到。
4. **P1-3/4/5、P2-17/18**：集中改 ChatView 和 TaskTurn，按 turn 截断窗口、贴底只走一条路径、补齐 memo，改完后用 profiler 复测。
5. **P2-19/20/21**：MarkdownRenderer 的 `pre` 覆盖、流式期间不高亮，以及 ToolCallGroup 的 key。
6. 其余 P2 和 P3，按模块顺带处理。

## 8. 审查边界

- 只做了静态审查和构建产物检查，没有实机运行界面，也没有用 profiler 测量。标“待验证”的条目和 P1-4、P1-5 的体感需要实测确认。
- 后端只查看了与前端契约相关的部分（commands、opener 插件源码）。
