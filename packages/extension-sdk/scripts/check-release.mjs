// 从实际 npm 包验收。只链接仓库已有的开发工具，SDK 必须从临时目录的 .tgz 安装。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sdk = fileURLToPath(new URL("../", import.meta.url));
const pkg = require("../package.json");
const hostVersion = require("../../../package.json").version;
const target = ["--host-version", hostVersion];

function run(cwd, ...args) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8", windowsHide: true, timeout: 60_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${cwd}：node ${args.join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}

// npm run 提供真实的 npm-cli.js 路径，无需在 Windows 上拼接 shell 命令。
function npm(cwd, ...args) {
  return run(cwd, process.env.npm_execpath, "--offline", "--ignore-scripts", "--no-audit", "--no-fund", ...args);
}

const dir = await mkdtemp(path.join(tmpdir(), "pragent-sdk-consumer-"));
const modules = path.join(dir, "node_modules");
const cli = path.join(modules, pkg.name, pkg.bin["pragent-plugin"]);
const tsc = path.join(modules, "typescript/bin/tsc");

function checkProject(template, ts = false) {
  const name = template ? `${template}-${ts ? "ts" : "js"}` : "legacy";
  const cwd = path.join(dir, name);
  run(dir, cli, "init", name, ...(template ? ["--template", template] : []), ...(ts ? ["--ts"] : []));
  if (ts) run(cwd, tsc, "--noEmit", "--skipLibCheck", "false");
  if (template) run(cwd, cli, "build", ...target);
  else run(cwd, "build.mjs");
  run(cwd, cli, "doctor", ...target);
  run(cwd, cli, "check", "dist", ...target);
  run(cwd, cli, "test");
  if (template === "panel" && ts) {
    const reply = JSON.parse(run(cwd, cli, "dev", "dist", ...target, "--run", "command stats"));
    assert.deepEqual(reply.result.data, { total: 1, running: 1 });
  }
  run(cwd, cli, "pack", "dist", "--out", "example.pragent-plugin", ...target);
  run(cwd, cli, "check", "example.pragent-plugin", ...target);
  console.log(`${name} 验收通过`);
}

try {
  const [pack] = JSON.parse(npm(sdk, "pack", "--json", "--pack-destination", dir));
  assert.equal(pack.id, `${pkg.name}@${pkg.version}`);
  assert.equal(pkg.license, "SEE LICENSE IN LICENSE");
  assert.equal(pkg.publishConfig.access, "public");
  assert.deepEqual(pack.files.map(f => f.path).sort(), ["package.json", ...pkg.files].sort());
  console.log(`${pack.id}：${pack.files.length} 个文件，${pack.size} 字节`);

  await writeFile(path.join(dir, "package.json"), JSON.stringify({
    private: true, type: "module", scripts: { sdk: "pragent-plugin" }
  }));
  npm(dir, "install", "--no-save", `./${pack.filename}`);
  assert.equal(npm(dir, "run", "--silent", "sdk", "--", "--version"), pkg.version);
  const vite = createRequire(require.resolve("vite"));
  await symlink(path.dirname(vite.resolve("esbuild/package.json")), path.join(modules, "esbuild"), "junction");
  await symlink(path.dirname(require.resolve("typescript/package.json")), path.join(modules, "typescript"), "junction");
  for (const file of ["api.test.mjs", "public-api.json", "types.mts"]) {
    await copyFile(path.join(sdk, "test", file), path.join(dir, file));
  }
  run(dir, "--test", "api.test.mjs");
  run(dir, tsc, "--noEmit", "--strict", "--module", "nodenext", "--target", "es2022", "types.mts");
  console.log("外部安装、CLI、运行时导出和严格类型检查通过");
  for (const template of ["command", "service", "tool", "panel"]) {
    checkProject(template);
    checkProject(template, true);
  }
  checkProject();
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 3 });
}
