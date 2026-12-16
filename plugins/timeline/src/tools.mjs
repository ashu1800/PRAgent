// Timeline tool handlers (tool/call). Ported from src-tauri/src/agent/timeline_exec.rs.

import {
  DEFAULT_MAX_TASKS,
  DEFAULT_MAX_TREES
} from "./constants.mjs";
import {
  buildTaskReceipt,
  cloneReport,
  cloneTask,
  cloneTree,
  isPlainObject,
  measureAll,
  newId,
  parseTaskPatches,
  patchTasks,
  prioritizedTasks,
  prioritiesOf,
  readableTreeJson,
  validateId
} from "./timeline-core.mjs";

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function toolOk(payload, details) {
  const output = {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: false
  };
  if (details !== undefined) output.details = details;
  return output;
}

function toolError(message) {
  return {
    content: [{ type: "text", text: String(message ?? "Timeline tool failed.") }],
    isError: true
  };
}

function parseOptionalTree(args) {
  if (!hasOwn(args, "tree") || args.tree === null) return null;
  if (typeof args.tree !== "string") throw new Error("tree must be a string.");
  return validateId(args.tree, "tree");
}

function executeTree(runtime, state, sessionId, toolCallId, args) {
  const view = state.view;
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (action === "start") {
    if (typeof args.id === "string" && args.id.trim().length > 0) {
      return toolError("The host assigns new tree IDs.");
    }
    const title = typeof args.title === "string" ? args.title.trim() : "";
    if (title.length === 0 || Array.from(title).length > 120) {
      return toolError("title must be 1–120 characters.");
    }
    let description;
    if (!hasOwn(args, "description") || args.description === null) {
      description = "";
    } else if (
      typeof args.description === "string" &&
      Array.from(args.description.trim()).length <= 320
    ) {
      description = args.description.trim();
    } else {
      return toolError("description must be at most 320 characters.");
    }
    const id = newId("tree", toolCallId);
    if (!view.trees.some((t) => t.id === id)) {
      if (view.trees.length >= DEFAULT_MAX_TREES) {
        return toolError(`At most ${DEFAULT_MAX_TREES} task trees.`);
      }
      const tree = {
        id,
        title,
        description,
        tasks: [],
        createdAt: Date.now()
      };
      return runtime
        .appendEvents(sessionId, [
          { type: "timeline_tree_update", data: { callId: toolCallId, tree } }
        ])
        .then(async () => {
          await runtime.publishState(sessionId);
          runtime.triggerReportCheck();
          return treeResult(state);
        });
    }
    return runtime.publishState(sessionId).then(() => treeResult(state));
  }
  if (action === "select") {
    if (
      (hasOwn(args, "title") && args.title !== null) ||
      (hasOwn(args, "description") && args.description !== null)
    ) {
      return toolError("Select accepts only an ID.");
    }
    const rawId = typeof args.id === "string" ? args.id : "";
    let id;
    try {
      id = validateId(rawId, "id");
    } catch (error) {
      return toolError(error.message);
    }
    if (!view.trees.some((t) => t.id === id)) {
      return toolError("Unknown task tree.");
    }
    return runtime
      .appendEvents(sessionId, [
        { type: "timeline_select", data: { callId: toolCallId, treeId: id } }
      ])
      .then(async () => {
        await runtime.publishState(sessionId);
        runtime.triggerReportCheck();
        return treeResult(state);
      });
  }
  return toolError('action must be "start" or "select".');
}

function treeResult(state) {
  const view = state.view;
  return toolOk({
    activeTree: view.activeTreeId ?? null,
    trees: view.trees.map((t) => ({ id: t.id, title: t.title }))
  });
}

