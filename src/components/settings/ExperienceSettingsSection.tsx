import React from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { ToggleSwitch } from "@/components/ui/FormControls";
import type {
  CollapseTimingMode,
  HomeLayoutMode,
  MascotKind,
  MascotScope,
  PalettePreset,
  ProcessLayoutMode,
  TurnNavPosition,
} from "@/lib/experiencePrefs";

const PALETTE_PRESETS: ReadonlyArray<{
  id: PalettePreset;
  nameZh: string;
  nameEn: string;
  tagZh: string;
  tagEn: string;
  accent: string;
  canvasLight: string;
  canvasDark: string;
  surfaceLight: string;
  surfaceDark: string;
  inkLight: string;
  inkDark: string;
  radiusPx: number;
  proseFont: "serif" | "sans";
  pattern: "grid" | "blueprint" | "ruled" | "dots" | "twilight" | "weave";
}> = [
  {
    id: "claude",
    nameZh: "Claude 暖陶",
    nameEn: "Claude Editorial",
    tagZh: "人文社论 · 暖陶衬线",
    tagEn: "Editorial Serif",
    accent: "#d97757",
    canvasLight: "#ffffff",
    canvasDark: "#191919",
    surfaceLight: "#fafafa",
    surfaceDark: "#242424",
    inkLight: "#161616",
    inkDark: "#fdfdfd",
    radiusPx: 7,
    proseFont: "serif",
    pattern: "grid",
  },
  {
    id: "deepseek",
    nameZh: "DeepSeek 澄蓝",
    nameEn: "DeepSeek Blue",
    tagZh: "精密工程 · 锐角无衬线",
    tagEn: "Sharp Sans",
    accent: "#4d6bfe",
    canvasLight: "#fbfcff",
    canvasDark: "#13161d",
    surfaceLight: "#f1f4ff",
    surfaceDark: "#1b1e26",
    inkLight: "#131416",
    inkDark: "#f4f9ff",
    radiusPx: 4,
    proseFont: "sans",
    pattern: "blueprint",
  },
  {
    id: "parchment",
    nameZh: "羊皮纸砚",
    nameEn: "Parchment",
    tagZh: "古典手稿 · 信笺横格",
    tagEn: "Ruled Manuscript",
    accent: "#b5673a",
    canvasLight: "#f7f1e3",
    canvasDark: "#1d1a16",
    surfaceLight: "#efe7d4",
    surfaceDark: "#26221e",
    inkLight: "#100c04",
    inkDark: "#fffef9",
    radiusPx: 4,
    proseFont: "serif",
    pattern: "ruled",
  },
  {
    id: "forest",
    nameZh: "森野苔绿",
    nameEn: "Forest Sage",
    tagZh: "自然生态 · 柔润圆角",
    tagEn: "Botanical Soft",
    accent: "#3f8f6f",
    canvasLight: "#f7fbf7",
    canvasDark: "#151a17",
    surfaceLight: "#ebf3ec",
    surfaceDark: "#1d221f",
    inkLight: "#101310",
    inkDark: "#f7fffa",
    radiusPx: 9,
    proseFont: "serif",
    pattern: "dots",
  },
  {
    id: "dusk",
    nameZh: "暮紫微光",
    nameEn: "Dusk Violet",
    tagZh: "暗房暮光 · 磨砂微光",
    tagEn: "Studio Nocturne",
    accent: "#8a6ae6",
    canvasLight: "#faf8ff",
    canvasDark: "#18161f",
    surfaceLight: "#f1edf9",
    surfaceDark: "#23202d",
    inkLight: "#121116",
    inkDark: "#fcf9ff",
    radiusPx: 7,
    proseFont: "sans",
    pattern: "twilight",
  },
  {
    id: "rose",
    nameZh: "蔷薇绯红",
    nameEn: "Rose Ink",
    tagZh: "精装画报 · 丰润弧度",
    tagEn: "Atelier Craft",
    accent: "#d4577c",
    canvasLight: "#fdf1f2",
    canvasDark: "#1d1618",
    surfaceLight: "#f7e6e8",
    surfaceDark: "#261e20",
    inkLight: "#140c0d",
    inkDark: "#fff9fc",
    radiusPx: 11,
    proseFont: "serif",
    pattern: "weave",
  },
];

