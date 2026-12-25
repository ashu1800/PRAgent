# 06 · 前端重构：对齐 Claude Desktop「Code 标签页」

> [!NOTE]
> **当前实现状态说明（本文为 2026-11-27 重构方案稿）**：重构主体已落地，但部分细节与初稿方案不同——实际 `--ui-titlebar-h` 为 `40px`（非 `36px`）；保留了全部 6 套 `data-palette` 调色板（`aurora` 为 `index.html` 默认，`claude` 定义在 `:root`）；`public/fonts/` 内置 5 个 `.woff2` 可变字体；无独立 `RightWorkbench` / `SessionPanel` / `ContextStatsTab` 右侧卡片栈；侧边栏底部为 `App settings` + `ThemePicker` + 明暗切换；`.claude/launch.json` 与 `src/mocks/installMockIpc.ts` / `VITE_MOCK_IPC` 已落地，测试采用 `node --experimental-strip-types --test` 与 Playwright（无 `vitest` / `@testing-library`）；`Mod+\` 切换最近工具视图，`DEFAULT_HOTKEYS` 中不存在 `Ctrl+W` 与 `Ctrl+Tab`。
>
> 以下保留原始参考测量记录，并对「现状差距」与部分步骤备注当前状态。

## 0. 依据与可信度

| 标记 | 含义 |
|---|---|
| 〔实测〕 | 从用户提供的截图（1347×932，深浅各一张）逐像素取色/量距，或从用户粘贴的真实 DOM 读出 |
| 〔文档〕 | code.claude.com/docs/en/desktop 官方文档 |
| 〔推断〕 | 根据截图形态推断，尚未量准 |
| 〔待测〕 | 截图里没有这个状态，需要补截图 |

截图里能看到：标题栏、侧边栏、对话区（只有 Markdown 正文）、输入框、右侧会话详情面板。
**看不到**：工具调用行、diff、终端、审批卡、计划卡、任务清单、设置页、菜单弹层 —— 这些区域的数值都标〔待测〕。

## 1. 实测设计 token

### 1.1 布局几何〔实测，DOM + 截图〕

| 项 | 值 | 来源 |
|---|---|---|
| 标题栏高度 | 36px | DOM `.dframe-chrome-bar h-[36px]` |
| 标题栏左内边距 | 12px | DOM `padding-left: calc(12px + …)` |
| 右侧系统按钮预留 | 140px | DOM `--df-chrome-bar-caption-reserve` |
| 侧边栏宽度 | 默认 288px，最小 216px，可拖拽；截图里的 219px 是用户拖窄后的值 | CSS `--df-sidebar-width: 288px`；DOM 内联值 219px |
| 侧边栏与主区分隔 | 无描边，只靠底色差 | 截图 |
| 折叠侧边栏 | Ctrl+B | DOM `aria-keyshortcuts="Control+b"` |
| 后退 / 前进 | Alt+← / Alt+→ | DOM |
| 对话正文列 | x≈267–960，约 690px 宽 | 截图〔推断 max-width≈700〕 |
| 输入框 | x=254–1022（768px），单行高约 44px | 截图 |
| 输入框下方状态行 | 参考图中的控件布局已调整，当前实现见下文 P4 | 截图与实现差异 |
| 右侧会话详情面板 | 卡片 x=1055–1332（约 278px），卡片间距约 10px | 截图 |
| 空态背景 | 32px 网格线（surface-0 画线于 surface-1 上） | DOM |

### 1.2 色值〔实测〕

| 角色 | 深色 | 浅色 |
|---|---|---|
| 侧边栏 / 标题栏左段 | `#111111` | `#fbfbf9` |
| 主画布 / 标题栏右段 / 右面板底 | `#151515` | `#fcfcfb` |
| 输入框底 | `#20201f` | `#ffffff` |
| 输入框描边 | `#373736` | 〔待测，接近 `#e3e3e2`〕 |
| 侧边栏选中行 | `#232323` | `#f0efec` |
| 正文文字 | `#f0efec` | `#0b0b0b` |
| 次级文字（侧边栏分组名等） | `#898781` | `#898781` |
| 行内代码底 | `#212121` | `#f0f0ef` |
| 卡片描边 | `#2d2d2d` | `#e3e3e2` |
| 进度条轨道 | `#292827` | `#ebeae9` |
| 标题栏按钮组底 / 描边 | `#1d1d1d` / `#343434` | `#efefed` / 〔待测〕 |
| 标题栏激活按钮底 | `#383838` | `#e3e3e2` |
| 滚动条滑块 | `#5d5c5a` | `#aeaead` |
| 数据色：蓝 / 橙 / 绿 / 琥珀 / 灰 | `#3987e5` `#d95926` `#199e70` `#c98500` `#97958d` | `#2a78d6` `#eb6834` `#1baf7a` `#eda100` `#898781` |

