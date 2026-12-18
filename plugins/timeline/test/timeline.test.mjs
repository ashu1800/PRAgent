import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";

import {
  createTimelineState,
  applyMessage,
  applyTimelineEvent,
  measureAll,
  newId,
  parseSummary,
  patchTasks,
  parseTaskPatches,
  restoreCheckpointFromString,
  buildTaskReceipt,
  recordTaskHistory
} from "../src/timeline-core.mjs";
import { DEFAULT_TASK_PROMPT, REPORT_STYLE } from "../src/constants.mjs";
import { normalizeStoredSettings, mergeSettingsPatch } from "../src/settings.mjs";
import { buildTimelineTurnReminder } from "../src/reminder.mjs";
import { createRuntime } from "../src/runtime.mjs";
import { handleTimelineTool } from "../src/tools.mjs";
import { handleUiCall, formatAnnotationPrompt } from "../src/actions.mjs";
import { runReportCycle } from "../src/reports.mjs";

function createFakeHost(options = {}) {
  const state = {
    sessionId: options.sessionId ?? "s1",
    createdAtMs: options.createdAtMs ?? Date.now(),
    isRunning: options.isRunning ?? false,
    enqueueAccepted: options.enqueueAccepted,
    entries: (options.entries ?? []).map((entry, index) => ({
      entryId: entry.entryId ?? `e${index + 1}`,
      timestamp: entry.timestamp ?? new Date(stateTimestamp(options, index)).toISOString(),
      timestampMs: entry.timestampMs,
      payload: entry.payload
    })),
    pluginEntries: structuredClone(options.pluginEntries ?? []),
    sessionEntriesCalls: 0,
    rejectSessionEntries: options.rejectSessionEntries ?? false,
    settings: options.settings ? structuredClone(options.settings) : {},
    messages: options.messages ?? [],
    llmCalls: [],
    uiPublished: [],
    enqueued: [],
    workspaceFiles: new Map(Object.entries(options.workspaceFiles ?? {})),
    llmReply:
      options.llmReply ??
      '{"progress":["Done"],"uncertainties":[],"userActions":[]}',
    llmShouldFail: options.llmShouldFail ?? false,
    counter: 0
  };
  for (const entry of state.entries) {
    if (!entry.timestampMs) entry.timestampMs = state.createdAtMs;
  }

  function stateTimestamp(opts, index) {
    return (opts.createdAtMs ?? Date.now()) + index * 1000;
  }

  const host = {
    session: {
      info: async (sessionId) => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        return {
          sessionId,
          cwd: "E:/PRAgent",
          createdAt: new Date(state.createdAtMs).toISOString(),
          createdAtMs: state.createdAtMs,
          name: "Test",
          activeProvider: "mock",
          activeModelId: "m1",
          thinkingLevel: "off",
          planMode: false,
          isRunning: state.isRunning
        };
      },
      entries: async (sessionId) => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        state.sessionEntriesCalls += 1;
        if (state.rejectSessionEntries) throw new Error("session entries unavailable");
        return { entries: structuredClone(state.entries) };
      },
      pluginLog: async (sessionId) => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        return { entries: structuredClone(state.pluginEntries) };
      },
      pluginAppend: async (sessionId, entries) => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        if (!Array.isArray(entries) || entries.length === 0 || entries.length > 64) {
          throw new Error("entries must contain 1..=64 items");
        }
        const created = [];
        for (const entry of entries) {
          if (!entry || typeof entry.key !== "string" || entry.key.length === 0) {
            throw new Error("plugin data entry is missing `key`");
          }
          const entryId = `p${++state.counter}`;
          const timestampMs = Date.now();
          state.pluginEntries.push({
            entryId,
            timestamp: new Date(timestampMs).toISOString(),
            timestampMs,
            key: entry.key,
            data: structuredClone(entry.data ?? null)
          });
          state.entries.push({
            entryId,
            timestamp: new Date(timestampMs).toISOString(),
            timestampMs,
            payload: {
              type: "plugin_data",
              pluginId: "pragent.timeline",
              key: entry.key,
              data: structuredClone(entry.data ?? null)
            }
          });
          created.push({
            entryId,
            timestamp: new Date(timestampMs).toISOString(),
            timestampMs,
            key: entry.key,
            data: structuredClone(entry.data ?? null)
          });
        }
        return { entries: created };
      },
      messages: async (sessionId) => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        return { sessionId, messages: structuredClone(state.messages) };
      },
      enqueue: async (sessionId, text, mode = "steer") => {
        if (sessionId !== state.sessionId) {
          throw new Error(`Session not loaded: ${sessionId}`);
        }
        state.enqueued.push({ sessionId, text, mode });
        return {
          accepted:
            state.enqueueAccepted === undefined
              ? state.isRunning
              : state.enqueueAccepted
        };
      }
    },
    sessions: {
      loaded: async () => ({
        sessions: [{ sessionId: state.sessionId, isRunning: state.isRunning }]
      })
    },
    llm: {
      complete: async (sessionId, params) => {
        state.llmCalls.push({ sessionId, params });
        if (state.llmShouldFail) throw new Error("llm unavailable");
        const text =
          typeof state.llmReply === "function"
            ? state.llmReply(params)
            : state.llmReply;
        return { text, usage: null, provider: "mock", modelId: "m1" };
      }
    },
    ui: {
      publish: async (panelId, sessionId, payload) => {
        state.uiPublished.push({
          panelId,
          sessionId,
          payload: structuredClone(payload)
        });
        return { ok: true };
      }
    },
    settings: {
      get: async () => ({ settings: structuredClone(state.settings) }),
      set: async (settings) => {
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
          throw new Error("plugin settings must be a JSON object");
        }
        state.settings = structuredClone(settings);
        return { settings: structuredClone(settings) };
      }
    },
    workspace: {
      readText: async (sessionId, path, maxBytes) => {
        const text = state.workspaceFiles.get(path);
        if (text === undefined) throw new Error(`file not found: ${path}`);
        if (Buffer.byteLength(text, "utf8") > (maxBytes ?? 2 * 1024 * 1024)) {
          throw new Error(`file exceeds ${maxBytes} bytes`);
        }
        return { path, text };
      }
    }
  };

  return { host, state };
}

