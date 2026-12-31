import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Plus, Trash2 } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { availableReasoningLevels, nextReasoningLevel } from "@/lib/modelPresets";
import type { ReasoningLevelOption } from "@/types/ipc";

const fieldClass = "min-w-0 w-full rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1.5 text-[12px] text-tx-primary focus:outline-none focus:border-bd-focus";

interface LevelPickerProps {
  value: string;
  configured: readonly ReasoningLevelOption[];
  ariaLabel: string;
  onChange: (level: string) => void;
}

/**
 * Custom effort dropdown. Configured tiers are omitted (not shown as disabled), the menu
 * opens/closes immediately, and it is portalled so a settings scroll container cannot clip it.
 */
function LevelPicker({ value, configured, ariaLabel, onChange }: LevelPickerProps) {
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{
    left: number;
    width: number;
    top?: number;
    bottom?: number;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const options = availableReasoningLevels(configured, value);
  const current = value.toLowerCase();

  const syncPosition = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) {
      setOpen(false);
      return;
    }
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 200 && rect.top > 220;
    setPosition({
      left: rect.left,
      width: Math.max(rect.width, 132),
      ...(openUp ? { bottom: window.innerHeight - rect.top + 4 } : { top: rect.bottom + 4 }),
    });
  };

  const openMenu = () => {
    syncPosition();
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close();
    };
    // Keep the menu glued to its trigger instead of dismissing it while the
    // settings panel scrolls (focusing an option can itself scroll a container).
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      syncPosition();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", syncPosition);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", syncPosition);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
    const target =
      menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? items?.[0];
    target?.focus();
  }, [open]);

  const moveFocus = (delta: number | "home" | "end") => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? []);
    if (items.length === 0) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next =
      delta === "home"
        ? 0
        : delta === "end"
          ? items.length - 1
          : Math.max(0, Math.min(items.length - 1, index + delta));
    items[next]?.focus();
  };

  return (
    <div className="relative min-w-0">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-value={current}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) openMenu();
          }
        }}
        className={`${fieldClass} flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:border-bd-strong`}
      >
        <span className="truncate">{value}</span>
        <ChevronDown
          className={`size-3.5 shrink-0 text-tx-muted transition-transform duration-150 ${
            open ? "rotate-180" : ""
          }`}
          aria-hidden="true"
        />
      </button>
      {open &&
        position &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="listbox"
            aria-label={ariaLabel}
            style={{
              left: position.left,
              width: position.width,
              top: position.top,
              bottom: position.bottom,
            }}
            className="pragent-animate-popover fixed z-[80] max-h-60 overflow-y-auto overscroll-contain rounded-lg border border-bd-subtle bg-elevated p-1 shadow-[0_12px_32px_rgba(0,0,0,0.28)]"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveFocus(1);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                moveFocus(-1);
              } else if (event.key === "Home") {
                event.preventDefault();
                moveFocus("home");
              } else if (event.key === "End") {
                event.preventDefault();
                moveFocus("end");
              } else if (event.key === "Tab") {
                setOpen(false);
                triggerRef.current?.focus();
              }
            }}
          >
            {options.map((level) => {
              const selected = level === current;
              return (
                <button
                  key={level}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={-1}
                  onClick={() => {
                    onChange(level);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors cursor-pointer ${
                    selected
                      ? "bg-accent-subtle text-accent"
                      : "text-tx-primary hover:bg-hover focus-visible:bg-hover"
                  }`}
                >
                  <span>{level}</span>
                  {selected && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
}

export function ReasoningLevelsEditor({ levels, onChange }: {
  levels: ReasoningLevelOption[];
  onChange: (levels: ReasoningLevelOption[]) => void;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<number | null>(null);
  const [apiDrafts, setApiDrafts] = useState<Record<number, string>>({});
  const nextLevel = nextReasoningLevel(levels);
  const update = (index: number, patch: Partial<ReasoningLevelOption>) =>
    onChange(levels.map((item, i) => i === index ? { ...item, ...patch } : item));

  return (
    <div className="space-y-1.5 pt-1">
      <div className="px-0.5 text-[11px] text-tx-secondary">{t("models.reasoningLevelCol")}</div>
      {levels.map((item, index) => {
        const value = item.apiValue.trim();
        const override = value !== item.level ? value : "";
        const isEditing = editing === index;
        const apiLabel = t("models.reasoningApiCol", { level: item.level });

        return (
          <div key={item.level} className="space-y-1.5">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2">
              <LevelPicker
                value={item.level}
                configured={levels}
                ariaLabel={t("models.reasoningLevelCol") + ` ${index + 1}`}
                onChange={(level) => {
                  setEditing(null);
                  setApiDrafts({});
                  update(index, { level, apiValue: value === item.level ? level : item.apiValue });
                }}
              />
              <button
                type="button"
                title={override ? `${apiLabel}: ${override}` : apiLabel}
                aria-label={apiLabel}
                aria-expanded={isEditing}
                onClick={() => {
                  setApiDrafts((prev) => {
                    const next = { ...prev };
                    delete next[index];
                    return next;
                  });
                  setEditing(isEditing ? null : index);
                }}
                className="flex min-w-0 items-center gap-1 rounded-md px-2 py-1.5 text-[11px] text-tx-secondary hover:bg-hover hover:text-tx-primary aria-expanded:bg-hover cursor-pointer"
              >
                API
                {override && <span className="max-w-24 truncate font-mono text-tx-primary">→ {override}</span>}
              </button>
              <button
                type="button"
                aria-label={t("models.removeLevelBtn", { level: item.level })}
                onClick={() => {
                  setEditing(null);
                  setApiDrafts({});
                  onChange(levels.filter((_, i) => i !== index));
                }}
                className="rounded-md p-1.5 text-tx-muted hover:bg-danger-bg hover:text-danger cursor-pointer"
              >
                <Trash2 className="size-3.5" />
              </button>
            </div>
            {isEditing && (
              <label className="block space-y-1 rounded-lg bg-hover px-2.5 py-2 text-[11px] text-tx-secondary">
                <span>{apiLabel}</span>
                <input
                  type="text"
                  aria-label={apiLabel}
                  value={apiDrafts[index] ?? (item.apiValue === item.level ? "" : item.apiValue)}
                  placeholder={item.level}
                  onChange={(e) => {
                    const raw = e.target.value;
                    setApiDrafts((prev) => ({ ...prev, [index]: raw }));
                    update(index, { apiValue: raw || item.level });
                  }}
                  onBlur={(e) => {
                    if (apiDrafts[index] === undefined) return;
                    const apiValue = e.target.value.trim() || item.level;
                    setApiDrafts((prev) => {
                      const next = { ...prev };
                      delete next[index];
                      return next;
                    });
                    if (apiValue !== item.apiValue) update(index, { apiValue });
                  }}
                  className={`${fieldClass} font-mono`}
                />
                <span className="block">{t("models.reasoningApiHint")}</span>
              </label>
            )}
          </div>
        );
      })}
      {nextLevel && (
        <button
          type="button"
          onClick={() => onChange([...levels, { level: nextLevel, apiValue: nextLevel }])}
          className="mt-1 inline-flex items-center gap-1 rounded-lg border border-bd-subtle bg-canvas px-2.5 py-1 text-[11.5px] text-tx-primary hover:bg-hover transition-colors cursor-pointer"
        >
          <Plus className="size-3.5" />
          {t("models.addNextLevel", { level: nextLevel })}
        </button>
      )}
    </div>
  );
}
