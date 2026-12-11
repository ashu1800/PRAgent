import React, { useEffect } from "react";
import { AlertTriangle, Check, FlaskConical, Loader2, RefreshCw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { usePurgeStore } from "@/stores/usePurgeStore";
import { useSessionStore } from "@/stores/useSessionStore";
import type { PurgeMode, PurgeSettingsPatch } from "@/types/ipc";

/**
 * Session-scoped prompt purge panel — a port of pi-purge's `/purge` switch.
 *
 * Only the switch and the composition mode are configurable: the prompt itself is always
 * the full built-in persona, so there is no rule library, no workspace policy, and no
 * custom prompt source here.
 */
const MODE_OPTIONS: ReadonlyArray<{
  value: PurgeMode;
  labelKey: "purge.mode.strict" | "purge.mode.replace" | "purge.mode.append";
  descKey: "purge.mode.strictDesc" | "purge.mode.replaceDesc" | "purge.mode.appendDesc";
}> = [
  { value: "strict", labelKey: "purge.mode.strict", descKey: "purge.mode.strictDesc" },
  { value: "replace", labelKey: "purge.mode.replace", descKey: "purge.mode.replaceDesc" },
  { value: "append", labelKey: "purge.mode.append", descKey: "purge.mode.appendDesc" },
];

export const PurgePaneTab: React.FC = () => {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const setSessionPurge = useSessionStore((s) => s.setSessionPurge);

  const { overview, loading, saving, error, refresh, updateSettings } = usePurgeStore();

  useEffect(() => {
    void refresh(sessionId);
  }, [refresh, sessionId]);

  const applyPatch = async (patch: PurgeSettingsPatch) => {
    const targetSessionId = sessionId;
    const next = await updateSettings(patch, targetSessionId);
    if (next?.purge && targetSessionId && next.sessionId === targetSessionId) {
      setSessionPurge(targetSessionId, next.purge);
    }
    return next;
  };

  // Never render another conversation's switch while the new session's state is loading:
  // only trust the overview when it was read for this exact session.
  const purgeReady = Boolean(overview) && (overview?.sessionId ?? null) === (sessionId ?? null);
  if (loading && !purgeReady) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-tx-muted">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }

  const purge = purgeReady ? overview?.purge ?? null : null;
  const enabled = purge?.enabled ?? false;
  const mode: PurgeMode = purge?.mode ?? "strict";
  const disabled = saving || !sessionId || !purgeReady;
  const activeMode = MODE_OPTIONS.find((option) => option.value === mode) ?? MODE_OPTIONS[0];

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3.5 py-3 text-[12.5px] text-tx-primary space-y-3.5">
      {/* Header & Refresh */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-semibold text-[13px] text-tx-primary">
            <FlaskConical className="h-4 w-4 shrink-0 text-accent" strokeWidth={1.6} />
            <span>{t("purge.title")}</span>
            <span className="rounded bg-hover px-1 py-0.5 text-[10px] font-normal text-tx-muted">
              {t("purge.sessionScoped")}
            </span>
          </div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-tx-tertiary">
            {t("purge.subtitle")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh(sessionId)}
          disabled={loading}
          title={t("purge.refresh")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-[0.5px] border-bd-subtle bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {!sessionId && (
        <div className="rounded-xl border-[0.5px] border-accent/30 bg-accent-subtle/40 px-3 py-2.5 text-[11.5px] leading-relaxed text-tx-secondary">
          <div className="font-medium text-tx-primary">{t("purge.noSessionTitle")}</div>
          <p className="mt-0.5">{t("purge.noSessionHint")}</p>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-danger/35 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* Master session switch */}
      <div className="rounded-xl border-[0.5px] border-bd-strong bg-surface p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-tx-primary">{t("purge.masterToggle")}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-medium ${
                  enabled ? "bg-success-bg text-success" : "bg-hover text-tx-muted"
                }`}
              >
                {enabled ? t("purge.statusActive") : t("purge.statusOff")}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-tx-tertiary">{t("purge.masterToggleDesc")}</p>
          </div>
          <ToggleSwitch
            checked={enabled}
            disabled={disabled}
            ariaLabel={t("purge.masterToggle")}
            onChange={(checked) => void applyPatch({ enabled: checked })}
          />
        </div>
      </div>

      {/* Composition mode */}
      <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-2">
        <div className="text-[11px] font-medium text-tx-secondary">{t("purge.modeTitle")}</div>
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-canvas p-1 border-[0.5px] border-bd-subtle">
          {MODE_OPTIONS.map((option) => {
            const active = mode === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => void applyPatch({ mode: option.value })}
                className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? "bg-surface text-tx-primary shadow-sm border-[0.5px] border-bd-strong"
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {active && <Check className="h-3 w-3" />}
                <span>{t(option.labelKey)}</span>
              </button>
            );
          })}
        </div>
        <p className="text-[11px] leading-relaxed text-tx-tertiary">{t(activeMode.descKey)}</p>
      </div>

      {/* Embedded prompt facts: always the full persona, no custom source */}
      <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-tx-primary">{t("purge.promptTitle")}</span>
          <span className="rounded bg-hover px-1.5 py-0.5 font-mono text-[10.5px] text-tx-secondary tabular-nums">
            {t("purge.promptChars", { chars: overview?.personaChars ?? 0 })}
          </span>
        </div>
        <p className="text-[11px] leading-relaxed text-tx-tertiary">{t("purge.promptNote")}</p>
        <p className="text-[11px] leading-relaxed text-tx-tertiary">{t("purge.modeNote")}</p>
      </div>

      {enabled && (
        <div className="flex items-start gap-1.5 rounded-xl border-[0.5px] border-warning/35 bg-warning-bg px-3 py-2.5 text-[11px] leading-relaxed text-tx-secondary">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
          <span>{t("purge.activeHint")}</span>
        </div>
      )}

      <div className="px-1 text-[10.5px] text-tx-muted">{t("purge.storageNote")}</div>
    </div>
  );
};
