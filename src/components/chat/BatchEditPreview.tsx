import { useState } from "react";
import { useI18n } from "@/lib/i18n";

const PREVIEW_LENGTH = 8_000;

function EditText({ text, before }: { text: string; before?: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  return (
    <div>
      <span className="text-[11px] text-tx-secondary">{t(before ? "approval.editBefore" : "approval.editAfter")}</span>
      <pre className={`whitespace-pre-wrap break-words rounded-xl border px-3 py-2 font-mono text-[11px] leading-relaxed ${before
        ? "border-danger/20 bg-diff-del-bg text-diff-del-text" : "border-success/20 bg-diff-add-bg text-diff-add-text"}`}>
        {expanded ? text : text.slice(0, PREVIEW_LENGTH)}
      </pre>
      {text.length > PREVIEW_LENGTH && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="rounded px-1 text-xs text-accent hover:underline focus-visible:ring-1 focus-visible:ring-accent">
          {t(expanded ? "approval.editLess" : "approval.editMore")}
        </button>
      )}
    </div>
  );
}

export function BatchEditPreview({ edits }: { edits: readonly unknown[] }) {
  const { t } = useI18n();
  return (
    <ol className="space-y-3">
      {edits.map((value, index) => {
        const block = value as Record<string, unknown> | null;
        return (
          <li key={index} className="space-y-1.5">
            <div className="flex flex-wrap gap-2 text-xs font-medium text-tx-primary">
              <span>{t("approval.editBlock", { index: index + 1, total: edits.length })}</span>
              {block?.replace_all === true && <span>{t("approval.editAll")}</span>}
            </div>
            {typeof block?.old_string === "string" && typeof block.new_string === "string" ? (
              <>
                <EditText before text={block.old_string} />
                {block.new_string ? <EditText text={block.new_string} /> : (
                  <span className="text-xs text-tx-secondary">{t("approval.editDelete")}</span>
                )}
              </>
            ) : <pre className="whitespace-pre-wrap break-words text-xs">{JSON.stringify(value, null, 2)}</pre>}
          </li>
        );
      })}
    </ol>
  );
}
