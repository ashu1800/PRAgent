import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Import as ImportIcon,
  FileUp,
  Loader2,
  MessageSquare,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Checkbox } from "@/components/ui/FormControls";
import { OsFolderIcon } from "@/components/ui/OsFolderIcon";
import { ModalBackdrop } from "@/components/ui/ModalShell";
import { CopyCheckIcon } from "@/components/ui/CopyFeedback";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import { copyWithFeedback } from "@/lib/actionFeedback";
import { appToast } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";
import { useFocusTrap } from "@/lib/useFocusTrap";
import { api } from "@/lib/tauri";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import type {
  SessionImportResult,
  SessionImportScan,
  SessionImportSource,
  SessionImportSummary,
} from "@/types/ipc";

const SOURCES: { id: SessionImportSource; labelKey: "sessionImport.source.zcode" | "sessionImport.source.dsh" | "sessionImport.source.claude-code" | "sessionImport.source.codex" | "sessionImport.source.generic" }[] = [
  { id: "zcode", labelKey: "sessionImport.source.zcode" },
  { id: "dsh", labelKey: "sessionImport.source.dsh" },
  { id: "claude-code", labelKey: "sessionImport.source.claude-code" },
  { id: "codex", labelKey: "sessionImport.source.codex" },
  { id: "generic", labelKey: "sessionImport.source.generic" },
];

