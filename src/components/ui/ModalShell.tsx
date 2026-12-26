import type { HTMLAttributes, ReactNode } from "react";
import type { PresenceState } from "@/hooks/useDelayedPresence";

/**
 * 统一弹窗遮罩层：独立背景节点渐变 opacity，使色罩与 backdrop-blur
 * 同步平滑入退场，同时避免淡化前景对话框内容。
 */
export function ModalBackdrop({
  state,
  className,
  backdropClassName,
  children,
  onClick,
  ...props
}: HTMLAttributes<HTMLDivElement> & {
  state: PresenceState;
  backdropClassName?: string;
  children: ReactNode;
}) {
  return (
    <div
      {...props}
      data-state={state}
      className={["fixed inset-0 flex items-center justify-center", className].filter(Boolean).join(" ")}
      onClick={onClick}
    >
      <div
        aria-hidden="true"
        data-state={state}
        className={[
          "pragent-modal-backdrop pragent-animate-backdrop pointer-events-none absolute inset-0",
          backdropClassName,
        ].filter(Boolean).join(" ")}
      />
      {children}
    </div>
  );
}
