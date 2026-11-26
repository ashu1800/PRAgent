import React, { memo, useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { extractUserPromptText, isGoalContinuePrompt } from "@/lib/agentHelpers";
import type { DisplayEntry } from "@/types/ipc";

interface TurnNavigatorProps {
  entries: DisplayEntry[];
  activeTurnId: string | null;
  onSelectTurn: (entryId: string) => void;
}

export const TurnNavigator: React.FC<TurnNavigatorProps> = memo(({
  entries,
  activeTurnId,
  onSelectTurn,
}) => {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const { t } = useI18n();

  const userTurns = useMemo(() => {
    const out: Array<{ id: string; index: number; preview: string }> = [];
    for (const e of entries) {
      if (e.kind !== "message" || e.message.role !== "user") continue;
      const rawJoined = e.message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (isGoalContinuePrompt(rawJoined)) continue;
      const clean = extractUserPromptText(e.message.content);
      out.push({
        id: e.id,
        index: out.length + 1,
        preview: clean || t("turn.imageMsg"),
      });
    }
    return out;
  }, [entries, t]);

  if (userTurns.length < 2) {
    return null;
  }

  return (
    <div className="hidden xl:flex fixed md:sticky top-1/2 -translate-y-1/2 left-3 z-20 flex-col items-start pointer-events-none">
      <div className="relative flex flex-col gap-[6px] py-2 pointer-events-auto">
        {userTurns.map((turn, i) => {
          const isActive = activeTurnId === turn.id || (!activeTurnId && i === userTurns.length - 1);
          const isHovered = hoveredIdx === i;
          return (
            <button
              key={turn.id}
              type="button"
              onMouseEnter={() => setHoveredIdx(i)}
              onMouseLeave={() => setHoveredIdx(null)}
              onClick={() => onSelectTurn(turn.id)}
              className="group relative flex h-[8px] w-7 items-center focus:outline-none cursor-pointer"
              aria-label={t("turn.jumpTo", { index: turn.index })}
            >
              <span
                className={`block h-[2px] rounded-full transition-all duration-150 ${
                  isActive
                    ? "w-5 bg-tx-primary"
                    : isHovered
                      ? "w-4 bg-tx-secondary"
                      : "w-2.5 bg-bd-divider group-hover:w-4 group-hover:bg-tx-secondary"
                }`}
              />
            </button>
          );
        })}

        {/* Floating Turn Preview Tooltip (DSH TurnNavigator.module.css) */}
        {hoveredIdx !== null && userTurns[hoveredIdx] && (
          <div
            style={{ top: `${Math.max(0, hoveredIdx * 14 - 16)}px` }}
            className="absolute left-9 w-64 rounded-2xl bg-elevated dsw-shadow-popover px-3 py-2.5 pointer-events-none z-30"
          >
            <div className="text-[11px] font-medium text-tx-muted mb-1">
              {t("turn.label", { index: userTurns[hoveredIdx].index })}
            </div>
            <div className="text-[12px] leading-relaxed text-tx-primary line-clamp-2">
              {userTurns[hoveredIdx].preview}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

TurnNavigator.displayName = "TurnNavigator";
