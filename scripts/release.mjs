#!/usr/bin/env node
/**
 * PRAgent automated release script.
 *
 * Keeps package.json, src-tauri/Cargo.toml, src-tauri/tauri.conf.json, and
 * src-tauri/Cargo.lock synchronized, runs the full frontend + Rust verification
 * gate matching .github/workflows/ci.yml, commits, creates an annotated vX.Y.Z
 * tag, pushes to origin and watches Windows or the entire release workflow.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseReleaseMessage } from "./releaseNotes.mjs";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/**
 * Written into the annotated tag message by `--no-publish` so the tag-push
 * fallback workflow keeps the GitHub Release as Draft even when the explicit
 * `workflow_dispatch` request fails or registers late. GitHub renders this
 * HTML comment invisibly in the release body.
 */
export const NO_PUBLISH_TAG_MARKER = "<!-- pragent-release:publish=false -->";

export const REQUIRED_RELEASE_PLATFORMS = Object.freeze([
  "windows-x86_64", "linux-x86_64",
  // GitHub Actions 额度恢复后，取消下一行的注释即可恢复两种 macOS 架构。
  // "darwin-aarch64", "darwin-x86_64",
]);

export function requiredReleasePlatforms() {
  return [...REQUIRED_RELEASE_PLATFORMS];
}

export function cliAssetName(key) {
  return `pragent-cli-${key}${key.startsWith("windows-") ? ".exe" : ""}`;
}

/** SHA-256 manifest uploaded alongside every release asset set. */
export const RELEASE_CHECKSUM_ASSET = "SHA256SUMS.txt";

/**
 * GraphQL query for GitHub's actual Latest release. `latestRelease` is the
 * release GitHub itself designates as Latest (same as the REST
 * `/releases/latest` endpoint); it is not the first row of a creation-time
 * release list and excludes drafts/prereleases.
 */
const LATEST_RELEASE_QUERY =
  "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { latestRelease { tagName isDraft } } }";

/** Expected installer/updater artifact shape for each matrix target. */
const PLATFORM_ASSET_CHECKS = Object.freeze({
  "windows-x86_64": {
    description: "Windows x64 .exe/.msi installer",
    test: (name) =>
      !name.startsWith("pragent-cli-") && /\.(exe|msi)$/i.test(name) &&
      /(?:^|[_.-])(?:x64|x86_64)(?:[_.-]|$)/i.test(name),
  },
  "darwin-aarch64": {
    description: "macOS aarch64 .app.tar.gz/.dmg bundle",
    test: (name) => /aarch64[^/]*\.(?:app\.tar\.gz|dmg)$/i.test(name),
  },
  "darwin-x86_64": {
    description: "macOS x86_64 .app.tar.gz/.dmg bundle",
    test: (name) =>
      /(?:^|[_.-])(?:x64|x86_64)[^/]*\.(?:app\.tar\.gz|dmg)$/i.test(name),
  },
  "linux-x86_64": {
    description: "Linux x86_64 .AppImage/.deb bundle",
    test: (name) =>
      /(?:^|[_.-])(?:amd64|x86_64)[^/]*\.(?:AppImage|deb)$/i.test(name),
  },
});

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
    waitAll: false,
    promoteTag: "",
    verifyTag: "",
    force: false,
    message: "",
    help: false,
  };
  let targetSeen = false;
  let verifyPublishedTag = "";
  let releaseStateTag = "";
  let formatNotesTag = "";
  let verifyTagSourceTag = "";
  let writeChecksumsDir = "";
  let verifyChecksumsDir = "";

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
    if (arg === "--macos") continue; // Compatibility with older release commands.
    if (arg === "--wait-all") {
      opts.waitAll = true;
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
    if (arg === "--verify-assets") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --verify-assets (e.g. --verify-assets v0.3.7)");
      }
      opts.verifyTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--verify-assets=")) {
      opts.verifyTag = normalizeTagName(arg.slice("--verify-assets=".length));
      continue;
    }
    if (arg === "--write-checksums") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing directory after --write-checksums");
      writeChecksumsDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--write-checksums=")) {
      writeChecksumsDir = arg.slice("--write-checksums=".length);
      if (!writeChecksumsDir) throw new Error("Missing directory after --write-checksums");
      continue;
    }
    if (arg === "--verify-checksums") {
      const next = argv[i + 1];
      if (!next) throw new Error("Missing directory after --verify-checksums");
      verifyChecksumsDir = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--verify-checksums=")) {
      verifyChecksumsDir = arg.slice("--verify-checksums=".length);
      if (!verifyChecksumsDir) throw new Error("Missing directory after --verify-checksums");
      continue;
    }
    if (arg === "--verify-published") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --verify-published (e.g. --verify-published v0.3.7)");
      }
      verifyPublishedTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--verify-published=")) {
      verifyPublishedTag = normalizeTagName(arg.slice("--verify-published=".length));
      continue;
    }
    if (arg === "--release-state") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --release-state (e.g. --release-state v0.3.7)");
      }
      releaseStateTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--release-state=")) {
      releaseStateTag = normalizeTagName(arg.slice("--release-state=".length));
      continue;
    }
    if (arg === "--format-release-notes") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --format-release-notes (e.g. --format-release-notes v0.3.7)");
      }
      formatNotesTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--format-release-notes=")) {
      formatNotesTag = normalizeTagName(arg.slice("--format-release-notes=".length));
      continue;
    }
    if (arg === "--verify-tag-source") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing tag after --verify-tag-source (e.g. --verify-tag-source v0.3.7)");
      }
      verifyTagSourceTag = normalizeTagName(next);
      i += 1;
      continue;
    }
    if (arg.startsWith("--verify-tag-source=")) {
      verifyTagSourceTag = normalizeTagName(arg.slice("--verify-tag-source=".length));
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

  // Keep the legacy default object shape unchanged for callers/tests; only add
  // these modes when explicitly requested.
  if (verifyPublishedTag) opts.verifyPublishedTag = verifyPublishedTag;
  if (releaseStateTag) opts.releaseStateTag = releaseStateTag;
  if (formatNotesTag) opts.formatNotesTag = formatNotesTag;
  if (verifyTagSourceTag) opts.verifyTagSourceTag = verifyTagSourceTag;
  if (writeChecksumsDir) opts.writeChecksumsDir = writeChecksumsDir;
  if (verifyChecksumsDir) opts.verifyChecksumsDir = verifyChecksumsDir;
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
 * Parses `X.Y.Z` / `vX.Y.Z` into numeric components, or returns null.
 */
export function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw ?? "").trim());
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