**关键结论**：真实 Code 标签页是**纯中性灰**（§1.4.1 的灰阶无色相），强调色是蓝色 `#257de0`（上下文用量条、焦点环）。
我们现在默认的 Claude 调色板（深色 `#262624`/`#1f1e1d`，浅色 `#faf9f5`/`#f5f4ed`，强调 `#c96442`）来自 claude.ai 聊天界面的社区仿制，**与 Code 标签页差距明显**，需要整体换掉。

### 1.3 字体与组件〔DOM〕

- 真实 DOM：`data-font="anthropic"`，即 Anthropic 专有字体 → **不能使用**。但它的基础字体栈本身就是系统字体（见 §1.4.4），我们直接用系统字体栈即可：Windows 上是 Segoe UI + 微软雅黑，等宽是 Consolas。不需要打包任何字体文件。
- 组件命名体系是 `cds-*`（`h-control`、`w-control`、`fill-ghost-hover`、`duration-fast`、`--cds-surface-0/1`、`--cds-radius`）。按钮按下有 0.9375 的缩放（`cds-btn-squish`）。
- 图标是字体图标（`data-cds="Icon"` 用 font-size + font-weight 控制粗细），我们继续用 lucide 即可，粗细统一 1.5。

### 1.4 解包 token〔解包，Claude Desktop 6.28899.6 `ion-dist.asar` 中的 CSS〕

来源：只提取了 32 个 CSS 文件，脚本与原始数据放在 `%TEMP%\pragent-asar\`，不进仓库。这里的数值只作测量参考；写进 PRAgent 时用我们自己的变量名（`--ui-*`），不整段照搬。
注意：CSS 里有一个实验开关 `data-cds-fizzy-lake~=color`，解析时把它的覆盖值并进了基础值。与截图对照后基本一致，但个别颜色可能属于实验变体。

#### 1.4.1 灰阶与表面（与截图互相印证）

纯中性灰阶，无色相：`gray-0 #fff`、`10 #fcfcfc`、`20 #f9f9f9`、`40 #f3f3f3`、`60 #ececec`、`90 #e3e3e3`、`100 #e0e0e0`、`150 #d1d1d1`、`200 #c2c2c2`、`300 #a4a4a4`、`400 #878787`、`500 #6b6b6b`、`600 #515151`、`700 #383838`、`750 #2c2c2c`、`800 #202020`、`840 #181818`、`850 #151515`、`870 #111111`、`900 #0b0b0b`。

| 角色 | 浅色 | 深色 | 截图实测（浅 / 深） |
|---|---|---|---|
| 页面底 page / surface-0 | `#f9f9f9` | `#0b0b0b` | — |
| 侧边栏 | `#fcfcfc`（gray-10） | `#111111`（gray-870） | `#fbfbf9` / `#111111` |
| 主画布 | `#fcfcfc` | `#151515`（gray-850，`--df-z1`） | `#fcfcfb` / `#151515` |
| 输入框、面板 surface-2 / panel | `#ffffff` | `#1f1f1f`～`#202020` | `#ffffff` / `#20201f` |
| 弹层 popover | `#ffffff` | `#303030` | 〔待测〕 |
| 编辑器画布 | `#ececec` | `#181818` | — |
| 层级 z0…z6（深色） | — | `#0b0b0b` `#151515` `#202020` `#383838` `#515151` `#6b6b6b` `#c2c2c2` | — |

