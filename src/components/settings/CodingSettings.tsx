import React, { useEffect, useId, useState } from "react";
import { BadgeCheck, ChevronDown, CircleAlert, CodeXml, Copy, Info, RefreshCw } from "lucide-react";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { useI18n } from "@/lib/i18n";
import { safeCopyText } from "@/lib/clipboard";
import { api } from "@/lib/tauri";
import { isWindowsDesktop } from "@/lib/computerTool";
import type { CodingToolStatus, EditMode, PiSettings } from "@/types/ipc";
import { SettingsGroup } from "./SettingsGroup";

const commonTools = ["diagnosticsAfterEdit", "codeStructure"] as const;
const advancedGroups = [
  { title: "edit", tools: ["verificationLoop", "codeRefactor"] },
  { title: "explore", tools: ["codeStructureIndex", "codeGraph"] },
  { title: "optional", tools: ["codeAdvisor", "codeDebug", "codingMcpHints", "teamCoordination"] },
] as const;
const tools = [...commonTools, ...advancedGroups.flatMap(group => group.tools)];

type Tool = typeof tools[number];
type Dependency = keyof CodingToolStatus;
type Recommendation = "recommended" | "conditional" | "advanced";
type Impact = "extraModel" | "network" | "localExecution" | "localTools" | "writes";
type Translate = ReturnType<typeof useI18n>["t"];

const impacts: Partial<Record<Tool | "editMode", readonly Impact[]>> = {
  diagnosticsAfterEdit: ["localTools"],
  codeStructure: ["localTools"],
  codeStructureIndex: ["localTools"],
  codeRefactor: ["localTools", "writes"],
  codingMcpHints: ["network"],
  codeAdvisor: ["extraModel"],
  codeGraph: ["localTools"],
  codeDebug: ["localExecution"],
};

const recommendations: Record<Tool | "editMode", Recommendation> = {
  editMode: "recommended",
  diagnosticsAfterEdit: "recommended",
  codeStructure: "recommended",
  codeStructureIndex: "conditional",
  codeRefactor: "conditional",
  codingMcpHints: "conditional",
  codeGraph: "conditional",
  verificationLoop: "advanced",
  codeAdvisor: "advanced",
  codeDebug: "advanced",
  teamCoordination: "advanced",
};

const impactClass: Record<Impact, string> = {
  extraModel: "bg-warning/10 text-warning",
  network: "bg-warning/10 text-warning",
  localExecution: "bg-danger/10 text-danger",
  localTools: "bg-canvas text-tx-secondary",
  writes: "bg-danger/10 text-danger",
};
type CodingPreset = "daily" | "largeRepo" | "refactor" | "release";

type CodingPresetDefinition = {
  id: CodingPreset;
  patch: Partial<PiSettings>;
};

const codingPresets: readonly CodingPresetDefinition[] = [
  {
    id: "daily",
    patch: {
      editMode: "auto",
      diagnosticsAfterEdit: true,
      codeStructure: true,
      codeStructureIndex: false,
      codeRefactor: false,
      verificationLoop: false,
      codingMcpHints: false,
      codeAdvisor: false,
      codeGraph: false,
      codeDebug: false,
      teamCoordination: false,
    },
  },
  {
    id: "largeRepo",
    patch: {
      editMode: "auto",
      diagnosticsAfterEdit: true,
      codeStructure: true,
      codeStructureIndex: true,
      codeRefactor: false,
      verificationLoop: false,
      codingMcpHints: false,
      codeAdvisor: false,
      codeGraph: true,
      codeDebug: false,
      teamCoordination: false,
    },
  },
  {
    id: "refactor",
    patch: {
      editMode: "auto",
      diagnosticsAfterEdit: true,
      codeStructure: true,
      codeStructureIndex: true,
      codeRefactor: true,
      verificationLoop: false,
      codingMcpHints: false,
      codeAdvisor: false,
      codeGraph: true,
      codeDebug: false,
      teamCoordination: false,
    },
  },
  {
    id: "release",
    patch: {
      editMode: "auto",
      diagnosticsAfterEdit: true,
      codeStructure: true,
      codeStructureIndex: false,
      codeRefactor: false,
      verificationLoop: true,
      codingMcpHints: false,
      codeAdvisor: true,
      codeGraph: true,
      codeDebug: false,
      teamCoordination: false,
    },
  },
];

