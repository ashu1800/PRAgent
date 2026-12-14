import React, { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  CheckCircle2,
  FolderCode,
  Loader2,
  Puzzle,
  RefreshCw,
  Trash2,
  Unlink2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { usePluginStore } from "@/stores/usePluginStore";
import type { PluginInfo } from "@/lib/plugins";
import { appConfirm } from "@/components/ui/AppDialog";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { SettingsPageHeader } from "./SettingsPageHeader";

interface PluginPreview {
  info: PluginInfo;
  source: string;
  development: boolean;
}

export const PluginsSettings: React.FC = () => {
  const { t } = useI18n();
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const storeError = usePluginStore((s) => s.error);
  const refresh = usePluginStore((s) => s.refresh);
  const inspect = usePluginStore((s) => s.inspect);
  const install = usePluginStore((s) => s.install);
  const linkDevelopment = usePluginStore((s) => s.linkDevelopment);
  const setEnabled = usePluginStore((s) => s.setEnabled);
  const uninstall = usePluginStore((s) => s.uninstall);
  const pluginName = useCallback(
    (plugin: PluginInfo) => plugin.isBuiltin ? t("plugins.timelineName") : plugin.name,
    [t]
  );

  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const error = actionError || storeError;

  const pickAndInspect = useCallback(async (development: boolean) => {
    setActionError(null);
    setNotice(null);
    setInspecting(true);
    try {
      const picked = await open({
        directory: true,
        multiple: false,
        title: t(development ? "plugins.dev.pickDirTitle" : "plugins.pickDirTitle"),
      });
      if (typeof picked !== "string" || !picked) return;
      setPreview(null);
      const info = await inspect(picked);
      setPreview({ info, source: picked, development });
      if (info.apiVersion !== 1) setActionError(t("plugins.apiUnsupported"));
    } catch (e) {
      setActionError(t("plugins.inspectFailed", { error: String(e) }));
    } finally {
      setInspecting(false);
    }
  }, [inspect, t]);

  const handleInstall = useCallback(async () => {
    if (!preview) return;
    const { info, source, development } = preview;
    if (info.apiVersion !== 1) {
      setActionError(t("plugins.apiUnsupported"));
      return;
    }
    if (!info.digest) {
      setActionError(t("plugins.missingDigest"));
      return;
    }
    setInstalling(true);
    setActionError(null);
    setNotice(null);
    try {
      const linked = await (development ? linkDevelopment : install)(source, info.digest);
      setPreview(null);
      setNotice(t(development ? "plugins.dev.linkSuccess" : "plugins.installSuccess", { name: linked.name }));
    } catch (e) {
      setActionError(`${t(development ? "plugins.dev.linkFailed" : "plugins.installFailed")}: ${String(e)}`);
    } finally {
      setInstalling(false);
    }
  }, [install, linkDevelopment, preview, t]);

  const handleToggle = useCallback(
    async (plugin: PluginInfo, next: boolean) => {
      setActionError(null);
      setNotice(null);
      if (next) {
        if (!plugin.isBuiltin) {
          const confirmed = await appConfirm({
            title: t("plugins.enableTitle", { name: pluginName(plugin) }),
            message: plugin.developmentPath
              ? t("plugins.dev.enableMessage", { path: plugin.developmentPath })
              : t("plugins.enableMessage"),
            confirmLabel: t("plugins.enableConfirm"),
            cancelLabel: t("plugins.cancel"),
          });
          if (!confirmed) return;
        }
      }
      setBusyId(plugin.id);
      try {
        const updated = await setEnabled(plugin.id, next);
        setNotice(
          next
            ? t("plugins.statusEnabled", { name: pluginName(updated) })
            : t("plugins.statusDisabled", { name: pluginName(updated) })
        );
      } catch (e) {
        setActionError(
          `${next ? t("plugins.enableFailed") : t("plugins.disableFailed")}: ${String(e)}`
        );
      } finally {
        setBusyId(null);
      }
    },
    [pluginName, setEnabled, t]
  );

  const handleUninstall = useCallback(
    async (plugin: PluginInfo) => {
      setActionError(null);
      setNotice(null);
      const development = Boolean(plugin.developmentPath);
      const name = pluginName(plugin);
      const confirmed = await appConfirm({
        title: t(development ? "plugins.dev.disconnectTitle" : "plugins.uninstallTitle", { name }),
        message: t(development ? "plugins.dev.disconnectMessage" : "plugins.uninstallConfirm", { name }),
        confirmLabel: t(development ? "plugins.dev.disconnect" : "plugins.uninstall"),
        cancelLabel: t("plugins.cancel"),
        destructive: true,
      });
      if (!confirmed) return;
      setBusyId(plugin.id);
      try {
        await uninstall(plugin.id);
        setNotice(t(development ? "plugins.dev.disconnectSuccess" : "plugins.uninstallSuccess", { name }));
      } catch (e) {
        setActionError(`${t(development ? "plugins.dev.disconnectFailed" : "plugins.uninstallFailed")}: ${String(e)}`);
      } finally {
        setBusyId(null);
      }
    },
    [pluginName, t, uninstall]
  );

  return (
    <div className="space-y-4">
      <SettingsPageHeader
        title={t("plugins.title")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>{t("plugins.refresh")}</span>
            </button>
            <button
              type="button"
              onClick={() => void pickAndInspect(true)}
              disabled={inspecting || installing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              <FolderCode className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t("plugins.dev.pickDirTitle")}</span>
            </button>
            <button
              type="button"
              onClick={() => void pickAndInspect(false)}
              disabled={inspecting || installing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-2.5 py-1.5 text-[11.5px] font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {inspecting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Puzzle className="h-3.5 w-3.5" />
              )}
              <span>{t("plugins.install")}</span>
            </button>
          </div>
        }
      />

      <p className="max-w-[640px] text-[12px] leading-relaxed text-tx-tertiary">
        {t("plugins.description")}
      </p>

      <p className="flex max-w-[640px] items-start gap-1.5 rounded-lg border border-warning/30 bg-warning/5 px-2.5 py-2 text-[11.5px] leading-relaxed text-tx-secondary">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        <span>{t("plugins.permissionNotice")}</span>
      </p>

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-[var(--ui-radius-card)] border border-danger/40 bg-danger/10 px-3 py-2 text-[12px] text-danger"
        >
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{error}</span>
        </div>
      )}
      {notice && !error && (
        <div
          role="status"
          className="flex items-start gap-2 rounded-[var(--ui-radius-card)] border border-success/40 bg-success/10 px-3 py-2 text-[12px] text-success"
        >
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{notice}</span>
        </div>
      )}

      {preview && (
        <section
          aria-label={t(preview.development ? "plugins.dev.previewTitle" : "plugins.previewTitle")}
          className="space-y-3 rounded-[var(--ui-radius-card)] border border-accent/40 bg-accent-subtle/20 p-4"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-tx-primary">
                {preview.info.name}
              </h2>
              <p className="font-mono text-[11px] text-tx-tertiary">
                {preview.info.id} · v{preview.info.version}
              </p>
            </div>
            <span className="rounded-full bg-hover px-2 py-0.5 font-mono text-[10.5px] text-tx-secondary">
              {t("plugins.apiVersion")} {preview.info.apiVersion}
            </span>
          </div>

          {preview.info.description && (
            <p className="text-[12.5px] leading-relaxed text-tx-secondary">
              {preview.info.description}
            </p>
          )}

          <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-[11.5px]">
            <dt className="text-tx-tertiary">{t("plugins.source")}</dt>
            <dd className="break-all font-mono text-tx-secondary">{preview.source}</dd>
            {preview.info.digest && (
              <>
                <dt className="text-tx-tertiary">{t("plugins.digest")}</dt>
                <dd className="break-all font-mono text-tx-tertiary">{preview.info.digest}</dd>
              </>
            )}
          </dl>

          {preview.development && (
            <p className="text-[11.5px] leading-relaxed text-warning">{t("plugins.dev.previewHint")}</p>
          )}

          <p className="text-[11.5px] leading-relaxed text-tx-tertiary">
            {t("plugins.contents", {
              commands: preview.info.commands?.length ?? 0,
              prompts: preview.info.prompts?.length ?? 0,
              panels: preview.info.panels?.length ?? 0,
            })}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleInstall()}
              disabled={installing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {installing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{preview.development
                ? t(installing ? "plugins.dev.linking" : "plugins.dev.linkConfirm")
                : t(installing ? "plugins.installing" : "plugins.installConfirm")}</span>
            </button>
            <button
              type="button"
              onClick={() => setPreview(null)}
              disabled={installing}
              className="rounded-lg bg-hover px-3 py-1.5 text-[12px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:opacity-60 cursor-pointer"
            >
              {t("plugins.cancel")}
            </button>
          </div>
        </section>
      )}

      {loading && plugins.length === 0 ? (
        <div className="flex items-center gap-2 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface px-4 py-6 text-[12px] text-tx-tertiary">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>{t("common.loading")}</span>
        </div>
      ) : plugins.length === 0 ? (
        <div className="rounded-[var(--ui-radius-card)] border border-dashed border-bd-subtle bg-surface px-4 py-8 text-center">
          <Puzzle className="mx-auto mb-2 h-6 w-6 text-tx-muted" />
          <p className="text-[13px] font-medium text-tx-secondary">{t("plugins.empty")}</p>
          <p className="mx-auto mt-1 max-w-[460px] text-[11.5px] leading-relaxed text-tx-tertiary">
            {t("plugins.emptyHint")}
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {plugins.map((plugin) => {
            const name = pluginName(plugin);
            const description = plugin.isBuiltin ? t("plugins.timelineDescription") : plugin.description;
            const busy = busyId === plugin.id;
            const counts = {
              commands: plugin.commands?.length ?? 0,
              prompts: plugin.prompts?.length ?? 0,
              panels: plugin.panels?.length ?? 0,
            };
            return (
              <li
                key={plugin.id}
                className="rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface p-3.5"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-[13.5px] font-semibold text-tx-primary">
                        {name}
                      </h3>
                      <span className="rounded-full bg-hover px-1.5 py-0.5 font-mono text-[10px] text-tx-tertiary">
                        v{plugin.version}
                      </span>
                      {plugin.developmentPath && (
                        <span className="rounded-full bg-accent-subtle px-1.5 py-0.5 text-[10.5px] text-accent">
                          {t("plugins.dev.label")}
                        </span>
                      )}
                      {plugin.isBuiltin && (
                        <span className="rounded-full bg-accent-subtle px-1.5 py-0.5 text-[10.5px] text-accent">
                          {t("plugins.builtin")}
                        </span>
                      )}
                      {plugin.legacyBuiltinIdConflict && (
                        <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">
                          {t("plugins.legacyIdConflictBadge")}
                        </span>
                      )}
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10.5px] ${
                          plugin.enabled
                            ? "bg-success/15 text-success"
                            : "bg-hover text-tx-tertiary"
                        }`}
                      >
                        {plugin.enabled ? t("plugins.enabled") : t("plugins.disabled")}
                      </span>
                    </div>
                    <p className="mt-0.5 break-all font-mono text-[10.5px] text-tx-muted">
                      {plugin.id}
                    </p>
                    {plugin.developmentPath && (
                      <p className="break-all font-mono text-[10px] text-accent">{plugin.developmentPath}</p>
                    )}
                    {description && (
                      <p className="mt-1 max-w-[620px] text-[12px] leading-relaxed text-tx-secondary">
                        {description}
                      </p>
                    )}
                    {plugin.legacyBuiltinIdConflict && (
                      <p className="mt-1 max-w-[620px] text-[11px] leading-relaxed text-warning">
                        {t("plugins.legacyIdConflict")}
                      </p>
                    )}
                    <p className="mt-1 text-[11px] text-tx-tertiary">
                      {t("plugins.contents", counts)}
                    </p>
                    {plugin.error && (
                      <p className="mt-1 break-words text-[11px] text-danger">{plugin.error}</p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {busy ? (
                      <Loader2 className="h-4 w-4 animate-spin text-tx-tertiary" />
                    ) : (
                      <ToggleSwitch
                        checked={plugin.enabled}
                        onChange={(next) => void handleToggle(plugin, next)}
                        ariaLabel={
                          plugin.enabled
                            ? t("plugins.disableAria", { name })
                            : t("plugins.enableAria", { name })
                        }
                      />
                    )}
                    {!plugin.isBuiltin && (
                      <button
                        type="button"
                        onClick={() => void handleUninstall(plugin)}
                        disabled={busy}
                        aria-label={t(plugin.developmentPath ? "plugins.dev.disconnect" : "plugins.uninstallAria", { name })}
                        className="inline-flex items-center gap-1 rounded-lg bg-hover px-2 py-1 text-[11px] text-tx-secondary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-60 cursor-pointer"
                      >
                        {plugin.developmentPath
                          ? <Unlink2 className="h-3 w-3" aria-hidden="true" />
                          : <Trash2 className="h-3 w-3" aria-hidden="true" />}
                        <span>{t(plugin.developmentPath ? "plugins.dev.disconnect" : "plugins.uninstall")}</span>
                      </button>
                    )}
                  </div>
                </div>

                {(plugin.commands?.length ||
                  plugin.prompts?.length ||
                  plugin.panels?.length) ? (
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-tx-tertiary">
                    {plugin.commands?.map((command) => (
                      <span key={`command-${command.id}`} className="font-mono">
                        /plugin:{plugin.id}:{command.id}
                      </span>
                    ))}
                    {plugin.prompts?.map((prompt) => (
                      <span key={`prompt-${prompt.id}`} className="font-mono">
                        /plugin:{plugin.id}:prompt:{prompt.id}
                      </span>
                    ))}
                    {plugin.panels?.map((panel) => (
                      <span key={`panel-${panel.id}`}>
                        {panel.builtinPanel === "timeline" ? t("plugins.timelineName") : panel.title}
                      </span>
                    ))}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
