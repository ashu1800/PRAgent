import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  FolderOpen,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SearchX,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { Checkbox, ToggleSwitch } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
import { SettingsPageHeader } from "./SettingsPageHeader";
import type {
  ExternalAgentSkillsGroup,
  ImportSkillsResult,
  SkillInfo,
  SkillsOverview,
} from "@/types/ipc";

type ScopeFilter = "all" | "global" | "project";
type ImportTab = "agents" | "local";

interface SkillDraft {
  name: string;
  description: string;
  body: string;
  scope: "global" | "project";
  originalLocation?: string;
}

const EMPTY_DRAFT: SkillDraft = {
  name: "",
  description: "",
  body: "",
  scope: "global",
};

// 命中长描述末尾时，从关键词附近开始预览，展开后仍展示完整原文。
function skillDescription(text: string, query: string, expanded: boolean) {
  if (!expanded && !query) return text.replace(/^>\s+/, "").replace(/\*\*([^*\n]+)\*\*/g, "$1");
  const match = query ? text.toLowerCase().indexOf(query) : -1;
  if (match < 0) return text;
  const start = expanded ? 0 : Math.max(0, match - 18);
  return (
    <>
      {start > 0 && "…"}{text.slice(start, match)}
      <mark>{text.slice(match, match + query.length)}</mark>
      {text.slice(match + query.length)}
    </>
  );
}

