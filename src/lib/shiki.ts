import { createHighlighter, type Highlighter } from "shiki";

let highlighterPromise: Promise<Highlighter> | null = null;

const PRELOADED_LANGS = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "rust",
  "json",
  "css",
  "html",
  "markdown",
  "bash",
  "powershell",
  "python",
  "toml",
  "yaml",
  "sql",
  "diff",
];

const MAX_HIGHLIGHT_CACHE = 120;
const MAX_HIGHLIGHT_CACHE_BYTES = 4 * 1024 * 1024;
const highlightCache = new Map<string, { html: string; bytes: number }>();
let highlightCacheBytes = 0;

function hashCodeKey(code: string): string {
  // Dual 32-bit FNV-1a/DJB hashes + length prevent pinning 40KB source strings in Map keys.
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2, 33) ^ ch;
  }
  return `${code.length}:${h1 >>> 0}:${h2 >>> 0}`;
}

function evictOldestHighlight() {
  const oldest = highlightCache.entries().next().value;
  if (!oldest) return;
  const [key, entry] = oldest;
  highlightCache.delete(key);
  highlightCacheBytes = Math.max(0, highlightCacheBytes - entry.bytes);
}

function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighter({
      themes: ["github-light", "github-dark"],
      langs: PRELOADED_LANGS,
    }).catch((err) => {
      highlighterPromise = null;
      throw err;
    });
  }
  return highlighterPromise;
}

export function inferLangFromPath(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    rs: "rust",
    json: "json",
    jsonl: "json",
    css: "css",
    html: "html",
    htm: "html",
    md: "markdown",
    mdx: "markdown",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    ps1: "powershell",
    py: "python",
    toml: "toml",
    yml: "yaml",
    yaml: "yaml",
    sql: "sql",
    diff: "diff",
    patch: "diff",
  };
  return map[ext] || "text";
}

export async function highlightCodeHtml(
  code: string,
  lang: string,
  themeMode: "light" | "dark"
): Promise<string | null> {
  const normalized = lang.toLowerCase();
  if (!normalized || normalized === "text" || normalized === "plain") {
    return null;
  }
  const cacheKey = `${themeMode}:${normalized}:${hashCodeKey(code)}`;
  const cached = highlightCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh LRU order without reallocating the HTML payload.
    highlightCache.delete(cacheKey);
    highlightCache.set(cacheKey, cached);
    return cached.html;
  }
  try {
    const hl = await getHighlighter();
    const loaded = hl.getLoadedLanguages();
    if (!loaded.includes(normalized)) {
      try {
        await hl.loadLanguage(normalized as never);
      } catch {
        return null;
      }
    }
    const html = hl.codeToHtml(code, {
      lang: normalized,
      theme: themeMode === "dark" ? "github-dark" : "github-light",
    });
    const entryBytes = html.length * 2;
    while (
      highlightCache.size >= MAX_HIGHLIGHT_CACHE ||
      (highlightCache.size > 0 && highlightCacheBytes + entryBytes > MAX_HIGHLIGHT_CACHE_BYTES)
    ) {
      evictOldestHighlight();
    }
    highlightCache.set(cacheKey, { html, bytes: entryBytes });
    highlightCacheBytes += entryBytes;
    return html;
  } catch {
    return null;
  }
}
