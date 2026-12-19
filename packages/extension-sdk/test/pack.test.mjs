import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const filename = "acme.tools-1.2.3.pragent-plugin";
const panels = [{ id: "main", title: "示例", ui: "ui.html" }];

async function fixture(t, fields = {}) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "pragent-pack-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const file = (name) => path.join(cwd, name);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", windowsHide: true });
  const manifest = Buffer.from(JSON.stringify({ apiVersion: 1, id: "acme.tools", name: "示例", version: "1.2.3", ...fields }));
  const bundle = Buffer.from('import {writeFileSync} from "node:fs"; writeFileSync("executed", "ran");');
  await fs.mkdir(file("dist"));
  await fs.writeFile(file("dist/plugin.json"), manifest);
  await fs.writeFile(file("dist/bundle.mjs"), bundle);
  return { file, run, manifest, bundle };
}

function digest(result) {
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/内容摘要：([0-9a-f]{64})/);
  assert.ok(match, result.stdout);
  return match[1];
}

function rejected(result, pattern) {
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, pattern);
}

describe("pragent-plugin pack", () => {
  it("只打包声明的原始字节，不执行代码，重打包可复现", async (t) => {
    const { file, run, manifest, bundle } = await fixture(t);
    await fs.writeFile(file("dist/ui.html"), "不应分发");
    const hash = digest(run("pack", "dist"));
    const bytes = await fs.readFile(file(filename));
    assert.equal(bytes.subarray(0, 16).toString(), "PRAGENT-PLUGIN\0\x01");
    assert.deepEqual([16, 20, 24].map((i) => bytes.readUInt32BE(i)), [manifest.length, bundle.length, 0]);
    assert.deepEqual(bytes.subarray(28), Buffer.concat([manifest, bundle, Buffer.from(hash)]));
    const copy = "copy.PRAGENT-PLUGIN";
    assert.equal(digest(run("pack", "dist", "--out", copy)), hash);
    assert.equal(digest(run("check", copy)), hash);
    assert.deepEqual(await fs.readFile(file(copy)), bytes);
    assert.deepEqual((await fs.readdir(file("."))).sort(), [filename, copy, "dist"]);
  });

  it("声明 UI 时包括空面板，缺失面板则打包失败", async (t) => {
    const { file, run, manifest, bundle } = await fixture(t, { panels });
    rejected(run("pack", "dist"), /ui\.html/);
    for (const ui of [Buffer.from("<p>面板</p>"), Buffer.alloc(0)]) {
      await fs.writeFile(file("dist/ui.html"), ui);
      const out = `ui-${ui.length}.pragent-plugin`;
      const hash = digest(run("pack", "dist", `--out=${out}`));
      const bytes = await fs.readFile(file(out));
      assert.equal(bytes.readUInt32BE(24), ui.length);
      assert.deepEqual(bytes.subarray(28, -64), Buffer.concat([manifest, bundle, ui]));
      assert.equal(digest(run("check", out)), hash);
    }
  });

  it("默认输出文件名使用去掉首尾空白的 id 和版本", async (t) => {
    const { run } = await fixture(t, { id: " acme.tools ", version: " 1.2.3 " });
    assert.equal(digest(run("pack", "dist")), digest(run("check", filename)));
  });

  it("拒绝错误标识、截断、尾随内容与损坏的安装字节", async (t) => {
    const { file, run } = await fixture(t);
    digest(run("pack", "dist"));
    const valid = await fs.readFile(file(filename));
    const corrupt = Buffer.from(valid);
    corrupt[corrupt.length - 65] ^= 1;
    for (const [bytes, error] of [
      [Buffer.concat([Buffer.from("X"), valid.subarray(1)]), /v1 插件包/],
      [valid.subarray(0, -1), /内容不完整/],
      [Buffer.concat([valid, Buffer.from("x")]), /多余尾部/],
      [corrupt, /摘要不匹配/]
    ]) {
      await fs.writeFile(file(filename), bytes);
      rejected(run("check", filename), error);
    }
  });

  it("旧版本号仅兼容目录检查", async (t) => {
    const { run } = await fixture(t, { version: "1" });
    assert.equal(run("check", "dist").status, 0);
    rejected(run("pack", "dist"), /X\.Y\.Z/);
  });

  it("不覆盖已有包，输出名和预检失败不会产生文件", async (t) => {
    const { file, run } = await fixture(t);
    await fs.writeFile(file(filename), "keep");
    rejected(run("pack", "dist"), /已存在/);
    assert.equal(await fs.readFile(file(filename), "utf8"), "keep");
    for (const out of ["out.bin", ".pragent-plugin"]) rejected(run("pack", "dist", "--out", out), /\.pragent-plugin/);
    await fs.rm(file("dist/bundle.mjs"));
    rejected(run("pack", "dist", "--out", "new.pragent-plugin"), /bundle\.mjs/);
    assert.deepEqual((await fs.readdir(file("."))).sort(), [filename, "dist"]);
  });

  it("打包和检查均可指定目标宿主版本", async (t) => {
    const { run } = await fixture(t, { minHostVersion: "1.0.8" });
    assert.match(run("--help").stdout, /pragent-plugin pack/);
    rejected(run("pack", "dist", "--host-version", "1.0.7"), /minHostVersion/);
    assert.match(run("pack", "dist").stderr, /未比对 minHostVersion/);
    rejected(run("check", filename, "--host-version", "1.0.7"), /minHostVersion/);
    assert.match(run("check", filename).stderr, /未比对 minHostVersion/);
  });
});
