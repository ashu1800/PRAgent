import React, { lazy, Suspense, useEffect, useState } from "react";
import { ContextStatsTab } from "@/components/workbench/ContextStatsTab";
import { FileTreeTab } from "@/components/workbench/FileTreeTab";
import { PlanPaneTab } from "@/components/workbench/PlanPaneTab";
import { TasksPaneTab } from "@/components/workbench/TasksPaneTab";
import { ChangesDiffTab } from "@/components/workbench/ChangesDiffTab";
import { PluginsTab } from "@/components/plugins/PluginsTab";
import { MAIN_VIEWS, type MainView } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";

const TerminalTab = lazy(() =>
  import("@/components/workbench/TerminalTab").then((module) => ({ default: module.TerminalTab }))
);

export const MainViewHost: React.FC<{ activeView: MainView }> = ({ activeView }) => {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const cwd = useWorkspaceStore((s) => s.cwd);
  // 目录和差异按工作区保留，表单按会话保留。终端的生命周期由终端页管理。
  const [visited, setVisited] = useState<Partial<Record<MainView, string>>>({});
  const workspace = `cwd:${cwd}`;
  const session = `session:${sessionId ?? ""}`;
  const scope = (view: MainView) => view === "terminal" ? "terminal"
    : view === "files" || view === "changes" ? workspace : session;
  const activeScope = scope(activeView);
  useEffect(() => {
    if (activeView === "chat") return;
    setVisited((prev) => prev[activeView] === activeScope ? prev : { ...prev, [activeView]: activeScope });
  }, [activeView, activeScope]);

  return MAIN_VIEWS.map((view) => {
    const visible = activeView === view;
    if (view === "chat" || (!visible && visited[view] !== scope(view))) return null;
    return (
      <section
        key={`${view}:${scope(view)}`}
        id={`main-view-${view}`}
        aria-label={t(`wb.tab.${view}`)}
        hidden={!visible}
        className="@container absolute inset-0 min-w-0 overflow-hidden bg-canvas"
      >
        {view === "files" && <FileTreeTab />}
        {view === "changes" && <ChangesDiffTab />}
        {view === "terminal" && (
          <Suspense fallback={<div role="status" className="p-4 text-xs text-tx-muted">{t("common.loading")}</div>}>
            <TerminalTab visible={visible} />
          </Suspense>
        )}
        {view === "plan" && <PlanPaneTab />}
        {view === "tasks" && <TasksPaneTab visible={visible} />}
        {view === "context" && <ContextStatsTab />}
        {view === "plugins" && <PluginsTab />}
      </section>
    );
  });
};
