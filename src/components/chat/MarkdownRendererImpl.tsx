import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Flame,
  Hash,
  Info,
  Lightbulb,
  Sparkles,
  WrapText,
} from "lucide-react";
import { highlightCodeHtml, peekHighlightedHtml } from "@/lib/shiki";
import type { PalettePreset } from "@/lib/experiencePrefs";
import { safeCopyText } from "@/lib/clipboard";
import { toImageDataUrl } from "@/lib/imageData";
import { ChatImage } from "./ChatImage";
import { splitStreamingMarkdownBlocks } from "@/lib/markdownBlocks";
import { remarkGithubAlerts, type GithubAlertKind } from "@/lib/markdownAlerts";
import { remarkMarkdownFileLinks } from "@/lib/markdownFileLinks";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { api } from "@/lib/tauri";
import {
  fileLineRange,
  getFileTypeTone,
  isLocalFileHref,
  isMarkdownFileRef,
  isProbableInlineFileCode,
  parseFileHrefPath,
} from "@/lib/filePresentation";
import { FileTypeIcon } from "@/components/ui/FileTypeIcon";
import { appAlert } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { useAppStore } from "@/stores/useAppStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { translate, useI18n } from "@/lib/i18n";

import { useSmoothStreamText } from "@/lib/useSmoothStreamText";

function extractPlainText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractPlainText).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function openLocalFileHref(href: string) {
  const parsed = parseFileHrefPath(href);
  const { cwd, openFilePreview } = useWorkspaceStore.getState();
  const normParsed = normalizeWorkspacePathKey(parsed);
  const normCwd = cwd ? normalizeWorkspacePathKey(cwd) : "";
  const cleanParsed = parsed.replace(/\\/g, "/").replace(/\/+$/, "");
  const cleanCwd = cwd ? cwd.replace(/\\/g, "/").replace(/\/+$/, "") : "";

  let relPath: string | null = null;
  if (!/^(?:\/|[a-z]:\/)/i.test(cleanParsed)) {
    relPath = cleanParsed.replace(/^\.\//, "");
  } else if (normCwd && (normParsed === normCwd || normParsed.startsWith(`${normCwd}${normParsed.includes("\\") || normCwd.includes("\\") ? "\\" : "/"}`))) {
    relPath = cleanParsed.slice(cleanCwd.length).replace(/^\/+/, "");
  }

  const notify = (key: "chat.fileLinkNoWorkspace" | "chat.fileOpenFailed") => {
    void appAlert({ title: translate(useAppStore.getState().locale, key, { path: parsed }) });
  };

  if (relPath) {
    if (!cwd) {
      notify("chat.fileLinkNoWorkspace");
      return;
    }
    void openFilePreview(relPath, fileLineRange(href)).then((result) => {
      if (result === "file") {
        useAppStore.getState().setActiveMainView("files");
      } else if (result === null) {
        notify("chat.fileOpenFailed");
      }
    });
    return;
  }

  const parentDir = parsed.replace(/[\\/][^\\/]*$/, "") || parsed;
  api.workspaceOpenDir(parentDir).catch(() => notify("chat.fileOpenFailed"));
}

function isSafeExternalUrl(raw?: string): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

export interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
  enableLocalFileMenu?: boolean;
}

/**
 * VSync-aligned frame throttle: avoids mid-frame `setTimeout` AST rebuilds while
 * capping expensive Markdown re-parses during rapid streaming bursts.
 */
function useThrottledText(value: string, delayMs: number): string {
  const [text, setText] = useState(value);
  const lastUpdatedRef = useRef<number>(0);
  const latestValueRef = useRef(value);
  const rafRef = useRef<number | null>(null);
  latestValueRef.current = value;

  useEffect(() => {
    if (delayMs <= 0) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastUpdatedRef.current = 0;
      setText(value);
      return;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = now - lastUpdatedRef.current;
    if (elapsed >= delayMs) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastUpdatedRef.current = now;
      setText(value);
      return;
    }
    if (rafRef.current === null && typeof requestAnimationFrame === "function") {
      const wait = () => {
        const ts = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (ts - lastUpdatedRef.current >= delayMs) {
          rafRef.current = null;
          lastUpdatedRef.current = ts;
          setText(latestValueRef.current);
          return;
        }
        rafRef.current = requestAnimationFrame(wait);
      };
      rafRef.current = requestAnimationFrame(wait);
    }
  }, [value, delayMs]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  return delayMs <= 0 ? value : text;
}

