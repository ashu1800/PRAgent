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
  accent: string;
  canvasLight: string;
  canvasDark: string;
}> = [
  {
    id: "claude",
    nameZh: "Claude 暖陶",
    nameEn: "Claude Editorial",
    accent: "#d97757",
    canvasLight: "#faf9f5",
    canvasDark: "#21201d",
  },
  {
    id: "deepseek",
    nameZh: "DeepSeek 澄蓝",
    nameEn: "DeepSeek Blue",
    accent: "#4d6bfe",
    canvasLight: "#f9fafc",
    canvasDark: "#14161c",
  },
  {
    id: "parchment",
    nameZh: "羊皮纸砚",
    nameEn: "Parchment",
    accent: "#b5673a",
    canvasLight: "#f5efe6",
    canvasDark: "#241e18",
  },
  {
    id: "forest",
    nameZh: "森野苔绿",
    nameEn: "Forest Sage",
    accent: "#3f8f6f",
    canvasLight: "#f3f7f4",
    canvasDark: "#18211c",
  },
  {
    id: "dusk",
    nameZh: "暮紫微光",
    nameEn: "Dusk Violet",
    accent: "#8a6ae6",
    canvasLight: "#f7f5fb",
    canvasDark: "#1c1926",
  },
  {
    id: "rose",
    nameZh: "蔷薇绯红",
    nameEn: "Rose Ink",
    accent: "#d4577c",
    canvasLight: "#faf4f6",
    canvasDark: "#23191e",
  },
];

export const ExperienceSettingsSection: React.FC = () => {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const exp = useAppStore((s) => s.experience);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);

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
        <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
          {PALETTE_PRESETS.map((p) => {
            const active = exp.palettePreset === p.id;
            return (
              <button
                key={p.id}
                type="button"
                aria-pressed={active}
                onClick={() => setExperiencePrefs({ palettePreset: p.id })}
                className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition-all cursor-pointer ${
                  active
                    ? "border-accent bg-accent-subtle/40 ring-1 ring-accent/35"
                    : "border-bd-subtle bg-surface hover:border-bd-strong hover:bg-hover"
                }`}
              >
                <span
                  className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border border-black/10"
                  style={{ background: p.canvasLight }}
                >
                  <span
                    className="h-3 w-3 rounded-full"
                    style={{ backgroundColor: p.accent }}
                  />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12px] font-medium text-tx-primary">
                    {isZh ? p.nameZh : p.nameEn}
                  </div>
                  <div className="truncate font-mono text-[10px] text-tx-muted">
                    {p.accent}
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
