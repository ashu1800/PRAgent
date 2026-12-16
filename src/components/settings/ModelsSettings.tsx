import { useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { Tooltip } from "@/components/ui/Tooltip";
import { AddProviderDialog } from "./AddProviderDialog";
import { EditProviderDialog } from "./EditProviderDialog";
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
  const editing = dialog?.kind === "edit" ? providers.find((provider) => provider.id === dialog.id) : undefined;
  const closeDialog = () => setDialog(null);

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

      <div className="space-y-3">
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
              try {
                await updateProvider(provider.id, { disabled: !enabled });
              } catch (err) {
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
    <div className="rounded-[14px] border-[0.5px] border-bd-subtle bg-surface/65 overflow-hidden dsw-shadow-card">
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
