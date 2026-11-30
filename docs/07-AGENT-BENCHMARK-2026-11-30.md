# PRAgent 对标调研：DeepSeek Harness、ZCode、Pi

调研日期：2026-11-30。方法：核对固定版本的上游文档、配置、关键实现和测试，与 PRAgent 的发布基线及当前工作区对照。本文是静态功能调研，不代表在本机安装、实跑或测量过三个竞品。

## 结论

PRAgent 已经有运行中引导、子代理、Plan / Goal、Agent Team、Timeline、树状会话、压缩、MCP 和桌面工作台。近期最值得补的不是更多 Agent 模式，而是**把每轮代码改动讲清楚、让用户能安全撤销、让并行任务不互相污染**。最小路线：先落地按轮变更收据，再复用它做文件撤销；独立推进本地 worktree，最后把两者接入审查与交付流程。

## 对标样本

| 项目 | 核对基线 | 最值得借鉴 | 范围说明 |
| --- | --- | --- | --- |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079) | [dsh-v0.2.3-alpha.3](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.3-alpha.3)，`841f76d` | 每轮交付、后台任务、结构化问答、会话落盘边界、权限与沙箱拆分 | 开发者预览；Forge/worktree 和 Webhook 示例不是默认功能，全文会话索引也默认关闭。LSP 需配置外部语言服务器。 |
| [ZCode](https://github.com/zai-org/ZCode/tree/a4b4445141eb7d3b3e99eada9292775383bfc44e) | [v4.0.0](https://github.com/zai-org/ZCode/releases/tag/v4.0.0)，核对 `a4b4445` | 对话与文件分别回退、受管 worktree、本地/SSH/WSL 工作区、可复现实验 | worktree 文档仍标注桌面 E2E 待人工评审；MCP Apps 交互面板限桌面本地项目；开源构建的 Computer Use 是占位实现。 |
| [Pi](https://github.com/earendil-works/pi/tree/7614cdf46b41886998d48807223817f2e55bd661) | [v1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0)，核对 `main` 的 `7614cdf` | 项目信任、MCP 工具按需暴露、会话可移植性、RPC、模型路由和压缩策略 | 核心不内置子代理、Plan 或 OS 沙箱；项目加载信任不等于运行隔离。虚拟模型通过扩展或 SDK 注册，不是默认自动路由。 |
| PRAgent | `v0.4.8` / `620c11e`，另判读当前未提交变更 | Rust/Tauri 桌面、现成的执行审批、会话树、Timeline 与 Agent Team | 下文“工作区已有”不等于“已发布”，也不等于已运行验收。 |

## 缺少的实用能力

| 优先级 | 功能 | 最小版本与边界 |
| --- | --- | --- |
| P0 | **按轮审查与变更收据**（Harness） | 每轮结束显示变更文件、来源、增删行和可点击 diff，明确区分“本轮记录”与“仓库当前所有改动”。先记内置 `write/edit`，标明来源与覆盖范围；Shell 和外部编辑只能在有证据时标为观察到的净变化，不能冒充 Agent 独占改动。把测试结果（命令、退出码、未运行状态）和关键产物链接附在收据上。 |
| P0 | **安全撤销文件**（ZCode） | 保留现有“只编辑并重放对话”入口，另加“预览撤销本轮文件”。初版只支持有前后记录的内置编辑；应用前重查内容和文件身份，冲突时不写入；保留原暂存状态，不做 `git reset --hard`，不承诺可撤销 Shell、MCP 或外部副作用。第一版不把对话分支和多文件事务绑在一起。 |
| P1 | **会话级 Git worktree**（ZCode / Harness） | 新建或 fork 时由用户选择从指定已提交版本建立独立工作目录，会话仍归原项目。文件树、终端、Agent 工具、Git 面板都用同一实际 cwd。默认不复制脏改动；不自动删除有改动或运行中的目录。初版仅本地，先隔离会话，后考虑按子任务隔离与汇总。 |
| P1 | **结构化提问与后台命令**（Harness） | 在现有计划审批之外，加一张“等用户选择/补充”的卡片，答复可取消并归入会话；非交互端无答复通道就明确失败，不默认批准。长测试/构建可从当前轮次分离，显示归属、输出、停止和结果；进程退出后不假装任务仍可接管。两项可独立交付。 |
| P1 | **项目可信设置与真实进程隔离**（Pi / Harness） | 当前已有审批和内置工具路径限制；补一层项目来源与信任门槛，再把“是否让人批准”和“子进程能访问哪里”分别建模。新增项目级可执行配置默认不加载；未启用或仅部分支持的 OS 沙箱要如实提示。允许执行并不代表沙箱生效。 |
| P2 | **LSP 语义导航与 GitHub 审查中心**（Harness） | LSP 先接一个用户已安装的语言服务器，提供跳转定义、查引用，缺少服务时回退到 grep；等本地审查收据与 worktree 稳定后，再做可选的 `gh` 只读 PR 状态/检查/差异，不默认推送。 |
| P2 | **远程工作区与定时任务**（ZCode / Harness） | WSL 优先验证一个 CLI 侧执行路径，再考虑 SSH；不能只远程执行 Bash 而让文件工具、Git、终端指向另一台机器。Timeline 的周期汇报只总结运行，不等于定时发起新会话；若做通用调度，先明确 Host 必须在线、漏跑策略、去重和权限。 |

## 已有能力怎么迭代

| 当前入口与真实边界 | 优化建议 |
| --- | --- |
| **Git 工作台**：工作区已区分 staged/unstaged、按文件暂存、校验已审快照再提交；不运行 Git hooks、不签名、不推送（[`workspace/git.rs`](../src-tauri/src/workspace/git.rs)）。 | 先补按文件取消暂存、过期原因、逐块差异定位与引用给 Agent；再评估逐块暂存。维持“用户审了什么就只提交什么”的约束，明确实质上为什么与终端 `git commit` 不同。 |
| **搜索与重放**：工作区已支持正文搜索、命中跳转，从历史用户消息前 fork 出独立会话并预填草稿，不回滚文件。当前搜索只扫持久化活动分支中的用户/助手正文，最多读取 100 个会话、单会话低于 8 MiB、总预算 32 MiB、最多 30 条命中（[`session/search.rs`](../src-tauri/src/session/search.rs)、[`MessageBubble.tsx`](../src/components/chat/MessageBubble.tsx)）。 | 先做项目/时间/归档筛选和覆盖范围提示；遇到大库漏命中或延迟瓶颈再加可重建的本地增量索引。单独验收中文短查询、旧会话、命中旧分支及长会话定位。界面明确区分“切到旧分支”“从旧消息开新会话”“撤销文件”。 |
| **会话恢复与队列**：插队和追问先持久化再确认，未消费项在停止、失败或重启后需手动处理；使用消费消息的条目 ID 去重。主执行循环在模型请求和工具批次前同步会话日志，缺失工具回执标记为结果未知，不自动重放（[`session/input_queue.rs`](../src-tauri/src/session/input_queue.rs)、[`agent/runner.rs`](../src-tauri/src/agent/runner.rs)）。 | 后续完善诊断和后台任务回执。耐久边界不是外部操作的精确一次保证，重试前仍须核对真实状态。 |
| **诊断**：已有 `/doctor`、服务商测试；当前工作区加了模型探测和最近一次元数据轨迹（首段输出、重试、模型/工具耗时、结束）。轨迹是 UI 侧、上限 80 条（[`ContextStatsTab.tsx`](../src/components/workbench/ContextStatsTab.tsx)、[`runTrace.ts`](../src/lib/runTrace.ts)）。 | 统一后端运行 ID/阶段、稳定错误分类和可分享报告；`pragent-cli doctor --json` 与桌面共享检查逻辑。先导出版本、协议、失败阶段、耗时；提示词、文件内容、凭据默认排除，本地可预览，绝不自动上传。 |
| **MCP**：已有 stdio / Streamable HTTP、状态、刷新与重连、按需工具、HTTP OAuth 和只读资源。全局 OAuth 支持公共客户端及预注册 `client_secret_basic`／`client_secret_post`，机密客户端必须固定发行方和令牌端点，密钥单独存储（[`mcp/oauth.rs`](../src-tauri/src/mcp/oauth.rs)）。可信项目 MCP 只接受无凭证的 HTTP 传输配置，按工作区和配置版本单独批准，逐次审批调用，不覆盖全局连接。已实现仅全局桌面的 MCP App 静态预览，按服务器启用、手动读取，普通资源仍排除 Apps。 | 互动版要先完成下文的隔离验收，不以静态预览宣称兼容。固定回调、客户端元数据文档及其他 OAuth 客户端认证方式暂未实现；项目仍不接受可执行命令或凭证。 |
| **多模型与上下文**：已有四种协议、自定义模型及价格、缓存用量、自动/手动压缩、溢出恢复和 Provider 重试；工作区在扩展推理级配置（[`config/models.rs`](../src-tauri/src/config/models.rs)、[`session/compaction.rs`](../src-tauri/src/session/compaction.rs)）。 | 首次使用先提供可编辑的常见服务商和本地端点模板，密钥仍由用户填写；连接成功后区分“可访问”“实际模型可用”。再加无需第三方 JS 的工作区预设（快速、深度、审查）、按模型的压缩保留量和显式备用模型。备用只在本次请求未输出、未产生副作用时考虑；展示实际模型，不默默切换。 |
| **Timeline / Team**：已有子代理任务板、计划、时间线、讨论与周期报告（[`session/team.rs`](../src-tauri/src/session/team.rs)、[`agent/timeline_reports.rs`](../src-tauri/src/agent/timeline_reports.rs)）。 | 不再新建第二个任务中心。将任务收据接到 Timeline/Team：可跳到 Diff、终端结果、测试或 PR 检查；用阻塞/待审批/失败作为提醒信号，而不是仅用模型自述判定完成。 |
| **Pi 兼容与 CLI**：已有文本/JSON/RPC、树、HTML 导出；当前工作区支持从外部文件复制活动分支，原文件不应直接续写（[`README.md`](../README.md)、[`cli/mod.rs`](../src-tauri/src/cli/mod.rs)）。 | 增加导入前预检、来源版本和无法恢复的扩展数据说明；用固定 Pi 样本测试普通消息、工具结果、分叉和压缩。优先文档化/版本化已有 JSON/RPC 事件，提供一个 CI 示例；有实际客户端需求再加 ACP 或 SDK，不把“读取 JSONL”承诺成完全兼容。 |

## 推荐排期与验收

1. **先稳定工作区已有改动。** 验收搜索命中定位、编辑重放不误发送、暂存内容变化时阻止提交、诊断导出不泄露内容。用包含中文路径、CRLF、已暂存和未暂存混合变更的临时仓库验证，不碰用户现有分支。
2. **下一轮：变更收据 → 文件撤销。** 最小场景：Agent 同轮两次修改 `a.ts`、新增 `b.ts`；先看每轮差异，再预览撤销。用户若在两者之间改了 `a.ts`，拒绝整批且保留 `b.ts`；另一轮无冲突时撤销只触及选中轮次可验证的内置工具改动，不动既有暂存和其他文件。
3. **再下一轮：本地 worktree → 可交付任务。** 两个会话从同一提交开始修改同一个文件，彼此、本地原目录和 Git 暂存区互不影响；重启可重新定位工作目录，取消或失败不误删脏目录。随后将收据、测试退出码、产物链接挂到任务卡；先统计冲突拒绝、失败和跳转成功场景，再扩到 PR 与远程。
4. **并行小项：交互与稳定性。** 问答卡、CLI 诊断和 MCP 按需暴露可各自交付。用模拟流和测试 MCP 分别采集首段输出、待批准时长、工具 schema 体积、重试与异常退出恢复，先建立基线再设性能目标。

暂缓：完整 Cordis 风格热插拔、通用 JS/TS 插件市场、Web/手机远控、生成式 UI、自动长期记忆、自动 PR 写操作。它们是单独的产品承诺，不应阻塞本地编码闭环。若确实需要扩展，先让用户组合已有 Skills、Prompt Templates、模型预设和明确授权的 MCP；安装、执行和工作区信任分开，参考竞品行为而非整体迁入代码。

### MCP Apps 评估与准入条件

[MCP Apps 规范](https://github.com/modelcontextprotocol/ext-apps/blob/v2.1.0/specification/2026-01-26/apps.mdx) 规定以 `_meta.ui.resourceUri` 发现 `ui://` 资源，并要求完整宿主提供扩展能力协商、沙箱和 `ui/initialize` 等消息生命周期。ZCode 的桌面交互还包括会话联动、侧栏和页面调用工具。PRAgent 的主 WebView 有 Tauri IPC 能力，不适合直接运行第三方界面。当前只把白名单结构转换为本地 React 元素，不能预览依赖脚本生成的界面，也不向服务器宣告交互扩展。

要实现互动版，先在 Windows WebView2、macOS WKWebView 和 Linux WebKitGTK 实证：独立沙箱页面不能访问主窗口、Tauri IPC、文件系统、凭据或宿主存储；默认拒绝网络和导航；消息必须绑定确切页面实例、服务器和工具，卸载后作废。App 发起的工具调用不得绕过现有权限或审批；App 私有元数据不得发送给模型或写入会话。未通过前保留静态预览与普通工具记录，不放宽主窗口 CSP。

## 采纳后的交付顺序

| 阶段 | 本次状态 | 后续验收 |
| --- | --- | --- |
| P0：按轮审查与安全撤销 | 已实现内置编辑差异、Shell 执行状态、文件撤销预检和显式确认；同时实现单文件取消暂存、CLI 脱敏诊断。 | 收据的显式产物关联、测试类型识别与净差异，以及 Timeline / Team 消费收据，仍待补充。 |
| P1：隔离、交互、恢复 | 已实现会话 worktree、结构化问答、Shell 后台作业、队列恢复、项目信任、MCP 工具按需暴露、HTTP OAuth、只读资源、项目端点审批与桌面静态 App 预览。项目资源默认关闭，独立 worktree 单独授权。 | 真实 OS 级进程隔离与互动 App 沙箱仍未实现，不以加载授权或静态预览代替。 |
| P2：工作流与规模化 | 已采纳，未交付。 | 继续迭代搜索与模型配置、LSP、只读 PR 审查、WSL / SSH 和通用调度。按报告中的条件决定是否投入通用插件、远控与长期记忆。 |

## 关键上游证据

- DeepSeek Harness：[按轮交付与工作区变更](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/deliverables.md)、[会话耐久检查点](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/session/session-checkpoint-policy/README.md)、[Forge/worktree 默认关闭](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/experimental/forge-bundle/README.md)、[结构化问答](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/interaction/tool-ask-user/README.md)、[后台任务](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/jobs.md)、[沙箱边界](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/subsystems/sandbox.md)、[可选全文索引](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/web-app/cordis.patch.yml#L22-L30)、[定时任务](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/user/guide/schedule.md)、[LSP 导航](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/lsp/README.md)。
- ZCode：[文件撤销安全预检](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/file-summary-safe-rewind.md)、[撤销实现](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/packages/core/src/runtime/methods/file-rewind.ts)、[受管 worktree](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/git/worktree.md)、[WSL 设计与实现状态](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/docs/wsl-remote-workspace-design.md)、[MCP UI Plugin 范围](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/UI_PLUGIN.md)、[CLI 批量任务与轨迹](https://github.com/zai-org/ZCode/blob/a4b4445141eb7d3b3e99eada9292775383bfc44e/apps/zcode-cli/docs/usage/13-automation.md)。
- Pi：[项目加载信任](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/security.md)、[MCP OAuth/暴露策略](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/mcp.md)、[虚拟模型](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/virtual-models.md)、[会话与脱敏报告](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/sessions.md)、[按模型压缩](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/compaction.md)、[RPC](https://github.com/earendil-works/pi/blob/7614cdf46b41886998d48807223817f2e55bd661/packages/coding-agent/docs/rpc.md)。
