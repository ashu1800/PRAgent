// Session/run tracker cache, plugin-private settings and UI calls.

import { normalizeStoredSettings, mergeSettingsPatch } from "./settings.mjs";
import {
  createTracker,
  gateFailureMessage,
  isGateExempt,
  markGated,
  promptSectionFor,
  recordStep,
  shouldGate,
  takeReminder
} from "./rules.mjs";

export const PLUGIN_ID = "pragent.progress-rules";

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trackerKey(ctx) {
  if (typeof ctx.runId === "string" && ctx.runId) return ctx.runId;
  if (typeof ctx.sessionId === "string" && ctx.sessionId) return ctx.sessionId;
  return "default";
}

export function createRuntime(host, loggers = {}) {
  const warn = loggers.warn ?? (() => {});
  const trackers = new Map();
  let settingsCache = null;
  let settingsPromise = null;

  async function getSettings() {
    if (settingsCache) return settingsCache;
    if (!settingsPromise) {
      settingsPromise = (async () => {
        try {
          const res = await host.settings.get();
          const raw =
            isPlainObject(res) && Object.hasOwn(res, "settings")
              ? res.settings
              : isPlainObject(res)
                ? res
                : {};
          settingsCache = normalizeStoredSettings(raw);
          return settingsCache;
        } finally {
          settingsPromise = null;
        }
      })();
    }
    return settingsPromise;
  }

  async function saveSettings(patch) {
    const current = await getSettings();
    const next = mergeSettingsPatch(current, patch);
    const res = await host.settings.set(next);
    const raw =
      isPlainObject(res) && Object.hasOwn(res, "settings") ? res.settings : res;
    settingsCache = normalizeStoredSettings(isPlainObject(raw) ? raw : next);
    return settingsCache;
  }

  function trackerFor(ctx) {
    const key = trackerKey(ctx);
    let tracker = trackers.get(key);
    if (!tracker) {
      tracker = createTracker();
      trackers.set(key, tracker);
    }
    return tracker;
  }

  async function requestContext(ctx) {
    const settings = await getSettings();
    const tracker = trackerFor(ctx);
    const reminder = takeReminder(tracker, settings);
    const systemPrompt = promptSectionFor(settings, ctx.isSubagent === true);
    const result = {};
    if (systemPrompt) result.systemPrompt = systemPrompt;
    if (reminder) result.reminder = reminder;
    return result;
  }

  async function afterStep(ctx) {
    const settings = await getSettings();
    const tracker = trackerFor(ctx);
    const hasText = ctx.hasText === true;
    const hasToolCalls = ctx.hasToolCalls === true;
    recordStep(tracker, !hasText, hasToolCalls);
    if (!hasToolCalls || ctx.isSubagent === true) return {};
    const toolCalls = Array.isArray(ctx.toolCalls) ? ctx.toolCalls : [];
    const gateApplicable = toolCalls.every((call) => !isGateExempt(call?.name));
    if (!gateApplicable || !shouldGate(tracker, settings)) return {};
    const message = gateFailureMessage(settings);
    markGated(tracker);
    return message ? { blockTools: { message } } : {};
  }

  function handleEvent(ctx) {
    if (ctx.event !== "run/finished" && ctx.event !== "run/started") return;
    const payload = isPlainObject(ctx.payload) ? ctx.payload : {};
    if (typeof payload.runId === "string" && payload.runId) {
      trackers.delete(payload.runId);
    }
  }

  async function handleUiCall(ctx) {
    const method = typeof ctx.method === "string" ? ctx.method : "";
    const params = isPlainObject(ctx.params) ? ctx.params : {};
    if (method === "getSettings") {
      return { settings: await getSettings() };
    }
    if (method === "saveSettings") {
      try {
        return { settings: await saveSettings(params.settings ?? {}) };
      } catch (error) {
        warn("saveSettings failed:", error instanceof Error ? error.message : error);
        throw error;
      }
    }
    throw new Error(`Unknown UI method: ${method}`);
  }

  return {
    getSettings,
    saveSettings,
    requestContext,
    afterStep,
    handleEvent,
    handleUiCall
  };
}
