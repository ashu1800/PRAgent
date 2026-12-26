import React, { useEffect, useRef } from "react";
import { Check, RotateCcw } from "lucide-react";
import { ThemePreview } from "@/components/layout/ThemePicker";
import { ToggleSwitch } from "@/components/ui/FormControls";
import { MAX_CHAT_CONTENT_WIDTH, MIN_CHAT_CONTENT_WIDTH, PALETTE_PRESETS } from "@/lib/experiencePrefs";
import { useI18n } from "@/lib/i18n";
import { useAppStore } from "@/stores/useAppStore";

export const PalettePresetGrid: React.FC = () => {
  const { t } = useI18n();
  const current = useAppStore((s) => s.experience.palettePreset);
  const theme = useAppStore((s) => s.resolvedTheme);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const gridRef = useRef<HTMLDivElement>(null);
  const glowRafRef = useRef(0);
  const pointerPosRef = useRef({ x: 0, y: 0 });

  useEffect(() => () => window.cancelAnimationFrame(glowRafRef.current), []);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    pointerPosRef.current = { x: e.clientX, y: e.clientY };
    if (glowRafRef.current) return;
    glowRafRef.current = window.requestAnimationFrame(() => {
      glowRafRef.current = 0;
      const cards = gridRef.current?.querySelectorAll<HTMLButtonElement>(".pragent-settings-preset");
      if (!cards) return;
      const { x, y } = pointerPosRef.current;
      for (const card of cards) {
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--glow-x", `${x - rect.left}px`);
        card.style.setProperty("--glow-y", `${y - rect.top}px`);
      }
    });
  };

  return (
    <div
      data-setting="settings.experience.palette"
      ref={gridRef}
      onPointerMove={handlePointerMove}
      className="pragent-settings-presets grid grid-cols-3 gap-[12px]"
      role="group"
      aria-label={t("settings.experience.palette")}
    >
      {PALETTE_PRESETS.map((preset) => {
        const active = current === preset;
        return (
          <button
            key={preset}
            type="button"
            aria-pressed={active}
            onClick={() => setExperiencePrefs({ palettePreset: preset })}
            className="pragent-settings-preset"
          >
            <ThemePreview preset={preset} theme={theme} />
            <span className="pragent-preset-caption">
              <span className="flex items-center justify-between gap-1 text-[13.5px] font-medium leading-[20px] text-tx-primary">
                {t(`settings.experience.preset.${preset}`)}
                <Check
                  size={16}
                  strokeWidth={2.4}
                  aria-hidden="true"
                  className={`shrink-0 text-accent-ink transition-[opacity,transform] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                    active ? "scale-100 opacity-100" : "scale-75 opacity-0"
                  }`}
                />
              </span>
              <span className="text-[12px] leading-[18px] text-tx-secondary">
                {t(`settings.experience.preset.${preset}.detail`)}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
};

export const TypographyPreview: React.FC = () => {
  const { t } = useI18n();
  const fontSize = useAppStore((s) => s.fontSize);
  const proseFont = useAppStore((s) => s.experience.proseFont ?? "auto");
  const ligatures = useAppStore((s) => s.experience.codeLigatures !== false);
  return (
      <div className="border-b border-bd-divider py-[14px]">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <h3>{t("exp.previewLabel")}</h3>
          <span className="text-[12px] text-tx-secondary tabular-nums">
            {fontSize} px · {t(`exp.proseFont.${proseFont}`)} · {t(ligatures ? "exp.previewLigaturesOn" : "exp.previewLigaturesOff")}
          </span>
        </div>
        <div className="prose-dsh rounded-[8px] border border-bd-subtle bg-canvas px-3 py-2.5 text-tx-primary" style={{ fontSize }}>
          <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span>{t("exp.previewProse")}</span>
            <span className="inline-flex items-baseline gap-2 font-mono text-[12px] tabular-nums">
              <span className="text-accent-ink">LeftSidebar.tsx</span>
              <span className="text-success">+12</span>
              <span className="text-danger">−4</span>
            </span>
          </div>
          <pre className="rounded-md bg-code px-2.5 py-1.5 font-mono whitespace-pre-wrap wrap-anywhere">
            <code><span className="text-accent-ink">const</span> isActive = (id) =&gt; id === currentId;</code>
          </pre>
        </div>
      </div>
  );
};

export const TypographySettings: React.FC = () => {
  const { t } = useI18n();
  const proseFont = useAppStore((s) => s.experience.proseFont ?? "auto");
  const ligatures = useAppStore((s) => s.experience.codeLigatures !== false);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  return (
    <>
      <div data-setting="settings.experience.proseFont" className="pragent-setting-row">
        <span>{t("settings.experience.proseFont")}</span>
        <div className="dsw-settings-segmented" role="group" aria-label={t("settings.experience.proseFont")}>
          {(["auto", "serif", "sans"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={proseFont === mode}
              data-active={proseFont === mode || undefined}
              onClick={() => setExperiencePrefs({ proseFont: mode })}
              className="dsw-settings-segment cursor-pointer"
            >
              {t(`exp.proseFont.${mode}`)}
            </button>
          ))}
        </div>
      </div>
      <label className="pragent-setting-row" data-setting="exp.toggle.codeLigatures">
        <span>{t("exp.toggle.codeLigatures")}</span>
        <ToggleSwitch checked={ligatures} onChange={(checked) => setExperiencePrefs({ codeLigatures: checked })} />
      </label>
    </>
  );
};

export const ChatWidthSetting: React.FC = () => {
  const { t } = useI18n();
  const exp = useAppStore((s) => s.experience);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  const width = exp.chatContentWidth ?? 880;
  const widthLabel = exp.chatContentWidth == null ? t("chat.widthAuto") : `${width} px`;
  const progress = (width - MIN_CHAT_CONTENT_WIDTH) / (MAX_CHAT_CONTENT_WIDTH - MIN_CHAT_CONTENT_WIDTH);

  return (
        <div className="pragent-setting-row" data-setting="settings.experience.chatWidth">
          <div>
            {t("settings.experience.chatWidth")}
            <div className="mt-1 text-[12px] leading-[18px] text-tx-secondary">{t("settings.experience.chatWidthDesc")}</div>
          </div>
          <div className="pragent-setting-field">
            <div className="pragent-stepper">
              <span className="pragent-setting-value w-[56px]" aria-hidden="true">{widthLabel}</span>
              <input
                type="range"
                min={MIN_CHAT_CONTENT_WIDTH}
                max={MAX_CHAT_CONTENT_WIDTH}
                step={8}
                value={width}
                aria-label={t("settings.experience.chatWidth")}
                aria-valuetext={widthLabel}
                onChange={(e) => setExperiencePrefs({ chatContentWidth: Number(e.target.value) })}
                style={{
                  "--range-progress": `${progress * 100}%`,
                  opacity: exp.chatContentWidth == null ? 0.65 : 1,
                } as React.CSSProperties}
                className="transition-opacity duration-[var(--ui-dur-snap)]"
              />
              <button
                type="button"
                disabled={exp.chatContentWidth == null}
                title={t("settings.experience.resetWidth")}
                aria-label={t("settings.experience.resetWidth")}
                onClick={() => setExperiencePrefs({ chatContentWidth: null })}
                className="transition-transform active:scale-[0.92] active:-rotate-45"
              >
                <RotateCcw size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
  );
};

export const ExperienceSettingsSection: React.FC = () => {
  const { t } = useI18n();
  const exp = useAppStore((s) => s.experience);
  const setExperiencePrefs = useAppStore((s) => s.setExperiencePrefs);
  return (
    <>
      <div className="pragent-settings-panel mt-3">
        <h3 className="pt-[14px]">{t("settings.experience.layout")}</h3>
        {([
          { key: "homeLayout", options: [["classic", "exp.homeLayout.classic"], ["studio", "exp.homeLayout.studio"]] },
          { key: "processLayout", options: [["column", "exp.processLayout.column"], ["flat", "exp.processLayout.flat"]] },
          { key: "collapseTiming", options: [["immediate", "exp.collapseTiming.immediate"], ["next-input", "exp.collapseTiming.nextInput"]] },
          { key: "turnNavPosition", options: [["left-top", "exp.turnNav.leftTop"], ["left-center", "exp.turnNav.leftCenter"], ["right-center", "exp.turnNav.rightCenter"]] },
        ] as const).map(({ key, options }) => (
          <div className="pragent-setting-row" data-setting={`settings.experience.${key}`} key={key}>
            <span>{t(`settings.experience.${key}`)}</span>
            <div className="dsw-settings-segmented" role="group" aria-label={t(`settings.experience.${key}`)}>
              {options.map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={exp[key] === value}
                  data-active={exp[key] === value || undefined}
                  onClick={() => setExperiencePrefs({ [key]: value })}
                  className="dsw-settings-segment cursor-pointer"
                >
                  {t(label)}
                </button>
              ))}
            </div>
          </div>
        ))}
        <label className="pragent-setting-row" data-setting="exp.toggle.messageFoldEnabled">
          <span>{t("exp.toggle.messageFoldEnabled")}</span>
          <ToggleSwitch checked={exp.messageFoldEnabled} onChange={(checked) => setExperiencePrefs({ messageFoldEnabled: checked })} />
        </label>
        <label className="pragent-setting-row" data-setting="exp.toggle.chatRevealEnabled">
          <span>{t("exp.toggle.chatRevealEnabled")}</span>
          <ToggleSwitch checked={exp.chatRevealEnabled} onChange={(checked) => setExperiencePrefs({ chatRevealEnabled: checked })} />
        </label>
      </div>
    </>
  );
};
