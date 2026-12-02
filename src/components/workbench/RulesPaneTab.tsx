import React, { useEffect, useState } from "react";
import {
  Check,
  FileCode2,
  FolderGit2,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { appToast } from "@/lib/toast";
import { appConfirm } from "@/components/ui/AppDialog";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { useRulesStore } from "@/stores/useRulesStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import type { RuleSetEntry, WorkspaceRulePolicy } from "@/types/ipc";

const RULE_STARTERS: ReadonlyArray<{
  id: string;
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
  contentZh: string;
  contentEn: string;
}> = [
  {
    id: "engineering-strict",
    nameZh: "严谨工程规范",
    nameEn: "Strict Engineering",
    descZh: "先阅读再改动、最小差分、改后全量自测",
    descEn: "Read before edits, keep diffs minimal, verify with tests",
    contentZh:
      "# 严谨工程规范\n\n- 修改前先通读相关定义与调用方，禁止猜测未读代码。\n- 保持改动最小且聚焦当前问题，不夹带无关重构。\n- 修改后运行对应测试与静态检查，只汇报真实观察到的结果。",
    contentEn:
      "# Strict Engineering Standards\n\n- Read relevant definitions and callers before making edits.\n- Keep diffs focused and minimal without unrelated refactors.\n- Run relevant lint and tests after edits and report exact observed outcomes.",
  },
  {
    id: "security-audit",
    nameZh: "代码安全与边界检查",
    nameEn: "Security & Boundary Audit",
    descZh: "重点关注路径穿越、权限边界与凭证脱敏",
    descEn: "Focus on path traversal, trust boundaries, and secret hygiene",
    contentZh:
      "# 代码安全审计规范\n\n- 审查所有外部输入、路径拼接与子进程参数，拒绝未校验的逃逸。\n- 严格维护工作区信任边界与读写权限隔离。\n- 绝不在代码、日志或输出中暴露明文凭证与密钥。",
    contentEn:
      "# Security & Boundary Audit Rules\n\n- Validate all untrusted inputs, path joins, and subprocess arguments.\n- Preserve workspace trust boundaries and permission policies.\n- Never log or emit plaintext secrets, tokens, or credentials.",
  },
  {
    id: "concise-responder",
    nameZh: "高密度精炼输出",
    nameEn: "Concise Direct Output",
    descZh: "减少过程铺垫，直接给出根因、改法与验证证据",
    descEn: "Skip filler and lead with root cause, edits, and test verification",
    contentZh:
      "# 精炼输出规范\n\n- 避免冗长开场白与重复总结，直接给结论、文件路径和关键命令结果。\n- 遇到不确定的需求先提关键澄清问题，不擅自做高风险假设。",
    contentEn:
      "# Concise Direct Output\n\n- Skip filler prose; state conclusions, file paths, and observed test results directly.\n- Ask concise clarification questions on ambiguous requirements before making risky assumptions.",
  },
];

const POLICY_OPTIONS: ReadonlyArray<{
  value: WorkspaceRulePolicy;
  labelKey: "rules.policy.fallback" | "rules.policy.strict" | "rules.policy.always";
  descKey: "rules.policy.fallbackDesc" | "rules.policy.strictDesc" | "rules.policy.alwaysDesc";
}> = [
  { value: "fallback", labelKey: "rules.policy.fallback", descKey: "rules.policy.fallbackDesc" },
  { value: "strict", labelKey: "rules.policy.strict", descKey: "rules.policy.strictDesc" },
  { value: "always", labelKey: "rules.policy.always", descKey: "rules.policy.alwaysDesc" },
];

export const RulesPaneTab: React.FC = () => {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const cwd = useWorkspaceStore((s) => s.cwd);
  const openSettings = useAppStore((s) => s.openSettings);
  const activeCwd = cwd || undefined;

  const {
    overview,
    loading,
    saving,
    error,
    refresh,
    updateSettings,
    saveRuleSet,
    deleteRuleSet,
  } = useRulesStore();

  const [editingMode, setEditingMode] = useState<"closed" | "new" | "edit">("closed");
  const [draftId, setDraftId] = useState("");
  const [draftName, setDraftName] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [draftContent, setDraftContent] = useState("");

  useEffect(() => {
    void refresh(activeCwd);
  }, [refresh, activeCwd]);

  const startCreate = (starter?: (typeof RULE_STARTERS)[number]) => {
    setEditingMode("new");
    if (starter) {
      setDraftId(starter.id);
      setDraftName(isZh ? starter.nameZh : starter.nameEn);
      setDraftDesc(isZh ? starter.descZh : starter.descEn);
      setDraftContent(isZh ? starter.contentZh : starter.contentEn);
    } else {
      setDraftId("");
      setDraftName("");
      setDraftDesc("");
      setDraftContent("# Custom Rule\n\n");
    }
  };

  const startEdit = (entry: RuleSetEntry) => {
    setEditingMode("edit");
    setDraftId(entry.id);
    setDraftName(entry.name);
    setDraftDesc(entry.description);
    setDraftContent(entry.content);
  };

  const handleSaveDraft = async () => {
    const cleanId = draftId.trim();
    if (!cleanId) {
      appToast.error(t("rules.idRequired"));
      return;
    }
    const res = await saveRuleSet(cleanId, draftName.trim() || cleanId, draftDesc.trim(), draftContent, activeCwd);
    if (res) {
      appToast.success(t("rules.savedNotice", { id: cleanId }));
      setEditingMode("closed");
    }
  };

  const handleDeleteRule = async (entry: RuleSetEntry) => {
    const ok = await appConfirm({
      title: t("rules.deleteTitle"),
      message: t("rules.deleteConfirm", { name: entry.name }),
      confirmLabel: t("skills.delete"),
      cancelLabel: t("common.cancel"),
      destructive: true,
    });
    if (!ok) return;
    const res = await deleteRuleSet(entry.id, activeCwd);
    if (res) {
      if (editingMode !== "closed" && draftId === entry.id) {
        setEditingMode("closed");
      }
      appToast.info(t("rules.deletedNotice", { id: entry.id }));
    }
  };

  const toggleWorkspaceFile = async (relPath: string) => {
    if (!overview) return;
    const prev = overview.selectedWorkspaceRelPaths;
    const next = prev.includes(relPath)
      ? prev.filter((item) => item !== relPath)
      : [...prev, relPath];
    await updateSettings({ selectedWorkspaceRelPaths: next }, activeCwd);
  };

  if (loading && !overview) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-tx-muted">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }

  const enabled = overview?.enabled ?? false;
  const activeRuleId = overview?.activeRuleId ?? null;
  const capabilityProtocol = overview?.capabilityProtocol ?? true;
  const workspacePolicy = overview?.workspacePolicy ?? "fallback";

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3.5 py-3 text-[12.5px] text-tx-primary space-y-3.5">
      {/* Header & Refresh */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-semibold text-[13px] text-tx-primary">
            <ShieldCheck className="h-4 w-4 shrink-0 text-accent" strokeWidth={1.6} />
            <span>{t("rules.title")}</span>
          </div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-tx-tertiary">
            {t("rules.subtitle")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh(activeCwd)}
          disabled={loading}
          title={t("rules.refresh")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-[0.5px] border-bd-subtle bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {error && (
        <div className="rounded-xl border border-danger/35 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* Master Hot Toggle + Capability Protocol */}
      <div className="rounded-xl border-[0.5px] border-bd-strong bg-surface p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-tx-primary">{t("rules.masterToggle")}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-medium ${
                  enabled
                    ? "bg-success-bg text-success"
                    : "bg-hover text-tx-muted"
                }`}
              >
                {enabled ? t("rules.statusActive") : t("rules.statusOff")}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-tx-tertiary">{t("rules.masterToggleDesc")}</p>
          </div>
          <ToggleSwitch
            checked={enabled}
            disabled={saving}
            onChange={(checked) => void updateSettings({ enabled: checked }, activeCwd)}
          />
        </div>

        <div className="border-t-[0.5px] border-bd-subtle pt-2.5 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-tx-primary">
              <Sparkles className="h-3.5 w-3.5 text-accent shrink-0" />
              <span>{t("rules.capabilityToggle")}</span>
            </div>
            <p className="mt-0.5 text-[11px] text-tx-tertiary">{t("rules.capabilityToggleDesc")}</p>
          </div>
          <ToggleSwitch
            checked={capabilityProtocol}
            disabled={saving || !enabled}
            onChange={(checked) =>
              void updateSettings({ capabilityProtocol: checked }, activeCwd)
            }
          />
        </div>
      </div>

      {/* Rule Sets Library */}
      <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-tx-primary">
            <FileCode2 className="h-3.5 w-3.5 text-tx-muted" />
            <span>{t("rules.ruleSetsTitle")}</span>
            <span className="text-[11px] text-tx-muted tabular-nums">
              ({overview?.ruleSets.length ?? 0})
            </span>
          </div>
          <button
            type="button"
            onClick={() => startCreate()}
            className="inline-flex items-center gap-1 rounded-lg bg-accent-subtle px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent/20 transition-colors cursor-pointer"
          >
            <Plus className="h-3 w-3" />
            <span>{t("rules.newRule")}</span>
          </button>
        </div>

        {overview?.ruleSets.length ? (
          <div className="space-y-1.5">
            {overview.ruleSets.map((entry) => {
              const isSelected = activeRuleId === entry.id;
              return (
                <div
                  key={entry.id}
                  className={`rounded-lg border-[0.5px] px-2.5 py-2 transition-colors ${
                    isSelected && enabled
                      ? "border-accent/55 bg-accent-subtle/50"
                      : isSelected
                        ? "border-bd-strong bg-hover/40"
                        : "border-bd-subtle bg-canvas/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-[12px] text-tx-primary">
                          {entry.name}
                        </span>
                        <span className="rounded bg-hover px-1 py-0.2 font-mono text-[10px] text-tx-muted">
                          {entry.id}
                        </span>
                      </div>
                      {entry.description && (
                        <p className="mt-0.5 truncate text-[11px] text-tx-tertiary">
                          {entry.description}
                        </p>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void updateSettings(
                            isSelected
                              ? { activeRuleId: "" }
                              : { enabled: true, activeRuleId: entry.id },
                            activeCwd
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                          isSelected
                            ? "bg-accent text-white hover:opacity-90"
                            : "bg-hover text-tx-secondary hover:text-tx-primary"
                        }`}
                      >
                        {isSelected && <Check className="h-3 w-3" />}
                        <span>{isSelected ? t("rules.inUse") : t("rules.use")}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => startEdit(entry)}
                        className="rounded-md px-1.5 py-0.5 text-[11px] text-tx-tertiary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
                      >
                        {t("common.edit")}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteRule(entry)}
                        title={t("skills.delete")}
                        className="rounded-md p-1 text-tx-muted hover:bg-danger-bg hover:text-danger transition-colors cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-[11.5px] text-tx-muted py-1">{t("rules.emptyList")}</p>
        )}

        {/* Starter Templates */}
        <div className="pt-1 border-t-[0.5px] border-bd-subtle">
          <div className="mb-1.5 text-[11px] text-tx-tertiary">{t("rules.starterLabel")}</div>
          <div className="flex flex-wrap gap-1.5">
            {RULE_STARTERS.map((starter) => (
              <button
                key={starter.id}
                type="button"
                onClick={() => startCreate(starter)}
                className="rounded-md border-[0.5px] border-bd-subtle bg-canvas px-2 py-0.5 text-[11px] text-tx-secondary hover:border-accent/50 hover:text-tx-primary transition-colors cursor-pointer"
              >
                + {isZh ? starter.nameZh : starter.nameEn}
              </button>
            ))}
          </div>
        </div>

        {/* Inline Rule Editor */}
        {editingMode !== "closed" && (
          <div className="mt-2 rounded-lg border border-bd-strong bg-canvas p-2.5 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-tx-primary">
                {editingMode === "new" ? t("rules.editorNewTitle") : t("rules.editorEditTitle")}
              </span>
              <button
                type="button"
                onClick={() => setEditingMode("closed")}
                className="text-tx-muted hover:text-tx-primary cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={draftId}
                disabled={editingMode === "edit"}
                onChange={(e) => setDraftId(e.target.value)}
                placeholder={t("rules.idPlaceholder")}
                className="rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] font-mono text-tx-primary disabled:opacity-60 focus:outline-none focus:border-accent"
              />
              <input
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                placeholder={t("rules.namePlaceholder")}
                className="rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] text-tx-primary focus:outline-none focus:border-accent"
              />
            </div>
            <input
              type="text"
              value={draftDesc}
              onChange={(e) => setDraftDesc(e.target.value)}
              placeholder={t("rules.descPlaceholder")}
              className="w-full rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] text-tx-primary focus:outline-none focus:border-accent"
            />
            <textarea
              value={draftContent}
              onChange={(e) => setDraftContent(e.target.value)}
              rows={7}
              placeholder={t("rules.contentPlaceholder")}
              className="w-full rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1.5 text-[11.5px] font-mono text-tx-primary leading-relaxed focus:outline-none focus:border-accent"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setEditingMode("closed")}
                className="rounded-md px-2.5 py-1 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveDraft()}
                className="inline-flex items-center gap-1 rounded-md bg-accent px-2.5 py-1 text-[11.5px] font-medium text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                <Save className="h-3 w-3" />
                <span>{t("common.save")}</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Workspace Merge Policy & Candidate Files */}
      <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 font-medium text-tx-primary">
            <FolderGit2 className="h-3.5 w-3.5 text-tx-muted" />
            <span>{t("rules.workspacePolicyTitle")}</span>
          </div>
          <button
            type="button"
            onClick={() => openSettings("instructions")}
            className="text-[11px] text-accent hover:underline cursor-pointer"
          >
            {t("rules.openGlobalInstructions")}
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1 rounded-lg bg-canvas p-1 border-[0.5px] border-bd-subtle">
          {POLICY_OPTIONS.map((opt) => {
            const active = workspacePolicy === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={saving}
                onClick={() =>
                  void updateSettings({ workspacePolicy: opt.value }, activeCwd)
                }
                className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-surface text-tx-primary shadow-sm border-[0.5px] border-bd-strong"
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t(opt.labelKey)}
              </button>
            );
          })}
        </div>
        <p className="text-[11px] text-tx-tertiary leading-relaxed">
          {t(
            POLICY_OPTIONS.find((o) => o.value === workspacePolicy)?.descKey ??
              "rules.policy.fallbackDesc"
          )}
        </p>

        <div className="pt-1 border-t-[0.5px] border-bd-subtle space-y-1.5">
          <div className="text-[11px] font-medium text-tx-secondary">
            {t("rules.workspaceFilesTitle")}
          </div>
          {!activeCwd ? (
            <p className="text-[11px] text-tx-muted">{t("rules.noWorkspace")}</p>
          ) : overview?.workspaceCandidates.length ? (
            <div className="space-y-1">
              {overview.workspaceCandidates.map((cand) => (
                <label
                  key={cand.path}
                  className="flex items-center justify-between gap-2 rounded-lg border-[0.5px] border-bd-subtle bg-canvas/60 px-2.5 py-1.5 cursor-pointer hover:bg-hover/40"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={cand.selected}
                      disabled={saving}
                      onChange={() => void toggleWorkspaceFile(cand.relPath)}
                      className="rounded border-bd-strong accent-[var(--ui-accent)]"
                    />
                    <span className="truncate font-mono text-[11px] text-tx-primary">
                      {cand.relPath}
                    </span>
                  </span>
                  <span className="shrink-0 text-[10.5px] text-tx-muted tabular-nums">
                    {cand.bytes} B
                  </span>
                </label>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-tx-muted">{t("rules.noWorkspaceCandidates")}</p>
          )}
        </div>
      </div>

      {overview?.rulesDir && (
        <div className="px-1 text-[10.5px] text-tx-muted break-all">
          {t("rules.storagePath", { path: overview.rulesDir })}
        </div>
      )}
    </div>
  );
};
