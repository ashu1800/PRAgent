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
  saving: boolean;
  updateGlobal: (patch: Partial<PiSettings>) => Promise<void>;
}

export const SmartContextSettings: React.FC<SmartContextSettingsProps> = ({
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
  const showDetails = detailsExpanded;
  const detailsLabel = t(showDetails ? "settings.smartContextCollapse" : "settings.smartContextExpand");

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
    <section className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-4">
      <div className="flex min-h-[56px] items-center justify-between gap-4 py-2">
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
          <button
            type="button"
            aria-label={detailsLabel}
            title={detailsLabel}
            aria-expanded={showDetails}
            aria-controls={detailsId}
            onClick={() => setDetailsExpanded((expanded) => !expanded)}
            className="flex size-8 cursor-pointer items-center justify-center rounded-lg text-tx-secondary enabled:hover:bg-hover enabled:hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ChevronDown
              aria-hidden="true"
              className={`size-4 motion-safe:transition-transform motion-safe:duration-150 ${showDetails ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      <div id={detailsId} hidden={!showDetails}>
        <div className="space-y-3 border-t border-bd-subtle pb-4 pt-3">
          <p className="text-[12px] leading-[18px] text-tx-secondary">
            {t("settings.smartContextDesc")}
          </p>
          {/* Mode */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-tx-primary">
                {t("settings.smartContextMode")}
              </div>
              <div className="mt-0.5 max-w-[320px] text-[11.5px] text-tx-secondary">
                {mode === "auto" && t("settings.smartContextMode.auto.desc")}
                {mode === "economy" && t("settings.smartContextMode.economy.desc")}
                {mode === "full" && t("settings.smartContextMode.full.desc")}
                {mode === "off" && t("settings.smartContextMode.off.desc")}
              </div>
            </div>
            <Select
              ariaLabel={t("settings.smartContextMode")}
              disabled={saving}
              value={mode}
              onChange={(value) => void patchSmartContext({ mode: value as SmartContextMode })}
              className="w-56 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
            >
              <option value="auto">{t("settings.smartContextMode.auto")}</option>
              <option value="economy">{t("settings.smartContextMode.economy")}</option>
              <option value="full">{t("settings.smartContextMode.full")}</option>
              <option value="off">{t("settings.smartContextMode.off")}</option>
            </Select>
          </div>

          {/* Clear cache */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-bd-subtle pt-3">
            <div className="min-w-0 text-[12px] text-tx-secondary">
              {t("settings.smartContextClearDesc")}
            </div>
            <button
              type="button"
              disabled={clearing}
              onClick={() => void handleClearCache()}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-3 py-1.5 text-[12px] text-tx-primary transition-colors enabled:hover:bg-hover disabled:cursor-not-allowed disabled:opacity-60"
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
    </section>
  );
};