function formatUpdatedAt(value: string): string {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return value;
  return time.toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function folderLabel(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

/** 提取不含末级目录名的父路径，避免在文件夹列表里重复显示同一名称。 */
function formatParentHint(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, "");
  const sepIdx = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (sepIdx <= 0) return cwd;
  const parent = trimmed.slice(0, sepIdx);
  const parts = parent.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return parent;
  const sep = trimmed.includes("\\") ? "\\" : "/";
  return `${parts[0]}${sep}…${sep}${parts[parts.length - 1]}`;
}

function isDistinctPreview(title: string, preview: string): boolean {
  const a = title.trim().toLowerCase();
  const b = preview.trim().toLowerCase();
  return Boolean(b) && b !== a;
}

// A NUL byte cannot appear in a workspace path, so it is safe as the "all folders" key.
const ALL_FOLDERS = "\u0000";

/** Mirrors the backend import cap; selecting more would fail the whole batch. */
const MAX_IMPORT_SESSIONS = 50;

export const SessionImportModal: React.FC<{ onClosed?: () => void }> = ({ onClosed }) => {
  const { t } = useI18n();
  const open = useAppStore((s) => s.sessionImportOpen);
  const setOpen = useAppStore((s) => s.setSessionImportOpen);
  const { mounted, state } = useDelayedPresence(open);
  const [source, setSource] = useState<SessionImportSource>("zcode");
  const [scans, setScans] = useState<Partial<Record<SessionImportSource, SessionImportScan>>>({});
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [folderQuery, setFolderQuery] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [pragentBusy, setPragentBusy] = useState(false);
  const [pragentError, setPragentError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [result, setResult] = useState<SessionImportResult | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const dialogRef = useFocusTrap<HTMLDivElement>(open);
  const scanSeq = useRef(0);
  const sourceRef = useRef<SessionImportSource>(source);
  sourceRef.current = source;

  const scan = useCallback(async (next: SessionImportSource) => {
    const seq = ++scanSeq.current;
    setLoading(true);
    setActionError(null);
    setResult(null);
    try {
      const report = await api.sessionImportScan(next, 300);
      if (seq !== scanSeq.current) return;
      setScans((previous) => ({ ...previous, [next]: report }));
      // Only the visible source owns the selection: a slow scan finishing for another
      // source must not clear the rows the user is currently ticking.
      if (sourceRef.current === next) setSelected(new Set());
    } catch (err) {
      if (seq !== scanSeq.current) return;
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === scanSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void scan("zcode");
  }, [scan]);

  useEffect(() => {
    if (!open && !mounted) onClosed?.();
  }, [mounted, onClosed, open]);

  if (!mounted) return null;

  const report = scans[source];
  const warnings = report?.warnings ?? [];
  const sessions = useMemo(() => report?.sessions ?? [], [report]);
  const folderGroups = useMemo(() => {
    const groups = new Map<string, SessionImportSummary[]>();
    for (const session of sessions) {
      const key = session.cwd || "";
      const entries = groups.get(key);
      if (entries) entries.push(session);
      else groups.set(key, [session]);
    }
    return [...groups.entries()]
      .map(([key, entries]) => ({
        key,
        label: key ? folderLabel(key) : "",
        entries,
        latest: entries.reduce((latest, session) => {
          const time = new Date(session.updatedAt).getTime();
          return Number.isFinite(time) ? Math.max(latest, time) : latest;
        }, 0),
      }))
      .sort((a, b) => b.latest - a.latest || a.label.localeCompare(b.label));
  }, [sessions]);

  const filteredFolders = useMemo(() => {
    const needle = folderQuery.trim().toLowerCase();
    if (!needle) return folderGroups;
    return folderGroups.filter(
      (group) =>
        group.label.toLowerCase().includes(needle) ||
        group.key.toLowerCase().includes(needle)
    );
  }, [folderGroups, folderQuery]);

  const activeFolder = useMemo(() => {
    if (folder === ALL_FOLDERS) return ALL_FOLDERS;
    if (folder !== null && folderGroups.some((group) => group.key === folder)) return folder;
    return folderGroups[0]?.key ?? ALL_FOLDERS;
  }, [folder, folderGroups]);

  const activeFolderGroup = useMemo(
    () => folderGroups.find((group) => group.key === activeFolder) ?? null,
    [folderGroups, activeFolder]
  );

  useEffect(() => {
    setCopiedPath(false);
  }, [activeFolder]);

  const visibleSessions = useMemo(() => {
    const scoped =
      activeFolder === ALL_FOLDERS
        ? sessions
        : sessions.filter((session) => (session.cwd || "") === activeFolder);
    const needle = query.trim().toLowerCase();
    if (!needle) return scoped;
    return scoped.filter(
      (session) =>
        session.title.toLowerCase().includes(needle) ||
        session.cwd.toLowerCase().includes(needle) ||
        session.preview.toLowerCase().includes(needle)
    );
  }, [activeFolder, query, sessions]);

  const selectable = useMemo(
    () => visibleSessions.filter((session) => !session.alreadyImported),
    [visibleSessions]
  );
  const selectedCount = selected.size;
  const atSelectionLimit = selectedCount >= MAX_IMPORT_SESSIONS;

  const toggle = (id: string) => {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else if (next.size < MAX_IMPORT_SESSIONS) next.add(id);
      return next;
    });
  };

  const selectAll = () => {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const session of selectable) {
        if (next.size >= MAX_IMPORT_SESSIONS) break;
        next.add(session.id);
      }
      return next;
    });
  };

  const handleSource = (next: SessionImportSource) => {
    if (next === source) return;
    setSource(next);
    setQuery("");
    setFolderQuery("");
    setFolder(null);
    setActionError(null);
    setResult(null);
    setSelected(new Set());
    if (!scans[next]) void scan(next);
  };

  const handleCopyPath = () => {
    if (activeFolder === ALL_FOLDERS || !activeFolder) return;
    void copyWithFeedback(activeFolder).then((ok) => {
      if (!ok) return;
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1400);
    });
  };

  const handleImportPragent = async () => {
    if (pragentBusy) return;
    setPragentBusy(true);
    setPragentError(null);
    try {
      const importedId = await api.sessionImportPragent();
      // 用户取消原生文件对话框：保持弹窗现状，不提示成功也不报错。
      if (!importedId) return;
      await useSessionStore.getState().loadSessionList();
      let summary = useSessionStore
        .getState()
        .sessions.find((session) => session.sessionId === importedId);
      if (!summary) {
        const listed = await api.sessionList(undefined, 200, [importedId]);
        summary = listed.find((session) => session.sessionId === importedId);
      }
      if (!summary) {
        throw new Error(t("sessionImport.pragentOpenFailed", { id: importedId }));
      }
      await useSessionStore.getState().openSession(summary.sessionPath);
      if (useSessionStore.getState().current?.sessionId !== importedId) {
        throw new Error(t("sessionImport.pragentOpenFailed", { id: importedId }));
      }
      appToast.success(t("sessionImport.pragentSuccess"));
      setOpen(false);
    } catch (err) {
      setPragentError(err instanceof Error ? err.message : String(err));
    } finally {
      setPragentBusy(false);
    }
  };

  const handleImport = async () => {
    if (selectedCount === 0 || selectedCount > MAX_IMPORT_SESSIONS || busy) return;
    setBusy(true);
    setActionError(null);
    setResult(null);
    try {
      const imported = await api.sessionImportApply(
        source,
        [...selected],
        "original",
        undefined
      );
      setResult(imported);
      setSelected(new Set());
      await useSessionStore.getState().loadSessionList();
      const refreshed = await api.sessionImportScan(source, 300);
      setScans((previous) => ({ ...previous, [source]: refreshed }));
      if (imported.imported.length > 0) {
        appToast.success(
          t("sessionImport.success", { count: String(imported.imported.length) })
        );
      }
      if (imported.failed.length > 0) {
        appToast.error(
          t("sessionImport.partial", {
            count: String(imported.imported.length),
            failed: String(imported.failed.length),
          })
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const selectionRatio = Math.min(1, selectedCount / MAX_IMPORT_SESSIONS);

  return (
    <ModalBackdrop
      state={state}
      inert={!open || undefined}
      aria-hidden={!open || undefined}
      className="z-[60] p-4"
      backdropClassName="pragent-session-import-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={open ? "true" : undefined}
        aria-labelledby="session-import-title"
        data-testid="session-import-modal"
        data-state={state}
        onClick={(event) => event.stopPropagation()}
        className="pragent-session-import-dialog pragent-animate-modal relative z-10 flex h-[84vh] w-full max-w-[920px] flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border border-bd-subtle dsw-shadow-popover"
      >
        {/* Header */}
        <div className="flex items-center justify-between gap-4 border-b border-bd-divider px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-subtle text-accent-ink">
              <ImportIcon className="h-4 w-4" aria-hidden="true" />
            </span>
            <h2 id="session-import-title" className="truncate text-[14.5px] font-semibold text-tx-primary">
              {t("sessionImport.title")}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={t("chat.dismiss")}
            className="grid size-7 cursor-pointer place-items-center rounded-md text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* PRAgent 专属 .pragent 单会话文件入口 */}
        <div
          data-testid="session-import-pragent"
          className="border-b border-bd-divider px-5 py-3"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex min-w-[240px] flex-1 items-start gap-2.5">
              <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-accent-subtle text-accent-ink">
                <FileUp className="h-4 w-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1">
                <h3 className="text-[13.5px] font-semibold text-tx-primary">
                  {t("sessionImport.pragentTitle")}
                </h3>
                <p className="mt-1 text-[11.5px] leading-relaxed text-tx-secondary">
                  {t("sessionImport.pragentHint")}
                </p>
                <p
                  data-testid="session-import-pragent-warning"
                  className="mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-relaxed text-warning"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{t("sessionImport.pragentTrust")}</span>
                </p>
                {pragentError ? (
                  <div
                    role="alert"
                    data-testid="session-import-pragent-error"
                    className="mt-2 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[11.5px] text-danger"
                  >
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span className="min-w-0 break-words">{pragentError}</span>
                  </div>
                ) : null}
              </div>
            </div>
            <button
              type="button"
              data-testid="session-import-pragent-button"
              onClick={() => void handleImportPragent()}
              disabled={pragentBusy}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-4 py-1.5 text-[12px] font-medium text-brand-fg transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-40"
            >
              {pragentBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <FileUp className="h-3.5 w-3.5" />
              )}
              <span>
                {pragentBusy
                  ? t("sessionImport.pragentImporting")
                  : t("sessionImport.pragentChoose")}
              </span>
            </button>
          </div>
        </div>

        {/* Source tabs & rescan */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-bd-divider px-5 py-2.5">
          <div
            role="tablist"
            className="pragent-segmented inline-flex flex-wrap rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas p-0.5"
          >
            {SOURCES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={source === item.id}
                data-testid={`session-import-source-${item.id}`}
                onClick={() => handleSource(item.id)}
                className={`rounded-[6px] px-2.5 py-1 text-[12px] font-medium transition-colors cursor-pointer ${
                  source === item.id
                    ? "bg-elevated text-tx-primary shadow-xs"
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t(item.labelKey)}
                {scans[item.id]?.sessions.length ? (
                  <span className="ml-1.5 font-mono text-[11px] text-tx-muted tabular-nums">
                    {scans[item.id]?.sessions.length}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => void scan(source)}
            disabled={loading}
            aria-label={t("sessionImport.rescan")}
            title={t("sessionImport.rescan")}
            data-testid="session-import-rescan"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--ui-radius-pill)] border border-bd-subtle text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>

        {/* Main Split Body */}
        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {/* Left Folders Rail */}
          {folderGroups.length > 0 ? (
            <nav
              aria-label={t("sessionImport.folders")}
              data-testid="session-import-folders"
              className="flex shrink-0 flex-col border-b border-bd-subtle bg-canvas/30 sm:w-[264px] sm:border-b-0 sm:border-r"
            >
              <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1.5">
                <span className="text-[11.5px] font-medium text-tx-secondary">
                  {t("sessionImport.folders")}
                </span>
                <span className="rounded-full bg-surface px-1.5 py-0.5 font-mono text-[10.5px] leading-none text-tx-muted tabular-nums">
                  {folderGroups.length}
                </span>
              </div>

              {folderGroups.length >= 6 && (
                <div className="hidden px-2.5 pb-2 sm:block">
                  <div className="relative">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3 w-3 -translate-y-1/2 text-tx-muted" />
                    <input
                      type="text"
                      value={folderQuery}
                      onChange={(event) => setFolderQuery(event.target.value)}
                      placeholder={t("sessionImport.filterFolders")}
                      aria-label={t("sessionImport.filterFolders")}
                      className="h-7 w-full rounded-md border border-bd-subtle bg-composer pl-7 pr-6 text-[11.5px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
                    />
                    {folderQuery && (
                      <button
                        type="button"
                        onClick={() => setFolderQuery("")}
                        aria-label={t("settings.clearSearch")}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-tx-muted hover:text-tx-primary cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="flex min-h-0 flex-1 gap-1 overflow-x-auto px-2 pb-2.5 sm:flex-col sm:overflow-x-hidden sm:overflow-y-auto sm:overscroll-contain">
                <button
                  type="button"
                  onClick={() => setFolder(ALL_FOLDERS)}
                  aria-pressed={activeFolder === ALL_FOLDERS}
                  data-testid="session-import-folder-all"
                  className={`relative flex min-w-0 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors sm:w-full ${
                    activeFolder === ALL_FOLDERS
                      ? "border-bd-strong bg-elevated text-tx-primary shadow-xs"
                      : "border-transparent text-tx-secondary hover:bg-hover hover:text-tx-primary"
                  }`}
                >
                  {activeFolder === ALL_FOLDERS && (
                    <span
                      aria-hidden="true"
                      className="absolute left-0 top-2 bottom-2 hidden w-[2.5px] rounded-full bg-accent sm:block"
                    />
                  )}
                  <OsFolderIcon size={18} open={activeFolder === ALL_FOLDERS} />
                  <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">
                    {t("sessionImport.allFolders")}
                  </span>
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums ${
                      activeFolder === ALL_FOLDERS
                        ? "bg-accent-subtle text-accent-ink"
                        : "bg-surface text-tx-muted"
                    }`}
                  >
                    {sessions.length}
                  </span>
                </button>

                {filteredFolders.map((group) => {
                  const active = activeFolder === group.key;
                  const label = group.label || t("sessionImport.unknownFolder");
                  const parentHint = group.key ? formatParentHint(group.key) : t("sessionImport.unknownFolder");
                  return (
                    <button
                      key={group.key}
                      type="button"
                      onClick={() => setFolder(group.key)}
                      aria-pressed={active}
                      data-testid="session-import-folder"
                      data-folder={group.key}
                      title={group.key || undefined}
                      className={`relative flex min-w-0 shrink-0 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors sm:w-full ${
                        active
                          ? "border-bd-strong bg-elevated text-tx-primary shadow-xs"
                          : "border-transparent text-tx-secondary hover:bg-hover hover:text-tx-primary"
                      }`}
                    >
                      {active && (
                        <span
                          aria-hidden="true"
                          className="absolute left-0 top-2 bottom-2 hidden w-[2.5px] rounded-full bg-accent sm:block"
                        />
                      )}
                      <OsFolderIcon size={18} open={active} />
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center justify-between gap-2">
                          <span className="truncate text-[12.5px] font-medium leading-tight">
                            {label}
                          </span>
                          <span
                            className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] leading-none tabular-nums ${
                              active
                                ? "bg-accent-subtle text-accent-ink"
                                : "bg-surface text-tx-muted"
                            }`}
                          >
                            {group.entries.length}
                          </span>
                        </span>
                        <span className="mt-0.5 hidden truncate font-mono text-[10.5px] leading-tight text-tx-muted sm:block">
                          {parentHint}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </nav>
          ) : null}

          {/* Right Sessions Pane */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {/* Active Folder Context Header */}
            <div className="shrink-0 space-y-2.5 border-b border-bd-subtle px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2.5">
                  <OsFolderIcon size={22} open />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="truncate text-[14px] font-semibold leading-tight text-tx-primary">
                        {activeFolder === ALL_FOLDERS
                          ? t("sessionImport.allFolders")
                          : activeFolderGroup?.label || t("sessionImport.unknownFolder")}
                      </h3>
                      <span className="shrink-0 rounded-full bg-surface px-2 py-0.5 font-mono text-[10.5px] leading-none text-tx-secondary tabular-nums">
                        {visibleSessions.length}
                      </span>
                    </div>
                    {activeFolder === ALL_FOLDERS ? (
                      <div className="mt-0.5 truncate text-[11px] text-tx-muted">
                        {t("sessionImport.allFoldersHint")}
                      </div>
                    ) : activeFolder ? (
                      <div className="mt-0.5 flex min-w-0 items-center gap-1.5">
                        <span
                          className="truncate font-mono text-[11px] text-tx-muted"
                          title={activeFolder}
                        >
                          {activeFolder}
                        </span>
                        <button
                          type="button"
                          onClick={handleCopyPath}
                          aria-label={t("files.copyPath")}
                          title={t("files.copyPath")}
                          className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary"
                        >
                          <CopyCheckIcon
                            copied={copiedPath}
                            size={11}
                            copyNode={<Copy className="h-2.5 w-2.5" />}
                            checkNode={<Check className="h-3 w-3 text-success" />}
                          />
                        </button>
                      </div>
                    ) : null}
                  </div>
                </div>
                <span className="shrink-0 rounded-full border border-bd-subtle bg-surface px-2.5 py-0.5 text-[11px] text-tx-secondary tabular-nums">
                  {t("sessionImport.selected", { count: String(selectedCount) })}
                </span>
              </div>

              {/* Search & Bulk Actions */}
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[180px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tx-muted" />
                  <input
                    type="text"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t("sessionImport.search")}
                    aria-label={t("sessionImport.search")}
                    className="h-8 w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer pl-8 pr-7 text-[12px] text-tx-primary placeholder:text-tx-muted outline-none focus:border-accent"
                  />
                  {query && (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label={t("settings.clearSearch")}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-tx-muted hover:text-tx-primary cursor-pointer"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={selectAll}
                    disabled={selectable.length === 0 || atSelectionLimit}
                    className="rounded-md border border-bd-subtle bg-surface px-2.5 py-1 text-[11.5px] font-medium text-accent-ink transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-40 cursor-pointer"
                  >
                    {t("sessionImport.selectAll")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelected(new Set())}
                    disabled={selectedCount === 0}
                    className="rounded-md px-2 py-1 text-[11.5px] text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary disabled:cursor-default disabled:opacity-40 cursor-pointer"
                  >
                    {t("sessionImport.clear")}
                  </button>
                </div>
              </div>
            </div>

            {/* Scrollable Sessions List */}
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
              {actionError ? (
                <div className="mb-3 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{actionError}</span>
                </div>
              ) : null}

              {result ? (
                <div className="mb-3 rounded-lg border border-bd-subtle bg-canvas px-3 py-2.5 text-[12px]">
                  <div className="flex items-center gap-1.5 font-medium text-success">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      {t("sessionImport.success", {
                        count: String(result.imported.length),
                      })}
                    </span>
                  </div>
                  {result.failed.length > 0 ? (
                    <div className="mt-1.5 space-y-1 text-[11.5px] text-danger">
                      {result.failed.map((failure) => (
                        <div key={failure.id} className="break-words">
                          {failure.title}: {failure.error}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {(result.warnings ?? []).length > 0 ? (
                    <div className="mt-1.5 space-y-1 text-[11.5px] text-warning">
                      {(result.warnings ?? []).map((warning) => (
                        <div key={warning} className="break-words">
                          {warning}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              {warnings.length > 0 ? (
                <div
                  data-testid="session-import-warnings"
                  className="mb-3 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-bg px-3 py-2 text-[11.5px] text-warning"
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="min-w-0 space-y-1 break-words">
                    {warnings.map((warning) => (
                      <div key={warning}>{warning}</div>
                    ))}
                  </div>
                </div>
              ) : null}

              {report?.error ? (
                <div
                  data-testid="session-import-warning"
                  className={`mb-3 flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px] ${
                    sessions.length > 0
                      ? "border-warning/30 bg-warning-bg text-warning"
                      : "border-danger/30 bg-danger-bg text-danger"
                  }`}
                >
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span className="min-w-0 break-words">{report.error}</span>
                </div>
              ) : null}

              {loading && !report ? (
                <div role="status" className="space-y-2.5 py-1">
                  <span className="sr-only">{t("sessionImport.scanning")}</span>
                  {[0, 1, 2, 3].map((idx) => (
                    <div
                      key={idx}
                      aria-hidden="true"
                      className="rounded-[10px] border border-bd-subtle bg-canvas/40 px-3.5 py-3"
                    >
                      <div className="flex items-center justify-between gap-4">
                        <div className="pragent-skeleton h-4 w-2/5" />
                        <div className="pragent-skeleton h-3 w-16" />
                      </div>
                      <div className="pragent-skeleton mt-2.5 h-3 w-3/4" />
                    </div>
                  ))}
                </div>
              ) : report && !report.available ? (
                <div className="rounded-xl border border-dashed border-bd-subtle px-4 py-10 text-center text-[12px] text-tx-muted">
                  {t("sessionImport.unavailable", {
                    source: t(
                      SOURCES.find((item) => item.id === source)?.labelKey ??
                        "sessionImport.source.zcode"
                    ),
                  })}
                </div>
              ) : visibleSessions.length === 0 ? (
                <div className="rounded-xl border border-dashed border-bd-subtle px-4 py-10 text-center text-[12px] text-tx-muted">
                  {t("sessionImport.noSessions")}
                </div>
              ) : (
                <div className="space-y-2">
                  {visibleSessions.map((session) => {
                    const checked = selected.has(session.id);
                    const disabled = session.alreadyImported || (!checked && atSelectionLimit);
                    const showPreview = isDistinctPreview(session.title, session.preview);
                    return (
                      <label
                        key={session.id}
                        data-testid={`session-import-row-${session.id}`}
                        className={`group flex items-start gap-3 rounded-[10px] border px-3.5 py-2.5 transition-[background-color,border-color,color,box-shadow] ${
                          disabled
                            ? "cursor-default border-bd-subtle/50 bg-canvas/25 opacity-60"
                            : checked
                              ? "cursor-pointer border-accent/55 bg-accent-subtle/35 ring-1 ring-accent/20"
                              : "cursor-pointer border-bd-subtle/70 bg-canvas/45 hover:border-bd-strong hover:bg-hover/70"
                        }`}
                      >
                        <span className="mt-[3px] shrink-0">
                          <Checkbox
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggle(session.id)}
                            ariaLabel={session.title}
                          />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-start justify-between gap-3">
                            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <span className="truncate text-[13.5px] font-medium leading-snug text-tx-primary">
                                {session.title}
                              </span>
                              {session.alreadyImported ? (
                                <span className="shrink-0 rounded-md bg-active px-1.5 py-0.5 text-[10.5px] leading-none text-tx-muted">
                                  {t("sessionImport.importedBadge")}
                                </span>
                              ) : null}
                              {session.isChild ? (
                                <span className="shrink-0 rounded-md bg-warning-bg px-1.5 py-0.5 text-[10.5px] leading-none text-warning">
                                  {t("sessionImport.childBadge")}
                                </span>
                              ) : null}
                            </span>
                            <time className="shrink-0 pt-0.5 font-mono text-[11px] leading-none text-tx-muted tabular-nums">
                              {formatUpdatedAt(session.updatedAt)}
                            </time>
                          </span>

                          {showPreview ? (
                            <span className="mt-1 line-clamp-2 block text-[12px] leading-relaxed text-tx-secondary">
                              {session.preview}
                            </span>
                          ) : null}

                          <span className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-tx-muted">
                            {session.messageCount > 0 ? (
                              <span className="inline-flex items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 leading-none tabular-nums">
                                <MessageSquare className="h-3 w-3 shrink-0 opacity-70" aria-hidden="true" />
                                {t("sessionImport.messageCount", {
                                  count: String(session.messageCount),
                                })}
                              </span>
                            ) : null}
                            {activeFolder === ALL_FOLDERS && session.cwd ? (
                              <span
                                className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-md bg-surface px-1.5 py-0.5 font-mono leading-none"
                                title={session.cwd}
                              >
                                <OsFolderIcon size={12} />
                                <span className="truncate">{folderLabel(session.cwd)}</span>
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-bd-divider px-5 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className={`text-[11.5px] ${atSelectionLimit ? "font-medium text-warning" : "text-tx-muted"}`}>
              {t("sessionImport.limitHint")}
            </span>
            {selectedCount > 0 && (
              <div
                aria-hidden="true"
                className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-surface sm:block"
              >
                <div
                  className={`h-full w-full origin-left rounded-full transition-[transform,background-color] duration-200 ease-[var(--ui-ease-out)] ${
                    atSelectionLimit ? "bg-warning" : "bg-accent"
                  }`}
                  style={{ transform: `scaleX(${selectionRatio})` }}
                />
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3.5 py-1.5 text-[12px] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
            >
              {t("sessionImport.close")}
            </button>
            <button
              type="button"
              data-testid="session-import-apply"
              onClick={() => void handleImport()}
              disabled={busy || selectedCount === 0}
              className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-4 py-1.5 text-[12px] font-medium text-brand-fg transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-40 cursor-pointer"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImportIcon className="h-3.5 w-3.5" />}
              <span>
                {busy
                  ? t("sessionImport.importing")
                  : selectedCount > 0
                    ? `${t("sessionImport.import")} (${selectedCount})`
                    : t("sessionImport.import")}
              </span>
            </button>
          </div>
        </div>
      </div>
    </ModalBackdrop>
  );
};
