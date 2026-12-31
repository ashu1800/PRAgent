import React, { useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, ChevronDown, Globe, Loader2, Trash2, XCircle } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { webSearchSources } from "@/lib/webSearch";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { appConfirm } from "@/components/ui/AppDialog";
import type {
  AuthStatusEntry,
  PiSettings,
  SearchEngineHealth,
  WebSearchEngine,
  WebSearchTestReport,
} from "@/types/ipc";

interface WebSearchSettingsProps {
  forceOpen: boolean;
  saving: boolean;
  updateGlobal: (patch: Partial<PiSettings>) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

const API_KEY_ENGINES: ReadonlyArray<{
  id: "tavily" | "bocha" | "brave" | "serper" | "exa" | "keenable";
  label: string;
}> = [
  { id: "tavily", label: "Tavily AI" },
  { id: "bocha", label: "博查 Bocha" },
  { id: "brave", label: "Brave Search" },
  { id: "serper", label: "Serper (Google)" },
  { id: "exa", label: "Exa Search" },
  { id: "keenable", label: "Keenable" },
];

const ALL_WEB_SEARCH_ENGINES: WebSearchEngine[] = [
  "mwmbl",
  "juejin",
  "csdn",
  "github",
  "github_issues",
  "stackoverflow",
  "crates",
  "npm",
  "pypi",
  "tavily",
  "bocha",
  "brave",
  "serper",
  "exa",
  "searxng",
  "keenable",
];

function searchTimeout(raw: string): number {
  const seconds = raw.trim() ? Number(raw) : 15;
  return Number.isFinite(seconds) ? Math.max(3, Math.min(60, Math.round(seconds))) : 15;
}

function useAddressInput(
  field: "proxyUrl" | "searxngUrl",
  saved: string | undefined,
  updateGlobal: WebSearchSettingsProps["updateGlobal"],
) {
  const [draft, setDraft] = useState<{ value: string } | null>(null);
  const pending = useRef<typeof draft>(null);

  const onBlur = async () => {
    if (!draft || draft === pending.current) return;
    const next = draft.value.trim();
    // 前一次写入还在排队时，恢复原值（包括清空）也必须排在它后面。
    if (!pending.current && next === (saved ?? "")) {
      setDraft(null);
      return;
    }
    pending.current = draft;
    await updateGlobal({ webSearch: { [field]: next || undefined } });
    if (pending.current !== draft) return;
    pending.current = null;
    // 设置页在写入失败时也会完成 Promise，只有回读匹配才可释放本次草稿。
    const confirmed = useConfigStore.getState().bundle?.globalSettings?.webSearch?.[field] ?? "";
    if (confirmed === next) setDraft((current) => current === draft ? null : current);
  };

  return {
    value: draft?.value ?? saved ?? "",
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => setDraft({ value: event.target.value }),
    onBlur,
  };
}

export const WebSearchSettings: React.FC<WebSearchSettingsProps> = ({
  forceOpen,
  saving,
  updateGlobal,
  onDirtyChange,
}) => {
  const bundle = useConfigStore((s) => s.bundle);
  const saveAuthKey = useConfigStore((s) => s.saveAuthKey);
  const { t } = useI18n();

  const ws = bundle?.globalSettings?.webSearch ?? {};
  const enabled = ws.enabled ?? true;
  const engine: WebSearchEngine = ws.engine ?? "auto";
  const fallbackEnabled = ws.fallbackEnabled ?? true;
  const statuses: AuthStatusEntry[] = bundle?.webSearchStatuses ?? [];

  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const detailsId = useId();
  const showDetails = detailsExpanded || forceOpen;
  const detailsLabel = t("settings.webSearchConnection");

  const searxngInput = useAddressInput("searxngUrl", ws.searxngUrl, updateGlobal);
  const proxyInput = useAddressInput("proxyUrl", ws.proxyUrl, updateGlobal);
  const searxngUrl = searxngInput.value.trim();
  const proxyUrl = proxyInput.value.trim();

  const [selectedKeyEngine, setSelectedKeyEngine] = useState<WebSearchEngine>("tavily");
  const [keyDrafts, setKeyDrafts] = useState<Partial<Record<WebSearchEngine, { value: string }>>>({});
  const selectedDraft = keyDrafts[selectedKeyEngine];
  const apiKeyDraft = selectedDraft?.value ?? "";
  const testKey = keyDrafts[engine]?.value.trim() || undefined;
  const [savingKey, setSavingKey] = useState(false);
  const [keyError, setKeyError] = useState<{ engine: WebSearchEngine; message: string } | null>(null);
  const [timeoutDraft, setTimeoutDraft] = useState<string | null>(null);
  const timeoutText = timeoutDraft ?? String(ws.timeoutSecs ?? 15);
  const timeoutSecs = searchTimeout(timeoutText);
  const disabledEngines = ws.disabledEngines ?? [];
  const priorityEngines = ws.priorityEngines ?? [];

  const testSeq = useRef(0);
  const [testing, setTesting] = useState(false);
  const [testReport, setTestReport] = useState<WebSearchTestReport | null>(null);
  const [health, setHealth] = useState<SearchEngineHealth[]>([]);
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);

