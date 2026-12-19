// UI RPC handlers for the Timeline service plugin (ui/call).

import { randomUUID } from "node:crypto";
import { PluginError } from "../../../packages/extension-sdk/src/index.js";
import {
  CHECKPOINT_BYTES,
  MAX_ANNOTATIONS
} from "./constants.mjs";
import {
  isPlainObject,
  measureAll,
  newId,
  normalizeTarget,
  pendingControlExists,
  prioritizedTasks,
  prioritiesOf,
  restoreCheckpointFromString,
  targetsEqual
} from "./timeline-core.mjs";

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function resolveSessionId(ctx, params) {
  const fromParams =
    typeof params.sessionId === "string" && params.sessionId.length > 0
      ? params.sessionId
      : null;
  const fromContext =
    typeof ctx.sessionId === "string" && ctx.sessionId.length > 0
      ? ctx.sessionId
      : null;
  const sessionId = fromParams ?? fromContext;
  if (!sessionId) throw new PluginError("Session not loaded.");
  return sessionId;
}

async function sessionIsRunning(runtime, sessionId) {
  try {
    const info = await runtime.host.session.info(sessionId);
    return info?.isRunning === true;
  } catch {
    return false;
  }
}

async function tryEnqueueSteering(runtime, sessionId, prompt) {
  try {
    const result = await runtime.host.session.enqueue(sessionId, prompt, "steer");
    return result?.accepted === true;
  } catch (error) {
    runtime.warn(
      "Could not queue Timeline input:",
      error instanceof Error ? error.message : error
    );
    return false;
  }
}

function formatAnnotationPrompt(view, ann) {
  let context;
  if (ann.target.kind === "report") {
    const report = view.reports.find((r) => r.id === ann.target.report);
    context = report
      ? {
          kind: "report",
          report: report.id,
          level: report.level,
          start: report.start,
          end: report.end,
          summary: report.summary
        }
      : { kind: "report", report: ann.target.report };
  } else if (ann.target.kind === "tree") {
    const tree = view.trees.find((t) => t.id === ann.target.tree);
    context = tree
      ? {
          kind: "tree",
          tree: tree.id,
          treeTitle: tree.title,
          description: tree.description
        }
      : { kind: "tree", tree: ann.target.tree };
  } else {
    const tree = view.trees.find((t) => t.id === ann.target.tree);
    const task = tree
      ? tree.tasks.find((item) => item.id === ann.target.task)
      : undefined;
    if (tree && task) {
      const measures = measureAll(tree.tasks);
      const prog = measures.get(task.id);
      context = {
        kind: "task",
        tree: tree.id,
        treeTitle: tree.title,
        task: task.id,
        taskTitle: task.title,
        status: prog ? prog.status : task.status,
        progress: prog ? prog.progress : null,
        description: task.description,
        note: task.note,
        priority: task.priority ?? null
      };
    } else {
      context = {
        kind: "task",
        tree: ann.target.tree,
        task: ann.target.task
      };
    }
  }
  const contextJson = JSON.stringify(context);
  if (ann.control) {
    return `Timeline work control request (${ann.control.action}):\nReply reference: ${ann.id}\nContext: ${contextJson}\nUser request: ${ann.text}\n\nRecord new tasks with timeline_task_create and task state changes with timeline_task_update, then use timeline_reply with id="${ann.id}" to report the outcome or blocker.`;
  }
  return `Timeline discussion:\nReply reference: ${ann.id}\nContext: ${contextJson}\nUser message: ${ann.text}\n\nAt a safe checkpoint, address the user's message. Save the outcome with timeline_reply using id="${ann.id}", then continue ongoing work.`;
}

function controlText(action) {
  return action === "pause"
    ? "At a safe checkpoint, pause active and pending tasks in this scope and record why. Keep saved progress and existing blockers. Continue other requested work if any, or finish the turn."
    : "Continue the selected work, preserving progress. Check blocked dependencies and activate an eligible leaf before working.";
}

async function getState(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const cached = runtime.snapshotState(sessionId);
  if (cached) {
    const settings = await runtime.getSettings();
    await runtime.publishState(sessionId);
    return { sessionId, view: cached.view, settings };
  }
  const uiView = await runtime.getUiView(sessionId);
  if (uiView) {
    const settings = await runtime.getSettings();
    await runtime.publishView(sessionId, uiView);
    return { sessionId, view: uiView, settings };
  }
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    const settings = await runtime.getSettings();
    await runtime.publishState(sessionId);
    return { sessionId, view: state.view, settings };
  });
}

