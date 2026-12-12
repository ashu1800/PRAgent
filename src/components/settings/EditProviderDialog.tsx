import { useState } from "react";
import { appConfirm } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import type { ApiProtocol, AuthStatusEntry, ProviderConfig } from "@/types/ipc";
import { ModelCatalogEditor, validModelCompactionBudget } from "./ModelCatalogEditor";
import { ProviderAdvancedFields, providerHeadersObject, readProviderAdvancedConfig, validProviderHeaders, type ProviderAdvancedConfig } from "./ProviderAdvancedFields";
import { ProviderDialog, PROVIDER_DIALOG_PRIMARY, PROVIDER_DIALOG_SECONDARY } from "./ProviderDialog";
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, validProviderBaseUrl } from "./providerConfig";

interface EditProviderDialogProps {
  providerId: string;
  providerName: string;
  config: ProviderConfig;
  authStatus?: AuthStatusEntry;
  initialApiKey?: string;
  onSave: (patch: Partial<ProviderConfig>) => Promise<void>;
  onSaveKey: (apiKey: string | null) => Promise<void>;
  onClose: () => void;
}

const LABEL_CLASS = "block space-y-1.5 text-[12px] font-medium text-tx-primary";
const FIELD_CLASS = "block w-full min-w-0 rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";