/**
 * Numeric semantic-version comparison (not lexicographic), e.g.
 * 0.4.9 < 0.4.10 and v0.4.10 == 0.4.10.
 */
export function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    throw new Error(`Cannot compare invalid semantic versions: "${a}" vs "${b}".`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/**
 * Rejects promoting a tag that would move Latest backwards.
 */
export function assertPromotionForward(tag, latestPublishedTag) {
  const normalized = normalizeTagName(tag);
  if (!latestPublishedTag) return normalized;
  const latest = normalizeTagName(latestPublishedTag);
  if (compareSemver(normalized, latest) < 0) {
    throw new Error(
      `Refusing to promote ${normalized}: ${latest} is already the latest published release.`
    );
  }
  return normalized;
}

/**
 * Confirms the checked-out source manifests match the release tag. Kept pure so
 * the CI provenance check is covered without touching git or GitHub.
 */
export function assertManifestVersionMatchesTag({ tag, pkgVersion, cargoVersion, tauriVersion }) {
  const normalized = normalizeTagName(tag);
  const expected = normalized.slice(1);
  const manifests = {
    "package.json": String(pkgVersion ?? "").trim(),
    "src-tauri/Cargo.toml": String(cargoVersion ?? "").trim(),
    "src-tauri/tauri.conf.json": String(tauriVersion ?? "").trim(),
  };
  for (const [file, version] of Object.entries(manifests)) {
    if (version !== expected) {
      throw new Error(
        `Tag ${normalized} expects version ${expected}, but ${file} declares ${
          version || "(missing)"
        }.`
      );
    }
  }
  return normalized;
}

/**
 * Parses the GraphQL response for GitHub's actual Latest release. Returns null
 * only when GitHub explicitly reports that no published release exists; any
 * malformed response or GraphQL error throws so callers fail closed.
 */
export function parseLatestReleaseTagResponse(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      "GitHub returned invalid JSON while querying the latest release; refusing to skip release ordering. " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error(
      "GitHub returned an invalid latest-release payload; refusing to skip release ordering."
    );
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const message = payload.errors
      .map((error) => (error && typeof error.message === "string" ? error.message : ""))
      .filter(Boolean)
      .join("; ");
    throw new Error(
      `GitHub GraphQL error while querying the latest release: ${message || "unknown error"}`
    );
  }

  const repository = payload.data?.repository;
  if (!repository || typeof repository !== "object" || Array.isArray(repository)) {
    throw new Error(
      "GitHub latest-release response is missing data.repository; refusing to skip release ordering."
    );
  }

  const latestRelease = repository.latestRelease;
  if (latestRelease === null) return null;
  if (latestRelease === undefined) {
    throw new Error(
      "GitHub latest-release response omitted latestRelease; refusing to treat a missing field as no release."
    );
  }
  if (typeof latestRelease !== "object" || Array.isArray(latestRelease)) {
    throw new Error("GitHub returned an invalid latestRelease object; refusing to skip release ordering.");
  }
  if (latestRelease.isDraft === true) {
    throw new Error("GitHub reported a Draft release as Latest; refusing to continue.");
  }
  const tag = typeof latestRelease.tagName === "string" ? latestRelease.tagName.trim() : "";
  if (!tag) {
    throw new Error("GitHub latest-release response has no tagName; refusing to skip release ordering.");
  }
  return tag;
}

/**
 * Confirms that a promoted release is published and is the actual GitHub
 * Latest. Any mismatch makes the release command exit non-zero.
 */
export function assertPublishedAsLatest({ tag, release, latestTag }) {
  const normalized = normalizeTagName(tag);
  if (!release || typeof release !== "object" || Array.isArray(release)) {
    throw new Error(`Could not read release ${normalized} after promotion.`);
  }
  if (release.isDraft !== false) {
    throw new Error(`Release ${normalized} is still a Draft after promotion.`);
  }
  if (release.isPrerelease) {
    throw new Error(`Release ${normalized} is still a prerelease after promotion.`);
  }
  if (typeof release.tagName !== "string" || release.tagName.trim() === "") {
    throw new Error(`Release ${normalized} did not report a tagName after promotion.`);
  }
  const reported = normalizeTagName(release.tagName);
  if (reported !== normalized) {
    throw new Error(`Release ${normalized} resolved to unexpected tag ${reported}.`);
  }
  if (!latestTag) {
    throw new Error(`GitHub did not report a latest release after promoting ${normalized}.`);
  }
  if (compareSemver(latestTag, normalized) !== 0) {
    throw new Error(
      `Promotion did not make ${normalized} the actual Latest (GitHub latest is ${latestTag}).`
    );
  }
  return normalized;
}

/**
 * Bounded polling for the post-promotion state. Retries transient GitHub lag or
 * API errors, then fails with the last error so the caller exits non-zero.
 */