async function annotate(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const trimmed = typeof params.text === "string" ? params.text.trim() : "";
  if (trimmed.length === 0 || Array.from(trimmed).length > 4000) {
    throw new PluginError("Annotation text must be 1–4000 characters.");
  }
  if (typeof params.id !== "string") {
    throw new PluginError("Annotation id must be a string.");
  }
  const id = params.id;
  const target = normalizeTarget(params.target);

  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    const view = state.view;
    const prev = view.annotations.find((a) => a.id === id);
    if (prev) {
      if (
        prev.control != null ||
        prev.text !== trimmed ||
        !targetsEqual(prev.target, target)
      ) {
        throw new PluginError(
          "An annotation identity cannot be reused for different content."
        );
      }
      await runtime.publishState(sessionId);
      return {
        view: state.view,
        annotationId: id,
        treeId: null,
        reused: true,
        notified: false,
        promptToSend: null
      };
    }
    if (view.annotations.length >= MAX_ANNOTATIONS) {
      throw new PluginError("Maximum annotations reached for this session.");
    }
    let targetOk;
    if (target.kind === "report") {
      targetOk = view.reports.some((r) => r.id === target.report);
    } else if (target.kind === "tree") {
      targetOk = view.trees.some((t) => t.id === target.tree);
    } else {
      targetOk = view.trees.some(
        (t) =>
          t.id === target.tree &&
          t.tasks.some(
            (task) => task.id === target.task && task.status !== "retired"
          )
      );
    }
    if (!targetOk) throw new PluginError("Unknown available Timeline target.");

    const ann = {
      id,
      target,
      text: trimmed,
      createdAt: Date.now(),
      reply: null
    };
    await runtime.appendEvents(sessionId, [
      { type: "timeline_annotation_add", data: { annotation: ann } }
    ]);
    const nextView = state.view;
    const prompt = formatAnnotationPrompt(nextView, ann);
    const running = await sessionIsRunning(runtime, sessionId);
    const notified = running
      ? await tryEnqueueSteering(runtime, sessionId, prompt)
      : false;
    await runtime.publishState(sessionId);
    runtime.triggerReportCheck();
    return {
      view: state.view,
      annotationId: id,
      treeId: null,
      reused: false,
      notified,
      promptToSend: notified ? null : prompt
    };
  });
}

async function controlTask(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const action = params.action;
  if (action !== "pause" && action !== "resume") {
    throw new PluginError('action must be "pause" or "resume".');
  }
  if (typeof params.treeId !== "string") {
    throw new PluginError("treeId must be a string.");
  }
  if (
    params.taskId !== undefined &&
    params.taskId !== null &&
    typeof params.taskId !== "string"
  ) {
    throw new PluginError("taskId must be a string.");
  }
  const target =
    params.taskId != null
      ? { kind: "task", tree: params.treeId, task: params.taskId }
      : { kind: "tree", tree: params.treeId };
  const text = controlText(action);

  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    const now = Date.now();
    const curView = state.view;
    if (pendingControlExists(curView.annotations, target, curView.trees, now)) {
      throw new PluginError(
        "A control request for this scope is already awaiting confirmation."
      );
    }
    if (curView.annotations.length >= MAX_ANNOTATIONS) {
      throw new PluginError("Maximum annotations reached for this session.");
    }
    const ann = {
      id: newId("note", null),
      target,
      text,
      createdAt: now,
      reply: null,
      control: {
        action,
        delivery: "sending",
        outcome: null
      }
    };
    await runtime.appendEvents(sessionId, [
      { type: "timeline_annotation_add", data: { annotation: ann } }
    ]);
    const prompt = formatAnnotationPrompt(state.view, ann);
    let notified = false;
    const running = await sessionIsRunning(runtime, sessionId);
    if (running) {
      notified = await tryEnqueueSteering(runtime, sessionId, prompt);
      await runtime.appendEvents(sessionId, [
        {
          type: "timeline_annotation_delivery",
          data: {
            annotationId: ann.id,
            delivery: notified ? "accepted" : "unknown"
          }
        }
      ]);
    }
    await runtime.publishState(sessionId);
    runtime.triggerReportCheck();
    return {
      view: state.view,
      annotationId: ann.id,
      treeId: params.treeId,
      reused: false,
      notified,
      promptToSend: notified ? null : prompt
    };
  });
}

