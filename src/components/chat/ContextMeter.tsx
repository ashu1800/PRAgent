import React, { useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { ContextStats } from "@/types/ipc";

interface ContextMeterProps {
  stats: ContextStats;
  className?: string;
}

function formatPopoverTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}K`;
  return String(Math.max(0, Math.round(n)));
}

export const ContextMeter: React.FC<ContextMeterProps> = ({ stats, className = "" }) => {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const pct = Math.min(100, Math.round(stats.usageRatio * 100));
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);
  const color =
    pct > 85 ? "var(--dsw-danger)" : pct > 65 ? "var(--dsw-warning)" : "var(--dsw-success)";

  const contextWindow = Math.max(1, stats.contextWindow);
  const systemTokens = stats.systemTokens ?? 0;
  const systemPromptTokens = stats.systemPromptTokens ?? systemTokens;
  const toolsTokens = stats.toolsTokens ?? 0;
  const messagesTokens =
    stats.messagesTokens ??
    Math.max(0, stats.estimatedTokens - systemPromptTokens - toolsTokens);
  const systemPct = Math.min(100, (systemPromptTokens / contextWindow) * 100);
  const toolsPct = Math.min(Math.max(0, 100 - systemPct), (toolsTokens / contextWindow) * 100);
  const messagesPct = Math.min(
    Math.max(0, 100 - systemPct - toolsPct),
    (messagesTokens / contextWindow) * 100
  );

  return (
    <div
      className={`relative inline-flex ${className}`}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-secondary"
        aria-label={t("stats.ctxUsedTitle") + ` ${pct}%`}
        aria-expanded={open}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" className="-rotate-90" aria-hidden="true">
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
            stroke={color}
            strokeWidth="1.8"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            strokeLinecap="round"
          />
        </svg>
      </button>

      {open && (
        <div
          role="tooltip"
          className="absolute bottom-full right-0 z-40 mb-2.5 w-[264px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-3.5 text-[12px] leading-5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-baseline gap-1.5">
              <span className="text-tx-secondary">{t("stats.ctxUsedTitle")}</span>
              <span className="font-semibold text-tx-primary tabular-nums">{pct}%</span>
            </div>
            <span className="font-semibold text-tx-primary tabular-nums">
              ~{formatPopoverTokens(stats.estimatedTokens)} / {formatPopoverTokens(stats.contextWindow)}
            </span>
          </div>

          <div className="my-2.5 flex h-1.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-hover-solid/80">
            {systemPromptTokens > 0 && (
              <div
                className="h-full rounded-full bg-zinc-400"
                style={{ width: `${systemPct}%`, minWidth: "3px" }}
              />
            )}
            {toolsTokens > 0 && (
              <div
                className="h-full rounded-full bg-violet-400"
                style={{ width: `${toolsPct}%`, minWidth: "3px" }}
              />
            )}
            {messagesTokens > 0 && (
              <div
                className="h-full rounded-full bg-blue-500"
                style={{ width: `${messagesPct}%`, minWidth: "3px" }}
              />
            )}
          </div>

          <div className="space-y-1.5 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-tx-secondary">
                <span className="h-2.5 w-2.5 shrink-0 rounded-[3px] bg-zinc-400" />
                <span>{t("stats.ctxSystemPrompt")}</span>
              </div>
              <span className="font-medium text-tx-primary tabular-nums">
                ~{formatPopoverTokens(systemPromptTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-tx-secondary">
                <span className="h-2.5 w-2.5 shrink-0 rounded-[3px] bg-violet-400" />
                <span>{t("stats.ctxToolsDef")}</span>
              </div>
              <span className="font-medium text-tx-primary tabular-nums">
                ~{formatPopoverTokens(toolsTokens)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-tx-secondary">
                <span className="h-2.5 w-2.5 shrink-0 rounded-[3px] bg-blue-500" />
                <span>{t("stats.ctxConversation")}</span>
              </div>
              <span className="font-medium text-tx-primary tabular-nums">
                ~{formatPopoverTokens(messagesTokens)}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
