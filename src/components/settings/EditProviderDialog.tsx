import { useState } from "react";
import { appConfirm } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import type { ApiKeyConfig, ApiProtocol, AuthStatusEntry, ProviderConfig } from "@/types/ipc";
import { ModelCatalogEditor } from "./ModelCatalogEditor";
import { ProviderAdvancedFields, parseRetryStatusCodes, providerHeadersObject, readProviderAdvancedConfig, validProviderHeaders, validProviderRetrySettings, type ProviderAdvancedConfig } from "./ProviderAdvancedFields";
import { ProviderDialog, PROVIDER_DIALOG_PRIMARY, PROVIDER_DIALOG_SECONDARY } from "./ProviderDialog";
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, normalizeProviderModel, validProviderBaseUrl } from "./providerConfig";

interface EditProviderDialogProps {
  providerId: string;
  providerName: string;
  config: ProviderConfig;
  authStatus?: AuthStatusEntry;
  initialApiKey?: string;
  onSave: (patch: Partial<ProviderConfig>) => Promise<void>;
  onSaveKey: (apiKey: string | null, keyId?: string) => Promise<void>;
  onClose: () => void;
}

const LABEL_CLASS = "block space-y-1.5 text-[12px] font-medium text-tx-primary";
const FIELD_CLASS = "block w-full min-w-0 rounded-[10px] border border-bd-subtle bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";

