import React, { useEffect, useRef } from "react";
import { Plus, X, Terminal as TerminalIcon } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";

import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore, type Palette } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { api } from "@/lib/tauri";

const mountedTerminalPanes = new Set<string>();

interface TerminalTabProps {
  visible: boolean;
}

export const TerminalTab: React.FC<TerminalTabProps> = ({ visible }) => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palette = useAppStore((s) => s.palette);
  const { t } = useI18n();
  const tabs = useTerminalStore((s) => s.tabs);
  const activeTabId = useTerminalStore((s) => s.activeTabId);
  const addTab = useTerminalStore((s) => s.addTab);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const renameTab = useTerminalStore((s) => s.renameTab);
  const closeTab = useTerminalStore((s) => s.closeTab);
  const markExited = useTerminalStore((s) => s.markExited);

  const spawningRef = useRef(false);

  const handleSpawn = async () => {
    if (!cwd || spawningRef.current) return;
    spawningRef.current = true;
    try {
      let terminalId = "";
      const pendingChunks: string[] = [];
      let pendingExit: number | null = null;
      const deliver = (id: string, chunk: string) => {
        if (mountedTerminalPanes.has(id)) {
          window.dispatchEvent(new CustomEvent(`pty-data-${id}`, { detail: chunk }));
        } else {
          useTerminalStore.getState().appendPendingChunk(id, chunk);
        }
      };
      const spawned = await api.terminalSpawn(cwd, 80, 24, (ev) => {
        if (ev.type === "data") {
          if (!terminalId) {
            pendingChunks.push(ev.chunk);
          } else {
            deliver(terminalId, ev.chunk);
          }
        } else if (ev.type === "exit") {
          if (!terminalId) {
            pendingExit = ev.exitCode ?? null;
          } else {
            markExited(terminalId, ev.exitCode);
          }
        }
      });
      terminalId = spawned.terminalId;
      addTab({
        id: spawned.terminalId,
        title: spawned.shellName,
        shellName: spawned.shellName,
        cwd,
        exited: false,
      });
      for (const chunk of pendingChunks) deliver(terminalId, chunk);
      if (pendingExit !== null) markExited(terminalId, pendingExit);
    } catch (err) {
      console.error("Failed to spawn terminal:", err);
    } finally {
      spawningRef.current = false;
    }
  };

  // Auto-spawn first terminal when tab becomes visible with a workspace
  useEffect(() => {
    if (visible && cwd && tabs.length === 0) {
      handleSpawn().catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, cwd]);

  if (!cwd) {
    return (
      <div className="flex h-full items-center justify-center p-4 text-xs text-tx-muted">
        {t("term.openWs")}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col bg-canvas">
      {/* Terminal Tab Bar */}
      <div className="flex items-center gap-1 border-b border-bd-subtle bg-surface px-2 py-1 overflow-x-auto shrink-0">
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              onDoubleClick={() => {
                const next = window.prompt(t("term.rename"), tab.title);
                if (next?.trim()) renameTab(tab.id, next.trim());
              }}
              className={`group flex items-center gap-1.5 rounded px-2 py-1 text-[11px] cursor-pointer shrink-0 ${
                active
                  ? "bg-elevated text-tx-primary border border-bd-subtle"
                  : "text-tx-secondary hover:bg-hover"
              }`}
            >
              <TerminalIcon className="w-3 h-3 text-accent" />
              <span className="max-w-[110px] truncate">{tab.title}</span>
              {tab.exited && <span className="text-[9px] text-tx-muted">({t("term.exited")})</span>}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
                className="opacity-60 hover:opacity-100 rounded p-0.5 hover:bg-hover"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          onClick={handleSpawn}
          className="p-1 rounded text-tx-secondary hover:bg-hover hover:text-tx-primary shrink-0"
          title={t("term.new")}
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Xterm Instances */}
      <div className="relative flex-1 min-h-0">
        {tabs.map((tab) => (
          <XtermPane
            key={tab.id}
            terminalId={tab.id}
            active={visible && tab.id === activeTabId}
            theme={resolvedTheme}
            palette={palette}
          />
        ))}
      </div>
    </div>
  );
};

const XtermPane: React.FC<{
  terminalId: string;
  active: boolean;
  theme: "light" | "dark";
  palette: Palette;
}> = ({ terminalId, active, theme, palette }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: "var(--dsw-font-mono)",
      fontSize: 12,
      cursorBlink: true,
      theme: getXtermTheme(theme, palette),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        openUrl(uri).catch(() => {});
      })
    );
    term.open(el);
    try {
      fitAddon.fit();
    } catch {
      // Container may not be visible yet during initial mount.
    }

    termRef.current = term;
    fitRef.current = fitAddon;

    const onDataDisp = term.onData((data) => {
      api.terminalWrite(terminalId, data).catch(() => {});
    });

    const onPtyChunk = (e: Event) => {
      const ce = e as CustomEvent<string>;
      term.write(ce.detail);
    };
    window.addEventListener(`pty-data-${terminalId}`, onPtyChunk);
    mountedTerminalPanes.add(terminalId);
    const pendingChunks = useTerminalStore.getState().consumePendingChunks(terminalId);
    for (const chunk of pendingChunks) {
      term.write(chunk);
    }

    let resizeRaf = 0;
    const ro = new ResizeObserver(() => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (el.clientWidth > 0 && el.clientHeight > 0) {
          try {
            fitAddon.fit();
            api.terminalResize(terminalId, term.cols, term.rows).catch(() => {});
          } catch {
            // Ignore resize races while panel is collapsing.
          }
        }
      });
    });
    ro.observe(el);

    return () => {
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      ro.disconnect();
      mountedTerminalPanes.delete(terminalId);
      window.removeEventListener(`pty-data-${terminalId}`, onPtyChunk);
      onDataDisp.dispose();
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = getXtermTheme(theme, palette);
    }
  }, [theme, palette]);

  useEffect(() => {
    if (!active || !fitRef.current || !termRef.current) return;
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
        if (termRef.current) {
          api.terminalResize(terminalId, termRef.current.cols, termRef.current.rows).catch(() => {});
          termRef.current.focus();
        }
      } catch {
        // Ignore fit errors when panel is hidden.
      }
    }, 20);
    return () => window.clearTimeout(timer);
  }, [active, terminalId]);

  return (
    <div
      ref={hostRef}
      className={`absolute inset-0 p-1.5 ${active ? "block" : "hidden"}`}
    />
  );
};

// xterm needs concrete colors (no CSS vars); keep in sync with tokens.css.
function getXtermTheme(mode: "light" | "dark", palette: Palette) {
  if (palette === "claude") {
    return mode === "dark"
      ? {
          background: "#1f1e1d",
          foreground: "#faf9f5",
          cursor: "#d97757",
          selectionBackground: "rgba(217, 119, 87, 0.3)",
        }
      : {
          background: "#faf9f5",
          foreground: "#141413",
          cursor: "#c96442",
          selectionBackground: "rgba(201, 100, 66, 0.2)",
        };
  }
  if (mode === "dark") {
    return {
      background: "#111214",
      foreground: "#eceef2",
      cursor: "#5b8def",
      selectionBackground: "rgba(91, 141, 239, 0.3)",
    };
  }
  return {
    background: "#ffffff",
    foreground: "#18181b",
    cursor: "#4176e6",
    selectionBackground: "rgba(65, 118, 230, 0.2)",
  };
}
