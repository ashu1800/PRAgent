import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionLive, useSessionStore } from "@/stores/useSessionStore";
import { useSubagentStore } from "@/stores/useSubagentStore";
import { useI18n } from "@/lib/i18n";
import { useBashJobs } from "@/hooks/useBashJobs";
import { useReducedEffects } from "@/lib/useMotionEnabled";
import { durations } from "@/lib/motionTokens";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { subagentToolLabel } from "@/lib/toolSummary";
import { extractFileName } from "@/lib/filePresentation";
import { useWorkspaceStore } from "@/stores/useWorkspaceStore";
import { toolFileDisplayPath } from "@/lib/fileRowMerge";
import {
  blendWaitSample,
  isSilentModelWait,
  isWaitOvertime,
  WAIT_SAMPLE_MIN_MS,
  WAIT_TTFT_BASELINE_MS,
} from "@/lib/waitSignal";
import type { PalettePreset } from "@/lib/experiencePrefs";
import { SwappingText, TextShimmer } from "./MotionPrimitives";
import { LiveFileProgress } from "@/components/tools/LiveFileProgress";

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

function useDocumentVisible() {
  const [documentVisible, setDocumentVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const sync = () => setDocumentVisible(!document.hidden);
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  return documentVisible;
}

/**
 * 4-mode dot loader (`bounce` -> `line` -> `orbit` -> `cross`) with `680ms` polar swirl handover.
 */
const PolarWaitLoader: React.FC<{ active: boolean }> = ({ active }) => {
  const dotRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const reduced = useReducedEffects();

  useEffect(() => {
    const sampleModePoint = (mode: WaitLoaderMode, idx: number, phase: number, animate: boolean): [number, number, number] => {
      let [dx, dy] = WAIT_DOT_POSITIONS[mode][idx];
      let scale = 1;
      if (animate) {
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
      return [dx, dy, scale];
    };

    const applyStatic = (mode: WaitLoaderMode) => {
      for (let idx = 0; idx < 4; idx++) {
        const el = dotRefs.current[idx];
        if (!el) continue;
        const [dx, dy, scale] = sampleModePoint(mode, idx, 0, false);
        el.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${scale.toFixed(2)})`;
      }
    };

    if (reduced || !active) {
      applyStatic(LOADER_MODES[0]);
      return;
    }

    const MORPH_MS = 680;
    const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
    let modeIdx = 0;
    let prevModeIdx = 0;
    let morphStart = -MORPH_MS;
    let raf = 0;
    const start = performance.now();

    const modeTimer = window.setInterval(() => {
      prevModeIdx = modeIdx;
      modeIdx = (modeIdx + 1) % LOADER_MODES.length;
      morphStart = performance.now();
    }, 3200);

    const tick = (now: number) => {
      const phase = (now - start) / 1000;
      const morphT = Math.min(1, Math.max(0, (now - morphStart) / MORPH_MS));
      const blend = easeOutCubic(morphT);
      const curMode = LOADER_MODES[modeIdx];
      const oldMode = LOADER_MODES[prevModeIdx];
      for (let idx = 0; idx < 4; idx++) {
        const el = dotRefs.current[idx];
        if (!el) continue;
        const [tx, ty, ts] = sampleModePoint(curMode, idx, phase, true);
        let dx = tx;
        let dy = ty;
        let scale = ts;
        if (blend < 1 && oldMode !== curMode) {
          const [fx, fy, fs] = sampleModePoint(oldMode, idx, phase, true);
          dx = fx + (tx - fx) * blend;
          dy = fy + (ty - fy) * blend;
          scale = fs + (ts - fs) * blend;
        }
        el.style.transform = `translate3d(${dx.toFixed(2)}px, ${dy.toFixed(2)}px, 0) scale(${scale.toFixed(2)})`;
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      window.clearInterval(modeTimer);
      window.cancelAnimationFrame(raf);
    };
  }, [reduced, active]);

  return (
    <span className="relative inline-flex h-5 w-6 shrink-0 items-center justify-center" aria-hidden="true">
      {[0, 1, 2, 3].map((idx) => (
        <span
          key={idx}
          ref={(el) => {
            dotRefs.current[idx] = el;
          }}
          className="absolute h-1 w-1 rounded-full bg-accent"
        />
      ))}
    </span>
  );
};

/**
 * Palette-tailored 14px activity loader for StickyRunningStatus; respects reduced-motion.
 */
const PaletteWaitLoader: React.FC<{ palettePreset: PalettePreset; active: boolean }> = ({ palettePreset, active }) => {
  const reducedEffects = useReducedEffects();
  const reduced = !active || reducedEffects;

  if (palettePreset === "deepseek") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        <circle
          cx="8"
          cy="8"
          r="5.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeDasharray="18 10"
          className={reduced ? "" : "origin-center animate-spin"}
        />
        <circle
          cx="8"
          cy="8"
          r="2.25"
          fill="currentColor"
          opacity="0.9"
          className={reduced ? "" : "pragent-wait-pulse"}
        />
      </svg>
    );
  }

  if (palettePreset === "claude") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        <g className={reduced ? "" : "pragent-wait-spark-spin"}>
          <path
            d="M8 2.1v2.6M8 11.3v2.6M2.1 8h2.6M11.3 8h2.6M3.8 3.8l1.85 1.85M10.35 10.35l1.85 1.85M12.2 3.8l-1.85 1.85M5.65 10.35L3.8 12.2"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="1.5" fill="currentColor" />
        </g>
      </svg>
    );
  }

  if (palettePreset === "aurora") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        <circle
          cx="8"
          cy="8"
          r="5.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          opacity="0.32"
        />
        <path
          d="M8 2.8a5.2 5.2 0 0 1 5.2 5.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          className={reduced ? "" : "pragent-wait-orbit-spin"}
          style={{ transformBox: "view-box", transformOrigin: "8px 8px" }}
        />
        <circle
          cx="8"
          cy="8"
          r="1.5"
          fill="currentColor"
          className={reduced ? "" : "pragent-wait-pulse"}
        />
      </svg>
    );
  }

  if (palettePreset === "forest") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        {[4, 8, 12].map((cx, i) => (
          <circle
            key={cx}
            cx={cx}
            cy="8"
            r="1.55"
            fill="currentColor"
            className={reduced ? "" : "pragent-wait-wave"}
            style={reduced ? undefined : { animationDelay: `${i * 150}ms` }}
          />
        ))}
      </svg>
    );
  }

  if (palettePreset === "dusk") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        <circle cx="8" cy="8" r="5" fill="none" stroke="currentColor" strokeWidth="0.9" opacity="0.28" />
        <g className={reduced ? "" : "pragent-wait-orbit-spin"}>
          <circle cx="8" cy="3" r="1.5" fill="currentColor" />
          <circle cx="8" cy="13" r="1.1" fill="currentColor" opacity="0.6" />
        </g>
      </svg>
    );
  }

  if (palettePreset === "rose") {
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="h-3.5 w-3.5 shrink-0 text-accent">
        <g className={reduced ? "" : "pragent-wait-petal-spin"}>
          {[0, 120, 240].map((angle) => (
            <ellipse
              key={angle}
              cx="8"
              cy="4.7"
              rx="1.55"
              ry="2.45"
              fill="currentColor"
              opacity="0.72"
              transform={`rotate(${angle} 8 8)`}
            />
          ))}
          <circle cx="8" cy="8" r="1.1" fill="currentColor" />
        </g>
      </svg>
    );
  }

  return <PolarWaitLoader active={active} />;
};

interface StickyRunningStatusProps {
  visible: boolean;
}

export const StickyRunningStatus: React.FC<StickyRunningStatusProps> = React.memo(({ visible }) => {
  const documentVisible = useDocumentVisible();
  const { t } = useI18n();
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const activity = useSessionLive((s) => {
    const parts = s.streaming?.parts;
    const last = parts?.[parts.length - 1];
    if (last?.type === "text" && last.text.trim()) return "generating";
    return last?.type === "thinking" ? "thinking" : null;
  }, visible);
  const liveTools = useSessionLive((s) => s.liveTools, visible);
  const startedAt = useSessionLive((s) => s.streaming?.startedAt, visible);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const waitingForModel = useSessionLive((s) => s.waitingForModel, visible);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const inlineBash = useSessionLive((s) => Boolean(s.liveInlineBash), visible);
  const pendingToolApproval = useSessionStore((s) => s.pendingToolApproval);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const pendingUserQuestion = useSessionStore((s) => s.pendingUserQuestion);
  const runningSubagents = useSubagentStore((s) => {
    const tree = sessionId ? s.subagentTrees[sessionId] : undefined;
    return tree?.subagents.filter((sub) => sub.status === "running").length ?? 0;
  });
  // The run loop deliberately stays open while background jobs finish, so their count is
  // part of "is the agent actually waiting on anything".
  const runningJobs = useBashJobs(sessionId, visible);
  const runningJobCount = runningJobs?.jobs.length ?? 0;

  const runStartRef = useRef<number>(Date.now());
  const wasVisibleRef = useRef(false);
  const sessionRef = useRef<string | undefined>(sessionId);
  const startedAtRef = useRef(startedAt);
  const ttftAvgRef = useRef<number>(WAIT_TTFT_BASELINE_MS);
  /** When the current silent wait began; 0 while the run is visibly active. */
  const waitStartedAtRef = useRef(0);
  const prevSilentWaitRef = useRef(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [lockedPhrase, setLockedPhrase] = useState<string>("");
  const [phraseSettled, setPhraseSettled] = useState(true);
  const lastPhraseChangeAtRef = useRef(0);
  const hasLockedPhraseRef = useRef(false);
  const prevDisplayPhraseRef = useRef("");

  // Sync run clock once per visible run so intermediate tool turns don't snap elapsed back to 0.0s.
  // Switching to another running session must restart the clock instead of continuing the old one.
  useEffect(() => {
    const switched = sessionRef.current !== sessionId;
    if (!visible) {
      sessionRef.current = sessionId;
      startedAtRef.current = startedAt;
      wasVisibleRef.current = false;
      waitStartedAtRef.current = 0;
      prevSilentWaitRef.current = false;
      setLockedPhrase("");
      hasLockedPhraseRef.current = false;
      prevDisplayPhraseRef.current = "";
      setPhraseSettled(true);
      return;
    }
    if (!documentVisible) return;
    const runChanged = startedAtRef.current !== startedAt;
    sessionRef.current = sessionId;
    startedAtRef.current = startedAt;
    if (switched || runChanged || !wasVisibleRef.current) {
      wasVisibleRef.current = true;
      runStartRef.current = startedAt ?? Date.now();
      waitStartedAtRef.current = 0;
      prevSilentWaitRef.current = false;
      setLockedPhrase("");
      hasLockedPhraseRef.current = false;
      prevDisplayPhraseRef.current = "";
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 100);
    return () => window.clearInterval(timer);
  }, [visible, documentVisible, startedAt, sessionId]);

  /** Single source of truth for "which live tool is the status line about". */
  const activeLiveTool = useMemo(() => {
    const tools = Object.values(liveTools);
    // Prefer the executing tool; fall back to arguments still streaming in so the status
    // line ("正在写入 x") appears as soon as the file path is known.
    return (
      tools.find((lt) => lt.status === "running") ??
      tools.find((lt) => lt.status === "streamingArgs")
    );
  }, [liveTools]);

  const cwd = useWorkspaceStore((s) => s.cwd);
  const fileTarget = activeLiveTool ? toolFileDisplayPath(activeLiveTool.arguments, cwd) : "";
  const rawActivity = useMemo(() => {
    const runningTool = activeLiveTool;
    if (runningTool) {
      const name = runningTool.toolName.toLowerCase();
      if (name === "read" || name === "edit" || name === "write") {
        const file = name === "read" && fileTarget ? extractFileName(fileTarget) : fileTarget || "...";
        return t(
          name === "read"
            ? "chat.status.reading"
            : name === "edit"
              ? "chat.status.editing"
              : "chat.status.writing",
          { target: file }
        );
      }
      if (name === "bash") {
        const desc = bashCommandTitle(runningTool.arguments);
        return t("chat.status.runningCmd", {
          target: desc || t("chat.status.commandFallback"),
        });
      }
      if (name === "wait_agent") {
        // Say what the wait is actually for instead of the raw tool name.
        if (runningJobCount > 0) return t("chat.wait.backgroundJobs", { count: runningJobCount });
        if (runningSubagents > 0) return t("chat.wait.subagents", { count: runningSubagents });
      }
      const subagentLabel = subagentToolLabel(name, t);
      if (subagentLabel) return subagentLabel;
      return t("chat.status.runningTool", { target: runningTool.toolName });
    }

    if (activity === "generating") return t("chat.wait.generating");
    if (activity === "thinking") return t("chat.wait.thinking");
    // The turn is over but the run is intentionally parked until an async job (or a
    // subagent) reports back; say what we are waiting for instead of "working".
    if (runningJobCount > 0) {
      return t("chat.wait.backgroundJobs", { count: runningJobCount });
    }
    if (runningSubagents > 0) {
      return t("chat.wait.subagents", { count: runningSubagents });
    }
    return t("chat.wait.running");
  }, [activeLiveTool, activity, fileTarget, t, runningJobCount, runningSubagents]);

  /** The active write/edit call, used to surface live line counts next to its status phrase. */
  const liveFileTool = useMemo(
    () =>
      activeLiveTool &&
      (activeLiveTool.toolName === "write" || activeLiveTool.toolName === "edit")
        ? activeLiveTool
        : undefined,
    [activeLiveTool]
  );

  // Measure first token latency when response text appears.
  const hasVisibleOutput = useSessionLive((s) => Boolean(
    s.streaming?.parts.some(
      (p) => p?.type === "toolCall" || (p?.type === "text" && p.text.trim()) ||
        (p?.type === "thinking" && p.thinking.trim())
    )
  ), visible && waitingForModel);

  // A running tool is a sign of life too: while a tool executes, `streaming` is null, so
  // output-only detection would wrongly call a busy run "unresponsive".
  const hasRunningTool = Boolean(activeLiveTool);
  const silentWait = isSilentModelWait({
    visible,
    waitingForModel,
    hasRunningTool,
    hasVisibleOutput,
    compacting: isCompacting,
    waitingOnBackgroundWork: runningJobCount > 0 || runningSubagents > 0,
    retrying: Boolean(retryInfo),
    inlineBash,
    pendingApproval: Boolean(pendingToolApproval),
    pendingPlanReview: Boolean(pendingPlanReview),
    pendingQuestion: Boolean(pendingUserQuestion),
  });

  // Track silence per wait and learn how long this provider normally takes to wake up.
  useEffect(() => {
    if (!silentWait) {
      const waitedMs = waitStartedAtRef.current
        ? Date.now() - waitStartedAtRef.current
        : 0;
      // Ignore sub-second hand-offs between turns so they cannot drag the baseline down.
      if (prevSilentWaitRef.current && waitedMs >= WAIT_SAMPLE_MIN_MS) {
        ttftAvgRef.current = blendWaitSample(ttftAvgRef.current, waitedMs);
      }
      prevSilentWaitRef.current = false;
      waitStartedAtRef.current = 0;
      return;
    }
    if (!waitStartedAtRef.current) waitStartedAtRef.current = Date.now();
    prevSilentWaitRef.current = true;
  }, [silentWait]);

  // 普通状态限制切换频率。文件目标一旦明确就更新，避免上一文件名与新行数同时出现。
  const hasFileTarget = Boolean(liveFileTool && fileTarget);
  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    const remaining = 1000 - (now - lastPhraseChangeAtRef.current);
    if (hasFileTarget || !hasLockedPhraseRef.current || remaining <= 0) {
      lastPhraseChangeAtRef.current = now;
      hasLockedPhraseRef.current = true;
      setLockedPhrase(rawActivity);
      return;
    }
    const timer = window.setTimeout(() => {
      lastPhraseChangeAtRef.current = Date.now();
      hasLockedPhraseRef.current = true;
      setLockedPhrase(rawActivity);
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [rawActivity, visible, hasFileTarget]);

  const elapsedMs = Math.max(0, nowMs - runStartRef.current);
  const silentWaitMs = waitStartedAtRef.current
    ? Math.max(0, nowMs - waitStartedAtRef.current)
    : 0;
  // Only the current silent wait counts: a long run no longer flags every fresh turn.
  const isOvertime = silentWait && isWaitOvertime(silentWaitMs, ttftAvgRef.current);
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
    const timer = window.setTimeout(() => setPhraseSettled(true), durations.standard);
    return () => window.clearTimeout(timer);
  }, [displayPhrase, visible]);

  if (!visible) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="false"
      title={displayPhrase}
      className="pragent-live-status pointer-events-auto inline-flex max-w-full items-center gap-2.5 rounded-[var(--ui-radius-composer)] border bg-elevated px-3 py-1 text-[11.5px] text-tx-secondary"
    >
      <div className="flex min-w-0 items-center gap-2">
        <PaletteWaitLoader palettePreset={palettePreset} active={documentVisible} />
        <span className="truncate font-medium text-tx-primary">
          <TextShimmer active={phraseSettled && documentVisible} shimmerText={displayPhrase}>
            <SwappingText text={displayPhrase} className="pragent-live-phrase" />
          </TextShimmer>
        </span>
        {liveFileTool && (
          <LiveFileProgress
            toolName={liveFileTool.toolName}
            argumentsObj={liveFileTool.arguments}
            className="shrink-0"
          />
        )}
        {isOvertime && (
          <span className="pragent-live-overtime pragent-animate-popover shrink-0 rounded-full bg-warning-bg px-2 text-[11px] font-medium text-warning">
            {t("chat.wait.overtime")}
          </span>
        )}
      </div>

      <span role="timer" className="shrink-0 border-l border-bd-strong pl-2.5 font-mono text-[11.5px] leading-4 tabular-nums">
        {formatWaitClock(elapsedMs)}
      </span>
    </div>
  );
});
