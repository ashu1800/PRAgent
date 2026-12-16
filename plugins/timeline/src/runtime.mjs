// Session state cache, host persistence, locks, settings and UI publication.

import {
  applyMessage,
  applySnapshot,
  applyTimelineEvent,
  cloneView,
  createTimelineState
} from "./timeline-core.mjs";
import { mergeSettingsPatch, normalizeStoredSettings } from "./settings.mjs";
import { defaultSettings } from "./constants.mjs";

export const PLUGIN_ID = "pragent.timeline";

export const TIMELINE_EVENT_TYPES = new Set([
  "timeline_tree_update",
  "timeline_select",
  "timeline_remove",
  "timeline_import",
  "timeline_annotation_add",
  "timeline_annotation_delivery",
  "timeline_annotation_reply",
  "timeline_priority",
  "timeline_report",
  "timeline_failure"
]);

const KEY_SNAPSHOT = "snapshot";
const KEY_MIGRATION_MARKER = "legacy_migration";
const MAX_PLUGIN_DATA_BYTES = 1024 * 1024;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function timestampMsOf(entry, fallback) {
  if (entry && typeof entry.timestampMs === "number" && Number.isFinite(entry.timestampMs)) {
    return entry.timestampMs;
  }
  if (entry && typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function insertEventByTimestamp(events, event) {
  if (events.length === 0) {
    events.push(event);
    return;
  }
  const last = events[events.length - 1];
  if (event.timestampMs >= last.timestampMs) {
    events.push(event);
    return;
  }
  let idx = events.length - 1;
  while (idx >= 0 && events[idx].timestampMs > event.timestampMs) idx--;
  events.splice(idx + 1, 0, event);
}

function legacyTypeOf(payload) {
  if (!isPlainObject(payload) || typeof payload.type !== "string") return null;
  return payload.type.startsWith("timeline_") ? payload.type : null;
}

function buildSessionEvents(entries, pluginEntries, createdAtMs) {
  const events = [];
  const seenEntryIds = new Set();
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    const payload = entry.payload;
    if (!isPlainObject(payload)) continue;
    const at = timestampMsOf(entry, createdAtMs);
    const entryId = typeof entry.entryId === "string" ? entry.entryId : undefined;

    if (payload.type === "plugin_data") {
      if (entryId) seenEntryIds.add(entryId);
      if (payload.pluginId !== PLUGIN_ID) continue;
      events.push({
        kind: "plugin",
        key: typeof payload.key === "string" ? payload.key : "",
        data: payload.data,
        timestampMs: at
      });
      continue;
    }
    const legacyType = legacyTypeOf(payload);
    if (legacyType) {
      if (entryId) seenEntryIds.add(entryId);
      events.push({
        kind: "legacy",
        type: legacyType,
        data: payload,
        timestampMs: at
      });
      continue;
    }
    if (payload.type === "message" || payload.type === "subagent_message") {
      if (entryId) seenEntryIds.add(entryId);
      events.push({
        kind: "message",
        message: payload.message,
        timestampMs: at
      });
    }
  }

  for (const entry of pluginEntries) {
    if (!isPlainObject(entry)) continue;
    const entryId = typeof entry.entryId === "string" ? entry.entryId : undefined;
    if (entryId && seenEntryIds.has(entryId)) continue;
    insertEventByTimestamp(events, {
      kind: "plugin",
      key: typeof entry.key === "string" ? entry.key : "",
      data: entry.data,
      timestampMs: timestampMsOf(entry, createdAtMs)
    });
  }
  return events;
}

function replayEvents(sessionId, createdAtMs, events) {
  const hasMarker = events.some(
    (ev) => ev.kind === "plugin" && ev.key === KEY_MIGRATION_MARKER
  );
  const hasLegacy = events.some((ev) => ev.kind === "legacy");
  const hasPluginTimeline = events.some(
    (ev) =>
      ev.kind === "plugin" &&
      (ev.key === KEY_SNAPSHOT || TIMELINE_EVENT_TYPES.has(ev.key))
  );

  const state = createTimelineState(sessionId, createdAtMs);
  for (const ev of events) {
    if (ev.kind === "message") {
      applyMessage(state, ev.message, ev.timestampMs);
    } else if (ev.kind === "legacy") {
      if (!hasMarker) {
        applyTimelineEvent(state, ev.type, ev.data, ev.timestampMs);
      }
    } else if (ev.kind === "plugin") {
      if (ev.key === KEY_SNAPSHOT) {
        applySnapshot(state, ev.data);
      } else if (ev.key === KEY_MIGRATION_MARKER) {
        // Marker only controls replay of legacy payloads.
      } else if (TIMELINE_EVENT_TYPES.has(ev.key)) {
        applyTimelineEvent(state, ev.key, ev.data, ev.timestampMs);
      }
    }
  }
  return { state, hasLegacy, hasMarker, hasPluginTimeline };
}

export function createRuntime(host, loggers = {}) {
  const log = loggers.log ?? (() => {});
  const warn = loggers.warn ?? (() => {});
  const errorLog = loggers.error ?? (() => {});

  const states = new Map();
  const lockChains = new Map();
  const staleSteps = new Map();
  const reportRetry = new Map();
  let settingsCache = null;
  let lastFocusNonce = 0;

  async function withLock(key, fn) {
    const prev = lockChains.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    lockChains.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (lockChains.get(key) === tail) lockChains.delete(key);
    }
  }

  function withSessionLock(sessionId, fn) {
    return withLock(`session:${sessionId}`, fn);
  }

  async function loadStateFromHost(sessionId) {
    const info = await host.session.info(sessionId);
    const createdAtMs =
      typeof info?.createdAtMs === "number" && Number.isFinite(info.createdAtMs)
        ? info.createdAtMs
        : (() => {
            const parsed =
              typeof info?.createdAt === "string" ? Date.parse(info.createdAt) : NaN;
            return Number.isFinite(parsed) ? parsed : 0;
          })();

    let entries = [];
    try {
      const res = await host.session.entries(sessionId);
      if (Array.isArray(res?.entries)) entries = res.entries;
    } catch (error) {
      warn("failed to read session entries:", error instanceof Error ? error.message : error);
    }

    let pluginEntries = [];
    try {
      const res = await host.session.pluginLog(sessionId);
      if (Array.isArray(res?.entries)) pluginEntries = res.entries;
    } catch (error) {
      warn("failed to read plugin log:", error instanceof Error ? error.message : error);
    }

    const events = buildSessionEvents(entries, pluginEntries, createdAtMs);
    const replayed = replayEvents(sessionId, createdAtMs, events);
    const state = replayed.state;

    if (replayed.hasLegacy && !replayed.hasMarker && !replayed.hasPluginTimeline) {
      const snapshot = {
        version: 1,
        view: state.view,
        meta: {
          createdAtMs: state.createdAtMs,
          hasTurn: state.hasTurn,
          toolCount: state.toolCount,
          covered: state.covered,
          lastReportEnd: state.lastReportEnd,
          activity: state.activity
        }
      };
      try {
        const bytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
        if (bytes <= MAX_PLUGIN_DATA_BYTES) {
          await host.session.pluginAppend(sessionId, [
            { key: KEY_SNAPSHOT, data: snapshot },
            { key: KEY_MIGRATION_MARKER, data: { version: 1 } }
          ]);
        }
      } catch (error) {
        warn(
          "failed to migrate legacy timeline state:",
          error instanceof Error ? error.message : error
        );
      }
    }
    return state;
  }

  async function ensureState(sessionId, options = {}) {
    const force = options.force === true;
    if (!force) {
      const cached = states.get(sessionId);
      if (cached) return cached;
    }
    const state = await loadStateFromHost(sessionId);
    states.set(sessionId, state);
    return state;
  }

  async function appendEvents(sessionId, events) {
    if (!events || events.length === 0) return;
    const state = states.get(sessionId);
    if (!state) throw new Error(`Session not loaded: ${sessionId}`);
    await host.session.pluginAppend(
      sessionId,
      events.map((ev) => ({ key: ev.type, data: ev.data }))
    );
    const now = Date.now();
    for (const ev of events) {
      applyTimelineEvent(state, ev.type, ev.data, now);
    }
  }

  async function getSettings() {
    if (settingsCache) return settingsCache;
    try {
      const res = await host.settings.get();
      const raw =
        isPlainObject(res) && hasOwn(res, "settings")
          ? res.settings
          : isPlainObject(res)
            ? res
            : {};
      settingsCache = normalizeStoredSettings(raw);
    } catch (error) {
      warn("failed to read plugin settings:", error instanceof Error ? error.message : error);
      settingsCache = defaultSettings();
    }
    return settingsCache;
  }

  async function saveSettings(patch) {
    return withLock("__settings__", async () => {
      const current = await getSettings();
      const next = mergeSettingsPatch(current, patch);
      const res = await host.settings.set(next);
      settingsCache = normalizeStoredSettings(
        isPlainObject(res) && isPlainObject(res.settings) ? res.settings : next
      );
      await publishSettings(settingsCache);
      return settingsCache;
    });
  }

  async function publishState(sessionId, extra = {}) {
    const state = states.get(sessionId);
    if (!state) return;
    const settings = await getSettings();
    const payload = {
      sessionId,
      view: state.view,
      settings
    };
    if (extra.focus != null) payload.focus = extra.focus;
    for (const panelId of ["timeline", "dock"]) {
      try {
        await host.ui.publish(panelId, sessionId, payload);
      } catch (error) {
        warn(
          `failed to publish timeline state to panel ${panelId}:`,
          error instanceof Error ? error.message : error
        );
      }
    }
  }

  async function publishSettings(settings) {
    try {
      await host.ui.publish("settings", "", { settings });
    } catch (error) {
      warn(
        "failed to publish settings panel state:",
        error instanceof Error ? error.message : error
      );
    }
  }

  function getStaleSteps(sessionId) {
    return staleSteps.get(sessionId) ?? 0;
  }

  function incrementStaleSteps(sessionId) {
    const next = Math.min(getStaleSteps(sessionId) + 1, Number.MAX_SAFE_INTEGER);
    staleSteps.set(sessionId, next);
    return next;
  }

  function resetStaleSteps(sessionId) {
    staleSteps.set(sessionId, 0);
  }

  function retryMapFor(sessionId) {
    let map = reportRetry.get(sessionId);
    if (!map) {
      map = new Map();
      reportRetry.set(sessionId, map);
    }
    return map;
  }

  function nextFocusNonce() {
    const now = Date.now();
    const next = now > lastFocusNonce ? now : lastFocusNonce + 1;
    lastFocusNonce = next;
    return next;
  }

  const runtime = {
    host,
    log,
    warn,
    error: errorLog,
    withLock,
    withSessionLock,
    ensureState,
    appendEvents,
    getSettings,
    saveSettings,
    publishState,
    publishSettings,
    getStaleSteps,
    incrementStaleSteps,
    resetStaleSteps,
    retryMapFor,
    nextFocusNonce,
    getCachedState(sessionId) {
      return states.get(sessionId);
    },
    snapshotState(sessionId) {
      const state = states.get(sessionId);
      return state ? { state, view: cloneView(state.view) } : null;
    },
    reportCheckRunner: null,
    reportScheduled: false,
    reportRunning: false,
    triggerReportCheck() {
      if (typeof runtime.reportCheckRunner !== "function") return;
      if (runtime.reportScheduled) return;
      runtime.reportScheduled = true;
      setImmediate(() => {
        runtime.reportScheduled = false;
        if (runtime.reportRunning) return;
        if (typeof runtime.reportCheckRunner !== "function") return;
        Promise.resolve()
          .then(() => runtime.reportCheckRunner())
          .catch((error) => {
            warn(
              "report check failed:",
              error instanceof Error ? error.message : error
            );
          });
      });
    }
  };
  return runtime;
}
