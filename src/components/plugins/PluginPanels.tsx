import React, { useCallback, useState } from "react";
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
  const [expandedDock, setExpandedDock] = useState<ReadonlySet<string>>(() => new Set<string>());
  const handleCollapsedChange = useCallback((key: string, collapsed: boolean) => {
    setExpandedDock((prev) => {
      const expanded = prev.has(key);
      if (collapsed === !expanded) return prev;
      const next = new Set(prev);
      if (collapsed) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);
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
  const entries = panels.map(({ plugin, panel }) => {
    const key = `${plugin.id}:${panel.id}`;
    const isDock = (panel.placement ?? "workbench") === "chat-dock";
    return { plugin, panel, key, isDock, collapsed: isDock && !expandedDock.has(key) };
  });
  if (entries.length === 0) return null;
  const allCollapsed = entries.every((entry) => entry.collapsed);
  return (
    <div
      className={className}
      data-plugin-panels-collapsed={allCollapsed ? "true" : undefined}
    >
      {entries.map(({ plugin, panel, key, isDock, collapsed }) => (
        <PluginUiPanel
          key={key}
          plugin={plugin}
          panel={panel}
          sessionId={sessionId}
          className={panelClassName}
          defaultHeight={defaultHeight}
          collapsed={isDock ? collapsed : undefined}
          onCollapsedChange={isDock ? (next) => handleCollapsedChange(key, next) : undefined}
        />
      ))}
    </div>
  );
};
