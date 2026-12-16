import React from "react";
import type { PluginPanelPlacement } from "@/lib/plugins";
import { usePluginStore } from "@/stores/usePluginStore";
import { PluginUiPanel } from "./PluginUiPanel";

interface PluginPanelsProps {
  placement: PluginPanelPlacement;
  pluginId?: string;
  sessionId?: string;
  className?: string;
  panelClassName?: string;
  defaultHeight?: number;
}

/** Renders enabled SDK plugin UI panels for one host placement. */
export const PluginPanels: React.FC<PluginPanelsProps> = ({
  placement,
  pluginId,
  sessionId,
  className,
  panelClassName,
  defaultHeight,
}) => {
  const plugins = usePluginStore((state) => state.plugins);
  const panels = plugins.flatMap((plugin) => {
    if (pluginId && plugin.id !== pluginId) return [];
    if (!plugin.enabled || plugin.error) return [];
    return (plugin.panels ?? [])
      .filter(
        (panel) =>
          panel.ui === "ui.html" &&
          (panel.placement ?? "workbench") === placement
      )
      .map((panel) => ({ plugin, panel }));
  });
  if (panels.length === 0) return null;
  return (
    <div className={className}>
      {panels.map(({ plugin, panel }) => (
        <PluginUiPanel
          key={`${plugin.id}:${panel.id}`}
          plugin={plugin}
          panel={panel}
          sessionId={sessionId}
          className={panelClassName}
          defaultHeight={defaultHeight}
        />
      ))}
    </div>
  );
};
