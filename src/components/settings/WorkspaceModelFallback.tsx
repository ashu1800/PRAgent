import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { ModelRoute, ResolvedModel } from "@/types/ipc";

const keyOf = (route?: ModelRoute | null) => route ? JSON.stringify([route.provider, route.modelId]) : "";

export function WorkspaceModelFallback({
  projectCwd,
  models,
  onDirtyChange,
}: {
  projectCwd: string;
  models: ResolvedModel[];
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [saved, setSaved] = useState<ModelRoute | null | undefined>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    let current = true;
    setError(null);
    void api.configGetModelFallback(projectCwd).then((route) => {
      if (!current) return;
      setSaved(route);
      setDraft(keyOf(route));
    }, (cause: unknown) => {
      if (current) setError(String(cause));
    });
    return () => { current = false; };
  }, [projectCwd, reloadTick]);

  const selected = models.find((model) => keyOf({ provider: model.provider, modelId: model.id }) === draft);
  const dirty = saved !== undefined && draft !== keyOf(saved);
  const disabled = saved === undefined || saving || !dirty || (draft !== "" && !selected);

  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  return (
    <details className="group rounded-xl border border-bd-subtle bg-surface px-3 py-2.5">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[13px] font-semibold text-tx-primary">
        <span>{t("modelFallback.title")}</span>
        <span className="ml-auto min-w-0 truncate text-[12px] font-normal text-tx-secondary">{saved ? `${saved.provider}/${saved.modelId}` : saved === null ? t("modelFallback.off") : ""}</span>
        <ChevronRight className="size-4 shrink-0 text-tx-muted group-open:rotate-90" aria-hidden="true" />
      </summary>
      <form className="mt-2 space-y-2" onSubmit={async (event) => {
        event.preventDefault();
        if (disabled) return;
        const route = selected ? { provider: selected.provider, modelId: selected.id } : null;
        setSaving(true);
        setError(null);
        try {
          await api.configSaveModelFallback(projectCwd, route);
          setSaved(route);
        } catch (cause) {
          setError(String(cause));
        } finally {
          setSaving(false);
        }
      }}>
        <p className="text-[12px] text-tx-secondary">{t("modelFallback.help")}</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="min-w-0 flex-1 space-y-1 text-[12px] text-tx-secondary">
            <span>{t("modelFallback.route")}</span>
            <select className="w-full rounded-lg border border-bd-subtle bg-surface px-2.5 py-1.5 text-tx-primary disabled:opacity-50" value={draft} disabled={saving || saved === undefined} onChange={(event) => { setDraft(event.target.value); setError(null); }}>
              <option value="">{t("modelFallback.off")}</option>
              {draft && !selected && saved && <option value={draft} disabled>{saved.provider}/{saved.modelId} · {t("modelPresets.unavailable")}</option>}
              {models.map(({ id, provider, name }) => {
                const key = keyOf({ provider, modelId: id });
                return <option key={key} value={key}>{name} · {provider}/{id}</option>;
              })}
            </select>
          </label>
          <button type="submit" disabled={disabled} className="rounded-lg border border-bd-subtle px-3 py-1.5 text-[12px] font-medium text-tx-primary hover:bg-hover disabled:opacity-50">{t("modelFallback.save")}</button>
        </div>
        {error && (
          <div role="alert" className="flex items-center justify-between gap-2 text-[12px] text-danger">
            <span>{error}</span>
            {saved === undefined && (
              <button
                type="button"
                onClick={() => setReloadTick((n) => n + 1)}
                className="shrink-0 underline hover:opacity-80 cursor-pointer"
              >
                {t("app.retry")}
              </button>
            )}
          </div>
        )}
      </form>
    </details>
  );
}
