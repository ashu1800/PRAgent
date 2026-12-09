import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  Compass,
  FolderClosed,
  FolderOpen,
  GitBranch,
  Keyboard,
  MessageSquare,
  Search,
  SlidersHorizontal,
  Sparkles,
  FileSearch,
  ListTodo,
  ArrowUpRight,
} from "lucide-react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { useI18n } from "@/lib/i18n";
import { isMotionReduced } from "@/lib/motion";
import { normalizeWorkspacePathKey } from "@/lib/agentHelpers";
import { appToast } from "@/lib/toast";
import { api } from "@/lib/tauri";
import {
  buildHeatmapGrid,
  formatUsageTokens,
  USAGE_MODEL_PALETTE,
} from "@/lib/usageStats";
import { formatUsd } from "@/lib/modelPricing";
import { BrandLogo } from "@/components/ui/BrandLogo";
import { Composer } from "./Composer";
import { GoalBanner } from "./GoalBanner";
import { QueueBanner } from "./QueueBanner";
import type { UsageStatsReport } from "@/types/ipc";

const PALETTE_RIPPLE_CONFIG: Record<
  string,
  { glyphs: readonly string[]; gap: number; freq: number; speed: number; radius: number }
> = {
  claude: { glyphs: ["·", "+", "◦", "×", "∗", "◇"], gap: 42, freq: 0.055, speed: 0.0045, radius: 210 },
  deepseek: { glyphs: ["·", "+", "×", "◇", "÷", "≡"], gap: 36, freq: 0.072, speed: 0.0056, radius: 195 },
  parchment: { glyphs: ["·", "∗", "※", "—", "◦", "·"], gap: 46, freq: 0.038, speed: 0.0028, radius: 225 },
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

  useEffect(() => {
    if (!enabled || isMotionReduced()) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rippleCfg = PALETTE_RIPPLE_CONFIG[palettePreset] ?? PALETTE_RIPPLE_CONFIG.claude;
    const pointer = { x: -9999, y: -9999, active: false, lastMoveAt: 0 };
    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = parent.clientWidth;
      height = parent.clientHeight;
      dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };

    const draw = (now: number) => {
      rafId = 0;
      if (!width || !height) return;

      const styles = getComputedStyle(document.documentElement);
      const accent = styles.getPropertyValue("--ui-accent").trim() || "#d97757";
      const muted = styles.getPropertyValue("--ui-text-muted").trim() || "#999";
      const monoFont = styles.getPropertyValue("--ui-font-mono").trim() || "monospace";

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.font = `11px ${monoFont}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";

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
          const alpha = 0.055 + wave * 0.36;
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
        } else if (palettePreset === "parchment") {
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
      const rect = canvas.getBoundingClientRect();
      pointer.x = e.clientX - rect.left;
      pointer.y = e.clientY - rect.top;
      pointer.active = true;
      pointer.lastMoveAt = performance.now();
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };
    const onPointerLeave = () => {
      pointer.active = false;
      if (!rafId) {
        rafId = window.requestAnimationFrame(draw);
      }
    };

    resize();
    rafId = window.requestAnimationFrame(draw);
    parent?.addEventListener("pointermove", onPointerMove, { passive: true });
    parent?.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("resize", resize);
    const ro =
      parent && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            resize();
            if (!rafId) rafId = window.requestAnimationFrame(draw);
          })
        : null;
    if (parent && ro) ro.observe(parent);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      parent?.removeEventListener("pointermove", onPointerMove);
      parent?.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("resize", resize);
      ro?.disconnect();
    };
  }, [enabled, palettePreset]);

  if (!enabled) return null;
  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-0"
    />
  );
};

const HeroStarterStrip: React.FC<{ compact?: boolean }> = memo(({ compact = false }) => {
  const { t } = useI18n();
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const sessions = useSessionStore((s) => s.sessions);
  const openSession = useSessionStore((s) => s.openSession);
  const archivedIds = useAppStore((s) => s.archivedSessionIds);

  const recentSessions = useMemo(() => {
    const archived = new Set(archivedIds);
    const activeWsKey = projectCwd ? normalizeWorkspacePathKey(projectCwd) : "";
    const filtered = sessions.filter((s) => !archived.has(s.sessionId) && (s.name || s.previewText));
    const scoped = activeWsKey
      ? filtered.filter((s) => normalizeWorkspacePathKey(s.projectCwd ?? s.cwd) === activeWsKey)
      : filtered;
    const pool = scoped.length > 0 ? scoped : filtered;
    return pool.slice(0, compact ? 2 : 3);
  }, [sessions, archivedIds, projectCwd, compact]);

  const starters = useMemo(
    () => [
      {
        id: "review",
        label: t("hero.starterReview"),
        prompt: t("hero.starterReviewPrompt"),
        Icon: GitBranch,
      },
      {
        id: "explore",
        label: t("hero.starterExplore"),
        prompt: t("hero.starterExplorePrompt"),
        Icon: FileSearch,
      },
      {
        id: "plan",
        label: t("hero.starterPlan"),
        prompt: t("hero.starterPlanPrompt"),
        Icon: ListTodo,
      },
    ],
    [t]
  );

  const applyStarter = (prompt: string) => {
    useSessionStore.getState().setComposerDraft(prompt);
    requestAnimationFrame(() => {
      const ed = document.querySelector<HTMLElement>("[data-composer-input]");
      if (ed) {
        ed.focus();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(ed);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    });
  };

  return (
    <div className="space-y-3">
      {projectCwd && (
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {starters.map(({ id, label, prompt, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => applyStarter(prompt)}
              className="group inline-flex items-center gap-1.5 rounded-full border-[0.5px] border-bd-subtle bg-elevated/85 pl-1.5 pr-3 py-1 text-[11.5px] text-tx-secondary shadow-[0_1px_2px_rgba(0,0,0,0.03)] backdrop-blur-xs transition-all hover:border-accent/45 hover:bg-elevated hover:text-tx-primary hover:shadow-sm cursor-pointer"
            >
              <span className="flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full bg-accent-subtle text-accent transition-transform group-hover:scale-105">
                <Icon className="h-2.5 w-2.5" strokeWidth={1.9} />
              </span>
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}

      {recentSessions.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-center gap-1.5 text-[10.5px] font-medium text-tx-muted">
            <span>{t("hero.resumeRecent")}</span>
          </div>
          <div className={`grid gap-2 ${recentSessions.length === 1 ? "grid-cols-1 max-w-md mx-auto" : recentSessions.length === 2 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1 sm:grid-cols-3"}`}>
            {recentSessions.map((s) => {
              const title = s.name || s.previewText || t("header.untitledSession");
              const wsLabel = (s.projectCwd ?? s.cwd).split(/[\\/]/).filter(Boolean).pop() || s.cwd;
              return (
                <button
                  key={s.sessionPath}
                  type="button"
                  onClick={() =>
                    void openSession(s.sessionPath).catch((err) => {
                      appToast.error(err instanceof Error ? err.message : String(err));
                    })
                  }
                  className="group flex items-center justify-between gap-2 rounded-[var(--ui-radius-card)] border-[0.5px] border-bd-subtle bg-elevated/75 px-3 py-2 text-left backdrop-blur-xs transition-all hover:border-bd-strong hover:bg-elevated cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-tx-primary">
                      <MessageSquare className="h-3 w-3 shrink-0 text-tx-tertiary group-hover:text-accent transition-colors" />
                      <span className="truncate">{title}</span>
                    </div>
                    <div className="mt-0.5 truncate pl-[18px] font-mono text-[10px] text-tx-muted">
                      {wsLabel}
                    </div>
                  </div>
                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-tx-muted opacity-0 transition-opacity group-hover:opacity-100" />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
});
HeroStarterStrip.displayName = "HeroStarterStrip";

export const HeroQuickActions: React.FC = memo(() => {
  const { t } = useI18n();
  const planMode = useSessionStore((s) => s.current?.planMode ?? s.draftPlanMode);
  const chipCls =
    "inline-flex items-center gap-1.5 rounded-[var(--ui-radius-pill)] border border-transparent bg-hover/45 px-2.5 py-1 text-[11px] font-medium text-tx-tertiary transition-colors hover:border-bd-subtle hover:bg-hover hover:text-tx-primary cursor-pointer";

  return (
    <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
      <button
        type="button"
        onClick={() => useSessionStore.getState().togglePlanMode()}
        aria-pressed={planMode}
        className={`${chipCls} ${planMode ? "border-accent/50 bg-accent-subtle text-accent hover:bg-accent/20" : ""}`}
      >
        <Compass className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickPlan")}</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().openSettings("models")}
        className={chipCls}
      >
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickSettings")}</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().setCommandPaletteOpen(true)}
        className={chipCls}
      >
        <Search className="h-3.5 w-3.5 shrink-0" />
        <span>{t("palette.trigger")}</span>
        <kbd className="pragent-kbd rounded bg-hover px-1 py-px font-mono text-[10px] text-tx-muted">Ctrl+K</kbd>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().setShortcutsOpen(true)}
        className={chipCls}
      >
        <Keyboard className="h-3.5 w-3.5 shrink-0" />
        <span>{t("hero.quickShortcuts")}</span>
      </button>
    </div>
  );
});
HeroQuickActions.displayName = "HeroQuickActions";

interface HeroViewProps {
  dropZoneHandlers: Record<string, unknown>;
  dragOverlay: React.ReactNode;
  worktreeBranch?: string;
  worktreeUnavailable: boolean;
  sessionCwd?: string;
  worktreeNotice: React.ReactNode;
  wsMenuOpen: boolean;
  setWsMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  wsMenuRef: React.RefObject<HTMLDivElement | null>;
  handleOpenFolder: (folder?: string) => void;
}

export const HeroView: React.FC<HeroViewProps> = ({
  dropZoneHandlers,
  dragOverlay,
  worktreeBranch,
  worktreeUnavailable,
  sessionCwd,
  worktreeNotice,
  wsMenuOpen,
  setWsMenuOpen,
  wsMenuRef,
  handleOpenFolder,
}) => {
  const { locale, t } = useI18n();
  const projectCwd = useWorkspaceStore((s) => s.projectCwd);
  const recentCwds = useAppStore((s) => s.recentCwds);
  const homeLayout = useAppStore((s) => s.experience.homeLayout);
  const homeRipple = useAppStore((s) => s.experience.homeRipple);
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

  const topModels = useMemo(() => {
    if (!usageReport || homeLayout !== "studio") return [];
    const total = Math.max(1, usageReport.totalTokens);
    return [...usageReport.models]
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 4)
      .map((m, idx) => ({
        key: m.modelKey,
        label: m.modelName || m.modelKey,
        totalTokens: m.totalTokens,
        sharePct: Math.round((m.totalTokens / total) * 100),
        color: USAGE_MODEL_PALETTE[idx % USAGE_MODEL_PALETTE.length],
      }));
  }, [usageReport, homeLayout]);

  const wsName = projectCwd
    ? projectCwd.split(/[\\/]/).filter(Boolean).pop() || projectCwd
    : undefined;

  const workspaceMenuDropdown = wsMenuOpen && (
    <div className="pragent-animate-popover absolute left-0 top-full mt-1.5 max-h-60 w-80 overflow-y-auto rounded-2xl bg-elevated dsw-shadow-popover p-1.5 z-40 text-xs">
      <button
        type="button"
        onClick={() => handleOpenFolder()}
        className="flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-accent hover:bg-hover font-medium cursor-pointer"
      >
        <FolderOpen className="w-3.5 h-3.5" />
        <span>{t("hero.browseFolder")}</span>
      </button>
      {recentCwds.length > 0 && (
        <>
          <div className="my-1 border-t-[0.5px] border-bd-subtle" />
          <div className="px-2.5 py-1 text-[10px] font-medium text-tx-muted">
            {t("hero.recent")}
          </div>
          {recentCwds.map((rc) => (
            <button
              key={rc}
              type="button"
              onClick={() => handleOpenFolder(rc)}
              className="flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-tx-secondary hover:bg-hover hover:text-tx-primary text-left cursor-pointer"
            >
              <FolderOpen className="w-3.5 h-3.5 shrink-0 text-tx-muted" />
              <span className="truncate font-mono text-[11px]">{rc}</span>
            </button>
          ))}
        </>
      )}
    </div>
  );

  const workspaceTriggerButton = (
    <div className="relative flex items-center" ref={wsMenuRef}>
      <button
        type="button"
        onClick={() => (recentCwds.length > 0 ? setWsMenuOpen((v) => !v) : handleOpenFolder())}
        className={`inline-flex items-center gap-1.5 h-7 px-2 rounded-lg text-[12.5px] font-medium text-tx-primary transition-colors cursor-pointer ${
          wsMenuOpen ? "bg-hover" : "hover:bg-hover"
        }`}
      >
        {wsName ? (
          <FolderOpen className="w-3.5 h-3.5 text-accent shrink-0" />
        ) : (
          <FolderClosed className="w-3.5 h-3.5 text-tx-muted shrink-0" />
        )}
        <span className={wsName ? "truncate max-w-[320px]" : "text-tx-tertiary"}>
          {wsName ?? t("hero.chooseWorkspace")}
        </span>
        <ChevronDown className="w-3 h-3 text-tx-muted shrink-0" />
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

        <div className="relative z-10 flex-1 overflow-y-auto px-6 py-8">
          <div className="mx-auto flex w-full max-w-[var(--dsh-composer-card-max-width)] flex-col gap-6">
            {/* Staggered greeting header */}
            <div className="space-y-2">
              <div
                className="dsh-hero-enter flex items-center gap-2.5 text-[12.5px] text-tx-tertiary"
                style={{ animation: "pragent-fade-in 380ms cubic-bezier(0.22,1,0.36,1)" }}
              >
                <BrandLogo variant="glyph" size={20} className="text-accent" />
                <span>{workspaceTriggerButton}</span>
                {worktreeBranch && !worktreeUnavailable && (
                  <span className="font-mono text-[11px] text-tx-muted">
                    · {worktreeBranch}
                  </span>
                )}
              </div>
              <h1
                className="dsh-hero-enter text-[28px] leading-[36px] font-medium tracking-tight text-tx-primary"
                style={{
                  fontFamily: "var(--ui-font-prose)",
                  animation: "pragent-popover-in 440ms cubic-bezier(0.22,1,0.36,1) 60ms both",
                }}
              >
                {greeting}
              </h1>
              <div aria-hidden="true" className="pragent-hero-greeting-rule" />
              <p
                className="dsh-hero-enter text-[13.5px] text-tx-secondary"
                style={{
                  animation: "pragent-popover-in 440ms cubic-bezier(0.22,1,0.36,1) 130ms both",
                }}
              >
                {t("hero.headline")}
              </p>
            </div>

            {worktreeNotice}

            {/* 2-column Studio overview cards */}
            <div
              className="dsh-hero-enter grid grid-cols-1 gap-3.5 md:grid-cols-2"
              style={{ animation: "pragent-popover-in 480ms cubic-bezier(0.22,1,0.36,1) 180ms both" }}
            >
              {/* Activity Heatmap Card */}
              <div className="pragent-hero-card rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]/90 p-4 backdrop-blur-xs dsw-shadow-card">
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
                  <div className="flex gap-[3px] overflow-x-auto pb-1">
                    {heatmap.weeks.map((week, wIdx) => (
                      <div key={wIdx} className="flex flex-col gap-[3px] shrink-0">
                        {week.map((cell) => (
                          <span
                            key={cell.date}
                            data-level={cell.level}
                            title={`${cell.date}: ${formatUsageTokens(cell.tokens, locale)}`}
                            className={`pragent-heatmap-cell h-[9px] w-[9px] rounded-[2px] ${
                              HEATMAP_CELL_COLORS[cell.level] ?? HEATMAP_CELL_COLORS[0]
                            }`}
                          />
                        ))}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-[82px] items-center justify-center text-[12px] text-tx-muted">
                    {t("hero.noLocalUsage")}
                  </div>
                )}
              </div>

              {/* Model Breakdown Card */}
              <div className="pragent-hero-card rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]/90 p-4 backdrop-blur-xs dsw-shadow-card">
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
                  <div className="space-y-2">
                    {topModels.map((series) => (
                      <div key={series.key} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-[11.5px]">
                          <span className="truncate text-tx-secondary">{series.label}</span>
                          <span className="font-mono text-tx-primary tabular-nums">
                            {formatUsageTokens(series.totalTokens, locale)}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface">
                          <div
                            className="pragent-model-bar h-full rounded-full"
                            style={{
                              width: `${Math.max(4, series.sharePct)}%`,
                              backgroundColor: series.color,
                            }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex h-[82px] items-center justify-center text-[12px] text-tx-muted">
                    {t("hero.noModelUsage")}
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-3 pt-1">
              <HeroStarterStrip />
              <HeroQuickActions />
            </div>
          </div>
        </div>

        {/* Sticky Inline Composer anchored at bottom */}
        <div className="relative z-10 mt-auto dsw-composer-seat pt-6 pb-3 px-4">
          <div className="mx-auto w-full max-w-[var(--dsh-composer-card-max-width)] space-y-2">
            <GoalBanner />
            <QueueBanner />
            {!worktreeUnavailable && (
              <Composer variant="inline" onPickWorkspace={() => handleOpenFolder()} />
            )}
          </div>
        </div>
      </div>
    );
  }

  // Classic Centered Hero Layout (DSH default)
  const classicWorkspaceTray = (
    <div className="flex items-center justify-between gap-2 rounded-b-[var(--ui-radius-hero-composer)] border border-t-0 border-bd-strong/80 bg-surface/80 px-3.5 py-2 text-[12px] backdrop-blur-xs">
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
      className="ui-hero-grid relative flex flex-1 min-h-0 min-w-0 flex-col items-center justify-center px-6 pb-10"
    >
      <div aria-hidden="true" className="ui-hero-aura pointer-events-none absolute inset-0" />
      <HomeRippleCanvas enabled={homeRipple} />
      {dragOverlay}

      <div className="relative z-10 w-full max-w-[var(--dsh-composer-card-max-width)] min-w-0 flex flex-col gap-3">
        {/* Centered Headline + Responsive Logo */}
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-3 text-[28px] leading-[36px] font-medium tracking-tight text-tx-primary mb-2">
          <BrandLogo
            variant="glyph"
            size={32}
            className="text-tx-primary drop-shadow-[0_2px_10px_color-mix(in_srgb,var(--ui-accent)_22%,transparent)] transition-transform duration-300 hover:-rotate-6 hover:scale-105"
          />
          <span style={{ fontFamily: "var(--ui-font-prose)" }}>{t("hero.headline")}</span>
        </div>

        {worktreeNotice}
        <GoalBanner />
        <QueueBanner />
        {!worktreeUnavailable && (
          <Composer
            variant="card"
            onPickWorkspace={() => handleOpenFolder()}
            bottomTray={classicWorkspaceTray}
          />
        )}
        <HeroQuickActions />
        <HeroStarterStrip compact />
      </div>
    </div>
  );
};
