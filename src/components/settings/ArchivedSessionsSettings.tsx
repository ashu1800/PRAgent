import React, { useEffect, useMemo, useRef, useState } from "react";
import { Archive, ArchiveRestore, Folder, GitBranch, LoaderCircle, Search, SearchX, Trash2, X } from "lucide-react";
import { appConfirm } from "@/components/ui/AppDialog";
import { Tooltip } from "@/components/ui/Tooltip";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { appToast } from "@/lib/toast";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import type { SessionSummary } from "@/types/ipc";
import { SettingsPageHeader } from "./SettingsPageHeader";

export const ArchivedSessionsSettings: React.FC = () => {
  const { t, locale } = useI18n();
  const deleting = useSessionStore((s) => s.deletingArchived);
  const deleteArchivedSessions = useSessionStore((s) => s.deleteArchivedSessions);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const unarchiveSession = useAppStore((s) => s.unarchiveSession);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  // 只在进入归档页时读取完整归档，撤销或删除后按剩余 ID 就地更新。
  const loadArchive = async () => {
    const ids = useAppStore.getState().archivedSessionIds;
    setLoading(true);
    setError(null);
    try {
      setSessions(ids.length ? await api.sessionList(undefined, ids.length, ids) : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadArchive(); }, []);

  const archived = useMemo(() => {
    const ids = new Set(archivedSessionIds);
    const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" });
    const time = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    return sessions.filter((session) => ids.has(session.sessionId)).map((session) => {
      const title = session.name?.trim() || session.previewText.trim() || t("header.untitledSession");
      const updated = Date.parse(session.updatedAt);
      return {
        session,
        title,
        day: Number.isNaN(updated) ? "" : date.format(updated),
        clock: Number.isNaN(updated) ? "" : time.format(updated),
      };
    });
  }, [sessions, archivedSessionIds, locale, t]);

  const keyword = query.trim().toLowerCase().replaceAll("\\", "/");
  const visible = keyword ? archived.filter(({ session, title }) =>
    `${title}\n${session.cwd}\n${session.projectCwd ?? ""}`.toLowerCase().replaceAll("\\", "/").includes(keyword)
  ) : archived;

  const busy = deleting.length > 0;
  const handleDelete = async (row?: (typeof archived)[number]) => {
    const targets = row ? [row.session] : archived.map(({ session }) => session);
    const message = row
      ? row.session.projectCwd
        ? `${row.title}\n${t("worktree.deleteSessionConfirm")}`
        : t("settings.archived.deleteConfirm", { name: row.title })
      : t("settings.archived.deleteAllConfirm", { count: targets.length }) +
        (targets.some((s) => s.projectCwd) ? `\n${t("settings.archived.keepWorktrees")}` : "");
    const ok = await appConfirm({
      title: t(row ? "sidebar.deleteSession" : "settings.archived.deleteAllTitle"),
      message,
      confirmLabel: t("settings.archived.delete"),
      destructive: true,
    });
    if (!ok) return;
    const { deleted, failures } = await deleteArchivedSessions(targets);
    if (failures.length) {
      appToast.error(t("settings.archived.failed", { count: failures.length }), { message: failures[0] });
    } else if (deleted) {
      appToast.success(t("settings.archived.deleted", { count: deleted }));
    }
  };

  return (
    <div className="pragent-archive-page @container">
      <SettingsPageHeader
        title={t("settings.archived.title")}
        badge={archived.length > 0 && (
          <span role="status" className="text-[13px] tabular-nums text-tx-secondary">
            {keyword ? `${visible.length} / ${archived.length}` : archived.length}
          </span>
        )}
        actions={archived.length > 0 && (
          <div className="pragent-archive-tools">
            <div className="pragent-search-field flex-1">
              <Search aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                className="[&::-webkit-search-cancel-button]:hidden"
                aria-label={t("settings.archived.search")}
                placeholder={t("settings.archived.searchHint")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && query && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.stopPropagation();
                    setQuery("");
                  }
                }}
              />
              {query && (
                <button
                  type="button"
                  className="pragent-dismiss"
                  aria-label={t("settings.clearSearch")}
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <Tooltip content={t("settings.archived.clearFirst")} disabled={!keyword} wrapperClassName="shrink-0">
              <button
                type="button"
                className="pragent-archive-delete-all"
                disabled={busy || Boolean(keyword)}
                onClick={() => void handleDelete()}
              >
                {busy ? <LoaderCircle size={15} aria-hidden="true" className="motion-safe:animate-spin" />
                  : <Trash2 size={15} aria-hidden="true" />}
                {t(busy ? "settings.archived.deleting" : "settings.archived.deleteAll")}
              </button>
            </Tooltip>
          </div>
        )}
      />

      {error ? (
        <div role="alert" className="flex items-center gap-3 rounded-xl bg-danger-bg px-3 py-2 text-[12px] text-danger">
          <span className="flex-1 wrap-anywhere">{error}</span>
          <button type="button" className="cursor-pointer underline" onClick={() => void loadArchive()}>{t("app.retry")}</button>
        </div>
      ) : loading ? (
        <div role="status" className="pragent-settings-panel flex items-center justify-center gap-2 py-10 text-tx-secondary">
          <LoaderCircle size={16} aria-hidden="true" className="motion-safe:animate-spin" />
          {t("files.loading")}
        </div>
      ) : visible.length === 0 ? (
        <div className="pragent-settings-panel flex flex-col items-center py-[48px] text-center">
          {archived.length ? <SearchX size={24} aria-hidden="true" className="text-tx-secondary" />
            : <Archive size={24} aria-hidden="true" className="text-tx-secondary" />}
          <p className="mt-3 text-[14px] font-medium text-tx-primary">
            {t(archived.length ? "settings.archived.noMatch" : "settings.archived.empty")}
          </p>
          <p className="mt-1 max-w-[360px] text-[12px] leading-5 text-tx-secondary">
            {t(archived.length ? "palette.emptyHint" : "settings.archived.emptyHint")}
          </p>
        </div>
      ) : (
        <ul aria-label={t("settings.archived.title")} className="pragent-settings-panel pragent-archive-list divide-y divide-bd-divider">
          {visible.map((row) => {
            const { session, title, day, clock } = row;
            const titleId = `archived-${session.sessionId}`;
            const updated = t("settings.archived.updated", { time: `${day} ${clock}` });
            return (
              <li key={session.sessionId} aria-labelledby={titleId} className="pragent-archive-row">
                <Tooltip content={title} delayMs={500}>
                  <div id={titleId} className="line-clamp-2 w-fit max-w-full text-[13px] font-medium leading-[20px] text-tx-primary wrap-anywhere @max-[460px]:col-span-full">
                    <UserFileReferenceText text={title} showPathTooltip={false} />
                  </div>
                </Tooltip>
                <div className="col-start-1 flex min-w-0 items-center gap-[6px] text-[12px] leading-[18px] text-tx-secondary">
                  {session.projectCwd
                    ? <GitBranch size={13} className="shrink-0" role="img" aria-label={t("worktree.label")} />
                    : <Folder size={13} className="shrink-0" aria-hidden="true" />}
                  <Tooltip content={session.cwd}>
                    <span className="truncate">{session.cwd}</span>
                  </Tooltip>
                  {day && (
                    <>
                      <span aria-hidden="true">·</span>
                      <Tooltip content={updated}>
                        <time className="shrink-0 tabular-nums" dateTime={session.updatedAt} aria-label={updated}>
                          {day}<span className="@max-[460px]:hidden"> {clock}</span>
                        </time>
                      </Tooltip>
                    </>
                  )}
                </div>
                <div className="col-start-2 row-span-2 row-start-1 flex items-center gap-[6px] @max-[460px]:row-span-1 @max-[460px]:row-start-2">
                  <Tooltip content={t("settings.archived.unarchive")} disabled={busy}>
                    <button
                      type="button"
                      disabled={busy}
                      aria-describedby={titleId}
                      onClick={() => {
                        unarchiveSession(session.sessionId, session.projectCwd ?? session.cwd);
                        appToast.success(t("settings.archived.restored"));
                      }}
                      className="pragent-archive-restore"
                    >
                      <ArchiveRestore size={15} aria-hidden="true" />
                      <span className="@max-[460px]:sr-only">{t("settings.archived.unarchive")}</span>
                    </button>
                  </Tooltip>
                  <Tooltip content={t("settings.archived.delete")} disabled={busy}>
                    <button
                      type="button"
                      aria-label={t("settings.archived.delete")}
                      aria-describedby={titleId}
                      disabled={busy}
                      onClick={() => void handleDelete(row)}
                      className="pragent-archive-delete"
                    >
                      {deleting.length === 1 && deleting[0].sessionId === session.sessionId
                        ? <LoaderCircle size={15} aria-hidden="true" className="motion-safe:animate-spin" />
                        : <Trash2 size={15} aria-hidden="true" />}
                    </button>
                  </Tooltip>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
