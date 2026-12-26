import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  CircleSlash,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Power,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { Checkbox } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
import { McpAppPreviews } from "./McpAppPreviews";
import { McpResourcesPanel } from "./McpResourcesPanel";
import { McpPromptsPanel } from "./McpPromptsPanel";
import type { McpClientAuthMethod, McpServerConfig, McpServerStatus, McpState, McpToolExposure } from "@/types/ipc";
import { SettingsPageHeader } from "./SettingsPageHeader";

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
  oauthEnabled: boolean;
  oauthClientId: string;
  oauthScopes: string;
  oauthMethod: McpClientAuthMethod;
  oauthIssuer: string;
  oauthTokenEndpoint: string;
  allowResources: boolean;
  allowAppPreviews: boolean;
  disabled: boolean;
  defaultToolExposure: McpToolExposure;
}

const EXPOSURES = ["direct", "deferred", "hidden"] as const;
const CLIENT_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
const OAUTH_INPUT = "w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none";
const OAUTH_BUTTON = "rounded-lg border border-bd-subtle px-2.5 py-1 text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

const EMPTY_DRAFT: Draft = {
  id: "",
  transport: "stdio",
  command: "",
  argsText: "",
  envText: "",
  cwd: "",
  url: "",
  headersText: "",
  oauthEnabled: false,
  oauthClientId: "",
  oauthScopes: "",
  oauthMethod: "none",
  oauthIssuer: "",
  oauthTokenEndpoint: "",
  allowResources: false,
  allowAppPreviews: false,
  disabled: false,
  defaultToolExposure: "deferred",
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
    oauthEnabled: config.oauth !== undefined,
    oauthClientId: config.oauth?.clientId ?? "",
    oauthScopes: config.oauth?.scopes ?? "",
    oauthMethod: config.oauth?.tokenEndpointAuthMethod ?? "none",
    oauthIssuer: config.oauth?.issuer ?? "",
    oauthTokenEndpoint: config.oauth?.tokenEndpoint ?? "",
    allowResources: Boolean(config.allowResources),
    allowAppPreviews: Boolean(config.allowAppPreviews),
    disabled: Boolean(config.disabled),
    defaultToolExposure: config.defaultToolExposure ?? "direct",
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
      return { icon: CircleSlash, className: "text-tx-secondary", dot: "bg-tx-muted" };
    default:
      return { icon: CircleSlash, className: "text-warning", dot: "bg-warning" };
  }
}

