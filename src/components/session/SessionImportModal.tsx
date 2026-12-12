import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Folder,
  Import as ImportIcon,
  Loader2,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { Checkbox } from "@/components/ui/FormControls";
import { Select } from "@/components/ui/Select";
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
  SessionImportTarget,
} from "@/types/ipc";

const SOURCES: { id: SessionImportSource; labelKey: "sessionImport.source.zcode" | "sessionImport.source.dsh" }[] = [
  { id: "zcode", labelKey: "sessionImport.source.zcode" },
  { id: "dsh", labelKey: "sessionImport.source.dsh" },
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

// A NUL byte cannot appear in a workspace path, so it is safe as the "all folders" key.
const ALL_FOLDERS = "\u0000";

/** Mirrors the backend import cap; selecting more would fail the whole batch. */
const MAX_IMPORT_SESSIONS = 50;

export const SessionImportModal: React.FC = () => {
  const { t } = useI18n();
  const setOpen = useAppStore((s) => s.setSessionImportOpen);
  const currentCwd = useSessionStore((s) => s.current?.cwd ?? "");
  const [source, setSource] = useState<SessionImportSource>("zcode");
  const [scans, setScans] = useState<Partial<Record<SessionImportSource, SessionImportScan>>>({});
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<SessionImportTarget>("original");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [result, setResult] = useState<SessionImportResult | null>(null);
  const dialogRef = useFocusTrap<HTMLDivElement>(true);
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
  const activeFolder = useMemo(() => {
    if (folder === ALL_FOLDERS) return ALL_FOLDERS;
    if (folder !== null && folderGroups.some((group) => group.key === folder)) return folder;
    return folderGroups[0]?.key ?? ALL_FOLDERS;
  }, [folder, folderGroups]);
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
    setFolder(null);
    setActionError(null);
    setResult(null);
    setSelected(new Set());
    if (!scans[next]) void scan(next);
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
        target,
        target === "current" ? currentCwd : undefined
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

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/30 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-import-title"
        data-testid="session-import-modal"
        onClick={(event) => event.stopPropagation()}
        className="pragent-animate-modal flex h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-[var(--ui-radius-dialog)] border-[0.5px] border-bd-strong bg-elevated dsw-shadow-popover"
      >
        <div className="flex items-start justify-between gap-4 border-b-[0.5px] border-bd-divider px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ImportIcon className="h-4 w-4 text-accent" aria-hidden="true" />
              <h2 id="session-import-title" className="text-sm font-semibold text-tx-primary">
                {t("sessionImport.title")}
              </h2>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-label={t("chat.dismiss")}
            className="rounded-md p-1 text-tx-muted transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-bd-divider px-5 py-2.5">
          <div role="tablist" className="inline-flex rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-canvas p-0.5">
            {SOURCES.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={source === item.id}
                data-testid={`session-import-source-${item.id}`}
                onClick={() => handleSource(item.id)}
                className={`rounded-[4px] px-2.5 py-1 text-[11.5px] font-medium transition-colors cursor-pointer ${
                  source === item.id
                    ? "bg-elevated text-tx-primary"
                    : "text-tx-tertiary hover:text-tx-primary"
                }`}
              >
                {t(item.labelKey)}
                {scans[item.id]?.sessions.length ? (
                  <span className="ml-1 font-mono text-[10px] text-tx-muted tabular-nums">
                    {scans[item.id]?.sessions.length}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-[11.5px] text-tx-secondary">
              <span>{t("sessionImport.target")}</span>
              <Select
                value={target}
                ariaLabel={t("sessionImport.target")}
                onChange={(value) => setTarget(value === "current" ? "current" : "original")}
                className="rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary"
              >
                <option value="original">{t("sessionImport.targetOriginal")}</option>
                {currentCwd ? (
                  <option value="current">{t("sessionImport.targetCurrent")}</option>
                ) : null}
              </Select>
            </label>
            <button
              type="button"
              onClick={() => void scan(source)}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] border border-bd-subtle px-2 py-1 text-[11px] text-tx-secondary hover:bg-hover disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
              <span>{t("sessionImport.rescan")}</span>
            </button>
          </div>
        </div>

        {target === "current" && currentCwd ? (
          <div className="border-b border-bd-subtle bg-active/40 px-5 py-1.5 text-[11px] text-tx-muted">
            {t("sessionImport.currentHint", { cwd: currentCwd })}
          </div>
        ) : null}

        {report?.root ? (
          <div className="flex items-center gap-1.5 border-b border-bd-subtle px-5 py-1.5 text-[10.5px] text-tx-muted">
            <Database className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="truncate" title={report.root}>
              {t("sessionImport.root", { path: report.root })}
            </span>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2 border-b border-bd-subtle px-5 py-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-tx-muted" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("sessionImport.search")}
              aria-label={t("sessionImport.search")}
              className="h-8 w-full rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-composer pl-8 pr-3 text-[12px] text-tx-primary outline-none focus:border-accent"
            />
          </div>
          <button
            type="button"
            onClick={selectAll}
            disabled={selectable.length === 0 || atSelectionLimit}
            className="text-[11.5px] text-accent-ink hover:underline disabled:opacity-40 cursor-pointer"
          >
            {t("sessionImport.selectAll")}
          </button>
          <span className="text-tx-muted">·</span>
          <button
            type="button"
            onClick={() => setSelected(new Set())}
            disabled={selectedCount === 0}
            className="text-[11.5px] text-tx-muted hover:text-tx-primary disabled:opacity-40 cursor-pointer"
          >
            {t("sessionImport.clear")}
          </button>
          <span className="ml-auto text-[11px] text-tx-muted tabular-nums">
            {t("sessionImport.selected", { count: String(selectedCount) })}
          </span>
        </div>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
          {folderGroups.length > 0 ? (
            <nav
              aria-label={t("sessionImport.folders")}
              data-testid="session-import-folders"
              className="flex shrink-0 gap-1 overflow-x-auto border-b border-bd-subtle px-2 py-2 sm:w-56 sm:flex-col sm:overflow-x-hidden sm:overflow-y-auto sm:border-b-0 sm:border-r"
            >
              <div className="hidden px-2 pb-1 text-[10.5px] font-medium text-tx-muted sm:block">
                {t("sessionImport.folders")}
              </div>
              <button
                type="button"
                onClick={() => setFolder(ALL_FOLDERS)}
                aria-pressed={activeFolder === ALL_FOLDERS}
                data-testid="session-import-folder-all"
                className={`flex min-w-0 shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors sm:w-full ${
                  activeFolder === ALL_FOLDERS
                    ? "bg-accent-subtle/60 text-tx-primary"
                    : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                }`}
              >
                <Folder
                  className={`h-3.5 w-3.5 shrink-0 ${activeFolder === ALL_FOLDERS ? "text-accent" : "text-tx-tertiary"}`}
                  strokeWidth={1.7}
                />
                <span className="min-w-0 flex-1 truncate text-[12px] font-medium">
                  {t("sessionImport.allFolders")}
                </span>
                <span className="shrink-0 text-[10px] tabular-nums text-tx-muted">
                  {sessions.length}
                </span>
              </button>
              {folderGroups.map((group) => {
                const active = activeFolder === group.key;
                const label = group.label || t("sessionImport.unknownFolder");
                return (
                  <button
                    key={group.key}
                    type="button"
                    onClick={() => setFolder(group.key)}
                    aria-pressed={active}
                    data-testid="session-import-folder"
                    data-folder={group.key}
                    className={`flex min-w-0 shrink-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors sm:w-full sm:items-start sm:py-2 ${
                      active
                        ? "bg-accent-subtle/60 text-tx-primary"
                        : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                    }`}
                  >
                    <Folder
                      className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${active ? "text-accent" : "text-tx-tertiary"}`}
                      strokeWidth={1.7}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span className="truncate text-[12px] font-medium">{label}</span>
                        <span className="shrink-0 text-[10px] tabular-nums text-tx-muted">
                          {group.entries.length}
                        </span>
                      </span>
                      <span
                        className="mt-0.5 hidden truncate font-mono text-[10px] text-tx-muted sm:block"
                        title={group.key || undefined}
                      >
                        {group.key || t("sessionImport.unknownFolder")}
                      </span>
                    </span>
                  </button>
                );
              })}
            </nav>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {actionError ? (
              <div className="m-2 flex items-start gap-2 rounded-lg border border-danger/30 bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="min-w-0 break-words">{actionError}</span>
              </div>
            ) : null}

            {result ? (
              <div className="mx-2 mb-2 rounded-lg border border-bd-subtle bg-canvas px-3 py-2 text-[11.5px]">
                <div className="flex items-center gap-1.5 text-success">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>
                    {t("sessionImport.success", {
                      count: String(result.imported.length),
                    })}
                  </span>
                </div>
                {result.failed.length > 0 ? (
                  <div className="mt-1.5 space-y-1 text-danger">
                    {result.failed.map((failure) => (
                      <div key={failure.id} className="break-words">
                        {failure.title}: {failure.error}
                      </div>
                    ))}
                  </div>
                ) : null}
                {(result.warnings ?? []).length > 0 ? (
                  <div className="mt-1.5 space-y-1 text-warning">
                    {(result.warnings ?? []).map((warning) => (
                      <div key={warning} className="break-words">
                        {warning}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {activeFolder !== ALL_FOLDERS && activeFolder ? (
              <div className="mb-2 flex items-center gap-1.5 px-1 text-[10.5px] text-tx-muted">
                <Folder className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span className="truncate font-mono" title={activeFolder}>
                  {activeFolder}
                </span>
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <div
                data-testid="session-import-warnings"
                className="m-2 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning-bg px-3 py-2 text-[11.5px] text-warning"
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
                className={`m-2 flex items-start gap-2 rounded-lg border px-3 py-2 text-[11.5px] ${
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
              <div className="flex items-center justify-center gap-2 py-12 text-tx-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                <span>{t("sessionImport.scanning")}</span>
              </div>
            ) : report && !report.available ? (
              <div className="mx-2 rounded-lg border border-dashed border-bd-subtle px-4 py-8 text-center text-[11.5px] text-tx-muted">
                {t("sessionImport.unavailable", {
                  source: t(
                    source === "zcode"
                      ? "sessionImport.source.zcode"
                      : "sessionImport.source.dsh"
                  ),
                })}
              </div>
            ) : visibleSessions.length === 0 ? (
              <div className="mx-2 rounded-lg border border-dashed border-bd-subtle px-4 py-8 text-center text-[11.5px] text-tx-muted">
                {t("sessionImport.noSessions")}
              </div>
            ) : (
              <div className="space-y-1">
                {visibleSessions.map((session) => {
                  const checked = selected.has(session.id);
                  const disabled = session.alreadyImported || (!checked && atSelectionLimit);
                  return (
                    <label
                      key={session.id}
                      data-testid={`session-import-row-${session.id}`}
                      className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
                        disabled
                          ? "cursor-default border-transparent opacity-65"
                          : checked
                            ? "cursor-pointer border-accent/40 bg-accent-subtle/40"
                            : "cursor-pointer border-transparent hover:border-bd-subtle hover:bg-hover/60"
                      }`}
                    >
                      <span className="mt-0.5">
                        <Checkbox
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggle(session.id)}
                          ariaLabel={session.title}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate text-[12.5px] font-medium text-tx-primary">
                            {session.title}
                          </span>
                          {session.alreadyImported ? (
                            <span className="rounded bg-active px-1.5 py-0 text-[10px] text-tx-muted">
                              {t("sessionImport.importedBadge")}
                            </span>
                          ) : null}
                          {session.isChild ? (
                            <span className="rounded bg-warning-bg px-1.5 py-0 text-[10px] text-warning">
                              {t("sessionImport.childBadge")}
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-tx-muted">
                          {activeFolder === ALL_FOLDERS && session.cwd ? (
                            <>
                              <span className="truncate font-mono" title={session.cwd}>
                                {session.cwd}
                              </span>
                              <span>·</span>
                            </>
                          ) : null}
                          {session.messageCount > 0 ? (
                            <>
                              <span>
                                {t("sessionImport.messageCount", {
                                  count: String(session.messageCount),
                                })}
                              </span>
                              <span>·</span>
                            </>
                          ) : null}
                          <span>{formatUpdatedAt(session.updatedAt)}</span>
                        </span>
                        {session.preview ? (
                          <span className="mt-1 line-clamp-2 block text-[11px] leading-relaxed text-tx-secondary">
                            {session.preview}
                          </span>
                        ) : null}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 border-t-[0.5px] border-bd-divider px-5 py-3">
          <span className={`text-[11px] ${atSelectionLimit ? "font-medium text-warning" : "text-tx-muted"}`}>
            {t("sessionImport.limitHint")}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded-[var(--ui-radius-pill)] border border-bd-subtle px-3 py-1.5 text-[11.5px] text-tx-secondary hover:bg-hover cursor-pointer"
            >
              {t("sessionImport.close")}
            </button>
            <button
              type="button"
              data-testid="session-import-apply"
              onClick={() => void handleImport()}
              disabled={busy || selectedCount === 0}
              className="inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] bg-brand px-3.5 py-1.5 text-[11.5px] font-medium text-brand-fg hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ImportIcon className="h-3.5 w-3.5" />}
              <span>{busy ? t("sessionImport.importing") : t("sessionImport.import")}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
