#!/usr/bin/env node
/**
 * PRAgent automated release script.
 *
 * Keeps package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json, and
 * src-tauri/Cargo.lock synchronized, runs the full frontend + Rust verification
 * gate matching .github/workflows/ci.yml, commits, creates an annotated vX.Y.Z
 * tag, pushes to origin, waits for the Release Build & GitHub Updater workflow,
 * and promotes the Draft release to Latest once artifacts are verified.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseReleaseMessage } from "./releaseNotes.mjs";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * Parses CLI arguments for the release script.
 */
export function parseReleaseArgs(argv) {
  const opts = {
    target: "patch",
    dryRun: false,
    skipChecks: false,
    noPush: false,
    noWait: false,
    noPublish: false,
    promoteTag: "",
    force: false,
    message: "",
    help: false,
  };
  let targetSeen = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--dry-run") {
      opts.dryRun = true;
      continue;
    }
    if (arg === "--skip-checks") {
      opts.skipChecks = true;
      continue;
    }
    if (arg === "--no-push") {
      opts.noPush = true;
      continue;
    }
    if (arg === "--no-wait") {
      opts.noWait = true;
      continue;
    }
    if (arg === "--no-publish") {
      opts.noPublish = true;
      continue;
    }
    if (arg === "--force") {
      opts.force = true;
      continue;
    }
    if (arg === "--promote") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --promote (e.g. --promote v0.3.7)");
      }
      opts.promoteTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--promote=")) {
      opts.promoteTag = normalizeTagName(arg.slice("--promote=".length));
      continue;
    }
    if (arg === "-m" || arg === "--message") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error(`Missing value after ${arg}`);
      }
      opts.message = next.trim();
      i += 1;
      continue;
    }
    if (arg.startsWith("--message=")) {
      opts.message = arg.slice("--message=".length).trim();
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    }
    if (targetSeen) {
      throw new Error(`Unexpected extra positional argument: ${arg}`);
    }
    opts.target = arg;
    targetSeen = true;
  }

  return opts;
}

/**
 * Normalizes a release tag to `vX.Y.Z`.
 */
export function normalizeTagName(raw) {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) {
    throw new Error(`Invalid release tag "${raw}". Expected X.Y.Z or vX.Y.Z.`);
  }
  return `v${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
}

/**
 * Computes the next X.Y.Z semver string from current version and target ('patch' | 'minor' | 'major' | 'X.Y.Z').
 */
export function computeNextVersion(currentVersion, target = "patch") {
  const curMatch = SEMVER_RE.exec(currentVersion.trim());
  if (!curMatch) {
    throw new Error(`Invalid current version: "${currentVersion}"`);
  }
  const major = Number(curMatch[1]);
  const minor = Number(curMatch[2]);
  const patch = Number(curMatch[3]);

  if (target === "patch") return `${major}.${minor}.${patch + 1}`;
  if (target === "minor") return `${major}.${minor + 1}.0`;
  if (target === "major") return `${major + 1}.0.0`;

  const explicit = SEMVER_RE.exec(target.trim());
  if (!explicit) {
    throw new Error(
      `Invalid release target "${target}". Expected "patch", "minor", "major", or "X.Y.Z".`
    );
  }
  const next = `${Number(explicit[1])}.${Number(explicit[2])}.${Number(explicit[3])}`;
  if (next === `${major}.${minor}.${patch}`) {
    throw new Error(`Target version ${next} equals current version.`);
  }
  return next;
}

/**
 * Replaces the version field inside the [package] section of Cargo.toml without touching dependencies.
 */
export function bumpCargoTomlVersion(tomlText, nextVersion) {
  const lines = tomlText.split(/\r?\n/);
  const eol = tomlText.includes("\r\n") ? "\r\n" : "\n";
  let inPackage = false;
  let updated = false;

  const out = lines.map((line) => {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      inPackage = sectionMatch[1].trim() === "package";
      return line;
    }
    if (inPackage && !updated && /^\s*version\s*=\s*"[^"]+"/.test(line)) {
      updated = true;
      return line.replace(/version\s*=\s*"[^"]+"/, `version = "${nextVersion}"`);
    }
    return line;
  });

  if (!updated) {
    throw new Error("Could not find [package] version in src-tauri/Cargo.toml");
  }
  return out.join(eol);
}

/**
 * Replaces the top-level "version" field in package.json / tauri.conf.json while preserving formatting.
 */
export function bumpJsonVersion(jsonText, nextVersion) {
  const updated = jsonText.replace(
    /("version"\s*:\s*)"[^"]+"/,
    `$1"${nextVersion}"`
  );
  if (updated === jsonText) {
    throw new Error('Could not find "version" field in JSON manifest');
  }
  return updated;
}

function printHelp() {
  console.log(`PRAgent Release Script