function createTestRuntime(options = {}) {
  const { host, state } = createFakeHost(options);
  const runtime = createRuntime(
    host,
    {
      log: () => {},
      warn: () => {},
      error: () => {}
    },
    options.hostCallTimeoutMs
      ? { hostCallTimeoutMs: options.hostCallTimeoutMs }
      : undefined
  );
  return { runtime, host, state, ctx: { sessionId: state.sessionId } };
}

function parsePayload(result) {
  assert.equal(result.isError, false, result.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function callTool(runtime, tool, args, extras = {}) {
  return handleTimelineTool(runtime, {
    tool,
    sessionId: extras.sessionId ?? "s1",
    toolCallId: extras.toolCallId ?? `tc-${Math.random()}`,
    arguments: args
  });
}

async function callUi(runtime, method, params, sessionId = "s1") {
  return handleUiCall(runtime, {
    method,
    params,
    sessionId
  });
}

test("patchTasks enforces validation, measurement, history, receipts and subtree retirement", () => {
  const patches = parseTaskPatches([
    { id: "root", title: "Root Group" },
    { id: "a", parent: "root", title: "Task A", weight: 3, status: "done", done: [1, 1], remaining: 0 },
    { id: "b", parent: "root", title: "Task B", weight: 1, status: "active", done: [1, 2], remaining: 10 }
  ]);
  const tasks = patchTasks([], patches, 1000, 100, false);
  assert.equal(tasks.length, 3);
  const withHistory = recordTaskHistory([], tasks, 1000);
  assert.ok(withHistory.every((t) => t.history.length === 1));
  const rootMeasure = measureAll(withHistory).get("root");
  assert.equal(rootMeasure.status, "active");
  assert.equal(rootMeasure.remaining, 10);
  assert.ok(Math.abs(rootMeasure.progress - 0.875) < 1e-6);

  const tree = {
    id: "tree-1",
    title: "Demo",
    description: "",
    tasks: withHistory,
    createdAt: 1000,
    lastTaskUpdate: 1000
  };
  const retirePatch = parseTaskPatches([
    { id: "root", status: "retired", subtree: true, note: "No longer needed" }
  ]);
  const retired = patchTasks(withHistory, retirePatch, 2000, 100, false);
  assert.ok(retired.every((t) => t.status === "retired"));
  const receipt = buildTaskReceipt(tree, retired, retirePatch, 2000);
  assert.equal(receipt.tasks.length, 3);
  assert.equal(receipt.total, 3);

  // Mutual exclusivity / title / note / cycle / group errors.
  assert.throws(() => patchTasks([], [], 1, 100, false), /cannot be empty/);
  assert.throws(
    () => patchTasks([], parseTaskPatches([{ id: "a", description: "x" }]), 1, 100, false),
    /missing required `title`/
  );
  assert.throws(
    () =>
      patchTasks(
        [],
        parseTaskPatches([{ id: "a", title: "A" }]),
        1,
        100,
        false
      ).length &&
        patchTasks(
          patchTasks([], parseTaskPatches([{ id: "a", title: "A" }]), 1, 100, false),
          parseTaskPatches([{ id: "a", status: "done" }]),
          2,
          100,
          false
        ),
    /requires a non-empty `note`/
  );
  assert.throws(
    () =>
      patchTasks(
        [],
        parseTaskPatches([
          { id: "a", title: "A" },
          { id: "b", title: "B", parent: "a" },
          { id: "c", title: "C", parent: "b" }
        ]),
        1,
        100,
        false
      ) &&
        patchTasks(
          patchTasks(
            [],
            parseTaskPatches([
              { id: "a", title: "A" },
              { id: "b", title: "B", parent: "a" },
              { id: "c", title: "C", parent: "b" }
            ]),
            1,
            100,
            false
          ),
          parseTaskPatches([{ id: "a", parent: "c", note: "move" }]),
          2,
          100,
          false
        ),
    /cycle/
  );
  assert.throws(
    () =>
      patchTasks(
        [],
        parseTaskPatches([{ id: "a", title: "A" }, { id: "a", title: "Again" }]),
        1,
        100,
        false
      ),
    /appears more than once/
  );
  const base = patchTasks(
    [],
    parseTaskPatches([
      { id: "grp", title: "Group" },
      { id: "l1", title: "Leaf", parent: "grp" }
    ]),
    1000,
    100,
    false
  );
  assert.throws(
    () =>
      patchTasks(base, parseTaskPatches([{ id: "grp", done: [1, 1] }]), 2000, 100, false),
    /group 'grp'.*l1 \[pending\]/
  );
  // details first sentence fallback.
  const viaDetails = patchTasks(
    base,
    parseTaskPatches([
      { id: "l1", status: "done", details: "All checks passed locally. More later." }
    ]),
    2000,
    100,
    false
  );
  const leaf = viaDetails.find((t) => t.id === "l1");
  assert.equal(leaf.status, "done");
  assert.equal(leaf.note, "All checks passed locally");
  // derived status from done.
  const derived = patchTasks(
    base,
    parseTaskPatches([{ id: "l1", done: [1, 1], note: "finished" }]),
    2000,
    100,
    false
  );
  assert.equal(derived.find((t) => t.id === "l1").status, "done");
});

test("checkpoint restore, summary parsing and settings validation", () => {
  const checkpoint = JSON.stringify({
    format: "dsh-timeline-tree",
    version: 1,
    title: "Restored Plan",
    tasks: [
      { id: "a", title: "First" },
      { id: "b", title: "Second", parent: "a", status: "active", done: [1, 2] }
    ],
    discussions: [{ task: "a", text: "Looks good", createdAt: 123 }]
  });
  const { tree, annotations } = restoreCheckpointFromString(
    checkpoint,
    "tree-new",
    5000
  );
  assert.equal(tree.id, "tree-new");
  assert.equal(tree.tasks.length, 2);
  assert.equal(tree.tasks.find((t) => t.id === "b").status, "paused");
  assert.equal(annotations.length, 1);
  assert.deepEqual(annotations[0].target, {
    kind: "task",
    tree: "tree-new",
    task: "a"
  });
  assert.equal(newId("tree", "abc").length, "tree-".length + 16);
  assert.equal(newId("tree", "abc"), newId("tree", "abc"));

  const summary = parseSummary(
    '```json\n{"progress":["Compiled backend"],"uncertainties":[],"userActions":[]}\n```',
    "en"
  );
  assert.equal(summary.progress[0], "Compiled backend");
  assert.throws(
    () => parseSummary('{"progress":[],"uncertainties":[],"userActions":[]}', "en"),
    /1–4 items/
  );

  const defaults = normalizeStoredSettings({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.intervalMs, 900000);
  assert.equal(defaults.taskPrompt, DEFAULT_TASK_PROMPT);
  assert.equal(defaults.progressDecimals, 2);
  const merged = mergeSettingsPatch(defaults, { progressDecimals: 3, enabled: false });
  assert.equal(merged.progressDecimals, 3);
  assert.equal(merged.enabled, false);
  assert.throws(
    () => mergeSettingsPatch(defaults, { intervalMs: 1000 }),
    /message|intervalMs/
  );
  assert.ok(REPORT_STYLE.includes("Return only JSON"));
});

test("reminder includes plan snapshot, open annotations and checkpoint hint", () => {
  const state = createTimelineState("s1", 1000);
  applyTimelineEvent(state, "timeline_tree_update", {
    callId: "c1",
    tree: {
      id: "t1",
      title: "Plan",
      description: "desc",
      tasks: [
        { id: "g", title: "Group", createdAt: 1000, updatedAt: 1000 },
        { id: "l", parent: "g", title: "Leaf", status: "active", done: [0, 1], createdAt: 1000, updatedAt: 1000 }
      ],
      createdAt: 1000,
      lastTaskUpdate: 1000
    }
  });
  const reminder = buildTimelineTurnReminder(state.view, 0, 24, true);
  assert.ok(reminder.includes("<timeline_state>"));
  assert.ok(reminder.includes('"selectedTree":"t1"'));
  assert.ok(reminder.includes('"status":"active"'));
  assert.ok(reminder.includes('"groups"'));
  assert.ok(!reminder.includes("Checkpoint:"));
  const checkpoint = buildTimelineTurnReminder(state.view, 24, 24, false);
  assert.ok(checkpoint.includes("Checkpoint:"));
  assert.ok(!checkpoint.includes("<timeline_state>"));

  applyTimelineEvent(state, "timeline_annotation_add", {
    annotation: {
      id: "note-1",
      target: { kind: "tree", tree: "t1" },
      text: "Please check",
      createdAt: 2000,
      reply: null
    }
  });
  const withNote = buildTimelineTurnReminder(state.view, 0, 24, false);
  assert.ok(withNote.includes("<timeline_state>"));
  assert.ok(withNote.includes("openAnnotations"));
  assert.ok(withNote.includes("Address open discussions"));
});

test("UI getState uses the cached view without waiting for a session lock", async () => {
  const { runtime } = createTestRuntime();
  await callUi(runtime, "getState", { sessionId: "s1" });

  let releaseLock;
  let started;
  const lockStarted = new Promise((resolve) => {
    started = resolve;
  });
  const blockedCall = runtime.withSessionLock("s1", async () => {
    started();
    await new Promise((resolve) => {
      releaseLock = resolve;
    });
  });
  await lockStarted;

  const response = await Promise.race([
    callUi(runtime, "getState", { sessionId: "s1" }),
    new Promise((resolve) => setTimeout(() => resolve("timed out"), 100))
  ]);
  releaseLock();
  await blockedCall;
  assert.notEqual(response, "timed out");
  assert.equal(response.sessionId, "s1");
});

test("UI and tools read modern Timeline state without full session entries", async () => {
  const createdAtMs = Date.now();
  const tree = {
    id: "tree-log",
    title: "Stored Timeline",
    description: "",
    tasks: [
      {
        id: "leaf",
        parent: null,
        title: "Existing task",
        status: "pending",
        createdAt: createdAtMs,
        updatedAt: createdAtMs
      }
    ],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const pluginEntries = [
    {
      entryId: "p0",
      timestampMs: createdAtMs,
      key: "legacy_migration",
      data: { version: 1 }
    },
    {
      entryId: "p1",
      timestampMs: createdAtMs,
      key: "timeline_tree_update",
      data: { callId: "c1", tree }
    }
  ];

  const { runtime, state } = createTestRuntime({ createdAtMs, pluginEntries });
  const initial = await callUi(runtime, "getState", { sessionId: "s1" });
  assert.equal(initial.view.trees[0].title, "Stored Timeline");
  assert.equal(state.sessionEntriesCalls, 0);

  const toolRuntime = createTestRuntime({ createdAtMs, pluginEntries });
  const created = parsePayload(
    await callTool(
      toolRuntime.runtime,
      "timeline_task_create",
      { tasks: [{ id: "next", title: "Next task" }] },
      { toolCallId: "c2" }
    )
  );
  assert.equal(created.tree, "tree-log");
  assert.equal(toolRuntime.state.sessionEntriesCalls, 0);
});

test("unmarked modern Timeline state records a safety marker before skipping session entries", async () => {
  const createdAtMs = Date.now();
  const tree = {
    id: "tree-log",
    title: "Stored Timeline",
    description: "",
    tasks: [],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const pluginEntries = [
    {
      entryId: "p1",
      timestampMs: createdAtMs,
      key: "timeline_tree_update",
      data: { callId: "c1", tree }
    }
  ];

  const first = createTestRuntime({ createdAtMs, pluginEntries });
  const initial = await callUi(first.runtime, "getState", { sessionId: "s1" });
  assert.equal(initial.view.trees[0].title, "Stored Timeline");
  assert.equal(first.state.sessionEntriesCalls, 1);
  assert.ok(
    first.state.pluginEntries.some((entry) => entry.key === "legacy_migration")
  );

  const second = createTestRuntime({
    createdAtMs,
    pluginEntries: first.state.pluginEntries
  });
  const fresh = await callUi(second.runtime, "getState", { sessionId: "s1" });
  assert.equal(fresh.view.trees[0].title, "Stored Timeline");
  assert.equal(second.state.sessionEntriesCalls, 0);
});

test("plugin timeline events do not hide legacy entries without a migration marker", async () => {
  const createdAtMs = Date.now();
  const legacyTree = {
    id: "tree-legacy",
    title: "Legacy Plan",
    description: "",
    tasks: [],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const newTree = {
    id: "tree-new",
    title: "New Plan",
    description: "",
    tasks: [],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const entries = [
    {
      entryId: "l1",
      timestampMs: createdAtMs,
      payload: { type: "timeline_tree_update", callId: "old", tree: legacyTree }
    }
  ];
  const pluginEntries = [
    {
      entryId: "p1",
      timestampMs: createdAtMs + 1000,
      key: "timeline_tree_update",
      data: { callId: "new", tree: newTree }
    }
  ];

  const first = createTestRuntime({ createdAtMs, entries, pluginEntries });
  first.state.rejectSessionEntries = true;
  const partial = await callUi(first.runtime, "getState", { sessionId: "s1" });
  assert.equal(partial.view.trees[0].id, "tree-new");
  assert.ok(!first.state.pluginEntries.some((entry) => entry.key === "legacy_migration"));

  const second = createTestRuntime({ createdAtMs, entries, pluginEntries: first.state.pluginEntries });
  const again = await callUi(second.runtime, "getState", { sessionId: "s1" });
  assert.deepEqual(
    again.view.trees.map((tree) => tree.id).sort(),
    ["tree-legacy", "tree-new"]
  );
  assert.ok(second.state.sessionEntriesCalls > 0);
  assert.ok(!second.state.pluginEntries.some((entry) => entry.key === "legacy_migration"));
});

test("UI getState falls back to session entries when the plugin log fails", async () => {
  const createdAtMs = Date.now();
  const tree = {
    id: "tree-legacy",
    title: "Legacy Plan",
    description: "",
    tasks: [],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const entries = [
    {
      entryId: "l1",
      timestampMs: createdAtMs,
      payload: { type: "timeline_tree_update", callId: "c1", tree }
    }
  ];
  const { runtime, host } = createTestRuntime({ createdAtMs, entries });
  host.session.pluginLog = async () => {
    throw new Error("plugin log unavailable");
  };

  const res = await callUi(runtime, "getState", { sessionId: "s1" });
  assert.equal(res.view.trees[0].id, "tree-legacy");
});

test("report checks are not cut off by the foreground host timeout", async () => {
  const createdAtMs = Date.now() - 25 * 60_000;
  const userAt = createdAtMs + 1000;
  const assistantAt = createdAtMs + 2000;
  const entries = [
    {
      entryId: "m1",
      timestampMs: userAt,
      payload: {
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "Do the work" }],
          timestamp: userAt
        }
      }
    },
    {
      entryId: "m2",
      timestampMs: assistantAt,
      payload: {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call_1", name: "read", arguments: {} }],
          timestamp: assistantAt
        }
      }
    }
  ];
  const messages = entries.map((entry) => entry.payload.message);
  const { runtime, host, state } = createTestRuntime({
    createdAtMs,
    entries,
    messages,
    hostCallTimeoutMs: 20
  });
  const readEntries = host.session.entries;
  host.session.entries = async (sessionId) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return readEntries(sessionId);
  };
  const readMessages = host.session.messages;
  host.session.messages = async (sessionId) => {
    await new Promise((resolve) => setTimeout(resolve, 60));
    return readMessages(sessionId);
  };

  await runReportCycle(runtime);
  assert.ok(state.sessionEntriesCalls > 0);
  assert.equal(state.llmCalls.length, 1);
  assert.ok(state.pluginEntries.some((entry) => entry.key === "timeline_report"));
});

test("report checks do not cache partial state when full session entries fail", async () => {
  const createdAtMs = Date.now() - 25 * 60_000;
  const { runtime, state } = createTestRuntime({
    createdAtMs,
    entries: [],
    messages: [],
    rejectSessionEntries: true
  });

  await runReportCycle(runtime);
  assert.ok(state.sessionEntriesCalls > 0);
  assert.equal(runtime.getCachedState("s1"), undefined);
  assert.equal(state.pluginEntries.length, 0);
});

test("host callback timeouts release the session lock", async () => {
  const { runtime, host } = createTestRuntime({ hostCallTimeoutMs: 20 });
  let entriesCalls = 0;
  host.session.entries = () => {
    entriesCalls += 1;
    return new Promise(() => {});
  };

  const timed = (promise) =>
    Promise.race([
      promise,
      new Promise((resolve) => setTimeout(() => resolve("timed out"), 500))
    ]);

  const state = await timed(callUi(runtime, "getState", { sessionId: "s1" }));
  assert.notEqual(state, "timed out");
  assert.equal(state.view.trees.length, 0);
  assert.equal(entriesCalls, 1);

  const started = await timed(
    callTool(runtime, "timeline_tree", { action: "start", title: "Recovered" }, { toolCallId: "c1" })
  );
  assert.notEqual(started, "timed out");
  const payload = parsePayload(started);
  assert.ok(payload.activeTree.startsWith("tree-"));
});

test("UI getState, annotate, controlTask, reply, priority, import, remove and focus", async () => {
  const { runtime, state } = createTestRuntime();
  const initial = await callUi(runtime, "getState", { sessionId: "s1" });
  assert.equal(initial.sessionId, "s1");
  assert.deepEqual(initial.view.trees, []);
  assert.equal(initial.settings.enabled, true);
  assert.ok(
    state.uiPublished.some(
      (item) =>
        item.panelId === "timeline" &&
        item.payload.sessionId === "s1" &&
        Array.isArray(item.payload.view.trees)
    )
  );
  assert.ok(state.uiPublished.some((item) => item.panelId === "dock"));

  const start = parsePayload(
    await callTool(runtime, "timeline_tree", { action: "start", title: "Plan" }, { toolCallId: "c1" })
  );
  const treeId = start.activeTree;
  assert.ok(treeId.startsWith("tree-"));

  const createdResult = await callTool(
    runtime,
    "timeline_task_create",
    {
      tasks: [
        { id: "grp", title: "Group" },
        { id: "leaf", title: "Leaf", parent: "grp" }
      ]
    },
    { toolCallId: "c2" }
  );
  const created = parsePayload(createdResult);
  assert.equal(created.tree, treeId);
  assert.deepEqual(created.groups, ["grp"]);
  assert.deepEqual(created.openLeaves, [{ id: "leaf", status: "pending" }]);
  assert.equal(createdResult.details?.timeline?.version, 1);
  assert.equal(createdResult.details.timeline.total, 2);

  const dupCreate = await callTool(
    runtime,
    "timeline_task_create",
    { tasks: [{ id: "leaf", title: "Again" }] },
    { toolCallId: "c2b" }
  );
  assert.equal(dupCreate.isError, true);
  assert.match(dupCreate.content[0].text, /already exists/);

  const ghostUpdate = await callTool(
    runtime,
    "timeline_task_update",
    { tasks: [{ id: "missing", status: "active", note: "x" }] },
    { toolCallId: "c2c" }
  );
  assert.equal(ghostUpdate.isError, true);
  assert.match(ghostUpdate.content[0].text, /does not exist.*Existing ids: grp, leaf/);

  const pull = parsePayload(
    await callTool(runtime, "timeline_pull", { limit: 5 }, { toolCallId: "c3" })
  );
  assert.equal(pull.next, "work");
  assert.equal(pull.tasks[0].id, "leaf");
  assert.equal(pull.tree.id, treeId);

  const readTask = parsePayload(
    await callTool(runtime, "timeline_read", { task: "leaf" }, { toolCallId: "c4" })
  );
  assert.equal(readTask.task.id, "leaf");
  assert.equal(readTask.task.kind, "leaf");

  // annotate while idle -> returns promptToSend.
  const ann = await callUi(runtime, "annotate", {
    sessionId: "s1",
    id: "note-1",
    target: { kind: "tree", tree: treeId },
    text: "Please check the plan"
  });
  assert.equal(ann.reused, false);
  assert.equal(ann.notified, false);
  assert.match(ann.promptToSend, /^Timeline discussion:/);
  assert.ok(ann.promptToSend.includes('id="note-1"'));
  assert.ok(ann.view.annotations.some((a) => a.id === "note-1"));

  const reused = await callUi(runtime, "annotate", {
    sessionId: "s1",
    id: "note-1",
    target: { kind: "tree", tree: treeId },
    text: "Please check the plan"
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.promptToSend, null);
  await assert.rejects(
    () =>
      callUi(runtime, "annotate", {
        sessionId: "s1",
        id: "note-1",
        target: { kind: "tree", tree: treeId },
        text: "Different text"
      }),
    /cannot be reused/
  );

  // controlTask idle -> promptToSend, delivery stays sending.
  const control = await callUi(runtime, "controlTask", {
    sessionId: "s1",
    action: "pause",
    treeId,
    taskId: "leaf"
  });
  assert.equal(control.notified, false);
  assert.match(control.promptToSend, /Timeline work control request \(pause\)/);
  const ctrlAnn = control.view.annotations.find(
    (a) => a.id === control.annotationId
  );
  assert.equal(ctrlAnn.control.delivery, "sending");
  assert.equal(ctrlAnn.control.outcome, null);

  const marked = await callUi(runtime, "markDelivery", {
    sessionId: "s1",
    id: control.annotationId,
    delivery: "accepted"
  });
  assert.equal(
    marked.view.annotations.find((a) => a.id === control.annotationId).control
      .delivery,
    "accepted"
  );

  // Another control in the same scope is rejected while pending.
  await assert.rejects(
    () =>
      callUi(runtime, "controlTask", {
        sessionId: "s1",
        action: "resume",
        treeId
      }),
    /already awaiting confirmation/
  );

  // Complete the pause via task update -> outcome applied.
  const paused = parsePayload(
    await callTool(
      runtime,
      "timeline_task_update",
      { tasks: [{ id: "leaf", status: "paused", note: "Paused by user" }] },
      { toolCallId: "c5" }
    )
  );
  assert.equal(paused.tree, treeId);
  const afterPause = await callUi(runtime, "getState", { sessionId: "s1" });
  const pauseAnn = afterPause.view.annotations.find(
    (a) => a.id === control.annotationId
  );
  assert.equal(pauseAnn.control.outcome.status, "applied");

  // Running session: enqueue accepted -> notified true and delivery event.
  state.isRunning = true;
  state.enqueueAccepted = true;
  const resume = await callUi(runtime, "controlTask", {
    sessionId: "s1",
    action: "resume",
    treeId
  });
  assert.equal(resume.notified, true);
  assert.equal(resume.promptToSend, null);
  const resumeAnn = resume.view.annotations.find(
    (a) => a.id === resume.annotationId
  );
  assert.equal(resumeAnn.control.delivery, "accepted");
  assert.ok(state.enqueued.some((item) => item.text.includes("control request (resume)")));

  const reply = parsePayload(
    await callTool(
      runtime,
      "timeline_reply",
      { id: "note-1", text: "Reviewed" },
      { toolCallId: "c6" }
    )
  );
  assert.deepEqual(reply, { annotation: "note-1", resolved: true });
  const replyAgain = await callTool(
    runtime,
    "timeline_reply",
    { id: "note-1", text: "Changed" },
    { toolCallId: "c7" }
  );
  assert.equal(replyAgain.isError, true);
  assert.match(replyAgain.content[0].text, /cannot be replaced/);

  const priorityResult = await callUi(runtime, "setPriority", {
    sessionId: "s1",
    treeId,
    taskId: "leaf",
    priority: "P0"
  });
  assert.equal(
    priorityResult.view.trees
      .find((t) => t.id === treeId)
      .tasks.find((t) => t.id === "leaf").priority,
    "P0"
  );
  assert.ok(state.enqueued.some((item) => item.text.includes("Timeline priority update")));

  // Import checkpoint (deterministic id reuse + copy).
  const checkpoint = JSON.stringify({
    format: "dsh-timeline-tree",
    version: 1,
    title: "Imported Plan",
    tasks: [
      { id: "a", title: "A" },
      { id: "b", title: "B", parent: "a", status: "active", done: [1, 2] }
    ],
    discussions: [{ task: "a", text: "Seen" }]
  });
  state.isRunning = false;
  const imp = await callUi(runtime, "importTree", {
    sessionId: "s1",
    callId: "import-1",
    content: checkpoint,
    copy: false,
    shouldContinue: true
  });
  assert.equal(imp.reused, false);
  assert.ok(imp.promptToSend.includes("Imported Plan"));
  assert.ok(imp.view.trees.some((t) => t.id === imp.treeId));
  assert.equal(
    imp.view.trees
      .find((t) => t.id === imp.treeId)
      .tasks.find((t) => t.id === "b").status,
    "paused"
  );
  assert.ok(
    imp.view.annotations.some(
      (a) => a.target.kind === "task" && a.target.task === "a"
    )
  );
  const impReuse = await callUi(runtime, "importTree", {
    sessionId: "s1",
    callId: "import-2",
    content: checkpoint,
    copy: false,
    shouldContinue: false
  });
  assert.equal(impReuse.reused, true);
  assert.equal(impReuse.treeId, imp.treeId);
  assert.equal(impReuse.promptToSend, null);

  state.workspaceFiles.set("plan.timeline.json", checkpoint);
  const impPath = await callUi(runtime, "importFromPath", {
    sessionId: "s1",
    path: "plan.timeline.json",
    copy: true,
    shouldContinue: true
  });
  assert.equal(impPath.reused, false);
  assert.notEqual(impPath.treeId, imp.treeId);
  assert.ok(impPath.view.trees.some((t) => t.id === impPath.treeId));

  // Running import is rejected.
  state.isRunning = true;
  await assert.rejects(
    () =>
      callUi(runtime, "importTree", {
        sessionId: "s1",
        callId: "import-3",
        content: checkpoint,
        copy: false,
        shouldContinue: false
      }),
    /Wait for the current turn to finish/
  );
  state.isRunning = false;

  // Focus and remove tree.
  const focus = await callUi(runtime, "focusTree", {
    sessionId: "s1",
    treeId: impPath.treeId
  });
  assert.deepEqual(focus, { ok: true });
  const focused = state.uiPublished
    .filter((item) => item.payload.focus)
    .at(-1);
  assert.equal(focused.payload.focus.treeId, impPath.treeId);
  assert.equal(focused.payload.focus.tab, "tasks");
  assert.equal(typeof focused.payload.focus.nonce, "number");

  const removed = await callUi(runtime, "removeTree", {
    sessionId: "s1",
    treeId: impPath.treeId
  });
  assert.match(removed.promptToSend, /was removed by the user/);
  assert.ok(!removed.view.trees.some((t) => t.id === impPath.treeId));
  assert.ok(
    !removed.view.annotations.some(
      (a) => a.target.kind !== "report" && a.target.tree === impPath.treeId
    )
  );

  // Settings get/save.
  const settings = await callUi(runtime, "getSettings", {});
  assert.equal(settings.settings.intervalMs, 900000);
  const saved = await callUi(runtime, "saveSettings", {
    settings: { progressDecimals: 1, segmentedProgress: false, language: "en" }
  });
  assert.equal(saved.settings.progressDecimals, 1);
  assert.equal(saved.settings.segmentedProgress, false);
  assert.equal(state.settings.language, "en");
  await assert.rejects(
    () => callUi(runtime, "saveSettings", { settings: { enabled: "yes" } }),
    /Invalid Timeline setting/
  );
});

test("legacy timeline payloads migrate into plugin log and replay once", async () => {
  const createdAtMs = Date.now() - 60_000;
  const tree = {
    id: "tree-legacy",
    title: "Legacy Plan",
    description: "",
    tasks: [
      {
        id: "t1",
        parent: null,
        title: "Legacy Task",
        description: "",
        status: "pending",
        done: [0, 1],
        timeShare: 1,
        remaining: null,
        mode: "serial",
        note: "",
        details: "",
        priority: null,
        history: [],
        createdAt: createdAtMs,
        updatedAt: createdAtMs
      }
    ],
    createdAt: createdAtMs,
    lastTaskUpdate: createdAtMs
  };
  const legacyEntries = [
    {
      entryId: "l1",
      timestampMs: createdAtMs + 1000,
      payload: { type: "timeline_tree_update", callId: "c1", tree }
    },
    {
      entryId: "l2",
      timestampMs: createdAtMs + 2000,
      payload: {
        type: "timeline_annotation_add",
        annotation: {
          id: "legacy-note",
          target: { kind: "tree", tree: "tree-legacy" },
          text: "old note",
          createdAt: createdAtMs + 2000,
          reply: null
        }
      }
    }
  ];
  const { runtime, state } = createTestRuntime({ createdAtMs, entries: legacyEntries });
  const first = await callUi(runtime, "getState", { sessionId: "s1" });
  assert.equal(first.view.trees.length, 1);
  assert.equal(first.view.trees[0].id, "tree-legacy");
  assert.equal(first.view.annotations.length, 1);
  assert.ok(state.pluginEntries.some((e) => e.key === "snapshot"));
  assert.ok(state.pluginEntries.some((e) => e.key === "legacy_migration"));

  // Force a fresh runtime reload: snapshot applied, legacy skipped (no duplicate annotations).
  const { host: host2 } = createFakeHost({ createdAtMs, entries: state.entries });
  // Copy plugin log entries already present in state.entries plugin_data; make host2 know them.
  const runtime2 = createRuntime(host2, { log: () => {}, warn: () => {}, error: () => {} });
  const second = await callUi(runtime2, "getState", { sessionId: "s1" });
  assert.equal(second.view.trees.length, 1);
  assert.equal(second.view.annotations.length, 1);
  assert.equal(second.view.annotations[0].id, "legacy-note");
});

test("beforeTurn stale tracking and reminder builder integration", async () => {
  const { runtime } = createTestRuntime();
  const start = parsePayload(
    await callTool(runtime, "timeline_tree", { action: "start", title: "Plan" }, { toolCallId: "c1" })
  );
  parsePayload(
    await callTool(
      runtime,
      "timeline_task_create",
      { tasks: [{ id: "a", title: "A" }] },
      { toolCallId: "c2" }
    )
  );
  assert.equal(runtime.getStaleSteps("s1"), 0);
  runtime.incrementStaleSteps("s1");
  runtime.incrementStaleSteps("s1");
  assert.equal(runtime.getStaleSteps("s1"), 2);
  runtime.resetStaleSteps("s1");
  assert.equal(runtime.getStaleSteps("s1"), 0);
  const state = runtime.getCachedState("s1");
  assert.ok(buildTimelineTurnReminder(state.view, 2, 2, true).includes("Checkpoint:"));
  assert.equal(start.activeTree, state.view.activeTreeId);
});

test("background report cycle produces model/no-activity reports, rollups and failures", async () => {
  const createdAtMs = Date.now() - 25 * 60_000;
  const userAt = createdAtMs + 1000;
  const assistantAt = createdAtMs + 2000;
  const entries = [
    {
      entryId: "m1",
      timestampMs: userAt,
      payload: {
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "Do the work" }],
          timestamp: userAt
        }
      }
    },
    {
      entryId: "m2",
      timestampMs: assistantAt,
      payload: {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "call_1", name: "read", arguments: {} }
          ],
          api: "openai-completions",
          provider: "mock",
          model: "m1",
          timestamp: assistantAt
        }
      }
    }
  ];
  const messages = entries.map((e) => e.payload.message);
  const { runtime, state } = createTestRuntime({
    createdAtMs,
    entries,
    messages,
    llmReply:
      '```json\n{"progress":["Implemented the fix","Tests pass"],"uncertainties":["Needs review"],"userActions":[]}\n```'
  });
  await runReportCycle(runtime);
  assert.ok(state.sessionEntriesCalls > 0);
  assert.equal(state.llmCalls.length, 1);
  assert.equal(state.llmCalls[0].params.purpose, "report");
  assert.equal(state.llmCalls[0].params.maxTokens, 4096);
  assert.ok(state.llmCalls[0].params.systemPrompt.includes("Return only JSON"));
  assert.equal(state.llmCalls[0].params.messages[0].role, "user");
  assert.equal(
    state.llmCalls[0].params.messages[0].content[0].type,
    "text"
  );
  const reportEntry = state.pluginEntries.find((e) => e.key === "timeline_report");
  assert.ok(reportEntry);
  const report = reportEntry.data.report;
  assert.equal(report.level, 0);
  assert.equal(report.source, "model");
  assert.equal(report.summary.progress[0], "Implemented the fix");
  assert.equal(report.summary.uncertainties[0], "Needs review");
  assert.equal(typeof report.workMs, "number");
  assert.ok(Array.isArray(report.ranges));

  // No-activity level 0 report.
  const createdIdle = Date.now() - 25 * 60_000;
  const idle = createTestRuntime({
    createdAtMs: createdIdle,
    entries: [
      {
        entryId: "m1",
        timestampMs: createdIdle + 1000,
        payload: {
          type: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "hi" }],
            timestamp: createdIdle + 1000
          }
        }
      }
    ],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "hi" }],
        timestamp: createdIdle + 1000
      }
    ]
  });
  await runReportCycle(idle.runtime);
  assert.equal(idle.state.llmCalls.length, 0);
  const idleReport = idle.state.pluginEntries.find(
    (e) => e.key === "timeline_report"
  ).data.report;
  assert.equal(idleReport.source, "no-activity");
  assert.equal(idleReport.summary.progress[0], "无活动。");

  // Failure path + retry backoff.
  const failed = createTestRuntime({
    createdAtMs: createdIdle,
    entries: entries.map((e) => ({ ...e, timestampMs: createdIdle + (e.timestampMs - createdAtMs) })),
    messages,
    llmShouldFail: true
  });
  await runReportCycle(failed.runtime);
  assert.equal(failed.state.llmCalls.length, 1);
  const failureEntry = failed.state.pluginEntries.find(
    (e) => e.key === "timeline_failure"
  );
  assert.ok(failureEntry);
  assert.equal(failureEntry.data.message, "llm unavailable");
  const retry = failed.runtime.retryMapFor("s1").get(0);
  assert.equal(retry.consecutiveFailures, 1);
  assert.ok(retry.retryAt > Date.now());
  await runReportCycle(failed.runtime);
  assert.equal(failed.state.llmCalls.length, 1, "retry should wait for backoff");
});

