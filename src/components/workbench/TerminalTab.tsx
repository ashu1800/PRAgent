import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Plus,
  X,
  Terminal as TerminalIcon,
  Eraser,
  Search,
  ChevronUp,
  ChevronDown,
  MessageSquarePlus,
  Minus,
} from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { openUrl } from "@tauri-apps/plugin-opener";
import "@xterm/xterm/css/xterm.css";

import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { readXtermThemeFromCss } from "@/lib/xtermTheme";
import { Tooltip } from "@/components/ui/Tooltip";
import { appendComposerReference } from "@/lib/composerDraft";
import { appToast } from "@/lib/toast";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";

const mountedTerminalPanes = new Set<string>();
const terminalInstances = new Map<string, { term: Terminal; fit: FitAddon }>();
const TERM_FONT_KEY = "pragent-terminal-font-size";

function loadTerminalFontSize(): number {
  if (typeof localStorage === "undefined") return 12;
  const raw = Number(localStorage.getItem(TERM_FONT_KEY));
  return Number.isFinite(raw) && raw >= 10 && raw <= 18 ? Math.round(raw) : 12;
}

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
  const [termFontSize, setTermFontSize] = useState<number>(loadTerminalFontSize);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const updateFontSize = (delta: number) => {
    setTermFontSize((prev) => {
      const next = Math.max(10, Math.min(18, prev + delta));
      try {
        localStorage.setItem(TERM_FONT_KEY, String(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const handleClearActive = () => {
    if (!activeTabId) return;
    terminalInstances.get(activeTabId)?.term.clear();
  };

  const handleQuoteOutput = () => {
    if (!activeTabId) return;
    const entry = terminalInstances.get(activeTabId);
    if (!entry) return;
    const { term } = entry;
    let snippet = term.getSelection().trim();
    if (!snippet) {
      const buf = term.buffer.active;
      const lines: string[] = [];
      for (let i = Math.max(0, buf.length - 60); i < buf.length; i += 1) {
        const line = buf.getLine(i)?.translateToString(true) ?? "";
        lines.push(line);
      }
      while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
      snippet = lines.slice(-35).join("\n").trim();
    }
    if (!snippet) {
      appToast.info(t("term.noOutputToQuote"));
      return;
    }
    const block = `\`\`\`text\n${snippet}\n\`\`\``;
    appendComposerReference(block);
    appToast.success(t("term.quotedOutput"));
  };

  const runSearch = (query: string, targetIdx: number) => {
    if (!activeTabId || !query) {
      setMatchCount(0);
      setSearchIndex(0);
      return;
    }
    const entry = terminalInstances.get(activeTabId);
    if (!entry) return;
    const { term } = entry;
    const buf = term.buffer.active;
    const needle = query.toLowerCase();
    const hits: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < buf.length; r += 1) {
      const text = buf.getLine(r)?.translateToString(true) ?? "";
      if (!text) continue;
      const lower = text.toLowerCase();
      let pos = 0;
      while (true) {
        const idx = lower.indexOf(needle, pos);
        if (idx === -1) break;
        hits.push({ row: r, col: idx });
        pos = idx + needle.length;
      }
    }
    setMatchCount(hits.length);
    if (hits.length === 0) {
      setSearchIndex(0);
      term.clearSelection();
      return;
    }
    const wrapped = ((targetIdx % hits.length) + hits.length) % hits.length;
    setSearchIndex(wrapped);
    const hit = hits[wrapped];
    term.scrollToLine(Math.max(0, hit.row - 3));
    term.select(hit.col, hit.row, query.length);
  };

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
        className="flex h-9 items-center gap-1 border-b-[0.5px] border-bd-divider bg-surface/45 px-2 overflow-x-auto shrink-0"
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
              className={`group flex h-7 items-center gap-1 rounded-[var(--ui-radius-pill)] px-2 text-[11.5px] shrink-0 transition-colors ${
                active
                  ? "bg-elevated text-tx-primary border-[0.5px] border-bd-strong/75 shadow-[0_1px_2px_rgba(0,0,0,0.06)]"
                  : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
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
            className="p-1 rounded text-tx-secondary hover:bg-hover hover:text-tx-primary shrink-0 cursor-pointer"
            aria-label={t("term.new")}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </Tooltip>

        <div className="ml-auto flex items-center gap-1 shrink-0 pl-1">
          <Tooltip content={t("term.quoteOutput")}>
            <button
              type="button"
              disabled={!activeTabId}
              onClick={handleQuoteOutput}
              aria-label={t("term.quoteOutput")}
              className="grid h-6 w-6 place-items-center rounded-md text-tx-secondary hover:bg-hover hover:text-accent disabled:opacity-35 cursor-pointer"
            >
              <MessageSquarePlus className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={t("term.searchPlaceholder")}>
            <button
              type="button"
              disabled={!activeTabId}
              onClick={() => {
                setSearchOpen((prev) => {
                  const next = !prev;
                  if (next) requestAnimationFrame(() => searchInputRef.current?.focus());
                  return next;
                });
              }}
              aria-label={t("term.searchPlaceholder")}
              aria-pressed={searchOpen}
              className={`grid h-6 w-6 place-items-center rounded-md transition-colors cursor-pointer disabled:opacity-35 ${
                searchOpen ? "bg-accent-subtle text-accent" : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
              }`}
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={t("term.clear")}>
            <button
              type="button"
              disabled={!activeTabId}
              onClick={handleClearActive}
              aria-label={t("term.clear")}
              className="grid h-6 w-6 place-items-center rounded-md text-tx-secondary hover:bg-hover hover:text-tx-primary disabled:opacity-35 cursor-pointer"
            >
              <Eraser className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <div className="ml-0.5 flex h-6 items-center rounded-md border-[0.5px] border-bd-strong/70 bg-canvas/80 px-0.5 text-[10.5px] font-mono text-tx-secondary">
            <Tooltip content={t("term.fontDecrease")}>
              <button
                type="button"
                onClick={() => updateFontSize(-1)}
                aria-label={t("term.fontDecrease")}
                className="p-0.5 hover:text-tx-primary cursor-pointer"
              >
                <Minus className="w-2.5 h-2.5" />
              </button>
            </Tooltip>
            <span className="px-1 tabular-nums">{termFontSize}</span>
            <Tooltip content={t("term.fontIncrease")}>
              <button
                type="button"
                onClick={() => updateFontSize(1)}
                aria-label={t("term.fontIncrease")}
                className="p-0.5 hover:text-tx-primary cursor-pointer"
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      {searchOpen && (
        <div className="flex items-center gap-1.5 border-b border-bd-subtle bg-surface/80 px-2.5 py-1 text-[11px] shrink-0">
          <Search className="w-3 h-3 text-tx-muted shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchText}
            onChange={(e) => {
              const v = e.target.value;
              setSearchText(v);
              runSearch(v, 0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runSearch(searchText, e.shiftKey ? searchIndex - 1 : searchIndex + 1);
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setSearchOpen(false);
              }
            }}
            placeholder={t("term.searchPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-tx-primary placeholder:text-tx-muted focus:outline-none"
          />
          {searchText && (
            <span className="font-mono text-[10px] text-tx-muted tabular-nums shrink-0">
              {matchCount > 0 ? `${searchIndex + 1}/${matchCount}` : t("term.searchNoMatch")}
            </span>
          )}
          <button
            type="button"
            disabled={matchCount === 0}
            onClick={() => runSearch(searchText, searchIndex - 1)}
            className="p-0.5 rounded text-tx-secondary hover:bg-hover disabled:opacity-35 cursor-pointer"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={matchCount === 0}
            onClick={() => runSearch(searchText, searchIndex + 1)}
            className="p-0.5 rounded text-tx-secondary hover:bg-hover disabled:opacity-35 cursor-pointer"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setSearchOpen(false)}
            aria-label={t("chat.dismiss")}
            className="p-0.5 rounded text-tx-muted hover:text-tx-primary cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Xterm Instances */}
      <div className="relative flex-1 min-h-0">
        {tabs.map((tab) => (
          <XtermPane
            key={tab.id}
            terminalId={tab.id}
            active={visible && tab.id === activeTabId}
            themeKey={themeKey}
            fontKey={fontKey}
            fontSize={termFontSize}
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
  fontSize: number;
}> = ({ terminalId, active, themeKey, fontKey, fontSize }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: readXtermFontFamily(),
      fontSize,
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
    terminalInstances.set(terminalId, { term, fit: fitAddon });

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
      terminalInstances.delete(terminalId);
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
      termRef.current.options.fontSize = fontSize;
      if (el && el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitRef.current?.fit();
          api.terminalResize(terminalId, termRef.current.cols, termRef.current.rows).catch(() => {});
        } catch {
          // Ignore fit errors when panel is hidden.
        }
      }
    }
  }, [fontKey, fontSize, terminalId]);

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
          // 终端可能在用户打开标签选择列表之后才就绪，不能抢走列表焦点。
          if (!document.activeElement?.closest('[role="listbox"]')) termRef.current.focus();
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
  return readXtermThemeFromCss();
}
