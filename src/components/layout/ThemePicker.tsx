import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MenuPortal, MenuSurface } from "@/components/ui/MenuSurface";
import { Check, Moon, Palette, Sun } from "lucide-react";
import { Tooltip } from "@/components/ui/Tooltip";
import { PALETTE_PRESETS, type PalettePreset } from "@/lib/experiencePrefs";
import { computeAnchoredMenuStyle, handleMenuKeyDown, openMenuOnArrow, type AnchoredMenuStyle } from "@/lib/floatingMenu";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";

const PANEL_WIDTH = 352;

// 用各主题的真实色值绘制对话背景的静态缩影。
const motifs: Record<PalettePreset, React.ReactNode> = {
  harness: (
    <g fill="none" stroke="var(--pragent-prism-2)">
      <rect x="52" y="8" width="68" height="38" rx="2" opacity=".2" />
      <path d="M58 34h14l7-8 9 5 10-13 9 9 11-5" strokeWidth="1.1" opacity=".72" />
      <path d="M52 18h68M52 28h68M52 38h68M68 8v38M84 8v38M100 8v38" strokeWidth=".5" opacity=".3" />
      <circle cx="98" cy="18" r="1.5" fill="var(--pragent-prism-1)" />
    </g>
  ),
  aurora: (
    <g fill="none">
      <path d="M34 44C62 50 62 12 86 13c17 1 19 16 37 3M36 49C66 56 68 18 88 19c14-1 21 16 35 4" stroke="var(--pragent-prism-3)" opacity=".52" />
      <path d="M43 49C70 54 72 27 91 26c13-1 18 9 32 1" stroke="var(--pragent-prism-2)" opacity=".59" />
      <path d="M53 51C76 51 77 34 94 33c12-1 18 7 29 0" stroke="var(--pragent-prism-1)" opacity=".6" />
    </g>
  ),
  claude: (
    <g fill="none" stroke="var(--pragent-prism-2)" strokeWidth=".9" opacity=".65">
      <path d="M66 54C51 43 59 29 67 22S75 0 96 0c14 0 17 10 27 12M76 54C59 44 64 32 73 25S80 6 96 6c12 0 18 10 27 11M84 54C69 44 68 36 79 28S84 12 97 12c11 0 16 10 26 10M94 54C80 45 73 40 86 31s6-13 13-13c10 0 13 10 24 10M104 54c-7-8-23-11-12-20s8-10 12-10c7 0 8 9 19 10" />
      <path d="M101 38c2-6 9-6 12-1s-3 8-7 6c-3-1-6-2-5-5Z" />
    </g>
  ),
  forest: (
    <g fill="none" stroke="var(--pragent-prism-2)" strokeWidth=".9">
      <path d="M62 54C80 43 89 31 102 8m-12 18 18 2m-23 6-11-9m20-7-2-8m-14 33 21-4" opacity=".85" />
      <path d="M101 11c-2-5 1-9 8-10-1 5-3 8-8 10Zm-9 4c-5-2-7-7-5-12 5 2 7 7 5 12Zm10 13c3-6 10-8 17-4-3 5-10 7-17 4Zm-24 2c-7 0-12-6-12-13 8 0 13 5 12 13Zm16 11c4-7 12-7 18-4-3 6-12 9-18 4Z" fill="var(--pragent-prism-1)" opacity=".52" />
      <circle cx="62" cy="10" r="1.2" fill="var(--pragent-prism-3)" stroke="none" />
      <circle cx="113" cy="13" r="1.45" fill="var(--pragent-prism-3)" stroke="none" />
    </g>
  ),
  dusk: (
    <g fill="var(--pragent-prism-3)">
      <path d="m62 38 12-16 19 4 12-13 13 9M93 26l10 16" fill="none" stroke="var(--pragent-prism-2)" strokeWidth=".8" opacity=".5" />
      <circle cx="62" cy="38" r="1.3" /><circle cx="74" cy="22" r="1.7" />
      <circle cx="118" cy="22" r="1.1" /><circle cx="103" cy="42" r="1.5" />
      <circle cx="63" cy="13" r=".9" /><circle cx="87" cy="8" r=".8" /><circle cx="114" cy="35" r="1" />
      <path d="M105 7q.8 5.2 5 6-4.2.8-5 6-.8-5.2-5-6 4.2-.8 5-6ZM93 22q.6 3.4 4 4-3.4.6-4 4-.6-3.4-4-4 3.4-.6 4-4Z" fill="var(--pragent-prism-core)" />
    </g>
  ),
  rose: (
    <g>
      <path d="M54 53C79 5 99 39 120 6v20c-25 28-46-8-62 27Z" fill="var(--pragent-prism-3)" opacity=".34" />
      <path d="M61 53C84 15 92 45 120 18v14c-25 27-39-4-55 21Z" fill="var(--pragent-prism-2)" opacity=".46" />
      <path d="M56 52C82 12 93 43 121 12M61 52C84 18 97 47 121 21M67 52C89 28 98 51 121 28" fill="none" stroke="var(--pragent-prism-core)" strokeWidth=".85" opacity=".52" />
      <path d="M81 12q9-7 12 1-9 4-12-1m23-6q4-5 10-2-6 6-10 2" fill="var(--pragent-prism-2)" opacity=".48" />
    </g>
  ),
};

export function ThemePreview({ preset, theme }: { preset: PalettePreset; theme: "light" | "dark" }) {
  return (
    <span className="pragent-theme-preview" data-palette={preset} data-theme={theme} aria-hidden="true">
      <svg viewBox="0 0 120 52" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 size-full">
        {motifs[preset]}
      </svg>
      <span className="pragent-theme-preview-rail" />
      <span className="pragent-theme-preview-type">Aa</span>
      <span className="pragent-theme-preview-code" />
    </span>
  );
}

