import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { useModelPresets } from "@/hooks/useModelPresets";
import { useI18n } from "@/lib/i18n";
import { isPresetAvailable, modelThinkingLevels, MODEL_PRESET_SLOTS, resolveThinkingLevel } from "@/lib/modelPresets";
import { api } from "@/lib/tauri";
import type { ModelPreset, ModelPresetSlot, ResolvedModel, ThinkingLevel } from "@/types/ipc";

const selectClass = "w-full rounded-lg border border-bd-subtle bg-surface px-2.5 py-1.5 text-[12px] text-tx-primary disabled:opacity-50";
const modelKey = (provider: string, id: string) => JSON.stringify([provider, id]);

export function WorkspaceModelPresets({ projectCwd, models }: { projectCwd: string; models: ResolvedModel[] }) {
  const { t } = useI18n();
  const { presets, setPresets, error } = useModelPresets(projectCwd);

  return (
    <details className="group rounded-xl border border-bd-subtle bg-surface px-3 py-2.5">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-[13px] font-semibold text-tx-primary">
        {t("modelPresets.title")}
        <ChevronRight className="h-4 w-4 shrink-0 text-tx-muted group-open:rotate-90" aria-hidden="true" />
      </summary>
      {!projectCwd ? (
        <p className="mt-2 text-[12px] text-tx-secondary">{t("modelPresets.noWorkspace")}</p>
      ) : (
        <div className="mt-2 space-y-2.5">
          <p className="break-all text-[12px] text-tx-secondary">{projectCwd}</p>
          <p className="text-[12px] text-tx-secondary">{t("modelPresets.help")}</p>
          {error ? <p role="alert" className="text-[12px] text-danger">{error}</p> : !presets ? (
            <p role="status" className="text-[12px] text-tx-muted">{t("modelPresets.loading")}</p>
          ) : MODEL_PRESET_SLOTS.map((slot) => (
            <PresetForm
              key={JSON.stringify([slot, presets[slot]])}
              slot={slot}
              saved={presets[slot]}
              models={models}
              onSave={async (preset) => {
                await api.configSaveModelPreset(projectCwd, slot, preset);
                setPresets((current) => ({ ...current, [slot]: preset ?? undefined }));
              }}
            />
          ))}
        </div>
      )}
    </details>
  );
}

function PresetForm({ slot, saved, models, onSave }: {
  slot: ModelPresetSlot;
  saved?: ModelPreset;
  models: ResolvedModel[];
  onSave: (preset: ModelPreset | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const [selection, setSelection] = useState(saved ? modelKey(saved.provider, saved.modelId) : "");
  const [levelChoice, setLevel] = useState<ThinkingLevel>(saved?.thinkingLevel ?? "off");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = models.find(({ provider, id }) => modelKey(provider, id) === selection);
  const levels = modelThinkingLevels(model);
  const level = resolveThinkingLevel(levelChoice, levels);
  const changed = !saved || selection !== modelKey(saved.provider, saved.modelId)
    || level !== resolveThinkingLevel(saved.thinkingLevel, levels);
  const savedUnavailable = saved && !isPresetAvailable(models, saved);

  return (
    <form
      onSubmit={async (event) => {
        event.preventDefault();
        if (saving || !changed || (selection ? !model || !levels.includes(level) : !saved)) return;
        setSaving(true);
        setError(null);
        try {
          await onSave(model ? { provider: model.provider, modelId: model.id, thinkingLevel: level } : null);
        } catch (err) {
          setError(String(err));
        } finally {
          setSaving(false);
        }
      }}
      className="rounded-lg border border-bd-subtle p-2.5"
    >
      <fieldset disabled={saving}>
        <legend className="mb-2 text-[12px] font-semibold text-tx-primary">
          {t(`modelPresets.${slot}`)}
          {savedUnavailable && <span className="ml-2 font-normal text-danger">{t("modelPresets.unavailable")}</span>}
        </legend>
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(7rem,auto)_auto] sm:items-end">
          <label className="min-w-0 space-y-1 text-[11px] text-tx-secondary">
            <span>{t("composer.modelHeading")}</span>
            <select className={selectClass} value={selection} onChange={(event) => {
              setSelection(event.target.value);
              setLevel("off");
              setError(null);
            }}>
              <option value="">{t("modelPresets.unset")}</option>
              {selection && !model && saved && (
                <option value={selection} disabled>{saved.provider}/{saved.modelId}</option>
              )}
              {models.map((item) => (
                <option key={modelKey(item.provider, item.id)} value={modelKey(item.provider, item.id)}>
                  {item.name} · {item.provider}/{item.id}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-[11px] text-tx-secondary">
            <span>{t("composer.reasoningLevel")}</span>
            <select className={selectClass} value={level} disabled={!model || (levels.length < 2 && levels.includes(level))} onChange={(event) => {
              setLevel(event.target.value as ThinkingLevel);
              setError(null);
            }}>
              {!levels.includes(level) && <option value={level} disabled>{t(`settings.thinkingLevel.${level}`)}</option>}
              {levels.map((option) => <option key={option} value={option}>{t(`settings.thinkingLevel.${option}`)}</option>)}
            </select>
          </label>
          <button type="submit" disabled={!changed || (selection ? !model || !levels.includes(level) : !saved)} className="rounded-lg border border-bd-subtle px-3 py-1.5 text-[12px] font-medium text-tx-primary hover:bg-hover disabled:opacity-50">
            {t("modelPresets.save")}
          </button>
        </div>
        {error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
      </fieldset>
    </form>
  );
}
