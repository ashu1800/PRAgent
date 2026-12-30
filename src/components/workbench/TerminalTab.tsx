import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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

import { appConfirm } from "@/components/ui/AppDialog";
import { useTerminalStore, type TerminalTabItem } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { WorkbenchState } from "./WorkbenchState";
import { readXtermThemeFromCss, watchXtermTheme } from "@/lib/xtermTheme";
import { Tooltip } from "@/components/ui/Tooltip";
import { appendComposerReference } from "@/lib/composerDraft";
import { reportTerminalInputFailure } from "@/lib/actionFeedback";
import { appToast } from "@/lib/toast";
import { api } from "@/lib/tauri";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { findTerminalMatchesInLine } from "@/lib/terminalSearch";

const mountedTerminalPanes = new Set<string>();
const terminalInstances = new Map<string, { term: Terminal; fit: FitAddon }>();
const TERM_FONT_KEY = "pragent-terminal-font-size";

function loadTerminalFontSize(): number {
  if (typeof localStorage === "undefined") return 13;
  const raw = Number(localStorage.getItem(TERM_FONT_KEY));
  return Number.isFinite(raw) && raw >= 10 && raw <= 18 ? Math.round(raw) : 13;
}

interface TerminalTabProps {
  visible: boolean;
}

export const TerminalTab: React.FC<TerminalTabProps> = ({ visible }) => {
  const cwd = useWorkspaceStore((s) => s.cwd);
  const preferLocalAnthropicFonts = useAppStore((s) => s.preferLocalAnthropicFonts);
  const fontFamilyMono = useAppStore((s) => s.fontFamilyMono);
  const fontKey = `${preferLocalAnthropicFonts}:${fontFamilyMono}`;
  const { t } = useI18n();
  const allTabs = useTerminalStore((s) => s.tabs);
  const cwdKey = normalizeWorkspacePathKey(cwd);
  const tabs = useMemo(() => allTabs.filter((tab) => normalizeWorkspacePathKey(tab.cwd) === cwdKey), [allTabs, cwdKey]);
  const activeTabId = useTerminalStore((s) => cwd && s.activeByCwd.get(cwdKey));
  const directoryRequest = useTerminalStore((s) => s.directoryRequest);
  const spawning = useTerminalStore((s) => s.spawning);
  const addTab = useTerminalStore((s) => s.addTab);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const renameTab = useTerminalStore((s) => s.renameTab);
  const closeTab = useTerminalStore((s) => s.closeTab);
  const markExited = useTerminalStore((s) => s.markExited);

  const autoSpawnedCwdRef = useRef<string | null>(null);
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");
  const [termFontSize, setTermFontSize] = useState<number>(loadTerminalFontSize);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [searchIndex, setSearchIndex] = useState(0);
  const [matchCount, setMatchCount] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchButtonRef = useRef<HTMLButtonElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const restoreFocusTabIdRef = useRef<string | null>(null);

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
    const hits: Array<{ row: number; col: number; length: number }> = [];
    for (let r = 0; r < buf.length; r += 1) {
      const text = buf.getLine(r)?.translateToString(true) ?? "";
      if (!text) continue;
      for (const match of findTerminalMatchesInLine(text, query)) {
        hits.push({ row: r, col: match.col, length: match.length });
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
    term.select(hit.col, hit.row, hit.length);
  };

  useEffect(() => {
    if (!searchOpen) return;
    const frame = requestAnimationFrame(() => runSearch(searchText, 0));
    return () => cancelAnimationFrame(frame);
    // Searching follows the active pane while keeping the query available across tabs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTabId, searchOpen, searchText]);

  // 标签独立滚动，切换或缩窗时让当前标题和关闭键一起留在视野内。
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!visible || !strip) return;
    const reveal = () => {
      const current = editInputRef.current?.parentElement ?? strip.querySelector('[aria-selected="true"]');
      current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [visible, activeTabId, editingTabId, tabs]);

  const dismissSearch = () => {
    setSearchOpen(false);
    searchButtonRef.current?.focus();
  };

  useEffect(() => {
    if (!editingTabId) return;
    const input = editInputRef.current;
    input?.focus();
    input?.select();
  }, [editingTabId]);

  useLayoutEffect(() => {
    if (editingTabId) return;
    const targetId = restoreFocusTabIdRef.current;
    if (!targetId) return;
    restoreFocusTabIdRef.current = null;
    const target = stripRef.current?.querySelector<HTMLButtonElement>(`[data-terminal-tab-id="${CSS.escape(targetId)}"]`);
    (target ?? stripRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]'))?.focus();
  }, [editingTabId]);

  const commitRename = (restoreFocus = false) => {
    if (!editingTabId) return;
    const next = editValue.trim();
    if (next) renameTab(editingTabId, next);
    if (restoreFocus) restoreFocusTabIdRef.current = editingTabId;
    setEditingTabId(null);
    setEditValue("");
  };

  const cancelRename = (restoreFocus = false) => {
    if (restoreFocus && editingTabId) restoreFocusTabIdRef.current = editingTabId;
    setEditingTabId(null);
    setEditValue("");
  };

  const handleSpawn = async (directory = "") => {
    const { projectCwd } = useWorkspaceStore.getState();
    const store = useTerminalStore.getState();
    if (!cwd || !store.beginSpawn(cwd, projectCwd || cwd)) return;
    try {
      let terminalId = "";
      const pendingChunks: string[] = [];
      let pendingExit: { exitCode?: number } | undefined;
      const deliver = (id: string, chunk: string) => {
        if (mountedTerminalPanes.has(id)) {
          window.dispatchEvent(new CustomEvent(`pty-data-${id}`, { detail: chunk }));
        } else {
          useTerminalStore.getState().appendPendingChunk(id, chunk);
        }
      };
      // 子目录只作为进程启动参数，标签仍由工作树管理，不向已有终端写入命令。
      const startDir = directory ? `${cwd.replace(/[\\/]+$/, "")}/${directory}` : cwd;
      const spawned = await api.terminalSpawn(startDir, 80, 24, (ev) => {
        if (ev.type === "data") {
          if (!terminalId) {
            pendingChunks.push(ev.chunk);
          } else {
            deliver(terminalId, ev.chunk);
          }
        } else if (ev.type === "exit") {
          if (!terminalId) {
            pendingExit = ev;
          } else {
            markExited(terminalId, ev.exitCode);
          }
        }
      });
      // 启动期间即使切换目录，进程仍归最初的项目和工作树。
      terminalId = spawned.terminalId;
      addTab({
        id: spawned.terminalId,
        title: directory ? `${spawned.shellName} · ${directory}` : spawned.shellName,
        shellName: spawned.shellName,
        cwd,
        projectCwd: projectCwd || cwd,
        exited: !!pendingExit,
        exitCode: pendingExit?.exitCode,
      });
      for (const chunk of pendingChunks) deliver(terminalId, chunk);
      pendingChunks.length = 0;
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    } finally {
      store.finishSpawn(cwd);
    }
  };

  const handleClose = async (tab: TerminalTabItem) => {
    if (!tab.exited && !await appConfirm({
      title: t("term.close"),
      message: t("term.closeConfirm", { name: tab.title }),
      confirmLabel: t("term.close"),
      destructive: true,
    })) return;
    try {
      await closeTab(tab.id);
    } catch (err) {
      appToast.error(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    if (!visible || !cwd) {
      autoSpawnedCwdRef.current = null;
      return;
    }
    if (directoryRequest) {
      if (normalizeWorkspacePathKey(directoryRequest.cwd) !== cwdKey) {
        // 其它工作区遗留的请求不劫持当前工作区。
        useTerminalStore.setState({ directoryRequest: null });
      } else if (!spawning.has(cwdKey)) {
        useTerminalStore.setState({ directoryRequest: null });
        autoSpawnedCwdRef.current = cwdKey;
        void handleSpawn(directoryRequest.directory);
        return;
      } else {
        // 当前工作区正在启动终端，等 spawning 清空后再消费目录请求，避免被 beginSpawn 拒绝后丢失。
        return;
      }
    }
    if (autoSpawnedCwdRef.current === cwdKey) return;
    autoSpawnedCwdRef.current = cwdKey;
    if (!tabs.length) void handleSpawn();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleSpawn closes over cwd only
  }, [visible, cwd, cwdKey, tabs.length, directoryRequest, spawning]);

  return (
    <div className="pragent-terminal flex h-full min-w-0 flex-col">
      {!cwd && <WorkbenchState className="h-full p-4">{t("term.openWs")}</WorkbenchState>}
      <div className="pragent-wb-bar pragent-term-bar" style={!cwd ? { display: "none" } : undefined}>
        <div
          ref={stripRef}
          className="pragent-term-strip no-scrollbar grid min-w-0 px-0.5 scroll-px-0.5 grid-flow-col auto-cols-max items-center gap-x-1 overflow-x-auto"
          onWheel={(e) => { if (!e.deltaX && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY; }}
        >
          {/* 关闭键和重命名输入框与标签同列，但不属于 tablist。 */}
          {tabs.some((tab) => tab.id !== editingTabId) && (
            <div role="tablist" aria-label={t("wb.tab.terminal")} className="contents">
              {tabs.map((tab, tabIdx) => tab.id === editingTabId ? null : (
                <button
                  ref={(el) => {
                    tabRefs.current[tabIdx] = el;
                  }}
                  key={tab.id}
                  data-terminal-tab-id={tab.id}
                  style={{ gridColumn: tabIdx + 1 }}
                  type="button"
                  role="tab"
                  title={tab.title}
                  aria-selected={tab.id === activeTabId}
                  tabIndex={tab.id === activeTabId ? 0 : -1}
                  onDoubleClick={() => {
                    setEditingTabId(tab.id);
                    setEditValue(tab.title);
                  }}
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
                  className="pragent-term-tab"
                >
                  <TerminalIcon className="size-[15px] shrink-0" aria-hidden="true" />
                  <span className="truncate">{tab.title}</span>
                  {tab.exited && <span className="shrink-0 text-[11px] text-tx-secondary">{t("term.exited")}</span>}
                </button>
              ))}
            </div>
          )}
          {tabs.map((tab, tabIdx) => (
            <React.Fragment key={tab.id}>
              {editingTabId === tab.id && (
                <div className="pragent-term-tab" style={{ gridColumn: tabIdx + 1 }}>
                  <TerminalIcon className="size-[15px] shrink-0 text-accent-ink" aria-hidden="true" />
                  <input
                    ref={editInputRef}
                    type="text"
                    value={editValue}
                    aria-label={t("term.rename")}
                    onChange={(e) => setEditValue(e.target.value)}
                    onBlur={() => commitRename()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter" || e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.key === "Enter") commitRename(true);
                        else cancelRename(true);
                      }
                    }}
                    className="h-[26px] min-w-0 w-[116px] bg-canvas px-[6px] text-tx-primary"
                  />
                </div>
              )}
              <button
                type="button"
                style={{ gridColumn: tabIdx + 1 }}
                aria-label={t("term.close")}
                aria-description={tab.title}
                onClick={() => void handleClose(tab)}
                className="pragent-wb-icon pragent-term-close row-start-1 mr-[3px] justify-self-end"
              >
                <X aria-hidden="true" />
              </button>
            </React.Fragment>
          ))}
        </div>

        <Tooltip content={t("term.new")}>
          <button
            type="button"
            onClick={() => void handleSpawn()}
            className="pragent-wb-icon"
            aria-label={t("term.new")}
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </Tooltip>

        <div className="pragent-term-actions ml-auto flex shrink-0 items-center gap-[2px]">
          <Tooltip content={t("term.quoteOutput")}>
            <button
              type="button"
              disabled={!activeTabId}
              onClick={handleQuoteOutput}
              aria-label={t("term.quoteOutput")}
              className="pragent-wb-icon"
            >
              <MessageSquarePlus className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <Tooltip content={t("term.searchPlaceholder")}>
            <button
              type="button"
              ref={searchButtonRef}
              disabled={!activeTabId}
              onClick={() => {
                setSearchOpen(!searchOpen);
                if (!searchOpen) requestAnimationFrame(() => searchInputRef.current?.focus());
              }}
              aria-label={t("term.searchPlaceholder")}
              aria-pressed={searchOpen}
              className="pragent-wb-icon"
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
              className="pragent-wb-icon"
            >
              <Eraser className="w-3.5 h-3.5" />
            </button>
          </Tooltip>
          <div className="pragent-term-size ml-2 flex h-[28px] items-center border border-bd-strong bg-canvas font-mono text-[12px] text-tx-primary">
            <Tooltip content={t("term.fontDecrease")}>
              <button
                type="button"
                onClick={() => updateFontSize(-1)}
                aria-label={t("term.fontDecrease")}
                className="pragent-wb-icon"
                disabled={termFontSize === 10}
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
                className="pragent-wb-icon"
                disabled={termFontSize === 18}
              >
                <Plus className="w-2.5 h-2.5" />
              </button>
            </Tooltip>
          </div>
        </div>
      </div>

      {searchOpen && (
        <div className="pragent-term-search flex shrink-0 items-center gap-[2px] border-b border-bd-subtle bg-surface px-[10px] py-[6px] text-[12px]">
          <div className="pragent-search-field mr-1 flex-1">
            <Search aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  runSearch(searchText, e.shiftKey ? searchIndex - 1 : searchIndex + 1);
                } else if (e.key === "Escape") {
                  e.stopPropagation();
                  dismissSearch();
                }
              }}
              aria-label={t("term.searchPlaceholder")}
              placeholder={t("term.searchPlaceholder")}
            />
            {searchText && (
              <span role="status" className={matchCount > 0 ? "font-mono tabular-nums" : "text-tx-secondary"}>
                {matchCount > 0 ? `${searchIndex + 1}/${matchCount}` : t("term.searchNoMatch")}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={matchCount === 0}
            aria-label={t("chat.findPrev")}
            onClick={() => runSearch(searchText, searchIndex - 1)}
            className="pragent-wb-icon"
          >
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            disabled={matchCount === 0}
            aria-label={t("chat.findNext")}
            onClick={() => runSearch(searchText, searchIndex + 1)}
            className="pragent-wb-icon"
          >
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={dismissSearch}
            aria-label={t("chat.dismiss")}
            className="pragent-wb-icon"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 工作区切换只隐藏画布，保留输出和滚动位置。 */}
      <div className="relative flex-1 min-h-0">
        {allTabs.map((tab) => (
          <XtermPane
            key={tab.id}
            terminalId={tab.id}
            active={visible && tab.id === activeTabId}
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
  fontKey: string;
  fontSize: number;
}> = ({ terminalId, active, fontKey, fontSize }) => {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const term = new Terminal({
      fontFamily: readXtermFontFamily(),
      fontSize,
      lineHeight: 1.2,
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
    termRef.current = term;
    fitRef.current = fitAddon;

    const onDataDisp = term.onData((data) => {
      api.terminalWrite(terminalId, data).catch(reportTerminalInputFailure);
    });

    const onPtyChunk = (e: Event) => {
      const ce = e as CustomEvent<string>;
      term.write(ce.detail);
    };
    // StrictMode 会立即清理首次挂载。仅由保留下来的实例启动渲染、消费启动输出。
    queueMicrotask(() => {
      if (termRef.current !== term) return;
      term.open(el);
      if (el.clientWidth && el.clientHeight) fitAddon.fit();
      terminalInstances.set(terminalId, { term, fit: fitAddon });
      window.addEventListener(`pty-data-${terminalId}`, onPtyChunk);
      mountedTerminalPanes.add(terminalId);
      for (const chunk of useTerminalStore.getState().consumePendingChunks(terminalId)) {
        term.write(chunk);
      }
    });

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
      termRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalId]);

  useEffect(() => watchXtermTheme(() => {
    if (termRef.current) termRef.current.options.theme = readXtermTheme();
  }), []);

  useEffect(() => {
    const el = hostRef.current;
    if (termRef.current) {
      termRef.current.options.fontFamily = readXtermFontFamily();
      termRef.current.options.fontSize = fontSize;
      if (termRef.current.element && el && el.clientWidth > 0 && el.clientHeight > 0) {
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
          // 延迟就绪时保留菜单、搜索、重命名及键盘切换标签的焦点。
          const keepFocus = document.activeElement?.closest(
            '[role="listbox"], .pragent-term-search, .pragent-term-strip input, .pragent-term-tab:focus-visible'
          );
          if (!keepFocus) termRef.current.focus();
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
      className={`absolute inset-x-[12px] inset-y-[10px] ${active ? "block" : "hidden"}`}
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
  const theme = readXtermThemeFromCss();
  // 搜索或划选带 ANSI 颜色的输出时，使用本主题正文色搭配选区底色。
  return { ...theme, selectionForeground: theme.foreground };
}
