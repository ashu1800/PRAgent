import React, { useCallback, useEffect, useRef, useState } from "react";
import { Activity, ChevronRight, RefreshCw, RotateCw } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { pluginApi, type PluginInfo, type PluginRuntimeStatus } from "@/lib/plugins";
import { appConfirm } from "@/components/ui/AppDialog";

type Action = "refresh" | "poll" | "restart";
const actionClass = "inline-flex items-center gap-1 rounded-lg bg-hover px-2 py-1 text-[12px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer";

export function PluginRuntimeDiagnostics({ plugin, name }: { plugin: PluginInfo; name: string }) {
  const { locale, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<PluginRuntimeStatus | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [loadError, setLoadError] = useState("");
  const [restartError, setRestartError] = useState("");
  const [restarted, setRestarted] = useState(false);
  const pending = useRef(false);

  // 轮询与手动操作互斥，防止旧查询覆盖刚重启后的状态。
  const run = useCallback(async (action: Action) => {
    if (pending.current) return;
    pending.current = true;
    try {
      if (action === "restart") {
        const confirmed = await appConfirm({
          title: t("plugins.runtime.restartConfirmTitle", { name }),
          message: t("plugins.runtime.restartConfirmMessage"),
          confirmLabel: t("plugins.runtime.restartConfirm"),
          cancelLabel: t("plugins.cancel"),
          destructive: true,
        });
        if (!confirmed) return;
      }
      if (action !== "poll") {
        setRestartError("");
        setRestarted(false);
      }
      setBusy(action);
      if (action === "restart") {
        setStatus(await pluginApi.restartService(plugin.id));
        setRestarted(true);
      } else {
        setStatus(await pluginApi.runtimeStatus(plugin.id));
      }
      setLoadError("");
    } catch (error) {
      if (action === "restart") setRestartError(t("plugins.runtime.restartFailed", { error: String(error) }));
      else setLoadError(t("plugins.runtime.loadFailed", { error: String(error) }));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }, [name, plugin.id, t]);

  useEffect(() => {
    if (!expanded) return;
    void run("refresh");
    const timer = window.setInterval(() => {
      if (!document.hidden) void run("poll");
    }, 2000);
    return () => window.clearInterval(timer);
  }, [expanded, run]);

  const isService = plugin.runtime === "service";
  const error = restartError || loadError;
  const none = t("plugins.runtime.none");
  const stateDot = status?.state === "running" ? "bg-success" : status?.state === "backoff" ? "bg-warning" : "bg-tx-muted/60";
  const metric = (label: string, value: React.ReactNode) => (
    <div className="min-w-0">
      <dt>{label}</dt>
      <dd className="break-words text-tx-primary tabular-nums">{value}</dd>
    </div>
  );

  return (
    <details className="relative z-10 mt-2" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-[12px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className={`h-3.5 w-3.5 transition-transform ${expanded ? "rotate-90" : ""}`} />
        <Activity aria-hidden="true" className="h-3.5 w-3.5" />
        <span>{t("plugins.runtime.title")}</span>
      </summary>
      {expanded && (
        <div role="region" aria-label={t("plugins.runtime.title")} className="mt-1.5 space-y-2 rounded-lg border border-bd-subtle bg-surface px-2.5 py-2 text-[12px] leading-relaxed text-tx-secondary">
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={() => void run("refresh")} disabled={!!busy} className={actionClass}>
              <RefreshCw aria-hidden="true" className={`h-3.5 w-3.5 ${busy === "refresh" ? "animate-spin" : ""}`} />
              {t("plugins.runtime.refresh")}
            </button>
            {isService && (
              <button type="button" onClick={() => void run("restart")} disabled={!!busy} className={actionClass}>
                <RotateCw aria-hidden="true" className={`h-3.5 w-3.5 ${busy === "restart" ? "animate-spin" : ""}`} />
                {t(busy === "restart" ? "plugins.runtime.restarting" : "plugins.runtime.restart")}
              </button>
            )}
          </div>
          {error && <p role="alert" className="break-words text-danger">{error}</p>}
          {restarted && !error && <p role="status" className="break-words text-success">{t("plugins.runtime.restarted", { name })}</p>}
          {!status && busy && <p role="status">{t("plugins.runtime.loading")}</p>}
          {status && (
            <dl className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-x-4 gap-y-2">
              {metric(t("plugins.runtime.state"), (
                <span className="inline-flex items-center gap-1.5">
                  <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${stateDot}`} />
                  {t(`plugins.runtime.state.${status.state}`)}
                </span>
              ))}
              {metric(t("plugins.runtime.inFlight"), status.inFlight)}
              {metric(t("plugins.runtime.lastDuration"), status.lastDurationMs === null ? none : t("plugins.runtime.lastDurationMs", { ms: status.lastDurationMs }))}
              {metric(t("plugins.runtime.lastError"), status.lastError ? t(`plugins.runtime.error.${status.lastError}`) : none)}
              {isService && (
                <>
                  {metric(t("plugins.runtime.restartCount"), status.restartCount)}
                  {metric(t("plugins.runtime.lastRestartAt"), status.lastRestartAt === null ? none : new Date(status.lastRestartAt).toLocaleString(locale))}
                  {status.state === "backoff" && metric(t("plugins.runtime.retryAfter"), t("plugins.runtime.retryAfterMs", { ms: status.retryAfterMs }))}
                </>
              )}
            </dl>
          )}
        </div>
      )}
    </details>
  );
}
