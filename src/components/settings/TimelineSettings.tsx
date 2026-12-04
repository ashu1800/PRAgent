import React, { useEffect, useRef, useState } from "react";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Tooltip } from "@/components/ui/Tooltip";
import {
  DEFAULT_REPORT_CADENCE,
  DEFAULT_SUMMARY_PROMPT,
  DEFAULT_TASK_PROMPT,
  TIMELINE_MINUTE_MS,
  formatTimelinePeriod,
  reportPeriods,
  validReportPeriods,
} from "@/lib/timeline";
import type { TimelineLanguage, TimelineSettings as TimelineSettingsType } from "@/types/ipc";

const LANGUAGE_OPTIONS: ReadonlyArray<{ value: TimelineLanguage; labelKey?: "tl.followAppLanguage" | "tl.followChatLanguage"; fixedLabel?: string }> = [
  { value: "ui", labelKey: "tl.followAppLanguage" },
  { value: "chat", labelKey: "tl.followChatLanguage" },
  { value: "zh-CN", fixedLabel: "简体中文" },
  { value: "en", fixedLabel: "English" },
  { value: "ja", fixedLabel: "日本語" },
  { value: "es", fixedLabel: "Español" },
  { value: "fr", fixedLabel: "Français" },
  { value: "de", fixedLabel: "Deutsch" },
  { value: "ru", fixedLabel: "Русский" },
  { value: "pt", fixedLabel: "Português (Brasil)" },
];

