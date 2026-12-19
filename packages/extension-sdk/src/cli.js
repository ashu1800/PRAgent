#!/usr/bin/env node
/** 插件作者工具：初始化、诊断、构建、校验、打包、本地调试和测试。 */
import { spawnSync } from "node:child_process";
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { inspectPluginDirectory } from "./manifest.js";
import { checkPluginPackage, packPluginDirectory, PACKAGE_SUFFIX, writePluginPackage } from "./pack.js";
import { SDK_VERSION, parseHostVersionArg } from "./version.js";

const INIT_USAGE = "pragent-plugin init <目录> [--template command|service|tool|panel] [--ts]";
const HELP = `用法：
  ${INIT_USAGE}
  pragent-plugin doctor [项目目录] [--host-version <版本>]  诊断运行环境、开发依赖和项目结构
  pragent-plugin build [项目目录] [--watch] [--host-version <版本>]  构建到 dist，可监听源码变化
  pragent-plugin check [目录] [--host-version <版本>]    校验插件分发目录或 .pragent-plugin 插件包
  pragent-plugin pack [目录] [--out <文件.pragent-plugin>] [--host-version <版本>]  静态校验并生成单文件插件包
  pragent-plugin dev [目录] [--run "指令"] [--host-version <版本>] [--cancel-after <毫秒>]  本地运行可信插件，省略 --run 时逐行读取输入
  pragent-plugin test [项目目录]  用 Node.js 运行插件项目的自动化测试（默认当前目录）
  pragent-plugin dev --help      查看调试指令和示例
  pragent-plugin --version       显示当前 SDK 包版本
  pragent-plugin --help          显示本帮助

说明：
  init 在新目录创建命令、常驻服务、Agent 工具或富面板模板；--ts 生成 TypeScript，单独使用默认 panel
  不带选项的 init 保留原会话概览示例。不会覆盖目录或自动安装依赖
  build 使用项目安装的 esbuild，--watch 监听源码和清单；TypeScript 项目用 npm run typecheck 单独检查类型
  check 静态读取目录中的固定文件或插件包，不执行插件代码：
  - 必须包含普通文件 plugin.json（≤256 KiB）与 bundle.mjs（≤8 MiB）
  - 面板声明 ui: "ui.html" 时还必须包含普通文件 ui.html（≤2 MiB）
  - 校验插件目录/文件不能是符号链接，并校验 plugin.json 的 UTF-8、BOM、JSON 与结构规则
  - 外部插件不能使用宿主内置插件 id
  - .pragent-plugin 后缀大小写不敏感；插件包还必须满足 version 为 X.Y.Z、v1 布局完整且内容摘要一致
  - --host-version 指定比对 minHostVersion 的目标宿主版本；未指定时只校验格式，不做版本比较，有要求时在 stderr 提示未比对
  pack 仅打包 plugin.json、bundle.mjs 与声明需要的 ui.html，默认输出到当前目录的 <id>-<version>.pragent-plugin，拒绝覆盖已有文件
  test 运行项目根目录、test/ 和 tests/ 下的 *.test.mjs、*.test.js、*.test.cjs；请先构建，仅运行可信项目
  成功退出码为 0；预检失败、测试失败或找不到测试文件时退出码非 0。
`;

