import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { MenuPortal, MenuSurface } from "@/components/ui/MenuSurface";
import { Check, ChevronDown } from "lucide-react";
import { computeAnchoredMenuStyle } from "@/lib/floatingMenu";

/**
 * Styled dropdown that replaces the native `<select>` popup.
 *
 * Children stay plain `<option>` / `<optgroup>` elements, so a call site only swaps the tag
 * and receives the picked value directly instead of a change event. The popup is portalled so
 * scroll containers and dialogs cannot clip it, and it follows the trigger while the page
 * scrolls.
 *
 * Accessibility mirrors the ARIA combobox pattern already used by the reasoning-level picker:
 * a `combobox` trigger, a portalled `listbox`, real focus moving across `option` rows, and
 * Escape closing only the popup.
 */

interface ParsedOption {
  value: string;
  label: React.ReactNode;
  /** Plain-text label, used for the trigger tooltip and type-ahead. */
  text: string;
  disabled: boolean;
}

type ParsedEntry =
  | { kind: "option"; option: ParsedOption }
  | { kind: "group"; label: string; options: ParsedOption[] };

interface MenuPosition {
  top?: number;
  bottom?: number;
  left: number;
  maxHeight: number;
  minWidth: number;
  maxWidth: number;
}

const MENU_MAX_HEIGHT = 288;
const OPTION_ROW_HEIGHT = 32;
const GROUP_HEADER_HEIGHT = 24;

function plainText(node: React.ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  if (React.isValidElement(node)) {
    return plainText((node.props as { children?: React.ReactNode }).children);
  }
  return "";
}

function parseOption(element: React.ReactElement): ParsedOption {
  const props = element.props as {
    value?: unknown;
    children?: React.ReactNode;
    disabled?: boolean;
  };
  return {
    value: String(props.value ?? ""),
    label: props.children,
    text: plainText(props.children),
    disabled: Boolean(props.disabled),
  };
}

function parseChildren(children: React.ReactNode): ParsedEntry[] {
  const entries: ParsedEntry[] = [];
  for (const child of React.Children.toArray(children)) {
    if (!React.isValidElement(child)) continue;
    if (child.type === "option") {
      entries.push({ kind: "option", option: parseOption(child) });
      continue;
    }
    if (child.type === "optgroup") {
      const props = child.props as { label?: string; children?: React.ReactNode };
      const options: ParsedOption[] = [];
      for (const nested of React.Children.toArray(props.children)) {
        if (React.isValidElement(nested) && nested.type === "option") {
          options.push(parseOption(nested));
        }
      }
      entries.push({ kind: "group", label: String(props.label ?? ""), options });
    }
  }
  return entries;
}

export interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  /** `<option>` / `<optgroup>` elements, exactly as a native `<select>` would take them. */
  children: React.ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  id?: string;
  /** Trigger classes: size, border, background and typography of the closed control. */
  className?: string;
  /** Extra classes for every popup row (e.g. `font-mono` for code-like choices). */
  optionClassName?: string;
  /** Shown when `value` matches no option; defaults to the raw value. */
  placeholder?: string;
}

