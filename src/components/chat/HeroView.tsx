import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, FolderClosed, FolderOpen, MessageSquare, Sparkles } from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { computeAnchoredMenuStyle, handleMenuKeyDown, openMenuOnArrow } from "@/lib/floatingMenu";
import { isMotionReduced, watchPixelRatio } from "@/lib/motion";
import { api } from "@/lib/tauri";
import {
  buildHeatmapGrid,
  formatUsageTokens,
  USAGE_MODEL_PALETTE,
} from "@/lib/usageStats";
import { formatUsd } from "@/lib/modelPricing";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { UserFileReferenceText } from "@/components/ui/UserFileReference";
import { Composer } from "./Composer";
import { AuroraWaveBackdrop } from "./AuroraWaveBackdrop";
import { GoalBanner } from "./GoalBanner";
import { QueueBanner } from "./QueueBanner";
import type { UsageStatsReport } from "@/types/ipc";

const PALETTE_RIPPLE_CONFIG: Record<
  string,
  { glyphs: readonly string[]; gap: number; freq: number; speed: number; radius: number }
> = {
  claude: { glyphs: ["·", "+", "◦", "×", "∗", "◇"], gap: 42, freq: 0.055, speed: 0.0045, radius: 210 },
  deepseek: { glyphs: ["·", "+", "×", "◇", "÷", "≡"], gap: 36, freq: 0.072, speed: 0.0056, radius: 195 },
  aurora: { glyphs: ["·", "✦", "·", "◦", "·", "✧"], gap: 48, freq: 0.032, speed: 0.0024, radius: 225 },
  forest: { glyphs: ["·", "◦", "∘", "✳", "·", "◦"], gap: 44, freq: 0.044, speed: 0.0033, radius: 220 },
  dusk: { glyphs: ["·", "✦", "✧", "◦", "·", "∗"], gap: 48, freq: 0.048, speed: 0.0038, radius: 230 },
  rose: { glyphs: ["·", "◇", "◦", "∗", "·", "◈"], gap: 42, freq: 0.046, speed: 0.0035, radius: 215 },
};

const HEATMAP_CELL_COLORS = [
  "bg-[color-mix(in_srgb,var(--ui-bg-hover-solid)_65%,var(--ui-border-subtle)_35%)]",
  "bg-[color-mix(in_srgb,var(--ui-accent)_28%,var(--ui-bg-surface))]",
  "bg-[color-mix(in_srgb,var(--ui-accent)_50%,var(--ui-bg-surface))]",
  "bg-[color-mix(in_srgb,var(--ui-accent)_74%,var(--ui-bg-surface))]",
  "bg-accent",
] as const;

/**
 * Interactive ambient character-grid ripple canvas behind the Hero view (`home-ripple`).
 */
