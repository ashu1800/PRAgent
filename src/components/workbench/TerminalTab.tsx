import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus, X, Terminal as TerminalIcon } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";

import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import { appToast } from "@/lib/toast";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";

const mountedTerminalPanes = new Set<string>();

interface TerminalTabProps {
  visible: boolean;
}

export const TerminalTab: React.FC<TerminalTabProps> = ({ visible }) => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const preferLocalAnthropicFonts = useAppStore((s) => s.preferLocalAnthropicFonts);
  const fontFamilyMono = useAppStore((s) => s.fontFamilyMono);
  const themeKey = `${resolvedTheme}:${palettePreset}`;
  const fontKey = `${preferLocalAnthropicFonts}:${fontFamilyMono}`;
  const { t } = useI18n();
  const allTabs = useTerminalStore((s) => s.tabs);
  const cwdKey = normalizeWorkspacePathKey(cwd);
  const tabs = useMemo(() => allTabs.filter((tab) => normalizeWorkspacePathKey(tab.cwd) === cwdKey), [allTabs, cwdKey]);
  const activeTabId = useTerminalStore((s) => s.activeTabId);
  const addTab = useTerminalStore((s) => s.addTab);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const renameTab = useTerminalStore((s) => s.renameTab);
  const closeTab = useTerminalStore((s) => s.closeTab);
  const markExited = useTerminalStore((s) => s.markExited);

  const spawningRef = useRef(new Set<string>());
  const autoSpawnedCwdRef = useRef<string | null>(null);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const editInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!editingTabId) return;
    const input = editInputRef.current;
    input?.focus();
    input?.select();
  }, [editingTabId]);

  const commitRename = () => {
    if (!editingTabId) return;
    const next = editValue.trim();
    if (next) renameTab(editingTabId, next);
    setEditingTabId(null);
    setEditValue("");
  };

  const cancelRename = () => {
    setEditingTabId(null);
    setEditValue("");
  };

  const handleSpawn = async () => {
    if (!cwd || spawningRef.current.has(cwdKey)) return;
    spawningRef.current.add(cwdKey);
    try {
      let terminalId = "";
      let discarded = false;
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
        if (discarded) return;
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
      if (normalizeWorkspacePathKey(useWorkspaceStore.getState().cwd) !== cwdKey) {
        discarded = true;
        await api.terminalKill(spawned.terminalId).catch(() => {});
        return;
      }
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
      appToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      spawningRef.current.delete(cwdKey);
    }
  };

  // Shells belong to the workspace they were spawned in. When the workspace changes,
  // retire terminals from the old cwd so the auto-spawn below can open one for the new one.
  useEffect(() => {
    for (const tab of useTerminalStore.getState().tabs) {
      if (normalizeWorkspacePathKey(tab.cwd) !== normalizeWorkspacePathKey(cwd)) {
        void closeTab(tab.id);
      }
    }
  }, [cwd, closeTab]);

  useEffect(() => {
    if (!visible || !cwd) {
      autoSpawnedCwdRef.current = null;
      return;
    }
    if (tabs.length === 0 && autoSpawnedCwdRef.current !== cwdKey) {
      autoSpawnedCwdRef.current = cwdKey;
      handleSpawn().catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSpawn closes over cwd only
  }, [visible, cwd, cwdKey, tabs.length]);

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
      <div
        role="tablist"
        aria-label={t("wb.tab.terminal")}
        className="flex items-center gap-1 border-b border-bd-subtle bg-surface px-2 py-1 overflow-x-auto shrink-0"
      >
        {tabs.map((tab, tabIdx) => {
          const active = tab.id === activeTabId;
          const isEditing = editingTabId === tab.id;
          return (
            <div
              key={tab.id}
              onDoubleClick={() => {
                setEditingTabId(tab.id);
                setEditValue(tab.title);
              }}
              className={`group flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] shrink-0 ${
                active
                  ? "bg-elevated text-tx-primary border border-bd-subtle"
                  : "text-tx-secondary hover:bg-hover"
              }`}
            >
              {isEditing ? (
                <div className="flex items-center gap-1.5 px-0.5 py-0.5">
                  <TerminalIcon className="w-3 h-3 text-accent shrink-0" />
                  <input
                    ref={editInputRef}
                    type="text"
                    value={editValue}
                    aria-label={t("term.rename")}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onChange={(e) => setEditValue(e.target.value)}
                    onBlur={commitRename}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        cancelRename();
                      }
                    }}
                    className="w-24 rounded border border-bd-focus bg-canvas px-1 py-0 text-[11px] text-tx-primary outline-none"
                  />
                </div>
              ) : (
                <button
                  ref={(el) => {
                    tabRefs.current[tabIdx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                      e.preventDefault();
                      const delta = e.key === "ArrowRight" ? 1 : -1;
                      const nextIdx = (tabIdx + delta + tabs.length) % tabs.length;
                      const nextTab = tabs[nextIdx];
                      if (nextTab) {
                        setActiveTab(nextTab.id);
                        tabRefs.current[nextIdx]?.focus();
                      }
                    }
                  }}
                  className="flex items-center gap-1.5 rounded px-0.5 py-0.5 text-left cursor-pointer focus-visible:outline-2 focus-visible:outline-bd-focus"
                >
                  <TerminalIcon className="w-3 h-3 text-accent shrink-0" />
                  <span className="max-w-[110px] truncate">{tab.title}</span>
                  {tab.exited && <span className="text-[9px] text-tx-muted">({t("term.exited")})</span>}
                </button>
              )}
              <button
                type="button"
                aria-label={t("term.close")}
                onClick={(e) => {
                  e.stopPropagation();
                  closeTab(tab.id);
                }}
                className="opacity-60 hover:opacity-100 rounded p-0.5 hover:bg-hover cursor-pointer"
              >
                <X className="w-3 h-3" />
              </button>
            </div>
          );
        })}

        <Tooltip content={t("term.new")}>
          <button
            type="button"
            onClick={handleSpawn}
            className="p-1 rounded text-tx-secondary hover:bg-hover hover:text-tx-primary shrink-0"
            aria-label={t("term.new")}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </Tooltip>
      </div>

      {/* Xterm Instances */}
      <div className="relative flex-1 min-h-0">
        {tabs.map((tab) => (
          <XtermPane
            key={tab.id}
            terminalId={tab.id}
            active={visible && tab.id === activeTabId}
            themeKey={themeKey}
            fontKey={fontKey}
          />
        ))}
      </div>
    </div>
  );
};

