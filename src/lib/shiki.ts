import type { PalettePreset } from "./experiencePrefs.ts";
import { requestHighlight } from "./content/client.ts";
import type { HighlightInput, TaskOptions, TaskPriority } from "./content/protocol.ts";

const MAX_HIGHLIGHT_CACHE = 120;
const MAX_HIGHLIGHT_CACHE_BYTES = 4 * 1024 * 1024;
const highlightCache = new Map<string, { html: string; bytes: number }>();
let highlightCacheBytes = 0;

const PALETTE_SHIKI_THEMES: Record<PalettePreset, { light: string; dark: string }> = {
  harness: { light: "github-light-default", dark: "github-dark-default" },

  claude: { light: "github-light-default", dark: "vesper" },
  deepseek: { light: "github-light-default", dark: "tokyo-night" },
  aurora: { light: "catppuccin-latte", dark: "tokyo-night" },
  forest: { light: "everforest-light", dark: "everforest-dark" },
  dusk: { light: "catppuccin-latte", dark: "catppuccin-mocha" },
  rose: { light: "rose-pine-dawn", dark: "rose-pine-moon" },
};

export function resolveShikiThemeName(
  themeMode: "light" | "dark",
  palettePreset: PalettePreset = "aurora"
): string {
  const pair = PALETTE_SHIKI_THEMES[palettePreset] ?? PALETTE_SHIKI_THEMES.aurora;
  return themeMode === "dark" ? pair.dark : pair.light;
}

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

function cachedHighlightHtml(cacheKey: string): string | undefined {
  const cached = highlightCache.get(cacheKey);
  if (cached === undefined) return undefined;
  // Refresh LRU order without reallocating the HTML payload.
  highlightCache.delete(cacheKey);
  highlightCache.set(cacheKey, cached);
  return cached.html;
}

function storeHighlight(cacheKey: string, html: string) {
  const entryBytes = html.length * 2;
  if (entryBytes > MAX_HIGHLIGHT_CACHE_BYTES) return;
  while (
    highlightCache.size >= MAX_HIGHLIGHT_CACHE ||
    (highlightCache.size > 0 && highlightCacheBytes + entryBytes > MAX_HIGHLIGHT_CACHE_BYTES)
  ) {
    evictOldestHighlight();
  }
  highlightCache.set(cacheKey, { html, bytes: entryBytes });
  highlightCacheBytes += entryBytes;
}

export function inferLangFromPath(path: string): string {
  const base = path.split(/[\\/]/).pop()?.toLowerCase() || "";
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "make";
  if (base === "cmakelists.txt") return "cmake";
  const ext = base.split(".").pop() || "";
  const map: Record<string, string> = {
    ts: "typescript",
    tsx: "tsx",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "jsx",
    mjs: "javascript",
    cjs: "javascript",
    rs: "rust",
    go: "go",
    java: "java",
    c: "c",
    h: "c",
    cpp: "cpp",
    cc: "cpp",
    cxx: "cpp",
    hpp: "cpp",
    cs: "csharp",
    rb: "ruby",
    php: "php",
    swift: "swift",
    kt: "kotlin",
    kts: "kotlin",
    scala: "scala",
    vue: "vue",
    svelte: "svelte",
    lua: "lua",
    pl: "perl",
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
    ini: "ini",
    yml: "yaml",
    yaml: "yaml",
    sql: "sql",
    graphql: "graphql",
    gql: "graphql",
    tex: "latex",
    diff: "diff",
    patch: "diff",
  };
  return map[ext] || "text";
}

type HighlightWaiter = {
  resolve: (html: string | null) => void;
  cleanup: () => void;
  priority: TaskOptions["priority"];
};

type ActiveHighlight = {
  controller: AbortController;
  waiters: Set<HighlightWaiter>;
};

// 相同代码、语言、主题、显示位置只发一次。最后一个订阅者退出后再撤销共享任务。
const activeHighlights = new Map<string, ActiveHighlight>();

let mainFallbackTail: Promise<unknown> = Promise.resolve();

function scheduleIdle(cb: () => void) {
  if (typeof requestIdleCallback === "function") requestIdleCallback(() => cb(), { timeout: 350 });
  else setTimeout(cb, 0);
}