export function pollPublishedState({ tag, attempts = 5, delayMs = 2000, read, wait = sleepSync }) {
  const normalized = normalizeTagName(tag);
  if (typeof read !== "function") {
    throw new Error("pollPublishedState requires a read callback.");
  }
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const state = read();
      assertPublishedAsLatest({ tag: normalized, release: state?.release, latestTag: state?.latestTag });
      return normalized;
    } catch (err) {
      lastError = err;
      if (attempt < attempts - 1) wait(delayMs);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Release ${normalized} was not confirmed as published Latest.`);
}

/**
 * Builds the annotated tag message. `--no-publish` appends a machine-readable
 * marker consumed by the tag-push workflow trigger.
 */
export function buildReleaseTagMessage({ tag, notes = "", noPublish = false }) {
  const normalized = normalizeTagName(tag);
  const base = notes.trim() ? notes.trim() : `Release ${normalized}`;
  const markers = [];
  if (noPublish) markers.push(NO_PUBLISH_TAG_MARKER);
  return markers.length > 0 ? `${base}\n\n${markers.join("\n")}` : base;
}

/**
 * True when an annotated tag was created with `--no-publish`.
 */
export function isNoPublishTagMessage(message) {
  return String(message ?? "").includes(NO_PUBLISH_TAG_MARKER);
}

/**
 * Cross-platform release-body extraction shared by the workflow. Chooses the
 * annotated tag message unless it is empty or the default `Release vX.Y.Z`,
 * strips a leading `Release vX.Y.Z:` prefix and the no-publish marker, trims
 * trailing whitespace, collapses blank runs, and falls back to a default body.
 */
export function formatReleaseBody({ tag, tagContents = "", commitBody = "" }) {
  const normalized = normalizeTagName(tag);
  const normalizeEol = (text) => String(text ?? "").replace(/\r\n?/gu, "\n");

  let raw = normalizeEol(tagContents).trim();
  const firstLine = raw.split("\n")[0]?.trim() ?? "";
  if (!raw || firstLine === `Release ${normalized}`) {
    raw = normalizeEol(commitBody);
  }

  const lines = raw.split("\n");
  if (lines.length > 0) {
    lines[0] = lines[0].replace(/^Release v?\d+\.\d+\.\d+:\s*/u, "");
  }

  const cleaned = [];
  for (const line of lines) {
    if (/pragent-release:(?:publish=false|macos=true)/u.test(line)) continue;
    cleaned.push(line.replace(/[ \t]+$/u, ""));
  }

  const collapsed = [];
  for (const line of cleaned) {
    if (line === "" && collapsed[collapsed.length - 1] === "") continue;
    collapsed.push(line);
  }
  while (collapsed.length > 0 && collapsed[0].trim() === "") collapsed.shift();
  while (collapsed.length > 0 && collapsed[collapsed.length - 1].trim() === "") {
    collapsed.pop();
  }

  const body = collapsed.join("\n");
  return body.trim() ? body : `PRAgent ${normalized} 更新`;
}

/**
 * `gh workflow run` arguments for the release workflow. The `publish` input is
 * explicit so the dispatched run keeps Draft when `--no-publish` was passed.
 */
export function buildReleaseDispatchArgs(branch, tag, { publish = true } = {}) {
  const args = [
    "workflow",
    "run",
    "release.yml",
    "--ref",
    branch,
    "-f",
    `tag=${normalizeTagName(tag)}`,
    "-f",
    `publish=${publish ? "true" : "false"}`,
  ];
  return args;
}

/**
 * Wait mode must fail loudly (non-zero exit) instead of silently succeeding
 * when the triggered workflow run cannot be located.
 */
export function assertReleaseWorkflowRunFound(run, tag) {
  if (!run) {
    throw new Error(
      `Push succeeded, but no release.yml workflow run was found for ${tag}. ` +
        "Check `gh run list --workflow=release.yml --limit 5` before re-running the wait step."
    );
  }
  return run;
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
  const current = `${major}.${minor}.${patch}`;
  if (compareSemver(next, current) <= 0) {
    throw new Error(`Target version ${next} must be greater than current version ${current}.`);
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

function assetBasename(rawUrl) {
  try {
    return decodeURIComponent(new URL(rawUrl).pathname.split("/").pop() || "");
  } catch {
    return String(rawUrl).split("/").pop()?.split("?")[0] ?? "";
  }
}

const SHA256_LINE_RE = /^([0-9a-fA-F]{64})  (.+)$/;

/**
 * Parses sha256sum-compatible manifest text into a filename -> lowercase hash map.
 * Rejects path separators, duplicates, self-references and malformed lines so a
 * truncated or hand-edited checksum file cannot pass as a release gate.
 */
export function parseSha256Manifest(text) {
  const entries = new Map();
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const match = SHA256_LINE_RE.exec(line);
    if (!match) {
      throw new Error(`SHA256SUMS.txt line ${i + 1} is not a valid SHA-256 entry.`);
    }
    const hash = match[1].toLowerCase();
    const name = match[2];
    if (
      name === "." ||
      name === ".." ||
      name.includes("/") ||
      name.includes("\\") ||
      name === RELEASE_CHECKSUM_ASSET
    ) {
      throw new Error(`SHA256SUMS.txt line ${i + 1} has an invalid asset name "${name}".`);
    }
    if (entries.has(name)) {
      throw new Error(`SHA256SUMS.txt contains duplicate entry for "${name}".`);
    }
    entries.set(name, hash);
  }
  if (entries.size === 0) {
    throw new Error("SHA256SUMS.txt is empty.");
  }
  return entries;
}

/** Formats checksum entries in deterministic filename order. */
export function formatSha256Manifest(entries) {
  const map = entries instanceof Map ? entries : new Map(entries.map((entry) => [entry.name, entry.hash]));
  const lines = [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, hash]) => `${String(hash).toLowerCase()}  ${name}`);
  return `${lines.join("\n")}\n`;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function listChecksumDirectoryFiles(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== RELEASE_CHECKSUM_ASSET)
    .map((entry) => entry.name)
    .sort();
}

/** Hashes every file in a directory (excluding SHA256SUMS.txt) and writes the manifest. */
export async function writeSha256Manifest(directory) {
  const dir = path.resolve(directory);
  const names = listChecksumDirectoryFiles(dir);
  if (names.length === 0) {
    throw new Error(`No release assets found in ${dir}.`);
  }
  const entries = new Map();
  for (const name of names) {
    entries.set(name, await sha256File(path.join(dir, name)));
  }
  const manifestPath = path.join(dir, RELEASE_CHECKSUM_ASSET);
  fs.writeFileSync(manifestPath, formatSha256Manifest(entries), "utf8");
  return { manifestPath, entries };
}

/** Recomputes every file hash and verifies the manifest covers the directory exactly. */
export async function verifySha256ManifestDirectory(directory) {
  const dir = path.resolve(directory);
  const manifestPath = path.join(dir, RELEASE_CHECKSUM_ASSET);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing ${RELEASE_CHECKSUM_ASSET} in ${dir}.`);
  }
  const entries = parseSha256Manifest(fs.readFileSync(manifestPath, "utf8"));
  const names = listChecksumDirectoryFiles(dir);
  const unlisted = names.filter((name) => !entries.has(name));
  if (unlisted.length > 0) {
    throw new Error(`Unlisted release asset(s) in ${dir}: ${unlisted.join(", ")}.`);
  }
  const missing = [...entries.keys()].filter((name) => !names.includes(name));
  if (missing.length > 0) {
    throw new Error(`Missing release asset(s) listed in ${RELEASE_CHECKSUM_ASSET}: ${missing.join(", ")}.`);
  }
  for (const [name, expected] of entries) {
    const actual = await sha256File(path.join(dir, name));
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for "${name}": expected ${expected}, got ${actual}.`);
    }
  }
  return { manifestPath, entries };
}

/** Validates that the uploaded SHA256SUMS.txt covers the release asset set exactly. */
export function validateReleaseChecksumManifest({ tag, assetNames, manifestText }) {
  const normalizedTag = normalizeTagName(tag);
  if (typeof manifestText !== "string" || !manifestText.trim()) {
    throw new Error(`Release ${normalizedTag} has an unreadable ${RELEASE_CHECKSUM_ASSET} checksum manifest.`);
  }
  const entries = parseSha256Manifest(manifestText);
  const releaseAssets = new Set(Array.isArray(assetNames) ? assetNames : []);
  const extra = [...entries.keys()].filter((name) => !releaseAssets.has(name));
  if (extra.length > 0) {
    throw new Error(
      `Release ${normalizedTag} checksum manifest lists un-uploaded asset(s): ${extra.join(", ")}.`
    );
  }
  const missing = [...releaseAssets].filter(
    (name) => name !== RELEASE_CHECKSUM_ASSET && !entries.has(name)
  );
  if (missing.length > 0) {
    throw new Error(
      `Release ${normalizedTag} checksum manifest is missing uploaded asset(s): ${missing.join(", ")}.`
    );
  }
  return { assets: [...entries.keys()].sort(), count: entries.size };
}

/**
 * Validates a release before it becomes Latest: latest.json must exist, declare
 * the release version, carry all required platform/arch entries with signatures
 * for every enabled target. Each
 * referenced asset plus an installer for every target must be uploaded, and
 * SHA256SUMS.txt must cover every uploaded release asset.
 */
export function validateReleaseAssetSet({ tag, assetNames, updaterManifest, checksumManifest }) {
  const normalizedTag = normalizeTagName(tag);
  const version = normalizedTag.slice(1);
  const names = Array.isArray(assetNames)
    ? assetNames.filter((name) => typeof name === "string" && name.length > 0)
    : [];
  const assetSet = new Set(names);

  if (names.length === 0) {
    throw new Error(`Release ${normalizedTag} has no uploaded assets; refusing to publish an empty release.`);
  }
  if (!assetSet.has("latest.json")) {
    throw new Error(
      `Release ${normalizedTag} is missing updater manifest latest.json (found: ${names.join(", ")}).`
    );
  }
  if (!assetSet.has(RELEASE_CHECKSUM_ASSET)) {
    throw new Error(
      `Release ${normalizedTag} is missing SHA-256 checksum manifest ${RELEASE_CHECKSUM_ASSET} (found: ${names.join(", ")}).`
    );
  }
  if (!updaterManifest || typeof updaterManifest !== "object" || Array.isArray(updaterManifest)) {
    throw new Error(`Release ${normalizedTag} has an unreadable latest.json updater manifest.`);
  }

  const manifestVersion = String(updaterManifest.version ?? "")
    .replace(/^v/, "")
    .trim();
  if (manifestVersion !== version) {
    throw new Error(
      `latest.json declares version "${manifestVersion || "(missing)"}" but release tag is ${normalizedTag}.`
    );
  }

  const platforms = updaterManifest.platforms;
  if (!platforms || typeof platforms !== "object" || Array.isArray(platforms)) {
    throw new Error(`latest.json for ${normalizedTag} has no "platforms" object.`);
  }
  const requiredPlatforms = requiredReleasePlatforms();
  const missingPlatforms = requiredPlatforms.filter((key) => !platforms[key]);
  if (missingPlatforms.length > 0) {
    throw new Error(
      `latest.json for ${normalizedTag} is missing platform entries: ${missingPlatforms.join(
        ", "
      )} (expected: ${requiredPlatforms.join(", ")}).`
    );
  }

  const problems = [];
  const claimedAssets = new Map();
  for (const key of requiredPlatforms) {
    const cli = cliAssetName(key);
    for (const name of [cli, `${cli}.sig`]) {
      if (!assetSet.has(name)) problems.push(`${key}: missing CLI asset ${name}`);
    }
    const entry = platforms[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      problems.push(`${key}: platform entry is not an object`);
      continue;
    }

    const url = typeof entry.url === "string" ? entry.url.trim() : "";
    const signature = typeof entry.signature === "string" ? entry.signature.trim() : "";
    if (!url) problems.push(`${key}: missing url`);
    if (!signature) problems.push(`${key}: missing signature`);
    if (!url) continue;

    const base = assetBasename(url);
    if (!base) {
      problems.push(`${key}: url does not name an asset`);
      continue;
    }
    if (!assetSet.has(base)) {
      problems.push(`${key}: referenced asset "${base}" is not uploaded`);
    }
    if (claimedAssets.has(base)) {
      problems.push(`${key}: reuses asset "${base}" already used by ${claimedAssets.get(base)}`);
    } else {
      claimedAssets.set(base, key);
    }

    const check = PLATFORM_ASSET_CHECKS[key];
    if (check && !check.test(base)) {
      problems.push(`${key}: asset "${base}" is not a ${check.description}`);
    }
  }

  if (problems.length > 0) {
    throw new Error(
      `Release ${normalizedTag} failed updater asset verification:\n- ${problems.join("\n- ")}`
    );
  }

  let checksumValidation;
  try {
    checksumValidation = validateReleaseChecksumManifest({
      tag: normalizedTag,
      assetNames: names,
      manifestText: checksumManifest,
    });
  } catch (err) {
    throw new Error(
      `Release ${normalizedTag} failed checksum manifest verification: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  return {
    version,
    platforms: [...requiredPlatforms],
    assets: [...claimedAssets.keys()],
    checksums: checksumValidation.assets,
  };
}