function previewBackdropStyle(
  pattern: (typeof PALETTE_PRESETS)[number]["pattern"],
  accent: string,
  dark: boolean
): React.CSSProperties {
  const line = dark ? "rgba(255,255,255,0.08)" : "rgba(20,20,20,0.07)";
  if (pattern === "blueprint") {
    return {
      backgroundImage: `linear-gradient(to right, ${accent}20 1px, transparent 1px), linear-gradient(to bottom, ${accent}20 1px, transparent 1px)`,
      backgroundSize: "12px 12px",
    };
  }
  if (pattern === "ruled") {
    return {
      backgroundImage: `linear-gradient(to bottom, ${accent}24 1px, transparent 1px)`,
      backgroundSize: "100% 10px",
    };
  }
  if (pattern === "dots") {
    return {
      backgroundImage: `radial-gradient(circle, ${accent}45 1px, transparent 1px)`,
      backgroundSize: "10px 10px",
    };
  }
  if (pattern === "twilight") {
    return {
      backgroundImage: `radial-gradient(ellipse 80% 70% at 50% 0%, ${accent}33, transparent 70%), radial-gradient(circle, ${accent}40 1px, transparent 1px)`,
      backgroundSize: "100% 100%, 14px 14px",
    };
  }
  if (pattern === "weave") {
    return {
      backgroundImage: `repeating-linear-gradient(45deg, ${line} 0 1px, transparent 1px 10px), repeating-linear-gradient(-45deg, ${line} 0 1px, transparent 1px 10px)`,
    };
  }
  return {
    backgroundImage: `linear-gradient(to right, ${line} 1px, transparent 1px), linear-gradient(to bottom, ${line} 1px, transparent 1px)`,
    backgroundSize: "14px 14px",
  };
}

