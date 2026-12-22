# PRAgent Development & Release Guide

## Local Verification Gates

Run before committing or releasing (mirrors `.github/workflows/ci.yml`):

```bash
pnpm lint
pnpm test
pnpm build
cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

## Code & Performance Reviews

代码评审、性能评审等审查工作的发现和修复建议，**只在对话/PR 描述/commit message 中呈现，不要在仓库根目录（或任何目录）创建独立的审评记录文件**（例如 `CODE_REVIEW_*.md`、`PERFORMANCE_REVIEW_*.md`、`FIXES_*.md` 等命名模式）。这类文件容易过时、无人维护，并污染项目目录结构。若确有必要修复问题，直接修改相关代码并在 commit message 中说明即可。

## Releasing a New Version

**Release notes language: always write `--message` in Simplified Chinese (简体中文).** The message becomes the release commit title (`Release vX.Y.Z: <summary>`), the annotated tag message, and the user-facing summary on the GitHub Release page, so it must be readable by Chinese-speaking users. Keep code identifiers, tool names, and version numbers in their original form.

**Release notes detail requirement: 更新日志必须写成详细清单，按功能模块逐项说明具体改动、修复的问题与影响范围，禁止只写模糊概括。**

Use the unified cross-platform release script [`scripts/release.mjs`](scripts/release.mjs):

```bash
# Default patch bump. Return when the Windows x64 channel is ready.
pnpm release -- --message "修复会话切换后思考块不收起的问题"

# Explicit bump type or version:
pnpm release minor -- --message "新增 Agent Team 共享任务看板"
pnpm release 0.4.0 -- --message "新增 Agent Team 共享任务看板"

# Return after push and dispatch. Actions continues publishing in the background.
pnpm release -- --no-wait --message "完全权限模式下内置工具不再受工作区边界限制"

# Wait for all four targets and confirm the GitHub Latest release.
pnpm release -- --wait-all --message "..."

# Build a private draft without publishing any updates.
pnpm release -- --no-publish --message "..."

# Promote an already-built Draft release to Latest (verifies latest.json + assets first):
pnpm release -- --promote v0.3.7

