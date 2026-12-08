import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  HelpCircle,
  LogIn,
  LogOut,
  Plus,
} from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { ProviderIcon } from "@/components/ui/ProviderIcon";
import { ModelCatalogEditor, validModelCompactionBudget } from "./ModelCatalogEditor";
import { ModelGenerationCheck, ProviderCatalogCheck, PROVIDER_TEMPLATES, validProviderBaseUrl } from "./ProviderSetupChecks";
import type {
  ApiProtocol,
  ModelDefinition,
  ModelsConfig,
  ProviderConfig,
  ResolvedProvider,
} from "@/types/ipc";

const PROTOCOL_OPTIONS: { value: ApiProtocol; label: string }[] = [
  { value: "openai-completions", label: "OpenAI Chat Completions" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "google-generative-ai", label: "Google Gemini" },
];

export const ModelsSettings: React.FC = () => {
  const bundle = useConfigStore((s) => s.bundle);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const saveAuthKey = useConfigStore((s) => s.saveAuthKey);
  const saveModels = useConfigStore((s) => s.saveModels);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { t } = useI18n();

  const providers = bundle?.resolvedProviders || [];
  const authStatuses = bundle?.authStatuses || [];

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showAddForm, setShowAddForm] = useState(false);
  const [templateId, setTemplateId] = useState("");
  const [dirtyCards, setDirtyCards] = useState<Record<string, boolean>>({});
  const dirtyCardsRef = useRef<Record<string, boolean>>({});
  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);

  // Add Custom Provider Form State (Screenshot 3)
  const [newProvId, setNewProvId] = useState("");
  const [newProvName, setNewProvName] = useState("");
  const [newProvUrl, setNewProvUrl] = useState("");
  const [newProvProtocol, setNewProvProtocol] =
    useState<ApiProtocol>("openai-completions");
  const [newProvKey, setNewProvKey] = useState("");
  const [newProvModels, setNewProvModels] = useState<ModelDefinition[]>([]);
  const [addError, setAddError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const draftModels = [...new Map(newProvModels.flatMap((model) => {
    const id = model.id.trim();
    return id ? [[id, { ...model, id }] as const] : [];
  })).values()];
  const draftRoute = JSON.stringify([newProvId, newProvUrl, newProvProtocol]);
  const draftCompactionInvalid = newProvModels.some((model) => !validModelCompactionBudget(model.compactionKeepRecentTokens));
  const addFormDirty =
    showAddForm &&
    Boolean(newProvId.trim() || newProvUrl.trim() || newProvKey.trim() || newProvModels.length > 0);
  const addFormDirtyRef = useRef(addFormDirty);
  addFormDirtyRef.current = addFormDirty;

  const updateNewKey = (value: string) => {
    setNewProvKey(value);
  };

  useEffect(() => {
    const anyCardDirty = Object.values(dirtyCards).some(Boolean);
    setSettingsDirty(anyCardDirty || addFormDirty);
  }, [dirtyCards, addFormDirty, setSettingsDirty]);

  useEffect(() => {
    return () => setSettingsDirty(false);
  }, [setSettingsDirty]);

  const applyTemplate = (id: string) => {
    setTemplateId(id);
    const template = PROVIDER_TEMPLATES.find((entry) => entry.id === id);
    if (!template) return;
    const baseId = `${template.id}-api`;
    let providerId = baseId;
    let suffix = 2;
    while (Object.prototype.hasOwnProperty.call(bundle?.modelsConfig.providers ?? {}, providerId)) {
      providerId = `${baseId}-${suffix++}`;
    }
    setNewProvId(providerId);
    setNewProvName(template.name);
    setNewProvUrl(template.url);
    setNewProvProtocol(template.api);
    updateNewKey("");
    setAddError(null);
  };

  const openAddForm = () => {
    setNewProvId("");
    setNewProvName("");
    setNewProvUrl("");
    setNewProvProtocol("openai-completions");
    setNewProvKey("");
    setTemplateId("");
    setNewProvModels([]);
    setAddError(null);
    setActionError(null);
    setExpandedId(null);
    setShowAddForm(true);
  };

  const handleCreateProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bundle || creating || draftCompactionInvalid) return;
    const cleanId = newProvId.trim();
    const cleanUrl = newProvUrl.trim();
    if (!cleanId || !cleanUrl) return;
    if (!validProviderBaseUrl(cleanUrl)) {
      setAddError(t("models.invalidBaseUrl"));
      return;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(cleanId)) {
      setAddError(t("models.invalidProviderId"));
      return;
    }
    if (Object.prototype.hasOwnProperty.call(bundle.modelsConfig.providers, cleanId)) {
      setAddError(t("models.providerExists", { id: cleanId }));
      return;
    }

    const validModels = draftModels.map((model) => ({ ...model, name: model.name?.trim() || model.id }));

    setCreating(true);
    setAddError(null);
    try {
      const next: ModelsConfig = structuredClone(
        useConfigStore.getState().bundle?.modelsConfig ?? bundle.modelsConfig
      );
      if (Object.prototype.hasOwnProperty.call(next.providers, cleanId)) {
        setAddError(t("models.providerExists", { id: cleanId }));
        return;
      }
      next.providers[cleanId] = {
        name: newProvName.trim() || cleanId,
        baseUrl: cleanUrl,
        api: newProvProtocol,
        models: validModels,
      };
      await saveModels(next, cwd || undefined);
      setShowAddForm(false);
      setExpandedId(cleanId);
      if (newProvKey.trim()) {
        try {
          await saveAuthKey(cleanId, newProvKey.trim(), cwd || undefined);
        } catch (keyErr) {
          setActionError(keyErr instanceof Error ? keyErr.message : String(keyErr));
        }
      }
    } catch (err) {
      setAddError(err instanceof Error ? err.message : String(err));
    } finally {
      setCreating(false);
    }
  };

  const handleDeleteProvider = async (p: ResolvedProvider) => {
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
      const next: ModelsConfig = structuredClone(
        useConfigStore.getState().bundle?.modelsConfig ?? bundle.modelsConfig
      );
      delete next.providers[p.id];
      await saveModels(next, cwd || undefined);
      await saveAuthKey(p.id, null, cwd || undefined);
      if (expandedId === p.id) {
        setExpandedId(null);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="max-w-2xl space-y-4">
      {/* Page Title & Subtitle matching Screenshot 1 */}
      <div>
        <h3 className="text-[15px] font-semibold text-tx-primary">
          {t("models.pageTitle")}
        </h3>
        <p className="text-[12px] text-tx-secondary mt-0.5">
          {t("models.pageSubtitle")}
        </p>
      </div>

      {actionError && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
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

      {/* Stacked Expandable Provider Cards */}
      <div className="space-y-3">
        {providers.map((p) => {
          const authStatus = authStatuses.find((a) => a.provider === p.id);
          const customCfg = bundle?.modelsConfig.providers[p.id];
          const isExpanded = expandedId === p.id;
          return (
            <ProviderAccordionCard
              key={p.id}
              provider={p}
              customCfg={customCfg}
              authConfigured={Boolean(authStatus?.configured)}
              authType={authStatus?.authType}
              maskedPreview={authStatus?.maskedPreview}
              authSource={authStatus?.source}
              onRefreshConfig={() => refreshConfig(cwd || undefined).then(() => undefined)}
              expanded={isExpanded}
              onToggleExpand={() => {
                setShowAddForm(false);
                setExpandedId(isExpanded ? null : p.id);
              }}
              onDelete={() => handleDeleteProvider(p)}
              onSaveProvider={async (patch) => {
                if (!bundle) return;
                const next: ModelsConfig = structuredClone(
                  useConfigStore.getState().bundle?.modelsConfig ?? bundle.modelsConfig
                );
                const cur = next.providers[p.id] || {
                  baseUrl: p.baseUrl,
                  api: p.api,
                  models: [],
                };
                next.providers[p.id] = { ...cur, ...patch };
                await saveModels(next, cwd || undefined);
              }}
              onSaveKey={async (key) => {
                await saveAuthKey(p.id, key, cwd || undefined);
              }}
              onDirtyChange={(isCardDirty) => {
                const prev = dirtyCardsRef.current;
                if (Boolean(prev[p.id]) === isCardDirty) return;
                const next = { ...prev, [p.id]: isCardDirty };
                dirtyCardsRef.current = next;
                setDirtyCards(next);
                // A successful save reports false from the click handler. Release the
                // close guard synchronously, but only when every surface is clean.
                if (!isCardDirty && !addFormDirtyRef.current && !Object.values(next).some(Boolean)) {
                  setSettingsDirty(false);
                }
              }}
            />
          );
        })}
      </div>

      {/* Add Custom Provider Form (Screenshot 3) or CTA Button */}
      {showAddForm ? (
        <form
          onSubmit={handleCreateProvider}
          className="rounded-2xl border-[0.5px] border-bd-strong bg-surface/50 p-5 space-y-4 text-[12px]"
        >
          <p className="text-[12px] leading-relaxed text-tx-secondary">
            {t("models.customProviderIntro")}
          </p>
          <label className="block space-y-1.5 font-medium text-tx-primary">
            <span>{t("models.providerTemplate")}</span>
            <select value={templateId} onChange={(event) => applyTemplate(event.target.value)}
              className="block w-full rounded-lg border border-bd-strong bg-canvas px-3 py-2 focus-visible:ring-2 focus-visible:ring-accent">
              <option value="">{t("models.providerTemplateCustom")}</option>
              {PROVIDER_TEMPLATES.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
            </select>
            <span className="block font-normal text-tx-muted">{t("models.providerTemplateHint")}</span>
          </label>

          {addError && (
            <div className="rounded-lg bg-danger-bg px-3 py-1.5 text-[11.5px] text-danger">
              {addError}
            </div>
          )}

          <div>
            <label className="block text-[12px] font-medium text-tx-primary mb-1.5">
              {t("models.providerId")}
            </label>
            <input
              type="text"
              aria-label={t("models.providerId")}
              required
              autoFocus
              value={newProvId}
              onChange={(e) => {
                setAddError(null);
                setNewProvId(e.target.value);
              }}
              placeholder={t("models.providerIdPlaceholder")}
              className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 font-mono text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
            />
            <p className="mt-1.5 text-[11px] text-tx-muted">
              {t("models.providerIdHint")}
            </p>
          </div>

          <div>
            <label className="block text-[12px] font-medium text-tx-primary mb-1.5">
              {t("models.displayName")}
            </label>
            <input
              type="text"
              aria-label={t("models.displayName")}
              value={newProvName}
              onChange={(e) => setNewProvName(e.target.value)}
              placeholder={t("models.displayNamePlaceholder")}
              className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
            />
          </div>

          <div>
            <label className="block text-[12px] font-medium text-tx-primary mb-1.5">
              {t("models.apiUrl")}
            </label>
            <input
              type="text"
              aria-label={t("models.apiUrl")}
              required
              value={newProvUrl}
              onChange={(e) => setNewProvUrl(e.target.value)}
              placeholder={t("models.baseUrlPlaceholder")}
              className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 font-mono text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
            />
          </div>

          <div>
            <label className="block text-[12px] font-medium text-tx-primary mb-1.5">
              {t("models.apiProtocol")}
            </label>
            <select
              aria-label={t("models.apiProtocol")}
              value={newProvProtocol}
              onChange={(e) => setNewProvProtocol(e.target.value as ApiProtocol)}
              className="w-full max-w-[260px] rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 text-[12.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
            >
              {PROTOCOL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-[12px] font-medium text-tx-primary mb-1.5">
              {t("models.apiKeyOptional")}
            </label>
            <input
              type="password"
              aria-label={t("models.apiKeyOptional")}
              value={newProvKey}
              onChange={(e) => updateNewKey(e.target.value)}
              placeholder={t("models.apiKeyPlaceholderNew")}
              className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-canvas px-3 py-2 font-mono text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
            />
          </div>

          <div className="border-t border-bd-subtle pt-3">
            <ProviderCatalogCheck providerId="" baseUrl={newProvUrl} protocol={newProvProtocol} apiKey={newProvKey} />
          </div>
          <div className="pt-1">
            <ModelCatalogEditor
              models={newProvModels}
              onChange={setNewProvModels}
              baseUrl={newProvUrl}
              protocol={newProvProtocol}
              apiKey={newProvKey}
            />
          </div>
          <div className="border-t border-bd-subtle pt-3">
            <ModelGenerationCheck key={JSON.stringify([draftRoute, draftModels.map(({ id, api }) => [id, api])])}
              enabled={validProviderBaseUrl(newProvUrl)} models={draftModels}
              probe={(id) => api.configProbeDraftModel(newProvUrl.trim(), draftModels.find((model) => model.id === id)?.api ?? newProvProtocol, id, newProvKey.trim() || undefined)} />
          </div>

          <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
            {draftCompactionInvalid && <p className="mr-auto text-[11.5px] text-danger">{t("models.compactionInvalidDraft")}</p>}
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="rounded-lg border-[0.5px] border-bd-strong bg-elevated px-4 py-1.5 text-[12px] text-tx-primary hover:bg-hover cursor-pointer"
            >
              {t("models.cancel")}
            </button>
            <button
              type="submit"
              disabled={creating || draftCompactionInvalid || !newProvId.trim() || !newProvUrl.trim()}
              className="rounded-lg bg-brand text-brand-fg px-4 py-1.5 text-[12px] font-medium hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              {t("models.createProvider")}
            </button>
          </div>
        </form>
      ) : (
        <div>
          <button
            type="button"
            onClick={openAddForm}
            className="inline-flex items-center gap-1.5 rounded-xl border-[0.5px] border-bd-strong bg-surface/60 px-3.5 py-2 text-[12.5px] font-medium text-tx-primary hover:bg-hover transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t("models.addCustomProvider")}</span>
          </button>
        </div>
      )}
    </div>
  );
};

interface ProviderAccordionCardProps {
  provider: ResolvedProvider;
  customCfg?: ProviderConfig;
  authConfigured: boolean;
  authType?: string;
  maskedPreview?: string;
  authSource?: string;
  expanded: boolean;
  onToggleExpand: () => void;
  onDelete: () => void;
  onSaveProvider: (patch: Partial<ProviderConfig>) => Promise<void>;
  onSaveKey: (apiKey: string | null) => Promise<void>;
  onRefreshConfig: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}

const ProviderAccordionCard: React.FC<ProviderAccordionCardProps> = ({
  provider,
  customCfg,
  authConfigured,
  authType,
  maskedPreview,
  authSource,
  expanded,
  onToggleExpand,
  onDelete,
  onSaveProvider,
  onSaveKey,
  onRefreshConfig,
  onDirtyChange,
}) => {
  const { t } = useI18n();
  const [customOpen, setCustomOpen] = useState(true);
  const [oauthOpen, setOauthOpen] = useState(false);
  const [oauthAuthUrl, setOauthAuthUrl] = useState("");
  const [oauthTokenUrl, setOauthTokenUrl] = useState("");
  const [oauthClientId, setOauthClientId] = useState("");
  const [oauthClientSecret, setOauthClientSecret] = useState("");
  const [oauthScopes, setOauthScopes] = useState("");
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthStatus, setOauthStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [nameDraft, setNameDraft] = useState(customCfg?.name || provider.name);
  const [urlDraft, setUrlDraft] = useState(customCfg?.baseUrl || provider.baseUrl);
  const [protocolDraft, setProtocolDraft] = useState<ApiProtocol>(
    customCfg?.api || provider.api
  );
  const [retryDraft, setRetryDraft] = useState(
    customCfg?.retryPolicy || provider.retryPolicy || "default"
  );
  const [catalogDraft, setCatalogDraft] = useState<ModelDefinition[]>(
    customCfg?.models || []
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [authRevision, setAuthRevision] = useState(0);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const flashSaved = () => {
    setSavedNotice(true);
    if (savedTimerRef.current !== null) {
      window.clearTimeout(savedTimerRef.current);
    }
    savedTimerRef.current = window.setTimeout(() => {
      setSavedNotice(false);
      savedTimerRef.current = null;
    }, 2500);
  };

  useEffect(() => {
    setNameDraft(customCfg?.name || provider.name);
    setUrlDraft(customCfg?.baseUrl || provider.baseUrl);
    setProtocolDraft(customCfg?.api || provider.api);
    setRetryDraft(customCfg?.retryPolicy || provider.retryPolicy || "default");
    setCatalogDraft(customCfg?.models || []);
    setDirty(false);
    setOauthStatus(null);
    setCardError(null);
  }, [provider.id]);

  // Depend on the scalar fields we actually copy, not on the `provider`/`customCfg` object
  // identities: every refreshConfig rebuilds those objects and would reset untouched drafts
  // (e.g. a URL being typed while the API key is saved, which does not mark the card dirty).
  const {
    name: providerName,
    baseUrl: providerBaseUrl,
    api: providerApi,
    retryPolicy: providerRetryPolicy,
  } = provider;
  const customName = customCfg?.name;
  const customBaseUrl = customCfg?.baseUrl;
  const customApi = customCfg?.api;
  const customRetryPolicy = customCfg?.retryPolicy;
  // `models` is an array and gets a fresh identity on every refreshConfig; read it through a ref
  // so only a *scalar* change (or the dirty flag flipping) re-runs the sync.
  const customModelsRef = useRef(customCfg?.models);
  customModelsRef.current = customCfg?.models;
  useEffect(() => {
    if (dirty) return;
    setNameDraft(customName || providerName);
    setUrlDraft(customBaseUrl || providerBaseUrl);
    setProtocolDraft(customApi || providerApi);
    setRetryDraft(customRetryPolicy || providerRetryPolicy || "default");
    setCatalogDraft(customModelsRef.current || []);
  }, [
    customName,
    customBaseUrl,
    customApi,
    customRetryPolicy,
    providerName,
    providerBaseUrl,
    providerApi,
    providerRetryPolicy,
    dirty,
  ]);

  const markDirty = () => {
    setDirty(true);
    setSavedNotice(false);
    setCardError(null);
  };

  const draftCompactionInvalid = catalogDraft.some((model) => !validModelCompactionBudget(model.compactionKeepRecentTokens));

  // Keep the latest callback in a ref so every parent render does not run the cleanup
  // (which would report a false dirty state for clean cards).
  const onDirtyChangeRef = useRef(onDirtyChange);
  onDirtyChangeRef.current = onDirtyChange;
  useEffect(() => {
    onDirtyChangeRef.current(dirty || Boolean(keyDraft.trim()));
  }, [dirty, keyDraft]);

  useEffect(() => {
    return () => onDirtyChangeRef.current(false);
  }, []);

  const handleSaveKeyOnly = async (nextKey: string | null) => {
    if (saving || oauthBusy) return;
    setSaving(true);
    setCardError(null);
    try {
      await onSaveKey(nextKey);
      if (nextKey !== null) setKeyDraft("");
      setAuthRevision((revision) => revision + 1);
      flashSaved();
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAll = async () => {
    if (saving || oauthBusy || draftCompactionInvalid) return;
    if (!validProviderBaseUrl(urlDraft.trim() || provider.baseUrl)) {
      setCardError(t("models.invalidBaseUrl"));
      return;
    }
    setSaving(true);
    setCardError(null);
    try {
      const cleanedModels = catalogDraft
        .map((m) => ({
          ...m,
          id: m.id.trim(),
          name: m.name?.trim() || m.id.trim(),
        }))
        .filter((m) => m.id.length > 0);

      await onSaveProvider({
        name: nameDraft.trim() || provider.id,
        baseUrl: urlDraft.trim() || provider.baseUrl,
        api: protocolDraft,
        retryPolicy: retryDraft,
        models: cleanedModels,
      });
      setCatalogDraft(cleanedModels);

      if (keyDraft.trim()) {
        await onSaveKey(keyDraft.trim());
        setKeyDraft("");
      }
      setAuthRevision((revision) => revision + 1);

      setDirty(false);
      onDirtyChange(false);
      flashSaved();
    } catch (err) {
      setCardError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-[14px] border-[0.5px] border-bd-strong bg-surface/50 overflow-hidden">
      {/* Top Row matching Screenshot 1 */}
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex items-center gap-2 min-w-0">
          <ProviderIcon
            model={{
              provider: provider.id,
              name: provider.name,
              baseUrl: provider.baseUrl,
              api: provider.api,
            }}
            size={16}
          />
          <span className="truncate text-[13.5px] font-medium text-tx-primary">
            {provider.name}
          </span>
          <span className="rounded-[5px] border-[0.5px] border-bd-divider bg-hover px-1.5 py-[1px] text-[10.5px] text-tx-secondary shrink-0">
            {t("models.customBadge")}
          </span>
          {authConfigured && (
            <span
              className="h-2 w-2 rounded-full bg-success shrink-0"
              title={authSource || t("models.authConfiguredFallback")}
            />
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpand}
            className="rounded-lg border-[0.5px] border-bd-strong bg-elevated px-3 py-1 text-[12px] text-tx-primary hover:bg-hover transition-colors cursor-pointer"
          >
            {expanded ? t("models.doneBtn") : t("models.editBtn")}
          </button>
          <button
            type="button"
            disabled={saving || oauthBusy}
            onClick={onDelete}
            className="px-1.5 py-1 text-[12px] text-danger hover:opacity-80 disabled:opacity-45 disabled:cursor-not-allowed transition-opacity cursor-pointer"
          >
            {t("models.deleteBtn")}
          </button>
        </div>
      </div>

      {/* Expanded Provider Card Body matching Screenshot 1 & 2 */}
      {expanded && (
        <div className="mx-3 mb-3 rounded-xl border-[0.5px] border-bd-divider bg-canvas p-4 space-y-4">
          {/* Inner Header */}
          <div className="flex items-baseline gap-2">
            <span className="text-[13.5px] font-semibold text-tx-primary">
              {nameDraft.trim() || provider.name}
            </span>
            <span className="font-mono text-[11.5px] text-tx-muted">
              {provider.id}
            </span>
          </div>

          {/* API Key Input */}
          <div className="space-y-1.5">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-tx-primary">
              <span>{t("models.apiKeyLabel")}</span>
              <span title={t("models.apiKey")}>
                <HelpCircle className="w-3.5 h-3.5 text-tx-muted" />
              </span>
            </div>
            <div className="flex items-center gap-2">
              <input
                type="password"
                aria-label={t("models.apiKey")}
                value={keyDraft}
                onChange={(e) => {
                  setKeyDraft(e.target.value);
                  setSavedNotice(false);
                  setCardError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && keyDraft.trim() && !saving && !oauthBusy) {
                    e.preventDefault();
                    void handleSaveKeyOnly(keyDraft.trim());
                  }
                }}
                placeholder={
                  authConfigured
                    ? maskedPreview || "••••••••••••••••"
                    : t("models.apiKeyPlaceholderNew")
                }
                className="flex-1 rounded-[10px] border-[0.5px] border-bd-strong bg-surface/60 px-3 py-2 font-mono text-[12.5px] text-tx-primary placeholder:text-tx-secondary focus:outline-none focus:border-bd-focus"
              />
              {keyDraft.trim() ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveKeyOnly(keyDraft.trim())}
                  className="rounded-lg bg-brand text-brand-fg px-3 py-2 text-[12px] font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  {t("models.saveKey")}
                </button>
              ) : authConfigured ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveKeyOnly(null)}
                  className="rounded-lg border-[0.5px] border-bd-strong bg-surface px-2.5 py-2 text-[11.5px] text-tx-secondary hover:text-danger hover:bg-danger-bg disabled:opacity-50 transition-colors cursor-pointer"
                >
                  {t("models.deleteBtn")}
                </button>
              ) : null}
            </div>
            {authConfigured && (
              <div className="flex items-center justify-between gap-2 text-[11px] text-success">
                <span>
                  {authType === "oauth" ? t("models.oauthConnected") : t("models.apiKeySavedHint")}
                </span>
                {authType === "oauth" && (
                  <button
                    type="button"
                    disabled={oauthBusy}
                    onClick={async () => {
                      setOauthBusy(true);
                      setOauthStatus(null);
                      try {
                        await api.authLogout(provider.id);
                        await onRefreshConfig();
                        setAuthRevision((revision) => revision + 1);
                      } catch (err) {
                        setCardError(err instanceof Error ? err.message : String(err));
                      } finally {
                        setOauthBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1 text-danger hover:opacity-80 cursor-pointer"
                  >
                    <LogOut className="w-3 h-3" />
                    <span>{t("models.oauthLogout")}</span>
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Collapsible OAuth 2.0 PKCE Login */}
          <div className="space-y-2.5">
            <button
              type="button"
              aria-expanded={oauthOpen}
              onClick={() => setOauthOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-tx-primary hover:opacity-80 cursor-pointer"
            >
              {oauthOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-tx-tertiary" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-tx-tertiary" />
              )}
              <span>{t("models.oauthSection")}</span>
            </button>

            {oauthOpen && (
              <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface/40 p-3 space-y-2.5 text-[12px]">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] text-tx-secondary mb-1">
                      {t("models.oauthAuthUrl")}
                    </label>
                    <input
                      type="text"
                      aria-label={t("models.oauthAuthUrl")}
                      value={oauthAuthUrl}
                      onChange={(e) => setOauthAuthUrl(e.target.value)}
                      placeholder="https://auth.example.com/oauth/authorize"
                      className="w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-tx-secondary mb-1">
                      {t("models.oauthTokenUrl")}
                    </label>
                    <input
                      type="text"
                      aria-label={t("models.oauthTokenUrl")}
                      value={oauthTokenUrl}
                      onChange={(e) => setOauthTokenUrl(e.target.value)}
                      placeholder="https://auth.example.com/oauth/token"
                      className="w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-tx-secondary mb-1">
                      {t("models.oauthClientId")}
                    </label>
                    <input
                      type="text"
                      aria-label={t("models.oauthClientId")}
                      value={oauthClientId}
                      onChange={(e) => setOauthClientId(e.target.value)}
                      className="w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-tx-secondary mb-1">
                      {t("models.oauthClientSecret")}
                    </label>
                    <input
                      type="password"
                      aria-label={t("models.oauthClientSecret")}
                      value={oauthClientSecret}
                      onChange={(e) => setOauthClientSecret(e.target.value)}
                      className="w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-[11px] text-tx-secondary mb-1">
                    {t("models.oauthScopes")}
                  </label>
                  <input
                    type="text"
                    aria-label={t("models.oauthScopes")}
                    value={oauthScopes}
                    onChange={(e) => setOauthScopes(e.target.value)}
                    placeholder="openid profile offline_access"
                    className="w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                  />
                </div>
                <div className="flex items-center justify-between gap-2 pt-1">
                  <div className="text-[11px] min-w-0 flex-1">
                    {oauthStatus && (
                      <span className={oauthStatus.ok ? "text-success" : "text-danger"}>
                        {oauthStatus.message}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    disabled={
                      oauthBusy ||
                      !oauthAuthUrl.trim() ||
                      !oauthTokenUrl.trim() ||
                      !oauthClientId.trim()
                    }
                    onClick={async () => {
                      setOauthBusy(true);
                      setOauthStatus(null);
                      try {
                        await api.authOauthLogin({
                          providerId: provider.id,
                          authUrl: oauthAuthUrl.trim(),
                          tokenUrl: oauthTokenUrl.trim(),
                          clientId: oauthClientId.trim(),
                          clientSecret: oauthClientSecret.trim() || undefined,
                          scopes: oauthScopes.trim() || undefined,
                        });
                        await onRefreshConfig();
                        setAuthRevision((revision) => revision + 1);
                        setOauthStatus({ ok: true, message: t("models.oauthSuccess") });
                      } catch (err) {
                        setOauthStatus({
                          ok: false,
                          message: err instanceof Error ? err.message : String(err),
                        });
                      } finally {
                        setOauthBusy(false);
                      }
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-brand text-brand-fg px-3 py-1.5 text-[11.5px] font-medium hover:opacity-90 disabled:opacity-40 cursor-pointer shrink-0"
                  >
                    <LogIn className="w-3.5 h-3.5" />
                    <span>
                      {oauthBusy ? t("models.oauthLoggingIn") : t("models.oauthSignIn")}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="border-t-[0.5px] border-bd-subtle" />

          {/* Collapsible Custom Settings */}
          <div className="space-y-3">
            <button
              type="button"
              aria-expanded={customOpen}
              onClick={() => setCustomOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-tx-primary hover:opacity-80 cursor-pointer"
            >
              {customOpen ? (
                <ChevronDown className="w-3.5 h-3.5 text-tx-tertiary" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-tx-tertiary" />
              )}
              <span>{t("models.customSettings")}</span>
            </button>

            {customOpen && (
              <div className="space-y-3">
                <div>
                  <label className="block text-[11.5px] text-tx-secondary mb-1">
                    {t("models.displayName")}
                  </label>
                  <input
                    type="text"
                    aria-label={t("models.displayName")}
                    value={nameDraft}
                    onChange={(e) => {
                      setNameDraft(e.target.value);
                      markDirty();
                    }}
                    className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-surface/60 px-3 py-2 text-[12.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                  />
                </div>

                <div>
                  <label className="block text-[11.5px] text-tx-secondary mb-1">
                    {t("models.apiUrl")}
                  </label>
                  <input
                    type="text"
                    aria-label={t("models.apiUrl")}
                    value={urlDraft}
                    onChange={(e) => {
                      setUrlDraft(e.target.value);
                      markDirty();
                    }}
                    className="w-full rounded-[10px] border-[0.5px] border-bd-strong bg-surface/60 px-3 py-2 font-mono text-[12.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                  />
                </div>

                <div>
                  <label className="block text-[11.5px] text-tx-secondary mb-1">
                    {t("models.apiProtocol")}
                  </label>
                  <select
                    aria-label={t("models.apiProtocol")}
                    value={protocolDraft}
                    onChange={(e) => {
                      setProtocolDraft(e.target.value as ApiProtocol);
                      markDirty();
                    }}
                    className="w-full max-w-[260px] rounded-[10px] border-[0.5px] border-bd-strong bg-surface/60 px-3 py-2 text-[12.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                  >
                    {PROTOCOL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-[11.5px] text-tx-secondary mb-1">
                    {t("models.retryPolicy")}
                  </label>
                  <select
                    aria-label={t("models.retryPolicy")}
                    value={retryDraft}
                    onChange={(e) => {
                      setRetryDraft(e.target.value);
                      markDirty();
                    }}
                    className="w-full max-w-[260px] rounded-[10px] border-[0.5px] border-bd-strong bg-surface/60 px-3 py-2 text-[12.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                  >
                    <option value="default">{t("models.retryDefault")}</option>
                    <option value="none">{t("models.retryNone")}</option>
                    <option value="aggressive">{t("models.retryAggressive")}</option>
                  </select>
                </div>
              </div>
            )}
          </div>

          <div className="border-t-[0.5px] border-bd-subtle" />

          <ProviderCatalogCheck key={`${provider.id}:${authRevision}`} providerId={provider.id} baseUrl={urlDraft} protocol={protocolDraft} apiKey={keyDraft} />
          {/* Model Catalog Matching Screenshot 2 */}
          <ModelCatalogEditor
            key={provider.id}
            models={catalogDraft}
            onChange={(nextModels) => {
              setCatalogDraft(nextModels);
              markDirty();
            }}
            baseUrl={urlDraft}
            protocol={protocolDraft}
            apiKey={keyDraft}
            providerId={provider.id}
            showCustomizedSubtitle
          />

          {provider.models.length > 0 && (
            <div className="border-t border-bd-subtle pt-3">
              {dirty || keyDraft.trim() ? <p className="text-[12px] text-tx-muted">{t("models.probeSaveFirst")}</p> : (
                <ModelGenerationCheck key={`${provider.id}:${authRevision}`} saved enabled={!saving && !oauthBusy} models={provider.models} probe={(id) => api.configProbeModel(provider.id, id)} />
              )}
            </div>
          )}

          {/* Explicit Save Bar at bottom of expanded card */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t-[0.5px] border-bd-subtle">
            <div className="text-[11.5px] min-w-0 flex-1">
              {cardError ? (
                <span className="text-danger">{cardError}</span>
              ) : draftCompactionInvalid ? (
                <span className="text-danger">{t("models.compactionInvalidDraft")}</span>
              ) : savedNotice ? (
                <span className="text-success font-medium">{t("models.savedChanges")}</span>
              ) : dirty ? (
                <span className="text-warning">{t("models.unsavedChanges")}</span>
              ) : null}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onToggleExpand}
                className="rounded-lg border-[0.5px] border-bd-strong bg-elevated px-3.5 py-1.5 text-[12px] text-tx-secondary hover:bg-hover cursor-pointer"
              >
                {t("models.doneBtn")}
              </button>
              <button
                type="button"
                disabled={saving || draftCompactionInvalid}
                onClick={handleSaveAll}
                className={`rounded-lg px-4 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-50 cursor-pointer ${
                  dirty
                    ? "bg-brand text-brand-fg hover:opacity-90"
                    : "border-[0.5px] border-bd-strong bg-elevated text-tx-primary hover:bg-hover"
                }`}
              >
                {t("models.saveChanges")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
