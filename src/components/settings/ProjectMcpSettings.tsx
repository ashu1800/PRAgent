import { useEffect, useState } from "react";
import { appConfirm } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type { ProjectMcpStatus } from "@/types/ipc";

const buttonClass = "min-h-8 rounded-lg border border-bd-subtle px-3 py-1.5 text-xs font-medium text-tx-primary hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function ProjectMcpSettings({ cwd }: { cwd: string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<ProjectMcpStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.mcpProjectStatus(cwd).then(
      (next) => { if (!cancelled) setStatus(next); },
      (failure) => { if (!cancelled) setError(String(failure)); },
    );
    return () => { cancelled = true; };
  }, [cwd, refresh]);

  function reload() {
    setStatus(null);
    setError(null);
    setRefresh((value) => value + 1);
  }

  async function changeApproval(approved: boolean) {
    if (!status || busy || (approved && !status.revision)) return;
    setBusy(true);
    setError(null);
    try {
      if (approved && !await appConfirm({
        title: t("mcp.project.confirmTitle"),
        message: t("mcp.project.confirmMessage", { path: status.path }),
        confirmLabel: t("mcp.project.approve"),
        cancelLabel: t("common.cancel"),
      })) return;
      if (useWorkspaceStore.getState().cwd !== cwd) return;
      setStatus(await api.mcpSetProjectApproval(cwd, status.revision, approved));
    } catch (failure) {
      setStatus(null);
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  const stateLabel = status?.status === "review"
    ? status.approved ? "approved" : status.hasApproval ? "changed" : "pending"
    : status?.status;
  return (
    <section aria-labelledby="project-mcp-heading" className="space-y-3 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="project-mcp-heading" className="font-medium text-tx-primary">{t("mcp.project.title")}</h3>
        <button type="button" className={buttonClass} disabled={busy || (!status && !error)} onClick={reload}>{t("mcp.project.refresh")}</button>
      </div>
      <p className="text-xs leading-relaxed text-tx-secondary">{t("mcp.project.description")}</p>
      {!status && !error && <p role="status" className="text-xs text-tx-secondary">{t("mcp.project.loading")}</p>}
      {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
      {status && stateLabel && (
        <>
          <div className="space-y-1 text-xs">
            <p role="status" className="font-medium text-tx-primary">{t(`mcp.project.${stateLabel}`)}</p>
            <p className="break-all font-mono text-tx-secondary" title={status.path}>{status.path}</p>
          </div>
          {status.servers.length > 0 && (
            <ul className="divide-y divide-bd-subtle rounded-lg border border-bd-subtle bg-canvas px-3">
              {status.servers.map((server) => (
                <li key={server.id} className="space-y-1 py-2 text-xs">
                  <div className="flex flex-wrap gap-x-2 gap-y-1">
                    <span className="break-all font-medium text-tx-primary">{server.id}</span>
                    <span className={server.conflicts ? "text-warning" : "text-tx-secondary"}>{t(server.conflicts ? "mcp.project.conflict" : server.allowResources ? "mcp.project.toolsAndResources" : "mcp.project.toolsOnly")}</span>
                  </div>
                  <p className="break-all font-mono text-tx-secondary">{server.url}</p>
                </li>
              ))}
            </ul>
          )}
          {(status.hasApproval || status.servers.length > 0) && (
            <div className="flex flex-wrap gap-2">
              {!status.approved && status.servers.length > 0 && <button type="button" className={buttonClass} disabled={busy} onClick={() => void changeApproval(true)}>{t("mcp.project.approve")}</button>}
              {status.hasApproval && <button type="button" className={buttonClass} disabled={busy} onClick={() => void changeApproval(false)}>{t("mcp.project.revoke")}</button>}
            </div>
          )}
        </>
      )}
    </section>
  );
}
