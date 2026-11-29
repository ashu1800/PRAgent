# PRAgent 前端性能 / 流畅度 / 专业度审查（2026-11-28）

> 对象：`E:\PRAgent` 前端（React 19 + Vite 6 + Zustand 5 + Tailwind 4 + Tauri 2），基线 `b0a9da8`，工作区干净。
> 方式：**只读审查**，未改动任何源码。按 6 个域（bundle / 流式热路径 / store 订阅 / 列表布局 / CSS 专业度 / 启动链路）并行审查，**全部 P0/P1 由本人读源码逐条复核**；唯一的 P0 用项目真实模块跑了微基准复现（§1.1）。与同日的 `CODE_REVIEW_FRONTEND_2026-11-28.md`（正确性/安全）不重复。
> 标记：✔ 已人工核实；"推测" 为代码推断未实测。

## 0. 修复状态（2026-11-29 完成）

下文全部 **2 P0 + 11 P1 + 18 P2** 已执行，共 46 个源文件 **+944 / −532**。门禁：`pnpm lint` ✓ 0 错误、`pnpm test` 38/38 ✓（新增 2 个断言：松散列表可切分且 tail 有界、有序列表仍不切）、`pnpm build` ✓、`pnpm test:visual` 30/36（**6 个失败为预存**，在干净基线 `b0a9da8` 上同样失败——测试选择器已落后于 UI 演进，如 `aside button[title*='主题']` 已不存在，与本次改动无关）。

**产物对比（`dist/`）**：

| 指标 | 修复前 | 修复后 |
|---|---:|---:|
| 主包 `index` | 1477 KB | **466 KB**（−68%） |
| 首屏同步 JS（index + 全部 modulepreload） | 2349 KB | **1347 KB**（−43%） |
| `modulepreload` 数 | 7 | **5** |
| `vendor-shiki` | 149 KB + 隐含 608 KB 内联 wasm | **80 KB**（wasm/语言/主题全部懒加载） |
| 语言/主题 chunk | 306 | **54**（2 主题 + 36 语言，各自独立懒 chunk） |
| KaTeX 死字体 woff/ttf | 798 KB | **0**（只剩 19 个 woff2） |
| xterm（288 KB） | 首屏 preload | **懒加载**（首次打开终端） |
| `SettingsModal` 等 5 个 Modal | 在主包 | **独立懒 chunk**（141 KB + 4 个小的） |
| `material-file-icons`（486 KB） | 内联主包 | **独立懒 chunk**（首屏渲染通用图标，表到达后替换） |