async function markDelivery(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const delivery = params.delivery;
  if (!["sending", "accepted", "unknown"].includes(delivery)) {
    throw new PluginError('delivery must be "accepted" or "unknown".');
  }
  if (typeof params.id !== "string") {
    throw new PluginError("id must be a string.");
  }
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    await runtime.appendEvents(sessionId, [
      {
        type: "timeline_annotation_delivery",
        data: { annotationId: params.id, delivery }
      }
    ]);
    await runtime.publishState(sessionId);
    return { view: state.view };
  });
}

async function setPriority(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (typeof params.treeId !== "string" || typeof params.taskId !== "string") {
    throw new PluginError("treeId and taskId must be strings.");
  }
  let priority = null;
  if (params.priority !== undefined && params.priority !== null) {
    if (!["P0", "P1", "P2", "P3"].includes(params.priority)) {
      throw new PluginError("priority must be P0, P1, P2, P3, or null.");
    }
    priority = params.priority;
  }
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    const prevView = state.view;
    const prevTree = prevView.trees.find((t) => t.id === params.treeId);
    if (!prevTree) throw new PluginError("Unknown Timeline tree.");
    const prevTask = prevTree.tasks.find(
      (t) => t.id === params.taskId && t.status !== "retired"
    );
    if (!prevTask) throw new PluginError("Unknown available Timeline task.");
    if ((prevTask.priority ?? null) === priority) {
      return { view: state.view };
    }
    const wasP0Explicit = prevTask.priority === "P0";
    const wasP0Eff = prioritiesOf(prevTree.tasks).get(params.taskId) === "P0";

    await runtime.appendEvents(sessionId, [
      {
        type: "timeline_priority",
        data: {
          treeId: params.treeId,
          taskId: params.taskId,
          priority,
          createdAt: Date.now()
        }
      }
    ]);
    const nextView = state.view;
    const nextTree = nextView.trees.find((t) => t.id === params.treeId);
    const nowP0Eff = nextTree
      ? prioritiesOf(nextTree.tasks).get(params.taskId) === "P0"
      : false;
    const changed =
      priority === "P0" || wasP0Explicit || wasP0Eff !== nowP0Eff;
    if (changed && (await sessionIsRunning(runtime, sessionId))) {
      const prios = prioritizedTasks(nextView.trees, 12);
      const msg = `Timeline priority update: P0 changed. At the next safe checkpoint, prefer the highest-priority eligible work within the current goal.\nEligible prioritized tasks: ${JSON.stringify(prios)}`;
      await tryEnqueueSteering(runtime, sessionId, msg);
    }
    await runtime.publishState(sessionId);
    runtime.triggerReportCheck();
    return { view: state.view };
  });
}

async function importCheckpoint(runtime, state, sessionId, callId, content, copy, shouldContinue) {
  const view = state.view;
  const deterministicId = newId("tree", content);
  const existing = !copy
    ? view.trees.find((t) => t.id === deterministicId)
    : undefined;

  if (existing) {
    const tid = existing.id;
    await runtime.appendEvents(sessionId, [
      { type: "timeline_select", data: { callId, treeId: tid } }
    ]);
    const prompt = shouldContinue
      ? `Continue working on the selected Timeline task tree \`${existing.title}\` (id: \`${tid}\`). Call timeline_pull to check active or pending tasks and proceed.`
      : null;
    await runtime.publishState(sessionId);
    runtime.triggerReportCheck();
    return {
      view: state.view,
      annotationId: null,
      treeId: tid,
      reused: true,
      notified: false,
      promptToSend: prompt
    };
  }

  if (view.trees.length >= 30) {
    throw new PluginError("At most 30 task trees.");
  }
  const treeId = view.trees.some((t) => t.id === deterministicId)
    ? newId("tree", null)
    : deterministicId;
  const now = Date.now();
  const { tree, annotations } = restoreCheckpointFromString(content, treeId, now);
  if (view.annotations.length + annotations.length > MAX_ANNOTATIONS) {
    throw new PluginError(
      "Importing discussions would exceed the session annotation limit."
    );
  }
  const title = tree.title;
  await runtime.appendEvents(sessionId, [
    { type: "timeline_import", data: { callId, tree, annotations } }
  ]);
  const prompt = shouldContinue
    ? `An exported Timeline task tree \`${title}\` (id: \`${treeId}\`) was imported. Active tasks were paused on import; review the plan with timeline_read / timeline_pull and continue the work.`
    : null;
  await runtime.publishState(sessionId);
  runtime.triggerReportCheck();
  return {
    view: state.view,
    annotationId: null,
    treeId,
    reused: false,
    notified: false,
    promptToSend: prompt
  };
}

