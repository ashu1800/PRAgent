import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { McpPromptGet, McpPromptPage } from "@/types/ipc";

type PromptView = { page: McpPromptPage; trail: (string | undefined)[] };

const buttonClass =
  "rounded-lg border border-bd-subtle px-2.5 py-1.5 text-[12px] text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function McpPromptsPanel({ serverId, disabled }: { serverId: string; disabled: boolean }) {
  const { t } = useI18n();
  const [view, setView] = useState<PromptView | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [args, setArgs] = useState<Record<string, string>>({});
  const [result, setResult] = useState<McpPromptGet | null>(null);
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
  const entry = view?.page.entries.find((item) => item.name === selected) ?? null;

  function selectPrompt(name: string) {
    setSelected(name);
    const next = view?.page.entries.find((item) => item.name === name);
    setArgs(Object.fromEntries((next?.arguments ?? []).map((arg) => [arg.name, ""])));
    setResult(null);
    setError(null);
  }

  async function list(trail: PromptView["trail"] = [undefined]) {
    const seq = ++reqSeqRef.current;
    setPending(true);
    setError(null);
    setSelected(null);
    setResult(null);
    try {
      const page = await api.mcpListPrompts(serverId, trail[trail.length - 1]);
      if (mountedRef.current && seq === reqSeqRef.current) {
        setView({ page, trail });
      }
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setView(null);
        setError(`${t("mcp.prompts.error")}: ${String(err)}`);
      }
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setPending(false);
      }
    }
  }

  async function fetchPrompt(name: string) {
    const definitions = view?.page.entries.find((item) => item.name === name)?.arguments ?? [];
    for (const definition of definitions) {
      if (definition.required && !(args[definition.name] ?? "").trim()) {
        setError(t("mcp.prompts.missingArgument", { name: definition.name }));
        return;
      }
    }
    const seq = ++reqSeqRef.current;
    setPending(true);
    setError(null);
    setResult(null);
    try {
      const filled = Object.fromEntries(
        Object.entries(args).filter(([, value]) => value.trim().length > 0)
      );
      const next = await api.mcpGetPrompt(serverId, name, filled);
      if (mountedRef.current && seq === reqSeqRef.current) {
        setResult(next);
      }
    } catch (err) {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setError(`${t("mcp.prompts.error")}: ${String(err)}`);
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
        {t("mcp.prompts.title")}
      </summary>
      <div className="mt-2 space-y-3" aria-busy={pending}>
        <p className="text-[12px] text-tx-muted">{t("mcp.prompts.help")}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={busy} className={buttonClass} onClick={() => void list()}>
            {t("mcp.prompts.list")}
          </button>
        </div>
        {view && (
          <div className="space-y-2">
            {view.page.entries.length ? (
              <ul className="max-h-60 divide-y divide-bd-subtle overflow-y-auto rounded-lg border border-bd-subtle px-2.5">
                {view.page.entries.map((item) => (
                  <li key={item.name} className="flex flex-wrap items-center gap-2 py-2">
                    <div className="min-w-0 flex-1 basis-40 break-words text-[12px] text-tx-primary">
                      <span className="font-medium">{item.title || item.name}</span>
                      <div className="break-all font-mono text-[11px] text-tx-muted">{item.name}</div>
                      {item.description && <div className="text-[11px] text-tx-muted">{item.description}</div>}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      className={buttonClass}
                      aria-label={`${t("mcp.prompts.preview")} ${item.title || item.name}`}
                      onClick={() => selectPrompt(item.name)}
                    >
                      {t("mcp.prompts.preview")}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-[12px] text-tx-muted">{t("mcp.prompts.empty")}</p>
            )}
            {view.page.truncated && <p className="text-[12px] text-tx-muted">{t("mcp.prompts.pageLimited")}</p>}
            {(view.trail.length > 1 || view.page.nextCursor) && (
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy || view.trail.length < 2}
                  className={buttonClass}
                  onClick={() => void list(view.trail.slice(0, -1))}
                >
                  {t("mcp.prompts.previous")}
                </button>
                <button
                  type="button"
                  disabled={busy || !view.page.nextCursor || view.trail.includes(view.page.nextCursor)}
                  className={buttonClass}
                  onClick={() => {
                    if (view.page.nextCursor) void list([...view.trail, view.page.nextCursor]);
                  }}
                >
                  {t("mcp.prompts.next")}
                </button>
              </div>
            )}
          </div>
        )}
        {entry && (
          <form
            className="space-y-2 rounded-lg border border-bd-subtle p-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy) void fetchPrompt(entry.name);
            }}
          >
            <div className="text-[12px] font-medium text-tx-primary">{entry.title || entry.name}</div>
            {entry.arguments?.length ? (
              <div className="space-y-1.5">
                <div className="text-[11px] text-tx-muted">{t("mcp.prompts.arguments")}</div>
                {entry.arguments.map((arg) => (
                  <label key={arg.name} className="block text-[12px] text-tx-secondary">
                    <span className="mb-1 block">
                      <span className="font-mono text-[11px] text-tx-primary">{arg.name}</span>
                      {arg.required && <span className="ml-1 text-danger">*</span>}
                      {arg.description && <span className="ml-1 text-tx-muted">{arg.description}</span>}
                    </span>
                    <input
                      value={args[arg.name] ?? ""}
                      aria-label={arg.name}
                      onChange={(event) => {
                        const value = event.currentTarget.value;
                        setArgs((prev) => ({ ...prev, [arg.name]: value }));
                      }}
                      maxLength={2048}
                      spellCheck={false}
                      className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-xs focus:border-bd-focus focus:outline-none"
                    />
                  </label>
                ))}
              </div>
            ) : (
              <p className="text-[12px] text-tx-muted">{t("mcp.prompts.noArguments")}</p>
            )}
            <button type="submit" disabled={busy} className={buttonClass}>
              {t("mcp.prompts.fetch")}
            </button>
          </form>
        )}
        {pending && (
          <p role="status" className="text-[12px] text-tx-muted">
            {t("mcp.prompts.loading")}
          </p>
        )}
        {error && (
          <p role="alert" className="break-words text-[12px] text-danger">
            {error}
          </p>
        )}
        {result && (
          <section
            aria-label={t("mcp.prompts.preview")}
            className="max-h-72 space-y-2 overflow-auto rounded-lg border border-bd-subtle bg-canvas p-2.5 text-[12px]"
          >
            {result.truncated && <p className="text-tx-muted">{t("mcp.prompts.truncated")}</p>}
            {result.messages.map((message, messageIndex) => (
              <div key={`${message.role}:${messageIndex}`} className="space-y-1">
                <p className="text-[11px] text-tx-muted">{message.role}</p>
                {message.content.map((part, partIndex) => (
                  <div key={partIndex} className="space-y-1">
                    {part.type === "text" && (
                      <pre className="whitespace-pre-wrap break-words text-tx-primary">{part.text}</pre>
                    )}
                    {part.type === "image" && <p className="text-tx-muted">{t("mcp.prompts.image")}</p>}
                    {part.type === "resource" && (
                      <div className="space-y-1">
                        <p className="break-all font-mono text-[11px] text-tx-muted">{part.uri}</p>
                        {part.binaryOmitted ? (
                          <p className="text-tx-muted">{t("mcp.prompts.binary")}</p>
                        ) : (
                          <pre className="whitespace-pre-wrap break-words text-tx-primary">{part.text}</pre>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ))}
          </section>
        )}
      </div>
    </details>
  );
}
