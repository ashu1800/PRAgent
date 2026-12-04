import React, { useCallback, useEffect, useState } from "react";
import { Clock, Eye, Play, Plus, Pause, ShieldCheck, Trash2 } from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useConfigStore } from "@/stores/useConfigStore";
import { appConfirm } from "@/components/ui/AppDialog";
import type {
  MandateScope,
  RuleMode,
  ScheduleActivityView,
  ScheduleTaskView,
} from "@/types/ipc";

interface ScheduleSettingsProps {
  cwd?: string;
  onDirtyChange?: (dirty: boolean) => void;
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: MandateScope; labelKey: "settings.scheduleScopeNoTools" | "settings.scheduleScopeReadOnly" | "settings.scheduleScopeWorkspaceWrite" | "settings.scheduleScopeWorkspaceFull" }> = [
  { value: "noTools", labelKey: "settings.scheduleScopeNoTools" },
  { value: "readOnly", labelKey: "settings.scheduleScopeReadOnly" },
  { value: "workspaceWrite", labelKey: "settings.scheduleScopeWorkspaceWrite" },
  { value: "workspaceFull", labelKey: "settings.scheduleScopeWorkspaceFull" },
];

export const ScheduleSettings: React.FC<ScheduleSettingsProps> = ({ cwd, onDirtyChange }) => {
  const { locale, t } = useI18n();
  const bundle = useConfigStore((s) => s.bundle);
  const resolvedProviders = bundle?.resolvedProviders ?? [];

  const [tasks, setTasks] = useState<ScheduleTaskView[]>([]);
  const [activity, setActivity] = useState<ScheduleActivityView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);

  const defaultProvider =
    bundle?.effectiveSettings.defaultProvider || resolvedProviders[0]?.id || "";
  const defaultModel =
    bundle?.effectiveSettings.defaultModel ||
    resolvedProviders.find((p) => p.id === defaultProvider)?.models[0]?.id ||
    resolvedProviders[0]?.models[0]?.id ||
    "";

  const [name, setName] = useState("");
  const [intervalMinutes, setIntervalMinutes] = useState("60");
  const [routeKey, setRouteKey] = useState(
    defaultProvider && defaultModel ? `${defaultProvider}\t${defaultModel}` : ""
  );
  const [scope, setScope] = useState<MandateScope>("readOnly");
  const [mode, setMode] = useState<RuleMode>("observe");
  const [prompt, setPrompt] = useState("");

  useEffect(() => {
    const valid = resolvedProviders.some((p) =>
      p.models.some((m) => `${m.provider}\t${m.id}` === routeKey)
    );
    if ((!routeKey || !valid) && defaultProvider && defaultModel) {
      setRouteKey(`${defaultProvider}\t${defaultModel}`);
    } else if (!valid && routeKey) {
      setRouteKey("");
    }
  }, [defaultModel, defaultProvider, resolvedProviders, routeKey]);

  useEffect(() => {
    const dirty = showForm && Boolean(name.trim() || prompt.trim() || intervalMinutes.trim() !== "60");
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [showForm, name, prompt, intervalMinutes, onDirtyChange]);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const snap = await api.scheduleList();
      setTasks(snap.tasks);
      setActivity(snap.activity);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!cwd?.trim()) {
      setError(t("settings.scheduleNeedsWorkspace"));
      return;
    }
    const sep = routeKey.indexOf("\t");
    if (sep <= 0) {
      setError(t("settings.scheduleNeedsModel"));
      return;
    }
    const provider = routeKey.slice(0, sep);
    const model = routeKey.slice(sep + 1);
    const parsedMins = Number(intervalMinutes.trim());
    if (!Number.isFinite(parsedMins) || parsedMins < 5 || parsedMins > 43200) {
      setError(t("settings.scheduleIntervalInvalid"));
      return;
    }
    const mins = Math.round(parsedMins);
    setBusyId("creating");
    setError(null);
    try {
      await api.scheduleCreate({
        name: name.trim(),
        cwd,
        intervalMinutes: mins,
        provider,
        model,
        prompt: prompt.trim(),
        scope,
        mode,
      });
      setName("");
      setPrompt("");
      setShowForm(false);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleMode = async (task: ScheduleTaskView) => {
    const nextMode: RuleMode = task.mode === "observe" ? "enforce" : "observe";
    if (nextMode === "enforce") {
      const ok = await appConfirm({
        title: t("settings.schedulePromoteTitle"),
        message: t("settings.schedulePromoteConfirm", { name: task.name, scope: task.scope }),
        confirmLabel: t("settings.schedulePromoteBtn"),
      });
      if (!ok) return;
    }
    setBusyId(task.id);
    setError(null);
    try {
      await api.scheduleSetMode(task.id, nextMode);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleEnabled = async (task: ScheduleTaskView) => {
    setBusyId(task.id);
    setError(null);
    try {
      await api.scheduleSetEnabled(task.id, !task.enabled);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (task: ScheduleTaskView) => {
    setBusyId(task.id);
    setError(null);
    try {
      await api.scheduleRunNow(task.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (task: ScheduleTaskView) => {
    const ok = await appConfirm({
      title: t("settings.scheduleDelete"),
      message: task.name,
      destructive: true,
    });
    if (!ok) return;
    setBusyId(task.id);
    setError(null);
    try {
      await api.scheduleDelete(task.id);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const scopeLabel = (val?: MandateScope | null) => {
    const match = SCOPE_OPTIONS.find((o) => o.value === val);
    return match ? t(match.labelKey) : String(val ?? "noTools");
  };

  return (
    <section
      aria-labelledby="schedule-rules-heading"
      className="rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="schedule-rules-heading" className="text-[14px] font-semibold text-tx-primary">
            {t("settings.scheduleTitle")}
          </h3>
          <p className="mt-0.5 text-[11.5px] text-tx-muted">
            {t("settings.scheduleDesc")}
          </p>
        </div>
        <button
          type="button"
          aria-expanded={showForm}
          onClick={() => {
            setError(null);
            setShowForm((v) => {
              if (v) {
                setName("");
                setPrompt("");
                setIntervalMinutes("60");
              }
              return !v;
            });
          }}
          className="inline-flex shrink-0 items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-2.5 py-1 text-xs font-medium text-tx-primary hover:bg-hover cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          <span>{t("settings.scheduleAddBtn")}</span>
        </button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          {error}
        </div>
      )}

      {showForm && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="space-y-2.5 rounded-xl border border-bd-subtle bg-canvas p-3"
        >
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="space-y-1 text-xs">
              <span className="text-tx-secondary">{t("settings.scheduleNameLabel")}</span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("settings.scheduleNamePlaceholder")}
                className="w-full rounded-lg border border-bd-subtle bg-composer px-2.5 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
              />
            </label>
            <label className="space-y-1 text-xs">
              <span className="text-tx-secondary">{t("settings.scheduleIntervalLabel")}</span>
              <input
                type="number"
                min={5}
                max={43200}
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(e.target.value)}
                className="w-full rounded-lg border border-bd-subtle bg-composer px-2.5 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="space-y-1 text-xs">
              <span className="text-tx-secondary">{t("settings.scheduleModelLabel")}</span>
              <select
                value={routeKey}
                onChange={(e) => setRouteKey(e.target.value)}
                className="w-full rounded-lg border border-bd-subtle bg-composer px-2 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
              >
                {resolvedProviders.map((provider) => (
                  <optgroup key={provider.id} label={provider.name}>
                    {provider.models.map((m) => (
                      <option key={`${m.provider}/${m.id}`} value={`${m.provider}\t${m.id}`}>
                        {m.name || m.id}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs">
              <span className="text-tx-secondary">{t("settings.scheduleScopeLabel")}</span>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as MandateScope)}
                className="w-full rounded-lg border border-bd-subtle bg-composer px-2 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
              >
                {SCOPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.labelKey)}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1 text-xs">
              <span className="text-tx-secondary">{t("settings.scheduleModeLabel")}</span>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value as RuleMode)}
                className="w-full rounded-lg border border-bd-subtle bg-composer px-2 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
              >
                <option value="observe">{t("settings.scheduleModeObserve")}</option>
                <option value="enforce">{t("settings.scheduleModeEnforce")}</option>
              </select>
            </label>
          </div>

          <label className="block space-y-1 text-xs">
            <span className="text-tx-secondary">{t("settings.schedulePromptLabel")}</span>
            <textarea
              required
              rows={3}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder={t("settings.schedulePromptPlaceholder")}
              className="w-full rounded-lg border border-bd-subtle bg-composer px-2.5 py-1.5 text-xs text-tx-primary outline-none focus:border-accent"
            />
          </label>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                setShowForm(false);
                setName("");
                setPrompt("");
                setIntervalMinutes("60");
                setError(null);
              }}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1 text-xs text-tx-secondary hover:bg-hover cursor-pointer"
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              disabled={busyId === "creating" || !name.trim() || !prompt.trim()}
              className="rounded-[var(--ui-radius-pill)] bg-accent px-3 py-1 text-xs font-medium text-white disabled:opacity-50 cursor-pointer"
            >
              {t("settings.scheduleSaveBtn")}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="text-xs text-tx-muted">{t("files.loading")}</div>
      ) : tasks.length === 0 ? (
        <div className="text-xs text-tx-muted">{t("settings.scheduleEmpty")}</div>
      ) : (
        <div className="space-y-2">
          {tasks.map((task) => {
            const busy = busyId === task.id || busyId === "creating";
            const isObserve = task.mode === "observe";
            return (
              <div
                key={task.id}
                className="rounded-xl border border-bd-subtle bg-canvas p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[13px] font-medium text-tx-primary truncate">
                        {task.name}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                          isObserve
                            ? "bg-accent-subtle text-accent"
                            : "bg-warning/15 text-warning"
                        }`}
                      >
                        {isObserve ? <Eye className="h-3 w-3" /> : <ShieldCheck className="h-3 w-3" />}
                        {isObserve
                          ? t("settings.scheduleModeObserve")
                          : t("settings.scheduleModeEnforce")}
                      </span>
                      <span className="rounded-full border border-bd-subtle px-2 py-0.5 text-[10.5px] text-tx-secondary">
                        {scopeLabel(task.scope)} · v{task.policyVersion}
                      </span>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-tx-muted">
                      <span className="inline-flex items-center gap-1">
                        <Clock className="h-3 w-3" />
                        {t("settings.scheduleEveryMinutes", { minutes: task.intervalMinutes })}
                      </span>
                      <span>·</span>
                      <span className="truncate">{task.provider}/{task.model}</span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRunNow(task)}
                      className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-tx-primary hover:bg-hover disabled:opacity-50 cursor-pointer"
                    >
                      <Play className="h-3 w-3" />
                      <span>{t("settings.scheduleRunNow")}</span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleMode(task)}
                      className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-tx-primary hover:bg-hover disabled:opacity-50 cursor-pointer"
                    >
                      <span>
                        {isObserve
                          ? t("settings.schedulePromoteBtn")
                          : t("settings.scheduleDemoteBtn")}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleToggleEnabled(task)}
                      aria-label={task.enabled ? t("settings.schedulePause") : t("settings.scheduleResume")}
                      className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover disabled:opacity-50 cursor-pointer"
                    >
                      {task.enabled ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(task)}
                      aria-label={t("settings.scheduleDelete")}
                      className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-danger hover:bg-danger/10 disabled:opacity-50 cursor-pointer"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {activity.length > 0 && (
        <div className="space-y-1.5 pt-1 border-t border-bd-subtle">
          <div className="text-[11.5px] font-medium text-tx-secondary">
            {t("settings.scheduleRecentObservations")}
          </div>
          <div className="max-h-48 space-y-1.5 overflow-y-auto">
            {activity.slice(0, 8).map((item, idx) => (
              <div
                key={`${item.taskId}-${item.scheduledAt ?? idx}`}
                className="rounded-lg border border-bd-subtle bg-canvas px-2.5 py-2 text-[11.5px] space-y-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-tx-primary truncate">
                    {item.taskName} · {item.mode ?? "enforce"} ({item.status})
                  </span>
                  {item.scheduledAt && (
                    <span className="shrink-0 text-[10.5px] text-tx-muted tabular-nums">
                      {new Date(item.scheduledAt).toLocaleString(locale)}
                    </span>
                  )}
                </div>
                {item.observation && (
                  <div className="text-tx-secondary space-y-0.5">
                    <div>
                      <span className="font-medium text-accent">
                        {item.observation.wouldAct
                          ? t("settings.scheduleWouldActYes")
                          : t("settings.scheduleWouldActNo")}
                        :
                      </span>{" "}
                      {item.observation.summary}
                    </div>
                    {item.observation.proposedTools.length > 0 && (
                      <div className="text-[10.5px] text-tx-muted">
                        {t("settings.scheduleProposedTools")}:{" "}
                        {item.observation.proposedTools.join(", ")}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