Usage:
  pnpm release [patch|minor|major|X.Y.Z] [options]
  pnpm release -- --promote vX.Y.Z [--force]

Options:
  -m, --message <text>   Summary suffix for commit ("Release vX.Y.Z: <text>")
  --dry-run              Validate pre-flight state and print plan without editing/pushing
  --skip-checks          Skip local lint/test/build/cargo verification gate
  --no-push              Commit and create local vX.Y.Z tag without pushing to origin
  --no-wait              Push without waiting for GitHub Actions to finish (stays Draft until CI promotes it)
  --no-publish           Watch CI if enabled, but leave the GitHub Release as Draft
  --promote <tag>        Promote an existing GitHub Draft Release (vX.Y.Z) to Latest after checking assets
  --force                Allow promoting a Draft release even if latest.json / assets are missing
  -h, --help             Show this help message

Workflow:
  1. Checks branch (main/master), clean remote sync, and non-duplicate vX.Y.Z tag
  2. Updates package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json
  3. Runs full verification gate:
       pnpm lint
       pnpm test
       pnpm build
       cargo fmt --manifest-path src-tauri/Cargo.toml --check
       cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
       cargo test --manifest-path src-tauri/Cargo.toml
  4. Commits changes, creates annotated tag vX.Y.Z, and pushes branch + tag atomically to origin
  5. Waits for release.yml GitHub Actions run and ensures Draft -> Latest promotion
  6. Note: Do NOT manually pre-create an empty Draft Release; let release.yml (tauri-action) create it.`);
}

function runInherit(cmd, args, cwd) {
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "pnpm",
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status ?? "signal"}): ${cmd} ${args.join(" ")}`);
  }
}

function runCapture(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32" && cmd === "pnpm",
  }).trim();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function runAsyncCaptured(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32" && cmd === "pnpm",
    });
    const chunks = [];
    child.stdout?.on("data", (d) => chunks.push(d));
    child.stderr?.on("data", (d) => chunks.push(d));
    child.on("error", reject);
    child.on("close", (code) => {
      const output = Buffer.concat(chunks).toString("utf8").trim();
      if (code !== 0) {
        const err = new Error(`Command failed (${code ?? "signal"}): ${cmd} ${args.join(" ")}`);
        err.output = output;
        reject(err);
        return;
      }
      resolve(output);
    });
  });
}

async function runParallelChecks(tasks, cwd) {
  console.log(`\n> parallel: ${tasks.map(([c, a]) => `${c} ${a.join(" ")}`).join(" | ")}`);
  const results = await Promise.allSettled(tasks.map(([c, a]) => runAsyncCaptured(c, a, cwd)));
  const failures = [];
  for (let i = 0; i < results.length; i += 1) {
    const res = results[i];
    const label = `${tasks[i][0]} ${tasks[i][1].join(" ")}`;
    if (res.status === "fulfilled") {
      if (res.value) {
        console.log(`\n[${label}]\n${res.value}`);
      } else {
        console.log(`[ok] ${label}`);
      }
    } else {
      const out = res.reason?.output;
      if (out) console.error(`\n[${label} FAILED]\n${out}`);
      failures.push(res.reason);
    }
  }
  if (failures.length > 0) {
    throw failures[0];
  }
}

function findReleaseWorkflowRun(rootDir, tag, { dispatchedOnMain = false, sinceMs = 0 } = {}) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const raw = runCapture(
      "gh",
      [
        "run",
        "list",
        "--workflow=release.yml",
        "--limit",
        "10",
        "--json",
        "databaseId,headBranch,displayTitle,event,createdAt,status,conclusion,url",
      ],
      rootDir
    );
    const runs = JSON.parse(raw);
    const match = dispatchedOnMain
      ? runs.find(
          (r) =>
            r.event === "workflow_dispatch" &&
            r.displayTitle === `Release ${tag}` &&
            Date.parse(r.createdAt) >= sinceMs - 60_000
        )
      : runs.find((r) => r.headBranch === tag);
    if (match) return match;
    if (attempt < 14) {
      sleepSync(2000);
    }
  }
  return null;
}

function getLatestReleaseTag(rootDir) {
  try {
    const raw = runCapture("gh", ["release", "view", "--json", "tagName"], rootDir);
    return JSON.parse(raw).tagName ?? null;
  } catch {
    return null;
  }
}

