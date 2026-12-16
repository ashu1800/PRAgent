import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  DEFAULT_EVERY_STEPS,
  DEFAULT_GATE_MESSAGE,
  DEFAULT_REMINDER,
  DEFAULT_TEXT
} from "../src/constants.mjs";
import {
  effectiveEverySteps,
  effectiveGateMessage,
  effectiveReminder,
  effectiveText,
  isGateEnabled,
  isNudgeEnabled,
  mergeSettingsPatch,
  normalizeStoredSettings
} from "../src/settings.mjs";
import {
  createTracker,
  isGateExempt,
  markGated,
  recordStep,
  shouldGate,
  takeReminder
} from "../src/rules.mjs";
import { createRuntime } from "../src/runtime.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function settings(overrides = {}) {
  return normalizeStoredSettings(overrides);
}

test("settings normalize defaults, ignore legacy enabled, and validate patches", () => {
  assert.equal(DEFAULT_EVERY_STEPS, 15);
  assert.match(DEFAULT_TEXT, /过程纪律/);
  assert.match(DEFAULT_REMINDER, /progress-reminder/);
  assert.match(DEFAULT_GATE_MESSAGE, /本次工具调用未执行/);

  const normalized = normalizeStoredSettings({
    enabled: false,
    everySteps: 0,
    nudge: "yes",
    failOnSilent: true,
    reminder: 42,
    text: "custom"
  });
  assert.equal(normalized.everySteps, 1);
  assert.equal(normalized.nudge, true);
  assert.equal(normalized.failOnSilent, true);
  assert.equal(normalized.reminder, DEFAULT_REMINDER);
  assert.equal(normalized.text, "custom");

  assert.equal(effectiveEverySteps(settings({ everySteps: 999 })), 50);
  assert.equal(effectiveReminder(settings({ reminder: "  r  " })), "r");
  assert.equal(effectiveGateMessage(settings({ gateMessage: "  g  " })), "g");
  assert.equal(effectiveText(settings({ text: "  p  " })), "p");
  assert.equal(isNudgeEnabled(settings({ nudge: false })), false);
  assert.equal(isNudgeEnabled(settings({ reminder: "   " })), false);
  assert.equal(isGateEnabled(settings({ failOnSilent: true })), true);
  assert.equal(isGateEnabled(settings({ failOnSilent: true, gateMessage: "" })), false);

  const patched = mergeSettingsPatch(settings({}), {
    everySteps: 7,
    nudge: false,
    failOnSilent: true,
    text: "new prompt"
  });
  assert.equal(patched.everySteps, 7);
  assert.equal(patched.nudge, false);
  assert.equal(patched.failOnSilent, true);
  assert.equal(patched.text, "new prompt");

  const reset = mergeSettingsPatch(patched, { everySteps: null, text: null });
  assert.equal(reset.everySteps, DEFAULT_EVERY_STEPS);
  assert.equal(reset.text, DEFAULT_TEXT);

  assert.throws(() => mergeSettingsPatch(patched, { everySteps: 0 }), /everySteps/);
  assert.throws(() => mergeSettingsPatch(patched, { everySteps: 1.5 }), /everySteps/);
  assert.throws(() => mergeSettingsPatch(patched, { nudge: "true" }), /nudge/);
  assert.throws(() => mergeSettingsPatch(patched, { reminder: 3 }), /reminder/);
  assert.throws(() => mergeSettingsPatch(patched, { text: "x".repeat(70_000) }), /text/);
  assert.throws(() => mergeSettingsPatch(patched, null), /settings/);
});

test("tracker mirrors reminder and gate semantics", () => {
  const cfg = settings({
    everySteps: 3,
    nudge: true,
    failOnSilent: true,
    reminder: "REMIND",
    gateMessage: "GATE"
  });

  let tracker = createTracker();
  for (let i = 0; i < 2; i += 1) {
    recordStep(tracker, true, true);
    assert.equal(takeReminder(tracker, cfg), null);
  }
  recordStep(tracker, true, true);
  assert.equal(takeReminder(tracker, cfg), "REMIND");
  recordStep(tracker, true, true);
  assert.equal(takeReminder(tracker, cfg), null);
  assert.equal(shouldGate(tracker, cfg), true);
  markGated(tracker);
  assert.equal(shouldGate(tracker, cfg), false);
  for (let i = 0; i < 2; i += 1) {
    recordStep(tracker, true, true);
    assert.equal(shouldGate(tracker, cfg), false);
  }
  recordStep(tracker, true, true);
  assert.equal(takeReminder(tracker, cfg), "REMIND");
  recordStep(tracker, true, true);
  assert.equal(shouldGate(tracker, cfg), true);
  recordStep(tracker, false, false);
  assert.equal(tracker.silentSteps, 0);
  assert.equal(tracker.nudged, false);
  assert.equal(shouldGate(tracker, cfg), false);
});

