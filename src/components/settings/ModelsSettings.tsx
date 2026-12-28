import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Fingerprint, LayoutGrid, List, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { durations } from "@/lib/motionTokens";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import { AddProviderDialog } from "./AddProviderDialog";
import { EditProviderDialog } from "./EditProviderDialog";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, generateProviderId, getProviderDisplayName, modelKeyProfile } from "./providerConfig";
import type { AuthStatusEntry, ProviderConfig } from "@/types/ipc";

type ProviderDialogState = { kind: "add" } | { kind: "edit"; id: string; initialKeyDrafts?: Record<string, string> } | null;
type ProviderLayout = "cards" | "list";
type ProviderGroupKey = "enabled" | "disabled";

const PROVIDER_LAYOUT_STORAGE_KEY = "pragent-models-provider-layout-v1";
const PROVIDER_GROUPS_STORAGE_KEY = "pragent-models-provider-groups-v1";

function readProviderLayout(): ProviderLayout {
  try {
    return localStorage.getItem(PROVIDER_LAYOUT_STORAGE_KEY) === "cards" ? "cards" : "list";
  } catch {
    return "list";
  }
}

function readCollapsedProviderGroups(): Record<ProviderGroupKey, boolean> {
  try {
    const raw = JSON.parse(localStorage.getItem(PROVIDER_GROUPS_STORAGE_KEY) ?? "null") as Partial<Record<ProviderGroupKey, unknown>> | null;
    return { enabled: raw?.enabled === true, disabled: raw?.disabled === true };
  } catch {
    return { enabled: false, disabled: false };
  }
}

const PROVIDER_ICON_BUTTON = "inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";

