import React, { useMemo, useState } from "react";
import { ShieldAlert, Check, CheckCheck, X, Terminal, FileCode2 } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";
import { computerApprovalIssue, computerAuthorizationIssue, computerToolAction, findComputerScreenshot, isComputerPointTool, isComputerToolName, isWindowsDesktop, sanitizeComputerUseEndpoint, type ComputerScreenshot } from "@/lib/computerTool";
import { readEditLineOps } from "@/lib/liveFileStats";
import type { PendingToolApproval } from "@/stores/sessionRunState";
import { ComputerApprovalPreview } from "./ComputerApprovalPreview";

export const ToolApprovalCard: React.FC = () => {
  const approval = useSessionStore((s) => s.pendingToolApproval);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  if (!approval || !sessionId) return null;
  return <ApprovalRequest key={`${sessionId}:${approval.approvalId}`} approval={approval} sessionId={sessionId} />;
};

function ApprovalRequest({ approval, sessionId }: { approval: PendingToolApproval; sessionId: string }) {
  const resolveToolApproval = useSessionStore((s) => s.resolveToolApproval);
  const { t } = useI18n();

  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const point = isComputerPointTool(approval.toolName);
  const authorization = approval.computerAuthorization;
  const replCapture = approval.toolName === "cua_repl" && approval.arguments?.allowScreenshots === true;
  const entries = useSessionStore((s) => point ? s.current?.linearEntries : undefined);
  const shot = useMemo(() => entries && findComputerScreenshot(entries, approval), [entries, approval]);
  const [viewed, setViewed] = useState<ComputerScreenshot["part"]>();

  const args = (approval.arguments ?? {}) as Record<string, unknown>;
  const isBash = approval.toolName === "bash" && typeof args.command === "string";
  const isFileEdit =
    (approval.toolName === "edit" || approval.toolName === "write") &&
    typeof args.path === "string";
  const isComputer = isComputerToolName(approval.toolName);
  const canAllowComputerSession = isWindowsDesktop() && (replCapture || (!authorization && isComputer));

  let formattedArgs = "";
  if (!isBash && !isFileEdit) {
    try {
      const displayArgs =
        isComputer && approval.toolName === "computer_type" && typeof args.text === "string"
          ? Object.fromEntries(Object.entries(args).filter(([key]) => key !== "text"))
          : args;
      const rawJson = JSON.stringify(displayArgs, null, 2);
      formattedArgs = rawJson.length > 20_000 ? `${rawJson.slice(0, 20_000)}\n…` : rawJson;
    } catch {
      formattedArgs = "{}";
    }
  }

  const computerSummary = isComputer
    ? computerToolAction(approval.toolName, args, t)
    : "";

  const issue = authorization
    ? computerAuthorizationIssue(approval)
    : isComputer
      ? computerApprovalIssue(approval, shot)
      : null;
  const canApprove = !issue && (!point || (shot && viewed === shot.part));
  const handleDecision = async (approved: boolean, allowForSession = false, suggestion?: string) => {
    if (submitting || (approved && !canApprove)) return;
    setSubmitting(true);
    setError(null);
    try {
      const note = [suggestion, feedback.trim()].filter(Boolean).join("\n") || undefined;
      await resolveToolApproval(approved, allowForSession && (!authorization || (isWindowsDesktop() && replCapture)), note, {
        sessionId, approvalId: approval.approvalId,
        observationId: approved && point && !authorization ? approval.observationId : undefined,
      });
      setFeedback("");
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const renderSemanticPreview = () => {
    if (authorization) {
      const endpoint = sanitizeComputerUseEndpoint(authorization.endpoint);
      return (
        <div className="space-y-2">
          <p className="text-[12px] leading-[18px] text-tx-secondary">
            {t(replCapture ? "approval.computer.auth.replNotice" : authorization.scope === "continuous"
              ? "approval.computer.auth.continuousNotice"
              : "approval.computer.auth.screenshotNotice")}
          </p>
          {issue && (
            <div role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
              {t(issue)}
            </div>
          )}
          <div className="space-y-1.5 rounded-xl border border-bd-divider bg-canvas p-3 text-[12px] leading-[18px]">
            <div className="break-words text-tx-primary">
              {t("approval.computer.auth.target", {
                target: replCapture ? t("approval.computer.auth.replTarget") : approval.windowLabel?.trim() || "—",
              })}
            </div>
            <div className="break-words text-tx-primary">
              {t("approval.computer.auth.recipient", {
                provider: authorization.provider,
                model: authorization.modelId,
              })}
            </div>
            <div className="break-all font-mono text-tx-primary">
              {t("approval.computer.auth.endpoint", { endpoint: endpoint || "—" })}
            </div>
            {replCapture ? (
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-all rounded-lg bg-code p-2 font-mono text-[11.5px]">{typeof args.code === "string" ? args.code : "—"}</pre>
            ) : <div className="text-tx-secondary">{t("approval.computer.auth.data")}</div>}
            <div className="text-tx-secondary">
              {t(authorization.scope === "continuous" ? "approval.computer.auth.stop" : "approval.computer.auth.stopTask")}
            </div>
            <div className="font-medium text-warning">{t(replCapture ? (isWindowsDesktop() ? "approval.computer.auth.replScopeWindows" : "approval.computer.auth.replScope") : "approval.computer.auth.taskScope")}</div>
          </div>
        </div>
      );
    }
    if (isComputer) {
      return <ComputerApprovalPreview
        approval={approval} sessionId={sessionId} shot={shot} issue={issue}
        formattedArgs={formattedArgs} submitting={submitting} onViewed={setViewed}
        onDeny={(note) => void handleDecision(false, false, note)}
      />;
    }

    if (isBash) {
      const cmd = String(args.command);
      const desc = typeof args.description === "string" ? args.description : "";
      return (
        <div className="space-y-2">
          {desc && <div className="text-[11.5px] text-tx-secondary">{desc}</div>}
          <div className="rounded-xl border border-bd-divider bg-code p-3 font-mono text-[11.5px] leading-relaxed text-tx-primary">
            <div className="flex items-start gap-2">
              <Terminal className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
              <pre className="whitespace-pre-wrap break-all">{cmd}</pre>
            </div>
          </div>
        </div>
      );
    }

    if (isFileEdit) {
      const filePath = String(args.path);
      const clip = (s: string) => (s.length > 8_000 ? `${s.slice(0, 8_000)}\n…` : s);
      const lineEdits = approval.toolName === "edit" ? readEditLineOps(args) : [];
      if (lineEdits.length > 0) {
        const lineLabel = (line: number) => t("approval.edit.line", { line });
        const rangeLabel = (start: number, end: number) =>
          start === end ? lineLabel(start) : t("approval.edit.lines", { start, end });
        return (
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 font-mono text-[11px] text-tx-primary">
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="truncate">{filePath}</span>
            </div>
            <div className="space-y-1.5">
              {lineEdits.map((edit, index) => {
                const lines =
                  edit.op === "before" || edit.op === "after"
                    ? lineLabel(edit.start)
                    : rangeLabel(edit.start, edit.end);
                return (
                  <div key={`${index}:${edit.op}:${edit.start}`} className="space-y-1">
                    <div className={`font-mono text-[11px] ${edit.op === "delete" ? "text-danger" : "text-tx-secondary"}`}>
                      {t(`approval.edit.${edit.op}`, { lines })}
                    </div>
                    {edit.content && (
                      <pre className="whitespace-pre-wrap break-words rounded-xl border border-success/20 bg-diff-add-bg px-3 py-2 font-mono text-[11px] leading-relaxed text-diff-add-text">
                        {clip(edit.content)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        );
      }
      const oldText = typeof args.oldText === "string" ? args.oldText : "";
      const newText =
        typeof args.newText === "string"
          ? args.newText
          : typeof args.content === "string"
            ? args.content
            : "";
      return (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5 font-mono text-[11px] text-tx-primary">
            <FileCode2 className="h-3.5 w-3.5 shrink-0 text-accent" />
            <span className="truncate">{filePath}</span>
          </div>
          {oldText && (
            <pre className="whitespace-pre-wrap break-words rounded-xl border border-danger/20 bg-diff-del-bg px-3 py-2 font-mono text-[11px] leading-relaxed text-diff-del-text">
              {clip(oldText)}
            </pre>
          )}
          {newText && (
            <pre className="whitespace-pre-wrap break-words rounded-xl border border-success/20 bg-diff-add-bg px-3 py-2 font-mono text-[11px] leading-relaxed text-diff-add-text">
              {clip(newText)}
            </pre>
          )}
        </div>
      );
    }

    return (
      <pre className="whitespace-pre-wrap break-words rounded-xl bg-canvas border border-bd-divider p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary">
        {formattedArgs}
      </pre>
    );
  };

  return (
    <div tabIndex={-1} data-task-reminder={taskReminderKey({ kind: "approval", id: approval.approvalId })} className="my-4 rounded-2xl border border-warning/45 bg-elevated dsw-shadow-popover overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b border-bd-divider bg-warning/10 px-4 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldAlert className="w-4 h-4 text-warning shrink-0" />
          <span className="text-[13px] font-semibold text-tx-primary [overflow-wrap:anywhere]">
            {authorization
              ? t(replCapture ? "approval.computer.auth.replTitle" : authorization.scope === "continuous"
                  ? "approval.computer.auth.continuousTitle"
                  : "approval.computer.auth.screenshotTitle")
              : isComputer
                ? computerSummary
                : t("approval.title")}
          </span>
          {!isComputer && <span className="rounded-md bg-canvas px-1.5 py-0.5 font-mono text-[11px] font-medium text-tx-primary border border-bd-divider">
            {approval.toolName}
          </span>}
        </div>
        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning shrink-0">
          {t("approval.badge")}
        </span>
      </div>

      {/* Tool Arguments Preview */}
      <div className={`${isComputer ? "" : "max-h-56 overflow-y-auto"} px-4 py-3 text-xs`}>
        {approval.projectMcpUrl && <p className="mb-2 break-all text-tx-secondary">{t("mcp.project.destination", { url: approval.projectMcpUrl })}</p>}
        {renderSemanticPreview()}
      </div>

      {/* Feedback & Approval Controls */}
      <div className="border-t border-bd-divider bg-sidebar/40 px-4 py-3 space-y-2.5">
        {!authorization && (
          <input
            type="text"
            value={feedback}
            disabled={submitting}
            onChange={(e) => setFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.stopPropagation();
                e.currentTarget.blur();
                return;
              }
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                if (!e.repeat) void handleDecision(true, false);
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && feedback.trim()) {
                e.preventDefault();
                void handleDecision(false, false);
              }
            }}
            aria-label={t("approval.feedbackPlaceholder")}
            placeholder={t("approval.feedbackPlaceholder")}
            className="w-full rounded-xl border border-bd-subtle bg-canvas px-3 py-1.5 text-[12px] leading-5 text-tx-primary placeholder:text-tx-secondary focus:outline-none focus:border-bd-focus"
          />
        )}

        {error && (
          <div role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] text-tx-secondary">
            {!authorization && isComputer && t("approval.computer.perAction")}
            {!authorization && canApprove && <span className="hidden sm:inline font-mono">{isComputer && " · "}{t("approval.shortcutApprove")}</span>}
          </span>
          <div className="pragent-approval-actions ml-auto flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => handleDecision(false, false)}
              className="border border-bd-strong bg-canvas text-danger hover:bg-danger-bg"
            >
              <X className="w-3.5 h-3.5" />
              <span>{t("approval.denyBtn")}</span>
            </button>
            <button
              type="button"
              disabled={submitting || !canApprove}
              onClick={() => handleDecision(true, false)}
              className={isComputer ? "border border-accent-ink bg-accent-ink text-elevated enabled:hover:opacity-90" : "border border-bd-strong bg-canvas text-tx-primary hover:bg-hover"}
            >
              <Check className="w-3.5 h-3.5" />
              <span>{t("approval.approveOnceBtn")}</span>
            </button>
            {((!isComputer && !authorization) || (canAllowComputerSession && canApprove)) && <button
              type="button"
              disabled={submitting}
              onClick={() => handleDecision(true, true)}
              className="pragent-dialog-confirm"
            >
              <CheckCheck className="w-3.5 h-3.5" />
              <span>{t("approval.allowSessionBtn")}</span>
            </button>}
          </div>
        </div>
      </div>
    </div>
  );
};
