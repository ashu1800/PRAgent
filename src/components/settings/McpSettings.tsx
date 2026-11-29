import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  CircleSlash,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { Checkbox } from "@/components/ui/FormControls";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
import type { McpServerConfig, McpServerStatus, McpState } from "@/types/ipc";

type Transport = "stdio" | "http";

interface Draft {
  id: string;
  transport: Transport;
  command: string;
  argsText: string;
  envText: string;
  cwd: string;
  url: string;
  headersText: string;
  disabled: boolean;
}

const EMPTY_DRAFT: Draft = {
  id: "",
  transport: "stdio",
  command: "",
  argsText: "",
  envText: "",
  cwd: "",
  url: "",
  headersText: "",
  disabled: false,
};

function linesToText(lines: string[] | undefined): string {
  return (lines ?? []).join("\n");
}

function textToLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function textToPairs(text: string): Record<string, string> {
  const pairs: Record<string, string> = {};
  for (const line of textToLines(text)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    pairs[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return pairs;
}

// Env values and headers often carry API keys: never echo them back into the
// form. An untouched masked value is restored from the saved config on save.
const SECRET_MASK = "********";

function maskedPairsToText(pairs: Record<string, string> | undefined): string {
  return Object.entries(pairs ?? {})
    .map(([key, value]) => `${key}=${value ? SECRET_MASK : ""}`)
    .join("\n");
}

function unmaskPairs(
  pairs: Record<string, string>,
  saved: Record<string, string> | undefined
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(pairs)) {
    if (value !== SECRET_MASK) out[key] = value;
    else if (saved?.[key] !== undefined) out[key] = saved[key];
  }
  return out;
}

function firstInvalidPairLine(text: string): string | null {
  return textToLines(text).find((line) => line.indexOf("=") <= 0) ?? null;
}

function draftFromServer(id: string, config: McpServerConfig): Draft {
  const transport: Transport =
    config.transport === "http" ||
    config.transport === "streamable-http" ||
    config.transport === "streamable_http" ||
    (!config.command && Boolean(config.url))
      ? "http"
      : "stdio";
  return {
    id,
    transport,
    command: config.command ?? "",
    argsText: linesToText(config.args),
    envText: maskedPairsToText(config.env),
    cwd: config.cwd ?? "",
    url: config.url ?? "",
    headersText: maskedPairsToText(config.headers),
    disabled: Boolean(config.disabled),
  };
}

function statusMeta(status: McpServerStatus) {
  switch (status.status) {
    case "running":
      return {
        icon: CheckCircle2,
        className: "text-success",
        dot: "bg-success",
      };
    case "error":
      return { icon: AlertCircle, className: "text-danger", dot: "bg-danger" };
    case "disabled":
      return { icon: CircleSlash, className: "text-tx-muted", dot: "bg-tx-muted" };
    default:
      return { icon: CircleSlash, className: "text-warning", dot: "bg-warning" };
  }
}

export const McpSettings: React.FC = () => {
  const { t } = useI18n();
  const [state, setState] = useState<McpState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      setState(await api.mcpGetState());
      setError(null);
    } catch (err) {
      setError(`${t("mcp.loadFailed")}: ${String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!draft) return;
    const id = draft.id.trim();
    if (!id) {
      setError(t("mcp.fieldRequired", { field: t("mcp.id") }));
      return;
    }
    const existing = state?.config.mcpServers[id];
    if (!editingId && existing) {
      setError(t("mcp.idExists", { id }));
      return;
    }
    if (draft.transport === "stdio" && !draft.command.trim()) {
      setError(t("mcp.fieldRequired", { field: t("mcp.command") }));
      return;
    }
    if (draft.transport === "http" && !/^https?:\/\//i.test(draft.url.trim())) {
      setError(t("mcp.invalidUrl"));
      return;
    }
    const badLine = firstInvalidPairLine(
      draft.transport === "stdio" ? draft.envText : draft.headersText
    );
    if (badLine) {
      setError(t("mcp.invalidPair", { line: badLine }));
      return;
    }
    // Secrets come from the entry being edited (its id may have been renamed).
    const saved = editingId ? state?.config.mcpServers[editingId] : undefined;
    const server: McpServerConfig = {
      ...(existing ?? {}),
      transport: draft.transport,
      disabled: draft.disabled,
    };
    if (draft.transport === "stdio") {
      server.command = draft.command.trim();
      server.args = textToLines(draft.argsText);
      server.env = unmaskPairs(textToPairs(draft.envText), saved?.env);
      if (draft.cwd.trim()) server.cwd = draft.cwd.trim();
      delete server.url;
      delete server.headers;
    } else {
      server.url = draft.url.trim();
      server.headers = unmaskPairs(textToPairs(draft.headersText), saved?.headers);
      delete server.command;
      delete server.args;
      delete server.env;
      delete server.cwd;
    }
    setBusyId(id);
    try {
      setState(await api.mcpSaveServer(id, server));
      setDraft(null);
      setEditingId(null);
      setError(null);
    } catch (err) {
      setError(`${t("mcp.saveFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (id: string) => {
    const ok = await appConfirm({
      title: id,
      message: t("mcp.deleteConfirm", { id }),
      destructive: true,
    });
    if (!ok) return;
    setBusyId(id);
    try {
      setState(await api.mcpDeleteServer(id));
      setError(null);
    } catch (err) {
      setError(`${t("mcp.deleteFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const reconnect = async (id: string) => {
    setBusyId(id);
    try {
      setState(await api.mcpRestartServer(id));
      setError(null);
    } catch (err) {
      setError(`${t("mcp.reconnectFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const reconnectAll = async () => {
    setBusyId("*");
    try {
      setState(await api.mcpRestartAll());
      setError(null);
    } catch (err) {
      setError(`${t("mcp.reconnectFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="max-w-2xl space-y-4">
      <div>
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-[15px] font-semibold text-tx-primary">{t("mcp.title")}</h3>
            <p className="mt-0.5 text-[11px] text-tx-muted">{t("mcp.description")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void reconnectAll()}
              disabled={busyId !== null}
              className="inline-flex items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface px-2.5 py-1.5 text-[11px] text-tx-secondary hover:bg-hover disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busyId === "*" ? "animate-spin" : ""}`} />
              {t("mcp.refreshAll")}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingId(null);
                setDraft({ ...EMPTY_DRAFT });
              }}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-[11px] font-medium text-brand-fg hover:opacity-90"
            >
              <Plus className="h-3.5 w-3.5" />
              {t("mcp.add")}
            </button>
          </div>
        </div>
        {state && (
          <div className="mt-2 truncate font-mono text-[10px] text-tx-muted">
            {t("mcp.configPath")}: {state.configPath}
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-start justify-between gap-2 rounded-xl bg-danger-bg px-3 py-2 text-[11px] text-danger">
          <span className="break-words">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label={t("chat.dismiss")} className="shrink-0">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {draft && (
        <form
          onSubmit={(event) => void save(event)}
          className="space-y-3 rounded-2xl border border-bd-strong bg-surface p-3.5"
        >
          <div className="flex items-center justify-between">
            <h4 className="text-[12px] font-semibold text-tx-primary">
              {editingId ? t("mcp.editTitle") : t("mcp.newTitle")}
            </h4>
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setEditingId(null);
              }}
              className="rounded-lg p-1 text-tx-muted hover:bg-hover hover:text-tx-primary"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block text-[11px] text-tx-secondary">
              <span className="mb-1 block">{t("mcp.id")}</span>
              <input
                value={draft.id}
                disabled={editingId !== null}
                onChange={(event) => setDraft({ ...draft, id: event.target.value })}
                placeholder="my-server"
                className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none disabled:opacity-60"
              />
            </label>
            <label className="block text-[11px] text-tx-secondary">
              <span className="mb-1 block">{t("mcp.transport")}</span>
              <select
                value={draft.transport}
                onChange={(event) =>
                  setDraft({ ...draft, transport: event.target.value as Transport })
                }
                className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-xs focus:border-bd-focus focus:outline-none"
              >
                <option value="stdio">stdio</option>
                <option value="http">Streamable HTTP</option>
              </select>
            </label>
          </div>

          {draft.transport === "stdio" ? (
            <>
              <label className="block text-[11px] text-tx-secondary">
                <span className="mb-1 block">{t("mcp.command")}</span>
                <input
                  value={draft.command}
                  onChange={(event) => setDraft({ ...draft, command: event.target.value })}
                  placeholder={t("mcp.stdioHint")}
                  className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none"
                />
              </label>
              <label className="block text-[11px] text-tx-secondary">
                <span className="mb-1 block">{t("mcp.args")}</span>
                <textarea
                  value={draft.argsText}
                  onChange={(event) => setDraft({ ...draft, argsText: event.target.value })}
                  rows={3}
                  className="w-full resize-y rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none"
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-[11px] text-tx-secondary">
                  <span className="mb-1 block">{t("mcp.env")}</span>
                  <textarea
                    value={draft.envText}
                    onChange={(event) => setDraft({ ...draft, envText: event.target.value })}
                    rows={3}
                    placeholder="API_KEY=..."
                    className="w-full resize-y rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[10px] focus:border-bd-focus focus:outline-none"
                  />
                </label>
                <label className="block text-[11px] text-tx-secondary">
                  <span className="mb-1 block">{t("mcp.cwd")}</span>
                  <input
                    value={draft.cwd}
                    onChange={(event) => setDraft({ ...draft, cwd: event.target.value })}
                    className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none"
                  />
                </label>
              </div>
            </>
          ) : (
            <>
              <label className="block text-[11px] text-tx-secondary">
                <span className="mb-1 block">{t("mcp.url")}</span>
                <input
                  value={draft.url}
                  onChange={(event) => setDraft({ ...draft, url: event.target.value })}
                  placeholder={t("mcp.httpHint")}
                  className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none"
                />
              </label>
              <label className="block text-[11px] text-tx-secondary">
                <span className="mb-1 block">{t("mcp.headers")}</span>
                <textarea
                  value={draft.headersText}
                  onChange={(event) => setDraft({ ...draft, headersText: event.target.value })}
                  rows={3}
                  placeholder="Authorization=Bearer ..."
                  className="w-full resize-y rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[10px] focus:border-bd-focus focus:outline-none"
                />
              </label>
            </>
          )}

          <label className="group flex items-center gap-2 text-[11px] text-tx-secondary cursor-pointer select-none">
            <Checkbox
              checked={draft.disabled}
              onChange={(disabled) => setDraft({ ...draft, disabled })}
            />
            <span>{t("mcp.disabled")}</span>
          </label>

          <div className="flex justify-end gap-2 border-t border-bd-subtle pt-3">
            <button
              type="button"
              onClick={() => {
                setDraft(null);
                setEditingId(null);
              }}
              className="rounded-lg px-3 py-1.5 text-[11px] text-tx-secondary hover:bg-hover"
            >
              {t("mcp.cancel")}
            </button>
            <button
              type="submit"
              disabled={busyId !== null}
              className="rounded-lg bg-accent px-3 py-1.5 text-[11px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-50"
            >
              {t("mcp.save")}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="py-10 text-center text-[11px] text-tx-muted">
          <RefreshCw className="mx-auto mb-2 h-4 w-4 animate-spin" />
        </div>
      ) : state && state.servers.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-bd-strong px-4 py-10 text-center text-[11px] text-tx-muted">
          {t("mcp.empty")}
        </div>
      ) : (
        <div className="space-y-2">
          {state?.servers.map((server) => {
            const meta = statusMeta(server);
            const Icon = meta.icon;
            const statusLabel =
              server.status === "running"
                ? t("mcp.status.running")
                : server.status === "error"
                  ? t("mcp.status.error")
                  : server.status === "disabled"
                    ? t("mcp.status.disabled")
                    : t("mcp.status.stopped");
            return (
              <div
                key={server.id}
                className="rounded-2xl border border-bd-subtle bg-surface px-3.5 py-3"
              >
                <div className="flex items-start gap-3">
                  <div className={`mt-0.5 ${meta.className}`}>
                    <Icon className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[12px] font-semibold text-tx-primary">
                        {server.id}
                      </span>
                      <span className="rounded-full border border-bd-subtle bg-canvas px-1.5 py-px font-mono text-[9px] text-tx-muted">
                        {server.transport}
                      </span>
                      <span className={`text-[10px] ${meta.className}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <div className="mt-1 truncate font-mono text-[10px] text-tx-muted">
                      {server.command || server.url || "—"}
                    </div>
                    {server.error && (
                      <div className="mt-1 break-words text-[10px] text-danger">{server.error}</div>
                    )}
                    <div className="mt-1.5 flex flex-wrap items-center gap-1">
                      <span className="text-[10px] text-tx-tertiary">
                        {t("mcp.toolsCount", { count: server.tools.length })}
                      </span>
                      {server.tools.slice(0, 6).map((tool) => (
                        <span
                          key={tool.name}
                          title={tool.description}
                          className="rounded-md bg-canvas px-1.5 py-0.5 font-mono text-[9px] text-tx-secondary"
                        >
                          {tool.name}
                        </span>
                      ))}
                      {server.tools.length > 6 && (
                        <span className="text-[9px] text-tx-tertiary">
                          +{server.tools.length - 6}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <Tooltip content={t("mcp.reconnect")} wrapperClassName="inline-flex">
                      <button
                        type="button"
                        onClick={() => void reconnect(server.id)}
                        disabled={busyId !== null || server.disabled}
                        aria-label={t("mcp.reconnect")}
                        className="rounded-lg p-1.5 text-tx-tertiary hover:bg-hover hover:text-tx-primary disabled:opacity-40"
                      >
                        <RefreshCw className={`h-3.5 w-3.5 ${busyId === server.id ? "animate-spin" : ""}`} />
                      </button>
                    </Tooltip>
                    <Tooltip content={t("mcp.edit")}>
                      <button
                        type="button"
                        onClick={() => {
                          setEditingId(server.id);
                          setDraft(
                            draftFromServer(
                              server.id,
                              state?.config.mcpServers[server.id] ?? {}
                            )
                          );
                        }}
                        aria-label={t("mcp.edit")}
                        className="rounded-lg p-1.5 text-tx-tertiary hover:bg-hover hover:text-tx-primary"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                    </Tooltip>
                    <Tooltip content={t("mcp.delete")} wrapperClassName="inline-flex">
                      <button
                        type="button"
                        onClick={() => void remove(server.id)}
                        disabled={busyId !== null}
                        aria-label={t("mcp.delete")}
                        className="rounded-lg p-1.5 text-tx-tertiary hover:bg-danger-bg hover:text-danger disabled:opacity-40"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </Tooltip>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-2 text-[10px] text-tx-muted">
        <Plug className="h-3.5 w-3.5" />
        <span>stdio + Streamable HTTP</span>
      </div>
    </div>
  );
};
