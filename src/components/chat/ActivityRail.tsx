import { memo, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpRight, Bot, Loader2, Square, Terminal, X } from "lucide-react";
import { LiveElapsedDuration } from "@/components/ui/LiveElapsedDuration";
import { Tooltip } from "@/components/ui/Tooltip";
import { useBashJobs } from "@/hooks/useBashJobs";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionLive } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import type { SubagentInfo } from "@/types/ipc";

interface Activity {
  id: string;
  name: string;
  detail?: string;
  startedAt?: number;
  status: "running" | "waiting" | "stopping";
  jobId?: string;
  subagent?: SubagentInfo;
}

interface ActivitySnapshot {
  items: Activity[];
  tops: Record<string, number>;
  indices: Record<string, number>;
  railTop: number;
  scrollTop: number;
}

interface GhostActivity {
  key: number;
  item: Activity;
  top: number;
}

const ITEM_HEIGHT = 44;
const ACTIVITY_ENTER_MS = 240;
const ACTIVITY_EXIT_MS = 190;
const ACTIVITY_BADGE_MS = 220;
const ACTIVITY_DOT_MS = 180;
const ACTIVITY_MOVE_MS = 260;
const ACTIVITY_REORDER_MS = 320;
const ACTIVITY_RAIL_MS = 220;
const MOTION_EASE_OUT = "cubic-bezier(0.22, 0.61, 0.36, 1)";
const ACTIVITY_EASE_SETTLE = "cubic-bezier(0.22, 1, 0.36, 1)";

function playActivityAnimation(
  animations: Map<string, Animation>,
  key: string,
  element: Element,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
  onFinish?: () => void
): Animation {
  animations.get(key)?.cancel();
  const animation = element.animate(keyframes, options);
  animations.set(key, animation);
  const settle = () => {
    if (animations.get(key) !== animation) return;
    animations.delete(key);
    onFinish?.();
  };
  animation.addEventListener("finish", settle);
  animation.addEventListener("cancel", () => {
    if (animations.get(key) === animation) animations.delete(key);
  });
  return animation;
}

function emptySnapshot(railTop = 0): ActivitySnapshot {
  return { items: [], tops: {}, indices: {}, railTop, scrollTop: 0 };
}
const statusMark = {
  running: "rounded-full bg-success",
  waiting: "rounded-full border-[1.5px] border-warning bg-[var(--activity-tab-bg)]",
  stopping: "rounded-[2px] bg-warning",
};
const inlineStatusMark = {
  running: "rounded-full bg-success",
  waiting: "rounded-full border-[1.5px] border-warning bg-transparent",
  stopping: "rounded-[1.5px] bg-warning",
};

