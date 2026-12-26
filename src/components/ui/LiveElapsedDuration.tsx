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
    let timer = 0;
    const scheduleNext = () => {
      const now = Date.now();
      setNowMs(now);
      if (document.hidden) return;
      const delay = Math.max(50, 1000 - ((now - startedAt) % 1000));
      timer = window.setTimeout(scheduleNext, delay);
    };
    const onVisibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) scheduleNext();
    };
    scheduleNext();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [active, startedAt]);

  if (startedAt === undefined) return null;
  const label = active
    ? formatElapsedDuration(Math.max(0, nowMs - startedAt), locale)
    : finishedAt !== undefined
      ? formatElapsedDuration(Math.max(0, finishedAt - startedAt), locale)
      : "";
  if (!label) return null;

  return (
    <span className={className ? `${className} tabular-nums` : "shrink-0 font-mono text-[11px] text-tx-muted tabular-nums"}>
      {label}
    </span>
  );
});
