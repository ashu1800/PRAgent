import { useEffect, useState, type ReactNode } from "react";
import { Compass, Eye, EyeOff, LoaderCircle, Monitor, ShieldAlert, Square } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import {
  computerToolAction,
  computerUseIssue,
  computerUseModeKey,
  computerUsePhaseKey,
  computerUseReasonKey,
  computerUseRouteLabel,
  isComputerCommand,
  isDesktopComputerUseSupported,
  type ComputerRunInfo,
  type ComputerToolTranslate,
  type ObservingComputerTask,
} from "@/lib/computerTool";
import type { ComputerUseStatusEvent } from "@/types/ipc";

interface ComputerUseStatusProps {
  planMode: boolean;
  run: ComputerRunInfo;
  otherObserving?: Array<ObservingComputerTask & { sessionLabel: string }>;
  /** 浮层窗口使用事件中的会话，而不是当前主窗口会话。 */
  sessionIdOverride?: string | null;
  floating?: boolean;
}

const ISSUE_ICON: Record<string, typeof Monitor> = {
  "computerUse.unavailable.notWindows": Monitor,
  "computerUse.unavailable.planMode": Compass,
};

function StopObservationButton({
  sessionId,
  status,
  t,
}: {
  sessionId: string | null;
  status: ComputerUseStatusEvent;
  t: ComputerToolTranslate;
}) {
  const [stopping, setStopping] = useState(false);

  useEffect(() => {
    if (!status.observing) setStopping(false);
  }, [status.observing]);

  if (!status.observing || status.phase === "ended") return null;
  const label = t(stopping ? "computerUse.stoppingObservation" : "computerUse.stopObservation");

  const stopObservation = async () => {
    if (!sessionId || stopping) return;
    setStopping(true);
    try {
      const stopped = await api.agentStopComputerObservation(sessionId, status.runId, status.taskId);
      // 等待宿主推送 observing=false；只有宿主明确拒绝时才恢复按钮。
      if (!stopped) setStopping(false);
    } catch {
      setStopping(false);
      appToast.error(t("computerUse.stopObservationFailed"));
    }
  };

  return (
    <button
      type="button"
      data-computer-stop-observation="true"
      disabled={stopping}
      aria-label={label}
      onClick={() => void stopObservation()}
      className="inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border border-bd-strong bg-surface px-2 text-[11px] font-medium text-tx-primary transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-wait disabled:opacity-70"
    >
      {stopping ? (
        <LoaderCircle aria-hidden="true" className="size-3 motion-safe:animate-spin" strokeWidth={1.6} />
      ) : (
        <Square aria-hidden="true" className="size-2.5 fill-current" strokeWidth={0} />
      )}
      <span>{label}</span>
    </button>
  );
}

function ModeBadge({ mode, t }: { mode: ComputerUseStatusEvent["mode"]; t: ComputerToolTranslate }) {
  const fast = mode === "fast";
  return (
    <span
      data-computer-mode={mode}
      className={`shrink-0 rounded-full px-1.5 text-[11px] font-medium ${
        fast ? "bg-accent-subtle text-accent-ink" : "bg-surface/80 text-tx-secondary"
      }`}
    >
      {t(computerUseModeKey(mode))}
    </span>
  );
}