export const ActivityRail = memo(function ActivityRail({ sessionId, running }: {
  sessionId: string;
  running: boolean;
}) {
  const { t, locale } = useI18n();
  const visible = useAppStore((s) => s.activeMainView === "chat");
  const subagents = useSubagentStore((s) => s.subagentTrees[sessionId]?.subagents);
  const openInspector = useSubagentStore((s) => s.openSubagentInspector);
  const liveTools = useSessionLive((s) => s.liveTools);
  const inlineCommand = useSessionLive((s) => s.liveInlineBash?.command);
  const inlineStartedAt = useSessionLive((s) => s.liveInlineBash?.startedAt);
  const jobs = useBashJobs(sessionId, running);
  const [order, setOrder] = useState(() => new Map<string, number>());
  const [stopRequests, setStopRequests] = useState<string[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [ghosts, setGhosts] = useState<GhostActivity[]>([]);
  const [frozenRailTop, setFrozenRailTop] = useState<number | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const groupRef = useRef<HTMLDivElement>(null);
  const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
  const prevLayoutRef = useRef<ActivitySnapshot | null>(null);
  const layoutReadyRef = useRef(false);
  const ghostSeqRef = useRef(0);
  const ghostTimersRef = useRef(new Map<number, number>());
  const animationsRef = useRef(new Map<string, Animation>());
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
  if (inlineCommand) {
    items.push({ id: "inline", name: inlineCommand, startedAt: inlineStartedAt, status: "running" });
  }
  if (jobs) {
    for (const job of jobs.jobs) {
      items.push({
        id: `job:${job.jobId}`,
        jobId: job.jobId,
        name: job.command,
        detail: job.agentName ? t("jobs.ownerChild", { name: job.agentName }) : job.jobId,
        startedAt: jobs.fetchedAt - job.elapsedMs,
        status: job.status === "stopping" || stopRequests.includes(job.jobId) ? "stopping" : "running",
      });
    }
  }

  // 已显示的项保持原顺序；只有同一批新出现的项才按启动时间排序。
  const rank = (item: Activity) => order.get(item.id) ?? order.size;
  items.sort((a, b) => rank(a) - rank(b) || (a.startedAt ?? 0) - (b.startedAt ?? 0));
  if (items.length !== order.size || items.some((item) => !order.has(item.id))) {
    const nextOrder = new Map(items.map((item, i) => [item.id, i]));
    setOrder(nextOrder);
    if (stopRequests.length) setStopRequests(stopRequests.filter((id) => nextOrder.has(`job:${id}`)));
  }

  const index = items.findIndex((item) => item.id === openId);
  const active = visible ? items[index] : undefined;
  const hasItems = visible && items.length > 0;
  const itemKey = items.map((item) => item.id).join("\u001f");

  const reduced = useReducedEffects();
  useLayoutEffect(() => {
    const clearTimers = () => {
      for (const timer of ghostTimersRef.current.values()) window.clearTimeout(timer);
      ghostTimersRef.current.clear();
    };
    if (!visible || reduced) {
      clearTimers();
      for (const animation of animationsRef.current.values()) animation.cancel();
      animationsRef.current.clear();
      for (const button of buttonRefs.current.values()) delete button.dataset.activityMotion;
      setGhosts((prev) => (prev.length ? [] : prev));
    }
    if (!visible) {
      prevLayoutRef.current = null;
      layoutReadyRef.current = false;
      return;
    }

    const old = prevLayoutRef.current;
    const oldIds = old?.items.map((item) => item.id) ?? [];
    const newIds = items.map((item) => item.id);
    const oldIdSet = new Set(oldIds);
    const newIdSet = new Set(newIds);
    const removedItems = old ? old.items.filter((item) => !newIdSet.has(item.id)) : [];
    const addedItems = old ? items.filter((item) => !oldIdSet.has(item.id)) : [];

    if (!layoutReadyRef.current) {
      layoutReadyRef.current = true;
      if (items.length === 0) {
        prevLayoutRef.current = emptySnapshot();
        return;
      }
      const railEl = railRef.current;
      const groupEl = groupRef.current;
      if (!railEl || !groupEl) return;
      const snapshot: ActivitySnapshot = {
        items,
        tops: {},
        indices: {},
        // CSS 居中可以落在半像素，退场时不能沿用 offsetTop 的整数值。
        railTop: parseFloat(getComputedStyle(railEl).top),
        scrollTop: groupEl.scrollTop,
      };
      items.forEach((item, itemIndex) => {
        const button = buttonRefs.current.get(item.id);
        snapshot.tops[item.id] = button?.offsetTop ?? itemIndex * ITEM_HEIGHT;
        snapshot.indices[item.id] = itemIndex;
      });
      prevLayoutRef.current = snapshot;
      return;
    }

    if (!reduced && (removedItems.length || addedItems.some((item) => ghosts.some((ghost) => ghost.item.id === item.id)))) {
      for (const item of removedItems) {
        for (const suffix of [":move", ":enter", ":badge", ":dot"]) {
          animationsRef.current.get(`${item.id}${suffix}`)?.cancel();
        }
      }
      if (removedItems.length) {
        const nextGhosts = removedItems.map((item) => ({
          key: ++ghostSeqRef.current,
          item,
          top: (old?.tops[item.id] ?? (old?.indices[item.id] ?? 0) * ITEM_HEIGHT) - (old?.scrollTop ?? 0),
        }));
        setGhosts((prev) => [
          ...prev.filter((ghost) => !newIdSet.has(ghost.item.id)),
          ...nextGhosts,
        ]);
        for (const ghost of nextGhosts) {
          const timer = window.setTimeout(() => {
            ghostTimersRef.current.delete(ghost.key);
            setGhosts((prev) => prev.filter((entry) => entry.key !== ghost.key));
          }, ACTIVITY_EXIT_MS);
          ghostTimersRef.current.set(ghost.key, timer);
        }
      } else if (addedItems.length) {
        setGhosts((prev) => {
          const kept = prev.filter((ghost) => !newIdSet.has(ghost.item.id));
          return kept.length === prev.length ? prev : kept;
        });
      }
    }

    if (items.length === 0) {
      if (old && removedItems.length && !reduced) setFrozenRailTop(old.railTop);
      prevLayoutRef.current = emptySnapshot(old?.railTop ?? 0);
      return;
    }

    const railEl = railRef.current;
    const groupEl = groupRef.current;
    if (!railEl || !groupEl) return;
    const newSnapshot: ActivitySnapshot = {
      items,
      tops: {},
      indices: {},
      railTop: parseFloat(getComputedStyle(railEl).top),
      scrollTop: groupEl.scrollTop,
    };
    items.forEach((item, itemIndex) => {
      const button = buttonRefs.current.get(item.id);
      newSnapshot.tops[item.id] = button?.offsetTop ?? itemIndex * ITEM_HEIGHT;
      newSnapshot.indices[item.id] = itemIndex;
    });
    prevLayoutRef.current = newSnapshot;

    if (reduced) return;

    const animateAddedItems = (entering: Activity[]) => {
      entering.forEach((item, addIndex) => {
        const button = buttonRefs.current.get(item.id);
        if (!button) return;
        const delay = Math.min(addIndex * 26, 78);
        playActivityAnimation(
          animationsRef.current,
          `${item.id}:enter`,
          button,
          [
            { opacity: 0, transform: "translate3d(8px, 0, 0) scale(0.96)" },
            { opacity: 1, transform: "translate3d(0, 0, 0) scale(1)" },
          ],
          { duration: ACTIVITY_ENTER_MS, delay, easing: MOTION_EASE_OUT, fill: "backwards" }
        );
        const badge = button.querySelector<HTMLElement>(".pragent-activity-badge");
        if (badge) {
          playActivityAnimation(
            animationsRef.current,
            `${item.id}:badge`,
            badge,
            [
              { opacity: 0.55, transform: "scale(0.88)" },
              { opacity: 1, transform: "scale(1)" },
            ],
            { duration: ACTIVITY_BADGE_MS, delay: delay + 35, easing: ACTIVITY_EASE_SETTLE, fill: "backwards" }
          );
        }
        const dot = button.querySelector<HTMLElement>("[data-activity-status-dot]");
        if (dot) {
          playActivityAnimation(
            animationsRef.current,
            `${item.id}:dot`,
            dot,
            [
              { opacity: 0, transform: "scale(0.78)" },
              { opacity: 1, transform: "scale(1)" },
            ],
            { duration: ACTIVITY_DOT_MS, delay: delay + 110, easing: "ease-out", fill: "backwards" }
          );
        }
      });
    };

    if (!old) {
      animateAddedItems(addedItems);
      return;
    }

    const railDelta = old.railTop - newSnapshot.railTop;
    if (Math.abs(railDelta) > 0.5) {
      playActivityAnimation(
        animationsRef.current,
        "rail",
        railEl,
        [
          { transform: `translate3d(0, ${railDelta}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        { duration: ACTIVITY_RAIL_MS, easing: MOTION_EASE_OUT }
      );
    }

    if (old.items.length === 0) {
      animateAddedItems(addedItems);
      return;
    }

    const oldOrder = old.items.map((item) => item.id);
    const commonOldOrder = oldOrder.filter((id) => newIdSet.has(id));
    const commonNewOrder = newIds.filter((id) => oldIdSet.has(id));
    const reordered = commonNewOrder.some((id, commonIndex) => id !== commonOldOrder[commonIndex]);
    const oldCommonRank = new Map(commonOldOrder.map((id, commonIndex) => [id, commonIndex]));
    const newCommonRank = new Map(commonNewOrder.map((id, commonIndex) => [id, commonIndex]));
    const changeIndices = [
      ...addedItems.map((item) => newIds.indexOf(item.id)),
      ...removedItems.map((item) => oldOrder.indexOf(item.id)),
    ].filter((changeIndex) => changeIndex >= 0);
    const staggerFor = (itemIndex: number) =>
      changeIndices.length
        ? Math.min(...changeIndices.map((changeIndex) => Math.abs(itemIndex - changeIndex))) * 8
        : 0;

    for (const item of items) {
      if (!oldIdSet.has(item.id)) continue;
      const oldTop = old.tops[item.id] ?? (old.indices[item.id] ?? 0) * ITEM_HEIGHT;
      const newTop = newSnapshot.tops[item.id] ?? (newSnapshot.indices[item.id] ?? 0) * ITEM_HEIGHT;
      const delta = oldTop - newTop;
      if (Math.abs(delta) < 0.5) continue;
      const button = buttonRefs.current.get(item.id);
      if (!button) continue;
      const lifted = reordered && oldCommonRank.get(item.id) !== newCommonRank.get(item.id);
      const delay = lifted ? 0 : Math.min(staggerFor(newSnapshot.indices[item.id] ?? 0), 56);
      delete button.dataset.activityMotion;
      if (lifted) {
        button.dataset.activityMotion = "reorder";
        playActivityAnimation(
          animationsRef.current,
          `${item.id}:move`,
          button,
          [
            { transform: `translate3d(0, ${delta}px, 0) scale(1)`, offset: 0 },
            {
              transform: `translate3d(0, ${delta >= 0 ? -1 : 1}px, 0) scale(1.01)`,
              offset: 0.78,
            },
            { transform: "translate3d(0, 0, 0) scale(1)", offset: 1 },
          ],
          { duration: ACTIVITY_REORDER_MS, delay, easing: MOTION_EASE_OUT, fill: "backwards" },
          () => {
            delete button.dataset.activityMotion;
          }
        );
      } else {
        playActivityAnimation(
          animationsRef.current,
          `${item.id}:move`,
          button,
          [
            { transform: `translate3d(0, ${delta}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ],
          { duration: ACTIVITY_MOVE_MS, delay, easing: MOTION_EASE_OUT, fill: "backwards" }
        );
      }
    }

    animateAddedItems(addedItems);
  }, [itemKey, visible, reduced]);

  useEffect(() => {
    return () => {
      for (const timer of ghostTimersRef.current.values()) window.clearTimeout(timer);
      ghostTimersRef.current.clear();
      for (const animation of animationsRef.current.values()) animation.cancel();
      animationsRef.current.clear();
    };
  }, []);

  useLayoutEffect(() => {
    if (active) dialogRef.current?.focus({ preventScroll: true });
    else setOpenId(null);
    if (!hasItems) setScrollTop(0);
  }, [active?.id, hasItems]);

  if (!visible || (items.length === 0 && ghosts.length === 0)) return null;

  const kind = (item: Activity) =>
    t(item.subagent ? "chat.activity.subagent" : "chat.activity.process");
  const status = (item: Activity) =>
    t(item.status === "waiting" ? "chat.activity.waiting" : `jobs.status.${item.status}`);
  const close = () => {
    const targetId = openId;
    setOpenId(null);
    if (targetId) buttonRefs.current.get(targetId)?.focus({ preventScroll: true });
  };
  const stopProcess = async () => {
    if (!active?.jobId || active.status !== "running") return;
    const { jobId } = active;
    // 禁用按钮前把焦点留在卡片内，避免失焦关闭。由正常轮询确认退出并投递完成通知。
    dialogRef.current?.focus({ preventScroll: true });
    setStopRequests((ids) => [...ids, jobId]);
    try {
      await api.jobsStop(sessionId, jobId);
    } catch {
      setStopRequests((ids) => ids.filter((id) => id !== jobId));
      appToast.error(t("chat.activity.stopFailed"));
    }
  };
  const stopping = active?.status === "stopping";
  const cardWidth = active?.jobId ? (locale === "en" ? "w-[360px]" : "w-[300px]") : "w-72";
  const sub = active?.subagent;
  const bottom = "calc(var(--chat-dock-height, 9rem) + 1rem)";
  // 取中线到输入区能容纳的完整行数的一半，避免列表溢出时整体上移。
  const halfRow = ITEM_HEIGHT / 2;
  const halfHeight = `min(${items.length * halfRow}px, round(down, 50% - ${bottom}, ${halfRow}px))`;
  const frozen = items.length === 0 && ghosts.length > 0 && frozenRailTop !== null;

  return (
    <div
      ref={railRef}
      data-activity-rail="true"
      className="pointer-events-none absolute inset-x-0 z-[25] flex flex-row-reverse items-start pl-3"
      style={{
        top: frozen
          ? `${frozenRailTop}px`
          : `clamp(3rem, 50% - ${halfHeight}, 100% - ${bottom} - ${ITEM_HEIGHT}px)`,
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
        ref={groupRef}
        role="group"
        aria-label={t("chat.activity.title")}
        onScroll={(event) => {
          const list = event.currentTarget;
          setScrollTop(list.scrollTop);
          const offset = index * ITEM_HEIGHT - list.scrollTop;
          if (offset <= -ITEM_HEIGHT || offset >= list.clientHeight) setOpenId(null);
        }}
        style={{ maxHeight: `round(down, 100%, ${ITEM_HEIGHT}px)` }}
        className="pointer-events-auto no-scrollbar relative max-h-full shrink-0 snap-y snap-mandatory overflow-y-auto overscroll-contain pl-2"
      >
        {items.map((item) => {
          const expanded = item === active;
          const isSubagent = Boolean(item.subagent);
          const Icon = isSubagent ? Bot : Terminal;
          return (
            <Tooltip
              key={item.id}
              side="left"
              disabled={expanded}
              content={<span className="line-clamp-3 break-all">{item.name}</span>}
            >
              <button
                ref={(node) => {
                  if (node) buttonRefs.current.set(item.id, node);
                  else buttonRefs.current.delete(item.id);
                }}
                type="button"
                aria-label={`${kind(item)}: ${item.name} · ${status(item)}`}
                aria-haspopup="dialog"
                aria-expanded={expanded}
                aria-controls={expanded ? dialogId : undefined}
                onClick={() => setOpenId(expanded ? null : item.id)}
                style={{ height: ITEM_HEIGHT }}
                className="pragent-activity-trigger group flex w-[44px] snap-start cursor-pointer items-center justify-end rounded-l-full focus-visible:outline-none"
              >
                <span
                  data-kind={isSubagent ? "subagent" : "process"}
                  className="pragent-activity-tab"
                >
                  <span
                    data-kind={isSubagent ? "subagent" : "process"}
                    className="pragent-activity-badge"
                  >
                    <Icon
                      className={isSubagent ? "size-[15px]" : "size-[14px]"}
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <span
                      aria-hidden="true"
                      data-activity-status-dot="true"
                      className={`absolute -right-[1px] -bottom-[1px] size-[7px] ring-[1.5px] ring-[var(--activity-tab-bg)] transition-[background-color,border-radius,border-color,box-shadow] duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)] ${statusMark[item.status]}`}
                    />
                  </span>
                </span>
              </button>
            </Tooltip>
          );
        })}
      </div>
      {ghosts.map((ghost) => {
        const isSubagent = Boolean(ghost.item.subagent);
        const Icon = isSubagent ? Bot : Terminal;
        return (
          <div
            key={ghost.key}
            aria-hidden="true"
            data-activity-exit="true"
            style={{ top: ghost.top, height: ITEM_HEIGHT }}
            className="pragent-activity-ghost pointer-events-none absolute right-0 z-[2] flex w-[44px] items-center justify-end"
          >
            <span data-kind={isSubagent ? "subagent" : "process"} className="pragent-activity-tab">
              <span data-kind={isSubagent ? "subagent" : "process"} className="pragent-activity-badge">
                <Icon
                  className={isSubagent ? "size-[15px]" : "size-[14px]"}
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
                <span
                  aria-hidden="true"
                  className={`absolute -right-[1px] -bottom-[1px] size-[7px] ring-[1.5px] ring-[var(--activity-tab-bg)] ${statusMark[ghost.item.status]}`}
                />
              </span>
            </span>
          </div>
        );
      })}
      {active && (
        <div className={`flex h-full min-w-0 flex-col transition-[width] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${cardWidth}`}>
          {/* 靠近底部时先压缩上方间距，让卡片始终留在正文范围内。 */}
          <div
            className="shrink-0 transition-transform duration-[var(--ui-dur-layout)] ease-[var(--ui-ease-out)]"
            style={{ transform: `translate3d(0, ${Math.max(0, index * ITEM_HEIGHT - scrollTop)}px, 0)` }}
          >
          <div
            ref={dialogRef}
            key={active.id}
            role="dialog"
            id={dialogId}
            tabIndex={-1}
            aria-label={`${kind(active)}: ${active.name}`}
            className="pragent-activity-detail pragent-animate-popover pointer-events-auto max-h-full shrink-0 overflow-y-auto overscroll-contain rounded-[var(--ui-radius-popover)] border border-bd-strong bg-elevated p-[12px] text-[12px] text-tx-primary outline-none dsw-shadow-popover"
          >
            <div className="flex items-center gap-1.5 text-[11.5px] text-tx-secondary">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
                <span
                  data-kind={sub ? "subagent" : "process"}
                  className="pragent-activity-kind-pill"
                >
                  {sub ? (
                    <Bot className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Terminal className="size-3 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>{kind(active)}</span>
                </span>
                <span
                  className={`inline-flex min-h-[20px] shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-1.5 py-[1px] text-[11px] font-medium leading-4 transition-colors duration-[var(--ui-dur-snap)] ${
                    active.status === "running"
                      ? "bg-success-bg text-success"
                      : "bg-warning-bg text-warning"
                  }`}
                >
                  <span aria-hidden="true" className={`size-1.5 shrink-0 ${inlineStatusMark[active.status]}`} />
                  {status(active)}
                </span>
                <LiveElapsedDuration
                  startedAt={active.startedAt}
                  active
                  className="ml-auto shrink-0 font-mono text-[11.5px] tabular-nums"
                />
              </div>
              {active.jobId && (
                <Tooltip content={t("chat.activity.stopProcess")} disabled={stopping}>
                  <button
                    type="button"
                    aria-label={t("chat.activity.stopProcess")}
                    aria-busy={stopping}
                    disabled={stopping}
                    onClick={() => void stopProcess()}
                    className="grid size-[28px] shrink-0 cursor-pointer place-items-center rounded-[7px] text-danger transition-colors enabled:hover:bg-danger-bg disabled:cursor-default disabled:text-warning"
                  >
                    {stopping
                      ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      : <Square className="size-3 fill-current" aria-hidden="true" />}
                  </button>
                </Tooltip>
              )}
              <button
                type="button"
                aria-label={t("chat.dismiss")}
                onClick={close}
                className="pragent-dismiss -mr-1"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            </div>
            <div className={`mt-2 whitespace-pre-wrap wrap-anywhere text-[13px] leading-[19px] ${sub ? "font-semibold" : "font-mono"}`}>{active.name}</div>
            {sub && sub.label !== sub.name && <p className="mt-1 wrap-anywhere text-[11px] text-tx-secondary">{sub.label}</p>}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[12px] text-tx-secondary empty:hidden">
              {active.detail && <span className="wrap-anywhere">{active.detail}</span>}
              {sub && (
                <button
                  type="button"
                  data-tone="accent"
                  onClick={() => {
                    close();
                    openInspector(sub.rootSessionId, sub.childId);
                  }}
                  className="pragent-composer-pill inline-flex h-[28px] shrink-0 cursor-pointer items-center gap-1 px-2.5 text-[12px] font-medium"
                >
                  {t("tool.subagent.inspect")}
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
          </div>
        </div>
      )}
    </div>
  );
});
