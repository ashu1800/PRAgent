import { useEffect, useLayoutEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ComputerUseStatus } from "@/components/chat/ComputerUseStatus";
import { loadExperiencePrefs } from "@/lib/experiencePrefs";
import { api } from "@/lib/tauri";
import type { ComputerUseStatusEvent } from "@/types/ipc";

type OverlayStatus = ComputerUseStatusEvent & { sessionId: string };

function initialTheme(): "light" | "dark" {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function ComputerUseOverlayWindow() {
  const [status, setStatus] = useState<OverlayStatus | null>(null);
  const [theme] = useState(initialTheme);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.window = "computer-use-status";
    root.dataset.theme = theme;
    root.dataset.palette = loadExperiencePrefs().palettePreset;
    root.lang = document.documentElement.lang || "zh-CN";
    document.body.style.background = "transparent";
    document.body.style.overflow = "hidden";
  }, [theme]);

  useEffect(() => {
    let active = true;
    const subscription = listen<OverlayStatus>("computer-use://status", ({ payload }) => {
      if (!active || !payload?.sessionId) return;
      setStatus(payload);
      if (payload.phase === "ended") {
        window.setTimeout(() => void api.computerUseOverlayHide().catch(() => {}), 80);
      }
    }).catch(() => undefined);
    return () => {
      active = false;
      void subscription.then((unlisten) => unlisten?.());
    };
  }, []);

  if (!status || status.phase === "ended") return null;

  return (
    <main className="pragent-computer-overlay-root" data-computer-overlay="true">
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