| 条目 | 状态 | 修复要点 |
|---|---|---|
| **P0 §1.1** 长列表 tail 不切分 | ✅ | `markdownBlocks.ts` 新增 `BULLET_ITEM_RE`：顶层无序列表项之间的空行可切（有序列表仍不切，否则 `<ol>` 重新编号——已标 `ponytail:` 升级路径）；`MarkdownRenderer` 容器加 `[&>ul+ul]:!mt-0` 抹平相邻列表间距；节流改为 tail 自适应 `45ms → 120ms`（4k 字符起线性） |
| **P0 §1.2(a)** `manualChunks` 失效 | ✅ | 改函数式，按 `node_modules` 路径归组；react-dom/zustand 正确进 `vendor-react`（53 KB → 225 KB）；unified 家族 ~84 个子包归 `vendor-markdown`；`modulePreload.polyfill=false`、`target=esnext` |
| **P0 §1.2(b)** file-icons 486 KB | ✅ | `FileTypeIcon` 改为 `useSyncExternalStore` + 动态 `import("material-file-icons")`，首屏渲染通用文件字形；`manualChunks` 对它返回 `undefined` 保持独立 chunk |
| **P0 §1.2(c)** xterm 首屏 | ✅ | `TerminalTab` 改 `React.lazy`，`terminalMounted` 锁存（首次打开后常驻保 PTY） |
| P1 §2.1 宽订阅 | ✅ | 14 处 `s.current` / `s.runStates` 拆为标量 selector；`LeftSidebar` 会话行抽 `SessionRow = memo`（props 全 primitive）+ `pinnedSet`；`AppShell`/`SubagentInspectorModal` 不再随每个工具事件 / 每帧重渲染 |
| P1 §2.2 ToolCard | ✅ | `ElapsedText` 叶子组件独占 250 ms 定时器；`summaryText` 包 `useMemo`；`ToolCard` 加 `memo` |
| P1 §2.3 Shiki 背靠背 | ✅ | `shiki.ts` 串行队列，每个 `codeToHtml` 之间 `requestIdleCallback` 让出一帧 |
| P1 §2.4 Modal 静态加载 | ✅ | `App.tsx` 5 个 Modal 改 `lazy`，按各自 open 标志门控（关闭态不触发 chunk 加载） |
| P1 §2.5 KaTeX | ✅ | CSS 改为含 `$$`/`\(`/`\[` 时动态 `import()`；Vite 插件 `trimKatexFontFormats` 在 transform 阶段剥掉 woff/ttf `url()`（不维护副本） |
| P1 §2.6 shiki 全量 bundle | ✅ | `shiki/core` + `createHighlighterCore` + 显式 2 个主题；预载语言 16 → 6；`ON_DEMAND_LANGS` 显式映射 36 种（`createHighlighterCore` 无内置语言表，字符串 `loadLanguage` 会抛错）；语言/wasm chunk 由 `manualChunks` 返回 `undefined` 保持懒加载 |
| P1 §2.7 更新检查 | ✅ | 仅 `visibilityState === "visible"` 时检查；回前台 >10 min 补查；`silent` 路径 60 s 节流（失败也写 `lastCheckedAt`，离线不重复真发请求）；手动检查不受影响 |
| P1 §2.8 TimelinePanel 定时器 | ✅ | `timelineActive` 条件依赖 |
| P1 §2.9 setCwd 阻塞 | ✅ | `void setCwd(...)`；`effectiveBundle` 挪到使用处。**P2-7 一并处理**：启动先 `fetchStartupOptionsOnce()` 再 `refreshConfig(startupOpts?.cwd)`，消除 `bundle=null` 窗口（审查的 `bundle?.cwd` 短路**前提不成立**：`ConfigBundle` 无 `cwd` 字段，且 11 处写后强制重读依赖它） |
| P1 §2.10 a11y | ✅ | 3 处 `outline-none` 删除；7 处图标按钮加 `aria-label`（新增 key `settings.clearSearch`） |
| P1 §2.11 mono 字体栈 | ✅ | 删除比例字体 `Source Han Sans SC`/`Microsoft YaHei`；CJK 走 `monospace` 泛型 |
| P2-1 RightWorkbench 常驻 | ✅ | 5 个 tab 条件渲染，仅 Terminal 常驻（展开状态随卸载丢失，已标 `ponytail:`） |
| P2-2 Composer `transition-all` | ✅ | 改 `transition-[box-shadow,border-color]` + `border-transparent` |
| P2-3 StreamingTurnSection | ✅ | `ToolCallGroup` 加 `memo`；`StreamText` memo 子组件（收益接近 0，零成本保留） |
| P2-4 extractThinkingPreview | ✅ | `useMemo` 依赖未平滑的 `thinking` |
| P2-5 TaskTreeView O(N²) | ✅ | 单次遍历建 `childrenOf: Map` + `collapsedSet` |
| P2-6 FileTreeTab | ✅ | `TreeNodeRow` memo；选中态每行自订阅（`!node.isDir` 放进 selector） |
| P2-8 死代码 | ✅ | 删 `.thinking-slider*`、`::highlight(pragent-reveal-*)` 共 82 行 |
| P2-9 字体栈重复 | ✅ | `tokens.css` 抽 `--ui-font-fallback-*`；TS 侧 `getComputedStyle` 读取，删 `BASE_FONT_*` |
| P2-10 常驻 animate-pulse | ✅ | 侧栏更新圆点改静态 |
| P2-11 sticky backdrop-blur | ✅ | 删 `backdrop-blur-xs`，底色改不透明 `bg-elevated` |
| P2-12 wheel effect | ✅ | `wheelHandlerRef` + `[]` 依赖（比枚举 6 个闭包变量更不易漏） |
| P2-13 ToolCallGroup key | ✅ | 单调用分支加 `key` |
| P2-14 局部 ErrorBoundary | ✅ | `compact` + `fallback` prop；`MessageBubble` 外包一层；**错误态刻意粘滞**（不自愈，避免重试循环）；新增 i18n `chat.renderFailed` |
| P2-15 模态圆角 | ✅ | 新增 `--ui-radius-dialog: 16px`，统一 8 处；`ModelsSettings` provider 卡片**回退**为 14px（审查误归类） |
| P2-16 red-400 | ✅ | 改 `--ui-danger` token |
| P2-17 对话框标题 | ✅ | `AppDialog` `<h3>` → `<h2>`；`SettingsModal` 内 7 个 `<h3>` 是 tab 内 section 标题，保留 |
| P2-18 Tooltip | ✅ | 两分支统一 `:focus-visible`；cloneElement 分支加 `aria-describedby` |

