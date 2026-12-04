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
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import type {
  RuleEditorMode,
  RuleSetEntry,
  RulesSettingsPatch,
  WorkspaceRulePolicy,
} from "@/types/ipc";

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

/** Rule-set IDs for the one-click beginner packs (kept distinct from hand-written IDs). */
const packRuleId = (starterId: string) => `pack-${starterId}`;

export const RulesPaneTab: React.FC = () => {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const cwd = useWorkspaceStore((s) => s.cwd);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const setSessionRules = useSessionStore((s) => s.setSessionRules);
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
    void refresh(activeCwd, sessionId);
  }, [refresh, activeCwd, sessionId]);

  // Switching conversations must not carry an unsaved editor draft into the new session.
  useEffect(() => {
    setEditingMode("closed");
  }, [sessionId]);

  // Per-session rules live in the session; keep the session store in sync so the composer
  // pill and TitleBar dot react immediately after a change.
  const applyPatch = async (patch: RulesSettingsPatch) => {
    const targetSessionId = sessionId;
    const targetCwd = activeCwd;
    const next = await updateSettings(patch, targetCwd, targetSessionId);
    if (next?.rules && targetSessionId && next.sessionId === targetSessionId) {
      setSessionRules(targetSessionId, next.rules);
    }
    return next;
  };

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
    const targetSessionId = sessionId;
    const targetCwd = activeCwd;
    const cleanId = draftId.trim();
    if (!cleanId) {
      appToast.error(t("rules.idRequired"));
      return;
    }
    const res = await saveRuleSet(
      cleanId,
      draftName.trim() || cleanId,
      draftDesc.trim(),
      draftContent,
      targetCwd,
      targetSessionId
    );
    if (res) {
      if (res.rules && targetSessionId && res.sessionId === targetSessionId) {
        setSessionRules(targetSessionId, res.rules);
      }
      appToast.success(t("rules.savedNotice", { id: cleanId }));
      setEditingMode("closed");
    }
  };

  const handleDeleteRule = async (entry: RuleSetEntry) => {
    const targetSessionId = sessionId;
    const targetCwd = activeCwd;
    const ok = await appConfirm({
      title: t("rules.deleteTitle"),
      message: t("rules.deleteConfirm", { name: entry.name }),
      confirmLabel: t("skills.delete"),
      cancelLabel: t("common.cancel"),
      destructive: true,
    });
    if (!ok) return;
    const res = await deleteRuleSet(entry.id, targetCwd, targetSessionId);
    if (res) {
      if (res.rules && targetSessionId && res.sessionId === targetSessionId) {
        setSessionRules(targetSessionId, res.rules);
      }
      if (editingMode !== "closed" && draftId === entry.id) {
        setEditingMode("closed");
      }
      appToast.info(t("rules.deletedNotice", { id: entry.id }));
    }
  };

  const toggleWorkspaceFile = async (relPath: string) => {
    if (!overview) return;
    const targetSessionId = sessionId;
    const targetCwd = activeCwd;
    const prev = overview.selectedWorkspaceRelPaths;
    const next = prev.includes(relPath)
      ? prev.filter((item) => item !== relPath)
      : [...prev, relPath];
    await updateSettings({ selectedWorkspaceRelPaths: next }, targetCwd, targetSessionId);
  };

  const usePack = async (starter: (typeof RULE_STARTERS)[number]) => {
    const targetSessionId = sessionId;
    const targetCwd = activeCwd;
    const id = packRuleId(starter.id);
    if (!overview?.ruleSets.some((entry) => entry.id === id)) {
      // Beginners never open the editor: persist the pack the first time it is chosen.
      const saved = await saveRuleSet(
        id,
        isZh ? starter.nameZh : starter.nameEn,
        isZh ? starter.descZh : starter.descEn,
        isZh ? starter.contentZh : starter.contentEn,
        targetCwd,
        targetSessionId
      );
      if (!saved) return;
    }
    const patched = await updateSettings({ enabled: true, activeRuleId: id }, targetCwd, targetSessionId);
    if (patched?.rules && targetSessionId && patched.sessionId === targetSessionId) {
      setSessionRules(targetSessionId, patched.rules);
    }
  };

  // Never render another conversation's switch while the new session's state is loading:
  // only trust the overview when it was read for this exact session.
  const rulesReady = Boolean(overview) && (overview?.sessionId ?? null) === (sessionId ?? null);
  if (loading && !rulesReady) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-xs text-tx-muted">
        <Loader2 className="h-4 w-4 animate-spin" />
        <span>{t("common.loading")}</span>
      </div>
    );
  }

  const rules = rulesReady ? overview?.rules ?? null : null;
  const enabled = rules?.enabled ?? false;
  const mode: RuleEditorMode = rules?.mode ?? "normal";
  const activeRuleId = rules?.activeRuleId ?? null;
  const capabilityProtocol = rules?.capabilityProtocol ?? true;
  const workspacePolicy = rules?.workspacePolicy ?? "fallback";
  // A session may still point at a hand-written rule set while the panel is in normal mode;
  // say so instead of silently hiding which rule is actually injected.
  const activeRuleExists =
    !activeRuleId || (overview?.ruleSets.some((entry) => entry.id === activeRuleId) ?? false);
  const customActiveId =
    enabled &&
    activeRuleId &&
    !activeRuleId.startsWith("pack-") &&
    activeRuleExists
      ? activeRuleId
      : null;
  // A rule set deleted while this session was unloaded leaves a dangling id: say so and
  // offer to clear it, otherwise the switch claims rules are on while nothing is injected.
  const missingActiveRuleId = enabled && activeRuleId && !activeRuleExists ? activeRuleId : null;

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3.5 py-3 text-[12.5px] text-tx-primary space-y-3.5">
      {/* Header & Refresh */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 font-semibold text-[13px] text-tx-primary">
            <ShieldCheck className="h-4 w-4 shrink-0 text-accent" strokeWidth={1.6} />
            <span>{t("rules.title")}</span>
            <span className="rounded bg-hover px-1 py-0.5 text-[10px] font-normal text-tx-muted">
              {t("rules.sessionScoped")}
            </span>
          </div>
          <p className="mt-0.5 text-[11.5px] leading-relaxed text-tx-tertiary">
            {t("rules.subtitle")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh(activeCwd, sessionId)}
          disabled={loading}
          title={t("rules.refresh")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border-[0.5px] border-bd-subtle bg-surface text-tx-secondary hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {!sessionId && (
        <div className="rounded-xl border-[0.5px] border-accent/30 bg-accent-subtle/40 px-3 py-2.5 text-[11.5px] leading-relaxed text-tx-secondary">
          <div className="font-medium text-tx-primary">{t("rules.noSessionTitle")}</div>
          <p className="mt-0.5">{t("rules.noSessionHint")}</p>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-danger/35 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {/* Mode switch: per session, default normal */}
      <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-2">
        <div className="text-[11px] font-medium text-tx-secondary">{t("rules.modeTitle")}</div>
        <div className="grid grid-cols-2 gap-1 rounded-lg bg-canvas p-1 border-[0.5px] border-bd-subtle">
          {(["normal", "advanced"] as const).map((option) => {
            const active = mode === option;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                disabled={saving || !sessionId || !rulesReady}
                onClick={() => void applyPatch({ mode: option })}
                className={`rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                  active
                    ? "bg-surface text-tx-primary shadow-sm border-[0.5px] border-bd-strong"
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t(option === "normal" ? "rules.mode.normal" : "rules.mode.advanced")}
              </button>
            );
          })}
        </div>
        <p className="text-[11px] leading-relaxed text-tx-tertiary">
          {t(mode === "normal" ? "rules.mode.normalDesc" : "rules.mode.advancedDesc")}
        </p>
      </div>

      {/* Master session switch (both modes) */}
      <div className="rounded-xl border-[0.5px] border-bd-strong bg-surface p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-medium text-tx-primary">{t("rules.masterToggle")}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10.5px] font-medium ${
                  enabled ? "bg-success-bg text-success" : "bg-hover text-tx-muted"
                }`}
              >
                {enabled ? t("rules.statusActive") : t("rules.statusOff")}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-tx-tertiary">{t("rules.masterToggleDesc")}</p>
          </div>
          <ToggleSwitch
            checked={enabled}
            disabled={saving || !sessionId || !rulesReady}
            ariaLabel={t("rules.masterToggle")}
            onChange={(checked) => void applyPatch({ enabled: checked })}
          />
        </div>

        {mode === "advanced" && (
          <div className="border-t-[0.5px] border-bd-subtle pt-2.5 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-tx-primary">
                <Sparkles className="h-3.5 w-3.5 text-accent shrink-0" />
                <span>{t("rules.capabilityToggle")}</span>
              </div>
              <p className="mt-0.5 text-[11px] text-tx-tertiary">
                {t("rules.capabilityToggleDesc")}
              </p>
            </div>
            <ToggleSwitch
              checked={capabilityProtocol}
              disabled={saving || !enabled || !sessionId || !rulesReady}
              ariaLabel={t("rules.capabilityToggle")}
              onChange={(checked) => void applyPatch({ capabilityProtocol: checked })}
            />
          </div>
        )}
      </div>

      {missingActiveRuleId && (
        <div className="flex items-start justify-between gap-2 rounded-xl border-[0.5px] border-warning/35 bg-warning-bg px-3 py-2.5 text-[11.5px] leading-relaxed text-tx-secondary">
          <span>{t("rules.missingRuleHint", { id: missingActiveRuleId })}</span>
          <button
            type="button"
            disabled={saving}
            onClick={() => void applyPatch({ activeRuleId: "" })}
            className="shrink-0 rounded-md bg-hover px-2 py-0.5 text-[11px] font-medium text-tx-secondary hover:text-tx-primary disabled:opacity-50 cursor-pointer"
          >
            {t("rules.clearMissingRule")}
          </button>
        </div>
      )}

      {mode === "normal" ? (
        /* Normal mode: only the ready-made packs, one click each. */
        <div className="rounded-xl border-[0.5px] border-bd-subtle bg-surface p-3 space-y-2">
          <div className="flex items-center gap-1.5 font-medium text-tx-primary">
            <Sparkles className="h-3.5 w-3.5 text-accent" />
            <span>{t("rules.packsTitle")}</span>
          </div>
          {customActiveId && (
            <div className="rounded-lg border-[0.5px] border-warning/35 bg-warning-bg px-2.5 py-1.5 text-[11px] leading-relaxed text-tx-secondary">
              {t("rules.customActiveHint", { id: customActiveId })}
            </div>
          )}
          <div className="space-y-1.5">
            {RULE_STARTERS.map((starter) => {
              const isActive = enabled && activeRuleId === packRuleId(starter.id);
              return (
                <div
                  key={starter.id}
                  className={`flex items-center justify-between gap-2 rounded-lg border-[0.5px] px-2.5 py-2 ${
                    isActive
                      ? "border-accent/55 bg-accent-subtle/50"
                      : "border-bd-subtle bg-canvas/50"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[12px] text-tx-primary">
                      {isZh ? starter.nameZh : starter.nameEn}
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-tx-tertiary">
                      {isZh ? starter.descZh : starter.descEn}
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={`${
                      isActive ? t("rules.packActive") : t("rules.packUse")
                    } ${isZh ? starter.nameZh : starter.nameEn}`}
                    disabled={saving || !sessionId || !rulesReady}
                    onClick={() =>
                      isActive
                        ? // Normal mode's only rule source is the pack itself, so turning the
                          // active pack off turns the session's rules off instead of leaving a
                          // switch "on" with nothing injected.
                          void applyPatch({ enabled: false, activeRuleId: "" })
                        : void usePack(starter)
                    }
                    className={`shrink-0 inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
                      isActive
                        ? "bg-accent text-white hover:opacity-90"
                        : "bg-hover text-tx-secondary hover:text-tx-primary"
                    }`}
                  >
                    {isActive && <Check className="h-3 w-3" />}
                    <span>{isActive ? t("rules.packActive") : t("rules.packUse")}</span>
                  </button>
                </div>
              );
            })}
          </div>
          <p className="pt-1 text-[11px] leading-relaxed text-tx-tertiary">
            {t("rules.packsHint")}
          </p>
        </div>
      ) : (
        <>
          {/* Advanced: rule-set library + editor */}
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
                disabled={saving || !rulesReady}
                onClick={() => startCreate()}
                className="inline-flex items-center gap-1 rounded-lg bg-accent-subtle px-2 py-1 text-[11px] font-medium text-accent hover:bg-accent/20 disabled:opacity-50 transition-colors cursor-pointer"
              >
                <Plus className="h-3 w-3" />
                <span>{t("rules.newRule")}</span>
              </button>
            </div>

            {overview?.ruleSets.length ? (
              <div className="space-y-1.5">
                {overview.ruleSets.map((entry) => {
                  const isSelected = enabled && activeRuleId === entry.id;
                  return (
                    <div
                      key={entry.id}
                      className={`rounded-lg border-[0.5px] px-2.5 py-2 transition-colors ${
                        isSelected
                          ? "border-accent/55 bg-accent-subtle/50"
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
                            disabled={saving || !sessionId || !rulesReady}
                            onClick={() =>
                              void applyPatch(
                                isSelected
                                  ? { activeRuleId: "" }
                                  : { enabled: true, activeRuleId: entry.id }
                              )
                            }
                            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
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
                            disabled={saving || !rulesReady}
                            onClick={() => startEdit(entry)}
                            className="rounded-md px-1.5 py-0.5 text-[11px] text-tx-tertiary hover:bg-hover hover:text-tx-primary disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {t("common.edit")}
                          </button>
                          <button
                            type="button"
                            disabled={saving || !rulesReady}
                            onClick={() => void handleDeleteRule(entry)}
                            title={t("skills.delete")}
                            aria-label={t("skills.delete")}
                            className="rounded-md p-1 text-tx-muted hover:bg-danger-bg hover:text-danger disabled:opacity-50 transition-colors cursor-pointer"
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
                    aria-label={t("chat.dismiss")}
                    onClick={() => setEditingMode("closed")}
                    className="text-tx-muted hover:text-tx-primary cursor-pointer"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="text"
                    aria-label={t("rules.idPlaceholder")}
                    value={draftId}
                    disabled={saving || editingMode === "edit"}
                    onChange={(e) => setDraftId(e.target.value)}
                    placeholder={t("rules.idPlaceholder")}
                    className="rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] font-mono text-tx-primary disabled:opacity-60 focus-visible:outline-none focus-visible:border-accent"
                  />
                  <input
                    type="text"
                    aria-label={t("rules.namePlaceholder")}
                    disabled={saving}
                    value={draftName}
                    onChange={(e) => setDraftName(e.target.value)}
                    placeholder={t("rules.namePlaceholder")}
                    className="rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] text-tx-primary disabled:opacity-60 focus-visible:outline-none focus-visible:border-accent"
                  />
                </div>
                <input
                  type="text"
                  aria-label={t("rules.descPlaceholder")}
                  disabled={saving}
                  value={draftDesc}
                  onChange={(e) => setDraftDesc(e.target.value)}
                  placeholder={t("rules.descPlaceholder")}
                  className="w-full rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1 text-[11.5px] text-tx-primary disabled:opacity-60 focus-visible:outline-none focus-visible:border-accent"
                />
                <textarea
                  aria-label={t("rules.contentPlaceholder")}
                  disabled={saving}
                  value={draftContent}
                  onChange={(e) => setDraftContent(e.target.value)}
                  rows={7}
                  placeholder={t("rules.contentPlaceholder")}
                  className="w-full rounded-md border-[0.5px] border-bd-strong bg-surface px-2 py-1.5 text-[11.5px] font-mono text-tx-primary leading-relaxed disabled:opacity-60 focus-visible:outline-none focus-visible:border-accent"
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

          {/* Advanced: workspace merge policy & candidate files */}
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
                    disabled={saving || !sessionId}
                    onClick={() => void applyPatch({ workspacePolicy: opt.value })}
                    className={`rounded-md px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 ${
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
                          disabled={saving || !rulesReady}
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
        </>
      )}

      {overview?.rulesDir && (
        <div className="px-1 text-[10.5px] text-tx-muted break-all">
          {t("rules.storagePath", { path: overview.rulesDir })}
        </div>
      )}
    </div>
  );
};
