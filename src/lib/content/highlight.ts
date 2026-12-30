import { createHighlighterCore, type HighlighterCore } from "shiki/core";
import { createOnigurumaEngine } from "shiki/engine/oniguruma";
import type { HighlightInput } from "./protocol.ts";

// `shiki/core` + explicit theme/lang imports: the root `shiki` entry is `bundle-full`, which
// emits all 70 themes as chunks and inlines the 466 KB oniguruma wasm as base64.
// 只保留显式映射的主题，首次高亮时再加载 WASM。
const getEngine = (() => {
  let engine: ReturnType<typeof createOnigurumaEngine> | null = null;
  return () => {
    if (!engine) engine = createOnigurumaEngine(import("shiki/wasm"));
    return engine;
  };
})();

let highlighterPromise: Promise<HighlighterCore> | null = null;

// 对常用语法使用静态可解析的模块路径，避免打包后留下浏览器无法解析的裸导入。
const preloadLanguages = () => [
  import("shiki/langs/typescript.mjs"),
  import("shiki/langs/tsx.mjs"),
  import("shiki/langs/javascript.mjs"),
  import("shiki/langs/json.mjs"),
  import("shiki/langs/bash.mjs"),
  import("shiki/langs/markdown.mjs"),
];

const PRELOADED_LANGS = new Set(["typescript", "tsx", "javascript", "json", "bash", "markdown", "js", "ts", "md"]);

