import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { AppWindow, Moon, Palette, Power, SquarePen, Sun } from "lucide-react";
import { loadExperiencePrefs } from "@/lib/experiencePrefs";
import { handleMenuKeyDown } from "@/lib/floatingMenu";
import { translate } from "@/lib/i18n";
import { api } from "@/lib/tauri";
import type { TrayMenuLabels, TrayRunStatus, TrayUiState } from "@/types/ipc";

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

function initialTrayState(): TrayUiState {
  const params = new URLSearchParams(window.location.search);
  const locale = params.get("locale") || document.documentElement.lang || "zh-CN";
  const theme = params.get("theme") || document.documentElement.dataset.theme;
  return {
    locale,
    theme: theme === "dark" ? "dark" : "light",
    labels: locale.toLowerCase().startsWith("en") ? DEFAULT_EN_LABELS : DEFAULT_ZH_LABELS,
  };
}

function applyTrayDomMotion(): void {
  let reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  try {
    reduced ||= localStorage.getItem("pragent-motion") === "reduced";
  } catch {
    // 无法读取本地设置时跟随系统。
  }
  document.documentElement.dataset.motion = reduced ? "reduced" : "full";
}

function dismissMenu() {
  void api.trayHideMenu().catch(() => {});
}

export const TrayMenuWindow: React.FC = () => {
  const [{ locale, theme, labels }, setTrayState] = useState(initialTrayState);
  const [runStatus, setRunStatus] = useState<TrayRunStatus | null>(null);
  const [openKey, setOpenKey] = useState(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const ModeIcon = theme === "dark" ? Moon : Sun;
  const language = locale.toLowerCase().startsWith("en") ? "en" : "zh-CN";
  const themeDescription = translate(language, "settings.theme.currentPreset", {
    name: translate(language, `settings.theme.${theme}`),
  });

  const actions = [
    { id: "show", icon: AppWindow, select: api.trayShowMain },
    { id: "newSession", icon: SquarePen, select: api.trayNewSession },
    { id: "toggleTheme", icon: Palette, select: toggleTheme },
    { id: "quit", icon: Power, select: api.trayQuitApp },
  ] as const;

  async function toggleTheme() {
    const updated = await api.trayToggleTheme();
    setTrayState((current) => current.theme === updated.theme ? current : { ...current, theme: updated.theme });
  }

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.window = "tray-menu";
    root.dataset.theme = theme;
    root.lang = locale;
  }, [locale, theme]);

  useLayoutEffect(() => {
    // 原生窗口隐藏后会复用，主窗口可能已更改配色和动效偏好。
    document.documentElement.dataset.palette = loadExperiencePrefs().palettePreset;
    applyTrayDomMotion();
    menuRef.current?.focus({ preventScroll: true });
  }, [openKey]);

  useEffect(() => {
    let active = true;
    let receivedUpdate = false;
    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    motionMq.addEventListener("change", applyTrayDomMotion);

    const subscriptions = ["tray-menu://opened", "tray-menu://prefs", "tray-menu://run-status"].map((name) =>
      listen<TrayUiState | TrayRunStatus>(name, ({ payload }) => {
        if (!active || !payload) return;
        if (name === "tray-menu://run-status") {
          setRunStatus(payload as TrayRunStatus);
          return;
        }
        if (name === "tray-menu://opened") setRunStatus(null);
        receivedUpdate = true;
        setTrayState(payload as TrayUiState);
        if (name === "tray-menu://opened") setOpenKey((key) => key + 1);
      }).catch(() => undefined)
    );
    void api.trayGetState().then((state) => {
      // 启动时的读取结果可能晚于首次打开事件。
      if (active && !receivedUpdate && state) setTrayState(state);
    }).catch(() => {});

    return () => {
      active = false;
      motionMq.removeEventListener("change", applyTrayDomMotion);
      for (const subscription of subscriptions) void subscription.then((unlisten) => unlisten?.());
    };
  }, []);

  return (
    <div
      data-tray-menu-root="true"
      className="pragent-tray-root"
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) dismissMenu();
      }}
    >
      <div
        key={openKey}
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        aria-label="PRAgent"
        data-tray-menu-card="true"
        data-resolved-theme={theme}
        className="pragent-tray-menu pragent-animate-popover"
        onKeyDown={(event) => {
          handleMenuKeyDown(event, event.currentTarget, dismissMenu);
          if (event.key === "Tab") event.preventDefault();
        }}
        onPointerMove={(event) => {
          // 鼠标接管后移除键盘高亮，避免同时突出两个命令。
          if (event.currentTarget !== document.activeElement) event.currentTarget.focus({ preventScroll: true });
        }}
      >
        {(() => {
          const activeSessions = runStatus?.recentSessions.filter(
            (session) => session.running || session.waitingApproval || session.waitingQuestion
          ).slice(0, 2) ?? [];
          const attention = (runStatus?.waitingApproval ?? 0) + (runStatus?.waitingQuestion ?? 0);
          const hasActivity = Boolean(runStatus && (runStatus.runningSessions + attention + runStatus.runningJobs > 0));
          if (!runStatus || !hasActivity) return null;
          return (
            <>
              <div className="pragent-tray-activity" role="status" data-tray-status="true">
                <div className="pragent-tray-activity-row">
                  <span className="truncate">
                    {translate(language, "tray.runSummary", { running: runStatus.runningSessions, jobs: runStatus.runningJobs })}
                  </span>
                  {attention > 0 && (
                    <span className="pragent-tray-attention">{translate(language, "tray.attention", { count: attention })}</span>
                  )}
                </div>
              </div>
              {activeSessions.map((session) => (
                <button
                  key={session.sessionId}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-tray-session={session.sessionId}
                  className="pragent-tray-session"
                  onClick={() => void api.trayOpenSession(session.sessionPath).catch(() => {})}
                >
                  <span className="truncate">{session.title || translate(language, "header.untitledSession")}</span>
                  <span className="pragent-tray-session-state">
                    {session.waitingApproval || session.waitingQuestion
                      ? translate(language, "tray.needsAttention")
                      : session.jobCount > 0
                        ? translate(language, "tray.jobsCount", { count: session.jobCount })
                        : translate(language, "tray.running")}
                  </span>
                </button>
              ))}
              <div role="separator" />
            </>
          );
        })()}
        {actions.map(({ id, icon: Icon, select }) => (
          <React.Fragment key={id}>
            {id === "quit" && <div role="separator" />}
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              data-tray-action={id}
              aria-description={id === "toggleTheme" ? themeDescription : undefined}
              onClick={() => void select().catch(() => {})}
            >
              <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
              <span className="truncate">{labels[id]}</span>
              {id === "toggleTheme" && (
                <span className="pragent-tray-mode" aria-hidden="true">
                  <span><ModeIcon size={12} strokeWidth={2.2} /></span>
                </span>
              )}
            </button>
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};
