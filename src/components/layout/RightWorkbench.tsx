import React, { lazy, Suspense, useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { useAppStore, type WorkbenchTab } from "@/stores/useAppStore";
import { Tooltip } from "@/components/ui/Tooltip";
import { useI18n } from "@/lib/i18n";
import { FileTreeTab } from "@/components/workbench/FileTreeTab";
import { ChangesDiffTab } from "@/components/workbench/ChangesDiffTab";
import { PlanPaneTab } from "@/components/workbench/PlanPaneTab";
import { TasksPaneTab } from "@/components/workbench/TasksPaneTab";
import { ContextStatsTab } from "@/components/workbench/ContextStatsTab";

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
    | "wb.tab.context";
}> = [
  { id: "files", labelKey: "wb.tab.files" },
  { id: "changes", labelKey: "wb.tab.changes" },
  { id: "terminal", labelKey: "wb.tab.terminal" },
  { id: "plan", labelKey: "wb.tab.plan" },
  { id: "tasks", labelKey: "wb.tab.tasks" },
  { id: "context", labelKey: "wb.tab.context" },
];

export const RightWorkbench: React.FC<{ visible: boolean }> = ({ visible }) => {
  const workbenchWidth = useAppStore((s) => s.workbenchWidth);
  const setWorkbenchWidth = useAppStore((s) => s.setWorkbenchWidth);
  const setWorkbenchOpen = useAppStore((s) => s.setWorkbenchOpen);
  const persistPrefs = useAppStore((s) => s.persistPrefs);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const { t } = useI18n();

  const dragging = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);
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

  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    dragCleanupRef.current?.();
    dragging.current = true;
    const startX = e.clientX;
    const startWidth = workbenchWidth;

    const onMove = (me: MouseEvent) => {
      if (!dragging.current) return;
      const delta = startX - me.clientX;
      setWorkbenchWidth(startWidth + delta);
    };

    const cleanup = () => {
      dragging.current = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    const onUp = () => {
      cleanup();
      persistPrefs();
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  return (
    <aside
      style={{ width: workbenchWidth }}
      aria-hidden={!visible}
      className={`relative h-full shrink-0 flex-col border-l-[0.5px] border-bd-divider bg-canvas max-md:fixed max-md:right-0 max-md:top-[var(--ui-titlebar-h)] max-md:bottom-0 max-md:z-40 max-md:shadow-2xl ${
        visible ? "flex" : "hidden"
      }`}
    >
      {/* 8px straddling drag handle */}
      <div
        onMouseDown={onMouseDown}
        className="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group"
        title={t("wb.resizeTip")}
      >
        <div className="mx-auto h-full w-[2px] bg-transparent group-hover:bg-accent/50 transition-colors" />
      </div>

      {/* Compact Pane Switcher Bar */}
      <div className="flex h-8 shrink-0 items-center justify-between gap-1 border-b-[0.5px] border-bd-subtle px-2">
        <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
          {PANE_TABS.map(({ id, labelKey }) => {
            const active = activeWorkbenchTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => setActiveWorkbenchTab(id)}
                className={`shrink-0 rounded-[var(--ui-radius-pill)] px-2 py-0.5 text-[11.5px] transition-colors cursor-pointer ${
                  active
                    ? "bg-active text-tx-primary font-medium"
                    : "text-tx-tertiary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                {t(labelKey)}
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
          <div className="h-full">
            <FileTreeTab />
          </div>
        )}
        {activeWorkbenchTab === "changes" && (
          <div className="h-full">
            <ChangesDiffTab />
          </div>
        )}
        {terminalMounted && (
          <div className={activeWorkbenchTab === "terminal" ? "h-full" : "hidden"}>
            <Suspense fallback={null}>
              <TerminalTab visible={visible && activeWorkbenchTab === "terminal"} />
            </Suspense>
          </div>
        )}
        {activeWorkbenchTab === "plan" && (
          <div className="h-full">
            <PlanPaneTab />
          </div>
        )}
        {activeWorkbenchTab === "tasks" && (
          <div className="h-full">
            <TasksPaneTab visible={visible} />
          </div>
        )}
        {activeWorkbenchTab === "context" && (
          <div className="h-full">
            <ContextStatsTab />
          </div>
        )}
      </div>
    </aside>
  );
};
