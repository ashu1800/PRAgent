/**
 * Timing rules for the "no response yet" hint under the composer.
 *
 * The hint must describe *the wait happening right now*, not the age of the whole run.
 * A long agentic run spends minutes across many tool turns; measuring from run start made
 * every short follow-up turn look unresponsive the moment it began.
 */
export const WAIT_TTFT_BASELINE_MS = 4_200;
export const WAIT_SAMPLE_MIN_MS = 800;
export const WAIT_SAMPLE_MAX_MS = 25_000;
/** Never call a run unresponsive before this much continuous silence. */
export const WAIT_MIN_SILENCE_MS = 10_000;

/**
 * Folds one observed "silence until first sign of life" into the latency baseline.
 *
 * Samples are clamped so a single outlier (a 3-minute tool turn) cannot explode the
 * threshold, and callers should skip samples shorter than `WAIT_SAMPLE_MIN_MS` so rapid
 * tool hand-offs do not drag the baseline down to nothing.
 */
export function blendWaitSample(averageMs: number, waitedMs: number): number {
  const sample = Math.max(WAIT_SAMPLE_MIN_MS, Math.min(WAIT_SAMPLE_MAX_MS, waitedMs));
  return averageMs * 0.7 + sample * 0.3;
}

/** Twice the learned latency, but never less than the floor. */
export function waitOvertimeThreshold(averageMs: number): number {
  return Math.max(averageMs * 2, WAIT_MIN_SILENCE_MS);
}

/** True once the current silent wait is long enough to be worth calling out. */
export function isWaitOvertime(waitedMs: number, averageMs: number): boolean {
  return waitedMs > waitOvertimeThreshold(averageMs);
}

export interface SilentWaitInput {
  visible: boolean;
  /** The runner is between model turns (or before the first delta). */
  waitingForModel: boolean;
  /** A tool is executing; `streaming` is null then, so it must count as activity. */
  hasRunningTool: boolean;
  /** Text, thinking, or a tool call has already appeared in this turn. */
  hasVisibleOutput: boolean;
  compacting?: boolean;
  retrying?: boolean;
  inlineBash?: boolean;
  pendingApproval?: boolean;
  pendingPlanReview?: boolean;
  pendingQuestion?: boolean;
  /**
   * The run loop is waiting for background shell jobs or descendant subagents to finish
   * before it can continue. That is deliberate work in flight, not a stalled model.
   */
  waitingOnBackgroundWork?: boolean;
}

/**
 * Whether the run is silently waiting on the model right now.
 *
 * Anything that waits on a person or a local process is excluded: the badge must never
 * claim "no response" while the agent is merely blocked on the user or running `!cmd`.
 */
export function isSilentModelWait(input: SilentWaitInput): boolean {
  if (!input.visible || !input.waitingForModel) return false;
  if (input.hasRunningTool || input.hasVisibleOutput) return false;
  if (input.waitingOnBackgroundWork) return false;
  return !(
    input.compacting ||
    input.retrying ||
    input.inlineBash ||
    input.pendingApproval ||
    input.pendingPlanReview ||
    input.pendingQuestion
  );
}
