// Instruction plugin settings normalization, validation and patch merges.

import {
  DEFAULT_SETTINGS,
  MAX_MAX_BYTES,
  defaultSettings
} from "./constants.mjs";

const MAX_FALLBACK_FILES = 32;
const MAX_FILENAME_CHARS = 120;
const SETTINGS_KEYS = ["maxBytes", "fallbackFilenames", "codexGlobalEnabled"];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeFallbackFilenames(value) {
  if (!Array.isArray(value)) return [...DEFAULT_SETTINGS.fallbackFilenames];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed === "AGENTS.md" ||
      trimmed === "AGENTS.override.md" ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed.includes("/") ||
      trimmed.includes("\\") ||
      Array.from(trimmed).length > MAX_FILENAME_CHARS
    ) {
      continue;
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_FALLBACK_FILES) break;
  }
  return out;
}

export function normalizeStoredSettings(raw) {
  const base = defaultSettings();
  if (!isPlainObject(raw)) return base;
  if (raw.maxBytes !== undefined) {
    const value = Number(raw.maxBytes);
    if (Number.isFinite(value)) {
      base.maxBytes = Math.min(MAX_MAX_BYTES, Math.max(0, Math.trunc(value)));
    }
  }
  if (raw.fallbackFilenames !== undefined) {
    base.fallbackFilenames = normalizeFallbackFilenames(raw.fallbackFilenames);
  }
  if (typeof raw.codexGlobalEnabled === "boolean") {
    base.codexGlobalEnabled = raw.codexGlobalEnabled;
  }
  return base;
}

function invalid(field, detail) {
  return new Error(`Invalid instructions setting \`${field}\`: ${detail}`);
}

function validateField(field, value) {
  switch (field) {
    case "maxBytes":
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw invalid(field, "must be an integer.");
      }
      if (value < 0 || value > MAX_MAX_BYTES) {
        throw invalid(field, `must be between 0 and ${MAX_MAX_BYTES}.`);
      }
      return value;
    case "fallbackFilenames":
      if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
        throw invalid(field, "must be an array of strings.");
      }
      return normalizeFallbackFilenames(value);
    case "codexGlobalEnabled":
      if (typeof value !== "boolean") throw invalid(field, "must be a boolean.");
      return value;
    default:
      return value;
  }
}

/** Merge a partial patch into settings. `null` resets a field to its default. */
export function mergeSettingsPatch(current, patch) {
  if (!isPlainObject(patch)) throw new Error("settings must be an object.");
  const next = normalizeStoredSettings(current);
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(patch, key)) continue;
    const value = patch[key];
    next[key] = value === null ? defaultSettings()[key] : validateField(key, value);
  }
  return normalizeStoredSettings(next);
}

export function discoveryOptions(settings) {
  const normalized = normalizeStoredSettings(settings);
  return {
    maxBytes: normalized.maxBytes,
    fallbackFilenames: normalized.fallbackFilenames,
    codexGlobalEnabled: normalized.codexGlobalEnabled
  };
}
