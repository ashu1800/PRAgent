import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy } from "lucide-react";
import { highlightCodeHtml } from "@/lib/shiki";
import { safeCopyText } from "@/lib/clipboard";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";

import { useSmoothStreamText } from "@/lib/useSmoothStreamText";

function isSafeExternalUrl(raw?: string): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:";
  } catch {
    return false;
  }
}

interface MarkdownRendererProps {
  content: string;
  streaming?: boolean;
}

/**
 * Leading+trailing frame throttle so continuous streaming never starves
 * while capping expensive full-Markdown AST rebuilds during rapid output.
 */
function useThrottledText(value: string, delayMs: number): string {
  const [text, setText] = useState(value);
  const lastUpdatedRef = useRef<number>(0);

  useEffect(() => {
    if (delayMs <= 0) {
      lastUpdatedRef.current = 0;
      setText(value);
      return;
    }
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsed = now - lastUpdatedRef.current;
    if (elapsed >= delayMs) {
      lastUpdatedRef.current = now;
      setText(value);
      return;
    }
    const timer = window.setTimeout(() => {
      lastUpdatedRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
      setText(value);
    }, delayMs - elapsed);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return delayMs <= 0 ? value : text;
}

// Hoisted so element types stay referentially stable: inline objects made
// react-markdown remount every CodeBlock (and re-run Shiki) on each render.
const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS = [rehypeKatex];
const MARKDOWN_COMPONENTS: Components = {
          h1: ({ children }) => (
            <h1 className="text-lg font-semibold text-warning mt-3 mb-1">{children}</h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-base font-semibold text-warning mt-3 mb-1">{children}</h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-sm font-semibold text-tx-primary mt-2 mb-1">{children}</h3>
          ),
          h4: ({ children }) => (
            <h4 className="text-sm font-semibold text-tx-primary mt-2 mb-1">{children}</h4>
          ),
          p: ({ children }) => <p className="leading-relaxed">{children}</p>,
          ul: ({ children }) => (
            <ul className="list-disc pl-5 space-y-1 marker:text-warning">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="list-decimal pl-5 space-y-1 marker:text-warning">{children}</ol>
          ),
          li: ({ children }) => <li className="leading-relaxed">{children}</li>,
          a: ({ href, children }) =>
            isSafeExternalUrl(href) ? (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  openUrl(href).catch(() => {});
                }}
                rel="noreferrer"
                className="text-state-done hover:underline cursor-pointer"
              >
                {children}
              </a>
            ) : (
              <span className="text-tx-secondary">{children}</span>
            ),
          blockquote: ({ children }) => (
            <blockquote className="rounded-r-lg border-l-2 border-warning bg-warning-bg/50 py-1.5 pl-3 pr-2 text-tx-secondary italic">
              {children}
            </blockquote>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-tx-primary">{children}</strong>
          ),
          em: ({ children }) => <em className="text-tx-secondary italic">{children}</em>,
          del: ({ children }) => <del className="text-tx-muted line-through">{children}</del>,
          hr: () => <hr className="my-4 border-bd-subtle" />,
          table: ({ children }) => (
            <div className="overflow-x-auto my-2">
              <table className="w-full border-collapse border border-bd-subtle text-xs">
                {children}
              </table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-bd-subtle bg-warning-bg/40 px-2.5 py-1.5 text-left font-medium text-warning">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border border-bd-subtle px-2.5 py-1.5">{children}</td>
          ),
          // Fenced blocks arrive as <pre><code>; render them at the <pre> level so
          // CodeBlock is not nested inside a <pre> and unlabeled one-liners stay blocks.
          pre({ children }) {
            const codeEl = Array.isArray(children) ? children[0] : children;
            if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(codeEl)) {
              const match = /language-([\w-]+)/.exec(codeEl.props.className || "");
              const raw = String(codeEl.props.children ?? "").replace(/\n$/, "");
              return <CodeBlock lang={match?.[1] || "text"} code={raw} />;
            }
            return <pre>{children}</pre>;
          },
          code({ children, node: _node, ...props }) {
            return (
              <code
                className="rounded bg-code px-1.5 py-0.5 font-mono text-[0.88em] text-warning border border-warning/30"
                {...props}
              >
                {children}
              </code>
            );
          },
};

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(({ content, streaming = false }) => {
  const pacedContent = useSmoothStreamText(content, streaming);
  const renderedContent = useThrottledText(pacedContent, streaming ? 45 : 0);
  // Smooth pacing re-renders every animation frame; only re-parse Markdown when
  // the throttled text actually changes.
  const tree = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={MARKDOWN_COMPONENTS}
      >
        {renderedContent}
      </ReactMarkdown>
    ),
    [renderedContent]
  );
  return (
    <StreamingContext.Provider value={streaming}>
      <div className="prose-dsh text-tx-primary leading-relaxed break-words space-y-2.5 text-[14px]">
        {tree}
      </div>
    </StreamingContext.Provider>
  );
});

MarkdownRenderer.displayName = "MarkdownRenderer";

const StreamingContext = React.createContext(false);

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    lang: string;
    theme: "light" | "dark";
    html: string;
  } | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const hasMountedRef = useRef(false);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const { t } = useI18n();

  const streaming = React.useContext(StreamingContext);

  useEffect(() => {
    let cancelled = false;
    // While streaming, code changes every frame: show plain text and skip Shiki
    // (no flicker, no cache filled with partial snapshots). Highlight once settled.
    if (streaming || code.length > 40_000) {
      setHighlighted(null);
      return;
    }

    const runHighlight = () => {
      highlightCodeHtml(code, lang, resolvedTheme)
        .then((out) => {
          if (!cancelled) {
            setHighlighted(out ? { code, lang, theme: resolvedTheme, html: out } : null);
          }
        })
        .catch(() => {
          if (!cancelled) setHighlighted(null);
        });
    };

    if (!hasMountedRef.current) {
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
  }, [code, lang, resolvedTheme, streaming]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = () => {
    void safeCopyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1600);
    });
  };

  const html =
    highlighted &&
    highlighted.code === code &&
    highlighted.lang === lang &&
    highlighted.theme === resolvedTheme
      ? highlighted.html
      : null;

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-bd-subtle bg-code">
      <div className="flex items-center justify-between border-b border-bd-subtle/80 bg-surface px-3 py-1.5 text-[11px] text-tx-muted">
        <span className="font-mono">{lang}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 hover:text-tx-primary transition-colors"
        >
          {copied ? <Check className="w-3 h-3 text-success" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? t("code.copied") : t("code.copy")}</span>
        </button>
      </div>
      {html ? (
        <div
          className="overflow-x-auto p-3 text-xs leading-relaxed [&>pre]:!bg-transparent [&>pre]:!m-0 [&>pre]:!p-0 [&_code]:font-mono"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-x-auto p-3 font-mono text-xs leading-relaxed text-tx-primary">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
};
