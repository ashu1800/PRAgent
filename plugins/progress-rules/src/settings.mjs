// Progress rules settings normalization, validation and effective values.

import { DEFAULT_SETTINGS, defaultSettings } from "./constants.mjs";

const MAX_TEXT_CHARS = 64 * 1024;
const SETTINGS_KEYS = ["everySteps", "nudge", "failOnSilent", "reminder", "gateMessage", "text"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampEverySteps(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(50, Math.max(1, Math.trunc(num)));
}

export function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject(raw)) return base;
  if (raw.everySteps !== undefined) {
    base.everySteps = clampEverySteps(raw.everySteps, base.everySteps);
  }
  if (typeof raw.nudge === "boolean") base.nudge = raw.nudge;
  if (typeof raw.failOnSilent === "boolean") base.failOnSilent = raw.failOnSilent;
  for (const key of ["reminder", "gateMessage", "text"]) {
    if (typeof raw[key] === "string") base[key] = raw[key];
  }
  return base;
}

function invalid(field, detail) {
  return new Error(`Invalid progress rule setting \`${field}\`: ${detail}`);
}

function validateField(field, value) {
  switch (field) {
    case "everySteps":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer.");
      }
      if (value < 1 || value > 50) {
        throw invalid(field, "must be between 1 and 50.");
      }
      return value;
    case "nudge":
    case "failOnSilent":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    case "reminder":
    case "gateMessage":
    case "text":
      if (typeof value !== "string") throw invalid(field, "must be a string.");
      if (Array.from(value).length > MAX_TEXT_CHARS) {
        throw invalid(field, `must be at most ${MAX_TEXT_CHARS} characters.`);
      }
      return value;
    default:
      return value;
  }
}

/**
 * Merge a partial settings patch into the current settings. `null` resets a field
 * to its default value.
 */
export function mergeSettingsPatch(current, patch) {
  if (!isPlainObject(patch)) throw new Error("settings must be an object.");
  const next = normalizeStoredSettings(current);
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    next[key] = value === null ? DEFAULT_SETTINGS[key] : validateField(key, value);
  }
  return normalizeStoredSettings(next);
}

export function effectiveEverySteps(settings) {
  return clampEverySteps(settings?.everySteps, DEFAULT_SETTINGS.everySteps);
}

export function effectiveReminder(settings) {
  const value =
    typeof settings?.reminder === "string" ? settings.reminder : DEFAULT_SETTINGS.reminder;
  return value.trim();
}

export function effectiveGateMessage(settings) {
  const value =
    typeof settings?.gateMessage === "string"
      ? settings.gateMessage
      : DEFAULT_SETTINGS.gateMessage;
  return value.trim();
}

export function effectiveText(settings) {
  const value = typeof settings?.text === "string" ? settings.text : DEFAULT_SETTINGS.text;
  return value.trim();
}

export function isNudgeEnabled(settings) {
  return settings?.nudge !== false && effectiveReminder(settings).length > 0;
}

export function isGateEnabled(settings) {
  return (
    settings?.failOnSilent === true &&
    effectiveGateMessage(settings).length > 0
  );
}