function promoteDraftToLatest(rootDir, tag, { force = false } = {}) {
  const raw = runCapture(
    "gh",
    ["release", "view", tag, "--json", "isDraft,url,assets"],
    rootDir
  );
  const rel = JSON.parse(raw);
  const assetNames = Array.isArray(rel.assets) ? rel.assets.map((a) => a.name) : [];

  if (!force) {
    if (assetNames.length === 0) {
      throw new Error(
        `Release ${tag} has 0 uploaded assets; refusing to promote empty draft to Latest (pass --force to override).`
      );
    }
    if (!assetNames.includes("latest.json")) {
      throw new Error(
        `Release ${tag} is missing updater manifest latest.json (found: ${assetNames.join(", ")}); pass --force to override.`
      );
    }
  }

  if (!rel.isDraft && getLatestReleaseTag(rootDir) === tag) {
    console.log(`\nRelease ${tag} is already published as Latest: ${rel.url}`);
    return;
  }

  runInherit("gh", ["release", "edit", tag, "--draft=false", "--latest"], rootDir);
  const afterRaw = runCapture(
    "gh",
    ["release", "view", tag, "--json", "isDraft,url,assets"],
    rootDir
  );
  const after = JSON.parse(afterRaw);
  const isLatestNow = getLatestReleaseTag(rootDir) === tag;
  console.log(
    `\nPromoted ${tag} -> published=${!after.isDraft}, latest=${isLatestNow}, assets=${after.assets?.length ?? 0}`
  );
  console.log(`Release URL: ${after.url}`);
}

function ensureCleanPreconditions(rootDir) {
  const gitDir = path.join(rootDir, ".git");
  if (
    fs.existsSync(path.join(gitDir, "MERGE_HEAD")) ||
    fs.existsSync(path.join(gitDir, "REBASE_HEAD"))
  ) {
    throw new Error("A git merge or rebase is in progress. Finish or abort it first.");
  }

  let branch;
  try {
    branch = runCapture("git", ["symbolic-ref", "--short", "HEAD"], rootDir);
  } catch {
    throw new Error("Detached HEAD state. Switch to main before releasing.");
  }
  if (branch !== "main" && branch !== "master") {
    throw new Error(`Current branch is "${branch}". Switch to main/master before releasing.`);
  }
  return branch;
}

function assertTagAvailable(rootDir, tag, skipRemote) {
  const localTag = runCapture("git", ["tag", "--list", tag], rootDir);
  if (localTag === tag) {
    throw new Error(`Local tag ${tag} already exists.`);
  }
  if (!skipRemote) {
    const remoteTag = runCapture("git", ["ls-remote", "--tags", "origin", `refs/tags/${tag}`], rootDir);
    if (remoteTag) {
      throw new Error(`Remote tag ${tag} already exists on origin.`);
    }
  }
}

