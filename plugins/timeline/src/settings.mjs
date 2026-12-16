// Timeline plugin settings defaults, validation and merging.

import {
  DEFAULT_SETTINGS,
  TIMELINE_LANGUAGES,
  defaultSettings,
  effectiveIntervalMs,
  effectiveReportMaxTokens,
  effectiveRollupFactors
} from "./constants.mjs";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

function validPromptString(value, maxChars = 16_000) {
  return typeof value === "string" && Array.from(value).length <= maxChars;
}

function normalizeLevelPrompts(value, tolerant) {
  if (!Array.isArray(value)) return tolerant ? [] : null;
  if (value.length > 16) return tolerant ? value.slice(0, 16).filter((v) => typeof v === "string") : null;
  const out = [];
  for (const item of value) {
    if (typeof item !== "string" || Array.from(item).length > 16_000) {
      if (tolerant) continue;
      return null;
    }
    out.push(item);
  }
  return out;
}

function normalizeRollupFactors(value, tolerant) {
  if (!Array.isArray(value)) return tolerant ? [...DEFAULT_SETTINGS.rollupFactors] : null;
  if (value.length === 0) {
    return tolerant ? [...DEFAULT_SETTINGS.rollupFactors] : [...DEFAULT_SETTINGS.rollupFactors];
  }
  if (value.length > 4) {
    if (!tolerant) return null;
    value = value.slice(0, 4);
  }
  const out = [];
  for (const item of value) {
    if (typeof item !== "number" || !Number.isFinite(item) || item <= 1) {
      if (tolerant) return [...DEFAULT_SETTINGS.rollupFactors];
      return null;
    }
    out.push(item);
  }
  return out;
}

/**
 * Normalize settings read from persistent storage. Invalid stored values fall
 * back to defaults instead of failing the plugin.
 */
export function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject(raw)) return base;

  if (typeof raw.enabled === "boolean") base.enabled = raw.enabled;
  if (typeof raw.reportsEnabled === "boolean") base.reportsEnabled = raw.reportsEnabled;
  base.intervalMs = clampInt(raw.intervalMs, 60_000, 86_400_000, base.intervalMs);
  base.rollupFactors = normalizeRollupFactors(raw.rollupFactors, true);
  if (typeof raw.language === "string" && TIMELINE_LANGUAGES.includes(raw.language)) {
    base.language = raw.language;
  }
  base.progressDecimals = clampInt(raw.progressDecimals, 0, 3, base.progressDecimals);
  if (typeof raw.segmentedProgress === "boolean") base.segmentedProgress = raw.segmentedProgress;
  base.reminderIterations = clampInt(raw.reminderIterations, 1, 100_000, base.reminderIterations);
  if (typeof raw.taskPrompt === "string" && raw.taskPrompt.trim().length > 0) {
    base.taskPrompt = raw.taskPrompt;
  }
  if (typeof raw.summaryPrompt === "string" && raw.summaryPrompt.trim().length > 0) {
    base.summaryPrompt = raw.summaryPrompt;
  }
  base.levelPrompts = normalizeLevelPrompts(raw.levelPrompts, true) ?? [];
  base.reportMaxTokens = clampInt(raw.reportMaxTokens, 256, 32_768, base.reportMaxTokens);
  return base;
}

function invalid(field, detail) {
  return new Error(`Invalid Timeline setting \`${field}\`: ${detail}`);
}

function validateStrictField(field, value) {
  switch (field) {
    case "enabled":
    case "reportsEnabled":
    case "segmentedProgress":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    case "intervalMs": {
      if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer number of milliseconds.");
      }
      if (value < 60_000 || value > 86_400_000) {
        throw invalid(field, "must be between 60000 and 86400000.");
      }
      return value;
    }
    case "rollupFactors": {
      const factors = normalizeRollupFactors(value, false);
      if (!factors) throw invalid(field, "must be an array of at most 4 numbers greater than 1.");
      return factors;
    }
    case "language":
      if (typeof value !== "string" || !TIMELINE_LANGUAGES.includes(value)) {
        throw invalid(field, `must be one of ${TIMELINE_LANGUAGES.join(", ")}.`);
      }
      return value;
    case "progressDecimals":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 3) {
        throw invalid(field, "must be an integer between 0 and 3.");
      }
      return value;
    case "reminderIterations":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 100_000) {
        throw invalid(field, "must be an integer between 1 and 100000.");
      }
      return value;
    case "taskPrompt":
    case "summaryPrompt": {
      if (typeof value !== "string") throw invalid(field, "must be a string.");
      if (Array.from(value).length > 16_000) throw invalid(field, "must be at most 16000 characters.");
      return value.trim().length === 0 ? DEFAULT_SETTINGS[field] : value;
    }
    case "levelPrompts": {
      const prompts = normalizeLevelPrompts(value, false);
      if (!prompts) throw invalid(field, "must be an array of strings.");
      return prompts;
    }
    case "reportMaxTokens":
      if (typeof value !== "number" || !Number.isInteger(value) || value < 256 || value > 32_768) {
        throw invalid(field, "must be an integer between 256 and 32768.");
      }
      return value;
    default:
      return value;
  }
}

/**
 * Merge a partial settings object into the current settings, validating
 * known fields strictly. `null` resets a field to its default.
 */
export function mergeSettingsPatch(current, patch) {
  if (!isPlainObject(patch)) throw new Error("settings must be an object.");
  let next = normalizeStoredSettings(current);
  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    if (value === null) {
      next[key] = Array.isArray(DEFAULT_SETTINGS[key])
        ? [...DEFAULT_SETTINGS[key]]
        : DEFAULT_SETTINGS[key];
      continue;
    }
    next[key] = validateStrictField(key, value);
  }
  next = normalizeStoredSettings(next);

  if (Object.hasOwn(patch, "intervalMs") || Object.hasOwn(patch, "rollupFactors")) {
    const periods = reportPeriodsSafe(next);
    if (!validReportPeriodsSafe(periods)) {
      throw new Error(
        "Invalid Timeline setting `intervalMs`/`rollupFactors`: report periods must be increasing, between 1 minute and 7 days."
      );
    }
  }
  return next;
}

function reportPeriodsSafe(settings) {
  const interval = effectiveIntervalMs(settings);
  const factors = effectiveRollupFactors(settings);
  const periods = [interval];
  let current = interval;
  for (const factor of factors) {
    current = Math.round(current * factor);
    periods.push(current);
  }
  return periods;
}

function validReportPeriodsSafe(periods) {
  if (!periods || periods.length === 0) return false;
  const base = periods[0];
  if (base > 86_400_000 || periods.length > 5) return false;
  for (let i = 0; i < periods.length; i++) {
    const prev = i === 0 ? 0 : periods[i - 1];
    const p = periods[i];
    if (!Number.isFinite(p) || p < 60_000 || p > 7 * 24 * 60 * 60_000 || p <= prev) return false;
  }
  return true;
}
