import React, { useEffect, useRef, useState } from "react";
import { Scissors } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { appToast } from "@/lib/toast";
import { describeRingArc, formatContextTokens, getContextBreakdown } from "@/lib/contextStats";
import type { ContextStats } from "@/types/ipc";

interface ContextMeterProps {
  stats: ContextStats;
  className?: string;
  suppressed?: boolean;
  dismissSignal?: number;
  onOpenChange?: (open: boolean) => void;
}

const METER_CENTER = 24;
const METER_RADIUS = 18;
const METER_STROKE = 5.2;

export const ContextMeter: React.FC<ContextMeterProps> = ({
  stats,
  className = "",
  suppressed = false,
  dismissSignal = 0,
  onOpenChange,
}) => {
  const { t } = useI18n();
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const hasSession = useSessionStore((s) => Boolean(s.current));
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = !suppressed && (hovered || focused);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    onOpenChangeRef.current?.(open);
  }, [open]);

  const lastDismissRef = useRef(dismissSignal);
  useEffect(() => {
    if (suppressed || dismissSignal !== lastDismissRef.current) {
      lastDismissRef.current = dismissSignal;
      setHovered(false);
      setFocused(false);
    }
  }, [suppressed, dismissSignal]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setHovered(false);
        setFocused(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open]);
  const ratio = Number.isFinite(stats.usageRatio) ? Math.max(0, Math.min(1, stats.usageRatio)) : 0;
  const pct = Math.min(100, Math.round(ratio * 100));
  const arc = describeRingArc(ratio, METER_CENTER, METER_CENTER, METER_RADIUS);
  const color =
    pct > 85
      ? "var(--dsh-claude-context-ring-danger, var(--ui-danger))"
      : pct > 65
        ? "var(--dsh-claude-context-ring-warn, var(--ui-warning))"
        : "var(--dsh-claude-context-ring-ok, var(--ui-accent))";
  const breakdown = getContextBreakdown(stats);

  const rows = [
    {
      key: "messages",
      label: t("stats.ctxConversation"),
      colorVar: "var(--dsh-claude-context-messages, var(--ui-accent))",
      tokens: breakdown.messagesTokens,
      pct: breakdown.messagesPct,
    },
    {
      key: "tools",
      label: t("stats.ctxToolsDef"),
      colorVar: "var(--dsh-claude-context-tools, var(--ui-warning))",
      tokens: breakdown.toolsTokens,
      pct: breakdown.toolsPct,
    },
    {
      key: "system",
      label: t("stats.ctxSystemPrompt"),
      colorVar: "var(--dsh-claude-context-system, var(--ui-success))",
      tokens: breakdown.systemPromptTokens,
      pct: breakdown.systemPromptPct,
    },
    {
      key: "free",
      label: t("stats.ctxFreeSpace"),
      colorVar: "var(--dsh-claude-context-free, var(--ui-border-strong))",
      tokens: breakdown.freeTokens,
      pct: breakdown.freePct,
    },
  ];

  return (
    <div
      className={`relative inline-flex ${className}`}
      onMouseEnter={() => {
        if (!suppressed) setHovered(true);
      }}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onFocus={() => {
          if (!suppressed) setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onClick={(e) => {
          e.stopPropagation();
          setHovered((prev) => !prev);
        }}
        className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-secondary cursor-pointer"
        aria-label={t("stats.ctxUsedTitle") + ` ${pct}%`}
        aria-expanded={open}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 48 48"
          shapeRendering="geometricPrecision"
          className="pragent-context-ring"
          aria-hidden="true"
        >
          {palettePreset === "deepseek" && (
            <g stroke="currentColor" strokeOpacity="0.28" strokeWidth="2.2">
              <line x1="24" y1="1.5" x2="24" y2="5.5" />
              <line x1="24" y1="42.5" x2="24" y2="46.5" />
              <line x1="1.5" y1="24" x2="5.5" y2="24" />
              <line x1="42.5" y1="24" x2="46.5" y2="24" />
            </g>
          )}
          <circle
            cx={METER_CENTER}
            cy={METER_CENTER}
            r={METER_RADIUS}
            fill="none"
            stroke="currentColor"
            strokeOpacity="0.22"
            strokeWidth={METER_STROKE}
          />
          {arc.kind === "full" && (
            <circle
              cx={METER_CENTER}
              cy={METER_CENTER}
              r={METER_RADIUS}
              fill="none"
              stroke={color}
              strokeWidth={METER_STROKE}
            />
          )}
          {arc.kind === "arc" && (
            <path
              d={arc.path}
              fill="none"
              stroke={color}
              strokeWidth={METER_STROKE}
              strokeLinecap={palettePreset === "deepseek" ? "butt" : "round"}
            />
          )}
        </svg>
      </button>

      {open && (
        <div
          role="tooltip"
          onClick={(e) => e.stopPropagation()}
          className="pragent-animate-popover absolute bottom-full right-0 z-40 mb-2.5 w-[286px] max-w-[calc(100vw-2rem)] rounded-[var(--ui-radius-popover)] border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover p-3.5 text-[12px] leading-5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-tx-primary">{t("stats.ctxWindowTitle")}</span>
            <span className="font-mono text-[11px] text-tx-secondary tabular-nums">
              {formatContextTokens(stats.estimatedTokens)} /{" "}
              {formatContextTokens(stats.contextWindow)} ({pct}%)
            </span>
          </div>

          <div className="my-2.5 flex h-1.5 w-full items-center gap-[2px] overflow-hidden rounded-full bg-hover-solid/80">
            {rows.map(
              (row) =>
                row.tokens > 0 && (
                  <div
                    key={row.key}
                    className="h-full rounded-full"
                    style={{
                      width: `${row.pct}%`,
                      minWidth: "3px",
                      backgroundColor: row.colorVar,
                    }}
                  />
                )
            )}
          </div>

          <div className="space-y-1.5 text-[12px]">
            {rows.map((row) => (
              <div key={row.key} className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-tx-secondary">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-[3px]"
                    style={{ backgroundColor: row.colorVar }}
                  />
                  <span>{row.label}</span>
                </div>
                <div className="flex items-center gap-2 font-mono tabular-nums">
                  <span className="text-tx-primary">{formatContextTokens(row.tokens)}</span>
                  <span className="w-10 text-right text-tx-muted">
                    {row.pct.toFixed(1)}%
                  </span>
                </div>
              </div>
            ))}
          </div>

          {hasSession && (
            <button
              type="button"
              disabled={isRunning || isCompacting}
              onClick={() => {
                setHovered(false);
                setFocused(false);
                void useSessionStore
                  .getState()
                  .compactNow()
                  .then(() => appToast.success(t("toast.compacted")))
                  .catch((err) => appToast.error(err instanceof Error ? err.message : String(err)));
              }}
              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-tx-secondary transition-colors hover:border-bd-strong hover:bg-hover hover:text-tx-primary disabled:opacity-40 cursor-pointer"
            >
              <Scissors className="h-3 w-3 text-accent" />
              <span>{t(isCompacting ? "ctx.compacting" : "ctx.compactNow")}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};
