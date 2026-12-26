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

# 等待所有启用的目标完成，并确认 GitHub Latest。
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

### Important CI / GitHub Release Notes

- The `--message` text (Chinese, see above) is the single source for the release summary: it lands in the commit title, the tag annotation, and the GitHub Release. Do not rewrite it into English at any of those steps.
- **发布新版本时禁止在 GitHub Actions 上运行 E2E 测试（包括 Browser E2E 与 Windows Browser E2E Smoke）。** 发布工作流不调用可复用 CI，也不设置 GitHub 端的测试/校验门禁；发布工作流只做签名校验、构建、校验和清单生成与发布提升。前端与 Rust 检查在本地发布脚本中执行，本地仍可按需手动运行 E2E。
- `v*` 版本只并行发布 Windows x64 和 Linux x64。为节省 GitHub Actions 额度，暂停 macOS 桌面版与 CLI 发布；旧参数 `--macos` 不会重新启用。恢复时在 `scripts/release.mjs` 的 `REQUIRED_RELEASE_PLATFORMS` 中重新启用两项 `darwin-*`，同步更新发布测试和下载说明。
- The workflow creates a public prerelease for the version and a persistent `updater` prerelease for platform manifests. Keep release assets mutable. Each job checks Tauri signatures and GitHub SHA-256 digests before advertising its own platform.
- Only after all enabled targets succeed does the workflow merge `latest.json`, generate `SHA256SUMS.txt` and promote the version to Latest. Clients predating this change need that first complete release. Later versions check `updater/{{target}}-{{arch}}.json` first and use the complete release as a fallback.
- If a platform fails, rerun the failed jobs or dispatch `release.yml` for the same tag. Verified platform manifests are reused and older versions cannot replace newer channels. A failed run may already have live updates on other platforms. Publish a higher version for code fixes.
- `--no-publish` keeps the version private and leaves all channels untouched. Use `--promote vX.Y.Z` after draft completion to publish it and refresh the channels. Do not pre-create releases manually.