async function init(args) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { template: { type: "string" }, ts: { type: "boolean" } }
  });
  const [dir] = positionals;
  const template = values.template ?? "panel";
  if (!dir || positionals.length !== 1 || !["command", "service", "tool", "panel"].includes(template)) {
    throw new Error(`用法：${INIT_USAGE}`);
  }
  if (values.template || values.ts) {
    const { scaffold } = await import("./scaffold.js");
    await scaffold(dir, template, !!values.ts);
    process.stdout.write(`已创建 ${template} 模板（${values.ts ? "TypeScript" : "JavaScript"}）：${path.resolve(dir)}\n请修改 plugin.json 的 id；安装开发依赖后，在项目目录运行 npm run doctor、npm run build 和 npm test。\n`);
    return;
  }
  // 不带选项的 init 保留原会话概览项目和 node build.mjs 入口。
  await mkdir(dir);
  const example = new URL("../examples/session-status/", import.meta.url);
  for (const file of ["index.mjs", "panel.mjs", "build.mjs", "plugin.test.mjs"]) {
    await copyFile(new URL(file, example), path.join(dir, file));
  }
  await copyFile(new URL("../plugin.schema.json", import.meta.url), path.join(dir, "plugin.schema.json"));
  const manifest = JSON.parse(await readFile(new URL("plugin.json", example), "utf8"));
  const source = { $schema: "./plugin.schema.json", ...manifest };
  await writeFile(path.join(dir, "plugin.json"), JSON.stringify(source, null, 2) + "\n");
  process.stdout.write(`已创建示例：${path.resolve(dir)}\n请修改 plugin.json 的 id；安装 SDK 和 esbuild 后，在示例目录依次执行 node build.mjs、npx pragent-plugin check dist、npx pragent-plugin test 和 npx pragent-plugin dev dist。\n`);
}