浅色截图偏暖 1～2 个单位，判断是截图色彩管理造成的，**以变量值为准**。

#### 1.4.2 文字、描边、填充（全部用透明度叠加，不用实色）

| 角色 | 浅色 | 深色 |
|---|---|---|
| 主文字 text-primary | `#000000e6`（90%） | `#ffffffed`（93%） |
| 次级 text-secondary | `#00000099`（60%） | `#ffffff91`（57%） |
| 弱化 text-muted | `#00000077`（47%） | `#ffffff66`（40%） |
| 禁用 | 35% | 35% |
| 描边 border | `#00000014`（8%） | `#ffffff0a`（4%） |
| 分隔线 border-line | `#0000001f`（12%） | `#ffffff1f`（12%） |
| 强描边 strong / stronger | 20% / 40% | 20% / 40% |
| 悬停 ghost-hover | `#0000000d`（5%） | `#ffffff13`（7.5%） |
| 选中 ghost-selected | `#0000001a`（10%） | `#ffffff26`（15%） |
| 卡片底 fill-card | 3.5% 黑 | 3% 白 |
| 控件底 fill-control / hover | 10% / 20% | 10% / 20% |
| 用户消息底 | 5% 黑 | 5% 白 |
| 主按钮 fill-primary / hover | `#191919` / `#3c3c3c` | `#efefef` / `#d7d7d7` |

#### 1.4.3 语义色

| 角色 | 填充 | 浅色文字 | 深色文字 |
|---|---|---|---|
| 强调 accent（**蓝色**） | `#257de0`，hover `#2171ca` | `#1757ac` | `#6aabf1` |
| 危险 | `#c83839`（深 `#dc3c3d`） | `#a42528` | `#fa8080` |
| 成功 | `#10a122` | `#006c10` | `#53c556` |
| 警告 | `#fbb315` | `#895902` | `#e49c06` |
| 品牌橙 brand | `#ba5b3c` / `#d97757` | —（**不用**，属于品牌元素） | — |

语义色的浅底：同色 12%～14% 透明（深色 8%～20%）。焦点环：`0 0 0 1px #257de0` 外加 `0 0 6px 1px` 的 12% 光晕。

#### 1.4.4 字体与字号

- 无衬线：`ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "PingFang SC", …`；等宽：`"SF Mono", ui-monospace, Menlo, Consolas, monospace`。
- 字号 / 行高：

| 档 | 字号 | 行高 |
|---|---|---|
| caption / footnote | 13px | 17px |
| code | 13px | 19px |
| body（界面） | 15px | 22px |
| prose（正文） | 16px（sm 14、xs 13） | 24px（sm 22、xs 21） |
| heading | 16px | 24px |
| title | 22px | 28px |
| display | 28px | 36px |

- 字重：body 400、control 435、medium / badge 500、header / semibold 580、bold 600。系统字体不支持 435、580 这种中间值，取 400 / 600 即可。

#### 1.4.5 几何

| 项 | 值 |
|---|---|
| 通用圆角 radius | 10px |
| 输入框圆角 | 14px |
| 消息气泡圆角 | 14px，内边距 20px × 16px，最大宽度 85% |
| 卡片 / pill 圆角 | 8px / 6px |
| 控件高度 | 默认 40px，sm 28px，xs 24px，嵌套 28px |
| 工具栏图标格 | 32px，内边距 8px |
| 图标 | 16px（侧边栏），通用 24px |
| 侧边栏行 | 高 26px，字号 13px，行间距 2px，分组标题 12px、上边距 12px |
| 标题栏 / 页头 | 36px / 48px |
| 间距 gap | xs 8、sm 12、md 16、lg 28、xl 40 |
| 内边距 pad | xs 8、sm 12、md 16、lg 20、xl 28 |
| 描边 / 焦点环 | 1px |

