import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bundles, channelNeedsUpload, createPublisher } from "../scripts/platform-release.mjs";
import { parseSha256Manifest, requiredReleasePlatforms, verifyUploadedDigests } from "../scripts/release.mjs";

const tag = "v1.2.3";
const base = "https://github.com/ashu1800/PRAgent/releases";
const enc = data => Buffer.from(data).toString("base64");
const hash = data => createHash("sha256").update(data).digest("hex");

// Test bundles contain their expected final filename. Exercise the same
// staging paths as the native tools without requiring release credentials.
function checkStagedBundles(key, directory, names) {
  assert.ok(!key.startsWith("linux-"));
  for (const name of Object.values(names)) {
    assert.equal(fs.readFileSync(path.join(directory, name), "utf8"), name);
  }
}

// Generate disposable signed fixtures with Tauri's two Minisign signatures.
function fixture(t, publish, verifySigning = checkStagedBundles) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pragent-release-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const pub = enc(`untrusted comment: fixture\n${enc(Buffer.concat([Buffer.from("Ed12345678"), raw]))}`);
  function build(key) {
    const files = [];
    for (const [type, name] of Object.entries(bundles(tag.slice(1), key))) {
      const file = path.join(dir, type === "app" ? "PRAgent.app.tar.gz" : name);
      fs.writeFileSync(file, name);
      files.push(file);
      if (type === "dmg") continue;
      const signature = sign(null, createHash("blake2b512").update(name).digest(), privateKey);
      const packet = enc(Buffer.concat([Buffer.from("ED12345678"), signature]));
      const global = sign(null, Buffer.concat([signature, Buffer.from(name)]), privateKey);
      fs.writeFileSync(`${file}.sig`, enc(`untrusted comment: test\n${packet}\ntrusted comment: ${name}\n${enc(global)}\n`));
      files.push(`${file}.sig`);
    }
    return files;
  }

  const releases = new Map();
  const view = id => releases.get(id);
  function gh(command, id, ...args) {
    if (command === "create") {
      assert.ok(args.includes("--latest=false"));
      const isDraft = args.includes("--draft");
      releases.set(id, {
        isDraft, isPrerelease: args.includes("--prerelease"), tagName: id,
        url: `${base}/tag/${isDraft ? "untagged-123" : id}`, assets: [],
        body: "修复更新提示", createdAt: "2026-12-21T09:00:00Z",
      });
      return;
    }
    assert.equal(command, "upload");
    assert.equal(args.pop(), "--clobber");
    for (const file of args) {
      const name = path.basename(file);
      const bytes = fs.readFileSync(file);
      const rel = view(id);
      rel.assets = rel.assets.filter(asset => asset.name !== name);
      rel.assets.push({ name, bytes, digest: `sha256:${hash(bytes)}`, size: bytes.length, state: "uploaded" });
    }
  }
  const read = (id, name) => {
    const asset = view(id).assets.find(a => a.name === name);
    if (!asset) throw new Error(`Missing ${name}`);
    return asset.bytes.toString();
  };
  const api = createPublisher({ gh, view, read, latestTag: () => "v1.2.2", verifySigning });
  const prepare = () => api.prepare(tag, publish, "notes.md");
  const ship = (key, files = build(key)) => api.ship(tag, publish, key, files, pub);
  return { view, read, api, prepare, ship, build };
}

