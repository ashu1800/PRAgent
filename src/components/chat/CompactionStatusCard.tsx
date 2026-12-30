import React, { useEffect, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { LiveElapsedDuration } from "@/components/ui/LiveElapsedDuration";
import { formatContextTokens } from "@/lib/contextStats";
import { useI18n } from "@/lib/i18n";
import type { CompactionProgressInfo } from "@/types/ipc";

interface CompactionStatusCardProps {
  startedAt: number | null;
  progress: CompactionProgressInfo | null;
}

export const CompactionStatusCard: React.FC<CompactionStatusCardProps> = ({
  startedAt,
  progress,
}) => {
  const { t, locale } = useI18n();
  const [slowStage, setSlowStage] = useState<0 | 1 | 2>(() => {
    if (!startedAt) return 0;
    const sec = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
    return sec >= 25 ? 2 : sec >= 8 ? 1 : 0;
  });

  useEffect(() => {
    if (!startedAt) {
      setSlowStage(0);
      return;
    }
    // 仅在 8s 与 25s 两个文案阈值触发一次更新，避免与 LiveElapsedDuration 并行每秒重渲染整张卡片。
    const timers: number[] = [];
    const schedule = () => {
      timers.splice(0).forEach((id) => window.clearTimeout(id));
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      if (elapsedMs >= 25_000) {
        setSlowStage(2);
        return;
      }
      if (elapsedMs >= 8_000) {
        setSlowStage(1);
      } else {
        setSlowStage(0);
        if (!document.hidden) {
          timers.push(window.setTimeout(() => setSlowStage(1), 8_000 - elapsedMs));
        }
      }
      if (!document.hidden) {
        timers.push(window.setTimeout(() => setSlowStage(2), 25_000 - elapsedMs));
      }
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      document.removeEventListener("visibilitychange", schedule);
      timers.forEach((id) => window.clearTimeout(id));
    };
  }, [startedAt]);

  const phase = progress?.phase ?? "preparing";
  const reason = progress?.reason ?? "auto";
  const totalChunks = progress?.totalChunks ?? 0;
  const completedChunks = Math.min(progress?.completedChunks ?? 0, totalChunks || Infinity);
  const receivedChars = progress?.receivedChars ?? 0;
  const round = progress?.round ?? 1;
  const splitCount = progress?.splitCount ?? 0;

  const title = (() => {
    switch (phase) {
      case "preparing":
        return t("chat.compaction.title.preparing");
      case "splitting":
        return t("chat.compaction.title.splitting");
      case "merging":
        return t("chat.compaction.title.merging");
      case "committing":
        return t("chat.compaction.title.committing");
      case "summarizing":
      default:
        return totalChunks > 1
          ? t("chat.compaction.title.summarizingChunks")
          : t("chat.compaction.title.summarizing");
    }
  })();

  const description = (() => {
    if (phase === "preparing") return t("chat.compaction.desc.preparing");
    if (phase === "committing") return t("chat.compaction.desc.committing");
    if (phase === "splitting") {
      return t("chat.compaction.desc.splitting", { count: Math.max(1, splitCount) });
    }
    if (phase === "merging") return t("chat.compaction.desc.merging");
    if (totalChunks > 1 && completedChunks > 0 && completedChunks < totalChunks) {
      return t("chat.compaction.desc.chunksProgress", {
        done: completedChunks,
        total: totalChunks,
      });
    }
    if (slowStage >= 2) {
      return reason === "manual"
        ? t("chat.compaction.desc.waitingVerySlowManual")
        : t("chat.compaction.desc.waitingVerySlow");
    }
    if (receivedChars > 0) {
      return t("chat.compaction.desc.streaming", {
        chars: receivedChars.toLocaleString(locale),
      });
    }
    if (slowStage >= 1) return t("chat.compaction.desc.waitingSlow");
    return reason === "manual"
      ? t("chat.compaction.desc.waitingManual")
      : t("chat.compaction.desc.waitingAuto");
  })();

  const hasDeterminateProgress = phase === "committing" || totalChunks > 1;
  const progressPct =
    phase === "committing"
      ? 100
      : totalChunks > 1
        ? Math.max(4, Math.min(100, Math.round((completedChunks / totalChunks) * 100)))
        : 0;

  const metaItems: Array<{ key: string; text: string; mono?: boolean }> = [
    {
      key: "reason",
      text: reason === "manual"
        ? t("chat.compaction.reason.manual")
        : t("chat.compaction.reason.auto"),
    },
  ];
  if (progress?.tokensBefore && progress.tokensBefore > 0) {
    metaItems.push({
      key: "tokens",
      text: t("chat.compaction.meta.tokens", {
        tokens: formatContextTokens(progress.tokensBefore),
      }),
    });
  }
  if (progress?.model) {
    metaItems.push({ key: "model", text: progress.model, mono: true });
  }
  if (round > 1) {
    metaItems.push({
      key: "round",
      text: t("chat.compaction.meta.round", { round }),
    });
  }
  if (totalChunks > 1) {
    metaItems.push({
      key: "chunks",
      text: t("chat.compaction.meta.chunks", { done: completedChunks, total: totalChunks }),
    });
  }
  if (splitCount > 0) {
    metaItems.push({
      key: "splits",
      text: t("chat.compaction.meta.splits", { count: splitCount }),
    });
  }

  return (
    <div
      role="status"
      data-compaction-phase={phase}
      className="pragent-run-notice pragent-compaction-card my-3 w-full space-y-3 px-3.5 py-3 text-xs"
    >
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--notice-tone)_12%,transparent)] text-[color:var(--notice-tone)]">
            <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          </span>
          <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-tx-primary">{title}</span>
        </div>
        <LiveElapsedDuration
          startedAt={startedAt ?? undefined}
          active
          className="shrink-0 font-mono text-[11px] leading-4 text-tx-muted tabular-nums"
        />
      </div>

      <p className="pl-[30px] text-[11.5px] leading-[18px] text-tx-secondary">
        {description}
      </p>

      <div className="pl-[30px]">
        <div
          className="pragent-compaction-track relative"
          role="progressbar"
          aria-label={t("chat.compaction.progressLabel")}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={hasDeterminateProgress ? progressPct : undefined}
        >
          <div
            className={`pragent-compaction-indeterminate transition-opacity duration-[var(--ui-dur-base)] ease-[var(--ui-ease-out)] ${
              hasDeterminateProgress ? "opacity-0" : "opacity-100"
            }`}
          />
          <div
            className={`pragent-compaction-fill absolute inset-0 w-full origin-left transition-[transform,opacity] duration-[var(--ui-dur-layout)] ease-[var(--ui-ease-out)] ${
              hasDeterminateProgress ? "opacity-100" : "opacity-0"
            }`}
            style={{ transform: `scaleX(${hasDeterminateProgress ? progressPct / 100 : 0})` }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 pl-[30px] text-[10.5px] leading-4 text-tx-muted tabular-nums">
        {metaItems.map((item, idx) => (
          <React.Fragment key={item.key}>
            {idx > 0 && <span aria-hidden="true">·</span>}
            <span className={item.mono ? "font-mono text-[11px]" : undefined}>{item.text}</span>
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};
