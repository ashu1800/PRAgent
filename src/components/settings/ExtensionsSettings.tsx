import React, { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { SkillsSettings } from "./SkillsSettings";
import { McpSettings } from "./McpSettings";
import { ProjectMcpSettings } from "./ProjectMcpSettings";
import { SettingsPageHeader } from "./SettingsPageHeader";

type ExtensionTab = "skills" | "mcp";

export const ExtensionsSettings: React.FC<{ initialTab?: ExtensionTab }> = ({ initialTab }) => {
  const { t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const [tab, setTab] = useState<ExtensionTab>(initialTab ?? "skills");
  const [scope, setScope] = useState<"global" | "project">("global");

  // 搜索命中具体页签时切换；清空搜索传入 undefined 时保留用户手动选择。
  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab]);

  return (
    <div className="space-y-4">
      <SettingsPageHeader title={t("settings.nav.extensions")} />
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
              data-setting={item.id === "skills" ? "extension.skills" : "extension.mcp"}
              onClick={() => setTab(item.id)}
              className="dsw-settings-segment cursor-pointer"
            >
              {t(item.labelKey)}
            </button>
          );
        })}
      </div>
      {tab === "skills" ? (
        <SkillsSettings embedded />
      ) : (
        <div className="space-y-4">
          <div className="dsw-settings-segmented" role="group" aria-label="MCP">
            {(["global", "project"] as const).map((id) => (
              <button key={id} type="button" className="dsw-settings-segment cursor-pointer" aria-pressed={scope === id}
                data-active={scope === id || undefined} onClick={() => setScope(id)}>
                {t(id === "global" ? "extensions.mcpGlobal" : "extensions.mcpProject")}
              </button>
            ))}
          </div>
          {scope === "global" ? <McpSettings embedded /> : cwd ? <ProjectMcpSettings key={cwd} cwd={cwd} /> : (
            <p className="text-sm text-tx-secondary">{t("extensions.mcpNoProject")}</p>
          )}
        </div>
      )}
    </div>
  );
};
