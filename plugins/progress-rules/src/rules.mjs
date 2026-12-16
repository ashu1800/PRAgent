// Deterministic progress discipline state machine.
//
// Mirrors the previous host implementation: consecutive assistant steps with tool
// calls but no prose advance the counter, narration resets it, the reminder fires
// once per silent run at the threshold, and the optional gate denies a tool batch
// after the reminder was ignored (or immediately when the reminder is disabled).

import {
  effectiveEverySteps,
  effectiveGateMessage,
  effectiveReminder,
  effectiveText,
  isGateEnabled,
  isNudgeEnabled
} from "./settings.mjs";

export const GATE_EXEMPT_TOOLS = ["ask_user"];

export function isGateExempt(name) {
  return (
    typeof name === "string" &&
    GATE_EXEMPT_TOOLS.some((exempt) => exempt.toLowerCase() === name.toLowerCase())
  );
}

export function createTracker() {
  return { silentSteps: 0, nudged: false };
}

export function recordStep(tracker, silent, hasToolCalls) {
  if (!silent) {
    tracker.silentSteps = 0;
    tracker.nudged = false;
  } else if (hasToolCalls) {
    tracker.silentSteps = Math.min(0xffffffff, tracker.silentSteps + 1);
  }
}

export function takeReminder(tracker, settings) {
  if (!isNudgeEnabled(settings)) return null;
  if (tracker.silentSteps < effectiveEverySteps(settings) || tracker.nudged) return null;
  tracker.nudged = true;
  return effectiveReminder(settings);
}

export function shouldGate(tracker, settings) {
  return (
    isGateEnabled(settings) &&
    tracker.silentSteps >= effectiveEverySteps(settings) &&
    (tracker.nudged || !isNudgeEnabled(settings))
  );
}

export function markGated(tracker) {
  tracker.silentSteps = 0;
  tracker.nudged = false;
}

export function promptSectionFor(settings, isSubagent) {
  return isSubagent ? "" : effectiveText(settings);
}

export function gateFailureMessage(settings) {
  return effectiveGateMessage(settings);
}
