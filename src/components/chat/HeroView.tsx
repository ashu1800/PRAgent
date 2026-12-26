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
import { useDelayedPresence } from "@/hooks/useDelayedPresence";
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
    if (!enabled || !visible || palettePreset === "harness") return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rippleCfg = PALETTE_RIPPLE_CONFIG[palettePreset] ?? PALETTE_RIPPLE_CONFIG.claude;
    const pointer = { x: -9999, y: -9999, active: false, lastMoveAt: 0, leavingAt: 0 };
    let rafId = 0;
    let resizeRaf = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let accent = "#d97757";
    let muted = "#999";
    let monoFont = "monospace";
    // 离屏缓存静止基底字形与 aurora 虚线，每帧仅叠绘活跃涟漪，消除每帧 1,000+ fillText。
    const baseCanvas = document.createElement("canvas");
    const baseCtx = baseCanvas.getContext("2d");
    const syncThemeColors = () => {
      const styles = getComputedStyle(document.documentElement);
      accent = styles.getPropertyValue("--ui-accent").trim() || "#d97757";
      muted = styles.getPropertyValue("--ui-text-muted").trim() || "#999";
      monoFont = styles.getPropertyValue("--ui-font-mono").trim() || "monospace";
    };
    syncThemeColors();
    const pixelRatio = () => Math.min(2, window.devicePixelRatio || 1);

    const paintBaseLayer = () => {
      if (!baseCtx || !width || !height) return;
      baseCanvas.width = Math.max(1, Math.round(width * dpr));
      baseCanvas.height = Math.max(1, Math.round(height * dpr));
      baseCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      baseCtx.clearRect(0, 0, width, height);
      if (isMotionReduced()) return;
      baseCtx.font = `11px ${monoFont}`;
      baseCtx.textAlign = "center";
      baseCtx.textBaseline = "middle";
      if (palettePreset === "aurora") {
        baseCtx.save();
        baseCtx.strokeStyle = accent;
        baseCtx.lineCap = "round";
        baseCtx.setLineDash([0.1, 9]);
        const depth = Math.min(height * 0.32, 300);
        for (let i = 0; i < 22; i++) {
          const t = i / 21;
          baseCtx.globalAlpha = 0.22 * Math.sin(t * Math.PI);
          baseCtx.lineWidth = 1 + t;
          baseCtx.beginPath();
          baseCtx.moveTo(0, height - depth * (1 - t * 0.85));
          baseCtx.bezierCurveTo(
            width * 0.36, height - depth * (0.15 + t * 0.65),
            width * 0.62, height - depth * (1.3 - t * 1.6),
            width, height - depth * (0.6 + t * 0.25),
          );
          baseCtx.stroke();
        }
        baseCtx.restore();
      }
      const gap = rippleCfg.gap;
      const cols = Math.ceil(width / gap);
      const rows = Math.ceil(height / gap);
      baseCtx.fillStyle = muted;
      baseCtx.globalAlpha = palettePreset === "aurora" ? 0.03 : 0.055;
      for (let r = 0; r <= rows; r++) {
        const py = r * gap + 20;
        for (let c = 0; c <= cols; c++) {
          const px = c * gap + 20;
          const glyph = rippleCfg.glyphs[(r * 7 + c * 3) % rippleCfg.glyphs.length];
          baseCtx.fillText(glyph, px, py);
        }
      }
    };

    const draw = (now: number) => {
      rafId = 0;
      if (document.hidden || !width || !height) return;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (isMotionReduced()) return;
      if (baseCanvas.width && baseCanvas.height) {
        ctx.drawImage(baseCanvas, 0, 0);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      const gap = rippleCfg.gap;
      const elapsed = now - pointer.lastMoveAt;
      const leaveFade = pointer.leavingAt > 0 ? Math.max(0, 1 - (now - pointer.leavingAt) / 380) : 1;
      const idleFade = pointer.active
        ? Math.max(0, 1 - elapsed / 2200) * leaveFade
        : 0;
      const starNodes: Array<[number, number]> = [];
      const baseAlpha = palettePreset === "aurora" ? 0.03 : 0.055;

      if (idleFade > 0.005) {
        ctx.font = `11px ${monoFont}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const rMin = Math.max(0, Math.floor((pointer.y - rippleCfg.radius - 20) / gap));
        const rMax = Math.min(Math.ceil(height / gap), Math.ceil((pointer.y + rippleCfg.radius - 20) / gap));
        const cMin = Math.max(0, Math.floor((pointer.x - rippleCfg.radius - 20) / gap));
        const cMax = Math.min(Math.ceil(width / gap), Math.ceil((pointer.x + rippleCfg.radius - 20) / gap));
        for (let r = rMin; r <= rMax; r++) {
          const py = r * gap + 20;
          for (let c = cMin; c <= cMax; c++) {
            const px = c * gap + 20;
            const dx = px - pointer.x;
            const dy = py - pointer.y;
            const dist = Math.hypot(dx, dy);
            if (dist >= rippleCfg.radius) continue;
            const wave =
              Math.max(0, 1 - dist / rippleCfg.radius) *
              (0.55 + 0.45 * Math.sin(dist * rippleCfg.freq - now * rippleCfg.speed)) *
              idleFade;
            if (wave <= 0.015) continue;
            const glyph = rippleCfg.glyphs[(r * 7 + c * 3) % rippleCfg.glyphs.length];
            ctx.globalAlpha = baseAlpha + wave * 0.36;
            ctx.fillStyle = wave > 0.18 ? accent : muted;
            ctx.fillText(glyph, px, py);
            if (palettePreset === "dusk" && wave > 0.16 && dist < 135 && starNodes.length < 12) {
              starNodes.push([px, py]);
            }
          }
        }
      }

      if (idleFade > 0.02) {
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
          const ringPhase = (now * 0.00083) % 1;
          ctx.strokeStyle = accent;
          ctx.lineWidth = 0.7;
          ctx.globalAlpha = 0.12 * Math.sin(ringPhase * Math.PI) * idleFade;
          ctx.beginPath();
          ctx.arc(pointer.x, pointer.y, 44 + ringPhase * 36, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      if (pointer.active && idleFade > 0.005) {
        rafId = window.requestAnimationFrame(draw);
      } else if (pointer.leavingAt > 0) {
        pointer.active = false;
        pointer.leavingAt = 0;
      }
    };

    const parent = canvas.parentElement;
    const onPointerMove = (e: PointerEvent) => {
      if (isMotionReduced()) return;
      const rect = canvas.getBoundingClientRect();
      pointer.x = e.clientX - rect.left;
      pointer.y = e.clientY - rect.top;
      pointer.active = true;
      pointer.leavingAt = 0;
      pointer.lastMoveAt = performance.now();
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };
    const resetRipple = () => {
      if (!pointer.active) return;
      // Smoothly decay out instead of snapping all glyphs off in 1 frame.
      pointer.leavingAt = performance.now();
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    // rAF 合并缩放重绘，利用离屏 baseLayer 消除拖窗时的 120ms 拉伸糊化。
    const resizeAndDraw = () => {
      resizeRaf = 0;
      if (document.hidden) return;
      width = canvas.clientWidth;
      height = canvas.clientHeight;
      dpr = pixelRatio();
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      paintBaseLayer();
      if (rafId) window.cancelAnimationFrame(rafId);
      draw(performance.now());
    };
    const scheduleResize = () => {
      if (document.hidden) return;
      const densityChanged = dpr !== pixelRatio();
      if (!densityChanged && width === canvas.clientWidth && height === canvas.clientHeight) return;
      if (densityChanged) {
        if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
        resizeAndDraw();
      } else if (!resizeRaf) {
        resizeRaf = window.requestAnimationFrame(resizeAndDraw);
      }
    };
    const onVisibilityChange = () => {
      pointer.active = false;
      if (resizeRaf) {
        window.cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
      }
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
    const appearance = new MutationObserver(() => {
      syncThemeColors();
      paintBaseLayer();
      resetRipple();
      if (!rafId) rafId = window.requestAnimationFrame(draw);
    });
    appearance.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-palette", "data-motion"],
    });
    const ro = new ResizeObserver(scheduleResize);
    ro.observe(canvas);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeRaf) window.cancelAnimationFrame(resizeRaf);
      parent?.removeEventListener("pointermove", onPointerMove);
      parent?.removeEventListener("pointerleave", resetRipple);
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
  const studioScrollRef = useRef<HTMLDivElement>(null);

  // 统计卡片从并排变成上下排列时，浏览器不会重新滚动到已经聚焦的最近会话。
  useEffect(() => {
    const pane = studioScrollRef.current;
    if (!pane) return;
    const observer = new ResizeObserver(() => {
      pane.querySelector("button:focus-visible")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, [homeLayout]);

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
    setWsMenuStyle({ ...pos, maxHeight: Math.min(280, pos.maxHeight) });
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
  const wsMenuPresence = useDelayedPresence(Boolean(wsMenuStyle));
  const lastWsMenuStyleRef = useRef(wsMenuStyle);
  if (wsMenuStyle) lastWsMenuStyleRef.current = wsMenuStyle;
  const activeWsMenuStyle = wsMenuStyle ?? lastWsMenuStyleRef.current;
  const workspaceMenuDropdown = wsMenuPresence.mounted && activeWsMenuStyle && createPortal(
    <div
      ref={wsMenuRef}
      role="menu"
      data-state={wsMenuPresence.state}
      inert={!wsMenuStyle || undefined}
      aria-label={t("hero.chooseWorkspace")}
      style={activeWsMenuStyle}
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
        className={`pragent-workspace-trigger inline-flex min-w-0 items-center gap-[8px] min-h-[28px] px-2 rounded-[var(--ui-radius-pill)] text-[13px] font-medium text-tx-primary transition-colors cursor-pointer ${
          wsMenuOpen ? "bg-hover" : "hover:bg-hover"
        }`}
      >
        {wsName ? (
          <FolderOpen className="size-[15px] text-accent-ink shrink-0" strokeWidth={1.65} />
        ) : (
          <FolderClosed className="size-[15px] text-tx-secondary shrink-0" strokeWidth={1.65} />
        )}
        <span className={wsName ? "truncate max-w-[320px]" : "truncate text-tx-secondary"}>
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

        <div ref={studioScrollRef} className="relative z-10 flex flex-1 flex-col overflow-y-auto scroll-py-2 px-4 py-[clamp(16px,4vh,32px)]">
          <div className="my-auto mx-auto flex w-full max-w-[var(--dsh-composer-card-max-width)] flex-col gap-5">
            <div className="space-y-1.5">
              <div className="flex min-w-0 items-center gap-2 text-[13px] text-tx-secondary">
                <BrandLogo variant="glyph" size={20} className="text-accent" />
                {workspaceTriggerButton}
                {worktreeBranch && !worktreeUnavailable && (
                  <span className="truncate font-mono text-[11px] text-tx-secondary" title={worktreeBranch}>
                    · {worktreeBranch}
                  </span>
                )}
              </div>
              <h1
                className="text-balance text-[clamp(21px,3vw,28px)] leading-tight font-medium tracking-tight text-tx-primary"
                style={{ fontFamily: "var(--ui-font-prose)" }}
              >
                {greeting}
              </h1>
              <div aria-hidden="true" className="pragent-hero-greeting-rule" />
            </div>

            {worktreeNotice}

            {/* 2-column Studio overview cards */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,306px),1fr))] gap-4">
              {/* Activity Heatmap Card */}
              <div className="pragent-hero-card @container flex min-w-0 flex-col justify-between">
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-[13px]">
                  <span className="font-medium text-tx-primary">
                    {t("hero.recentActivity")}
                  </span>
                  {usageReport && (
                    <span className="font-mono text-[11px] text-tx-secondary tabular-nums">
                      {formatUsageTokens(usageReport.totalTokens, locale)} ·{" "}
                      {formatUsd(usageReport.totalCostUsd)}
                    </span>
                  )}
                </div>
                {heatmap ? (
                  <>
                    <div className="pragent-heatmap flex justify-between">
                      {heatmap.weeks.map((week, wIdx) => (
                        <div key={wIdx} className="flex min-w-0 max-w-[14px] flex-1 flex-col">
                          {week.map((cell) => (
                            <span
                              key={cell.date}
                              data-level={cell.level}
                              title={`${cell.date}: ${formatUsageTokens(cell.tokens, locale)}`}
                              className={`pragent-heatmap-cell aspect-square w-full rounded-[2px] ${
                                HEATMAP_CELL_COLORS[cell.level] ?? HEATMAP_CELL_COLORS[0]
                              }`}
                            />
                          ))}
                        </div>
                      ))}
                    </div>
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-1 text-[11px] text-tx-secondary">
                      <span className="tabular-nums">{t("hero.activeDays", { count: activeDaysCount })}</span>
                      <div className="flex items-center gap-1">
                        <span>{t("hero.less")}</span>
                        {HEATMAP_CELL_COLORS.map((cls, idx) => (
                          <span key={idx} data-level={idx} className={`pragent-heatmap-cell size-[8px] rounded-[2px] ${cls}`} />
                        ))}
                        <span>{t("hero.more")}</span>
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex h-[96px] items-center justify-center text-[12px] text-tx-secondary">
                    {t("hero.noLocalUsage")}
                  </div>
                )}
              </div>

              {/* Model Breakdown Card */}
              <div className="pragent-hero-card flex min-w-0 flex-col">
                <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1 text-[13px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-tx-primary">
                    <Sparkles className="h-3.5 w-3.5 text-accent" />
                    <span>{t("hero.topModels")}</span>
                  </span>
                  {usageReport && (
                    <span className="text-[11px] text-tx-secondary tabular-nums">
                      {t("hero.sessionCount", { count: usageReport.totalSessions })}
                    </span>
                  )}
                </div>
                {topModels.length > 0 ? (
                  <div className="flex flex-1 flex-col justify-between gap-3">
                    <div className="pragent-model-bar flex h-[8px] w-full overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--ui-text-primary)_6%,transparent)]">
                      {topModels.map((series) => (
                        <div
                          key={series.key}
                          className="h-full first:rounded-l-full last:rounded-r-full"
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
                            <span className="truncate font-mono text-[11.5px] text-tx-secondary" title={series.label}>{series.label}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-2 font-mono tabular-nums">
                            <span className="text-[11px] text-tx-secondary">
                              {series.sharePct >= 1 ? `${series.sharePct.toFixed(0)}%` : "<1%"}
                            </span>
                            <span className="min-w-[8ch] text-right text-tx-primary">
                              {formatUsageTokens(series.totalTokens, locale)}
                            </span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <div className="flex h-[96px] items-center justify-center text-[12px] text-tx-secondary">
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
                        className="pragent-hero-card flex min-w-0 flex-col gap-1 px-3 py-2.5 text-left cursor-pointer"
                      >
                        <div className="flex w-full items-center gap-[6px] min-w-0">
                          <MessageSquare className="size-[14px] shrink-0 text-tx-secondary" aria-hidden="true" />
                          <span className="truncate text-[13px] font-medium text-tx-primary">
                            <UserFileReferenceText
                              text={sess.name || sess.previewText || t("header.untitledSession")}
                              onOpenFile={null}
                            />
                          </span>
                        </div>
                        <span className="w-full truncate font-mono text-[11px] text-tx-secondary pl-[20px]">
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
            {worktreeUnavailable ? (
              <><GoalBanner /><QueueBanner /></>
            ) : (
              <Composer
                variant="inline"
                topSlot={<><GoalBanner attached /><QueueBanner /></>}
                onPickWorkspace={() => handleOpenFolder()}
              />
            )}
          </div>
        </div>
      </div>
    );
  }

  // Classic Home Layout: centered headline with chat-style bottom-docked composer
  return (
    <div
      {...dropZoneHandlers}
      className="ui-hero-grid pragent-classic-home relative flex flex-1 min-h-0 min-w-0 flex-col overflow-hidden"
    >
      <div aria-hidden="true" className="ui-hero-aura pointer-events-none absolute inset-0" />
      <HomeRippleCanvas enabled={homeRipple} />
      {dragOverlay}

      <div className="relative z-10 flex flex-1 min-h-0 flex-col items-center overflow-y-auto px-4 sm:px-6">
        <div className="my-auto flex w-full max-w-[var(--dsh-composer-card-max-width)] min-w-0 flex-col items-center gap-4 py-6">
          {/* Centered Headline + Responsive Logo */}
          <h1 className="flex items-center justify-center gap-[0.4em] text-balance text-center text-[clamp(22px,2.4vw,34px)] leading-tight font-medium text-tx-primary">
            <BrandLogo
              variant="glyph"
              size={36}
              className="size-[1.15em] shrink-0 text-tx-primary"
            />
            <span style={{ fontFamily: "var(--ui-font-prose)" }}>{t("hero.headline")}</span>
          </h1>
          {worktreeNotice}
        </div>
      </div>

      {/* Bottom-docked Inline Composer matching chat view */}
      <div className="relative z-10 mt-auto min-w-0 dsw-composer-seat pt-[44px] pb-3.5 px-4">
        <AuroraWaveBackdrop />
        <div className="mx-auto w-full max-w-[var(--dsh-composer-card-max-width)] space-y-2">
          <div className="flex flex-wrap items-center gap-2 px-0.5 text-[12px]">
            <div className="inline-flex min-w-0 items-center rounded-[var(--ui-radius-pill)] border border-bd-subtle bg-elevated/90">
              {workspaceTriggerButton}
            </div>
            {worktreeBranch && !worktreeUnavailable && (
              <span title={sessionCwd} className="truncate font-mono text-[11px] text-tx-secondary">
                {t("worktree.label")} · <code>{worktreeBranch}</code>
              </span>
            )}
          </div>
          {worktreeUnavailable ? (
            <><GoalBanner /><QueueBanner /></>
          ) : (
            <Composer
              variant="inline"
              topSlot={<><GoalBanner attached /><QueueBanner /></>}
              onPickWorkspace={() => handleOpenFolder()}
            />
          )}
        </div>
      </div>
    </div>
  );
};
