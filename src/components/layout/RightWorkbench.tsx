import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  Compass,
  FileDiff,
  FolderTree,
  ListTodo,
  PieChart,
  Puzzle,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { useAppStore, type WorkbenchTab } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { FileTreeTab } from "@/components/workbench/FileTreeTab";
import { ChangesDiffTab } from "@/components/workbench/ChangesDiffTab";
import { PlanPaneTab } from "@/components/workbench/PlanPaneTab";
import { TasksPaneTab } from "@/components/workbench/TasksPaneTab";
import { ContextStatsTab } from "@/components/workbench/ContextStatsTab";
import { RulesPaneTab } from "@/components/workbench/RulesPaneTab";
import { PluginsTab } from "@/components/plugins/PluginsTab";

// xterm + addons (~290 KB) only matter once a terminal is opened; most sessions never do.
const TerminalTab = lazy(() =>
  import("@/components/workbench/TerminalTab").then((m) => ({ default: m.TerminalTab }))
);

const PANE_TABS: ReadonlyArray<{
  id: WorkbenchTab;
  labelKey:
    | "wb.tab.files"
    | "wb.tab.changes"
    | "wb.tab.terminal"
    | "wb.tab.plan"
    | "wb.tab.tasks"
    | "wb.tab.context"
    | "wb.tab.rules"
    | "wb.tab.plugins";
  Icon: React.FC<{ className?: string; strokeWidth?: number }>;
}> = [
  { id: "files", labelKey: "wb.tab.files", Icon: FolderTree },
  { id: "changes", labelKey: "wb.tab.changes", Icon: FileDiff },
  { id: "terminal", labelKey: "wb.tab.terminal", Icon: Terminal },
  { id: "plan", labelKey: "wb.tab.plan", Icon: Compass },
  { id: "tasks", labelKey: "wb.tab.tasks", Icon: ListTodo },
  { id: "context", labelKey: "wb.tab.context", Icon: PieChart },
  { id: "rules", labelKey: "wb.tab.rules", Icon: ShieldCheck },
  { id: "plugins", labelKey: "wb.tab.plugins", Icon: Puzzle },
];

