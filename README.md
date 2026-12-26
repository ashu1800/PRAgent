<div align="center">

<img src="src-tauri/icons/128x128.png" width="72" height="72" alt="">

# PRAgent

**自选模型的桌面编程工作台**

让 Agent 改代码、跑测试。你可以先审方案，再逐轮核对文件差异和命令结果。

**语言：** 简体中文 | [English](README.en.md)

[**下载桌面版**](https://github.com/ashu1800/PRAgent/releases/latest) · [快速开始](#快速开始) · [使用指南](docs/12-WORKBENCH.md) · [CLI](#命令行) · [源码构建](#源码构建) · [个人免费，商用需授权](#许可与致谢)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workbench-dark.webp">
  <img src="docs/assets/workbench-light.webp" width="100%" alt="PRAgent 工作台示例：左侧按项目列出会话，中央展示 formatDuration 的修复说明、涉及文件和本轮命令，顶部可切换文件、变更与终端。">
</picture>

## 快速开始

### 1. 安装桌面版

从 [GitHub Releases](https://github.com/ashu1800/PRAgent/releases/latest) 的 **Assets** 下载与你的系统匹配的安装包。使用桌面版无需安装 Node.js 或 Rust。

| 系统 | 选择的文件 |
| --- | --- |
| Windows x64 | `-setup.exe` 安装程序或 `.msi` |
| Linux x86_64 | `.AppImage`、`.deb` 或 `.rpm` |
| macOS | 暂停发布新版本。[历史版本](https://github.com/ashu1800/PRAgent/releases)中，Apple 芯片选 `aarch64.dmg`，Intel 选 `x64.dmg`。 |

安装包可对照同一版本的 `SHA256SUMS.txt` 校验。没有适用的安装包？可以[从源码运行](#源码构建)。

**自动更新按平台开放。** 各平台的更新包通过签名和完整性校验后，客户端即可在下一次检查时收到更新。此时 GitHub 上的对应版本可能仍标为预发布。Windows 和 Linux 均就绪后，该版本才会成为 Latest。旧客户端首次升级仍需等待完整版本。

### 2. 连接模型

PRAgent 不内置模型服务。准备好服务商的 API 地址、协议和所需的密钥，也可以连接兼容的本地推理服务。

1. 打开左下角 **软件设置 → 模型管理 → 添加自定义提供商**。
2. 填写 **API 地址**，选择 **API 协议**，按需填写 **API 密钥**。建议选择支持工具调用的模型。
3. 点击 **获取可用模型**，勾选模型后点击 **导入所选**。如果服务商不提供模型列表，点击 **添加模型**，手动填写模型 ID。
4. 点击 **保存配置**，回到对话，在输入框左下角 **＋** 旁选择模型。

<details>
<summary>API 地址填到哪一级？</summary>

填写基础地址，不要重复填入 PRAgent 自动追加的路径。下表以常见服务端点为例；使用代理网关时请保留网关要求的路径前缀。

| 界面中的协议 | API 地址示例 | 自动追加的请求路径 |
| --- | --- | --- |
| OpenAI Chat Completions | `https://api.openai.com/v1` | `/chat/completions` |
| OpenAI Responses | `https://api.openai.com/v1` | `/responses` |
| Anthropic Messages | `https://api.anthropic.com` | `/v1/messages` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `/models/{模型 ID}:streamGenerateContent` |

例如，本地服务的完整接口是 `http://127.0.0.1:11434/v1/chat/completions`，选择 **OpenAI Chat Completions**，地址填 `http://127.0.0.1:11434/v1`。

</details>

### 3. 完成第一个任务

在侧栏点击 **工作区** 旁的 **＋**，选择 **本地工作区**，打开一个已有测试的项目。点击输入框左下角 **＋** 旁的模型名称，选择模型和推理强度。试着发送以下任务。

```text
/plan 找一个已有单元测试的函数，指出一个尚未覆盖的边界条件。
只计划新增一条测试，不改实现。列出目标文件、预期结果和运行这条测试的命令。
```

先检查方案，满意后点击 **批准并执行**。退出计划模式后，Agent 可以直接修改文件和执行命令。结束后展开 **本轮变更与命令**，检查新增的用例和测试退出码；要对照整个仓库，点击 **仓库变更**。

> [!IMPORTANT]
> 会话默认保存在本机，但提示词、引用的文件和工具结果可能发送给所选模型服务。请先检查要分享的内容。

## 在工作台中协作

| 你想做什么 | 从这里开始 |
| --- | --- |
| 指定代码范围 | 输入 `@` 搜索文件，或直接从文件管理器粘贴文件和目录。也可以在「变更」里把选中的差异块引用到草稿。 |
| 调整进行中的任务 | 插队引导当前运行，或把追问排到下一轮。用 `/goal` 设定长期目标；需要并行处理时，可让子代理分工。 |
| 比较两种方案 | `/fork` 分叉对话，仍共用文件。要同时改两份代码，用 `/tree` → [派生到独立工作区](docs/12-WORKBENCH.md#独立工作区) 创建 Git worktree。 |
| 核对交付结果 | [任务收据](docs/12-WORKBENCH.md#任务收据)汇总关联的编辑和命令。提交前再检查 Git 差异，或用「PR 检查」查看远端 CI。 |
| 查找长日志里的细节 | [智能上下文管理](docs/12-WORKBENCH.md#智能上下文管理)在本机保存大型工具结果。模型先看预览，再按关键词或行号回查。工具卡片保留原输出。 |
| 从中断处继续 | [找回未发出的追问与后台作业日志](docs/12-WORKBENCH.md#中断与恢复)。异常退出后的作业不会自动重跑，请结合日志核对实际状态。 |

### 权限与扩展

普通本地会话固定使用**完全权限**，Agent 可直接读写文件和执行命令。请只打开可信项目。要先审阅方案，使用 `/plan` 进入计划模式。独立工作区不提供操作系统级隔离。

- **项目规则**：用 `AGENTS.md`、Skills 和提示模板约定项目做法。`AGENTS.md` 由内置插件「自定义指令」（默认停用）管理，在「设置 → 插件管理」启用后生效；全局数据默认位于 `~/.pragent/`，详见[配置与数据目录](docs/12-WORKBENCH.md#配置与数据目录)。
- **外部工具**：通过 [MCP](docs/05-MCP-SERVERS.md) 接入本地进程或 HTTP 服务，按需加载工具；用[插件 SDK](docs/11-PLUGIN-SDK.md) 扩展命令和面板。只启用可信的插件和服务。
- **桌面与远端**：[PRAgent Computer Use](docs/12-WORKBENCH.md#windows-与-macos-桌面操作) 支持在 Windows 与 macOS 上用 `/computer 任务`、`@computer` 或自然语言操作桌面应用，可通过 `cua_repl` 或原子工具执行。可在「设置 → 智能体」指定全局专用桌面模型，不改变聊天模型。按[桌面自动化协议 v1](docs/14-DESKTOP-PROTOCOL.md)为视觉模型选择截图像素或 0–1000 相对坐标（视觉模型未声明或未知值时默认 `relative1000`；非视觉模型或显式 `readOnly` 仅允许只读检查）；单条列窗、按完整标题读控件及受限快捷指令可本地执行。[项目 MCP 请求](docs/05-MCP-SERVERS.md#项目配置)仍须逐次批准。[WSL 与 SSH 工作区](docs/12-WORKBENCH.md#远端工作区)中的 Agent 仅能读取远端项目。

## 命令行

从[对应版本的 Release](https://github.com/ashu1800/PRAgent/releases) 下载目标机器的 CLI 和 `SHA256SUMS.txt`，无需编译。`.sig` 是签名，不是可执行文件。旧版本可能没有独立 CLI。

| 运行环境 | 下载文件 |
| --- | --- |
| Windows x64 | `pragent-cli-windows-x86_64.exe` |
| Linux x64、WSL x64 | `pragent-cli-linux-x86_64` |
| macOS Apple 芯片 / Intel（仅历史版本） | `pragent-cli-darwin-aarch64` / `pragent-cli-darwin-x86_64` |

在下载目录校验后安装。Linux / WSL 示例（macOS 改为对应文件名，使用 `shasum -a 256` 代替 `sha256sum`）：

```bash
file=pragent-cli-linux-x86_64
grep "  ${file}$" SHA256SUMS.txt | sha256sum -c - &&
  mkdir -p "$HOME/.local/bin" && install -m 755 "$file" "$HOME/.local/bin/pragent-cli"
```

Windows 用 PowerShell 的 `Get-FileHash .\pragent-cli-windows-x86_64.exe -Algorithm SHA256` 对照校验，重命名为 `pragent-cli.exe`。将安装目录加入 `PATH`。Linux 版需要兼容的 glibc 和系统运行库；若启动报缺库，用 `ldd ~/.local/bin/pragent-cli` 检查缺失项。

`pragent-cli` 和同一用户的本机桌面版共用模型配置。WSL、SSH 需在目标环境安装并配置，详见[远端工作区](docs/12-WORKBENCH.md#远端工作区)。在项目目录中运行：

```bash
# 检查本机环境，不需要模型密钥
pragent-cli doctor --json

# 单次提问，指定可用的内置工具，不保存本次会话
pragent-cli -p --no-session --tools read,ls,find,grep "找出项目的测试入口，列出依据和运行命令。"
```

脚本可用 `--mode json` 接收单次运行的事件流，或用 `--mode rpc` 通过标准输入输出双向交互。参见 [JSONL 协议与示例](docs/09-CLI-JSONL-PROTOCOL.md)（[English](docs/09-CLI-JSONL-PROTOCOL.en.md)）。从 Pi 迁移时，请先[预检并导入会话副本](docs/12-WORKBENCH.md#导入-pi-会话)，不要直接续写原文件。

## 源码构建

桌面端使用 Rust 和 Tauri v2，界面使用 React 19、TypeScript、Tailwind CSS v4 和 Zustand。准备好 Git、Node.js ≥ 22.6（CI 使用 24）、pnpm 10、Rust stable 及 [Tauri 系统依赖](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/ashu1800/PRAgent.git
cd PRAgent
pnpm install --frozen-lockfile
pnpm tauri dev
```

| 目标 | 在仓库根目录执行 |
| --- | --- |
| 只预览界面 | `pnpm dev:mock`，打开 [示例会话](http://localhost:1430/?scenario=session)。使用模拟数据，无需模型密钥或 Rust。 |
| 构建桌面程序 | `pnpm tauri build --no-bundle`；生成安装包用 `pnpm tauri build`。 |
| 构建命令行工具 | 先 `pnpm build`，再 `cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli`。默认输出到 `src-tauri/target/debug/`。 |

<details>
<summary><strong>提交前检查</strong> · 类型、单元测试、浏览器、Rust 和 CLI</summary>

前端检查与构建（体积检查依赖 `dist/`）：

```bash
pnpm lint
pnpm test
pnpm test:coverage
pnpm build
pnpm test:bundle
```

浏览器行为、可访问性和视觉测试。已安装 Chromium 时可设置 `PW_CHROMIUM_PATH` 指向可执行文件，跳过安装步骤。

```bash
pnpm exec playwright install chromium
pnpm test:performance
pnpm test:e2e
pnpm test:visual
```

`pnpm test:performance` 单独运行增量索引、用量统计和搜索测试，再串行验证长会话与后台页签。浏览器使用模拟数据，覆盖单轮 3,200 / 10,000 步和多轮 3,200 / 5,000 步。从写入会话状态到第二次动画帧回调，首次更新须低于 2.5 秒，连续 3 次追加每次须低于 1 秒。计时不含应用启动和样本构造；请避开并行构建等高负载任务。

先完成前端构建，再运行 Rust 与 CLI 检查。MCP 端到端测试需要 Python 3；只读 RPC 冒烟测试无需 API 密钥。

```bash
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

另见 [CI 工作流](.github/workflows/ci.yml)和[交互式 Windows 测试](docs/12-WORKBENCH.md#交互式-windows-测试)。

</details>

### 反馈问题

提交 [Issue](https://github.com/ashu1800/PRAgent/issues) 时，请附上应用版本、操作系统、复现步骤、预期与实际结果。模型请求异常时，可参考[运行排查说明](docs/12-WORKBENCH.md#排查运行问题)收集本地日志或 `pragent-cli doctor --json` 摘要。请勿粘贴密钥或完整私有会话。

## 许可与致谢

PRAgent 和插件 SDK 采用 [PRAgent 个人非商业使用许可协议](LICENSE)（[英文参考译文](LICENSE.en.md)）。个人可为非商业目的免费使用、修改和分享，分享时须保留版权声明、附上完整协议并标明修改。

**商业使用须事先取得 [ashu1800](https://github.com/ashu1800) 本人的明确书面授权**，包括公司内部使用、个人有偿接单和集成到商业产品或服务中。组织用于非商业目的也须另行授权。可通过 [GitHub Issues](https://github.com/ashu1800/PRAgent/issues) 联系作者申请授权，请勿公开敏感信息。

第三方组件仍适用各自的许可证。会话与项目资源沿用 [Pi](https://github.com/earendil-works/pi) 的部分格式，工作台设计参考 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。Windows 桌面操作后端改编自 Freefall 的 Rust 客户端，详见[第三方声明](src-tauri/third-party/Freefall-NOTICE.md)与[原始许可](src-tauri/third-party/freefall-LICENSE)。