function ObservationBadge({
  status,
  t,
}: {
  status: ComputerUseStatusEvent;
  t: ComputerToolTranslate;
}) {
  return (
    <span
      data-computer-observing={status.observing ? "true" : "false"}
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium ${
        status.observing ? "bg-accent-subtle text-accent-ink" : "text-tx-secondary"
      }`}
    >
      {status.observing ? (
        <Eye aria-hidden="true" className="size-3" strokeWidth={1.7} />
      ) : (
        <EyeOff aria-hidden="true" className="size-3" strokeWidth={1.7} />
      )}
      <span>{t(status.observing ? "computerUse.observing.on" : "computerUse.observing.off")}</span>
    </span>
  );
}

function ComputerUseRoute({ status }: { status: ComputerUseStatusEvent }) {
  const route = computerUseRouteLabel(status);
  if (!route) return null;
  return (
    <span
      data-computer-route="true"
      className="min-w-0 max-w-full truncate font-mono text-[11px] text-tx-secondary"
      title={route}
    >
      {route}
    </span>
  );
}

/** Composer 顶部的紧凑薄条：输入 /computer 时说明独立任务与权限，运行时显示任务级路由、阶段和观察状态。 */
export function ComputerUseStatus({
  planMode,
  run,
  otherObserving = [],
  sessionIdOverride,
  floating = false,
}: ComputerUseStatusProps) {
  const { t } = useI18n();
  const currentSessionId = useSessionStore((s) => s.current?.sessionId ?? null);
  const sessionId = sessionIdOverride === undefined ? currentSessionId : sessionIdOverride;
  const draftKind = useSessionStore((s) => {
    const raw = s.composerDraft.trim();
    if (!isComputerCommand(raw)) return null;
    return raw === "/computer" ? ("empty" as const) : ("task" as const);
  });

  const strips: ReactNode[] = [];
  const firstClass = (index: number) => (index === 0 ? "rounded-t-[inherit]" : "rounded-t-none");

  if (run.active) {
    const status = run.status;
    const statusText = t(run.waitingApproval ? "computerUse.waitingApproval" : "computerUse.running");
    const action = run.toolName
      ? computerToolAction(run.toolName, run.args, t)
      : status
        ? null
        : t("computerUse.planning");
    const target = run.target ? t("computerUse.target", { target: run.target }) : t("computerUse.targetPending");
    strips.push(
      <div
        key="current-computer-use"
        data-computer-use-status="true"
        data-state="running"
        data-mode={status?.mode}
        data-phase={status?.phase}
        data-observing={status ? String(status.observing) : undefined}
        data-reason={status?.reason}
        data-run-id={status?.runId}
        data-task-id={status?.taskId}
        data-seq={status?.seq}
        role="status"
        className={`pragent-computer-strip flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-bd-divider bg-accent-subtle/40 px-3.5 py-1.5 text-xs ${floating ? "pragent-computer-overlay-strip rounded-xl border border-accent/40 shadow-xl" : firstClass(strips.length)}`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" strokeWidth={1.6} />
          <span className="shrink-0 font-medium text-accent-ink">{t("computerUse.label")}</span>
          {status && <ModeBadge mode={status.mode} t={t} />}
          <span className="shrink-0 rounded-full bg-accent-subtle px-1.5 text-[11px] font-medium text-accent-ink">
            {statusText}
          </span>
          {status && <ComputerUseRoute status={status} />}
          <span className="min-w-0 max-w-full truncate font-medium text-tx-primary" title={run.target ?? undefined}>
            {target}
          </span>
          {status && <ObservationBadge status={status} t={t} />}
          {status && (
            <span className="shrink-0 text-tx-secondary" title={t(computerUsePhaseKey(status.phase))}>
              · {t(computerUsePhaseKey(status.phase))}
            </span>
          )}
          {action && (
            <span className="min-w-0 text-tx-secondary" title={action}>
              · {action}
            </span>
          )}
          {status?.reason && (
            <span
              data-computer-reason={status.reason}
              className="min-w-0 text-warning"
              title={t(computerUseReasonKey(status.reason))}
            >
              · {t(computerUseReasonKey(status.reason))}
            </span>
          )}
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-tx-secondary">
          {status && (
            <StopObservationButton
              key={`${status.runId}:${status.taskId}`}
              sessionId={sessionId}
              status={status}
              t={t}
            />
          )}
          {!run.waitingApproval && (
            <>
              <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
              <span>{t("computerUse.fullShort")}</span>
              <span aria-hidden="true">·</span>
            </>
          )}
          <span>{t("computerUse.stopHint")}</span>
        </div>
      </div>
    );
  } else if (draftKind) {
    const issue = computerUseIssue({ windows: isDesktopComputerUseSupported(), planMode });
    if (issue) {
      const IssueIcon = ISSUE_ICON[issue] ?? ShieldAlert;
      strips.push(
        <div
          key="current-computer-use"
          data-computer-use-status="true"
          data-state="unavailable"
          role="status"
          className={`pragent-computer-strip flex items-center gap-2 border-b border-bd-divider bg-warning-bg/45 px-3.5 py-1.5 text-xs ${firstClass(strips.length)}`}
        >
          <IssueIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
          <span className="shrink-0 font-medium text-tx-primary">{t("computerUse.label")}</span>
          <span className="min-w-0 text-tx-secondary">{t(issue)}</span>
        </div>
      );
    } else {
      const hint = t(draftKind === "empty" ? "computerUse.composeUsage" : "computerUse.composeHint");
      strips.push(
        <div
          key="current-computer-use"
          data-computer-use-status="true"
          data-state="composing"
          role="status"
          className={`pragent-computer-strip flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-bd-divider bg-warning-bg/45 px-3.5 py-1.5 text-xs ${firstClass(strips.length)}`}
        >
          <div className="flex min-w-0 items-center gap-2">
            <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
            <span className="shrink-0 font-medium text-tx-primary">{t("computerUse.label")}</span>
            <span className="shrink-0 rounded-full bg-warning/15 px-1.5 text-[11px] font-medium text-warning">
              {t("computerUse.independent")}
            </span>
            <span className="min-w-0 text-tx-secondary">{hint}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-tx-secondary">
            <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
            <span>{t("computerUse.fullHint")}</span>
          </div>
        </div>
      );
    }
  }

  for (const task of otherObserving) {
    const status = task.status;
    const target = status.windowLabel?.trim()
      ? t("computerUse.target", { target: status.windowLabel.trim() })
      : t("computerUse.targetPending");
    strips.push(
      <div
        key={`other-${task.sessionId}-${status.runId}-${status.taskId}`}
        data-computer-use-status="true"
        data-state="observing-elsewhere"
        data-mode={status.mode}
        data-phase={status.phase}
        data-observing="true"
        data-session-id={task.sessionId}
        data-run-id={status.runId}
        data-task-id={status.taskId}
        data-seq={status.seq}
        role="status"
        className={`pragent-computer-strip flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-b border-bd-divider bg-warning-bg/45 px-3.5 py-1.5 text-xs ${firstClass(strips.length)}`}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
          <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
          <span className="shrink-0 font-medium text-tx-primary">{t("computerUse.label")}</span>
          <ModeBadge mode={status.mode} t={t} />
          <span className="shrink-0 rounded-full bg-warning/15 px-1.5 text-[11px] font-medium text-warning">
            {t("computerUse.otherObserving")}
          </span>
          <span className="min-w-0 max-w-full truncate font-medium text-tx-primary" title={status.windowLabel ?? undefined}>
            {target}
          </span>
          <ComputerUseRoute status={status} />
          <ObservationBadge status={status} t={t} />
          <span
            className="min-w-0 max-w-full truncate text-tx-secondary"
            title={task.sessionLabel}
          >
            · {t("computerUse.otherObservingSession", { session: task.sessionLabel })}
          </span>
          <span className="shrink-0 text-tx-secondary" title={t(computerUsePhaseKey(status.phase))}>
            · {t(computerUsePhaseKey(status.phase))}
          </span>
          {status.reason && (
            <span
              data-computer-reason={status.reason}
              className="min-w-0 text-warning"
              title={t(computerUseReasonKey(status.reason))}
            >
              · {t(computerUseReasonKey(status.reason))}
            </span>
          )}
        </div>
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] text-tx-secondary">
          <StopObservationButton
            key={`${status.runId}:${status.taskId}`}
            sessionId={task.sessionId}
            status={status}
            t={t}
          />
          <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
          <span>{t("computerUse.fullShort")}</span>
        </div>
      </div>
    );
  }

  return strips.length ? <>{strips}</> : null;
}
