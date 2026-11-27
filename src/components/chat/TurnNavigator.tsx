import React, { memo, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { extractUserPromptText } from "@/lib/agentHelpers";
import { isUserTurnBoundary } from "@/lib/chatTurns";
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
  const [hoveredTop, setHoveredTop] = useState<number>(0);
  const listRef = useRef<HTMLDivElement>(null);
  const { t } = useI18n();

  const userTurns = useMemo(() => {
    const out: Array<{ id: string; index: number; preview: string }> = [];
    for (const e of entries) {
      // Same boundary rule as turn grouping, so every dot maps to a rendered turn.
      if (!isUserTurnBoundary(e) || e.kind !== "message") continue;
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
    <div className="hidden xl:block sticky top-1/2 z-30 h-0 self-start pointer-events-none">
      <div className="relative -translate-y-1/2 pointer-events-auto">
        <div
          ref={listRef}
          className="flex max-h-[60vh] flex-col gap-[6px] overflow-y-auto py-2 pr-1"
        >
          {userTurns.map((turn, i) => {
            const isActive = activeTurnId === turn.id || (!activeTurnId && i === userTurns.length - 1);
            const isHovered = hoveredIdx === i;
            return (
              <button
                key={turn.id}
                type="button"
                onMouseEnter={(e) => {
                  setHoveredIdx(i);
                  setHoveredTop(Math.max(0, e.currentTarget.offsetTop - (listRef.current?.scrollTop ?? 0) - 16));
                }}
                onMouseLeave={() => setHoveredIdx(null)}
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectTurn(turn.id);
                }}
                className="group relative flex h-[8px] w-7 shrink-0 items-center focus:outline-none cursor-pointer"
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
        </div>

        {/* Floating Turn Preview Tooltip */}
        {hoveredIdx !== null && userTurns[hoveredIdx] && (
          <div
            style={{ top: `${hoveredTop}px` }}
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
