import React, { useEffect, useRef, useState } from "react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useToastStore, type ToastItem } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";

const icons = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: AlertCircle };

const ToastCard: React.FC<{
  item: ToastItem;
  visible: boolean;
  onDismiss: (id: number) => void;
}> = ({ item, visible, onDismiss }) => {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = visible && (hovered || focused);
  const remaining = useRef(item.durationMs);
  const Icon = icons[item.tone];

  // 通知按 id 挂载。暂停时只扣除实际显示的时间，与进度条从同一处恢复。
  useEffect(() => {
    if (paused || item.durationMs <= 0) return;
    const start = performance.now();
    const timer = window.setTimeout(() => onDismiss(item.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= performance.now() - start;
    };
  }, [item.durationMs, item.id, onDismiss, paused]);

  // 被后续通知挤出时保持挂载，计时和进度条都继续，避免再次出现时从头倒计时。
  useEffect(() => {
    if (!visible) {
      setHovered(false);
      setFocused(false);
    }
  }, [visible]);

  return (
    <div
      inert={!visible}
      role={item.tone === "error" ? "alert" : "status"}
      data-toast-tone={item.tone}
      data-placement={item.placement}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      className="pragent-toast-card pragent-animate-toast dsw-shadow-popover"
    >
      <Icon size={17} className="pragent-toast-icon" aria-hidden="true" />
      <div className="pragent-toast-content">
        <div className="font-medium text-tx-primary">{item.title}</div>
        {item.message && <div className="mt-0.5 whitespace-pre-wrap text-[12.5px] text-tx-secondary">{item.message}</div>}
      </div>
      {item.action && (
        <button
          type="button"
          onClick={() => {
            item.action?.onClick();
            onDismiss(item.id);
          }}
          className="pragent-toast-action"
        >
          {item.action.label}
        </button>
      )}
      <button
        type="button"
        onClick={() => onDismiss(item.id)}
        aria-label={t("chat.dismiss")}
        className="pragent-dismiss"
      >
        <X size={15} aria-hidden="true" />
      </button>
      {item.durationMs > 0 && (
        <span
          aria-hidden="true"
          style={{
            animationDuration: `${item.durationMs}ms`,
            animationPlayState: paused ? "paused" : "running",
          }}
          className="pragent-toast-bar pragent-toast-progress"
        />
      )}
    </div>
  );
};

export const ToastHost: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);
  return (
    <div aria-live="polite" className="pragent-toast-stack">
      {items.map((item, index) => (
        <ToastCard key={item.id} item={item} visible={index >= items.length - 3} onDismiss={dismiss} />
      ))}
    </div>
  );
};
