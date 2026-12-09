import React, { useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { SettingsPageHeader } from "./SettingsPageHeader";
import { ToggleSwitch } from "@/components/ui/FormControls";
import {
  DEFAULT_PROGRESS_EVERY_STEPS,
  DEFAULT_PROGRESS_GATE_MESSAGE,
  DEFAULT_PROGRESS_REMINDER,
  DEFAULT_PROGRESS_TEXT,
  effectiveEverySteps,
  effectiveGateMessage,
  effectiveReminder,
  effectiveText,
} from "@/lib/progressRules";
import type { ProgressRulesSettings as ProgressRulesSettingsType } from "@/types/ipc";

/**
 * Settings for the progress-discipline bundle: prompt section, silent-step
 * reminder, and the optional hard gate. Every field is written through the same
 * global settings patch used by the Timeline section.
 */
export const ProgressRulesSettings: React.FC = () => {
  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const { t } = useI18n();

  const saved: ProgressRulesSettingsType = bundle?.globalSettings?.progressRules ?? {};
  const enabled = saved.enabled ?? true;
  const nudge = saved.nudge ?? true;
  const failOnSilent = saved.failOnSilent ?? false;

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepsDraft, setStepsDraft] = useState(String(effectiveEverySteps(saved)));
  const [textDraft, setTextDraft] = useState(saved.text ?? DEFAULT_PROGRESS_TEXT);
  const [reminderDraft, setReminderDraft] = useState(saved.reminder ?? DEFAULT_PROGRESS_REMINDER);
  const [gateDraft, setGateDraft] = useState(saved.gateMessage ?? DEFAULT_PROGRESS_GATE_MESSAGE);
  // Serializes remote writes: a blur (which commits the draft) followed by a
  // "reset to default" click would otherwise race on the same stale snapshot and
  // whichever request lands last would win.
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    setStepsDraft(String(effectiveEverySteps(saved)));
  }, [saved.everySteps]);
  useEffect(() => {
    setTextDraft(saved.text ?? DEFAULT_PROGRESS_TEXT);
  }, [saved.text]);
  useEffect(() => {
    setReminderDraft(saved.reminder ?? DEFAULT_PROGRESS_REMINDER);
  }, [saved.reminder]);
  useEffect(() => {
    setGateDraft(saved.gateMessage ?? DEFAULT_PROGRESS_GATE_MESSAGE);
  }, [saved.gateMessage]);

  const patch = (next: Partial<ProgressRulesSettingsType>) => {
    const run = writeQueueRef.current.then(async () => {
      setSaving(true);
      setError(null);
      try {
        const fresh = useConfigStore.getState().bundle?.globalSettings ?? {};
        await saveSettings(
          {
            ...fresh,
            progressRules: {
              ...(fresh.progressRules ?? {}),
              ...next,
            },
          },
          "global",
          cwd || undefined
        );
      } catch (err) {
        setError(String(err));
      } finally {
        setSaving(false);
      }
    });
    writeQueueRef.current = run.catch(() => {});
    return run;
  };

  const commitSteps = () => {
    const parsed = Number.parseInt(stepsDraft.trim(), 10);
    const value = Number.isFinite(parsed) ? Math.min(50, Math.max(1, parsed)) : DEFAULT_PROGRESS_EVERY_STEPS;
    setStepsDraft(String(value));
    if (value !== effectiveEverySteps(saved)) void patch({ everySteps: value });
  };

  const resetText = () => {
    setTextDraft(DEFAULT_PROGRESS_TEXT);
    void patch({ text: undefined });
  };
  const resetReminder = () => {
    setReminderDraft(DEFAULT_PROGRESS_REMINDER);
    void patch({ reminder: undefined });
  };
  const resetGate = () => {
    setGateDraft(DEFAULT_PROGRESS_GATE_MESSAGE);
    void patch({ gateMessage: undefined });
  };

  const textareaClass =
    "w-full rounded-xl border border-bd-subtle bg-composer p-2.5 text-[12px] text-tx-primary focus:border-accent focus:outline-none disabled:opacity-50";

  const resetButton = (onClick: () => void) => (
    <button
      type="button"
      disabled={saving}
      onClick={onClick}
      className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
    >
      <RotateCcw className="h-3 w-3" />
      <span>{t("progressRules.reset")}</span>
    </button>
  );

  return (
    <div className="max-w-[640px] space-y-6 text-[13px]">
      <SettingsPageHeader
        title={t("progressRules.title")}
        description={t("progressRules.desc")}
      />

      {error && (
        <div role="alert" className="rounded-xl bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      <section className="divide-y divide-bd-subtle overflow-hidden rounded-[12px] border border-bd-subtle bg-surface px-4">
        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("progressRules.enabled")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("progressRules.enabledHint")}</div>
          </div>
          <ToggleSwitch
            disabled={saving}
            checked={enabled}
            onChange={(checked) => void patch({ enabled: checked })}
          />
        </label>

        <div className="flex items-center justify-between gap-4 py-3">
          <div>
            <div className="font-medium text-tx-primary">{t("progressRules.everySteps")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("progressRules.everyStepsHint")}</div>
          </div>
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              min={1}
              max={50}
              disabled={saving || !enabled}
              aria-label={t("progressRules.everySteps")}
              value={stepsDraft}
              onChange={(e) => setStepsDraft(e.target.value)}
              onBlur={commitSteps}
              className="w-20 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary focus:border-accent focus:outline-none disabled:opacity-50"
            />
            <span className="text-[11.5px] text-tx-muted">{t("progressRules.stepsUnit")}</span>
          </div>
        </div>

        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("progressRules.nudge")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("progressRules.nudgeHint")}</div>
          </div>
          <ToggleSwitch
            disabled={saving || !enabled}
            checked={nudge}
            onChange={(checked) => void patch({ nudge: checked })}
          />
        </label>

        <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
          <div>
            <div className="font-medium text-tx-primary">{t("progressRules.gate")}</div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">{t("progressRules.gateHint")}</div>
          </div>
          <ToggleSwitch
            disabled={saving || !enabled}
            checked={failOnSilent}
            onChange={(checked) => void patch({ failOnSilent: checked })}
          />
        </label>
      </section>

      <p className="text-[11.5px] text-tx-muted">{t("progressRules.promptNote")}</p>

      <section className="space-y-5">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-tx-primary">{t("progressRules.text")}</div>
              <div className="text-[11.5px] text-tx-muted">{t("progressRules.textHint")}</div>
            </div>
            {resetButton(resetText)}
          </div>
          <textarea
            rows={7}
            disabled={saving}
            aria-label={t("progressRules.text")}
            value={textDraft}
            onChange={(e) => setTextDraft(e.target.value)}
            onBlur={() => {
              const trimmed = textDraft.trim();
              if (trimmed !== effectiveText(saved)) void patch({ text: trimmed });
            }}
            className={textareaClass}
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-tx-primary">{t("progressRules.reminder")}</div>
              <div className="text-[11.5px] text-tx-muted">{t("progressRules.reminderHint")}</div>
            </div>
            {resetButton(resetReminder)}
          </div>
          <textarea
            rows={4}
            disabled={saving || !nudge}
            aria-label={t("progressRules.reminder")}
            value={reminderDraft}
            onChange={(e) => setReminderDraft(e.target.value)}
            onBlur={() => {
              const trimmed = reminderDraft.trim();
              if (trimmed !== effectiveReminder(saved)) void patch({ reminder: trimmed });
            }}
            className={textareaClass}
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <div>
              <div className="font-medium text-tx-primary">{t("progressRules.gateMessage")}</div>
              <div className="text-[11.5px] text-tx-muted">{t("progressRules.gateMessageHint")}</div>
            </div>
            {resetButton(resetGate)}
          </div>
          <textarea
            rows={4}
            disabled={saving || !failOnSilent}
            aria-label={t("progressRules.gateMessage")}
            value={gateDraft}
            onChange={(e) => setGateDraft(e.target.value)}
            onBlur={() => {
              const trimmed = gateDraft.trim();
              if (trimmed !== effectiveGateMessage(saved)) void patch({ gateMessage: trimmed });
            }}
            className={textareaClass}
          />
        </div>
      </section>
    </div>
  );
};
