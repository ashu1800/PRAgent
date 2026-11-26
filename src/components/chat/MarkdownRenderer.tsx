import React, { memo, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Check, Copy } from "lucide-react";
import { highlightCodeHtml } from "@/lib/shiki";
import { safeCopyText } from "@/lib/clipboard";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";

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

function useThrottledText(value: string, delayMs: number): string {
  const [text, setText] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) {
      setText(value);
      return;
    }
    const timer = window.setTimeout(() => setText(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return delayMs <= 0 ? value : text;
}

export const MarkdownRenderer: React.FC<MarkdownRendererProps> = memo(({ content, streaming = false }) => {
  const renderedContent = useThrottledText(content, streaming ? 80 : 0);
  return (
    <div className="prose-dsh text-tx-primary leading-relaxed break-words space-y-2.5 text-[14px]">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={{
          h1: ({ children }) => <h1 className="text-lg font-semibold mt-3 mb-1">{children}</h1>,
          h2: ({ children }) => <h2 className="text-base font-semibold mt-3 mb-1">{children}</h2>,
          h3: ({ children }) => <h3 className="text-sm font-semibold mt-2 mb-1">{children}</h3>,
          p: ({ children }) => <p className="leading-relaxed">{children}</p>,
          ul: ({ children }) => <ul className="list-disc pl-5 space-y-1">{children}</ul>,
          ol: ({ children }) => <ol className="list-decimal pl-5 space-y-1">{children}</ol>,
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
                className="text-accent hover:underline cursor-pointer"
              >
                {children}
              </a>
            ) : (
              <span className="text-tx-secondary">{children}</span>
            ),
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-accent pl-3 text-tx-secondary italic">
              {children}
            </blockquote>
          ),
          table: ({ children }) => (
            <div className="overflow-x-auto my-2">
              <table className="w-full border-collapse border border-bd-subtle text-xs">
                {children}
              </table>
            </div>
          ),
          th: ({ children }) => (
            <th className="border border-bd-subtle bg-surface px-2.5 py-1.5 text-left font-medium">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border border-bd-subtle px-2.5 py-1.5">{children}</td>
          ),
          code({ className, children, ...props }) {
            const match = /language-([\w-]+)/.exec(className || "");
            const raw = String(children).replace(/\n$/, "");
            const isBlock = Boolean(match) || raw.includes("\n");
            if (!isBlock) {
              return (
                <code
                  className="rounded bg-code px-1.5 py-0.5 font-mono text-[0.88em] border border-bd-subtle/70"
                  {...props}
                >
                  {children}
                </code>
              );
            }
            return <CodeBlock lang={match?.[1] || "text"} code={raw} />;
          },
        }}
      >
        {renderedContent}
      </ReactMarkdown>
    </div>
  );
});

MarkdownRenderer.displayName = "MarkdownRenderer";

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

  useEffect(() => {
    let cancelled = false;
    if (code.length > 40_000) {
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
  }, [code, lang, resolvedTheme]);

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