const HomeRippleCanvas: React.FC<{ enabled: boolean }> = ({ enabled }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const visible = useAppStore((s) => s.activeMainView === "chat");

  useEffect(() => {
    if (!enabled || !visible) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rippleCfg = PALETTE_RIPPLE_CONFIG[palettePreset] ?? PALETTE_RIPPLE_CONFIG.claude;
    const pointer = { x: -9999, y: -9999, active: false, lastMoveAt: 0 };
    let rafId = 0;
    let resizeTimer = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1);

    const draw = (now: number) => {
      rafId = 0;
      if (resizeTimer || document.hidden || !width || !height) return;

      const styles = getComputedStyle(document.documentElement);
      const accent = styles.getPropertyValue("--ui-accent").trim() || "#d97757";
      const muted = styles.getPropertyValue("--ui-text-muted").trim() || "#999";
      const monoFont = styles.getPropertyValue("--ui-font-mono").trim() || "monospace";

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (isMotionReduced()) return;
      ctx.font = `11px ${monoFont}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

      // 让极光首页的点阵延续会话底部的波形，静止时沿用画布现有的按需绘制。
      if (palettePreset === "aurora") {
        ctx.save();
        ctx.strokeStyle = accent;
        ctx.lineCap = "round";
        ctx.setLineDash([0.1, 9]);
        const depth = Math.min(height * 0.32, 300);
        for (let i = 0; i < 22; i++) {
          const t = i / 21;
          ctx.globalAlpha = 0.22 * Math.sin(t * Math.PI);
          ctx.lineWidth = 1 + t;
          ctx.beginPath();
          ctx.moveTo(0, height - depth * (1 - t * 0.85));
          ctx.bezierCurveTo(
            width * 0.36, height - depth * (0.15 + t * 0.65),
            width * 0.62, height - depth * (1.3 - t * 1.6),
            width, height - depth * (0.6 + t * 0.25),
          );
          ctx.stroke();
        }
        ctx.restore();
      }

      const gap = rippleCfg.gap;
      const elapsed = now - pointer.lastMoveAt;
      const idleFade = pointer.active ? Math.max(0.15, 1 - elapsed / 2400) : 0.12;
      const cols = Math.ceil(width / gap);
      const rows = Math.ceil(height / gap);
      const starNodes: Array<[number, number]> = [];

      for (let r = 0; r <= rows; r++) {
        const py = r * gap + 20;
        for (let c = 0; c <= cols; c++) {
          const px = c * gap + 20;
          const dx = px - pointer.x;
          const dy = py - pointer.y;
          const dist = Math.hypot(dx, dy);
          const wave =
            pointer.active && dist < rippleCfg.radius
              ? Math.max(0, 1 - dist / rippleCfg.radius) *
                (0.55 + 0.45 * Math.sin(dist * rippleCfg.freq - now * rippleCfg.speed)) *
                idleFade
              : 0;
          const alpha = (palettePreset === "aurora" ? 0.03 : 0.055) + wave * 0.36;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = wave > 0.18 ? accent : muted;
          const glyph = rippleCfg.glyphs[(r * 7 + c * 3) % rippleCfg.glyphs.length];
          ctx.fillText(glyph, px, py);
          if (palettePreset === "dusk" && wave > 0.16 && dist < 135 && starNodes.length < 12) {
            starNodes.push([px, py]);
          }
        }
      }

      if (pointer.active && idleFade > 0.18) {
        if (palettePreset === "dusk" && starNodes.length >= 2) {
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.65;
          ctx.globalAlpha = 0.12 * idleFade;
          ctx.beginPath();
          for (let i = 0; i < starNodes.length - 1; i++) {
            const [x1, y1] = starNodes[i];
            const [x2, y2] = starNodes[i + 1];
            if (Math.hypot(x2 - x1, y2 - y1) < 105) {
              ctx.moveTo(x1, y1);
              ctx.lineTo(x2, y2);
            }
          }
          ctx.stroke();
        } else if (palettePreset === "deepseek") {
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.75;
          ctx.globalAlpha = 0.18 * idleFade;
          ctx.beginPath();
          ctx.arc(pointer.x, pointer.y, 26, 0, Math.PI * 2);
          ctx.moveTo(pointer.x - 14, pointer.y);
          ctx.lineTo(pointer.x - 6, pointer.y);
          ctx.moveTo(pointer.x + 6, pointer.y);
          ctx.lineTo(pointer.x + 14, pointer.y);
          ctx.moveTo(pointer.x, pointer.y - 14);
          ctx.lineTo(pointer.x, pointer.y - 6);
          ctx.moveTo(pointer.x, pointer.y + 6);
          ctx.lineTo(pointer.x, pointer.y + 14);
          ctx.stroke();
        } else if (palettePreset === "aurora") {
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.7;
          ctx.globalAlpha = 0.1 * idleFade;
          ctx.beginPath();
          ctx.arc(pointer.x, pointer.y, 44 + ((now * 0.03) % 36), 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      if (pointer.active && elapsed < 2500) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    const parent = canvas.parentElement;
    const onPointerMove = (e: PointerEvent) => {
      if (isMotionReduced()) return;
      const rect = canvas.getBoundingClientRect();
      pointer.x = e.clientX - rect.left;
      pointer.y = e.clientY - rect.top;
      pointer.active = true;
      pointer.lastMoveAt = performance.now();
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };
    const resetRipple = () => {
      pointer.active = false;
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    // 拖动时由 CSS 拉伸原画面，位图尺寸更新和重绘放在同一帧，避免清空后闪一下。
    const resizeAndDraw = () => {
      resizeTimer = 0;
      if (document.hidden) return;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      dpr = pixelRatio();
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      if (rafId) window.cancelAnimationFrame(rafId);
      draw(performance.now());
    };
    const scheduleResize = () => {
      if (document.hidden) return;
      const densityChanged = dpr !== pixelRatio();
      if (!densityChanged && width === canvas.clientWidth && height === canvas.clientHeight) return;
      window.clearTimeout(resizeTimer);
      if (densityChanged) resizeAndDraw();
      else resizeTimer = window.setTimeout(resizeAndDraw, 120);
    };
    const onVisibilityChange = () => {
      pointer.active = false;
      window.clearTimeout(resizeTimer);
      window.cancelAnimationFrame(rafId);
      rafId = 0;
      if (!document.hidden) resizeAndDraw();
    };
    resizeAndDraw();
    parent?.addEventListener("pointermove", onPointerMove, { passive: true });
    parent?.addEventListener("pointerleave", resetRipple, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);
    const stopWatchingRatio = watchPixelRatio(scheduleResize);
    window.addEventListener("resize", scheduleResize);
    const appearance = new MutationObserver(resetRipple);
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-motion"],
    });
    const ro = new ResizeObserver(scheduleResize);
    ro.observe(canvas);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      parent?.removeEventListener("pointermove", onPointerMove);
      parent?.removeEventListener("pointerleave", resetRipple);
      window.clearTimeout(resizeTimer);
      stopWatchingRatio();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("resize", scheduleResize);
      appearance.disconnect();
      ro.disconnect();
    };
  }, [enabled, palettePreset, visible]);

  if (!enabled) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0 size-full"
    />
  );
};

interface HeroViewProps {
  dropZoneHandlers: Record<string, unknown>;
  dragOverlay: React.ReactNode;
  worktreeBranch?: string;
  worktreeUnavailable: boolean;
  sessionCwd?: string;
  worktreeNotice: React.ReactNode;
  handleOpenFolder: (folder?: string) => void;
}

export const HeroView: React.FC<HeroViewProps> = ({
  dropZoneHandlers,
  dragOverlay,
  worktreeBranch,
  worktreeUnavailable,
  sessionCwd,
  worktreeNotice,
  handleOpenFolder,
}) => {
  const { locale, t } = useI18n();
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const homeLayout = useAppStore((s) => s.experience.homeLayout);
  const homeRipple = useAppStore((s) => s.experience.homeRipple);
  const archivedSessionIds = useAppStore((s) => s.archivedSessionIds);
  const sessions = useSessionStore((s) => s.sessions);
  const openSession = useSessionStore((s) => s.openSession);
  const [usageReport, setUsageReport] = useState<UsageStatsReport | null>(null);

  useEffect(() => {
    if (homeLayout !== "studio") return;
    let alive = true;
    api
      .systemGetUsageStats()
      .then((res) => {
        if (alive) setUsageReport(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [homeLayout]);

  const heatmap = useMemo(() => {
    if (!usageReport || homeLayout !== "studio") return null;
    return buildHeatmapGrid(usageReport.daily, usageReport.today, locale, 26);
  }, [usageReport, homeLayout, locale]);

  const recentSessions = useMemo(() => {
    if (homeLayout !== "studio") return [];
    const archived = new Set(archivedSessionIds);
    return sessions
      .filter((s) => !archived.has(s.sessionId))
      .slice(0, 3);
  }, [sessions, archivedSessionIds, homeLayout]);

  const activeDaysCount = useMemo(() => {
    if (!usageReport) return 0;
    return usageReport.daily.filter((d) => d.totalTokens > 0).length;
  }, [usageReport]);

  const topModels = useMemo(() => {
    if (!usageReport || homeLayout !== "studio") return [];
    const total = Math.max(1, usageReport.totalTokens);
    return [...usageReport.models]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 4)
      .map((m, idx) => ({
        key: m.modelKey,
        label: m.modelId || m.modelName || m.modelKey,
        totalTokens: m.totalTokens,
        sharePct: (m.totalTokens / total) * 100,
        color: USAGE_MODEL_PALETTE[idx % USAGE_MODEL_PALETTE.length],
      }));
  }, [usageReport, homeLayout]);

  const wsName = projectCwd
    ? projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd
    : undefined;

  const wsTriggerRef = useRef<HTMLButtonElement>(null);
  const wsMenuRef = useRef<HTMLDivElement>(null);
  const [wsMenuStyle, setWsMenuStyle] = useState<React.CSSProperties | null>(null);
  const wsMenuOpen = wsMenuStyle !== null;
  const positionMenu = () => {
    const width = Math.min(320, window.innerWidth - 16);
    const pos = computeAnchoredMenuStyle(wsTriggerRef.current!.getBoundingClientRect(), {
      menuWidth: width, estimatedHeight: 280, align: "left", gap: 6, minHeight: 0,
      topInset: document.querySelector("[data-titlebar-chrome]")?.getBoundingClientRect().bottom,
    });
    setWsMenuStyle({ ...pos, width, maxHeight: Math.min(280, pos.maxHeight) });
  };
  useEffect(() => {
    if (!wsMenuOpen) return;
    const closeOutside = (event: Event) => {
      const target = event.target as Node;
      if (!wsMenuRef.current?.contains(target) && !wsTriggerRef.current?.contains(target)) setWsMenuStyle(null);
    };
    window.addEventListener("resize", positionMenu);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("scroll", closeOutside, true);
    return () => {
      window.removeEventListener("resize", positionMenu);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
      document.removeEventListener("scroll", closeOutside, true);
    };
  }, [wsMenuOpen]);

  const chooseFolder = (folder?: string) => {
    setWsMenuStyle(null);
    wsTriggerRef.current?.focus({ preventScroll: true });
    handleOpenFolder(folder);
  };
  const workspaceMenuDropdown = wsMenuStyle && createPortal(
    <div
      ref={wsMenuRef}
      role="menu"
      aria-label={t("hero.chooseWorkspace")}
      style={wsMenuStyle}
      onKeyDown={(e) => handleMenuKeyDown(e, wsTriggerRef.current!, () => setWsMenuStyle(null))}
      className="pragent-nav-menu pragent-animate-popover fixed z-[70] overflow-y-auto dsw-shadow-popover"
    >
      <button type="button" role="menuitem" autoFocus onClick={() => chooseFolder()} className="font-medium text-accent-ink">
        <FolderOpen aria-hidden="true" />
        <span>{t("hero.browseFolder")}</span>
      </button>
      <div role="group" aria-label={t("hero.recent")} className="mt-1 border-t border-bd-subtle pt-1">
        <div aria-hidden="true" className="px-[10px] py-1 text-[12px] font-medium text-tx-secondary">
          {t("hero.recent")}
        </div>
        {recentCwds.map((rc) => (
          <button key={rc} type="button" role="menuitem" tabIndex={-1} title={rc} onClick={() => chooseFolder(rc)} className="text-tx-secondary">
            <FolderOpen aria-hidden="true" />
            <span className="truncate font-mono text-[12px]">{rc}</span>
          </button>
        ))}
      </div>
    </div>,
    document.body
  );

  const workspaceTriggerButton = (
    <div className="relative flex min-w-0 items-center">
      <button
        ref={wsTriggerRef}
        type="button"
        aria-haspopup={recentCwds.length ? "menu" : undefined}
        aria-expanded={recentCwds.length ? wsMenuOpen : undefined}
        onKeyDown={recentCwds.length ? openMenuOnArrow : undefined}
        onClick={() => {
          if (!recentCwds.length) handleOpenFolder();
          else if (wsMenuOpen) setWsMenuStyle(null);
          else positionMenu();
        }}
        className={`inline-flex min-w-0 items-center gap-[8px] min-h-[28px] px-2 rounded-[var(--ui-radius-pill)] text-[13px] font-medium text-tx-primary transition-colors cursor-pointer ${
          wsMenuOpen ? "bg-hover" : "hover:bg-hover"
        }`}
      >
        {wsName ? (
          <FolderOpen className="size-[15px] text-accent-ink shrink-0" strokeWidth={1.65} />
        ) : (
          <FolderClosed className="size-[15px] text-tx-secondary shrink-0" strokeWidth={1.65} />
        )}
        <span className={wsName ? "truncate max-w-[320px]" : "text-tx-tertiary"}>
          {wsName ?? t("hero.chooseWorkspace")}
        </span>
        {recentCwds.length > 0 && <ChevronDown className="size-[13px] text-tx-secondary shrink-0" />}
      </button>
      {workspaceMenuDropdown}
    </div>
  );

  // Studio Dashboard Home Layout (Claude Style `home-layout: studio`)
  if (homeLayout === "studio") {
    const hour = new Date().getHours();
    const greeting =
      hour < 12
        ? t("hero.greetingMorning")
        : hour < 18
          ? t("hero.greetingAfternoon")
          : t("hero.greetingEvening");

    return (
      <div
        {...dropZoneHandlers}
        className="ui-hero-grid relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden"
      >
        <div aria-hidden="true" className="ui-hero-aura pointer-events-none absolute inset-0" />
        <HomeRippleCanvas enabled={homeRipple} />
        {dragOverlay}

        <div className="relative z-10 flex flex-1 flex-col overflow-y-auto px-6 py-8">
          <div className="my-auto mx-auto flex w-full max-w-[var(--dsh-composer-card-max-width)] flex-col gap-5">
            <div className="space-y-1.5">
              <div className="flex min-w-0 items-center gap-2 text-[13px] text-tx-secondary">
                <BrandLogo variant="glyph" size={20} className="text-accent" />
                {workspaceTriggerButton}
                {worktreeBranch && !worktreeUnavailable && (
                  <span className="font-mono text-[11px] text-tx-muted">
                    · {worktreeBranch}
                  </span>
                )}
              </div>
              <h1
                className="text-[28px] leading-[36px] font-medium tracking-tight text-tx-primary"
                style={{ fontFamily: "var(--ui-font-prose)" }}
              >
                {greeting}
              </h1>
              <div aria-hidden="true" className="pragent-hero-greeting-rule" />
            </div>

            {worktreeNotice}

            {/* 2-column Studio overview cards */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,370px),1fr))] gap-4">
              {/* Activity Heatmap Card */}
              <div className="pragent-hero-card flex flex-col justify-between rounded-[var(--ui-radius-card)] border-[0.5px] border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]/90 p-4 backdrop-blur-xs dsw-shadow-card">
                <div className="flex items-center justify-between text-[12px] mb-3">
                  <span className="font-medium text-tx-primary">
                    {t("hero.recentActivity")}
                  </span>
                  {usageReport && (
                    <span className="font-mono text-[11px] text-tx-tertiary tabular-nums">
                      {formatUsageTokens(usageReport.totalTokens, locale)} ·{" "}
                      {formatUsd(usageReport.totalCostUsd)}
                    </span>
                  )}
                </div>
                {heatmap ? (
                  <>
                    <div className="flex justify-between gap-[3px] overflow-x-auto pb-1">
                      {heatmap.weeks.map((week, wIdx) => (
                        <div key={wIdx} className="flex flex-col gap-[3px] shrink-0">
                          {week.map((cell) => (
                            <span
                              key={cell.date}
                              data-level={cell.level}
                              title={`${cell.date}: ${formatUsageTokens(cell.tokens, locale)}`}
                              className={`pragent-heatmap-cell h-[10px] w-[10px] rounded-[2px] ${
                                HEATMAP_CELL_COLORS[cell.level] ?? HEATMAP_CELL_COLORS[0]
                              }`}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                    <div className="mt-3 flex items-center justify-between text-[10.5px] text-tx-muted">
                      <span className="tabular-nums">{t("hero.activeDays", { count: activeDaysCount })}</span>
                      <div className="flex items-center gap-1">
                        <span>{t("hero.less")}</span>
                        {HEATMAP_CELL_COLORS.map((cls, idx) => (
                          <span key={idx} className={`h-2 w-2 rounded-[2px] ${cls}`} />
                        ))}
                        <span>{t("hero.more")}</span>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex h-[96px] items-center justify-center text-[12px] text-tx-muted">
                    {t("hero.noLocalUsage")}
                  </div>
                )}
              </div>

              {/* Model Breakdown Card */}
              <div className="pragent-hero-card flex flex-col rounded-[var(--ui-radius-card)] border-[0.5px] border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]/90 p-4 backdrop-blur-xs dsw-shadow-card">
                <div className="flex items-center justify-between text-[12px] mb-3">
                  <span className="inline-flex items-center gap-1.5 font-medium text-tx-primary">
                    <Sparkles className="h-3.5 w-3.5 text-accent" />
                    <span>{t("hero.topModels")}</span>
                  </span>
                  {usageReport && (
                    <span className="text-[11px] text-tx-muted tabular-nums">
                      {t("hero.sessionCount", { count: usageReport.totalSessions })}
                    </span>
                  )}
                </div>
                {topModels.length > 0 ? (
                  <div className="flex flex-1 flex-col justify-between gap-3">
                    <div className="flex h-2 w-full overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--ui-text-primary)_6%,transparent)]">
                      {topModels.map((series) => (
                        <div
                          key={series.key}
                          className="h-full first:rounded-l-full last:rounded-r-full transition-all"
                          style={{
                            width: `${Math.max(1.5, series.sharePct)}%`,
                            backgroundColor: series.color,
                          }}
                          title={`${series.label}: ${series.sharePct.toFixed(1)}%`}
                        />
                      ))}
                    </div>
                    <div className="divide-y divide-bd-divider">
                      {topModels.map((series) => (
                        <div key={series.key} className="flex items-center justify-between gap-2 py-1.5 first:pt-0 last:pb-0 text-[11.5px]">
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              aria-hidden="true"
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: series.color }}
                            />
                            <span className="truncate font-mono text-[11px] text-tx-secondary">{series.label}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                            <span className="text-[10.5px] text-tx-muted">
                              {series.sharePct >= 1 ? `${series.sharePct.toFixed(0)}%` : "<1%"}
                            </span>
                            <span className="text-tx-primary">
                              {formatUsageTokens(series.totalTokens, locale)}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex h-[96px] items-center justify-center text-[12px] text-tx-muted">
                    {t("hero.noModelUsage")}
                  </div>
                )}
              </div>
            </div>

            {recentSessions.length > 0 && (
              <div className="space-y-2">
                <div className="px-0.5 text-[12px] font-medium text-tx-secondary">
                  {t("hero.recentSessions")}
                </div>
                <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,180px),1fr))] gap-3">
                  {recentSessions.map((sess) => {
                    const base = (sess.projectCwd ?? sess.cwd).split(/[\\/]/).filter(Boolean).pop() || sess.cwd;
                    return (
                      <button
                        key={sess.sessionPath}
                        type="button"
                        onClick={() => void openSession(sess.sessionPath)}
                        className="flex min-w-0 flex-col gap-0.5 rounded-xl border-[0.5px] border-bd-subtle bg-surface/60 px-3 py-2.5 text-left transition-colors hover:border-bd-strong hover:bg-hover cursor-pointer"
                      >
                        <div className="flex w-full items-center gap-1.5 min-w-0">
                          <MessageSquare className="h-3 w-3 shrink-0 text-tx-muted" aria-hidden="true" />
                          <span className="truncate text-[12px] font-medium text-tx-primary">
                            <UserFileReferenceText
                              text={sess.name || sess.previewText || t("header.untitledSession")}
                              onOpenFile={null}
                            />
                          </span>
                        </div>
                        <span className="w-full truncate font-mono text-[11px] text-tx-secondary pl-[18px]">
                          {base}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Sticky Inline Composer anchored at bottom */}
        <div className="relative z-10 mt-auto dsw-composer-seat pt-6 pb-3 px-4">
          <AuroraWaveBackdrop />
          <div className="mx-auto w-full max-w-[var(--dsh-composer-card-max-width)] space-y-2">
            <QueueBanner />
            {worktreeUnavailable ? (
              <GoalBanner />
            ) : (
              <Composer
                variant="inline"
                topSlot={<GoalBanner attached />}
                onPickWorkspace={() => handleOpenFolder()}
              />
            )}
          </div>
        </div>
      </div>
    );
  }

  // Classic Centered Hero Layout (DSH default)
  const classicWorkspaceTray = (
    <div className="pragent-workspace-tray flex items-center justify-between gap-2 rounded-b-[var(--ui-radius-hero-composer)] px-2 py-2 text-[12px]">
      {workspaceTriggerButton}
      {worktreeBranch && !worktreeUnavailable && (
        <span title={sessionCwd} className="truncate font-mono text-[11px] text-tx-secondary">
          {t("worktree.label")} · <code>{worktreeBranch}</code>
        </span>
      )}
    </div>
  );

  return (
    <div
      {...dropZoneHandlers}
      className="ui-hero-grid relative flex flex-1 min-h-0 min-w-0 flex-col items-center justify-center px-4 sm:px-6 pb-10"
    >
      <div aria-hidden="true" className="ui-hero-aura pointer-events-none absolute inset-0" />
      <HomeRippleCanvas enabled={homeRipple} />
      {dragOverlay}

      <div className="relative z-10 w-full max-w-[var(--dsh-composer-card-max-width)] min-w-0 flex flex-col gap-3">
        {/* Centered Headline + Responsive Logo */}
        <h1 className="flex flex-wrap items-center justify-center gap-3 text-center text-[clamp(24px,2.4vw,34px)] leading-tight font-medium text-tx-primary mb-4">
          <BrandLogo
            variant="glyph"
            size={36}
            className="text-tx-primary transition-transform duration-200 motion-safe:hover:-rotate-6"
          />
          <span style={{ fontFamily: "var(--ui-font-prose)" }}>{t("hero.headline")}</span>
        </h1>

        {worktreeNotice}
        <QueueBanner />
        {worktreeUnavailable ? (
          <GoalBanner />
        ) : (
          <Composer
            variant="card"
            topSlot={<GoalBanner attached />}
            onPickWorkspace={() => handleOpenFolder()}
            bottomTray={classicWorkspaceTray}
          />
        )}
      </div>
    </div>
  );
};
