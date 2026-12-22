// A versioned prerelease holds the signed binaries. The permanent updater
// prerelease holds only small, independent pointers to verified versions.
import { execFileSync } from "node:child_process";
import { createHash, verify } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertPromotionForward, cliAssetName, compareSemver, fetchReleaseIfExists, fetchReleaseTextFile,
  formatSha256Manifest, getLatestPublishedReleaseTag, normalizeTagName,
  RELEASE_CHECKSUM_ASSET, requiredReleasePlatforms, validateReleaseAssetSet,
} from "./release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const channelTag = "updater";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const gh = (...args) => execFileSync("gh", ["release", ...args], { cwd: root, stdio: "inherit" });
const view = tag => fetchReleaseIfExists(root, tag);
const read = (tag, name) => fetchReleaseTextFile(root, tag, name);

// First installer is the fallback for clients that don't specify a bundle type.
function desktopBundles(version, key) {
  const app = `PRAgent_${version}`;
  switch (key) {
    case "windows-x86_64": return { msi: `${app}_x64_en-US.msi`, nsis: `${app}_x64-setup.exe` };
    case "linux-x86_64": return {
      appimage: `${app}_amd64.AppImage`, deb: `${app}_amd64.deb`, rpm: `PRAgent-${version}-1.x86_64.rpm`,
    };
    case "darwin-aarch64": return { app: "PRAgent_aarch64.app.tar.gz", dmg: `${app}_aarch64.dmg` };
    case "darwin-x86_64": return { app: "PRAgent_x64.app.tar.gz", dmg: `${app}_x64.dmg` };
    default: throw new Error(`Unsupported updater target ${key}`);
  }
}

export function bundles(version, key) {
  return { ...desktopBundles(version, key), cli: cliAssetName(key) };
}

// A retry can reuse verified bytes on Linux without running native tools a
// second time. Record the checks alongside the existing per-file digests.
const codeSigning = {
  "windows-x86_64": "Authenticode with timestamp",
  "darwin-aarch64": "Developer ID with notarization",
  "darwin-x86_64": "Developer ID with notarization",
};

function verifyCodeSigning(key, directory, names) {
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, stdio: "inherit" });
  const file = type => path.join(directory, names[type]);
  if (key === "windows-x86_64") {
    run("pwsh", "-NoProfile", "-NonInteractive", "-File", "scripts/verify-windows-signing.ps1",
      file("msi"), file("nsis"), file("cli"));
  } else {
    run("bash", "scripts/verify-macos-signing.sh", file("app"), file("dmg"), file("cli"));
  }
}

// Tauri v2 signs the BLAKE2b digest using Minisign's ED format. Check both
// signatures with Node's Ed25519 implementation before uploading a bundle.
export function verifyBundle(bytes, signature, publicKey) {
  const lines = text => Buffer.from(text, "base64").toString("utf8").split(/\r?\n/);
  const pub = Buffer.from(lines(publicKey)[1] ?? "", "base64");
  const [, encoded, comment, global] = lines(signature);
  const packet = Buffer.from(encoded ?? "", "base64");
  if (pub.length !== 42 || packet.length !== 74 || packet.toString("ascii", 0, 2) !== "ED" ||
      !packet.subarray(2, 10).equals(pub.subarray(2, 10)) || !comment?.startsWith("trusted comment: ") || !global) {
    throw new Error("Invalid Tauri signature or signing key ID");
  }
  const key = { format: "jwk", key: { kty: "OKP", crv: "Ed25519", x: pub.subarray(10).toString("base64url") } };
  const sig = packet.subarray(10);
  const signedComment = Buffer.concat([sig, Buffer.from(comment.slice("trusted comment: ".length))]);
  if (!verify(null, createHash("blake2b512").update(bytes).digest(), key, sig) ||
      !verify(null, signedComment, key, Buffer.from(global, "base64"))) {
    throw new Error("Tauri signature verification failed");
  }
}

