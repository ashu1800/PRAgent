import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { MAIN_VIEWS, useAppStore, type MainView, type SettingsSection } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { usePluginStore } from "@/stores/usePluginStore";
import {
  listPluginToolTabs,
  parsePluginToolTabId,
  pluginAllowsHostMethod,
  pluginToolTabIdForPanel,
  pluginApi,
  type PluginInfo,
  type PluginPanelInfo,
} from "@/lib/plugins";
import { appToast } from "@/lib/toast";

interface PluginUiPanelProps {
  plugin: PluginInfo;
  panel: PluginPanelInfo;
  sessionId?: string;
  className?: string;
  defaultHeight?: number;
  collapsed?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
}

interface UiStateEventPayload {
  pluginId: string;
  panelId: string;
  sessionId: string;
  payload: unknown;
}

function pluginUiUrl(pluginId: string, panelId: string): string {
  const isWindows = /Windows/i.test(navigator.userAgent);
  const base = isWindows ? "http://pragent-plugin.localhost" : "pragent-plugin://localhost";
  return `${base}/${encodeURIComponent(pluginId)}/ui.html?panel=${encodeURIComponent(panelId)}`;
}

function isHostView(value: unknown): value is MainView {
  if (typeof value !== "string") return false;
  if ((MAIN_VIEWS as readonly string[]).includes(value)) return true;
  if (!parsePluginToolTabId(value)) return false;
  return listPluginToolTabs(usePluginStore.getState().plugins).some((tab) => tab.id === value);
}

const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  "general",
  "experience",
  "agent",
  "computerUse",
  "about",
  "models",
  "usage",
  "extensions",
  "hotkeys",
  "plugins",
  "archived",
];
const LEGACY_SETTINGS_SECTIONS: Record<string, SettingsSection> = {
  skills: "extensions",
  mcp: "extensions",
  instructions: "plugins",
};

function resolveSettingsSection(value: unknown): SettingsSection {
  const requested = typeof value === "string" ? value : "plugins";
  const mapped = LEGACY_SETTINGS_SECTIONS[requested] ?? requested;
  if (!(SETTINGS_SECTIONS as readonly string[]).includes(mapped)) {
    throw new Error("Unknown settings section");
  }
  return mapped as SettingsSection;
}

// 同 ID 升级也要重建 iframe 和桥接状态，旧请求的延迟结果不能发给新页面。
export const PluginUiPanel: React.FC<PluginUiPanelProps> = (props) => (
  <PluginUiFrame key={props.plugin.digest} {...props} />
);