  const disabledIds = disabledEngines.join(",");
  const priorityIds = priorityEngines.join(",");
  useEffect(() => {
    setTestReport(null);
    setTesting(false);
    return () => { testSeq.current++; };
  }, [enabled, engine, fallbackEnabled, testKey, timeoutSecs, proxyUrl, searxngUrl, disabledIds, priorityIds, savingKey]);

  const dirty =
    searxngUrl !== (ws.searxngUrl ?? "").trim() ||
    proxyUrl !== (ws.proxyUrl ?? "").trim() ||
    Object.values(keyDrafts).some((draft) => draft.value.trim());
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    if (engine === "searxng" || API_KEY_ENGINES.some(({ id }) => id === engine)) {
      setSelectedKeyEngine(engine);
    }
  }, [engine]);

  const statusFor = (eng: string): AuthStatusEntry | undefined =>
    statuses.find((s) => s.provider === `websearch:${eng}`);

  const activeKeyStatus = statusFor(selectedKeyEngine);
  const testSources = webSearchSources(testReport?.usedEngine, testReport?.engines);

  const patchWebSearch = (
    patch: Partial<NonNullable<PiSettings["webSearch"]>>
  ) =>
    updateGlobal({ webSearch: patch });

  const loadHealth = async () => {
    try {
      setHealth(await api.webSearchHealth());
      setHealthError(null);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (showDetails) void loadHealth();
  }, [showDetails]);

  const saveTimeout = async () => {
    if (timeoutDraft === null) return;
    const normalized = String(timeoutSecs);
    setTimeoutDraft(normalized);
    if (timeoutSecs !== (ws.timeoutSecs ?? 15)) {
      await patchWebSearch({ timeoutSecs });
    }
    // 保存队列在刷新配置或显示错误后完成，输入框回到确认值。
    setTimeoutDraft((current) => current === normalized ? null : current);
  };

  const healthByEngine = new Map(health.map((entry) => [entry.engine, entry]));
  const toggleEngineDisabled = (id: WebSearchEngine) => {
    const next = disabledEngines.includes(id)
      ? disabledEngines.filter((item) => item !== id)
      : [...disabledEngines, id];
    void patchWebSearch({ disabledEngines: next.length ? next : undefined });
  };
  const toggleEnginePriority = (id: WebSearchEngine) => {
    const next = priorityEngines.includes(id)
      ? priorityEngines.filter((item) => item !== id)
      : [id, ...priorityEngines.filter((item) => item !== id)];
    void patchWebSearch({ priorityEngines: next.length ? next : undefined });
  };
  const handleResetHealth = async () => {
    if (healthBusy) return;
    setHealthBusy(true);
    setHealthError(null);
    try {
      const confirmed = await appConfirm({
        title: t("settings.webSearchHealthReset"),
        message: t("settings.webSearchHealthResetConfirm"),
        confirmLabel: t("settings.webSearchHealthResetAction"),
        destructive: true,
      });
      if (!confirmed) return;
      await api.resetWebSearchHealth();
      await loadHealth();
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : String(err));
    } finally {
      setHealthBusy(false);
    }
  };

  const saveKey = async (value: string | null) => {
    if (savingKey || value === "") return;
    setSavingKey(true);
    setKeyError(null);
    try {
      await saveAuthKey(`websearch:${selectedKeyEngine}`, value);
      if (value !== null) {
        setKeyDrafts((current) => {
          if (current[selectedKeyEngine] !== selectedDraft) return current;
          const next = { ...current };
          delete next[selectedKeyEngine];
          return next;
        });
      }
    } catch (err) {
      setKeyError({ engine: selectedKeyEngine, message: String(err) });
    } finally {
      setSavingKey(false);
    }
  };

  const handleTest = async () => {
    if (testing || savingKey) return;
    const seq = ++testSeq.current;
    setTesting(true);
    setTestReport(null);
    try {
      const report = await api.configTestWebSearch({
        engine,
        // 省略地址会让后端沿用磁盘配置；空字符串才表示本次测试不使用该地址。
        searxngUrl,
        apiKey: testKey,
        fallbackEnabled,
        timeoutSecs,
        proxyUrl,
      });
      if (seq === testSeq.current) setTestReport(report);
    } catch (err) {
      if (seq !== testSeq.current) return;
      setTestReport({
        ok: false,
        latencyMs: 0,
        resultCount: 0,
        error: String(err),
      });
    } finally {
      if (seq === testSeq.current) {
        setTesting(false);
        void loadHealth();
      }
    }
  };

  return (
    <section className="border-t border-bd-subtle">
      <div data-setting="settings.webSearch" className="flex min-h-[56px] items-center justify-between gap-4 py-2">
        <div className="flex min-w-0 items-center gap-2.5 text-[14px] font-medium leading-5 text-tx-primary">
          <Globe className="size-4 shrink-0 text-accent" aria-hidden="true" />
          <span>{t("settings.webSearch")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            checked={enabled}
            disabled={saving}
            ariaLabel={t("settings.webSearch")}
            onChange={(checked) => void patchWebSearch({ enabled: checked })}
          />
        </div>
      </div>

      <div>
        <div className="space-y-2 border-t border-bd-subtle pb-4 pt-3">
          <p className="text-[12px] leading-[18px] text-tx-secondary">
            {t("settings.webSearchDesc")}
          </p>
          {/* Primary Engine */}
          <div data-setting="settings.webSearchEngine" className="pragent-setting-row">
            <div className="min-w-0">
              <div className="text-[13.5px] leading-[20px] text-tx-primary">
                {t("settings.webSearchEngine")}
              </div>
              <p className="mt-0.5 text-[12px] leading-[18px] text-tx-secondary">
                {t("settings.webSearchEngineDesc")}
              </p>
            </div>
            <Select
              ariaLabel={t("settings.webSearchEngine")}
              disabled={saving || !enabled}
              value={engine}
              onChange={(value) => void patchWebSearch({ engine: value as WebSearchEngine })}
              className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
            >
              <option value="auto">{t("settings.webSearchEngine.auto")}</option>
              <optgroup label={t("settings.webSearchGroup.web")}>
                <option value="mwmbl">{t("settings.webSearchEngine.mwmbl")}</option>
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.chinese")}>
                <option value="juejin">{t("settings.webSearchEngine.juejin")}</option>
                <option value="csdn">{t("settings.webSearchEngine.csdn")}</option>
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.developer")}>
                <option value="github">{t("settings.webSearchEngine.github")}</option>
                <option value="github_issues">{t("settings.webSearchEngine.github_issues")}</option>
                <option value="stackoverflow">{t("settings.webSearchEngine.stackoverflow")}</option>
                <option value="crates">{t("settings.webSearchEngine.crates")}</option>
                <option value="npm">{t("settings.webSearchEngine.npm")}</option>
                <option value="pypi">{t("settings.webSearchEngine.pypi")}</option>
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.api")}>
                <option value="tavily">{t("settings.webSearchEngine.tavily")}</option>
                <option value="bocha">{t("settings.webSearchEngine.bocha")}</option>
                <option value="brave">{t("settings.webSearchEngine.brave")}</option>
                <option value="serper">{t("settings.webSearchEngine.serper")}</option>
                <option value="exa">{t("settings.webSearchEngine.exa")}</option>
                <option value="keenable">{t("settings.webSearchEngine.keenable")}</option>
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.selfHosted")}>
                <option value="searxng">{t("settings.webSearchEngine.searxng")}</option>
              </optgroup>
            </Select>
          </div>

          <button
            type="button"
            data-setting="settings.webSearchConnection"
            aria-label={detailsLabel}
            title={detailsLabel}
            aria-expanded={showDetails}
            aria-controls={detailsId}
            aria-disabled={forceOpen || undefined}
            onClick={() => !forceOpen && setDetailsExpanded((expanded) => !expanded)}
            className="flex w-full items-center justify-between border-t border-bd-subtle py-3 text-[13px] font-medium text-tx-primary cursor-pointer focus-visible:outline-2 focus-visible:outline-accent"
          >
            {detailsLabel}
            <ChevronDown
              aria-hidden="true"
              className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${showDetails ? "rotate-180" : ""}`}
            />
          </button>
          <div id={detailsId} hidden={!showDetails} className="space-y-2">
            <div data-setting="settings.webSearchKeys" className="space-y-2.5 border-t border-bd-subtle py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13.5px] leading-[20px] text-tx-primary">
                    {t("settings.webSearchKeys")}
                  </div>
                  <p className="mt-0.5 text-[12px] leading-[18px] text-tx-secondary">
                    {t("settings.webSearchKeysDesc")}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1">
                  {API_KEY_ENGINES.map((item) => {
                    const st = statusFor(item.id);
                    const active = selectedKeyEngine === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        aria-pressed={active}
                        onClick={() => setSelectedKeyEngine(item.id)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] transition-colors cursor-pointer ${
                          active
                            ? "border-accent bg-active text-tx-primary font-medium"
                            : "border-bd-subtle bg-composer text-tx-secondary hover:bg-hover"
                        }`}
                      >
                        <span>{item.label}</span>
                        {st?.configured && (
                          <span className="h-1.5 w-1.5 rounded-full bg-success" />
                        )}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    aria-pressed={selectedKeyEngine === "searxng"}
                    onClick={() => setSelectedKeyEngine("searxng")}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] transition-colors cursor-pointer ${
                      selectedKeyEngine === "searxng"
                        ? "border-accent bg-active text-tx-primary font-medium"
                        : "border-bd-subtle bg-composer text-tx-secondary hover:bg-hover"
                    }`}
                  >
                    <span>SearXNG / RustXNG</span>
                    {(Boolean(ws.searxngUrl?.trim()) || statusFor("searxng")?.configured) && (
                      <span className="h-1.5 w-1.5 rounded-full bg-success" />
                    )}
                  </button>
                </div>
              </div>

              {selectedKeyEngine === "searxng" && (
                <div className="flex items-center gap-2">
                  <input
                    type="url"
                    aria-label={t("settings.webSearchSearxngUrl")}
                    {...searxngInput}
                    placeholder="http://127.0.0.1:29483"
                    className="pragent-input min-w-0 flex-1 px-3 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted"
                  />
                </div>
              )}

              <div className="flex items-center gap-2">
                <input
                  type="password"
                  aria-label={t("settings.webSearchApiKeyPlaceholder")}
                  value={apiKeyDraft}
                  onChange={(e) => {
                    const value = e.target.value;
                    setKeyDrafts((current) => ({ ...current, [selectedKeyEngine]: { value } }));
                    if (keyError?.engine === selectedKeyEngine) setKeyError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void saveKey(apiKeyDraft.trim());
                    }
                  }}
                  placeholder={
                    activeKeyStatus?.configured
                      ? `${activeKeyStatus.maskedPreview ?? "••••"} (${activeKeyStatus.source})`
                      : selectedKeyEngine === "searxng"
                        ? t("settings.webSearchSearxngTokenPlaceholder")
                        : t("settings.webSearchApiKeyPlaceholder")
                  }
                  className="pragent-input min-w-0 flex-1 px-3 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted"
                />
                <button
                  type="button"
                  disabled={!apiKeyDraft.trim() || savingKey}
                  onClick={() => void saveKey(apiKeyDraft.trim())}
                  className="min-h-8 shrink-0 rounded-md border border-bd-subtle bg-surface px-3 text-[12px] text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
                >
                  {t("settings.webSearchSaveKey")}
                </button>
                {activeKeyStatus?.configured && activeKeyStatus.source === "auth.json" && (
                  <button
                    type="button"
                    disabled={savingKey}
                    onClick={() => void saveKey(null)}
                    aria-label={t("settings.webSearchClearKey")}
                    title={t("settings.webSearchClearKey")}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-bd-subtle bg-surface text-tx-secondary hover:bg-danger-bg hover:text-danger disabled:opacity-45 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
              {keyError?.engine === selectedKeyEngine && (
                <p role="alert" className="break-words text-[11.5px] text-danger">{keyError.message}</p>
              )}
            </div>

            <label data-setting="settings.webSearchTimeout" className="pragent-setting-row">
              <span className="min-w-0">
                <span className="block text-[13.5px] leading-[20px] text-tx-primary">
                  {t("settings.webSearchTimeout")}
                </span>
                <span className="mt-0.5 block text-[12px] leading-[18px] text-tx-secondary">
                  {t("settings.webSearchTimeoutHint")}
                </span>
              </span>
              <input type="number" min={3} max={60} disabled={saving} className="pragent-input w-24 px-2 text-[13px]"
                value={timeoutText}
                onChange={(e) => setTimeoutDraft(e.target.value)}
                onBlur={() => void saveTimeout()} />
            </label>
          {/* Proxy & Connectivity Test */}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 items-center">
            <input
              type="text"
              data-setting="settings.webSearchProxyPlaceholder"
              aria-label={t("settings.webSearchProxyPlaceholder")}
              {...proxyInput}
              placeholder={t("settings.webSearchProxyPlaceholder")}
              className="pragent-input min-w-0 flex-1 px-3 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted"
            />

            <button
              type="button"
              data-setting="settings.webSearchTest"
              disabled={testing || savingKey}
              onClick={() => void handleTest()}
              className="inline-flex min-h-8 items-center justify-center gap-1.5 rounded-md border border-bd-subtle bg-composer px-3 text-[12px] text-tx-primary hover:bg-hover disabled:opacity-50 cursor-pointer"
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{testing ? t("settings.webSearchTesting") : t("settings.webSearchTest")}</span>
            </button>
          </div>

          {testReport && (
            <div
              role="status"
              className={`flex items-start gap-2 rounded-md px-3 py-2 text-[11.5px] ${
                testReport.ok
                  ? testReport.lowRelevanceWarning
                    ? "bg-warning-bg text-warning"
                    : "bg-success-bg text-success"
                  : "bg-danger-bg text-danger"
              }`}
            >
              {testReport.ok ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
              ) : (
                <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0 break-words">
                {testReport.ok ? (
                  <span>
                    {t("settings.webSearchTestOk", {
                      engine: testReport.usedEngine ?? engine,
                      count: testReport.resultCount,
                      ms: testReport.latencyMs,
                    })}
                    {testSources.length > 1
                      ? ` · ${t("tool.webSearch.sources", { sources: testSources.join(" + ") })}`
                      : ""}
                    {testReport.fallbackFrom ? ` (${t("settings.webSearchFallbackTag", { from: testReport.fallbackFrom })})` : ""}
                    {testReport.sampleTitle ? ` — ${testReport.sampleTitle}` : ""}
                    {testReport.lowRelevanceWarning ? (
                      <p className="mt-1">{t("tool.webSearch.lowRelevanceWarning")}</p>
                    ) : null}
                  </span>
                ) : (
                  <span>{testReport.error || t("settings.webSearchTestFailed")}</span>
                )}
              </div>
            </div>
          )}

          <div data-setting="settings.webSearchHealth" className="space-y-2 border-t border-bd-subtle pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[12px] font-medium text-tx-primary">
                  {t("settings.webSearchHealth")}
                </div>
                <p className="mt-0.5 text-[11px] leading-relaxed text-tx-muted">
                  {t("settings.webSearchHealthDesc")}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                <button
                  type="button"
                  onClick={() => void loadHealth()}
                  className="rounded-md border border-bd-subtle bg-surface px-2.5 py-1 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
                >
                  {t("settings.webSearchHealthRefresh")}
                </button>
                <button
                  type="button"
                  disabled={healthBusy}
                  onClick={() => void handleResetHealth()}
                  className="rounded-md border border-bd-subtle bg-surface px-2.5 py-1 text-[11.5px] text-tx-secondary hover:bg-danger-bg hover:text-danger disabled:opacity-45 cursor-pointer"
                >
                  {t("settings.webSearchHealthReset")}
                </button>
              </div>
            </div>
            {healthError && (
              <p role="alert" className="break-words text-[11.5px] text-danger">
                {healthError}
              </p>
            )}
            <div className="space-y-1.5">
              {ALL_WEB_SEARCH_ENGINES.map((id) => {
                const entry = healthByEngine.get(id);
                const disabled = disabledEngines.includes(id);
                const priority = priorityEngines.indexOf(id);
                const status = entry?.status ?? "unknown";
                const rate = entry && entry.attempts > 0
                  ? Math.round((entry.successes / entry.attempts) * 100)
                  : null;
                return (
                  <div key={id} data-health-engine={id} className="rounded-md border border-bd-divider bg-surface/60 px-2.5 py-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                      <span className={`font-medium ${disabled ? "text-tx-muted line-through" : "text-tx-primary"}`}>
                        {t(`settings.webSearchEngine.${id}`)}
                      </span>
                      <span
                        data-health-status={status}
                        className={`rounded-full px-1.5 py-0.5 text-[10.5px] ${
                          status === "healthy"
                            ? "bg-success-bg text-success"
                            : status === "degraded"
                              ? "bg-warning-bg text-warning"
                              : status === "failing"
                                ? "bg-danger-bg text-danger"
                                : "bg-canvas text-tx-muted"
                        }`}
                      >
                        {t(`settings.webSearchHealth.status.${status}`)}
                      </span>
                      {entry && entry.attempts > 0 && (
                        <span className="tabular-nums text-tx-secondary">
                          {t("settings.webSearchHealthStats", {
                            attempts: entry.attempts,
                            rate: rate ?? 0,
                            ms: entry.averageLatencyMs,
                          })}
                        </span>
                      )}
                      {priority >= 0 && (
                        <span className="text-accent-ink">
                          {t("settings.webSearchHealthPriority", { order: priority + 1 })}
                        </span>
                      )}
                      <div className="ml-auto flex shrink-0 gap-1">
                        <button
                          type="button"
                          disabled={saving}
                          aria-pressed={priority >= 0}
                          onClick={() => toggleEnginePriority(id)}
                          className="rounded-md border border-bd-subtle bg-surface px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover cursor-pointer"
                        >
                          {priority >= 0
                            ? t("settings.webSearchHealthUnpin")
                            : t("settings.webSearchHealthPin")}
                        </button>
                        <button
                          type="button"
                          disabled={saving}
                          aria-pressed={disabled}
                          onClick={() => toggleEngineDisabled(id)}
                          className="rounded-md border border-bd-subtle bg-surface px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover cursor-pointer"
                        >
                          {disabled
                            ? t("settings.webSearchHealthEnable")
                            : t("settings.webSearchHealthDisable")}
                        </button>
                      </div>
                    </div>
                    {entry?.lastError && (
                      <p className="mt-1 break-all text-[10.5px] leading-relaxed text-danger">
                        {t("settings.webSearchHealthLastError", { error: entry.lastError })}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          </div>
        </div>
      </div>
    </section>
  );
};
