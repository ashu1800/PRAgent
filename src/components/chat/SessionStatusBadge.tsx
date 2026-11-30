import React, { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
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

function useDerivedSessionStatus(timerEnabled: boolean): DerivedSessionStatus {
  const isRunning = useSessionStore((s) => s.isRunning);
  const runStartedAt = useSessionStore((s) => s.runStartedAt);
  const waitingForModel = useSessionStore((s) => s.waitingForModel);
  const lastRunStatus = useSessionStore((s) => s.lastRunStatus);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const lastError = useSessionStore((s) => s.lastError);
  const streamStartedAt = useSessionStore((s) => s.streaming?.startedAt ?? null);
  const streamLastPartType = useSessionStore((s) => {
    const parts = s.streaming?.parts;
    if (!parts || parts.length === 0) return null;
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (parts[i]) return parts[i].type;
    }
    return null;
  });
  const activeToolKey = useSessionStore((s) => {
    for (const lt of Object.values(s.liveTools)) {
      if (lt.status === "running" || lt.status === "streamingArgs") {
        return `${lt.toolCallId}:${lt.toolName}:${lt.startedAt ?? ""}`;
      }
    }
    return "";
  });
  const liveInlineBash = useSessionStore((s) => Boolean(s.liveInlineBash));
  const pendingPlanReview = useSessionStore((s) => Boolean(s.pendingPlanReview));
  const pendingToolApproval = useSessionStore((s) => Boolean(s.pendingToolApproval));
  const { t } = useI18n();

  const shouldTick = timerEnabled && (isRunning || isCompacting || liveInlineBash);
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
    if (activeToolKey) {
      const [, activeToolName, rawStartedAt] = activeToolKey.split(":");
      const parsedStarted = rawStartedAt ? Number(rawStartedAt) : NaN;
      const toolElapsed = Number.isFinite(parsedStarted)
        ? Math.max(0, nowMs - parsedStarted)
        : elapsedFromRun;
      return {
        kind: "runningTool",
        label: t("session.status.runningTool", { tool: activeToolName }),
        active: true,
        tone: "accent",
        elapsedMs: toolElapsed,
      };
    }

    if (streamStartedAt !== null && streamLastPartType && !waitingForModel) {
      if (streamLastPartType === "thinking") {
        return {
          kind: "thinking",
          label: t("session.status.thinking"),
          active: true,
          tone: "accent",
          elapsedMs: Math.max(0, nowMs - streamStartedAt),
        };
      }
      return {
        kind: "responding",
        label: t("session.status.responding"),
        active: true,
        tone: "accent",
        elapsedMs: Math.max(0, nowMs - streamStartedAt),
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

export const LiveSessionStatusBar: React.FC = () => {
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => Boolean(s.retryInfo));
  const pendingPlanReview = useSessionStore((s) => Boolean(s.pendingPlanReview));
  const pendingToolApproval = useSessionStore((s) => Boolean(s.pendingToolApproval));
  const pendingUserQuestion = useSessionStore((s) => Boolean(s.pendingUserQuestion));
  const hasVisibleStreamContent = useSessionStore((s) =>
    Boolean(
      s.streaming?.parts.some(
        (p) => p && (p.type === "text" || p.type === "thinking" || p.type === "toolCall")
      )
    )
  );
  const hasRunningTool = useSessionStore((s) =>
    Object.values(s.liveTools).some(
      (lt) => lt.status === "running" || lt.status === "streamingArgs"
    )
  );
  const liveInlineBash = useSessionStore((s) => Boolean(s.liveInlineBash));
  const barVisible =
    isRunning &&
    !isCompacting &&
    !retryInfo &&
    !pendingPlanReview &&
    !pendingToolApproval &&
    !pendingUserQuestion &&
    !liveInlineBash &&
    !hasVisibleStreamContent &&
    !hasRunningTool;
  const status = useDerivedSessionStatus(barVisible);

  if (!barVisible) {
    return null;
  }

  return (
    <div className="my-1 flex items-center gap-1.5 py-0.5 text-[13px] leading-[24px] text-tx-tertiary tabular-nums">
      <Loader2 className="w-3.5 h-3.5 animate-spin text-accent shrink-0" />
      <span>{status.label}</span>
      {status.elapsedMs !== undefined && (
        <span className="font-mono text-[12px] text-tx-muted">
          {formatShortElapsed(status.elapsedMs)}
        </span>
      )}
    </div>
  );
};
