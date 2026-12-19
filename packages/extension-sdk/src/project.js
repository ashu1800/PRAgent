/** 本地插件项目的静态诊断、构建和监听。esbuild 只在构建时从项目加载。 */
import { watch } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { LIMITS, PLUGIN_BUNDLE_FILE, PLUGIN_MANIFEST_FILE, PLUGIN_UI_FILE } from "./index.js";
import { inspectManifestBytes, readRegularFileCapped } from "./manifest-core.js";
import { checkPluginDirectory } from "./manifest.js";

const SCRIPT_SLOT = "<!-- pragent:script -->";
const describeIssues = issues => issues.map(({ path, message }) => `${path}：${message}`).join("\n");

async function inspectProject(dir, hostVersion) {
  const root = await readdir(dir, { withFileTypes: true });
  const src = root.some(item => item.name === "src" && item.isDirectory()) ? "src" : "";
  const files = await readdir(path.join(dir, src));
  const entries = files.filter(name => /^index\.(mjs|js|ts)$/.test(name));
  const errors = [];
  const details = [`Node.js ${process.version}`];
  if (Number(process.versions.node.split(".")[0]) < 20) errors.push("请使用 Node.js 20 或更高版本");
  if (entries.length !== 1) errors.push("请提供唯一的源码入口 src/index.mjs、src/index.js 或 src/index.ts");
  const entry = entries[0];
  if (entry) details.push(`入口：${path.join(src, entry)}`);
  const ts = entry === "index.ts";
  if (ts && !root.some(item => item.name === "tsconfig.json" && item.isFile())) errors.push("TypeScript 项目缺少 tsconfig.json");
  const output = root.find(item => item.name === "dist");
  if (output && !output.isDirectory()) errors.push("dist 必须是普通目录，不能是文件或符号链接");

  const require = createRequire(path.join(dir, "package.json"));
  const dependencies = ["@pragent/extension-sdk", "esbuild"];
  if (ts) dependencies.push("typescript");
  for (const name of dependencies) {
    try {
      require.resolve(name);
      const file = require.resolve(`${name}/package.json`);
      const { version } = JSON.parse(await readFile(file, "utf8"));
      details.push(`${name} ${version}`);
    } catch (error) {
      if (error.code !== "MODULE_NOT_FOUND") throw error;
      errors.push(`找不到开发依赖 ${name}，请在插件项目安装 ${name}`);
    }
  }

  let manifest, panel, html;
  try {
    const { bytes } = await readRegularFileCapped(path.join(dir, PLUGIN_MANIFEST_FILE), LIMITS.manifestBytes);
    const checked = inspectManifestBytes(bytes, { hostVersion });
    if (checked.issues.length) errors.push(describeIssues(checked.issues));
    else {
      manifest = checked.manifest;
      details.push(`${manifest.id} v${manifest.version} · ${manifest.runtime?.trim() || "command"}`);
      if (checked.requiresUi && entry) panel = `panel${path.extname(entry)}`;
    }
  } catch (error) {
    errors.push(`无法读取 plugin.json：${error.message}`);
  }
  if (panel) {
    if (!files.includes(panel)) errors.push(`清单声明了富面板，缺少 ${path.join(src, panel)}`);
    // 旧版 init 在根目录提供 index.mjs 和 panel.mjs，HTML 原本内嵌在 build.mjs 中。
    const shell = !src && !files.includes(PLUGIN_UI_FILE)
      ? new URL("../examples/session-status/ui.html", import.meta.url)
      : path.join(dir, src, PLUGIN_UI_FILE);
    try {
      const { bytes } = await readRegularFileCapped(shell, LIMITS.uiBytes);
      html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (html.split(SCRIPT_SLOT).length !== 2) errors.push(`面板 HTML 必须包含且仅包含一个 ${SCRIPT_SLOT}`);
      else details.push(`面板：${path.join(src, panel)} → ${PLUGIN_UI_FILE}`);
    } catch (error) {
      errors.push(`无法读取 ${path.join(src, PLUGIN_UI_FILE)}：${error.message}`);
    }
  }
  return { src, entry, manifest, panel, html, require, details, errors, output };
}