const ALERT_STYLES: Record<
  GithubAlertKind,
  {
    border: string;
    bg: string;
    label: string;
    labelKey: "alert.NOTE" | "alert.TIP" | "alert.IMPORTANT" | "alert.WARNING" | "alert.CAUTION";
    Icon: React.FC<{ className?: string }>;
  }
> = {
  NOTE: {
    border: "border-[#0969da] dark:border-[#388bfd]",
    bg: "bg-[#0969da]/[0.055] dark:bg-[#388bfd]/[0.08]",
    label: "text-[#0969da] dark:text-[#388bfd]",
    labelKey: "alert.NOTE",
    Icon: Info,
  },
  TIP: {
    border: "border-success",
    bg: "bg-success-bg/55",
    label: "text-success",
    labelKey: "alert.TIP",
    Icon: Lightbulb,
  },
  IMPORTANT: {
    border: "border-accent",
    bg: "bg-accent-subtle/45",
    label: "text-accent",
    labelKey: "alert.IMPORTANT",
    Icon: Sparkles,
  },
  WARNING: {
    border: "border-warning",
    bg: "bg-warning-bg/60",
    label: "text-warning",
    labelKey: "alert.WARNING",
    Icon: AlertTriangle,
  },
  CAUTION: {
    border: "border-danger",
    bg: "bg-danger-bg/60",
    label: "text-danger",
    labelKey: "alert.CAUTION",
    Icon: Flame,
  },
};

// Hoisted so element types stay referentially stable: inline objects made
// react-markdown remount every CodeBlock (and re-run Shiki) on each render.
const BASE_REMARK_PLUGINS = [remarkGfm, remarkGithubAlerts, remarkMarkdownFileLinks];
const MATH_REMARK_PLUGINS = [remarkGfm, remarkGithubAlerts, remarkMarkdownFileLinks, remarkMath];
const EMPTY_REHYPE_PLUGINS: never[] = [];
const MATH_REHYPE_PLUGINS = [rehypeKatex];

// KaTeX ships ~19 KB of rules + 20 @font-face entries; only messages with math need it.
// Load once, lazily, on the first chunk that actually contains a math delimiter.
// ponytail: substring sniff; upgrade = let rehype-katex report whether it emitted anything.
const MATH_HINT_RE = /\$\$|\\\(|\\\[|\\\begin\{/;
let katexCssPromise: Promise<void> | null = null;
function ensureKatexCss(markdown: string): void {
  if (katexCssPromise || !MATH_HINT_RE.test(markdown)) return;
  katexCssPromise = import("katex/dist/katex.min.css").then(
    () => {},
    () => {
      katexCssPromise = null;
    }
  );
}
const inlineImage = /^(?:data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]|blob:|asset:|https:\/\/asset\.localhost\/)/i;
const markdownUrlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img" &&
      (inlineImage.test(url) || /^(?:file:\/\/|[a-z]:(?:[\\/]|%5C))/i.test(url))) {
    return url;
  }
  if (key === "href" && isLocalFileHref(url)) {
    const path = parseFileHrefPath(url);
    if (/^file:\/\//i.test(url) || !path.includes(":") || /^[a-z]:[\\/]/i.test(path)) {
      return url;
    }
  }
  return defaultUrlTransform(url);
};

