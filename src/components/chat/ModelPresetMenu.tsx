import { useModelPresets } from "@/hooks/useModelPresets";
import { useI18n } from "@/lib/i18n";
import { getPresetModel, isPresetAvailable, MODEL_PRESET_SLOTS, modelThinkingLevels, resolveThinkingLevel } from "@/lib/modelPresets";
import type { ModelPresetChoice, ResolvedModel, ThinkingLevel } from "@/types/ipc";

export function ModelPresetMenu({ projectCwd, models, selected, thinkingLevel, disabled, applying, onSelect }: {
  projectCwd: string;
  models: ResolvedModel[];
  selected: ResolvedModel | null;
  thinkingLevel: ThinkingLevel;
  disabled: boolean;
  applying: boolean;
  onSelect: (choice: ModelPresetChoice) => void;
}) {
  const { t } = useI18n();
  const { presets, error } = useModelPresets(projectCwd);
  const configured = MODEL_PRESET_SLOTS.flatMap((slot) => {
    const preset = presets?.[slot];
    return preset ? [{ slot, preset }] : [];
  });

  return (
    <div role="group" aria-label={t("modelPresets.title")} className="mt-1.5 space-y-0.5 border-t border-bd-subtle pt-1.5">
      <div className="px-2 pb-1 text-[12px] font-medium text-tx-secondary">{t("modelPresets.title")}</div>
      {error ? <p role="alert" className="px-2 text-danger">{error}</p> : !presets ? (
        <p role="status" className="px-2 pb-1 text-tx-muted">{t("modelPresets.loading")}</p>
      ) : configured.length === 0 ? (
        <p className="px-2 pb-1 text-tx-muted">{t("modelPresets.empty")}</p>
      ) : (
        <>
          {(disabled || applying) && <p role="status" className="px-2 pb-1 text-tx-muted">{t(applying ? "modelPresets.applying" : "modelPresets.idleOnly")}</p>}
          {configured.map(({ slot, preset }) => {
            const model = getPresetModel(models, preset);
            const available = isPresetAvailable(models, preset);
            const levels = modelThinkingLevels(model);
            const level = resolveThinkingLevel(preset.thinkingLevel, levels);
            const matchesActive = selected?.id === preset.modelId && selected.provider === preset.provider
              && resolveThinkingLevel(thinkingLevel, levels) === level;
            const route = `${preset.provider}/${preset.modelId}`;
            return (
              <button key={slot} type="button" role="menuitem" disabled={disabled || applying || !available}
                aria-label={`${t(`modelPresets.${slot}`)} · ${route} · ${t(`settings.thinkingLevel.${level}`)}${available ? "" : ` · ${t("modelPresets.unavailable")}`}`}
                title={route}
                onClick={() => onSelect({ slot, expected: preset })}
                className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-tx-primary enabled:hover:bg-hover disabled:cursor-default disabled:opacity-60">
                <span className="shrink-0 font-medium">{t(`modelPresets.${slot}`)}</span>
                <span className="min-w-0 flex-1 truncate text-tx-secondary">{model?.name ?? route}</span>
                <span className="shrink-0 text-tx-muted">
                  {!available ? t("modelPresets.unavailable") : matchesActive ? t("modelPresets.current") : t(`settings.thinkingLevel.${level}`)}
                </span>
              </button>
            );
          })}
        </>
      )}
    </div>
  );
}
