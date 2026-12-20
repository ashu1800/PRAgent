import { Compass, Monitor, Shield, ShieldAlert } from "lucide-react";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import {
  computerToolAction,
  computerUseIssue,
  isComputerCommand,
  isWindowsDesktop,
  type ComputerRunInfo,
} from "@/lib/computerTool";
import type { PermissionPolicy } from "@/lib/agentHelpers";

interface ComputerUseStatusProps {
  permissionMode: PermissionPolicy;
  planMode: boolean;
  run: ComputerRunInfo;
}

const ISSUE_ICON: Record<string, typeof Monitor> = {
  "computerUse.unavailable.notWindows": Monitor,
  "computerUse.unavailable.readOnly": Shield,
  "computerUse.unavailable.planMode": Compass,
};

/** Composer 顶部的紧凑薄条：输入 /computer 时说明独立任务与权限，运行时显示目标和停止提示。 */
export function ComputerUseStatus({ permissionMode, planMode, run }: ComputerUseStatusProps) {
  const { t } = useI18n();
  const draftKind = useSessionStore((s) => {
    const raw = s.composerDraft.trim();
    if (!isComputerCommand(raw)) return null;
    return raw === "/computer" ? ("empty" as const) : ("task" as const);
  });

  if (run.active) {
    const full = permissionMode === "full";
    const status = t(run.waitingApproval ? "computerUse.waitingApproval" : "computerUse.running");
    const action = run.toolName ? computerToolAction(run.toolName, run.args, t) : t("computerUse.planning");
    const target = run.target ? t("computerUse.target", { target: run.target }) : t("computerUse.targetPending");
    return (
      <div
        data-computer-use-status="true"
        data-state="running"
        role="status"
        className="pragent-computer-strip flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-t-[inherit] border-b border-bd-divider bg-accent-subtle/40 px-3.5 py-1.5 text-xs"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Monitor aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" strokeWidth={1.6} />
          <span className="shrink-0 font-medium text-accent-ink">{t("computerUse.label")}</span>
          <span className="shrink-0 rounded-full bg-accent-subtle px-1.5 text-[10.5px] font-medium text-accent-ink">
            {status}
          </span>
          <span className="min-w-0 truncate font-medium text-tx-primary" title={run.target ?? undefined}>
            {target}
          </span>
          <span className="shrink-0 text-tx-secondary" title={action}>
            · {action}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-tx-secondary">
          {full && <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />}
          <span>{t(full ? "computerUse.fullShort" : "computerUse.confirmShort")}</span>
          <span aria-hidden="true">·</span>
          <span>{t("computerUse.stopHint")}</span>
        </div>
      </div>
    );
  }

  if (!draftKind) return null;

  const issue = computerUseIssue({ windows: isWindowsDesktop(), permissionMode, planMode });
  if (issue) {
    const IssueIcon = ISSUE_ICON[issue] ?? ShieldAlert;
    return (
      <div
        data-computer-use-status="true"
        data-state="unavailable"
        role="status"
        className="pragent-computer-strip flex items-center gap-2 rounded-t-[inherit] border-b border-bd-divider bg-warning-bg/45 px-3.5 py-1.5 text-xs"
      >
        <IssueIcon aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />
        <span className="shrink-0 font-medium text-tx-primary">{t("computerUse.label")}</span>
        <span className="min-w-0 text-tx-secondary">{t(issue)}</span>
      </div>
    );
  }

  const full = permissionMode === "full";
  const hint = t(draftKind === "empty" ? "computerUse.composeUsage" : "computerUse.composeHint");
  return (
    <div
      data-computer-use-status="true"
      data-state="composing"
      role="status"
      className={`pragent-computer-strip flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 rounded-t-[inherit] border-b border-bd-divider px-3.5 py-1.5 text-xs ${
        full ? "bg-warning-bg/45" : "bg-accent-subtle/40"
      }`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Monitor aria-hidden="true" className={`size-3.5 shrink-0 ${full ? "text-warning" : "text-accent-ink"}`} strokeWidth={1.6} />
        <span className={`shrink-0 font-medium ${full ? "text-tx-primary" : "text-accent-ink"}`}>
          {t("computerUse.label")}
        </span>
        <span
          className={`shrink-0 rounded-full px-1.5 text-[10.5px] font-medium ${
            full ? "bg-warning/15 text-warning" : "bg-accent-subtle text-accent-ink"
          }`}
        >
          {t("computerUse.independent")}
        </span>
        <span className="min-w-0 text-tx-secondary">{hint}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5 text-[11px] text-tx-secondary">
        {full && <ShieldAlert aria-hidden="true" className="size-3.5 shrink-0 text-warning" strokeWidth={1.6} />}
        <span>{t(full ? "computerUse.fullHint" : "computerUse.confirmHint")}</span>
      </div>
    </div>
  );
}