#### 1.4.6 阴影与动效

| 项 | 值 |
|---|---|
| 弹层阴影 | 浅：`0 8px 24px #0000001f, 0 2px 6px #00000014`；深：`0 8px 24px #00000052, 0 2px 6px #00000033` |
| sm / md / lg | `0 1px 2px 6% + 0 2px 8px 8%` / `0 2px 4px 7% + 0 6px 16px 8%` / `0 4px 8px 8% + 0 12px 28px -2px 8%`（深色模式外层改为 24%） |
| 浮层 float | `0 0 0 .5px 5%, 0 2px 8px 4%, 0 12px 32px 3%` |
| 时长 | fast 60ms、snap 120ms、base 200ms、sheet 300ms、slow 450ms |
| 缓动 | out `cubic-bezier(.165,.84,.44,1)`；snap `(.32,.72,0,1)`；overshoot `(.34,1.3,.64,1)`；fast `(.2,0,0,1)` |
| 按钮按下 | 缩放 0.9375 |
| 消息操作栏 | 延迟 100ms 出现，用时 120ms；消失 60ms |

#### 1.4.7 对方案的影响

1. 强调色是**蓝色 `#257de0`**，不是橙色。现有的 `#c96442` / `#d97757` 整套暖色要去掉。
2. 字体问题比预想简单：用系统字体栈，不打包字体，CSP 不受影响。
3. 文字、描边、悬停全部用透明度叠加。迁移后要特别检查在不同底色上叠加的效果，尤其是右侧卡片、弹层、代码块。
4. 侧边栏默认宽度按 288px 做，支持拖拽到 216px。

## 2. 当前代码对照（原为重构前差距表）

| 区域 | 当前实现 | 说明 |
|---|---|---|
| token | `--ui-*` + 6 套 `data-palette`（`aurora` 默认，`claude` 定义于 `:root`），旧 `--dsw-*` 保留为别名 | 未移除调色板开关；`public/fonts/` 随包内置 5 个 `.woff2` 可变字体 |
| 标题栏 | `TitleBar.tsx`（约 633 行），`--ui-titlebar-h: 40px` | 实际高 40px（高于初稿 36px） |
| 侧边栏 | `LeftSidebar.tsx`（约 2053 行），默认 288px、可拖 216–420px | 含 `sidebar.newSession`、`Workspaces` 头（`Import` + 本地/SSH/WSL 添加）、隐藏 `/resume` 搜索，底部为 `App settings` + `ThemePicker` + 明暗切换 |
| 输入框 | `Composer.tsx`（约 1023 行），已抽出 `useComposerCommands` 等 hook | 底栏左侧 `+` 旁为统一 `ModelEffortSelector`（模型 + 推理强度） |
| 工作区视图 | `MainViewHost` 切换 `chat`/`files`/`changes`/`terminal`/`plan`/`plugins`/插件页签 | 无 `RightWorkbench`、`SessionPanel` 组件或 `ContextStatsTab` 右侧卡片栈 |
| 测试与 Mock | `.claude/launch.json`、`src/mocks/installMockIpc.ts` / `VITE_MOCK_IPC` 已存在 | 单测使用 `node --experimental-strip-types --test`，E2E 使用 Playwright（无 `vitest` / `@testing-library`） |

## 3. 分阶段步骤

每阶段结束都要：`pnpm typecheck`、单测、截图比对脚本全过，再合并。

**P0 基础设施（先做，不改外观）**
1. 新增 `.claude/launch.json`，让 Vite dev server 能在浏览器里单独跑。
2. 给 `src/lib/tauri.ts` 加 mock 层（`import.meta.env.VITE_MOCK_IPC`），提供固定的会话夹具：一段长对话、含工具调用、diff、审批卡、计划卡、子代理、上下文统计。
3. 截图比对脚本：固定视口 1347×932、DPR 1、关闭动画、固定时间文案；按区域裁剪后与参考图算色差和结构相似度（见 §5）。
4. 行为回归测试（vitest + testing-library）：覆盖 §5.3 清单。