function MarkdownImage({ src = "", alt = "", title }: React.ComponentProps<"img">) {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const source = useMemo(() => {
    if (!src || inlineImage.test(src)) return src;
    if (/^https?:\/\//i.test(src)) {
      return () => api.previewRemoteImage(src).then(toImageDataUrl);
    }
    if (!cwd || src.startsWith("//")) return "";
    return async () => {
      const path = parseFileHrefPath(src);
      const decoded = /^file:\/\//i.test(src) ? path : decodeURIComponent(path);
      const file = await api.workspaceReadFilePreview(cwd, decoded.replace(/\\/g, "/").replace(/^\.\//, ""));
      if (file.kind !== "image" || !file.content || !file.mimeType) return "";
      return toImageDataUrl({ data: file.content, mimeType: file.mimeType });
    };
  }, [src, cwd]);
  return <ChatImage key={`${cwd}:${src}`} source={source} alt={alt} title={title} />;
}

const MARKDOWN_COMPONENTS: Components = {
          h1: ({ children }) => (
            <h1 className="text-[length:calc(var(--dsw-font-size-base)+7px)] leading-[calc(var(--dsw-font-size-base)+16px)] font-bold text-tx-primary mt-3.5 mb-1.5">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-[length:calc(var(--dsw-font-size-base)+5px)] leading-[calc(var(--dsw-font-size-base)+14px)] font-bold text-tx-primary mt-3 mb-1">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-[length:calc(var(--dsw-font-size-base)+4px)] leading-[calc(var(--dsw-font-size-base)+12px)] font-bold text-tx-primary mt-2.5 mb-1">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="text-[length:var(--dsw-font-size-base)] leading-[calc(var(--dsw-font-size-base)+10px)] font-semibold text-tx-primary mt-2 mb-1">
              {children}
            </h4>
          ),
          p: ({ children }) => (
            <p className="leading-[calc(var(--dsw-font-size-base)+10px)]">{children}</p>
          ),
          img: MarkdownImage,
          ul: ({ children }) => (
            <ul className="list-disc pl-5 space-y-1 marker:text-tx-tertiary">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal pl-5 space-y-1 marker:text-tx-tertiary">{children}</ol>
          ),
          li: ({ children }) => (
            <li className="leading-[calc(var(--dsw-font-size-base)+10px)]">{children}</li>
          ),
          a: ({ href, children, node, ...props }) => {
            const localFileMenu = React.useContext(LocalFileMenuContext);
            // An image-only link uses the preview button, not a nested interactive link.
            if (node?.children.length === 1 && node.children[0].type === "element" && node.children[0].tagName === "img") {
              return <>{children}</>;
            }
            if (isLocalFileHref(href)) {
              const targetPath = parseFileHrefPath(href) || extractPlainText(children);
              const tone = getFileTypeTone(targetPath);
              const rawInParens = (props as Record<string, unknown>)["data-in-parens"];
              const inParens = rawInParens === "true" || rawInParens === true;
              const isMd = isMarkdownFileRef(targetPath);
              return (
                <a
                  href="#"
                  title={targetPath}
                  data-local-file-link={localFileMenu ? href : undefined}
                  data-md-file={isMd ? "true" : undefined}
                  data-in-parens={inParens ? "true" : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    openLocalFileHref(href);
                  }}
                  className={`pragent-file-chip pragent-file-tone-${tone}`}
                >
                  <FileTypeIcon filename={targetPath} size={13} />
                  <InsideLinkContext.Provider value={true}>
                    <span>{children}</span>
                  </InsideLinkContext.Provider>
                </a>
              );
            }
            if (isSafeExternalUrl(href)) {
              return (
                <a
                  href={href}
                  onClick={(e) => {
                    e.preventDefault();
                    openUrl(href).catch(() => {
                      appToast.error(translate(useAppStore.getState().locale, "composer.openLinkFailed"));
                    });
                  }}
                  rel="noreferrer"
                  className="dsh-claude-link cursor-pointer"
                >
                  {children}
                </a>
              );
            }
            return <span className="text-tx-secondary">{children}</span>;
          },
          blockquote: ({ children, node: _node, ...props }) => {
            const rawKind = (props as Record<string, unknown>)["data-github-alert"];
            const kind =
              typeof rawKind === "string" && rawKind in ALERT_STYLES
                ? (rawKind as GithubAlertKind)
                : null;
            if (kind) {
              const tone = ALERT_STYLES[kind];
              const AlertIcon = tone.Icon;
              const labelText = translate(useAppStore.getState().locale, tone.labelKey);
              return (
                <div
                  role="note"
                  data-alert-kind={kind}
                  className={`pragent-md-alert my-2 rounded-r-xl border-l-[3px] ${tone.border} ${tone.bg} py-2.5 pl-3.5 pr-3 not-italic text-tx-primary space-y-1.5`}
                >
                  <div className={`pragent-md-alert-head flex items-center gap-1.5 text-[12px] font-semibold tracking-wide leading-5 ${tone.label}`}>
                    <AlertIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0" />
                    <span>{labelText}</span>
                  </div>
                  {children}
                </div>
              );
            }
            return <blockquote>{children}</blockquote>;
          },
          strong: ({ children }) => (
            <strong className="font-semibold text-tx-primary">{children}</strong>
          ),
          em: ({ children }) => <em className="text-tx-secondary italic">{children}</em>,
          del: ({ children }) => <del className="text-tx-muted line-through">{children}</del>,
          hr: () => (
            <div role="separator" aria-orientation="horizontal" className="pragent-md-hr">
              <span aria-hidden="true" className="pragent-md-hr-ornament" />
            </div>
          ),
          table: ({ children }) => <TableScrollFrame>{children}</TableScrollFrame>,
          th: ({ children, node: _node, className: _className, ...props }) => (
            <th {...props}>{children}</th>
          ),
          td: ({ children, node: _node, className: _className, ...props }) => (
            <td {...props}>{children}</td>
          ),
          // Fenced blocks arrive as <pre><code>; render them at the <pre> level so
          // CodeBlock is not nested inside a <pre> and unlabeled one-liners stay blocks.
          pre({ children }) {
            const codeEl = Array.isArray(children) ? children[0] : children;
            if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(codeEl)) {
              const match = /language-([^\s]+)/.exec(codeEl.props.className || "");
              const raw = extractPlainText(codeEl.props.children).replace(/\n$/, "");
              return <CodeBlock lang={match?.[1] || "text"} code={raw} />;
            }
            return <pre>{children}</pre>;
          },
          code({ children, node: _node, className, ...props }) {
            return (
              <InlineCodeChip className={className} {...props}>
                {children}
              </InlineCodeChip>
            );
          },
};

