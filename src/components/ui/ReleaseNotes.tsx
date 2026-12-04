import React, { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { openUrl } from "@tauri-apps/plugin-opener";

const REMARK_PLUGINS = [remarkGfm];

function openExternal(href: string) {
  if (!/^https?:\/\//i.test(href)) return;
  void openUrl(href).catch(() => window.open(href, "_blank", "noopener"));
}

const SectionTitle: React.FC<{ children?: React.ReactNode }> = ({ children }) => (
  <p className="text-[12px] font-semibold text-tx-primary">{children}</p>
);

const components: Components = {
  h1: SectionTitle,
  h2: SectionTitle,
  h3: ({ children }) => <p className="font-medium text-tx-primary">{children}</p>,
  p: ({ children }) => <p className="leading-relaxed">{children}</p>,
  ul: ({ children }) => (
    <ul className="list-disc space-y-1 pl-4 marker:text-tx-muted">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="list-decimal space-y-1 pl-4 marker:text-tx-muted">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-relaxed pl-0.5">{children}</li>,
  strong: ({ children }) => <strong className="font-semibold text-tx-primary">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  hr: () => <hr className="my-2 border-bd-subtle" />,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-bd-subtle pl-2.5 text-tx-muted">{children}</blockquote>
  ),
  a: ({ href, children }) => (
    <a
      href={href}
      className="text-accent underline underline-offset-2 hover:opacity-80"
      onClick={(event) => {
        if (!href) return;
        event.preventDefault();
        openExternal(href);
      }}
    >
      {children}
    </a>
  ),
  code: ({ children }) => (
    <code className="rounded bg-surface px-1 py-px font-mono text-[0.95em] text-tx-primary">
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="overflow-x-auto rounded-lg border border-bd-subtle bg-surface/80 px-2.5 py-2 font-mono text-[11px] leading-relaxed">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b border-bd-subtle py-1 pr-3 font-medium text-tx-primary">{children}</th>
  ),
  td: ({ children }) => <td className="border-b border-bd-subtle/60 py-1 pr-3 align-top">{children}</td>,
};

export interface ReleaseNotesProps {
  notes?: string | null;
  className?: string;
}

/**
 * Renders release notes as compact Markdown. Older releases stored a single
 * plain sentence, which still renders fine as a paragraph.
 */
export const ReleaseNotes: React.FC<ReleaseNotesProps> = memo(({ notes, className = "" }) => {
  const text = (notes ?? "").trim();
  if (!text) return null;
  return (
    <div className={`space-y-1.5 break-words ${className}`.trim()}>
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});

ReleaseNotes.displayName = "ReleaseNotes";