export const TimelineSettings: React.FC = () => {
  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { t } = useI18n();

  const globalSettings = bundle?.globalSettings ?? {};
  const saved: TimelineSettingsType = globalSettings.timeline ?? {};

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reminderDraft, setReminderDraft] = useState(
    String(saved.reminderIterations ?? 24)
  );
  const [taskPromptDraft, setTaskPromptDraft] = useState(
    saved.taskPrompt ?? DEFAULT_TASK_PROMPT
  );
  const [summaryPromptDraft, setSummaryPromptDraft] = useState(
    saved.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT
  );
  const [levelPromptsDraft, setLevelPromptsDraft] = useState<string[]>(
    saved.levelPrompts ?? []
  );
  const [intervalDraft, setIntervalDraft] = useState(
    saved.intervalMs ?? DEFAULT_REPORT_CADENCE.intervalMs
  );
  const [factorsDraft, setFactorsDraft] = useState<number[]>(
    saved.rollupFactors ?? [...DEFAULT_REPORT_CADENCE.rollupFactors]
  );
  const [cadenceText, setCadenceText] = useState<Record<number, string>>({});
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);

  useEffect(() => {
    setReminderDraft(String(saved.reminderIterations ?? 24));
  }, [saved.reminderIterations]);

  useEffect(() => {
    setTaskPromptDraft(saved.taskPrompt ?? DEFAULT_TASK_PROMPT);
  }, [saved.taskPrompt]);

  useEffect(() => {
    setSummaryPromptDraft(saved.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT);
  }, [saved.summaryPrompt]);

  const savedLevelPromptsKey = JSON.stringify(saved.levelPrompts ?? []);
  useEffect(() => {
    setLevelPromptsDraft(saved.levelPrompts ?? []);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedLevelPromptsKey]);

  const savedCadenceKey = JSON.stringify([saved.intervalMs ?? null, saved.rollupFactors ?? null]);
  useEffect(() => {
    const cur: TimelineSettingsType = bundle?.globalSettings?.timeline ?? {};
    setIntervalDraft(cur.intervalMs ?? DEFAULT_REPORT_CADENCE.intervalMs);
    setFactorsDraft(cur.rollupFactors ?? [...DEFAULT_REPORT_CADENCE.rollupFactors]);
    setCadenceText({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedCadenceKey]);

  useEffect(() => {
    const savedLevels = saved.levelPrompts ?? [];
    const levelsDirty =
      levelPromptsDraft.length !== savedLevels.length ||
      levelPromptsDraft.some((val, idx) => (val ?? "") !== (savedLevels[idx] ?? ""));
    const dirty =
      reminderDraft.trim() !== String(saved.reminderIterations ?? 24) ||
      taskPromptDraft.trim() !== (saved.taskPrompt ?? DEFAULT_TASK_PROMPT).trim() ||
      summaryPromptDraft.trim() !== (saved.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT).trim() ||
      Object.keys(cadenceText).length > 0 ||
      levelsDirty;
    setSettingsDirty(dirty);
    return () => setSettingsDirty(false);
  }, [
    reminderDraft,
    taskPromptDraft,
    summaryPromptDraft,
    levelPromptsDraft,
    cadenceText,
    saved.reminderIterations,
    saved.taskPrompt,
    saved.summaryPrompt,
    saved.levelPrompts,
    setSettingsDirty,
  ]);

  const patchTimeline = (patch: Partial<TimelineSettingsType>) => {
    const run = writeQueueRef.current.then(async () => {
      setSaving(true);
      setError(null);
      try {
        const fresh = useConfigStore.getState().bundle?.globalSettings ?? {};
        const next = {
          ...fresh,
          timeline: {
            ...(fresh.timeline ?? {}),
            ...patch,
          },
        };
        await saveSettings(next, "global", cwd || undefined);
      } catch (err) {
        setError(String(err));
      } finally {
        setSaving(false);
      }
    });
    writeQueueRef.current = run.catch(() => {});
    return run;
  };

  const periods = reportPeriods({ intervalMs: intervalDraft, rollupFactors: factorsDraft });
  const cadenceValid = validReportPeriods(periods);

  const commitCadence = async (nextInterval: number, nextFactors: number[]) => {
    const nextPeriods = reportPeriods({ intervalMs: nextInterval, rollupFactors: nextFactors });
    if (!validReportPeriods(nextPeriods)) {
      setError(t("tl.invalidSettings"));
      return;
    }
    await patchTimeline({ intervalMs: nextInterval, rollupFactors: nextFactors });
  };

  const removeLevel = async (idx: number) => {
    const nextFactors = factorsDraft.filter((_, fi) => fi !== idx - 1);
    const nextLvlPrompts = levelPromptsDraft.filter((_, pi) => pi !== idx);
    const nextPeriods = reportPeriods({ intervalMs: intervalDraft, rollupFactors: nextFactors });
    if (!validReportPeriods(nextPeriods)) {
      setError(t("tl.invalidSettings"));
      return;
    }
    setFactorsDraft(nextFactors);
    setLevelPromptsDraft(nextLvlPrompts);
    // Single write: two concurrent patchTimeline calls would both read the same stale
    // bundle and the second save would revert the first one's rollupFactors.
    await patchTimeline({
      intervalMs: intervalDraft,
      rollupFactors: nextFactors,
      levelPrompts: nextLvlPrompts,
    });
  };

  return (
    <div className="max-w-[640px] space-y-6 text-[13px]">
      <div>
        <h3 className="text-[14px] font-semibold text-tx-primary">{t("tl.settings")}</h3>
        <p className="mt-0.5 text-[12px] text-tx-muted">{t("tl.guide")}</p>
      </div>

      {error && (
        <div role="alert" className="rounded-xl bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* Enable + Progress display */}
      <section className="divide-y divide-bd-subtle border-y border-bd-subtle">
        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.enabledTitle")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.enabledDesc")}</div>
          </div>
          <ToggleSwitch
            disabled={saving}
            checked={saved.enabled ?? true}
            onChange={(checked) => void patchTimeline({ enabled: checked })}
          />
        </label>

        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.autoOpenSidebar")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.autoOpenSidebarHint")}</div>
          </div>
          <ToggleSwitch
            disabled={saving}
            checked={saved.autoOpenSidebar ?? false}
            onChange={(checked) => void patchTimeline({ autoOpenSidebar: checked })}
          />
        </label>

        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.segmentedProgress")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.segmentedProgressHint")}</div>
          </div>
          <ToggleSwitch
            disabled={saving}
            checked={saved.segmentedProgress ?? true}
            onChange={(checked) => void patchTimeline({ segmentedProgress: checked })}
          />
        </label>

        <div className="flex items-center justify-between gap-4 py-3">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.progressDecimals")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.progressDecimalsHint")}</div>
          </div>
          <div className="inline-flex rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-0.5">
            {([0, 1, 2, 3] as const).map((dec) => (
              <button
                key={dec}
                type="button"
                disabled={saving}
                aria-pressed={(saved.progressDecimals ?? 2) === dec}
                onClick={() => void patchTimeline({ progressDecimals: dec })}
                className={`rounded-[5px] px-2.5 py-1 font-mono text-[11.5px] cursor-pointer ${
                  (saved.progressDecimals ?? 2) === dec
                    ? "bg-active font-medium text-tx-primary"
                    : "text-tx-secondary hover:text-tx-primary"
                }`}
              >
                {dec}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center justify-between gap-4 py-3">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.language")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.languageHint")}</div>
          </div>
          <select
            disabled={saving}
            aria-label={t("tl.language")}
            value={saved.language ?? "ui"}
            onChange={(e) =>
              void patchTimeline({ language: e.target.value as TimelineLanguage })
            }
            className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary focus:border-accent focus:outline-none"
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.labelKey ? t(opt.labelKey) : opt.fixedLabel}
              </option>
            ))}
          </select>
        </div>
      </section>

      {/* Task Tracking */}
      <section className="space-y-3">
        <h4 className="text-[13px] font-semibold text-tx-primary">{t("tl.taskTracking")}</h4>

        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="font-medium text-tx-primary">{t("tl.reminderIterations")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.reminderHint")}</div>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              min={1}
              disabled={saving}
              aria-label={t("tl.reminderIterations")}
              value={reminderDraft}
              onChange={(e) => setReminderDraft(e.target.value)}
              onBlur={() => {
                const n = Number.parseInt(reminderDraft.trim(), 10);
                const val = Number.isFinite(n) && n >= 1 ? n : 24;
                setReminderDraft(String(val));
                if (val !== (saved.reminderIterations ?? 24)) {
                  void patchTimeline({ reminderIterations: val });
                }
              }}
              className="w-20 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary focus:border-accent focus:outline-none"
            />
            <span className="text-[11.5px] text-tx-muted">{t("tl.iterations")}</span>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-tx-primary">{t("tl.taskPrompt")}</div>
              <div className="text-[11.5px] text-tx-muted">{t("tl.taskPromptHint")}</div>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setTaskPromptDraft(DEFAULT_TASK_PROMPT);
                void patchTimeline({ taskPrompt: DEFAULT_TASK_PROMPT });
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("tl.resetPrompt")}</span>
            </button>
          </div>
          <textarea
            rows={3}
            disabled={saving}
            aria-label={t("tl.taskPrompt")}
            value={taskPromptDraft}
            onChange={(e) => setTaskPromptDraft(e.target.value)}
            onBlur={() => {
              const trimmed = taskPromptDraft.trim();
              if (trimmed !== (saved.taskPrompt ?? DEFAULT_TASK_PROMPT)) {
                void patchTimeline({ taskPrompt: trimmed || DEFAULT_TASK_PROMPT });
              }
            }}
            className="w-full rounded-xl border border-bd-subtle bg-composer p-2.5 text-[12px] text-tx-primary focus:border-accent focus:outline-none"
          />
        </div>
      </section>

      {/* Timed Reports */}
      <section className="space-y-3 border-t border-bd-subtle pt-4">
        <div className="flex items-center justify-between gap-4">
          <div>
            <h4 className="text-[13px] font-semibold text-tx-primary">{t("tl.progressReports")}</h4>
            <p className="mt-0.5 text-[11.5px] text-tx-muted">{t("tl.reportsEnabledHint")}</p>
          </div>
          <ToggleSwitch
            disabled={saving}
            checked={saved.reportsEnabled ?? true}
            onChange={(checked) => void patchTimeline({ reportsEnabled: checked })}
          />
        </div>

        <div className="space-y-2 rounded-xl border border-bd-subtle bg-surface/40 p-3">
          <div className="flex items-center justify-between">
            <div>
              <div className="text-[12px] font-medium text-tx-primary">{t("tl.hierarchy")}</div>
              <div className="text-[11px] text-tx-muted">{t("tl.hierarchyHint")}</div>
            </div>
            {periods.length < 5 && (
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  const nextFactors = [...factorsDraft, 4];
                  setFactorsDraft(nextFactors);
                  void commitCadence(intervalDraft, nextFactors);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-bd-subtle bg-surface px-2 py-1 text-[11px] font-medium text-tx-primary hover:bg-hover disabled:opacity-50 cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                <span>{t("tl.addLevel")}</span>
              </button>
            )}
          </div>

          <div className="space-y-2 pt-1">
            {periods.map((periodMs, idx) => {
              const inHours = periodMs >= 3_600_000 && periodMs % 3_600_000 === 0;
              const unitSize = inHours ? 3_600_000 : TIMELINE_MINUTE_MS;
              const displayVal = Math.max(1, Math.round(periodMs / unitSize));

              return (
                <div
                  key={idx}
                  className="rounded-lg border border-bd-subtle bg-canvas/70 p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11.5px] font-medium text-tx-primary">
                      {t("tl.level")} {idx + 1} · {formatTimelinePeriod(periodMs)}
                    </span>

                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        inputMode="numeric"
                        disabled={saving}
                        aria-label={`${t("tl.level")} ${idx + 1}`}
                        value={cadenceText[idx] ?? String(displayVal)}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setCadenceText((prev) => ({ ...prev, [idx]: raw }));
                          const parsed = Number.parseInt(raw, 10);
                          if (!Number.isFinite(parsed) || parsed < 1) return;
                          const targetMs = parsed * unitSize;
                          if (idx === 0) {
                            setIntervalDraft(targetMs);
                          } else {
                            const prevMs = periods[idx - 1] ?? TIMELINE_MINUTE_MS;
                            const nextFactors = [...factorsDraft];
                            nextFactors[idx - 1] = Math.max(1.01, targetMs / prevMs);
                            setFactorsDraft(nextFactors);
                          }
                        }}
                        onBlur={() => {
                          const raw = cadenceText[idx];
                          setCadenceText((prev) => {
                            const copy = { ...prev };
                            delete copy[idx];
                            return copy;
                          });
                          if (raw === undefined) return;
                          const parsed = Number.parseInt(raw, 10);
                          if (!Number.isFinite(parsed) || parsed < 1) {
                            setIntervalDraft(saved.intervalMs ?? DEFAULT_REPORT_CADENCE.intervalMs);
                            setFactorsDraft(saved.rollupFactors ?? [...DEFAULT_REPORT_CADENCE.rollupFactors]);
                            return;
                          }
                          void commitCadence(intervalDraft, factorsDraft);
                        }}
                        className="w-20 rounded-lg border border-bd-subtle bg-composer px-2 py-1 text-right font-mono text-[11.5px] text-tx-primary focus:border-accent focus:outline-none"
                      />
                      <span className="text-[11px] text-tx-muted">
                        {inHours ? t("tl.hours") : t("tl.minutes")}
                      </span>
                      {idx > 0 && (
                        <Tooltip content={t("tl.removeLevel")}>
                          <button
                            type="button"
                            disabled={saving}
                            aria-label={t("tl.removeLevel")}
                            onClick={() => void removeLevel(idx)}
                            className="rounded p-1 text-tx-muted hover:bg-danger-bg hover:text-danger disabled:opacity-45 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </Tooltip>
                      )}
                    </div>
                  </div>

                  <input
                    type="text"
                    disabled={saving}
                    aria-label={`${t("tl.level")} ${idx + 1} ${t("tl.levelPromptPlaceholder")}`}
                    value={levelPromptsDraft[idx] ?? ""}
                    placeholder={t("tl.levelPromptPlaceholder")}
                    onChange={(e) => {
                      const next = Array.from({ length: Math.max(levelPromptsDraft.length, idx + 1) }, (_, i) =>
                        i === idx ? e.target.value : (levelPromptsDraft[i] ?? "")
                      );
                      setLevelPromptsDraft(next);
                    }}
                    onBlur={() =>
                      void patchTimeline({
                        levelPrompts: Array.from(
                          { length: Math.max(levelPromptsDraft.length, idx + 1) },
                          (_, i) => levelPromptsDraft[i] ?? ""
                        ),
                      })
                    }
                    className="w-full rounded-lg border border-bd-subtle bg-composer px-2.5 py-1 text-[11.5px] text-tx-primary placeholder:text-tx-muted focus:border-accent focus:outline-none"
                  />
                </div>
              );
            })}
          </div>

          {!cadenceValid && (
            <p className="text-[11px] text-danger">{t("tl.invalidSettings")}</p>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-tx-primary">{t("tl.globalPrompt")}</div>
              <div className="text-[11.5px] text-tx-muted">{t("tl.globalPromptHint")}</div>
            </div>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setSummaryPromptDraft(DEFAULT_SUMMARY_PROMPT);
                void patchTimeline({ summaryPrompt: DEFAULT_SUMMARY_PROMPT });
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
            >
              <RotateCcw className="h-3 w-3" />
              <span>{t("tl.resetPrompt")}</span>
            </button>
          </div>
          <textarea
            rows={3}
            disabled={saving}
            aria-label={t("tl.globalPrompt")}
            value={summaryPromptDraft}
            onChange={(e) => setSummaryPromptDraft(e.target.value)}
            onBlur={() => {
              const trimmed = summaryPromptDraft.trim();
              if (trimmed !== (saved.summaryPrompt ?? DEFAULT_SUMMARY_PROMPT)) {
                void patchTimeline({ summaryPrompt: trimmed || DEFAULT_SUMMARY_PROMPT });
              }
            }}
            className="w-full rounded-xl border border-bd-subtle bg-composer p-2.5 text-[12px] text-tx-primary focus:border-accent focus:outline-none"
          />
        </div>
      </section>
    </div>
  );
};