const SettledMarkdownChunk: React.FC<{ content: string }> = memo(({ content }) => {
  const hasMath = MATH_HINT_RE.test(content);
  return (
    <StreamingContext.Provider value={false}>
      <ReactMarkdown
        remarkPlugins={hasMath ? MATH_REMARK_PLUGINS : BASE_REMARK_PLUGINS}
        rehypePlugins={hasMath ? MATH_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {content}
      </ReactMarkdown>
    </StreamingContext.Provider>
  );
});
SettledMarkdownChunk.displayName = "SettledMarkdownChunk";

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(({ content, streaming = false, enableLocalFileMenu = false }) => {
  const pacedContent = useSmoothStreamText(content, streaming);
  useEffect(() => ensureKatexCss(pacedContent), [pacedContent]);
  // Tail-adaptive throttle: a long unsplit tail (ordered list, single paragraph, ref-links doc)
  // costs ~3ms per 1k chars to re-parse, so trade refresh rate for headroom instead of
  // dropping frames. 45ms unchanged up to 4k chars, then ramps to 120ms by ~20k.
  const throttleMs = streaming
    ? Math.min(120, Math.round((45 + Math.max(0, pacedContent.length - 4000) / 230) / 15) * 15)
    : 0;
  const renderedContent = useThrottledText(pacedContent, throttleMs);
  const { settled, tail } = useMemo(
    () =>
      streaming
        ? splitStreamingMarkdownBlocks(renderedContent)
        : { settled: [] as string[], tail: renderedContent },
    [renderedContent, streaming]
  );

  // Smooth pacing re-renders every animation frame; only re-parse Markdown for the
  // mutable tail when streaming, leaving completed prefix blocks memoized.
  const tailTree = useMemo(() => {
    if (!tail) return null;
    const hasMath = MATH_HINT_RE.test(tail);
    return (
      <ReactMarkdown
        remarkPlugins={hasMath ? MATH_REMARK_PLUGINS : BASE_REMARK_PLUGINS}
        rehypePlugins={hasMath ? MATH_REHYPE_PLUGINS : EMPTY_REHYPE_PLUGINS}
        components={MARKDOWN_COMPONENTS}
        urlTransform={markdownUrlTransform}
      >
        {tail}
      </ReactMarkdown>
    );
  }, [tail]);

  return (
    <LocalFileMenuContext.Provider value={enableLocalFileMenu}>
      <StreamingContext.Provider value={streaming}>
        <div
          data-streaming={streaming ? "true" : undefined}
          className="prose-dsh text-tx-primary text-[length:var(--dsw-font-size-base)] leading-[calc(var(--dsw-font-size-base)+9px)] break-words [&>ul+ul]:!mt-0"
        >
          {settled.map((chunk, idx) => (
            <SettledMarkdownChunk key={idx} content={chunk} />
          ))}
          {tailTree}
        </div>
      </StreamingContext.Provider>
    </LocalFileMenuContext.Provider>
  );
});

MarkdownRenderer.displayName = "MarkdownRenderer";

const StreamingContext = React.createContext(false);
const InsideLinkContext = React.createContext(false);
const LocalFileMenuContext = React.createContext(false);

const InlineCodeChip: React.FC<{
  className?: string;
  children?: React.ReactNode;
  [key: string]: unknown;
}> = ({ className, children, ...props }) => {
  const insideLink = React.useContext(InsideLinkContext);
  const localFileMenu = React.useContext(LocalFileMenuContext);
  const plain = extractPlainText(children);
  const hasLangClass = /\blanguage-/.test(String(className ?? ""));
  if (!hasLangClass && plain && isProbableInlineFileCode(plain)) {
    const tone = getFileTypeTone(plain);
    const isMd = isMarkdownFileRef(plain);
    const rawInParens = props["data-in-parens"];
    const inParens = rawInParens === "true" || rawInParens === true;
    if (!insideLink) {
      return (
        <button
          type="button"
          title={plain}
          data-local-file-link={localFileMenu ? plain : undefined}
          data-md-file={isMd ? "true" : undefined}
          data-in-parens={inParens ? "true" : undefined}
          onClick={(e) => {
            e.preventDefault();
            openLocalFileHref(plain);
          }}
          className={`pragent-file-chip pragent-file-chip-clickable pragent-file-tone-${tone}${className ? ` ${className}` : ""}`}
        >
          <FileTypeIcon filename={plain} size={13} />
          <span>{children}</span>
        </button>
      );
    }
    return (
      <code
        data-md-file={isMd ? "true" : undefined}
        data-in-parens={inParens ? "true" : undefined}
        className={`pragent-file-chip pragent-file-tone-${tone}${className ? ` ${className}` : ""}`}
        {...props}
      >
        <FileTypeIcon filename={plain} size={13} />
        <span>{children}</span>
      </code>
    );
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
};

const TableScrollFrame: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t } = useI18n();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const [edges, setEdges] = useState<{ left: boolean; right: boolean }>({ left: false, right: false });
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const sync = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    sync();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", sync);
      return () => window.removeEventListener("resize", sync);
    }
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);

  const handleCopyTsv = () => {
    const tbl = tableRef.current;
    if (!tbl) return;
    const rows = Array.from(tbl.querySelectorAll("tr")).map((tr) =>
      Array.from(tr.querySelectorAll("th,td"))
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join("\t")
    );
    if (rows.length === 0) return;
    void safeCopyText(rows.join("\n")).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className="group/tbl pragent-table-shell"
      data-scroll-left={edges.left ? "true" : undefined}
      data-scroll-right={edges.right ? "true" : undefined}
    >
      <button
        type="button"
        onClick={handleCopyTsv}
        title={copied ? t("table.copied") : t("table.copyTsv")}
        aria-label={copied ? t("table.copied") : t("table.copyTsv")}
        className="pragent-table-copy-btn absolute right-2 top-1.5 z-10 inline-flex items-center gap-1 rounded-md border border-bd-subtle bg-elevated/90 px-1.5 py-0.5 text-[10.5px] text-tx-secondary opacity-0 shadow-sm backdrop-blur-xs transition-opacity group-hover/tbl:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-tx-primary cursor-pointer"
      >
        {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
        <span>{copied ? t("table.copied") : t("table.copyTsv")}</span>
      </button>
      <div
        ref={scrollerRef}
        className="pragent-table-scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          const left = el.scrollLeft > 1;
          const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
          setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
        }}
      >
        <table ref={tableRef} className="pragent-md-table">{children}</table>
      </div>
    </div>
  );
};

