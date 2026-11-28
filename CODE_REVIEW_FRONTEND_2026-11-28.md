# PRAgent 前端代码审查（2026-11-28）

> 对象：`E:\PRAgent\src`（React 19 + Zustand 5 + Tailwind 4 + Tauri 2 前端，约 70 个文件、约 1.0 MB 源码，其中 `i18n.ts` 110 KB 为纯翻译表），基线为**当前工作区**（`6f75404`，工作区干净）。
> 方式：只读审查，没有改动任何源码。前端按模块切成 6 个审查域并行审查，**全部 P0/P1 由人工逐条读代码复核并校准严重度**；跨前后端的边界（事件时序、落盘顺序）追到 `src-tauri` 源码确认。
> 标记：✔ 表示已人工核实；"待验证" 表示只有代码推断、没有实际复现。

## 0. 修复状态（2026-11-28 同日完成）

按第 7 节四档顺序全部修复：**6 P1 + 21 P2 + 可机械执行的 P3**，共 38 个文件 **+524 / −1230**（净删 706 行）。门禁：`pnpm lint` ✓、`pnpm test` 36/36 ✓（新增 2 个断言：UNC 路径、重复 prompt 合并；删除 1 个仅测死代码的用例）、`pnpm build` ✓。

| 条目 | 状态 | 修复要点 |
|---|---|---|
| P1-1 `GoalBanner` 条件 hook | ✅ | `resumingRef` 上移到 early return 之前 |
| P1-2 编辑器草稿丢失 | ✅ | `useAppStore` 新增 `settingsDirty` + 可注入 `settingsCloseGuard`；`closeSettings`/`openSettings`（切 tab）dirty 时 `appConfirm`；`InstructionsSettings` 上报 dirty，本地 slot 切换同样确认 |
| P1-3 Timeline 删层级双写 | ✅ | 合并为单次 `patchTimeline({intervalMs, rollupFactors, levelPrompts})` |
| P1-4 终端 cwd 残留 | ✅ | `cwd` 变化时关闭旧 cwd 的终端；auto-spawn effect 依赖 `tabs.length`（关闭是异步的，否则新工作区永不开 shell——diff 自检时发现） |
| P1-5 录制时 Esc 关设置 | ✅ | 录制态改用 `window` 级 `capture: true` 监听 + `stopImmediatePropagation`，`AppShell` 收不到 |
| P1-6 reduced-motion | ✅ | `"system"` 解析为 `matchMedia` 结果写入 `data-motion`，监听 `change`；删除指向死类名的媒体查询 |
| P2-1~6 store 竞态 | ✅ | `setLabel`/`runFinished` 回填对齐 `openSessionSeq`；`mergePendingEntries` 改计数去重并移至 `lib/chatTurns`（+测试）；`deleteSession` 清理 `thinkingDurationsByEntryId`；`loadSessionList` 删除误导参数（**见下方勘误**） |
| P2-8~10 | ✅ | 终端 `pendingChunks` 改按字符封顶 2 MB；`closeTab` 单 `set`；relaunch 前检查 `modalOpen`；`beforeunload` flush 防抖偏好 |
| P2-11~14 设置面板 | ✅ | `openEditForm` seq；`ProviderAccordionCard` 改标量依赖 + `models` 走 ref；`ModelCatalogEditor` uid 改按 `id`/`level` 内容身份；`/timeline` 在 `createNewSession` 返回 null 时中止 |
| P2-15~18 键盘焦点 | ✅ | `ModelEffortSelector` 数字/方向键分支排除输入框；Lightbox Esc 加 IME 守卫；`TreeTransferModal` 加焦点陷阱/Esc/关闭重置；`useFocusTrap` 用 `getClientRects()` |
| P2-20/22 | ✅ | `ToolCard` 输出 50K 截断 + 提示、title 200 字符；终端链接仅放行 `http(s)` |
| P2-19 shiki 注入点 | — | 核实安全，无需改 |
| P2-5 `loadSessionList(cwd)` | ✅ **勘误** | 原建议"真正传给后端"是**错的**：`LeftSidebar` 按全量 sessions 聚合多个工作区分组，传 cwd 会破坏多工作区侧栏。忽略参数是正确设计，已删除误导性参数并加注释 |
| P3 死代码 | ✅ | 删 `StatsPills`、`ThinkingLevelSlider`、`useStreamingTextHighlight`、`computeReasoningStep`（含其专属测试）、`.dsh-reason-*` CSS、4 个死 props、re-export、重复 `setLastModelChoice` |
| P3 热路径正则 | ✅ | `markdownBlocks` 围栏闭合改字符串比较；`extractPartialToolArgs` 11 个正则模块级预编译 |
| P3 重复/一致 | ✅ | `scopeSvgIds` 抽到 `lib/svgUtils.ts`；`py-0.2`→`py-px`（构建 CSS 确认原类名零规则）；macOS 显示 `⌘`；`tauri.ts` 7 处内联 `import()` 归顶 + 5 处 Channel 抽 `invokeWithChannel` |
| P3 `SettingsModal` 拆分 / `handleSubmit` 命令表 / `role="button"` 嵌套重构 | ⏭ | 纯结构性重构（800+ 行搬迁），无组件测试保护，风险大于收益；建议补测试后再做 |
| P3 `.pragent-effort-*` 紫色 token | ⏭ | 星空主题的刻意品牌设计，非误用 |

