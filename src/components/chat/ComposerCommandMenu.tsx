import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ArrowUpLeft } from "lucide-react";
import type { AutocompleteItem } from "@/hooks/useComposerAutocomplete";
import { computeAnchoredMenuStyle, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import { useI18n } from "@/lib/i18n";

const WIDTH = 520;
const HEIGHT = 312;

function stripParentheticals(text: string): string {
  let prev = text;
  while (true) {
    const next = prev.replace(/\s*[（(][^（）()]*[）)]/g, "");
    if (next === prev) break;
    prev = next;
  }
  const cleaned = prev.replace(/\s{2,}/g, " ").replace(/^[·•\-—,\s]+|[·•\-—,\s]+$/g, "").trim();
  return cleaned || text.trim();
}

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
    // 只滚动指令列表，不移动输入框所在的会话，留出与 p-1.5 一致的 6px 边距。
    if (top < list.scrollTop + 6) list.scrollTop = Math.max(0, top - 6);
    else if (bottom > list.scrollTop + list.clientHeight - 6) list.scrollTop = bottom - list.clientHeight + 6;
  }, [activeIndex, items, positioned, position?.maxHeight]);

  if (!position) return null;
  const title = t("composer.commandMenu.title");

  return createPortal(
    <div
      ref={panelRef}
      data-testid="composer-command-menu"
      className="pragent-command-menu pragent-animate-popover fixed z-40 flex flex-col overflow-hidden dsw-shadow-popover"
      style={position}
    >
      <div
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label={title}
        className="relative min-h-0 overflow-y-auto overscroll-contain p-1.5"
      >
        {items.map((item, index) => {
          const active = index === activeIndex;
          const id = `${listId}-${item.id}`;
          const description = item.description ? stripParentheticals(item.description) : "";
          return (
            <button
              key={item.id}
              id={id}
              ref={active ? selectedRef : undefined}
              role="option"
              aria-selected={active}
              aria-labelledby={`${id}-label`}
              aria-describedby={description ? `${id}-description` : undefined}
              type="button"
              tabIndex={-1}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onSelect(item)}
              className="pragent-command-option relative flex h-[28px] min-h-[28px] w-full cursor-pointer items-center gap-2.5 px-2.5 text-left"
            >
              <span id={`${id}-label`} className="max-w-[52%] shrink-0 truncate font-mono text-[12.5px] font-semibold leading-[20px]">
                {item.label}
              </span>
              {description && (
                <span
                  id={`${id}-description`}
                  title={description}
                  className="min-w-0 flex-1 truncate text-[12px] leading-[20px] text-tx-secondary"
                >
                  {description}
                </span>
              )}
              {active && <ArrowUpLeft aria-hidden="true" className="size-3 shrink-0 text-accent-ink" strokeWidth={1.75} />}
            </button>
          );
        })}
      </div>
    </div>,
    document.body,
  );
}
