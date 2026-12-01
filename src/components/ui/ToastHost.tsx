import React, { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useToastStore, type ToastItem } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";

const ToastCard: React.FC<{
  item: ToastItem;
  onDismiss: (id: number) => void;
}> = ({ item, onDismiss }) => {
  const { t } = useI18n();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || item.durationMs <= 0) return;
    const timer = window.setTimeout(() => {
      onDismiss(item.id);
    }, item.durationMs);
    return () => window.clearTimeout(timer);
  }, [item.durationMs, item.id, onDismiss, paused]);

  const Icon =
    item.tone === "success"
      ? CheckCircle2
      : item.tone === "error"
        ? AlertCircle
        : Info;
  const iconColor =
    item.tone === "success"
      ? "text-success"
      : item.tone === "error"
        ? "text-danger"
        : "text-accent";

  return (
    <div
      role={item.tone === "error" ? "alert" : "status"}
      data-toast-tone={item.tone}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className="pragent-animate-toast pointer-events-auto flex w-full items-start gap-2.5 rounded-xl border border-bd-strong bg-elevated/95 px-3 py-2.5 text-xs text-tx-primary dsw-shadow-popover backdrop-blur-sm"
    >
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${iconColor}`} strokeWidth={1.75} />
      <div className="min-w-0 flex-1">
        <div className="font-medium leading-4.5 break-words">{item.title}</div>
        {item.message && (
          <div className="mt-0.5 text-[11.5px] leading-4 text-tx-secondary break-words">
            {item.message}
          </div>
        )}
        {item.action && (
          <button
            type="button"
            onClick={() => {
              item.action?.onClick();
              onDismiss(item.id);
            }}
            className="mt-1.5 inline-flex items-center rounded-md bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent-ink hover:bg-accent/20 transition-colors cursor-pointer"
          >
            {item.action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label={t("chat.dismiss")}
        className="rounded-md p-0.5 text-tx-muted hover:bg-hover hover:text-tx-primary transition-colors cursor-pointer shrink-0"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
};

export const ToastHost: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);

  if (items.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 top-[calc(var(--ui-titlebar-h)+10px)] z-[120] flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2"
    >
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={dismiss} />
      ))}
    </div>
  );
};