export function EditProviderDialog({ providerId, providerName, config, authStatus, initialApiKey = "", onSave, onSaveKey, onClose }: EditProviderDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState(providerName);
  const [baseUrl, setBaseUrl] = useState(config.baseUrl);
  const [protocol, setProtocol] = useState(config.api ?? DEFAULT_PROVIDER_PROTOCOL);
  const [retryPolicy, setRetryPolicy] = useState(config.retryPolicy ?? "default");
  const [models, setModels] = useState(config.models);
  const initialProfiles: ApiKeyConfig[] = config.apiKeys?.length
    ? config.apiKeys
    : [{ id: "default", name: "默认密钥", hasApiKey: authStatus?.configured }];
  const [keyProfiles, setKeyProfiles] = useState<ApiKeyConfig[]>(initialProfiles);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({ default: initialApiKey });
  const [removedKeyIds, setRemovedKeyIds] = useState<string[]>([]);
  const [advanced, setAdvanced] = useState<ProviderAdvancedConfig>(() => readProviderAdvancedConfig(config));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const invalidHeaders = !validProviderHeaders(advanced.headers);
  const invalidRetrySettings = !validProviderRetrySettings(advanced);
  const apiKey = Object.values(keyDrafts).find((value) => value.trim())?.trim() ?? "";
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

  const saveKeyOnly = async (keyId: string, key: string | null) => {
    if (saving) return;
    setSaving(true);
    clearFeedback();
    try {
      await onSaveKey(key, keyId === "default" ? undefined : keyId);
      setKeyDrafts((prev) => ({ ...prev, [keyId]: "" }));
      setSaved(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const saveChanges = async () => {
    if (saving || invalidHeaders || invalidRetrySettings) return;
    const savedUrl = baseUrl.trim() || config.baseUrl;
    if (!validProviderBaseUrl(savedUrl)) {
      setError(t("models.invalidBaseUrl"));
      return;
    }
    const savedName = name.trim() || new URL(savedUrl).hostname;
    const validKeyIds = new Set(keyProfiles.map((profile) => profile.id));
    const savedModels = models
      .map(normalizeProviderModel)
      .filter((model) => model.id)
      .map((model) => model.apiKeyId && !validKeyIds.has(model.apiKeyId)
        ? { ...model, apiKeyId: undefined }
        : model);

    setSaving(true);
    clearFeedback();
    try {
      await onSave({
        name: savedName,
        baseUrl: savedUrl,
        api: protocol,
        retryPolicy,
        retryStatusCodes: parseRetryStatusCodes(advanced.retryStatusCodes),
        retryStatusMaxRetries: advanced.retryStatusMaxRetries.trim() ? Number(advanced.retryStatusMaxRetries) : undefined,
        apiKeys: keyProfiles.map(({ id, name }) => ({ id, name })),
        models: savedModels,
        headers: providerHeadersObject(advanced.headers),
        authHeader: advanced.authHeader,
        compat: advanced.compat,
      });
      setName(savedName);
      setBaseUrl(savedUrl);
      setModels(savedModels);
      setDirty(false);
      for (const keyId of removedKeyIds) {
        await onSaveKey(null, keyId === "default" ? undefined : keyId);
      }
      for (const profile of keyProfiles) {
        const draft = keyDrafts[profile.id]?.trim();
        if (draft) {
          await onSaveKey(draft, profile.id === "default" ? undefined : profile.id);
        }
      }
      onClose();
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
          {error || invalidHeaders || invalidRetrySettings ? (
            <p role="alert" className="mr-auto basis-full text-[12px] text-danger">
              {error || (invalidHeaders ? t("models.invalidHeaders") : t("models.invalidRetryStatusSettings"))}
            </p>
          ) : (hasDraft || saved) && (
            <p role="status" className={`mr-auto text-[12px] ${hasDraft ? "text-warning" : "text-success"}`}>
              {t(hasDraft ? "models.unsavedChanges" : "models.savedChanges")}
            </p>
          )}
          <button type="button" disabled={saving || invalidHeaders || invalidRetrySettings} onClick={() => void saveChanges()} className={PROVIDER_DIALOG_PRIMARY}>
            {t("models.saveConfig")}
          </button>
        </>
      )}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={`${LABEL_CLASS} sm:col-span-2`}>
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

      <div className="space-y-2">
        <div className={LABEL_CLASS}><span>{t("models.apiKeyLabel")}</span></div>
        {keyProfiles.map((profile, index) => {
          const draft = keyDrafts[profile.id] ?? "";
          const configured = Boolean(profile.hasApiKey || (index === 0 && authStatus?.configured));
          return (
            <div key={profile.id} className="rounded-lg border border-bd-subtle bg-canvas/40 p-2.5 space-y-2">
              <div className="flex items-center gap-2">
                <input className={`${FIELD_CLASS} flex-1`} aria-label={`密钥名称 ${index + 1}`} value={profile.name ?? ""} placeholder={`密钥 ${index + 1}`} onChange={(event) => { setKeyProfiles((prev) => prev.map((item) => item.id === profile.id ? { ...item, name: event.target.value } : item)); markDirty(); }} />
                {keyProfiles.length > 1 && <button type="button" className="text-[11px] text-danger" onClick={() => { setKeyProfiles((prev) => prev.filter((item) => item.id !== profile.id)); setKeyDrafts((prev) => { const next = { ...prev }; delete next[profile.id]; return next; }); setRemovedKeyIds((prev) => prev.includes(profile.id) ? prev : [...prev, profile.id]); markDirty(); }}>删除</button>}
              </div>
              <div className="flex gap-2">
                <input type="password" aria-label={index === 0 ? t("models.apiKey") : `API 密钥 ${index + 1}`} className={`${FIELD_CLASS} flex-1 font-mono`} value={draft} placeholder={configured ? "••••••••••••••••" : t("models.apiKeyPlaceholderNew")} onChange={(event) => { setKeyDrafts((prev) => ({ ...prev, [profile.id]: event.target.value })); clearFeedback(); }} />
                {draft.trim() && <button type="button" className={PROVIDER_DIALOG_SECONDARY} onClick={() => void saveKeyOnly(profile.id, draft.trim())}>{t("models.saveKey")}</button>}
                {!draft.trim() && configured && <button type="button" className="cursor-pointer rounded-lg px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-danger-bg hover:text-danger" onClick={() => void saveKeyOnly(profile.id, null)}>{t("models.deleteBtn")}</button>}
              </div>
            </div>
          );
        })}
        <button type="button" className={PROVIDER_DIALOG_SECONDARY} onClick={() => { const id = `key-${Date.now()}`; setKeyProfiles((prev) => [...prev, { id, name: `密钥 ${prev.length + 1}` }]); markDirty(); }}>+ 新增密钥</button>
      </div>

      <ProviderAdvancedFields value={advanced} onChange={(next) => { setAdvanced(next); markDirty(); }} />

      <div className="border-t border-bd-subtle pt-3">
        <ModelCatalogEditor
          models={models}
          onChange={(nextModels) => { setModels(nextModels); markDirty(); }}
          baseUrl={baseUrl}
          protocol={protocol}
          providerId={providerId}
          apiKey={keyDrafts.default ?? ""}
          keyProfiles={keyProfiles}
          showCustomizedSubtitle
        />
      </div>
    </ProviderDialog>
  );
}
