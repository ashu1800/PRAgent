import React, { useEffect, useMemo, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { DiffHunk } from "@/types/ipc";

const INITIAL_VISIBLE_LINES = 400;
const PAGE_LINES = 400;

interface DiffViewProps {
  hunks: DiffHunk[];
  maxHeightClass?: string;
  hideSingleHunkHeader?: boolean;
}

export const DiffView: React.FC<DiffViewProps> = ({
  hunks,
  maxHeightClass = "max-h-80",
  hideSingleHunkHeader = false,
}) => {
  const { t } = useI18n();
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_VISIBLE_LINES);

  const hunksKey = useMemo(
    () =>
      (hunks ?? [])
        .map((h) => `${h.oldStart}:${h.oldLines}:${h.newStart}:${h.newLines}:${h.lines.length}`)
        .join("|"),
    [hunks]
  );

  useEffect(() => {
    setVisibleLimit(INITIAL_VISIBLE_LINES);
  }, [hunksKey]);

  const totalLines = useMemo(
    () => (hunks ? hunks.reduce((sum, h) => sum + h.lines.length, 0) : 0),
    [hunks]
  );

  if (!hunks || hunks.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-tx-muted font-mono">{t("diff.empty")}</div>
    );
  }

  let budget = visibleLimit;
  const shownHunks: Array<{ hunk: DiffHunk; lines: DiffHunk["lines"] }> = [];
  for (const hunk of hunks) {
    if (budget <= 0) break;
    if (hunk.lines.length <= budget) {
      shownHunks.push({ hunk, lines: hunk.lines });
      budget -= hunk.lines.length;
    } else {
      shownHunks.push({ hunk, lines: hunk.lines.slice(0, budget) });
      budget = 0;
    }
  }
  const hiddenLines = Math.max(0, totalLines - visibleLimit);

  return (
    <div className={`pragent-diff-shell overflow-auto font-mono text-[11px] leading-5 bg-code ${maxHeightClass}`}>
      <div className="min-w-max">
        {shownHunks.map(({ hunk, lines }, hIdx) => (
          <div key={hIdx} className="border-b border-bd-subtle/60 last:border-b-0">
            {!(hideSingleHunkHeader && shownHunks.length === 1) && (
              <div className="pragent-diff-hunk sticky top-0 z-[1] bg-surface/95 backdrop-blur-xs px-3 py-1 text-[10.5px] text-tx-tertiary border-y border-bd-subtle/50 first:border-t-0">
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </div>
            )}
            {lines.map((line, lIdx) => {
              const bgClass =
                line.kind === "add"
                  ? "border-l-2 border-l-diff-add-text/80 bg-diff-add-bg text-diff-add-text hover:bg-[color-mix(in_srgb,var(--ui-diff-add-text)_16%,transparent)]"
                  : line.kind === "del"
                    ? "border-l-2 border-l-diff-del-text/80 bg-diff-del-bg text-diff-del-text hover:bg-[color-mix(in_srgb,var(--ui-diff-del-text)_16%,transparent)]"
                    : "border-l-2 border-l-transparent text-tx-primary hover:bg-hover/40";
              const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
              return (
                <div key={lIdx} className={`flex whitespace-pre transition-colors ${bgClass}`}>
                  <span className="w-9 shrink-0 select-none text-right pr-1.5 tabular-nums text-tx-muted/60 border-r border-bd-divider/70">
                    {line.oldLine ?? ""}
                  </span>
                  <span className="w-9 shrink-0 select-none text-right pr-1.5 tabular-nums text-tx-muted/60 border-r border-bd-divider/70">
                    {line.newLine ?? ""}
                  </span>
                  <span className="w-4 shrink-0 select-none text-center opacity-80">{prefix}</span>
                  <span className="pr-3">{line.content}</span>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {hiddenLines > 0 && (
        <div className="flex items-center justify-center gap-3 border-t border-bd-subtle bg-surface px-3 py-1.5 text-[11px]">
          <button
            type="button"
            onClick={() => setVisibleLimit((v) => v + PAGE_LINES)}
            className="text-accent hover:underline cursor-pointer"
          >
            {t("diff.showMore", { count: Math.min(PAGE_LINES, hiddenLines), remaining: hiddenLines })}
          </button>
          <button
            type="button"
            onClick={() => setVisibleLimit(totalLines)}
            className="text-tx-secondary hover:text-tx-primary hover:underline cursor-pointer"
          >
            {t("diff.showAll")}
          </button>
        </div>
      )}
    </div>
  );
};
