import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import type { ReasoningLevelOption } from "@/types/ipc";

const PRESETS = ["minimal", "low", "medium", "high", "xhigh", "max"];
const fieldClass = "min-w-0 w-full rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1.5 text-[12px] text-tx-primary focus:outline-none focus:border-bd-focus";

export function ReasoningLevelsEditor({ levels, onChange }: {
  levels: ReasoningLevelOption[];
  onChange: (levels: ReasoningLevelOption[]) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<number | null>(null);
  const [apiDrafts, setApiDrafts] = useState<Record<number, string>>({});
  const used = new Set(levels.map(({ level }) => level.toLowerCase()));
  const nextLevel = PRESETS.find((level) => !used.has(level));
  const update = (index: number, patch: Partial<ReasoningLevelOption>) =>
    onChange(levels.map((item, i) => i === index ? { ...item, ...patch } : item));

  return (
    <div className="space-y-1.5 pt-1">
      <div className="px-0.5 text-[11px] text-tx-secondary">{t("models.reasoningLevelCol")}</div>
      {levels.map((item, index) => {
        const current = item.level.toLowerCase();
        const value = item.apiValue.trim();
        const override = value !== item.level ? value : "";
        const isEditing = editing === index;
        const apiLabel = t("models.reasoningApiCol", { level: item.level });

        return (
          <div key={item.level} className="space-y-1.5">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
              <select
                aria-label={t("models.reasoningLevelCol") + ` ${index + 1}`}
                className={fieldClass}
                value={current}
                onChange={(e) => {
                  const level = e.target.value;
                  setEditing(null);
                  setApiDrafts({});
                  update(index, { level, apiValue: value === item.level ? level : item.apiValue });
                }}
              >
                {!PRESETS.includes(current) && <option value={current} disabled>{item.level}</option>}
                {PRESETS.map((level) => (
                  <option key={level} value={level} disabled={level !== current && used.has(level)}>
                    {level}
                  </option>
                ))}
              </select>
              <button
                type="button"
                title={override ? `${apiLabel}: ${override}` : apiLabel}
                aria-label={apiLabel}
                aria-expanded={isEditing}
                onClick={() => {
                  setApiDrafts((prev) => {
                    const next = { ...prev };
                    delete next[index];
                    return next;
                  });
                  setEditing(isEditing ? null : index);
                }}
                className="flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary aria-expanded:bg-hover cursor-pointer"
              >
                API
                {override && <span className="max-w-24 truncate font-mono text-tx-primary">→ {override}</span>}
              </button>
              <button
                type="button"
                aria-label={t("models.removeLevelBtn", { level: item.level })}
                onClick={() => {
                  setEditing(null);
                  setApiDrafts({});
                  onChange(levels.filter((_, i) => i !== index));
                }}
                className="rounded-md p-1.5 text-tx-muted hover:bg-danger-bg hover:text-danger cursor-pointer"
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
            {isEditing && (
              <label className="block space-y-1 rounded-lg bg-hover px-2.5 py-2 text-[11px] text-tx-secondary">
                <span>{apiLabel}</span>
                <input
                  type="text"
                  aria-label={apiLabel}
                  value={apiDrafts[index] ?? (item.apiValue === item.level ? "" : item.apiValue)}
                  placeholder={item.level}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setApiDrafts((prev) => ({ ...prev, [index]: raw }));
                    update(index, { apiValue: raw || item.level });
                  }}
                  onBlur={(e) => {
                    const raw = e.target.value;
                    setApiDrafts((prev) => {
                      const next = { ...prev };
                      delete next[index];
                      return next;
                    });
                    update(index, { apiValue: raw.trim() || item.level });
                  }}
                  className={`${fieldClass} font-mono`}
                />
                <span className="block">{t("models.reasoningApiHint")}</span>
              </label>
            )}
          </div>
        );
      })}
      {nextLevel && (
        <button
          type="button"
          onClick={() => onChange([...levels, { level: nextLevel, apiValue: nextLevel }])}
          className="mt-1 inline-flex items-center gap-1 rounded-lg border-[0.5px] border-bd-strong bg-canvas px-2.5 py-1 text-[11.5px] text-tx-primary hover:bg-hover transition-colors cursor-pointer"
        >
          <Plus className="size-3.5" />
          {t("models.addLevelBtn")}
        </button>
      )}
    </div>
  );
}
