import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { Checkbox, ToggleSwitch } from "@/components/ui/FormControls";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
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

export const SkillsSettings: React.FC = () => {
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
    if (!cwd && importScope === "project") {
      setImportScope("global");
    }
  }, [cwd, importScope]);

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
      destructive: true,
    });
  }, [isFormDirty, t]);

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
    setFormOpen(false);
    setImportOpen(true);
    setImportTab("agents");
    setNotice(null);
    setError(null);
    void scanExternalAgents();
  };

  const openCreateForm = async () => {
    if (!(await confirmDiscardForm())) return;
    editSeq.current += 1;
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
  const openEditForm = async (skill: SkillInfo) => {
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
      message: t("skills.deleteConfirm", { name: skill.name }),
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
    if (res.errors.length > 0) {
      setError(res.errors[0]);
    }
    await loadSkills();
    await syncStoresAfterMutation();
    if (importTab === "agents") {
      await scanExternalAgents();
    }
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
  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allSkills.filter((s) => {
      if (scopeFilter !== "all" && s.source !== scopeFilter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.location.toLowerCase().includes(q)
      );
    });
  }, [allSkills, search, scopeFilter]);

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

  return (
    <div className="space-y-4 text-xs">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="text-[14px] font-semibold text-tx-primary">{t("skills.title")}</h3>
            {allSkills.length > 0 && (
              <span className="rounded-md bg-active px-1.5 py-0.5 text-[10.5px] font-medium text-tx-secondary tabular-nums">
                {t("skills.enabledCount", { enabled: enabledTotal, total: allSkills.length })}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-[12px] text-tx-muted">{t("skills.description")}</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <Tooltip content={t("skills.refresh")} wrapperClassName="inline-flex">
            <button
              type="button"
              onClick={() => void loadSkills()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              <span>{t("skills.refresh")}</span>
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={openImportPanel}
            className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-tx-primary hover:bg-hover cursor-pointer"
          >
            <Download className="w-3.5 h-3.5 text-accent" />
            <span>{t("skills.import")}</span>
          </button>
          <button
            type="button"
            onClick={openCreateForm}
            className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] bg-brand px-3 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{t("skills.add")}</span>
          </button>
        </div>
      </div>

      {notice && (
        <div className="flex items-center justify-between gap-2 rounded-lg border border-success/30 bg-success-bg px-3 py-2 text-[11.5px] text-success">
          <span className="inline-flex items-center gap-1.5">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            {notice}
          </span>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setNotice(null)}
            className="text-success/80 hover:text-success cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          <span className="break-words">{error}</span>
          <button
            type="button"
            aria-label={t("chat.dismiss")}
            onClick={() => setError(null)}
            className="shrink-0 text-danger/80 hover:text-danger cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Search & Scope Filter */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tx-muted" />
          <input
            type="text"
            aria-label={t("skills.searchPlaceholder")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("skills.searchPlaceholder")}
            className="w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer pl-8 pr-3 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent"
          />
        </div>
        <div className="inline-flex rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-surface p-0.5">
          {(["all", "global", "project"] as const).map((scope) => {
            const active = scopeFilter === scope;
            const disabled = scope === "project" && !cwd;
            return (
              <button
                key={scope}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => setScopeFilter(scope)}
                className={`rounded-[4px] px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                  active ? "bg-elevated text-tx-primary shadow-xs" : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t(`skills.filter.${scope}`)}
              </button>
            );
          })}
        </div>
      </div>

      {/* Add / Edit Skill Form */}
      {formOpen && (
        <form
          onSubmit={handleSaveForm}
          className="rounded-xl border border-bd-strong bg-surface/65 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[13px] font-semibold text-tx-primary">
              {draft.originalLocation
                ? t("skills.form.editTitle", { name: draft.name })
                : t("skills.form.createTitle")}
            </h4>
            <button
              type="button"
              onClick={async () => {
                if (!(await confirmDiscardForm())) return;
                setFormOpen(false);
              }}
              aria-label={t("chat.dismiss")}
              className="rounded-md p-1 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
                className="w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
              />
            </label>

            <label className="space-y-1">
              <span className="block text-[11.5px] font-medium text-tx-secondary">
                {t("skills.form.scope")}
              </span>
              <select
                value={draft.scope}
                disabled={Boolean(draft.originalLocation)}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    scope: e.target.value === "project" ? "project" : "global",
                  }))
                }
                className="w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent disabled:opacity-60"
              >
                <option value="global">{t("skills.scope.global")} (~/.pragent/skills)</option>
                {cwd && (
                  <option value="project">{t("skills.scope.project")} (.pi/skills)</option>
                )}
              </select>
            </label>
          </div>

          <label className="block space-y-1">
            <span className="block text-[11.5px] font-medium text-tx-secondary">
              {t("skills.form.description")}
            </span>
            <input
              type="text"
              value={draft.description}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
              placeholder={t("skills.form.descriptionPlaceholder")}
              className="w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 text-[12px] text-tx-primary outline-none focus:border-accent"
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
              className="w-full rounded-lg border border-bd-subtle bg-composer px-2.5 py-2 font-mono text-[12px] leading-relaxed text-tx-primary outline-none focus:border-accent resize-y"
            />
          </label>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={async () => {
                if (!(await confirmDiscardForm())) return;
                setFormOpen(false);
              }}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
            >
              {t("skills.form.cancel")}
            </button>
            <button
              type="submit"
              disabled={savingForm}
              className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3.5 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {savingForm && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              <span>{savingForm ? t("skills.form.saving") : t("skills.form.save")}</span>
            </button>
          </div>
        </form>
      )}

      {/* Import Skills Panel */}
      {importOpen && (
        <div className="rounded-xl border border-bd-strong bg-surface/65 p-4 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h4 className="text-[13px] font-semibold text-tx-primary">
                {t("skills.importModal.title")}
              </h4>
              <p className="mt-0.5 text-[11.5px] text-tx-muted">
                {t("skills.importModal.desc")}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setImportOpen(false)}
              aria-label={t("chat.dismiss")}
              className="rounded-md p-1 text-tx-muted hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Import Tabs + Target Scope */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bd-subtle pb-2.5">
            <div role="tablist" className="inline-flex rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas p-0.5">
              <button
                type="button"
                role="tab"
                aria-selected={importTab === "agents"}
                onClick={() => setImportTab("agents")}
                className={`rounded-[4px] px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                  importTab === "agents"
                    ? "bg-elevated text-tx-primary"
                    : "text-tx-tertiary hover:text-tx-primary"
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
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t("skills.importModal.tabLocal")}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-1.5 text-[11.5px] text-tx-secondary">
                <span>{t("skills.importModal.targetScope")}</span>
                <select
                  value={importScope}
                  onChange={(e) =>
                    setImportScope(e.target.value === "project" ? "project" : "global")
                  }
                  className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary"
                >
                  <option value="global">{t("skills.scope.global")}</option>
                  {cwd && <option value="project">{t("skills.scope.project")}</option>}
                </select>
              </label>

              <label className="inline-flex items-center gap-1.5 text-[11.5px] text-tx-secondary cursor-pointer">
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
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAllNewSelected(true)}
                    className="text-[11.5px] text-accent-ink hover:underline cursor-pointer"
                  >
                    {t("skills.importModal.selectAll")}
                  </button>
                  <span className="text-tx-muted">·</span>
                  <button
                    type="button"
                    onClick={() => setAllNewSelected(false)}
                    className="text-[11.5px] text-tx-muted hover:text-tx-primary cursor-pointer"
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
                <div className="flex items-center gap-2 py-6 justify-center text-tx-muted">
                  <Loader2 className="w-4 h-4 animate-spin text-accent" />
                  <span>{t("skills.importModal.scanning")}</span>
                </div>
              ) : nonEmptyExternalGroups.length === 0 ? (
                <div className="rounded-lg border border-dashed border-bd-subtle px-4 py-6 text-center text-[11.5px] text-tx-muted">
                  {t("skills.importModal.noExternal")}
                </div>
              ) : (
                <div className="max-h-[260px] space-y-2.5 overflow-y-auto pr-1">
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
                              <ChevronRight className="w-3.5 h-3.5 text-tx-muted" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5 text-tx-muted" />
                            )}
                            <span>{group.agentName}</span>
                          </span>
                          <span className="rounded bg-active px-1.5 py-0.5 font-mono text-[10px] text-tx-muted tabular-nums">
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
                                  className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-hover cursor-pointer"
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
                                    <div className="flex items-center gap-1.5">
                                      <span className="font-mono text-[11.5px] font-medium text-tx-primary">
                                        {cand.name}
                                      </span>
                                      {cand.alreadyInstalled && (
                                        <span className="rounded bg-warning-bg px-1.5 py-0 text-[10px] text-warning">
                                          {t("skills.importModal.alreadyInstalled")}
                                        </span>
                                      )}
                                    </div>
                                    <p className="mt-0.5 line-clamp-2 text-[11px] text-tx-muted">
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

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11.5px] text-tx-muted tabular-nums">
                  {t("skills.importModal.selectedCount", { count: selectedCount })}
                </span>
                <button
                  type="button"
                  disabled={importing || selectedCount === 0}
                  onClick={() => void handleImportExternalSelected()}
                  className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3.5 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 cursor-pointer"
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
              <p className="text-[11.5px] text-tx-muted">{t("skills.importModal.localHint")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label={t("skills.importModal.localPathPlaceholder")}
                  value={localImportPath}
                  onChange={(e) => setLocalImportPath(e.target.value)}
                  placeholder={t("skills.importModal.localPathPlaceholder")}
                  className="flex-1 min-w-[220px] rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1.5 font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
                />
                <button
                  type="button"
                  onClick={() => void handlePickLocalSource("folder")}
                  className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  <span>{t("skills.importModal.pickFolder")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handlePickLocalSource("file")}
                  className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary cursor-pointer"
                >
                  <FileText className="w-3.5 h-3.5" />
                  <span>{t("skills.importModal.pickFile")}</span>
                </button>
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={importing || !localImportPath.trim()}
                  className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3.5 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 cursor-pointer"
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

      {/* Skills List */}
      {loading && !overview ? (
        <div className="flex items-center justify-center gap-2 py-10 text-tx-muted">
          <Loader2 className="w-4 h-4 animate-spin text-accent" />
        </div>
      ) : allSkills.length === 0 ? (
        <div className="rounded-xl border border-dashed border-bd-subtle px-4 py-8 text-center text-[12px] text-tx-muted space-y-2">
          <Sparkles className="mx-auto w-5 h-5 text-tx-tertiary" />
          <p>{t("skills.empty")}</p>
        </div>
      ) : filteredSkills.length === 0 ? (
        <div className="rounded-xl border border-bd-subtle px-4 py-6 text-center text-[12px] text-tx-muted">
          {t("skills.noMatch")}
        </div>
      ) : (
        <div className="space-y-2">
          {filteredSkills.map((skill) => {
            const isToggling = busyKey === `toggle:${skill.location}`;
            const isDeleting = busyKey === `delete:${skill.location}`;
            return (
              <div
                key={`${skill.source}:${skill.location}`}
                className={`rounded-xl border border-bd-subtle px-3.5 py-2.5 transition-colors ${
                  skill.enabled ? "bg-elevated/60" : "bg-surface/40 opacity-75"
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[12.5px] font-semibold text-tx-primary">
                        /skill:{skill.name}
                      </span>
                      <span className="rounded-md bg-active px-1.5 py-0 text-[10.5px] leading-4 text-tx-secondary">
                        {skill.source === "project"
                          ? t("skills.scope.project")
                          : t("skills.scope.global")}
                      </span>
                      {!skill.enabled && (
                        <span className="rounded-md bg-warning-bg px-1.5 py-0 text-[10.5px] leading-4 text-warning">
                          {t("skills.status.disabled")}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[12px] leading-relaxed text-tx-secondary">
                      {skill.description}
                    </p>
                    <div
                      className="mt-1 truncate font-mono text-[10.5px] text-tx-muted"
                      title={skill.location}
                    >
                      {skill.location}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                    <Tooltip content={t("skills.openFolder")}>
                      <button
                        type="button"
                        onClick={() => void handleOpenFolder(skill.location)}
                        className="rounded-md p-1.5 text-tx-tertiary hover:bg-hover hover:text-tx-primary cursor-pointer"
                        aria-label={t("skills.openFolder")}
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                    </Tooltip>
                    <Tooltip content={t("skills.edit")}>
                      <button
                        type="button"
                        onClick={() => void openEditForm(skill)}
                        className="rounded-md p-1.5 text-tx-tertiary hover:bg-hover hover:text-tx-primary cursor-pointer"
                        aria-label={`${t("skills.edit")} ${skill.name}`}
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    </Tooltip>
                    <Tooltip content={t("skills.delete")} wrapperClassName="inline-flex">
                      <button
                        type="button"
                        disabled={isDeleting}
                        onClick={() => void handleDelete(skill)}
                        className="rounded-md p-1.5 text-tx-tertiary hover:bg-danger-bg hover:text-danger disabled:opacity-40 cursor-pointer"
                        aria-label={`${t("skills.delete")} ${skill.name}`}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </Tooltip>
                    <div className="pl-1">
                      <ToggleSwitch
                        checked={skill.enabled}
                        disabled={isToggling}
                        ariaLabel={skill.name}
                        onChange={(checked) => void handleToggleEnabled(skill, checked)}
                      />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