const CODE_COLLAPSE_THRESHOLD = 36;

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const streaming = React.useContext(StreamingContext);
  const lines = useMemo(() => code.split("\n"), [code]);
  const lineCount = lines.length;
  const isLongBlock = !streaming && lineCount > CODE_COLLAPSE_THRESHOLD;
  const [copied, setCopied] = useState(false);
  const [lineNumbers, setLineNumbers] = useState(() => lineCount >= 8);
  const [wrapLines, setWrapLines] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    lang: string;
    theme: "light" | "dark";
    palette: PalettePreset;
    html: string;
  } | null>(() => {
    if (streaming || code.length > 40_000) return null;
    const html = peekHighlightedHtml(code, lang, resolvedTheme, palettePreset);
    return html ? { code, lang, theme: resolvedTheme, palette: palettePreset, html } : null;
  });
  const copyTimerRef = useRef<number | null>(null);
  const hasMountedRef = useRef(false);
  const { t } = useI18n();

  useEffect(() => {
    let cancelled = false;
    // While streaming, code changes every frame: show plain text and skip Shiki
    // (no flicker, no cache filled with partial snapshots). Highlight once settled.
    if (streaming || code.length > 40_000) {
      setHighlighted(null);
      return;
    }

    const syncHtml = peekHighlightedHtml(code, lang, resolvedTheme, palettePreset);
    if (syncHtml) {
      setHighlighted((prev) =>
        prev?.code === code &&
        prev.lang === lang &&
        prev.theme === resolvedTheme &&
        prev.palette === palettePreset &&
        prev.html === syncHtml
          ? prev
          : { code, lang, theme: resolvedTheme, palette: palettePreset, html: syncHtml }
      );
      hasMountedRef.current = true;
      return;
    }

    const runHighlight = () => {
      highlightCodeHtml(code, lang, resolvedTheme, palettePreset)
        .then((out) => {
          if (!cancelled) {
            setHighlighted(
              out ? { code, lang, theme: resolvedTheme, palette: palettePreset, html: out } : null
            );
          }
        })
        .catch(() => {
          if (!cancelled) setHighlighted(null);
        });
    };

    if (!hasMountedRef.current || !highlighted) {
      hasMountedRef.current = true;
      runHighlight();
      return () => {
        cancelled = true;
      };
    }

    const timer = window.setTimeout(runHighlight, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [code, lang, resolvedTheme, palettePreset, streaming]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = () => {
    void safeCopyText(code).then((ok) => {
      if (!mountedRef.current) return;
      if (!ok) {
        appToast.error(translate(useAppStore.getState().locale, "trace.copyFailed"));
        return;
      }
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        if (!mountedRef.current) return;
        setCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    });
  };

  const html =
    highlighted &&
    highlighted.code === code &&
    highlighted.lang === lang &&
    highlighted.theme === resolvedTheme &&
    highlighted.palette === palettePreset
      ? highlighted.html
      : null;

  return (
    <div className="group/code md-code-block my-3 overflow-hidden rounded-[var(--ui-radius-card)] border-[0.5px] border-bd-subtle bg-code">
      <div className="pragent-code-header flex items-center justify-between gap-2 border-b-[0.5px] border-bd-subtle/80 bg-elevated/75 px-3 py-1.5 text-[11px] text-tx-muted">
        <div className="flex items-center gap-2 min-w-0">
          <span aria-hidden="true" className="pragent-code-dot h-1.5 w-1.5 rounded-full bg-accent/70 shrink-0" />
          <span className="pragent-code-lang font-mono font-medium text-tx-secondary truncate">{lang}</span>
          {lineCount > 1 && (
            <span className="font-mono text-[10px] text-tx-muted/80 tabular-nums shrink-0">
              {t("code.linesCount", { count: lineCount })}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setLineNumbers((v) => !v)}
            title={t("code.lineNumbers")}
            aria-label={t("code.lineNumbers")}
            aria-pressed={lineNumbers}
            className={`inline-flex h-[24px] w-[24px] items-center justify-center rounded-md transition-all cursor-pointer ${
              lineNumbers
                ? "bg-active text-tx-primary opacity-100"
                : "opacity-35 group-hover/code:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-tx-primary"
            }`}
          >
            <Hash className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            title={t(wrapLines ? "code.unwrap" : "code.wrap")}
            aria-label={t(wrapLines ? "code.unwrap" : "code.wrap")}
            aria-pressed={wrapLines}
            className={`inline-flex h-[24px] w-[24px] items-center justify-center rounded-md transition-all cursor-pointer ${
              wrapLines
                ? "bg-active text-tx-primary opacity-100"
                : "opacity-35 group-hover/code:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-tx-primary"
            }`}
          >
            <WrapText className="w-3 h-3" />
          </button>
          {isLongBlock && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              title={collapsed ? t("code.expand", { count: lineCount }) : t("code.collapse")}
              aria-label={collapsed ? t("code.expand", { count: lineCount }) : t("code.collapse")}
              aria-expanded={!collapsed}
              className="inline-flex h-[24px] items-center gap-0.5 rounded-md px-1 opacity-45 group-hover/code:opacity-100 focus-visible:opacity-100 hover:bg-hover hover:text-tx-primary transition-all cursor-pointer"
            >
              {collapsed ? <ChevronDown className="w-3 h-3" /> : <ChevronUp className="w-3 h-3" />}
            </button>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex h-[24px] items-center gap-1 rounded-md px-1.5 text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-success" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? t("code.copied") : t("code.copy")}</span>
          </button>
        </div>
      </div>
      <div className="relative">
        <div
          data-line-numbers={lineNumbers ? "true" : undefined}
          data-wrap={wrapLines ? "true" : undefined}
          className={`pragent-code-lines overflow-x-auto p-3 text-xs leading-relaxed ${
            collapsed ? "max-h-[260px] overflow-y-hidden" : ""
          }`}
        >
          {html ? (
            <div
              className="[&>pre]:!bg-transparent [&>pre]:!m-0 [&>pre]:!p-0 [&_code]:font-mono"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          ) : (
            <pre className="font-mono text-xs leading-relaxed text-tx-primary">
              <code>
                {lineNumbers
                  ? lines.map((line, i) => (
                      <React.Fragment key={i}>
                        <span className="line">{line}</span>
                        {i < lines.length - 1 ? "\n" : ""}
                      </React.Fragment>
                    ))
                  : code}
              </code>
            </pre>
          )}
        </div>
        {collapsed && (
          <div className="flex items-center justify-center border-t border-bd-subtle/70 bg-gradient-to-t from-elevated via-elevated/95 to-transparent py-1.5">
            <button
              type="button"
              onClick={() => setCollapsed(false)}
              className="inline-flex items-center gap-1 rounded-full border border-bd-subtle bg-surface px-3 py-0.5 text-[11px] font-medium text-tx-secondary hover:border-bd-strong hover:text-tx-primary transition-colors cursor-pointer"
            >
              <ChevronDown className="w-3 h-3" />
              <span>{t("code.expand", { count: lineCount })}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
