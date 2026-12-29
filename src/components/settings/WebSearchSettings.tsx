import React, { useEffect, useId, useState } from "react";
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

function sameEngineList(left: readonly WebSearchEngine[], right: readonly WebSearchEngine[]): boolean {
  return left.length === right.length && left.every((engine, index) => engine === right[index]);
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

  const [searxngDraft, setSearxngDraft] = useState(ws.searxngUrl ?? "");
  const [proxyDraft, setProxyDraft] = useState(ws.proxyUrl ?? "");

  const [selectedKeyEngine, setSelectedKeyEngine] = useState<string>("tavily");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testReport, setTestReport] = useState<WebSearchTestReport | null>(null);
  const [health, setHealth] = useState<SearchEngineHealth[]>([]);
  const [healthBusy, setHealthBusy] = useState(false);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [pendingEnginePatch, setPendingEnginePatch] = useState<{
    disabled?: WebSearchEngine[];
    priority?: WebSearchEngine[];
  } | null>(null);

  useEffect(() => {
    setSearxngDraft(ws.searxngUrl ?? "");
  }, [ws.searxngUrl]);

  useEffect(() => {
    setProxyDraft(ws.proxyUrl ?? "");
  }, [ws.proxyUrl]);

  useEffect(() => {
    const dirty =
      searxngDraft.trim() !== (ws.searxngUrl ?? "").trim() ||
      proxyDraft.trim() !== (ws.proxyUrl ?? "").trim() ||
      Boolean(apiKeyDraft.trim());
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [
    searxngDraft,
    proxyDraft,
    apiKeyDraft,
    ws.searxngUrl,
    ws.proxyUrl,
    onDirtyChange,
  ]);

  useEffect(() => {
    if (
      engine === "tavily" ||
      engine === "bocha" ||
      engine === "brave" ||
      engine === "serper" ||
      engine === "exa" ||
      engine === "keenable" ||
      engine === "searxng"
    ) {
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

  const savedDisabled = ws.disabledEngines ?? [];
  const savedPriority = ws.priorityEngines ?? [];
  const disabledEngines = pendingEnginePatch?.disabled ?? savedDisabled;
  const priorityEngines = pendingEnginePatch?.priority ?? savedPriority;
  useEffect(() => {
    setPendingEnginePatch((pending) => {
      if (!pending) return null;
      const disabledReady =
        pending.disabled === undefined ||
        sameEngineList(pending.disabled, ws.disabledEngines ?? []);
      const priorityReady =
        pending.priority === undefined ||
        sameEngineList(pending.priority, ws.priorityEngines ?? []);
      if (disabledReady && priorityReady) return null;
      const next: { disabled?: WebSearchEngine[]; priority?: WebSearchEngine[] } = {};
      if (!disabledReady) next.disabled = pending.disabled;
      if (!priorityReady) next.priority = pending.priority;
      return next;
    });
  }, [ws.disabledEngines, ws.priorityEngines]);
  const healthByEngine = new Map(health.map((entry) => [entry.engine, entry]));
  const toggleEngineDisabled = (id: WebSearchEngine) => {
    const next = disabledEngines.includes(id)
      ? disabledEngines.filter((item) => item !== id)
      : [...disabledEngines, id];
    setPendingEnginePatch((prev) => ({ ...prev, disabled: next }));
    void patchWebSearch({ disabledEngines: next.length ? next : undefined });
  };
  const toggleEnginePriority = (id: WebSearchEngine) => {
    const next = priorityEngines.includes(id)
      ? priorityEngines.filter((item) => item !== id)
      : [id, ...priorityEngines.filter((item) => item !== id)];
    setPendingEnginePatch((prev) => ({ ...prev, priority: next }));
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

  const handleSaveKey = async () => {
    const trimmed = apiKeyDraft.trim();
    if (!trimmed || savingKey) return;
    setSavingKey(true);
    setTestReport(null);
    try {
      await saveAuthKey(`websearch:${selectedKeyEngine}`, trimmed);
      setApiKeyDraft("");
    } catch (err) {
      setTestReport({
        ok: false,
        latencyMs: 0,
        resultCount: 0,
        error: String(err),
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearKey = async (eng: string) => {
    if (savingKey) return;
    setSavingKey(true);
    setTestReport(null);
    try {
      await saveAuthKey(`websearch:${eng}`, null);
    } catch (err) {
      setTestReport({
        ok: false,
        latencyMs: 0,
        resultCount: 0,
        error: String(err),
      });
    } finally {
      setSavingKey(false);
    }
  };

  const handleTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestReport(null);
    try {
      const report = await api.configTestWebSearch({
        engine,
        searxngUrl: searxngDraft.trim() || undefined,
        apiKey: selectedKeyEngine === engine ? apiKeyDraft.trim() || undefined : undefined,
        fallbackEnabled,
        timeoutSecs: ws.timeoutSecs ?? 15,
        proxyUrl: proxyDraft.trim() || undefined,
      });
      setTestReport(report);
    } catch (err) {
      setTestReport({
        ok: false,
        latencyMs: 0,
        resultCount: 0,
        error: String(err),
      });
    } finally {
      setTesting(false);
      void loadHealth();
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
              onChange={(value) => {
                setTestReport(null);
                void patchWebSearch({ engine: value as WebSearchEngine });
              }}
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
                        onClick={() => {
                          setSelectedKeyEngine(item.id);
                          setApiKeyDraft("");
                        }}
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
                    onClick={() => {
                      setSelectedKeyEngine("searxng");
                      setApiKeyDraft("");
                    }}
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
                    value={searxngDraft}
                    onChange={(e) => setSearxngDraft(e.target.value)}
                    onBlur={() => {
                      const next = searxngDraft.trim() || undefined;
                      if (next === (ws.searxngUrl || undefined)) return;
                      void patchWebSearch({ searxngUrl: next });
                    }}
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
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSaveKey();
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
                  onClick={() => void handleSaveKey()}
                  className="min-h-8 shrink-0 rounded-md border border-bd-subtle bg-surface px-3 text-[12px] text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
                >
                  {t("settings.webSearchSaveKey")}
                </button>
                {activeKeyStatus?.configured && activeKeyStatus.source === "auth.json" && (
                  <button
                    type="button"
                    disabled={savingKey}
                    onClick={() => void handleClearKey(selectedKeyEngine)}
                    aria-label={t("settings.webSearchClearKey")}
                    title={t("settings.webSearchClearKey")}
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-bd-subtle bg-surface text-tx-secondary hover:bg-danger-bg hover:text-danger disabled:opacity-45 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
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
                key={ws.timeoutSecs} defaultValue={ws.timeoutSecs ?? 15}
                onBlur={(e) => {
                  const value = Math.max(3, Math.min(60, Math.round(e.currentTarget.valueAsNumber || 15)));
                  e.currentTarget.value = String(value);
                  if (value !== (ws.timeoutSecs ?? 15)) void patchWebSearch({ timeoutSecs: value });
                }} />
            </label>
          {/* Proxy & Connectivity Test */}
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-2 items-center">
            <input
              type="text"
              data-setting="settings.webSearchProxyPlaceholder"
              aria-label={t("settings.webSearchProxyPlaceholder")}
              value={proxyDraft}
              onChange={(e) => setProxyDraft(e.target.value)}
              onBlur={() => {
                const next = proxyDraft.trim() || undefined;
                if (next === (ws.proxyUrl || undefined)) return;
                void patchWebSearch({ proxyUrl: next });
              }}
              placeholder={t("settings.webSearchProxyPlaceholder")}
              className="pragent-input min-w-0 flex-1 px-3 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted"
            />

            <button
              type="button"
              data-setting="settings.webSearchTest"
              disabled={testing}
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
