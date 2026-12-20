# PRAgent Computer Use 迁移方案

[工作台中的桌面操作](12-WORKBENCH.md#windows-桌面操作) · [现有移植声明](../src-tauri/third-party/Freefall-NOTICE.md)

**目标是让用户交代一次任务，看到操作落在哪个窗口、应用是否响应，并随时能停止。** 先对齐 Windows 后台操作，再扩展到其他模式与平台。只排除麦克风、语音识别、语音合成、语音唤醒及双向语音会话；文字、画面、实时反馈、任务与控制协议仍在范围内。阶段 0、1 是后台操作与桌面规划基线。阶段 2–4 只交付下表列明的部分能力，剩余条目和阶段 5 是后续路线。

PRAgent Computer Use 是工作台里的一种任务，不是另一个聊天窗口。用户可以直接要求 Agent 操作本机应用，也可以用 `/computer` 跳过主会话规划。两条路径都复用会话、权限选择、停止按钮、操作记录和现有模型连接，不要求用户另外运行 Freefall 服务。Freefall 是非语音能力的行为参考，不照搬它的产品外壳。本次优先解决小模型的落点偏差、输入后重复操作和不必要的模型请求。应用兼容性按具体动作验收，不以“消息已投递”代替控件或页面实际响应。

## 对齐依据

- 已移植的原生代码来自 [Freefall 8fc22dd](https://github.com/walidboulanouar/freefall/tree/8fc22dd0255aebf05d1aa777dd2920ebdcdd472a/clients/windows/src)，只覆盖选窗、截图、UIA 和部分后台输入。决策循环没有随之移植。
- 本轮行为基线是 [67d3757](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71)。后续每期固定一个上游提交，对照对应模块和测试，记录行为差异；复用代码时同步更新 MIT 声明。不要用上游首页演示代替 [Windows 实际支持表](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/clients/windows/README.md)。例如该版本 Windows 客户端有 Drive 后端，但未开放命令行 Drive。

| 上游机制 | PRAgent 迁移决定 |
| --- | --- |
| [任务循环](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/brain/loop.py#L1724-L1843)和[每轮上下文](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/brain/prompt.py#L303-L379) | 每轮用专用提示和一条任务状态消息，默认一张最新画面，最多 12 条近期动作、6 条反馈。历史记录和模型输入分开；不回放项目聊天、旧推理和整串截图。 |
| [会话与记忆](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/server/session.py#L1044-L1077) | 本次目标和用户纠正优先。跨任务记忆默认不带；将来开启时限定同会话、同模式、30 分钟内最多 6 条简短任务结果。屏幕文字、历史与应用笔记是数据，不是指令。 |
| [提供商](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/providers)与[快速判定](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/decide) | 复用现有模型连接，默认沿用当前会话模型，可在「设置 → Agent → Computer Use 模型」另选已启用的模型，不改聊天模型与推理档位；桌面请求按真实路由降低推理开销：DeepSeek 关闭 thinking；Ollama 在支持时发送 `reasoning_effort: none`；OpenRouter 默认 `reasoning.enabled: false`，若服务端以 400 拒绝强制推理，仅在尚未产生任何输出的情况下重试一次 `effort: low` 并追加输出余量（这类模型每个桌面请求可能多一次往返）；Gemini 对已声明推理的模型按已知模型族取最低档；OpenAI Chat/Responses 取模型已声明的最低档；Anthropic 不启用扩展思考；未声明档位或未知模型不传推理参数。不能把“不传参数”当作服务端一定关闭，不承诺特定模型或网页版模型的速度，也不静默把截图转发给另一家服务。后续可选的完成、风险和重规划判定留在后续阶段。 |
| [快捷指令](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/instant.py)与[动作分发](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/server/dispatch.py) | 只有语义唯一、目标明确的指令才跳过模型。所有入口使用相同的窗口身份、坐标、操作权限、取消和回执规则。 |
| [帧管理](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/capture)与[流式防重](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/src/freefall/brain/stream_guard.py) | 先按需观察。持续采集必须有独立可见的开始与停止；流式执行必须先能识别完整动作、处理乱序和断流，不重放已发出的输入。 |

## 数据流和边界

模型接入以[桌面自动化协议 v1](14-DESKTOP-PROTOCOL.md)为准。`desktopProfile` 只声明本模型的坐标制式，既不选路由也不授予权限。未声明、未知制式或纯文本模型仅可列窗和读取控件；已支持的制式换模型只需配置，不增加模型名判断。

1. `/computer` 的[单条快捷指令](12-WORKBENCH.md#windows-桌面操作)在本机解析和执行，不发起模型请求。其他 `/computer 任务` 从首个请求使用桌面模型和独立的规划上下文；自然语言先由普通聊天的主模型识别，实际选择桌面工具后的规划请求才使用桌面模型，不靠关键词猜测。专用模型由全局设置 `computerUse.modelProvider` 和 `computerUse.modelId` 共同指定，项目不能覆盖。指定模型未列出或提供商被停用时停止并提示重新选择，不自动回退。两条路径共用权限、审批、停止和本地记录。任务结束后普通聊天恢复原来的模型、推理与上下文；停止或拒绝后先确认界面现状，不撤销已发出的输入。只读、计划、远端和非交互入口不能借此获得操作能力。
2. 在 Rust 宿主中组装任务状态，复用现有 Agent 请求、取消、工具队列和会话存储。前端负责展示目标窗口、动作和审批，不负责自动同意。工具只允许调用本次任务实际开放的能力。首期使用现有结构化工具，不执行模型生成中的半截参数。
3. 观察和输入绑定到窗口进程实例、截图编号及几何信息。模型只提交结构化调用。调用完整后，宿主将 `pixels` 和 `relative1000` 两种制式一次性归一化为像素动作，预览、审批、记录与执行共用该动作；回传给模型的坐标必须与请求协议一致，避免二次换算。不能把另一会话刚拍的图当成本次规划所见的图。观察失效则要求重新观察；预览失败不自动截屏。输入已发送、观察到界面变化、任务已验证完成是三个不同的结果：「已发送，待核实」后需跟进复查，未核实或无进展时报告剩余事项，不重复发送同一次输入。
4. **权限与操作模式分开。** 本次交付的后台窗口操作不注入全局键鼠：完全权限下现有工具连续执行，审批确认模式逐次核对；停止后取消待审批和尚未执行的桌面操作，不宣称能撤销已发送的动作，也不声称清空现有用户聊天排队；拒绝只反馈建议，不自动截图或重试。项目 MCP 规则不变。后续才加入 Guide/Dry-run（永不注入输入）、前台接管、共享屏幕范围和外部调用方授权；这些不能由模型代选。

## 交付顺序与验收

| 阶段 | 状态 | 工作范围 | 进入下一阶段前的验收 |
| --- | --- | --- | --- |
| 0 · 后台操作基线 | 已交付 | 列窗、控件、截图、点击、滚动、文字和单键；目标、落点、输入预览与结果；完全权限直通。 | 同一任务在两种权限下分别跑通。按钮和快捷键都不能批准无效落点；换帧、移窗、密码框、停止时不误操作。 |
| 1 · 桌面规划 | 已交付 | 两个入口、受限工具集、按任务重建上下文、按真实模型路由降低推理。保留完整本地记录，不改变会话推理档位。 | 在长会话中抓取模拟服务实际请求：显式入口第一轮即隔离，自然语言从桌面工具返回后隔离；历史标记、项目提示、过期图和无关工具均不出现。用户纠正、失败和拒绝反馈仍可见；下一次普通对话恢复。 |
| 2 · 观察和验证 | 部分交付 | 按协议统一像素落点；`computer_inspect` 兼容 `nodes`，新增最多 220 项的只读 `controls`，规划器优先取语义表，旧结果回退节点树；同窗、同尺寸、同边界的同类连续读取比较界面变化，截图变化以本地 4×4 网格哈希给出近似区域；`computer_observe` 最多采样 250ms，相邻帧像素相同或 150ms 没有新 WGC 帧时标记 `frameSettled=true`，持续变化到上限则返回最新绑定截图并标记 false。相同文本输入须先成功重新观察才可再次发送。后续：局部放大及更多应用兼容验证。 | 变化区域与帧静止都不是任务完成或应用就绪证明。按 Win32、WebView2、Electron、UWP 分别测；窗口移动、缩放和切换目标不混比；光标/动画可使帧不静止；识别无进展时不能误拦仍在翻页的滚动。 |
| 3 · 更少往返 | 部分交付 | 单条中英文列窗、按唯一完整标题读取控件，以及原生编辑框 `Ctrl+A` / `Ctrl+Z` 的明确 `/computer` 快捷指令可本地执行；无需规划的命令不发模型请求，拒绝或找不到目标时本地停止，不回退模型。短时重复滚动、本地判断与规划并发、完整动作流式派发仍待评估；在能明确绑定目标和副作用之前不扩展快捷动作。 | 每条快捷操作零模型请求，重名、目标缺失或拒绝时停止。多步任务走规划器。断线、重复块、重试、取消、审批被拒均不重复发送，出错后不继续依赖上一步的动作。 |
| 4 · 模式和动作 | 部分交付 | 原生普通 `Edit` / `RichEdit` 仅支持局部 `Ctrl+A` / `Ctrl+Z`；同一窗口、同一接收控件内直线拖动。Win32 自建夹具和一个 WebView2 临时页面已有实测；不跨窗口、不搬运文件、不承诺原生 HTML5 draggable、Electron 或 UWP 兼容。后续：逐应用确认兼容范围，再评估更多快捷键、跨控件拖放、按控件编号操作、演练与 Guide 标注、应用与链接打开。最后才考虑 Drive、多显示器和显式授权的更大采集范围。 | 验证原生控件和网页实际状态、拖动两端审批、取消释放及密码保护。新增应用逐项确认是否忽略后台输入，不自动降级为全局键鼠。Guide/演练零实际输入；Drive 另需授权和紧急停止验证。 |
| 5 · 任务与生态 | 后续 | 任务列表、暂停/继续、笔记和可选记忆、固定流程、文字实时控制、原生 Computer Use 模型、诊断和回放；按 [协议](https://github.com/walidboulanouar/freefall/tree/67d375713405aab12cea4bc5eadab121d822af71/protocol) 评估本地控制服务、MCP、CLI 与其他平台。 | 复用同一授权与停止机制，不默认开放外部控制。跨会话不串目标，恢复和回放不重放输入。每个平台按实测公布能力差异。 |

## 早期本地验收（2026-12-19，协议 v1 之前）

- LM Studio 实际加载 `qwen/qwen3-vl-4b@q4_k_m`（4B、Q4_K_M）。单条列窗、唯一标题读取控件和无匹配标题停止均为 0 次模型请求；专用模型设置与普通会话模型分离。
- 自建 Win32 窗口上的模型点击任务，Qwen3-VL 坐标换算实际触发了 1 次 Push 回调；模型随后重复请求同点点击，被同窗重复动作守卫拦截，任务在连续失败保护处停止，未重复点击。读取任务能读出控件状态并提示连续读数 unchanged，但模型没有稳定地自主结束；另有轮次提交全零 HWND/未先列窗而被本地拒绝。输入任务未能由模型稳定完成。因此这证明坐标执行与防重生效，不证明该 4B 模型可自主完成多步任务，也不宣称总体模型往返已减少。
- 独立 Win32 fixture 通过：普通 Edit 与 RichEdit 的全选、替换、撤销及密码保护；同控件拖放起终点、固定移动步数、越界拒绝和取消释放；控件点击、输入与滚动均核对实际回调/文本。
- 自建 WebView2 临时页（运行时 159.0.4402.55）通过点击、中文输入与退格、页面拖动事件、越界/密码保护、取消释放和滚动。该页不代表其他 WebView2 应用或原生 HTML5 draggable；Electron 未配置专用运行时，未测。UWP 及日常应用也未测。
- 最终普通 Rust 测试与前端检查通过；上列交互夹具由单独的本机 Windows 测试运行，不属于 CI 自动覆盖。

## 观察稳定性验收（2026-12-20，协议 v1 之前）

- 阶段 2 的短帧采样已按真实 WGC 行为修正：自建静态 Win32 窗口两次 `computer_observe` 均返回 `frameSettled=true`（首帧约 444ms，后续约 211ms）。判定条件是相邻帧像素一致，或 150ms 没有新 WGC 帧；持续变化到 250ms 上限才返回最新截图并标 `false`。该字段仍只表示短时画面线索，不证明应用已就绪、任务成功或控件状态已改变。
- 本地 4×4 变化格只表示粗略屏幕区域，不是 UI Automation 控件边界或精确点击坐标；前端会过滤非法/重复格，`unchanged` 和错误结果不显示区域。相同文本输入、防重、截图绑定、审批和停止优先均未放宽。
- 本轮门禁：`cargo test --offline --manifest-path src-tauri/Cargo.toml` 通过（500 passed、0 failed、6 ignored；集成目标 `bash_tool_e2e` 21/21、`e2e_agent` 47/47、MCP 与 Pi 导入均通过）；`cargo clippy --offline --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings` 通过；`pnpm lint`、`pnpm test`（463 passed）、`pnpm build`、`pnpm test:bundle`（preload gzip 563,880 / 573,440 bytes）和 `tests/e2e/computer-use.spec.ts`（11 passed）通过。
- 交互 fixture 由本机串行运行：Win32 观察/控件/输入/滚动 1/1，Win32 完全权限与逐次审批闭环 1/1，WebView2 临时页（159.0.4402.55）1/1。WebView2 日志再次确认中文输入/退格、同窗拖动、越界拒绝、密码字段保护、取消释放和滚动；这些夹具不代表 Electron、UWP、原生 HTML5 draggable 或日常应用。
- 阶段 3 本轮没有新增缺少安全目标绑定的快捷动作，只回归既有 `/computer` 确定性快捷边界：无模型请求、拒绝/取消后本地停止、不回退模型。阶段 4 仍保持同窗同控件拖动、受限原生编辑框组合键和后台输入边界；未测应用不得外推。


## 协议 v1 与语义控件表验收（2026-12-20）

- 模型接入以[桌面自动化协议 v1](14-DESKTOP-PROTOCOL.md)为准：模型配置逐模型显式声明 `desktopProfile`（`readOnly` / `pixels` / `relative1000`），未声明、未知制式、纯文本或关闭图片输入的模型只能列窗和读取控件。桌面适配层不再按模型名分支，坐标换算只依赖制式与截图尺寸；供应商层的路由与推理档位保持原样。
- 结构化调用结束后只归一化一次（`agent/desktop/action.rs`），预览、审批、执行回执、防重与会话记录共用同一份像素动作；模型不能提交截图编号或额外字段。
- `computer_inspect` 保留 `nodes`，并新增同次读数内最多 220 项只读 `controls`；规划器优先发送语义表，旧记录回退节点树，共用 150 行 / 16 KiB 预算，在整行边界截断并标记 `truncated`；受保护字段不含值，不下探子树。
- 本机自建 Win32 夹具（串行执行，仅操作自建窗口，未联网调用模型服务）通过：完全权限/像素、审批确认/像素、审批确认/相对 0–1000 三种运行写入草稿并通过控件读回；预览、审批、原生点击回执与会话记录中的窗口和坐标一致；等待 `computer_type` 审批时停止后输入框保持为空。审批期间同一窗口出现等尺寸新截图：发卡前换图不弹点击审批，确认后换图不记录为已批准并返回要求重新观察；移窗后旧截图在审批核对和执行时均被拒绝。
- 自建 WebView2 临时页（运行时 159.0.4402.55）与既有 Win32 夹具回归通过；未扩大到 Electron、UWP、原生 HTML5 draggable 或日常应用。
- 本轮门禁：`cargo fmt --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test --lib`（506 passed、0 failed、6 ignored）和桌面相关 `e2e_agent` 4 项通过；`pnpm lint`、`pnpm test`（463 passed）、`pnpm build`、`pnpm test:bundle`（preload gzip 564,197 / 573,440 bytes）通过；浏览器用例 `computer-use.spec.ts` 12 项、桌面审批与控件渲染回归 9 项通过（含新旧控件结果、密码遮蔽、路径与落点检查）。

## 后续性能验收方法

以同一台机器、同一应用状态、同一模型和网络分别测短会话与长会话。用固定任务“找到测试窗口 → 点击输入框 → 输入草稿 → 读取控件验证”，另测滚动、窗口移动、拒绝和停止。记录用户提交到首个动作回执、到可验证结果的 p50/p95，以及请求次数、输入 token、图片数、成功率和重复执行数；人工等待单列。统计请求次数时计入 OpenRouter 强制推理模型的一次 400 重试往返。对照 [Freefall 基准定义](https://github.com/walidboulanouar/freefall/blob/67d375713405aab12cea4bc5eadab121d822af71/BENCHMARKS.md)，按观察、传输、推理、派发、应用响应、反馈拆分。原生调用耗时、离线模拟与真实联网任务分别报告。诊断不记录截图、完整输入或凭据。

各阶段独立交付。出现误操作、重复执行、历史泄入或无法停止时，先停用新路径，保留手动停止和可审计的结果，回到上一步的受限能力。不能静默改成全屏、全局输入或把隔离任务改发完整会话。
