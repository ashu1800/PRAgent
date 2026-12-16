import { memo, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Bot, Terminal, X } from "lucide-react";
import { LiveElapsedDuration } from "@/components/ui/LiveElapsedDuration";
import { Tooltip } from "@/components/ui/Tooltip";
import { useBashJobs } from "@/hooks/useBashJobs";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import type { SubagentInfo } from "@/types/ipc";

interface Activity {
  id: string;
  name: string;
  detail?: string;
  startedAt?: number;
  status: "running" | "waiting" | "stopping";
  subagent?: SubagentInfo;
}

const ITEM_HEIGHT = 44;
const statusMark = {
  running: "rounded-full bg-success",
  waiting: "rounded-full border-2 border-warning bg-elevated",
  stopping: "rounded-xs bg-warning",
};

export const ActivityRail = memo(function ActivityRail({ sessionId, running }: {
  sessionId: string;
  running: boolean;
}) {
  const { t } = useI18n();
  const visible = useAppStore((s) => s.activeMainView === "chat");
  const subagents = useSubagentStore((s) => s.subagentTrees[sessionId]?.subagents);
  const openInspector = useSubagentStore((s) => s.openSubagentInspector);
  const liveTools = useSessionStore((s) => s.liveTools);
  const inline = useSessionStore((s) => s.liveInlineBash);
  const jobs = useBashJobs(sessionId, running);
  const [order, setOrder] = useState(() => new Map<string, number>());
  const [openId, setOpenId] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const dialogId = useId();

  const items: Activity[] = [];
  for (const sub of subagents ?? []) {
    if (sub.status !== "running" && sub.status !== "waiting") continue;
    items.push({
      id: `agent:${sub.childId}`,
      name: sub.name,
      detail: sub.modelId,
      startedAt: sub.startedAt || sub.createdAt,
      status: sub.status,
      subagent: sub,
    });
  }
  for (const [id, tool] of Object.entries(liveTools)) {
    // 查询、等待和停止已有作业的调用不是新进程，后台作业以作业列表为准。
    if (tool.status !== "running" || tool.toolName !== "bash") continue;
    if (tool.arguments.job_id || tool.arguments.run_in_background) continue;
    const command = typeof tool.arguments.command === "string" ? tool.arguments.command : undefined;
    const title = bashCommandTitle(tool.arguments);
    items.push({
      id: `tool:${id}`,
      name: title || command || "bash",
      detail: title ? command : undefined,
      startedAt: tool.startedAt,
      status: "running",
    });
  }
  if (inline) {
    items.push({ id: "inline", name: inline.command, startedAt: inline.startedAt, status: "running" });
  }
  if (jobs) {
    for (const job of jobs.jobs) {
      items.push({
        id: `job:${job.jobId}`,
        name: job.command,
        detail: job.agentName ? t("jobs.ownerChild", { name: job.agentName }) : job.jobId,
        startedAt: jobs.fetchedAt - job.elapsedMs,
        status: job.status === "stopping" ? "stopping" : "running",
      });
    }
  }

  // 已显示的项保持原顺序；只有同一批新出现的项才按启动时间排序。
  const rank = (item: Activity) => order.get(item.id) ?? order.size;
  items.sort((a, b) => rank(a) - rank(b) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  if (items.length !== order.size || items.some((item) => !order.has(item.id))) {
    setOrder(new Map(items.map((item, i) => [item.id, i])));
  }

  const index = items.findIndex((item) => item.id === openId);
  const active = visible ? items[index] : undefined;
  const hasItems = visible && items.length > 0;
  useLayoutEffect(() => {
    if (active) dialogRef.current?.focus({ preventScroll: true });
    else setOpenId(null);
    if (!hasItems) setScrollTop(0);
  }, [active?.id, hasItems]);

  if (!hasItems) return null;

  const kind = (item: Activity) =>
    t(item.subagent ? "chat.activity.subagent" : "chat.activity.process");
  const status = (item: Activity) =>
    t(item.status === "waiting" ? "chat.activity.waiting" : `jobs.status.${item.status}`);
  const close = () => {
    setOpenId(null);
    triggerRef.current?.focus({ preventScroll: true });
  };
  const sub = active?.subagent;
  const bottom = "calc(var(--chat-dock-height, 9rem) + 1rem)";
  // 取中线到输入区能容纳的完整行数的一半，避免列表溢出时整体上移。
  const halfRow = ITEM_HEIGHT / 2;
  const halfHeight = `min(${items.length * halfRow}px, round(down, 50% - ${bottom}, ${halfRow}px))`;

  return (
    <div
      data-activity-rail="true"
      className="pointer-events-none absolute inset-x-0 z-[25] flex flex-row-reverse items-start pl-3"
      style={{
        top: `clamp(3rem, 50% - ${halfHeight}, 100% - ${bottom} - ${ITEM_HEIGHT}px)`,
        bottom,
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpenId(null);
      }}
      onKeyDown={(event) => {
        if (active && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}
    >
      <div
        role="group"
        aria-label={t("chat.activity.title")}
        onScroll={(event) => {
          const list = event.currentTarget;
          setScrollTop(list.scrollTop);
          const offset = index * ITEM_HEIGHT - list.scrollTop;
          if (offset <= -ITEM_HEIGHT || offset >= list.clientHeight) setOpenId(null);
        }}
        style={{ maxHeight: `round(down, 100%, ${ITEM_HEIGHT}px)` }}
        className="pointer-events-auto no-scrollbar max-h-full shrink-0 snap-y snap-mandatory overflow-y-auto overscroll-contain pl-2"
      >
        {items.map((item) => {
          const expanded = item === active;
          const Icon = item.subagent ? Bot : Terminal;
          return (
            <Tooltip
              key={item.id}
              side="left"
              disabled={expanded}
              content={<span className="line-clamp-3 break-all">{item.name}</span>}
            >
              <button
                ref={expanded ? triggerRef : undefined}
                type="button"
                aria-label={`${kind(item)}: ${item.name} · ${status(item)}`}
                aria-haspopup="dialog"
                aria-expanded={expanded}
                aria-controls={expanded ? dialogId : undefined}
                onClick={() => setOpenId(expanded ? null : item.id)}
                style={{ height: ITEM_HEIGHT }}
                className="group flex w-[44px] snap-start cursor-pointer items-center justify-end rounded-l-full focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                <span className="flex h-[36px] w-[40px] items-center rounded-l-full border border-r-0 border-bd-subtle bg-elevated pl-[3px] shadow-md transition-colors group-hover:border-bd-strong group-aria-expanded:border-accent group-aria-expanded:bg-accent-subtle">
                  <span className={`relative grid size-[28px] place-items-center rounded-full ${item.subagent ? "bg-brand text-brand-fg" : "bg-tx-primary text-canvas"}`}>
                    <Icon className="size-[17px]" aria-hidden="true" />
                    <span aria-hidden="true" className={`absolute right-0 bottom-0 size-2 ring-2 ring-elevated ${statusMark[item.status]}`} />
                  </span>
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      {active && (
        <div className="flex h-full min-w-0 w-72 flex-col">
          {/* 靠近底部时先压缩上方间距，让卡片始终留在正文范围内。 */}
          <div style={{ height: Math.max(0, index * ITEM_HEIGHT - scrollTop) }} />
          <div
            ref={dialogRef}
            role="dialog"
            id={dialogId}
            tabIndex={-1}
            aria-label={`${kind(active)}: ${active.name}`}
            className="pragent-animate-popover pointer-events-auto max-h-full shrink-0 overflow-y-auto overscroll-contain rounded-xl border border-bd-strong bg-elevated p-3 text-xs text-tx-primary outline-none dsw-shadow-popover"
          >
            <div className="flex items-center gap-2 text-[11px] text-tx-secondary">
              <span className="font-medium">{kind(active)}</span>
              <span className={`mr-auto ${active.status === "running" ? "text-success" : "text-warning"}`}>
                {status(active)}
              </span>
              <LiveElapsedDuration startedAt={active.startedAt} active className="font-mono tabular-nums" />
              <button
                type="button"
                aria-label={t("chat.dismiss")}
                onClick={close}
                className="-mr-1 grid size-6 cursor-pointer place-items-center rounded-md hover:bg-hover focus-visible:outline-accent"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <div className={`mt-1 whitespace-pre-wrap wrap-anywhere ${sub ? "font-semibold" : "font-mono"}`}>{active.name}</div>
            {sub && sub.label !== sub.name && <p className="mt-1 wrap-anywhere text-tx-secondary">{sub.label}</p>}
            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-tx-secondary empty:hidden">
              {active.detail && <span className="wrap-anywhere">{active.detail}</span>}
              {sub && (
                <button
                  type="button"
                  onClick={() => {
                    close();
                    openInspector(sub.rootSessionId, sub.childId);
                  }}
                  className="flex shrink-0 cursor-pointer items-center gap-1 rounded-md bg-accent-subtle px-2 py-1 font-medium text-accent-ink hover:bg-accent-tint focus-visible:outline-accent"
                >
                  {t("tool.subagent.inspect")}
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
});
