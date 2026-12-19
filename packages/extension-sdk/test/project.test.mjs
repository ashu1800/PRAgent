import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { validateManifest } from "@pragent/extension-sdk/manifest";

const sdk = fileURLToPath(new URL("../", import.meta.url));
const cli = path.join(sdk, "src/cli.js");
const json = async file => JSON.parse(await readFile(file, "utf8"));

async function workspace(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), "pragent-project-"));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const file = (...parts) => path.join(cwd, ...parts);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", windowsHide: true, timeout: 15000 });
  // 只在测试工程中链接仓库现成的开发工具，不下载依赖。esbuild 是 Vite 的依赖。
  async function install() {
    const require = createRequire(import.meta.url);
    const vite = createRequire(require.resolve("vite"));
    await mkdir(file("node_modules/@pragent"), { recursive: true });
    await symlink(sdk, file("node_modules/@pragent/extension-sdk"), "junction");
    await symlink(path.dirname(vite.resolve("esbuild/package.json")), file("node_modules/esbuild"), "junction");
    await symlink(path.dirname(require.resolve("typescript/package.json")), file("node_modules/typescript"), "junction");
  }
  return { file, run, install };
}

it("init 四种标准模板带有效清单和测试，不覆盖项目或为错误选项创建目录", async t => {
  const { file, run } = await workspace(t);
  for (const template of ["command", "service", "tool", "panel"]) {
    const created = run("init", template, "--template", template);
    assert.equal(created.status, 0, created.stderr);
    const manifest = await json(file(template, "plugin.json"));
    assert.deepEqual(validateManifest(manifest), []);
    assert.equal(manifest.runtime ?? "command", template === "command" ? "command" : "service");
    assert.equal(!!manifest.tools?.length, template === "tool");
    assert.ok((await readdir(file(template, "src"))).includes("index.mjs"));
    assert.ok((await readdir(file(template, "test"))).includes("plugin.test.mjs"));
  }
  assert.equal(run("init", "command", "--ts").status, 1);
  assert.equal(run("init", "bad", "--template", "unknown").status, 1);
  assert.equal((await readdir(file())).includes("bad"), false);
});

it("doctor 诊断项目依赖和版本；TypeScript 面板构建、内联并运行生成的用例", async t => {
  const { file, run, install } = await workspace(t);
  const dir = "会话 面板";
  const init = run("init", dir, "--ts");
  assert.equal(init.status, 0, init.stderr);
  const missing = run("doctor", dir);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /esbuild/);
  assert.match(missing.stderr, /typescript/);
  await install();
  assert.match(run("doctor", dir, "--host-version", "1.0.8").stderr, /minHostVersion/);
  const doctor = run("doctor", dir, "--host-version", "1.0.9");
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.ok(!(await readdir(file(dir))).includes("dist"));
  const built = run("build", dir);
  assert.equal(built.status, 0, built.stderr);
  assert.deepEqual((await readdir(file(dir, "dist"))).sort(), ["bundle.mjs", "plugin.json", "ui.html"]);
  assert.equal((await json(file(dir, "dist/plugin.json"))).$schema, undefined);
  const html = await readFile(file(dir, "dist/ui.html"), "utf8");
  assert.match(html, /<script>.*pragent:ready.*<\/script>/s);
  assert.doesNotMatch(html, /<!-- pragent:script -->/);
  const tests = run("test", dir);
  assert.equal(tests.status, 0, tests.stdout + tests.stderr);
  await writeFile(file(dir, "src/ui.html"), "<p>未放入脚本</p>");
  const invalid = run("build", dir);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /pragent:script/);
  assert.equal(await readFile(file(dir, "dist/ui.html"), "utf8"), html);
});

it("build --watch 编译失败保留旧产物，修复源码和修改清单均重新构建", async t => {
  const { file, run, install } = await workspace(t);
  await install();
  assert.equal(run("init", "demo", "--template=command").status, 0);
  const proc = spawn(process.execPath, [cli, "build", "--watch", "--host-version", "1.0.8"], {
    cwd: file("demo"), windowsHide: true, timeout: 20000
  });
  const closed = once(proc, "close");
  const output = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const errors = createInterface({ input: proc.stderr })[Symbol.asyncIterator]();
  const bundle = () => readFile(file("demo/dist/bundle.mjs"), "utf8");
  try {
    assert.match((await output.next()).value, /正在监听/);
    assert.match((await output.next()).value, /构建完成/);
    const first = await bundle();
    await writeFile(file("demo/src/index.mjs"), "export = ");
    assert.match((await errors.next()).value, /构建失败/);
    assert.equal(await bundle(), first);
    await writeFile(file("demo/src/index.mjs"), 'throw new Error("只打包，不执行");');
    assert.match((await output.next()).value, /构建完成/);
    assert.notEqual(await bundle(), first);
    const manifest = await json(file("demo/plugin.json"));
    await writeFile(file("demo/plugin.json"), JSON.stringify({ ...manifest, version: "2.0.0" }));
    assert.match((await output.next()).value, /构建完成/);
    assert.equal((await json(file("demo/dist/plugin.json"))).version, "2.0.0");
  } finally {
    proc.kill();
    await closed;
  }
});
