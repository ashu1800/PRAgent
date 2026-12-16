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
# Default patch bump (e.g. 0.3.7 -> 0.3.8), waits for CI build and promotes Draft -> Latest:
pnpm release -- --message "修复会话切换后思考块不收起的问题"

# Explicit bump type or version:
pnpm release minor -- --message "新增 Agent Team 共享任务看板"
pnpm release 0.4.0 -- --message "新增 Agent Team 共享任务看板"

# Push without blocking locally (release.yml still promotes Draft -> Latest automatically once all builds pass):
pnpm release -- --no-wait --message "完全权限模式下内置工具不再受工作区边界限制"

# Add macOS (aarch64 + x86_64) to the default Windows + Linux targets:
pnpm release -- --macos --message "..."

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
5. Watches `.github/workflows/release.yml` (unless `--no-wait`) and ensures the GitHub Draft Release (with `latest.json` + desktop installers for Windows and Linux by default, or plus macOS with `--macos`) is promoted to `Latest`.

### Important CI / GitHub Release Notes

- The `--message` text (Chinese, see above) is the single source for the release summary: it lands in the commit title, the tag annotation, and the GitHub Release. Do not rewrite it into English at any of those steps.
- **发布新版本时禁止在 GitHub Actions 上运行 E2E 测试（包括 Browser E2E 与 Windows Browser E2E Smoke）。** 发布工作流不调用可复用 CI，也不设置 GitHub 端的测试/校验门禁；发布工作流只做签名校验、构建、校验和清单生成与发布提升。前端与 Rust 检查在本地发布脚本中执行，本地仍可按需手动运行 E2E。
- Pushing tag `v*` automatically triggers `.github/workflows/release.yml`, which builds signed desktop bundles for Windows and Linux by default into a Draft Release (`latest.json` updater artifacts), then runs `publish-release` to promote Draft → `Latest` once all selected targets pass. macOS (`aarch64` & `x86_64`) is opt-in: enable it with `pnpm release -- --macos` or the `workflow_dispatch` `macos` checkbox. The annotated tag carries the macOS opt-in marker so the tag-push fallback builds the same platform set, and `latest.json`/asset verification require only the selected platform set.
- **Do not** manually pre-create an empty Draft Release with the same `vX.Y.Z` tag on GitHub before pushing the tag; let `tauri-action` create and populate the draft release.
