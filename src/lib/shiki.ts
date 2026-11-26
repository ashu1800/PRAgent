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

const MAX_HIGHLIGHT_CACHE = 200;
const highlightCache = new Map<string, string | null>();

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
  const cacheKey = `${themeMode}:${normalized}:${code}`;
  if (highlightCache.has(cacheKey)) {
    return highlightCache.get(cacheKey) ?? null;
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
    if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) {
      const oldestKey = highlightCache.keys().next().value;
      if (oldestKey !== undefined) highlightCache.delete(oldestKey);
    }
    highlightCache.set(cacheKey, html);
    return html;
  } catch {
    return null;
  }
}
