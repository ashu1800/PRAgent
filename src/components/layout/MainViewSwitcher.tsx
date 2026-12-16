import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Check, ChevronDown, Compass, FileDiff, FolderTree, Gauge, ListTodo,
  MessageSquareText, Puzzle, Terminal,
} from "lucide-react";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import { DEFAULT_HOTKEYS, MAIN_VIEWS, useAppStore, type MainView } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { Kbd } from "@/components/ui/Kbd";

const VIEW_ICONS = {
  chat: MessageSquareText,
  files: FolderTree,
  changes: FileDiff,
  terminal: Terminal,
  plan: Compass,
  tasks: ListTodo,
  context: Gauge,
  plugins: Puzzle,
} satisfies Record<MainView, typeof Terminal>;

export const MainViewSwitcher: React.FC = () => {
  const { t } = useI18n();
  const active = useAppStore((s) => s.activeMainView);
  const setView = useAppStore((s) => s.setActiveMainView);
  const shortcut = useAppStore((s) => s.hotkeys.toggleWorkbench ?? DEFAULT_HOTKEYS.toggleWorkbench);
  const cwd = useWorkspaceStore((s) => normalizeWorkspacePathKey(s.cwd));
  const changes = useWorkspaceStore((s) => s.gitDiff?.files.length ?? 0);
  const terminals = useTerminalStore((s) => s.tabs.filter((tab) => !tab.exited && normalizeWorkspacePathKey(tab.cwd) === cwd).length);
  const planMode = useSessionStore((s) => s.current?.planMode ?? s.draftPlanMode);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState<MainView>(active);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openedByHoverRef = useRef(false);
  const hoverCloseTimerRef = useRef<number | null>(null);
  const ActiveIcon = VIEW_ICONS[active];
  const combo = shortcut.replace(/\bMod\b/i, /mac|iphone|ipad/i.test(navigator.platform) ? "⌘" : "Ctrl");
  const returnHintParts = combo ? t("mainView.returnHint", { combo: "\u0000" }).split("\u0000") : [];

  useLayoutEffect(() => {
    if (!open) return;
    if (openedByHoverRef.current) return;
    listRef.current?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) openedByHoverRef.current = false;
  }, [open]);

  useEffect(() => () => {
    if (hoverCloseTimerRef.current !== null) window.clearTimeout(hoverCloseTimerRef.current);
  }, []);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  const clearHoverClose = () => {
    if (hoverCloseTimerRef.current !== null) {
      window.clearTimeout(hoverCloseTimerRef.current);
      hoverCloseTimerRef.current = null;
    }
  };
  const handleHoverEnter = () => {
    clearHoverClose();
    if (open) return;
    openedByHoverRef.current = true;
    setHighlighted(active);
    setOpen(true);
  };
  const handleHoverLeave = () => {
    clearHoverClose();
    hoverCloseTimerRef.current = window.setTimeout(() => {
      hoverCloseTimerRef.current = null;
      setOpen(false);
    }, 120);
  };
  const closeMenu = () => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  };
  const choose = (view: MainView) => {
    closeMenu();
    setView(view);
  };
  const handleKeyDown = (event: React.KeyboardEvent) => {
    const { key } = event;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const next = MAIN_VIEWS.indexOf(highlighted) + (key === "ArrowDown" ? 1 : -1);
      setHighlighted(open ? MAIN_VIEWS[(next + MAIN_VIEWS.length) % MAIN_VIEWS.length] : active);
      setOpen(true);
      if (open) listRef.current?.focus({ preventScroll: true });
    } else if (open && (key === "Home" || key === "End")) {
      setHighlighted(MAIN_VIEWS[key === "Home" ? 0 : MAIN_VIEWS.length - 1]);
    } else if (open && (key === "Enter" || key === " ")) {
      choose(highlighted);
    } else if (open && key === "Escape") {
      closeMenu();
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      ref={rootRef}
      data-tauri-drag-region="false"
      className="relative flex shrink-0 items-center gap-1 @min-[840px]:gap-2"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    >
      <div className="relative flex items-center" onMouseEnter={handleHoverEnter} onMouseLeave={handleHoverLeave}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`${t("mainView.switcher")}: ${t(`wb.tab.${active}`)}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? "main-view-options" : undefined}
          onClick={() => {
            clearHoverClose();
            setHighlighted(active);
            if (openedByHoverRef.current) {
              openedByHoverRef.current = false;
              setOpen(true);
              return;
            }
            setOpen(!open);
          }}
          onKeyDown={handleKeyDown}
          className="flex h-7 min-w-[78px] items-center justify-between gap-1.5 rounded-lg border border-bd-strong bg-surface/75 px-2 text-xs font-medium text-tx-primary transition-colors hover:bg-hover focus-visible:ring-1 focus-visible:ring-accent @min-[840px]:min-w-[92px]"
        >
          <ActiveIcon aria-hidden="true" className="size-3.5 shrink-0 text-accent" strokeWidth={1.65} />
          <span className="translate-y-px">{t(`wb.tab.${active}`)}</span>
          <ChevronDown aria-hidden="true" className={`size-3.5 text-tx-tertiary transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        {open && (
          <div className="absolute right-0 top-full z-50 pt-1.5">
            <div className="pragent-animate-popover w-[228px] rounded-xl border border-bd-strong bg-elevated p-1.5 text-[13px] text-tx-primary dsw-shadow-popover">
              <div
                ref={listRef}
                id="main-view-options"
                data-tauri-drag-region="false"
                role="listbox"
                tabIndex={-1}
                aria-label={t("mainView.switcher")}
                aria-activedescendant={`main-option-${highlighted}`}
                onKeyDown={handleKeyDown}
                className="outline-none"
              >
                {MAIN_VIEWS.map((view) => {
                  const Icon = VIEW_ICONS[view];
                  const selected = view === active;
                  const count = view === "changes" ? changes : view === "terminal" ? terminals : 0;
                  return (
                    <React.Fragment key={view}>
                      {(view === "files" || view === "plan" || view === "plugins") && <div aria-hidden="true" className="mx-1.5 my-1 h-px bg-bd-subtle" />}
                      <div
                        id={`main-option-${view}`}
                        role="option"
                        aria-label={t(`wb.tab.${view}`)}
                        aria-selected={selected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseMove={() => setHighlighted(view)}
                        onClick={() => choose(view)}
                        className={`flex h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 ${
                          selected ? "bg-accent-subtle font-medium text-tx-primary" : highlighted === view ? "bg-hover" : "text-tx-secondary"
                        }`}
                      >
                        <Icon className={`size-4 shrink-0 ${selected ? "text-accent" : "text-tx-tertiary"}`} strokeWidth={1.65} aria-hidden="true" />
                        <span className="flex-1">{t(`wb.tab.${view}`)}</span>
                        {count > 0 && (
                          <span className="rounded-[5px] bg-hover px-1.5 py-[1px] font-mono text-[10.5px] leading-tight tabular-nums text-tx-secondary">
                            {count}
                          </span>
                        )}
                        {view === "plan" && planMode && <span className="size-1.5 rounded-full bg-warning" title={t("mainView.planActive")} />}
                        {selected && <Check className="size-4 text-accent" aria-hidden="true" />}
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>
              {combo && (
                <div className="mt-1 flex items-center gap-1.5 border-t border-bd-subtle px-2.5 pb-0.5 pt-1.5 text-[11px] text-tx-muted">
                  {returnHintParts[0]?.trim() && <span>{returnHintParts[0].trim()}</span>}
                  <Kbd className="shrink-0">{combo}</Kbd>
                  {returnHintParts[1]?.trim() && <span className="truncate">{returnHintParts[1].trim()}</span>}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
