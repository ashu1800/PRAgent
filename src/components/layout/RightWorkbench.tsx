import React, { useEffect, useRef } from "react";
import { Files, GitCompare, Terminal as TerminalIcon, Cpu } from "lucide-react";
import { useAppStore, type WorkbenchTab } from "@/stores/useAppStore";
import { useI18n, type I18nKey } from "@/lib/i18n";
import { FileTreeTab } from "@/components/workbench/FileTreeTab";
import { ChangesDiffTab } from "@/components/workbench/ChangesDiffTab";
import { TerminalTab } from "@/components/workbench/TerminalTab";
import { ContextStatsTab } from "@/components/workbench/ContextStatsTab";

const TABS: {
  id: WorkbenchTab;
  labelKey: I18nKey;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { id: "files", labelKey: "wb.tab.files", icon: Files },
  { id: "changes", labelKey: "wb.tab.changes", icon: GitCompare },
  { id: "terminal", labelKey: "wb.tab.terminal", icon: TerminalIcon },
  { id: "context", labelKey: "wb.tab.context", icon: Cpu },
];

export const RightWorkbench: React.FC<{ visible: boolean }> = ({ visible }) => {
  const workbenchWidth = useAppStore((s) => s.workbenchWidth);
  const setWorkbenchWidth = useAppStore((s) => s.setWorkbenchWidth);
  const persistPrefs = useAppStore((s) => s.persistPrefs);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);
  const { t } = useI18n();

  const dragging = useRef(false);
  const dragCleanupRef = useRef<(() => void) | null>(null);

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
      className={`relative h-full shrink-0 flex-col border-l-[0.5px] border-bd-divider bg-canvas max-md:fixed max-md:right-0 max-md:top-[36px] max-md:bottom-0 max-md:z-40 max-md:shadow-2xl ${
        visible ? "flex" : "hidden"
      }`}
    >
      {/* 8px straddling drag handle (DSH AppFrame.module.css) */}
      <div
        onMouseDown={onMouseDown}
        className="absolute -left-1 top-0 bottom-0 w-2 cursor-col-resize z-20 group"
        title={t("wb.resizeTip")}
      >
        <div className="mx-auto h-full w-[2px] bg-transparent group-hover:bg-accent/50 transition-colors" />
      </div>

      {/* DSH 38px Tab Strip with 2px DeepSeek Blue active bottom underline */}
      <div className="flex h-[38px] shrink-0 items-stretch gap-5 border-b-[0.5px] border-bd-divider px-4 bg-sidebar/50">
        {TABS.map((tab) => {
          const Icon = tab.icon;
          const active = activeWorkbenchTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveWorkbenchTab(tab.id)}
              className={`relative flex items-center gap-1.5 text-[13px] font-medium transition-colors cursor-pointer ${
                active
                  ? "text-accent after:content-[''] after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[2px] after:rounded-full after:bg-accent"
                  : "text-tx-tertiary hover:text-tx-primary"
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t(tab.labelKey)}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Body */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        <div className={activeWorkbenchTab === "files" ? "h-full" : "hidden"}>
          <FileTreeTab />
        </div>
        <div className={activeWorkbenchTab === "changes" ? "h-full" : "hidden"}>
          <ChangesDiffTab />
        </div>
        <div className={activeWorkbenchTab === "terminal" ? "h-full" : "hidden"}>
          <TerminalTab visible={visible && activeWorkbenchTab === "terminal"} />
        </div>
        <div className={activeWorkbenchTab === "context" ? "h-full" : "hidden"}>
          <ContextStatsTab />
        </div>
      </div>
    </aside>
  );
};