it("ships Windows first, isolates failure, retries missing builds and merges all installers", t => {
  const { view, read, api, prepare, ship, build } = fixture(t, true);
  const { include } = prepare();
  assert.deepEqual(include.map(entry => entry.key), requiredReleasePlatforms());
  assert.deepEqual(include.map(entry => entry.target), ["", "", "aarch64-apple-darwin", "x86_64-apple-darwin"]);
  assert.deepEqual(include.map(entry => entry.args), [
    "--config src-tauri/target/windows-signing.json", "", "--target aarch64-apple-darwin", "--target x86_64-apple-darwin",
  ]);
  const [win, linux, arm, intel] = requiredReleasePlatforms();
  ship(win);
  assert.deepEqual(view("updater").assets.map(a => a.name), [`${win}.json`]);
  assert.equal(view(tag).isPrerelease, true);
  const windows = JSON.parse(read("updater", `${win}.json`));
  assert.equal(windows.platforms[win].url, `${base}/download/${tag}/PRAgent_1.2.3_x64_en-US.msi`);
  assert.ok(windows.platforms[`${win}-nsis`].url.endsWith(".exe"));
  const bad = build(linux);
  fs.appendFileSync(bad[0], "tampered");
  assert.throws(() => ship(linux, bad), /signature verification failed/);
  ship(intel);
  ship(arm);
  assert.throws(() => api.finalize(tag, true), /Missing linux/);
  assert.throws(() => read(tag, "latest.json"), /Missing/);
  assert.deepEqual(prepare().include.map(entry => entry.key), [linux]);
  ship(linux);
  api.finalize(tag, true);
  const latest = JSON.parse(read(tag, "latest.json"));
  assert.equal(latest.version, "1.2.3");
  assert.equal(Object.keys(latest.platforms).length, 11);
  assert.equal(latest.platforms[arm].url, `${base}/download/${tag}/PRAgent_aarch64.app.tar.gz`);
  assert.equal(latest.platforms[intel].url, `${base}/download/${tag}/PRAgent_x64.app.tar.gz`);
  assert.equal(latest.notes, "修复更新提示");
  const checksums = read(tag, "SHA256SUMS.txt");
  verifyUploadedDigests(view(tag).assets, checksums);
  assert.throws(() => verifyUploadedDigests(view(tag).assets, checksums.replace(/^[0-9a-f]{64}/, "0".repeat(64))), /SHA-256 mismatch/);
  const sums = parseSha256Manifest(checksums);
  for (const key of requiredReleasePlatforms()) {
    const cli = `pragent-cli-${key}${key === win ? ".exe" : ""}`;
    assert.equal(read(tag, cli), cli);
    assert.ok(sums.has(cli) && sums.has(`${cli}.sig`));
    assert.ok(!Object.values(latest.platforms).some(entry => entry.url.endsWith(cli)));
  }
  assert.equal(sums.size, view(tag).assets.length - 1);
  for (const { name, bytes } of view(tag).assets) {
    if (name !== "SHA256SUMS.txt") assert.equal(sums.get(name), hash(bytes));
  }
  view(tag).isPrerelease = false;
  assert.deepEqual(prepare(), { include: [], stable: true });
});

it("requires a signed standalone CLI before upload and rechecks it before promotion", t => {
  const { prepare, ship, build, view, api } = fixture(t, false);
  prepare();
  const key = "linux-x86_64";
  const cli = `pragent-cli-${key}`;
  const files = build(key);
  assert.throws(() => ship(key, files.filter(file => !file.endsWith(cli))), /Missing .*pragent-cli/);
  fs.appendFileSync(files.find(file => file.endsWith(cli)), "tampered");
  assert.throws(() => ship(key, files), /signature verification failed/);
  assert.deepEqual(view(tag).assets, []);
  for (const platform of requiredReleasePlatforms()) ship(platform);
  const rel = view(tag);
  rel.assets.find(asset => asset.name === cli).digest = `sha256:${"0".repeat(64)}`;
  assert.throws(prepare, /SHA-256 mismatch for pragent-cli/);
  assert.throws(() => api.verifySigningRecords(rel), /SHA-256 mismatch for pragent-cli/);
});

it("blocks installers and channels on native verification failure even with valid updater signatures", t => {
  const checked = [];
  const { prepare, ship, view } = fixture(t, true, (key, dir, names) => {
    checked.push(key);
    assert.deepEqual(fs.readdirSync(dir).filter(name => !name.endsWith(".sig")).sort(), Object.values(names).sort());
    throw new Error("native verification failed");
  });
  prepare();
  const signed = ["windows-x86_64", "darwin-aarch64", "darwin-x86_64"];
  for (const key of signed) assert.throws(() => ship(key), /native verification failed/);
  assert.deepEqual(checked, signed);
  assert.deepEqual(view(tag).assets, []);
  assert.deepEqual(view("updater").assets, []);
  ship("linux-x86_64");
  assert.equal(view("updater").assets.length, 1);
});

it("rejects legacy signing records on retry, finalization and draft promotion", t => {
  const { prepare, ship, view, api } = fixture(t, false);
  prepare();
  for (const key of requiredReleasePlatforms()) ship(key);
  const rel = view(tag);
  api.verifySigningRecords(rel);
  for (const key of ["windows-x86_64", "darwin-aarch64", "darwin-x86_64"]) {
    const asset = rel.assets.find(a => a.name === `${key}.json`);
    const original = { ...asset };
    const manifest = JSON.parse(asset.bytes);
    delete manifest.codeSigning;
    asset.bytes = Buffer.from(JSON.stringify(manifest));
    asset.size = asset.bytes.length;
    asset.digest = `sha256:${hash(asset.bytes)}`;
    assert.throws(prepare, /missing .* verification/);
    assert.throws(() => api.finalize(tag, false), /missing .* verification/);
    assert.throws(() => api.verifySigningRecords(rel), /missing .* verification/);
    Object.assign(asset, original);
  }
  assert.equal(view("updater"), undefined);
});