/**
 * Decides whether a release already has a complete, valid asset set. Used by
 * the release workflow so a queued duplicate run (tag push + dispatch) skips a
 * second build only when the existing assets are known-good.
 */
export function classifyReleaseState({
  tag,
  releaseExists,
  assetNames = [],
  updaterManifest = null,
  checksumManifest = null,
}) {
  if (!releaseExists) return "missing";
  try {
    validateReleaseAssetSet({ tag, assetNames, updaterManifest, checksumManifest });
    return "complete";
  } catch {
    return "incomplete";
  }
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
  --no-wait              Return immediately after pushing and dispatching
  --no-publish           Build and upload, but keep the GitHub Release as Draft in both dispatch and tag-push fallback paths
  --wait-all             Wait for all platforms and GitHub Latest (default: Windows ready)
  --promote <tag>        Promote an existing GitHub Draft Release (vX.Y.Z) to Latest after checking assets
  --verify-assets <tag>  Verify latest.json, SHA256SUMS.txt and required platform assets (${requiredReleasePlatforms().join(", ")}), then exit
  --verify-published <tag>  Verify a release is published and is GitHub's actual Latest, then exit
  --release-state <tag>  Report whether a release is missing/incomplete/complete, then exit
  --format-release-notes <tag>  Print cleaned release body from the tag or commit, then exit
  --verify-tag-source <tag>  Verify manifests match the tag and the commit is in main/master history
  --write-checksums <dir>  Write SHA256SUMS.txt for every release asset in a directory
  --verify-checksums <dir>  Verify SHA256SUMS.txt against every release asset in a directory
  --force                Allow promoting despite missing latest.json/checksums/assets (release ordering is always enforced)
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
  5. Publishes verified platforms independently. Returns when Windows is ready.
     --wait-all waits for the complete release. --no-publish waits for the draft.
     The workflow creates the release and promotes it to Latest after all enabled builds.`);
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

const INVALID_RUN_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "startup_failure",
  "timed_out",
  "action_required",
  "skipped",
]);

function isUsableWorkflowRun(run) {
  return !(run?.status === "completed" && INVALID_RUN_CONCLUSIONS.has(run.conclusion));
}

/**
 * Chooses the run to watch. A matching dispatched run always wins, even when
 * `gh workflow run` reported an error, because the run may still have been
 * created. Skipped/startup_failure push runs are never selected; a failed
 * dispatch is returned only as a last resort so its failure is surfaced.
 */
export function selectReleaseWorkflowRun(runs, { tag, sinceMs = 0, includePush = true } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const cutoff = sinceMs - 60_000;
  const dispatchRuns = list.filter(
    (run) =>
      run?.event === "workflow_dispatch" &&
      run.displayTitle === `Release ${tag}` &&
      Date.parse(run.createdAt) >= cutoff
  );
  const usableDispatch = dispatchRuns.find(isUsableWorkflowRun);
  if (usableDispatch) return usableDispatch;

  if (includePush) {
    const pushRuns = list.filter(
      (run) => run?.headBranch === tag && (run.event === "push" || run.event === undefined)
    );
    const usablePush = pushRuns.find(isUsableWorkflowRun);
    if (usablePush) return usablePush;
  }

  const failedDispatch = dispatchRuns.find(
    (run) => typeof run.conclusion === "string" && run.conclusion !== "skipped"
  );
  if (failedDispatch && includePush) return failedDispatch;

  return null;
}

export function windowsWaitState(run) {
  if (run.status === "completed") return "finished";
  const job = run.jobs.find(job => job.name === "Build & Publish (windows-x86_64)");
  if (job?.conclusion === "success") return "ready";
  if (job?.conclusion && INVALID_RUN_CONCLUSIONS.has(job.conclusion)) return "failed";
  return "waiting";
}

function waitForWindows(rootDir, run, tag) {
  for (;;) {
    const state = windowsWaitState(JSON.parse(runCapture("gh", [
      "run", "view", String(run.databaseId), "--json", "status,jobs",
    ], rootDir)));
    if (state === "finished") return false;
    if (state === "failed") throw new Error(`Windows release failed: ${run.url}`);
    if (state === "ready") {
      const manifest = JSON.parse(fetchReleaseTextFile(rootDir, "updater", "windows-x86_64.json"));
      if (manifest.version !== tag.slice(1) || !manifest.platforms?.["windows-x86_64"]?.signature) {
        throw new Error(`Windows channel does not advertise ${tag}. Check ${run.url}`);
      }
      console.log(`Windows x64 ${tag} is ready. Other platforms and Latest continue at ${run.url}`);
      console.log(`Windows installer for clients using the old updater: ${manifest.platforms["windows-x86_64-nsis"].url}`);
      return true;
    }
    sleepSync(10000);
  }
}

function findReleaseWorkflowRun(rootDir, tag, { sinceMs = 0 } = {}) {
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
    // Give the paired dispatch a short grace window before trusting a queued
    // push run, which may itself be skipped by the workflow dedupe.
    const match = selectReleaseWorkflowRun(runs, {
      tag,
      sinceMs,
      includePush: attempt >= 5,
    });
    if (match) return match;
    if (attempt < 14) {
      sleepSync(2000);
    }
  }
  return null;
}

export function getLatestPublishedReleaseTag(rootDir) {
  let nameWithOwner;
  try {
    nameWithOwner = runCapture(
      "gh",
      ["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"],
      rootDir
    );
  } catch (err) {
    throw new Error(
      "Could not resolve the repository while querying GitHub Latest; refusing to skip release ordering. " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }

  const [owner, name] = nameWithOwner.split("/");
  if (!owner || !name) {
    throw new Error(
      `Could not parse repository name "${nameWithOwner}" while querying GitHub Latest; refusing to skip release ordering.`
    );
  }

  let raw;
  try {
    raw = runCapture(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `query=${LATEST_RELEASE_QUERY}`,
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
      ],
      rootDir
    );
  } catch (err) {
    throw new Error(
      "Could not query GitHub's actual latest release; refusing to skip release ordering. " +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }

  const latest = parseLatestReleaseTagResponse(raw);
  if (latest && !parseSemver(latest)) {
    throw new Error(
      `GitHub Latest is "${latest}", which is not a semantic version; cannot verify release ordering.`
    );
  }
  return latest;
}

function fetchRelease(rootDir, tag) {
  const raw = runCapture(
    "gh",
    ["release", "view", tag, "--json", "isDraft,isPrerelease,createdAt,body,tagName,url,assets"],
    rootDir
  );
  const rel = JSON.parse(raw);
  return {
    rel,
    assetNames: Array.isArray(rel.assets) ? rel.assets.map((asset) => asset.name) : [],
  };
}

/**
 * Like fetchRelease, but returns null only when GitHub explicitly says the
 * release does not exist. Other API/network failures are surfaced.
 */
export function fetchReleaseIfExists(rootDir, tag) {
  const res = spawnSync(
    "gh",
    ["release", "view", tag, "--json", "isDraft,isPrerelease,createdAt,body,tagName,url,assets"],
    { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  if (res.error) {
    throw new Error(`Could not query release ${tag}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const stderr = String(res.stderr ?? "");
    if (/release not found|HTTP 404|Not Found/i.test(stderr)) return null;
    throw new Error(
      `Could not query release ${tag}: ${stderr.trim() || `gh exited ${res.status ?? "signal"}`}`
    );
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    throw new Error(
      `GitHub returned invalid JSON for release ${tag}: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function fetchReleaseTextFile(rootDir, tag, fileName) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pragent-release-"));
  try {
    try {
      runCapture(
        "gh",
        ["release", "download", tag, "--pattern", fileName, "--dir", tempDir],
        rootDir
      );
    } catch (err) {
      throw new Error(
        `Could not download ${fileName} from release ${tag}: ` +
          `${err instanceof Error ? err.message : String(err)}`
      );
    }

    const filePath = path.join(tempDir, fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Release ${tag} did not provide ${fileName} for download.`);
    }
    return fs.readFileSync(filePath, "utf8");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function fetchUpdaterManifest(rootDir, tag) {
  const text = fetchReleaseTextFile(rootDir, tag, "latest.json");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `latest.json in release ${tag} is not valid JSON: ` +
        `${err instanceof Error ? err.message : String(err)}`
    );
  }
}

