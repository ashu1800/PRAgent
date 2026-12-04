import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  FolderGit2,
  Globe,
  Loader2,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { useI18n } from "@/lib/i18n";
import { useConfigStore } from "@/stores/useConfigStore";
import { useAppStore } from "@/stores/useAppStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { appConfirm } from "@/components/ui/AppDialog";
import type {
  GlobalInstructionSlot,
  InstructionsOverview,
  PiSettings,
} from "@/types/ipc";

type TargetDir = "pragent" | "codex";
type FileKind = "base" | "override";

const BYTE_PRESETS = [16384, 32768, 65536, 131072] as const;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? kb.toFixed(0) : kb.toFixed(1)} KB`;
}

const STARTER_TEMPLATES = {
  workingAgreements: {
    zh: `# 全局工作约定\n\n- 修改任何代码前先阅读相关上下文与调用方。\n- 优先复现或运行已有测试，确保改动后全部通过。\n- 保持改动最小且符合项目既有代码风格。\n`,
    en: `# Global Working Agreements\n\n- Read surrounding files and callers before editing code.\n- Run relevant tests after edits and report exact observed results.\n- Keep changes focused and consistent with existing codebase conventions.\n`,
  },
  overrideFocus: {
    zh: `# 临时覆盖指令（优先级高于 AGENTS.md）\n\n- 当前阶段优先完成核心修复，暂不做无关重构。\n- 输出尽量简洁，直接给出关键文件路径与验证结论。\n`,
    en: `# Temporary Override (takes precedence over AGENTS.md)\n\n- Prioritize focused fixes without unrelated refactoring.\n- Keep status summaries concise with exact file paths and test outcomes.\n`,
  },
  reviewStyle: {
    zh: `# 代码审查与安全规范\n\n- 检查边界条件、错误处理、并发竞争以及路径安全校验。\n- 不在仓库中写入密钥、令牌或硬编码本机路径。\n`,
    en: `# Code Review & Safety Rules\n\n- Verify edge cases, error handling, concurrency, and path safety.\n- Never commit credentials, tokens, or machine-specific paths.\n`,
  },
} as const;

