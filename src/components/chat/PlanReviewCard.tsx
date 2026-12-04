import React, { useEffect, useRef, useState } from "react";
import { Compass, CheckCircle2, RotateCcw } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";
import { MarkdownRenderer } from "./MarkdownRenderer";

export const PlanReviewCard: React.FC = () => {
  const review = useSessionStore((s) => s.pendingPlanReview);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const resolvePlanReview = useSessionStore((s) => s.resolvePlanReview);
  const { t } = useI18n();

  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeKeyRef = useRef<string>("");
  const currentKey = `${sessionId ?? ""}::${review?.reviewId ?? ""}`;
  activeKeyRef.current = currentKey;

  useEffect(() => {
    setFeedback("");
    setSubmitting(false);
    setError(null);
  }, [review?.reviewId, sessionId]);

  if (!review) return null;

  const handleDecision = async (approved: boolean) => {
    if (submitting) return;
    const originKey = currentKey;
    setSubmitting(true);
    setError(null);
    try {
      const note = feedback.trim() || undefined;
      await resolvePlanReview(approved, note);
      if (activeKeyRef.current === originKey) {
        setFeedback("");
      }
    } catch (err) {
      if (activeKeyRef.current === originKey) {
        setError(String(err));
      }
    } finally {
      if (activeKeyRef.current === originKey) {
        setSubmitting(false);
      }
    }
  };

  return (
    <div tabIndex={-1} data-task-reminder={taskReminderKey({ kind: "plan", id: review.reviewId })} className="my-4 rounded-2xl border border-warning/40 bg-elevated dsw-shadow-popover overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-bd-subtle bg-warning/8 px-4 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <Compass className="w-4 h-4 text-warning shrink-0" />
          <span className="text-xs font-semibold text-tx-primary truncate">
            {review.title || t("plan.reviewDefaultTitle")}
          </span>
        </div>
        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-medium text-warning shrink-0">
          {t("plan.reviewBadge")}
        </span>
      </div>

      {/* Proposed Markdown Plan */}
      <div className="max-h-[420px] overflow-y-auto px-4 py-3 text-sm">
        <MarkdownRenderer content={review.plan} />
      </div>

      {/* Feedback & Approval Controls */}
      <div className="border-t-[0.5px] border-bd-subtle bg-sidebar/40 px-4 py-3 space-y-2.5">
        <input
          type="text"
          aria-label={t("plan.feedbackPlaceholder")}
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
              void handleDecision(false);
            }
          }}
          placeholder={t("plan.feedbackPlaceholder")}
          className="w-full rounded-xl border-[0.5px] border-bd-strong bg-canvas px-3 py-1.5 text-xs text-tx-primary placeholder:text-tx-muted focus:outline-none focus:border-bd-focus"
        />

        {error && (
          <div role="alert" className="rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
            {error}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleDecision(false)}
            className="inline-flex items-center gap-1.5 rounded-xl border-[0.5px] border-bd-strong bg-canvas px-3 py-1.5 text-xs font-medium text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-40 transition-colors cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>{t("plan.requestRevisionBtn")}</span>
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => handleDecision(true)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-brand px-3.5 py-1.5 text-xs font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 transition-opacity cursor-pointer"
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{t("plan.approveBtn")}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
