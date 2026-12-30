import { useI18n } from "@/lib/i18n";
import { copyWithFeedback } from "@/lib/actionFeedback";
import { CopyCheckIcon, useCopiedState } from "@/components/ui/CopyFeedback";

export function PlanCopyButton({ plan, variant }: { plan: string; variant: "chat" | "pane" }) {
  const { t } = useI18n();
  const { copied, markCopied } = useCopiedState();
  const label = t(copied ? "plan.copiedPlan" : "plan.copyPlan");
  const pane = variant === "pane";
  return (
    <button
      type="button"
      aria-label={label}
      onClick={async () => { if (await copyWithFeedback(plan)) markCopied(); }}
      className={pane
        ? "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-2 text-[12px] font-medium text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent"
        : "pragent-plan-copy inline-flex items-center gap-1 rounded-full border border-bd-subtle bg-canvas px-2 py-0.5 text-[11px] font-medium text-tx-secondary hover:border-bd-strong hover:text-tx-primary transition-colors cursor-pointer"}
    >
      <CopyCheckIcon copied={copied} size={pane ? 14 : 12} />
      <span className={pane ? "hidden @min-[760px]:inline" : undefined}>{label}</span>
    </button>
  );
}