const XtermPane: React.FC<{
  terminalId: string;
  active: boolean;
  themeKey: string;
  fontKey: string;
}> = ({ terminalId, active, themeKey, fontKey }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: readXtermFontFamily(),
      fontSize: 12,
      cursorBlink: true,
      theme: readXtermTheme(),
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        // Terminal output is untrusted (any CLI can print a link): only hand http(s) to the OS
        // opener, never custom protocol handlers (search-ms:, smb:, ...).
        if (!/^https?:\/\//i.test(uri)) return;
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

  // `themeKey` is only the trigger: data-theme/data-palette have already flipped, so tokens are current.
  useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = readXtermTheme();
    }
  }, [themeKey]);

  useEffect(() => {
    const el = hostRef.current;
    if (termRef.current) {
      termRef.current.options.fontFamily = readXtermFontFamily();
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitRef.current?.fit();
          api.terminalResize(terminalId, termRef.current.cols, termRef.current.rows).catch(() => {});
        } catch {
          // Ignore fit errors when panel is hidden.
        }
      }
    }
  }, [fontKey, terminalId]);

  useEffect(() => {
    if (!active) {
      termRef.current?.blur();
      return;
    }
    if (!fitRef.current || !termRef.current) return;
    const timer = window.setTimeout(() => {
      const el = hostRef.current;
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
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

function readXtermFontFamily() {
  return (
    getComputedStyle(document.documentElement).getPropertyValue("--ui-font-mono").trim() ||
    'Consolas, Menlo, monospace'
  );
}

// xterm paints to a canvas and needs concrete colours, so read the --ui-term-* tokens directly.
function readXtermTheme() {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  return {
    background: token("--ui-term-bg"),
    foreground: token("--ui-term-fg"),
    cursor: token("--ui-term-cursor"),
    selectionBackground: token("--ui-term-selection"),
  };
}