test("rollup report combines child reports when due", async () => {
  const now = Date.now();
  const policy = JSON.stringify([900000, 4, 4]);
  const reportA = {
    id: "report-a",
    level: 0,
    start: now - 2 * 3_600_000,
    end: now - 3_600_000,
    createdAt: now - 3_600_000,
    policy,
    children: [],
    source: "model",
    toolCount: 1,
    covered: 1,
    contextSeq: 1,
    workMs: 60_000,
    ranges: [[now - 2 * 3_600_000, now - 2 * 3_600_000 + 60_000]],
    summary: { progress: ["First"], uncertainties: [], userActions: [] }
  };
  const reportB = {
    ...reportA,
    id: "report-b",
    start: now - 3_600_000,
    end: now - 1_800_000,
    createdAt: now - 1_800_000,
    covered: 2,
    toolCount: 1,
    ranges: [[now - 3_600_000, now - 3_600_000 + 30_000]],
    summary: { progress: ["Second"], uncertainties: [], userActions: [] }
  };
  const entries = [
    {
      entryId: "r1",
      timestampMs: now - 3_600_000,
      payload: { type: "message", message: { role: "user", content: [{ type: "text", text: "do" }], timestamp: now - 3_600_000 } }
    },
    {
      entryId: "r2",
      timestampMs: now - 3_600_000 + 1000,
      payload: { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "x", name: "read", arguments: {} }], api: "openai-completions", provider: "mock", model: "m", timestamp: now - 3_600_000 + 1000 } }
    },
    {
      entryId: "r3",
      timestampMs: now - 3_590_000,
      payload: { type: "plugin_data", pluginId: "pragent.timeline", key: "timeline_report", data: { report: reportA } }
    },
    {
      entryId: "r4",
      timestampMs: now - 1_800_000,
      payload: { type: "plugin_data", pluginId: "pragent.timeline", key: "timeline_report", data: { report: reportB } }
    }
  ];
  // Mark covered so no level-0 report is due for old activity.
  entries.push({
    entryId: "r5",
    timestampMs: now - 1_795_000,
    payload: {
      type: "plugin_data",
      pluginId: "pragent.timeline",
      key: "timeline_report",
      data: {
        report: {
          ...reportB,
          id: "report-c",
          start: now - 1_800_000,
          end: now - 60_000,
          createdAt: now - 60_000
        }
      }
    }
  });
  const { runtime, state } = createTestRuntime({
    createdAtMs: now - 3 * 3_600_000,
    entries,
    messages: [],
    llmReply:
      '{"progress":["Rolled up"],"uncertainties":[],"userActions":[]}'
  });
  await runReportCycle(runtime);
  const rollup = state.pluginEntries.find(
    (e) => e.key === "timeline_report" && e.data.report.level === 1
  );
  assert.ok(rollup, "expected level 1 rollup report");
  assert.equal(rollup.data.report.summary.progress[0], "Rolled up");
  assert.equal(rollup.data.report.children.length >= 1, true);
});

