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

## Releasing a New Version

Use the unified cross-platform release script [`scripts/release.mjs`](scripts/release.mjs):

```bash
# Default patch bump (e.g. 0.3.7 -> 0.3.8), waits for CI build and promotes Draft -> Latest:
pnpm release -- --message "Short release summary"

# Explicit bump type or version:
pnpm release minor -- --message "Short summary"
pnpm release 0.4.0 -- --message "Short summary"

# Push without blocking locally (release.yml still promotes Draft -> Latest automatically once all builds pass):
pnpm release -- --no-wait --message "Short summary"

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
5. Watches `.github/workflows/release.yml` (unless `--no-wait`) and ensures the GitHub Draft Release (with `latest.json` + desktop installers) is promoted to `Latest`.

### Important CI / GitHub Release Notes

- Pushing tag `v*` automatically triggers `.github/workflows/release.yml`, which builds signed desktop bundles for Windows, macOS (`aarch64` & `x86_64`), and Linux into a Draft Release (`latest.json` updater artifacts), then runs `publish-release` to promote Draft → `Latest` once all targets pass.
- **Do not** manually pre-create an empty Draft Release with the same `vX.Y.Z` tag on GitHub before pushing the tag; let `tauri-action` create and populate the draft release.