**修复引入的契约/行为变化**（发布前需知）：
1. `FileTypeIcon` 首次渲染显示通用文件字形，图标表（486 KB）到达后替换为真实图标（Tauri 本地毫秒级）。
2. 设置面板 / 快捷键表 / 会话树 / 子代理面板 / 更新弹窗首次打开有 `Suspense` 空白帧（本地 chunk 加载 ≈5–15 ms）。
3. 终端首次打开有 `Suspense` 空白帧；之后常驻（保 PTY 行为不变）。
4. 工作台切 tab 时，文件树的展开状态会丢失（原 6 个 tab 常驻）。
5. 流式期间长无序列表现在会被切成多个相邻 `<ul>`（视觉间距已抹平）；有序列表不切。
6. Markdown 流式刷新率从固定 45 ms 改为 45–120 ms 自适应（tail >4k 字符时放宽）。
7. 预载高亮语言从 16 种减为 6 种，其余 30 种首次使用时多一次本地 chunk 加载（~15–180 KB）；不在 36 种映射内的语言（如 haskell/erlang）回退为纯文本。

---

## 0. 结论先行

**这个前端的性能基础远好于"1.4 MB 主包"给人的第一印象。** 流式热路径的核心决策是对的：delta 走 rAF 批处理、**流式文本不触碰 `current`**（`ChatView`/`Composer`/所有 `TaskTurn` 在 token 级别完全不动）、`TaskTurn` 自定义 memo 比较器、300 entry 滑动窗口 + `content-visibility: auto`、Markdown settled/tail 分块、所有 Modal 关闭态 `return null`、设置 tab 条件渲染、Diff 400 行分页、lucide tree-shaking 生效（100 图标仅 46 KB）。

真正的问题集中在 **4 个根因**，每条都有明确、小改动的修法：

| # | 根因 | 症状 | 用户感知 | 级别 |
|---|---|---|---|---|
| A | **长列表 tail 不切分**，remark 管线对全文重解析，开销随长度线性增长 | 流式输出 bullet list 时每拍 13–27 ms | 长列表回复流式时**周期性掉帧、不跟手** | **P0** |
| B | **首屏同步解析 2.35 MB JS**：`manualChunks` 写法失效把 react-dom 甩进主包；`material-file-icons` 486 KB 不可 shake 全量内联；xterm/markdown/shiki 全部首屏 preload | 启动时主线程阻塞 70–140 ms（推测） | 冷启动慢一拍；每次发版全量重解析 | **P0**（体积） |
| C | **13 个组件整体订阅 `s.current`**，1 个常驻组件订阅整个 `s.runStates` | 每个工具事件（`toolExecEnd`/`messageEnd`）→ AppShell/Composer/LeftSidebar/TitleBar 整树重渲染；纯文本 delta 帧 → `SubagentInspectorModal` 空转 | 工具密集回合里"每轮工具结束卡一下"；Profiler 噪音 | **P1** |
| D | **Shiki 多个 `CodeBlock` 背靠背同步执行**，同一宏任务无让出点 | 实测 10 块 121 ms 阻塞 | 流结束瞬间卡 100–200 ms（代码块多的技术回答） | **P1** |

专业度层面：**无 P0**。键盘焦点被 `outline-none` 破坏 3 处、无 `aria-label` 图标按钮 7 处、**`--ui-font-mono` 把比例字体排在等宽字体之前**（装了思源黑体的机器上代码块永远不是等宽）——这三条是真实的 P1。

| 级别 | 数量 | 一句话修法 |
|---|---:|---|
| P0 | 2 | 放宽列表切分 / 修 `manualChunks` + 裁剪 file-icons |
| P1 | 11 | 拆 selector、Shiki 队列、`React.lazy`、3 处 a11y、字体栈 |
| P2 | 18 | 死代码、`transition-all`、定时器条件化、圆角统一等 |

---

## 1. P0

### 1.1 ✔ 长列表 tail 不切分 → remark 全管线开销随长度线性增长

**位置**：`src/lib/markdownBlocks.ts:44-47`；`src/components/chat/MarkdownRenderer.tsx:331-343`

```ts
// markdownBlocks.ts L44-47 —— 空行两侧任一是列表/表格/引用，就不切
const prevUnsafe = TABLE_OR_QUOTE_OR_LIST_RE.test(lastNonBlankLine);
const nextUnsafe = TABLE_OR_QUOTE_OR_LIST_RE.test(line) || SETEXT_OR_INDENT_RE.test(line);
if (!prevUnsafe && !nextUnsafe && pendingBlankCut - lastCut >= TARGET_CHUNK_CHARS) { ... }
```

**问题**：`MarkdownRenderer` 每 45 ms 对 tail 重跑 remark-gfm + alerts + math + rehype-katex + React 元素构建。分块设计本身是对的（段落能正常切），但 **AI 模型输出的 bullet list 项之间常有空行（loose list），空行两侧都是 `- ` 行 → 永远不切 → tail = 全文**。

**证据（本人用项目真实模块复现，Node 24，best of 5，`renderToStaticMarkup` 计入）**：

