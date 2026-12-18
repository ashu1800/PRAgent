import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowUpLeft, Boxes, GitBranch, MessageSquare, Settings2, Sparkles, SquareTerminal, Target, Workflow } from "lucide-react";
import type { AutocompleteItem, CommandGroup } from "@/hooks/useComposerAutocomplete";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import { useI18n } from "@/lib/i18n";

const WIDTH = 520;
const HEIGHT = 376;
const GROUP_ICONS = {
  goals: Target,
  workflow: Workflow,
  sessions: GitBranch,
  tools: Settings2,
  plugins: Boxes,
  skills: Sparkles,
  prompts: MessageSquare,
} satisfies Record<CommandGroup, typeof Target>;

interface ComposerCommandMenuProps {
  anchor: RefObject<HTMLDivElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  listId: string;
  items: AutocompleteItem[];
  activeIndex: number;
  onSelect: (item: AutocompleteItem) => void;
}

export function ComposerCommandMenu({ anchor, panelRef, listId, items, activeIndex, onSelect }: ComposerCommandMenuProps) {
  const { t } = useI18n();
  const listRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const [position, setPosition] = useState<(AnchoredMenuStyle & { width: number }) | null>(null);

  useLayoutEffect(() => {
    const element = anchor.current;
    if (!element) return;
    const titleBar = element.ownerDocument.querySelector("[data-titlebar-chrome]");
    const sync = () => {
      const rect = element.getBoundingClientRect();
      const width = Math.min(WIDTH, rect.width, window.innerWidth - 16);
      const next = computeAnchoredMenuStyle(rect, {
        menuWidth: width, estimatedHeight: HEIGHT, align: "left", preferAbove: true, gap: 8,
        topInset: titleBar?.getBoundingClientRect().bottom, minHeight: 0,
      });
      next.maxHeight = Math.min(HEIGHT, next.maxHeight);
      setPosition((prev) => prev?.left === next.left && prev.top === next.top &&
        prev.bottom === next.bottom && prev.maxHeight === next.maxHeight && prev.width === width
        ? prev : { ...next, width });
    };
    const onScroll = (event: Event) => {
      if (!panelRef.current?.contains(event.target as Node)) sync();
    };
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    if (titleBar) observer.observe(titleBar);
    window.addEventListener("resize", sync);
    window.addEventListener("scroll", onScroll, true);
    sync();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [anchor, panelRef]);

  const positioned = position !== null;
  useLayoutEffect(() => {
    const list = listRef.current;
    const selected = selectedRef.current;
    if (!list || !selected) return;
    if (activeIndex === 0) {
      list.scrollTop = 0;
      return;
    }
    const top = selected.offsetTop;
    const bottom = top + selected.offsetHeight;
    // 只滚动指令列表，不移动输入框所在的会话。
    if (top <= list.scrollTop) list.scrollTop = top - 1;
    else if (bottom >= list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 1;
  }, [activeIndex, items, positioned, position?.maxHeight]);

  if (!position) return null;
  const groups = new Map<CommandGroup, { item: AutocompleteItem; index: number }[]>();
  items.forEach((item, index) => {
    const key = item.group ?? "tools";
    const group = groups.get(key) ?? [];
    group.push({ item, index });
    groups.set(key, group);
  });
  const title = t("composer.commandMenu.title");

  return createPortal(
    <div
      ref={panelRef}
      data-testid="composer-command-menu"
      className="pragent-animate-popover fixed z-40 flex flex-col overflow-hidden rounded-[var(--ui-radius-popover)] border border-bd-strong bg-elevated dsw-shadow-popover"
      style={position}
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-bd-subtle px-4 py-3">
        <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-subtle text-accent-ink">
          <SquareTerminal aria-hidden="true" className="size-4" strokeWidth={1.7} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-tx-primary">{title}</span>
        <span className="shrink-0 text-[12px] tabular-nums text-tx-secondary">{t("composer.commandMenu.count", { count: items.length })}</span>
      </div>
      <div ref={listRef} id={listId} role="listbox" aria-label={title} className="relative min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
        {Array.from(groups, ([key, group]) => {
          const label = t(`composer.commandMenu.${key}`);
          const Icon = GROUP_ICONS[key];
          return (
            <div key={key} role="group" aria-label={label} className="pt-1.5 [&+&]:mt-1.5 [&+&]:border-t [&+&]:border-bd-subtle">
              <div aria-hidden="true" className="flex items-center gap-2 px-3 pb-1.5 pt-1 text-[12px] font-medium text-tx-secondary">
                <Icon className="size-3.5" strokeWidth={1.65} />
                {label}
              </div>
              {group.map(({ item, index }) => {
                const active = index === activeIndex;
                const id = `${listId}-${item.id}`;
                return (
                  <button
                    key={item.id}
                    id={id}
                    ref={active ? selectedRef : undefined}
                    role="option"
                    aria-selected={active}
                    aria-labelledby={`${id}-label`}
                    aria-describedby={item.description ? `${id}-description` : undefined}
                    type="button"
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => onSelect(item)}
                    className={`pragent-command-option relative flex w-full cursor-pointer items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors ${active ? "bg-accent-subtle/65" : "hover:bg-hover"}`}
                  >
                    <span className="min-w-0 flex-1">
                      <span id={`${id}-label`} className={`block wrap-anywhere font-mono text-[13px] font-semibold leading-[18px] ${active ? "text-accent-ink" : "text-tx-primary"}`}>
                        {item.label}
                      </span>
                      {item.description && (
                        <span id={`${id}-description`} className="mt-0.5 block wrap-anywhere text-[12px] leading-[18px] text-tx-secondary">
                          {item.description}
                        </span>
                      )}
                    </span>
                    {active && <ArrowUpLeft aria-hidden="true" className="size-3.5 shrink-0 text-accent-ink" strokeWidth={1.7} />}
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-bd-subtle bg-surface px-3.5 py-2 text-[11px] text-tx-secondary">
        {([
          ["↑ ↓", "composer.commandMenu.navigate"],
          ["Enter", "composer.commandMenu.insert"],
          ["Esc", "composer.commandMenu.close"],
        ] as const).map(([keys, label]) => (
          <span key={label} className="inline-flex items-center gap-1.5">
            <kbd className="pragent-kbd inline-flex items-center justify-center rounded-[5px] border border-bd-strong/80 bg-elevated px-1.5 font-mono text-[11px] leading-[18px] text-tx-secondary">{keys}</kbd>
            {t(label)}
          </span>
        ))}
      </div>
    </div>,
    document.body,
  );
}
