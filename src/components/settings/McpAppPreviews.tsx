import { createElement, useEffect, useRef, useState, type ReactNode } from "react";
import { html, parse, type DefaultTreeAdapterTypes } from "parse5";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";

interface PreviewTool {
  name: string;
  uri: string;
}

const ALLOWED = new Set([
  "article", "section", "div", "span", "figure", "figcaption", "p", "h1", "h2", "h3", "h4", "h5", "h6",
  "blockquote", "br", "hr", "strong", "em", "b", "i", "s", "small", "mark", "code", "pre",
  "ul", "ol", "li", "dl", "dt", "dd", "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td",
]);
const TEXT_ONLY = new Set(["a", "label"]);
const INERT_WRAPPERS = new Set(["main", "header", "footer"]);
const MAX_NODES = 2_000;
const MAX_DEPTH = 32;
const BUTTON = "rounded-md border border-bd-subtle px-2 py-1 text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

function staticPreview(source: string) {
  const document = parse(source);
  const root = document.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "html");
  const body = root?.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "body");
  let visited = 0;
  let limited = false;
  let hasText = false;
  const render = (nodes: DefaultTreeAdapterTypes.ChildNode[], depth: number): ReactNode[] => {
    const children: ReactNode[] = [];
    for (const node of nodes) {
      if (++visited > MAX_NODES || depth > MAX_DEPTH) {
        limited = true;
        break;
      }
      if ("value" in node && node.nodeName === "#text") {
        hasText ||= node.value.trim().length > 0;
        children.push(node.value);
      } else if ("tagName" in node && node.namespaceURI === html.NS.HTML) {
        const tag = node.tagName;
        if (tag === "br" || tag === "hr") {
          children.push(createElement(tag, { key: visited }));
        } else if (ALLOWED.has(tag) || TEXT_ONLY.has(tag) || INERT_WRAPPERS.has(tag)) {
          const element = TEXT_ONLY.has(tag) ? "span" : INERT_WRAPPERS.has(tag) ? "div" : tag;
          children.push(createElement(element, { key: visited }, render(node.childNodes, depth + 1)));
        }
      }
    }
    return children;
  };
  const content = render(body?.childNodes ?? [], 0);
  return { content, hasText, limited };
}

export function McpAppPreviews({ serverId, tools }: { serverId: string; tools: PreviewTool[] }) {
  const { t } = useI18n();
  const [preview, setPreview] = useState<{
    tool: PreviewTool;
    state: "loading" | "error" | "ready";
    result?: ReturnType<typeof staticPreview>;
  } | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const open = async (tool: PreviewTool) => {
    const seq = ++reqSeqRef.current;
    setPreview({ tool, state: "loading" });
    try {
      const source = await api.mcpReadAppPreview(serverId, tool.name, tool.uri);
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPreview({ tool, state: "ready", result: staticPreview(source) });
      }
    } catch {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPreview({ tool, state: "error" });
      }
    }
  };

  return (
    <details className="mt-2 border-t border-bd-subtle pt-2 text-[12px]">
      <summary className="cursor-pointer rounded text-tx-secondary focus-visible:ring-2 focus-visible:ring-accent">
        {t("mcp.apps.title")}
      </summary>
      <p className="my-2 text-tx-muted">{t("mcp.apps.help")}</p>
      <ul className="max-h-48 divide-y divide-bd-subtle overflow-y-auto">
        {tools.map((tool) => (
          <li key={tool.name} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <span className="min-w-0 flex-1 break-all font-mono text-tx-primary">{tool.name}</span>
            <button type="button" className={BUTTON} aria-label={t("mcp.apps.openTool", { name: tool.name })} disabled={preview?.state === "loading"} onClick={() => void open(tool)}>
              {t("mcp.apps.open")}
            </button>
          </li>
        ))}
      </ul>
      {preview && (
        <section aria-label={t("mcp.apps.preview")} aria-busy={preview.state === "loading"} className="mt-2 rounded-lg border border-bd-subtle bg-canvas p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bd-subtle pb-2">
            <span className="min-w-0 flex-1 break-all font-mono text-tx-secondary">{preview.tool.name}</span>
            <button type="button" className={BUTTON} disabled={preview.state === "loading"} onClick={() => setPreview(null)}>{t("mcp.apps.close")}</button>
          </div>
          {preview.state === "loading" && <p role="status" className="mt-2 text-tx-muted">{t("mcp.resources.loading")}</p>}
          {preview.state === "error" && <p role="alert" className="mt-2 text-danger">{t("mcp.apps.error")}</p>}
          {preview.result && (
            <div className="mt-2 max-h-72 overflow-auto break-words text-tx-primary [&_h1]:text-lg [&_h2]:text-base [&_h3]:font-semibold [&_h4]:font-semibold [&_li]:ms-4 [&_ol]:list-decimal [&_p]:my-1 [&_pre]:whitespace-pre-wrap [&_td]:border [&_td]:border-bd-subtle [&_td]:p-1 [&_th]:border [&_th]:border-bd-subtle [&_th]:p-1 [&_ul]:list-disc">
              {preview.result.hasText ? preview.result.content : <p className="text-tx-muted">{t("mcp.apps.empty")}</p>}
              {preview.result.limited && <p role="status" className="text-tx-muted">{t("mcp.apps.limited")}</p>}
            </div>
          )}
        </section>
      )}
    </details>
  );
}