# Preview changes without modifying files or pushing:
pnpm release -- --dry-run
```

### What `pnpm release` Does

1. Verifies the repository is on `main`/`master` and that tag `vX.Y.Z` does not already exist locally or on `origin`.
2. Bumps the version synchronously across:
   - `package.json`
   - `src-tauri/Cargo.toml`
   - `src-tauri/tauri.conf.json`
   - `src-tauri/Cargo.lock` (updated by Cargo)
3. Runs the full frontend + Rust verification suite (automatically rolls back manifest changes if any check fails).
4. Commits workspace changes (`Release vX.Y.Z[: <summary>]`), creates annotated tag `vX.Y.Z`, and pushes both atomically to `origin`.
5. Watches `.github/workflows/release.yml` until the Windows x64 update is available and prints the workflow link. The other jobs continue independently. Use `--wait-all` for confirmation of GitHub Latest, or `--no-wait` to return immediately. `--no-publish` waits for the complete draft unless combined with `--no-wait`.

### 发布签名配置

在仓库的 **Settings → Secrets and variables → Actions** 中配置下表。发布工作流会在创建 Release 前检查所有必填项，缺失时列出名称并停止。草稿也执行相同检查。本地 `pnpm tauri build` 无需接入云签名服务。

| 存放位置 | 名称 | 内容 |
| --- | --- | --- |
| Secrets | `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 与 `src-tauri/tauri.conf.json` 的 `plugins.updater.pubkey` 配对的更新器私钥，密码按需配置。保留现有密钥以兼容已安装的客户端。 |
| Variables | `AZURE_CLIENT_ID`、`AZURE_TENANT_ID` | 用于 GitHub OIDC 登录的 Microsoft Entra 应用和租户 ID。 |
| Variables | `WINDOWS_SIGNING_ENDPOINT`、`WINDOWS_SIGNING_ACCOUNT`、`WINDOWS_CERTIFICATE_PROFILE` | [Microsoft Artifact Signing](https://learn.microsoft.com/azure/artifact-signing/how-to-signing-integrations) 的区域 HTTPS 地址、帐户名和通过身份验证的 Public Trust 证书配置名称。 |
| Variables | `WINDOWS_PUBLISHER` | Windows 签名证书的发布者名称，与 `SignerCertificate.GetNameInfo('SimpleName', $false)` 的返回值完全一致。 |
| Secrets | `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD` | 将带私钥的 Developer ID Application 证书导出为加密 `.p12`，分别保存文件的单行 Base64 和导出密码。 |
| Variables | `APPLE_SIGNING_IDENTITY` | `security find-identity -v -p codesigning` 列出的完整 `Developer ID Application: 名称 (TEAMID)`，去掉外层引号。 |
| Variables | `APPLE_API_KEY`、`APPLE_API_ISSUER` | 具有公证权限的 App Store Connect 团队 API 密钥 ID 和 Issuer ID。 |
| Secrets | `APPLE_API_PRIVATE_KEY` | 与上述 ID 配对的 `.p8` 文件的单行 Base64。仅在 macOS 运行器临时目录中解码。 |

为 Entra 应用在证书配置范围分配 **Artifact Signing Certificate Profile Signer** 角色。将联合凭据的颁发者设为 `https://token.actions.githubusercontent.com`，受众设为 `api://AzureADTokenExchange`，主体限定为 `repo:ashu1800/PRAgent:environment:windows-x86_64`。在 GitHub 的 `windows-x86_64` 环境中限制可部署的分支和标签，允许发布分支和 `v*` 标签。派生仓库需按实际仓库名设置主体。

Windows 由 Tauri 调用 SignTool 对程序、MSI 和 NSIS 签名并添加 SHA-256 时间戳。macOS 由 Tauri 对 `.app` 签名、公证并装订票据，工作流单独公证签名后的 DMG 并装订票据。上传前会验证两个 Windows 安装包、从更新归档解出的 `.app` 和 DMG。平台清单记录验签结果和文件摘要。旧清单缺少验签记录时请构建新版本，`--force` 也会检查这些记录。

各平台同时发布独立的 `pragent-cli-<平台>-<架构>`（Windows 带 `.exe`）与 `.sig`，两者均计入 SHA-256 清单，不作为桌面更新目标。Windows 复用经 Authenticode 签名的 CLI，macOS 从已公证的 `.app` 更新归档提取 CLI。不要在打包后重新编译并替换这些副本。

首次配置后可使用 `pnpm release -- --no-publish --message "为 Windows 安装包添加发布者签名，为 macOS 应用和磁盘镜像添加开发者签名与公证"` 验证完整草稿。该命令会提交更改并推送标签，完成后检查两个 macOS 架构和 Windows 的发布日志，再按需提升草稿。Windows SmartScreen 还会评估文件信誉，新版本仍可能显示提示。

### Important CI / GitHub Release Notes

- The `--message` text (Chinese, see above) is the single source for the release summary: it lands in the commit title, the tag annotation, and the GitHub Release. Do not rewrite it into English at any of those steps.
- **发布新版本时禁止在 GitHub Actions 上运行 E2E 测试（包括 Browser E2E 与 Windows Browser E2E Smoke）。** 发布工作流不调用可复用 CI，也不设置 GitHub 端的测试/校验门禁；发布工作流只做签名校验、构建、校验和清单生成与发布提升。前端与 Rust 检查在本地发布脚本中执行，本地仍可按需手动运行 E2E。
- Every `v*` release builds Windows x64, Linux x64 and both macOS architectures in parallel. `--macos` remains accepted for compatibility. The workflow creates a public prerelease for the version and a persistent `updater` prerelease for platform manifests. Keep release assets mutable. Each job checks Tauri signatures and GitHub SHA-256 digests before advertising its own platform.
- Only after all four targets succeed does the workflow merge `latest.json`, generate `SHA256SUMS.txt` and promote the version to Latest. Clients predating this change need that first complete release. Later versions check `updater/{{target}}-{{arch}}.json` first and use the complete release as a fallback.
- If a platform fails, rerun the failed jobs or dispatch `release.yml` for the same tag. Verified platform manifests are reused and older versions cannot replace newer channels. A failed run may already have live updates on other platforms. Publish a higher version for code fixes.
- `--no-publish` keeps the version private and leaves all channels untouched. Use `--promote vX.Y.Z` after draft completion to publish it and refresh the channels. Do not pre-create releases manually.
