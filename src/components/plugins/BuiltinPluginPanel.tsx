import React from "react";
import { TimelinePanel } from "@/components/timeline/TimelinePanel";
import { useI18n } from "@/lib/i18n";
import type { PluginInfo } from "@/lib/plugins";
import { useSessionStore } from "@/stores/useSessionStore";

export const BuiltinPluginPanel: React.FC<{ plugin: PluginInfo }> = ({ plugin }) => {
  const { t } = useI18n();
  const controlTimelineTask = useSessionStore((state) => state.controlTimelineTask);
  const setTimelinePriority = useSessionStore((state) => state.setTimelinePriority);
  const annotateTimeline = useSessionStore((state) => state.annotateTimeline);
  const importTimelineTree = useSessionStore((state) => state.importTimelineTree);
  const importTimelineFromPath = useSessionStore((state) => state.importTimelineFromPath);
  const removeTimelineTree = useSessionStore((state) => state.removeTimelineTree);
  if (!plugin.enabled) return null;

  switch (plugin.panels?.find((panel) => panel.builtinPanel)?.builtinPanel) {
    case "timeline":
      return (
        <section aria-label={t("plugins.timelinePanel")} className="min-w-0">
          <TimelinePanel
            hostApi={{
              controlTimelineTask,
              setTimelinePriority,
              annotateTimeline,
              importTimelineTree,
              importTimelineFromPath,
              removeTimelineTree,
            }}
          />
        </section>
      );
    default:
      return null;
  }
};