**修复引入的契约/行为变化**（发布前需知）：
1. `useAppStore.openSettings`/`closeSettings` 改为 `async`（调用方均为 fire-and-forget，无需改）；新增 `settingsDirty`/`setSettingsDirty`/`settingsCloseGuard`/`setSettingsCloseGuard`。
2. `loadSessionList()` 签名去掉 `cwd` 参数（原参数无效，行为不变）。
3. `data-motion` 属性值在 "system" 模式下现在是 `"full"` 或 `"reduced"`（之前恒为 `"system"`）；CSS 只匹配 `"reduced"`，不受影响。
4. 设置面板有未保存编辑时，Esc / 关闭 / 切 tab 会弹确认框（新增 i18n key `settings.discard*` ×4）。
5. 终端工具输出超过 50K 字符截断显示并提示（新增 i18n key `tool.outputTruncated`）；终端内仅 `http(s)` 链接可点击打开。
6. 切换工作区时旧工作区的终端会被关闭。

---

## 1. 结论（修复前的审查结论，保留作为基线）

- **门禁全绿（本地实测）**：`pnpm lint`（`tsc --noEmit`）通过，`pnpm test` 36/36 通过。
- **没有 P0**。子代理初判的 **8 条 P0 经复核全部不成立**（见第 6 节），主要原因是 store 层的防御性编程（`updateSessionRun` 的会话归属校验、`flushSessionDeltas` 的空值守卫、`sendPrompt` 的同步 `isRunning` 置位）比静态阅读看起来的更严密。
- **本轮确认 6 条 P1**，集中在三类：
  - **Rules of Hooks 违规**（`GoalBanner.tsx:99`）：首次设置 goal 时组件崩溃，是唯一"必现"的缺陷；
  - **设置面板的草稿丢失与并发写覆盖**（`InstructionsSettings` 切换 slot、`TimelineSettings` 删除层级双写、快捷键录制时 Esc 关闭设置）；
  - **系统级"减少动画"偏好完全无效**（WCAG 2.3.3）——`data-motion="system"` 从不查询 `matchMedia`，且 CSS 中唯一读 `prefers-reduced-motion` 的规则指向两个**从未被使用**的类名。
- **终端子系统**有一个功能缺陷：切换工作区后旧 cwd 的 shell 残留且不再自动开新 shell（`TerminalTab.tsx:109-114`）。
- 安全面干净：react-markdown 未启用 `rehype-raw`、链接协议走 `new URL` 白名单、全仓 4 处 `dangerouslySetInnerHTML` 的输入均为 shiki 转义输出或静态 SVG 包、API Key 全程 `type="password"` + 掩码、CSP 在 `tauri.conf.json` 正确配置。
- 约 **650 行死代码**可直接删除（`StatsPills`、`ThinkingLevelSlider`、`useStreamingTextHighlight`、`computeReasoningStep`，grep 均只有定义文件自身）。

| 严重度 | 数量 |
|---|---:|
| P0 | 0 |
| P1 | 6 |
| P2 | 22 |
| P3 | 约 45 |

---

## 2. P1（全部 ✔ 已人工核实）

### P1-1 `GoalBanner.tsx:99` — `useRef` 位于条件 return 之后，违反 Rules of Hooks ✔

```tsx
// L36-37
const goal = current?.goalState ?? null;
if (!goal && !draftGoalObjective) return null;
// L61
if (!goal) return null;
// ... L99
const resumingRef = useRef(false);
```

组件在"无 goal"时执行 12 个 hook（L9-21），"有 goal"时执行 13 个（多 L99 的 `useRef`）。`ChatView` 中 `GoalBanner` 常驻挂载，用户**首次设置 goal** 时 hook 数从 12 变 13，React 抛 `Rendered more hooks than during the previous render`，组件崩溃（被 `ErrorBoundary` 兜底，表现为设置 goal 后横幅区域报错）。**触发条件**：任何会话第一次设置 goal。**修法**：把 `resumingRef` 移到 L21 旁边，一行改动。

### P1-2 `InstructionsSettings.tsx:117-119, 277, 303` + `AppShell.tsx:104-112` — 全局指引编辑器的未保存草稿在切换 target/kind 和 Esc 时无拦截直接丢弃 ✔

