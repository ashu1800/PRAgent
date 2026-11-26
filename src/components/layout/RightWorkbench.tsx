import React, { useEffect, useRef } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { FileTreeTab } from "@/components/workbench/FileTreeTab";
import { ChangesDiffTab } from "@/components/workbench/ChangesDiffTab";
import { TerminalTab } from "@/components/workbench/TerminalTab";
import { ContextStatsTab } from "@/components/workbench/ContextStatsTab";

export const RightWorkbench: React.FC<{ visible: boolean }> = ({ visible }) => {
  const workbenchWidth = useAppStore((s) => s.workbenchWidth);
  const setWorkbenchWidth = useAppStore((s) => s.setWorkbenchWidth);
  const persistPrefs = useAppStore((s) => s.persistPrefs);
  const activeWorkbenchTab = useAppStore((s) => s.activeWorkbenchTab);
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
      className={`relative h-full shrink-0 flex-col border-l-[0.5px] border-bd-divider bg-canvas max-md:fixed max-md:right-0 max-md:top-[44px] max-md:bottom-0 max-md:z-40 max-md:shadow-2xl ${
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
