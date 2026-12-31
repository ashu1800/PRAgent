import { useEffect, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import type { ApiKeyConfig, ApiProtocol, ProviderConfig } from "@/types/ipc";
import { validProviderBaseUrl } from "@/lib/providerEndpoints";
import { ProviderDialog, PROVIDER_DIALOG_PRIMARY, PROVIDER_DIALOG_SECONDARY } from "./ProviderDialog";
import { ProviderKeyFields } from "./ProviderKeyFields";
import { ModelCatalogEditor } from "./ModelCatalogEditor";
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, modelCatalogIssues, modelKeyProfile, normalizeProviderModel, type ModelDraft } from "./providerConfig";
import { ProviderAdvancedFields, parseRetryStatusCodes, providerHeadersObject, validProviderHeaders, validProviderRetrySettings, type ProviderAdvancedConfig } from "./ProviderAdvancedFields";

interface AddProviderDialogProps {
  configReady: boolean;
  onCreate: (config: ProviderConfig) => Promise<string>;
  onSaveKey: (id: string, apiKey: string, keyId?: string) => Promise<void>;
  onCreated: (id: string, unsavedKeys: Record<string, string>) => void;
  onClose: () => void;
}

const FIELD_CLASS = "block w-full min-w-0 rounded-[10px] border border-bd-subtle bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";
const LABEL_CLASS = "block space-y-1.5 text-[12px] font-medium text-tx-primary";

