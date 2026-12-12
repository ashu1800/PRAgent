import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useI18n } from "@/lib/i18n";
import { Select } from "@/components/ui/Select";
import type { ApiProtocol, ModelDefinition, ProviderConfig } from "@/types/ipc";
import { ProviderDialog, PROVIDER_DIALOG_PRIMARY, PROVIDER_DIALOG_SECONDARY } from "./ProviderDialog";
import { ModelCatalogEditor, validModelCompactionBudget } from "./ModelCatalogEditor";
import { DEFAULT_PROVIDER_PROTOCOL, PROTOCOL_OPTIONS, validProviderBaseUrl } from "./providerConfig";
import { ProviderAdvancedFields, providerHeadersObject, validProviderHeaders, type ProviderAdvancedConfig } from "./ProviderAdvancedFields";

interface AddProviderDialogProps {
  providers?: Record<string, ProviderConfig>;
  onCreate: (id: string, config: ProviderConfig) => Promise<void>;
  onSaveKey: (id: string, apiKey: string) => Promise<void>;
  onCreated: (id: string, unsavedApiKey?: string) => void;
  onClose: () => void;
}

const FIELD_CLASS = "block w-full min-w-0 rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus";
const LABEL_CLASS = "block space-y-1.5 text-[12px] font-medium text-tx-primary";

export function AddProviderDialog({ providers, onCreate, onSaveKey, onCreated, onClose }: AddProviderDialogProps) {
  const { t } = useI18n();
  const [providerId, setProviderId] = useState("");
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [protocol, setProtocol] = useState<ApiProtocol>(DEFAULT_PROVIDER_PROTOCOL);
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<ModelDefinition[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState<ProviderAdvancedConfig>({ headers: [] });
  const idLabel = useId();
  const idDescription = useId();
  const recoveryKeyInput = useRef<HTMLInputElement>(null);

  const recovering = keyError !== null;
  const cleanId = providerId.trim();
  const cleanUrl = baseUrl.trim();
  const cleanKey = apiKey.trim();
  const invalidCompaction = models.some((model) => !validModelCompactionBudget(model.compactionKeepRecentTokens));
  const idFormatValid = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cleanId);
  const duplicateId = Boolean(cleanId && providers && Object.prototype.hasOwnProperty.call(providers, cleanId));
  const idError = cleanId ? !idFormatValid ? t("models.invalidProviderId") : duplicateId ? t("models.providerExists", { id: cleanId }) : null : null;
  const invalidHeaders = !validProviderHeaders(advanced.headers);
  const canCreate = Boolean(providers && cleanId && idFormatValid && !duplicateId && cleanUrl && !invalidCompaction && !invalidHeaders && !creating && !recovering);

  useEffect(() => {
    if (recovering && !creating) recoveryKeyInput.current?.focus();
  }, [recovering, creating]);

  const retrySaveKey = async () => {
    if (!cleanKey || creating) return;
    setCreating(true);
    try {
      await onSaveKey(cleanId, cleanKey);
      onCreated(cleanId);
    } catch (err) {
      setKeyError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (recovering) {
      await retrySaveKey();
      return;
    }
    if (!canCreate) return;
    if (!validProviderBaseUrl(cleanUrl)) {
      setError(t("models.invalidBaseUrl"));
      return;
    }

    const catalog = new Map<string, ModelDefinition>();
    for (const model of models) {
      const id = model.id.trim();
      if (id) catalog.set(id, { ...model, id, name: model.name?.trim() || id });
    }

    setCreating(true);
    setError(null);
    try {
      const headers = providerHeadersObject(advanced.headers);
      await onCreate(cleanId, {
        name: name.trim() || cleanId,
        baseUrl: cleanUrl,
        api: protocol,
        models: [...catalog.values()],
        ...(headers ? { headers } : {}),
        ...(advanced.authHeader !== undefined ? { authHeader: advanced.authHeader } : {}),
        ...(advanced.compat ? { compat: advanced.compat } : {}),
      });
      if (cleanKey) {
        try {
          await onSaveKey(cleanId, cleanKey);
        } catch (err) {
          setKeyError(err instanceof Error ? err.message : String(err));
          return;
        }
      }
      onCreated(cleanId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const continueToEditor = () => onCreated(cleanId, cleanKey);

  return (
    <ProviderDialog
      title={t("models.addCustomProvider")}
      busy={creating}
      onClose={recovering ? continueToEditor : onClose}
      onSubmit={handleSubmit}
      footer={(
        <>
          {!recovering && (error || invalidCompaction || invalidHeaders) && (
            <p role="alert" className="mr-auto basis-full text-[12px] text-danger">
              {error || (invalidHeaders ? t("models.invalidHeaders") : t("models.compactionInvalidDraft"))}
            </p>
          )}
          {recovering ? (
            <>
              {keyError && <p role="alert" className="mr-auto basis-full text-[12px] text-danger">{keyError}</p>}
              <button type="button" disabled={creating} onClick={continueToEditor} className={PROVIDER_DIALOG_SECONDARY}>
                {t("models.continueToEdit")}
              </button>
              <button type="submit" disabled={creating || !cleanKey} className={PROVIDER_DIALOG_PRIMARY}>
                {t("models.retrySaveKey")}
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={onClose} disabled={creating} className={PROVIDER_DIALOG_SECONDARY}>
                {t("models.cancel")}
              </button>
              <button type="submit" disabled={!canCreate} className={PROVIDER_DIALOG_PRIMARY}>
                {t(creating ? "models.creatingProvider" : "models.createProvider")}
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
            <span>{t("models.apiKeyOptional")}</span>
            <input ref={recoveryKeyInput} type="password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} className={`${FIELD_CLASS} font-mono`} />
          </label>
        </div>
      ) : (
      <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={LABEL_CLASS}>
          <span id={idLabel}>{t("models.providerId")}</span>
          <input
            type="text"
            required
            data-dialog-autofocus="true"
            value={providerId}
            aria-labelledby={idLabel}
            onChange={(event) => {
              setError(null);
              setProviderId(event.target.value);
            }}
            placeholder={t("models.providerIdPlaceholder")}
            aria-invalid={Boolean(idError)}
            aria-describedby={idDescription}
            className={`${FIELD_CLASS} font-mono aria-invalid:border-danger`}
          />
          <span id={idDescription} aria-live="polite" className={`text-[10.5px] font-normal ${idError ? "text-danger" : "text-tx-muted"}`}>
            {idError || t("models.providerIdHint")}
          </span>
        </label>
        <label className={LABEL_CLASS}>
          <span>{t("models.displayName")}</span>
          <input
            type="text"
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
        <label className={LABEL_CLASS}>
          <span>{t("models.apiKeyOptional")}</span>
          <input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={t("models.apiKeyPlaceholderNew")}
            className={`${FIELD_CLASS} font-mono`}
          />
        </label>
      </div>

      <ProviderAdvancedFields value={advanced} onChange={setAdvanced} />

      <div className="border-t border-bd-subtle pt-3">
        <ModelCatalogEditor
          models={models}
          onChange={setModels}
          baseUrl={baseUrl}
          protocol={protocol}
          apiKey={apiKey}
        />
      </div>
      </>
      )}
    </ProviderDialog>
  );
}