export const Select: React.FC<SelectProps> = ({
  value,
  onChange,
  children,
  ariaLabel,
  disabled = false,
  id,
  className = "",
  optionClassName = "",
  placeholder,
}) => {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const typeaheadRef = useRef({ buffer: "", timer: 0 });
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<MenuPosition | null>(null);

  const entries = useMemo(() => parseChildren(children), [children]);
  const options = useMemo(
    () => entries.flatMap((entry) => (entry.kind === "option" ? [entry.option] : entry.options)),
    [entries]
  );
  const groupCount = useMemo(
    () => entries.filter((entry) => entry.kind === "group").length,
    [entries]
  );
  const selected = options.find((option) => option.value === value);
  const interactive = !disabled && options.length > 0;

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) {
      setOpen(false);
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const estimatedHeight = Math.min(
      MENU_MAX_HEIGHT,
      options.length * OPTION_ROW_HEIGHT + groupCount * GROUP_HEADER_HEIGHT + 12
    );
    const menuWidth = Math.min(Math.max(rect.width, 128), viewportWidth - 16);
    const anchored = computeAnchoredMenuStyle(rect, {
      menuWidth,
      estimatedHeight,
      align: "left",
      gap: 4,
      minHeight: 0,
    });
    // Never wider than the room left of the viewport edge, even when the trigger itself overflows.
    const available = Math.max(0, viewportWidth - anchored.left - 8);
    setPosition({
      ...anchored,
      maxHeight: Math.min(MENU_MAX_HEIGHT, anchored.maxHeight),
      minWidth: Math.min(rect.width, 128, available),
      maxWidth: Math.min(Math.max(rect.width, Math.min(420, available)), available),
    });
  }, [groupCount, options.length]);

  const openMenu = () => {
    if (!interactive) return;
    syncPosition();
    setOpen(true);
  };

  const closeMenu = (focusTrigger: boolean) => {
    setOpen(false);
    if (focusTrigger) triggerRef.current?.focus();
  };

  const choose = (option: ParsedOption) => {
    if (option.disabled) return;
    closeMenu(true);
    // A native select only fires change when the value actually changes.
    if (option.value !== value) onChange(option.value);
  };

  const enabledRows = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>(
        '[role="option"]:not([aria-disabled="true"])'
      ) ?? []
    );

  const focusRow = (row: HTMLElement | undefined) => {
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  };

  const moveFocus = (delta: number | "home" | "end") => {
    const rows = enabledRows();
    if (rows.length === 0) return;
    const index = rows.indexOf(document.activeElement as HTMLElement);
    const next =
      delta === "home"
        ? 0
        : delta === "end"
          ? rows.length - 1
          : Math.max(0, Math.min(rows.length - 1, index < 0 ? 0 : index + delta));
    focusRow(rows[next]);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    // Keep the popup glued to its trigger; throttle with rAF and dismiss if trigger leaves viewport.
    let scrollRaf = 0;
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      if (scrollRaf) return;
      scrollRaf = window.requestAnimationFrame(() => {
        scrollRaf = 0;
        const rect = triggerRef.current?.getBoundingClientRect();
        if (!rect || rect.bottom < 0 || rect.top > window.innerHeight) {
          setOpen(false);
          return;
        }
        syncPosition();
      });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Close only the popup: a dialog underneath must stay open.
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      closeMenu(true);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", syncPosition);
    return () => {
      window.cancelAnimationFrame(scrollRaf);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", syncPosition);
    };
  }, [open, syncPosition]);

  // Focus the selected row (or the first enabled one) so keyboard users continue from there.
  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (!menu) return;
    const row =
      menu.querySelector<HTMLElement>(
        '[role="option"][aria-selected="true"]:not([aria-disabled="true"])'
      ) ?? menu.querySelector<HTMLElement>('[role="option"]:not([aria-disabled="true"])');
    focusRow(row ?? undefined);
  }, [open]);

  useEffect(() => {
    return () => window.clearTimeout(typeaheadRef.current.timer);
  }, []);

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const key = event.key;
    if (key === "ArrowDown") {
      event.preventDefault();
      moveFocus(1);
    } else if (key === "ArrowUp") {
      event.preventDefault();
      moveFocus(-1);
    } else if (key === "Home") {
      event.preventDefault();
      moveFocus("home");
    } else if (key === "End") {
      event.preventDefault();
      moveFocus("end");
    } else if (key === "Tab") {
      // Close first so the trigger regains focus, then replay the Tab from the trigger: a dialog
      // focus trap listens on its container and cannot see a keydown raised inside the portal.
      // The original keydown stops here so it no longer bubbles to window-level hotkey listeners,
      // which would otherwise see the real Tab and the replayed one.
      event.stopPropagation();
      closeMenu(true);
      const trigger = triggerRef.current;
      if (trigger) {
        trigger.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            shiftKey: event.shiftKey,
            bubbles: true,
            cancelable: true,
          })
        );
        // The trap wrapped focus itself; stop the browser from tabbing on from there.
        if (document.activeElement !== trigger) event.preventDefault();
      }
    } else if (key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const state = typeaheadRef.current;
      const buffer = state.buffer + key.toLowerCase();
      window.clearTimeout(state.timer);
      state.timer = window.setTimeout(() => {
        state.buffer = "";
      }, 500);
      state.buffer = buffer;
      const match = enabledRows().find((row) =>
        (row.getAttribute("data-text") ?? "").toLowerCase().startsWith(buffer)
      );
      if (match) {
        event.preventDefault();
        focusRow(match);
      }
    }
  };

  const renderOption = (option: ParsedOption) => {
    const isSelected = option.value === value;
    return (
      <button
        key={option.value}
        type="button"
        role="option"
        aria-selected={isSelected}
        disabled={option.disabled}
        aria-disabled={option.disabled || undefined}
        tabIndex={-1}
        data-value={option.value}
        data-text={option.text}
        onClick={() => choose(option)}
        className={`flex min-h-[32px] w-full items-center justify-between gap-3 px-2.5 py-1.5 text-left text-[13px] ${
          isSelected ? "font-medium text-accent-ink" : "text-tx-primary"
        } ${
          option.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer"
        } ${optionClassName}`}
      >
        <span className="min-w-0 flex-1 truncate">{option.label}</span>
        {isSelected && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
      </button>
    );
  };

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-label={ariaLabel}
        data-value={value}
        disabled={!interactive}
        title={selected?.text || undefined}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            openMenu();
          }
        }}
        className={`pragent-select-trigger text-left cursor-pointer disabled:cursor-not-allowed ${className}`}
      >
        <span className="flex w-full min-w-0 items-center justify-between gap-2">
          <span
            className={`min-w-0 flex-1 truncate ${selected ? "" : "text-tx-muted"}`}
          >
            {selected ? selected.label : (placeholder ?? value)}
          </span>
          <ChevronDown
            className={`size-3.5 shrink-0 text-tx-muted transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-snap)] ${
              open ? "rotate-180" : ""
            }`}
            aria-hidden="true"
          />
        </span>
      </button>
      <MenuPortal>
        {open && position && (
          <MenuSurface
            above={position.bottom !== undefined}
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            onKeyDown={onMenuKeyDown}
            style={{
              top: position.top,
              bottom: position.bottom,
              left: position.left,
              maxHeight: position.maxHeight,
              minWidth: position.minWidth,
              maxWidth: position.maxWidth,
            }}
            data-side={position.bottom !== undefined ? "above" : "below"}
            className="pragent-select-menu fixed z-[115] overflow-y-auto overscroll-contain p-1 dsw-shadow-popover"
          >
            {entries.map((entry, index) =>
              entry.kind === "option" ? (
                renderOption(entry.option)
              ) : (
                <div key={`${entry.label}-${index}`} role="group" aria-label={entry.label}>
                  <div className="px-2.5 pb-1 pt-1.5 text-[12px] font-medium text-tx-secondary select-none">
                    {entry.label}
                  </div>
                  {entry.options.map(renderOption)}
                </div>
              )
            )}
          </MenuSurface>
        )}
      </MenuPortal>
    </>
  );
};
