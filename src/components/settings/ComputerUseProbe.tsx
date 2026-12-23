import { useEffect, useRef, useState } from "react";
import { appConfirm } from "@/components/ui/AppDialog";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import { useSessionStore } from "@/stores/useSessionStore";
import type { ComputerUseProbeResult } from "@/types/ipc";

export function ComputerUseProbe({ disabled }: { disabled: boolean }) {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const active = useRef<string | null>(null);
  const [stage, setStage] = useState<"idle" | "preview" | "testing">("idle");
  const busy = stage !== "idle";
  useEffect(() => () => {
    if (active.current) void api.configCancelComputerUseProbe(active.current);
    active.current = null;
  }, [sessionId]);
  const [result, setResult] = useState<ComputerUseProbeResult | "config">();
  const tested = result && result !== "config" && result.kind === "tested" ? result.outcome : undefined;

  const check = async () => {
    const requestId = crypto.randomUUID();
    active.current = requestId;
    setStage("preview");
    try {
      // 第一次只解析本地配置；用户确认后由 Rust 重新解析并核对接收方。
      const preview = await api.configProbeComputerUse(requestId, sessionId);
      if (active.current !== requestId) return;
      if (preview.kind !== "candidate") {
        setResult(preview);
        return;
      }
      const { provider, modelId, baseUrl } = preview.route;
      if (!await appConfirm({
        title: t("settings.computerProbe"),
        message: t("settings.computerProbeConfirm", { provider, model: modelId, endpoint: baseUrl }),
        confirmLabel: t("settings.computerProbeStart"),
      })) return;
      if (active.current !== requestId) return;
      setStage("testing");
      const next = await api.configProbeComputerUse(requestId, sessionId, preview.route, Boolean(tested));
      if (active.current === requestId) setResult(next);
    } catch {
      if (active.current === requestId) setResult("config");
    } finally {
      active.current = null;
      setStage("idle");
    }
  };

  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
      <button
        type="button"
        disabled={disabled || busy}
        onClick={check}
        className="min-h-6 cursor-pointer rounded-sm font-medium text-accent-ink hover:underline focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-default disabled:opacity-60"
      >
        {t(busy ? "settings.computerProbeBusy" : tested ? "settings.computerProbeAgain" : "settings.computerProbe")}
      </button>
      {stage === "testing" && (
        <button
          type="button"
          className="min-h-6 cursor-pointer text-tx-primary hover:underline"
          onClick={() => active.current && void api.configCancelComputerUseProbe(active.current)}
        >
          {t("common.cancel")}
        </button>
      )}
      <span role="status">
        {!busy && (result === "config" ? t("settings.computerProbe.config")
          : result?.kind === "standard" ? t(`settings.computerProbe.${result.reason}`)
          : tested && <>
            {t(`settings.computerProbe.${tested.status}`)}{" "}
            {tested.cached ? t("settings.computerProbe.cached") : t("settings.computerProbe.requests", { count: tested.requests })}
            {tested.usage.totalTokens > 0 && ` ${t("settings.computerProbe.usage", { count: tested.usage.totalTokens })}`}
          </>)}
      </span>
    </div>
  );
}