// Draft URLs can contain a temporary untagged ID. Downloads must always
// reference the final version tag rather than that ID or Latest.
function downloadUrl(rel, name) {
  const repo = rel.url.split("/releases/")[0];
  return `${repo}/releases/download/${rel.tagName}/${name}`;
}

export function stagePlatform(rel, key, paths, directory, publicKey) {
  const version = normalizeTagName(rel.tagName).slice(1);
  const sources = new Map(paths.map(file => [path.basename(file), file]));
  const platforms = {};
  const sha256sums = {};
  function stage(name, source) {
    const file = sources.get(source);
    if (!file) throw new Error(`Missing ${key} artifact ${source}`);
    const bytes = fs.readFileSync(file);
    if (!bytes.length) throw new Error(`Empty artifact ${source}`);
    fs.writeFileSync(path.join(directory, name), bytes);
    sha256sums[name] = sha256(bytes);
    return bytes;
  }
  for (const [type, name] of Object.entries(bundles(version, key))) {
    // Both macOS targets produce PRAgent.app.tar.gz on disk.
    const source = type === "app" ? "PRAgent.app.tar.gz" : name;
    const bytes = stage(name, source);
    if (type === "dmg") continue;
    const signature = stage(`${name}.sig`, `${source}.sig`).toString("utf8").trim();
    verifyBundle(bytes, signature, publicKey);
    // CLI 仅作为独立下载文件，不能作为桌面更新包。
    if (type === "cli") continue;
    const entry = { url: downloadUrl(rel, name), signature };
    platforms[key] ??= entry;
    platforms[`${key}-${type}`] = entry;
  }
  return { version, notes: rel.body, pub_date: rel.createdAt, platforms, sha256sums };
}

function checkDigest(rel, name, digest) {
  const asset = rel.assets.find(asset => asset.name === name);
  if (!asset || asset.state !== "uploaded" || !asset.size || !/^[a-f0-9]{64}$/.test(digest) ||
      asset.digest !== `sha256:${digest}`) {
    throw new Error(`${rel.tagName}: missing upload or SHA-256 mismatch for ${name}`);
  }
}

// A platform manifest is uploaded last. Its digests are also a receipt so a
// retry can resume after uploading, without rebuilding packages already in use.
export function validatePlatform(rel, key, manifest) {
  const version = normalizeTagName(rel.tagName).slice(1);
  if (manifest.version !== version) throw new Error(`Wrong ${key} version`);
  if (codeSigning[key] && manifest.codeSigning !== codeSigning[key]) {
    throw new Error(`${key}: missing ${codeSigning[key]} verification for ${rel.tagName}`);
  }
  const expected = new Set([key]);
  let first = true;
  for (const [type, name] of Object.entries(bundles(version, key))) {
    checkDigest(rel, name, manifest.sha256sums[name]);
    if (type === "dmg") continue;
    const sig = `${name}.sig`;
    checkDigest(rel, sig, manifest.sha256sums[sig]);
    if (type === "cli") continue;
    const entry = manifest.platforms[`${key}-${type}`];
    const url = downloadUrl(rel, name);
    if (entry?.url !== url || !entry.signature?.trim() ||
        (first && (manifest.platforms[key]?.url !== url || manifest.platforms[key].signature !== entry.signature))) {
      throw new Error(`Invalid ${key}-${type} updater entry`);
    }
    first = false;
    expected.add(`${key}-${type}`);
    if (!["", "\n", "\r\n"].some(end => sha256(entry.signature + end) === manifest.sha256sums[sig])) {
      throw new Error(`Signature mismatch for ${name}`);
    }
  }
  if (Object.keys(manifest.platforms).some(id => !expected.has(id))) throw new Error(`Unexpected target in ${key}`);
  return manifest;
}

export function channelNeedsUpload(current, next) {
  if (!current) return true;
  const order = compareSemver(next.version, current.version);
  if (order < 0) throw new Error(`Refusing to roll back ${current.version} to ${next.version}`);
  if (order === 0 && json(current) !== json(next)) throw new Error(`Conflicting manifest for ${next.version}`);
  return order > 0;
}

