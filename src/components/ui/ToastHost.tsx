import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, useIsPresent } from "motion/react";
import * as m from "motion/react-m";
import { durations, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { useToastStore, type ToastItem } from "@/lib/toast";
import { useI18n } from "@/lib/i18n";

const icons = { info: Info, success: CheckCircle2, warning: AlertTriangle, error: AlertCircle };

const ToastCard: React.FC<{
  ref?: React.Ref<HTMLDivElement>;
  item: ToastItem;
  visible: boolean;
  onDismiss: (id: number) => void;
}> = ({ ref, item, visible, onDismiss }) => {
  const enabled = useMotionEnabled();
  const present = useIsPresent();
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = item.pauseOnInteraction !== false && visible && (hovered || focused);
  const remaining = useRef(item.durationMs);
  const Icon = icons[item.tone];

  // 通知按 id 挂载。暂停时只扣除实际显示的时间，与进度条从同一处恢复。
  useEffect(() => {
    if (!present || paused || item.durationMs <= 0) return;
    const start = performance.now();
    const timer = window.setTimeout(() => onDismiss(item.id), remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current -= performance.now() - start;
    };
  }, [item.durationMs, item.id, onDismiss, paused, present]);

  // 仅在焦点随卡片一起失效时转移，避免抢占用户刚选中的输入框或对话框。
  useLayoutEffect(() => {
    if (!focused || (present && visible)) return;
    if (document.activeElement !== document.body && !document.activeElement?.closest("[inert]")) return;
    const buttons = document.querySelectorAll<HTMLButtonElement>(".pragent-toast-card:not([inert]) .pragent-dismiss");
    buttons[buttons.length - 1]?.focus({ preventScroll: true });
  }, [focused, present, visible]);

  // 被后续通知挤出时保持挂载，计时和进度条都继续，避免再次出现时从头倒计时。
  useEffect(() => {
    if (!visible) {
      setHovered(false);
      setFocused(false);
    }
  }, [visible]);

  return (
    <m.div
      ref={ref}
      layout={enabled && visible ? "position" : false}
      initial={enabled ? { opacity: 0, y: -6 } : false}
      animate={{ opacity: 1, y: 0 }}
      exit={enabled && visible && item.pauseOnInteraction !== false ? { opacity: 0, y: -4, transition: { duration: durations.fast / 1000 } } : undefined}
      transition={enabled ? { layout: springs.natural, y: springs.snappy, opacity: { duration: durations.fast / 1000 } } : { duration: 0 }}
      inert={!visible || !present}
      data-exiting={(!present && visible) || undefined}
      aria-hidden={!present || undefined}
      role={item.tone === "error" ? "alert" : "status"}
      data-toast-tone={item.tone}
      data-placement={item.placement}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
      className="pragent-toast-card dsw-shadow-popover"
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
    </m.div>
  );
};

export const ToastHost: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);
  return (
    <>
      <div aria-live="polite" className="pragent-toast-stack">
        <AnimatePresence initial={false} mode="popLayout">
          {items.filter((item) => item.placement !== "bottom-center").map((item, index, visibleItems) => (
            <ToastCard key={item.id} item={item} visible={index >= visibleItems.length - 3} onDismiss={dismiss} />
          ))}
        </AnimatePresence>
      </div>
      <div aria-live="polite" className="pragent-toast-bottom-center">
        <AnimatePresence initial={false} mode="popLayout">
          {items.filter((item) => item.placement === "bottom-center").map((item) => (
            <ToastCard key={item.id} item={item} visible onDismiss={dismiss} />
          ))}
        </AnimatePresence>
      </div>
    </>
  );
};