async function importTree(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before importing a task tree."
    );
  }
  if (typeof params.content !== "string") {
    throw new PluginError("Timeline checkpoint content must be a string.");
  }
  const callId =
    typeof params.callId === "string" && params.callId.length > 0
      ? params.callId
      : randomUUID();
  const copy = params.copy === true;
  const shouldContinue = params.shouldContinue === true;
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    return importCheckpoint(
      runtime,
      state,
      sessionId,
      callId,
      params.content,
      copy,
      shouldContinue
    );
  });
}

async function importFromPath(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before importing a task tree."
    );
  }
  if (typeof params.path !== "string" || params.path.trim().length === 0) {
    throw new PluginError("path must be a non-empty string.");
  }
  let res;
  try {
    res = await runtime.host.workspace.readText(
      sessionId,
      params.path,
      CHECKPOINT_BYTES
    );
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  const content = res?.text;
  if (typeof content !== "string") {
    throw new PluginError("Failed to read Timeline checkpoint file.");
  }
  if (Buffer.byteLength(content, "utf8") > CHECKPOINT_BYTES) {
    throw new PluginError("Timeline checkpoint exceeds 2 MiB.");
  }
  const callId = randomUUID();
  const copy = params.copy === true;
  const shouldContinue = params.shouldContinue === true;
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    return importCheckpoint(
      runtime,
      state,
      sessionId,
      callId,
      content,
      copy,
      shouldContinue
    );
  });
}

async function removeTree(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  if (await sessionIsRunning(runtime, sessionId)) {
    throw new PluginError(
      "Wait for the current turn to finish, or stop it before deleting a task tree."
    );
  }
  if (typeof params.treeId !== "string") {
    throw new PluginError("treeId must be a string.");
  }
  const treeId = params.treeId;
  return runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId);
    const tree = state.view.trees.find((t) => t.id === treeId);
    if (!tree) throw new PluginError("Unknown Timeline tree.");
    const title = tree.title;
    await runtime.appendEvents(sessionId, [
      { type: "timeline_remove", data: { treeId } }
    ]);
    await runtime.publishState(sessionId);
    runtime.triggerReportCheck();
    return {
      view: state.view,
      annotationId: null,
      treeId,
      reused: false,
      notified: false,
      promptToSend: `Timeline task tree \`${title}\` (id: \`${treeId}\`) was removed by the user.`
    };
  });
}

async function focusTree(runtime, ctx, params) {
  const sessionId = resolveSessionId(ctx, params);
  const treeId = typeof params.treeId === "string" ? params.treeId : null;
  return runtime.withSessionLock(sessionId, async () => {
    await runtime.ensureState(sessionId);
    const nonce = runtime.nextFocusNonce();
    await runtime.publishState(sessionId, {
      focus: { treeId, tab: "tasks", nonce }
    });
    return { ok: true };
  });
}

async function getSettings(runtime) {
  const settings = await runtime.getSettings();
  return { settings };
}

async function saveSettings(runtime, params) {
  const patch = hasOwn(params, "settings") ? params.settings : params;
  if (!isPlainObject(patch)) throw new PluginError("settings must be an object.");
  const settings = await runtime.saveSettings(patch);
  return { settings };
}

export async function handleUiCall(runtime, ctx) {
  const method = typeof ctx.method === "string" ? ctx.method : "";
  const params = isPlainObject(ctx.params) ? ctx.params : {};
  switch (method) {
    case "getState":
      return getState(runtime, ctx, params);
    case "annotate":
      return annotate(runtime, ctx, params);
    case "controlTask":
      return controlTask(runtime, ctx, params);
    case "markDelivery":
      return markDelivery(runtime, ctx, params);
    case "setPriority":
      return setPriority(runtime, ctx, params);
    case "importTree":
      return importTree(runtime, ctx, params);
    case "importFromPath":
      return importFromPath(runtime, ctx, params);
    case "removeTree":
      return removeTree(runtime, ctx, params);
    case "focusTree":
      return focusTree(runtime, ctx, params);
    case "getSettings":
      return getSettings(runtime);
    case "saveSettings":
      return saveSettings(runtime, params);
    default:
      throw new Error(`Unknown Timeline UI method: ${method}`);
  }
}

// Re-export helpers used by reports/tests.
export { formatAnnotationPrompt };