const PluginUiFrame: React.FC<PluginUiPanelProps> = ({
  plugin,
  panel,
  sessionId,
  className,
  defaultHeight,
  collapsed = false,
  onCollapsedChange,
}) => {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number | undefined>(defaultHeight);
  const [frameError, setFrameError] = useState<string | null>(null);
  const stateRef = useRef<unknown>(null);
  const readyRef = useRef(false);
  const onCollapsedChangeRef = useRef(onCollapsedChange);
  onCollapsedChangeRef.current = onCollapsedChange;
  const effectiveSessionId = sessionId ?? "";
  const fill = panel.placement === "tool-tab";
  const toolTabId = pluginToolTabIdForPanel(plugin, panel);
  const resolvedTheme = useAppStore((state) => state.resolvedTheme);

  const src = useMemo(() => pluginUiUrl(plugin.id, panel.id), [plugin.id, panel.id]);

  const postToFrame = useCallback((message: unknown) => {
    iframeRef.current?.contentWindow?.postMessage(message, "*");
  }, []);

  const pushState = useCallback(
    (payload: unknown) => {
      stateRef.current = payload;
      if (readyRef.current) {
        postToFrame({ type: "pragent:state", payload });
      }
    },
    [postToFrame]
  );

  const sendInit = useCallback(() => {
    const app = useAppStore.getState();
    const session = useSessionStore.getState();
    const current = session.current;
    const sessionMatches = !effectiveSessionId || current?.sessionId === effectiveSessionId;
    const workspaceCwd = useWorkspaceStore.getState().cwd || "";
    postToFrame({
      type: "pragent:init",
      pluginId: plugin.id,
      panelId: panel.id,
      placement: panel.placement ?? "workbench",
      sessionId: effectiveSessionId,
      locale: app.locale,
      theme: app.theme,
      resolvedTheme: app.resolvedTheme,
      hasSession: Boolean(current) && sessionMatches,
      isRunning: sessionMatches ? session.isRunning : false,
      cwd: sessionMatches ? current?.cwd || workspaceCwd : workspaceCwd,
      activeMainView: app.activeMainView,
      toolTabId,
    });
  }, [effectiveSessionId, panel.id, panel.placement, plugin.id, postToFrame, toolTabId]);

  // Reset the ready flag when the iframe document itself is (re)loaded.
  useEffect(() => {
    readyRef.current = false;
    stateRef.current = null;
    setFrameError(null);
  }, [src]);

  // Keep mounted plugin frames in sync when the host theme changes.
  useEffect(() => {
    if (readyRef.current) sendInit();
  }, [resolvedTheme, sendInit]);

  // Initial/session-scoped state fetch + state push subscription.
  useEffect(() => {
    let cancelled = false;
    stateRef.current = null;
    pluginApi
      .uiState(plugin.id, panel.id, effectiveSessionId)
      .then((state) => {
        if (cancelled) return;
        stateRef.current = state;
        if (readyRef.current) postToFrame({ type: "pragent:state", payload: state });
      })
      .catch(() => {
        // A service plugin may not have published yet; the UI can request state itself.
      });
    if (readyRef.current) sendInit();
    let unlisten: (() => void) | undefined;
    void listen<UiStateEventPayload>("plugin://ui-state", (event) => {
      const payload = event.payload;
      if (!payload || payload.pluginId !== plugin.id || payload.panelId !== panel.id) return;
      if ((payload.sessionId ?? "") !== effectiveSessionId) return;
      pushState(payload.payload);
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [effectiveSessionId, panel.id, plugin.id, postToFrame, pushState, sendInit]);

  const handleRpc = useCallback(
    async (method: string, params: unknown): Promise<unknown> => {
      const safeParams =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      if (!pluginAllowsHostMethod(plugin, method)) {
        throw new Error(`插件未声明受控能力：${method}`);
      }
      switch (method) {
        case "plugin.call": {
          const innerMethod = typeof safeParams.method === "string" ? safeParams.method : "";
          if (!innerMethod) throw new Error("plugin.call requires method");
          return pluginApi.uiCall(
            plugin.id,
            typeof safeParams.sessionId === "string" ? safeParams.sessionId : effectiveSessionId,
            innerMethod,
            safeParams.params ?? {}
          );
        }
        case "session.sendPrompt": {
          const text = typeof safeParams.text === "string" ? safeParams.text : "";
          if (!text.trim()) throw new Error("sendPrompt requires text");
          const sessionStore = useSessionStore.getState();
          const current = sessionStore.current;
          if (!current) throw new Error("No active session");
          if (effectiveSessionId && current.sessionId !== effectiveSessionId) {
            throw new Error("The active session changed");
          }
          await sessionStore.sendPrompt(text, [], "normal");
          return { ok: true };
        }
        case "shell.setMainView": {
          if (!isHostView(safeParams.view)) throw new Error("Unknown main view");
          useAppStore.getState().setActiveMainView(safeParams.view);
          return { ok: true };
        }
        case "shell.openSettings": {
          const section = resolveSettingsSection(safeParams.section);
          useAppStore.getState().openSettings(section);
          return { ok: true };
        }
        case "shell.toast": {
          const text = typeof safeParams.text === "string" ? safeParams.text : "";
          if (!text) return { ok: false };
          const level = safeParams.level;
          if (level === "error") appToast.error(text);
          else if (level === "success") appToast.success(text);
          else appToast.info(text);
          return { ok: true };
        }
        case "host.getInit": {
          const app = useAppStore.getState();
          const session = useSessionStore.getState();
          const current = session.current;
          const sessionMatches = !effectiveSessionId || current?.sessionId === effectiveSessionId;
          const workspaceCwd = useWorkspaceStore.getState().cwd || "";
          return {
            pluginId: plugin.id,
            panelId: panel.id,
            placement: panel.placement ?? "workbench",
            sessionId: effectiveSessionId,
            locale: app.locale,
            theme: app.theme,
            resolvedTheme: app.resolvedTheme,
            hasSession: Boolean(current) && sessionMatches,
            isRunning: sessionMatches ? session.isRunning : false,
            cwd: sessionMatches ? current?.cwd || workspaceCwd : workspaceCwd,
            activeMainView: app.activeMainView,
            toolTabId,
          };
        }
        default:
          throw new Error(`Unknown host bridge method: ${method}`);
      }
    },
    [effectiveSessionId, panel.id, panel.placement, plugin, toolTabId]
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== "object") return;
      const message = data as Record<string, unknown>;
      if (message.type === "pragent:ready") {
        readyRef.current = true;
        setFrameError(null);
        sendInit();
        if (stateRef.current !== null) {
          postToFrame({ type: "pragent:state", payload: stateRef.current });
        }
        return;
      }
      if (message.type === "pragent:resize") {
        if (fill) return;
        const next = Number(message.height);
        if (Number.isFinite(next) && next > 0) {
          const rounded = Math.round(next);
          if (panel.placement === "chat-dock") {
            const nextCollapsed = rounded <= 1;
            onCollapsedChangeRef.current?.(nextCollapsed);
            if (!nextCollapsed) setHeight(Math.min(20_000, Math.max(36, rounded)));
            return;
          }
          setHeight(Math.min(20_000, Math.max(36, rounded)));
        }
        return;
      }
      if (message.type === "pragent:error") {
        setFrameError(typeof message.message === "string" ? message.message : "插件界面错误");
        return;
      }
      if (message.type === "pragent:rpc") {
        const id = message.id;
        if (typeof id !== "number" && typeof id !== "string") return;
        const method = typeof message.method === "string" ? message.method : "";
        void handleRpc(method, message.params)
          .then((result) => postToFrame({ type: "pragent:rpc-result", id, result }))
          .catch((error) =>
            postToFrame({
              type: "pragent:rpc-error",
              id,
              error: error instanceof Error ? error.message : String(error),
            })
          );
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [handleRpc, panel.placement, postToFrame, sendInit]);

  return (
    <section
      className={className ?? (fill ? "h-full w-full" : "min-w-0")}
      aria-label={panel.title}
      data-plugin-ui={plugin.id}
      data-plugin-panel={panel.id}
      style={collapsed ? { display: "none" } : undefined}
    >
      {frameError && (
        <div role="alert" className="mb-1 rounded-lg bg-danger-bg px-2.5 py-1.5 text-[11px] text-danger">
          {frameError}
        </div>
      )}
      <iframe
        ref={iframeRef}
        title={panel.title}
        src={src}
        sandbox="allow-scripts allow-forms allow-downloads"
        style={{
          width: "100%",
          height: fill ? "100%" : height ?? defaultHeight ?? 320,
          border: 0,
          display: "block",
          background: "transparent",
          colorScheme: "normal",
        }}
      />
    </section>
  );
};
