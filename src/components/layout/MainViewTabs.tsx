import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import * as m from "motion/react-m";
import {
  Compass, FileDiff, FolderTree, MessageSquareText, Plus, Puzzle, Terminal, X,
} from "lucide-react";
import { Tooltip } from "@/components/ui/Tooltip";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { useI18n } from "@/lib/i18n";
import {
  isPluginToolTabId,
  listPluginToolTabs,
  pluginToolTabLabel,
} from "@/lib/plugins";
import { stripUserFileReferences } from "@/lib/userMessageLayout";
import { useMotionEnabled } from "@/lib/useMotionEnabled";
import { AnimatePresence } from "motion/react";
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
import { durations, easeOut, exitTransition, springs } from "@/lib/motionTokens";
import { usePluginStore } from "@/stores/usePluginStore";
import { MAIN_VIEWS, useAppStore, type MainView, type ToolMainView } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useTerminalStore } from "@/stores/useTerminalStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";

type BuiltinToolView = Exclude<(typeof MAIN_VIEWS)[number], "chat">;

const TOOL_ICONS: Record<BuiltinToolView, typeof Terminal> = {
  files: FolderTree,
  changes: FileDiff,
  terminal: Terminal,
  plan: Compass,
  plugins: Puzzle,
};

const EMPTY_TABS: ToolMainView[] = [];

interface ToolTabOption {
  id: ToolMainView;
  label: string;
  Icon: typeof Terminal;
  badge?: ReactNode;
}

function focusTab(view: MainView) {
  document.getElementById(`main-tab-${view}`)?.focus({ preventScroll: true });
}

interface MainViewTabsProps {
  title: string;
}

