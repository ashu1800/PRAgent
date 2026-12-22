import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = process.cwd();
const distDir = path.join(root, "dist");
const indexHtmlPath = path.join(distDir, "index.html");

if (!fs.existsSync(indexHtmlPath)) {
  console.error("dist/index.html is missing; run `pnpm build` first.");
  process.exit(1);
}

const INITAL_GZIP_BUDGET = 560 * 1024;
const MAX_SINGLE_ASSET_RAW_BYTES = 1024 * 1024;

const html = fs.readFileSync(indexHtmlPath, "utf8");
const assetRefs = new Set();
for (const match of html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="(\/assets\/[^"]+)"/g)) {
  assetRefs.add(match[1]);
}

if (assetRefs.size === 0) {
  console.error("No bundled assets were found in dist/index.html.");
  process.exit(1);
}

let totalGzip = 0;
let totalRaw = 0;
const failures = [];

// 即使 gzip 仍有余量，也不能把完整的布局功能或非首屏面板静态打回入口。
const assets = fs.readdirSync(path.join(distDir, "assets"));
const lazyChunks = [
  "ChatView", "PlanReviewCard", "ToolApprovalCard", "UserQuestionCard",
  "content.worker", "MarkdownRendererImpl", "vendor-shiki",
  "motionFeatures", "FileTreeTab", "ChangesDiffTab", "PlanPaneTab", "PluginsTab", "TerminalTab", "SettingsModal",
];
for (const name of lazyChunks) {
  const chunk = assets.find((file) => file.startsWith(`${name}-`) && file.endsWith(".js"));
  if (!chunk || assetRefs.has(`/assets/${chunk}`)) {
    failures.push(`expected a separate lazy chunk for ${name}`);
  }
}

for (const ref of [...assetRefs].sort()) {
  const filePath = path.join(distDir, ref.replace(/^\//, ""));
  if (!fs.existsSync(filePath)) {
    failures.push(`referenced asset does not exist: ${ref}`);
    continue;
  }
  const raw = fs.readFileSync(filePath);
  const gzipBytes = zlib.gzipSync(raw, { level: 9 }).length;
  totalRaw += raw.length;
  totalGzip += gzipBytes;
  console.log(
    `${ref.padEnd(52)} raw=${String(raw.length).padStart(8)}  gzip=${String(gzipBytes).padStart(8)}`
  );
  if (raw.length > MAX_SINGLE_ASSET_RAW_BYTES) {
    failures.push(
      `preloaded asset exceeds ${MAX_SINGLE_ASSET_RAW_BYTES} raw bytes: ${ref} (${raw.length})`
    );
  }
}

console.log(
  `\nInitial preload total: raw=${totalRaw} bytes, gzip=${totalGzip} bytes (budget ${INITAL_GZIP_BUDGET})`
);

if (totalGzip > INITAL_GZIP_BUDGET) {
  failures.push(
    `initial preload gzip size ${totalGzip} exceeds budget ${INITAL_GZIP_BUDGET}`
  );
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Bundle budget check passed.");