async function runTests(dir = ".") {
  const cwd = path.resolve(dir);
  const files = [];
  const entries = await readdir(cwd, { withFileTypes: true });
  function collect(root, items) {
    for (const item of items) {
      if (item.isFile() && /\.test\.[cm]?js$/.test(item.name)) files.push(path.join(root, item.name));
    }
  }
  collect(cwd, entries);
  for (const item of entries) {
    if (!item.isDirectory() || !["test", "tests"].includes(item.name)) continue;
    const subdir = path.join(cwd, item.name);
    collect(subdir, await readdir(subdir, { withFileTypes: true }));
  }
  if (!files.length) throw new Error(`未找到测试文件：${cwd}（例如 plugin.test.mjs）`);
  // 上层 CI 可能也在 node --test 中，继承它的上下文会让新运行器跳过全部文件并返回成功。
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--test", ...files.sort()], { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}

function hasPackageName(file) {
  return path.extname(file).toLowerCase() === PACKAGE_SUFFIX;
}

function reportHostHint(hostVersion, manifest) {
  if (hostVersion === undefined && manifest?.minHostVersion !== undefined) {
    process.stderr.write(`提示：未指定 --host-version，未比对 minHostVersion（要求 ${manifest.minHostVersion}）\n`);
  }
}

function reportFailure(title, target, issues, isPackage = false) {
  const lines = [`${title}：${target}`];
  for (const issue of issues) {
    const location =
      issue.path === ""
        ? target
        : isPackage ? `${target}#${issue.path}` : path.join(target, issue.path);
    lines.push(`  - ${location}：${issue.message}`);
  }
  process.stderr.write(`${lines.join("\n")}\n`);
  process.exitCode = 1;
}

async function runCheck(targetArg, hostVersion) {
  const target = path.resolve(targetArg ?? process.cwd());
  const isPackage = hasPackageName(target) && !(await lstat(target).catch(() => null))?.isDirectory();
  const result = isPackage
    ? await checkPluginPackage(target, { hostVersion })
    : await inspectPluginDirectory(target, { hostVersion });
  reportHostHint(hostVersion, result.manifest);
  if (result.issues.length === 0) {
    if (isPackage) process.stdout.write(`插件包校验通过：${target}\n内容摘要：${result.digest}\n`);
    else process.stdout.write(`插件目录校验通过：${target}\n`);
    process.exitCode = 0;
    return;
  }
  reportFailure(isPackage ? "插件包校验失败" : "插件目录校验失败", target, result.issues, isPackage);
}

async function runPack(dirArg, outArg, hostVersion) {
  const dir = path.resolve(dirArg ?? process.cwd());
  const result = await packPluginDirectory(dir, { hostVersion });
  reportHostHint(hostVersion, result.manifest);
  if (result.issues.length > 0) {
    reportFailure("插件打包预检失败", dir, result.issues);
    return;
  }
  const { id, version } = result.manifest;
  const out = path.resolve(outArg ?? `${id.trim()}-${version.trim()}${PACKAGE_SUFFIX}`);
  if (!hasPackageName(out)) {
    process.stderr.write(`无法写入插件包：输出文件必须以 ${PACKAGE_SUFFIX} 结尾并带文件名前缀：${out}\n`);
    process.exitCode = 1;
    return;
  }
  try {
    await writePluginPackage(out, result.bytes);
  } catch (error) {
    const reason = error.code === "EEXIST" ? `文件已存在，不会覆盖：${out}` : error.message;
    process.stderr.write(`无法写入插件包：${reason}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`已生成插件包：${out}\n内容摘要：${result.digest}\n`);
}

function parseOutArg(rest, index, current) {
  const arg = rest[index];
  if (arg !== "--out" && !arg.startsWith("--out=")) return undefined;
  const value = arg === "--out" ? rest[index + 1] : arg.slice("--out=".length);
  if (current !== undefined || !value || value.startsWith("-")) {
    throw new Error("--out 需要 <文件.pragent-plugin> 路径");
  }
  return { value, consumed: arg === "--out" ? 2 : 1 };
}

function parseTargetArgs(command, rest) {
  const allowOut = command === "pack";
  let watch = false;
  let target;
  let out;
  let hostVersion;
  for (let index = 0; index < rest.length; index += 1) {
    const hostOption = parseHostVersionArg(rest, index, hostVersion);
    if (hostOption) {
      hostVersion = hostOption.value;
      index += hostOption.consumed - 1;
      continue;
    }
    if (allowOut) {
      const outOption = parseOutArg(rest, index, out);
      if (outOption) {
        out = outOption.value;
        index += outOption.consumed - 1;
        continue;
      }
    }
    const arg = rest[index];
    if (command === "build" && arg === "--watch") {
      watch = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`未知选项：${arg}\n运行 pragent-plugin --help 查看用法`);
    } else if (target !== undefined) {
      throw new Error(`${command} 只接受一个${command === "check" ? "目录或插件包" : "目录"}参数`);
    } else {
      target = arg;
    }
  }
  return { target, out, hostVersion, watch };
}

async function main(args) {
  if (args.length === 1 && args[0] === "--version") {
    process.stdout.write(`${SDK_VERSION}\n`);
    return;
  }
  if (args[0] === "dev") {
    const { runDev } = await import("./dev.js");
    try {
      await runDev(args.slice(1));
    } catch (error) {
      process.stderr.write(`调试失败：${error.message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (args.length === 0 || args[0] === "help" || args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP);
    return;
  }

  const [command, ...rest] = args;
  if (command === "init") {
    try {
      await init(rest);
    } catch (error) {
      const reason = error.code === "EEXIST" ? "目录已存在，不会覆盖"
        : error.code?.startsWith("ERR_PARSE_ARGS_") ? `用法：${INIT_USAGE}` : error.message;
      process.stderr.write(`无法创建示例：${reason}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (command === "test") {
    try {
      if (rest.length > 1 || rest[0]?.startsWith("-")) throw new Error("用法：pragent-plugin test [项目目录]");
      await runTests(rest[0]);
    } catch (error) {
      process.stderr.write(`插件测试失败：${error.message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  if (!["check", "pack", "doctor", "build"].includes(command)) {
    process.stderr.write(`未知命令：${command}\n运行 pragent-plugin --help 查看用法\n`);
    process.exitCode = 1;
    return;
  }
  try {
    const parsed = parseTargetArgs(command, rest);
    if (command === "check") return await runCheck(parsed.target, parsed.hostVersion);
    if (command === "pack") return await runPack(parsed.target, parsed.out, parsed.hostVersion);
    const { runProject } = await import("./project.js");
    await runProject(command, parsed);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}

await main(process.argv.slice(2));
