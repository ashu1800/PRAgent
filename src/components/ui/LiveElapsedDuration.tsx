import React, { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import { formatElapsedDuration } from "@/lib/agentHelpers";

export const LiveElapsedDuration: React.FC<{
  startedAt?: number;
  finishedAt?: number;
  active: boolean;
  className?: string;
}> = React.memo(({ startedAt, finishedAt, active, className }) => {
  const { locale } = useI18n();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!active || startedAt === undefined) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);

  if (startedAt === undefined) return null;
  const label = active
    ? formatElapsedDuration(Math.max(0, nowMs - startedAt), locale)
    : finishedAt !== undefined
      ? formatElapsedDuration(Math.max(0, finishedAt - startedAt), locale)
      : "";
  if (!label) return null;

  return (
    <span className={className ?? "shrink-0 font-mono text-[10px] text-tx-muted tabular-nums"}>
      {label}
    </span>
  );
});
