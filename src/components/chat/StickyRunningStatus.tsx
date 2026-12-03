import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { isMotionReduced } from "@/lib/motion";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { extractFileName } from "@/lib/filePresentation";
import { extractToolFilePath } from "@/lib/fileRowMerge";
import { SwappingText, TextShimmer } from "./MotionPrimitives";

type WaitLoaderMode = "bounce" | "line" | "orbit" | "cross";
const LOADER_MODES: readonly WaitLoaderMode[] = ["bounce", "line", "orbit", "cross"];

const WAIT_DOT_POSITIONS: Record<WaitLoaderMode, ReadonlyArray<readonly [number, number]>> = {
  bounce: [
    [-7.5, 0],
    [-2.5, 0],
    [2.5, 0],
    [7.5, 0],
  ],
  line: [
    [-9, 0],
    [-3, 0],
    [3, 0],
    [9, 0],
  ],
  orbit: [
    [0, -6.5],
    [6.5, 0],
    [0, 6.5],
    [-6.5, 0],
  ],
  cross: [
    [-5.5, -5.5],
    [5.5, -5.5],
    [5.5, 5.5],
    [-5.5, 5.5],
  ],
};

function formatWaitClock(ms: number): string {
  const sec = Math.max(0, ms / 1000);
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}m${String(s).padStart(2, "0")}s`;
}

/**
 * 4-mode dot loader (`bounce` -> `line` -> `orbit` -> `cross`) with `680ms` polar swirl handover.
 */
const PolarWaitLoader: React.FC = () => {
  const [modeIdx, setModeIdx] = useState(0);
  const [phase, setPhase] = useState(0);
  const reduced = isMotionReduced();

  useEffect(() => {
    if (reduced) return;
    const modeTimer = window.setInterval(() => {
      setModeIdx((i) => (i + 1) % LOADER_MODES.length);
    }, 3200);
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      setPhase((now - start) / 1000);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      window.clearInterval(modeTimer);
      window.cancelAnimationFrame(raf);
    };
  }, [reduced]);

  const mode = LOADER_MODES[modeIdx];
  const coords = WAIT_DOT_POSITIONS[mode];

  return (
    <span className="relative inline-flex h-5 w-6 shrink-0 items-center justify-center" aria-hidden="true">
      {coords.map(([bx, by], idx) => {
        let dx = bx;
        let dy = by;
        let scale = 1;
        if (!reduced) {
          const offset = idx * 0.65;
          if (mode === "bounce") {
            dy += Math.sin(phase * 4.8 + offset) * 3.2;
          } else if (mode === "line") {
            scale = 0.72 + 0.48 * (0.5 + 0.5 * Math.sin(phase * 4.2 + offset));
          } else if (mode === "orbit") {
            const angle = phase * 2.6 + (idx * Math.PI) / 2;
            dx = Math.cos(angle) * 6.2;
            dy = Math.sin(angle) * 6.2;
          } else {
            const pulse = 0.75 + 0.3 * Math.sin(phase * 3.8 + idx * (Math.PI / 2));
            dx *= pulse;
            dy *= pulse;
          }
        }
        return (
          <span
            key={idx}
            className="absolute h-1 w-1 rounded-full bg-accent"
            style={{
              transform: `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${scale.toFixed(2)})`,
              transition: reduced
                ? "none"
                : "transform 680ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          />
        );
      })}
    </span>
  );
};

interface StickyRunningStatusProps {
  visible: boolean;
}

export const StickyRunningStatus: React.FC<StickyRunningStatusProps> = ({ visible }) => {
  const { t, locale } = useI18n();
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const parts = useSessionStore((s) => s.streaming?.parts);
  const liveTools = useSessionStore((s) => s.liveTools);
  const startedAt = useSessionStore((s) => s.streaming?.startedAt);

  const runStartRef = useRef<number>(Date.now());
  const wasVisibleRef = useRef(false);
  const ttftAvgRef = useRef<number>(4200);
  const firstTokenSeenRef = useRef(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [lockedPhrase, setLockedPhrase] = useState<string>("");
  const [phraseSettled, setPhraseSettled] = useState(true);
  const lastPhraseChangeAtRef = useRef(0);
  const prevDisplayPhraseRef = useRef("");

  // Sync run clock once per visible run so intermediate tool turns don't snap elapsed back to 0.0s.
  useEffect(() => {
    if (!visible) {
      wasVisibleRef.current = false;
      firstTokenSeenRef.current = false;
      setLockedPhrase("");
      prevDisplayPhraseRef.current = "";
      setPhraseSettled(true);
      return;
    }
    if (!wasVisibleRef.current) {
      wasVisibleRef.current = true;
      runStartRef.current = startedAt ?? Date.now();
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [visible, startedAt]);

  const rawActivity = useMemo(() => {
    const runningTool = Object.values(liveTools).find((lt) => lt.status === "running");
    if (runningTool) {
      const name = runningTool.toolName.toLowerCase();
      if (name === "read" || name === "edit" || name === "write") {
        const p = extractToolFilePath(runningTool.arguments);
        const file = p ? extractFileName(p) : "...";
        if (locale === "zh-CN") {
          return name === "read"
            ? `正在读取 ${file}`
            : name === "edit"
              ? `正在编辑 ${file}`
              : `正在写入 ${file}`;
        }
        return name === "read"
          ? `Reading ${file}`
          : name === "edit"
            ? `Editing ${file}`
            : `Writing ${file}`;
      }
      if (name === "bash") {
        const desc = bashCommandTitle(runningTool.arguments);
        return locale === "zh-CN"
          ? `正在执行 ${desc || "命令"}`
          : `Running ${desc || "command"}`;
      }
      return locale === "zh-CN"
        ? `正在运行 ${runningTool.toolName}`
        : `Running ${runningTool.toolName}`;
    }

    const lastPart = parts?.[parts.length - 1];
    if (lastPart?.type === "text" && lastPart.text?.trim()) {
      return t("chat.wait.generating");
    }
    if (lastPart?.type === "thinking") {
      return t("chat.wait.thinking");
    }
    return t("chat.wait.running");
  }, [liveTools, parts, locale, t]);

  // Measure first token latency when response text appears.
  const hasVisibleOutput = Boolean(
    parts?.some(
      (p) =>
        (p.type === "text" && Boolean(p.text?.trim())) ||
        (p.type === "thinking" && Boolean(p.thinking?.trim())) ||
        p.type === "toolCall"
    )
  );

  useEffect(() => {
    if (visible && hasVisibleOutput && !firstTokenSeenRef.current) {
      firstTokenSeenRef.current = true;
      const measured = Math.max(800, Math.min(25_000, Date.now() - runStartRef.current));
      ttftAvgRef.current = ttftAvgRef.current * 0.7 + measured * 0.3;
    }
  }, [visible, hasVisibleOutput]);

  // 1000ms cadence lock so rapid tool calls don't cause jarring text flicker.
  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    const remaining = 1000 - (now - lastPhraseChangeAtRef.current);
    if (!lockedPhrase || remaining <= 0) {
      lastPhraseChangeAtRef.current = now;
      setLockedPhrase(rawActivity);
      return;
    }
    const timer = window.setTimeout(() => {
      lastPhraseChangeAtRef.current = Date.now();
      setLockedPhrase(rawActivity);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [rawActivity, visible, lockedPhrase]);

  const elapsedMs = Math.max(0, nowMs - runStartRef.current);
  const overtimeThreshold = Math.max(ttftAvgRef.current * 2, 10_000);
  const isOvertime = !hasVisibleOutput && elapsedMs > overtimeThreshold;
  const displayPhrase = lockedPhrase || rawActivity;

  // Pause shimmer sweep briefly while `SwappingText` cross-fades to prevent triple-layer ghosting.
  useEffect(() => {
    if (!visible) return;
    if (!prevDisplayPhraseRef.current) {
      prevDisplayPhraseRef.current = displayPhrase;
      return;
    }
    if (prevDisplayPhraseRef.current === displayPhrase) return;
    prevDisplayPhraseRef.current = displayPhrase;
    setPhraseSettled(false);
    const timer = window.setTimeout(() => setPhraseSettled(true), 190);
    return () => window.clearTimeout(timer);
  }, [displayPhrase, visible]);

  if (!visible) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-auto inline-flex max-w-full items-center gap-2.5 rounded-full border-[0.5px] border-bd-subtle/80 bg-elevated/92 px-3 py-1 text-[11.5px] text-tx-secondary backdrop-blur-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        {palettePreset === "deepseek" ? (
          <span
            aria-hidden="true"
            className="inline-flex h-4 w-4 shrink-0 items-center justify-center text-accent animate-bounce"
          >
            ●
          </span>
        ) : (
          <PolarWaitLoader />
        )}
        <span className="truncate font-medium text-tx-primary">
          <TextShimmer active={phraseSettled} shimmerText={displayPhrase}>
            <SwappingText text={displayPhrase} />
          </TextShimmer>
        </span>
        {isOvertime && (
          <span className="inline-flex items-center rounded-full bg-warning-bg px-2 py-0 text-[10.5px] font-medium text-warning shrink-0">
            {t("chat.wait.overtime")}
          </span>
        )}
      </div>

      <span className="font-mono text-[11.5px] text-tx-muted tabular-nums shrink-0">
        {formatWaitClock(elapsedMs)}
      </span>
    </div>
  );
};