const dependencies: readonly Dependency[] = [
  "node", "rustAnalyzer", "typescriptServer", "go", "gopls", "pyrightLangserver",
  "astGrep", "python", "debugpy", "gh",
];

function installCommand(id: Dependency): string {
  const windows = isWindowsDesktop();
  const mac = /Mac/i.test(navigator.userAgent);
  switch (id) {
    case "node": return windows ? "winget install --id OpenJS.NodeJS.LTS --exact" : mac ? "brew install node" : "sudo apt install nodejs npm";
    case "rustAnalyzer": return "rustup component add rust-analyzer";
    case "typescriptServer": return "npm install -g typescript";
    case "go": return windows ? "winget install --id GoLang.Go --exact" : mac ? "brew install go" : "sudo apt install golang-go";
    case "gopls": return "go install golang.org/x/tools/gopls@latest";
    case "pyrightLangserver": return "npm install -g pyright";
    case "astGrep": return "npm install -g @ast-grep/cli";
    case "python": return windows ? "winget install --id Python.Python.3.13 --exact" : mac ? "brew install python" : "sudo apt install python3 python3-pip";
    case "debugpy": return "python -m pip install --user debugpy";
    case "gh": return windows ? "winget install --id GitHub.cli --exact" : mac ? "brew install gh" : "sudo apt install gh";
  }
}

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
  "代码关系图 代码关系 声明关系 语义引用 本机脚本调试 脚本调试 调试 断点 栈 局部变量 团队协作建议 团队协作 团队 可并行 写入冲突 依赖 收据 收据核验 核验 ast-grep rust-analyzer tsserver gopls pyright-langserver debugpy gh GitHub CLI",
].join(" ").toLowerCase();

export function codingSearchTarget(query: string, t: Translate) {
  if (!query) return undefined;
  if (matchesDependencySearch(query) || t("settings.codingDependency.title").toLowerCase() === query ||
      dependencies.some(id => t(`settings.codingDependency.${id}`).toLowerCase() === query)) return "settings.codingDependency.title";
  if (["编辑后自动诊断", "自动诊断", "diagnose after edit"].includes(query)) return "settings.diagnosticsAfterEdit";
  if (["代码结构工具", "code structure tools"].includes(query)) return "settings.codeStructure";
  if (["editmode", "exact", "snapshot", "行号", "快照", "精确替换"].includes(query) ||
      t("settings.editMode").toLowerCase().includes(query)) return "settings.editMode";
  const name = query.replaceAll("_", "");
  const tool = tools.find(key => key.toLowerCase() === name || t(`settings.${key}`).toLowerCase().includes(query));
  if (tool) return `settings.${tool}`;
  if (codingPresets.some(({ id }) => t(`settings.codingPreset.${id}`).toLowerCase().includes(query))) return "settings.codingPreset.title";
  if (t("settings.codingAdvanced").toLowerCase().includes(query)) return "settings.codingAdvanced";
  return undefined;
}