test("tracker supports no-nudge immediate gate and disabled layers", () => {
  const immediate = settings({
    everySteps: 3,
    nudge: false,
    failOnSilent: true,
    gateMessage: "GATE"
  });
  const tracker = createTracker();
  for (let i = 0; i < 3; i += 1) recordStep(tracker, true, true);
  assert.equal(takeReminder(tracker, immediate), null);
  assert.equal(shouldGate(tracker, immediate), true);

  const emptyGate = settings({ everySteps: 1, failOnSilent: true, gateMessage: "" });
  const gateTracker = createTracker();
  recordStep(gateTracker, true, true);
  assert.equal(shouldGate(gateTracker, emptyGate), false);

  const emptyReminder = settings({
    everySteps: 1,
    nudge: true,
    failOnSilent: true,
    reminder: ""
  });
  const mixTracker = createTracker();
  recordStep(mixTracker, true, true);
  assert.equal(takeReminder(mixTracker, emptyReminder), null);
  assert.equal(shouldGate(mixTracker, emptyReminder), true);
});

test("tracker resets on narration and ignores empty steps", () => {
  const cfg = settings({ everySteps: 2, nudge: true, failOnSilent: true, reminder: "R", gateMessage: "G" });
  const tracker = createTracker();
  recordStep(tracker, true, true);
  recordStep(tracker, true, false);
  assert.equal(tracker.silentSteps, 1);
  recordStep(tracker, true, true);
  assert.equal(tracker.silentSteps, 2);
  assert.equal(takeReminder(tracker, cfg), "R");
  recordStep(tracker, false, false);
  assert.equal(tracker.silentSteps, 0);
  assert.equal(tracker.nudged, false);
  assert.equal(takeReminder(tracker, cfg), null);
  assert.equal(isGateExempt("ask_user"), true);
  assert.equal(isGateExempt("ASK_USER"), true);
  assert.equal(isGateExempt("bash"), false);
  assert.equal(isGateExempt(undefined), false);
});

function createFakeHost(initialSettings = {}) {
  const state = { settings: structuredClone(initialSettings), setCalls: [] };
  const host = {
    settings: {
      get: async () => ({ settings: structuredClone(state.settings) }),
      set: async (next) => {
        state.settings = structuredClone(next);
        state.setCalls.push(structuredClone(next));
        return { settings: structuredClone(next) };
      }
    }
  };
  return { host, state };
}

test("runtime requestContext, afterStep, subagent and ask_user behavior", async () => {
  const { host, state } = createFakeHost({ everySteps: 3, nudge: true, failOnSilent: true });
  const runtime = createRuntime(host);

  let ctx = await runtime.requestContext({ sessionId: "s1", runId: "r1", isSubagent: false });
  assert.match(ctx.systemPrompt, /过程纪律/);
  assert.equal(ctx.reminder, undefined);

  const subCtx = await runtime.requestContext({ sessionId: "s1", runId: "r1", isSubagent: true });
  assert.equal(subCtx.systemPrompt, undefined);

  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(
      await runtime.afterStep({
        sessionId: "s1",
        runId: "r1",
        isSubagent: false,
        hasText: false,
        hasToolCalls: true,
        toolCalls: [{ id: `c${i}`, name: "bash" }]
      }),
      {}
    );
  }

  ctx = await runtime.requestContext({ sessionId: "s1", runId: "r1", isSubagent: false });
  assert.match(ctx.reminder, /progress-reminder/);

  const blocked = await runtime.afterStep({
    sessionId: "s1",
    runId: "r1",
    isSubagent: false,
    hasText: false,
    hasToolCalls: true,
    toolCalls: [{ id: "c3", name: "bash" }]
  });
  assert.match(blocked.blockTools.message, /过程纪律/);

  ctx = await runtime.requestContext({ sessionId: "s1", runId: "r1", isSubagent: false });
  assert.equal(ctx.reminder, undefined);

  const subBlocked = await runtime.afterStep({
    sessionId: "s1",
    runId: "r-sub",
    isSubagent: true,
    hasText: false,
    hasToolCalls: true,
    toolCalls: [{ id: "c4", name: "bash" }]
  });
  assert.deepEqual(subBlocked, {});

  const askUser = await runtime.afterStep({
    sessionId: "s1",
    runId: "r-ask",
    isSubagent: false,
    hasText: false,
    hasToolCalls: true,
    toolCalls: [{ id: "c5", name: "ask_user" }]
  });
  assert.deepEqual(askUser, {});

  const saved = await runtime.handleUiCall({
    method: "saveSettings",
    params: { settings: { everySteps: 5, nudge: false } }
  });
  assert.equal(saved.settings.everySteps, 5);
  assert.equal(saved.settings.nudge, false);
  assert.equal(state.settings.everySteps, 5);
  assert.equal(state.setCalls.length, 1);
  const loaded = await runtime.handleUiCall({ method: "getSettings", params: {} });
  assert.equal(loaded.settings.everySteps, 5);
  await assert.rejects(() => runtime.saveSettings({ everySteps: 0 }), /everySteps/);
  await assert.rejects(() => runtime.handleUiCall({ method: "unknown" }), /Unknown UI method/);
});