| 文本 | 长度 | settled | tail | 每拍耗时 | 占 16.7 ms 帧 |
|---|---:|---:|---:|---:|---:|
| 40 段落 | 2268 | 1 | **1024** | 3.4 ms | 20% |
| 80 段落 | 4444 | — | **796** | 1.7 ms | 10% |
| 松散列表 40 项 | 2148 | **0** | 2148 | 6.7 ms | 40% |
| 松散列表 80 项 | 4308 | **0** | 4308 | **13.4 ms** | **80%** |
| 松散列表 160 项 | 8688 | **0** | 8688 | **27.4 ms** | **164%** |
| 紧凑列表 80 项 | 2309 | **0** | 2309 | — | — |

段落场景 tail 稳定在 ~1k；列表场景 tail = 全文，开销 ≈ 3.1 ms/千字符线性增长（子代理独立测得 0.46 ms/千字符，趋势一致）。10k 字符的方案对比/检查清单是高频输出。

**影响**：20k 字符起每拍必掉 1 帧，40k 起每拍掉 2+ 帧。因为是 45 ms 节流不是每帧，平均占用不高（模拟 160 字符/秒流 60 秒，列表累计 13% 主线程），表现为**周期性掉帧**而非卡死——但长列表时肉眼可见。

**修法**（按性价比）：
1. **放宽列表切分**（改动最小）：当 tail > 阈值（如 6k）且位于列表内时，在最后一个**完整的列表项边界**强制切。settled 块独立渲染为 `<ul>`/`<ol>`，相邻列表的 `space-y-2.5` 间距用 `[&>ul+ul]:!mt-0` 抹平；`<ol>` 的 `start` 需从 settled 累计。
2. **超大 tail 降级插件**：`tail.length > 8k` 时只在含 `$` 时启用 `remarkMath`/`rehypeKatex`。
3. **tail 自适应节流**（一行，治标）：`useThrottledText(pacedContent, streaming ? Math.min(120, 30 + tail.length / 200) : 0)`。

### 1.2 ✔ 首屏同步解析 2.35 MB JS —— 三个叠加原因

**位置**：`vite.config.ts:19-24`；`src/components/ui/FileTypeIcon.tsx:2`；`dist/index.html:32-36`

**实测基线**：`index.html` 静态引用 + 4 个 `modulepreload` = **index 1443 KB + vendor-react 53 KB + vendor-shiki 149 KB + vendor-markdown 416 KB + vendor-xterm 288 KB = 2349 KB**，主包内 `import(` 为 **0**（全部同步）。构建器自己也在报 >500 KB 警告。

**(a) `manualChunks` 对象写法失效 → react-dom 和 zustand 被甩进主包** ✔

```ts
// vite.config.ts L19-24 —— "包名数组"写法只收编入口模块，不递归子路径
"vendor-react": ["react", "react-dom", "zustand", "lucide-react"],
```
证据：`vendor-react` 53.9 KB 内 `createRoot`=0、`zustand`=0、`lucide`=106（≈18 KB react + 46 KB lucide，再无其他）；主包内 `react-dom-client.production`=1、`createRoot`=2。react-dom（≈560 KB 源码）不可避免，但它和业务代码混在一起导致任何改动都让它的解析缓存失效。
**修法**：改函数式 `manualChunks(id)`，按 `id.includes("node_modules")` + 路径片段归组（`react-dom`/`scheduler`/`zustand` → `vendor-react`；`@lobehub`/`material-file-icons` → `vendor-icons`；`@shikijs` → `vendor-shiki`；`@xterm` → `vendor-xterm`），并加 `modulePreload: { polyfill: false }`。

**(b) `material-file-icons` 486 KB 全量内联进主包（占主包 34%）** ✔

`FileTypeIcon.tsx:2` 只 `import { getIcon }`，但该包是**单文件、无 `sideEffects`、无 ESM 拆分**（`dist/index.es.js` 511 KB，377 个图标定义全在一个 `iconDefs` 对象字面量里），无法 tree-shake。主包偏移 418K–904K 恰好 377 个 `svg:` 键。
**修法**（推荐）：删掉依赖，用一个本地 ~15 KB 的扩展名→SVG 映射（保留 30–40 种常见类型，其余走 `defaultIcon`）。零运行时成本，主包 -486 KB。

**(c) xterm / markdown / shiki 全部首屏 preload** ✔

`dist/index.html:36` 对 `vendor-xterm` 打了 `modulepreload`，用户从未打开终端也要解析 288 KB。
**修法**：`RightWorkbench` 中 `const TerminalTab = React.lazy(() => import("@/components/workbench/TerminalTab"))`，首次 `activeWorkbenchTab === "terminal"` 时才渲染。懒加载后一旦加载过组件依旧常驻，**"保留活 PTY"行为不变**。

---

## 2. P1

### 2.1 ✔ 13 个组件整体订阅 `s.current`，1 个常驻组件订阅整个 `s.runStates`

