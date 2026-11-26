import React from "react";
import { useI18n } from "@/lib/i18n";
import type { DiffHunk } from "@/types/ipc";

interface DiffViewProps {
  hunks: DiffHunk[];
  maxHeightClass?: string;
}

export const DiffView: React.FC<DiffViewProps> = ({
  hunks,
  maxHeightClass = "max-h-80",
}) => {
  const { t } = useI18n();
  if (!hunks || hunks.length === 0) {
    return (
      <div className="px-3 py-2 text-xs text-tx-muted font-mono">{t("diff.empty")}</div>
    );
  }

  return (
    <div className={`overflow-auto font-mono text-[11px] leading-5 bg-code ${maxHeightClass}`}>
      {hunks.map((hunk, hIdx) => (
        <div key={hIdx} className="border-b border-bd-subtle/60 last:border-b-0">
          <div className="bg-surface px-3 py-0.5 text-[10px] text-tx-muted border-y border-bd-subtle/50 first:border-t-0">
            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
          </div>
          {hunk.lines.map((line, lIdx) => {
            const bgClass =
              line.kind === "add"
                ? "bg-diff-add-bg text-diff-add-text"
                : line.kind === "del"
                  ? "bg-diff-del-bg text-diff-del-text"
                  : "text-tx-primary";
            const prefix = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";
            return (
              <div key={lIdx} className={`flex whitespace-pre ${bgClass}`}>
                <span className="w-9 shrink-0 select-none text-right pr-1.5 text-tx-muted/70 border-r border-bd-subtle/40">
                  {line.oldLine ?? ""}
                </span>
                <span className="w-9 shrink-0 select-none text-right pr-1.5 text-tx-muted/70 border-r border-bd-subtle/40">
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
  );
};
