export type FileTypeTone =
  | "react"
  | "typescript"
  | "javascript"
  | "rust"
  | "go"
  | "python"
  | "style"
  | "web"
  | "config"
  | "markdown"
  | "shell"
  | "data"
  | "media"
  | "code";

const FILE_EXTENSION_TONES: Record<string, FileTypeTone> = {
  // React / JSX
  tsx: "react",
  jsx: "react",
  // TypeScript
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  // JavaScript
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  // Rust
  rs: "rust",
  rlib: "rust",
  // Go
  go: "go",
  mod: "go",
  sum: "go",
  // Python
  py: "python",
  pyi: "python",
  pyw: "python",
  ipynb: "python",
  // Styles
  css: "style",
  scss: "style",
  sass: "style",
  less: "style",
  styl: "style",
  // Web / Templates
  html: "web",
  htm: "web",
  vue: "web",
  svelte: "web",
  astro: "web",
  // Config / Structured Data
  json: "config",
  jsonc: "config",
  json5: "config",
  yaml: "config",
  yml: "config",
  toml: "config",
  ini: "config",
  conf: "config",
  xml: "config",
  env: "config",
  lock: "config",
  // Markdown / Docs
  md: "markdown",
  mdx: "markdown",
  txt: "markdown",
  rst: "markdown",
  pdf: "markdown",
  log: "markdown",
  // Shell / Scripts
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "shell",
  psm1: "shell",
  bat: "shell",
  cmd: "shell",
  // Data / DB
  sql: "data",
  prisma: "data",
  csv: "data",
  tsv: "data",
  jsonl: "data",
  db: "data",
  sqlite: "data",
  // Media / Images / Icons
  png: "media",
  jpg: "media",
  jpeg: "media",
  webp: "media",
  gif: "media",
  svg: "media",
  ico: "media",
  icns: "media",
  bmp: "media",
  mp4: "media",
  webm: "media",
  mp3: "media",
  wav: "media",
  // Other Languages
  c: "code",
  h: "code",
  cpp: "code",
  cc: "code",
  cxx: "code",
  hpp: "code",
  cs: "code",
  java: "code",
  kt: "code",
  kts: "code",
  swift: "code",
  rb: "code",
  php: "code",
  lua: "code",
  dart: "code",
  zig: "code",
  proto: "code",
  graphql: "code",
  gql: "code",
};

const EXACT_FILENAMES: Record<string, FileTypeTone> = {
  dockerfile: "shell",
  makefile: "shell",
  procfile: "shell",
  "cargo.toml": "rust",
  "cargo.lock": "rust",
  "go.mod": "go",
  "go.sum": "go",
  "pyproject.toml": "python",
  "requirements.txt": "python",
  "package.json": "config",
  "package-lock.json": "config",
  "pnpm-lock.yaml": "config",
  "tsconfig.json": "typescript",
  ".gitignore": "config",
  ".gitattributes": "config",
  ".editorconfig": "config",
  ".env": "config",
  "readme": "markdown",
  "license": "markdown",
  "changelog": "markdown",
  "skill.md": "markdown",
};

const hashLocation = /#L?(\d+)(?:-L?(\d+))?$/i;
const colonLocation = /:(\d+)(?::\d+)?(?:-(\d+)(?::\d+)?)?$/;

export interface FileLineRange {
  start: number;
  end: number;
}

export function fileLineRange(raw: string): FileLineRange | undefined {
  const value = raw.trim();
  const match = hashLocation.exec(value) ?? colonLocation.exec(value.replace(/\?.*$/, ""));
  if (!match) return undefined;
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start
    ? { start, end }
    : undefined;
}

export function stripFileLocationSuffix(raw: string): string {
  return raw.trim().replace(hashLocation, "").replace(/\?.*$/, "").replace(colonLocation, "");
}

export function extractFileName(raw: string): string {
  const clean = stripFileLocationSuffix(raw);
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? clean;
}

