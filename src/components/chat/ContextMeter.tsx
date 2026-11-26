import React from "react";
import { useI18n } from "@/lib/i18n";
import type { ContextStats } from "@/types/ipc";

interface ContextMeterProps {
  stats: ContextStats;
  className?: string;
}

export const ContextMeter: React.FC<ContextMeterProps> = ({ stats, className = "" }) => {
  const { t } = useI18n();
  const pct = Math.min(100, Math.round(stats.usageRatio * 100));
  const radius = 5.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - pct / 100);

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-tx-tertiary tabular-nums ${className}`}
      title={t("stats.contextTip")}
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
            pct > 85
              ? "var(--dsw-danger)"
              : pct > 65
                ? "var(--dsw-warning)"
                : "currentColor"
          }
          strokeWidth="1.8"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          strokeLinecap="round"
        />
      </svg>
      <span>{pct}%</span>
    </span>
  );
};
