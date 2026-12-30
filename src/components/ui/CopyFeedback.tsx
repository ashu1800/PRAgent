import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

/** 管理“已复制”短时状态，重复点击会重置计时器并在卸载时清理。 */
export function useCopiedState(durationMs = 1500) {
  const [copied, setCopied] = useState(false);
  const mounted = useRef(false);
  const timerRef = useRef<number | null>(null);

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const markCopied = useCallback(() => {
    if (!mounted.current) return;
    clear();
    setCopied(true);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setCopied(false);
    }, durationMs);
  }, [clear, durationMs]);

  const resetCopied = useCallback(() => {
    clear();
    setCopied(false);
  }, [clear]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clear();
    };
  }, [clear]);

  return { copied, markCopied, resetCopied };
}

/** 叠层缩放交叉淡入的 Copy / Check 图标，切换时按钮尺寸保持稳定。 */
export function CopyCheckIcon({
  copied,
  size = 13,
  className,
  copyNode,
  checkNode,
}: {
  copied: boolean;
  size?: number;
  className?: string;
  copyNode?: ReactNode;
  checkNode?: ReactNode;
}) {
  return (
    <span className={["relative inline-grid place-items-center", className].filter(Boolean).join(" ")} aria-hidden="true">
      <span
        className={[
          "col-start-1 row-start-1 inline-flex items-center justify-center transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)]",
          copied ? "scale-75 opacity-0" : "scale-100 opacity-100",
        ].join(" ")}
      >
        {copyNode ?? <Copy size={size} />}
      </span>
      <span
        className={[
          "col-start-1 row-start-1 inline-flex items-center justify-center transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)]",
          copied ? "scale-100 opacity-100" : "scale-75 opacity-0",
        ].join(" ")}
      >
        {checkNode ?? <Check size={size} className="text-success" />}
      </span>
    </span>
  );
}