export function getFileTypeTone(rawPathOrName: string): FileTypeTone {
  const name = extractFileName(rawPathOrName).toLowerCase();
  if (!name) return "code";
  if (EXACT_FILENAMES[name]) return EXACT_FILENAMES[name];
  if (name.endsWith(".d.ts")) return "typescript";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1);
    if (FILE_EXTENSION_TONES[ext]) return FILE_EXTENSION_TONES[ext];
  }
  return "code";
}

export function isMarkdownFileRef(raw: string): boolean {
  const clean = stripFileLocationSuffix(raw);
  const lower = extractFileName(clean).toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".mdx");
}

const BROWSER_OPENABLE_EXTENSIONS = new Set([
  "html",
  "htm",
  "xhtml",
  "css",
  "js",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "json5",
  "xml",
  "txt",
  "text",
  "md",
  "mdx",
  "rst",
  "log",
  "csv",
  "tsv",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "ico",
  "avif",
  "pdf",
  "mp4",
  "webm",
  "mp3",
  "wav",
]);

/** File types a browser can display or play directly; source files are previewed in Files instead. */
export function isBrowserOpenableFile(rawPathOrName: string): boolean {
  const lower = extractFileName(rawPathOrName).toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return false;
  return BROWSER_OPENABLE_EXTENSIONS.has(lower.slice(dot + 1));
}

export function isProbableInlineFileCode(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 180 || /[\s"'`<>]/.test(trimmed)) {
    return false;
  }
  if (/^[a-z]+:\/\//i.test(trimmed)) {
    return false;
  }
  const clean = stripFileLocationSuffix(trimmed);
  const base = extractFileName(clean);
  if (!base) return false;
  const lower = base.toLowerCase();
  if (EXACT_FILENAMES[lower]) return true;
  if (lower.endsWith(".d.ts")) return true;
  const dot = lower.lastIndexOf(".");
  if (dot <= 0 || dot === lower.length - 1) return false;
  const ext = lower.slice(dot + 1);
  if (!FILE_EXTENSION_TONES[ext]) return false;
  const hasPathSeparator = /[\\/]/.test(clean);
  // Bare `x.mod` / `x.sum` are almost never files (go.mod / go.sum are matched by name above).
  if (GO_ONLY_EXTENSIONS.has(ext)) return hasPathSeparator;
  // `console.log`, `process.env`, `res.json` read like member access, not files.
  if (MEMBER_ACCESS_RECEIVERS.has(lower.slice(0, dot))) return hasPathSeparator;
  return true;
}

const GO_ONLY_EXTENSIONS = new Set(["mod", "sum"]);

const MEMBER_ACCESS_RECEIVERS = new Set([
  "console",
  "process",
  "import.meta",
  "res",
  "req",
  "response",
  "request",
  "ctx",
  "logger",
  "window",
  "this",
  "self",
  "global",
  "globalthis",
  "os",
  "std",
  "fmt",
]);

export function isLocalFileHref(href?: string): href is string {
  if (!href) return false;
  const trimmed = href.trim();
  if (/^file:\/\//i.test(trimmed)) return true;
  if (trimmed.startsWith("#")) return false;
  if (/^(https?|mailto|tel|javascript|data|blob):/i.test(trimmed)) return false;
  return isProbableInlineFileCode(trimmed);
}

export function parseFileHrefPath(href: string): string {
  const withoutAnchor = stripFileLocationSuffix(href);
  if (/^file:\/\//i.test(withoutAnchor)) {
    try {
      const url = new URL(withoutAnchor);
      let decoded = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(decoded)) {
        decoded = decoded.slice(1);
      } else if (url.host) {
        // file://server/share/x → UNC \\server\share\x; keep the host as a // prefix
        // so downstream absolute-path checks still recognise it.
        decoded = `//${url.host}${decoded}`;
      }
      return decoded;
    } catch {
      return withoutAnchor.replace(/^file:\/{2,3}/i, "");
    }
  }
  return withoutAnchor;
}
