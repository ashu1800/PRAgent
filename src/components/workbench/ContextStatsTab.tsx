import React, { useState } from "react";
import { Scissors, FileText, Sparkles, Terminal } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useI18n } from "@/lib/i18n";
import { computeCacheHitRatePct, formatCacheHitRate } from "@/lib/agentHelpers";
import { safeCopyText } from "@/lib/clipboard";

function RunTracePanel() {
  const { t } = useI18n();
  const trace = useSessionStore((s) => s.current ? s.runStates[s.current.sessionId]?.trace : undefined);
  const [copied, setCopied] = useState<boolean | null>(null);
  if (!trace?.length) return null;
  return (
    <section className="rounded-lg border border-bd-subtle bg-elevated p-3 space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium text-tx-primary">{t("trace.title")}</h3>
        <button type="button" className="rounded-md px-2 py-1 text-tx-secondary hover:bg-hover"
          onClick={async () => setCopied(await safeCopyText(JSON.stringify(trace, null, 2)))}>
          {t("trace.copy")}
        </button>
      </div>
      {copied !== null && <p role="status">{t(copied ? "trace.copied" : "trace.copyFailed")}</p>}
      <ol className="max-h-56 space-y-1 overflow-y-auto text-[11px]">
        {trace.map((row, index) => (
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
  const contextStats = useSessionStore((s) => s.current?.contextStats);
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const compactNow = useSessionStore((s) => s.compactNow);
  const resources = useConfigStore((s) => s.resources);
  const { t } = useI18n();

  const [instructions, setInstructions] = useState("");

  if (!contextStats) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("ctx.noSession")}
      </div>
    );
  }

  const pct = Math.min(100, Math.round(contextStats.usageRatio * 100));
  const cs = contextStats;
  const uncachedIn = cs.uncachedInputTokens ?? 0;
  const cacheRead = cs.cacheReadTokens ?? 0;
  const cacheWrite = cs.cacheWriteTokens ?? 0;
  const outTok = cs.outputTokens ?? 0;
  const totalPrompt = uncachedIn + cacheRead;
  const cacheHitPct = computeCacheHitRatePct(cacheRead, totalPrompt);

  return (
    <div className="h-full overflow-y-auto p-3 space-y-4 text-xs">
      <RunTracePanel />
      {/* Context Window Bar */}
      <div className="rounded-lg border border-bd-subtle bg-elevated p-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="font-medium text-tx-primary">{t("ctx.window")}</span>
          <span className="font-mono text-[11px] text-tx-secondary tabular-nums">
            {cs.estimatedTokens.toLocaleString()} / {cs.contextWindow.toLocaleString()} ({pct}%)
          </span>
        </div>
        <div className="h-2 w-full rounded-full bg-surface overflow-hidden">
          <div
            style={{ width: `${pct}%` }}
            className={`h-full rounded-full transition-all ${
              pct > 85 ? "bg-danger" : pct > 65 ? "bg-warning" : "bg-accent"
            }`}
          />
        </div>
        <div className="flex items-center justify-between text-[11px] text-tx-muted">
          <span>{t("ctx.compactions", { count: cs.compactionCount })}</span>
          {typeof cs.systemTokens === "number" && (
            <span className="font-mono">
              {t("ctx.systemEst", { n: cs.systemTokens.toLocaleString() })}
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
              <span className="font-mono text-tx-primary">{cacheRead.toLocaleString()}</span>
            </div>
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.uncachedIn")}</span>
              <span className="font-mono text-tx-primary">{uncachedIn.toLocaleString()}</span>
            </div>
            <div className="rounded bg-surface px-2 py-1 flex items-center justify-between">
              <span className="text-tx-muted">{t("ctx.outputTok")}</span>
              <span className="font-mono text-tx-primary">{outTok.toLocaleString()}</span>
            </div>
            {cacheWrite > 0 && (
              <div className="col-span-2 rounded bg-surface px-2 py-1 flex items-center justify-between">
                <span className="text-tx-muted">{t("ctx.cacheWrite")}</span>
                <span className="font-mono text-tx-primary">{cacheWrite.toLocaleString()}</span>
              </div>
            )}
          </div>
        )}

        <div className="pt-2 space-y-2 border-t border-bd-subtle/70">
          <input
            type="text"
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            placeholder={t("ctx.focusPlaceholder")}
            className="w-full rounded-md border border-bd-subtle bg-surface px-2.5 py-1.5 text-xs focus:outline-none focus:border-bd-focus"
          />
          <button
            type="button"
            disabled={isRunning || isCompacting}
            onClick={() => compactNow(instructions.trim() || undefined)}
            className="flex w-full items-center justify-center gap-1.5 rounded-md bg-brand text-brand-fg py-1.5 text-xs font-medium hover:opacity-90 disabled:opacity-40"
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
