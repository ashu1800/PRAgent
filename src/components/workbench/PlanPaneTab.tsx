import React, { useState } from "react";
import { Compass } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { PlanReviewCard } from "@/components/chat/PlanReviewCard";

export const PlanPaneTab: React.FC = () => {
  const currentPlanMode = useSessionStore((s) => s.current?.planMode);
  const draftPlanMode = useSessionStore((s) => s.draftPlanMode);
  const togglePlanMode = useSessionStore((s) => s.togglePlanMode);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const { t } = useI18n();
  const [toggling, setToggling] = useState(false);

  const planMode = currentPlanMode ?? draftPlanMode;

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

  return (
    <div className="flex h-full flex-col overflow-y-auto p-3 text-xs">
      <div className="pragent-plan-card flex items-center justify-between gap-2 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-3 py-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <Compass className={`h-4 w-4 shrink-0 ${planMode ? "text-warning" : "text-tx-tertiary"}`} strokeWidth={1.5} />
          <div className="min-w-0">
            <div className="font-medium text-tx-primary">{t("plan.pane.title")}</div>
            <div className="text-[11px] text-tx-muted">
              {planMode ? t("plan.pane.activeDesc") : t("plan.pane.idleDesc")}
            </div>
          </div>
        </div>
        <button
          type="button"
          disabled={toggling}
          onClick={() => void handleToggle()}
          className={`shrink-0 rounded-[var(--ui-radius-pill)] px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent ${
            planMode
              ? "bg-warning-bg text-warning hover:opacity-90"
              : "border border-bd-strong bg-canvas text-tx-secondary hover:bg-hover hover:text-tx-primary"
          }`}
        >
          {planMode ? t("plan.pane.exitBtn") : t("plan.pane.enterBtn")}
        </button>
      </div>

      {pendingPlanReview ? (
        <div className="mt-3">
          <PlanReviewCard />
        </div>
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
          <div className="pragent-plan-medallion mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-surface border border-bd-subtle text-tx-tertiary">
            <Compass className="h-5 w-5" strokeWidth={1.5} />
          </div>
          <div className="text-[12px] font-medium text-tx-secondary">{t("plan.pane.empty")}</div>
          <div className="mt-1 max-w-[240px] text-[11px] leading-relaxed text-tx-muted">
            {t("plan.pane.emptyHint")}
          </div>
        </div>
      )}
    </div>
  );
};
