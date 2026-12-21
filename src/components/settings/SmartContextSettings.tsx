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
  onDirtyChange?: (dirty: boolean) => void;
}

const MIN_CACHE_MB = 16;
const MAX_CACHE_MB = 4096;
const DEFAULT_CACHE_MB = 500;
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 90;
const DEFAULT_RETENTION_DAYS = 7;

type SmartContextSourceKey = "bash" | "grep" | "webFetch" | "mcp" | "read";

const SOURCE_ROWS: ReadonlyArray<{
  key: SmartContextSourceKey;
  labelKey:
    | "settings.smartContextSource.bash"
    | "settings.smartContextSource.grep"
    | "settings.smartContextSource.webFetch"
    | "settings.smartContextSource.mcp"
    | "settings.smartContextSource.read";
  defaultOn: boolean;
}> = [
  { key: "bash", labelKey: "settings.smartContextSource.bash", defaultOn: true },
  { key: "grep", labelKey: "settings.smartContextSource.grep", defaultOn: true },
  { key: "webFetch", labelKey: "settings.smartContextSource.webFetch", defaultOn: true },
  { key: "mcp", labelKey: "settings.smartContextSource.mcp", defaultOn: true },
  { key: "read", labelKey: "settings.smartContextSource.read", defaultOn: false },
];

export const SmartContextSettings: React.FC<SmartContextSettingsProps> = ({
  saving,
  updateGlobal,
  onDirtyChange,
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

  const [cacheDraft, setCacheDraft] = useState(String(sc.maxCacheMb ?? DEFAULT_CACHE_MB));
  const [retentionDraft, setRetentionDraft] = useState(String(sc.retentionDays ?? DEFAULT_RETENTION_DAYS));
  const [clearing, setClearing] = useState(false);

  useEffect(() => {
    setCacheDraft(String(sc.maxCacheMb ?? DEFAULT_CACHE_MB));
  }, [sc.maxCacheMb]);

  useEffect(() => {
    setRetentionDraft(String(sc.retentionDays ?? DEFAULT_RETENTION_DAYS));
  }, [sc.retentionDays]);

  useEffect(() => {
    const dirty =
      cacheDraft.trim() !== String(sc.maxCacheMb ?? DEFAULT_CACHE_MB) ||
      retentionDraft.trim() !== String(sc.retentionDays ?? DEFAULT_RETENTION_DAYS);
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [cacheDraft, retentionDraft, sc.maxCacheMb, sc.retentionDays, onDirtyChange]);

  const patchSmartContext = (patch: Partial<NonNullable<PiSettings["smartContext"]>>) =>
    updateGlobal({ smartContext: patch });

  const handleSourceToggle = (key: SmartContextSourceKey, checked: boolean) => {
    void patchSmartContext({ [key]: checked } as Partial<NonNullable<PiSettings["smartContext"]>>);
  };

  const commitCache = () => {
    const parsed = Number.parseInt(cacheDraft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_CACHE_MB, Math.max(MIN_CACHE_MB, parsed))
      : DEFAULT_CACHE_MB;
    setCacheDraft(String(clamped));
    if (clamped !== (sc.maxCacheMb ?? DEFAULT_CACHE_MB)) void patchSmartContext({ maxCacheMb: clamped });
  };

  const commitRetention = () => {
    const parsed = Number.parseInt(retentionDraft.trim(), 10);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_RETENTION_DAYS, Math.max(MIN_RETENTION_DAYS, parsed))
      : DEFAULT_RETENTION_DAYS;
    setRetentionDraft(String(clamped));
    if (clamped !== (sc.retentionDays ?? DEFAULT_RETENTION_DAYS)) void patchSmartContext({ retentionDays: clamped });
  };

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
    <section className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-tx-primary">
          <Database className="h-4 w-4 shrink-0 text-accent" aria-hidden="true" />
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

      <p className="mt-1.5 text-[12px] leading-[18px] text-tx-secondary">
        {t("settings.smartContextDesc")}
      </p>

      <div id={detailsId} hidden={!showDetails}>
        <div className="mt-3.5 space-y-3 border-t border-bd-subtle pt-3">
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

          {/* Sources */}
          <div className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas/60 p-3 space-y-2">
            <span className="text-[12px] font-medium text-tx-primary">
              {t("settings.smartContextSources")}
            </span>
            {SOURCE_ROWS.map(({ key, labelKey, defaultOn }) => (
              <label key={key} className="flex items-center justify-between gap-3 cursor-pointer">
                <span className="text-[12px] text-tx-secondary">{t(labelKey)}</span>
                <ToggleSwitch
                  checked={sc[key] ?? defaultOn}
                  disabled={saving}
                  onChange={(checked) => handleSourceToggle(key, checked)}
                />
              </label>
            ))}
          </div>

          {/* Cache limit */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-tx-primary">
                {t("settings.smartContextCacheLimit")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-tx-secondary">
                {t("settings.smartContextCacheLimitDesc")}
              </div>
            </div>
            <input
              type="number"
              aria-label={t("settings.smartContextCacheLimit")}
              min={MIN_CACHE_MB}
              max={MAX_CACHE_MB}
              value={cacheDraft}
              disabled={saving}
              onChange={(e) => setCacheDraft(e.target.value)}
              onBlur={commitCache}
              className="w-24 shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-right text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
            />
          </div>

          {/* Retention */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-tx-primary">
                {t("settings.smartContextRetention")}
              </div>
              <div className="mt-0.5 text-[11.5px] text-tx-secondary">
                {t("settings.smartContextRetentionDesc")}
              </div>
            </div>
            <input
              type="number"
              aria-label={t("settings.smartContextRetention")}
              min={MIN_RETENTION_DAYS}
              max={MAX_RETENTION_DAYS}
              value={retentionDraft}
              disabled={saving}
              onChange={(e) => setRetentionDraft(e.target.value)}
              onBlur={commitRetention}
              className="w-24 shrink-0 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-right text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
            />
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
