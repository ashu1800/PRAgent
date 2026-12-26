import React, { lazy, Suspense, useEffect, useState } from "react";
import { PluginUiPanel } from "@/components/plugins/PluginUiPanel";
import { listPluginToolTabs, pluginToolTabLabel } from "@/lib/plugins";
import { MAIN_VIEWS, type MainView } from "@/stores/useAppStore";
import { usePluginStore } from "@/stores/usePluginStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";

const FileTreeTab = lazy(() =>
  import("@/components/workbench/FileTreeTab").then((module) => ({ default: module.FileTreeTab }))
);
const PlanPaneTab = lazy(() =>
  import("@/components/workbench/PlanPaneTab").then((module) => ({ default: module.PlanPaneTab }))
);
const ChangesDiffTab = lazy(() =>
  import("@/components/workbench/ChangesDiffTab").then((module) => ({ default: module.ChangesDiffTab }))
);
const PluginsTab = lazy(() =>
  import("@/components/plugins/PluginsTab").then((module) => ({ default: module.PluginsTab }))
);
const TerminalTab = lazy(() =>
  import("@/components/workbench/TerminalTab").then((module) => ({ default: module.TerminalTab }))
);

export const MainViewHost: React.FC<{ activeView: MainView }> = ({ activeView }) => {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const cwd = useWorkspaceStore((s) => s.cwd);
  const plugins = usePluginStore((s) => s.plugins);
  const pluginTabs = listPluginToolTabs(plugins);
  // 目录和差异按工作区保留，表单按会话保留。终端的生命周期由终端页管理。
  const [visited, setVisited] = useState<Record<string, string>>({});
  const workspace = `cwd:${cwd}`;
  const session = `session:${sessionId ?? ""}`;
  const scope = (view: MainView) => view === "terminal" ? "terminal"
    : view === "files" || view === "changes" ? workspace : session;
  const activeScope = scope(activeView);
  useEffect(() => {
    if (activeView === "chat") return;
    setVisited((prev) => prev[activeView] === activeScope ? prev : { ...prev, [activeView]: activeScope });
  }, [activeView, activeScope]);

  return (
    <>
      {MAIN_VIEWS.map((view) => {
        if (view === "chat") return null;
        const visible = activeView === view;
        // 恢复标签时先提供 aria-controls 对应的面板，内容仍按原作用域按需挂载。
        const mounted = visible || visited[view] === scope(view);
        return (
          <section
            key={`${view}:${scope(view)}`}
            id={`main-view-${view}`}
            role="tabpanel"
            aria-label={t(`wb.tab.${view}`)}
            hidden={!visible}
            className="@container absolute inset-0 min-w-0 overflow-hidden bg-canvas"
          >
            {mounted && (
              <Suspense
                fallback={
                  <div role="status" aria-label={t("common.loading")} className="flex h-full flex-col gap-3 p-5">
                    <div className="pragent-skeleton h-5 w-40" />
                    <div className="pragent-skeleton h-3 w-full max-w-[460px]" />
                    <div className="pragent-skeleton h-3 w-full max-w-[380px]" />
                    <div className="pragent-skeleton mt-2 h-32 w-full" />
                  </div>
                }
              >
                {view === "files" && <FileTreeTab visible={visible} />}
                {view === "changes" && <ChangesDiffTab visible={visible} />}
                {view === "terminal" && <TerminalTab visible={visible} />}
                {view === "plan" && <PlanPaneTab />}
                {view === "plugins" && <PluginsTab />}
              </Suspense>
            )}
          </section>
        );
      })}
      {pluginTabs.map(({ id, plugin, panel }) => {
        const visible = activeView === id;
        const mounted = visible || visited[id] === session;
        return (
          <section
            key={`${id}:${session}`}
            id={`main-view-${id}`}
            role="tabpanel"
            aria-label={pluginToolTabLabel(plugin, panel)}
            hidden={!visible}
            className="@container absolute inset-0 min-w-0 overflow-hidden bg-canvas"
          >
            {mounted && (
              <div className="mx-auto h-full w-full max-w-[1280px] p-3 @min-[760px]:p-5">
                <PluginUiPanel
                  plugin={plugin}
                  panel={panel}
                  sessionId={sessionId}
                  defaultHeight={520}
                />
              </div>
            )}
          </section>
        );
      })}
    </>
  );
};