**位置**：`ChatView:169`、`LeftSidebar:107`、`TitleBar:64`、`AppShell:43`、`Composer:63`、`SessionPanel:67`、`ContextStatsTab:9`、`TasksPaneTab:11`、`PlanPaneTab:8`、`TimelinePanel:17`、`TaskDock:12`、`GoalBanner:9`、`SessionTreeModal:20`；`SubagentInspectorModal.tsx:72`

**机制**：`current` 只在结构事件换引用（`messageEnd`/`toolExecEnd`/`timelineUpdated`/`goalUpdated`），**不是每帧**。但一个 20 次工具调用的回合 = 40 次全局重渲染，其中 `AppShell`（布局根）只需要 `sessionPath` + `linearEntries.length === 0`，`GoalBanner` 只需要 `goalState`。

`SubagentInspectorModal.tsx:72` 更差：`runStates` 在**每个 rAF flush 都换引用**（`{...s.runStates, [sid]: nextRs}`），而 L98 只读 `runStates[rootSessionId]?.isRunning` 一个布尔。该组件根级常驻（`App.tsx:219`），`target === null` 时 `return null` 之前 170 行 hooks 每帧执行——**唯一一个在纯文本 delta 时被无意义触发的组件**。

**修法**（逐处 1–3 行）：
```ts
// SubagentInspectorModal L72
const isRootRunning = useSessionStore((s) => Boolean(rootSessionId && s.runStates[rootSessionId]?.isRunning));
// AppShell L43
const sessionPath = useSessionStore((s) => s.current?.sessionPath);
const isEmptySession = useSessionStore((s) => !s.current || (s.current.linearEntries.length === 0 && !s.streaming));
// GoalBanner L9
const goal = useSessionStore((s) => s.current?.goalState ?? null);
```
`LeftSidebar` 另需：会话行抽成 `memo` 组件（props 只传 primitive），`pinnedSessionIds.includes` 改用 memo 内的 `Set`。

### 2.2 ✔ `ToolCard` 无 memo + 每张运行中的卡 250 ms 定时器 + 大字符串序列化

**位置**：`ToolCard.tsx:57`（无 `memo`）、`:77-82`（`setInterval 250`）、`:363`（`JSON.stringify(argumentsObj)` 在 IIFE 内）

`nowMs` 驱动整张卡重渲染，每次重跑 L143 起的两个大 IIFE；`write` 工具的 `content` 可达数十 KB → **每 250 ms 序列化一次**。`liveTools` 每个工具事件换引用，`MessageBubble` 据此重渲染，因 `ToolCard` 无 memo 级联。注意：**"20 张卡 = 20 个定时器"不成立**，只有 `isRunning` 的卡装定时器，实际并发 1–3 个。
**修法**：① 把计时器拆到独立 `<ElapsedBadge startedAt>` 叶子组件，`ToolCard` 本体不再持有 `nowMs`；② `summaryText` 包 `useMemo`；③ `ToolCard` 加 `memo`。

### 2.3 ✔ Shiki 多个 `CodeBlock` 同一宏任务背靠背，无让出点

**位置**：`MarkdownRenderer.tsx:385-395`；`src/lib/shiki.ts:113-125`

`highlightCodeHtml` 内 `await getHighlighter()`（已解析的 Promise）后**同步**调用 `codeToHtml`，10 个块的续体都是微任务，同一宏任务连续执行。子代理实测（shiki 3.23，60 行 TS/块）：10 块 **121 ms 阻塞 = 7.3 帧**，并用 `setTimeout(0)` 排序证明了无让出点。发生在 `streaming` true→false 那一拍，**流结束瞬间卡 100–200 ms**（settled 块的代码块是分散触发的，不受影响；问题集中在最后一个 tail 块含多个代码块时）。
**修法**：`shiki.ts` 内加一个串行队列，每块之间 `requestIdleCallback`/`setTimeout(0)` 让出一帧（≈15 行）。

### 2.4 ✔ `SettingsModal` 及 6 个设置子面板、`SubagentInspectorModal` 等全部静态同步加载

**位置**：`App.tsx:4-8`、`:216-220`；`SettingsModal.tsx:43-49`

关闭态 `return null` 不渲染 DOM，但**模块代码在启动时已全部解析执行**（≈190 KB 源码，压缩后 60–80 KB 进主包），其中 36 个 lucide 图标只被设置页/子代理面板引用。
**修法**：`React.lazy` + `Suspense fallback={null}`（关闭态本来就返回 null，fallback 用 null 安全）。6 处，每处 2 行。

### 2.5 ✔ KaTeX CSS 同步引入 + 三种字体格式全量输出

**位置**：`main.tsx:3`（`import "katex/dist/katex.min.css"`）

