import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Compass,
  Loader2,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";

function formatShortElapsed(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

interface DerivedSessionStatus {
  kind:
    | "compacting"
    | "retrying"
    | "awaitingApproval"
    | "awaitingPlan"
    | "inlineBash"
    | "runningTool"
    | "thinking"
    | "responding"
    | "waitingModel"
    | "error"
    | "aborted"
    | "completed"
    | "ready";
  label: string;
  active: boolean;
  tone: "accent" | "warning" | "danger" | "success" | "muted";
  elapsedMs?: number;
}

function useDerivedSessionStatus(): DerivedSessionStatus {
  const isRunning = useSessionStore((s) => s.isRunning);
  const runStartedAt = useSessionStore((s) => s.runStartedAt);
  const waitingForModel = useSessionStore((s) => s.waitingForModel);
  const lastRunStatus = useSessionStore((s) => s.lastRunStatus);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const lastError = useSessionStore((s) => s.lastError);
  const streaming = useSessionStore((s) => s.streaming);
  const liveTools = useSessionStore((s) => s.liveTools);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const pendingToolApproval = useSessionStore((s) => s.pendingToolApproval);
  const { t } = useI18n();

  const shouldTick = isRunning || isCompacting || Boolean(liveInlineBash);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!shouldTick) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [shouldTick]);

  const elapsedFromRun =
    runStartedAt !== null ? Math.max(0, nowMs - runStartedAt) : undefined;

  if (isCompacting) {
    return {
      kind: "compacting",
      label: t("session.status.compacting"),
      active: true,
      tone: "accent",
      elapsedMs: elapsedFromRun,
    };
  }
  if (retryInfo) {
    return {
      kind: "retrying",
      label: t("session.status.retrying", {
        attempt: retryInfo.attempt,
        max: retryInfo.maxAttempts,
      }),
      active: true,
      tone: "warning",
      elapsedMs: elapsedFromRun,
    };
  }
  if (pendingToolApproval) {
    return {
      kind: "awaitingApproval",
      label: t("session.status.awaitingApproval"),
      active: true,
      tone: "warning",
    };
  }
  if (pendingPlanReview) {
    return {
      kind: "awaitingPlan",
      label: t("session.status.awaitingPlan"),
      active: true,
      tone: "warning",
    };
  }
  if (liveInlineBash) {
    return {
      kind: "inlineBash",
      label: t("session.status.inlineBash"),
      active: true,
      tone: "accent",
    };
  }

  if (isRunning) {
    const activeTool = Object.values(liveTools).find(
      (lt) => lt.status === "running" || lt.status === "streamingArgs"
    );
    if (activeTool) {
      const toolElapsed =
        activeTool.startedAt !== undefined
          ? Math.max(0, nowMs - activeTool.startedAt)
          : elapsedFromRun;
      return {
        kind: "runningTool",
        label: t("session.status.runningTool", { tool: activeTool.toolName }),
        active: true,
        tone: "accent",
        elapsedMs: toolElapsed,
      };
    }

    if (streaming && streaming.parts.length > 0 && !waitingForModel) {
      const lastPart = [...streaming.parts].reverse().find(Boolean);
      if (lastPart?.type === "thinking") {
        return {
          kind: "thinking",
          label: t("session.status.thinking"),
          active: true,
          tone: "accent",
          elapsedMs: Math.max(0, nowMs - streaming.startedAt),
        };
      }
      return {
        kind: "responding",
        label: t("session.status.responding"),
        active: true,
        tone: "accent",
        elapsedMs: Math.max(0, nowMs - streaming.startedAt),
      };
    }

    return {
      kind: "waitingModel",
      label: t("session.status.waitingModel"),
      active: true,
      tone: "accent",
      elapsedMs: elapsedFromRun,
    };
  }

  if (lastError || lastRunStatus === "error") {
    return {
      kind: "error",
      label: t("session.status.error"),
      active: false,
      tone: "danger",
    };
  }
  if (lastRunStatus === "aborted") {
    return {
      kind: "aborted",
      label: t("session.status.aborted"),
      active: false,
      tone: "warning",
    };
  }
  if (lastRunStatus === "completed") {
    return {
      kind: "completed",
      label: t("session.status.completed"),
      active: false,
      tone: "success",
    };
  }
  return {
    kind: "ready",
    label: t("session.status.ready"),
    active: false,
    tone: "muted",
  };
}

export const SessionStatusBadge: React.FC = () => {
  const status = useDerivedSessionStatus();

  const toneClass =
    status.tone === "accent"
      ? "bg-accent-subtle text-accent border-accent/25"
      : status.tone === "warning"
        ? "bg-warning-bg text-warning border-warning/25"
        : status.tone === "danger"
          ? "bg-danger-bg text-danger border-danger/25"
          : status.tone === "success"
            ? "bg-success-bg text-success border-success/25"
            : "bg-surface text-tx-muted border-bd-subtle";

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border-[0.5px] px-2 py-0.5 text-[11px] font-medium shrink-0 tabular-nums ${toneClass}`}
    >
      {status.kind === "compacting" || status.kind === "retrying" ? (
        <RefreshCw className="w-3 h-3 animate-spin shrink-0" />
      ) : status.kind === "awaitingApproval" ? (
        <ShieldAlert className="w-3 h-3 shrink-0" />
      ) : status.kind === "awaitingPlan" ? (
        <Compass className="w-3 h-3 shrink-0" />
      ) : status.active ? (
        <Loader2 className="w-3 h-3 animate-spin shrink-0" />
      ) : status.kind === "error" ? (
        <AlertCircle className="w-3 h-3 shrink-0" />
      ) : status.kind === "completed" ? (
        <CheckCircle2 className="w-3 h-3 shrink-0" />
      ) : (
        <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70 shrink-0" />
      )}
      <span className="truncate max-w-[160px]">{status.label}</span>
      {status.elapsedMs !== undefined && status.active && (
        <span className="font-mono text-[10px] opacity-80">
          {formatShortElapsed(status.elapsedMs)}
        </span>
      )}
    </span>
  );
};

export const LiveSessionStatusBar: React.FC = () => {
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const pendingToolApproval = useSessionStore((s) => s.pendingToolApproval);
  const streaming = useSessionStore((s) => s.streaming);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const status = useDerivedSessionStatus();

  if (
    !isRunning ||
    isCompacting ||
    retryInfo ||
    pendingPlanReview ||
    pendingToolApproval ||
    liveInlineBash
  ) {
    return null;
  }

  // When assistant text or thinking is visibly streaming above, keep the status bar tucked away.
  const hasVisibleStreamContent = Boolean(
    streaming && streaming.parts.some((p) => p && (p.type === "text" || p.type === "thinking"))
  );
  if (hasVisibleStreamContent && status.kind !== "runningTool") {
    return null;
  }

  return (
    <div className="my-2 inline-flex items-center gap-2 rounded-full border-[0.5px] border-bd-subtle bg-surface px-3 py-1 text-[12px] text-tx-secondary tabular-nums">
      <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
      <span className="font-medium text-tx-primary">{status.label}</span>
      {status.elapsedMs !== undefined && (
        <span className="font-mono text-[11px] text-tx-muted">
          {formatShortElapsed(status.elapsedMs)}
        </span>
      )}
    </div>
  );
};
