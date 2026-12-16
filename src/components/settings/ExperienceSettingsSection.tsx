import React from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { ToggleSwitch } from "@/components/ui/FormControls";
import {
  MAX_CHAT_CONTENT_WIDTH,
  MIN_CHAT_CONTENT_WIDTH,
  type CollapseTimingMode,
  type HomeLayoutMode,
  type PalettePreset,
  type ProcessLayoutMode,
  type ProseFontMode,
  type TurnNavPosition,
} from "@/lib/experiencePrefs";

const PALETTE_PRESETS: ReadonlyArray<{
  id: PalettePreset;
  nameZh: string;
  nameEn: string;
  tagZh: string;
  tagEn: string;
  accent: string;
  accentDark?: string;
  canvasLight: string;
  canvasDark: string;
  surfaceLight: string;
  surfaceDark: string;
  codeLight: string;
  codeDark: string;
  inkLight: string;
  inkDark: string;
  radiusPx: number;
  proseFont: "serif" | "sans";
  pattern: "grid" | "blueprint" | "ruled" | "dots" | "twilight" | "weave" | "aurora";
}> = [
  {
    id: "aurora",
    nameZh: "极光磨砂",
    nameEn: "Aurora Glass",
    tagZh: "冷白极简 · 弥散光晕",
    tagEn: "Minimal Aurora Glass",
    accent: "#3f63e0",
    accentDark: "#7da2ff",
    canvasLight: "#ffffff",
    canvasDark: "#0f1014",
    surfaceLight: "#f4f6fc",
    surfaceDark: "#16181e",
    codeLight: "#f5f7fc",
    codeDark: "#14161b",
    inkLight: "#171a21",
    inkDark: "#eceef4",
    radiusPx: 8,
    proseFont: "sans",
    pattern: "aurora",
  },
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
    codeLight: "#fcfbfa",
    codeDark: "#212121",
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
    codeLight: "#f6f8ff",
    codeDark: "#10141c",
    inkLight: "#131416",
    inkDark: "#f4f9ff",
    radiusPx: 4,
    proseFont: "sans",
    pattern: "blueprint",
  },
  {
    id: "forest",
    nameZh: "森野苔绿",
    nameEn: "Forest Sage",
    tagZh: "自然生态 · 柔和圆角",
    tagEn: "Botanical Calm",
    accent: "#3f8f6f",
    canvasLight: "#f7fbf7",
    canvasDark: "#161c18",
    surfaceLight: "#eff6f0",
    surfaceDark: "#1d2420",
    codeLight: "#f4f9f5",
    codeDark: "#1d221f",
    inkLight: "#101310",
    inkDark: "#f7fffa",
    radiusPx: 8,
    proseFont: "serif",
    pattern: "dots",
  },
  {
    id: "dusk",
    nameZh: "暮紫微光",
    nameEn: "Dusk Violet",
    tagZh: "暗房暮光 · 克制微光",
    tagEn: "Studio Nocturne",
    accent: "#8a6ae6",
    canvasLight: "#faf8ff",
    canvasDark: "#1a1821",
    surfaceLight: "#f1edf9",
    surfaceDark: "#211f29",
    codeLight: "#f6f3fc",
    codeDark: "#201e28",
    inkLight: "#121116",
    inkDark: "#fcf9ff",
    radiusPx: 8,
    proseFont: "sans",
    pattern: "twilight",
  },
  {
    id: "rose",
    nameZh: "蔷薇绯红",
    nameEn: "Rose Ink",
    tagZh: "烟粉精装 · 温润弧度",
    tagEn: "Dusty Rose Editorial",
    accent: "#b85c75",
    accentDark: "#c96f88",
    canvasLight: "#fcfafa",
    canvasDark: "#1d1a1c",
    surfaceLight: "#f6f1f2",
    surfaceDark: "#242022",
    codeLight: "#f9f6f7",
    codeDark: "#221e20",
    inkLight: "#1a1517",
    inkDark: "#fcf8fa",
    radiusPx: 9,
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
  if (pattern === "aurora") {
    return dark
      ? {
          backgroundImage:
            "radial-gradient(56% 96% at 10% 108%, rgba(168,85,148,0.42), transparent 70%), radial-gradient(52% 90% at 36% 114%, rgba(99,102,241,0.34), transparent 70%), radial-gradient(54% 96% at 74% 110%, rgba(28,168,184,0.34), transparent 72%), radial-gradient(40% 80% at 96% 104%, rgba(245,158,11,0.24), transparent 74%)",
        }
      : {
          backgroundImage:
            "radial-gradient(60% 105% at 15% 112%, rgba(147,197,253,0.52), transparent 72%), radial-gradient(55% 100% at 55% 116%, rgba(165,180,252,0.42), transparent 70%), radial-gradient(52% 98% at 92% 112%, rgba(253,186,162,0.42), transparent 70%)",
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

export const PalettePresetGrid: React.FC = () => {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);

  return (
    <div className="grid grid-cols-2 gap-2.5 py-1 sm:grid-cols-3">
      {PALETTE_PRESETS.map((p) => {
        const active = palettePreset === p.id;
        const accent = isDark && p.accentDark ? p.accentDark : p.accent;
        const canvas = isDark ? p.canvasDark : p.canvasLight;
        const surface = isDark ? p.surfaceDark : p.surfaceLight;
        const code = isDark ? p.codeDark : p.codeLight;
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
                ...previewBackdropStyle(p.pattern, accent, isDark),
              }}
            >
              <div
                className="flex h-6 flex-1 items-center justify-between gap-1.5 border px-2"
                style={{
                  backgroundColor:
                    p.id === "aurora"
                      ? isDark
                        ? "rgba(28,33,46,0.72)"
                        : "rgba(255,255,255,0.78)"
                      : surface,
                  backdropFilter: p.id === "aurora" ? "blur(8px)" : undefined,
                  borderColor:
                    p.id === "aurora"
                      ? isDark
                        ? "rgba(180,198,255,0.22)"
                        : "rgba(68,92,160,0.16)"
                      : isDark
                        ? "rgba(255,255,255,0.14)"
                        : "rgba(0,0,0,0.1)",
                  borderRadius: `${p.radiusPx}px`,
                  boxShadow:
                    isDark && p.id === "dusk"
                      ? "inset 0 1px 0 rgba(195,175,255,0.18)"
                      : p.id === "aurora"
                        ? isDark
                          ? "inset 0 1px 0 rgba(255,255,255,0.14), 0 2px 8px rgba(0,0,0,0.28)"
                          : "inset 0 1px 0 rgba(255,255,255,0.95), 0 2px 8px rgba(68,92,160,0.11)"
                        : undefined,
                }}
              >
                {p.id === "aurora" && (
                  <span
                    aria-hidden="true"
                    className="h-3 w-[2.5px] shrink-0 rounded-full"
                    style={{ background: `linear-gradient(180deg, #60a5fa, ${accent}, #e89bb8)` }}
                  />
                )}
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
                  className="h-2.5 flex-1 rounded-[3px] border"
                  style={{
                    backgroundColor: code,
                    borderColor:
                      p.id === "deepseek"
                        ? `${accent}44`
                        : isDark
                          ? "rgba(255,255,255,0.08)"
                          : "rgba(0,0,0,0.07)",
                  }}
                />
                <span
                  className="h-2.5 w-2.5 shrink-0"
                  style={{
                    backgroundColor: accent,
                    borderRadius:
                      p.id === "deepseek"
                        ? "1.5px"
                        : p.id === "forest" || p.id === "rose"
                          ? "999px"
                          : `${Math.max(2, Math.round(p.radiusPx / 2))}px`,
                    transform: p.id === "deepseek" ? "rotate(45deg) scale(0.82)" : undefined,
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
  );
};

export const ExperienceSettingsSection: React.FC = () => {
  const { t } = useI18n();
  const exp = useAppStore((s) => s.experience);
  const fontSize = useAppStore((s) => s.fontSize);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);

  const segmentedWrap = "dsw-settings-segmented flex-wrap";
  const segBtn = "dsw-settings-segment cursor-pointer";

  return (
    <div>
      {/* Live Typography & Palette Specimen Card */}
      <div className="mb-3 rounded-xl border border-bd-subtle bg-surface/85 p-3">
        <div className="mb-2 flex items-center justify-between gap-2 text-[10.5px] font-medium text-tx-muted">
          <span>{t("exp.previewLabel")}</span>
          <span className="font-mono tabular-nums">
            {fontSize}px · {exp.proseFont} · {exp.codeLigatures ? "liga" : "noliga"}
          </span>
        </div>
        <div
          className="prose-dsh space-y-1.5 rounded-lg border border-bd-subtle bg-canvas px-3 py-2.5 text-tx-primary"
          style={{ fontSize: `${fontSize}px`, lineHeight: `${fontSize + 9}px` }}
        >
          <p className="m-0">
            {t("exp.previewProse")}{" "}
            <code className="pragent-file-chip font-mono text-[0.88em]">src/App.tsx</code>{" "}
            <span className="font-mono text-[11px] tabular-nums">
              <span className="text-success">+12</span> <span className="text-danger">−4</span>
            </span>
          </p>
          <div className="flex items-center gap-2 rounded-md border border-bd-subtle bg-code px-2 py-1 font-mono text-[12px] text-tx-secondary">
            <span>const check = (a, b) =&gt; a !== b &amp;&amp; a === c;</span>
          </div>
        </div>
      </div>

      {/* Home Layout */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.homeLayout")}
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
              data-active={exp.homeLayout === opt.id || undefined}
              onClick={() => setExperiencePrefs({ homeLayout: opt.id })}
              className={segBtn}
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
              data-active={exp.processLayout === opt.id || undefined}
              onClick={() => setExperiencePrefs({ processLayout: opt.id })}
              className={segBtn}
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
              data-active={exp.collapseTiming === opt.id || undefined}
              onClick={() => setExperiencePrefs({ collapseTiming: opt.id })}
              className={segBtn}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Prose Font Style */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.proseFont")}
          </div>
        </div>
        <div className={segmentedWrap} role="group" aria-label={t("settings.experience.proseFont")}>
          {(
            [
              { id: "auto", label: t("exp.proseFont.auto") },
              { id: "serif", label: t("exp.proseFont.serif") },
              { id: "sans", label: t("exp.proseFont.sans") },
            ] as ReadonlyArray<{ id: ProseFontMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={(exp.proseFont ?? "auto") === opt.id}
              data-active={(exp.proseFont ?? "auto") === opt.id || undefined}
              onClick={() => setExperiencePrefs({ proseFont: opt.id })}
              className={segBtn}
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
              data-active={exp.turnNavPosition === opt.id || undefined}
              onClick={() => setExperiencePrefs({ turnNavPosition: opt.id })}
              className={segBtn}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Chat Reading Column Width */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.chatWidth")}
          </div>
          <div className="text-[11.5px] text-tx-muted">
            {t("settings.experience.chatWidthDesc")}
          </div>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <input
            type="range"
            min={MIN_CHAT_CONTENT_WIDTH}
            max={MAX_CHAT_CONTENT_WIDTH}
            step={8}
            value={exp.chatContentWidth ?? 880}
            aria-label={t("settings.experience.chatWidth")}
            onChange={(e) => setExperiencePrefs({ chatContentWidth: Number(e.target.value) })}
            className="w-32 accent-[var(--ui-accent)] cursor-pointer"
          />
          <span className="min-w-[54px] text-right font-mono text-[11.5px] text-tx-secondary tabular-nums">
            {exp.chatContentWidth != null ? `${exp.chatContentWidth}px` : t("chat.widthAuto")}
          </span>
          <button
            type="button"
            disabled={exp.chatContentWidth == null}
            onClick={() => setExperiencePrefs({ chatContentWidth: null })}
            className="rounded-lg border border-bd-subtle bg-surface px-2 py-1 text-[11px] font-medium text-tx-secondary transition-colors cursor-pointer hover:bg-hover hover:text-tx-primary disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {t("chat.widthAuto")}
          </button>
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
              { key: "codeLigatures", label: t("exp.toggle.codeLigatures") },
            ] as const
          ).map((item) => (
            <label
              key={item.key}
              className="flex items-center justify-between gap-3 rounded-xl border border-bd-subtle bg-surface px-3 py-2 cursor-pointer"
            >
              <span className="text-[12.5px] text-tx-primary">{item.label}</span>
              <ToggleSwitch
                checked={item.key === "codeLigatures" ? exp.codeLigatures !== false : Boolean(exp[item.key])}
                onChange={(checked) => setExperiencePrefs({ [item.key]: checked })}
              />
            </label>
          ))}
        </div>
      </div>
    </div>
  );
};
