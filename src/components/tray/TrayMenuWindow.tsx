import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Monitor, Moon, Power, SquarePen, Sun } from "lucide-react";
import { api } from "@/lib/tauri";
import type { TrayMenuLabels, TrayUiState } from "@/types/ipc";

const DEFAULT_ZH_LABELS: TrayMenuLabels = {
  show: "显示窗口",
  newSession: "新建会话",
  toggleTheme: "切换主题",
  quit: "退出应用",
};

const DEFAULT_EN_LABELS: TrayMenuLabels = {
  show: "Show Window",
  newSession: "New Session",
  toggleTheme: "Switch Theme",
  quit: "Quit App",
};

function hasLiveTauriEvents(): boolean {
  return (
    typeof window !== "undefined" &&
    "__TAURI_INTERNALS__" in window &&
    import.meta.env.VITE_MOCK_IPC !== "1"
  );
}

function resolveEffectiveTheme(themePref: string): "light" | "dark" {
  if (themePref === "light" || themePref === "dark") return themePref;
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function applyTrayDomTheme(themePref: string): "light" | "dark" {
  const resolved = resolveEffectiveTheme(themePref);
  if (typeof document !== "undefined") {
    document.documentElement.dataset.window = "tray-menu";
    document.documentElement.setAttribute("data-theme", resolved);
  }
  return resolved;
}

function applyTrayDomMotion(): void {
  if (typeof document === "undefined") return;
  let pref: string | null = null;
  try {
    pref = typeof localStorage !== "undefined" ? localStorage.getItem("pragent-motion") : null;
  } catch {
    pref = null;
  }
  const osReduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  document.documentElement.setAttribute("data-motion", pref === "reduced" || osReduced ? "reduced" : "full");
}

export const TrayMenuWindow: React.FC = () => {
  const [trayState, setTrayState] = useState<TrayUiState>(() => {
    const params = typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
    const initialLocale = params?.get("locale") || "zh-CN";
    const initialTheme = params?.get("theme") || "system";
    return {
      locale: initialLocale,
      theme: initialTheme,
      labels: initialLocale.toLowerCase().startsWith("en") ? DEFAULT_EN_LABELS : DEFAULT_ZH_LABELS,
    };
  });
  const [resolvedTheme, setResolvedTheme] = useState<"light" | "dark">(() =>
    applyTrayDomTheme(trayState.theme)
  );
  const [openKey, setOpenKey] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const themeRef = useRef(trayState.theme);
  themeRef.current = trayState.theme;

  const syncFromState = useCallback((next: TrayUiState) => {
    setTrayState(next);
    setResolvedTheme(applyTrayDomTheme(next.theme));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.window = "tray-menu";
    setResolvedTheme(applyTrayDomTheme(trayState.theme));
    applyTrayDomMotion();
  }, [trayState.theme]);

  useEffect(() => {
    let active = true;
    void api
      .trayGetState()
      .then((state) => {
        if (active && state) syncFromState(state);
      })
      .catch(() => {});

    const mq =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    const motionMq =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const onMediaChange = () => {
      setResolvedTheme(applyTrayDomTheme(themeRef.current));
    };
    const onMotionChange = () => applyTrayDomMotion();
    mq?.addEventListener?.("change", onMediaChange);
    motionMq?.addEventListener?.("change", onMotionChange);

    let unlistenOpened: (() => void) | undefined;
    let unlistenPrefs: (() => void) | undefined;
    if (hasLiveTauriEvents()) {
      void import("@tauri-apps/api/event").then(async ({ listen }) => {
        const u1 = await listen<TrayUiState>("tray-menu://opened", (event) => {
          if (!active) return;
          if (event.payload) syncFromState(event.payload);
          setOpenKey((k) => k + 1);
        });
        const u2 = await listen<TrayUiState>("tray-menu://prefs", (event) => {
          if (!active) return;
          if (event.payload) syncFromState(event.payload);
        });
        if (!active) {
          u1();
          u2();
        } else {
          unlistenOpened = u1;
          unlistenPrefs = u2;
        }
      });
    }

    return () => {
      active = false;
      mq?.removeEventListener?.("change", onMediaChange);
      motionMq?.removeEventListener?.("change", onMotionChange);
      unlistenOpened?.();
      unlistenPrefs?.();
    };
  }, [syncFromState]);

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [openKey]);

  const handleToggleTheme = useCallback(async () => {
    try {
      const updated = await api.trayToggleTheme(resolvedTheme === "dark");
      if (updated) {
        const nextTheme = updated.theme || (resolvedTheme === "dark" ? "light" : "dark");
        const nextLocale = updated.locale || trayState.locale;
        syncFromState({
          locale: nextLocale,
          theme: nextTheme,
          labels: nextLocale.toLowerCase().startsWith("en") ? DEFAULT_EN_LABELS : DEFAULT_ZH_LABELS,
        });
      }
    } catch {
      // Fall back to optimistic local flip if mock/store unavailable.
      const nextTheme = resolvedTheme === "dark" ? "light" : "dark";
      syncFromState({ ...trayState, theme: nextTheme });
    }
  }, [resolvedTheme, syncFromState, trayState]);

  const actions = useMemo<
    Array<{
      id: "show" | "newSession" | "toggleTheme" | "quit";
      label: string;
      icon: typeof Monitor;
      danger: boolean;
      accentIcon?: boolean;
      dividerBefore?: boolean;
      onSelect: () => void;
    }>
  >(
    () => [
      {
        id: "show",
        label: trayState.labels.show,
        icon: Monitor,
        danger: false,
        onSelect: () => {
          void api.trayShowMain().catch(() => {});
        },
      },
      {
        id: "newSession",
        label: trayState.labels.newSession,
        icon: SquarePen,
        danger: false,
        onSelect: () => {
          void api.trayNewSession().catch(() => {});
        },
      },
      {
        id: "toggleTheme",
        label: trayState.labels.toggleTheme,
        icon: resolvedTheme === "dark" ? Moon : Sun,
        danger: false,
        accentIcon: true,
        onSelect: () => {
          void handleToggleTheme();
        },
      },
      {
        id: "quit",
        label: trayState.labels.quit,
        icon: Power,
        danger: true,
        dividerBefore: true,
        onSelect: () => {
          void api.trayQuitApp().catch(() => {});
        },
      },
    ],
    [handleToggleTheme, resolvedTheme, trayState.labels]
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void api.trayHideMenu();
      return;
    }
    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
    );
    if (buttons.length === 0) return;
    const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      buttons[(currentIndex + 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      buttons[(currentIndex - 1 + buttons.length) % buttons.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
    }
  };

  return (
    <div
      data-tray-menu-root="true"
      onContextMenu={(e) => e.preventDefault()}
      onKeyDown={handleKeyDown}
      className="w-screen h-screen p-1.5 flex items-stretch justify-stretch bg-transparent select-none overflow-hidden"
    >
      <div
        key={openKey}
        ref={menuRef}
        role="menu"
        aria-label="PRAgent"
        data-tray-menu-card="true"
        data-resolved-theme={resolvedTheme}
        className="w-full h-full rounded-[var(--ui-radius)] border-[0.5px] border-bd-strong bg-elevated p-1 dsw-shadow-popover flex flex-col justify-center gap-0.5 pragent-animate-popover"
      >
        {actions.map((item) => {
          const Icon = item.icon;
          return (
            <React.Fragment key={item.id}>
              {item.dividerBefore && (
                <div role="separator" className="my-0.5 mx-1.5 h-[0.5px] shrink-0 bg-bd-subtle" />
              )}
              <button
                type="button"
                role="menuitem"
                data-tray-action={item.id}
                onClick={item.onSelect}
                className={`group flex h-[34px] w-full items-center gap-2.5 rounded-[var(--ui-radius-card)] px-2.5 text-left text-[12.5px] font-medium tracking-[0.01em] transition-colors outline-none cursor-pointer ${
                  item.danger
                    ? "text-tx-secondary hover:bg-danger-bg hover:text-danger focus-visible:bg-danger-bg focus-visible:text-danger"
                    : "text-tx-primary hover:bg-hover-solid focus-visible:bg-hover-solid"
                }`}
              >
                <Icon
                  className={`w-3.5 h-3.5 shrink-0 transition-colors ${
                    item.danger
                      ? "text-tx-muted group-hover:text-danger group-focus-visible:text-danger"
                      : item.accentIcon
                        ? "text-accent"
                        : "text-tx-secondary group-hover:text-tx-primary"
                  }`}
                />
                <span className="flex-1 truncate leading-none">{item.label}</span>
              </button>
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
