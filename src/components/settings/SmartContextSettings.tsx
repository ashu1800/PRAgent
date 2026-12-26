import React, { useEffect, useId, useState } from "react";
import { ChevronDown, Database, Loader2, Trash2 } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { appToast } from "@/lib/toast";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import type { PiSettings, SmartContextMode } from "@/types/ipc";

interface SmartContextSettingsProps {
  forceOpen: boolean;
  saving: boolean;
  updateGlobal: (patch: Partial<PiSettings>) => Promise<void>;
}

export const SmartContextSettings: React.FC<SmartContextSettingsProps> = ({
  forceOpen,
  saving,
  updateGlobal,
}) => {
  const bundle = useConfigStore((s) => s.bundle);
  const { t } = useI18n();

  const sc = bundle?.globalSettings?.smartContext ?? {};
  const mode: SmartContextMode = sc.mode ?? "auto";
  const enabled = mode !== "off";

  const [lastActiveMode, setLastActiveMode] = useState<Exclude<SmartContextMode, "off">>(
    mode === "off" ? "auto" : mode
  );
  useEffect(() => {
    if (mode !== "off") setLastActiveMode(mode);
  }, [mode]);

  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const detailsId = useId();
  // Detail panel (including Clear Cache) stays reachable even when mode is "off",
  // so stale cache from a previously-enabled mode can still be purged.
  const showDetails = detailsExpanded || forceOpen;
  const detailsLabel = t("settings.smartContextCache");

  const [clearing, setClearing] = useState(false);

  const patchSmartContext = (patch: Partial<NonNullable<PiSettings["smartContext"]>>) =>
    updateGlobal({ smartContext: patch });

  const handleClearCache = async () => {
    if (clearing) return;
    const ok = await appConfirm({
      title: t("settings.smartContextClearTitle"),
      message: t("settings.smartContextClearConfirm"),
      confirmLabel: t("settings.smartContextClear"),
      destructive: true,
    });
    if (!ok) return;
    setClearing(true);
    try {
      const count = await api.smartContextClear();
      appToast.success(t("settings.smartContextCleared", { count }));
    } catch (err) {
      appToast.error(t("settings.smartContextClearFailed"), { message: String(err) });
    } finally {
      setClearing(false);
    }
  };

  return (
    <section className="border-t border-bd-subtle">
      <div data-setting="settings.smartContext" className="flex min-h-[56px] items-center justify-between gap-4 py-2">
        <div className="flex min-w-0 items-center gap-2.5 text-[14px] font-medium leading-5 text-tx-primary">
          <Database className="size-4 shrink-0 text-accent" aria-hidden="true" />
          <span>{t("settings.smartContext")}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <ToggleSwitch
            checked={enabled}
            disabled={saving}
            ariaLabel={t("settings.smartContext")}
            onChange={(checked) => void patchSmartContext({ mode: checked ? lastActiveMode : "off" })}
          />
        </div>
      </div>

      <div>
        <div className="space-y-2 border-t border-bd-subtle pb-4 pt-3">
          <p className="text-[12px] leading-[18px] text-tx-secondary">
            {t("settings.smartContextDesc")}
          </p>
          {/* Mode */}
          <div data-setting="settings.smartContextMode" className="pragent-setting-row">
            <div className="min-w-0">
              <div className="text-[13.5px] leading-[20px] text-tx-primary">
                {t("settings.smartContextMode")}
              </div>
              <div className="mt-0.5 text-[12px] leading-[18px] text-tx-secondary">
                {t(`settings.smartContextMode.${mode}.desc`)}
              </div>
            </div>
            <Select
              ariaLabel={t("settings.smartContextMode")}
              disabled={saving}
              value={mode}
              onChange={(value) => void patchSmartContext({ mode: value as SmartContextMode })}
              className="pragent-input w-[256px] px-3 text-[13px] text-tx-primary disabled:opacity-60"
            >
              <option value="auto">{t("settings.smartContextMode.auto")}</option>
              <option value="economy">{t("settings.smartContextMode.economy")}</option>
              <option value="full">{t("settings.smartContextMode.full")}</option>
              <option value="off">{t("settings.smartContextMode.off")}</option>
            </Select>
          </div>

          <details
            data-setting="settings.smartContextModeDetails"
            className="pb-2 text-[12px] leading-[18px] text-tx-secondary"
          >
            <summary className="cursor-pointer py-1 text-tx-secondary hover:text-tx-primary">
              {t("settings.smartContextModeDetails")}
            </summary>
            <p className="pt-1">{t("settings.smartContextModeDetailsDesc")}</p>
          </details>

          <button
            type="button"
            data-setting="settings.smartContextCache"
            aria-label={detailsLabel}
            title={detailsLabel}
            aria-expanded={showDetails}
            aria-controls={detailsId}
            aria-disabled={forceOpen || undefined}
            onClick={() => !forceOpen && setDetailsExpanded((expanded) => !expanded)}
            className="flex min-h-10 w-full cursor-pointer items-center justify-between border-t border-bd-subtle py-2 text-[13px] font-medium text-tx-primary focus-visible:outline-2 focus-visible:outline-accent"
          >
            {detailsLabel}
            <ChevronDown
              aria-hidden="true"
              className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${showDetails ? "rotate-180" : ""}`}
            />
          </button>
          <div id={detailsId} hidden={!showDetails}>
            {/* Clear cache */}
            <div data-setting="settings.smartContextClear" className="pragent-setting-row">
              <div className="min-w-0">
                <div className="text-[13.5px] leading-[20px] text-tx-primary">
                  {t("settings.smartContextClear")}
                </div>
                <p className="mt-0.5 text-[12px] leading-[18px] text-tx-secondary">
                  {t("settings.smartContextClearDesc")}
                </p>
              </div>
              <button
                type="button"
                disabled={clearing}
                onClick={() => void handleClearCache()}
                className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-md border border-bd-subtle bg-composer px-3 text-[12px] text-tx-primary transition-colors enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
              >
                {clearing ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Trash2 className="size-3.5" aria-hidden="true" />
                )}
                {t("settings.smartContextClear")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