export const InstructionsSettings: React.FC = () => {
  const { locale, t } = useI18n();
  const cwd = useWorkspaceStore((s) => s.cwd);
  const bundle = useConfigStore((s) => s.bundle);
  const saveSettings = useConfigStore((s) => s.saveSettings);
  const refreshConfig = useConfigStore((s) => s.refreshConfig);
  const refreshResources = useConfigStore((s) => s.refreshResources);

  const globalSettings = bundle?.globalSettings || {};

  const [overview, setOverview] = useState<InstructionsOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingFile, setSavingFile] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [selectedTarget, setSelectedTarget] = useState<TargetDir>("pragent");
  const [selectedKind, setSelectedKind] = useState<FileKind>("base");
  const [draftContent, setDraftContent] = useState("");
  const [expandedChainPath, setExpandedChainPath] = useState<string | null>(null);

  const [maxBytesDraft, setMaxBytesDraft] = useState(
    String(globalSettings.projectDocMaxBytes ?? 32768)
  );
  const [fallbackDraft, setFallbackDraft] = useState(
    (globalSettings.projectDocFallbackFilenames ?? ["CLAUDE.md"]).join(", ")
  );

  const loadSeq = useRef(0);
  const writeQueueRef = useRef<Promise<void>>(Promise.resolve());
  const prevSlotPathRef = useRef<string | undefined>(undefined);
  const activeCwd = cwd || undefined;

  useEffect(() => {
    setMaxBytesDraft(String(globalSettings.projectDocMaxBytes ?? 32768));
    setFallbackDraft(
      (globalSettings.projectDocFallbackFilenames ?? ["CLAUDE.md"]).join(", ")
    );
  }, [globalSettings.projectDocMaxBytes, globalSettings.projectDocFallbackFilenames]);

  const loadOverview = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.instructionsGetOverview(activeCwd);
      if (seq === loadSeq.current) {
        setOverview(next);
      }
    } catch (err) {
      if (seq === loadSeq.current) setError(String(err));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [activeCwd]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const activeSlot: GlobalInstructionSlot | undefined = useMemo(() => {
    return overview?.globalSlots.find(
      (s) => s.target === selectedTarget && s.kind === selectedKind
    );
  }, [overview, selectedTarget, selectedKind]);

  const isDirty = (activeSlot?.content ?? "") !== draftContent;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (prevSlotPathRef.current !== activeSlot?.path || !isDirtyRef.current) {
      prevSlotPathRef.current = activeSlot?.path;
      setDraftContent(activeSlot?.content ?? "");
    }
  }, [activeSlot?.path, activeSlot?.content]);

  // Surface unsaved edits to the store so closeSettings / tab switches can confirm first.
  const setSettingsDirty = useAppStore((s) => s.setSettingsDirty);
  useEffect(() => {
    setSettingsDirty(isDirty);
    return () => setSettingsDirty(false);
  }, [isDirty, setSettingsDirty]);

  /** Local slot switches bypass the store guard, so ask here too. Resolves true to proceed. */
  const confirmDiscardIfDirty = async (): Promise<boolean> => {
    if (!isDirty) return true;
    return appConfirm({
      title: t("settings.discardTitle"),
      message: t("settings.discardMessage"),
      confirmLabel: t("settings.discardConfirm"),
      cancelLabel: t("settings.discardCancel"),
      destructive: true,
    });
  };

  const syncStores = useCallback(async () => {
    try {
      const latestCwd = useWorkspaceStore.getState().cwd;
      await refreshConfig(latestCwd || undefined);
      if (latestCwd) await refreshResources(latestCwd);
    } catch {
      // ignore if no workspace open
    }
  }, [refreshConfig, refreshResources]);

  const updateGlobalPref = (patch: Partial<PiSettings>) => {
    const run = writeQueueRef.current.then(async () => {
      setSavingPrefs(true);
      setError(null);
      try {
        const latest = useConfigStore.getState().bundle?.globalSettings || {};
        await saveSettings({ ...latest, ...patch }, "global", activeCwd);
        await loadOverview();
      } catch (err) {
        const latest = useConfigStore.getState().bundle?.globalSettings || {};
        setMaxBytesDraft(String(latest.projectDocMaxBytes ?? 32768));
        setFallbackDraft(
          (latest.projectDocFallbackFilenames ?? ["CLAUDE.md"]).join(", ")
        );
        setError(String(err));
      } finally {
        setSavingPrefs(false);
      }
    });
    writeQueueRef.current = run.catch(() => {});
    return run;
  };

  const handleSaveSlot = async () => {
    if (!activeSlot || loading || error) return;
    setSavingFile(true);
    setError(null);
    setNotice(null);
    try {
      await api.instructionsSaveGlobalFile(selectedTarget, selectedKind, draftContent);
      await syncStores();
      await loadOverview();
      setNotice(
        t("instructions.savedNotice", {
          file: selectedKind === "override" ? "AGENTS.override.md" : "AGENTS.md",
        })
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingFile(false);
    }
  };

  const handleDeleteSlot = async () => {
    if (!activeSlot?.exists) return;
    const confirmed = await appConfirm({
      title: t("instructions.deleteBtn"),
      message: t("instructions.deleteConfirm", { path: activeSlot.path }),
      destructive: true,
    });
    if (!confirmed) return;
    setSavingFile(true);
    setError(null);
    setNotice(null);
    try {
      await api.instructionsDeleteGlobalFile(selectedTarget, selectedKind);
      await syncStores();
      await loadOverview();
      setNotice(
        t("instructions.deletedNotice", {
          file: activeSlot.filename,
        })
      );
    } catch (err) {
      setError(String(err));
    } finally {
      setSavingFile(false);
    }
  };

  const insertTemplate = (key: keyof typeof STARTER_TEMPLATES) => {
    const lang = locale === "zh-CN" ? "zh" : "en";
    const snippet = STARTER_TEMPLATES[key][lang];
    setDraftContent((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${snippet}` : snippet));
  };

  const commitMaxBytes = () => {
    const savedBytes = globalSettings.projectDocMaxBytes ?? 32768;
    const raw = maxBytesDraft.trim();
    if (!raw || !/^\d+$/.test(raw)) {
      setMaxBytesDraft(String(savedBytes));
      return;
    }
    const parsed = Number.parseInt(raw, 10);
    const val = Math.max(0, Math.min(1048576, parsed));
    setMaxBytesDraft(String(val));
    if (val === savedBytes) return;
    void updateGlobalPref({ projectDocMaxBytes: val });
  };

  const commitFallbackFilenames = () => {
    const list = fallbackDraft
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s && s !== "AGENTS.md" && s !== "AGENTS.override.md");
    const dedup = Array.from(new Set(list));
    setFallbackDraft(dedup.join(", "));
    const prev = globalSettings.projectDocFallbackFilenames ?? ["CLAUDE.md"];
    if (dedup.join(",") === prev.join(",")) return;
    void updateGlobalPref({ projectDocFallbackFilenames: dedup });
  };

  const discovery = overview?.discovery;
  const maxBytes = discovery?.maxBytes ?? 32768;
  const totalBytes = discovery?.totalBytes ?? 0;
  const usagePct = maxBytes > 0 ? Math.min(100, Math.round((totalBytes / maxBytes) * 100)) : 0;

  return (
    <div className="max-w-[700px] space-y-6 text-xs">
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="text-[14px] font-semibold text-tx-primary">
            {t("instructions.title")}
          </h3>
          <p className="mt-1 text-[12px] leading-relaxed text-tx-muted">
            {t("instructions.description")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void (async () => {
            if (await confirmDiscardIfDirty()) {
              await loadOverview();
            }
          })()}
          disabled={loading}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2.5 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>{t("instructions.refresh")}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-400">
          {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-400">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      <div className="flex items-center justify-between gap-3 rounded-xl border border-bd-subtle bg-surface px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium text-tx-primary">{t("rules.title")}</div>
          <p className="mt-0.5 text-[11.5px] text-tx-muted">{t("rules.settingsHint")}</p>
        </div>
        <button
          type="button"
          onClick={() => void (async () => {
            await useAppStore.getState().closeSettings();
            if (!useAppStore.getState().settingsOpen) {
              useAppStore.getState().setActiveWorkbenchTab("rules");
            }
          })()}
          className="shrink-0 rounded-[var(--ui-radius-pill)] bg-accent-subtle px-3 py-1 text-[11.5px] font-medium text-accent hover:bg-accent/20 transition-colors cursor-pointer"
        >
          {t("rules.openDrawer")}
        </button>
      </div>

      {/* Global Editor Section */}
      <section className="space-y-3 rounded-xl border border-bd-subtle bg-surface/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-tx-primary">
              {t("instructions.globalEditorTitle")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">
              {t("instructions.globalEditorDesc")}
            </div>
          </div>
          <div role="group" aria-label={t("instructions.globalEditorTitle")} className="inline-flex items-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer p-0.5">
            {(["pragent", "codex"] as const).map((target) => (
              <button
                key={target}
                type="button"
                aria-pressed={selectedTarget === target}
                onClick={() => void (async () => {
                  if (target !== selectedTarget && (await confirmDiscardIfDirty())) {
                    setSelectedTarget(target);
                  }
                })()}
                className={`rounded-[var(--ui-radius-pill)] px-2.5 py-1 text-[11.5px] transition-colors cursor-pointer ${
                  selectedTarget === target
                    ? "bg-accent text-white font-medium"
                    : "text-tx-secondary hover:text-tx-primary"
                }`}
              >
                {target === "pragent" ? "PRAgent (~/.pragent)" : "Codex (~/.codex)"}
              </button>
            ))}
          </div>
        </div>

        {/* File kind selector: AGENTS.md vs AGENTS.override.md */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bd-subtle pb-2.5">
          <div className="flex items-center gap-1.5">
            {(["base", "override"] as const).map((kind) => {
              const slot = overview?.globalSlots.find(
                (s) => s.target === selectedTarget && s.kind === kind
              );
              const label = kind === "override" ? "AGENTS.override.md" : "AGENTS.md";
              const active = selectedKind === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  aria-pressed={active}
                  onClick={() => void (async () => {
                    if (kind !== selectedKind && (await confirmDiscardIfDirty())) {
                      setSelectedKind(kind);
                    }
                  })()}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors cursor-pointer ${
                    active
                      ? "border-accent bg-accent-subtle text-accent font-medium"
                      : "border-bd-subtle bg-composer text-tx-secondary hover:text-tx-primary"
                  }`}
                >
                  <FileCode2 className="w-3.5 h-3.5" />
                  <span className="font-mono">{label}</span>
                  {slot?.isActive && (
                    <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400">
                      {t("instructions.status.active")}
                    </span>
                  )}
                  {!slot?.isActive && slot?.exists && (
                    <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] text-tx-muted">
                      {t("instructions.status.exists")}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {activeSlot && (
            <div className="text-[11px] font-mono text-tx-muted truncate max-w-full" title={activeSlot.path}>
              {activeSlot.path} · {formatBytes(activeSlot.bytes)}
            </div>
          )}
        </div>

        {/* Codex guidance disabled notice */}
        {selectedTarget === "codex" && overview && !overview.codexGlobalEnabled && (
          <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-300">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            <span>{t("instructions.codexDisabledHint")}</span>
          </div>
        )}

        {/* Quick starter templates */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-[11px] text-tx-muted mr-1">
            <Sparkles className="w-3 h-3" />
            {t("instructions.templatesLabel")}
          </span>
          <button
            type="button"
            disabled={!activeSlot || loading || Boolean(error) || savingFile}
            onClick={() => insertTemplate("workingAgreements")}
            className="rounded-md border border-bd-subtle bg-composer px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
          >
            {t("instructions.template.workingAgreements")}
          </button>
          <button
            type="button"
            disabled={!activeSlot || loading || Boolean(error) || savingFile}
            onClick={() => insertTemplate("overrideFocus")}
            className="rounded-md border border-bd-subtle bg-composer px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
          >
            {t("instructions.template.overrideFocus")}
          </button>
          <button
            type="button"
            disabled={!activeSlot || loading || Boolean(error) || savingFile}
            onClick={() => insertTemplate("reviewStyle")}
            className="rounded-md border border-bd-subtle bg-composer px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-50 cursor-pointer"
          >
            {t("instructions.template.reviewStyle")}
          </button>
        </div>

        <textarea
          value={draftContent}
          onChange={(e) => setDraftContent(e.target.value)}
          disabled={!activeSlot || loading || Boolean(error) || savingFile}
          aria-label={t("instructions.globalEditorTitle")}
          rows={9}
          spellCheck={false}
          placeholder={t("instructions.editorPlaceholder", {
            file: selectedKind === "override" ? "AGENTS.override.md" : "AGENTS.md",
          })}
          className="w-full rounded-lg border border-bd-subtle bg-composer p-3 font-mono text-[12px] leading-relaxed text-tx-primary outline-none focus:border-accent resize-y min-h-[160px] disabled:opacity-50"
        />

        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="text-[11px] text-tx-muted">
            {isDirty
              ? t("instructions.unsavedChanges")
              : activeSlot?.exists
              ? t("instructions.fileSavedHint")
              : t("instructions.fileNotCreatedHint")}
          </div>
          <div className="flex items-center gap-2">
            {activeSlot?.exists && (
              <button
                type="button"
                onClick={() => void handleDeleteSlot()}
                disabled={!activeSlot || loading || Boolean(error) || savingFile}
                className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-danger/30 px-2.5 py-1.5 text-[11.5px] text-danger hover:bg-danger-bg disabled:opacity-50 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{t("instructions.deleteBtn")}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleSaveSlot()}
              disabled={!activeSlot || loading || Boolean(error) || savingFile}
              className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-accent px-3.5 py-1.5 text-[11.5px] font-medium text-white hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {savingFile ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Save className="w-3.5 h-3.5" />
              )}
              <span>{t("instructions.saveBtn")}</span>
            </button>
          </div>
        </div>
      </section>

      {/* Active Instruction Chain Overview */}
      <section className="space-y-3 rounded-xl border border-bd-subtle bg-surface/60 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold text-tx-primary">
              {t("instructions.chainTitle")}
            </div>
            <div className="mt-0.5 text-[11.5px] text-tx-muted">
              {cwd
                ? t("instructions.chainDescWithCwd", { cwd })
                : t("instructions.chainDescNoCwd")}
            </div>
          </div>
          <div className="text-right font-mono text-[11.5px]">
            <span
              className={
                discovery?.truncated
                  ? "text-amber-400 font-semibold"
                  : "text-tx-primary"
              }
            >
              {formatBytes(totalBytes)}
            </span>
            <span className="text-tx-muted"> / {formatBytes(maxBytes)}</span>
          </div>
        </div>

        {/* Byte usage progress bar */}
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-composer">
          <div
            className={`h-full transition-all ${
              discovery?.truncated
                ? "bg-amber-400"
                : usagePct >= 80
                ? "bg-amber-500"
                : "bg-accent"
            }`}
            style={{ width: `${usagePct}%` }}
          />
        </div>

        {discovery?.truncated && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] text-amber-300">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              {t("instructions.truncatedWarning", {
                maxBytes: formatBytes(maxBytes),
                skipped: discovery.skippedFiles.length,
              })}
            </span>
          </div>
        )}

        {loading && !overview ? (
          <div className="flex items-center gap-2 py-4 text-tx-muted">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{t("instructions.loading")}</span>
          </div>
        ) : !discovery || discovery.files.length === 0 ? (
          <div className="rounded-lg border border-dashed border-bd-subtle px-3 py-4 text-center text-[11.5px] text-tx-muted">
            {maxBytes === 0
              ? t("instructions.disabledEmpty")
              : t("instructions.chainEmpty")}
          </div>
        ) : (
          <div className="space-y-2">
            {discovery.files.map((item, idx) => {
              const expanded = expandedChainPath === item.path;
              const ScopeIcon = item.scope === "project" ? FolderGit2 : Globe;
              return (
                <div
                  key={item.path}
                  className="rounded-lg border border-bd-subtle bg-composer/70 overflow-hidden"
                >
                  <button
                    type="button"
                    aria-expanded={expanded}
                    onClick={() =>
                      setExpandedChainPath(expanded ? null : item.path)
                    }
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-hover/60 cursor-pointer"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="font-mono text-[11px] text-tx-muted">
                        #{idx + 1}
                      </span>
                      <ScopeIcon className="w-3.5 h-3.5 shrink-0 text-accent" />
                      <span className="rounded bg-bg-tertiary px-1.5 py-0.5 text-[10px] font-medium text-tx-secondary">
                        {item.scope === "codexGlobal"
                          ? "Codex Global"
                          : item.scope === "global"
                          ? "PRAgent Global"
                          : "Project"}
                      </span>
                      {item.isOverride && (
                        <span className="rounded bg-accent-subtle px-1.5 py-0.5 text-[10px] font-medium text-accent">
                          Override
                        </span>
                      )}
                      {item.isFallback && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                          Fallback
                        </span>
                      )}
                      <span className="truncate font-mono text-[11.5px] text-tx-primary" title={item.path}>
                        {item.path}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] text-tx-muted">
                      {item.truncated && (
                        <span className="text-amber-400">
                          {t("instructions.truncatedBadge")}
                        </span>
                      )}
                      <span>{formatBytes(item.bytes)}</span>
                    </div>
                  </button>
                  {expanded && (
                    <pre className="max-h-56 overflow-auto border-t border-bd-subtle bg-surface/80 p-3 font-mono text-[11px] leading-relaxed text-tx-secondary whitespace-pre-wrap">
                      {item.content}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Discovery Configuration */}
      <section className="space-y-3">
        <h4 className="text-[11px] font-semibold uppercase tracking-wider text-tx-muted">
          {t("instructions.configTitle")}
        </h4>
        <div className="divide-y divide-bd-subtle border-y border-bd-subtle">
          <label className="flex items-center justify-between gap-4 py-3 cursor-pointer">
            <div className="min-w-0 flex-1 pr-4">
              <div className="text-[13px] font-medium text-tx-primary">
                {t("instructions.codexGlobalToggle")}
              </div>
              <div className="mt-0.5 text-[12px] text-tx-muted">
                {t("instructions.codexGlobalDesc")}
              </div>
            </div>
            <ToggleSwitch
              checked={globalSettings.enableCodexGlobalGuidance ?? true}
              disabled={savingPrefs}
              onChange={(checked) =>
                void updateGlobalPref({ enableCodexGlobalGuidance: checked })
              }
            />
          </label>

          <div className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div className="min-w-0 flex-1 pr-4">
              <div className="text-[13px] font-medium text-tx-primary">
                {t("instructions.maxBytesTitle")}
              </div>
              <div className="mt-0.5 text-[12px] text-tx-muted">
                {t("instructions.maxBytesDesc")}
              </div>
            </div>
            <div className="flex items-center gap-1.5">
              {BYTE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={savingPrefs}
                  onClick={() => {
                    setMaxBytesDraft(String(preset));
                    void updateGlobalPref({ projectDocMaxBytes: preset });
                  }}
                  className={`rounded-md border px-2 py-1 font-mono text-[11px] cursor-pointer ${
                    (globalSettings.projectDocMaxBytes ?? 32768) === preset
                      ? "border-accent bg-accent-subtle text-accent font-medium"
                      : "border-bd-subtle bg-composer text-tx-secondary hover:text-tx-primary"
                  }`}
                >
                  {preset / 1024}K
                </button>
              ))}
              <input
                type="number"
                aria-label={t("instructions.maxBytesTitle")}
                min={0}
                max={1048576}
                step={1024}
                value={maxBytesDraft}
                disabled={savingPrefs}
                onChange={(e) => setMaxBytesDraft(e.target.value)}
                onBlur={commitMaxBytes}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitMaxBytes();
                  }
                }}
                className="w-24 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2.5 py-1 text-right font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 py-3">
            <div className="min-w-0 flex-1 pr-4">
              <div className="text-[13px] font-medium text-tx-primary">
                {t("instructions.fallbackTitle")}
              </div>
              <div className="mt-0.5 text-[12px] text-tx-muted">
                {t("instructions.fallbackDesc")}
              </div>
            </div>
            <input
              type="text"
              aria-label={t("instructions.fallbackTitle")}
              value={fallbackDraft}
              disabled={savingPrefs}
              placeholder="CLAUDE.md, TEAM_GUIDE.md"
              onChange={(e) => setFallbackDraft(e.target.value)}
              onBlur={commitFallbackFilenames}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitFallbackFilenames();
                }
              }}
              className="w-60 rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-3 py-1.5 font-mono text-[12px] text-tx-primary outline-none focus:border-accent"
            />
          </div>
        </div>
      </section>
    </div>
  );
};