export function EditProviderDialog({ providerId, providerName, config, authStatus, initialApiKey = "", onSave, onSaveKey, onClose }: EditProviderDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState(providerName);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [protocol, setProtocol] = useState(config.api ?? DEFAULT_PROVIDER_PROTOCOL);
  const [retryPolicy, setRetryPolicy] = useState(config.retryPolicy ?? "default");
  const [models, setModels] = useState(config.models);
  const [keyDraft, setKeyDraft] = useState(initialApiKey);
  const [advanced, setAdvanced] = useState<ProviderAdvancedConfig>(() => readProviderAdvancedConfig(config));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidCompaction = models.some((model) => !validModelCompactionBudget(model.compactionKeepRecentTokens));
  const invalidHeaders = !validProviderHeaders(advanced.headers);
  const apiKey = keyDraft.trim();
  const hasDraft = dirty || Boolean(apiKey);

  const clearFeedback = () => {
    setSaved(false);
    setError(null);
  };

  const markDirty = () => {
    setDirty(true);
    clearFeedback();
  };

  const requestClose = async () => {
    if (saving) return;
    if (hasDraft && !(await appConfirm({
      title: t("settings.discardTitle"),
      message: t("settings.discardMessage"),
      confirmLabel: t("settings.discardConfirm"),
      cancelLabel: t("settings.discardCancel"),
      destructive: true,
    }))) return;
    onClose();
  };

  const saveKeyOnly = async (key: string | null) => {
    if (saving) return;
    setSaving(true);
    clearFeedback();
    try {
      await onSaveKey(key);
      setKeyDraft("");
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveChanges = async () => {
    if (saving || invalidCompaction || invalidHeaders) return;
    const savedUrl = baseUrl.trim() || config.baseUrl;
    if (!validProviderBaseUrl(savedUrl)) {
      setError(t("models.invalidBaseUrl"));
      return;
    }
    const savedName = name.trim() || providerId;
    const savedModels = models.map((model) => ({
      ...model,
      id: model.id.trim(),
      name: model.name?.trim() || model.id.trim(),
    })).filter((model) => model.id);

    setSaving(true);
    clearFeedback();
    try {
      await onSave({
        name: savedName,
        baseUrl: savedUrl,
        api: protocol,
        retryPolicy,
        models: savedModels,
        headers: providerHeadersObject(advanced.headers),
        authHeader: advanced.authHeader,
        compat: advanced.compat,
      });
      setName(savedName);
      setBaseUrl(savedUrl);
      setModels(savedModels);
      setDirty(false);
      if (apiKey) {
        await onSaveKey(apiKey);
        setKeyDraft("");
      }
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <ProviderDialog
      title={t("models.editProviderTitle", { name: providerName })}
      busy={saving}
      onClose={() => void requestClose()}
      footer={(
        <>
          {error || invalidCompaction || invalidHeaders ? (
            <p role="alert" className="mr-auto basis-full text-[12px] text-danger">
              {error || (invalidHeaders ? t("models.invalidHeaders") : t("models.compactionInvalidDraft"))}
            </p>
          ) : (hasDraft || saved) && (
            <p role="status" className={`mr-auto text-[12px] ${hasDraft ? "text-warning" : "text-success"}`}>
              {t(hasDraft ? "models.unsavedChanges" : "models.savedChanges")}
            </p>
          )}
          <button type="button" disabled={saving} onClick={() => void requestClose()} className={PROVIDER_DIALOG_SECONDARY}>
            {t("models.finishEditing")}
          </button>
          <button type="button" disabled={saving || invalidCompaction || invalidHeaders} onClick={() => void saveChanges()} className={PROVIDER_DIALOG_PRIMARY}>
            {t("models.saveChanges")}
          </button>
        </>
      )}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={LABEL_CLASS}>
          <span>{t("models.providerId")}</span>
          <input type="text" readOnly value={providerId} className={`${FIELD_CLASS} font-mono text-tx-secondary`} />
        </label>
        <label className={LABEL_CLASS}>
          <span>{t("models.displayName")}</span>
          <input
            type="text"
            data-dialog-autofocus="true"
            className={FIELD_CLASS}
            value={name}
            onChange={(event) => { setName(event.target.value); markDirty(); }}
          />
        </label>
        <label className={`${LABEL_CLASS} sm:col-span-2`}>
          <span>{t("models.apiUrl")}</span>
          <input
            type="text"
            className={`${FIELD_CLASS} font-mono`}
            value={baseUrl}
            onChange={(event) => { setBaseUrl(event.target.value); markDirty(); }}
          />
        </label>
        <label className={LABEL_CLASS}>
          <span>{t("models.apiProtocol")}</span>
          <Select className={FIELD_CLASS} ariaLabel={t("models.apiProtocol")} value={protocol} onChange={(value) => { setProtocol(value as ApiProtocol); markDirty(); }}>
            {PROTOCOL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className={LABEL_CLASS}>
          <span>{t("models.retryPolicy")}</span>
          <Select className={FIELD_CLASS} ariaLabel={t("models.retryPolicy")} value={retryPolicy} onChange={(value) => { setRetryPolicy(value); markDirty(); }}>
            <option value="default">{t("models.retryDefault")}</option>
            <option value="none">{t("models.retryNone")}</option>
            <option value="aggressive">{t("models.retryAggressive")}</option>
          </Select>
        </label>
      </div>

      <div className="space-y-1.5">
        <label className={LABEL_CLASS}>
          <span>{t("models.apiKeyLabel")}</span>
          <input
            type="password"
            aria-label={t("models.apiKey")}
            className={`${FIELD_CLASS} font-mono`}
            value={keyDraft}
            placeholder={authStatus?.configured ? authStatus.maskedPreview || "••••••••••••••••" : t("models.apiKeyPlaceholderNew")}
            onChange={(event) => { setKeyDraft(event.target.value); clearFeedback(); }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing || !apiKey) return;
              event.preventDefault();
              void saveKeyOnly(apiKey);
            }}
          />
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {authStatus?.configured && <p className="text-[11px] text-success">{t("models.apiKeySavedHint")}</p>}
          {apiKey ? (
            <button type="button" className={`${PROVIDER_DIALOG_SECONDARY} ml-auto`} onClick={() => void saveKeyOnly(apiKey)}>
              {t("models.saveKey")}
            </button>
          ) : authStatus?.configured && (
            <button type="button" className="ml-auto cursor-pointer rounded-lg px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-danger-bg hover:text-danger focus-visible:outline-2 focus-visible:outline-accent" onClick={() => void saveKeyOnly(null)}>
              {t("models.deleteBtn")}
            </button>
          )}
        </div>
      </div>

      <ProviderAdvancedFields value={advanced} onChange={(next) => { setAdvanced(next); markDirty(); }} />

      <div className="border-t border-bd-subtle pt-3">
        <ModelCatalogEditor
          models={models}
          onChange={(nextModels) => { setModels(nextModels); markDirty(); }}
          baseUrl={baseUrl}
          protocol={protocol}
          apiKey={keyDraft}
          providerId={providerId}
          showCustomizedSubtitle
        />
      </div>
    </ProviderDialog>
  );
}