export const McpSettings: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { t } = useI18n();
  const [state, setState] = useState<McpState | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [draftBaseline, setDraftBaseline] = useState<Draft | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [authorizingId, setAuthorizingId] = useState<string | null>(null);
  const [secretId, setSecretId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const draftDirty = Boolean(
    draft && draftBaseline && JSON.stringify(draft) !== JSON.stringify(draftBaseline)
  );
  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);
  useEffect(() => {
    setSettingsDirty(draftDirty || secretId !== null);
  }, [draftDirty, secretId, setSettingsDirty]);

  useEffect(() => {
    return () => setSettingsDirty(false);
  }, [setSettingsDirty]);

  const confirmDiscardDraft = async (): Promise<boolean> => {
    if (!draftDirty) return true;
    return appConfirm({
      title: t("settings.discardTitle"),
      message: t("settings.discardMessage"),
      destructive: true,
    });
  };

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const next = await api.mcpGetState();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setState(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      setError(`${t("mcp.loadFailed")}: ${String(err)}`);
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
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
      allowResources: draft.allowResources,
      allowAppPreviews: draft.allowAppPreviews,
      defaultToolExposure: draft.defaultToolExposure,
    };
    if (draft.transport === "stdio") {
      server.command = draft.command.trim();
      server.args = textToLines(draft.argsText);
      server.env = unmaskPairs(textToPairs(draft.envText), saved?.env);
      if (draft.cwd.trim()) server.cwd = draft.cwd.trim();
      else delete server.cwd;
      delete server.url;
      delete server.headers;
      delete server.oauth;
    } else {
      server.url = draft.url.trim();
      server.headers = unmaskPairs(textToPairs(draft.headersText), saved?.headers);
      if (draft.oauthEnabled) {
        if (Object.keys(server.headers).some((key) => key.toLowerCase() === "authorization")) {
          setError(t("mcp.oauthHeaderConflict"));
          return;
        }
        server.oauth = {
          clientId: draft.oauthClientId.trim() || undefined,
          scopes: draft.oauthScopes.trim().replace(/\s+/g, " ") || undefined,
          ...(draft.oauthMethod !== "none" ? {
            tokenEndpointAuthMethod: draft.oauthMethod,
            issuer: draft.oauthIssuer.trim(),
            tokenEndpoint: draft.oauthTokenEndpoint.trim(),
          } : {}),
        };
        if (draft.oauthMethod !== "none" && (!server.oauth.clientId || !server.oauth.issuer || !server.oauth.tokenEndpoint)) {
          setError(t("mcp.oauthPinsRequired"));
          return;
        }
      } else {
        delete server.oauth;
      }
      delete server.command;
      delete server.args;
      delete server.env;
      delete server.cwd;
    }
    setBusyId(id);
    try {
      setState(await api.mcpSaveServer(id, server));
      setDraft(null);
      setDraftBaseline(null);
      setEditingId(null);
      setError(null);
    } catch (err) {
      setError(`${t("mcp.saveFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const toggleServer = async (id: string) => {
    const config = state?.config.mcpServers[id];
    if (!config) return;
    setBusyId(id);
    setError(null);
    try {
      setState(await api.mcpSaveServer(id, { ...config, disabled: !config.disabled }));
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

  const setExposure = async (id: string, toolName: string, value: McpToolExposure | null) => {
    setBusyId(id);
    try {
      setState(await api.mcpSetToolExposure(id, toolName, value));
      setError(null);
    } catch (err) {
      setError(`${t("mcp.saveFailed")}: ${String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const changeAuthorization = async (id: string, signIn: boolean) => {
    setBusyId(id);
    if (signIn) setAuthorizingId(id);
    setError(null);
    try {
      setState(await (signIn ? api.mcpOAuthLogin(id) : api.mcpOAuthLogout(id)));
    } catch (err) {
      setError(`${t("mcp.oauthFailed")}: ${String(err)}`);
    } finally {
      setAuthorizingId(null);
      setBusyId(null);
    }
  };

  const changeClientSecret = async (server: McpServerStatus, secret: string | null): Promise<boolean> => {
    if (!server.oauthClientRevision || busyId !== null) return false;
    if (secret === null && !await appConfirm({
      title: t("mcp.oauthClearClientSecret"),
      message: t("mcp.oauthClearClientSecretConfirm", { id: server.id }),
      confirmLabel: t("mcp.oauthClearClientSecret"),
      destructive: true,
    })) return false;
    setBusyId(server.id);
    setError(null);
    try {
      setState(await api.mcpSetOAuthClientSecret(server.id, server.oauthClientRevision, secret));
      setSecretId(null);
      return true;
    } catch {
      setError(t("mcp.oauthSecretSaveFailed"));
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const headerActions = (
    <>
      <button
        type="button"
        onClick={() => void reconnectAll()}
        disabled={busyId !== null}
        className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[11px] text-tx-secondary hover:bg-hover-solid disabled:opacity-50"
      >
        <RefreshCw className={`h-3.5 w-3.5 ${busyId === "*" ? "animate-spin" : ""}`} />
        {t("mcp.refreshAll")}
      </button>
      <button
        type="button"
        onClick={async () => {
          if (!(await confirmDiscardDraft())) return;
          const fresh = { ...EMPTY_DRAFT };
          setEditingId(null);
          setDraftBaseline(fresh);
          setDraft(fresh);
        }}
        className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium cursor-pointer"
      >
        <Plus className="h-3.5 w-3.5" />
        {t("mcp.add")}
      </button>
    </>
  );

  return (
    <div className="pragent-extension-page space-y-4">
      {embedded ? (
        <header className="flex flex-wrap items-center justify-end gap-2">{headerActions}</header>
      ) : (
        <SettingsPageHeader title={t("mcp.title")} actions={headerActions} />
      )}
      {state && (
        <span className="block font-mono text-[11.5px] leading-[18px] text-tx-secondary">
          {t("mcp.configPath")}: {state.configPath}
        </span>
      )}

      {error && (
        <div role="alert" className="pragent-extension-notice">
          <span className="break-words">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label={t("chat.dismiss")} className="pragent-dismiss">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {draft && (
        <form
          onSubmit={(event) => void save(event)}
          className="pragent-extension-card pragent-extension-editor space-y-3"
        >
          <div className="flex items-center justify-between">
            <h4 className="text-[14px] font-semibold text-tx-primary">
              {editingId ? t("mcp.editTitle") : t("mcp.newTitle")}
            </h4>
            <button
              type="button"
              aria-label={t("chat.dismiss")}
              onClick={async () => {
                if (!(await confirmDiscardDraft())) return;
                setDraft(null);
                setDraftBaseline(null);
                setEditingId(null);
              }}
              className="pragent-dismiss"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="pragent-extension-fields grid gap-3">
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
              <Select
                value={draft.transport}
                ariaLabel={t("mcp.transport")}
                onChange={(value) => setDraft({ ...draft, transport: value as Transport })}
                className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-xs focus:border-bd-focus focus:outline-none"
              >
                <option value="stdio">stdio</option>
                <option value="http">Streamable HTTP</option>
              </Select>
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
              <div className="pragent-extension-fields grid gap-3">
                <label className="block text-[11px] text-tx-secondary">
                  <span className="mb-1 block">{t("mcp.env")}</span>
                  <textarea
                    value={draft.envText}
                    onChange={(event) => setDraft({ ...draft, envText: event.target.value })}
                    rows={3}
                    placeholder="API_KEY=..."
                    className="w-full resize-y rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[11px] focus:border-bd-focus focus:outline-none"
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
                  className="w-full resize-y rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[11px] focus:border-bd-focus focus:outline-none"
                />
              </label>
              <div className="space-y-2 rounded-lg border border-bd-subtle p-3">
                <label className="flex cursor-pointer items-center gap-2 text-[12px] text-tx-primary">
                  <Checkbox checked={draft.oauthEnabled} onChange={(oauthEnabled) => setDraft({ ...draft, oauthEnabled })} />
                  {t("mcp.oauthEnable")}
                </label>
                {draft.oauthEnabled && (
                  <>
                    <p className="text-[12px] text-tx-secondary">{t("mcp.oauthHelp")}</p>
                    <label className="block space-y-1 text-[12px] text-tx-secondary">
                      <span className="block">{t("mcp.oauthClientMethod")}</span>
                      <Select value={draft.oauthMethod} ariaLabel={t("mcp.oauthClientMethod")} onChange={(value) => setDraft({ ...draft, oauthMethod: value as McpClientAuthMethod })} className={OAUTH_INPUT} optionClassName="font-mono">
                        {CLIENT_AUTH_METHODS.map((method) => <option key={method} value={method}>{method === "none" ? t("mcp.oauthPublicClient") : method}</option>)}
                      </Select>
                    </label>
                    <div className="pragent-extension-fields grid gap-2">
                      <label className="space-y-1 text-[12px] text-tx-secondary">
                        <span className="block">{t(draft.oauthMethod === "none" ? "mcp.oauthClientId" : "mcp.oauthRequiredClientId")}</span>
                        <input value={draft.oauthClientId} onChange={(event) => setDraft({ ...draft, oauthClientId: event.target.value })} className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none" />
                      </label>
                      <label className="space-y-1 text-[12px] text-tx-secondary">
                        <span className="block">{t("mcp.oauthScopes")}</span>
                        <input value={draft.oauthScopes} onChange={(event) => setDraft({ ...draft, oauthScopes: event.target.value })} className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-xs focus:border-bd-focus focus:outline-none" />
                      </label>
                    </div>
                    {draft.oauthMethod !== "none" && (
                      <>
                        <p className="text-[12px] text-tx-secondary">{t("mcp.oauthPinsHelp")}</p>
                        <div className="pragent-extension-fields grid gap-2">
                          <label className="min-w-0 space-y-1 text-[12px] text-tx-secondary">
                            <span className="block">{t("mcp.oauthIssuer")}</span>
                            <input value={draft.oauthIssuer} onChange={(event) => setDraft({ ...draft, oauthIssuer: event.currentTarget.value })} className={OAUTH_INPUT} />
                          </label>
                          <label className="min-w-0 space-y-1 text-[12px] text-tx-secondary">
                            <span className="block">{t("mcp.oauthTokenEndpoint")}</span>
                            <input value={draft.oauthTokenEndpoint} onChange={(event) => setDraft({ ...draft, oauthTokenEndpoint: event.currentTarget.value })} className={OAUTH_INPUT} />
                          </label>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            </>
          )}

          <label className="group flex items-center gap-2 text-[11px] text-tx-secondary cursor-pointer select-none">
            <Checkbox
              checked={draft.disabled}
              onChange={(disabled) => setDraft({ ...draft, disabled })}
            />
            <span>{t("mcp.disabled")}</span>
          </label>
          <div className="space-y-1">
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-tx-primary">
              <Checkbox checked={draft.allowResources} onChange={(allowResources) => setDraft({ ...draft, allowResources })} />
              {t("mcp.resources.enable")}
            </label>
            <p className="text-[12px] text-tx-secondary">{t("mcp.resources.enableHelp")}</p>
          </div>
          <div className="space-y-1">
            <label className="flex items-center gap-2 text-[12px] text-tx-primary">
              <Checkbox checked={draft.allowAppPreviews} onChange={(allowAppPreviews) => setDraft({ ...draft, allowAppPreviews })} />
              {t("mcp.apps.enable")}
            </label>
            <p className="text-[12px] text-tx-secondary">{t("mcp.apps.enableHelp")}</p>
          </div>
          <label className="block text-[12px] text-tx-secondary">
            <span className="mb-1 block">{t("mcp.defaultToolExposure")}</span>
            <Select
              value={draft.defaultToolExposure}
              ariaLabel={t("mcp.defaultToolExposure")}
              onChange={(value) => setDraft({ ...draft, defaultToolExposure: value as McpToolExposure })}
              className="rounded-lg border border-bd-subtle bg-canvas px-2 py-1.5 text-tx-primary focus-visible:ring-2 focus-visible:ring-accent"
            >
              {EXPOSURES.map((mode) => <option key={mode} value={mode}>{t(`mcp.exposure.${mode}`)}</option>)}
            </Select>
            <span className="mt-1 block text-tx-secondary">{t("mcp.exposureHelp")}</span>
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
              className="pragent-btn-primary rounded-lg px-3 py-1.5 text-[11px] font-medium disabled:opacity-50 cursor-pointer"
            >
              {t("mcp.save")}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div role="status" aria-busy="true" aria-label={t("common.loading")} className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface/55 p-3.5">
              <div className="pragent-skeleton size-8 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="pragent-skeleton h-3.5 w-36" />
                <div className="pragent-skeleton h-3 w-2/3" />
              </div>
              <div className="pragent-skeleton h-5 w-10 shrink-0 rounded-full" />
            </div>
          ))}
        </div>
      ) : state && state.servers.length === 0 ? (
        <div className="pragent-extension-empty">
          <div className="pragent-extension-icon mb-3">
            <Plug className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
          </div>
          <div className="text-[13px] font-medium text-tx-primary">{t("mcp.emptyTitle")}</div>
          <p className="mt-1 max-w-[340px] text-[12px] leading-relaxed text-tx-secondary">
            {t("mcp.emptySubtitle")}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {state?.servers.map((server) => {
            const meta = statusMeta(server);
            const Icon = meta.icon;
            const previewTools = server.tools.flatMap(({ name, appResourceUri }) => appResourceUri ? [{ name, uri: appResourceUri }] : []);
            const statusLabel =
              server.status === "running"
                ? t("mcp.status.running")
                : server.status === "error"
                  ? t("mcp.status.error")
                  : server.status === "disabled"
                    ? t("mcp.status.disabled")
                    : server.status === "authRequired"
                      ? t("mcp.oauthRequired")
                      : t("mcp.status.stopped");
            return (
              <div
                key={server.id}
                className="pragent-extension-card"
              >
                <div className="pragent-extension-row">
                  <div className={`mt-0.5 shrink-0 ${meta.className}`}>
                    <Icon className="size-[16px]" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-[14px] font-semibold leading-5 text-tx-primary">
                        {server.id}
                      </span>
                      <span className="pragent-extension-tag font-mono">
                        {server.transport}
                      </span>
                      <span className={`text-[12px] font-medium ${meta.className}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-[11.5px] leading-[18px] text-tx-secondary">
                      {server.command || server.url || "—"}
                    </div>
                    {server.error && (
                      <div className="mt-1 text-[12px] text-danger">{server.error}</div>
                    )}
                  </div>
                  <div className="pragent-extension-actions">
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
                    <Tooltip content={t(server.disabled ? "mcp.enable" : "mcp.disable")} wrapperClassName="inline-flex">
                      <button
                        type="button"
                        onClick={() => void toggleServer(server.id)}
                        disabled={busyId !== null || draft !== null}
                        aria-label={t(server.disabled ? "mcp.enable" : "mcp.disable")}
                        aria-busy={busyId === server.id}
                        className={`rounded-lg p-1.5 hover:bg-hover disabled:opacity-40 ${server.disabled ? "text-success" : "text-tx-tertiary hover:text-tx-primary"}`}
                      >
                        {busyId === server.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />}
                      </button>
                    </Tooltip>
                    <Tooltip content={t("mcp.edit")}>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!(await confirmDiscardDraft())) return;
                          const nextDraft = draftFromServer(
                            server.id,
                            state?.config.mcpServers[server.id] ?? {}
                          );
                          setEditingId(server.id);
                          setDraftBaseline(nextDraft);
                          setDraft(nextDraft);
                        }}
                        disabled={busyId !== null}
                        aria-label={t("mcp.edit")}
                        className="rounded-lg p-1.5 text-tx-tertiary hover:bg-hover hover:text-tx-primary disabled:opacity-40"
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
                {server.oauthStatus && (
                  <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-bd-subtle pt-2 text-[12px]">
                    <span className="text-tx-secondary" role="status">
                      {authorizingId === server.id ? t("mcp.oauthWaiting") : server.oauthStatus === "signedIn" ? t("mcp.oauthSignedIn") : t("mcp.oauthPrompt")}
                    </span>
                    {server.oauthStatus === "signedIn" ? (
                      <button type="button" disabled={busyId !== null || draft !== null} onClick={() => void changeAuthorization(server.id, false)} className="rounded-lg border border-bd-subtle px-2.5 py-1 text-tx-secondary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50">
                        {t("mcp.oauthLogout")}
                      </button>
                    ) : (
                      <button type="button" disabled={busyId !== null || draft !== null || server.disabled || server.oauthClientSecretConfigured === false} onClick={() => void changeAuthorization(server.id, true)} className={OAUTH_BUTTON}>
                        {t("mcp.oauthLogin")}
                      </button>
                    )}
                  </div>
                )}
                {server.oauthClientSecretConfigured !== undefined && (
                  <div className="mt-2 space-y-2 border-t border-bd-subtle pt-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-tx-secondary" role="status">{t(server.oauthClientSecretConfigured ? "mcp.oauthClientSecretSaved" : "mcp.oauthClientSecretMissing")}</span>
                      {secretId !== server.id && <button type="button" className={OAUTH_BUTTON} disabled={!server.oauthClientRevision || busyId !== null || draft !== null} onClick={() => setSecretId(server.id)}>{t("mcp.oauthEditClientSecret")}</button>}
                      {server.oauthClientSecretConfigured && <button type="button" className={OAUTH_BUTTON} disabled={!server.oauthClientRevision || busyId !== null || draft !== null} onClick={() => void changeClientSecret(server, null)}>{t("mcp.oauthClearClientSecret")}</button>}
                    </div>
                    {secretId === server.id && draft === null && (
                      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
                        event.preventDefault();
                        const form = event.currentTarget;
                        const secret = new FormData(form).get("secret");
                        if (typeof secret === "string" && secret.trim()) {
                          void changeClientSecret(server, secret).then((ok) => {
                            if (ok) form.reset();
                          });
                        }
                      }}>
                        <label className="min-w-0 flex-1 basis-48 space-y-1 text-tx-secondary">
                          <span className="block">{t("mcp.oauthClientSecret")}</span>
                          <input name="secret" type="password" autoComplete="new-password" disabled={busyId !== null} required maxLength={4096} className={OAUTH_INPUT} />
                        </label>
                        <button type="submit" className={OAUTH_BUTTON} disabled={busyId !== null}>{t("mcp.oauthSaveClientSecret")}</button>
                        <button type="button" className={OAUTH_BUTTON} disabled={busyId !== null} onClick={() => setSecretId(null)}>{t("mcp.cancel")}</button>
                      </form>
                    )}
                  </div>
                )}
                {state && server.tools.length > 0 && (
                  <details className="mt-2 border-t border-bd-subtle pt-2">
                    <summary tabIndex={0} className="cursor-pointer text-[12px]">
                      {t("mcp.toolsCount", { count: server.tools.length })}
                    </summary>
                    <p className="my-2 text-[12px] text-tx-secondary">{t("mcp.exposureHelp")}</p>
                    <ul className="pragent-extension-scroll max-h-72 divide-y divide-bd-subtle overflow-y-auto">
                      {server.tools.map((tool) => (
                        <li key={tool.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2">
                          <span className="min-w-0 flex-1 basis-36 break-all font-mono text-[12px] text-tx-primary" title={tool.description}>
                            {tool.name}
                          </span>
                          <Select
                            ariaLabel={t("mcp.toolExposure", { name: tool.name })}
                            disabled={busyId !== null || draft !== null}
                            value={state.config.mcpServers[server.id]?.toolExposure?.[tool.name] ?? "default"}
                            onChange={(value) => {
                              void setExposure(server.id, tool.name, value === "default" ? null : value as McpToolExposure);
                            }}
                            className="max-w-full rounded-lg border border-bd-subtle bg-canvas px-2 py-1.5 text-[12px] text-tx-primary focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                          >
                            <option value="default">{t("mcp.exposure.inherit", { mode: t(`mcp.exposure.${state.config.mcpServers[server.id]?.defaultToolExposure ?? "direct"}`) })}</option>
                            {EXPOSURES.map((mode) => <option key={mode} value={mode}>{t(`mcp.exposure.${mode}`)}</option>)}
                          </Select>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {state?.config.mcpServers[server.id]?.allowResources && !server.disabled && editingId !== server.id && (
                  server.supportsResources || (server.status !== "running" && server.oauthStatus !== "required") ? (
                    <McpResourcesPanel serverId={server.id} disabled={busyId !== null || draft !== null} />
                  ) : server.status === "running" ? (
                    <p className="mt-2 border-t border-bd-subtle pt-2 text-[12px] text-tx-secondary">{t("mcp.resources.unsupported")}</p>
                  ) : null
                )}
                {!server.disabled && editingId !== server.id && server.status === "running" && (
                  server.supportsPrompts ? (
                    <McpPromptsPanel serverId={server.id} disabled={busyId !== null || draft !== null} />
                  ) : (
                    <p className="mt-2 border-t border-bd-subtle pt-2 text-[12px] text-tx-secondary">{t("mcp.prompts.unsupported")}</p>
                  )
                )}
                {state.config.mcpServers[server.id]?.allowAppPreviews && server.supportsResources && previewTools.length > 0 && editingId !== server.id && (
                  <McpAppPreviews key={JSON.stringify(previewTools)} serverId={server.id} tools={previewTools} />
                )}
              </div>
            );
          })}
        </div>
      )}

      {state && state.servers.length > 0 && (
        <div className="flex items-center gap-2 text-[11.5px] text-tx-secondary">
          <Plug className="h-3.5 w-3.5" />
          <span>stdio + Streamable HTTP</span>
        </div>
      )}
    </div>
  );
};
