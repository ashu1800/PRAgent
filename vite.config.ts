import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import path from "path";
import { createRequire } from "node:module";

const host = process.env.TAURI_DEV_HOST;
const resolveModule = createRequire(import.meta.url).resolve;

/**
 * KaTeX's CSS lists woff2/woff/ttf for every @font-face. Vite emits all three (~800 KB of
 * dead woff+ttf); WebView2/WebKit only ever fetch woff2. Strip the other two at transform
 * time so the file stays the upstream one (no vendored copy to keep in sync).
 */
function trimKatexFontFormats(): Plugin {
  const DEAD_FORMATS = /,url\([^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g;
  return {
    name: "pragent:trim-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!/[\\/]katex[\\/]dist[\\/]katex\.min\.css$/.test(id)) return null;
      return { code: code.replace(DEAD_FORMATS, ""), map: null };
    },
  };
}

// unified/remark/rehype/katex families — kept together so a lazy Markdown chunk
// does not drag the app chunk along.
const MARKDOWN_FAMILY =
  /[/\\](?:katex|react-markdown|remark-|rehype-|micromark|mdast-util-|hast-util-|unist-util-|vfile|unified|hastscript|parse5|character-entities|property-information|space-separated-tokens|comma-separated-tokens|web-namespaces|zwitch|html-void-elements|html-url-attributes|ccount|escape-string-regexp|markdown-table|longest-streak|estree-|devlop|trim-lines|decode-named-character-reference|bail|is-plain-obj|trough|@ungap[\\/]structured-clone|extend|inline-style-parser|style-to-js|style-to-object|stringify-entities)[^/\\]*[/\\]/;

// Shiki serializes HAST via hast-util-to-html, which shares these packages with
// react-markdown. Keep them in a small shared chunk so vendor-shiki does not
// statically pull the larger vendor-markdown chunk onto the initial preload.
const SHIKI_SHARED_HAST =
  /[/\\](?:hast-util-to-html|hast-util-whitespace|property-information|space-separated-tokens|comma-separated-tokens|html-void-elements|stringify-entities|character-entities|ccount|zwitch)[^/\\]*[/\\]/;

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf8")) as {
  version: string;
};

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), trimKatexFontFormats()],
  // Build-time version so the updater UI never carries a hand-maintained fallback.
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  // 内容 Worker 需要分离解析器、语法包和 WASM 的动态导入。
  worker: { format: "es" },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // Vite 开发预构建会共用依赖，统一选取与 Worker 相同的无 DOM 入口。
      "decode-named-character-reference": resolveModule("decode-named-character-reference"),
      "hast-util-from-html-isomorphic": resolveModule("hast-util-from-html-isomorphic"),
    },
  },
  clearScreen: false,
  build: {
    // Tauri 2 ships WebView2 (Chromium ≥120) / WKWebView / WebKitGTK; no legacy targets.
    target: "esnext",
    // WebView2/WebKit support modulepreload natively; skip the polyfill.
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: {
        // Function form: the object form only captures the listed entry modules and leaves
        // sub-paths (react-dom/client, scheduler, zustand/*) in the app chunk.
        manualChunks(id) {
          // 词典由所有视图同步使用，单独缓存，避免每次修改页面都重新打包两套文案。
          if (/[/\\]src[/\\]lib[/\\]i18n\.ts$/.test(id)) return "i18n";
          // 首屏同步读取外观偏好和背景参数，WebGL 渲染器与着色器仍按需加载。
          if (/[/\\]src[/\\]lib[/\\](?:experiencePrefs|motion|motionTokens|backdrop[/\\](?:palettes|playback))\.ts$/.test(id)) {
            return "appearance";
          }
          if (!id.includes("node_modules")) return;
          if (/[/\\](?:react|react-dom|scheduler|zustand)[/\\]/.test(id)) return "vendor-react";
          if (id.includes("lucide-react") || id.includes("@lobehub/")) return "vendor-icons";
          // 500 KB CJS icon table, loaded off the critical path by FileTypeIcon: keep it a
          // standalone lazy chunk (a shared name would get it preloaded with whatever else
          // lands there).
          if (id.includes("material-file-icons")) return;
          // 让 Rollup 分开首屏的 m / LazyMotion 与动态导入的 domMax。
          if (/[/\\](?:motion|framer-motion|motion-dom|motion-utils)[/\\]/.test(id)) return;
          if (SHIKI_SHARED_HAST.test(id)) return "vendor-hast";
          if (MARKDOWN_FAMILY.test(id)) return "vendor-markdown";
          // Language/theme grammar files and the oniguruma wasm: return undefined so Rollup
          // keeps each as its own lazy chunk. A fixed name here would merge all grammars into
          // one chunk and drag the data file each shim re-exports along with it; for the wasm
          // it would inline 600 KB of base64 into the first-paint shiki chunk.
          if (/[\\/](?:@shikijs[\\/])?(?:langs|themes)[\\/]/.test(id)) return;
          if (/wasm-inlined|[\\/]shiki[\\/]dist[\\/]wasm\.mjs$/.test(id)) return;
          if (id.includes("@shikijs/") || /[/\\]shiki[/\\]dist[/\\]/.test(id)) return "vendor-shiki";
          if (id.includes("@xterm/")) return "vendor-xterm";
          return "vendor";
        },
      },
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
