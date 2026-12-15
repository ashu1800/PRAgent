import React, { useEffect, useState } from "react";
import { ChartPie, Copy, FileText, Scissors, Sparkles, Terminal } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSessionModelContext } from "@/hooks/useSessionModelContext";
import { useConfigStore } from "@/stores/useConfigStore";
import { useI18n } from "@/lib/i18n";
import { computeCacheHitRatePct, formatCacheHitRate, formatToolDuration } from "@/lib/agentHelpers";
import { formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import { safeCopyText } from "@/lib/clipboard";
import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import type { RunReport } from "@/types/ipc";

function formatTraceElapsed(ms: number): string {
  const totalSecs = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

const PAIR_ROW =
  "flex min-h-[38px] items-center justify-between gap-3 border-b border-bd-subtle text-[13px] last:border-b-0";
const PAIR_LABEL = "inline-flex min-w-0 items-center gap-2.5 text-tx-secondary";
const PAIR_VALUE = "shrink-0 font-mono text-[12.5px] tabular-nums text-tx-primary";

function RunTracePanel({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const trace = useSessionStore((s) => s.runStates[sessionId]?.trace);
  const runId = useSessionStore((s) => s.runStates[sessionId]?.runId);
  const running = useSessionStore((s) => Boolean(s.runStates[sessionId]?.isRunning));
  const [report, setReport] = useState<RunReport | null>(null);
  const [copyResult, setCopyResult] = useState<{ runId: string; ok: boolean }>();
  useEffect(() => {
    if (running) return;
    let aborted = false;
    void api.agentRunReport(sessionId).then(
      (value) => { if (!aborted) setReport(value); },
      () => { if (!aborted) setReport(null); },
    );
    return () => { aborted = true; };
  }, [sessionId, runId, running]);
  const visibleReport = !running && (!runId || runId === report?.runId) ? report : null;
  const rows = visibleReport?.rows ?? trace;
  const copied = copyResult?.runId === visibleReport?.runId ? copyResult?.ok : undefined;
  if (!rows?.length) return null;
  return (
    <section className="mt-8 space-y-2 border-t border-bd-subtle pt-7">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold text-tx-primary">{t("trace.title")}</h2>
        <button
          type="button"
          disabled={!visibleReport}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-2 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50 cursor-pointer"
          onClick={async () => {
            if (!visibleReport) return;
            const ok = await safeCopyText(JSON.stringify(visibleReport, null, 2));
            setCopyResult({ runId: visibleReport.runId, ok });
          }}
        >
          <Copy className="h-3.5 w-3.5" />
          <span>{t("trace.copy")}</span>
        </button>
      </div>
      {visibleReport && <p className="break-all text-[11.5px] text-tx-muted">{t("jobs.runId")} <code className="font-mono">{visibleReport.runId}</code>{visibleReport.protocol && ` · ${visibleReport.protocol}`}</p>}
      {visibleReport?.errorKind && <p className="text-[11.5px] text-danger">{t(`trace.errorKind.${visibleReport.errorKind}`)}</p>}
      {visibleReport && visibleReport.droppedRows > 0 && <p className="text-[11.5px] text-tx-muted">{t("trace.limited", { count: visibleReport.droppedRows })}</p>}
      {visibleReport && copied !== undefined && <p role="status" className={`text-[11.5px] ${copied ? "text-success" : "text-danger"}`}>{t(copied ? "trace.copied" : "trace.copyFailed")}</p>}
      <ol>
        {rows.map((row, index) => (
          <li key={index} className="flex items-start justify-between gap-3 border-b border-bd-subtle/70 py-2.5 text-[12.5px] last:border-b-0">
            <span className="flex min-w-0 items-start gap-3">
              <span
                title={`+${row.elapsedMs} ms`}
                className="shrink-0 font-mono text-[11.5px] leading-5 text-tx-muted tabular-nums"
              >
                {formatTraceElapsed(row.elapsedMs)}
              </span>
              <span className="text-tx-secondary">
                {t(`trace.${row.phase}`)}{row.status && row.status !== "retry" ? ` · ${t(`trace.${row.status}`)}` : ""}
              </span>
            </span>
            {row.durationMs !== undefined && (
              <span
                title={`${row.durationMs} ms`}
                className="shrink-0 font-mono text-[11px] text-tx-muted tabular-nums"
              >
                {formatToolDuration(row.durationMs)}
              </span>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

export const ContextStatsTab: React.FC = () => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const activeModelId = useSessionStore((s) => s.current?.activeModelId);
  const { contextStats, model } = useSessionModelContext();
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const compactNow = useSessionStore((s) => s.compactNow);
  const resources = useConfigStore((s) => s.resources);
  const { locale, t } = useI18n();

  const [instructions, setInstructions] = useState("");

  useEffect(() => {
    setInstructions("");
  }, [sessionId]);

  const handleCompact = async () => {
    if (isRunning || isCompacting) return;
    try {
      await compactNow(instructions.trim() || undefined);
      setInstructions("");
    } catch (e) {
      appToast.error(e instanceof Error ? e.message : String(e));
    }
  };

  if (!contextStats) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("ctx.noSession")}
      </div>
    );
  }

  const pct = Math.min(100, Math.round(contextStats.usageRatio * 100));
  const remainingPct = Math.max(0, Math.min(100, 100 - contextStats.usageRatio * 100)).toFixed(2);
  const cs = contextStats;
  const breakdown = getContextBreakdown(cs);
  const uncachedIn = cs.uncachedInputTokens ?? 0;
  const cacheRead = cs.cacheReadTokens ?? 0;
  const cacheWrite = cs.cacheWriteTokens ?? 0;
  const outTok = cs.outputTokens ?? 0;
  const totalPrompt = uncachedIn + cacheRead;
  const cacheHitPct = computeCacheHitRatePct(cacheRead, totalPrompt);
  const showCache = totalPrompt + cacheWrite > 0 || outTok > 0;
  const modelLabel = model?.name || activeModelId;

  const messageColor =
    pct > 85
      ? "var(--dsh-claude-context-ring-danger, var(--ui-danger))"
      : "var(--dsh-claude-context-messages, var(--ui-accent))";
  const breakdownRows = [
    {
      key: "system",
      label: t("stats.ctxSystemPrompt"),
      value: formatContextTokens(breakdown.systemPromptTokens),
      swatch: "var(--dsh-claude-context-system, var(--ui-success))",
    },
    {
      key: "tools",
      label: t("stats.ctxToolsDef"),
      value: formatContextTokens(breakdown.toolsTokens),
      swatch: "var(--dsh-claude-context-tools, var(--ui-warning))",
    },
    {
      key: "messages",
      label: t("stats.ctxConversation"),
      value: formatContextTokens(breakdown.messagesTokens),
      swatch: messageColor,
    },
    {
      key: "free",
      label: t("stats.ctxFreeSpace"),
      value: formatContextTokens(breakdown.freeTokens),
      swatch: "var(--dsh-claude-context-fixed, var(--ui-border-strong))",
    },
  ];
  const cacheRows: Array<{ key: string; label: string; value: string; accent?: boolean }> = showCache
    ? [
        { key: "hit", label: t("ctx.cacheHitRate"), value: `${formatCacheHitRate(cacheHitPct)}%`, accent: true },
        { key: "read", label: t("ctx.cacheRead"), value: cacheRead.toLocaleString(locale) },
        { key: "uncached", label: t("ctx.uncachedIn"), value: uncachedIn.toLocaleString(locale) },
        { key: "output", label: t("ctx.outputTok"), value: outTok.toLocaleString(locale) },
        ...(cacheWrite > 0 ? [{ key: "write", label: t("ctx.cacheWrite"), value: cacheWrite.toLocaleString(locale) }] : []),
      ]
    : [];

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-canvas text-tx-secondary">
      <header className="flex h-12 shrink-0 items-center gap-2.5 border-b border-bd-subtle px-4 @min-[760px]:px-[22px]">
        <ChartPie className="h-4 w-4 shrink-0 text-tx-muted" strokeWidth={1.65} />
        <strong className="shrink-0 text-[13px] font-medium text-tx-primary">{t("wb.tab.context")}</strong>
        <span className="min-w-0 flex-1" />
        <span className="min-w-0 truncate text-right text-[12px] text-tx-muted">
          {t("ctx.currentSession")}{modelLabel ? ` · ${modelLabel}` : ""}
        </span>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[1000px] px-4 py-6 text-[13px] @min-[760px]:px-9 @min-[760px]:py-9">
          {/* Context Window Bar */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-1">
              <h1 className="text-[22px] font-semibold leading-[1.35] tracking-[-0.01em] text-tx-primary tabular-nums @min-[760px]:text-[24px]">
                {t("ctx.usedTitle", {
                  used: formatContextTokens(cs.estimatedTokens),
                  total: formatContextTokens(cs.contextWindow),
                })}
              </h1>
              <span className="pb-0.5 text-[12px] text-tx-muted tabular-nums">
                {t("ctx.remainingPct", { pct: remainingPct })}
              </span>
            </div>
            <div className="flex h-3 w-full overflow-hidden rounded-full bg-surface">
              {breakdown.systemPromptPct > 0 && (
                <div
                  style={{
                    width: `${breakdown.systemPromptPct}%`,
                    backgroundColor: "var(--dsh-claude-context-system, var(--ui-success))",
                  }}
                  className="h-full transition-all"
                />
              )}
              {breakdown.toolsPct > 0 && (
                <div
                  style={{
                    width: `${breakdown.toolsPct}%`,
                    backgroundColor: "var(--dsh-claude-context-tools, var(--ui-warning))",
                  }}
                  className="h-full transition-all"
                />
              )}
              {breakdown.messagesPct > 0 && (
                <div
                  style={{
                    width: `${breakdown.messagesPct}%`,
                    backgroundColor: messageColor,
                  }}
                  className="h-full transition-all"
                />
              )}
            </div>
          </section>

          <div className="mt-8 grid gap-x-10 gap-y-8 @min-[760px]:grid-cols-2">
            {/* Breakdown */}
            <section>
              <h2 className="mb-1 text-[15px] font-semibold text-tx-primary">{t("ctx.breakdownTitle")}</h2>
              <div>
                {breakdownRows.map((row) => (
                  <div key={row.key} className={PAIR_ROW}>
                    <span className={PAIR_LABEL}>
                      <span
                        className="h-2.5 w-2.5 shrink-0 rounded-[3px]"
                        style={{ backgroundColor: row.swatch }}
                      />
                      <span className="truncate">{row.label}</span>
                    </span>
                    <span className={PAIR_VALUE}>{row.value}</span>
                  </div>
                ))}
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px] text-tx-muted">
                <span>{t("ctx.compactions", { count: cs.compactionCount })}</span>
                {typeof cs.systemTokens === "number" && (
                  <span className="font-mono">
                    {t("ctx.systemEst", { n: cs.systemTokens.toLocaleString(locale) })}
                  </span>
                )}
              </div>
            </section>

            {/* Cache & usage */}
            {showCache && (
              <section>
                <h2 className="mb-1 text-[15px] font-semibold text-tx-primary">{t("ctx.cacheUsageTitle")}</h2>
                <div>
                  {cacheRows.map((row) => (
                    <div key={row.key} className={PAIR_ROW}>
                      <span className="min-w-0 truncate text-tx-secondary">{row.label}</span>
                      <span className={`${PAIR_VALUE} ${row.accent ? "font-medium text-accent" : ""}`}>
                        {row.value}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>

          {/* Compact Context */}
          <section className="mt-8 space-y-3">
            <h2 className="text-[15px] font-semibold text-tx-primary">{t("ctx.compactTitle")}</h2>
            <div className="flex flex-col gap-2 @min-[760px]:flex-row @min-[760px]:items-center">
              <input
                type="text"
                aria-label={t("ctx.focusPlaceholder")}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    void handleCompact();
                  }
                }}
                placeholder={t("ctx.focusPlaceholder")}
                className="h-9 w-full min-w-0 flex-1 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-strong bg-surface px-3 text-[12.5px] text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
              />
              <button
                type="button"
                disabled={isRunning || isCompacting}
                onClick={() => void handleCompact()}
                className="inline-flex h-9 w-full shrink-0 items-center justify-center gap-1.5 rounded-[var(--ui-radius-pill)] border-[0.5px] border-bd-strong bg-surface px-3.5 text-[12.5px] font-medium text-tx-primary transition-colors hover:bg-hover disabled:opacity-40 cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent @min-[760px]:w-auto"
              >
                <Scissors className="h-3.5 w-3.5 text-tx-muted" />
                <span>{isCompacting ? t("ctx.compacting") : t("ctx.compactNow")}</span>
              </button>
            </div>
          </section>

          {sessionId && <RunTracePanel key={sessionId} sessionId={sessionId} />}

          <div className="my-8 h-px bg-bd-subtle" />

          {/* Resources */}
          <div className="space-y-7">
            {/* Discovered AGENTS.md */}
            <section className="space-y-2">
              <h2 className="flex items-center gap-2 text-[14px] font-semibold text-tx-primary">
                <FileText className="h-4 w-4 shrink-0 text-tx-muted" strokeWidth={1.65} />
                <span>AGENTS.md / CLAUDE.md ({resources.agentsMdFiles.length})</span>
              </h2>
              {resources.agentsMdFiles.length === 0 ? (
                <div className="text-[12px] text-tx-muted">{t("ctx.none")}</div>
              ) : (
                <div className="space-y-1.5">
                  {resources.agentsMdFiles.map((p) => (
                    <div
                      key={p}
                      className="truncate rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface px-3 py-1.5 font-mono text-[11.5px] text-tx-secondary"
                      title={p}
                    >
                      {p}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Discovered Skills */}
            <section className="space-y-2">
              <h2 className="flex items-center gap-2 text-[14px] font-semibold text-tx-primary">
                <Sparkles className="h-4 w-4 shrink-0 text-accent" strokeWidth={1.65} />
                <span>{t("composer.commandMenu.skills")} ({resources.skills.length})</span>
              </h2>
              {resources.skills.length === 0 ? (
                <div className="text-[12px] text-tx-muted">{t("ctx.noSkills")}</div>
              ) : (
                <div className="space-y-2">
                  {resources.skills.map((s) => (
                    <div key={s.location} className="space-y-0.5 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] font-medium text-tx-primary">/skill:{s.name}</span>
                        <span className="shrink-0 text-[10.5px] text-tx-muted">{s.source}</span>
                      </div>
                      <div className="line-clamp-2 text-[11.5px] text-tx-secondary">{s.description}</div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Prompt Templates */}
            <section className="space-y-2">
              <h2 className="flex items-center gap-2 text-[14px] font-semibold text-tx-primary">
                <Terminal className="h-4 w-4 shrink-0 text-tx-muted" strokeWidth={1.65} />
                <span>{t("composer.commandMenu.prompts")} ({resources.promptTemplates.length})</span>
              </h2>
              {resources.promptTemplates.length === 0 ? (
                <div className="text-[12px] text-tx-muted">{t("ctx.none")}</div>
              ) : (
                <div className="space-y-2">
                  {resources.promptTemplates.map((p) => (
                    <div key={p.location} className="rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface px-2.5 py-2">
                      <div className="font-mono text-[12px] font-medium text-tx-primary">/{p.name}</div>
                      {p.description && <div className="text-[11.5px] text-tx-secondary">{p.description}</div>}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
};
