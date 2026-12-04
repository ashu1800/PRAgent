import React, { useEffect, useState } from "react";
import { ShieldAlert, Check, CheckCheck, X } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";

export const ToolApprovalCard: React.FC = () => {
  const approval = useSessionStore((s) => s.pendingToolApproval);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const resolveToolApproval = useSessionStore((s) => s.resolveToolApproval);
  const { t } = useI18n();

  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setFeedback("");
    setSubmitting(false);
    setError(null);
  }, [approval?.approvalId, sessionId]);

  if (!approval) return null;

  let formattedArgs = "";
  try {
    const rawJson = JSON.stringify(approval.arguments ?? {}, null, 2);
    formattedArgs = rawJson.length > 20_000 ? `${rawJson.slice(0, 20_000)}\n…` : rawJson;
  } catch {
    formattedArgs = "{}";
  }

  const handleDecision = async (approved: boolean, allowForSession = false) => {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const note = feedback.trim() || undefined;
      await resolveToolApproval(approved, allowForSession, note);
      setFeedback("");
    } catch (err) {
      setError(String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div tabIndex={-1} data-task-reminder={taskReminderKey({ kind: "approval", id: approval.approvalId })} className="my-4 rounded-2xl border border-warning/45 bg-elevated dsw-shadow-popover overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-bd-subtle bg-warning/10 px-4 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <ShieldAlert className="w-4 h-4 text-warning shrink-0" />
          <span className="text-xs font-semibold text-tx-primary truncate">
            {t("approval.title")}
          </span>
          <span className="rounded-md bg-canvas px-1.5 py-0.5 font-mono text-[11px] font-medium text-tx-primary border-[0.5px] border-bd-subtle">
            {approval.toolName}
          </span>
        </div>
        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning shrink-0">
          {t("approval.badge")}
        </span>
      </div>

      {/* Tool Arguments Preview */}
      <div className="max-h-56 overflow-y-auto px-4 py-3 text-xs">
        {approval.projectMcpUrl && <p className="mb-2 break-all text-tx-secondary">{t("mcp.project.destination", { url: approval.projectMcpUrl })}</p>}
        <pre className="whitespace-pre-wrap break-words rounded-xl bg-canvas border-[0.5px] border-bd-subtle p-3 font-mono text-[11.5px] leading-relaxed text-tx-secondary">
          {formattedArgs}
        </pre>
      </div>

      {/* Feedback & Approval Controls */}
      <div className="border-t-[0.5px] border-bd-subtle bg-sidebar/40 px-4 py-3 space-y-2.5">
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
            if (e.key === "Enter" && !e.shiftKey && feedback.trim()) {
              e.preventDefault();
              void handleDecision(false, false);
            }
          }}
          placeholder={t("approval.feedbackPlaceholder")}
          className="w-full rounded-xl border-[0.5px] border-bd-strong bg-canvas px-3 py-1.5 text-xs text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
        />

        {error && (
          <div className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleDecision(false, false)}
            className="inline-flex items-center gap-1.5 rounded-xl border-[0.5px] border-bd-strong bg-canvas px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger-bg disabled:opacity-40 transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
            <span>{t("approval.denyBtn")}</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleDecision(true, false)}
            className="inline-flex items-center gap-1.5 rounded-xl border-[0.5px] border-bd-strong bg-canvas px-3 py-1.5 text-xs font-medium text-tx-primary hover:bg-hover disabled:opacity-40 transition-colors cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            <span>{t("approval.approveOnceBtn")}</span>
          </button>
          {!approval.projectMcpUrl && <button
            type="button"
            disabled={submitting}
            onClick={() => handleDecision(true, true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-brand px-3.5 py-1.5 text-xs font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 transition-opacity cursor-pointer"
          >
            <CheckCheck className="w-3.5 h-3.5" />
            <span>{t("approval.allowSessionBtn")}</span>
          </button>}
        </div>
      </div>
    </div>
  );
};