export const ExperienceSettingsSection: React.FC = () => {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const exp = useAppStore((s) => s.experience);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const isDark = resolvedTheme === "dark";

  const segmentedWrap =
    "inline-flex flex-wrap items-center rounded-[7px] border border-bd-subtle bg-composer p-0.5";
  const segBtn = (active: boolean) =>
    `rounded-[5px] px-2.5 py-1 text-[12px] transition-colors cursor-pointer ${
      active
        ? "bg-active text-tx-primary font-medium"
        : "text-tx-secondary hover:text-tx-primary"
    }`;

  return (
    <section>
      <h3 className="mb-1 text-[14px] font-semibold text-tx-primary">
        {t("settings.experience.title")}
      </h3>

      {/* 6 Color & Typography Presets Grid */}
      <div className="border-b border-bd-subtle py-3.5">
        <div className="text-[13px] font-medium text-tx-primary">
          {t("settings.experience.palette")}
        </div>
        <div className="mt-0.5 text-[12px] text-tx-muted">
          {t("settings.experience.paletteHint")}
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {PALETTE_PRESETS.map((p) => {
            const active = exp.palettePreset === p.id;
            const canvas = isDark ? p.canvasDark : p.canvasLight;
            const surface = isDark ? p.surfaceDark : p.surfaceLight;
            const ink = isDark ? p.inkDark : p.inkLight;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={active}
                onClick={() => setExperiencePrefs({ palettePreset: p.id })}
                className={`group flex flex-col overflow-hidden rounded-xl border text-left transition-[border-color,background-color,box-shadow] cursor-pointer ${
                  active
                    ? "border-accent bg-accent-subtle/35 ring-1 ring-accent/35"
                    : "border-bd-subtle bg-surface hover:border-bd-strong hover:bg-hover"
                }`}
              >
                <div
                  className="relative flex h-12 w-full items-end justify-between gap-2 border-b px-2.5 py-2"
                  style={{
                    backgroundColor: canvas,
                    borderColor: isDark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.06)",
                    ...previewBackdropStyle(p.pattern, p.accent, isDark),
                  }}
                >
                  <div
                    className="flex h-6 flex-1 items-center justify-between border px-2"
                    style={{
                      backgroundColor: surface,
                      borderColor: isDark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.1)",
                      borderRadius: `${p.radiusPx}px`,
                    }}
                  >
                    <span
                      className="text-[11px] font-semibold leading-none"
                      style={{
                        color: ink,
                        fontFamily:
                          p.proseFont === "serif"
                            ? "var(--ui-font-serif)"
                            : "var(--ui-font-sans)",
                      }}
                    >
                      Aa
                    </span>
                    <span
                      className="h-2.5 w-2.5 shrink-0"
                      style={{
                        backgroundColor: p.accent,
                        borderRadius: `${Math.max(2, Math.round(p.radiusPx / 2))}px`,
                      }}
                    />
                  </div>
                </div>
                <div className="min-w-0 px-2.5 py-2">
                  <div className="truncate text-[12px] font-medium text-tx-primary">
                    {isZh ? p.nameZh : p.nameEn}
                  </div>
                  <div className="truncate text-[10.5px] text-tx-muted">
                    {isZh ? p.tagZh : p.tagEn}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Home Layout */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.homeLayout")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {t("exp.homeLayoutDesc")}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.homeLayout")}>
          {(
            [
              { id: "classic", label: t("exp.homeLayout.classic") },
              { id: "studio", label: t("exp.homeLayout.studio") },
            ] as ReadonlyArray<{ id: HomeLayoutMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={exp.homeLayout === opt.id}
              onClick={() => setExperiencePrefs({ homeLayout: opt.id })}
              className={segBtn(exp.homeLayout === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Process Column Layout */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.processLayout")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {t("exp.processLayoutDesc")}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.processLayout")}>
          {(
            [
              { id: "column", label: t("exp.processLayout.column") },
              { id: "flat", label: t("exp.processLayout.flat") },
            ] as ReadonlyArray<{ id: ProcessLayoutMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={exp.processLayout === opt.id}
              onClick={() => setExperiencePrefs({ processLayout: opt.id })}
              className={segBtn(exp.processLayout === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Collapse Timing */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.collapseTiming")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {t("exp.collapseTimingDesc")}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.collapseTiming")}>
          {(
            [
              { id: "immediate", label: t("exp.collapseTiming.immediate") },
              { id: "next-input", label: t("exp.collapseTiming.nextInput") },
            ] as ReadonlyArray<{ id: CollapseTimingMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={exp.collapseTiming === opt.id}
              onClick={() => setExperiencePrefs({ collapseTiming: opt.id })}
              className={segBtn(exp.collapseTiming === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* TurnNav Position */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.turnNavPosition")}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.turnNavPosition")}>
          {(
            [
              { id: "left-top", label: t("exp.turnNav.leftTop") },
              { id: "left-center", label: t("exp.turnNav.leftCenter") },
              { id: "right-center", label: t("exp.turnNav.rightCenter") },
            ] as ReadonlyArray<{ id: TurnNavPosition; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={exp.turnNavPosition === opt.id}
              onClick={() => setExperiencePrefs({ turnNavPosition: opt.id })}
              className={segBtn(exp.turnNavPosition === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Mascot Picker & Scope */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.mascot")}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2" role="group" aria-label={t("settings.experience.mascot")}>
            {(
              [
                { id: "all", label: t("exp.mascot.all") },
                { id: "home", label: t("exp.mascot.home") },
              ] as ReadonlyArray<{ id: MascotScope; label: string }>
            ).map((sc) => (
              <button
                key={sc.id}
                type="button"
                aria-pressed={exp.mascotScope === sc.id}
                disabled={exp.mascotKind === "off"}
                onClick={() => setExperiencePrefs({ mascotScope: sc.id })}
                className={`rounded-md px-2 py-0.5 text-[11px] border transition-colors cursor-pointer disabled:opacity-40 ${
                  exp.mascotScope === sc.id
                    ? "border-accent/45 bg-accent-subtle text-accent"
                    : "border-bd-subtle text-tx-muted hover:text-tx-primary"
                }`}
              >
                {sc.label}
              </button>
            ))}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.mascot")}>
          {(
            [
              { id: "deepy", label: "Deepy" },
              { id: "whalegirl", label: t("exp.mascot.whalegirl") },
              { id: "off", label: t("exp.mascot.off") },
            ] as ReadonlyArray<{ id: MascotKind; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={exp.mascotKind === opt.id}
              onClick={() => setExperiencePrefs({ mascotKind: opt.id })}
              className={segBtn(exp.mascotKind === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Granular Interactive Feature Toggles */}
      <div className="py-3.5 space-y-3">
        <div className="text-[13px] font-medium text-tx-primary">
          {t("settings.experience.toggles")}
        </div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          {(
            [
              { key: "homeRipple", label: t("exp.toggle.homeRipple") },
              { key: "sendFlightEnabled", label: t("exp.toggle.sendFlightEnabled") },
              { key: "chatRevealEnabled", label: t("exp.toggle.chatRevealEnabled") },
              { key: "reasoningStepped", label: t("exp.toggle.reasoningStepped") },
              { key: "messageFoldEnabled", label: t("exp.toggle.messageFoldEnabled") },
              { key: "smoothCaretEnabled", label: t("exp.toggle.smoothCaretEnabled") },
              { key: "composerMarkdownEnabled", label: t("exp.toggle.composerMarkdownEnabled") },
            ] as const
          ).map((item) => (
            <label
              key={item.key}
              className="flex items-center justify-between gap-3 rounded-xl border border-bd-subtle bg-surface px-3 py-2 cursor-pointer"
            >
              <span className="text-[12.5px] text-tx-primary">{item.label}</span>
              <ToggleSwitch
                checked={exp[item.key]}
                onChange={(checked) => setExperiencePrefs({ [item.key]: checked })}
              />
            </label>
          ))}
        </div>
      </div>
    </section>
  );
};