async function executeTaskPatch(runtime, state, sessionId, toolCallId, tool, args) {
  const view = state.view;
  const isCreate = tool === "timeline_task_create";
  let requested = null;
  try {
    requested = parseOptionalTree(args);
  } catch (error) {
    return toolError(error.message);
  }
  const targetTreeId = requested ?? view.activeTreeId;
  const tree = targetTreeId
    ? view.trees.find((t) => t.id === targetTreeId)
    : undefined;
  if (!tree) {
    return toolError(
      requested == null ? "Start a tree with timeline_tree first." : "Unknown task tree."
    );
  }

  if (!hasOwn(args, "tasks") || args.tasks === undefined) {
    return toolError("tasks array is required.");
  }
  let patches;
  try {
    patches = parseTaskPatches(args.tasks);
  } catch (error) {
    return toolError(`Invalid tasks argument: ${error.message}`);
  }

  const existing = new Set(tree.tasks.map((t) => t.id));
  const bad = patches.find((p) => existing.has(p.id) === isCreate);
  if (bad) {
    if (isCreate) {
      return toolError(
        `Task id '${bad.id}' already exists; update it with timeline_task_update instead.`
      );
    }
    let existingHint;
    if (tree.tasks.length === 0) {
      existingHint = "This tree currently has no tasks.";
    } else {
      const listed = tree.tasks.slice(0, 12).map((t) => t.id);
      existingHint =
        tree.tasks.length > 12
          ? `Existing ids: ${listed.join(", ")} (+${tree.tasks.length - 12} more).`
          : `Existing ids: ${listed.join(", ")}.`;
    }
    return toolError(
      `Task id '${bad.id}' does not exist in this tree; create it with timeline_task_create (with a \`title\`), or check the existing ids. ${existingHint}`
    );
  }
  if (isCreate) {
    const missing = patches.find(
      (p) => !hasOwn(p, "title") || p.title.trim().length === 0
    );
    if (missing) {
      return toolError(
        `New task '${missing.id}' is missing required \`title\` (1–120 chars).`
      );
    }
  }

  const at = Date.now();
  let patched;
  try {
    patched = patchTasks(tree.tasks, patches, at, DEFAULT_MAX_TASKS, false);
  } catch (error) {
    return toolError(error.message);
  }
  const receipt = buildTaskReceipt(tree, patched, patches, at);
  const nextTree = cloneTree(tree);
  nextTree.tasks = patched.map((task) => {
    const copy = cloneTask(task);
    copy.history = [];
    return copy;
  });
  if (receipt) nextTree.lastTaskUpdate = at;
  else if (tree.lastTaskUpdate != null) nextTree.lastTaskUpdate = tree.lastTaskUpdate;

  const data = { callId: toolCallId, tree: nextTree };
  if (receipt) data.receipt = receipt;
  await runtime.appendEvents(sessionId, [
    { type: "timeline_tree_update", data }
  ]);
  runtime.resetStaleSteps(sessionId);
  await runtime.publishState(sessionId);
  runtime.triggerReportCheck();

  const updatedView = state.view;
  const editedId = nextTree.id;
  const currentTree = updatedView.trees.find((t) => t.id === editedId);
  let progress = null;
  let groups = [];
  let openLeaves = [];
  if (currentTree) {
    const m = measureAll(currentTree.tasks).get(null);
    if (m) progress = { progress: m.progress, status: m.status };
    const activeParents = new Set(
      currentTree.tasks
        .filter((task) => task.status !== "retired")
        .map((task) => task.parent)
        .filter((p) => p != null)
    );
    groups = currentTree.tasks
      .filter(
        (task) =>
          task.status !== "retired" && activeParents.has(task.id)
      )
      .map((task) => task.id);
    openLeaves = currentTree.tasks
      .filter(
        (task) =>
          task.status !== "retired" &&
          task.status !== "done" &&
          !activeParents.has(task.id)
      )
      .slice(0, 12)
      .map((task) => ({ id: task.id, status: task.status }));
  }
  const priorities = prioritizedTasks(updatedView.trees, 12);
  return toolOk(
    {
      tree: editedId,
      progress,
      groups,
      openLeaves,
      priorities
    },
    { timeline: receipt ?? null }
  );
}