export function assemble(rel, manifests) {
  const platforms = {};
  for (const key of requiredReleasePlatforms()) {
    Object.assign(platforms, validatePlatform(rel, key, manifests[key]).platforms);
  }
  return { version: rel.tagName.slice(1), notes: rel.body, pub_date: rel.createdAt, platforms };
}

// The same release operations run against GitHub in Actions and an in-memory
// release store in the integration tests.
export function createPublisher({ gh, view, read, latestTag, verifySigning = verifyCodeSigning }) {
  function uploadText(tag, name, text) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pragent-manifest-"));
    try {
      const file = path.join(dir, name);
      fs.writeFileSync(file, text);
      gh("upload", tag, file, "--clobber");
      checkDigest(view(tag), name, sha256(text));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  function readPlatform(rel, key) {
    const name = `${key}.json`;
    const text = read(rel.tagName, name);
    checkDigest(rel, name, sha256(text));
    return validatePlatform(rel, key, JSON.parse(text));
  }

  // Check the native signing records against GitHub's current asset digests
  // before a manual promotion can change the draft's visibility.
  function verifySigningRecords(rel) {
    for (const key of requiredReleasePlatforms()) readPlatform(rel, key);
  }

  function ensureChannels() {
    const existing = view(channelTag);
    if (!existing) {
      gh("create", channelTag, "--prerelease", "--latest=false", "--title", "PRAgent 自动更新清单",
        "--notes", "供客户端按平台检查更新。手动安装请下载对应版本的安装包。");
    } else if (existing.isDraft || !existing.isPrerelease) {
      throw new Error("The updater tag must be a public prerelease");
    }
  }

  function publishChannel(key, manifest) {
    const name = `${key}.json`;
    const feed = view(channelTag);
    if (!feed?.isPrerelease || feed.isDraft) throw new Error("Missing public updater prerelease");
    const current = feed.assets.find(asset => asset.name === name && asset.state === "uploaded");
    // Upload the next pointer only after its assets are verified. GitHub may
    // leave an empty 'starter' asset if an earlier transfer was interrupted.
    if (current) {
      const text = read(channelTag, name);
      checkDigest(feed, name, sha256(text));
      if (!channelNeedsUpload(JSON.parse(text), manifest)) return;
    }
    uploadText(channelTag, name, json(manifest));
    console.log(`${key} ${manifest.version} available`);
  }

  // Manual --promote exposes a previously private draft only after all checks.
  function publishAllChannels(tag) {
    const rel = view(tag);
    if (!rel || rel.isDraft) throw new Error(`Cannot advertise private release ${tag}`);
    const entries = requiredReleasePlatforms().map(key => [key, readPlatform(rel, key)]);
    ensureChannels();
    for (const [key, manifest] of entries) publishChannel(key, manifest);
  }

  function prepare(tag, publish, notesFile) {
    assertPromotionForward(tag, latestTag());
    let rel = view(tag);
    if (publish) ensureChannels();
    if (!rel) {
      gh("create", tag, "--verify-tag", "--title", `PRAgent ${tag}`, "--notes-file", notesFile,
        "--latest=false", publish ? "--prerelease" : "--draft");
      rel = view(tag);
    }
    if (rel.isDraft === publish) throw new Error(`Release ${tag} visibility conflicts with publish intent`);
    const pending = [];
    for (const key of requiredReleasePlatforms()) {
      if (!rel.assets.some(asset => asset.name === `${key}.json` && asset.state === "uploaded")) {
        pending.push(key);
        continue;
      }
      const manifest = readPlatform(rel, key);
      if (publish) publishChannel(key, manifest);
    }
    const stable = !rel.isDraft && !rel.isPrerelease;
    if (stable && pending.length) throw new Error(`Refusing to rebuild published ${tag}`);
    const include = pending.map(key => {
      const target = key.startsWith("darwin-") ? `${key.slice(7)}-apple-darwin` : "";
      const platform = target ? "macos-latest" : key.startsWith("windows-") ? "windows-latest" : "ubuntu-latest";
      const args = platform === "windows-latest" ? "--config src-tauri/target/windows-signing.json"
        : target ? `--target ${target}` : "";
      return { key, platform, target, args };
    });
    return { include, stable };
  }

  function ship(tag, publish, key, paths, publicKey) {
    assertPromotionForward(tag, latestTag());
    const rel = view(tag);
    if (rel.isDraft === publish || (!rel.isDraft && !rel.isPrerelease)) throw new Error(`Cannot upload to ${tag}`);
    let manifest;
    const name = `${key}.json`;
    if (rel.assets.some(asset => asset.name === name && asset.state === "uploaded")) {
      manifest = readPlatform(rel, key);
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pragent-bundles-"));
      try {
        manifest = stagePlatform(rel, key, paths, dir, publicKey);
        if (codeSigning[key]) {
          verifySigning(key, dir, bundles(manifest.version, key));
          manifest.codeSigning = codeSigning[key];
        }
        gh("upload", tag, ...fs.readdirSync(dir).map(file => path.join(dir, file)), "--clobber");
        validatePlatform(view(tag), key, manifest);
        uploadText(tag, name, json(manifest));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    if (publish) publishChannel(key, manifest);
  }

  function finalize(tag, publish) {
    const rel = view(tag);
    if (rel.isDraft === publish || (!rel.isDraft && !rel.isPrerelease)) throw new Error(`Cannot finalize ${tag}`);
    const manifests = Object.fromEntries(requiredReleasePlatforms().map(key => [key, readPlatform(rel, key)]));
    const latest = assemble(rel, manifests);
    uploadText(tag, "latest.json", json(latest));
    // Each bundle was already hashed on its builder. Compare the receipts with
    // GitHub's digests again, without downloading all installers on a fifth host.
    const uploaded = view(tag);
    for (const [key, manifest] of Object.entries(manifests)) {
      validatePlatform(uploaded, key, manifest);
      checkDigest(uploaded, `${key}.json`, sha256(json(manifest)));
    }
    const sums = uploaded.assets.filter(a => a.name !== RELEASE_CHECKSUM_ASSET).map(asset => {
      const hash = asset.digest?.slice(7);
      checkDigest(uploaded, asset.name, hash);
      return { name: asset.name, hash };
    });
    const checksumManifest = formatSha256Manifest(sums);
    validateReleaseAssetSet({ tag, assetNames: [...sums.map(s => s.name), RELEASE_CHECKSUM_ASSET],
      updaterManifest: latest, checksumManifest });
    uploadText(tag, RELEASE_CHECKSUM_ASSET, checksumManifest);
  }

  return { prepare, ship, finalize, verifySigningRecords, publishAllChannels };
}

const publisher = createPublisher({ gh, view, read, latestTag: () => getLatestPublishedReleaseTag(root) });
export const { verifySigningRecords, publishAllChannels } = publisher;

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const tag = normalizeTagName(process.env.RELEASE_TAG);
  if (!["true", "false"].includes(process.env.PUBLISH)) throw new Error("Missing release intent");
  const publish = process.env.PUBLISH === "true";
  switch (process.argv[2]) {
    case "prepare": {
      const { include, stable } = publisher.prepare(tag, publish, process.argv[3]);
      fs.appendFileSync(process.env.GITHUB_OUTPUT, [
        `matrix=${JSON.stringify({ include })}`, `build=${include.length > 0}`, `finalize=${!stable}`, "",
      ].join("\n"));
      break;
    }
    case "ship": {
      const config = JSON.parse(fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"));
      const key = process.argv[3];
      const cli = path.join(root, "src-tauri/target", cliAssetName(key));
      const paths = [...JSON.parse(process.env.ARTIFACT_PATHS), cli, `${cli}.sig`];
      publisher.ship(tag, publish, key, paths, config.plugins.updater.pubkey);
      break;
    }
    case "finalize": publisher.finalize(tag, publish); break;
    default: throw new Error("Expected prepare, ship or finalize");
  }
}