20 条 `@font-face` + 18.7 KB 规则启动时无条件解析；Vite 把 `woff2/woff/ttf` 三格式全部 emit（**1.05 MB，其中 woff+ttf 共 798 KB 是死文件**，WebView2/WebKit 只用 woff2）。
**修法**：删除同步 import，在 `MarkdownRenderer` 检测到 `$$`/`\(`/`\[` 时动态 `import("katex/dist/katex.min.css")`（缓存 promise）；复制一份 `katex.css` 删掉 `woff`/`ttf` 两个 `url()` 段。

### 2.6 ✔ shiki 走 `shiki` 根入口 = 全量 bundle（235 语言 + 70 主题 + oniguruma wasm）

**位置**：`src/lib/shiki.ts:1`、`:52-55`

`shiki` 根入口是 `bundle-full.mjs`，把 70 个主题各生成一个 chunk（≈1.4 MB 磁盘）+ 466 KB oniguruma wasm。**对启动零影响**（都是动态 import，`tauri://` 本地加载），但 `createHighlighter({langs:[16种]})` 首次调用要并发拉取 16 个语言 chunk（≈1 MB）+ wasm 实例化，发生在**第一条带代码块的消息渲染前**。
**修法**：改 `shiki/core` + `createHighlighterCore` + 显式 `import("shiki/themes/github-light.mjs")`（只留 2 个主题）；`PRELOADED_LANGS` 从 16 缩到 5 种核心（ts/js/json/bash/markdown，≈430 KB），其余走已有的 `loadLanguage()`。可选：`createJavaScriptRegexEngine` 消除 wasm（标注 experimental，需对 16 种语言验证高亮正确性）。

### 2.7 ✔ 更新检查每 120 s 真实网络请求，失焦不暂停

**位置**：`App.tsx:42-54`；`useUpdateStore.ts:58-108`

`status === "available"` 时也不短路，发现更新后依然每 2 分钟重查；无 `visibilitychange` 判断。
**修法**：`interval` 内 `if (document.visibilityState === "visible") check()`；回前台时距上次 >10 min 补查；store 加 `lastCheckedAt` 节流。

### 2.8 ✔ `TimelinePanel` 30 s 定时器无条件运行，早于 `return null` 守卫

**位置**：`TimelinePanel.tsx:40-45`

Timeline 功能禁用/工作台关闭时定时器仍在跑（空闲时**唯一**常驻定时器）。
**修法**：`const timelineActive = Boolean(current) && tlSettings?.enabled !== false;` → `useEffect(() => { if (!timelineActive) return; ... }, [timelineActive])`。

### 2.9 ✔ `setCwd` 的 4 路并行阻塞了 `openSession`

**位置**：`App.tsx:89`；`useWorkspaceStore.ts:34-50`

`openSession` 只依赖 `set({ cwd })` 的同步更新，但 `App.tsx` `await` 了整个 `setCwd`，`session_load` 要等 `workspace_git_status_and_diff`（**git 子进程**）和目录树遍历返回。会话内容是首屏最想看的，却被文件树阻塞。
**修法**：`void setCwd(targetCwd).catch(() => {})`，`effectiveBundle` 读取挪到紧邻使用处（L151）。

### 2.10 ✔ 键盘焦点被 `outline-none` 破坏（3 处）、无 `aria-label` 图标按钮（7 处）

**位置**：`TurnNavigator.tsx:65`（纯图标按钮）、`SkillsSettings.tsx:649`（`<select>`）、`SubagentInspectorModal.tsx:531`（`<textarea>`）；无标签按钮：`MessageBubble:226`、`LeftSidebar:513`、`SettingsModal:417`、`McpSettings:303`、`SkillsSettings:500/605`、`TreeTransferModal:173`

全局 `:where(...):focus-visible` 零特异性，被 Tailwind `focus:outline-none`（特异性 0,1,0）覆盖且无替代指示。其余 72 处 `focus:outline-none` 都配了 `focus:border-accent`，可接受。
**修法**：删除这 3 处 `outline-none`；7 处加 `aria-label={t("chat.dismiss")}`（key 已存在）。

### 2.11 ✔ `--ui-font-mono` 把比例字体排在所有等宽字体之前

**位置**：`tokens.css:33`；`useAppStore.ts:132-133`（运行时覆盖同一变量，**实际生效的是 TS 副本**）

```css
--ui-font-mono: "Anthropic Mono Variable", "Source Han Sans SC", ui-monospace, "SF Mono", ..., "Microsoft YaHei", monospace;
```
`"Source Han Sans SC"` 是**比例**字体。任何装了思源黑体的机器（中文开发用户常见），**代码块里的英文/数字/符号全部用比例字体渲染，永远到不了等宽字体**——对齐全丢。`"Microsoft YaHei"` 排在 `monospace` 泛型前同样会截断等宽回退。
**修法**：mono 栈只放等宽字体，CJK 字符自然走 `monospace` 泛型回退到系统等宽 CJK：
```css
--ui-font-mono: "Anthropic Mono Variable", ui-monospace, "SF Mono", "JetBrains Mono", "Fira Code", "Cascadia Mono", Consolas, Menlo, monospace;
```
两处同步改；顺手把 `tokens.css` 与 `BASE_FONT_*` 的手抄重复去掉（见 P2-9）。