// 降级时一次只执行一个同步高亮，任务间让出主线程。
function queueMainFallback<T>(work: () => Promise<T>): Promise<T> {
  const run = async () => {
    await new Promise<void>((resolve) => scheduleIdle(resolve));
    return work();
  };
  const result = mainFallbackTail.then(run, run);
  mainFallbackTail = result.catch(() => undefined);
  return result;
}

async function runHighlightRequest(
  code: string,
  lang: string,
  themeName: string,
  surface: "preview" | "chat",
  cacheKey: string,
  entry: ActiveHighlight
): Promise<void> {
  const input: HighlightInput = { code, lang, themeName, surface };
  let html: string | null = null;
  try {
    html = await requestHighlight(input, {
      signal: entry.controller.signal,
      priority: () => {
        let best: TaskPriority = "background";
        for (const { priority } of entry.waiters) {
          const level = typeof priority === "function" ? priority() : priority ?? "normal";
          if (level === "visible") return level;
          if (level === "normal") best = level;
        }
        return best;
      },
    });
  } catch {
    if (entry.controller.signal.aborted) return;
    try {
      // Worker 不可用或计算失败时，退回主线程动态加载高亮模块。
      html = await queueMainFallback(async () => {
        if (entry.controller.signal.aborted) return null;
        const { computeHighlight } = await import("./content/highlight.ts");
        if (entry.controller.signal.aborted) return null;
        return computeHighlight(input);
      });
    } catch {
      html = null;
    }
  }
  if (entry.controller.signal.aborted) return;
  if (html !== null) storeHighlight(cacheKey, html);
  if (activeHighlights.get(cacheKey) === entry) activeHighlights.delete(cacheKey);
  for (const waiter of entry.waiters) {
    waiter.cleanup();
    waiter.resolve(html);
  }
  entry.waiters.clear();
}

export function peekHighlightedHtml(
  code: string,
  lang: string,
  themeMode: "light" | "dark",
  palettePreset: PalettePreset = "aurora",
  surface: "preview" | "chat" = "preview"
): string | null {
  const normalized = lang.toLowerCase();
  if (!normalized || normalized === "text" || normalized === "plain") {
    return null;
  }
  const shikiTheme = resolveShikiThemeName(themeMode, palettePreset);
  return cachedHighlightHtml(`${surface}:${shikiTheme}:${normalized}:${hashCodeKey(code)}`) ?? null;
}

export function highlightCodeHtml(
  code: string,
  lang: string,
  themeMode: "light" | "dark",
  palettePreset: PalettePreset = "aurora",
  surface: "preview" | "chat" = "preview",
  options?: TaskOptions
): Promise<string | null> {
  const signal = options?.signal;
  if (signal?.aborted) return Promise.resolve(null);
  const normalized = lang.toLowerCase();
  if (!normalized || normalized === "text" || normalized === "plain") {
    return Promise.resolve(null);
  }
  const shikiTheme = resolveShikiThemeName(themeMode, palettePreset);
  const cacheKey = `${surface}:${shikiTheme}:${normalized}:${hashCodeKey(code)}`;
  const cached = cachedHighlightHtml(cacheKey);
  if (cached !== undefined) return Promise.resolve(cached);

  return new Promise((resolve) => {
    const existing = activeHighlights.get(cacheKey);
    const entry: ActiveHighlight = existing ?? { controller: new AbortController(), waiters: new Set() };
    if (!existing) {
      activeHighlights.set(cacheKey, entry);
      void runHighlightRequest(code, normalized, shikiTheme, surface, cacheKey, entry);
    }
    const waiter: HighlightWaiter = { resolve, cleanup: () => {}, priority: options?.priority };
    if (signal) {
      const onAbort = () => {
        if (!entry.waiters.delete(waiter)) return;
        waiter.cleanup();
        resolve(null);
        if (entry.waiters.size === 0) {
          if (activeHighlights.get(cacheKey) === entry) activeHighlights.delete(cacheKey);
          entry.controller.abort();
        }
      };
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
    }
    entry.waiters.add(waiter);
  });
}