test("bundle.mjs speaks newline JSON-RPC and exits when stdin closes", async () => {
  const child = spawn(process.execPath, ["plugins/timeline/bundle.mjs"], {
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdoutBuffer = "";
  const responseWaiters = new Map();
  let nextHostId = 1;
  const sessionId = "s1";
  const createdAt = new Date().toISOString();
  const createdAtMs = Date.parse(createdAt);
  const pluginLog = [];
  const entries = [];
  const uiStates = [];

  function sendToPlugin(message) {
    child.stdin.write(JSON.stringify(message) + "\n");
  }

  function waitForResponse(id) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        responseWaiters.delete(id);
        reject(new Error(`timeout waiting for ${id}`));
      }, 5000);
      timer.unref?.();
      responseWaiters.set(id, {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        }
      });
    });
  }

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
        // Host RPC from plugin.
        handleHostCall(message);
      } else {
        const waiter = responseWaiters.get(message.id);
        if (waiter) {
          responseWaiters.delete(message.id);
          waiter.resolve(message);
        } else {
          // id may be undefined for errors? store by id
          if (message.id !== undefined) {
            responseWaiters.set(message.id, { promise: Promise.resolve(message), resolve: () => {} });
          }
        }
      }
    }
  });

  const stderrChunks = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

  function handleHostCall(message) {
    const { id, method, params } = message;
    const reply = (result) =>
      sendToPlugin({ jsonrpc: "2.0", id, result });
    const replyError = (msg) =>
      sendToPlugin({ jsonrpc: "2.0", id, error: { code: -32603, message: msg } });
    try {
      switch (method) {
        case "session/info":
          return reply({
            sessionId,
            cwd: "E:/PRAgent",
            createdAt,
            createdAtMs,
            name: "Smoke",
            activeProvider: "mock",
            activeModelId: "m1",
            thinkingLevel: "off",
            planMode: false,
            isRunning: false
          });
        case "session/entries":
          return reply({ entries });
        case "session/plugin-log":
          return reply({ entries: pluginLog });
        case "session/plugin-append":
          for (const entry of params.entries ?? []) {
            const entryId = `p${pluginLog.length + 1}`;
            pluginLog.push({
              entryId,
              timestamp: new Date().toISOString(),
              timestampMs: Date.now(),
              key: entry.key,
              data: entry.data
            });
            entries.push({
              entryId,
              timestamp: new Date().toISOString(),
              timestampMs: Date.now(),
              payload: {
                type: "plugin_data",
                pluginId: "pragent.timeline",
                key: entry.key,
                data: entry.data
              }
            });
          }
          return reply({ entries: pluginLog });
        case "session/messages":
          return reply({ sessionId, messages: [] });
        case "session/enqueue":
          return reply({ accepted: false });
        case "sessions/loaded":
          return reply({ sessions: [{ sessionId, isRunning: false }] });
        case "settings/get":
          return reply({ settings: {} });
        case "settings/set":
          return reply({ settings: params.settings });
        case "ui/publish":
          uiStates.push(params);
          return reply({ ok: true });
        case "workspace/read-text":
          return replyError("file not found");
        case "llm/complete":
          return replyError("not used");
        default:
          return replyError(`unknown host method ${method}`);
      }
    } catch (error) {
      replyError(String(error));
    }
  }

  // 1) beforeTurn with no trees -> {}.
  sendToPlugin({
    jsonrpc: "2.0",
    id: 101,
    method: "hook/beforeTurn",
    params: { sessionId, includePlanSnapshot: true }
  });
  const before = await waitForResponse(101);
  assert.deepEqual(before.result, {});

  // 2) ui/call getState.
  sendToPlugin({
    jsonrpc: "2.0",
    id: 102,
    method: "ui/call",
    params: { sessionId, method: "getState", params: { sessionId } }
  });
  const stateResp = await waitForResponse(102);
  assert.equal(stateResp.result.sessionId, sessionId);
  assert.deepEqual(stateResp.result.view.trees, []);
  assert.equal(stateResp.result.settings.enabled, true);
  assert.ok(uiStates.some((p) => p.panelId === "timeline"));

  // 3) tool/call timeline_tree start.
  sendToPlugin({
    jsonrpc: "2.0",
    id: 103,
    method: "tool/call",
    params: {
      tool: "timeline_tree",
      sessionId,
      toolCallId: "call-1",
      arguments: { action: "start", title: "Smoke Plan" }
    }
  });
  const toolResp = await waitForResponse(103);
  assert.equal(toolResp.result.isError, false);
  const toolPayload = JSON.parse(toolResp.result.content[0].text);
  assert.ok(toolPayload.activeTree.startsWith("tree-"));
  assert.ok(toolPayload.trees.some((t) => t.title === "Smoke Plan"));

  // 4) ui/call getState now includes the tree.
  sendToPlugin({
    jsonrpc: "2.0",
    id: 104,
    method: "ui/call",
    params: { sessionId, method: "getState", params: { sessionId } }
  });
  const stateResp2 = await waitForResponse(104);
  assert.equal(stateResp2.result.view.trees.length, 1);
  assert.equal(stateResp2.result.view.trees[0].title, "Smoke Plan");

  // Closing stdin should make the service exit promptly (timer cleaned up).
  child.stdin.end();
  const exitPromise = once(child, "exit");
  let exitTimeout;
  const timeout = new Promise((_, reject) => {
    exitTimeout = setTimeout(
      () => reject(new Error("plugin process did not exit")),
      5000
    );
  });
  const [code] = await Promise.race([exitPromise, timeout]);
  clearTimeout(exitTimeout);
  assert.equal(code, 0);
  assert.equal(stderrChunks.join("").includes("plugin service exited"), false);
});