async function build(dir, project) {
  const { src, entry, manifest, panel, html } = project;
  const esbuild = project.require("esbuild");
  async function bundle(file, browser = false) {
    const { outputFiles } = await esbuild.build({
      absWorkingDir: dir, entryPoints: [path.join(src, file)], bundle: true, write: false, logLevel: "silent",
      platform: browser ? "browser" : "node", format: browser ? "iife" : "esm", target: browser ? "es2022" : "node20"
    });
    if (outputFiles.length !== 1) throw new Error(`${file} 必须构建为单文件，请内联资源`);
    return outputFiles[0].text;
  }

  const files = new Map([[PLUGIN_BUNDLE_FILE, await bundle(entry)]]);
  if (panel) {
    const script = (await bundle(panel, true)).replace(/<\/script/gi, "<\\/script");
    files.set(PLUGIN_UI_FILE, html.replace(SCRIPT_SLOT, () => `<script>${script}</script>`));
  }
  // $schema 只用于源码编辑，暂存产物通过同一份分发预检后再替换，最后更新清单。
  delete manifest.$schema;
  files.set(PLUGIN_MANIFEST_FILE, JSON.stringify(manifest, null, 2) + "\n");
  const dist = path.join(dir, "dist");
  await mkdir(dist, { recursive: true });
  const stage = await mkdtemp(path.join(dist, ".build-"));
  try {
    for (const [name, content] of files) await writeFile(path.join(stage, name), content);
    const issues = await checkPluginDirectory(stage);
    if (issues.length) throw new Error(describeIssues(issues));
    for (const name of files.keys()) await rename(path.join(stage, name), path.join(dist, name));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  console.log(`构建完成：${dist}（${[...files.keys()].join("、")}）`);
}

export async function runProject(command, { target = ".", hostVersion, watch: watching }) {
  const dir = path.resolve(target);
  async function run() {
    const project = await inspectProject(dir, hostVersion);
    const { errors, details, manifest } = project;
    if (!hostVersion && manifest?.minHostVersion) console.error(`提示：未指定 --host-version，未比对 minHostVersion（要求 ${manifest.minHostVersion}）`);
    if (command === "doctor") {
      console.log(`项目诊断：${dir}\n${details.join("\n")}`);
      if (project.output?.isDirectory()) {
        const issues = await checkPluginDirectory(path.join(dir, "dist"), { hostVersion });
        if (issues.length) errors.push(`dist 校验失败，请重新构建：\n${describeIssues(issues)}`);
        else console.log("dist 校验通过");
      } else if (!project.output) console.log("尚未构建，运行 pragent-plugin build 生成 dist");
    }
    if (errors.length) throw new Error(errors.join("\n"));
    if (command === "doctor") console.log("项目诊断通过");
    else await build(dir, project);
  }
  if (!watching) return run();

  // 监听目录而不是单个文件，兼容编辑器的原子替换。连续保存合并，构建之间不重叠。
  const rebuild = () => run().catch(error => console.error(`构建失败，等待修改：${error.message}`));
  let timer, pending;
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { pending = pending.then(rebuild); }, 100);
  }
  const entries = await readdir(dir);
  const root = watch(dir, (_, name) => {
    if (name === PLUGIN_MANIFEST_FILE || name === "tsconfig.json" || name === "package.json" ||
        (!entries.includes("src") && /\.(m?js|ts|html)$/.test(name))) schedule();
  });
  const source = entries.includes("src") ? watch(path.join(dir, "src"), { recursive: true }, schedule) : null;
  function stop() {
    clearTimeout(timer);
    source?.close();
    root.close();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`正在监听：${dir}，按 Ctrl+C 退出`);
  pending = rebuild();
}
