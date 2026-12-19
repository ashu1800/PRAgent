import React, { useLayoutEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@/lib/i18n";
import type { DiffHunk } from "@/types/ipc";

const INITIAL_VISIBLE_LINES = 400;
const PAGE_LINES = 400;

// Reading state belongs to the workbench rather than to the lifetime of this scroll container.
export type DiffReadingPosition = { top: number; left: number; visibleLines?: number };

interface DiffViewProps {
  hunks: DiffHunk[];
  maxHeightClass?: string;
  hideSingleHunkHeader?: boolean;
  readingPosition?: DiffReadingPosition;
}

export const DiffView: React.FC<DiffViewProps> = ({
  hunks,
  maxHeightClass = "max-h-80",
  hideSingleHunkHeader = false,
  readingPosition,
}) => {
  const { t } = useI18n();
  const viewRef = useRef<HTMLDivElement>(null);
  const revealFrom = useRef<number | null>(null);

  const hunksKey = useMemo(
    () =>
      (hunks ?? [])
        .map((h) => `${h.oldStart}:${h.oldLines}:${h.newStart}:${h.newLines}:${h.lines.length}`)
        .join("|"),
    [hunks]
  );

  const source = readingPosition ?? hunksKey;
  const initialLimit = readingPosition?.visibleLines ?? INITIAL_VISIBLE_LINES;
  const [page, setPage] = useState({ source, limit: initialLimit });
  const visibleLimit = page.source === source ? page.limit : initialLimit;
  if (page.source !== source) setPage({ source, limit: initialLimit });

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view && readingPosition) {
      view.scrollTop = readingPosition.top;
      view.scrollLeft = readingPosition.left;
    }
  }, [readingPosition]);

  useLayoutEffect(() => {
    const from = revealFrom.current;
    if (from === null) return;
    revealFrom.current = null;
    const view = viewRef.current;
    const row = view?.querySelectorAll<HTMLElement>(".pragent-diff-row")[from];
    if (!view || !row) return;
    view.focus({ preventScroll: true });
    const { top, height } = row.getBoundingClientRect();
    view.scrollTop += top - view.getBoundingClientRect().top - 2 * height;
  }, [visibleLimit]);

  const totalLines = useMemo(
    () => (hunks ? hunks.reduce((sum, h) => sum + h.lines.length, 0) : 0),
    [hunks]
  );

  if (!hunks || hunks.length === 0) {
    return (
      <div className="px-3 py-2 text-[12px] text-tx-secondary font-mono">{t("diff.empty")}</div>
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
  const reveal = (limit: number) => {
    revealFrom.current = visibleLimit;
    if (readingPosition) readingPosition.visibleLines = limit;
    setPage({ source, limit });
  };

  return (
    <div
      ref={viewRef}
      role="group"
      aria-label={t("diff.label")}
      tabIndex={0}
      onScroll={readingPosition && (({ currentTarget }) => {
        readingPosition.top = currentTarget.scrollTop;
        readingPosition.left = currentTarget.scrollLeft;
      })}
      className={`pragent-diff-shell @container/diff min-w-0 overflow-auto overscroll-x-contain font-mono bg-code text-tx-primary ${maxHeightClass}`}
    >
      {/* 各段共享行号列，宽度随最长行号变化，横向滚动不丢失增删标记。 */}
      <div className="grid min-w-max grid-cols-[max-content_max-content_22px_1fr] @max-[480px]/diff:grid-cols-[max-content_max-content_17px_1fr]">
        {shownHunks.map(({ hunk, lines }, hIdx) => (
          <div key={hIdx} className="col-span-full grid grid-cols-subgrid border-b border-bd-subtle last:border-b-0">
            {!(hideSingleHunkHeader && shownHunks.length === 1) && (
              <div className="pragent-diff-hunk sticky top-0 z-10 col-span-full bg-surface py-[4px] text-[12px] leading-[18px] text-tx-secondary border-b border-bd-subtle">
                <span className="sticky left-0 inline-block px-3">
                  @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
                </span>
              </div>
            )}
            {lines.map((line, lIdx) => (
              <div key={lIdx} data-kind={line.kind} className="pragent-diff-row col-span-full grid grid-cols-subgrid whitespace-pre">
                <span className="pragent-diff-gutter sticky left-0 col-span-3 grid grid-cols-subgrid select-none text-right tabular-nums">
                  <span>{line.oldLine ?? ""}</span>
                  <span>{line.newLine ?? ""}</span>
                  <span className="text-center font-semibold">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                  </span>
                </span>
                <span className="pr-3">{line.content}</span>
              </div>
            ))}
          </div>
        ))}
      </div>
      {hiddenLines > 0 && (
        <div className="sticky left-0 flex flex-wrap items-center justify-center gap-x-3 border-t border-bd-subtle bg-surface px-3 py-1.5 text-[12px]">
          <button
            type="button"
            onClick={() => reveal(Math.min(totalLines, visibleLimit + PAGE_LINES))}
            className="min-h-[24px] text-accent-ink hover:underline cursor-pointer"
          >
            {t("diff.showMore", { count: Math.min(PAGE_LINES, hiddenLines), remaining: hiddenLines })}
          </button>
          <button
            type="button"
            onClick={() => reveal(totalLines)}
            className="min-h-[24px] text-tx-secondary hover:text-tx-primary hover:underline cursor-pointer"
          >
            {t("diff.showAll")}
          </button>
        </div>
      )}
    </div>
  );
};
