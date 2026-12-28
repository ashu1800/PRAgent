import React, { useId, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  GripVertical,
  HelpCircle,
  Plus,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { providerEndpoints, providerErrorKey } from "@/lib/providerEndpoints";
import { useI18n } from "@/lib/i18n";
import { Checkbox, ToggleSwitch } from "@/components/ui/FormControls";
import { Tooltip } from "@/components/ui/Tooltip";
import { Select } from "@/components/ui/Select";
import { isDesktopComputerUseSupported } from "@/lib/computerTool";
import { ReasoningLevelsEditor } from "./ReasoningLevelsEditor";
import { ModelImportDialog } from "./ModelImportDialog";
import { defaultGptContextWindow, modelKeyProfile, PROTOCOL_OPTIONS } from "./providerConfig";
import { defaultReasoningLevelsForModel, inferModelCapabilities } from "@/lib/modelCapabilities";
import { sameReasoningLevels } from "@/lib/modelPresets";
import type { ApiKeyConfig, ApiProtocol, ModelDefinition } from "@/types/ipc";

interface ModelCatalogEditorProps {
  models: ModelDefinition[];
  onChange: (nextModels: ModelDefinition[]) => void;
  baseUrl: string;
  protocol: ApiProtocol;
  keyDrafts: Record<string, string>;
  providerId?: string;
  keyProfiles: ApiKeyConfig[];
  showCustomizedSubtitle?: boolean;
}

/** Defaults for models created by hand or imported from a fetched catalog. */
export const DEFAULT_CONTEXT_WINDOW = 500_000;
export const DEFAULT_MAX_TOKENS = 128_000;

export function formatTokenCountK(n?: number): string {
  const val = n ?? DEFAULT_CONTEXT_WINDOW;
  if (val >= 1000 && val % 1000 === 0) {
    return `${val / 1000}K`;
  }
  return String(val);
}

export function parseTokenCountK(raw: string, fallback: number): number {
  const clean = raw.trim().toUpperCase().replace(/,/g, "");
  if (!clean) return fallback;
  if (clean.endsWith("M")) {
    const body = clean.slice(0, -1);
    if (!/^\d+(?:\.\d+)?$/.test(body)) return fallback;
    const num = Number.parseFloat(body);
    return Number.isFinite(num) && num > 0 ? Math.round(num * 1_000_000) : fallback;
  }
  if (clean.endsWith("K")) {
    const body = clean.slice(0, -1);
    if (!/^\d+(?:\.\d+)?$/.test(body)) return fallback;
    const num = Number.parseFloat(body);
    return Number.isFinite(num) && num > 0 ? Math.round(num * 1_000) : fallback;
  }
  if (!/^\d+$/.test(clean)) return fallback;
  const num = Number.parseInt(clean, 10);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export const ModelCatalogEditor: React.FC<ModelCatalogEditorProps> = ({
  models,
  onChange,
  baseUrl,
  protocol,
  keyDrafts,
  providerId,
  keyProfiles,
  showCustomizedSubtitle = false,
}) => {
  const { t } = useI18n();
  const fieldId = useId();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const defaultProfile = modelKeyProfile(keyProfiles);
  const previewProtocol = defaultProfile?.api ?? protocol;
  const endpoints = providerEndpoints(baseUrl, previewProtocol);
  const hasMultipleKeys = keyProfiles.length > 1;
  // 多密钥时行首比单密钥多一个密钥下拉框，表头与行网格必须同步使用对应的列数，
  // 否则第 6 个子元素（删除按钮）会被挤到第二行，下拉框也会落入 24px 的展开按钮列。
  const catalogGridCols = hasMultipleKeys
    ? "grid-cols-[14px_1fr_1fr_minmax(104px,0.6fr)_24px_24px]"
    : "grid-cols-[14px_1fr_1fr_24px_24px]";
  const [fetching, setFetching] = useState<"test" | "import" | null>(null);
  const [fetchInfo, setFetchInfo] = useState<{ text: string; isError?: boolean } | null>(
    null
  );
  const [choosingKey, setChoosingKey] = useState<"test" | "import" | null>(null);
  const [importCandidate, setImportCandidate] = useState<{
    models: ModelDefinition[]; keyId: string; api: ApiProtocol;
  } | null>(null);
  const importExistingIds = useMemo(() => new Set(models.map((m) => m.id)), [models]);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragArmedIdx, setDragArmedIdx] = useState<number | null>(null);
  // Keep raw text drafts while typing K-formatted numbers (e.g. "500K")
  const [tokenDrafts, setTokenDrafts] = useState<Record<string, string>>({});
  const [pricingVisible, setPricingVisible] = useState<Record<string, boolean>>({});

  // Prefer a stable model `id` over object identity: the parent
  // rebuilds the whole models array after every save, which would otherwise re-key every row,
  // collapse expanded rows and drop in-progress token drafts. Objects without such a field fall
  // back to a WeakMap so they keep their original behaviour.
  const uidMapRef = useRef<WeakMap<object, string>>(new WeakMap());
  const uidCounterRef = useRef(0);
  // 仅跟踪本次新增的行。手工调整后，对应字段不再随模型 ID 更新。
  const autoFieldsRef = useRef(new Map<string, { input: boolean; reasoning: boolean; contextWindow: boolean }>());
  const latestModelsRef = useRef(models);
  latestModelsRef.current = models;
  const requestVersion = useRef(0);
  React.useLayoutEffect(() => {
    setFetchInfo(null);
    setChoosingKey(null);
    setFetching(null);
    setImportCandidate(null);
    return () => { requestVersion.current++; };
  }, [providerId, baseUrl, protocol, keyProfiles, keyDrafts]);

  const getUid = (obj: object): string => {
    const pinned = uidMapRef.current.get(obj);
    if (pinned) return pinned;
    const withKey = obj as { id?: unknown };
    if (typeof withKey.id === "string" && withKey.id) return `id:${withKey.id}`;
    uidCounterRef.current += 1;
    const created = `uid-${uidCounterRef.current}`;
    uidMapRef.current.set(obj, created);
    return created;
  };

  const cloneWithUid = <T extends object>(obj: T, patch: Partial<T>): T => {
    const uid = getUid(obj);
    const next = { ...obj, ...patch };
    uidMapRef.current.set(next, uid);
    return next;
  };

  const toggleExpand = (uid: string) => {
    setExpandedIds((prev) => ({ ...prev, [uid]: !prev[uid] }));
  };

  const updateModelAt = (idx: number, patch: Partial<ModelDefinition>) => {
    const current = models[idx];
    if (!current) return;
    const auto = autoFieldsRef.current.get(getUid(current));
    const effectivePatch = { ...patch };
    if (auto) {
      if (patch.input !== undefined) auto.input = false;
      if (patch.contextWindow !== undefined) auto.contextWindow = false;
      if (patch.reasoning !== undefined || patch.reasoningLevels !== undefined) auto.reasoning = false;
      if (patch.id !== undefined) {
        const inferred = inferModelCapabilities(patch.id);
        if (auto.contextWindow) effectivePatch.contextWindow = defaultGptContextWindow(patch.id) ?? DEFAULT_CONTEXT_WINDOW;
        if (auto.input) effectivePatch.input = inferred.input;
        if (auto.reasoning) {
          effectivePatch.reasoning = inferred.reasoning;
          effectivePatch.reasoningLevels = inferred.reasoningLevels;
        }
      }
    }

    // 更换模型或关闭图片输入后，不能沿用上一个模型的动作协议。
    if ((patch.id !== undefined && patch.id.trim() !== current.id.trim()) ||
        (effectivePatch.input && !effectivePatch.input.includes("image"))) {
      effectivePatch.desktopProfile = undefined;
    }
    const next = models.map((m, i) => (i === idx ? cloneWithUid(m, effectivePatch) : m));
    onChange(next);
  };

  const removeModelAt = (idx: number, rowUid: string) => {
    const target = models[idx];
    if (target) {
      autoFieldsRef.current.delete(getUid(target));
      setExpandedIds((prev) => {
        if (!(rowUid in prev)) return prev;
        const copy = { ...prev };
        delete copy[rowUid];
        return copy;
      });
      setPricingVisible(({ [rowUid]: _removed, ...rest }) => rest);
      setTokenDrafts((prev) => {
        const ctxKey = `${rowUid}-ctx`;
        const maxKey = `${rowUid}-max`;
        if (!(ctxKey in prev) && !(maxKey in prev)) return prev;
        const copy = { ...prev };
        delete copy[ctxKey];
        delete copy[maxKey];
        return copy;
      });
    }
    onChange(models.filter((_, i) => i !== idx));
  };

  const handleAddModel = () => {
    const created: ModelDefinition = {
      id: "",
      apiKeyId: defaultProfile?.id,
      name: "",
      reasoning: false,
      input: ["text"],
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: DEFAULT_MAX_TOKENS,
      reasoningLevels: [],
    };
    const uid = getUid(created);
    autoFieldsRef.current.set(uid, { input: true, reasoning: true, contextWindow: true });
    onChange([...models, created]);
    setExpandedIds((prev) => ({ ...prev, [uid]: true }));
  };

  const handleFetchModels = async (mode: "test" | "import", profile?: ApiKeyConfig) => {
    if (!endpoints || fetching) return;
    if (hasMultipleKeys && !profile) {
      setChoosingKey(mode);
      setFetchInfo(null);
      return;
    }
    setChoosingKey(null);
    const selected = profile ?? defaultProfile;
    const selectedApi = selected.api ?? protocol;
    const version = ++requestVersion.current;
    const start = performance.now();
    setFetching(mode);
    setFetchInfo(null);
    try {
      const fetched = await api.configFetchModels(
        baseUrl.trim(),
        selectedApi,
        keyDrafts[selected.id]?.trim() || undefined,
        providerId,
        selected.id
      );
      if (version !== requestVersion.current) return;
      if (mode === "test") {
        setFetchInfo({ text: t("models.catalogReached", { count: fetched.length, ms: Math.round(performance.now() - start) }) });
        return;
      }
      if (fetched.length === 0) {
        setFetchInfo({ text: t("models.fetchCount", { count: 0 }) });
        return;
      }
      // Fetched models are staged for selection; nothing is written to the provider yet.
      setImportCandidate({ models: fetched, keyId: selected.id, api: selectedApi });
    } catch (err) {
      if (version !== requestVersion.current) return;
      setFetchInfo({ text: t(providerErrorKey(err)), isError: true });
    } finally {
      if (version === requestVersion.current) setFetching(null);
    }
  };

  const handleImportModels = (picked: ModelDefinition[]) => {
    if (!importCandidate) return;
    const latest = latestModelsRef.current;
    const byId = new Set(latest.map((m) => m.id));
    const merged: ModelDefinition[] = [...latest];
    let added = 0;
    for (const fm of picked) {
      if (byId.has(fm.id)) continue;
      // 目录已按服务商声明和模型 ID 补齐能力，不能再用预设覆盖显式的 false。
      merged.push({
        ...fm,
        apiKeyId: importCandidate.keyId,
        name: fm.name || fm.id,
        contextWindow: fm.contextWindow || (defaultGptContextWindow(fm.id) ?? DEFAULT_CONTEXT_WINDOW),
        maxTokens: fm.maxTokens || DEFAULT_MAX_TOKENS,
        input: fm.input ?? inferModelCapabilities(fm.id).input,
        reasoningLevels: fm.reasoning && !fm.reasoningLevels?.length
          ? defaultReasoningLevelsForModel(fm.id, importCandidate.api)
          : fm.reasoningLevels,
      });
      byId.add(fm.id);
      added++;
    }
    if (added > 0) onChange(merged);
    setImportCandidate(null);
    if (added > 0) {
      setFetchInfo({ text: t("models.importedCount", { count: added }) });
    }
  };

  const handleDrop = (targetIdx: number) => {
    setDragArmedIdx(null);
    if (dragIdx === null || dragIdx === targetIdx) {
      setDragIdx(null);
      return;
    }
    const copy = [...models];
    const [moved] = copy.splice(dragIdx, 1);
    copy.splice(targetIdx, 0, moved);
    setDragIdx(null);
    onChange(copy);
  };

  return (
    <div className="space-y-2.5">
      {endpoints ? (
        <div className="space-y-1 text-[12px] leading-5 text-tx-secondary [overflow-wrap:anywhere]">
          <div>{t("models.generationUrl")} <code dir="ltr">POST {endpoints.generation}</code></div>
          <div>{t("models.catalogUrl")} <code dir="ltr">GET {endpoints.catalog}</code></div>
          {endpoints.repeatedPath && <p role="alert" className="text-danger">{t("models.repeatedPath")}</p>}
          <p>{t("models.testScope")}</p>
        </div>
      ) : baseUrl.trim() && <p role="alert" className="text-[12px] text-danger">{t("models.checkUrl")}</p>}
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="text-[12.5px] font-medium text-tx-primary">
            {t("models.catalogTitle")}
          </div>
          {showCustomizedSubtitle && models.length > 0 && (
            <div className="text-[11px] text-tx-muted mt-0.5">
              {t("models.catalogCustomized")}
            </div>
          )}
        </div>

        <div className="flex flex-wrap justify-end gap-x-3 gap-y-1 text-[12px] text-tx-secondary">
          <button type="button" className="hover:text-tx-primary disabled:opacity-40 cursor-pointer"
            disabled={!endpoints || !!fetching} onClick={() => handleFetchModels("test")}>
            {t(fetching === "test" ? "models.testing" : "models.testConnection")}
          </button>
          <button type="button" className="hover:text-tx-primary disabled:opacity-40 cursor-pointer"
            disabled={!endpoints || !!fetching} onClick={() => handleFetchModels("import")}>
            {t(fetching === "import" ? "models.fetching" : "models.fetchAvailable")}
          </button>
        </div>
      </div>

      {choosingKey && (
        <div role="group" aria-label={t("models.chooseCatalogKey")} className="space-y-1 rounded-lg border border-bd-subtle bg-surface p-2 text-[12px]">
          <div className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="font-medium text-tx-primary">{t("models.chooseCatalogKey")}</span>
            <button type="button" className="cursor-pointer text-tx-secondary hover:text-tx-primary" onClick={() => setChoosingKey(null)}>{t("common.cancel")}</button>
          </div>
          {keyProfiles.map((profile, i) => (
            <button type="button" key={profile.id} onClick={() => void handleFetchModels(choosingKey, profile)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-2 text-left text-tx-primary hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent">
              <span className="min-w-0 truncate">{profile.name?.trim() || t("models.numberedKey", { index: i + 1 })}</span>
              <span className="shrink-0 text-tx-secondary">{PROTOCOL_OPTIONS.find((option) => option.value === (profile.api ?? protocol))?.label}</span>
            </button>
          ))}
        </div>
      )}

      {fetchInfo && (
        <div
          role={fetchInfo.isError ? "alert" : "status"}
          className={`text-[12px] rounded-lg px-2.5 py-1.5 ${
            fetchInfo.isError
              ? "bg-danger-bg text-danger"
              : "bg-success-bg text-success"
          }`}
        >
          {fetchInfo.text}
        </div>
      )}

      {/* Empty State Dashed Box */}
      {models.length === 0 ? (
        <div className="rounded-xl border border-dashed border-bd-strong px-4 py-4 text-center text-[12px] text-tx-muted">
          {t("models.catalogEmpty")}
        </div>
      ) : (
        <div className="space-y-2">
          {/* Column Header Labels so left=Model ID vs right=Display Name is unmistakable */}
          <div className={`grid ${catalogGridCols} items-center gap-2 px-3 text-[11px] font-medium text-tx-muted`}>
            <span />
            <span>{t("models.colModelId")}</span>
            <span>{t("models.colDisplayName")}</span>
            {hasMultipleKeys && <span />}
            <span />
            <span />
          </div>

          {(() => {
            const seenUids = new Set<string>();
            return models.map((m, idx) => {
              const baseUid = getUid(m);
              const uid = seenUids.has(baseUid) ? `${baseUid}::dup-${idx}` : baseUid;
              seenUids.add(uid);
              const isExpanded = Boolean(expandedIds[uid]);
              const modelKey = modelKeyProfile(keyProfiles, m.apiKeyId);
              const modelApi = m.api ?? modelKey?.api ?? protocol;
              const modelEndpoints = isExpanded && endpoints && (modelApi !== previewProtocol || modelApi === "google-generative-ai")
                ? providerEndpoints(baseUrl, modelApi, m.id) : null;
              const inputTypes = m.input || ["text"];
              const hasText = inputTypes.includes("text");
              const hasImage = inputTypes.includes("image");
              const levels = m.reasoningLevels || [];

              const ctxKey = `${uid}-ctx`;
              const maxKey = `${uid}-max`;

              return (
                <div
                  key={uid}
                  draggable={dragArmedIdx === idx}
                  onDragStart={(e) => {
                    if (dragArmedIdx !== idx) {
                      e.preventDefault();
                      return;
                    }
                    setDragIdx(idx);
                  }}
                  onDragEnd={() => {
                    setDragIdx(null);
                    setDragArmedIdx(null);
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => handleDrop(idx)}
                  className={`rounded-xl border border-bd-subtle bg-surface/50 px-3 py-2.5 transition-colors ${
                    dragIdx === idx ? "opacity-60" : ""
                  }`}
                >
                  {/* Row Header: ≡ | Model ID input | Display Name input | [API Key] | > | Trash */}
                  <div className={`grid ${catalogGridCols} items-center gap-2`}>
                    <span
                      onMouseDown={() => setDragArmedIdx(idx)}
                      onMouseUp={() => setDragArmedIdx(null)}
                      className="text-tx-muted hover:text-tx-secondary cursor-grab flex justify-center"
                      title={t("models.dragReorder")}
                      aria-label={t("models.dragReorder")}
                    >
                      <GripVertical className="w-3.5 h-3.5" />
                    </span>

                    <input
                      type="text"
                      aria-label={t("models.colModelId")}
                      value={m.id}
                      onChange={(e) => updateModelAt(idx, { id: e.target.value })}
                      placeholder={t("models.modelIdInputPlaceholder")}
                      title={t("models.colModelId")}
                      className="w-full min-w-0 rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
                    />

                    <input
                      type="text"
                      aria-label={t("models.colDisplayName")}
                      value={m.name ?? ""}
                      onChange={(e) => updateModelAt(idx, { name: e.target.value })}
                      placeholder={t("models.displayNameInputPlaceholder")}
                      title={t("models.colDisplayName")}
                      className="w-full min-w-0 rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[12px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
                    />

                    {hasMultipleKeys && (
                      <Select
                        ariaLabel={t("models.apiKeyLabel")}
                        value={modelKey?.id ?? ""}
                        onChange={(value) => onChange(models.map((item, itemIdx) => itemIdx === idx ? { ...item, apiKeyId: value || undefined } : item))}
                        className="w-full min-w-0 rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[12px] text-tx-primary"
                      >
                        {keyProfiles.map((profile, profileIdx) => <option key={profile.id} value={profile.id}>{profile.name?.trim() || t("models.numberedKey", { index: profileIdx + 1 })}</option>)}
                      </Select>
                    )}
                    <button
                      type="button"
                      onClick={() => toggleExpand(uid)}
                      aria-label={m.name || m.id || t("models.catalogTitle")}
                      aria-expanded={isExpanded}
                      className="flex h-6 w-6 items-center justify-center rounded-md text-tx-tertiary hover:bg-hover hover:text-tx-primary cursor-pointer"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" />
                      )}
                    </button>

                    <Tooltip content={t("models.removeModel")}>
                      <button
                        type="button"
                        onClick={() => removeModelAt(idx, uid)}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-tx-tertiary hover:bg-danger-bg hover:text-danger cursor-pointer"
                        aria-label={t("models.removeModel")}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </Tooltip>
                  </div>

                  {/* Expanded Model Config Body */}
                  {isExpanded && (
                    <div className="mt-3 pl-5 pr-1 space-y-3">
                      {modelEndpoints && (
                        <div className="text-[12px] text-tx-secondary [overflow-wrap:anywhere]">
                          {t("models.generationUrl")} <code dir="ltr">POST {modelEndpoints.generation}</code>
                          {modelEndpoints.repeatedPath && <p role="alert" className="text-danger">{t("models.repeatedPath")}</p>}
                        </div>
                      )}
                      {/* Context Window & Max Output Tokens */}
                      <div className="grid grid-cols-2 gap-3">
                        <div>
                          <label htmlFor={`${fieldId}-${ctxKey}`} className="block text-[11px] text-tx-secondary mb-1">
                            {t("models.contextWindowLabel")}
                          </label>
                          <input
                            id={`${fieldId}-${ctxKey}`}
                            type="text"
                            value={
                              tokenDrafts[ctxKey] ?? formatTokenCountK(m.contextWindow ?? defaultGptContextWindow(m.id))
                            }
                            onChange={(e) => {
                              const raw = e.target.value;
                              setTokenDrafts((prev) => ({ ...prev, [ctxKey]: raw }));
                              const parsed = parseTokenCountK(raw, -1);
                              if (parsed > 0) {
                                updateModelAt(idx, { contextWindow: parsed });
                              }
                            }}
                            onBlur={() => {
                              setTokenDrafts(({ [ctxKey]: _draft, ...rest }) => rest);
                            }}
                            className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-tx-primary focus:outline-none focus:border-bd-focus"
                          />
                        </div>

                        <div>
                          <label htmlFor={`${fieldId}-${maxKey}`} className="block text-[11px] text-tx-secondary mb-1">
                            {t("models.maxOutputLabel")}
                          </label>
                          <input
                            id={`${fieldId}-${maxKey}`}
                            type="text"
                          value={
                            tokenDrafts[maxKey] ?? formatTokenCountK(m.maxTokens ?? DEFAULT_MAX_TOKENS)
                          }
                          onChange={(e) => {
                            const raw = e.target.value;
                            setTokenDrafts((prev) => ({ ...prev, [maxKey]: raw }));
                            const parsed = parseTokenCountK(raw, -1);
                            if (parsed > 0) {
                              updateModelAt(idx, { maxTokens: parsed });
                            }
                          }}
                          onBlur={(e) => {
                            const parsed = parseTokenCountK(
                              e.target.value,
                              m.maxTokens ?? DEFAULT_MAX_TOKENS
                            );
                            setTokenDrafts((prev) => {
                              const next = { ...prev };
                              delete next[maxKey];
                              return next;
                            });
                            updateModelAt(idx, { maxTokens: parsed });
                          }}
                          className="w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 font-mono text-[12px] text-tx-primary focus:outline-none focus:border-bd-focus"
                        />
                      </div>
                    </div>

                    {/* Input Types and Pricing Visibility */}
                    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                      <div className="min-w-0">
                        <div className="text-[11px] text-tx-secondary mb-1.5">
                          {t("models.inputTypesLabel")}
                        </div>
                        <div className="flex items-center gap-4 text-[12px] text-tx-primary">
                          <label className="group inline-flex items-center gap-2 cursor-pointer select-none">
                            <Checkbox
                              checked={hasText}
                              onChange={(isChecked) => {
                                const next = isChecked
                                  ? Array.from(new Set(["text", ...inputTypes]))
                                  : inputTypes.filter((x) => x !== "text");
                                updateModelAt(idx, {
                                  input: next.length > 0 ? next : ["text"],
                                });
                              }}
                            />
                            <span>{t("models.inputText")}</span>
                          </label>

                          <label className="group inline-flex items-center gap-2 cursor-pointer select-none">
                            <Checkbox
                              checked={hasImage}
                              onChange={(isChecked) => {
                                const next = isChecked
                                  ? Array.from(new Set([...inputTypes, "image"]))
                                  : inputTypes.filter((x) => x !== "image");
                                updateModelAt(idx, {
                                  input: next.length > 0 ? next : ["text"],
                                });
                              }}
                            />
                            <span>{t("models.inputImage")}</span>
                          </label>
                        </div>
                      </div>
                      <label className="group ml-auto inline-flex shrink-0 items-center gap-2 text-[12px] text-tx-primary cursor-pointer select-none">
                        <span>{t("models.showPricing")}</span>
                        <ToggleSwitch
                          checked={Boolean(pricingVisible[uid])}
                          onChange={(checked) => setPricingVisible((previous) => ({ ...previous, [uid]: checked }))}
                        />
                      </label>
                    </div>

                    {isDesktopComputerUseSupported() && hasImage && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1 basis-48 text-xs text-tx-secondary">
                          <div className="mb-1 text-tx-primary">{t("models.desktopProfile")}</div>
                          {t("models.desktopProfileHint")}
                        </div>
                        <Select
                          ariaLabel={t("models.desktopProfile")}
                          value={m.desktopProfile === "pixels" || m.desktopProfile === "relative1000" ? m.desktopProfile : "readOnly"}
                          onChange={(value) => updateModelAt(idx, {
                            desktopProfile: value === "pixels" || value === "relative1000" ? value : "readOnly",
                          })}
                          className="pragent-input w-48 max-w-full px-3 text-xs text-tx-primary"
                          optionClassName="pragent-settings-option"
                        >
                          <option value="readOnly">{t("models.desktopReadOnly")}</option>
                          <option value="pixels">{t("models.desktopPixels")}</option>
                          <option value="relative1000">{t("models.desktopRelative")}</option>
                        </Select>
                      </div>
                    )}

                    {/* Optional Per-Million Cost Rates */}
                    {pricingVisible[uid] && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] text-tx-secondary">{t("models.costTitle")}</div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {(
                            [
                              ["input", t("models.costInput")],
                              ["output", t("models.costOutput")],
                              ["cacheRead", t("models.costCacheRead")],
                              ["cacheWrite", t("models.costCacheWrite")],
                            ] as const
                          ).map(([field, label]) => (
                            <label key={field} className="space-y-0.5">
                              <span className="block text-[11px] text-tx-muted">{label}</span>
                              <input
                                type="number"
                                step="any"
                                min="0"
                                value={m.cost ? m.cost[field] : ""}
                                placeholder="0"
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const parsed = raw === "" ? 0 : Number(raw);
                                  if (raw !== "" && (!Number.isFinite(parsed) || parsed < 0)) return;
                                  const nextCost = {
                                    input: m.cost?.input ?? 0,
                                    output: m.cost?.output ?? 0,
                                    cacheRead: m.cost?.cacheRead ?? 0,
                                    cacheWrite: m.cost?.cacheWrite ?? 0,
                                    [field]: parsed,
                                  };
                                  const allZero =
                                    raw === "" &&
                                    nextCost.input === 0 &&
                                    nextCost.output === 0 &&
                                    nextCost.cacheRead === 0 &&
                                    nextCost.cacheWrite === 0;
                                  updateModelAt(idx, { cost: allZero ? undefined : nextCost });
                                }}
                                className="w-full rounded-lg border border-bd-subtle bg-canvas px-2 py-1 font-mono text-[11.5px] text-tx-primary focus:outline-none focus:border-bd-focus"
                              />
                            </label>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Reasoning Toggle & Level Mappings */}
                    {(() => {
                      const inferredProfile = inferModelCapabilities(m.id);
                      const canAutoFillLevels =
                        inferredProfile.matched &&
                        (m.reasoning !== inferredProfile.reasoning ||
                          (inferredProfile.reasoning &&
                            !sameReasoningLevels(levels, inferredProfile.reasoningLevels)));
                      return (
                        <div className="space-y-2 pt-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="inline-flex items-center gap-1.5 text-[11px] text-tx-secondary">
                                <span>{t("models.reasoningLevels")}</span>
                                <Tooltip content={t("models.reasoningLevelsTooltip")}>
                                  <span className="inline-flex items-center text-tx-muted">
                                    <HelpCircle className="w-3.5 h-3.5" />
                                  </span>
                                </Tooltip>
                              </span>
                              {canAutoFillLevels && (
                                <button
                                  type="button"
                                  data-testid="auto-fill-reasoning-levels"
                                  onClick={() =>
                                    updateModelAt(idx, {
                                      reasoning: inferredProfile.reasoning,
                                      reasoningLevels: inferredProfile.reasoningLevels,
                                    })
                                  }
                                  className="rounded-md px-1.5 py-0.5 text-[11px] text-accent-ink hover:bg-hover transition-colors cursor-pointer"
                                >
                                  {t("models.autoDetectLevels")}
                                </button>
                              )}
                            </div>

                            <ToggleSwitch
                              checked={m.reasoning}
                              ariaLabel={t("models.reasoningLevels")}
                              onChange={(nextVal) => {
                                updateModelAt(idx, {
                                  reasoning: nextVal,
                                  reasoningLevels:
                                    nextVal && levels.length === 0
                                      ? defaultReasoningLevelsForModel(m.id, modelApi)
                                      : levels,
                                });
                              }}
                            />
                          </div>

                          {m.reasoning && (
                            <ReasoningLevelsEditor
                              levels={levels}
                              onChange={(reasoningLevels) => updateModelAt(idx, { reasoningLevels })}
                            />
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}
              </div>
              );
            });
          })()}
        </div>
      )}

      <ModelImportDialog
        open={importCandidate !== null}
        models={importCandidate?.models ?? []}
        existingIds={importExistingIds}
        onCancel={() => setImportCandidate(null)}
        onImport={handleImportModels}
      />

      {/* + 添加模型 button */}
      <div>
        <button
          type="button"
          onClick={handleAddModel}
          className="inline-flex items-center gap-1.5 rounded-lg border border-bd-subtle bg-surface/60 px-3 py-1.5 text-[12px] text-tx-primary hover:bg-hover transition-colors cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          <span>{t("models.addModelBtn")}</span>
        </button>
      </div>
    </div>
  );
};
