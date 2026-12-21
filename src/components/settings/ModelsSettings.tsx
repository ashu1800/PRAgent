import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Fingerprint, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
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
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, generateProviderId, getProviderDisplayName } from "./providerConfig";
import type { AuthStatusEntry, ProviderConfig } from "@/types/ipc";

type ProviderDialogState = { kind: "add" } | { kind: "edit"; id: string; initialApiKey?: string } | null;

const PROVIDER_ICON_BUTTON = "inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer";

export function ModelsSettings() {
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
  const listRef = useRef<HTMLDivElement>(null);
  const pendingFlipRef = useRef<{ tops: Map<string, number>; toggledId: string } | null>(null);
  const reduced = useReducedEffects();
  const runningFlipAnimationsRef = useRef<Map<string, Animation>>(new Map());
  const editing = dialog?.kind === "edit" ? providers.find((provider) => provider.id === dialog.id) : undefined;
  const closeDialog = () => setDialog(null);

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

  const finishCreateProvider = (id: string, initialApiKey = "") => {
    setDialog({ kind: "edit", id, initialApiKey });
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
      await saveModels((next) => {
        delete next.providers[p.id];
      });
      await saveAuthKey(p.id, null, cwd || undefined);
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
        title={t("models.pageTitle")}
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

      <div ref={listRef} className="space-y-3">
        {providers.map((provider) => (
          <ProviderCard
            key={provider.id}
            providerId={provider.id}
            providerName={provider.name}
            config={provider.config}
            authStatus={authStatuses.find((entry) => entry.provider === provider.id)}
            onEdit={() => setDialog({ kind: "edit", id: provider.id })}
            onDelete={() => handleDeleteProvider(provider)}
            onToggleEnabled={async (enabled) => {
              setActionError(null);
              // 反向排序前先读当前视觉位置，取消旧动画后再测新布局。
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
        ))}
      </div>

      <button
        type="button"
        aria-haspopup="dialog"
        onClick={() => setDialog({ kind: "add" })}
        className="inline-flex items-center gap-1.5 rounded-xl border-[0.5px] border-bd-strong bg-surface/60 px-3.5 py-2 text-[12.5px] font-medium text-tx-primary hover:bg-hover transition-colors cursor-pointer"
      >
        <Plus className="h-4 w-4" aria-hidden="true" />
        {t("models.addCustomProvider")}
      </button>

      <FingerprintReferenceSettings />

      {dialog?.kind === "add" && (
        <AddProviderDialog
          configReady={Boolean(bundle)}
          onCreate={createProvider}
          onSaveKey={(id, key) => saveAuthKey(id, key, cwd || undefined)}
          onCreated={finishCreateProvider}
          onClose={closeDialog}
        />
      )}
      {editing && (
        <EditProviderDialog
          key={editing.id}
          initialApiKey={dialog?.kind === "edit" && dialog.id === editing.id ? dialog.initialApiKey : undefined}
          providerId={editing.id}
          providerName={editing.name}
          config={editing.config}
          authStatus={authStatuses.find((entry) => entry.provider === editing.id)}
          onSave={(patch) => updateProvider(editing.id, patch)}
          onSaveKey={(key) => saveAuthKey(editing.id, key, cwd || undefined)}
          onClose={closeDialog}
        />
      )}
    </div>
  );
}

function FingerprintReferenceSettings() {
  const { t, locale } = useI18n();
  const reference = useConfigStore((s) => s.fingerprintReference);
  const checking = useConfigStore((s) => s.checkingReference);
  const check = useConfigStore((s) => s.checkReference);
  const automatic = useAppStore((s) => s.autoUpdateFingerprintReference);
  const setAutomatic = useAppStore((s) => s.setAutoUpdateFingerprintReference);
  const recent = reference?.checkedAt && Date.now() - reference.checkedAt < 86_400_000;
  const status = checking ? t("settings.updates.checking")
    : reference?.failed ? t(reference.builtAt ? "fingerprint.keptLocal" : "fingerprint.syncFailed")
    : !reference?.builtAt ? t("fingerprint.notInstalled")
    : t(recent ? "settings.updates.upToDate" : "fingerprint.installed");

  return (
    <SettingsGroup title={t("fingerprint.library")}>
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
      <div className="pragent-setting-row">
        <div>
          <p className="text-[13px] font-medium text-tx-primary">{t("fingerprint.autoUpdate")}</p>
          <p className="mt-1 text-xs text-tx-secondary">{t("fingerprint.autoHint")}</p>
        </div>
        <ToggleSwitch checked={automatic} onChange={setAutomatic} ariaLabel={t("fingerprint.autoUpdate")} />
      </div>
    </SettingsGroup>
  );
}

interface ProviderCardProps {
  providerId: string;
  providerName: string;
  config: ProviderConfig;
  authStatus?: AuthStatusEntry;
  onEdit: () => void;
  onDelete: () => void;
  onToggleEnabled: (enabled: boolean) => Promise<void>;
}

function ProviderCard({ providerId, providerName, config, authStatus, onEdit, onDelete, onToggleEnabled }: ProviderCardProps) {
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

  const protocolId = config.api ?? DEFAULT_PROVIDER_PROTOCOL;
  const protocolLabel = PROTOCOL_OPTIONS.find((item) => item.value === protocolId)?.label ?? protocolId;
  const modelCount = config.models?.length ?? 0;
  const hostLabel = (() => {
    try {
      return new URL(config.baseUrl).hostname;
    } catch {
      return config.baseUrl?.trim() || "";
    }
  })();

  return (
    <div
      data-provider-card={providerId}
      className="relative rounded-[14px] border-[0.5px] border-bd-subtle bg-surface/65 overflow-hidden dsw-shadow-card"
    >
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <ProviderIcon
            model={{
              provider: providerId,
              name: providerName,
              baseUrl: config.baseUrl,
              api: protocolId,
            }}
            size={18}
          />
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <span className="truncate text-[13.5px] font-medium text-tx-primary">
                {providerName}
              </span>
              <span className="rounded-[5px] border-[0.5px] border-bd-divider bg-hover px-1.5 py-[1px] text-[10.5px] text-tx-secondary shrink-0">
                {t("models.customBadge")}
              </span>
              {authStatus?.configured && (
                <span
                  className="h-2 w-2 rounded-full bg-success shrink-0"
                  title={authStatus.source || t("models.authConfiguredFallback")}
                />
              )}
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[11px] leading-4 text-tx-muted">
              <span className="tabular-nums">{t("models.metaCount", { count: modelCount })}</span>
              <span aria-hidden="true">·</span>
              <span className="truncate">{protocolLabel}</span>
              {hostLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate font-mono text-[10.5px]">{hostLabel}</span>
                </>
              )}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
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
          />
        </div>
      </div>
    </div>
  );
}