```tsx
// L117-119
useEffect(() => { setDraftContent(activeSlot?.content ?? ""); }, [activeSlot?.path, activeSlot?.content]);
// L121
const isDirty = (activeSlot?.content ?? "") !== draftContent;
// L277 / L303
onClick={() => setSelectedTarget(target)}     // 无 dirty 检查
onClick={() => setSelectedKind(kind)}         // 无 dirty 检查
```

`isDirty` 仅用于 L384 的视觉指示。用户编辑 AGENTS.md（可长达数 KB）后点击另一个 target/kind → `activeSlot.path` 变化 → effect 用磁盘内容覆盖 `draftContent`，编辑丢失。`AppShell.tsx:109-111` 的全局 Esc 在 `settingsOpen` 时直接 `closeSettings()`，同样无 dirty 拦截；切换设置左侧 tab 也会卸载子组件丢草稿。**修法**：在 `useAppStore` 维护 `settingsDirty` 标志（各面板 effect 上报），`closeSettings` 与 slot/tab 切换前若 dirty 则 `appConfirm`。

### P1-3 `TimelineSettings.tsx:342-348` — 删除报告层级时两个 `patchTimeline` 并发，第二次把第一次的 `rollupFactors` 覆盖回旧值（持久化丢更新）✔

```tsx
void commitCadence(intervalDraft, nextFactors);   // → patchTimeline({ intervalMs, rollupFactors })
void patchTimeline({ levelPrompts: nextLvlPrompts });
```

两个调用在同一同步阶段执行，`patchTimeline`（L75）都读 `useConfigStore.getState().bundle?.globalSettings`——**同一个旧 bundle**。两次 `saveSettings` 都以旧 settings 为基底分别打不同字段的补丁，后端按整个 settings 对象写入，last-write-wins：第二次写入的 `timeline.rollupFactors` 是旧值。删除层级后刷新页面，层级恢复原状。**修法**：合并为一次 `patchTimeline({ intervalMs, rollupFactors, levelPrompts })`。

### P1-4 `TerminalTab.tsx:109-114` + `useTerminalStore.ts` — 切换工作区后旧 cwd 的终端残留，且不再自动开新 shell ✔

```tsx
useEffect(() => {
  if (visible && cwd && tabs.length === 0) handleSpawn().catch(() => {});
}, [visible, cwd]);
```

`useTerminalStore` 完全没有 cwd 感知（无任何按 cwd 清理的逻辑）。用户在 A 项目开了终端，切到 B 项目后：终端 tab 仍显示 A 目录的 shell；因 `tabs.length > 0`，B 项目不会自动开新 shell。`TerminalTabItem.cwd` 字段存在但从未用于过滤。**修法**：`cwd` 变化时关闭所有 `tab.cwd !== cwd` 的终端，或给 `TerminalTab` 加 `key={cwd}` 让 React 自然重建。

### P1-5 `SettingsModal.tsx:1261-1274` + `AppShell.tsx:104-112` — 快捷键录制态下按 Esc 关闭整个设置面板；React 合成事件 `stopPropagation` 对 window 层原生监听无效 ✔

```tsx
// SettingsModal.tsx 录制按钮的 onKeyDown
e.preventDefault(); e.stopPropagation();
if (e.key === "Escape") { setCapturingAction(null); return; }
```

`AppShell.tsx:261` 用 `window.addEventListener("keydown", ...)` 注册全局热键，L98 显式放行 `Escape`，L109-111 在 `settingsOpen` 时 `closeSettings()`——**不感知 `capturingAction`**。用户点"录制"后按 Esc 想取消 → 录制态清除 + 设置面板同时关闭。录制期间按下已注册组合（如 `Ctrl+N`）也会同时触发全局动作。**修法**：`capturingAction !== null` 时用 `window.addEventListener("keydown", h, { capture: true })` 原生捕获并 `stopImmediatePropagation()`，或让 `AppShell` 读 store 中的录制态直接 return。

### P1-6 `useAppStore.ts:179-188` + `global.css:348-381` — `"system"` 动效模式从不查询系统 `prefers-reduced-motion`，CSS 中唯一读该媒体查询的规则指向死类名（WCAG 2.3.3）✔

```ts
function applyDomMotion(mode: "system" | "reduced") {
  const normalized = mode === "reduced" ? "reduced" : "system";
  document.documentElement.setAttribute("data-motion", normalized);   // 从不查 matchMedia
  ...
}
```

```css
@media (prefers-reduced-motion: reduce) { .dsh-reason-window, .dsh-reason-text { ... } }  /* 两个类在 src/ 中零引用 */
[data-motion="reduced"] .animate-spin, ... { animation-duration: 0.001ms !important; }   /* 仅手动模式生效 */
```

