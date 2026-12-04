import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useConfigStore } from "@/stores/useConfigStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { summarizeSessionPanelMetrics } from "@/lib/sessionMetrics";
import { formatUsd } from "@/lib/modelPricing";
import { formatContextTokens } from "@/lib/contextStats";
import { isMotionReduced } from "@/lib/motion";
import { useI18n } from "@/lib/i18n";

type MascotFrame =
  | "idle"
  | "idle-look"
  | "idle-spout"
  | "typing"
  | "thinking"
  | "conducting"
  | "building"
  | "compacting"
  | "notification"
  | "error"
  | "happy"
  | "sleeping"
  | "waking"
  | "poke-left"
  | "poke-right"
  | "tickle"
  | "drag";

interface SheetMeta {
  frames: number;
  w: number;
  h: number;
  still: number;
  columns?: number;
  durs?: readonly number[];
}

const DEEPY_FRAME_MS = 50;
const DEEPY_SHEETS: Record<MascotFrame, SheetMeta> = {
  idle: { frames: 48, w: 36, h: 24, still: 0 },
  "idle-look": { frames: 68, w: 37, h: 39, still: 0 },
  "idle-spout": { frames: 64, w: 39, h: 33, still: 0 },
  thinking: { frames: 48, w: 47, h: 44, still: 20 },
  typing: { frames: 48, w: 52, h: 33, still: 16 },
  conducting: { frames: 48, w: 51, h: 50, still: 6 },
  building: { frames: 48, w: 50, h: 50, still: 0 },
  error: { frames: 48, w: 45, h: 33, still: 24 },
  happy: { frames: 52, w: 52, h: 45, still: 44 },
  notification: { frames: 32, w: 47, h: 43, still: 12 },
  compacting: { frames: 56, w: 46, h: 36, still: 20 },
  sleeping: { frames: 64, w: 44, h: 48, still: 10 },
  waking: { frames: 30, w: 44, h: 46, still: 29 },
  "poke-left": { frames: 40, w: 50, h: 34, still: 0 },
  "poke-right": { frames: 40, w: 44, h: 34, still: 0 },
  tickle: { frames: 48, w: 43, h: 33, still: 0 },
  drag: { frames: 24, w: 41, h: 46, still: 0 },
};

const WHALEGIRL_SHEETS: Record<MascotFrame, SheetMeta> = {
  idle: {
    frames: 21, w: 69, h: 66, still: 0, columns: 21,
    durs: [700, 280, 280, 240, 360, 60, 90, 60, 650, 280, 280, 240, 420, 60, 80, 60, 140, 60, 80, 60, 800],
  },
  "idle-look": {
    frames: 13, w: 69, h: 66, still: 0, columns: 13,
    durs: [500, 420, 70, 80, 70, 380, 420, 110, 420, 140, 140, 140, 400],
  },
  "idle-spout": {
    frames: 11, w: 69, h: 66, still: 0, columns: 11,
    durs: [450, 260, 110, 110, 130, 150, 170, 170, 170, 350, 400],
  },
  thinking: {
    frames: 17, w: 69, h: 66, still: 0, columns: 17,
    durs: [220, 220, 260, 260, 260, 300, 170, 170, 170, 170, 170, 170, 90, 110, 200, 200, 260],
  },
  typing: {
    frames: 14, w: 69, h: 66, still: 0, columns: 14,
    durs: [150, 170, 150, 170, 150, 170, 210, 150, 170, 150, 170, 150, 170, 210],
  },
  conducting: {
    frames: 12, w: 69, h: 66, still: 0, columns: 12,
    durs: [150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150, 150],
  },
  building: {
    frames: 24, w: 69, h: 66, still: 0, columns: 24,
    durs: [130, 100, 80, 90, 100, 120, 90, 130, 130, 100, 80, 90, 100, 120, 90, 130, 130, 100, 80, 90, 100, 120, 90, 130],
  },
  error: {
    frames: 10, w: 69, h: 66, still: 0, columns: 10,
    durs: [90, 80, 80, 80, 90, 200, 200, 160, 200, 300],
  },
  happy: {
    frames: 11, w: 69, h: 66, still: 0, columns: 11,
    durs: [200, 90, 90, 100, 100, 100, 100, 110, 110, 120, 400],
  },
  notification: {
    frames: 8, w: 69, h: 66, still: 0, columns: 8,
    durs: [110, 110, 110, 110, 110, 110, 110, 110],
  },
  compacting: {
    frames: 10, w: 69, h: 66, still: 0, columns: 10,
    durs: [300, 130, 130, 130, 130, 200, 100, 160, 220, 240],
  },
  sleeping: {
    frames: 6, w: 69, h: 66, still: 0, columns: 6,
    durs: [330, 330, 330, 330, 330, 330],
  },
  waking: {
    frames: 11, w: 69, h: 66, still: 0, columns: 11,
    durs: [420, 110, 120, 100, 100, 110, 200, 70, 80, 70, 500],
  },
  "poke-left": {
    frames: 11, w: 69, h: 66, still: 0, columns: 11,
    durs: [300, 110, 90, 90, 200, 140, 140, 240, 200, 200, 400],
  },
  "poke-right": {
    frames: 11, w: 69, h: 66, still: 0, columns: 11,
    durs: [300, 110, 90, 90, 200, 140, 140, 240, 200, 200, 400],
  },
  tickle: {
    frames: 14, w: 69, h: 66, still: 0, columns: 14,
    durs: [90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 90, 200, 400],
  },
  drag: {
    frames: 10, w: 69, h: 66, still: 0, columns: 10,
    durs: [90, 90, 90, 90, 90, 90, 90, 90, 90, 90],
  },
};