**P1 token 层**
1. 新建一套 `--ui-*` token，取值按 §1.4：灰阶、表面 0/1/2/popover、透明度叠加的文字/描边/悬停/选中、语义色、字号与行高、`radius` 10 / `radius-composer` 14 / `radius-card` 8、`control-h` 40 / 28 / 24、阴影 sm/md/lg/popover、时长与缓动。
2. 旧 `--dsw-*` 改成指向新 token 的别名，组件不用一次性改名。
3. 删掉 DSH 调色板和暖色 Claude 调色板，只留一套深浅主题（`data-palette` 开关一并移除）。
4. 字体改成系统字体栈（`ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", …` / `ui-monospace, Consolas, …`），删掉 Anthropic 字体名，不打包任何字体文件。
5. xterm 主题从 token 读取，取消手动同步。

**P2 外壳布局**
1. 几何变量：`--titlebar-h: 36px`、`--sidebar-w: 288px`（可拖拽并记住）、`--sidebar-min: 216px`、`--details-w`（〔推断〕约 300px 含边距）。
2. 清掉写死的 `pr-[316px]`、`right-[316px]`、`marginLeft 8/112`、`top-[44px]`，全部改用变量。
3. 标题栏左段与侧边栏同色，右段与画布同色；快捷键 Ctrl+B、Alt+←/→。

**P3 侧边栏**：项目分组、会话行（选中底色、未读数字徽标、运行中指示）、底部用户行。

**P4 输入框**
1. 先把斜杠命令、@ 补全、附件、防重复提交抽成 `useComposerCommands` 等 hook，测试保持绿。
2. 再换视图：圆角卡片，左侧 `+`，占位文案「Type / for commands」，有附件时卡片向上长高并显示缩略图，右下角发送键。
3. 输入框底栏左侧的 `+` 后紧跟模型（Ctrl+Shift+I）与推理强度（Ctrl+Shift+E）选择器。中间显示会话用量，右侧保留发送、停止和追问操作。

**P5 右侧会话详情**：卡片栈，Context 卡片为分段用量条 + 图例表（名称 / token 数 / 百分比），沿用现有 `ContextStatsTab` 数据。