export function ModelsSettings({ searchTarget }: { searchTarget?: string } = {}) {
  const bundle = useConfigStore((s) => s.bundle);
  const saveAuthKey = useConfigStore((s) => s.saveAuthKey);
  const saveModels = useConfigStore((s) => s.saveModels);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { t } = useI18n();

  const providers = Object.entries(bundle?.modelsConfig.providers ?? {})
    .map(([id, config]) => ({
      id,
      name: getProviderDisplayName({ id, name: id, baseUrl: config.baseUrl }, config.name),
      config,
    }))
    .sort((a, b) =>
      Number(Boolean(a.config.disabled)) - Number(Boolean(b.config.disabled)) ||
      a.name.toLowerCase().localeCompare(b.name.toLowerCase()) ||
      a.id.localeCompare(b.id),
    );
  const authStatuses = bundle?.authStatuses || [];

  const [dialog, setDialog] = useState<ProviderDialogState>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [providerLayout, setProviderLayout] = useState<ProviderLayout>(readProviderLayout);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<ProviderGroupKey, boolean>>(readCollapsedProviderGroups);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingFlipRef = useRef<{ tops: Map<string, number>; toggledId: string } | null>(null);
  const reduced = useReducedEffects();
  const runningFlipAnimationsRef = useRef<Map<string, Animation>>(new Map());
  const editing = dialog?.kind === "edit" ? providers.find((provider) => provider.id === dialog.id) : undefined;
  const closeDialog = () => setDialog(null);


  const enabledProviders = providers.filter((provider) => !provider.config.disabled);
  const disabledProviders = providers.filter((provider) => Boolean(provider.config.disabled));
  const credentialsSearch = searchTarget === "model.credentials";
  const providerGroups = [
    { id: "enabled" as const, providers: enabledProviders, title: t("models.enabledProviders") },
    { id: "disabled" as const, providers: disabledProviders, title: t("models.disabledProviders") },
  ].filter((group) => group.id !== "disabled" || group.providers.length > 0);

  const changeProviderLayout = (next: ProviderLayout) => {
    setProviderLayout(next);
    try {
      localStorage.setItem(PROVIDER_LAYOUT_STORAGE_KEY, next);
    } catch {
      // 忽略受限环境中的本地存储失败。
    }
  };

  const toggleProviderGroup = (group: ProviderGroupKey) => {
    setCollapsedGroups((current) => {
      const next = { ...current, [group]: !current[group] };
      try {
        localStorage.setItem(PROVIDER_GROUPS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // 忽略受限环境中的本地存储失败。
      }
      return next;
    });
  };

  const captureProviderTops = () => {
    const tops = new Map<string, number>();
    listRef.current?.querySelectorAll<HTMLElement>("[data-provider-card]").forEach((el) => {
      const id = el.dataset.providerCard;
      if (id) tops.set(id, el.getBoundingClientRect().top);
    });
    return tops;
  };

  const clearProviderFlipAnimations = () => {
    for (const animation of runningFlipAnimationsRef.current.values()) animation.cancel();
    runningFlipAnimationsRef.current.clear();
  };

  useLayoutEffect(() => {
    const pending = pendingFlipRef.current;
    pendingFlipRef.current = null;
    if (reduced) return clearProviderFlipAnimations();
    if (!pending) return;

    listRef.current?.querySelectorAll<HTMLElement>("[data-provider-card]").forEach((el) => {
      const id = el.dataset.providerCard;
      const oldTop = id ? pending.tops.get(id) : undefined;
      if (!id || oldTop === undefined || typeof el.animate !== "function") return;
      const delta = oldTop - el.getBoundingClientRect().top;
      if (Math.abs(delta) < 1) return;

      el.style.zIndex = id === pending.toggledId ? "2" : "1";
      const animation = el.animate(
        [{ transform: `translateY(${delta}px)` }, { transform: "translateY(0)" }],
        { duration: durations.layout, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
      const cleanup = () => {
        const current = runningFlipAnimationsRef.current.get(id);
        if (current && current !== animation) return;
        el.style.zIndex = "";
        runningFlipAnimationsRef.current.delete(id);
      };
      animation.addEventListener("finish", cleanup, { once: true });
      animation.addEventListener("cancel", cleanup, { once: true });
      runningFlipAnimationsRef.current.set(id, animation);
    });
  });

  useEffect(
    () => () => {
      for (const animation of runningFlipAnimationsRef.current.values()) animation.cancel();
      runningFlipAnimationsRef.current.clear();
    },
    [],
  );

  const createProvider = async (config: ProviderConfig) => {
    setActionError(null);
    const timestamp = Date.now();
    return saveModels((next) => {
      const id = generateProviderId(next.providers, timestamp);
      next.providers[id] = config;
      return id;
    });
  };

  const finishCreateProvider = (id: string, initialKeyDrafts: Record<string, string>) => {
    setDialog({ kind: "edit", id, initialKeyDrafts });
  };

  const handleDeleteProvider = async (p: { id: string; name: string }) => {
    if (!bundle) return;
    const ok = await appConfirm({
      title: p.name,
      message: t("models.deleteProviderConfirm", { name: p.name }),
      destructive: true,
    });
    if (!ok) {
      return;
    }
    setActionError(null);
    try {
      const profiles = await saveModels((next) => {
        const keys = next.providers[p.id]?.apiKeys ?? [];
        delete next.providers[p.id];
        return keys;
      });
      await saveAuthKey(p.id, null, cwd || undefined);
      for (const profile of profiles) {
        if (profile.id !== "default") await saveAuthKey(p.id, null, cwd || undefined, profile.id);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  const updateProvider = async (providerId: string, patch: Partial<ProviderConfig>) => {
    await saveModels((next) => {
      const current = next.providers[providerId];
      if (!Object.prototype.hasOwnProperty.call(next.providers, providerId)) {
        throw new Error(t("models.providerMissing", { id: providerId }));
      }
      next.providers[providerId] = { ...current, ...patch };
    });
  };

  return (
    <div className="w-full space-y-6">
      <SettingsPageHeader
        title={t("settings.nav.models")}
        actions={(
          <div className="flex items-center gap-2">
            <div role="group" aria-label={t("models.layoutLabel")} className="inline-flex items-center rounded-lg border border-bd-subtle bg-surface/60 p-0.5">
              <button
                type="button"
                aria-label={t("models.cardLayout")}
                aria-pressed={providerLayout === "cards"}
                onClick={() => changeProviderLayout("cards")}
                className={`grid size-7 place-items-center rounded-md transition-colors ${providerLayout === "cards" ? "bg-active text-accent-ink" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"}`}
              >
                <LayoutGrid className="size-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label={t("models.listLayout")}
                aria-pressed={providerLayout === "list"}
                onClick={() => changeProviderLayout("list")}
                className={`grid size-7 place-items-center rounded-md transition-colors ${providerLayout === "list" ? "bg-active text-accent-ink" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"}`}
              >
                <List className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <Tooltip content={t("models.addCustomProvider")}>
              <button
                type="button"
                aria-label={t("models.addCustomProvider")}
                aria-haspopup="dialog"
                onClick={() => setDialog({ kind: "add" })}
                className="grid size-8 place-items-center rounded-lg border border-bd-subtle bg-surface/60 text-tx-primary transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent cursor-pointer"
              >
                <Plus className="size-4" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        )}
      />

      {actionError && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="underline shrink-0 cursor-pointer"
          >
            {t("chat.dismiss")}
          </button>
        </div>
      )}

      <div ref={listRef} data-setting="model.credentials" data-provider-layout={providerLayout} className="@container space-y-5">
        {providerGroups.map(({ id: group, providers: groupProviders, title }) => {
          const forcedOpen = credentialsSearch && group === "enabled";
          const collapsed = collapsedGroups[group] && !forcedOpen;
          const groupId = `provider-group-${group}`;
          return (
            <section key={group} data-provider-group={group}>
              <button
                type="button"
                aria-expanded={!collapsed}
                aria-controls={groupId}
                aria-disabled={forcedOpen || undefined}
                onClick={() => { if (!forcedOpen) toggleProviderGroup(group); }}
                className="mb-2 flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left text-[12px] font-semibold text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary"
              >
                <ChevronRight
                  className={`size-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                    collapsed ? "" : "rotate-90"
                  }`}
                  aria-hidden="true"
                />
                <span>{title}</span>
                <span className="rounded-full bg-hover px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-tx-muted">{groupProviders.length}</span>
              </button>
              <Collapse open={!collapsed}>
                <div id={groupId} className={providerLayout === "cards" ? "grid grid-cols-1 gap-2.5 @min-[640px]:grid-cols-2" : "space-y-3"}>
                  {groupProviders.length > 0 ? groupProviders.map((provider) => (
                    <ProviderCard
                      key={provider.id}
                      providerId={provider.id}
                      providerName={provider.name}
                      config={provider.config}
                      authStatus={authStatuses.find((entry) => entry.provider === provider.id)}
                      layout={providerLayout}
                      onEdit={() => setDialog({ kind: "edit", id: provider.id })}
                      onDelete={() => handleDeleteProvider(provider)}
                      onToggleEnabled={async (enabled) => {
                        setActionError(null);
                        pendingFlipRef.current = reduced ? null : { tops: captureProviderTops(), toggledId: provider.id };
                        clearProviderFlipAnimations();
                        try {
                          await updateProvider(provider.id, { disabled: !enabled });
                        } catch (err) {
                          pendingFlipRef.current = null;
                          setActionError(err instanceof Error ? err.message : String(err));
                        }
                      }}
                    />
                  )) : (
                    <p className="rounded-xl border border-dashed border-bd-divider px-4 py-5 text-center text-xs text-tx-muted">{t("models.emptyProviders")}</p>
                  )}
                </div>
              </Collapse>
            </section>
          );
        })}
      </div>

      <FingerprintReferenceSettings searchTarget={searchTarget} />

      {dialog?.kind === "add" && (
        <AddProviderDialog
          configReady={Boolean(bundle)}
          onCreate={createProvider}
          onSaveKey={(id, key, keyId) => saveAuthKey(id, key, cwd || undefined, keyId)}
          onCreated={finishCreateProvider}
          onClose={closeDialog}
        />
      )}
      {editing && (
        <EditProviderDialog
          key={editing.id}
          initialKeyDrafts={dialog?.kind === "edit" && dialog.id === editing.id ? dialog.initialKeyDrafts : undefined}
          providerId={editing.id}
          providerName={editing.name}
          config={editing.config}
          authStatus={authStatuses.find((entry) => entry.provider === editing.id)}
          onSave={(patch) => updateProvider(editing.id, patch)}
          onSaveKey={(key, keyId) => saveAuthKey(editing.id, key, cwd || undefined, keyId)}
          onClose={closeDialog}
        />
      )}
    </div>
  );
}

function FingerprintReferenceSettings({ searchTarget }: { searchTarget?: string }) {
  const { t, locale } = useI18n();
  const reference = useConfigStore((s) => s.fingerprintReference);
  const checking = useConfigStore((s) => s.checkingReference);
  const check = useConfigStore((s) => s.checkReference);
  const recent = reference?.checkedAt && Date.now() - reference.checkedAt < 86_400_000;
  const status = checking ? t("settings.updates.checking")
    : reference?.failed ? t(reference.builtAt ? "fingerprint.keptLocal" : "fingerprint.syncFailed")
    : !reference?.builtAt ? t("fingerprint.notInstalled")
    : t(recent ? "settings.updates.upToDate" : "fingerprint.installed");

  return (
    <SettingsGroup
      title={t("fingerprint.library")}
      setting="model.fingerprint"
      collapsible
      defaultOpen={false}
      forceOpen={searchTarget === "model.fingerprint"}
    >
      <div className="pragent-setting-row">
        <div className="space-y-1 text-xs text-tx-secondary">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="inline-flex items-center gap-1.5 text-[13px] font-medium text-tx-primary">
              <Fingerprint size={16} aria-hidden="true" /> Dubias
            </span>
            {reference?.builtAt && <span>{t("models.metaCount", { count: reference.modelCount })}</span>}
            <span role="status" className={reference?.failed && !checking ? "text-warning" : "text-accent-ink"}>{status}</span>
          </div>
          <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
            <span>{t("fingerprint.version")} · {reference?.builtAt?.slice(0, 10) ?? "—"}</span>
            <span>{t("fingerprint.lastChecked")} · {reference?.checkedAt ? new Date(reference.checkedAt).toLocaleString(locale) : "—"}</span>
          </div>
        </div>
        <button
          type="button"
          disabled={checking}
          onClick={() => void check("manual")}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface px-3 py-2 text-xs font-medium text-tx-primary hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-60"
        >
          <RefreshCw size={14} aria-hidden="true" className={checking ? "motion-safe:animate-spin" : ""} />
          {t("fingerprint.check")}
        </button>
      </div>
    </SettingsGroup>
  );
}

interface ProviderCardProps {
  providerId: string;
  providerName: string;
  config: ProviderConfig;
  layout: ProviderLayout;
  authStatus?: AuthStatusEntry;
  onEdit: () => void;
  onDelete: () => void;
  onToggleEnabled: (enabled: boolean) => Promise<void>;
}

function ProviderCard({ providerId, providerName, config, authStatus, layout, onEdit, onDelete, onToggleEnabled }: ProviderCardProps) {
  const { t } = useI18n();
  const [enabledSaving, setEnabledSaving] = useState(false);

  const handleToggleEnabled = async (enabled: boolean) => {
    if (enabledSaving) return;
    setEnabledSaving(true);
    try {
      await onToggleEnabled(enabled);
    } finally {
      setEnabledSaving(false);
    }
  };

  const providerApi = config.api ?? DEFAULT_PROVIDER_PROTOCOL;
  const protocolId = modelKeyProfile(config.apiKeys ?? [])?.api ?? providerApi;
  const protocols = new Set([protocolId, ...(config.apiKeys ?? []).map((key) => key.api ?? providerApi)]);
  const protocolLabel = PROTOCOL_OPTIONS.filter((item) => protocols.has(item.value)).map((item) => item.label).join(" / ");
  const modelCount = config.models?.length ?? 0;
  const hostLabel = (() => {
    try {
      return new URL(config.baseUrl).hostname;
    } catch {
      return config.baseUrl?.trim() || "";
    }
  })();

  const countLabel = t("models.metaCount", { count: modelCount });
  const metaTitle = [countLabel, protocolLabel, hostLabel].filter(Boolean).join(" · ");
  const isCards = layout === "cards";

  const providerIcon = (
    <ProviderIcon
      model={{
        provider: providerId,
        name: providerName,
        baseUrl: config.baseUrl,
        api: protocolId,
      }}
      size={18}
    />
  );

  const identityMeta = (
    <>
      <span className="truncate text-[13.5px] font-medium text-tx-primary" title={providerName}>
        {providerName}
      </span>
      <span className="rounded-[5px] border border-bd-divider bg-hover px-1.5 py-[1px] text-[11px] leading-4 text-tx-secondary shrink-0">
        {t("models.customBadge")}
      </span>
      {(authStatus?.configured || config.apiKeys?.some((key) => key.hasApiKey)) && (
        <span
          className="h-2 w-2 rounded-full bg-success shrink-0"
          title={authStatus?.configured ? authStatus.source : t("models.authConfiguredFallback")}
        />
      )}
    </>
  );

  const actionControls = (
    <div className={`flex items-center shrink-0 ${isCards ? "gap-1" : "gap-2"}`}>
      <Tooltip content={t("models.editBtn")}>
        <button
          type="button"
          aria-label={t("models.editBtn")}
          aria-haspopup="dialog"
          onClick={onEdit}
          className={`${PROVIDER_ICON_BUTTON} text-tx-secondary hover:bg-hover hover:text-tx-primary`}
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
      <Tooltip content={t("models.deleteBtn")}>
        <button
          type="button"
          aria-label={t("models.deleteProviderAction", { name: providerName })}
          disabled={enabledSaving}
          onClick={onDelete}
          className={`${PROVIDER_ICON_BUTTON} text-danger hover:bg-danger-bg`}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
      <ToggleSwitch
        checked={!config.disabled}
        onChange={(enabled) => void handleToggleEnabled(enabled)}
        disabled={enabledSaving}
        ariaLabel={t("models.providerEnabled", { name: providerName })}
        className={isCards ? "ml-1" : ""}
      />
    </div>
  );

  return (
    <div
      data-provider-card={providerId}
      className="relative h-full overflow-hidden rounded-[14px] border border-bd-divider bg-surface/65 dsw-shadow-card"
    >
      {isCards ? (
        <div className="flex h-full flex-col justify-center gap-1.5 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              {providerIcon}
              {identityMeta}
            </div>
            {actionControls}
          </div>
          <div
            className="flex min-w-0 items-center gap-x-1.5 overflow-hidden text-[11px] leading-4 text-tx-muted"
            title={metaTitle}
          >
            <span className="shrink-0 tabular-nums">{countLabel}</span>
            <span aria-hidden="true" className="shrink-0">·</span>
            <span className="max-w-[180px] shrink-0 truncate">{protocolLabel}</span>
            {hostLabel && (
              <>
                <span aria-hidden="true" className="shrink-0">·</span>
                <span className="min-w-0 truncate font-mono text-[11px]">{hostLabel}</span>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {providerIcon}
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                {identityMeta}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] leading-4 text-tx-muted">
                <span className="tabular-nums">{countLabel}</span>
                <span aria-hidden="true">·</span>
                <span className="truncate">{protocolLabel}</span>
                {hostLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="truncate font-mono text-[11px]">{hostLabel}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {actionControls}
        </div>
      )}
    </div>
  );
}