function executePull(state, args) {
  const view = state.view;
  let requested = null;
  try {
    requested = parseOptionalTree(args);
  } catch (error) {
    return toolError(error.message);
  }
  const targetId = requested ?? view.activeTreeId;
  const tree = targetId ? view.trees.find((t) => t.id === targetId) : undefined;
  if (requested != null && !tree) return toolError("Unknown task tree.");

  const defaultLimit = Math.min(DEFAULT_MAX_TASKS, 12);
  let limit = defaultLimit;
  if (hasOwn(args, "limit") && args.limit !== null) {
    if (
      typeof args.limit !== "number" ||
      !Number.isInteger(args.limit) ||
      args.limit < 1 ||
      args.limit > DEFAULT_MAX_TASKS
    ) {
      return toolError(`limit must be 1–${DEFAULT_MAX_TASKS}.`);
    }
    limit = args.limit;
  }

  const readable = tree ? readableTreeJson(tree) : null;
  const counts = { active: 0, pending: 0, blocked: 0, paused: 0, done: 0 };
  const workRows = [];
  const blockedRows = [];
  let leafCount = 0;

  if (tree) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks
        .filter((t) => t.status !== "retired")
        .map((t) => t.parent)
        .filter((p) => p != null)
    );
    for (const task of tree.tasks) {
      if (parents.has(task.id) || task.status === "retired") continue;
      leafCount++;
      if (hasOwn(counts, task.status)) counts[task.status]++;
      const effPrio = prios.get(task.id) ?? null;
      const prioKey = effPrio ?? "P4";
      const row = {
        id: task.id,
        parent: task.parent ?? null,
        title: task.title,
        status: task.status,
        done: [task.done[0], task.done[1]],
        note: task.note,
        priority: effPrio
      };
      if (task.status === "active") workRows.push([prioKey, 0, row]);
      else if (task.status === "pending") workRows.push([prioKey, 1, row]);
      else if (task.status === "blocked") blockedRows.push([prioKey, 2, row]);
    }
  }

  let next;
  if (workRows.length > 0) next = "work";
  else if (blockedRows.length > 0) next = "recheck-blocked";
  else if (counts.paused > 0) next = "paused";
  else if (leafCount > 0) next = "done";
  else next = "plan";

  const candidates = (workRows.length > 0 ? workRows : blockedRows)
    .slice()
    .sort((a, b) => {
      if (a[0] < b[0]) return -1;
      if (a[0] > b[0]) return 1;
      return a[1] - b[1];
    });
  const total = candidates.length;
  const hasMore = total > limit;
  const tasks = candidates.slice(0, limit).map((row) => row[2]);
  const payload = {
    tree: readable
      ? { id: readable.id, title: readable.title, progress: readable.progress }
      : null,
    next,
    counts,
    tasks,
    total,
    hasMore
  };
  if (view.error != null) payload.error = view.error;
  return toolOk(payload);
}

function executeRead(state, args) {
  const view = state.view;
  const strTrim = (value) => (typeof value === "string" ? value.trim() : undefined);
  const treeArg = strTrim(args.tree);
  const taskArg = strTrim(args.task);
  const reportArg = strTrim(args.report);
  const annotationArg = strTrim(args.annotation);
  const statusArg = strTrim(args.status);
  const limitVal =
    typeof args.limit === "number" && Number.isInteger(args.limit)
      ? args.limit
      : undefined;

  if (annotationArg !== undefined || reportArg !== undefined) {
    if (
      treeArg !== undefined ||
      taskArg !== undefined ||
      statusArg !== undefined ||
      limitVal !== undefined ||
      (annotationArg !== undefined && reportArg !== undefined)
    ) {
      return toolError("Read one report or annotation without other filters.");
    }
    if (annotationArg !== undefined) {
      const ann = view.annotations.find((a) => a.id === annotationArg);
      if (!ann) return toolError("Unknown user annotation.");
      let ctxVal = null;
      if (ann.target.kind === "report") {
        const report = view.reports.find((r) => r.id === ann.target.report);
        ctxVal = report ? cloneReport(report) : null;
      } else if (ann.target.kind === "tree") {
        const tree = view.trees.find((t) => t.id === ann.target.tree);
        ctxVal = tree ? readableTreeJson(tree) : null;
      } else {
        const tree = view.trees.find((t) => t.id === ann.target.tree);
        if (tree) {
          const readable = readableTreeJson(tree);
          ctxVal = readable.tasks.find((item) => item.id === ann.target.task) ?? null;
        }
      }
      return toolOk({ annotation: ann, context: ctxVal });
    }
    if (reportArg !== undefined) {
      const report = view.reports.find((r) => r.id === reportArg);
      if (!report) return toolError("Unknown Timeline report.");
      const annotations = view.annotations.filter(
        (a) => a.target.kind === "report" && a.target.report === report.id
      );
      return toolOk({ report: cloneReport(report), annotations });
    }
  }

  const targetTreeId = treeArg !== undefined ? treeArg : view.activeTreeId;
  const tree =
    targetTreeId != null
      ? view.trees.find((t) => t.id === targetTreeId)
      : undefined;
  if (treeArg !== undefined && !tree) return toolError("Unknown task tree.");
  const readable = tree ? readableTreeJson(tree) : null;

  if (statusArg !== undefined || limitVal !== undefined) {
    if (taskArg !== undefined) return toolError("Use either task or a status query.");
    const statusFilter = statusArg !== undefined ? statusArg : "unfinished";
    let limit = 12;
    if (limitVal !== undefined) {
      if (limitVal < 1 || limitVal > 50) return toolError("limit must be 1–50.");
      limit = limitVal;
    }
    const matched = [];
    if (tree && readable) {
      for (const item of readable.tasks) {
        if (item.kind !== "leaf") continue;
        const st = typeof item.status === "string" ? item.status : "";
        const ok =
          statusFilter === "unfinished"
            ? st !== "done" && st !== "retired"
            : st === statusFilter;
        if (!ok) continue;
        const idStr = typeof item.id === "string" ? item.id : "";
        const openAnns = view.annotations.filter(
          (a) =>
            a.reply == null &&
            a.target.kind === "task" &&
            a.target.tree === tree.id &&
            a.target.task === idStr
        ).length;
        const eff =
          typeof item.effectivePriority === "string"
            ? item.effectivePriority
            : "P4";
        matched.push([
          eff,
          {
            id: item.id,
            parent: item.parent,
            title: item.title,
            status: item.status,
            done: item.done,
            note: item.note,
            priority: item.priority,
            effectivePriority: item.effectivePriority,
            openAnnotations: openAnns
          }
        ]);
      }
    }
    matched.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const total = matched.length;
    const tasks = matched.slice(0, limit).map((pair) => pair[1]);
    return toolOk({
      tree: readable
        ? { id: readable.id, title: readable.title, progress: readable.progress }
        : null,
      tasks,
      total,
      hasMore: total > limit
    });
  }

  let foundTask;
  if (taskArg !== undefined) {
    if (!readable) return toolError("Unknown task.");
    const found = readable.tasks.find((item) => item.id === taskArg);
    if (!found) return toolError("Unknown task.");
    foundTask = found;
  }

  const trees = view.trees.map((t) => ({ id: t.id, title: t.title }));
  const recent = view.reports.slice(-3).map(cloneReport);
  const annotations = view.annotations.filter((a) => {
    if (a.target.kind === "report") return false;
    if (a.target.kind === "tree") {
      return tree != null && tree.id === a.target.tree && taskArg === undefined;
    }
    return (
      tree != null &&
      tree.id === a.target.tree &&
      (taskArg === undefined || a.target.task === taskArg)
    );
  });
  const out = {
    tree:
      foundTask !== undefined
        ? readable
          ? { id: readable.id, title: readable.title, progress: readable.progress }
          : null
        : readable,
    trees,
    reports: { total: view.reports.length, recent },
    annotations,
    error: view.error ?? null
  };
  if (foundTask !== undefined) out.task = foundTask;
  return toolOk(out);
}