用户在 Windows/macOS 系统设置开启"减少动画"后，`animate-spin`、`animate-pulse`、`pragent-effort-shimmer`、`pragent-star-twinkle` 等装饰动画照常播放。`"system"` 选项语义上承诺跟随系统但实际不跟随。**修法**：`applyDomMotion("system")` 时解析为 `matchMedia("(prefers-reduced-motion: reduce)").matches ? "reduced" : "full"` 并监听 `change` 事件；同时删除指向死类名的媒体查询。

---

## 3. P2（边界缺陷、潜在 bug，✔ 为已核实）

### 状态与并发
- **P2-1 `SettingsModal.tsx:1047, 1160, 1185, 1211` — `updateGlobal` 四处用闭包中过期的 `globalSettings.subagent`，与同文件 L819/840/862/1079/1092/1135 的 `(latest) =>` 函数式写法并存** ✔。`saving` 只禁用 toggle 不禁用 `onBlur` 数字输入，快速"切开关 → Tab → 改数字 → blur"两次 `saveSettings` 并发，后者以前者未刷新的 `subagent` 为基底覆盖前者的修改。统一改为 `(latest) =>` 形式。
- **P2-2 `useSessionStore.ts:984-992` — `setLabel` 不参与 `openSessionSeq` 竞争** ✔。`setLabel` 的 `sessionLoad` 完成后仅校验 `sessionId` 相同就 `set({ current })`；若期间用户已 `switchBranch`（同 sessionId、不同分支），旧快照覆盖新分支视图。
- **P2-3 `useSessionStore.ts:2006-2017` — `runFinished` 的 `sessionLoad` 回填无序号保护** ✔。与 `setLabel`/`openSession` 竞态时后完成者覆盖，可能把用户刚打的 label 冲掉。
- **P2-4 `useSessionStore.ts:184-217` — `userEntryKey` 用"文本 + 图片数"去重** ✔。`openSession` 时若 `isRunning` 且 `pendingEntries` 含与已加载条目同文本的 user 消息（如连续两次"继续"），真实第二次提问在 UI 消失。建议去重只按 `id`。
- **P2-5 `useSessionStore.ts:639-647` — `loadSessionList(_cwd)` 忽略参数，始终拉全量 200 条** ✔。**修复时勘误**：这不是 bug——`LeftSidebar.tsx:202-230` 按**全量** sessions 聚合多个工作区分组，传 cwd 会破坏多工作区侧栏。真正的问题只是参数名误导，已删除并加注释。
- **P2-6 `useSessionStore.ts:1795-1798` — `thinkingDurationsByEntryId` 只增不删** ✔。无任何删除点；每条带 thinking 的消息永久留一个 `Record<number, number>`，每次 `messageEnd` 整体浅拷贝 O(n)。
- **P2-7 `useAppStore.ts:332` — `validThinking` 集合遗漏 `"max"`** ✔。`ThinkingLevel` 含 `"max"`，`setLastModelChoice` 会持久化它，但 `hydrateFromPrefs` 把它过滤为 `undefined` → 重启后新会话回退默认思考等级。一行修复。
- **P2-8 `useTerminalStore.ts:45` — `pendingChunks` 按 chunk 条数（512）封顶，与 session store 按字符数（2 MB）封顶不一致** ✔。后台 tab 中 `cargo build` 轻松超过 512 chunk，切回时前半输出被静默丢弃；且 `[...prev, chunk]` 每条全量拷贝，O(n²)。
- **P2-9 `useUpdateStore.ts:151-167` — 安装完成后的 800 ms `setTimeout` 无清理** 。modal 关闭后仍强制 relaunch。
- **P2-10 `useAppStore.ts:211, 271-277` — 偏好持久化 250 ms 防抖，窗口关闭前未 flush** 。拖完字号 <250 ms 内关窗，偏好丢失。
- **P2-11 `SkillsSettings.tsx:163-183` — `openEditForm` 异步读文件无 seq 保护** ✔。快速连点两个技能的"编辑"，慢响应覆盖快响应，表单显示与用户意图不符。
- **P2-12 `ModelsSettings.tsx:440-447` — `ProviderAccordionCard` 同步 effect 依赖整个 `provider` 对象** ✔。仅输入 API Key（不 `markDirty`）后保存，`urlDraft`/`catalogDraft` 被 store 值重置。
- **P2-13 `ModelCatalogEditor.tsx:75-103` — `WeakMap<object, uid>` 做 key，父组件重建数组时全部 uid 重分配** ✔。`setCatalogDraft(cleanedModels)` 后展开行全部折叠、`tokenDrafts` 丢失、输入框失焦。
- **P2-14 `useComposerCommands.ts:364-377` — `/timeline` 分支绕过统一的 `activeSession` 守卫** ✔。`createNewSession` 竞态返回 `null` 后仍 `clearDraftNow()` 并调 `importTimelineFromPath`，后者 L528 显式 `throw`（非 TypeError），草稿被清空后由 catch 还原，用户看到英文 "No active session"。

