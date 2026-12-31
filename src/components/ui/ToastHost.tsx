import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AnimatePresence, useIsPresent } from "motion/react";
import * as m from "motion/react-m";
import { durations, springs } from "@/lib/motionTokens";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react";
import { appToast, useToastStore, type ToastItem } from "@/lib/toast";
import { useSessionStore } from "@/stores/useSessionStore";
import { settleToastRemaining, toastProgressScale } from "@/lib/toastCountdown";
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
  const progressRef = useRef<HTMLSpanElement>(null);
  const Icon = icons[item.tone];

  // 通知按 id 挂载。关闭计时与进度条共用同一个 performance.now() 时钟：
  // 暂停时结算并冻结同一剩余值，恢复时从该值继续，进度条不再依赖独立 CSS 动画。
  useEffect(() => {
    const bar = progressRef.current;
    const sync = (left: number) => {
      if (bar) bar.style.transform = `scaleX(${toastProgressScale(left, item.durationMs)})`;
    };
    sync(remaining.current);
    if (!present || paused || item.durationMs <= 0) return;
    const start = performance.now();
    const timer = window.setTimeout(() => onDismiss(item.id), Math.max(0, remaining.current));
    let frame = 0;
    const tick = () => {
      const left = settleToastRemaining(remaining.current, performance.now() - start, item.durationMs);
      sync(left);
      if (left > 0) frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      window.clearTimeout(timer);
      if (frame) window.cancelAnimationFrame(frame);
      remaining.current = settleToastRemaining(remaining.current, performance.now() - start, item.durationMs);
      sync(remaining.current);
    };
  }, [item.durationMs, item.id, onDismiss, paused, present]);

  const isBottom = item.placement === "bottom-center";
  const enterY = isBottom ? 8 : -6;
  const exitY = isBottom ? 6 : -4;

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
      initial={enabled ? { opacity: 0, y: enterY } : false}
      animate={{ opacity: visible ? 1 : 0, y: visible ? 0 : enterY }}
      exit={enabled && visible ? { opacity: 0, y: exitY, transition: { duration: durations.fast / 1000 } } : undefined}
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
        onClick={() => {
          item.onClose?.();
          onDismiss(item.id);
        }}
        aria-label={t("chat.dismiss")}
        className="pragent-dismiss"
      >
        <X size={15} aria-hidden="true" />
      </button>
      {item.durationMs > 0 && (
        <span
          ref={progressRef}
          aria-hidden="true"
          className="pragent-toast-bar pragent-toast-progress"
        />
      )}
    </m.div>
  );
};

export const ToastHost: React.FC = () => {
  const items = useToastStore((s) => s.items);
  const dismiss = useToastStore((s) => s.dismiss);
  const cacheWarning = useSessionStore((s) => s.cacheWarning);
  const currentSessionId = useSessionStore((s) => s.current?.sessionId ?? null);
  const { t } = useI18n();
  const cacheWarningToastId = useRef<number | null>(null);

  useEffect(() => {
    if (!cacheWarning || !currentSessionId) return;
    const message = cacheWarning.kind === "tokenizer_ratio_shift"
      ? t("chat.cacheWarning.tokenizer_ratio_shift", { detail: cacheWarning.message })
      : t("chat.cacheWarning.zero_cache_unchanged_prefix", { detail: cacheWarning.message });
    const id = appToast.warning(t("chat.cacheWarning.title"), {
      message,
      durationMs: 0,
      placement: "top-right",
      onClose: () => {
        const state = useSessionStore.getState();
        if (state.current?.sessionId === currentSessionId) state.dismissCacheWarning();
      },
    });
    cacheWarningToastId.current = id;
    return () => {
      if (cacheWarningToastId.current === id) cacheWarningToastId.current = null;
      appToast.dismiss(id);
    };
  }, [cacheWarning, currentSessionId, t]);

  const topRight = items.filter((item) => item.placement === "top-right");
  const contextual = items.filter((item) => item.placement !== "top-right" && item.placement !== "bottom-center");
  const bottomCenter = items.filter((item) => item.placement === "bottom-center");
  return (
    <>
      <div aria-live="polite" className="pragent-toast-stack">
        <div className="pragent-toast-group">
          <AnimatePresence initial={false} mode="popLayout">
            {topRight.map((item, index, visibleItems) => (
              <ToastCard key={item.id} item={item} visible={index >= visibleItems.length - 3} onDismiss={dismiss} />
            ))}
          </AnimatePresence>
        </div>
        <div className="pragent-toast-group pragent-toast-group-contextual">
          <AnimatePresence initial={false} mode="popLayout">
            {contextual.map((item, index, visibleItems) => (
              <ToastCard key={item.id} item={item} visible={index >= visibleItems.length - 3} onDismiss={dismiss} />
            ))}
          </AnimatePresence>
        </div>
      </div>
      <div aria-live="polite" className="pragent-toast-bottom-center">
        <AnimatePresence initial={false} mode="popLayout">
          {bottomCenter.map((item) => (
            <ToastCard key={item.id} item={item} visible onDismiss={dismiss} />
          ))}
        </AnimatePresence>
      </div>
    </>
  );
};