async function executeReply(runtime, state, sessionId, args) {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (id.length === 0) return toolError("id is required.");
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (text.length === 0 || Array.from(text).length > 4000) {
    return toolError("text must be 1–4000 characters.");
  }
  const view = state.view;
  const existing = view.annotations.find((a) => a.id === id);
  if (!existing) return toolError("Unknown user annotation.");
  if (existing.reply != null) {
    if (existing.reply.text !== text) {
      return toolError("A saved annotation reply cannot be replaced.");
    }
  } else {
    await runtime.appendEvents(sessionId, [
      {
        type: "timeline_annotation_reply",
        data: { annotationId: id, text, createdAt: Date.now() }
      }
    ]);
  }
  await runtime.publishState(sessionId);
  runtime.triggerReportCheck();
  const ann = state.view.annotations.find((a) => a.id === id);
  if (ann && ann.control) {
    return toolOk({
      annotation: id,
      replied: true,
      planState: ann.control.outcome?.status ?? "unconfirmed"
    });
  }
  return toolOk({ annotation: id, resolved: true });
}

export async function handleTimelineTool(runtime, ctx) {
  const tool = typeof ctx.tool === "string" ? ctx.tool : "";
  const sessionId = typeof ctx.sessionId === "string" ? ctx.sessionId : "";
  const toolCallId =
    typeof ctx.toolCallId === "string" ? ctx.toolCallId : "";
  const args = isPlainObject(ctx.arguments) ? ctx.arguments : {};
  if (!sessionId) return toolError("Session not loaded.");

  try {
    return await runtime.withSessionLock(sessionId, async () => {
      const state = await runtime.ensureState(sessionId);
      switch (tool) {
        case "timeline_tree":
          return executeTree(runtime, state, sessionId, toolCallId, args);
        case "timeline_task_create":
        case "timeline_task_update":
          return executeTaskPatch(
            runtime,
            state,
            sessionId,
            toolCallId,
            tool,
            args
          );
        case "timeline_pull":
          return executePull(state, args);
        case "timeline_read":
          return executeRead(state, args);
        case "timeline_reply":
          return executeReply(runtime, state, sessionId, args);
        default:
          return toolError(`Unknown timeline tool: ${tool}`);
      }
    });
  } catch (error) {
    return toolError(error instanceof Error ? error.message : String(error));
  }
}
