import React, { useEffect, useId, useState } from "react";
import { CheckCircle2, ChevronDown, Globe, Loader2, Trash2, XCircle } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { webSearchSources } from "@/lib/webSearch";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import type {
  AuthStatusEntry,
  PiSettings,
  WebSearchEngine,
  WebSearchTestReport,
} from "@/types/ipc";

interface WebSearchSettingsProps {
  saving: boolean;
  updateGlobal: (patch: Partial<PiSettings>) => Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
}

const API_KEY_ENGINES: ReadonlyArray<{
  id: "tavily" | "bocha" | "brave" | "serper" | "exa";
  label: string;
}> = [
  { id: "tavily", label: "Tavily AI" },
  { id: "bocha", label: "博查 Bocha" },
  { id: "brave", label: "Brave Search" },
  { id: "serper", label: "Serper (Google)" },
  { id: "exa", label: "Exa Search" },
];

export const WebSearchSettings: React.FC<WebSearchSettingsProps> = ({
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
  const showDetails = enabled && detailsExpanded;
  const detailsLabel = t(showDetails ? "settings.webSearchCollapse" : "settings.webSearchExpand");

  const [searxngDraft, setSearxngDraft] = useState(ws.searxngUrl ?? "");
  const [proxyDraft, setProxyDraft] = useState(ws.proxyUrl ?? "");
  const [timeoutDraft, setTimeoutDraft] = useState(String(ws.timeoutSecs ?? 15));

  const [selectedKeyEngine, setSelectedKeyEngine] = useState<string>("tavily");
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [savingKey, setSavingKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testReport, setTestReport] = useState<WebSearchTestReport | null>(null);

  useEffect(() => {
    setSearxngDraft(ws.searxngUrl ?? "");
  }, [ws.searxngUrl]);

  useEffect(() => {
    setProxyDraft(ws.proxyUrl ?? "");
  }, [ws.proxyUrl]);

  useEffect(() => {
    setTimeoutDraft(String(ws.timeoutSecs ?? 15));
  }, [ws.timeoutSecs]);

  useEffect(() => {
    const dirty =
      searxngDraft.trim() !== (ws.searxngUrl ?? "").trim() ||
      proxyDraft.trim() !== (ws.proxyUrl ?? "").trim() ||
      timeoutDraft.trim() !== String(ws.timeoutSecs ?? 15) ||
      Boolean(apiKeyDraft.trim());
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [
    searxngDraft,
    proxyDraft,
    timeoutDraft,
    apiKeyDraft,
    ws.searxngUrl,
    ws.proxyUrl,
    ws.timeoutSecs,
    onDirtyChange,
  ]);

  useEffect(() => {
    if (
      engine === "tavily" ||
      engine === "bocha" ||
      engine === "brave" ||
      engine === "serper" ||
      engine === "exa" ||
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
      const parsedTimeout = Number.parseInt(timeoutDraft.trim(), 10);
      const report = await api.configTestWebSearch({
        engine,
        searxngUrl: searxngDraft.trim() || undefined,
        apiKey: selectedKeyEngine === engine ? apiKeyDraft.trim() || undefined : undefined,
        fallbackEnabled,
        timeoutSecs:
          Number.isFinite(parsedTimeout) && parsedTimeout >= 3
            ? Math.min(60, parsedTimeout)
            : 15,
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
    }
  };

  return (
    <section className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-tx-primary">
          <Globe className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
          <span>{t("settings.webSearch")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            checked={enabled}
            disabled={saving}
            ariaLabel={t("settings.webSearch")}
            onChange={(checked) => void patchWebSearch({ enabled: checked })}
          />
          <button
            type="button"
            aria-label={detailsLabel}
            title={detailsLabel}
            aria-expanded={showDetails}
            aria-controls={detailsId}
            disabled={!enabled}
            onClick={() => setDetailsExpanded((expanded) => !expanded)}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-tx-secondary enabled:hover:bg-hover enabled:hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ChevronDown
              aria-hidden="true"
              className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${showDetails ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      <div id={detailsId} hidden={!showDetails}>
        <div className="mt-3.5 space-y-3 border-t border-bd-subtle pt-3">
          <p className="text-[11px] leading-relaxed text-tx-muted">
            {t("settings.webSearchDesc")}
          </p>
          {/* Primary Engine */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 basis-52">
              <div className="text-[12.5px] font-medium text-tx-primary">
                {t("settings.webSearchEngine")}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-tx-muted">
                {t("settings.webSearchEngineDesc")}
              </p>
            </div>
            <Select
              ariaLabel={t("settings.webSearchEngine")}
              disabled={saving}
              value={engine}
              onChange={(value) => {
                setTestReport(null);
                void patchWebSearch({ engine: value as WebSearchEngine });
              }}
              className="w-64 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
            >
              <option value="auto">{t("settings.webSearchEngine.auto")}</option>
              <optgroup label={t("settings.webSearchGroup.web")}>
                <option value="bing">{t("settings.webSearchEngine.bing")}</option>
                <option value="duckduckgo">{t("settings.webSearchEngine.duckduckgo")}</option>
                <option value="yahoo">{t("settings.webSearchEngine.yahoo")}</option>
                <option value="mojeek">{t("settings.webSearchEngine.mojeek")}</option>
                <option value="startpage">{t("settings.webSearchEngine.startpage")}</option>
                <option value="mwmbl">{t("settings.webSearchEngine.mwmbl")}</option>
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.chinese")}>
                <option value="baidu">{t("settings.webSearchEngine.baidu")}</option>
                <option value="sogou">{t("settings.webSearchEngine.sogou")}</option>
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
              </optgroup>
              <optgroup label={t("settings.webSearchGroup.selfHosted")}>
                <option value="searxng">{t("settings.webSearchEngine.searxng")}</option>
              </optgroup>
            </Select>
          </div>

          {/* Fallback toggle */}
          <label className="flex items-center justify-between gap-3 cursor-pointer">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-tx-primary">
                {t("settings.webSearchFallback")}
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-tx-muted">
                {t("settings.webSearchFallbackDesc")}
              </p>
            </div>
            <ToggleSwitch
              checked={fallbackEnabled}
              disabled={saving}
              onChange={(checked) => void patchWebSearch({ fallbackEnabled: checked })}
            />
          </label>

          {/* API Key manager */}
          <div className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas/60 p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12px] font-medium text-tx-primary">
                {t("settings.webSearchKeys")}
              </span>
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
                      className={`inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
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
                  className={`inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border px-2 py-0.5 text-[11px] transition-colors cursor-pointer ${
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
                  className="min-w-0 flex-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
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
                className="min-w-0 flex-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
              />
              <button
                type="button"
                disabled={!apiKeyDraft.trim() || savingKey}
                onClick={() => void handleSaveKey()}
                className="shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface px-2.5 py-1.5 text-[11.5px] text-tx-primary hover:bg-hover disabled:opacity-45 cursor-pointer"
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
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface text-tx-secondary hover:bg-danger-bg hover:text-danger disabled:opacity-45 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Timeout, Proxy & Connectivity Test */}
          <div className="grid grid-cols-1 sm:grid-cols-[120px_1fr_auto] gap-2 items-center">
            <div className="flex items-center gap-1.5">
              <span className="text-[11.5px] text-tx-secondary shrink-0">
                {t("settings.webSearchTimeout")}
              </span>
              <input
                type="number"
                min={3}
                max={60}
                aria-label={t("settings.webSearchTimeout")}
                value={timeoutDraft}
                onChange={(e) => setTimeoutDraft(e.target.value)}
                onBlur={() => {
                  const parsed = Number.parseInt(timeoutDraft.trim(), 10);
                  const val = Number.isFinite(parsed) ? Math.max(3, Math.min(60, parsed)) : 15;
                  setTimeoutDraft(String(val));
                  if (val === (ws.timeoutSecs ?? 15)) return;
                  void patchWebSearch({ timeoutSecs: val });
                }}
                className="w-16 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2 py-1 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
              />
            </div>

            <input
              type="text"
              aria-label={t("settings.webSearchProxyPlaceholder")}
              value={proxyDraft}
              onChange={(e) => setProxyDraft(e.target.value)}
              onBlur={() => {
                const next = proxyDraft.trim() || undefined;
                if (next === (ws.proxyUrl || undefined)) return;
                void patchWebSearch({ proxyUrl: next });
              }}
              placeholder={t("settings.webSearchProxyPlaceholder")}
              className="min-w-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 font-mono text-[11.5px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
            />

            <button
              type="button"
              disabled={testing}
              onClick={() => void handleTest()}
              className="inline-flex items-center justify-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-3 py-1 text-[12px] text-tx-primary hover:bg-hover disabled:opacity-50 cursor-pointer"
            >
              {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{testing ? t("settings.webSearchTesting") : t("settings.webSearchTest")}</span>
            </button>

            <p className="text-[11px] leading-relaxed text-tx-muted sm:col-span-3">
              {t("settings.webSearchTimeoutHint")}
            </p>
          </div>

          {testReport && (
            <div
              role="status"
              className={`flex items-start gap-2 rounded-[var(--ui-radius-pill)] px-3 py-2 text-[11.5px] ${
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
        </div>
      </div>
    </section>
  );
};