export function MainViewTabs({ title }: MainViewTabsProps) {
  const { t } = useI18n();
  const active = useAppStore((s) => s.activeMainView);
  const storedTabs = useAppStore((s) => s.toolTabsBySession[s.currentSessionId ?? ""]?.order) ?? EMPTY_TABS;
  const setView = useAppStore((s) => s.setActiveMainView);
  const closeToolTab = useAppStore((s) => s.closeToolTab);
  const moveToolTab = useAppStore((s) => s.moveToolTab);
  const reconcileToolTabs = useAppStore((s) => s.reconcileToolTabs);
  const plugins = usePluginStore((s) => s.plugins);
  const cwd = useWorkspaceStore((s) => normalizeWorkspacePathKey(s.cwd));
  const changes = useWorkspaceStore((s) => s.gitDiff?.files.length ?? 0);
  const terminals = useTerminalStore((s) => s.tabs.filter((tab) => !tab.exited && normalizeWorkspacePathKey(tab.cwd) === cwd).length);
  const planMode = useSessionStore((s) => s.current?.planMode ?? s.draftPlanMode);
  const running = useSessionStore((s) => s.isRunning && s.runningSessionId === s.current?.sessionId);
  const toolsRef = useRef<HTMLDivElement>(null);
  const press = useRef({ start: 0, moved: false });
  const motionEnabled = useMotionEnabled();
  const [drag, setDrag] = useState<{ from: number; to: number; offset: number; step: number } | null>(null);

  const pluginTabs = useMemo(() => listPluginToolTabs(plugins), [plugins]);
  const pluginTabById = useMemo(() => new Map(pluginTabs.map((tab) => [tab.id, tab])), [pluginTabs]);
  const tabs = useMemo(
    () =>
      storedTabs.filter(
        (view) =>
          (view as string) !== "chat" &&
          (isPluginToolTabId(view) ? pluginTabById.has(view) : MAIN_VIEWS.includes(view))
      ),
    [storedTabs, pluginTabById]
  );

  useEffect(() => {
    const valid = new Set<string>(MAIN_VIEWS.filter((view) => view !== "chat"));
    for (const tab of pluginTabs) valid.add(tab.id);
    reconcileToolTabs(valid);
  }, [active, pluginTabs, reconcileToolTabs]);

  useLayoutEffect(() => {
    const strip = toolsRef.current;
    if (!strip) return;
    // 按可用宽度平分整枚标签，避免窗口收窄时只露出相邻标签的关闭按钮。
    const minWidth = parseFloat(getComputedStyle(strip).getPropertyValue("--tab-min-width"));
    if (!Number.isFinite(minWidth) || minWidth <= 0) return;
    const selected = active === "chat" ? -1 : tabs.indexOf(active);
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (!width) return;
      const slots = Math.max(1, Math.floor(width / minWidth));
      if (slots >= tabs.length) {
        strip.style.removeProperty("--tab-slot-width");
        delete strip.dataset.tabCompact;
        return;
      }
      strip.style.setProperty("--tab-slot-width", `${100 / slots}%`);
      strip.dataset.tabCompact = "true";

      // 缩放后原有滚动位置可能落在标签中间。对齐最近的边界，同时保留选中项。
      const step = width / slots;
      let first = Math.round(strip.scrollLeft / step);
      if (selected >= 0) first = Math.min(selected, Math.max(first, selected - slots + 1));
      strip.scrollLeft = first * step;
    });
    observer.observe(strip);
    return () => observer.disconnect();
  }, [active, tabs]);

  const labelFor = (view: ToolMainView): string => {
    if (isPluginToolTabId(view)) {
      const tab = pluginTabById.get(view);
      return tab ? pluginToolTabLabel(tab.plugin, tab.panel) : view;
    }
    return t(`wb.tab.${view as BuiltinToolView}`);
  };

  const iconFor = (view: ToolMainView): typeof Terminal => {
    if (isPluginToolTabId(view)) {
      return Puzzle;
    }
    return TOOL_ICONS[view as BuiltinToolView];
  };

  const badge = (view: ToolMainView) => {
    const count = view === "changes" ? changes : view === "terminal" ? terminals : 0;
    if (count) {
      return (
        <span
          aria-hidden="true"
          data-count={count}
          className="pragent-tab-count px-1 font-mono tabular-nums after:content-[attr(data-count)]"
        />
      );
    }
    if (view === "plan" && planMode) return <span className="size-1.5 shrink-0 rounded-full bg-warning" title={t("mainView.planActive")} />;
  };

  const builtinOptions: ToolTabOption[] = MAIN_VIEWS
    .filter((view): view is BuiltinToolView => view !== "chat")
    .map((view) => ({
      id: view as ToolMainView,
      label: t(`wb.tab.${view}`),
      Icon: TOOL_ICONS[view],
      badge: badge(view as ToolMainView),
    }));
  const pluginOptions: ToolTabOption[] = pluginTabs.map((tab) => ({
    id: tab.id,
    label: pluginToolTabLabel(tab.plugin, tab.panel),
    Icon: Puzzle,
  }));
  const pluginsIndex = builtinOptions.findIndex((option) => option.id === "plugins");
  const allOptions = [...builtinOptions.slice(0, pluginsIndex), ...pluginOptions, ...builtinOptions.slice(pluginsIndex)];
  const availableOptions = allOptions.filter((option) => !tabs.includes(option.id));

  const close = (view: ToolMainView) => {
    closeToolTab(view);
    focusTab(useAppStore.getState().activeMainView);
  };

  const onTabKey = (event: KeyboardEvent, view: MainView) => {
    if (event.altKey || event.metaKey || event.ctrlKey) return;
    const views: MainView[] = ["chat", ...tabs];
    const { key } = event;
    if (key === "Delete" && view !== "chat") {
      close(view as ToolMainView);
    } else if (key === "Home" || key === "End" || key === "ArrowLeft" || key === "ArrowRight") {
      const step = key === "ArrowRight" ? 1 : -1;
      const index = key === "Home" ? 0 : key === "End" ? tabs.length : views.indexOf(view) + step;
      if (event.shiftKey) {
        const target = key === "Home" ? tabs[0] : views[index];
        if (view !== "chat" && target && target !== "chat" && target !== view) moveToolTab(view as ToolMainView, target as ToolMainView);
      } else {
        const target = views[(index + views.length) % views.length];
        setView(target);
        focusTab(target);
      }
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const tabProps = (view: MainView) => ({
    id: `main-tab-${view}`,
    role: "tab",
    "aria-controls": `main-view-${view}`,
    "aria-selected": active === view,
    tabIndex: active === view ? 0 : -1,
    onKeyDown: (event: KeyboardEvent) => onTabKey(event, view),
  });

  // 只移动工具标签的视觉位置，松手时才提交排序；取消拖动不改变顺序。
  const dragPosition = (event: PointerEvent<HTMLButtonElement>, from: number) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return null;
    const strip = toolsRef.current!;
    if (event.type === "pointermove") {
      const bounds = strip.getBoundingClientRect();
      if (event.clientX < bounds.left + 12) strip.scrollLeft -= 16;
      if (event.clientX > bounds.right - 12) strip.scrollLeft += 16;
    }
    const delta = event.clientX + strip.scrollLeft - press.current.start;
    if (!press.current.moved && Math.abs(delta) < 5) return null;
    press.current.moved = true;
    const widths = Array.from(strip.children, (child) => child.getBoundingClientRect().width);
    const step = widths[from];
    let minOffset = 0;
    for (let i = 0; i < from; i += 1) minOffset -= widths[i];
    let maxOffset = 0;
    for (let i = from + 1; i < widths.length; i += 1) maxOffset += widths[i];
    const offset = Math.max(minOffset, Math.min(maxOffset, delta));
    let to = from;
    if (offset > 0) {
      let remaining = offset;
      for (let i = from + 1; i < widths.length; i += 1) {
        if (remaining < widths[i] / 2) break;
        to = i;
        remaining -= widths[i];
      }
    } else if (offset < 0) {
      let remaining = -offset;
      for (let i = from - 1; i >= 0; i -= 1) {
        if (remaining < widths[i] / 2) break;
        to = i;
        remaining -= widths[i];
      }
    }
    return { from, to, offset, step };
  };

  // 非拖动标签由 Motion 弹簧补位，拖动标签的位移为 0 时长以保证跟手。
  const shiftX = (index: number) => {
    if (!drag) return 0;
    if (index === drag.from) return drag.offset;
    if (drag.from < index && index <= drag.to) return -drag.step;
    if (drag.to <= index && index < drag.from) return drag.step;
    return 0;
  };

  return (
    <div className="pragent-title-tabs flex h-full min-w-0 items-center" data-tauri-drag-region="false">
      <div className="flex h-full min-w-0 items-center gap-0.5">
        <div
          className="pragent-main-tab pragent-chat-tab"
          data-active={active === "chat" || undefined}
          data-running={running || undefined}
        >
          {/* 工具区独立滚动；只把标签归入 tablist。 */}
          <div
            role="tablist"
            aria-label={t("mainView.tabs")}
            aria-owns={tabs.length ? tabs.map((view) => `main-tab-${view}`).join(" ") : undefined}
            className="flex h-full min-w-0 flex-1 rounded-[inherit]"
          >
            <Tooltip content={stripUserFileReferences(title, "path")} side="bottom">
              <button
                type="button"
                {...tabProps("chat")}
                onClick={() => setView("chat")}
              >
                <MessageSquareText aria-hidden="true" className="shrink-0" strokeWidth={1.75} />
                <span className="pragent-chat-tab-label truncate">
                  <UserFileReferenceText text={title} onOpenFile={active === "chat" ? undefined : null} showPathTooltip={false} />
                </span>
              </button>
            </Tooltip>
          </div>
        </div>
        {tabs.length > 0 && (
          <div
            ref={toolsRef}
            className="pragent-tool-tabs no-scrollbar flex h-full items-center overflow-x-auto"
            onWheel={(event) => {
              if (!event.deltaX && !event.ctrlKey) event.currentTarget.scrollLeft += event.deltaY;
            }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {tabs.map((view, index) => {
                const Icon = iconFor(view);
                const label = labelFor(view);
                const closeLabel = t("mainView.closeTab", { view: label });
                const x = shiftX(index);
                const dragging = drag?.from === index;
                return (
                  <m.div
                    key={view}
                    layout={motionEnabled && !drag ? "position" : false}
                    initial={motionEnabled ? { opacity: 0, scale: 0.94 } : false}
                    animate={motionEnabled ? { opacity: 1, scale: 1, x } : { opacity: 1, scale: 1 }}
                    exit={motionEnabled ? { opacity: 0, scale: 0.94, transition: exitTransition } : undefined}
                    transition={dragging ? { duration: 0 } : { x: springs.snappy, opacity: { duration: durations.fast / 1000, ease: easeOut }, scale: springs.snappy }}
                    style={motionEnabled || x === 0 ? undefined : { transform: `translateX(${x}px)` }}
                    className="pragent-main-tab"
                    data-active={active === view || undefined}
                    data-dragging={dragging || undefined}
                  >
                  <Tooltip content={label} side="bottom" disabled={!!drag}>
                    <button
                      type="button"
                      {...tabProps(view)}
                      aria-label={label}
                      aria-keyshortcuts="Delete Shift+ArrowLeft Shift+ArrowRight Shift+Home Shift+End"
                      className="touch-none"
                      onClick={(event) => { if (!event.detail || !press.current.moved) setView(view); }}
                      onPointerDown={(event) => {
                        if (event.button !== 0 || !event.isPrimary) return;
                        press.current = { start: event.clientX + toolsRef.current!.scrollLeft, moved: false };
                        event.currentTarget.setPointerCapture(event.pointerId);
                      }}
                      onPointerMove={(event) => {
                        const position = dragPosition(event, index);
                        if (position) setDrag(position);
                      }}
                      onPointerUp={(event) => {
                        // 快速松手时上一帧拖动预览可能还没提交，以实际释放点为准。
                        const position = dragPosition(event, index);
                        if (position && index !== position.to) moveToolTab(view, tabs[position.to]);
                        setDrag(null);
                      }}
                      onLostPointerCapture={() => setDrag(null)}
                    >
                      <Icon className="size-[15px] shrink-0" strokeWidth={1.75} aria-hidden="true" />
                      <span className="truncate">{label}</span>
                      {badge(view)}
                    </button>
                  </Tooltip>
                  <Tooltip content={closeLabel} side="bottom" disabled={!!drag}>
                    <button type="button" tabIndex={-1} className="pragent-tab-action" aria-label={closeLabel} onClick={() => close(view)}>
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </Tooltip>
                </m.div>
              );
            })}
            </AnimatePresence>
          </div>
        )}
      </div>
      <AddTabButton options={availableOptions} activeView={active} />
    </div>
  );
}

function AddTabButton({ options, activeView }: { options: ToolTabOption[]; activeView: MainView }) {
  const { t } = useI18n();
  const setView = useAppStore((s) => s.setActiveMainView);
  const [highlighted, setHighlighted] = useState<ToolMainView | null>(null);
  const open = highlighted !== null && options.some((option) => option.id === highlighted);
  const { mounted: menuMounted, state: menuState } = useDelayedPresence(open);
  const lastHighlightedRef = useRef<ToolMainView | null>(highlighted);
  if (highlighted !== null) lastHighlightedRef.current = highlighted;
  const highlightedOption = highlighted ?? lastHighlightedRef.current;
  const activeOptionId =
    highlightedOption && options.some((option) => option.id === highlightedOption)
      ? highlightedOption
      : null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setHighlighted(null);
  }, [activeView]);

  useLayoutEffect(() => {
    if (open) listRef.current?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  const choose = (view: ToolMainView) => {
    setHighlighted(null);
    setView(view);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) focusTab(view);
    });
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    const { key } = event;
    if (!options.length) return;
    if (key === "ArrowDown" || key === "ArrowUp") {
      const index = open ? options.findIndex((option) => option.id === highlighted) : key === "ArrowDown" ? -1 : 0;
      const next = index + (key === "ArrowDown" ? 1 : -1);
      setHighlighted(options[(next + options.length) % options.length].id);
    } else if (open && (key === "Home" || key === "End")) {
      setHighlighted(options[key === "Home" ? 0 : options.length - 1].id);
    } else if (open && event.target !== triggerRef.current && (key === "Enter" || key === " ")) {
      if (highlighted) choose(highlighted);
    } else if (open && key === "Escape") {
      setHighlighted(null);
      triggerRef.current?.focus();
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div
      data-tauri-drag-region="false"
      className="relative ml-2 flex shrink-0 items-center"
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setHighlighted(null); }}
      onKeyDown={handleKeyDown}
    >
      <Tooltip content={t(options.length ? "mainView.addTab" : "mainView.allOpen")} side="bottom" disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={t("mainView.addTab")}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? "main-view-options" : undefined}
          disabled={!options.length}
          onClick={() => setHighlighted(open ? null : options[0]?.id ?? null)}
          className="pragent-tab-add disabled:cursor-default disabled:opacity-40"
        >
          <Plus
            className={`size-[17px] transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
              open ? "rotate-45" : ""
            }`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </button>
      </Tooltip>
      {menuMounted && (
        <div
          data-state={menuState}
          inert={!open || undefined}
          className="pragent-nav-menu pragent-animate-popover absolute right-0 top-full z-50 mt-[6px] flex flex-col text-tx-primary dsw-shadow-popover"
        >
          <div
            ref={listRef}
            id="main-view-options"
            data-tauri-drag-region="false"
            role="listbox"
            tabIndex={-1}
            aria-label={t("mainView.addTab")}
            aria-activedescendant={activeOptionId ? `main-option-${activeOptionId}` : undefined}
            className="min-h-0 overflow-y-auto overscroll-contain outline-none"
          >
            {options.map(({ id, label, Icon, badge }) => (
              <div
                key={id}
                id={`main-option-${id}`}
                role="option"
                aria-label={label}
                aria-selected={(highlighted ?? lastHighlightedRef.current) === id}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => setHighlighted(id)}
                onClick={() => choose(id)}
                className="flex h-[34px] cursor-pointer items-center gap-[9px] rounded-[8px] px-[10px] text-tx-secondary transition-colors aria-selected:bg-hover aria-selected:text-tx-primary"
              >
                <Icon className="size-4 shrink-0 text-tx-tertiary" strokeWidth={1.65} aria-hidden="true" />
                <span className="flex-1 truncate">{label}</span>
                {badge}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