// Compare the manifest with the current uploads immediately before promotion,
// including the case where a draft was left for later manual publication.
export function verifyUploadedDigests(assets, checksumManifest) {
  const entries = parseSha256Manifest(checksumManifest);
  for (const asset of assets) {
    if (asset.name === RELEASE_CHECKSUM_ASSET) continue;
    const hash = entries.get(asset.name);
    if (!hash || asset.state !== "uploaded" || !asset.size || asset.digest !== `sha256:${hash}`) {
      throw new Error(`Missing upload or SHA-256 mismatch for ${asset.name}`);
    }
  }
}

function fetchChecksumManifest(rootDir, tag) {
  return fetchReleaseTextFile(rootDir, tag, RELEASE_CHECKSUM_ASSET);
}

/**
 * Downloads and verifies latest.json and the required platform artifacts for a
 * release. Used both by `--promote` and by the CI publish job.
 */
function verifyReleaseAssets(
  rootDir,
  tag,
  { force = false, release = null, assetNames = null } = {}
) {
  const normalizedTag = normalizeTagName(tag);

  // Even --force may skip the asset completeness check, never release ordering.
  assertPromotionForward(normalizedTag, getLatestPublishedReleaseTag(rootDir));

  if (force) {
    console.warn(
      `\nWARNING: --force skips latest.json, ${RELEASE_CHECKSUM_ASSET} and platform asset verification for ${normalizedTag}.`
    );
    return { rel: release, assetNames };
  }

  const fetched =
    release && Array.isArray(assetNames)
      ? { rel: release, assetNames }
      : fetchRelease(rootDir, normalizedTag);
  const updaterManifest = fetchUpdaterManifest(rootDir, normalizedTag);
  const checksumManifest = fetchChecksumManifest(rootDir, normalizedTag);
  verifyUploadedDigests(fetched.rel.assets, checksumManifest);
  const validation = validateReleaseAssetSet({
    tag: normalizedTag,
    assetNames: fetched.assetNames,
    updaterManifest,
    checksumManifest,
  });

  console.log(
    `\nVerified ${normalizedTag}: latest.json declares ${validation.platforms.length} platform(s), all referenced assets are uploaded, and ${RELEASE_CHECKSUM_ASSET} covers ${validation.checksums.length} asset(s).`
  );
  return { ...fetched, updaterManifest, checksumManifest, validation };
}

