import React, { useCallback, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  FolderCode,
  Loader2,
  Package,
  Puzzle,
  RefreshCw,
  Trash2,
  Unlink2,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { usePluginStore } from "@/stores/usePluginStore";
import {
  builtinPluginKey,
  pluginCapabilityLabel,
  pluginMinHostVersionLabel,
  pluginPermissionSummaryText,
  type PluginInfo,
} from "@/lib/plugins";
import { appConfirm } from "@/components/ui/AppDialog";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { PluginPanels } from "@/components/plugins/PluginPanels";
import { PluginConfigForm } from "./PluginConfigForm";
import { PluginRuntimeDiagnostics } from "./PluginRuntimeDiagnostics";
import { SettingsPageHeader } from "./SettingsPageHeader";

type PluginPreviewKind = "directory" | "package" | "development";

interface PluginPreview {
  info: PluginInfo;
  source: string;
  kind: PluginPreviewKind;
}

function pluginHasSettingsPage(plugin: PluginInfo): boolean {
  return Boolean(
    plugin.panels?.some(
      (panel) => panel.ui === "ui.html" && panel.placement === "settings"
    )
  );
}

function pluginHasConfigForm(plugin: PluginInfo): boolean {
  return Boolean(plugin.configuration?.length);
}

/** 直接向用户提示涉及会话、模型、工作区文本或全局文件的受控能力。 */
const sensitiveCapabilities = new Set([
  "session/info",
  "session/messages",
  "session/entries",
  "session/plugin-log",
  "session/plugin-append",
  "session/enqueue",
  "sessions/loaded",
  "llm/complete",
  "workspace/read-text",
  "instructions/save-global-file",
  "instructions/delete-global-file",
  "session.sendPrompt",
]);

const PluginPermissionsSummary: React.FC<{ plugin: PluginInfo; showNote?: boolean }> = ({
  plugin,
  showNote = false,
}) => {
  const { t } = useI18n();
  const permissions = plugin.permissions;
  const minHostVersion = pluginMinHostVersionLabel(plugin, t);
  return (
    <div className="space-y-1 text-[11.5px] leading-relaxed text-tx-secondary">
      <div className="flex flex-wrap items-center gap-1.5">
        <span>{t("plugins.permissions.heading")}</span>
        {permissions === undefined ? (
          <span>{t("plugins.permissions.legacy")}</span>
        ) : permissions.length === 0 ? (
          <span>{t("plugins.permissions.none")}</span>
        ) : (
          permissions.map((permission) => (
            <span key={permission} className="pragent-extension-tag" title={permission}>
              {pluginCapabilityLabel(permission, t)}
            </span>
          ))
        )}
      </div>
      {minHostVersion && <p>{minHostVersion}</p>}
      {showNote && <p>{t("plugins.permissions.scopeNote")}</p>}
    </div>
  );
};

export const PluginsSettings: React.FC<{ searchTarget?: string }> = ({ searchTarget }) => {
  const { t } = useI18n();
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const storeError = usePluginStore((s) => s.error);
  const refresh = usePluginStore((s) => s.refresh);
  const inspect = usePluginStore((s) => s.inspect);
  const install = usePluginStore((s) => s.install);
  const update = usePluginStore((s) => s.update);
  const linkDevelopment = usePluginStore((s) => s.linkDevelopment);
  const setEnabled = usePluginStore((s) => s.setEnabled);
  const uninstall = usePluginStore((s) => s.uninstall);
  const pluginName = useCallback(
    (plugin: PluginInfo) => {
      const key = builtinPluginKey(plugin);
      if (key === "progressRules") return t("plugins.progressRulesName");
      if (key === "instructions") return t("plugins.instructionsName");
      return plugin.name;
    },
    [t]
  );
  const pluginDescription = useCallback(
    (plugin: PluginInfo) => {
      const key = builtinPluginKey(plugin);
      if (key === "progressRules") return t("plugins.progressRulesDescription");
      if (key === "instructions") return t("plugins.instructionsDescription");
      return plugin.description;
    },
    [t]
  );

  const [preview, setPreview] = useState<PluginPreview | null>(null);
  const [activePluginId, setActivePluginId] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<PluginPreviewKind | null>(null);
  const [installing, setInstalling] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const error = actionError || storeError;

  const pickAndInspect = useCallback(async (kind: PluginPreviewKind) => {
    setActionError(null);
    setNotice(null);
    setInspecting(kind);
    try {
      const picked = await open(
        kind === "package"
          ? {
              multiple: false,
              directory: false,
              filters: [{ name: t("plugins.packageFilterName"), extensions: ["pragent-plugin"] }],
              title: t("plugins.pickPackageTitle"),
            }
          : {
              directory: true,
              multiple: false,
              title: t(kind === "development" ? "plugins.dev.pickDirTitle" : "plugins.pickDirTitle"),
            }
      );
      if (typeof picked !== "string" || !picked) return;
      setPreview(null);
      const info = await inspect(picked);
      setPreview({ info, source: picked, kind });
      if (info.apiVersion !== 1) setActionError(t("plugins.apiUnsupported"));
    } catch (e) {
      setActionError(t("plugins.inspectFailed", { error: String(e) }));
    } finally {
      setInspecting(null);
    }
  }, [inspect, t]);

  const handleInstall = useCallback(async () => {
    if (!preview) return;
    const { info, source, kind } = preview;
    const development = kind === "development";
    const upgrade = info.upgrade;
    if (info.apiVersion !== 1) {
      setActionError(t("plugins.apiUnsupported"));
      return;
    }
    if (!info.digest || (upgrade && !upgrade.installedDigest)) {
      setActionError(t("plugins.missingDigest"));
      return;
    }
    setInstalling(true);
    setActionError(null);
    setNotice(null);
    try {
      if (upgrade) {
        const updated = await update(
          source,
          info.digest,
          upgrade.installedDigest,
          upgrade.installedEnabled
        );
        setPreview(null);
        setNotice(
          t(
            upgrade.requiresReenable
              ? "plugins.upgrade.successReenable"
              : updated.enabled
                ? "plugins.upgrade.successEnabled"
                : "plugins.upgrade.successDisabled",
            { name: updated.name }
          )
        );
      } else {
        const linked = await (development ? linkDevelopment : install)(source, info.digest);
        setPreview(null);
        setNotice(t(development ? "plugins.dev.linkSuccess" : "plugins.installSuccess", { name: linked.name }));
      }
    } catch (e) {
      const failedKey = upgrade
        ? "plugins.upgrade.failed"
        : development
          ? "plugins.dev.linkFailed"
          : "plugins.installFailed";
      setActionError(`${t(failedKey)}: ${String(e)}`);
    } finally {
      setInstalling(false);
    }
  }, [install, linkDevelopment, preview, t, update]);

  const handleToggle = useCallback(
    async (plugin: PluginInfo, next: boolean) => {
      setActionError(null);
      setNotice(null);
      if (next) {
        if (!plugin.isBuiltin) {
          const baseMessage = plugin.developmentPath
            ? t("plugins.dev.enableMessage", { path: plugin.developmentPath })
            : t("plugins.enableMessage");
          const details = [
            t("plugins.permissions.detail", { value: pluginPermissionSummaryText(plugin, t) }),
            pluginMinHostVersionLabel(plugin, t),
            ...(plugin.developmentPath ? [t("plugins.dev.permissionsNote")] : []),
            t("plugins.permissions.scopeNote"),
          ].filter((line): line is string => Boolean(line));
          const confirmed = await appConfirm({
            title: t("plugins.enableTitle", { name: pluginName(plugin) }),
            message: `${baseMessage}\n\n${details.join("\n")}`,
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

  const activePlugin = activePluginId
    ? plugins.find((plugin) => plugin.id === activePluginId)
    : undefined;

  if (activePlugin) {
    const name = pluginName(activePlugin);
    const enabled = activePlugin.enabled && !activePlugin.error;
    const canShowPage = enabled && pluginHasSettingsPage(activePlugin);
    const fields = enabled ? activePlugin.configuration : undefined;
    return (
      <div className="pragent-extension-page space-y-4">
        <button
          type="button"
          onClick={() => setActivePluginId(null)}
          className="-ml-1.5 inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent cursor-pointer"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t("plugins.backToList")}</span>
        </button>
        <SettingsPageHeader title={name} />
        {canShowPage || fields?.length ? (
          <>
            {fields && <PluginConfigForm key={activePlugin.id} pluginId={activePlugin.id} fields={fields} />}
            {canShowPage && (
              <PluginPanels
                placement="settings"
                pluginId={activePlugin.id}
                defaultHeight={620}
              />
            )}
          </>
        ) : (
          <div className="pragent-extension-empty">
            {activePlugin.error ?? t("plugins.pageDisabled")}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pragent-extension-page space-y-4">
      <SettingsPageHeader
        title={t("settings.nav.plugins")}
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
              data-setting="plugin.localize"
              data-search-match={searchTarget === "plugin.localize" ? "true" : undefined}
              onClick={() => void pickAndInspect("development")}
              disabled={inspecting !== null || installing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {inspecting === "development" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FolderCode className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{t("plugins.dev.pickDirTitle")}</span>
            </button>
            <button
              type="button"
              onClick={() => void pickAndInspect("package")}
              disabled={inspecting !== null || installing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-hover px-2.5 py-1.5 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {inspecting === "package" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Package className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{t("plugins.pickPackage")}</span>
            </button>
            <button
              type="button"
              data-setting="plugin.install"
              data-search-match={searchTarget === "plugin.install" ? "true" : undefined}
              onClick={() => void pickAndInspect("directory")}
              disabled={inspecting !== null || installing}
              className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px] font-medium disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {inspecting === "directory" ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Puzzle className="h-3.5 w-3.5" />
              )}
              <span>{t("plugins.install")}</span>
            </button>
          </div>
        }
      />

      {error && (
        <div role="alert" className="pragent-extension-notice">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{error}</span>
        </div>
      )}
      {notice && !error && (
        <div role="status" className="pragent-extension-notice">
          <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-words">{notice}</span>
        </div>
      )}

      {preview && (
        <section
          aria-label={t(preview.kind === "development" ? "plugins.dev.previewTitle" : "plugins.previewTitle")}
          className="pragent-extension-card pragent-extension-editor space-y-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-tx-primary">
                {preview.info.name}
              </h2>
              <p className="font-mono text-[11.5px] text-tx-secondary">
                {preview.info.id} · {preview.info.upgrade
                  ? t("plugins.upgrade.version", {
                      from: preview.info.upgrade.installedVersion,
                      to: preview.info.version,
                    })
                  : `v${preview.info.version}`}
              </p>
            </div>
            <span className="rounded-full bg-hover px-2 py-0.5 font-mono text-[11px] text-tx-secondary">
              {t("plugins.apiVersion")} {preview.info.apiVersion}
            </span>
          </div>

          {preview.info.description && (
            <p className="text-[12.5px] leading-relaxed text-tx-secondary">
              {preview.info.description}
            </p>
          )}

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[12px]">
            <dt className="text-tx-secondary">
              {t(preview.kind === "package" ? "plugins.sourcePackage" : "plugins.source")}
            </dt>
            <dd className="break-all font-mono text-tx-secondary">{preview.source}</dd>
            {preview.info.digest && (
              <>
                <dt className="text-tx-secondary">{t("plugins.digest")}</dt>
                <dd className="break-all font-mono text-tx-secondary">{preview.info.digest}</dd>
              </>
            )}
          </dl>

          {preview.kind === "development" && (
            <p className="text-[12px] leading-relaxed text-warning">{t("plugins.dev.previewHint")}</p>
          )}
          {preview.kind === "package" && !preview.info.upgrade && (
            <p className="text-[12px] leading-relaxed text-tx-secondary">
              {t("plugins.package.previewHint")}
            </p>
          )}

          <p className="text-[12px] leading-relaxed text-tx-secondary">
            {t("plugins.contents", {
              commands: preview.info.commands?.length ?? 0,
              prompts: preview.info.prompts?.length ?? 0,
              panels: preview.info.panels?.length ?? 0,
            })}
          </p>

          <PluginPermissionsSummary plugin={preview.info} showNote />

          {preview.info.upgrade && (
            <div className="space-y-1 rounded-lg border border-bd-subtle bg-surface px-3 py-2 text-[11.5px] leading-relaxed text-tx-secondary">
              <p className="font-medium text-tx-primary">{t("plugins.upgrade.title")}</p>
              {preview.info.upgrade.addedPermissions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>{t("plugins.upgrade.addedPermissions")}</span>
                  {preview.info.upgrade.addedPermissions.map((permission) => (
                    <span key={permission} className="pragent-extension-tag" title={permission}>
                      {pluginCapabilityLabel(permission, t)}
                    </span>
                  ))}
                </div>
              )}
              {preview.info.upgrade.legacyPermissions && (
                <p className="text-warning">{t("plugins.upgrade.legacyWarning")}</p>
              )}
              <p className={preview.info.upgrade.requiresReenable ? "text-warning" : undefined}>
                {t(
                  preview.info.upgrade.requiresReenable
                    ? "plugins.upgrade.reenableWarning"
                    : preview.info.upgrade.installedEnabled
                      ? "plugins.upgrade.keepEnabled"
                      : "plugins.upgrade.keepDisabled"
                )}
              </p>
              <p>{t("plugins.upgrade.preserveNote")}</p>
              <p>{t("plugins.upgrade.interruptNote")}</p>
              <p>{t("plugins.package.previewHint")}</p>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleInstall()}
              disabled={installing}
              className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
            >
              {installing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{preview.info.upgrade
                ? t(installing ? "plugins.upgrade.updating" : "plugins.upgrade.confirm")
                : preview.kind === "development"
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
        <div role="status" aria-busy="true" aria-label={t("common.loading")} className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface/55 p-3.5">
              <div className="pragent-skeleton size-8 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="pragent-skeleton h-3.5 w-40" />
                <div className="pragent-skeleton h-3 w-3/5" />
              </div>
              <div className="pragent-skeleton h-5 w-10 shrink-0 rounded-full" />
            </div>
          ))}
        </div>
      ) : plugins.length === 0 ? (
        <div className="pragent-extension-empty">
          <Puzzle className="mx-auto mb-2 h-6 w-6 text-tx-secondary" />
          <p className="text-[13px] font-medium text-tx-secondary">{t("plugins.empty")}</p>
          <p className="mx-auto mt-1 max-w-[460px] text-[12px] leading-relaxed text-tx-secondary">
            {t("plugins.emptyHint")}
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {plugins.map((plugin) => {
            const name = pluginName(plugin);
            const description = pluginDescription(plugin);
            const busy = busyId === plugin.id;
            const hasSettingsPage = pluginHasSettingsPage(plugin);
            const hasDetailPage = hasSettingsPage || pluginHasConfigForm(plugin);
            const counts = {
              commands: plugin.commands?.length ?? 0,
              prompts: plugin.prompts?.length ?? 0,
              panels: plugin.panels?.length ?? 0,
            };
            const sensitivePermissions =
              plugin.permissions?.filter((permission) => sensitiveCapabilities.has(permission)) ?? [];
            return (
              <li
                key={plugin.id}
                className="pragent-extension-card group relative"
                data-enabled={plugin.enabled}
              >
                {hasDetailPage && (
                  <button
                    type="button"
                    onClick={() => setActivePluginId(plugin.id)}
                    aria-label={t("plugins.openPageAria", { name })}
                    className="pragent-plugin-open absolute inset-0 z-0 cursor-pointer rounded-[var(--ui-radius-card)] bg-transparent"
                  />
                )}
                <div
                  className={`pragent-extension-row ${
                    hasDetailPage ? "pointer-events-none relative z-10" : ""
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-[12px]">
                    <div className="pragent-extension-icon">
                      <Puzzle className="h-4 w-4" strokeWidth={1.65} aria-hidden="true" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-[14px] font-semibold text-tx-primary">
                          {name}
                        </h3>
                        {plugin.developmentPath && (
                          <span className="pragent-extension-tag">
                            {t("plugins.dev.label")}
                          </span>
                        )}
                        {plugin.isBuiltin && (
                          <span className="pragent-extension-tag">
                            {t("plugins.builtin")}
                          </span>
                        )}
                        {plugin.legacyBuiltinIdConflict && (
                          <span className="rounded-full bg-warning/15 px-1.5 py-0.5 text-[11px] text-warning">
                            {t("plugins.legacyIdConflictBadge")}
                          </span>
                        )}
                      </div>
                      {description && (
                        <p className="mt-1 max-w-[620px] text-[13px] leading-[20px] text-tx-primary">
                          {description}
                        </p>
                      )}
                      {plugin.legacyBuiltinIdConflict && (
                        <p className="mt-1 max-w-[620px] text-[11px] leading-relaxed text-warning">
                          {t("plugins.legacyIdConflict")}
                        </p>
                      )}
                      {plugin.permissions === undefined ? (
                        <p className="mt-1.5 flex max-w-[620px] items-start gap-1.5 text-[11.5px] leading-[18px] text-warning">
                          <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>{t("plugins.permissions.legacy")}</span>
                        </p>
                      ) : sensitivePermissions.length > 0 ? (
                        <p className="mt-1.5 flex max-w-[620px] items-start gap-1.5 text-[11.5px] leading-[18px] text-warning">
                          <AlertTriangle aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                          <span>
                            {t("plugins.permissions.detail", {
                              value: sensitivePermissions
                                .map((permission) => pluginCapabilityLabel(permission, t))
                                .join(t("plugins.permissions.listSeparator")),
                            })}
                          </span>
                        </p>
                      ) : null}
                      {plugin.error && (
                        <p className="mt-1 break-words text-[11px] text-danger">{plugin.error}</p>
                      )}
                    </div>
                  </div>

                  <div className="pragent-extension-actions">
                    <div className="pointer-events-auto relative inline-flex items-center gap-1.5">
                      {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-tx-tertiary" aria-hidden="true" />}
                      <span className={`transition-opacity ${busy ? "opacity-55" : ""}`}>
                        <ToggleSwitch
                          checked={plugin.enabled}
                          disabled={busy}
                          onChange={(next) => void handleToggle(plugin, next)}
                          ariaLabel={
                            plugin.enabled
                              ? t("plugins.disableAria", { name })
                              : t("plugins.enableAria", { name })
                          }
                        />
                      </span>
                    </div>
                    {!plugin.isBuiltin && (
                      <button
                        type="button"
                        onClick={() => void handleUninstall(plugin)}
                        disabled={busy}
                        aria-label={t(plugin.developmentPath ? "plugins.dev.disconnect" : "plugins.uninstallAria", { name })}
                        className="pointer-events-auto inline-flex items-center gap-1 rounded-lg bg-hover px-2 py-1 text-[11px] text-tx-secondary transition-colors hover:bg-danger/10 hover:text-danger disabled:opacity-60 cursor-pointer"
                      >
                        {plugin.developmentPath
                          ? <Unlink2 className="h-3 w-3" aria-hidden="true" />
                          : <Trash2 className="h-3 w-3" aria-hidden="true" />}
                        <span>{t(plugin.developmentPath ? "plugins.dev.disconnect" : "plugins.uninstall")}</span>
                      </button>
                    )}
                    {hasDetailPage && (
                      <ChevronRight
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0 text-tx-muted transition-[color,transform] duration-[var(--ui-dur-layout)] ease-[var(--ui-ease-out)] group-hover:text-tx-primary"
                      />
                    )}
                  </div>
                </div>

                <details className="group/details pointer-events-none relative z-10 mt-2 text-[11.5px] text-tx-secondary">
                  <summary className="pointer-events-auto inline-flex cursor-pointer list-none items-center gap-1 rounded-sm hover:text-tx-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
                    <ChevronRight aria-hidden="true" className="h-3.5 w-3.5 transition-transform group-open/details:rotate-90" />
                    <span>{t("plugins.previewTitle")}</span>
                  </summary>
                  <div className="pointer-events-auto mt-2 space-y-1.5 leading-relaxed">
                    <p className="flex flex-wrap items-center gap-x-1.5 font-mono">
                      <span>v{plugin.version}</span>
                      <span aria-hidden="true">·</span>
                      <span className="break-all">{plugin.id}</span>
                    </p>
                    {plugin.developmentPath && (
                      <p className="break-all font-mono text-accent-ink">
                        {t("plugins.source")}：{plugin.developmentPath}
                      </p>
                    )}
                    <p>{t("plugins.contents", counts)}</p>
                    {plugin.permissions !== undefined && <PluginPermissionsSummary plugin={plugin} />}
                    {(plugin.commands?.length || plugin.prompts?.length || plugin.panels?.length) ? (
                      <div className="flex flex-wrap gap-x-4 gap-y-1 pt-0.5">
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
                            {panel.title}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </details>

                {plugin.enabled && (
                  <PluginRuntimeDiagnostics
                    key={`${plugin.id}:${plugin.digest ?? plugin.version}`}
                    plugin={plugin}
                    name={name}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
