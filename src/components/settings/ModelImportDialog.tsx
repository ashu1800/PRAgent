import React, { useEffect, useId, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { Checkbox } from "@/components/ui/FormControls";
import type { ModelDefinition } from "@/types/ipc";

interface ModelImportDialogProps {
  open: boolean;
  models: ModelDefinition[];
  existingIds: ReadonlySet<string>;
  onCancel: () => void;
  onImport: (models: ModelDefinition[]) => void;
}

/** Fetched catalog is never written straight into the provider config: the user picks. */
export const ModelImportDialog: React.FC<ModelImportDialogProps> = ({
  open,
  models,
  existingIds,
  onCancel,
  onImport,
}) => {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(new Set(models.filter((m) => !existingIds.has(m.id)).map((m) => m.id)));
  }, [open, models, existingIds]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? models.filter((m) => m.id.toLowerCase().includes(q) || (m.name ?? "").toLowerCase().includes(q)) : models;
  }, [models, query]);
  const selectable = visible.filter((m) => !existingIds.has(m.id));
  const allSelected = selectable.length > 0 && selectable.every((m) => selected.has(m.id));

  if (!open) return null;

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allSelected) selectable.forEach((m) => next.delete(m.id));
      else selectable.forEach((m) => next.add(m.id));
      return next;
    });
  };

  const chosen = models.filter((m) => selected.has(m.id) && !existingIds.has(m.id));

  return createPortal(
    <div className="pragent-animate-backdrop fixed inset-0 z-[80] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }}
        className="pragent-animate-modal flex max-h-[82vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-subtle bg-canvas dsw-shadow-popover"
      >
        <header className="flex items-start justify-between gap-3 border-b border-bd-subtle px-4 py-3">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[13px] font-semibold text-tx-primary">
              {t("models.importTitle")}
            </h2>
            <p className="mt-0.5 text-[11px] text-tx-muted">
              {t("models.importFound", { count: models.length })}
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label={t("models.importClose")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-tx-tertiary hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col gap-2 px-4 py-3">
          <div className="flex items-center gap-2">
            <label className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-lg border-[0.5px] border-bd-strong bg-composer px-2.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-tx-muted" />
              <input
                type="search"
                data-dialog-autofocus="true"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("models.importSearch")}
                aria-label={t("models.importSearch")}
                className="w-full min-w-0 bg-transparent text-[12px] text-tx-primary placeholder:text-tx-muted focus:outline-none"
              />
            </label>
            <label className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-tx-secondary select-none">
              <Checkbox
                checked={allSelected}
                disabled={selectable.length === 0}
                onChange={toggleAll}
                ariaLabel={t("models.importSelectAll")}
              />
              {t("models.importSelectAll")}
            </label>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-lg border-[0.5px] border-bd-subtle">
            {visible.length === 0 ? (
              <p className="px-3 py-6 text-center text-[12px] text-tx-muted">
                {t("models.importNoMatch")}
              </p>
            ) : (
              visible.map((model) => {
                const imported = existingIds.has(model.id);
                return (
                  <label
                    key={model.id}
                    className={`flex items-center gap-2.5 border-b-[0.5px] border-bd-subtle px-3 py-2 last:border-b-0 ${
                      imported ? "opacity-55" : "hover:bg-hover cursor-pointer"
                    }`}
                  >
                    <Checkbox
                      checked={!imported && selected.has(model.id)}
                      disabled={imported}
                      onChange={() => toggle(model.id)}
                      ariaLabel={t("models.importSelectModel", { id: model.id })}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-[12px] text-tx-primary">
                        {model.id}
                      </span>
                      {model.name && model.name !== model.id && (
                        <span className="block truncate text-[11px] text-tx-muted">{model.name}</span>
                      )}
                    </span>
                    {imported && (
                      <span className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[10px] text-tx-tertiary">
                        {t("models.importExisting")}
                      </span>
                    )}
                  </label>
                );
              })
            )}
          </div>

          <p className="text-[11px] leading-relaxed text-tx-muted">{t("models.importDefaults")}</p>
        </div>

        <footer className="flex items-center justify-between gap-3 border-t border-bd-subtle px-4 py-3">
          <span className="text-[11px] text-tx-muted">
            {t("models.importSelectedCount", { count: chosen.length })}
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg px-3 py-1.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              disabled={chosen.length === 0}
              onClick={() => onImport(chosen)}
              className="rounded-lg bg-accent px-3 py-1.5 text-[12px] font-medium text-accent-fg hover:opacity-90 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              {t("models.importAction", { count: chosen.length })}
            </button>
          </span>
        </footer>
      </div>
    </div>,
    document.body
  );
};
