import React, { useEffect, useMemo, useRef, useState } from "react";
import { Gauge, Database, Coins } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import {
  computeCacheHitRatePct,
  formatCacheHitRate,
  formatElapsedDuration,
  formatTtftDuration,
} from "@/lib/agentHelpers";
import type { ModelCost } from "@/types/ipc";

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 100_000) return `${Math.round(n / 1_000)}K`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(n);
}

function formatPopoverTokens(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.max(0, Math.round(n)));
}

export const StatsPills: React.FC = () => {
  const current = useSessionStore((s) => s.current);
  const streamingActive = useSessionStore((s) => Boolean(s.streaming));
  // Ignore high-frequency `liveTools[id].output` string growth; only recompute when tool
  // status or duration settles.
  const liveToolTimingKey = useSessionStore((s) => {
    let key = "";
    for (const [id, lt] of Object.entries(s.liveTools)) {
      if (typeof lt.durationMs === "number") {
        key += `${id}:${lt.durationMs};`;
      }
    }
    return key;
  });
  const bundle = useConfigStore((s) => s.bundle);
  const { locale, t } = useI18n();
  const [openPopover, setOpenPopover] = useState<"session" | "tokens" | "context" | null>(null);
  const sessionPopoverRef = useRef<HTMLDivElement>(null);
  const tokenPopoverRef = useRef<HTMLDivElement>(null);
  const ctxPopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      const inSession = sessionPopoverRef.current?.contains(target);
      const inTokens = tokenPopoverRef.current?.contains(target);
      const inCtx = ctxPopoverRef.current?.contains(target);
      if (!inSession && !inTokens && !inCtx) {
        setOpenPopover(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenPopover(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openPopover]);

  const costMap = useMemo(() => {
    const map = new Map<string, ModelCost>();
    for (const p of bundle?.resolvedProviders || []) {
      for (const m of p.models) {
        if (m.cost) {
          map.set(`${m.provider}/${m.id}`, m.cost);
        }
      }
    }
    return map;
  }, [bundle?.resolvedProviders]);

  const isStreaming = streamingActive;
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isStreaming) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 300);
    return () => window.clearInterval(timer);
  }, [isStreaming]);

  const historical = useMemo(() => {
    if (!current) return null;
    let turns = 0;
    let steps = 0;
    let totalIn = 0;
    let totalOut = 0;
    let totalCacheRead = 0;
    let totalCacheWrite = 0;
    let totalCostUsd = 0;
    let hasCost = false;
    let modelDurationMs = 0;
    let toolDurationMs = 0;
    let tpsOutputTokens = 0;
    let tpsDecodeMs = 0;
    const ttftSamples: number[] = [];
    const persistedToolIds = new Set<string>();

    for (const entry of current.linearEntries) {
      if (entry.kind !== "message") continue;
      if (entry.message.role === "user") {
        turns += 1;
      } else if (entry.message.role === "assistant") {
        steps += 1;
        if (entry.message.usage) {
          const u = entry.message.usage;
          totalIn += u.input;
          totalOut += u.output;
          totalCacheRead += u.cacheRead;
          totalCacheWrite += u.cacheWrite;
          if (typeof u.durationMs === "number") {
            modelDurationMs += u.durationMs;
          }
          if (typeof u.ttftMs === "number") {
            ttftSamples.push(u.ttftMs);
          }
          if (u.output > 0 && typeof u.durationMs === "number" && u.durationMs > 0) {
            const decodeWindow = Math.max(50, u.durationMs - (u.ttftMs ?? 0));
            tpsOutputTokens += u.output;
            tpsDecodeMs += decodeWindow;
          }
          const c = costMap.get(`${entry.message.provider}/${entry.message.model}`);
          if (c) {
            hasCost = true;
            totalCostUsd +=
              (u.input * (c.input || 0) +
                u.output * (c.output || 0) +
                u.cacheRead * (c.cacheRead || 0) +
                u.cacheWrite * (c.cacheWrite || 0)) /
              1_000_000;
          }
        }
      } else if (entry.message.role === "toolResult") {
        steps += 1;
        persistedToolIds.add(entry.message.toolCallId);
        if (typeof entry.message.details?.durationMs === "number") {
          toolDurationMs += entry.message.details.durationMs;
        }
      }
    }

    const totalTokens = totalIn + totalOut + totalCacheRead + totalCacheWrite;
    const cacheHitPct = computeCacheHitRatePct(totalCacheRead, totalIn + totalCacheRead);

    return {
      turns,
      steps,
      totalIn,
      totalOut,
      totalCacheRead,
      totalCacheWrite,
      totalTokens,
      cacheHitPct,
      modelDurationMs,
      toolDurationMs,
      tpsOutputTokens,
      tpsDecodeMs,
      ttftSamples,
      persistedToolIds,
      totalCostUsd,
      hasCost,
    };
  }, [current, costMap]);

  const metrics = useMemo(() => {
    if (!current || !historical) return null;
    // Read the latest streaming/liveTools objects inside the 300ms timer instead of
    // subscribing to every token or bash output chunk.
    const { streaming, liveTools } = useSessionStore.getState();

    let modelDurationMs = historical.modelDurationMs;
    let toolDurationMs = historical.toolDurationMs;
    const ttftSamples = [...historical.ttftSamples];

    for (const [tcId, liveTool] of Object.entries(liveTools)) {
      if (!historical.persistedToolIds.has(tcId) && typeof liveTool.durationMs === "number") {
        toolDurationMs += liveTool.durationMs;
      }
    }

    // Live streaming speed & timing estimate if generating
    let liveTps: number | null = null;
    if (streamingActive && streaming) {
      modelDurationMs += Math.max(0, nowMs - streaming.startedAt);
      if (streaming.firstTokenAt !== undefined) {
        ttftSamples.push(Math.max(0, streaming.firstTokenAt - streaming.startedAt));
      }
      const decodeAnchor = streaming.firstTokenAt ?? streaming.startedAt;
      const elapsedSec = Math.max(0.2, (nowMs - decodeAnchor) / 1000);
      const partChars = streaming.parts.reduce((acc, p) => {
        if (!p) return acc;
        if (p.type === "text") return acc + p.text.length;
        if (p.type === "thinking") return acc + p.thinking.length;
        return acc;
      }, 0);
      const argChars = Object.values(streaming.toolArgsBuffers || {}).reduce(
        (acc, buf) => acc + (buf ? buf.length : 0),
        0
      );
      const estTokens = (partChars + argChars) / 4;
      if (estTokens > 4) {
        liveTps = Math.round(estTokens / elapsedSec);
      }
    }

    const avgTtftMs =
      ttftSamples.length > 0
        ? ttftSamples.reduce((sum, x) => sum + x, 0) / ttftSamples.length
        : null;
    const outputTps =
      liveTps ??
      (historical.tpsOutputTokens > 0 && historical.tpsDecodeMs > 0
        ? Math.round(historical.tpsOutputTokens / (historical.tpsDecodeMs / 1000))
        : 0);

    const contextPct = Math.min(
      100,
      Math.round(current.contextStats.usageRatio * 100)
    );

    return {
      turns: historical.turns,
      steps: historical.steps,
      totalIn: historical.totalIn,
      totalOut: historical.totalOut,
      totalCacheRead: historical.totalCacheRead,
      totalCacheWrite: historical.totalCacheWrite,
      totalTokens: historical.totalTokens,
      cacheHitPct: historical.cacheHitPct,
      outputTps,
      modelDurationMs,
      toolDurationMs,
      avgTtftMs,
      contextPct,
      totalCostUsd: historical.totalCostUsd,
      hasCost: historical.hasCost,
    };
  }, [current, historical, streamingActive, liveToolTimingKey, nowMs]);

  if (!metrics) return null;

  // Mini SVG pie/ring for ContextMeter (matching DSH screenshot bottom-right ◔ 72%)
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - metrics.contextPct / 100);

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 pt-1.5 text-[11px] leading-[18px] text-tx-tertiary tabular-nums select-none">
      {/* Pill 1: Turns, Steps, Speed & Session Timing Popover */}
      <div className="relative" ref={sessionPopoverRef}>
        {openPopover === "session" && (
          <div className="absolute bottom-full left-0 mb-2.5 w-[264px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-3.5 text-[12px] leading-5 z-40">
            <div className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b-[0.5px] border-bd-subtle">
              <div className="flex items-center gap-1.5 text-tx-primary font-semibold">
                <Gauge className="w-3.5 h-3.5 text-tx-secondary shrink-0" />
                <span>{t("stats.sessionStatsTitle")}</span>
              </div>
              <span className="font-semibold text-tx-primary tabular-nums">
                {t("stats.turnsSteps", { turns: metrics.turns, steps: metrics.steps })}
              </span>
            </div>

            <div className="space-y-1.5 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-secondary">{t("stats.modelTime")}</span>
                <span className="font-medium text-tx-primary tabular-nums">
                  {formatElapsedDuration(metrics.modelDurationMs, locale)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-secondary">{t("stats.toolTime")}</span>
                <span className="font-medium text-tx-primary tabular-nums">
                  {formatElapsedDuration(metrics.toolDurationMs, locale)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-secondary">{t("stats.avgTtft")}</span>
                <span className="font-medium text-tx-primary tabular-nums">
                  {metrics.avgTtftMs !== null
                    ? formatTtftDuration(metrics.avgTtftMs, locale)
                    : "--"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-tx-secondary">{t("stats.outputTps")}</span>
                <span className="font-medium text-tx-primary tabular-nums">
                  {metrics.outputTps > 0 ? `${metrics.outputTps} tok/s` : "--"}
                </span>
              </div>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={() =>
            setOpenPopover((prev) => (prev === "session" ? null : "session"))
          }
          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
            openPopover === "session"
              ? "bg-hover text-tx-primary"
              : "hover:bg-hover hover:text-tx-secondary"
          }`}
        >
          <Gauge className="w-3.5 h-3.5 text-tx-muted" />
          <span>
            {t("stats.turnsSteps", { turns: metrics.turns, steps: metrics.steps })}
            {metrics.outputTps > 0 ? ` · ${metrics.outputTps} tok/s` : ""}
          </span>
        </button>
      </div>

      {/* Pill 2: Total tokens & Cache hit Breakdown Popover */}
      {metrics.totalTokens > 0 && (
        <div className="relative" ref={tokenPopoverRef}>
          {openPopover === "tokens" && (
            <div className="absolute bottom-full left-1/2 -translate-x-1/2 sm:left-0 sm:translate-x-0 mb-2.5 w-[264px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-3.5 text-[12px] leading-5 z-40">
              <div className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b-[0.5px] border-bd-subtle">
                <div className="flex items-center gap-1.5 text-tx-primary font-semibold">
                  <Database className="w-3.5 h-3.5 text-tx-secondary shrink-0" />
                  <span>{t("stats.tokenUsageTitle")}</span>
                </div>
                <span className="font-semibold text-tx-primary tabular-nums">
                  {metrics.totalTokens.toLocaleString()} tok
                </span>
              </div>

              <div className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-tx-secondary">{t("ctx.cacheHitRate")}</span>
                  <span className="font-medium text-tx-primary tabular-nums">
                    {formatCacheHitRate(metrics.cacheHitPct)}%
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-tx-secondary">{t("ctx.uncachedIn")}</span>
                  <span className="font-medium text-tx-primary tabular-nums">
                    {metrics.totalIn.toLocaleString()} tok
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-tx-secondary">{t("ctx.cacheRead")}</span>
                  <span className="font-medium text-tx-primary tabular-nums">
                    {metrics.totalCacheRead.toLocaleString()} tok
                  </span>
                </div>
                {metrics.totalCacheWrite > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-tx-secondary">{t("ctx.cacheWrite")}</span>
                    <span className="font-medium text-tx-primary tabular-nums">
                      {metrics.totalCacheWrite.toLocaleString()} tok
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-tx-secondary">{t("ctx.outputTok")}</span>
                  <span className="font-medium text-tx-primary tabular-nums">
                    {metrics.totalOut.toLocaleString()} tok
                  </span>
                </div>
              </div>
            </div>
          )}

          <button
            type="button"
            onClick={() =>
              setOpenPopover((prev) => (prev === "tokens" ? null : "tokens"))
            }
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
              openPopover === "tokens"
                ? "bg-hover text-tx-primary"
                : "hover:bg-hover hover:text-tx-secondary"
            }`}
          >
            <Database className="w-3.5 h-3.5 text-tx-muted" />
            <span>
              {formatCompactTokens(metrics.totalTokens)} tok
              {metrics.cacheHitPct > 0
                ? ` · ${t("stats.cacheHit", { pct: formatCacheHitRate(metrics.cacheHitPct) })}`
                : ""}
            </span>
          </button>
        </div>
      )}

      {/* Pill 2b: Session Cumulative USD Cost (when model cost rates configured) */}
      {metrics.hasCost && (
        <Tooltip content={t("stats.costTip")}>
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md">
            <Coins className="w-3.5 h-3.5 text-tx-muted" />
            <span>${metrics.totalCostUsd.toFixed(metrics.totalCostUsd >= 0.1 ? 2 : 4)}</span>
          </span>
        </Tooltip>
      )}

      {/* Pill 3: Interactive Context Meter Ring & Breakdown Popover */}
      <div className="relative" ref={ctxPopoverRef}>
        {openPopover === "context" && current && (() => {
          const cs = current.contextStats;
          const sysTotal = cs.systemTokens ?? 0;
          const sysPromptTok = cs.systemPromptTokens ?? sysTotal;
          const toolsTok = cs.toolsTokens ?? 0;
          const msgTok =
            cs.messagesTokens ??
            Math.max(0, cs.estimatedTokens - sysPromptTok - toolsTok);
          const cw = Math.max(1, cs.contextWindow);
          const sysPct = Math.min(100, (sysPromptTok / cw) * 100);
          const toolsPct = Math.min(Math.max(0, 100 - sysPct), (toolsTok / cw) * 100);
          const msgPct = Math.min(
            Math.max(0, 100 - sysPct - toolsPct),
            (msgTok / cw) * 100
          );

          return (
            <div className="absolute bottom-full right-0 mb-2.5 w-[264px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-3.5 text-[12px] leading-5 z-40">
              {/* Top Summary Row */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-baseline gap-1.5">
                  <span className="text-tx-secondary">{t("stats.ctxUsedTitle")}</span>
                  <span className="font-semibold text-tx-primary">{metrics.contextPct}%</span>
                </div>
                <span className="font-semibold text-tx-primary tabular-nums">
                  ~{formatPopoverTokens(cs.estimatedTokens)} / {formatPopoverTokens(cs.contextWindow)}
                </span>
              </div>

              {/* Segmented Horizontal Progress Bar */}
              <div className="my-2.5 flex h-1.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-hover-solid/80">
                {sysPromptTok > 0 && (
                  <div
                    style={{ width: `${sysPct}%`, minWidth: "3px" }}
                    className="h-full rounded-full bg-tx-muted"
                  />
                )}
                {toolsTok > 0 && (
                  <div
                    style={{ width: `${toolsPct}%`, minWidth: "3px" }}
                    className="h-full rounded-full bg-accent/45"
                  />
                )}
                {msgTok > 0 && (
                  <div
                    style={{ width: `${msgPct}%`, minWidth: "3px" }}
                    className="h-full rounded-full bg-accent"
                  />
                )}
              </div>

              {/* Category Breakdown List */}
              <div className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-tx-secondary">
                    <span className="h-2.5 w-2.5 rounded-[3px] bg-tx-muted shrink-0" />
                    <span>{t("stats.ctxSystemPrompt")}</span>
                  </div>
                  <span className="font-medium text-tx-primary tabular-nums">
                    ~{formatPopoverTokens(sysPromptTok)}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-tx-secondary">
                    <span className="h-2.5 w-2.5 rounded-[3px] bg-accent/45 shrink-0" />
                    <span>{t("stats.ctxToolsDef")}</span>
                  </div>
                  <span className="font-medium text-tx-primary tabular-nums">
                    ~{formatPopoverTokens(toolsTok)}
                  </span>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-tx-secondary">
                    <span className="h-2.5 w-2.5 rounded-[3px] bg-accent shrink-0" />
                    <span>{t("stats.ctxConversation")}</span>
                  </div>
                  <span className="font-medium text-tx-primary tabular-nums">
                    ~{formatPopoverTokens(msgTok)}
                  </span>
                </div>
              </div>
            </div>
          );
        })()}

        <Tooltip content={t("stats.contextTip")} disabled={openPopover === "context"}>
          <button
            type="button"
            onClick={() =>
              setOpenPopover((prev) => (prev === "context" ? null : "context"))
            }
            className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
              openPopover === "context"
                ? "bg-hover text-tx-primary"
                : "hover:bg-hover hover:text-tx-secondary"
            }`}
            aria-label={t("stats.contextTip")}
          >
          <svg width="14" height="14" viewBox="0 0 14 14" className="-rotate-90">
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.22"
              strokeWidth="1.8"
            />
            <circle
              cx="7"
              cy="7"
              r={radius}
              fill="none"
              stroke={
                metrics.contextPct > 85
                  ? "var(--dsw-danger)"
                  : metrics.contextPct > 65
                    ? "var(--dsw-warning)"
                    : "currentColor"
              }
              strokeWidth="1.8"
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
            />
          </svg>
          <span>{metrics.contextPct}%</span>
          </button>
        </Tooltip>
      </div>
    </div>
  );
};
