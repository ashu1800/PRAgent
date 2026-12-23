import React, { useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { SkillsSettings } from "./SkillsSettings";
import { McpSettings } from "./McpSettings";
import { ProjectMcpSettings } from "./ProjectMcpSettings";

type ExtensionTab = "skills" | "mcp";

export const ExtensionsSettings: React.FC<{ initialTab?: ExtensionTab }> = ({ initialTab = "skills" }) => {
  const { t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const [tab, setTab] = useState<ExtensionTab>(initialTab);

  return (
    <div className="space-y-4">
      <div className="dsw-settings-segmented" role="group" aria-label={t("extensions.tabsLabel")}>
        {([
          { id: "skills", labelKey: "extensions.tab.skills" },
          { id: "mcp", labelKey: "extensions.tab.mcp" },
        ] as const).map((item) => {
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={active}
              data-active={active || undefined}
              onClick={() => setTab(item.id)}
              className="dsw-settings-segment cursor-pointer"
            >
              {t(item.labelKey)}
            </button>
          );
        })}
      </div>
      {tab === "skills" ? (
        <SkillsSettings />
      ) : (
        <div className="space-y-4">
          <McpSettings />
          {cwd && <ProjectMcpSettings key={cwd} cwd={cwd} />}
        </div>
      )}
    </div>
  );
};