test("runtime reminder applies to subagents while hard gate stays root-only", async () => {
  const { host } = createFakeHost({
    everySteps: 1,
    nudge: true,
    failOnSilent: true,
    reminder: "SUBREM",
    gateMessage: "GATE"
  });
  const runtime = createRuntime(host);
  for (let i = 0; i < 2; i += 1) {
    const result = await runtime.afterStep({
      sessionId: "s2",
      runId: "r2",
      isSubagent: true,
      hasText: false,
      hasToolCalls: true,
      toolCalls: [{ id: "c", name: "bash" }]
    });
    assert.deepEqual(result, {});
  }
  const ctx = await runtime.requestContext({ sessionId: "s2", runId: "r2", isSubagent: true });
  assert.equal(ctx.systemPrompt, undefined);
  assert.equal(ctx.reminder, "SUBREM");
});

test("bundle.mjs speaks hook and UI JSON-RPC over newline protocol", async () => {
  const child = spawn(process.execPath, [path.resolve(here, "../bundle.mjs")], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdoutBuffer = "";
  const waiters = new Map();
  const state = { settings: {} };

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf("\n")) >= 0) {
      const line = stdoutBuffer.slice(0, index).trim();
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.method && message.id !== undefined) {
        let result = {};
        if (message.method === "settings/get") {
          result = { settings: structuredClone(state.settings) };
        } else if (message.method === "settings/set") {
          state.settings = structuredClone(message.params.settings);
          result = { settings: structuredClone(state.settings) };
        }
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
      } else {
        const waiter = waiters.get(message.id);
        if (waiter) {
          waiters.delete(message.id);
          waiter(message);
        }
      }
    }
  });
  const send = (message) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${message.id}`)), 5000);
      timer.unref?.();
      waiters.set(message.id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      child.stdin.write(JSON.stringify(message) + "\n");
    });

  const context = await send({
    jsonrpc: "2.0",
    id: 1,
    method: "hook/requestContext",
    params: { sessionId: "s1", runId: "r1", isSubagent: false }
  });
  assert.match(context.result.systemPrompt, /过程纪律/);
  const step = await send({
    jsonrpc: "2.0",
    id: 2,
    method: "hook/afterStep",
    params: {
      sessionId: "s1",
      runId: "r1",
      isSubagent: false,
      hasText: true,
      hasToolCalls: false,
      toolCalls: []
    }
  });
  assert.deepEqual(step.result, {});
  const saved = await send({
    jsonrpc: "2.0",
    id: 3,
    method: "ui/call",
    params: { sessionId: "", method: "saveSettings", params: { settings: { everySteps: 2 } } }
  });
  assert.equal(saved.result.settings.everySteps, 2);
  assert.equal(state.settings.everySteps, 2);

  child.stdin.end();
  const [code] = await once(child, "close");
  assert.equal(code, 0);
});

test("built ui.html contains the settings controls", () => {
  const html = fs.readFileSync(path.resolve(here, "../ui.html"), "utf8");
  assert.match(html, /pr\.everySteps/);
  assert.match(html, /data-field="everySteps"/);
  assert.match(html, /data-action="toggle"/);
  assert.doesNotMatch(html, /pr\.enabled|data-key="enabled"/);
  for (const key of ["nudge", "failOnSilent", "gateMessage", "reminder", "text"]) {
    assert.match(html, new RegExp(`"${key}"`));
  }
});