**P6 窗格系统**：diff / terminal / file / plan / tasks 作为独立窗格，Ctrl+Shift+D、Ctrl+\`、Ctrl+\\；终端保持常驻挂载。拖拽分屏放在最后，可以单独排期。

**P7 对话内组件**（等补截图后定稿）：消息、工具折叠行、思考块、审批卡、计划卡、任务清单、收尾框。

**P8 设置页与快捷键总表**（Ctrl+/）。

## 4. 注意事项

1. **法律**：不使用星芒 logo、「Claude」字样、Anthropic 专有字体及 Styrene / Tiempos / Copernicus；应用名、图标保持 PRAgent 自有。整体外观越像，商业外观（trade dress）混淆风险越高，正式发布前请律师看一眼。
2. **先抽逻辑再换视图**：Composer、工作区动作、聊天滚动三块先抽 hook，避免一边重写 JSX 一边改行为。
3. **审查修过的行为不能丢**：贴底、300 条窗口化、轮次跳转、memo 链、终端常驻挂载、防重复提交、快捷键作用范围（见 §5.3）。
4. **CSP**：改用系统字体后不涉及字体加载；新的内联样式仍要过 `index.html` 和 `capabilities` 的 CSP。`color-mix()`、`hsl(from …)` 这类相对颜色语法要确认 WebView2 版本支持，不支持就预先算成 rgba。
5. **i18n**：Claude 原文是英文，我们的中文文案更长，按钮和侧边栏行要验证截断与省略号。
6. **快捷键冲突**：Ctrl+B / Ctrl+O / Ctrl+\` 在终端和编辑器获得焦点时的作用范围要明确。
7. **性能**：中性灰主题不涉及额外开销，但窗格系统和卡片栈不能让长会话滚动掉帧。

## 5. 验收标准

### 5.1 视觉比对（同视口 1347×932、同内容夹具、深浅两套）

| 指标 | 阈值 |
|---|---|
| 背景/表面色（§1.2 每一项） | 每通道误差 ≤ 2，或 ΔE2000 ≤ 1.5 |
| 布局边界（标题栏高、侧边栏宽、输入框左右边、右面板卡片左右边） | ±2px |
| 字号、行高 | ±1px（字体不同，只比 x 高度对齐后的行盒） |
| 圆角、描边粗细 | ±1px |
| 分区结构相似度（SSIM，文字区域打码后） | 每区 ≥ 0.95 |
| 文字区域 | 不做像素比对（字体必然不同），只比位置与行数 |

说明：「95% 相似」在这里定义为上表分区 SSIM ≥ 0.95 且色值、几何全部达标；字体替换造成的差异不计入。

### 5.2 交互清单（原方案目标，部分已调整）

Ctrl+B 折叠侧边栏、Alt+←/→、Ctrl+N 新建、Esc 停止、Ctrl+Shift+I / E 打开模型和推理强度菜单且菜单内 1–9 可选、Ctrl+Shift+D diff 窗格、Ctrl+` 终端、`Mod+\` 切换最近工具视图（原方案 `Ctrl+W`、`Ctrl+Tab` 及「关闭焦点窗格」未进入 `DEFAULT_HOTKEYS`）、Ctrl+O 切换视图、Ctrl+/ 快捷键总表、输入框 `/` 与 `@` 弹层、附件缩略图、运行中消息排队。

### 5.3 回归清单（必须有自动化测试）

1. 流式输出时贴底；用户上滑后不被拉回；回到底部后恢复贴底。
2. 超过 300 条消息时窗口化生效，轮次跳转能定位到窗口外的消息。
3. 消息列表 memo 链不失效（流式输出期间历史消息不重渲染）。
4. 切换右侧窗格时终端不卸载，滚动缓冲保留。
5. 发送按钮/回车防重复提交。
6. 快捷键只在对应焦点范围内生效，不吞终端和编辑器按键。
7. 主题切换后 xterm 配色同步。

### 5.4 其他

- `pnpm typecheck`、单测、`cargo test` 全绿；CI 通过。
- 产物中不含 Anthropic 字体文件和星芒图形（脚本扫描 `dist/`）。
- 首屏渲染时间、长会话（1000 条）滚动帧率不低于重构前。

## 6. 待补材料

1. 截图（深浅各一套）：有工具调用和 diff 的会话、审批卡、计划卡、任务清单与收尾框、打开终端和 diff 窗格的多窗格布局、模型与推理强度菜单弹开、`/` 补全弹层、设置页。
2. 若能打开 DevTools，在 Console 运行下面代码导出 CSS 变量，可直接补齐 §1 所有〔待测〕：

```js
(() => {
  // 递归进入 @layer / @media / @supports，收集所有 --cds-* / --df-* 声明
  const out = {};
  const walk = (rules, ctx) => {
    for (const r of rules) {
      if (r.cssRules) walk(r.cssRules, ctx + (r.conditionText ? `@${r.conditionText} ` : r.name ? `@layer ${r.name} ` : ''));
      if (!r.style) continue;
      for (const p of r.style) {
        if (p.startsWith('--cds') || p.startsWith('--df')) out[`${ctx}${r.selectorText} ${p}`] = r.style.getPropertyValue(p).trim();
      }
    }
  };
  for (const s of document.styleSheets) { try { walk(s.cssRules, '') } catch {} }
  copy(JSON.stringify(out, null, 2));
  return Object.keys(out).length + ' 条已复制到剪贴板';
})()
```

深浅两种模式各跑一次（切换主题后再跑），分别粘贴保存为 `cds-light.json` / `cds-dark.json`。

导出的数值只作测量参考，按 §1 的方式取整后写进我们自己的 token，不整段照搬。