interface MascotWidgetProps {
  isHeroPhase: boolean;
}

const POS_STORAGE_KEY = "pragent-mascot-pos-v1";

function loadSavedOffset(): { x: number; y: number } {
  if (typeof localStorage === "undefined") return { x: 0, y: 0 };
  try {
    const raw = localStorage.getItem(POS_STORAGE_KEY);
    if (!raw) return { x: 0, y: 0 };
    const p = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (typeof p.x === "number" && typeof p.y === "number") {
      return {
        x: Math.max(-420, Math.min(40, p.x)),
        y: Math.max(-420, Math.min(20, p.y)),
      };
    }
  } catch {
    // ignore
  }
  return { x: 0, y: 0 };
}

export const MascotWidget: React.FC<MascotWidgetProps> = ({ isHeroPhase }) => {
  const mascotKind = useAppStore((s) => s.experience.mascotKind);
  const mascotScope = useAppStore((s) => s.experience.mascotScope);
  const hidden = mascotKind === "off" || (mascotScope === "home" && !isHeroPhase);
  if (hidden) return null;
  return <MascotWidgetInner mascotKind={mascotKind} isHeroPhase={isHeroPhase} />;
};

const MascotWidgetInner: React.FC<{
  mascotKind: Exclude<ReturnType<typeof useAppStore.getState>["experience"]["mascotKind"], "off">;
  isHeroPhase: boolean;
}> = ({ mascotKind, isHeroPhase }) => {
  const { t } = useI18n();
  const draft = useSessionStore((s) => s.composerDraft);
  const isRunning = useSessionStore((s) => s.isRunning);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const lastError = useSessionStore((s) => s.lastError);
  const hasPrompt = useSessionStore((s) =>
    Boolean(s.pendingUserQuestion || s.pendingToolApproval || s.pendingPlanReview)
  );
  const streamLastType = useSessionStore((s) => {
    const parts = s.streaming?.parts;
    return parts && parts.length > 0 ? parts[parts.length - 1]?.type : undefined;
  });
  const liveTools = useSessionStore((s) => s.liveTools);
  const entries = useSessionStore((s) => s.current?.linearEntries);
  const providers = useConfigStore((s) => s.bundle?.resolvedProviders);

  const [offset, setOffset] = useState<{ x: number; y: number }>(() => loadSavedOffset());
  const [dragging, setDragging] = useState(false);
  const [reaction, setReaction] = useState<MascotFrame | null>(null);
  const [idleVariant, setIdleVariant] = useState<MascotFrame>("idle");
  const [userTyping, setUserTyping] = useState(false);
  const [sleeping, setSleeping] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [frameIdx, setFrameIdx] = useState(0);

  const reactionTimerRef = useRef<number | null>(null);
  const typingTimerRef = useRef<number | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const pokeCountRef = useRef(0);
  const wasRunningRef = useRef(isRunning);
  const sleepingRef = useRef(sleeping);
  sleepingRef.current = sleeping;
  const offsetRef = useRef(offset);
  offsetRef.current = offset;
  const dragStateRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);

  const metrics = useMemo(
    () => (hovered ? summarizeSessionPanelMetrics(entries, providers) : null),
    [hovered, entries, providers]
  );

  // Mark activity whenever draft changes or run state transitions
  useEffect(() => {
    lastActivityRef.current = Date.now();
    if (sleepingRef.current) {
      setSleeping(false);
      setReaction("waking");
      if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
      reactionTimerRef.current = window.setTimeout(() => setReaction(null), 900);
    }
    if (draft) {
      setUserTyping(true);
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
      typingTimerRef.current = window.setTimeout(() => setUserTyping(false), 800);
    } else {
      if (typingTimerRef.current) {
        window.clearTimeout(typingTimerRef.current);
        typingTimerRef.current = null;
      }
      setUserTyping(false);
    }
  }, [draft, isRunning]);

  // Celebrate turn completion softly with `happy` sprite
  useEffect(() => {
    if (wasRunningRef.current && !isRunning && !lastError) {
      setReaction("happy");
      if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
      reactionTimerRef.current = window.setTimeout(() => setReaction(null), 1500);
    }
    wasRunningRef.current = isRunning;
  }, [isRunning, lastError]);

  useEffect(() => {
    return () => {
      if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
      if (typingTimerRef.current) window.clearTimeout(typingTimerRef.current);
    };
  }, []);

  // Idle look/spout cycle + 90s sleep timeout
  useEffect(() => {
    const idleTimer = window.setInterval(() => {
      if (isMotionReduced()) return;
      const idleAge = Date.now() - lastActivityRef.current;
      if (!isRunning && idleAge > 90_000) {
        setSleeping(true);
        return;
      }
      setIdleVariant((prev) =>
        prev === "idle" ? "idle-look" : prev === "idle-look" ? "idle-spout" : "idle"
      );
    }, 3600);
    return () => {
      window.clearInterval(idleTimer);
    };
  }, [mascotKind, isRunning]);

  const hidden = false;

  const hasToolRunning = Object.values(liveTools).some((lt) => lt.status === "running");

  let animKey: MascotFrame = idleVariant;
  if (dragging) {
    animKey = "drag";
  } else if (reaction) {
    animKey = reaction;
  } else if (lastError) {
    animKey = "error";
  } else if (hasPrompt) {
    animKey = "notification";
  } else if (isCompacting) {
    animKey = "compacting";
  } else if (isRunning) {
    if (hasToolRunning) animKey = "building";
    else if (streamLastType === "thinking") animKey = "thinking";
    else if (streamLastType === "text") animKey = "conducting";
    else animKey = "thinking";
  } else if (userTyping) {
    animKey = "typing";
  } else if (sleeping) {
    animKey = "sleeping";
  }

  const sheetTable = mascotKind === "whalegirl" ? WHALEGIRL_SHEETS : DEEPY_SHEETS;
  const sheet = sheetTable[animKey];

  // Sprite-sheet frame stepper (50ms uniform for Deepy, per-frame durs for Whalegirl)
  useEffect(() => {
    if (hidden) return;
    if (isMotionReduced()) {
      setFrameIdx(sheet.still);
      return;
    }
    setFrameIdx(0);
    let current = 0;
    let timer = 0;
    const advance = () => {
      current = (current + 1) % sheet.frames;
      setFrameIdx(current);
      const delay = sheet.durs ? (sheet.durs[current] ?? 100) : DEEPY_FRAME_MS;
      timer = window.setTimeout(advance, delay);
    };
    const initialDelay = sheet.durs ? (sheet.durs[0] ?? 100) : DEEPY_FRAME_MS;
    timer = window.setTimeout(advance, initialDelay);
    return () => window.clearTimeout(timer);
  }, [animKey, mascotKind, hidden, sheet]);

  if (hidden) return null;

  const scale = mascotKind === "whalegirl" ? 0.85 : 1.15;
  const cols = sheet.columns ?? 8;
  const rows = Math.ceil(sheet.frames / cols);
  const cellW = Math.round(sheet.w * scale);
  const cellH = Math.round(sheet.h * scale);
  const safeIdx = frameIdx % sheet.frames;
  const col = safeIdx % cols;
  const row = Math.floor(safeIdx / cols);
  const spriteUrl = `/mascot/${mascotKind}/${animKey}.png`;
  const showBubble = hovered && ((metrics?.totalTokens ?? 0) > 0 || isHeroPhase);

  return (
    <div
      style={{
        transform: `translate3d(${offset.x}px, ${offset.y}px, 0)`,
      }}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className="pointer-events-none fixed bottom-20 right-5 z-25 flex flex-col items-end select-none"
    >
      {showBubble && (
        <div
          className="pointer-events-auto mb-1.5 rounded-[10px] border border-bd-strong bg-elevated/95 px-2.5 py-1 text-[11px] text-tx-primary dsw-shadow-popover backdrop-blur-xs"
          style={{ fontFamily: '"Claude Style Pixel", var(--ui-font-mono)' }}
        >
          {metrics && metrics.totalTokens > 0 ? (
            <span className="tabular-nums">
              {formatContextTokens(metrics.totalTokens)} tok · {formatUsd(metrics.totalCostUsd)}
            </span>
          ) : (
            <span>{t("mascot.ready")}</span>
          )}
        </div>
      )}

      <button
        type="button"
        aria-label={t("mascot.label")}
        title={mascotKind === "whalegirl" ? "WhaleGirl" : "Deepy"}
        onPointerDown={(e) => {
          e.preventDefault();
          dragStateRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: offset.x,
            origY: offset.y,
            moved: false,
          };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragStateRef.current;
          if (!d) return;
          const dx = e.clientX - d.startX;
          const dy = e.clientY - d.startY;
          if (!d.moved && Math.hypot(dx, dy) > 4) {
            d.moved = true;
            setDragging(true);
          }
          if (d.moved) {
            const nextOffset = {
              x: Math.max(-420, Math.min(40, d.origX + dx)),
              y: Math.max(-420, Math.min(20, d.origY + dy)),
            };
            offsetRef.current = nextOffset;
            setOffset(nextOffset);
          }
        }}
        onPointerUp={(e) => {
          const d = dragStateRef.current;
          dragStateRef.current = null;
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          if (!d) return;
          if (d.moved) {
            const dx = e.clientX - d.startX;
            const dy = e.clientY - d.startY;
            const finalOffset = {
              x: Math.max(-420, Math.min(40, d.origX + dx)),
              y: Math.max(-420, Math.min(20, d.origY + dy)),
            };
            offsetRef.current = finalOffset;
            setOffset(finalOffset);
            try {
              localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(finalOffset));
            } catch {
              // ignore
            }
          } else {
            lastActivityRef.current = Date.now();
            setSleeping(false);
            pokeCountRef.current += 1;
            const nextReaction: MascotFrame =
              pokeCountRef.current % 3 === 0
                ? "tickle"
                : pokeCountRef.current % 2 === 0
                  ? "poke-right"
                  : "poke-left";
            setReaction(nextReaction);
            if (reactionTimerRef.current) window.clearTimeout(reactionTimerRef.current);
            reactionTimerRef.current = window.setTimeout(() => setReaction(null), 950);
          }
        }}
        onPointerCancel={(e) => {
          dragStateRef.current = null;
          setDragging(false);
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
        }}
        className="pointer-events-auto relative flex items-center justify-center rounded-xl transition-transform hover:scale-105 active:scale-95 cursor-grab active:cursor-grabbing focus-visible:ring-2 focus-visible:ring-accent"
        style={{ width: `${cellW}px`, height: `${cellH}px` }}
      >
        <span
          aria-hidden="true"
          className="block h-full w-full overflow-hidden"
          style={{
            backgroundImage: `url("${spriteUrl}")`,
            backgroundRepeat: "no-repeat",
            backgroundSize: `${cols * cellW}px ${rows * cellH}px`,
            backgroundPosition: `${-col * cellW}px ${-row * cellH}px`,
            imageRendering: "pixelated",
          }}
        />
      </button>
    </div>
  );
};