export const RightWorkbench: React.FC<{ visible: boolean }> = ({ visible }) => {
  const workbenchWidth = useAppStore((s) => s.workbenchWidth);
  const setWorkbenchWidth = useAppStore((s) => s.setWorkbenchWidth);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const persistPrefs = useAppStore((s) => s.persistPrefs);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const changesCount = useWorkspaceStore((s) => s.gitDiff?.files.length ?? 0);
  const liveTerminalCount = useTerminalStore((s) => s.tabs.filter((tab) => !tab.exited).length);
  const rulesEnabled = useSessionStore((s) => Boolean(s.current?.rules?.enabled));
  const planMode = useSessionStore((s) => Boolean(s.current?.planMode));
  const { t } = useI18n();

  const dragging = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const asideRef = useRef<HTMLElement>(null);
  // Latch: once the terminal has been opened it stays mounted (PTY + scrollback) for the
  // life of the workbench, but it is never loaded before the first time it is needed.
  const [terminalMounted, setTerminalMounted] = useState(false);
  useEffect(() => {
    if (activeWorkbenchTab === "terminal") setTerminalMounted(true);
  }, [activeWorkbenchTab]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
    };
  }, []);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    dragCleanupRef.current?.();
    dragging.current = true;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const startX = e.clientX;
    const startWidth = workbenchWidth;
    let latestWidth = startWidth;
    let rafId: number | null = null;
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";

    const applyDomWidth = (width: number) => {
      const clamped = Math.max(320, Math.min(900, Math.round(width)));
      latestWidth = clamped;
      if (asideRef.current) {
        asideRef.current.style.width = `${clamped}px`;
      }
    };

    const onMove = (pe: PointerEvent) => {
      if (!dragging.current) return;
      const delta = startX - pe.clientX;
      latestWidth = Math.max(320, Math.min(900, Math.round(startWidth + delta)));
      if (rafId === null) {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          applyDomWidth(latestWidth);
        });
      }
    };

    const cleanup = () => {
      dragging.current = false;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onUp = () => {
      cleanup();
      setWorkbenchWidth(latestWidth);
      persistPrefs();
    };

    const onCancel = () => {
      cleanup();
      if (asideRef.current) asideRef.current.style.width = `${startWidth}px`;
      setWorkbenchWidth(startWidth);
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
  };

  return (
    <aside
      ref={asideRef}
      style={{ width: workbenchWidth }}
      aria-hidden={!visible}
      className={`relative h-full shrink-0 flex-col border-l-[0.5px] border-bd-divider bg-canvas max-md:fixed max-md:right-0 max-md:top-[var(--ui-titlebar-h)] max-md:bottom-0 max-md:z-40 max-md:max-w-full max-md:shadow-2xl ${
        visible ? "flex pragent-animate-popover" : "hidden"
      }`}
    >
      {/* 8px straddling drag handle */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t("wb.resizeTip")}
        onPointerDown={onPointerDown}
        onDoubleClick={() => {
          setWorkbenchWidth(420);
          persistPrefs();
        }}
        className="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group touch-none"
        title={t("wb.resizeTip")}
      >
        <div className="pragent-resize-rail mx-auto h-full w-[2px] bg-transparent group-hover:bg-accent/50 transition-colors" />
      </div>

      {/* Compact Pane Switcher Bar */}
      <div className="flex h-9 shrink-0 items-center justify-between gap-1 border-b-[0.5px] border-bd-subtle bg-sidebar/40 px-2">
        <div role="tablist" className="flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar">
          {PANE_TABS.map(({ id, labelKey, Icon }, idx) => {
            const active = activeWorkbenchTab === id;
            const badgeCount = id === "changes" && changesCount > 0 ? changesCount : 0;
            const showDot =
              (id === "terminal" && liveTerminalCount > 0) ||
              (id === "rules" && rulesEnabled) ||
              (id === "plan" && planMode);
            return (
              <button
                key={id}
                id={`wb-tab-${id}`}
                type="button"
                role="tab"
                aria-selected={active}
                data-active={active ? "true" : undefined}
                aria-controls={`wb-panel-${id}`}
                tabIndex={active ? 0 : -1}
                onClick={() => setActiveWorkbenchTab(id)}
                onKeyDown={(e) => {
                  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                    e.preventDefault();
                    const delta = e.key === "ArrowRight" ? 1 : -1;
                    const next = PANE_TABS[(idx + delta + PANE_TABS.length) % PANE_TABS.length];
                    if (next) {
                      setActiveWorkbenchTab(next.id);
                      document.getElementById(`wb-tab-${next.id}`)?.focus();
                    }
                  }
                }}
                className={`pragent-wb-tab inline-flex shrink-0 items-center gap-1 rounded-[var(--ui-radius-pill)] px-2 py-1 text-[11.5px] transition-colors cursor-pointer ${
                  active
                    ? "bg-active text-tx-primary font-medium"
                    : "text-tx-tertiary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Icon
                  aria-hidden="true"
                  className={`h-3 w-3 shrink-0 ${active ? "text-accent" : "opacity-75"}`}
                  strokeWidth={1.75}
                />
                <span>{t(labelKey)}</span>
                {badgeCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="pragent-wb-badge rounded-full bg-accent-subtle px-1.5 py-0 font-mono text-[9.5px] leading-3.5 font-semibold text-accent tabular-nums"
                  >
                    {badgeCount}
                  </span>
                )}
                {showDot && (
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                      id === "plan" ? "bg-warning" : "bg-success"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>
        <Tooltip content={t("wb.closePane")} side="bottom">
          <button
            type="button"
            onClick={() => setWorkbenchOpen(false)}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
            aria-label={t("wb.closePane")}
          >
            <X className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
        </Tooltip>
      </div>

      {/* Pane Body: only Terminal stays mounted (to preserve PTY & scrollback); other tabs mount on demand */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {/* ponytail: FileTreeTab 展开状态随 tab 卸载丢失，需保留时提到 useWorkspaceStore */}
        {activeWorkbenchTab === "files" && (
          <div id="wb-panel-files" role="tabpanel" aria-labelledby="wb-tab-files" className="h-full">
            <FileTreeTab />
          </div>
        )}
        {activeWorkbenchTab === "changes" && (
          <div id="wb-panel-changes" role="tabpanel" aria-labelledby="wb-tab-changes" className="h-full">
            <ChangesDiffTab />
          </div>
        )}
        {terminalMounted && (
          <div id="wb-panel-terminal" role="tabpanel" aria-labelledby="wb-tab-terminal" className={activeWorkbenchTab === "terminal" ? "h-full" : "hidden"}>
            <Suspense fallback={null}>
              <TerminalTab visible={visible && activeWorkbenchTab === "terminal"} />
            </Suspense>
          </div>
        )}
        {activeWorkbenchTab === "plan" && (
          <div id="wb-panel-plan" role="tabpanel" aria-labelledby="wb-tab-plan" className="h-full">
            <PlanPaneTab />
          </div>
        )}
        {activeWorkbenchTab === "tasks" && (
          <div id="wb-panel-tasks" role="tabpanel" aria-labelledby="wb-tab-tasks" className="h-full">
            <TasksPaneTab visible={visible} />
          </div>
        )}
        {activeWorkbenchTab === "context" && (
          <div id="wb-panel-context" role="tabpanel" aria-labelledby="wb-tab-context" className="h-full">
            <ContextStatsTab />
          </div>
        )}
        {activeWorkbenchTab === "rules" && (
          <div id="wb-panel-rules" role="tabpanel" aria-labelledby="wb-tab-rules" className="h-full">
            <RulesPaneTab />
          </div>
        )}
        {activeWorkbenchTab === "plugins" && (
          <div id="wb-panel-plugins" role="tabpanel" aria-labelledby="wb-tab-plugins" className="h-full">
            <PluginsTab />
          </div>
        )}
      </div>
    </aside>
  );
};