export const SkillsSettings: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const refreshResources = useConfigStore((s) => s.refreshResources);

  const [overview, setOverview] = useState<SkillsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>("all");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const searchRef = useRef<HTMLInputElement>(null);
  const editTrigger = useRef<HTMLButtonElement | null>(null);
  const editorRef = useRef<HTMLFormElement>(null);

  // Add / Edit Skill Drawer
  const [formOpen, setFormOpen] = useState(false);
  const [draft, setDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  const [initialDraft, setInitialDraft] = useState<SkillDraft>(EMPTY_DRAFT);
  const [savingForm, setSavingForm] = useState(false);

  // Import Skills Modal / Panel
  const [importOpen, setImportOpen] = useState(false);
  const [importTab, setImportTab] = useState<ImportTab>("agents");
  const [importScope, setImportScope] = useState<"global" | "project">("global");
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [scanningExternal, setScanningExternal] = useState(false);
  const [externalGroups, setExternalGroups] = useState<ExternalAgentSkillsGroup[]>([]);
  const [selectedSources, setSelectedSources] = useState<Record<string, boolean>>({});
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [localImportPath, setLocalImportPath] = useState("");
  const [importing, setImporting] = useState(false);

  const activeCwd = cwd || undefined;

  const syncStoresAfterMutation = useCallback(async () => {
    try {
      const freshCwd = useWorkspaceStore.getState().cwd;
      await refreshConfig(freshCwd || undefined);
      if (freshCwd) await refreshResources(freshCwd);
    } catch {
      // Ignore refresh failures if no active workspace
    }
  }, [refreshConfig, refreshResources]);

  // Responses for a previous workspace can land after a cwd switch; only the latest request wins.
  const loadSeq = useRef(0);
  const scanSeq = useRef(0);

  const loadSkills = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.skillsListAll(activeCwd);
      if (seq === loadSeq.current) setOverview(next);
    } catch (e) {
      if (seq === loadSeq.current) setError(String(e));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [activeCwd]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  useEffect(() => {
    if (!cwd) {
      setImportScope("global");
      setScopeFilter((scope) => scope === "project" ? "all" : scope);
    }
  }, [cwd]);

  // 编辑入口可能在长列表底部。保存刷新时按钮仍禁用，结束后再还焦。
  useLayoutEffect(() => {
    if (savingForm) return;
    if (formOpen) {
      editorRef.current?.closest(".pragent-settings-scroll")?.scrollTo({ top: 0 });
      editorRef.current?.querySelector<HTMLElement>("input:enabled, textarea")?.focus();
    } else if (editTrigger.current) {
      const target = editTrigger.current.isConnected ? editTrigger.current : searchRef.current;
      target?.focus();
      editTrigger.current = null;
    }
  }, [formOpen, initialDraft, savingForm]);

  const isFormDirty =
    formOpen &&
    (draft.name !== initialDraft.name ||
      draft.description !== initialDraft.description ||
      draft.body !== initialDraft.body ||
      draft.scope !== initialDraft.scope);

  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);
  useEffect(() => {
    setSettingsDirty(isFormDirty);
  }, [isFormDirty, setSettingsDirty]);

  useEffect(() => {
    return () => setSettingsDirty(false);
  }, [setSettingsDirty]);

  const confirmDiscardForm = useCallback(async (): Promise<boolean> => {
    if (!isFormDirty) return true;
    return appConfirm({
      title: t("settings.discardTitle"),
      message: t("settings.discardMessage"),
      confirmLabel: t("settings.discardConfirm"),
      destructive: true,
    });
  }, [isFormDirty, t]);

  const closeForm = async () => {
    if (await confirmDiscardForm()) {
      setError(null);
      setFormOpen(false);
    }
  };

  const scanExternalAgents = useCallback(async () => {
    const seq = ++scanSeq.current;
    setScanningExternal(true);
    setError(null);
    try {
      const groups = await api.skillsScanExternalAgents(activeCwd);
      if (seq !== scanSeq.current) return;
      setExternalGroups(groups);
      setSelectedSources((prev) => {
        const next: Record<string, boolean> = {};
        for (const group of groups) {
          for (const skill of group.skills) {
            if (prev[skill.location] !== undefined) {
              next[skill.location] = prev[skill.location];
            } else {
              next[skill.location] = !skill.alreadyInstalled;
            }
          }
        }
        return next;
      });
    } catch (e) {
      if (seq === scanSeq.current) setError(String(e));
    } finally {
      if (seq === scanSeq.current) setScanningExternal(false);
    }
  }, [activeCwd]);

  const openImportPanel = async () => {
    if (!(await confirmDiscardForm())) return;
    editSeq.current += 1;
    editTrigger.current = null;
    setFormOpen(false);
    setImportOpen(true);
    setImportTab("agents");
    setNotice(null);
    setError(null);
    void scanExternalAgents();
  };

  const openCreateForm = async (trigger: HTMLButtonElement) => {
    if (!(await confirmDiscardForm())) return;
    editSeq.current += 1;
    editTrigger.current = trigger;
    const nextDraft: SkillDraft = {
      ...EMPTY_DRAFT,
      scope: "global",
    };
    setImportOpen(false);
    setNotice(null);
    setError(null);
    setInitialDraft(nextDraft);
    setDraft(nextDraft);
    setFormOpen(true);
  };

  const editSeq = useRef(0);
  const openEditForm = async (skill: SkillInfo, trigger: HTMLButtonElement) => {
    if (!(await confirmDiscardForm())) return;
    const seq = ++editSeq.current;
    setImportOpen(false);
    setNotice(null);
    setError(null);
    setBusyKey(`edit:${skill.location}`);
    try {
      const doc = await api.skillsReadContent(skill.location, activeCwd);
      // A slower earlier read must not overwrite the draft of the skill the user clicked last.
      if (seq !== editSeq.current) return;
      const loadedDraft: SkillDraft = {
        name: doc.name,
        description: doc.description,
        body: doc.body,
        scope: skill.source === "project" ? "project" : "global",
        originalLocation: doc.location,
      };
      editTrigger.current = trigger;
      setInitialDraft(loadedDraft);
      setDraft(loadedDraft);
      setFormOpen(true);
    } catch (e) {
      if (seq === editSeq.current) setError(String(e));
    } finally {
      if (seq === editSeq.current) setBusyKey(null);
    }
  };

  const handleToggleEnabled = async (skill: SkillInfo, enabled: boolean) => {
    setBusyKey(`toggle:${skill.location}`);
    setError(null);
    try {
      const next = await api.skillsSetEnabled(skill.name, enabled, activeCwd);
      setOverview(next);
      await syncStoresAfterMutation();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.name.trim() || !draft.description.trim()) {
      setError(t("skills.form.needNameDesc"));
      return;
    }
    setSavingForm(true);
    setError(null);
    try {
      await api.skillsSave({
        name: draft.name.trim(),
        description: draft.description.trim(),
        body: draft.body,
        scope: draft.scope,
        cwd: activeCwd,
        originalLocation: draft.originalLocation,
      });
      setFormOpen(false);
      await loadSkills();
      await syncStoresAfterMutation();
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingForm(false);
    }
  };

  const handleDelete = async (skill: SkillInfo) => {
    const ok = await appConfirm({
      title: t("skills.delete"),
      message: `${t("skills.deleteConfirm", { name: skill.name })}\n\n${skill.location}`,
      confirmLabel: t("skills.delete"),
      destructive: true,
    });
    if (!ok) return;
    setBusyKey(`delete:${skill.location}`);
    setError(null);
    try {
      await api.skillsDelete(skill.location, activeCwd);
      await loadSkills();
      await syncStoresAfterMutation();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenFolder = async (location: string) => {
    const folder = location.replace(/[\\/][^\\/]+$/, "");
    if (!folder) return;
    try {
      await api.workspaceOpenDir(folder);
    } catch (e) {
      setError(String(e));
    }
  };

  const finishImport = async (res: ImportSkillsResult) => {
    const errorsText =
      res.errors.length > 0
        ? t("skills.importModal.resultErrors", { count: res.errors.length })
        : "";
    setNotice(
      t("skills.importModal.resultSummary", {
        imported: res.imported.length,
        skipped: res.skipped.length,
        errors: errorsText,
      })
    );
    await loadSkills();
    await syncStoresAfterMutation();
    if (importTab === "agents") {
      await scanExternalAgents();
    }
    if (res.errors.length > 0) setError(res.errors[0]);
  };

  const handleImportExternalSelected = async () => {
    const sources = Object.entries(selectedSources)
      .filter(([, checked]) => checked)
      .map(([loc]) => loc);
    if (sources.length === 0) return;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.skillsImport({
        sources,
        scope: importScope,
        cwd: activeCwd,
        overwrite: overwriteExisting,
      });
      await finishImport(res);
    } catch (e) {
      setError(String(e));
    } finally {
      setImporting(false);
    }
  };

  const handlePickLocalSource = async (mode: "folder" | "file") => {
    setError(null);
    try {
      const picked = await api.skillsPickSource(mode);
      if (picked) {
        setLocalImportPath(picked);
      }
    } catch (e) {
      setError(String(e));
    }
  };

  const handleImportLocalPath = async (e: React.FormEvent) => {
    e.preventDefault();
    const target = localImportPath.trim();
    if (!target) return;
    setImporting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.skillsImport({
        sources: [target],
        scope: importScope,
        cwd: activeCwd,
        overwrite: overwriteExisting,
      });
      setLocalImportPath("");
      await finishImport(res);
    } catch (err) {
      setError(String(err));
    } finally {
      setImporting(false);
    }
  };

  const allSkills = overview?.skills ?? [];
  const enabledTotal = allSkills.filter((s) => s.enabled).length;
  const query = search.trim().toLowerCase();
  const matches = useMemo(() => !query ? allSkills : allSkills.filter((skill) =>
    `/skill:${skill.name}`.toLowerCase().includes(query) ||
    skill.description.toLowerCase().includes(query) ||
    skill.location.toLowerCase().includes(query)
  ), [allSkills, query]);
  const filteredSkills = scopeFilter === "all" ? matches : matches.filter((skill) => skill.source === scopeFilter);
  const scopeCounts = {
    all: matches.length,
    global: matches.filter((skill) => skill.source === "global").length,
    project: matches.filter((skill) => skill.source === "project").length,
  };
  const clearSearch = () => {
    setSearch("");
    searchRef.current?.focus();
  };

  const nonEmptyExternalGroups = useMemo(
    () => externalGroups.filter((g) => g.skills.length > 0),
    [externalGroups]
  );

  const selectedCount = useMemo(
    () =>
      nonEmptyExternalGroups.reduce(
        (acc, g) => acc + g.skills.filter((s) => selectedSources[s.location]).length,
        0
      ),
    [nonEmptyExternalGroups, selectedSources]
  );

  const setAllNewSelected = (checked: boolean) => {
    const next: Record<string, boolean> = {};
    for (const group of nonEmptyExternalGroups) {
      for (const skill of group.skills) {
        next[skill.location] = checked ? !skill.alreadyInstalled || overwriteExisting : false;
      }
    }
    setSelectedSources(next);
  };

  const enabledBadge = allSkills.length > 0 ? (
    <span className="text-[13px] tabular-nums text-tx-secondary">
      {t("skills.enabledCount", { enabled: enabledTotal, total: allSkills.length })}
    </span>
  ) : undefined;

  const headerActions = (
    <>
      <Tooltip content={t("skills.refresh")} wrapperClassName="inline-flex">
        <button
          type="button"
          onClick={() => void loadSkills()}
          aria-label={t("skills.refresh")}
          disabled={loading || !!busyKey || savingForm || importing}
          className="pragent-dismiss disabled:opacity-50"
        >
          <RefreshCw aria-hidden="true" className={loading ? "motion-safe:animate-spin" : ""} />
        </button>
      </Tooltip>
      <button
        type="button"
        onClick={openImportPanel}
        disabled={!!busyKey || savingForm || importing}
        className="inline-flex items-center gap-1.5 border border-bd-subtle bg-elevated text-tx-primary hover:bg-hover disabled:opacity-50"
      >
        <Download aria-hidden="true" />
        <span>{t("skills.import")}</span>
      </button>
      <button
        type="button"
        onClick={(e) => void openCreateForm(e.currentTarget)}
        disabled={!!busyKey || savingForm || importing}
        className="pragent-btn-primary inline-flex items-center gap-1.5"
      >
        <Plus aria-hidden="true" />
        <span>{t("skills.add")}</span>
      </button>
    </>
  );

  return (
    <div className="pragent-extension-page pragent-skills-page space-y-4">
      {embedded ? (
        <header className="flex flex-wrap items-center justify-between gap-2">
          {enabledBadge}
          <div className="ml-auto flex flex-wrap items-center gap-2">{headerActions}</div>
        </header>
      ) : (
        <SettingsPageHeader title={t("skills.title")} badge={enabledBadge} actions={headerActions} />
      )}

      {notice && (
        <div role="status" className="pragent-extension-notice">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            {notice}
          </span>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setNotice(null)}
            className="pragent-dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="pragent-extension-notice">
          <span className="break-words">{error}</span>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setError(null)}
            className="pragent-dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Add / Edit Skill Form */}
      {formOpen && (
        <form
          ref={editorRef}
          onSubmit={handleSaveForm}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              if (!savingForm) void closeForm();
            }
          }}
          className="pragent-extension-card pragent-extension-editor space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-tx-primary">
              {draft.originalLocation
                ? t("skills.form.editTitle", { name: draft.name })
                : t("skills.form.createTitle")}
            </h2>
            <button
              type="button"
              disabled={savingForm}
              onClick={closeForm}
              aria-label={t("chat.dismiss")}
              className="pragent-dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="pragent-extension-fields grid gap-3">
            <label className="space-y-1">
              <span className="block text-[11.5px] font-medium text-tx-secondary">
                {t("skills.form.name")}
              </span>
              <input
                type="text"
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder={t("skills.form.namePlaceholder")}
                disabled={Boolean(draft.originalLocation)}
                className="pragent-input w-full px-2.5 py-1.5 font-mono disabled:opacity-60"
              />
            </label>

            <label className="space-y-1">
              <span className="block text-[11.5px] font-medium text-tx-secondary">
                {t("skills.form.scope")}
              </span>
              <Select
                value={draft.scope}
                ariaLabel={t("skills.form.scope")}
                disabled={Boolean(draft.originalLocation)}
                onChange={(value) =>
                  setDraft((d) => ({
                    ...d,
                    scope: value === "project" ? "project" : "global",
                  }))
                }
                className="w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
              >
                <option value="global">{t("skills.scope.global")} (~/.pragent/skills)</option>
                {cwd && (
                  <option value="project">{t("skills.scope.project")} (.pi/skills)</option>
                )}
              </Select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="block text-[11.5px] font-medium text-tx-secondary">
              {t("skills.form.description")}
            </span>
            <textarea
              rows={3}
              value={draft.description}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
              placeholder={t("skills.form.descriptionPlaceholder")}
              className="pragent-input block w-full resize-y px-2.5 py-2"
            />
          </label>

          <label className="block space-y-1">
            <span className="block text-[11.5px] font-medium text-tx-secondary">
              {t("skills.form.body")}
            </span>
            <textarea
              rows={6}
              value={draft.body}
              onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
              placeholder={t("skills.form.bodyPlaceholder")}
              className="pragent-input block w-full resize-y px-2.5 py-2 font-mono"
            />
          </label>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={savingForm}
              onClick={closeForm}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
            >
              {t("skills.form.cancel")}
            </button>
            <button
              type="submit"
              disabled={savingForm}
              className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-3.5 py-1.5 text-[12px] font-medium cursor-pointer"
            >
              {savingForm && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{savingForm ? t("skills.form.saving") : t("skills.form.save")}</span>
            </button>
          </div>
        </form>
      )}

      {/* Import Skills Panel */}
      {importOpen && (
        <div className="pragent-extension-card pragent-extension-editor space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h2 className="text-[14px] font-semibold text-tx-primary">
                {t("skills.importModal.title")}
              </h2>
              <p className="mt-0.5 text-[12px] text-tx-secondary">
                {t("skills.importModal.desc")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setImportOpen(false)}
              aria-label={t("chat.dismiss")}
              className="pragent-dismiss"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Import Tabs + Target Scope */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bd-subtle pb-2.5">
            <div role="tablist" aria-label={t("skills.importModal.title")} className="pragent-segmented inline-flex max-w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas p-0.5">
              <button
                type="button"
                role="tab"
                aria-selected={importTab === "agents"}
                onClick={() => setImportTab("agents")}
                className={`rounded-[4px] px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                  importTab === "agents"
                    ? "bg-elevated text-tx-primary"
                    : "text-tx-secondary hover:text-tx-primary"
                }`}
              >
                {t("skills.importModal.tabAgents")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={importTab === "local"}
                onClick={() => setImportTab("local")}
                className={`rounded-[4px] px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                  importTab === "local"
                    ? "bg-elevated text-tx-primary"
                    : "text-tx-secondary hover:text-tx-primary"
                }`}
              >
                {t("skills.importModal.tabLocal")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-[12px] text-tx-secondary">
                <span>{t("skills.importModal.targetScope")}</span>
                <Select
                  value={importScope}
                  ariaLabel={t("skills.importModal.targetScope")}
                  onChange={(value) => setImportScope(value === "project" ? "project" : "global")}
                  className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary"
                >
                  <option value="global">{t("skills.scope.global")}</option>
                  {cwd && <option value="project">{t("skills.scope.project")}</option>}
                </Select>
              </label>

              <label className="inline-flex items-center gap-1.5 text-[12px] text-tx-secondary cursor-pointer">
                <Checkbox
                  checked={overwriteExisting}
                  onChange={(checked) => setOverwriteExisting(checked)}
                />
                <span>{t("skills.importModal.overwrite")}</span>
              </label>
            </div>
          </div>

          {importTab === "agents" ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-x-2">
                  <button
                    type="button"
                    onClick={() => setAllNewSelected(true)}
                    className="text-[11.5px] text-accent-ink hover:underline cursor-pointer"
                  >
                    {t("skills.importModal.selectAll")}
                  </button>
                  <span className="text-tx-secondary">·</span>
                  <button
                    type="button"
                    onClick={() => setAllNewSelected(false)}
                    className="text-[12px] text-tx-secondary hover:text-tx-primary cursor-pointer"
                  >
                    {t("skills.importModal.clearSelection")}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => void scanExternalAgents()}
                  disabled={scanningExternal}
                  className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${scanningExternal ? "animate-spin" : ""}`} />
                  <span>{t("skills.importModal.rescan")}</span>
                </button>
              </div>

              {scanningExternal ? (
                <div role="status" className="flex items-center gap-2 py-6 justify-center text-tx-secondary">
                  <Loader2 className="w-4 h-4 animate-spin text-accent" />
                  <span>{t("skills.importModal.scanning")}</span>
                </div>
              ) : nonEmptyExternalGroups.length === 0 ? (
                <div className="rounded-lg border border-dashed border-bd-subtle px-4 py-6 text-center text-[12px] text-tx-secondary">
                  {t("skills.importModal.noExternal")}
                </div>
              ) : (
                <div className="pragent-extension-scroll max-h-[260px] space-y-2.5 overflow-y-auto pr-1">
                  {nonEmptyExternalGroups.map((group) => {
                    const isCollapsed = Boolean(collapsedGroups[group.agentId]);
                    const selectedInGroup = group.skills.filter((c) => selectedSources[c.location]).length;
                    return (
                      <div
                        key={group.agentId}
                        className="rounded-lg border border-bd-subtle bg-elevated/60 p-2.5 space-y-1.5"
                      >
                        <button
                          type="button"
                          aria-expanded={!isCollapsed}
                          onClick={() =>
                            setCollapsedGroups((prev) => ({
                              ...prev,
                              [group.agentId]: !prev[group.agentId],
                            }))
                          }
                          className="flex w-full items-center justify-between gap-2 rounded-md px-1 py-0.5 text-left hover:bg-hover/60 transition-colors cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-tx-primary">
                            {isCollapsed ? (
                              <ChevronRight className="w-3.5 h-3.5 text-tx-secondary" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 text-tx-secondary" />
                            )}
                            <span>{group.agentName}</span>
                          </span>
                          <span className="pragent-extension-tag font-mono tabular-nums">
                            {selectedInGroup > 0
                              ? `${selectedInGroup}/${group.skills.length}`
                              : group.skills.length}
                          </span>
                        </button>

                        {!isCollapsed && (
                          <div className="space-y-1">
                            {group.skills.map((cand) => {
                              const checked = Boolean(selectedSources[cand.location]);
                              return (
                                <label
                                  key={cand.location}
                                  className="pragent-skill-choice flex cursor-pointer items-start gap-2 rounded-md px-2 py-2 hover:bg-hover"
                                >
                                  <Checkbox
                                    checked={checked}
                                    onChange={(val) =>
                                      setSelectedSources((prev) => ({
                                        ...prev,
                                        [cand.location]: val,
                                      }))
                                    }
                                  />
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="font-mono text-[12px] font-medium text-tx-primary">
                                        {cand.name}
                                      </span>
                                      {cand.alreadyInstalled && (
                                        <span className="rounded bg-warning-bg px-1.5 py-0 text-[11.5px] text-warning">
                                          {t("skills.importModal.alreadyInstalled")}
                                        </span>
                                      )}
                                    </div>
                                    <p className="mt-0.5 line-clamp-2 text-[12px] leading-5 text-tx-secondary">
                                      {cand.description}
                                    </p>
                                  </div>
                                </label>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-[12px] text-tx-secondary tabular-nums">
                  {t("skills.importModal.selectedCount", { count: selectedCount })}
                </span>
                <button
                  type="button"
                  disabled={importing || selectedCount === 0}
                  onClick={() => void handleImportExternalSelected()}
                  className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-3.5 py-1.5 text-[12px] font-medium cursor-pointer"
                >
                  {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {importing
                      ? t("skills.importModal.importing")
                      : t("skills.importModal.importSelected")}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleImportLocalPath} className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label={t("skills.importModal.localPathPlaceholder")}
                  value={localImportPath}
                  onChange={(e) => setLocalImportPath(e.target.value)}
                  placeholder={t("skills.importModal.localPathPlaceholder")}
                  className="pragent-input min-w-0 flex-auto basis-[220px] px-2.5 py-1.5 font-mono"
                />
                <button
                  type="button"
                  onClick={() => void handlePickLocalSource("folder")}
                  className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>{t("skills.importModal.pickFolder")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handlePickLocalSource("file")}
                  className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[12px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{t("skills.importModal.pickFile")}</span>
                </button>
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={importing || !localImportPath.trim()}
                  className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] px-3.5 py-1.5 text-[12px] font-medium cursor-pointer"
                >
                  {importing && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                  <span>
                    {importing
                      ? t("skills.importModal.importing")
                      : t("skills.importModal.importPath")}
                  </span>
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      <div className="pragent-skill-filters">
        <div className="pragent-search-field flex-1">
          <Search aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            className="[&::-webkit-search-cancel-button]:hidden"
            aria-label={t("skills.searchPlaceholder")}
            placeholder={t("skills.searchPlaceholder")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && search && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                clearSearch();
              }
            }}
          />
          {search && (
            <button type="button" className="pragent-dismiss" aria-label={t("settings.clearSearch")} onClick={clearSearch}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="dsw-settings-segmented" role="group" aria-label={t("skills.filter.label")}>
          {(["all", "global", "project"] as const).map((scope) => (
            <button
              key={scope}
              type="button"
              aria-pressed={scopeFilter === scope}
              data-active={scopeFilter === scope || undefined}
              disabled={scope === "project" && !cwd}
              onClick={() => setScopeFilter(scope)}
              className="dsw-settings-segment gap-1.5 disabled:opacity-50"
            >
              {t(`skills.filter.${scope}`)}
              <span className="tabular-nums text-tx-secondary">{scopeCounts[scope]}</span>
            </button>
          ))}
        </div>
      </div>

      {loading && !overview ? (
        <div role="status" aria-busy="true" aria-label={t("common.loading")} className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3 rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface/55 p-3">
              <div className="pragent-skeleton size-7 shrink-0 rounded-lg" />
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="pragent-skeleton h-3.5 w-32" />
                <div className="pragent-skeleton h-3 w-4/5" />
              </div>
            </div>
          ))}
        </div>
      ) : !overview && error ? null : allSkills.length === 0 ? (
        <div className="pragent-extension-empty gap-2">
          <FileText size={22} aria-hidden="true" />
          <p>{t("skills.empty")}</p>
        </div>
      ) : filteredSkills.length === 0 ? (
        <div className="pragent-extension-empty gap-2">
          <SearchX size={22} aria-hidden="true" />
          <p role="status" className="font-medium text-tx-primary">{t("skills.noMatch")}</p>
          <button
            type="button"
            className="rounded-md px-2 text-accent-ink hover:bg-accent-subtle"
            onClick={() => {
              setScopeFilter("all");
              clearSearch();
            }}
          >
            {t("skills.filter.reset")}
          </button>
        </div>
      ) : (
        <ul className="pragent-settings-panel pragent-skill-list divide-y divide-bd-divider" aria-label={t("skills.title")}>
          {filteredSkills.map((skill, index) => {
            const { name, location, enabled, source, warning } = skill;
            const open = !!expanded[location];
            const pathMatch = query && location.toLowerCase().includes(query) && !name.toLowerCase().includes(query);
            const isEditing = busyKey === `edit:${location}`;
            const isDeleting = busyKey === `delete:${location}`;
            return (
              <li key={location} className="pragent-skill-row" data-enabled={enabled} aria-labelledby={`skill-name-${index}`}>
                <Tooltip content={t(open ? "skills.hideDetails" : "skills.showDetails")}>
                  <button
                    type="button"
                    className="pragent-skill-name"
                    aria-expanded={open}
                    aria-controls={`skill-info-${index}`}
                    onClick={() => setExpanded((prev) => ({ ...prev, [location]: !open }))}
                  >
                    <ChevronRight size={15} aria-hidden="true" />
                    <span id={`skill-name-${index}`}><span className="font-normal text-tx-secondary">/skill:</span>{name}</span>
                  </button>
                </Tooltip>
                <div className="pragent-skill-meta">
                  <span className="pragent-skill-scope" data-scope={source}>
                    {t(source === "project" ? "skills.scope.project" : "skills.scope.global")}
                  </span>
                  {!enabled && <span>{t("skills.status.disabled")}</span>}
                  {warning && (
                    <span className="inline-flex items-center gap-1 text-warning">
                      <AlertTriangle size={13} aria-hidden="true" />{t("skills.fileWarning")}
                    </span>
                  )}
                </div>
                <div className="pragent-extension-actions">
                  <Tooltip content={t("skills.openFolder")}>
                    <button
                      type="button"
                      onClick={() => void handleOpenFolder(location)}
                      aria-label={`${t("skills.openFolder")} ${name}`}
                    >
                      <FolderOpen aria-hidden="true" />
                    </button>
                  </Tooltip>
                  <Tooltip content={t("skills.edit")}>
                    <button
                      type="button"
                      disabled={isEditing || isDeleting || savingForm || importing}
                      onClick={(event) => void openEditForm(skill, event.currentTarget)}
                      aria-label={`${t("skills.edit")} ${name}`}
                    >
                      {isEditing ? <Loader2 className="motion-safe:animate-spin" /> : <Pencil aria-hidden="true" />}
                    </button>
                  </Tooltip>
                  <Tooltip content={t("skills.delete")}>
                    <button
                      type="button"
                      className="pragent-skill-delete"
                      disabled={!!busyKey || savingForm || importing || (formOpen && draft.originalLocation === location)}
                      onClick={() => void handleDelete(skill)}
                      aria-label={`${t("skills.delete")} ${name}`}
                    >
                      {isDeleting ? <Loader2 className="motion-safe:animate-spin" /> : <Trash2 aria-hidden="true" />}
                    </button>
                  </Tooltip>
                </div>
                <ToggleSwitch
                  checked={enabled}
                  disabled={!!busyKey || savingForm || importing}
                  ariaLabel={name}
                  onChange={(checked) => void handleToggleEnabled(skill, checked)}
                />
                <div id={`skill-info-${index}`} className="pragent-skill-info">
                  <p className={open ? "whitespace-pre-wrap" : "line-clamp-2"}>
                    {skillDescription(skill.description, query, open)}
                  </p>
                  {(open || pathMatch) && (
                    <div className="mt-2 flex items-start gap-1.5 text-[12px] leading-[18px]">
                      <FileText size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
                      <span className="select-text font-mono">{skillDescription(location, query, true)}</span>
                    </div>
                  )}
                  {open && warning && <p className="mt-2 text-[12px] text-warning">{warning}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
