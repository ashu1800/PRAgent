import { it } from "node:test";
import assert from "node:assert/strict";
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

// Generate disposable signed fixtures with Tauri's two Minisign signatures.
function fixture(t, publish) {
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
  const api = createPublisher({ gh, view, read, latestTag: () => "v1.2.2" });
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
    "", "", "--target aarch64-apple-darwin", "--target x86_64-apple-darwin",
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

it("uses the platform endpoint first and retains the legacy complete release fallback", () => {
  const config = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url)));
  assert.deepEqual(config.plugins.updater.endpoints, [
    `${base}/download/updater/{{target}}-{{arch}}.json`, `${base}/latest/download/latest.json`,
  ]);
});
