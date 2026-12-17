import { SettingsPageHeader } from "./SettingsPageHeader";
import React, { useEffect, useState } from "react";
import { Archive, ArchiveRestore, Trash2 } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { appConfirm } from "@/components/ui/AppDialog";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";

export const ArchivedSessionsSettings: React.FC = () => {
  const { t } = useI18n();
  const sessions = useSessionStore((s) => s.sessions);
  const loadSessionList = useSessionStore((s) => s.loadSessionList);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const unarchiveSession = useAppStore((s) => s.unarchiveSession);
  const removeArchivedSession = useAppStore((s) => s.removeArchivedSession);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    loadSessionList()
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [loadSessionList]);

  const archived = sessions.filter((session) => archivedSessionIds.includes(session.sessionId));

  const handleDelete = async (sessionPath: string, sessionId: string, name: string, isolated: boolean) => {
    const ok = await appConfirm({
      title: t("sidebar.deleteSession"),
      message: isolated ? t("worktree.deleteSessionConfirm") : t("settings.archived.deleteConfirm", { name }),
      destructive: true,
    });
    if (!ok) return;
    setBusyId(sessionId);
    setError(null);
    try {
      await deleteSession(sessionPath);
      removeArchivedSession(sessionId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <SettingsPageHeader
        title={t("settings.archived.title")}
      />

      {error && (
        <div role="alert" className="rounded-xl bg-danger-bg px-3 py-2 text-[11.5px] text-danger">
          {error}
        </div>
      )}

      {loading && archived.length === 0 ? (
        <div className="rounded-xl border border-bd-subtle px-4 py-8 text-center text-tx-muted">
          {t("files.loading")}
        </div>
      ) : archived.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border-[0.5px] border-dashed border-bd-strong bg-surface/35 px-6 py-12 text-center">
          <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-xl border-[0.5px] border-bd-subtle bg-surface text-tx-muted">
            <Archive className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
          </div>
          <div className="text-[13px] font-medium text-tx-primary">{t("settings.archived.empty")}</div>
          <p className="mt-1 max-w-[340px] text-[11.5px] leading-relaxed text-tx-muted">
            {t("settings.archived.emptyHint")}
          </p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl border-[0.5px] border-bd-subtle">
          {archived.map((session) => (
            <div
              key={session.sessionId}
              className="flex items-center gap-3 border-b-[0.5px] border-bd-subtle px-3 py-2.5 last:border-b-0"
            >
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-medium text-tx-primary">
                  <UserFileReferenceText text={session.name || session.previewText} />
                </div>
                <div className="mt-0.5 truncate text-[10px] text-tx-muted" title={session.cwd}>
                  {session.cwd}
                </div>
              </div>
              <button
                type="button"
                disabled={busyId === session.sessionId}
                onClick={() => unarchiveSession(session.sessionId)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-accent hover:bg-accent-subtle disabled:opacity-40"
              >
                <ArchiveRestore className="w-3.5 h-3.5" />
                {t("settings.archived.unarchive")}
              </button>
              <button
                type="button"
                disabled={busyId === session.sessionId}
                onClick={() =>
                  handleDelete(
                    session.sessionPath,
                    session.sessionId,
                    session.name || session.previewText,
                    Boolean(session.projectCwd)
                  )
                }
                className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-danger hover:bg-danger-bg disabled:opacity-40"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {t("settings.archived.delete")}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