### 键盘与焦点
- **P2-15 `ModelEffortSelector.tsx:155-230` — 菜单打开时 `window` 级数字键/方向键劫持不排除 `textarea`/`input`** ✔。菜单无遮罩，`mousedown` 外部会关闭菜单，但用 `Ctrl+Shift+I` 打开菜单后焦点仍在 Composer，直接按数字/方向键被 `preventDefault` 并切换模型/推理等级。
- **P2-16 `useComposerAttachments.ts:28-35` — Lightbox 的 Esc 监听缺 `isComposing || keyCode === 229` 守卫** ✔。IME 组合中按 Esc 取消候选词会同时关掉预览，与 `Composer.tsx:137` 等处不一致。
- **P2-17 `TreeTransferModal.tsx:122-127` — 无焦点陷阱、无 Esc 关闭；`onClose` 不重置 `fileInfo/proceed/copy/error` 本地 state** ✔。重新打开导入时显示上次选的文件信息但 `requestIdRef` 已过期。
- **P2-18 `useFocusTrap.ts:18` — `offsetParent !== null` 对 `position: fixed` 元素误判为不可见** 。当前 7 个调用方的内部按钮均非 fixed，理论缺陷；建议改 `getClientRects().length > 0`。

### 渲染与安全边界
- **P2-19 `MarkdownRenderer.tsx:458` / `FileTreeTab.tsx:163` — `dangerouslySetInnerHTML` 注入 shiki 输出** ✔ 安全。shiki 对代码内容 HTML 转义，`lang` 经 `/language-([\w-]+)/` 约束不进入 HTML。但 `shiki.ts` 作为仓库内**唯一的 HTML 注入点零测试**（见第 4 节）。
- **P2-20 `ToolCard.tsx:364-369, 581-583` — `liveOutput`/`resultText` 渲染到 `<pre>` 无前端截断** ✔。store 层有 `MAX_LIVE_OUTPUT_CHARS = 2_000_000` 封顶，但 2 MB 文本节点每 250 ms 重渲染一次（`setNowMs` 定时器）；`JSON.stringify(argumentsObj)` 作 `title` 属性对 `write` 工具会生成 MB 级 tooltip。建议 `slice(0, 50_000)` + "查看完整日志"。
- **P2-21 `filePresentation.ts:236-249` — `file://host/share` UNC 路径丢失主机名** ✔。`new URL("file://nas/docs/a.md").pathname` 是 `/docs/a.md`，`host` 被丢弃，随后 `openLocalFileHref` 把 `nas/docs/a.md` 当相对路径在 cwd 下打开。一行修复：`if (url.host) decoded = "//" + url.host + decoded`。
- **P2-22 `TerminalTab.tsx:244-246` — `WebLinksAddon` 回调把终端输出中任意 URI 直接交给 `openUrl`，无协议白名单** 。恶意 CLI 工具输出可构造 `search-ms:` 等有 RCE 历史的协议。建议 `if (!/^https?:\/\//i.test(uri)) return`。

---

## 4. P3（代码质量、可维护性，择要）

**死代码（grep 确认仅定义文件自身引用）**
- `StatsPills.tsx`（23 KB）、`ThinkingLevelSlider.tsx`（4.5 KB）、`useStreamingTextHighlight.ts`（5.5 KB，依赖 Chromium 专有 `CSS.highlights`）、`streamSmoothing.ts:82-118 computeReasoningStep`、`useSmoothStreamText.ts:4` 的 re-export、`MessageBubble.tsx:48-51` 四个 `usage*` 死 props、`dsh-reason-window`/`dsh-reason-text` 两个 CSS 死类。合计约 **650 行**可直接删除。
- `useSessionStore.ts:686-692` `setLastModelChoice` 连续调用两次（第二次因值相等短路不持久化，纯重复）。

**热路径 `new RegExp`**
- `markdownBlocks.ts:58`：流式渲染期间每帧对每个围栏行构造正则；前一行已 `startsWith` 判断，改为 `trimmed.slice(fenceLen).trim() === ""` 即可。
- `agentHelpers.ts:231`：`extractPartialToolArgs` 每个 tool-args delta 构造 11 个正则；`STREAMABLE_TOOL_ARG_KEYS` 是常量，应模块级预编译。

