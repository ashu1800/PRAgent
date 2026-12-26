import React, { useEffect, useState } from "react";
import { Compass } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { copyWithFeedback } from "@/lib/actionFeedback";
import { CopyCheckIcon, useCopiedState } from "@/components/ui/CopyFeedback";
import { PlanReviewCard } from "@/components/chat/PlanReviewCard";
import { Kbd } from "@/components/ui/Kbd";

function renderPlanHint(text: string): React.ReactNode {
  return text.split(/(Shift\+Tab|\/plan)/g).map((part, idx) =>
    part === "Shift+Tab" || part === "/plan" ? (
      <Kbd key={idx} className="mx-0.5 align-baseline">
        {part}
      </Kbd>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

export const PlanPaneTab: React.FC = () => {
  const currentPlanMode = useSessionStore((s) => s.current?.planMode);
  const draftPlanMode = useSessionStore((s) => s.draftPlanMode);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const { t } = useI18n();
  const [toggling, setToggling] = useState(false);
  const { copied: copiedPlan, markCopied: markCopiedPlan, resetCopied: resetCopiedPlan } = useCopiedState();

  const planMode = currentPlanMode ?? draftPlanMode;

  useEffect(() => {
    resetCopiedPlan();
  }, [pendingPlanReview?.reviewId, resetCopiedPlan]);

  const handleToggle = async () => {
    if (toggling) return;
    setToggling(true);
    try {
      await togglePlanMode();
    } catch (e) {
      appToast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setToggling(false);
    }
  };

  const handleCopyPlan = () => {
    if (!pendingPlanReview) return;
    void copyWithFeedback(pendingPlanReview.plan).then((ok) => {
      if (ok) markCopiedPlan();
    });
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-canvas text-tx-secondary">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b border-bd-subtle px-4 @min-[760px]:gap-2.5 @min-[760px]:px-[22px]">
        <Compass className="h-4 w-4 shrink-0 text-tx-muted" strokeWidth={1.65} />
        <strong className="shrink-0 text-[13px] font-medium text-tx-primary">{t("wb.tab.plan")}</strong>
        <div className="min-w-0 flex-1" />
        {pendingPlanReview && (
          <span className="shrink-0 rounded-md bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent-ink">
            {t("plan.reviewBadge")}
          </span>
        )}
        {pendingPlanReview && (
          <button
            type="button"
            onClick={handleCopyPlan}
            aria-label={t(copiedPlan ? "plan.copiedPlan" : "plan.copyPlan")}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-2 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
          >
            <CopyCheckIcon copied={copiedPlan} size={14} />
            <span className="hidden @min-[760px]:inline">{t(copiedPlan ? "plan.copiedPlan" : "plan.copyPlan")}</span>
          </button>
        )}
        {pendingPlanReview && (
          <span aria-hidden="true" className="hidden h-4 w-px bg-bd-subtle @min-[760px]:block" />
        )}
        <button
          type="button"
          disabled={toggling}
          onClick={() => void handleToggle()}
          className={`inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-2.5 text-[12px] font-medium transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            planMode
              ? "text-tx-secondary hover:bg-hover hover:text-tx-primary"
              : "border border-bd-strong bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary"
          }`}
        >
          <Compass className="h-3.5 w-3.5" strokeWidth={1.65} />
          <span>{planMode ? t("plan.pane.exitBtn") : t("plan.pane.enterBtn")}</span>
        </button>
      </header>

      {pendingPlanReview ? (
        <PlanReviewCard variant="pane" />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex min-h-full w-full max-w-[800px] flex-col items-center justify-center px-4 py-10 text-center @min-[760px]:px-9">
            <div className="pragent-plan-medallion mb-4 flex h-11 w-11 items-center justify-center rounded-full border border-bd-subtle bg-surface text-tx-tertiary">
              <Compass className="h-5 w-5" strokeWidth={1.5} />
            </div>
            <div className="text-[15px] font-medium text-tx-primary">{t("plan.pane.empty")}</div>
            <div className="mt-2 text-[12.5px] text-tx-secondary">
              {t(planMode ? "plan.pane.activeDesc" : "plan.pane.idleDesc")}
            </div>
            <div className="mt-2 max-w-[460px] text-[12px] leading-relaxed text-tx-muted">
              {renderPlanHint(t("plan.pane.emptyHint"))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
