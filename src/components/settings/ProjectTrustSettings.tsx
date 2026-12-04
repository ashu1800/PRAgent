import { useEffect, useState } from "react";
import { Shield, ShieldCheck } from "lucide-react";
import { appConfirm } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { useConfigStore } from "@/stores/useConfigStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import type { ProjectTrustStatus } from "@/types/ipc";

export function ProjectTrustSettings({ cwd }: { cwd: string }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<ProjectTrustStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    setError(null);
    if (!cwd) {
      setStatus(null);
      return;
    }
    setStatus(null);
    let cancelled = false;
    api.configGetProjectTrust(cwd).then(
      (next) => { if (!cancelled) { setStatus(next); setError(null); } },
      (failure) => { if (!cancelled) setError(String(failure)); },
    );
    return () => { cancelled = true; };
  }, [cwd, refresh]);

  async function changeTrust() {
    if (!status || busy) return;
    setBusy(true);
    setError(null);
    const trusted = !status.trusted;
    try {
      if (trusted && !await appConfirm({
        title: t("projectTrust.confirmTitle"),
        message: t("projectTrust.confirmMessage", { root: status.root }),
        confirmLabel: t("projectTrust.allow"),
        cancelLabel: t("common.cancel"),
      })) return;
      if (useWorkspaceStore.getState().cwd !== cwd) return;
      const next = await api.configSetProjectTrust(cwd, status.revision, trusted);
      if (useWorkspaceStore.getState().cwd !== cwd) return;
      setStatus(next);
      const config = useConfigStore.getState();
      await Promise.all([config.refreshConfig(cwd), config.refreshResources(cwd)]);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }

  const Icon = status?.trusted ? ShieldCheck : Shield;
  return (
    <section aria-labelledby="project-trust-heading" className="space-y-3 rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)] p-4">
      <div className="flex items-center gap-2">
        <Icon aria-hidden="true" className="size-4 shrink-0 text-tx-secondary" />
        <h3 id="project-trust-heading" className="font-medium text-tx-primary">{t("projectTrust.title")}</h3>
      </div>
      <p className="text-xs leading-relaxed text-tx-secondary">{t("projectTrust.description")}</p>
      {!cwd && <p className="text-xs text-tx-secondary">{t("projectTrust.noWorkspace")}</p>}
      {cwd && !status && !error && <p role="status" className="text-xs text-tx-secondary">{t("projectTrust.loading")}</p>}
      {status && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-bd-subtle bg-canvas p-3">
          <div className="min-w-0 flex-1">
            <p role="status" className="text-xs font-medium text-tx-primary">{t(status.trusted ? "projectTrust.trusted" : "projectTrust.untrusted")}</p>
            <p className="break-all font-mono text-[11px] text-tx-secondary" title={status.root}>{status.root}</p>
          </div>
          <button type="button" disabled={busy} onClick={() => void changeTrust()}
            className="min-h-8 rounded-lg border border-bd-subtle px-3 py-1.5 text-xs font-medium text-tx-primary hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50">
            {t(status.trusted ? "projectTrust.revoke" : "projectTrust.allow")}
          </button>
        </div>
      )}
      {error && (
        <div className="flex items-start gap-2 text-xs">
          <p role="alert" className="min-w-0 flex-1 break-words text-danger">{error}</p>
          <button type="button" className="shrink-0 underline" onClick={() => { setError(null); setRefresh((value) => value + 1); }}>
            {t("projectTrust.refresh")}
          </button>
        </div>
      )}
      <p className="text-xs leading-relaxed text-tx-secondary">{t("projectTrust.boundary")}</p>
    </section>
  );
}