/**
 * Verifies that a release is published and is GitHub's actual Latest. Used by
 * the CI publish job after `gh release edit` so a stale/incorrect promotion
 * fails the workflow instead of silently moving Latest to the wrong tag.
 */
function readPublishedState(rootDir, tag) {
  const { rel } = fetchRelease(rootDir, tag);
  const latestTag = getLatestPublishedReleaseTag(rootDir);
  return { release: rel, latestTag };
}

function verifyPublishedState(rootDir, tag) {
  const normalizedTag = normalizeTagName(tag);
  pollPublishedState({
    tag: normalizedTag,
    read: () => readPublishedState(rootDir, normalizedTag),
  });
  console.log(`\nVerified ${normalizedTag}: published and GitHub reports it as Latest.`);
}

/**
 * Classifies whether an existing release already has a complete asset set.
 * Returns missing/incomplete/complete without ordering checks; the publish
 * path still enforces ordering before promoting.
 */
function readReleaseState(rootDir, tag) {
  const normalizedTag = normalizeTagName(tag);
  const rel = fetchReleaseIfExists(rootDir, normalizedTag);
  if (!rel) return "missing";
  const assetNames = Array.isArray(rel.assets) ? rel.assets.map((asset) => asset.name) : [];
  let updaterManifest = null;
  try {
    updaterManifest = fetchUpdaterManifest(rootDir, normalizedTag);
  } catch {
    updaterManifest = null;
  }
  let checksumManifest = null;
  try {
    checksumManifest = fetchChecksumManifest(rootDir, normalizedTag);
  } catch {
    checksumManifest = null;
  }
  return classifyReleaseState({
    tag: normalizedTag,
    releaseExists: true,
    assetNames,
    updaterManifest,
    checksumManifest,
  });
}

