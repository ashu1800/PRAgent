import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ComputerUseStatus } from "@/components/chat/ComputerUseStatus";
import { loadExperiencePrefs } from "@/lib/experiencePrefs";
import { api } from "@/lib/tauri";
import type { ComputerUseStatusEvent } from "@/types/ipc";

type OverlayStatus = ComputerUseStatusEvent & { sessionId: string };

function initialTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function applyOverlayDomMotion(): void {
  let reduced = typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
  try {
    reduced ||= localStorage.getItem("pragent-motion") === "reduced";
  } catch {
    // 无法读取本地设置时跟随系统。
  }
  document.documentElement.dataset.motion = reduced ? "reduced" : "full";
}

export function ComputerUseOverlayWindow() {
  const [status, setStatus] = useState<OverlayStatus | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [theme] = useState(initialTheme);
  const hideTimerRef = useRef(0);

  useLayoutEffect(() => {
    const prefs = loadExperiencePrefs();
    const root = document.documentElement;
    root.dataset.window = "computer-use-status";
    root.dataset.theme = theme;
    root.dataset.palette = prefs.palettePreset;
    applyOverlayDomMotion();
    root.lang = document.documentElement.lang || "zh-CN";
    document.body.style.background = "transparent";
    document.body.style.overflow = "hidden";
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const syncMotion = () => applyOverlayDomMotion();
    mq?.addEventListener("change", syncMotion);
    window.addEventListener("storage", syncMotion);
    return () => {
      mq?.removeEventListener("change", syncMotion);
      window.removeEventListener("storage", syncMotion);
    };
  }, [theme]);

  useEffect(() => {
    let active = true;
    const subscription = listen<OverlayStatus>("computer-use://status", ({ payload }) => {
      if (!active || !payload?.sessionId) return;
      window.clearTimeout(hideTimerRef.current);
      if (payload.phase === "ended") {
        const reduced = document.documentElement.dataset.motion === "reduced";
        if (reduced) {
          setLeaving(false);
          setStatus(null);
          void api.computerUseOverlayHide().catch(() => {});
          return;
        }
        setLeaving(true);
        hideTimerRef.current = window.setTimeout(() => {
          if (!active) return;
          setLeaving(false);
          setStatus(null);
          void api.computerUseOverlayHide().catch(() => {});
        }, 150);
        return;
      }
      setLeaving(false);
      setStatus(payload);
    }).catch(() => undefined);
    return () => {
      active = false;
      window.clearTimeout(hideTimerRef.current);
      void subscription.then((unlisten) => unlisten?.());
    };
  }, []);

  if (!status) return null;

  return (
    <main
      className={`pragent-computer-overlay-root transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
        leaving ? "pointer-events-none -translate-y-1.5 opacity-0" : "translate-y-0 opacity-100"
      }`}
      data-computer-overlay="true"
      data-leaving={leaving ? "true" : undefined}
    >
      <ComputerUseStatus
        planMode={false}
        floating
        sessionIdOverride={status.sessionId}
        run={{
          active: true,
          waitingApproval: false,
          target: status.windowLabel ?? null,
          toolName: null,
          args: undefined,
          status,
        }}
      />
    </main>
  );
}
