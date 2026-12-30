import React, { useMemo } from "react";
import { useI18n } from "@/lib/i18n";
import { getLiveFileStats } from "@/lib/liveFileStats";
import { FlipDiffDigits, FlipNumber } from "@/components/chat/MotionPrimitives";

export const LiveFileProgress: React.FC<{
  toolName: string;
  argumentsObj?: Record<string, unknown> | null;
  active?: boolean;
  className?: string;
}> = React.memo(({ toolName, argumentsObj, active = true, className = "" }) => {
  const { t } = useI18n();
  const stats = useMemo(
    () => getLiveFileStats(toolName, argumentsObj),
    [toolName, argumentsObj]
  );

  if (!active || !stats) return null;

  if (stats.kind === "batch") {
    const label = stats.blocks === 1 ? "tool.liveEditBlock" : "tool.liveEditBlocks";
    return <span className={`text-[11px] tabular-nums text-tx-secondary ${className}`}>{t(label, { count: stats.blocks })}</span>;
  }

  if (stats.kind === "write") {
    return (
      <span
        className={`pragent-code-fade-in inline-flex items-baseline gap-1 font-mono text-[11px] leading-[16px] tabular-nums shrink-0 ${className}`}
      >
        <FlipNumber prefix="" value={stats.lines} className="font-medium text-[var(--ui-diff-add-text)]" />
        <span className="text-tx-muted">{t("tool.liveLinesUnit")}</span>
      </span>
    );
  }

  return (
    <span className="pragent-code-fade-in inline-flex shrink-0">
      <FlipDiffDigits
        added={stats.addedLines}
        removed={stats.removedLines}
        className={className}
      />
    </span>
  );
});
