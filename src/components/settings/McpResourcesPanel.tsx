import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { McpResourcePage, McpResourceRead } from "@/types/ipc";

type View = { templates: boolean; page: McpResourcePage; trail: (string | undefined)[] };

const buttonClass = "rounded-lg border border-bd-subtle px-2.5 py-1.5 text-[12px] text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function McpResourcesPanel({ serverId, disabled }: { serverId: string; disabled: boolean }) {
  const { t } = useI18n();
  const [view, setView] = useState<View | null>(null);
  const [uri, setUri] = useState("");
  const [preview, setPreview] = useState<McpResourceRead | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const busy = disabled || pending;
  const canRead = !busy && Boolean(uri.trim()) && !/[{}]/.test(uri);

  async function list(templates: boolean, trail: View["trail"] = [undefined]) {
    const seq = ++reqSeqRef.current;
    setPending(true);
    setError(null);
    setPreview(null);
    try {
      const page = await api.mcpListResources(serverId, templates, trail[trail.length - 1]);
      if (mountedRef.current && seq === reqSeqRef.current) {
        setView({ templates, page, trail });
      }
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setView(null);
        setError(`${t("mcp.resources.error")}: ${String(err)}`);
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPending(false);
      }
    }
  }

  async function read(selectedUri: string) {
    const seq = ++reqSeqRef.current;
    setPending(true);
    setError(null);
    setPreview(null);
    try {
      const nextPreview = await api.mcpReadResource(serverId, selectedUri);
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPreview(nextPreview);
      }
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setError(`${t("mcp.resources.error")}: ${String(err)}`);
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPending(false);
      }
    }
  }

  return (
    <details className="mt-2 border-t border-bd-subtle pt-2">
      <summary className="cursor-pointer rounded text-[12px] text-tx-secondary focus-visible:ring-2 focus-visible:ring-accent">
        {t("mcp.resources.title")}
      </summary>
      <div className="mt-2 space-y-3" aria-busy={pending}>
        <p className="text-[12px] text-tx-muted">{t("mcp.resources.help")}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} className={buttonClass} onClick={() => void list(false)}>{t("mcp.resources.list")}</button>
          <button type="button" disabled={busy} className={buttonClass} onClick={() => void list(true)}>{t("mcp.resources.templates")}</button>
        </div>
        {view && (
          <div className="space-y-2">
            {view.page.entries.length ? (
              <ul className="max-h-60 divide-y divide-bd-subtle overflow-y-auto rounded-lg border border-bd-subtle px-2.5">
                {view.page.entries.map((entry, index) => (
                  <li key={`${entry.uri ?? entry.uriTemplate}:${index}`} className="flex flex-wrap items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 basis-40 break-words text-[12px] text-tx-primary">
                      <span className="font-medium">{entry.name}</span>
                      <div className="break-all font-mono text-[11px] text-tx-muted">{entry.uri ?? entry.uriTemplate}</div>
                      {entry.description && <div className="text-[11px] text-tx-muted">{entry.description}</div>}
                    </div>
                    <button type="button" disabled={busy} className={buttonClass} onClick={() => {
                      if (entry.uri) {
                        setUri(entry.uri);
                        void read(entry.uri);
                      } else if (entry.uriTemplate) {
                        setError(null);
                        setPreview(null);
                        setUri(entry.uriTemplate);
                      }
                    }}>{t(entry.uri ? "mcp.resources.preview" : "mcp.resources.useTemplate")}</button>
                  </li>
                ))}
              </ul>
            ) : <p className="text-[12px] text-tx-muted">{t("mcp.resources.empty")}</p>}
            {view.page.truncated && <p className="text-[12px] text-tx-muted">{t("mcp.resources.pageLimited")}</p>}
            {(view.trail.length > 1 || view.page.nextCursor) && (
              <div className="flex gap-2">
                <button type="button" disabled={busy || view.trail.length < 2} className={buttonClass} onClick={() => void list(view.templates, view.trail.slice(0, -1))}>{t("mcp.resources.previous")}</button>
                <button type="button" disabled={busy || !view.page.nextCursor || view.trail.includes(view.page.nextCursor)} className={buttonClass} onClick={() => {
                  if (view.page.nextCursor) void list(view.templates, [...view.trail, view.page.nextCursor]);
                }}>{t("mcp.resources.next")}</button>
              </div>
            )}
          </div>
        )}
        <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
          event.preventDefault();
          if (canRead) void read(uri.trim());
        }}>
          <label className="min-w-0 flex-1 basis-44 text-[12px] text-tx-secondary">
            <span className="mb-1 block">{t("mcp.resources.uri")}</span>
            <input value={uri} onChange={(event) => setUri(event.currentTarget.value)} maxLength={2048} spellCheck={false} className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none" />
          </label>
          <button type="submit" disabled={!canRead} className={buttonClass}>{t("mcp.resources.read")}</button>
        </form>
        {pending && <p role="status" className="text-[12px] text-tx-muted">{t("mcp.resources.loading")}</p>}
        {error && <p role="alert" className="break-words text-[12px] text-danger">{error}</p>}
        {preview && (
          <section aria-label={t("mcp.resources.preview")} className="max-h-72 space-y-2 overflow-auto rounded-lg border border-bd-subtle bg-canvas p-2.5 text-[12px]">
            {preview.truncated && <p className="text-tx-muted">{t("mcp.resources.textLimited")}</p>}
            {preview.contents.map((part, index) => (
              <div key={`${part.uri}:${index}`} className="space-y-1">
                <p className="break-all font-mono text-[11px] text-tx-muted">{part.uri}</p>
                {part.binaryOmitted ? <p className="text-tx-muted">{t("mcp.resources.binary")}</p> : <pre className="whitespace-pre-wrap break-words text-tx-primary">{part.text}</pre>}
              </div>
            ))}
          </section>
        )}
      </div>
    </details>
  );
}