export function matchesCodingSettings(query: string, t: Translate) {
  const q = query.trim().toLowerCase();
  return Boolean(q) && (
    Boolean(codingSearchTarget(q, t)) ||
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
  cwd: string;
}

const dependencyKeywords = [
  "dependency", "dependencies", "node", "rust-analyzer", "rustanalyzer", "typescript",
  "tsserver", "gopls", "pyright", "ast-grep", "python", "debugpy", "gh", "github cli",
  "依赖", "依赖体检", "本机依赖",
];

function matchesDependencySearch(query: string) {
  const q = query.trim().toLowerCase();
  return Boolean(q) && dependencyKeywords.some(keyword => keyword === q || (q.length >= 3 && keyword.includes(q)));
}

export const CodingSettings: React.FC<CodingSettingsProps> = ({ settings, saving, updateGlobal, search, cwd }) => {
  const { t } = useI18n();
  const panelId = useId();
  const depPanelId = useId();

  const target = codingSearchTarget(search.trim().toLowerCase(), t);
  const forceAdvanced = matchesCodingSettings(search, t) && target !== "settings.codingPreset.title" &&
    !commonTools.some(key => target === `settings.${key}`) && search.trim() !== t("settings.codingTools");
  const activePreset = codingPresets.find(({ patch }) => (settings.editMode ?? "auto") === patch.editMode &&
    tools.every(key => Boolean(settings[key]) === patch[key]));
  const [showDependencies, setDependenciesOpen] = useState(false);
  const forceDependencies = target === "settings.codingDependency.title";
  const dependenciesOpen = showDependencies || forceDependencies;
  const activeImpacts = [settings.codeDebug && t("settings.impact.localExecution"), settings.codeAdvisor && t("settings.impact.extraModel")].filter(Boolean).join(" · ");
  const [detail, setDetail] = useState<Tool | "editMode" | null>(null);
  const [status, setStatus] = useState<CodingToolStatus | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [copiedId, setCopiedId] = useState<Dependency | null>(null);
  const [copyFailedId, setCopyFailedId] = useState<Dependency | null>(null);

  useEffect(() => {
    if (!dependenciesOpen) return;
    let active = true;
    setStatus(null);
    setStatusError(false);
    void api.codingToolsStatus(cwd || undefined).then((result) => {
      if (active) setStatus(result);
    }).catch(() => {
      if (active) setStatusError(true);
    });
    return () => { active = false; };
  }, [cwd, refresh, dependenciesOpen]);

  const dependencyCount = status ? dependencies.filter((key) => status[key]).length : null;
  const dependencySummary = statusError
    ? t("settings.codingDependency.failed")
    : dependencyCount === null
      ? t("settings.codingDependency.checking")
      : t("settings.codingDependency.summary", { ready: dependencyCount, total: dependencies.length });

  const copyInstall = async (id: Dependency) => {
    const copied = await safeCopyText(installCommand(id));
    setCopiedId(copied ? id : null);
    setCopyFailedId(copied ? null : id);
  };

  const toolGrid = (keys: readonly Tool[]) => (
    <div className="grid grid-cols-1 gap-x-9 @min-[570px]:grid-cols-2">
      {keys.map((key) => (
        <React.Fragment key={key}>
          <div data-setting={`settings.${key}`} className="flex min-w-0 items-center justify-between gap-3 border-t border-bd-subtle py-2.5">
            {toolLabel(key, keys === commonTools)}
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
  );

  const toolLabel = (key: Tool | "editMode", simple = false) => {
    const title = t(`settings.${key}`);
    const expanded = detail === key;
    const id = `${panelId}-${key}`;
    return (
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-center gap-1.5">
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
          {!simple && <>
            <span className={`rounded px-1.5 py-0.5 text-[10px] font-normal leading-4 ${
              recommendations[key] === "recommended"
                ? "bg-accent/10 text-accent-ink"
                : recommendations[key] === "conditional"
                  ? "bg-warning/10 text-warning"
                  : "bg-canvas text-tx-muted"
            }`}>{t(`settings.recommendation.${recommendations[key]}`)}</span>
            {impacts[key]?.map((impact) => (
              <span key={impact} className={`rounded px-1.5 py-0.5 text-[10px] font-normal leading-4 ${impactClass[impact]}`}>
                {t(`settings.impact.${impact}`)}
              </span>
            ))}
          </>}
        </div>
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
    <section className="@container border-t border-bd-subtle">
      <h2 className="flex min-h-[56px] items-center gap-2.5 py-2">
        <CodeXml className="size-4 shrink-0 text-accent" aria-hidden="true" />
        <span className="min-w-0 flex-1 text-[14px] font-medium leading-5 text-tx-primary">{t("settings.codingTools")}</span>
        <span aria-live="polite" className="text-[12px] text-tx-secondary">
          {activePreset ? t(`settings.codingPreset.${activePreset.id}`) : t(tools.some(key => settings[key]) || (settings.editMode ?? "auto") !== "auto" ? "settings.codingPreset.custom" : "settings.codingPreset.basic")}
        </span>
      </h2>
      <div id={panelId}>
        <section data-setting="settings.codingPreset.title" aria-label={t("settings.codingPreset.title")} className="pb-3">
          <p className="mt-0.5 text-[12px] leading-[18px] text-tx-secondary">{t("settings.codingPreset.desc")}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {codingPresets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                aria-pressed={activePreset === preset}
                disabled={saving}
                onClick={() => void updateGlobal(preset.patch)}
                className="aria-pressed:border-accent aria-pressed:bg-accent/10 aria-pressed:text-accent-ink inline-flex min-h-8 cursor-pointer items-center rounded-md border border-bd-subtle px-2.5 text-[12px] text-tx-secondary hover:border-accent/50 hover:bg-hover hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-accent-ink"
              >
                {t(`settings.codingPreset.${preset.id}`)}
              </button>
            ))}
          </div>
        </section>
        {toolGrid(commonTools)}
        <SettingsGroup title={t("settings.codingAdvanced")} setting="settings.codingAdvanced" frameless
          collapsible defaultOpen={false} forceOpen={forceAdvanced}
          summary={activeImpacts}>
          <div data-setting="settings.editMode" className="flex flex-wrap items-center justify-between gap-2 border-t border-bd-subtle py-3">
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
          {advancedGroups.map(group => (
            <React.Fragment key={group.title}>
              <h3 className="border-t border-bd-subtle pt-3 text-[12px] font-medium text-tx-secondary">{t(`settings.codingGroup.${group.title}`)}</h3>
              {toolGrid(group.tools)}
            </React.Fragment>
          ))}
          <section data-setting="settings.codingDependency.title" aria-label={t("settings.codingDependency.title")} className="border-t border-bd-subtle py-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                aria-expanded={dependenciesOpen}
                aria-controls={depPanelId}
                aria-disabled={forceDependencies || undefined}
                onClick={() => { if (!forceDependencies) setDependenciesOpen(value => !value); }}
                className="group flex min-h-10 min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 rounded-lg px-1 text-left focus-visible:outline-2 focus-visible:outline-accent-ink"
              >
                <span className="text-[13px] font-medium text-tx-primary">{t("settings.codingDependency.title")}</span>
                <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-tx-secondary" aria-live="polite">
                  {dependenciesOpen && <span>{dependencySummary}</span>}
                  <ChevronDown aria-hidden="true" className={`size-4 motion-safe:transition-transform ${dependenciesOpen ? "rotate-180" : ""}`} />
                </span>
              </button>
              {dependenciesOpen && (
                <button
                  type="button"
                  onClick={() => { setCopiedId(null); setCopyFailedId(null); setRefresh((value) => value + 1); }}
                  className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent-ink"
                >
                  <RefreshCw aria-hidden="true" className="size-3.5" />
                  {t("settings.codingDependency.refresh")}
                </button>
              )}
            </div>
            <div id={depPanelId} hidden={!dependenciesOpen} className="mt-2 pb-1">
              <p className="mb-2 px-1 text-[12px] leading-[18px] text-tx-secondary">{t("settings.codingDependency.desc")}</p>
              {statusError && <p role="alert" className="mb-2 text-[12px] text-danger">{t("settings.codingDependency.failed")}</p>}
              {status && <ul className="grid grid-cols-1 gap-1.5 @min-[570px]:grid-cols-2">
                {dependencies.map((id) => {
                  const ready = status[id];
                  return (
                    <li key={id} className="flex min-w-0 items-center gap-2 rounded-lg bg-canvas/50 px-2.5 py-2">
                      {ready
                        ? <BadgeCheck aria-hidden="true" className="size-4 shrink-0 text-accent-ink" />
                        : <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-tx-muted" />}
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-medium text-tx-primary">{t(`settings.codingDependency.${id}`)}</div>
                        <div className={`text-[11px] leading-4 ${ready ? "text-accent-ink" : "text-tx-secondary"}`}>
                          {t(ready ? "settings.codingDependency.ready" : "settings.codingDependency.missing")}
                        </div>
                      </div>
                      {!ready && <button
                        type="button"
                        aria-label={t("settings.codingDependency.copy", { name: t(`settings.codingDependency.${id}`) })}
                        onClick={() => void copyInstall(id)}
                        className="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-accent-ink"
                      >
                        <Copy aria-hidden="true" className="size-3.5" />
                        {copiedId === id
                          ? t("settings.codingDependency.copied")
                          : copyFailedId === id
                            ? t("settings.codingDependency.copyFailed")
                            : t("settings.codingDependency.copyShort")}
                      </button>}
                    </li>
                  );
                })}
              </ul>}
              {status && <p className="mt-2 text-[11px] leading-4 text-tx-muted">{t("settings.codingDependency.envHint")}</p>}
            </div>
          </section>
        </SettingsGroup>
      </div>
    </section>
  );
};