export function AddProviderDialog({ configReady, onCreate, onSaveKey, onCreated, onClose }: AddProviderDialogProps) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [protocol, setProtocol] = useState<ApiProtocol>(DEFAULT_PROVIDER_PROTOCOL);
  const [keyProfiles, setKeyProfiles] = useState<ApiKeyConfig[]>([{ id: "default", name: t("models.defaultKey") }]);
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const [models, setModels] = useState<ModelDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [keyRecovery, setKeyRecovery] = useState<{ providerId: string; profile: ApiKeyConfig; error: string } | null>(null);
  const [advanced, setAdvanced] = useState<ProviderAdvancedConfig>({ headers: [], retryStatusCodes: "", retryStatusMaxRetries: "" });
  const recoveryKeyInput = useRef<HTMLInputElement>(null);

  const recovering = keyRecovery !== null;
  const cleanName = name.trim();
  const cleanUrl = baseUrl.trim();
  const recoveryDraft = keyRecovery ? keyDrafts[keyRecovery.profile.id] ?? "" : "";
  const invalidHeaders = !validProviderHeaders(advanced.headers);
  const invalidRetrySettings = !validProviderRetrySettings(advanced);
  const issues = modelCatalogIssues(models);
  const validUrl = validProviderBaseUrl(cleanUrl);
  const canCreate = configReady && validUrl && !issues.some(Boolean) && !invalidHeaders && !invalidRetrySettings && !creating && !recovering;

  useEffect(() => {
    if (recovering && !creating) recoveryKeyInput.current?.focus();
  }, [recovering, creating]);

  const savePendingKeys = async (providerId: string) => {
    const pending = { ...keyDrafts };
    for (const profile of keyProfiles) {
      const draft = pending[profile.id]?.trim();
      if (!draft) continue;
      try {
        await onSaveKey(providerId, draft, profile.id === "default" ? undefined : profile.id);
        delete pending[profile.id];
      } catch (err) {
        setKeyDrafts(pending);
        setKeyRecovery({ providerId, profile, error: err instanceof Error ? err.message : String(err) });
        return;
      }
    }
    onClose();
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (recovering) {
      if (creating || !recoveryDraft.trim()) return;
      setCreating(true);
      try {
        await savePendingKeys(keyRecovery.providerId);
      } finally {
        setCreating(false);
      }
      return;
    }
    if (!canCreate) return;
    const catalog = models.map((model) => ({
      ...normalizeProviderModel(model),
      apiKeyId: modelKeyProfile(keyProfiles, model.apiKeyId).id,
    }));

    setCreating(true);
    setError(null);
    try {
      const headers = providerHeadersObject(advanced.headers);
      const providerId = await onCreate({
        name: cleanName || new URL(cleanUrl).hostname,
        baseUrl: cleanUrl,
        api: protocol,
        apiKeys: keyProfiles,
        models: catalog,
        ...(headers ? { headers } : {}),
        ...(advanced.authHeader !== undefined ? { authHeader: advanced.authHeader } : {}),
        ...(advanced.compat ? { compat: advanced.compat } : {}),
        ...(advanced.retryStatusCodes.trim() ? { retryStatusCodes: parseRetryStatusCodes(advanced.retryStatusCodes) } : {}),
        ...(advanced.retryStatusMaxRetries.trim() ? { retryStatusMaxRetries: Number(advanced.retryStatusMaxRetries) } : {}),
      });
      await savePendingKeys(providerId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const continueToEditor = () => {
    if (keyRecovery) onCreated(keyRecovery.providerId, keyDrafts);
  };

  return (
    <ProviderDialog
      title={t("models.addCustomProvider")}
      busy={creating}
      onClose={recovering ? continueToEditor : onClose}
      onSubmit={handleSubmit}
      footer={(
        <>
          {!recovering && (error || invalidHeaders || invalidRetrySettings) && (
            <p role="alert" className="mr-auto basis-full text-[12px] text-danger">
              {error || (invalidHeaders ? t("models.invalidHeaders") : t("models.invalidRetryStatusSettings"))}
            </p>
          )}
          {recovering ? (
            <>
              {keyRecovery.error && <p role="alert" className="mr-auto basis-full text-[12px] text-danger">{keyRecovery.error}</p>}
              <button type="button" disabled={creating} onClick={continueToEditor} className={PROVIDER_DIALOG_SECONDARY}>
                {t("models.continueToEdit")}
              </button>
              <button type="submit" disabled={creating || !recoveryDraft.trim()} className={PROVIDER_DIALOG_PRIMARY}>
                {t("models.retrySaveKey")}
              </button>
            </>
          ) : (
            <>
              <button type="submit" disabled={!canCreate} className={PROVIDER_DIALOG_PRIMARY}>
                {t("models.saveConfig")}
              </button>
            </>
          )}
        </>
      )}
    >
      {recovering ? (
        <div className="space-y-3 rounded-xl border border-warning/30 bg-warning-bg/40 p-3">
          <p role="status" className="text-[12px] text-tx-primary">{t("models.providerCreatedKeyPending")}</p>
          <label className={LABEL_CLASS}>
            <span>{t("models.apiKeyOptional")}{keyProfiles.length > 1 && ` · ${keyRecovery.profile.name || keyRecovery.profile.id}`}</span>
            <input ref={recoveryKeyInput} type="password" value={recoveryDraft} onChange={(event) => setKeyDrafts({ ...keyDrafts, [keyRecovery.profile.id]: event.target.value })} className={`${FIELD_CLASS} font-mono`} />
          </label>
        </div>
      ) : (
      <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={`${LABEL_CLASS} sm:col-span-2`}>
          <span>{t("models.displayName")}</span>
          <input
            type="text"
            data-dialog-autofocus="true"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder={t("models.displayNamePlaceholder")}
            className={FIELD_CLASS}
          />
        </label>
        <label className={`${LABEL_CLASS} sm:col-span-2`}>
          <span>{t("models.apiUrl")}</span>
          <input
            type="text"
            required
            aria-invalid={cleanUrl && !validUrl ? true : undefined}
            value={baseUrl}
            onChange={(event) => {
              setError(null);
              setBaseUrl(event.target.value);
            }}
            placeholder={t("models.baseUrlPlaceholder")}
            className={`${FIELD_CLASS} font-mono`}
          />
        </label>
        <label className={LABEL_CLASS}>
          <span>{t("models.apiProtocol")}</span>
          <Select value={protocol} ariaLabel={t("models.apiProtocol")} onChange={(value) => setProtocol(value as ApiProtocol)} className={FIELD_CLASS}>
            {PROTOCOL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
      </div>

      <ProviderKeyFields profiles={keyProfiles} drafts={keyDrafts} onProfiles={setKeyProfiles} onDrafts={setKeyDrafts} />

      <ProviderAdvancedFields value={advanced} onChange={setAdvanced} />

      <div className="border-t border-bd-subtle pt-3">
        <ModelCatalogEditor
          models={models}
          issues={issues}
          onChange={setModels}
          baseUrl={baseUrl}
          protocol={protocol}
          keyProfiles={keyProfiles}
          keyDrafts={keyDrafts}
        />
      </div>
      </>
      )}
    </ProviderDialog>
  );
}
