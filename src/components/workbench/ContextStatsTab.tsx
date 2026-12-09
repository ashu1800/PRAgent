import React, { useEffect, useState } from "react";
import { Scissors, FileText, Sparkles, Terminal } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSessionModelContext } from "@/hooks/useSessionModelContext";
import { useConfigStore } from "@/stores/useConfigStore";
import { useI18n } from "@/lib/i18n";
import { computeCacheHitRatePct, formatCacheHitRate } from "@/lib/agentHelpers";
import { formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import { safeCopyText } from "@/lib/clipboard";
import { api } from "@/lib/tauri";
import type { RunReport } from "@/types/ipc";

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
    <section className="rounded-lg border border-bd-subtle bg-elevated p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-tx-primary">{t("trace.title")}</h3>
        <button type="button" disabled={!visibleReport} className="min-h-8 rounded-md px-2 py-1 text-tx-secondary hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-50"
          onClick={async () => {
            if (!visibleReport) return;
            const ok = await safeCopyText(JSON.stringify(visibleReport, null, 2));
            setCopyResult({ runId: visibleReport.runId, ok });
          }}>
          {t("trace.copy")}
        </button>
      </div>
      {visibleReport && <p className="break-all text-tx-muted">{t("jobs.runId")} <code>{visibleReport.runId}</code>{visibleReport.protocol && ` · ${visibleReport.protocol}`}</p>}
      {visibleReport?.errorKind && <p className="text-danger">{t(`trace.errorKind.${visibleReport.errorKind}`)}</p>}
      {visibleReport && visibleReport.droppedRows > 0 && <p className="text-tx-muted">{t("trace.limited", { count: visibleReport.droppedRows })}</p>}
      {visibleReport && copied !== undefined && <p role="status">{t(copied ? "trace.copied" : "trace.copyFailed")}</p>}
      <ol className="max-h-56 space-y-1 overflow-y-auto text-[11px]">
        {rows.map((row, index) => (
          <li key={index} className="flex items-start justify-between gap-2 text-tx-secondary">
            <span>{t(`trace.${row.phase}`)}{row.status && row.status !== "retry" ? ` · ${t(`trace.${row.status}`)}` : ""}</span>
            <span className="shrink-0 tabular-nums">+{row.elapsedMs} ms{row.durationMs !== undefined && ` (${row.durationMs} ms)`}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

export const ContextStatsTab: React.FC = () => {
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const { contextStats } = useSessionModelContext();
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
      const { appToast } = await import("@/lib/toast");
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
  const cs = contextStats;
  const breakdown = getContextBreakdown(cs);
  const uncachedIn = cs.uncachedInputTokens ?? 0;
  const cacheRead = cs.cacheReadTokens ?? 0;
  const cacheWrite = cs.cacheWriteTokens ?? 0;
  const outTok = cs.outputTokens ?? 0;
  const totalPrompt = uncachedIn + cacheRead;
  const cacheHitPct = computeCacheHitRatePct(cacheRead, totalPrompt);

  return (
    <div className="h-full overflow-y-auto p-3 space-y-4 text-xs">
      {sessionId && <RunTracePanel key={sessionId} sessionId={sessionId} />}
      {/* Context Window Bar */}
      <div className="rounded-lg border border-bd-subtle bg-elevated p-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-tx-primary">{t("ctx.window")}</span>
          <span className="font-mono text-[11px] text-tx-secondary tabular-nums">
            {cs.estimatedTokens.toLocaleString(locale)} / {cs.contextWindow.toLocaleString(locale)} ({pct}%)
          </span>
        </div>
        <div className="flex h-2 w-full rounded-full bg-surface overflow-hidden">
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
                backgroundColor:
                  pct > 85
                    ? "var(--dsh-claude-context-ring-danger, var(--ui-danger))"
                    : "var(--dsh-claude-context-messages, var(--ui-accent))",
              }}
              className="h-full transition-all"
            />
          )}
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[10.5px] text-tx-secondary tabular-nums">
          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1.5 truncate">
              <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: "var(--dsh-claude-context-system, var(--ui-success))" }} />
              <span className="truncate">{t("stats.ctxSystemPrompt")}</span>
            </span>
            <span className="font-mono text-tx-muted">{formatContextTokens(breakdown.systemPromptTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1.5 truncate">
              <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: "var(--dsh-claude-context-tools, var(--ui-warning))" }} />
              <span className="truncate">{t("stats.ctxToolsDef")}</span>
            </span>
            <span className="font-mono text-tx-muted">{formatContextTokens(breakdown.toolsTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1.5 truncate">
              <span className="h-1.5 w-1.5 rounded-full shrink-0" style={{ backgroundColor: "var(--dsh-claude-context-messages, var(--ui-accent))" }} />
              <span className="truncate">{t("stats.ctxConversation")}</span>
            </span>
            <span className="font-mono text-tx-muted">{formatContextTokens(breakdown.messagesTokens)}</span>
          </div>
          <div className="flex items-center justify-between gap-1">
            <span className="inline-flex items-center gap-1.5 truncate">
              <span className="h-1.5 w-1.5 rounded-full shrink-0 bg-bd-strong" />
              <span className="truncate">{t("stats.ctxFreeSpace")}</span>
            </span>
            <span className="font-mono text-tx-muted">{formatContextTokens(breakdown.freeTokens)}</span>
          </div>
        </div>
        <div className="flex items-center justify-between text-[11px] text-tx-muted">
          <span>{t("ctx.compactions", { count: cs.compactionCount })}</span>
          {typeof cs.systemTokens === "number" && (
            <span className="font-mono">
              {t("ctx.systemEst", { n: cs.systemTokens.toLocaleString(locale) })}
            </span>
          )}
        </div>

        {(totalPrompt + cacheWrite > 0 || outTok > 0) && (
          <div className="grid grid-cols-2 gap-1.5 pt-2 border-t border-bd-subtle/70 text-[11px] tabular-nums">
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.cacheHitRate")}</span>
              <span className="font-mono font-medium text-accent">
                {formatCacheHitRate(cacheHitPct)}%
              </span>
            </div>
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.cacheRead")}</span>
              <span className="font-mono text-tx-primary">{cacheRead.toLocaleString(locale)}</span>
            </div>
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.uncachedIn")}</span>
              <span className="font-mono text-tx-primary">{uncachedIn.toLocaleString(locale)}</span>
            </div>
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.outputTok")}</span>
              <span className="font-mono text-tx-primary">{outTok.toLocaleString(locale)}</span>
            </div>
            {cacheWrite > 0 && (
              <div className="col-span-2 rounded bg-surface px-2 py-1 flex items-center justify-between">
                <span className="text-tx-muted">{t("ctx.cacheWrite")}</span>
                <span className="font-mono text-tx-primary">{cacheWrite.toLocaleString(locale)}</span>
              </div>
            )}
          </div>
        )}

        <div className="pt-2 space-y-2 border-t border-bd-subtle/70">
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
            className="w-full rounded-md border border-bd-subtle bg-surface px-2.5 py-1.5 text-xs focus-visible:outline-none focus-visible:border-bd-focus"
          />
          <button
            type="button"
            disabled={isRunning || isCompacting}
            onClick={() => void handleCompact()}
            className="flex w-full items-center justify-center gap-1.5 rounded-md bg-brand text-brand-fg py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            <Scissors className="w-3.5 h-3.5" />
            <span>{isCompacting ? t("ctx.compacting") : t("ctx.compactNow")}</span>
          </button>
        </div>
      </div>

      {/* Discovered AGENTS.md */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 font-medium text-tx-primary">
          <FileText className="w-3.5 h-3.5 text-tx-muted" />
          <span>AGENTS.md / CLAUDE.md ({resources.agentsMdFiles.length})</span>
        </div>
        {resources.agentsMdFiles.length === 0 ? (
          <div className="text-tx-muted text-[11px]">{t("ctx.none")}</div>
        ) : (
          resources.agentsMdFiles.map((p) => (
            <div key={p} className="rounded bg-surface border border-bd-subtle px-2 py-1 font-mono text-[11px] truncate" title={p}>
              {p}
            </div>
          ))
        )}
      </div>

      {/* Discovered Skills */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 font-medium text-tx-primary">
          <Sparkles className="w-3.5 h-3.5 text-accent" />
          <span>Skills ({resources.skills.length})</span>
        </div>
        {resources.skills.length === 0 ? (
          <div className="text-tx-muted text-[11px]">{t("ctx.noSkills")}</div>
        ) : (
          resources.skills.map((s) => (
            <div key={s.location} className="rounded bg-surface border border-bd-subtle p-2 space-y-0.5">
              <div className="flex items-center justify-between">
                <span className="font-mono font-medium text-tx-primary">/skill:{s.name}</span>
                <span className="text-[10px] text-tx-muted">{s.source}</span>
              </div>
              <div className="text-[11px] text-tx-secondary line-clamp-2">{s.description}</div>
            </div>
          ))
        )}
      </div>

      {/* Prompt Templates */}
      <div className="space-y-1.5">
        <div className="flex items-center gap-1.5 font-medium text-tx-primary">
          <Terminal className="w-3.5 h-3.5 text-tx-muted" />
          <span>Prompt Templates ({resources.promptTemplates.length})</span>
        </div>
        {resources.promptTemplates.length === 0 ? (
          <div className="text-tx-muted text-[11px]">{t("ctx.none")}</div>
        ) : (
          resources.promptTemplates.map((p) => (
            <div key={p.location} className="rounded bg-surface border border-bd-subtle px-2 py-1.5">
              <div className="font-mono font-medium text-tx-primary">/{p.name}</div>
              {p.description && <div className="text-[11px] text-tx-secondary">{p.description}</div>}
            </div>
          ))
        )}
      </div>
    </div>
  );
};
