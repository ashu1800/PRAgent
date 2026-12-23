// Assembles the self-contained Custom instructions plugin UI (inline CSS + script, no external assets).
import { readFileSync, writeFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outPath = resolve(here, "../../ui.html");

const css = readFileSync(resolve(here, "styles.css"), "utf8");
const js = ["i18n.js", "app.js"]
  .map((name) => readFileSync(resolve(here, name), "utf8"))
  .join("\n\n");

const escapedCss = css.replace(/<\/style/gi, "<\\/style");
const escapedJs = js.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PRAgent Custom instructions</title>
<style>
${escapedCss}
</style>
</head>
<body data-panel="settings">
<div id="root"></div>
<script>
(() => {
"use strict";
${escapedJs}
})();
</script>
</body>
</html>
`;

if (Buffer.byteLength(html, "utf8") > 2 * 1024 * 1024) {
  throw new Error("ui.html exceeds the 2 MiB plugin UI limit");
}

writeFileSync(outPath, html, "utf8");
console.log(
  `Wrote ${outPath} (${statSync(outPath).size} bytes, ${html.split("\n").length} lines)`
);