it("restores an interrupted channel upload without rebuilding Windows", t => {
  const { view, prepare, ship, read } = fixture(t, true);
  prepare();
  ship("windows-x86_64");
  const channel = view("updater").assets[0];
  const name = channel.name;
  channel.state = "starter";
  channel.bytes = Buffer.alloc(0);
  const { include } = prepare();
  assert.equal(include.length, 3);
  assert.ok(include.every(item => item.key !== "windows-x86_64"));
  assert.equal(read("updater", name), read(tag, name));
});

it("keeps drafts private until promotion and pins URLs to the final tag", t => {
  const { view, read, api, prepare, ship } = fixture(t, false);
  prepare();
  for (const key of requiredReleasePlatforms()) ship(key);
  api.finalize(tag, false);
  assert.equal(view("updater"), undefined);
  assert.throws(() => api.publishAllChannels(tag), /private/);
  view(tag).isDraft = false;
  view(tag).url = `${base}/tag/${tag}`;
  api.publishAllChannels(tag);
  assert.equal(view("updater").assets.length, 4);
  assert.ok(read("updater", "windows-x86_64.json").includes(`/download/${tag}/`));
});

it("refuses mismatched remote digests and stale or conflicting channel writes", t => {
  const { view, prepare, ship } = fixture(t, true);
  prepare();
  ship("windows-x86_64");
  view(tag).assets[0].digest = `sha256:${"0".repeat(64)}`;
  assert.throws(prepare, /SHA-256 mismatch/);
  const current = { version: "1.2.3" };
  assert.equal(channelNeedsUpload(current, current), false);
  assert.equal(channelNeedsUpload(current, { version: "1.2.4" }), true);
  assert.throws(() => channelNeedsUpload(current, { version: "1.2.2" }), /roll back/);
  assert.throws(() => channelNeedsUpload(current, { ...current, notes: "changed" }), /Conflicting/);
});

it("checks hardened runtime, expected Developer ID, tickets and Gatekeeper on the app and disk image", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url)));
  assert.equal(config.bundle.macOS.hardenedRuntime, true);
  const plist = fs.readFileSync(new URL(`../src-tauri/${config.bundle.macOS.entitlements}`, import.meta.url), "utf8");
  assert.doesNotMatch(plist, /com\.apple\.security\.cs\.|get-task-allow/);

  // Exercise the shell's failure handling with stand-ins for macOS tools.
  const script = fs.readFileSync(new URL("../scripts/verify-macos-signing.sh", import.meta.url), "utf8");
  const run = failure => spawnSync("bash", ["-c", `
    APPLE_SIGNING_IDENTITY='Developer ID Application: Example (TEAMID)'
    tar() { [[ "$1 $2 $3" == '-xzf archive.tar.gz -C' ]] && mkdir "$4/PRAgent.app"; }
    cmp() { [[ "$1" == */PRAgent.app/Contents/MacOS/pragent-cli && "$2" == pragent-cli-darwin-aarch64 && $FAIL != cli ]]; }
    codesign() {
      if [[ "$1" == --display ]]; then
        if [[ $FAIL == identity ]]; then echo 'Authority=Other'; else echo "Authority=$APPLE_SIGNING_IDENTITY"; fi
        if [[ $FAIL != runtime ]]; then echo 'CodeDirectory flags=0x10000(runtime)'; fi
      else
        [[ "$FAIL" != codesign ]]
      fi
    }
    xcrun() { echo "$*"; [[ $FAIL != ticket || $3 != *.dmg ]]; }
    spctl() { echo "$*"; [[ $FAIL != "$3" ]]; }
    ${script.replaceAll("\r\n", "\n")}
  `, "verify", "archive.tar.gz", "PRAgent.dmg", "pragent-cli-darwin-aarch64"], { encoding: "utf8", env: { ...process.env, FAIL: failure } });
  const ok = run("");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /stapler validate .*PRAgent\.app/);
  assert.match(ok.stdout, /stapler validate PRAgent\.dmg/);
  assert.doesNotMatch(ok.stdout, /stapler validate pragent-cli/);
  for (const failure of ["cli", "codesign", "identity", "runtime", "ticket", "execute", "open"]) {
    assert.equal(run(failure).status, 1, failure);
  }
});

it("uses the platform endpoint first and retains the legacy complete release fallback", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url)));
  assert.deepEqual(config.plugins.updater.endpoints, [
    `${base}/download/updater/{{target}}-{{arch}}.json`, `${base}/latest/download/latest.json`,
  ]);
});
