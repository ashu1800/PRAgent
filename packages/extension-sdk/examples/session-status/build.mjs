import { readFile, writeFile } from "node:fs/promises";
import { build } from "esbuild";

// 在示例项目目录运行 node build.mjs。宿主只复制 dist 下的三个固定文件。
await build({
  entryPoints: ["index.mjs"], bundle: true, platform: "node", target: "node20",
  format: "esm", outfile: "dist/bundle.mjs"
});
// $schema 指向源码目录中的编辑器提示文件，不随插件分发。
const manifest = JSON.parse(await readFile("plugin.json", "utf8"));
delete manifest.$schema;
await writeFile("dist/plugin.json", JSON.stringify(manifest, null, 2) + "\n");
const { outputFiles } = await build({
  entryPoints: ["panel.mjs"], bundle: true, platform: "browser", format: "iife", write: false
});
// 沙箱不加载外部脚本，面板代码必须内联。
const script = outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
await writeFile("dist/ui.html", `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>会话概览</title>
<style>
  body{display:flex;flex-wrap:wrap;align-items:center;gap:12px;color:CanvasText;font:14px/1.6 system-ui}
  button{padding:6px 14px;font:inherit;cursor:pointer}button:disabled{cursor:wait}
</style>
<body><output>正在读取会话…</output><button type="button">刷新</button>
<script>${script}</script></body></html>`);