// `createHighlighterCore` has no bundled-language table, so on-demand loads must map a
// name to its chunk explicitly. Covers every language `inferLangFromPath` can produce plus
// the common fenced-block languages; anything else falls back to plain text.
// ponytail: explicit ~30-language allowlist; upgrade = `import.meta.glob` over shiki/langs.
const ON_DEMAND_LANGS: Record<string, () => Promise<{ default: unknown }>> = {
  jsx: () => import("shiki/langs/jsx.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  rs: () => import("shiki/langs/rust.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  ps1: () => import("shiki/langs/powershell.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  py: () => import("shiki/langs/python.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  yml: () => import("shiki/langs/yaml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  patch: () => import("shiki/langs/diff.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  golang: () => import("shiki/langs/go.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  cs: () => import("shiki/langs/csharp.mjs"),
  "c#": () => import("shiki/langs/csharp.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rb: () => import("shiki/langs/ruby.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  kt: () => import("shiki/langs/kotlin.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  vue: () => import("shiki/langs/vue.mjs"),
  svelte: () => import("shiki/langs/svelte.mjs"),
  vuehtml: () => import("shiki/langs/vue.mjs"),
  dockerfile: () => import("shiki/langs/docker.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  shell: () => import("shiki/langs/bash.mjs"),
  sh: () => import("shiki/langs/bash.mjs"),
  zsh: () => import("shiki/langs/bash.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  cmake: () => import("shiki/langs/cmake.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  gql: () => import("shiki/langs/graphql.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  latex: () => import("shiki/langs/latex.mjs"),
  tex: () => import("shiki/langs/latex.mjs"),
};

const THEME_LOADERS: Record<string, () => Promise<{ default: unknown }>> = {
  vesper: () => import("shiki/themes/vesper.mjs"),
  "github-light-default": () => import("shiki/themes/github-light-default.mjs"),
  "github-dark-default": () => import("shiki/themes/github-dark-default.mjs"),
  "tokyo-night": () => import("shiki/themes/tokyo-night.mjs"),
  "gruvbox-light-soft": () => import("shiki/themes/gruvbox-light-soft.mjs"),
  "gruvbox-dark-soft": () => import("shiki/themes/gruvbox-dark-soft.mjs"),
  "everforest-light": () => import("shiki/themes/everforest-light.mjs"),
  "everforest-dark": () => import("shiki/themes/everforest-dark.mjs"),
  "catppuccin-latte": () => import("shiki/themes/catppuccin-latte.mjs"),
  "catppuccin-mocha": () => import("shiki/themes/catppuccin-mocha.mjs"),
  "rose-pine-dawn": () => import("shiki/themes/rose-pine-dawn.mjs"),
  "rose-pine-moon": () => import("shiki/themes/rose-pine-moon.mjs"),
};

const SHIKI_COLOR_REPLACEMENTS: Record<string, Record<string, string>> = {
  "github-light-default": { "#6e7781": "#57606a" },
  "tokyo-night": { "#51597d": "#8b95b7" },
  "catppuccin-latte": { "#7c7f93": "#656779", "#fe640b": "#b44b0b", "#1e66f5": "#1858d7" },
  vesper: { "#8b8b8b94": "#9a9a9a" },
};

// 聊天使用应用的代码底色而非 Shiki 原生背景。只校正这块底色上的低对比语法色。
const CHAT_COLOR_REPLACEMENTS: Record<string, Record<string, string>> = {
  "catppuccin-latte": {
    "#40a02b": "#307820", "#e64553": "#bd3944", "#179299": "#12757a", "#209fb5": "#177484",
    "#ea76cb": "#9a4e86", "#df8e1d": "#935e13", "#04a5e5": "#03709c", "#dd7878": "#9d5555",
    "#7287fd": "#5363b9", "#6c6f85": "#66687d", "#dc8a78": "#915b4f",
  },
  "everforest-light": {
    "#f85552": "#ba403e", "#f57d26": "#a45419", "#dfa000": "#8a6300", "#8da101": "#637101",
    "#35a77c": "#267758", "#3a94c5": "#2c7096", "#df69ba": "#a14c86", "#939f91": "#646c63",
  },
  "rose-pine-dawn": {
    "#9893a5": "#6a6774", "#d7827e": "#945a57", "#56949f": "#417079", "#907aa9": "#736287",
    "#b4637a": "#995468", "#797593": "#6a6781", "#ea9d34": "#8f6020",
  },
  "rose-pine-moon": { "#6e6a86": "#938fa9", "#3e8fb0": "#4d98b6" },
};

// 文件预览还会在定位行上叠加选区底色，单独保留一档明暗余量。
const PREVIEW_COLOR_REPLACEMENTS: Record<string, Record<string, string>> = {
  "github-light-default": { "#8250df": "#6e41c4" },
  "catppuccin-latte": {
    "#40a02b": "#286d1e", "#e64553": "#b03140", "#179299": "#106b70", "#209fb5": "#156879",
    "#ea76cb": "#91447e", "#df8e1d": "#865413", "#04a5e5": "#03638f", "#dd7878": "#924f4f",
    "#7287fd": "#4957ac", "#6c6f85": "#585b72", "#dc8a78": "#845147", "#fe640b": "#a04107",
    "#1e66f5": "#154ccc", "#7c7f93": "#5b5e74",
  },
  "everforest-light": {
    "#f85552": "#a63636", "#f57d26": "#944818", "#dfa000": "#785600", "#8da101": "#586503",
    "#35a77c": "#226b50", "#3a94c5": "#26658a", "#df69ba": "#943d79", "#939f91": "#565e54",
  },
  "rose-pine-dawn": {
    "#9893a5": "#5e5b6a", "#d7827e": "#874e4c", "#56949f": "#36636d", "#907aa9": "#675477",
    "#b4637a": "#8d3f5a", "#797593": "#5e5a74", "#ea9d34": "#7f5319",
  },
  "rose-pine-moon": { "#6e6a86": "#a6a1bb", "#3e8fb0": "#60acca" },
};

const inFlightThemes = new Map<string, Promise<void>>();

function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createHighlighterCore({
      themes: [],
      langs: preloadLanguages(),
      engine: getEngine(),
    }).catch((err) => {
      highlighterPromise = null;
      throw err;
    });
  }
  return highlighterPromise;
}

async function ensureThemeLoaded(hl: HighlighterCore, themeName: string): Promise<void> {
  if (hl.getLoadedThemes().includes(themeName)) return;
  let pending = inFlightThemes.get(themeName);
  if (!pending) {
    const loader = THEME_LOADERS[themeName];
    if (!loader) throw new Error(`Unknown Shiki theme: ${themeName}`);
    pending = loader()
      .then((mod) => hl.loadTheme(mod.default as never))
      .finally(() => {
        inFlightThemes.delete(themeName);
      });
    inFlightThemes.set(themeName, pending);
  }
  await pending;
}

// 后台与主线程降级共用语言、主题和着色逻辑，不持有消息级缓存。
export async function computeHighlight(input: HighlightInput): Promise<string | null> {
  const lang = input.lang.toLowerCase();
  if (!lang || lang === "text" || lang === "plain") return null;
  if (!PRELOADED_LANGS.has(lang) && !Object.prototype.hasOwnProperty.call(ON_DEMAND_LANGS, lang)) return null;

  const hl = await getHighlighter();
  await ensureThemeLoaded(hl, input.themeName);
  if (!hl.getLoadedLanguages().includes(lang)) {
    const loader = ON_DEMAND_LANGS[lang];
    if (!loader) return null;
    const mod = await loader();
    await hl.loadLanguage(mod.default as never);
  }
  return hl.codeToHtml(input.code, {
    lang,
    theme: input.themeName,
    // 文件预览由外层滚动区接收焦点，避免 Tab 在同一块源码停两遍。
    tabindex: input.surface === "preview" ? false : 0,
    colorReplacements: {
      ...SHIKI_COLOR_REPLACEMENTS[input.themeName],
      ...(input.surface === "chat" ? CHAT_COLOR_REPLACEMENTS : PREVIEW_COLOR_REPLACEMENTS)[input.themeName],
    },
  });
}