function gitRefCommit(rootDir, ref) {
  const res = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
    cwd: rootDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) {
    throw new Error(`Could not run git rev-parse for ${ref}: ${res.error.message}`);
  }
  return res.status === 0 ? String(res.stdout ?? "").trim() : null;
}

function assertTagCommitOnMainHistory(rootDir, tag) {
  const tagCommit = gitRefCommit(rootDir, `refs/tags/${tag}`);
  if (!tagCommit) {
    throw new Error(`Tag ${tag} is not present in the checkout.`);
  }

  const bases = ["origin/main", "origin/master", "main", "master"]
    .map((ref) => ({ ref, commit: gitRefCommit(rootDir, ref) }))
    .filter((entry) => entry.commit);
  if (bases.length === 0) {
    throw new Error("No main/master ref is available to verify the tag commit history.");
  }

  const failures = [];
  for (const base of bases) {
    const res = spawnSync("git", ["merge-base", "--is-ancestor", tagCommit, base.commit], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error) {
      throw new Error(`Could not compare ${tag} with ${base.ref}: ${res.error.message}`);
    }
    if (res.status === 0) return;
    if (res.status !== 1) failures.push(`${base.ref} exited ${res.status ?? "signal"}`);
  }

  if (failures.length > 0) {
    throw new Error(`Could not verify tag ancestry: ${failures.join("; ")}`);
  }
  throw new Error(`Tag ${tag} commit ${tagCommit.slice(0, 12)} is not in main/master history.`);
}

function verifyTagSource(rootDir, tag) {
  const normalizedTag = normalizeTagName(tag);
  const manifests = readCurrentVersions(rootDir);
  assertManifestVersionMatchesTag({
    tag: normalizedTag,
    pkgVersion: manifests.currentVersion,
    cargoVersion: manifests.currentVersion,
    tauriVersion: manifests.currentVersion,
  });
  assertTagCommitOnMainHistory(rootDir, normalizedTag);
  console.log(
    `\nVerified ${normalizedTag}: manifests match the tag and the commit is in main/master history.`
  );
}