**重复逻辑**
- `ProviderIcon.tsx:203-224` 与 `FileTypeIcon.tsx:31-52` 的 `scopeSvgIds` 逐字节相同；`RightWorkbench.tsx:40-80` 与 `LeftSidebar.tsx:151-190` 拖拽逻辑约 40 行重复；`SessionPanel.tsx:36-40` 与 `StatsPills.tsx:16-21` 的 `formatCompactTokens` 重复（删 StatsPills 即解决）；`filePresentation.ts:17-123` 与 `shiki.ts:65-91` 扩展名→语言映射表重复维护。
- `SettingsModal.tsx` 单组件 1,320 行承载 General/Agent/Hotkeys 三个 tab、27 个 selector，任何 `fontSize`/`theme` 变化重渲染整个 Agent 面板；其他 tab 已拆子组件，General/Agent 应同模式拆出。
- `useComposerCommands.ts:143-526` `handleSubmit` 410 行 if 链、26 个 `raw === "/xxx"` 分支，新增命令需在 3 处同步（`handleSubmit`、`useComposerAutocomplete.ts:48-75` builtins、i18n）；建议命令表单一来源。
- `tauri.ts` 5 处 `Channel` 创建样板完全相同；7 处内联 `import("@/types/ipc").X` 与顶部 import 混用。

**样式与 token**
- `TaskTreeView.tsx:210, 214` + `TimelinePanel.tsx:101` 的 `py-0.2` 不是有效 Tailwind 4 类名（默认 scale 无 0.2），三个 badge 无垂直内边距。
- `global.css:383-490` `.pragent-effort-*` 硬编码 10 余个紫色十六进制值，绕过 `tokens.css` 变量体系，主题切换时不跟随；`[data-motion="reduced"]` 规则块分散 4 处。
- `InstructionsSettings.tsx:250-258, 313-340` 用 `red-500/30`、`emerald-500/10` 硬编码调色板而非 `danger`/`success` token，与其他面板不一致。
- `ShortcutCheatsheetModal.tsx:7-9` 把 `Mod` 硬编码显示为 `Ctrl`，macOS 应显示 `⌘`。

**可访问性**
- `role="button" tabIndex={0}` 的 div 内嵌套真正的 `<button>`，在 5 个文件中重复（`LeftSidebar.tsx:545-557, 663-675`、`TaskDock.tsx:113-123`、`TasksPaneTab.tsx:112-123`、`SessionTreeModal.tsx:193-203`），违反 ARIA 规范（button 内不应包含 button）。
- `SettingsModal`/`UpdateProgressModal`/`ShortcutCheatsheetModal` 三个模态框缺 `aria-labelledby` + `tabIndex={-1}`，焦点落在搜索框而非对话框本身，屏幕阅读器不播报标题；且各自手写遮罩 + `useFocusTrap`，而项目已有 `AppDialog` 封装。
- `TimelineSettings.tsx:269-273` `ToggleSwitch` 缺可访问名称；`ContextMeter.tsx:91-134` popover 键盘不可达。

**类型**
- `ipc.ts:284` `PiSettings` 的 `[key: string]: unknown` 索引签名削弱全部字段检查（`defaultProivder` 拼错不报错）；`ipc.ts:242, 245` `"spawn" | "fork" | string` 等价于 `string`。
- `tsconfig.json` 缺 `noUncheckedIndexedAccess`；代码中大量防御性 `?? ""` 说明作者已手动处理，开启后 TS 可强制全覆盖。

**其他**
- `useSmoothStreamText.ts:31-44` 渲染期间写自有 ref + effect 依赖每帧变化的 `target`：React 允许渲染期写组件自有 ref，StrictMode 下幂等，**非 bug**；但 effect 每帧重跑（L68 守卫防重复 rAF）是可避免的开销。
- `TaskTreeView.tsx:136` `renderRows` 递归中对每个 parent `tree.tasks.filter()`，O(N²)；N=200 时 4 万次比较尚可接受，建议 `childrenByParent: Map`。
- `RightWorkbench.tsx:57-61` + `LeftSidebar.tsx:168-171` 拖拽调宽时每个 `mousemove` 同步 `set` store → 全树重渲染，无 rAF 节流（`TerminalTab` 内部 `ResizeObserver` 有 rAF 节流所以 IPC 不爆炸）。
- `UsageSettings.tsx:186-211` 热力图 364 个单元格各挂一个含 4 `useState` + 3 `useCallback` 的 `Tooltip`，进入 tab 时挂载 1,400+ hook；顶部文字已显示同样信息，Tooltip 冗余。
- `markdownBlocks.ts:63-66` `inMath` 只匹配独立 `$$` 行：多行 `$$` 块内空行不会被设为切点，**切分安全**；`markdownBlocks.ts:6-7` `TARGET_CHUNK_CHARS=1200 < MIN_SPLIT_CHARS=1500` 意图一致无害。
- `setHotkey` 无冲突检测，可把多个 action 绑到同一组合键；`formatComboFromKeyEvent` 未处理空格/`Dead`/`Unidentified` 键。
- `.gitignore` 只忽略 `*.local`，建议加 `.env.*` + `!.env.mock` 白名单防未来误提交。
- `vite.config.ts` 未设 `build.sourcemap`，生产崩溃堆栈被 minify 混淆；建议 `"hidden"`。