function readCurrentVersions(rootDir) {
  const pkgPath = path.join(rootDir, "package.json");
  const cargoPath = path.join(rootDir, "src-tauri", "Cargo.toml");
  const tauriPath = path.join(rootDir, "src-tauri", "tauri.conf.json");

  const pkgText = fs.readFileSync(pkgPath, "utf8");
  const cargoText = fs.readFileSync(cargoPath, "utf8");
  const tauriText = fs.readFileSync(tauriPath, "utf8");

  const pkgVersion = JSON.parse(pkgText).version;
  const tauriVersion = JSON.parse(tauriText).version;
  const cargoMatch = /\[package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m.exec(cargoText);
  const cargoVersion = cargoMatch?.[1];

  if (!pkgVersion || !tauriVersion || !cargoVersion) {
    throw new Error("Unable to read version from one of the project manifests.");
  }
  if (pkgVersion !== tauriVersion || pkgVersion !== cargoVersion) {
    throw new Error(
      `Manifest version mismatch: package.json=${pkgVersion}, Cargo.toml=${cargoVersion}, tauri.conf.json=${tauriVersion}`
    );
  }

  return {
    currentVersion: pkgVersion,
    files: [
      { path: pkgPath, content: pkgText, kind: "json" },
      { path: cargoPath, content: cargoText, kind: "toml" },
      { path: tauriPath, content: tauriText, kind: "json" },
    ],
  };
}

async function main() {
  const opts = parseReleaseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const rootDir = path.resolve(scriptDir, "..");

  if (opts.promoteTag) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would verify assets and promote GitHub Draft Release ${opts.promoteTag} to Latest.`);
      return;
    }
    promoteDraftToLatest(rootDir, opts.promoteTag, { force: opts.force });
    return;
  }

  const branch = ensureCleanPreconditions(rootDir);
  const manifests = readCurrentVersions(rootDir);
  const nextVersion = computeNextVersion(manifests.currentVersion, opts.target);
  const tag = `v${nextVersion}`;
  const { subject, body: commitBody, notes } = parseReleaseMessage(opts.message);
  const commitMsg = subject ? `Release ${tag}: ${subject}` : `Release ${tag}`;
  const tagMessage = notes || `Release ${tag}`;

  assertTagAvailable(rootDir, tag, opts.noPush);

  const statusOutput = runCapture("git", ["status", "--short"], rootDir);
  console.log(`Branch:  ${branch}`);
  console.log(`Version: ${manifests.currentVersion} -> ${nextVersion} (tag: ${tag})`);
  console.log(`Commit:  ${commitMsg}`);
  if (notes) {
    console.log(`Notes:   ${notes.split("\n").length} line(s) of Markdown`);
  }
  console.log(`Checks:  ${opts.skipChecks ? "SKIPPED (--skip-checks)" : "full frontend + Rust gate"}`);
  console.log(`Push:    ${opts.noPush ? "LOCAL ONLY (--no-push)" : `origin ${branch} ${tag}`}`);
  console.log(
    `Publish: ${
      opts.noPush || opts.noWait || opts.noPublish
        ? opts.noPublish
          ? "leave as Draft (--no-publish)"
          : "CI will promote Draft -> Latest when build finishes"
        : "watch CI run and promote Draft -> Latest"
    }`
  );
  if (statusOutput) {
    console.log(`\nWorkspace changes to include:\n${statusOutput}`);
  }

  if (opts.dryRun) {
    console.log("\n[dry-run] No files modified, committed, or pushed.");
    return;
  }

  const originals = manifests.files.map((f) => ({ path: f.path, content: f.content }));
  const lockPath = path.join(rootDir, "src-tauri", "Cargo.lock");
  const originalLock = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null;

  try {
    for (const file of manifests.files) {
      const nextContent =
        file.kind === "toml"
          ? bumpCargoTomlVersion(file.content, nextVersion)
          : bumpJsonVersion(file.content, nextVersion);
      fs.writeFileSync(file.path, nextContent, "utf8");
    }

    if (opts.skipChecks) {
      runInherit("cargo", ["check", "--manifest-path", "src-tauri/Cargo.toml"], rootDir);
    } else {
      await runParallelChecks(
        [
          ["pnpm", ["lint"]],
          ["pnpm", ["test"]],
          ["cargo", ["fmt", "--manifest-path", "src-tauri/Cargo.toml", "--check"]],
        ],
        rootDir
      );
      runInherit("pnpm", ["build:vite"], rootDir);
      runInherit(
        "cargo",
        ["clippy", "--manifest-path", "src-tauri/Cargo.toml", "--all-targets", "--", "-D", "warnings"],
        rootDir
      );
      runInherit("cargo", ["test", "--manifest-path", "src-tauri/Cargo.toml"], rootDir);
    }
  } catch (err) {
    console.error("\nVerification or version bump failed; restoring manifest files...");
    for (const orig of originals) {
      fs.writeFileSync(orig.path, orig.content, "utf8");
    }
    if (originalLock !== null) {
      fs.writeFileSync(lockPath, originalLock, "utf8");
    }
    throw err;
  }

  runInherit("git", ["add", "-A"], rootDir);
  const commitArgs = ["commit", "-m", commitMsg];
  if (commitBody) commitArgs.push("-m", commitBody);
  runInherit("git", commitArgs, rootDir);
  // The annotated tag message is the source of the GitHub Release body, so it
  // receives the formatted Markdown notes instead of the one-line commit subject.
  runInherit("git", ["tag", "-a", tag, "-m", tagMessage], rootDir);

  if (!opts.noPush) {
    runInherit("git", ["push", "--atomic", "origin", branch, tag], rootDir);
    let dispatchedOnMain = false;
    const dispatchStartedMs = Date.now();
    try {
      runInherit(
        "gh",
        ["workflow", "run", "release.yml", "--ref", branch, "-f", `tag=${tag}`],
        rootDir
      );
      dispatchedOnMain = true;
    } catch (err) {
      console.warn(
        `\nNotice: could not dispatch release.yml on ${branch} (${err instanceof Error ? err.message : String(err)}); falling back to tag push trigger.`
      );
    }
    if (opts.noWait) {
      console.log(`\nPush succeeded. CI will build & promote ${tag} once all targets finish.`);
      console.log(`Check status: gh run list --workflow=release.yml --limit 3`);
      console.log(`Manual promote if needed: pnpm release -- --promote ${tag}`);
      return;
    }

    const run = findReleaseWorkflowRun(rootDir, tag, {
      dispatchedOnMain,
      sinceMs: dispatchStartedMs,
    });
    if (!run) {
      console.log(`\nPush succeeded, but could not locate workflow run for ${tag} yet.`);
      console.log(`Check status: gh run list --workflow=release.yml --limit 3`);
      return;
    }

    console.log(`\nWatching Release workflow run ${run.databaseId}: ${run.url}`);
    runInherit("gh", ["run", "watch", String(run.databaseId), "--exit-status"], rootDir);

    if (!opts.noPublish) {
      promoteDraftToLatest(rootDir, tag, { force: opts.force });
    }
  } else {
    console.log(`\nCreated local commit and tag ${tag}. Push with: git push --atomic origin ${branch} ${tag}`);
  }
}

const isDirectRun =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(`\nRelease failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
