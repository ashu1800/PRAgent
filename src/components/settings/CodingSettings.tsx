import React, { useEffect, useId, useState } from "react";
import { ChevronDown, CodeXml, Info } from "lucide-react";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { useI18n } from "@/lib/i18n";
import type { EditMode, PiSettings } from "@/types/ipc";

const toolRows = [
  ["diagnosticsAfterEdit", "verificationLoop"],
  ["codeStructure", "codeStructureIndex"],
  ["codeRefactor", "codeGraph"],
  ["codeAdvisor", "codeDebug"],
  ["codingMcpHints", "teamCoordination"],
] as const;
const tools = toolRows.flat();

type Tool = typeof tools[number];
type Translate = ReturnType<typeof useI18n>["t"];

// Keep tool aliases searchable even when their explanations are folded.
const keywords = [
  "edit editMode exact snapshot diagnostics diagnosticsAfterEdit codeStructure codeStructureIndex",
  "codeRefactor code_refactor code_structure verificationLoop verification loop",
  "record_verification verify verification retest repair hint codingMcpHints coding mcp hints",
  "mcp_search @playwright @context7 playwright context7 deferred ast-grep tree-sitter rust",
  "typescript tsx sqlite repo map repomap outline symbols structural search index declarations",
  "refactor rename impact preview apply multi-file codeAdvisor code_advisor advisor independent",
  "review codeGraph code_graph graph relationship relationships codeDebug code_debug debugpy dap",
  "breakpoint stack locals teamCoordination team_coordination team coordination parallel conflict",
  "dependency receipt 编辑 编辑方式 精确替换 行号 快照 诊断 自动诊断 代码结构 代码重构 重构 重命名 符号重命名 影响 引用 预览 应用 多文件 结构搜索 声明索引",
  "索引 大纲 符号 仓库地图 验证与纠错 验证 纠错 复测 修复提示 停止提示 编程 MCP 按需提示 按需 分组查询 持久会话 临时会话 不自动安装 独立代码审查 独立审查 审查 代码审查",
  "代码关系图 代码关系 声明关系 语义引用 本机脚本调试 脚本调试 调试 断点 栈 局部变量 团队协作建议 团队协作 团队 可并行 写入冲突 依赖 收据 收据核验 核验",
].join(" ").toLowerCase();

export function matchesCodingSettings(query: string, t: Translate) {
  const q = query.trim().toLowerCase();
  return Boolean(q) && (
    keywords.includes(q) || t("settings.codingTools").toLowerCase().includes(q) ||
    t("settings.editMode").toLowerCase().includes(q) || t("settings.editModeDesc").toLowerCase().includes(q) ||
    tools.some((key) => [t(`settings.${key}`), t(`settings.${key}Desc`), t(`settings.${key}Summary`)]
      .some((text) => text.toLowerCase().includes(q)))
  );
}

interface CodingSettingsProps {
  settings: PiSettings;
  saving: boolean;
  updateGlobal: (patch: Partial<PiSettings>) => Promise<void>;
  search: string;
}

export const CodingSettings: React.FC<CodingSettingsProps> = ({ settings, saving, updateGlobal, search }) => {
  const { t } = useI18n();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<Tool | "editMode" | null>(null);
  const count = tools.filter((key) => settings[key]).length;

  useEffect(() => {
    if (matchesCodingSettings(search, t)) setOpen(true);
  }, [search, t]);

  const toolLabel = (key: Tool | "editMode") => {
    const title = t(`settings.${key}`);
    const expanded = detail === key;
    const id = `${panelId}-${key}`;
    return (
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <button
          type="button"
          aria-label={t("settings.codingHelp", { name: title })}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setDetail(expanded ? null : key)}
          className="group flex min-h-6 cursor-pointer items-center gap-1.5 rounded text-left text-[13px] font-medium leading-5 text-tx-primary hover:text-accent-ink focus-visible:outline-2 focus-visible:outline-accent-ink aria-expanded:text-accent-ink"
        >
          {title}
          <Info aria-hidden="true" className={`size-3.5 shrink-0 group-hover:text-accent-ink ${expanded ? "text-accent-ink" : "text-tx-muted"}`} />
        </button>
        {key !== "editMode" && (
          <p id={`${id}-summary`} className="text-[12px] leading-[18px] text-tx-secondary">{t(`settings.${key}Summary`)}</p>
        )}
      </div>
    );
  };

  const explanation = (key: Tool | "editMode") => (
    <p
      id={`${panelId}-${key}`}
      hidden={detail !== key}
      className="col-span-full mb-3 rounded-lg bg-canvas/60 px-3 py-2 text-[12px] leading-5 text-tx-secondary [overflow-wrap:anywhere] @min-[570px]:order-last"
    >
      {t(`settings.${key}Desc`)}
    </p>
  );

  return (
    <section className="@container rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] px-4">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen(!open)}
        className="group flex min-h-16 w-full cursor-pointer items-center gap-1.5 rounded-lg text-left text-tx-primary focus-visible:outline-2 focus-visible:outline-accent-ink"
      >
        <CodeXml className="size-4 shrink-0 text-accent" aria-hidden="true" />
        <span className="flex-1 font-medium">{t("settings.codingTools")}</span>
        <span className="text-[12px] tabular-nums text-tx-secondary">
          {t("settings.codingEnabled", { count, total: tools.length })}
        </span>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg text-tx-secondary group-hover:bg-hover group-hover:text-tx-primary">
          <ChevronDown aria-hidden="true" className={`size-4 motion-safe:transition-transform ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      <div id={panelId} hidden={!open}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-bd-subtle py-3">
          {toolLabel("editMode")}
          <Select
            ariaLabel={t("settings.editMode")}
            disabled={saving}
            value={settings.editMode ?? "auto"}
            onChange={(value) => void updateGlobal({ editMode: value as EditMode })}
            optionClassName="pragent-settings-option"
            className="pragent-input w-[180px] max-w-full px-3 text-[13px] text-tx-primary disabled:opacity-60"
          >
            <option value="auto">{t("settings.editMode.auto")}</option>
            <option value="exact">{t("settings.editMode.exact")}</option>
            <option value="snapshot">{t("settings.editMode.snapshot")}</option>
          </Select>
        </div>
        {explanation("editMode")}
        {toolRows.map((row) => (
          <div key={row[0]} className="grid grid-cols-1 gap-x-9 last:pb-1 @min-[570px]:grid-cols-2">
            {row.map((key) => (
              <React.Fragment key={key}>
                <div className="flex min-w-0 items-center justify-between gap-3 border-t border-bd-subtle py-2.5">
                  {toolLabel(key)}
                  <ToggleSwitch
                    checked={Boolean(settings[key])}
                    disabled={saving || (key === "codeStructureIndex" && !settings.codeStructure)}
                    ariaLabel={t(`settings.${key}`)}
                    ariaDescribedBy={`${panelId}-${key}-summary`}
                    onChange={(checked) => void updateGlobal({ [key]: checked })}
                  />
                </div>
                {explanation(key)}
              </React.Fragment>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
};