---

## 3. P2（按收益排序）

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 1 | `RightWorkbench.tsx:134-151` | 6 个 tab 用 `hidden` 常驻，只为保 PTY；另外 5 个（含 `TimelinePanel` 的 `current` 订阅）工作台关闭时仍跑订阅和 effect | 只让 `TerminalTab` 常驻，其余改条件渲染（`FileTreeTab` 展开状态会丢，如需保留提到 store——**行为变化需确认**） |
| 2 | `Composer.tsx:337` | `transition-all` 监听全部属性，含不可插值的 `height:auto`，附件增减时偶发 200 ms 卡顿感 | 改 `transition-[box-shadow,border-color]` + 非 dashed 分支加 `border-transparent` |
| 3 | `ChatView.tsx:65-123` | `StreamingTurnSection` 整段每帧重渲染，`ToolCallGroup` 未 memo | `ToolCallGroup` 加 `memo`；text part 抽 `memo` 子组件只传 `text`+`idx` |
| 4 | `ThinkingBlock.tsx:90` | `extractThinkingPreview` 每帧对整段思考文本 `split` 只为取最后一行 | 依赖改用未平滑的 `thinking`（45 ms 级）做 `useMemo` |
| 5 | `TaskTreeView.tsx:134-232` | 递归 `renderRows` 每层 `filter` 全表（O(N²)），`collapsedIds.includes` | memo 内按 `parent` 建 `Map`；`collapsedIds` 用 `Set` |
| 6 | `FileTreeTab.tsx:177-261` | `TreeNodeRow` 无 memo，`selectedPath` 逐层下传，点一个文件整棵树重渲染 | 加 `memo`；每行自己订阅 `selectedFile?.relPath === node.relPath` |
| 7 | `App.tsx:77-81` → `useWorkspaceStore.ts:40-43` | `config_get_state` 启动时调 2 次，第 1 次结果被 `refreshSeq` 丢弃，中间有 `bundle=null` 窗口 | `refreshConfig(cwd)` 加 `bundle?.cwd === cwd` 短路（对切工作区路径也有效） |
| 8 | `global.css:216-282`、`:499-507` | **死代码**：`.thinking-slider*` 整组（含 `filter: drop-shadow` 无限动画）和 `::highlight(pragent-reveal-*)` 全仓零引用 | 删除（约 78 行） |
| 9 | `tokens.css:31-33` vs `useAppStore.ts:128-133` | 字体栈在 CSS 和 TS 手抄两份，`applyDomFonts` 启动时无条件用 TS 副本覆盖，**CSS 里的 Anthropic 名从不生效** | CSS 只留 fallback 变量，TS 用 `getComputedStyle` 读取，删 `BASE_FONT_*` |
| 10 | `LeftSidebar.tsx:833-838` | 唯一常驻的无限 `animate-pulse` 小圆点，直到安装更新前一直跑 | 改静态圆点 + `aria-label`（reduced-motion 路径下本来就是静态的） |
| 11 | `ReportsScheduleView.tsx:358` | 滚动容器内 sticky 表头 `backdrop-blur-xs`（已有 90% 不透明底色，模糊贡献≈0） | 删 `backdrop-blur-xs`，底色改不透明 |
| 12 | `ReportsScheduleView.tsx:255-270` | `wheel` effect 无依赖数组，每次渲染解绑/绑定 | 依赖加 `[zoom, viewport, anchor]` |
| 13 | `ToolCallGroup.tsx:188` | 单调用分支 `return <ToolCard {...calls[0]} />` 无 key，1→2 个调用时卸载重建丢展开态 | 加 `key={calls[0].toolCallId}` |
| 14 | `ErrorBoundary.tsx` / `main.tsx:17-21` | 只有根级一层边界，任一 `ToolCard` 渲染异常 = 整个应用替换为错误页，进行中的会话视图丢失 | `MessageBubble`/`ToolCard` 外再包一层轻量边界，fallback 为"此消息渲染失败"占位 |
| 15 | `SessionTreeModal.tsx:142`/`ModelsSettings.tsx:555`/`AppDialog.tsx:174` 等 | 模态容器圆角 14/16/20 三种值混用 | 新增 `--ui-radius-dialog: 16px`，统一 8 处 |
| 16 | `InstructionsSettings.tsx:424` | `text-red-400`/`border-red-500/30` 绕过 `--ui-danger` token，浅色下对比度推测 <4.5:1 | 改 `border-danger/30 text-danger hover:bg-danger-bg` |
| 17 | `AppDialog`/`SessionTreeModal`/`ShortcutCheatsheetModal` | 对话框标题 `<h2>`/`<h3>` 混用 | 统一 `<h2>` |
| 18 | `Tooltip.tsx:139` vs `:160` | 两个分支 `:focus-within` / `:focus-visible` 行为不一致；`role="tooltip"` 未 `aria-describedby` 关联 | 统一 `:focus-visible`；触发元素加 `aria-describedby` |

