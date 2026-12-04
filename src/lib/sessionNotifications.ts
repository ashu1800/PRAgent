import type { SessionSummary } from "../types/ipc";

export type SessionRunStatus = "completed" | "aborted" | "error" | null;

export type SidebarSessionBadgeKind =
  | "question"
  | "attention"
  | "running"
  | "error"
  | "completed";

export interface SidebarSessionBadgeInput {
  awaitingAnswer: boolean;
  needsAttention: boolean;
  isRunning: boolean;
  hasError: boolean;
  unreadCount: number;
  lastRunStatus: SessionRunStatus;
}

/**
 * Resolves the highest-priority visual indicator for a sidebar session row.
 */
export function resolveSidebarSessionBadge(
  input: SidebarSessionBadgeInput
): SidebarSessionBadgeKind | null {
  if (input.awaitingAnswer) return "question";
  if (input.needsAttention) return "attention";
  if (input.isRunning) return "running";
  if (input.hasError) return "error";
  if (input.unreadCount > 0 && input.lastRunStatus !== "aborted") return "completed";
  return null;
}

export interface WorkspaceStatusSummary {
  questionCount: number;
  attentionCount: number;
  runningCount: number;
  errorCount: number;
  completedUnreadCount: number;
  unreadTotal: number;
}

export interface WorkspaceRunSnapshot {
  isRunning?: boolean;
  lastRunStatus?: SessionRunStatus;
  lastError?: string | null;
  pendingUserQuestion?: unknown;
  pendingToolApproval?: unknown;
  pendingPlanReview?: unknown;
}

/**
 * Aggregates active runs, pending questions/approvals, and unread completions across a workspace.
 */
export function summarizeWorkspaceStatus(
  sessions: readonly Pick<SessionSummary, "sessionId">[],
  unreadCounts: Readonly<Record<string, number>>,
  runStates: Readonly<Record<string, WorkspaceRunSnapshot | undefined>>,
  activeRunSessionIds: Readonly<Record<string, boolean>>
): WorkspaceStatusSummary {
  let questionCount = 0;
  let attentionCount = 0;
  let runningCount = 0;
  let errorCount = 0;
  let completedUnreadCount = 0;
  let unreadTotal = 0;

  for (const s of sessions) {
    const rs = runStates[s.sessionId];
    const unread = unreadCounts[s.sessionId] ?? 0;
    // One priority rule for both the row badge and the workspace counters.
    const badge = resolveSidebarSessionBadge({
      awaitingAnswer: Boolean(rs?.pendingUserQuestion),
      needsAttention: Boolean(rs?.pendingToolApproval || rs?.pendingPlanReview),
      isRunning: Boolean(activeRunSessionIds[s.sessionId] || rs?.isRunning),
      hasError: Boolean(rs?.lastError || rs?.lastRunStatus === "error"),
      unreadCount: unread,
      lastRunStatus: rs?.lastRunStatus ?? null,
    });

    if (badge === "question") questionCount += 1;
    else if (badge === "attention") attentionCount += 1;
    else if (badge === "running") runningCount += 1;
    else if (badge === "error") errorCount += 1;
    else if (badge === "completed") completedUnreadCount += 1;

    if (unread > 0) unreadTotal += unread;
  }

  return {
    questionCount,
    attentionCount,
    runningCount,
    errorCount,
    completedUnreadCount,
    unreadTotal,
  };
}

export interface NotificationGateInput {
  enabled: boolean;
  isBackgroundSession: boolean;
  isWindowFocused: boolean;
  isWindowVisible: boolean;
}

/**
 * Determines whether an OS notification should fire for a session event.
 * Avoids noisy toasts when the user is actively viewing the same session in a focused window.
 */
export function shouldSendSystemNotification(input: NotificationGateInput): boolean {
  if (!input.enabled) return false;
  if (!input.isBackgroundSession && input.isWindowFocused && input.isWindowVisible) {
    return false;
  }
  return true;
}

export function summarizeNotificationText(
  text: string | null | undefined,
  maxChars = 140
): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  let end = Math.max(1, maxChars - 1);
  const lastCode = normalized.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end = Math.max(1, end - 1);
  }
  return `${normalized.slice(0, end).trimEnd()}…`;
}
