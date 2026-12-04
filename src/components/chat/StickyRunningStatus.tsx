import React, { useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useI18n } from "@/lib/i18n";
import { useBashJobs } from "@/hooks/useBashJobs";
import { isMotionReduced } from "@/lib/motion";
import { bashCommandTitle } from "@/lib/agentHelpers";
import { extractFileName } from "@/lib/filePresentation";
import { extractToolFilePath } from "@/lib/fileRowMerge";
import {
  blendWaitSample,
  isSilentModelWait,
  isWaitOvertime,
  WAIT_SAMPLE_MIN_MS,
  WAIT_TTFT_BASELINE_MS,
} from "@/lib/waitSignal";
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

/**
 * 4-mode dot loader (`bounce` -> `line` -> `orbit` -> `cross`) with `680ms` polar swirl handover.
 */
const PolarWaitLoader: React.FC = () => {
  const dotRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const reduced = isMotionReduced();

  useEffect(() => {
    const applyDots = (mode: WaitLoaderMode, phase: number, animate: boolean) => {
      const coords = WAIT_DOT_POSITIONS[mode];
      for (let idx = 0; idx < coords.length; idx++) {
        const el = dotRefs.current[idx];
        if (!el) continue;
        let [dx, dy] = coords[idx];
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
        el.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${scale.toFixed(2)})`;
      }
    };

    if (reduced) {
      applyDots(LOADER_MODES[0], 0, false);
      return;
    }

    let modeIdx = 0;
    const modeTimer = window.setInterval(() => {
      modeIdx = (modeIdx + 1) % LOADER_MODES.length;
    }, 3200);
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      applyDots(LOADER_MODES[modeIdx], (now - start) / 1000, true);
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      window.clearInterval(modeTimer);
      window.cancelAnimationFrame(raf);
    };
  }, [reduced]);

  return (
    <span className="relative inline-flex h-5 w-6 shrink-0 items-center justify-center" aria-hidden="true">
      {[0, 1, 2, 3].map((idx) => (
        <span
          key={idx}
          ref={(el) => {
            dotRefs.current[idx] = el;
          }}
          className="absolute h-1 w-1 rounded-full bg-accent"
          style={{
            transition: reduced
              ? "none"
              : "transform 680ms cubic-bezier(0.22, 1, 0.36, 1)",
          }}
        />
      ))}
    </span>
  );
};

interface StickyRunningStatusProps {
  visible: boolean;
}

export const StickyRunningStatus: React.FC<StickyRunningStatusProps> = ({ visible }) => {
  const { t } = useI18n();
  const palettePreset = useAppStore((s) => s.experience.palettePreset);
  const parts = useSessionStore((s) => s.streaming?.parts);
  const liveTools = useSessionStore((s) => s.liveTools);
  const startedAt = useSessionStore((s) => s.streaming?.startedAt);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const waitingForModel = useSessionStore((s) => s.waitingForModel);
  const isCompacting = useSessionStore((s) => s.isCompacting);
  const retryInfo = useSessionStore((s) => s.retryInfo);
  const liveInlineBash = useSessionStore((s) => s.liveInlineBash);
  const pendingToolApproval = useSessionStore((s) => s.pendingToolApproval);
  const pendingPlanReview = useSessionStore((s) => s.pendingPlanReview);
  const pendingUserQuestion = useSessionStore((s) => s.pendingUserQuestion);
  const runningSubagents = useSessionStore((s) => {
    const tree = s.current ? s.subagentTrees[s.current.sessionId] : undefined;
    return tree?.subagents.filter((sub) => sub.status === "running").length ?? 0;
  });
  // The run loop deliberately stays open while background jobs finish, so their count is
  // part of "is the agent actually waiting on anything".
  const runningJobs = useBashJobs(sessionId, visible);
  const runningJobCount = runningJobs?.jobs.length ?? 0;

  const runStartRef = useRef<number>(Date.now());
  const wasVisibleRef = useRef(false);
  const sessionRef = useRef<string | undefined>(sessionId);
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
    sessionRef.current = sessionId;
    if (!visible) {
      wasVisibleRef.current = false;
      waitStartedAtRef.current = 0;
      prevSilentWaitRef.current = false;
      setLockedPhrase("");
      hasLockedPhraseRef.current = false;
      prevDisplayPhraseRef.current = "";
      setPhraseSettled(true);
      return;
    }
    if (switched || !wasVisibleRef.current) {
      wasVisibleRef.current = true;
      runStartRef.current = startedAt ?? Date.now();
      waitStartedAtRef.current = 0;
      prevSilentWaitRef.current = false;
      setLockedPhrase("");
      hasLockedPhraseRef.current = false;
      prevDisplayPhraseRef.current = "";
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [visible, startedAt, sessionId]);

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

  const rawActivity = useMemo(() => {
    const runningTool = activeLiveTool;
    if (runningTool) {
      const name = runningTool.toolName.toLowerCase();
      if (name === "read" || name === "edit" || name === "write") {
        const p = extractToolFilePath(runningTool.arguments);
        const file = p ? extractFileName(p) : "...";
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
      return t("chat.status.runningTool", { target: runningTool.toolName });
    }

    const lastPart = parts?.[parts.length - 1];
    if (lastPart?.type === "text" && lastPart.text?.trim()) {
      return t("chat.wait.generating");
    }
    if (lastPart?.type === "thinking") {
      return t("chat.wait.thinking");
    }
    // The turn is over but the run is intentionally parked until an async job (or a
    // subagent) reports back; say what we are waiting for instead of "working".
    if (runningJobCount > 0) {
      return t("chat.wait.backgroundJobs", { count: runningJobCount });
    }
    if (runningSubagents > 0) {
      return t("chat.wait.subagents", { count: runningSubagents });
    }
    return t("chat.wait.running");
  }, [activeLiveTool, parts, t, runningJobCount, runningSubagents]);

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
  const hasVisibleOutput = Boolean(
    parts?.some(
      (p) =>
        (p.type === "text" && Boolean(p.text?.trim())) ||
        (p.type === "thinking" && Boolean(p.thinking?.trim())) ||
        p.type === "toolCall"
    )
  );

  // A running tool is a sign of life too: while a tool executes, `streaming` is null, so
  // output-only detection would wrongly call a busy run "unresponsive".
  const hasRunningTool = useMemo(
    () =>
      Object.values(liveTools).some(
        (tool) => tool.status === "running" || tool.status === "streamingArgs"
      ),
    [liveTools]
  );
  const silentWait = isSilentModelWait({
    visible,
    waitingForModel,
    hasRunningTool,
    hasVisibleOutput,
    compacting: isCompacting,
    waitingOnBackgroundWork: runningJobCount > 0 || runningSubagents > 0,
    retrying: Boolean(retryInfo),
    inlineBash: Boolean(liveInlineBash),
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

  // 1000ms cadence lock so rapid tool calls don't cause jarring text flicker.
  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    const remaining = 1000 - (now - lastPhraseChangeAtRef.current);
    if (!hasLockedPhraseRef.current || remaining <= 0) {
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
  }, [rawActivity, visible]);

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
        {liveFileTool && (
          <LiveFileProgress
            toolName={liveFileTool.toolName}
            argumentsObj={liveFileTool.arguments}
            className="shrink-0"
          />
        )}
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
