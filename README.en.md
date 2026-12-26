<div align="center">

<img src="src-tauri/icons/128x128.png" width="72" height="72" alt="">

# PRAgent

**A desktop coding workbench for the models you choose**

Let agents edit code and run tests. Review the plan first, then check file diffs and command results round by round.

**Language:** [简体中文](README.md) | English

[**Download desktop app**](https://github.com/ashu1800/PRAgent/releases/latest) · [Quick start](#quick-start) · [Workbench guide](docs/12-WORKBENCH.md) · [CLI](#command-line) · [Build from source](#build-from-source) · [Free for personal use; commercial use requires a license](#license-and-acknowledgements)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/workbench-dark.webp">
  <img src="docs/assets/workbench-light.webp" width="100%" alt="PRAgent workbench example: sessions grouped by project on the left; the center shows a fix explanation for formatDuration, affected files, and this turn's commands; the top can switch between files, changes, and terminal.">
</picture>

## Quick start

### 1. Install the desktop app

Download the installer matching your system from **Assets** on [GitHub Releases](https://github.com/ashu1800/PRAgent/releases/latest). Using the desktop app requires neither Node.js nor Rust.

| System | File to choose |
| --- | --- |
| Windows x64 | `-setup.exe` installer or `.msi` |
| Linux x86_64 | `.AppImage`, `.deb`, or `.rpm` |
| macOS | New builds are paused. In [past releases](https://github.com/ashu1800/PRAgent/releases), choose `aarch64.dmg` for Apple silicon or `x64.dmg` for Intel. |

You can verify the installer against `SHA256SUMS.txt` from the same version. No suitable installer? You can [run from source](#build-from-source).

**Automatic updates roll out per platform.** Once a platform's update package passes signature and integrity verification, clients receive it on their next check. At that point, the corresponding version on GitHub may still be marked as a prerelease. The version becomes Latest only after both Windows and Linux are ready. Older clients still have to wait for a complete release for their first upgrade.

### 2. Connect a model

PRAgent does not bundle a model service. Prepare your provider's API URL, protocol, and any required key, or connect a compatible local inference service.

1. Open **App settings → Models → Add custom provider** in the bottom-left corner.
2. Enter the **API URL**, choose the **API Protocol**, and enter an **API Key** if needed. We recommend a model that supports tool calling.
3. Click **Fetch available models**, select the models, and click **Import selected**. If your provider does not offer a model list, click **Add model** and enter the model ID manually.
4. Click **Save Configuration**, return to the chat, and select the model next to **＋** at the bottom left of the input box.

<details>
<summary>Which part of the API URL should I enter?</summary>

Enter the base URL and do not repeat paths that PRAgent appends automatically. The table below uses common service endpoints as examples; when using a proxy gateway, keep the path prefix required by the gateway.

| Protocol in the UI | Example API URL | Appended request path |
| --- | --- | --- |
| OpenAI Chat Completions | `https://api.openai.com/v1` | `/chat/completions` |
| OpenAI Responses | `https://api.openai.com/v1` | `/responses` |
| Anthropic Messages | `https://api.anthropic.com` | `/v1/messages` |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `/models/{model ID}:streamGenerateContent` |

For example, if a local service's full endpoint is `http://127.0.0.1:11434/v1/chat/completions`, choose **OpenAI Chat Completions** and enter `http://127.0.0.1:11434/v1` as the API URL.

</details>

### 3. Complete your first task

Click **＋** next to **Workspaces** in the sidebar, choose **Local workspace**, and open a project that already has tests. Click the model name next to **＋** at the bottom left of the input box, then select a model and reasoning level. Try sending this task:

```text
/plan Find a function that already has unit tests and point out an uncovered edge case.
Plan only one new test without changing the implementation. List the target file, expected result, and the command to run that test.
```

Review the plan first; once you are satisfied, click **Approve & Execute**. After leaving plan mode, the agent can edit files and run commands directly. When it finishes, expand **Turn changes and commands** to check the new test case and the test exit code; to compare against the whole repository, click **Repository changes**.

> [!IMPORTANT]
> Sessions are saved locally by default, but prompts, referenced files, and tool results may be sent to the selected model service. Check what you share first.

## Working in the workbench

| What you want to do | Start here |
| --- | --- |
| Specify code scope | Type `@` to search files, or paste files and directories directly from the file manager. You can also reference selected diff hunks from **Changes** into the draft. |
| Adjust a running task | Steer the current run by cutting in, or queue a follow-up for the next turn. Use `/goal` to set a long-term goal; when you need parallel work, you can delegate to subagents. |
| Compare two approaches | `/fork` branches the conversation while still sharing files. To edit two copies of the code at the same time, use `/tree` → [Fork to an isolated workspace](docs/12-WORKBENCH.md#独立工作区) to create a Git worktree. |
| Verify delivered results | [Task receipt](docs/12-WORKBENCH.md#任务收据) brings together related edits and commands. Check the Git diff before committing, or use **PR checks** to view remote CI. |
| Find details in long logs | [Smart context management](docs/12-WORKBENCH.md#智能上下文管理) stores large tool results locally. The model reads a preview first, then looks details up by keyword or line number. Tool cards keep the original output. |
| Resume from an interruption | [Recover unsent follow-ups and background job logs](docs/12-WORKBENCH.md#中断与恢复). Jobs interrupted by an abnormal exit are not rerun automatically; check the logs and current state first. |

### Permissions and extensions

Regular local sessions always use **full access**; the agent can read and write files and execute commands directly. Only open trusted projects. To review the plan first, use `/plan` to enter plan mode. Isolated workspaces do not provide OS-level isolation.

- **Project rules**: Use `AGENTS.md`, Skills, and prompt templates to define project conventions. `AGENTS.md` loading is managed by the built-in Custom instructions plugin (disabled by default) and takes effect after enabling it under **Settings → Plugins**. Global data lives in `~/.pragent/` by default; see [Configuration and data directories](docs/12-WORKBENCH.md#配置与数据目录).
- **External tools**: Connect local processes or HTTP services through [MCP](docs/05-MCP-SERVERS.md) and load tools on demand; extend commands and panels with the [Plugin SDK](docs/11-PLUGIN-SDK.md). Only enable plugins and services you trust.
- **Desktop and remote**: [PRAgent Computer Use](docs/12-WORKBENCH.md#windows-与-macos-桌面操作) supports operating Windows and macOS apps with `/computer <task>`, `@computer`, or natural language via `cua_repl` or structured tools. You can set a dedicated global desktop model under **App settings → Agent** without changing the chat model. Per the [Desktop Automation Protocol v1](docs/14-DESKTOP-PROTOCOL.md), vision models default to `relative1000` (0–1000 relative coordinates) when unspecified or unknown, and can be switched to screenshot pixels or `readOnly`; text-only models are restricted to read-only inspection. Single window listings, reading controls by full window title, and restricted shortcut commands can run locally. [Project MCP requests](docs/05-MCP-SERVERS.md#项目配置) still require approval each time. Agents in [WSL and SSH workspaces](docs/12-WORKBENCH.md#远端工作区) can only read the remote project.

## Command line

Download the CLI for your target machine and `SHA256SUMS.txt` from the [matching Release](https://github.com/ashu1800/PRAgent/releases); no compilation is required. A `.sig` file is a signature, not an executable. Older versions may not include a standalone CLI.

| Runtime environment | File to download |
| --- | --- |
| Windows x64 | `pragent-cli-windows-x86_64.exe` |
| Linux x64, WSL x64 | `pragent-cli-linux-x86_64` |
| macOS Apple silicon / Intel (past releases only) | `pragent-cli-darwin-aarch64` / `pragent-cli-darwin-x86_64` |

Verify and install from the download directory. Linux / WSL example (on macOS, use the matching filename and `shasum -a 256` instead of `sha256sum`):

```bash
file=pragent-cli-linux-x86_64
grep "  ${file}$" SHA256SUMS.txt | sha256sum -c - &&
  mkdir -p "$HOME/.local/bin" && install -m 755 "$file" "$HOME/.local/bin/pragent-cli"
```

On Windows, verify against the checksum with PowerShell's `Get-FileHash .\pragent-cli-windows-x86_64.exe -Algorithm SHA256` and rename the file to `pragent-cli.exe`. Add the install directory to `PATH`. The Linux build requires a compatible glibc and system runtime libraries; if it fails to start with missing libraries, check with `ldd ~/.local/bin/pragent-cli`.

`pragent-cli` shares model configuration with the local desktop app for the same user. For WSL and SSH, install and configure it in the target environment; see [Remote workspaces](docs/12-WORKBENCH.md#远端工作区). Run it from a project directory:

```bash
# Check the local environment; no model key required
pragent-cli doctor --json

# Single prompt with selected built-in tools; does not save this session
pragent-cli -p --no-session --tools read,ls,find,grep "Find the project's test entry points and list the evidence and run commands."
```

Scripts can use `--mode json` to receive the event stream from a single run, or `--mode rpc` for bidirectional interaction over stdin/stdout. See [JSONL protocol and examples](docs/09-CLI-JSONL-PROTOCOL.en.md). When migrating from Pi, first [preview and import a session copy](docs/12-WORKBENCH.md#导入-pi-会话); do not continue writing the original file directly.

## Build from source

The desktop app uses Rust and Tauri v2, and the UI uses React 19, TypeScript, Tailwind CSS v4, and Zustand. Prepare Git, Node.js ≥ 22.6 (CI uses 24), pnpm 10, Rust stable, and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/ashu1800/PRAgent.git
cd PRAgent
pnpm install --frozen-lockfile
pnpm tauri dev
```

| Goal | Run from the repository root |
| --- | --- |
| Preview the UI only | `pnpm dev:mock`, then open the [sample session](http://localhost:1430/?scenario=session). Uses mock data; no model key or Rust required. |
| Build the desktop app | `pnpm tauri build --no-bundle`; to create installers, use `pnpm tauri build`. |
| Build the CLI | Run `pnpm build`, then `cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli`. Output defaults to `src-tauri/target/debug/`. |

<details>
<summary><strong>Checks before committing</strong> · Types, unit tests, browser, Rust, and CLI</summary>

Frontend checks and build (the bundle size check depends on `dist/`):

```bash
pnpm lint
pnpm test
pnpm test:coverage
pnpm build
pnpm test:bundle
```

Browser behavior, accessibility, and visual tests. If Chromium is already installed, you can set `PW_CHROMIUM_PATH` to its executable and skip installation.

```bash
pnpm exec playwright install chromium
pnpm test:e2e
pnpm test:visual
```

Complete the frontend build before running Rust and CLI checks. MCP end-to-end tests require Python 3; the read-only RPC smoke test needs no API key.

```bash
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
cargo build --manifest-path src-tauri/Cargo.toml --bin pragent-cli
node scripts/cli-rpc-smoke.mjs
```

See also the [CI workflow](.github/workflows/ci.yml) and [interactive Windows tests](docs/12-WORKBENCH.md#交互式-windows-测试).

</details>

### Reporting issues

When filing an [Issue](https://github.com/ashu1800/PRAgent/issues), include the app version, operating system, reproduction steps, and expected and actual results. For model request errors, see the [troubleshooting notes](docs/12-WORKBENCH.md#排查运行问题) for collecting local logs or `pragent-cli doctor --json` output. Do not paste keys or full private sessions.

## License and acknowledgements

PRAgent and the Plugin SDK are licensed under the [PRAgent Personal Non-Commercial Use License](LICENSE) ([English reference translation](LICENSE.en.md)). Individuals may use, modify, and share them free of charge for non-commercial purposes; when sharing, you must retain the copyright notice, include the full license text, and mark any modifications.

**Commercial use requires prior explicit written authorization from [ashu1800](https://github.com/ashu1800) personally**, including internal company use, paid personal contract work, and integration into commercial products or services. Organizations using them for non-commercial purposes also require separate authorization. You can contact the author through [GitHub Issues](https://github.com/ashu1800/PRAgent/issues) to request authorization; do not post sensitive information publicly.

Third-party components remain under their respective licenses. Session and project resources reuse some formats from [Pi](https://github.com/earendil-works/pi), and the workbench design draws on [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The Windows desktop-control backend is adapted from Freefall's Rust client; see the [third-party notice](src-tauri/third-party/Freefall-NOTICE.md) and [original license](src-tauri/third-party/freefall-LICENSE).