**评估后建议不做的**（避免过度优化）：i18n 双语同文件（gzip 后 25–30 KB，拆分会让切换语言变异步且破坏 `keyof typeof zhCN` 类型推导）；`@lobehub` 79 个 raw SVG（≈120 KB，但 `ProviderIcon` 首屏就要显示当前模型 logo，无法整体懒加载）；`build.target: esnext`（实测主包已无 esbuild 降级 helper，收益 <1%）；`@tanstack/react-virtual`（窗口化 + `content-visibility` 已覆盖 95% 场景，与变高 Markdown 冲突）；全局 `useNow()` 单例（定时器数不是瓶颈，re-render 次数才是，且需要拆叶子组件才真正省）。

---

## 4. 执行顺序建议

| 阶段 | 内容 | 改动量 | 预期 |
|---|---|---|---|
| **① 一天内** | 1.1 列表切分 · 1.2(a) `manualChunks` · 1.2(b) 裁剪 file-icons · 1.2(c) TerminalTab lazy · 2.4 Modal lazy · 2.8 TimelinePanel 定时器 · 2.10/2.11 a11y + 字体栈 | 配置 + lazy 级小改 | **首屏同步 JS 2.35 MB → ≈1.0 MB**；长列表流式不再掉帧；空闲 0 定时器 |
| **② 一周内** | 2.1 拆 13 处 selector · 2.2 ToolCard memo/叶子计时器 · 2.3 Shiki 队列 · 2.5 KaTeX 懒加载 · 2.6 shiki/core · 2.7 更新检查节流 · 2.9 setCwd 不阻塞 | 每处 1–30 行 | 工具密集回合不再"每轮卡一下"；流结束不卡；首条代码块消息更快 |
| **③ 顺手** | P2 表 | — | 一致性与死代码 |

**验收方式**：① 后 `pnpm build` 看 `dist/index.html` 的 `modulepreload` 数和主包体积；用 `?speed=slow` mock 流式输出一个 20 项 loose list 录 Performance，看每拍 Parse markdown 时长；② 后用 React Profiler 录"10 次连续 bash 调用"，看 `AppShell`/`Composer` commit 次数。

---

## 5. 需要实测确认的点

1. 启动主线程阻塞的真实时长（2.35 MB JS parse+compile+execute）——WebView2 DevTools Performance 冷启动录屏。
2. `workspace_git_status_and_diff` 在大仓库的耗时（决定 2.9 的收益大小）。
3. `createJavaScriptRegexEngine` 对 16 种预载语言 + go/java/cpp 的高亮正确性（若要消除 wasm）。
4. KaTeX CSS 懒加载的首条公式消息是否有可见样式跳变。
5. `<pre>` 50–100 K 字符（`ToolCard:591`/`FileTreeTab:166`）在 WebView2 上的 layout 成本。
6. `FileTreeTab` 展开 `node_modules`：后端是否排除；若不排除，`TreeNodeRow` 无 memo + 上万 map 会卡。
7. 中英混排基线（`leading-[24px]` 绝对值 + 中文回退字体 metrics 大 15–20%）。

---

## 附：审查中纠正的预设（避免后续走弯路）

- "流式 delta 累积到 `current.entries`" ✗ → 只写 `runState.streaming.parts`，`current` 在 token 级别不动。
- "`useSmoothStreamText` 对所有消息激活" ✗ → 进入 `entries` 的消息不传 `streaming`，逐帧重渲染只有 `StreamingTurnSection` 内一个 `MarkdownRenderer`。
- "index.html 内联主题脚本被 CSP 拦截导致 FOUC" ✗ → Tauri 2 构建期自动为内联脚本注入 sha256（`tauri-utils/html.rs:152`，`dangerousDisableAssetCspModification` 默认 false），release exe 中已见 hash 表。**无 FOUC。**
- "20 张 ToolCard = 20 个定时器" ✗ → 只有 `isRunning` 的卡装定时器，实际 1–3 个。
- "lucide 全量进包" ✗ → tree-shaking 生效，100 图标 46 KB。
- "shiki 300 chunk 影响启动" ✗ → 全是动态 import，`tauri://` 本地加载，对启动零影响；代价在首次高亮和安装包体积。
