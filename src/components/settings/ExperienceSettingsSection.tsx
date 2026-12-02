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
    "inline-flex items-center rounded-[7px] border border-bd-subtle bg-composer p-0.5";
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
      <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.homeLayout")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {isZh ? "居中经典卡片或左对齐数据工作台" : "Centered classic card or dashboard studio"}
          </div>
        </div>
        <div className={segmentedWrap}>
          {(
            [
              { id: "classic", label: isZh ? "经典" : "Classic" },
              { id: "studio", label: isZh ? "工作台" : "Studio" },
            ] as ReadonlyArray<{ id: HomeLayoutMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setExperiencePrefs({ homeLayout: opt.id })}
              className={segBtn(exp.homeLayout === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Process Column Layout */}
      <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.processLayout")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {isZh ? "卡片列表折叠或传统左对齐树线展开" : "Framed scrollable column card or flat indented list"}
          </div>
        </div>
        <div className={segmentedWrap}>
          {(
            [
              { id: "column", label: isZh ? "卡片柱" : "Column" },
              { id: "flat", label: isZh ? "树状平铺" : "Flat" },
            ] as ReadonlyArray<{ id: ProcessLayoutMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setExperiencePrefs({ processLayout: opt.id })}
              className={segBtn(exp.processLayout === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Collapse Timing */}
      <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.collapseTiming")}
          </div>
          <div className="mt-0.5 text-[12px] text-tx-muted">
            {isZh ? "轮次完成立刻收起，或延迟到下一条输入再收起" : "Collapse immediately on turn finish or keep open until next input"}
          </div>
        </div>
        <div className={segmentedWrap}>
          {(
            [
              { id: "immediate", label: isZh ? "完成即收" : "Immediate" },
              { id: "next-input", label: isZh ? "下轮再收" : "Next input" },
            ] as ReadonlyArray<{ id: CollapseTimingMode; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setExperiencePrefs({ collapseTiming: opt.id })}
              className={segBtn(exp.collapseTiming === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* TurnNav Position */}
      <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.turnNavPosition")}
          </div>
        </div>
        <div className={segmentedWrap}>
          {(
            [
              { id: "left-top", label: isZh ? "左上" : "Top-L" },
              { id: "left-center", label: isZh ? "左中" : "Mid-L" },
              { id: "right-center", label: isZh ? "右中" : "Mid-R" },
            ] as ReadonlyArray<{ id: TurnNavPosition; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setExperiencePrefs({ turnNavPosition: opt.id })}
              className={segBtn(exp.turnNavPosition === opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Mascot Picker & Scope */}
      <div className="flex items-center justify-between gap-4 border-b border-bd-subtle py-3.5">
        <div className="min-w-0 flex-1 pr-4">
          <div className="text-[13px] font-medium text-tx-primary">
            {t("settings.experience.mascot")}
          </div>
          <div className="mt-1 flex items-center gap-2">
            {(
              [
                { id: "all", label: isZh ? "全部页面显示" : "Always show" },
                { id: "home", label: isZh ? "仅首页显示" : "Home only" },
              ] as ReadonlyArray<{ id: MascotScope; label: string }>
            ).map((sc) => (
              <button
                key={sc.id}
                type="button"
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
        <div className={segmentedWrap}>
          {(
            [
              { id: "deepy", label: "Deepy" },
              { id: "whalegirl", label: isZh ? "小鲸女" : "WhaleGirl" },
              { id: "off", label: isZh ? "关闭" : "Off" },
            ] as ReadonlyArray<{ id: MascotKind; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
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
              {
                key: "homeRipple",
                label: isZh ? "首页字符波纹背景" : "Home Ambient Ripple",
              },
              {
                key: "sendFlightEnabled",
                label: isZh ? "发送消息飞行特效" : "Composer Send Flight",
              },
              {
                key: "chatRevealEnabled",
                label: isZh ? "流式输出逐字渐显" : "Streaming Char Reveal",
              },
              {
                key: "reasoningStepped",
                label: isZh ? "思考块步进滚动视窗" : "Stepped Thinking Window",
              },
              {
                key: "messageFoldEnabled",
                label: isZh ? "长用户消息自动折叠" : "Fold Tall User Messages",
              },
              {
                key: "smoothCaretEnabled",
                label: isZh ? "输入平滑光标" : "Smooth Gliding Caret",
              },
              {
                key: "composerMarkdownEnabled",
                label: isZh ? "输入 Markdown 实时预览" : "Composer Markdown Preview",
              },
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