---

## 5. 测试覆盖缺口

现有 `tests/frontend.test.ts`（1,003 行）是 17 个 `src/lib/*` 纯函数的单测 + 3 个源码契约检查，**质量较高、断言精确**。完全无测试的模块（按风险排序）：

1. **`useSessionStore` 的竞态路径**：`openSessionSeq` 守卫、`createNewSession` 返回 `null`、`sendPrompt` 乐观更新回滚（L1061-1088）、`deleteSession` 的 hero 草稿切换（L808-816）——store 中最复杂、最易出数据丢失 bug 的部分。
2. **所有 hooks**：`useComposerCommands`（410 行 `handleSubmit`）、`useComposerAutocomplete`、`useComposerAttachments` 均无覆盖。
3. **`shiki.ts`**：`highlightCodeHtml` 的输出直接进 `dangerouslySetInnerHTML`，是仓库内唯一 HTML 注入点，零测试。至少应有一个"输入含 `<script>` 的代码块，输出中被转义"的断言。
4. **`applyDomMotion`/`applyDomTheme`**：`localStorage` 解析与 `matchMedia` 回退无测试——P1-6 本可被一个测试捕获。
5. **`DiffView`/`ToolCard` 的纯函数**：`summarizeCallsDiff`、`describeRunningCall`、`budget` 截断逻辑未测。
6. 无 React 组件测试基础设施（无 `@testing-library/react`、无 jsdom）；`tests/e2e/regressions.spec.ts` 存在但本次未审查其覆盖范围。

现有测试的脆弱点：L442 用正则抓 i18n 字典（字典嵌套对象时提前截断）；L477 只匹配 `invoke("cmd")` 字面量（改为常量引用会静默漏检，`>=25` 断言只兜底数量）。

---

## 6. 复核中被驳回或降级的子代理初判（供校准参考）

| 初判 | 结论 | 依据 |
|---|---|---|
| P0 后台会话 `runFinished` 清空 `pendingEntries` 丢数据 | **不成立** → 设计脆弱点 | `src-tauri/agent/runner.rs:426-438` 在 `RunFinished` **之前**完成 `flush_queued_inputs` 与全部 `write_entry_line`（`session/manager.rs:296` 同步写、`?` 传播错误）；`openSession` L732 `isRunning` 为 false 时走磁盘重载，数据完整。正确性依赖此后端时序契约，建议注释标明 |
| P0 乐观条目 `id: pending-${Date.now()}` 同毫秒碰撞误删 | **不成立** → P3 | `sendPrompt` L1032 在 `await` **之前**同步置 `isRunning: true`，第二次同毫秒调用必走 `steer` 模式不建乐观条目；不同会话 `linearEntries` 互不干扰。自增 id 更稳健但无触发路径 |
| P0 `pendingDeltaBuckets` 迟到 delta 复活幽灵 runState | **不成立** | `flushSessionDeltas` L1284 `if (hasStreamDeltas && rs.streaming)`、L1367 `if (!existing) continue`、L1379 `&& rs.liveInlineBash` 三处空值守卫让 updater 返回原 `rs`，L1391 → `nextRs === prev` → `runStates` 引用不变 |
| P0 `SettingsModal` Agent 面板草稿被任意 `bundle` 刷新重置 | **不成立** | L272-280 依赖**具体标量**而非 `bundle` 对象；标量未变时 effect 不触发 |
| P0 `InstructionsSettings` 点 toggle 触发 `syncStores` → 草稿被覆盖 | **部分不成立** | `refreshConfig` 不碰 `overview`，`activeSlot.content` 字符串相等时 effect 不触发；**成立的是切换 target/kind 路径**（已归入 P1-2） |
| P0 `TimelineSettings` `[bundle]` 依赖重置全部草稿 | **成立但降 P1** | 链路确认（`saveSettings → refreshConfig → set({ bundle })`），但丢失的是 UI 草稿非磁盘数据；与 P1-2/P1-3 同组修复 |
| P0 `McpSettings` http↔stdio 切换丢密钥 | **不成立** → P3 | L197-205 `delete server.env/headers` 是用户主动切换 transport 的预期行为，非静默丢失 |
| P1 `TerminalTab` Channel 回调永不注销 | **降 P2** | `closeTab` 先 `terminalKill`，kill 成功后 PTY 关闭无残余数据；仅 `terminalKill` 失败（被 `.catch(() => {})` 吞掉）时留孤儿 `pendingChunks` key |
| P1 `Composer.tsx:576` 遮罩导致菜单重开 | **不成立** | 点击目标是遮罩非按钮，按钮 `onClick` 不触发；标准"点击外部关闭"模式 |
| P1 `useSmoothStreamText` 渲染期写 ref 违反并发约束 | **不成立** → P3 | React 允许渲染期写**组件自有** ref；StrictMode 双调用输入相同、写入幂等 |
| P1 `ModelEffortSelector` 劫持 Composer 数字输入 | **降 P2** | L136-139 `mousedown` 外部关闭菜单，"点输入框再打字"路径被阻断；**成立的是快捷键打开菜单后焦点未移出**（已归入 P2-15） |
| P1 ArrowUp 单行翻历史覆盖输入 | **不成立** → P3 | 与 bash/ChatGPT/Slack 一致的主流设计，`draftBeforeHistoryRef` 可用 ↓ 找回 |
| P1 `useComposerAutocomplete` 斜杠补全覆盖参数 | **不成立** → P3 | 输入参数后 `q = "goal 修复"` 匹配为空，补全自动关闭；Backspace 到 `/goal p` 时匹配 `/goal pause` 是期望行为 |
| P1 `ToolCard` 无长度上限 `<pre>` | **降 P2** | store 层有 2 MB 封顶，非展开状态不渲染；但 2 MB 节点每 250 ms 重渲染仍是真实性能问题（已归入 P2-20） |
| P1 `markdownBlocks` 数学块被空行切断 | **不成立** → P3 | L63-66 `inMath` 期间不设 `pendingBlankCut`，多行 `$$` 块内空行不是切点 |
| P1 `useFocusTrap` `previous.focus()` 对已卸载节点抛错 | **不成立** | `HTMLElement.focus()` 对脱离文档的节点是 no-op，不抛 `NotFoundError` |
| P1 `useSessionStore.ts:158-177` `projectRunState` 每帧投影 14 字段 | **降 P3** | Zustand `Object.is` 下未变字段不触发；唯一粗粒度订阅是 `SubagentInspectorModal.tsx:72` 订阅整个 `s.runStates`，建议改为按 `rootSessionId` 订阅 |