function promoteDraftToLatest(rootDir, tag, { force = false } = {}) {
  const normalizedTag = normalizeTagName(tag);
  const latestPublishedTag = getLatestPublishedReleaseTag(rootDir);
  assertPromotionForward(normalizedTag, latestPublishedTag);

  const { rel, assetNames } = fetchRelease(rootDir, normalizedTag);

  if (
    !rel.isDraft &&
    latestPublishedTag &&
    compareSemver(latestPublishedTag, normalizedTag) === 0
  ) {
    assertPublishedAsLatest({ tag: normalizedTag, release: rel, latestTag: latestPublishedTag });
    console.log(`\nRelease ${normalizedTag} is already published as Latest: ${rel.url}`);
    return;
  }

  if (!force) {
    const updaterManifest = fetchUpdaterManifest(rootDir, normalizedTag);
    const checksumManifest = fetchChecksumManifest(rootDir, normalizedTag);
    verifyUploadedDigests(rel.assets, checksumManifest);
    validateReleaseAssetSet({
      tag: normalizedTag,
      assetNames,
      updaterManifest,
      checksumManifest,
    });
  } else {
    console.warn(
      `\nWARNING: --force skips latest.json, ${RELEASE_CHECKSUM_ASSET} and platform asset verification for ${normalizedTag}.`
    );
  }

  runInherit("gh", ["release", "edit", normalizedTag, "--draft=false", "--prerelease=false", "--latest"], rootDir);
  let after;
  pollPublishedState({
    tag: normalizedTag,
    read: () => {
      after = readPublishedState(rootDir, normalizedTag);
      return after;
    },
  });
  console.log(
    `\nPromoted ${normalizedTag} -> published=${!after.release.isDraft}, actual latest=${after.latestTag}, assets=${after.release.assets?.length ?? 0}`
  );
  console.log(`Release URL: ${after.release.url}`);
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

  if (opts.writeChecksumsDir) {
    const { manifestPath, entries } = await writeSha256Manifest(opts.writeChecksumsDir);
    console.log(`Wrote ${manifestPath} with ${entries.size} asset(s).`);
    return;
  }

  if (opts.verifyChecksumsDir) {
    const { manifestPath, entries } = await verifySha256ManifestDirectory(opts.verifyChecksumsDir);
    console.log(`Verified ${manifestPath} (${entries.size} asset(s)).`);
    return;
  }

  if (opts.promoteTag) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would verify assets and promote GitHub Draft Release ${opts.promoteTag} to Latest.`);
      return;
    }
    promoteDraftToLatest(rootDir, opts.promoteTag, { force: opts.force });
    if (!opts.force) {
      const { publishAllChannels } = await import("./platform-release.mjs");
      publishAllChannels(opts.promoteTag);
    }
    return;
  }

  if (opts.verifyTag) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would verify latest.json, ${RELEASE_CHECKSUM_ASSET} and platform assets for ${opts.verifyTag}.`);
      return;
    }
    verifyReleaseAssets(rootDir, opts.verifyTag, { force: opts.force });
    return;
  }

  if (opts.verifyPublishedTag) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would verify ${opts.verifyPublishedTag} is published and GitHub's actual Latest.`);
      return;
    }
    verifyPublishedState(rootDir, opts.verifyPublishedTag);
    return;
  }

  if (opts.releaseStateTag) {
    process.stdout.write(`${readReleaseState(rootDir, opts.releaseStateTag)}\n`);
    return;
  }

  if (opts.formatNotesTag) {
    const notesTag = normalizeTagName(opts.formatNotesTag);
    const tagContents = runCapture(
      "git",
      ["for-each-ref", `refs/tags/${notesTag}`, "--format=%(contents)"],
      rootDir
    );
    const commitBody = runCapture("git", ["log", "-1", "--format=%B", "HEAD"], rootDir);
    process.stdout.write(`${formatReleaseBody({ tag: notesTag, tagContents, commitBody })}\n`);
    return;
  }

  if (opts.verifyTagSourceTag) {
    if (opts.dryRun) {
      console.log(`[dry-run] Would verify ${opts.verifyTagSourceTag} manifests and main/master history.`);
      return;
    }
    verifyTagSource(rootDir, opts.verifyTagSourceTag);
    return;
  }

  const branch = ensureCleanPreconditions(rootDir);
  const manifests = readCurrentVersions(rootDir);
  const nextVersion = computeNextVersion(manifests.currentVersion, opts.target);
  const tag = `v${nextVersion}`;
  const { subject, body: commitBody, notes } = parseReleaseMessage(opts.message);
  const commitMsg = subject ? `Release ${tag}: ${subject}` : `Release ${tag}`;
  const tagMessage = buildReleaseTagMessage({
    tag,
    notes,
    noPublish: opts.noPublish,
  });

  assertTagAvailable(rootDir, tag, opts.noPush);

  const statusOutput = runCapture("git", ["status", "--short"], rootDir);
  console.log(`Branch:  ${branch}`);
  console.log(`Version: ${manifests.currentVersion} -> ${nextVersion} (tag: ${tag})`);
  console.log(`Targets: ${requiredReleasePlatforms().join(", ")}`);
  console.log(`Commit:  ${commitMsg}`);
  if (notes) {
    console.log(`Notes:   ${notes.split("\n").length} line(s) of Markdown`);
  }
  console.log(`Checks:  ${opts.skipChecks ? "SKIPPED (--skip-checks)" : "full frontend + Rust gate"}`);
  console.log(`Push:    ${opts.noPush ? "LOCAL ONLY (--no-push)" : `origin ${branch} ${tag}`}`);
  console.log(`Publish: ${opts.noPush ? "local only" : opts.noPublish ? "private draft" : "independent updates, then complete Latest"}`);
  if (!opts.noPush) {
    console.log(`Wait: ${opts.noWait ? "none" : opts.waitAll || opts.noPublish ? "all platforms" : "Windows x64"}`);
  }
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
  runInherit("git", ["tag", "-a", "--cleanup=verbatim", tag, "-m", tagMessage], rootDir);

  if (!opts.noPush) {
    runInherit("git", ["push", "--atomic", "origin", branch, tag], rootDir);
    const dispatchStartedMs = Date.now();
    try {
      runInherit(
        "gh",
        buildReleaseDispatchArgs(branch, tag, { publish: !opts.noPublish }),
        rootDir
      );
    } catch (err) {
      // The run may still exist even if this call reported an error; the wait
      // path always looks for a matching dispatch run first.
      console.warn(
        `\nNotice: could not dispatch release.yml on ${branch} (${err instanceof Error ? err.message : String(err)}); will still look for a dispatched run, then fall back to the tag push trigger.`
      );
    }
    if (opts.noWait) {
      if (opts.noPublish) {
        console.log(`\nPush succeeded. CI will build ${tag} and leave it as a Draft (--no-publish).`);
        console.log(`Check status: gh run list --workflow=release.yml --limit 3`);
        console.log(`Promote later with: pnpm release -- --promote ${tag}`);
      } else {
        console.log(`\nPush succeeded. CI will publish each ${tag} platform as it becomes ready.`);
        console.log(`Check status: gh run list --workflow=release.yml --limit 3`);
      }
      return;
    }

    const run = assertReleaseWorkflowRunFound(
      findReleaseWorkflowRun(rootDir, tag, {
        sinceMs: dispatchStartedMs,
      }),
      tag
    );

    console.log(`\nWatching Release workflow run ${run.databaseId}: ${run.url}`);
    if (!opts.noPublish && !opts.waitAll && waitForWindows(rootDir, run, tag)) return;
    runInherit("gh", ["run", "watch", String(run.databaseId), "--exit-status"], rootDir);

    if (opts.noPublish) {
      console.log(`\nRelease ${tag} build finished; leaving GitHub Release as Draft (--no-publish).`);
      console.log(`Promote later with: pnpm release -- --promote ${tag}`);
    } else {
      verifyPublishedState(rootDir, tag);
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