export function ThemePicker() {
  const { t } = useI18n();
  const current = useAppStore((s) => s.experience.palettePreset);
  const theme = useAppStore((s) => s.resolvedTheme);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const titleId = `${menuId}-title`;
  const previewModeId = `${menuId}-preview-mode`;
  const [position, setPosition] = useState<(AnchoredMenuStyle & { width: number }) | null>(null);
  const open = position !== null;
  const title = t("settings.theme.choose");
  const ModeIcon = theme === "light" ? Sun : Moon;

  const syncPosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    // 窗口跨过窄屏断点时，隐藏在另一种侧栏里的浮层也应关闭。
    if (!rect?.width) {
      setPosition(null);
      return;
    }
    const width = Math.min(PANEL_WIDTH, window.innerWidth - 16);
    setPosition({
      ...computeAnchoredMenuStyle(rect, { menuWidth: width, estimatedHeight: 448, preferAbove: true, gap: 8, minHeight: 0 }),
      width,
    });
  }, []);

  const close = () => setPosition(null);

  useLayoutEffect(() => {
    if (open) panelRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
  }, [open]);

  useLayoutEffect(() => {
    if (!position) return;
    const menu = panelRef.current?.querySelector<HTMLElement>("[role=menu]");
    const active = document.activeElement;
    if (!menu || !active || !menu.contains(active)) return;
    const itemRect = active.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    if (itemRect.top < menuRect.top) {
      menu.scrollTop -= Math.ceil(menuRect.top - itemRect.top);
    } else if (itemRect.bottom > menuRect.bottom) {
      menu.scrollTop += Math.ceil(itemRect.bottom - menuRect.bottom);
    }
  }, [position]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: Event) => {
      const target = event.target as Node;
      if (!triggerRef.current?.contains(target) && !panelRef.current?.contains(target)) setPosition(null);
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("focusin", dismissOutside);
    window.addEventListener("resize", syncPosition);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("focusin", dismissOutside);
      window.removeEventListener("resize", syncPosition);
    };
  }, [open, syncPosition]);

  return (
    <>
      <Tooltip content={t("settings.theme.currentPreset", { name: t(`settings.experience.preset.${current}`) })} disabled={open}>
        <button
          ref={triggerRef}
          type="button"
          aria-label={title}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={open ? close : syncPosition}
          onKeyDown={open ? undefined : openMenuOnArrow}
          className="flex size-8 cursor-pointer items-center justify-center rounded-[var(--ui-radius-pill)] text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary aria-expanded:bg-accent-subtle aria-expanded:text-accent-ink"
        >
          <Palette className="size-4" strokeWidth={1.5} aria-hidden="true" />
        </button>
      </Tooltip>
      <MenuPortal>
        {position && (
          <MenuSurface
            above={position.bottom !== undefined}
            ref={panelRef}
            data-side={position.bottom === undefined ? "below" : "above"}
            style={position}
            className="pragent-theme-picker fixed z-[55] flex flex-col overflow-hidden rounded-[var(--ui-radius-popover)] border border-bd-strong bg-elevated text-tx-primary dsw-shadow-popover"
          >
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-bd-divider px-3.5 py-2.5">
              <h2 id={titleId} className="text-sm leading-5 font-medium">{title}</h2>
              <span id={previewModeId} className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-bd-subtle bg-surface px-2 py-0.5 text-xs text-tx-secondary">
                <ModeIcon className="size-3" strokeWidth={1.6} aria-hidden="true" />
                {t("settings.theme.preview", { mode: t(`settings.theme.${theme}`) })}
              </span>
            </div>
            <div
              id={menuId}
              role="menu"
              aria-labelledby={titleId}
              aria-describedby={previewModeId}
              onKeyDown={(event) => handleMenuKeyDown(event, triggerRef.current!, close)}
              className="min-h-0 space-y-0.5 overflow-y-auto overscroll-contain px-1.5 py-1.5"
            >
              {PALETTE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  role="menuitemradio"
                  aria-checked={current === preset}
                  aria-labelledby={`${menuId}-${preset}-name`}
                  aria-describedby={`${menuId}-${preset}-detail`}
                  tabIndex={-1}
                  onClick={() => {
                    close();
                    triggerRef.current?.focus({ preventScroll: true });
                    if (preset !== current) setExperiencePrefs({ palettePreset: preset });
                  }}
                  className="flex min-h-16 w-full cursor-pointer items-center gap-3 rounded-[var(--ui-radius-pill)] border border-transparent p-1.5 text-left transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-ink aria-checked:border-accent-border aria-checked:bg-accent-subtle"
                >
                  <ThemePreview preset={preset} theme={theme} />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span id={`${menuId}-${preset}-name`} className="text-[13px] leading-[18px] font-medium">{t(`settings.experience.preset.${preset}`)}</span>
                    <span id={`${menuId}-${preset}-detail`} className="text-xs leading-4 text-tx-secondary">{t(`settings.experience.preset.${preset}.detail`)}</span>
                  </span>
                  <span
                    className={`mr-1 grid size-5 shrink-0 place-items-center rounded-full bg-accent-subtle text-accent-ink transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                      current === preset ? "scale-100 opacity-100" : "scale-75 opacity-0"
                    }`}
                    aria-hidden="true"
                  >
                    <Check className="size-3.5" strokeWidth={2.2} />
                  </span>
                </button>
              ))}
            </div>
          </MenuSurface>
        )}
      </MenuPortal>
    </>
  );
}