---

## 7. 建议修复顺序

1. **提交前必须修**（一行到几行，均为必现或持久化丢失）：
   - **P1-1**（`GoalBanner.tsx:99`）：`useRef` 上移一行；
   - **P1-3**（`TimelineSettings.tsx:347-348`）：合并为一次 `patchTimeline`；
   - **P2-7**（`useAppStore.ts:332`）：`validThinking` 补 `"max"`；
   - **P2-21**（`filePresentation.ts:236-249`）：UNC 路径补 `//host` 前缀。
2. **紧随其后**（用户可感知的功能缺陷）：
   - **P1-4**（`TerminalTab` cwd 残留）：`cwd` 变化时关闭旧终端或 `key={cwd}`；
   - **P1-5**（快捷键录制 Esc）：录制态用原生捕获拦截；
   - **P1-6**（reduced-motion）：`"system"` 解析为 `matchMedia` 结果 + 删死类名媒体查询；
   - **P1-2**（草稿丢失）：`settingsDirty` 标志 + 切换前 `appConfirm`——改动面最大，可抽 `useDraftFromStore` hook 顺带统一 P2-1/P2-12 的同步策略。
3. **一到两周内**：P2-1~P2-6（store 竞态与序号对齐）、P2-8（终端 chunk 封顶）、P2-11~P2-14（设置面板异步竞态）、P2-15~P2-17（键盘/焦点）、P2-20（ToolCard 截断）、P2-22（`openUrl` 协议白名单）。
4. **持续清理**：删除约 650 行死代码（P3 首组）；`markdownBlocks.ts:58`/`agentHelpers.ts:231` 预编译正则；`SettingsModal` 拆 General/Agent 子组件；`handleSubmit` 改命令表。

---

## 8. 审查边界

- 没有在真实 Tauri 窗口中运行应用；所有"崩溃/丢失"结论来自代码路径分析，**没有写复现测试**。P1-1（Rules of Hooks）是 React 确定性行为，可信度最高；P1-3（双写覆盖）依赖后端按整个 settings 对象写入（已核对 `config_save_settings` 的前端调用形态，未读 Rust 侧合并逻辑）。
- 竞态类 P2（`setLabel`/`runFinished` 回填、`openEditForm`、`ProviderAccordionCard`）是代码推断，触发窗口通常在几十到几百毫秒的 IPC 往返期间。
- 标"待验证"的条目需实机确认：macOS WKWebView 下 IME 组合结束帧的 `isComposing` 行为（hooks 域 P1，已降级未列入正文）；`Ctrl+Shift+M` 是否被 Tauri DevTools 占用；`::highlight()` 对 `color-mix` 的 WebView2 版本支持。
- 未审查 `tests/e2e/regressions.spec.ts`（30 KB）与 `tests/visual/` 的覆盖范围；未审查 `src-tauri`（后端已有同日报告）。
- 行号以当前工作区 `read` 输出为准。
