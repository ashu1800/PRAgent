// Pure Timeline state-machine helpers ported from src-tauri/src/session/timeline.rs.

import { createHash, randomBytes } from "node:crypto";
import {
  CHECKPOINT_BYTES,
  CONTROL_WAIT_MS,
  HISTORY_MS,
  MAX_ANNOTATIONS,
  MINUTE_MS
} from "./constants.mjs";

export const TASK_STATUSES = ["pending", "active", "paused", "blocked", "done", "retired"];
export const PRIORITIES = ["P0", "P1", "P2", "P3"];
export const TASK_MODES = ["serial", "parallel"];

const EPSILON = Number.EPSILON;
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

export function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function newId(kind, seed = null) {
  let hex;
  if (seed != null) {
    hex = createHash("sha256").update(String(seed), "utf8").digest("hex");
  } else {
    hex = randomBytes(16).toString("hex");
  }
  return `${kind}-${hex.slice(0, 16)}`;
}

export function truncateChars(text, maxChars) {
  const chars = Array.from(String(text ?? ""));
  if (chars.length <= maxChars) return chars.join("");
  return chars.slice(0, maxChars).join("");
}

export function firstSentence(text) {
  const trimmed = String(text ?? "").trim();
  const chars = Array.from(trimmed);
  const stop = new Set([".", "!", "?", "。", "！", "？", "\n", ";"]);
  let cut = chars.length;
  for (let i = 0; i < chars.length; i++) {
    if (stop.has(chars[i])) {
      cut = i;
      break;
    }
  }
  const head = chars.slice(0, cut).join("").trim();
  return head.length > 0 ? head : null;
}

export function validateId(raw, label) {
  const trimmed = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
  if (trimmed.length === 0 || Array.from(trimmed).length > 80) {
    throw new Error(`${label} must be 1–80 characters.`);
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Normalization / cloning

function cloneDone(done, fallback = [0, 1]) {
  if (Array.isArray(done) && done.length === 2) {
    return [Number(done[0]), Number(done[1])];
  }
  return [...fallback];
}

function cloneRevision(rev) {
  return {
    parent: rev.parent ?? null,
    title: rev.title ?? "",
    description: rev.description ?? "",
    status: rev.status ?? "pending",
    progress: typeof rev.progress === "number" ? rev.progress : 0,
    done: cloneDone(rev.done),
    weight: typeof rev.weight === "number" ? rev.weight : 1,
    note: rev.note ?? "",
    details: rev.details ?? "",
    priority: rev.priority ?? null,
    at: typeof rev.at === "number" ? rev.at : 0,
    previousProgress:
      typeof rev.previousProgress === "number" ? rev.previousProgress : null
  };
}

export function cloneTask(task) {
  return {
    id: task.id,
    parent: task.parent ?? null,
    title: task.title ?? "",
    description: task.description ?? "",
    status: task.status ?? "pending",
    done: cloneDone(task.done),
    timeShare:
      typeof task.timeShare === "number"
        ? task.timeShare
        : typeof task.weight === "number"
          ? task.weight
          : 1,
    remaining: task.remaining === undefined ? null : task.remaining,
    mode: task.mode === "parallel" ? "parallel" : "serial",
    note: task.note ?? "",
    details: task.details ?? "",
    priority: task.priority ?? null,
    history: Array.isArray(task.history) ? task.history.map(cloneRevision) : [],
    createdAt: typeof task.createdAt === "number" ? task.createdAt : 0,
    updatedAt: typeof task.updatedAt === "number" ? task.updatedAt : 0
  };
}

export function cloneTree(tree) {
  const out = {
    id: tree.id,
    title: tree.title ?? "",
    description: tree.description ?? "",
    tasks: Array.isArray(tree.tasks) ? tree.tasks.map(cloneTask) : [],
    createdAt: typeof tree.createdAt === "number" ? tree.createdAt : 0
  };
  if (tree.lastTaskUpdate != null) out.lastTaskUpdate = tree.lastTaskUpdate;
  return out;
}

export function normalizeTarget(target) {
  if (!isPlainObject(target)) throw new Error("Invalid Timeline annotation target.");
  if (target.kind === "tree") {
    if (typeof target.tree !== "string") throw new Error("Invalid Timeline annotation target.");
    return { kind: "tree", tree: target.tree };
  }
  if (target.kind === "task") {
    if (typeof target.tree !== "string" || typeof target.task !== "string") {
      throw new Error("Invalid Timeline annotation target.");
    }
    return { kind: "task", tree: target.tree, task: target.task };
  }
  if (target.kind === "report") {
    if (typeof target.report !== "string") throw new Error("Invalid Timeline annotation target.");
    return { kind: "report", report: target.report };
  }
  throw new Error("Invalid Timeline annotation target.");
}

export function targetsEqual(left, right) {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === "tree") return left.tree === right.tree;
  if (left.kind === "task") return left.tree === right.tree && left.task === right.task;
  return left.report === right.report;
}

export function cloneAnnotation(annotation) {
  const out = {
    id: annotation.id,
    target: normalizeTarget(annotation.target),
    text: annotation.text ?? "",
    createdAt: typeof annotation.createdAt === "number" ? annotation.createdAt : 0,
    reply: annotation.reply
      ? {
          text: annotation.reply.text ?? "",
          createdAt:
            typeof annotation.reply.createdAt === "number" ? annotation.reply.createdAt : 0
        }
      : null
  };
  if (annotation.control != null) {
    out.control = {
      action: annotation.control.action,
      delivery: annotation.control.delivery ?? "sending",
      outcome: annotation.control.outcome
        ? {
            status: annotation.control.outcome.status,
            at: annotation.control.outcome.at
          }
        : null
    };
  }
  return out;
}

export function cloneReport(report) {
  const out = {
    id: report.id,
    level: typeof report.level === "number" ? report.level : 0,
    start: report.start ?? 0,
    end: report.end ?? 0,
    policy: report.policy ?? "[]",
    children: Array.isArray(report.children) ? [...report.children] : [],
    source: report.source === "model" ? "model" : "no-activity",
    toolCount: typeof report.toolCount === "number" ? report.toolCount : 0,
    covered: typeof report.covered === "number" ? report.covered : 0,
    contextSeq: typeof report.contextSeq === "number" ? report.contextSeq : 0,
    summary: {
      progress: Array.isArray(report.summary?.progress) ? [...report.summary.progress] : [],
      uncertainties: Array.isArray(report.summary?.uncertainties)
        ? [...report.summary.uncertainties]
        : [],
      userActions: Array.isArray(report.summary?.userActions)
        ? [...report.summary.userActions]
        : []
    }
  };
  if (report.createdAt != null) out.createdAt = report.createdAt;
  if (report.workMs != null) out.workMs = report.workMs;
  if (report.ranges != null) {
    out.ranges = report.ranges.map((range) => [range[0], range[1]]);
  }
  return out;
}

export function cloneView(view) {
  return {
    trees: Array.isArray(view?.trees) ? view.trees.map(cloneTree) : [],
    annotations: Array.isArray(view?.annotations) ? view.annotations.map(cloneAnnotation) : [],
    activeTreeId: view?.activeTreeId ?? null,
    reports: Array.isArray(view?.reports) ? view.reports.map(cloneReport) : [],
    error: view?.error ?? null
  };
}

// ---------------------------------------------------------------------------
// Measures and priorities

export function measureAll(tasks) {
  const children = new Map();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const key = task.parent ?? null;
    const list = children.get(key);
    if (list) list.push(task);
    else children.set(key, [task]);
  }

  function visit(id, mode) {
    const rows = children.get(id);
    if (!rows) return undefined;
    const values = [];
    for (const task of rows) {
      const child = visit(task.id, task.mode);
      const measure =
        child ??
        (() => {
          const progress =
            task.status === "done" ? 1 : clamp(task.done[0] / task.done[1], 0, 1);
          const remaining = task.status === "done" ? 0 : task.remaining;
          return { progress, remaining, status: task.status };
        })();
      result.set(task.id, measure);
      values.push([task, measure]);
    }

    const largest = Math.max(...rows.map((t) => t.timeShare), Number.MIN_VALUE);
    const total = values.reduce((sum, [t]) => sum + t.timeShare / largest, 0);
    let status;
    if (values.every(([, m]) => m.status === "done")) status = "done";
    else if (values.some(([, m]) => m.status === "active")) status = "active";
    else if (values.some(([, m]) => m.status === "blocked")) status = "blocked";
    else if (values.some(([, m]) => m.status === "paused")) status = "paused";
    else status = "pending";

    let progress;
    if (status === "done") {
      progress = 1;
    } else if (total <= 0) {
      progress = 0;
    } else {
      const weighted = values.reduce(
        (sum, [t, m]) => sum + (t.timeShare / largest) * m.progress,
        0
      );
      progress = Math.min(weighted / total, 0.9999);
    }

    let remaining;
    if (values.some(([, m]) => m.remaining == null)) {
      remaining = null;
    } else if (mode === "parallel") {
      remaining = values.reduce((max, [, m]) => Math.max(max, m.remaining), 0);
    } else {
      remaining = values.reduce((sum, [, m]) => sum + m.remaining, 0);
    }

    const out = { progress, remaining, status };
    result.set(id, out);
    return out;
  }

  const result = new Map();
  visit(null, "serial");
  return result;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function prioritiesOf(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const result = new Map();
  const visiting = new Set();

  function visit(task) {
    if (result.has(task.id)) return result.get(task.id) ?? null;
    if (visiting.has(task.id)) return task.priority ?? null;
    visiting.add(task.id);
    let p = task.priority ?? null;
    if (p == null) {
      const parent = task.parent != null ? byId.get(task.parent) : undefined;
      if (parent) p = visit(parent);
    }
    visiting.delete(task.id);
    result.set(task.id, p);
    return p;
  }

  for (const task of tasks) visit(task);
  return result;
}

export function prioritizedTasks(trees, limit) {
  const items = [];
  for (const tree of trees) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks
        .filter((t) => t.status !== "retired")
        .map((t) => t.parent)
        .filter((p) => p != null)
    );
    for (const task of tree.tasks) {
      if (!parents.has(task.id) && (task.status === "active" || task.status === "pending")) {
        const prio = prios.get(task.id);
        if (prio != null) {
          items.push({
            tree: tree.id,
            task: task.id,
            title: task.title,
            priority: prio,
            status: task.status
          });
        }
      }
    }
  }
  items.sort((a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0));
  return items.slice(0, limit);
}

function descendantLeavesHint(order, tasks, groupId) {
  const leaves = [];
  for (const cid of order) {
    const candidate = tasks.get(cid);
    if (!candidate || candidate.status === "retired") continue;
    let isDescendant = false;
    let cur = candidate.parent;
    const seen = new Set();
    while (cur != null && !seen.has(cur)) {
      seen.add(cur);
      if (cur === groupId) {
        isDescendant = true;
        break;
      }
      cur = tasks.get(cur)?.parent ?? null;
    }
    if (!isDescendant) continue;
    const hasChildren = order.some((otherId) => {
      const other = tasks.get(otherId);
      return other && other.parent === cid && other.status !== "retired";
    });
    if (!hasChildren) leaves.push(`${candidate.id} [${candidate.status}]`);
  }
  const MAX_LISTED = 8;
  if (leaves.length > MAX_LISTED) {
    const extra = leaves.length - MAX_LISTED;
    return `${leaves.slice(0, MAX_LISTED).join(", ")} (+${extra} more)`;
  }
  return leaves.length === 0 ? "none" : leaves.join(", ");
}

// ---------------------------------------------------------------------------
// Patch parsing + patch application

export function parseTaskPatches(raw) {
  if (!Array.isArray(raw)) throw new Error("tasks must be an array");
  return raw.map((item, index) => {
    if (!isPlainObject(item)) throw new Error(`tasks[${index}] must be an object`);
    if (typeof item.id !== "string") throw new Error(`missing string field \`id\` at tasks[${index}]`);
    const patch = { id: item.id };
    if (hasOwn(item, "parent") && item.parent !== undefined) {
      if (item.parent !== null && typeof item.parent !== "string") {
        throw new Error(`invalid \`parent\` at tasks[${index}]`);
      }
      patch.parent = item.parent;
    }
    for (const field of ["title", "description", "status", "mode", "note", "details"]) {
      if (!hasOwn(item, field) || item[field] === undefined) continue;
      if (typeof item[field] !== "string") {
        throw new Error(`invalid \`${field}\` at tasks[${index}]`);
      }
      patch[field] = item[field];
    }
    if (hasOwn(item, "status") && patch.status !== undefined && !TASK_STATUSES.includes(patch.status)) {
      throw new Error(`unknown task status \`${patch.status}\``);
    }
    if (hasOwn(item, "mode") && patch.mode !== undefined && !TASK_MODES.includes(patch.mode)) {
      throw new Error(`unknown task mode \`${patch.mode}\``);
    }
    if (hasOwn(item, "done") && item.done !== undefined) {
      if (
        !Array.isArray(item.done) ||
        item.done.length !== 2 ||
        typeof item.done[0] !== "number" ||
        typeof item.done[1] !== "number" ||
        !Number.isFinite(item.done[0]) ||
        !Number.isFinite(item.done[1])
      ) {
        throw new Error(`invalid \`done\` at tasks[${index}]`);
      }
      patch.done = [item.done[0], item.done[1]];
    }
    if (hasOwn(item, "timeShare") && item.timeShare !== undefined) {
      if (typeof item.timeShare !== "number" || !Number.isFinite(item.timeShare)) {
        throw new Error(`invalid \`weight\` at tasks[${index}]`);
      }
      patch.timeShare = item.timeShare;
    } else if (hasOwn(item, "weight") && item.weight !== undefined) {
      if (typeof item.weight !== "number" || !Number.isFinite(item.weight)) {
        throw new Error(`invalid \`weight\` at tasks[${index}]`);
      }
      patch.timeShare = item.weight;
    }
    if (hasOwn(item, "remaining") && item.remaining !== undefined) {
      if (
        item.remaining !== null &&
        (typeof item.remaining !== "number" || !Number.isFinite(item.remaining))
      ) {
        throw new Error(`invalid \`remaining\` at tasks[${index}]`);
      }
      patch.remaining = item.remaining;
    }
    if (hasOwn(item, "subtree") && item.subtree !== undefined) {
      if (typeof item.subtree !== "boolean") {
        throw new Error(`invalid \`subtree\` at tasks[${index}]`);
      }
      patch.subtree = item.subtree;
    }
    return patch;
  });
}

export function patchTasks(previous, patches, at, limit, isCheckpoint) {
  if (!patches || patches.length === 0) throw new Error("Task batch cannot be empty.");
  if (patches.length > limit) throw new Error(`Task batch exceeds limit of ${limit}.`);

  const order = previous.map((t) => t.id);
  const tasks = new Map(previous.map((t) => [t.id, cloneTask(t)]));
  const seen = new Set();
  const pendingNoteChecks = [];

  for (const patch of patches) {
    const id = validateId(patch.id, "task id");
    if (patch.subtree === true && patch.status !== "retired") {
      throw new Error(
        'subtree:true requires status:"retired" and a note to retire the branch.'
      );
    }
    if (seen.has(id)) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' appears more than once in this batch. Merge the changes into a single entry for '${id}' and retry.`
      );
    }
    seen.add(id);

    const before = tasks.get(id);
    const done = hasOwn(patch, "done") ? patch.done : before ? before.done : [0, 1];
    if (
      !Number.isFinite(done[0]) ||
      !Number.isFinite(done[1]) ||
      done[0] < 0 ||
      done[1] <= 0
    ) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' has invalid done units [${done[0]}, ${done[1]}].`
      );
    }
    if (done[0] > done[1]) {
      throw new Error(
        `Batch rejected, no tasks were modified: task '${id}' completed units (${done[0]}) cannot exceed total units (${done[1]}).`
      );
    }

    let status;
    if (hasOwn(patch, "status")) {
      status = patch.status;
    } else if (!hasOwn(patch, "done")) {
      status = before ? before.status : "pending";
    } else if (Math.abs(done[0] - done[1]) < EPSILON || done[0] >= done[1]) {
      status = "done";
    } else if (done[0] > 0) {
      status = "active";
    } else {
      status = "pending";
    }

    let effectiveNote = null;
    if (hasOwn(patch, "note")) {
      effectiveNote = patch.note;
    } else if (hasOwn(patch, "details")) {
      const fs = firstSentence(patch.details);
      if (fs != null) effectiveNote = truncateChars(fs, 400);
    }
    const noteEmpty = effectiveNote == null || effectiveNote.trim() === "";

    if (before) {
      const stateFieldChanged =
        (hasOwn(patch, "status") && status !== before.status) ||
        (hasOwn(patch, "done") &&
          (done[0] !== before.done[0] || done[1] !== before.done[1])) ||
        (hasOwn(patch, "parent") && (patch.parent ?? null) !== (before.parent ?? null)) ||
        (hasOwn(patch, "timeShare") &&
          Math.abs(patch.timeShare - before.timeShare) > EPSILON) ||
        (hasOwn(patch, "remaining") &&
          (patch.remaining ?? null) !== (before.remaining ?? null));

      if (noteEmpty) {
        if (
          !isCheckpoint &&
          (status === "blocked" || status === "paused" || status === "retired") &&
          before.status !== status
        ) {
          pendingNoteChecks.push({ id, reasonStatus: status });
        } else if (stateFieldChanged) {
          pendingNoteChecks.push({ id, reasonStatus: null });
        }
      }
    }

    if (before && before.status === "retired" && !hasOwn(patch, "status")) {
      throw new Error(
        "Restoring a retired task requires an explicit `status` field (e.g. `pending` or `active`)."
      );
    }

    let title;
    if (hasOwn(patch, "title")) {
      const trimmed = patch.title.trim();
      if (trimmed.length === 0 || Array.from(trimmed).length > 120) {
        throw new Error(
          `Task '${id}' \`title\` must be non-empty and at most 120 characters.`
        );
      }
      title = trimmed;
    } else if (before) {
      title = before.title;
    } else {
      throw new Error(
        `New task '${id}' is missing required \`title\` field (1–120 chars; \`description\` alone does not replace \`title\`).`
      );
    }

    let description;
    if (hasOwn(patch, "description")) {
      if (Array.from(patch.description).length > 320) {
        throw new Error(`Task ${id} description exceeds 320 characters.`);
      }
      description = patch.description;
    } else {
      description = before ? before.description : "";
    }

    let parent;
    if (!hasOwn(patch, "parent")) parent = before ? before.parent : null;
    else if (patch.parent === null) parent = null;
    else parent = validateId(patch.parent, "parent id");

    const timeShare = hasOwn(patch, "timeShare")
      ? patch.timeShare
      : before
        ? before.timeShare
        : 1;
    if (!Number.isFinite(timeShare) || timeShare <= 0) {
      throw new Error(`Task ${id} weight must be a positive number.`);
    }

    let remaining;
    if (status === "done") {
      if (hasOwn(patch, "remaining") && patch.remaining !== null && patch.remaining !== 0) {
        throw new Error("Done tasks have no remaining work.");
      }
      remaining = 0;
    } else if (!hasOwn(patch, "remaining")) {
      remaining = before ? before.remaining : null;
    } else {
      const r = patch.remaining;
      if (r !== null && (!Number.isFinite(r) || r < 0)) {
        throw new Error(`Task ${id} remaining must be non-negative.`);
      }
      remaining = r;
    }

    const finalDone = status === "done" ? [done[1], done[1]] : [done[0], done[1]];
    if (status === "pending" && finalDone[0] !== 0) {
      throw new Error("Pending tasks cannot have completed units.");
    }

    let note;
    if (effectiveNote != null) {
      if (Array.from(effectiveNote).length > 400) {
        throw new Error(`Task ${id} note exceeds 400 characters.`);
      }
      note = effectiveNote;
    } else {
      note = before ? before.note : "";
    }

    let details;
    if (hasOwn(patch, "details")) {
      if (Array.from(patch.details).length > 4000) {
        throw new Error(`Task ${id} details exceed 4000 characters.`);
      }
      details = patch.details;
    } else {
      details = before ? before.details : "";
    }

    const mode = hasOwn(patch, "mode") ? patch.mode : before ? before.mode : "serial";

    if (!before) order.push(id);
    tasks.set(id, {
      id,
      parent,
      title,
      description,
      status,
      done: finalDone,
      timeShare,
      remaining,
      mode,
      note,
      details,
      priority: before ? before.priority : null,
      history: before ? before.history.map(cloneRevision) : [],
      createdAt: before ? before.createdAt : at,
      updatedAt: at
    });
  }

  if (tasks.size > limit) throw new Error(`At most ${limit} tasks per tree.`);

  for (const id of order) {
    const task = tasks.get(id);
    const ancestors = new Set([task.id]);
    let curParent = task.parent;
    while (curParent != null) {
      if (ancestors.has(curParent)) {
        throw new Error(
          `Batch rejected, no tasks were modified: setting parent of '${id}' to '${curParent}' would create a cycle (a task cannot be nested under its own descendant).`
        );
      }
      ancestors.add(curParent);
      const parentTask = tasks.get(curParent);
      if (!parentTask) {
        throw new Error(
          `Batch rejected, no tasks were modified: task '${id}' references unknown parent '${curParent}'.`
        );
      }
      curParent = parentTask.parent;
    }
  }

  for (const patch of patches) {
    if (patch.status !== "retired" || patch.subtree !== true) continue;
    const targetId = patch.id.trim();
    const toRetire = [];
    for (const id of order) {
      let cur = tasks.get(id)?.parent ?? null;
      const seenChain = new Set();
      while (cur != null && !seenChain.has(cur)) {
        seenChain.add(cur);
        if (cur === targetId) {
          toRetire.push(id);
          break;
        }
        cur = tasks.get(cur)?.parent ?? null;
      }
    }
    for (const rid of toRetire) {
      const task = tasks.get(rid);
      if (task) {
        task.status = "retired";
        task.updatedAt = at;
      }
    }
  }

  const patchById = new Map();
  for (const patch of patches) patchById.set(patch.id.trim(), patch);
  const batchErrors = [];
  const groupIds = new Set();

  for (const id of order) {
    const task = tasks.get(id);
    if (task.status === "retired") continue;
    if (task.parent != null) {
      const parentTask = tasks.get(task.parent);
      if (parentTask && parentTask.status === "retired") {
        throw new Error("Retire the subtree or move its children.");
      }
    }
    const hasActiveChildren = order.some((cid) => {
      const child = tasks.get(cid);
      return child && child.parent === id && child.status !== "retired";
    });
    if (hasActiveChildren) {
      groupIds.add(id);
      const p = patchById.get(id);
      if (p && (hasOwn(p, "done") || hasOwn(p, "remaining") || hasOwn(p, "status"))) {
        const leavesHint = descendantLeavesHint(order, tasks, id);
        batchErrors.push(
          `group '${id}' derives progress and status from its children—omit status/done/remaining on '${id}' (or pass status="retired" with subtree=true to drop the branch), and update its leaves instead: ${leavesHint}.`
        );
      }
      task.done = [0, 1];
      task.remaining = null;
    }
  }

  for (const { id: nid, reasonStatus } of pendingNoteChecks) {
    const p = patchById.get(nid);
    const rejectedAsGroup =
      groupIds.has(nid) &&
      p &&
      (hasOwn(p, "done") || hasOwn(p, "remaining") || hasOwn(p, "status"));
    if (rejectedAsGroup) continue;
    if (reasonStatus != null) {
      batchErrors.push(
        `setting task '${nid}' to \`${reasonStatus}\` requires a non-empty \`note\` explaining the reason (or pass \`details\` as fallback).`
      );
    } else {
      batchErrors.push(
        `updating leaf task '${nid}' (status/done/parent/weight) requires a non-empty \`note\` field explaining what changed (or pass \`details\`, whose first sentence becomes the note).`
      );
    }
  }

  if (batchErrors.length > 0) {
    throw new Error(
      batchErrors.length === 1
        ? `Batch rejected, no tasks were modified: ${batchErrors[0]}`
        : `Batch rejected, no tasks were modified:\n- ${batchErrors.join("\n- ")}`
    );
  }

  const result = order.map((id) => tasks.get(id)).filter(Boolean);
  const measures = measureAll(result);
  for (const task of result) {
    const m = measures.get(task.id);
    if (m) task.status = m.status;
  }
  return result;
}

// ---------------------------------------------------------------------------
// History and receipts

function snapshotTask(task, measure) {
  const status =
    task.status === "retired" ? "retired" : measure ? measure.status : task.status;
  const progress = measure
    ? measure.progress
    : clamp(task.done[0] / task.done[1], 0, 1);
  return {
    parent: task.parent ?? null,
    title: task.title,
    description: task.description,
    status,
    progress,
    done: [task.done[0], task.done[1]],
    weight: task.timeShare,
    note: task.note,
    priority: task.priority ?? null
  };
}

function snapshotsEqual(left, right) {
  if (!left || !right) return left === right;
  return (
    (left.parent ?? null) === (right.parent ?? null) &&
    left.title === right.title &&
    left.description === right.description &&
    left.status === right.status &&
    left.progress === right.progress &&
    left.done[0] === right.done[0] &&
    left.done[1] === right.done[1] &&
    left.weight === right.weight &&
    left.note === right.note &&
    (left.priority ?? null) === (right.priority ?? null)
  );
}

export function recordTaskHistory(previous, tasks, at) {
  const before = new Map(previous.map((t) => [t.id, t]));
  const oldMeasures = measureAll(previous);
  const measures = measureAll(tasks);

  return tasks.map((task) => {
    const old = before.get(task.id);
    const cur = snapshotTask(task, measures.get(task.id));
    const prior = old ? snapshotTask(old, oldMeasures.get(old.id)) : null;
    const history = old
      ? old.history.map(cloneRevision)
      : Array.isArray(task.history)
        ? task.history.map(cloneRevision)
        : [];
    const detailsChanged = task.details !== (old ? old.details : "");
    if (detailsChanged || !snapshotsEqual(prior, cur)) {
      history.push({
        parent: task.parent ?? null,
        title: task.title,
        description: task.description,
        status: cur.status,
        progress: cur.progress,
        done: [task.done[0], task.done[1]],
        weight: task.timeShare,
        note: task.note,
        details: detailsChanged ? truncateChars(task.details, 400) : "",
        priority: task.priority ?? null,
        at,
        previousProgress: prior ? prior.progress : null
      });
    }
    const out = cloneTask(task);
    out.history = history;
    return out;
  });
}

export function buildTaskReceipt(tree, tasks, patches, at) {
  const beforeMap = new Map(tree.tasks.map((t) => [t.id, t]));
  const edited = new Set(patches.map((p) => p.id.trim()));

  const changes = tasks.filter((task) => {
    const prev = beforeMap.get(task.id);
    const newlyRetired = task.status === "retired" && prev?.status !== "retired";
    if (!edited.has(task.id) && !newlyRetired) return false;
    if (!prev) return true;
    return (
      (prev.parent ?? null) !== (task.parent ?? null) ||
      prev.title !== task.title ||
      prev.description !== task.description ||
      prev.status !== task.status ||
      prev.done[0] !== task.done[0] ||
      prev.done[1] !== task.done[1] ||
      Math.abs(prev.timeShare - task.timeShare) > EPSILON ||
      (prev.remaining ?? null) !== (task.remaining ?? null) ||
      prev.mode !== task.mode ||
      prev.note !== task.note ||
      prev.details !== task.details
    );
  });

  if (changes.length === 0) return null;

  const oldMeasures = measureAll(tree.tasks);
  const measures = measureAll(tasks);

  const firstParent = changes[0].parent ?? null;
  let branch = null;
  if (
    firstParent != null &&
    changes.every((t) => (t.parent ?? null) === firstParent)
  ) {
    const parentTask = tasks.find((t) => t.id === firstParent);
    if (parentTask) branch = parentTask.title;
  }

  const items = changes.slice(0, 6).map((task) => {
    const m = measures.get(task.id);
    const om = oldMeasures.get(task.id);
    return {
      id: task.id,
      title: task.title,
      note: task.note === "" ? task.description : task.note,
      status: task.status === "retired" ? "retired" : m ? m.status : task.status,
      before: om ? om.progress : 0,
      after: m ? m.progress : clamp(task.done[0] / task.done[1], 0, 1)
    };
  });

  const receipt = {
    version: 1,
    tree: tree.id,
    title: tree.title,
    branch,
    at,
    previousAt: tree.lastTaskUpdate ?? null,
    before: oldMeasures.get(null)?.progress ?? 0,
    after: measures.get(null)?.progress ?? 0,
    total: changes.length,
    tasks: items
  };
  if (changes.length > 6) receipt.extraTaskIds = changes.slice(6).map((t) => t.id);
  return receipt;
}

// ---------------------------------------------------------------------------
// Controls and readable views

export function controlTargetsOverlap(left, right, trees) {
  if (!left || !right) return false;
  if (left.kind === "report" || right.kind === "report") return false;
  const lTree = left.tree;
  const lTask = left.kind === "task" ? left.task : null;
  const rTree = right.tree;
  const rTask = right.kind === "task" ? right.task : null;
  if (lTree !== rTree) return false;
  if (lTask == null || rTask == null) return true;
  const tree = trees.find((t) => t.id === lTree);
  if (!tree) return false;
  const contains = (parent, child) => {
    const seen = new Set();
    let cur = child;
    while (cur != null) {
      if (seen.has(cur)) return false;
      seen.add(cur);
      if (cur === parent) return true;
      cur = tree.tasks.find((t) => t.id === cur)?.parent ?? null;
    }
    return false;
  };
  return contains(lTask, rTask) || contains(rTask, lTask);
}

export function pendingControlExists(annotations, target, trees, now) {
  return annotations.some(
    (item) =>
      item.control != null &&
      item.control.outcome == null &&
      now - item.createdAt < CONTROL_WAIT_MS &&
      controlTargetsOverlap(item.target, target, trees)
  );
}

function scopedLeaves(tree, target) {
  if (target.kind === "report") return null;
  const ids = new Set();
  if (target.kind === "task") {
    const exists = tree.tasks.some(
      (t) => t.id === target.task && t.status !== "retired"
    );
    if (!exists) return null;
    ids.add(target.task);
  }
  if (target.kind === "task") {
    for (;;) {
      const prevSize = ids.size;
      for (const task of tree.tasks) {
        if (task.parent != null && ids.has(task.parent)) ids.add(task.id);
      }
      if (ids.size === prevSize) break;
    }
  }
  const parents = new Set(
    tree.tasks
      .filter((t) => t.status !== "retired" && t.parent != null)
      .map((t) => t.parent)
  );
  return tree.tasks.filter(
    (t) =>
      t.status !== "retired" &&
      !parents.has(t.id) &&
      (target.kind === "tree" || ids.has(t.id))
  );
}

export function reconcileControl(annotation, trees, at) {
  const control = annotation.control;
  if (!control) return cloneAnnotation(annotation);
  if (annotation.target.kind === "report") return cloneAnnotation(annotation);
  if (control.outcome && control.outcome.status !== "answered") {
    return cloneAnnotation(annotation);
  }
  const treeId = annotation.target.tree;
  const tree = trees.find((t) => t.id === treeId);
  const leaves = tree ? scopedLeaves(tree, annotation.target) : null;

  let nextStatus;
  if (leaves == null || leaves.length === 0) {
    nextStatus = "unavailable";
  } else {
    const unfinished = leaves.filter((t) => t.status !== "done");
    if (unfinished.length === 0) {
      nextStatus = "completed";
    } else if (control.action === "pause") {
      nextStatus =
        unfinished.every((t) => t.status === "paused" || t.status === "blocked")
          ? "applied"
          : null;
    } else if (control.action === "resume") {
      nextStatus = unfinished.some((t) => t.status === "active") ? "applied" : null;
    } else {
      nextStatus = null;
    }
  }

  if (nextStatus == null) return cloneAnnotation(annotation);
  const out = cloneAnnotation(annotation);
  if (out.control) {
    out.control.outcome = {
      status: nextStatus,
      at: Math.max(annotation.createdAt, at)
    };
  }
  return out;
}

export function readableTreeJson(tree) {
  const measures = measureAll(tree.tasks);
  const prios = prioritiesOf(tree.tasks);
  const overall = measures.get(null);
  const tasks = tree.tasks.map((task) => {
    const isGroup = tree.tasks.some(
      (c) => c.parent === task.id && c.status !== "retired"
    );
    const m = measures.get(task.id);
    const status = m ? m.status : task.status;
    const progress = m
      ? m.progress
      : task.status === "done"
        ? 1
        : task.done[0] / task.done[1];
    const effPrio = prios.get(task.id) ?? null;
    const obj = {
      id: task.id,
      parent: task.parent ?? null,
      title: task.title,
      description: task.description,
      note: task.note,
      details: task.details,
      weight: task.timeShare,
      priority: task.priority ?? null,
      effectivePriority: effPrio,
      kind: isGroup ? "group" : "leaf",
      status,
      progress
    };
    if (!isGroup) obj.done = [task.done[0], task.done[1]];
    return obj;
  });
  return {
    id: tree.id,
    title: tree.title,
    description: tree.description,
    progress: overall ? { progress: overall.progress, status: overall.status } : null,
    tasks
  };
}

// ---------------------------------------------------------------------------
// Activity and reports helpers

export function mergeRanges(ranges) {
  const sorted = ranges.map((r) => [r[0], r[1]]);
  sorted.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [start, end] of sorted) {
    if (end <= start) continue;
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
      continue;
    }
    out.push([start, end]);
  }
  return out;
}

export function activeRanges(activity, start, end) {
  const all = activity.ranges.map((r) => [r[0], r[1]]);
  if (activity.open != null) all.push([activity.open, end]);
  const clipped = all
    .map(([a, b]) => [Math.max(a, start), Math.min(b, end)])
    .filter(([a, b]) => b > a);
  return mergeRanges(clipped);
}

export function retainActivity(activity, time, coveredUntil, baseSaved) {
  const start = Math.max(activity.start, time - HISTORY_MS);
  let olderWorkMs = baseSaved ? 0 : activity.olderWorkMs;
  const ranges = [];
  for (const [from, to] of activity.ranges) {
    const clippedOlder = Math.min(to, start) - Math.max(from, coveredUntil);
    if (clippedOlder > 0) olderWorkMs += clippedOlder;
    if (to > start) ranges.push([Math.max(from, start), to]);
  }
  return {
    start,
    olderWorkMs,
    ranges,
    open: activity.open ?? null
  };
}

export function reportPeriods(intervalMs, rollupFactors) {
  const periods = [intervalMs];
  let current = intervalMs;
  for (const factor of rollupFactors) {
    current = Math.round(current * factor);
    periods.push(current);
  }
  return periods;
}

export function validReportPeriods(periods) {
  if (!Array.isArray(periods) || periods.length === 0) return false;
  const base = periods[0];
  if (!Number.isFinite(base) || base > 86_400_000 || periods.length > 5) return false;
  for (let idx = 0; idx < periods.length; idx++) {
    const prev = idx === 0 ? 0 : periods[idx - 1];
    const p = periods[idx];
    if (!Number.isFinite(p) || p < MINUTE_MS || p > HISTORY_MS || p <= prev) return false;
  }
  return true;
}

export function isCompactCjkChar(ch) {
  const c = ch.codePointAt(0);
  return (
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x3040 && c <= 0x309f) ||
    (c >= 0x30a0 && c <= 0x30ff)
  );
}

export function parseSummary(text, language = null) {
  const trimmed = String(text ?? "").trim();
  let stripped = trimmed;
  const afterPrefix = trimmed.startsWith("```json")
    ? trimmed.slice(7).trimStart()
    : trimmed.startsWith("```")
      ? trimmed.slice(3).trimStart()
      : null;
  if (afterPrefix != null && afterPrefix.endsWith("```")) {
    stripped = afterPrefix.slice(0, -3).trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch (error) {
    throw new Error(`Invalid report JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error("Invalid report JSON: expected an object");
  const progress = parsed.progress;
  if (!Array.isArray(progress) || progress.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `progress` must be an array of strings");
  }
  const uncertainties = parsed.uncertainties ?? [];
  if (!Array.isArray(uncertainties) || uncertainties.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `uncertainties` must be an array of strings");
  }
  const userActions = parsed.userActions ?? [];
  if (!Array.isArray(userActions) || userActions.some((item) => typeof item !== "string")) {
    throw new Error("Invalid report JSON: `userActions` must be an array of strings");
  }

  if (progress.length === 0 || progress.length > 4) {
    throw new Error("Report progress must have 1–4 items.");
  }
  if (uncertainties.length > 2) {
    throw new Error("Report uncertainties must have at most 2 items.");
  }
  if (userActions.length > 2) {
    throw new Error("Report userActions must have at most 2 items.");
  }

  const compact = language === "zh-CN" || language === "ja";
  const validateLines = (lines, name) => {
    for (const item of lines) {
      const t = item.trim();
      if (t.length === 0) throw new Error(`${name} items cannot be empty.`);
      if (t.includes("\n") || t.includes("`")) {
        throw new Error(`${name} items must be plain text without newlines or code.`);
      }
      const len = Array.from(t).length;
      const maxLen = compact ? 160 : 320;
      if (len > maxLen) throw new Error(`${name} item exceeds ${maxLen} characters.`);
      if (language == null && len > 160) {
        const cjkCount = Array.from(t).filter(isCompactCjkChar).length;
        if (cjkCount * 2 > len) {
          throw new Error("Use at most 160 characters for Chinese or Japanese.");
        }
      }
    }
  };
  validateLines(progress, "progress");
  validateLines(uncertainties, "uncertainties");
  validateLines(userActions, "userActions");

  return {
    progress: progress.map((s) => s.trim()),
    uncertainties: uncertainties.map((s) => s.trim()),
    userActions: userActions.map((s) => s.trim())
  };
}

// ---------------------------------------------------------------------------
// Checkpoint restore

export function restoreCheckpointFromString(text, treeId, now) {
  if (Buffer.byteLength(String(text ?? ""), "utf8") > CHECKPOINT_BYTES) {
    throw new Error("Timeline checkpoint exceeds 2 MiB.");
  }
  let input;
  try {
    input = JSON.parse(String(text ?? ""));
  } catch (error) {
    throw new Error(
      `Invalid Timeline checkpoint: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (!isPlainObject(input)) {
    throw new Error("Invalid Timeline checkpoint: expected an object");
  }
  if (input.format !== "dsh-timeline-tree" || input.version !== 1) {
    throw new Error("Unsupported Timeline checkpoint format or version.");
  }
  if (typeof input.title !== "string") {
    throw new Error("Invalid Timeline checkpoint: missing `title`");
  }
  const title = input.title.trim();
  if (title.length === 0 || Array.from(title).length > 120) {
    throw new Error("Invalid Timeline checkpoint title.");
  }
  if (!Array.isArray(input.tasks)) {
    throw new Error("Invalid Timeline checkpoint: missing `tasks`");
  }
  if (input.tasks.length > 1000) {
    throw new Error("Timeline checkpoint exceeds 1000 tasks.");
  }

  const meta = new Map();
  const patches = [];
  for (let i = 0; i < input.tasks.length; i++) {
    const t = input.tasks[i];
    if (!isPlainObject(t)) throw new Error("Invalid Timeline checkpoint task.");
    if (typeof t.id !== "string") {
      throw new Error("Invalid Timeline checkpoint: task id must be a string");
    }
    if (typeof t.title !== "string") {
      throw new Error("Invalid Timeline checkpoint: task title must be a string");
    }
    const tid = validateId(t.id, "task id");
    if (t.parent != null && typeof t.parent !== "string") {
      throw new Error("Invalid Timeline checkpoint: task parent must be a string");
    }
    if (t.description != null && typeof t.description !== "string") {
      throw new Error("Invalid Timeline checkpoint: task description must be a string");
    }
    if (t.status != null && !TASK_STATUSES.includes(t.status)) {
      throw new Error("Invalid Timeline checkpoint: unknown task status");
    }
    if (t.priority != null && !PRIORITIES.includes(t.priority)) {
      throw new Error("Invalid Timeline checkpoint: unknown task priority");
    }
    if (
      t.done != null &&
      (!Array.isArray(t.done) ||
        t.done.length !== 2 ||
        typeof t.done[0] !== "number" ||
        typeof t.done[1] !== "number" ||
        !Number.isFinite(t.done[0]) ||
        !Number.isFinite(t.done[1]))
    ) {
      throw new Error("Invalid Timeline checkpoint: task done must be [completed, total]");
    }
    if (t.weight != null && (typeof t.weight !== "number" || !Number.isFinite(t.weight))) {
      throw new Error("Invalid Timeline checkpoint: task weight must be a number");
    }
    for (const field of ["note", "details"]) {
      if (t[field] != null && typeof t[field] !== "string") {
        throw new Error(`Invalid Timeline checkpoint: task ${field} must be a string`);
      }
    }
    if (t.history != null && !Array.isArray(t.history)) {
      throw new Error("Invalid Timeline checkpoint: task history must be an array");
    }
    meta.set(tid, {
      priority: t.priority ?? null,
      history: Array.isArray(t.history) ? t.history.map(cloneRevision) : []
    });
    const patch = {
      id: t.id,
      title: t.title
    };
    if (typeof t.parent === "string") patch.parent = t.parent;
    if (typeof t.description === "string") patch.description = t.description;
    if (t.status != null) patch.status = t.status;
    if (Array.isArray(t.done)) patch.done = [t.done[0], t.done[1]];
    if (typeof t.weight === "number") patch.timeShare = t.weight;
    if (typeof t.note === "string") patch.note = t.note;
    if (typeof t.details === "string") patch.details = t.details;
    patches.push(patch);
  }

  const baseTasks =
    patches.length === 0
      ? []
      : patchTasks([], patches, 0, 1000, true).map((task) => {
          const info = meta.get(task.id);
          if (info) {
            task.priority = info.priority;
            task.history = info.history;
          }
          return task;
        });

  const taskIds = new Set(baseTasks.map((t) => t.id));
  const parents = new Set(
    baseTasks
      .filter((t) => t.status !== "retired")
      .map((t) => t.parent)
      .filter((p) => p != null)
  );
  const activeLeaves = baseTasks.filter(
    (t) => !parents.has(t.id) && t.status === "active"
  );
  const resumeIds = activeLeaves.map((t) => t.id);

  const paused =
    activeLeaves.length === 0
      ? baseTasks
      : patchTasks(
          baseTasks,
          activeLeaves.map((t) => ({
            id: t.id,
            status: "paused",
            note: t.note === "" ? "Imported checkpoint; awaiting continuation." : t.note
          })),
          now,
          1000,
          false
        );

  const restoredTasks = recordTaskHistory(baseTasks, paused, now).map((task) => {
    task.createdAt = now;
    task.updatedAt = now;
    return task;
  });

  const annotations = [];
  if (input.discussions != null) {
    if (!Array.isArray(input.discussions)) {
      throw new Error("Invalid Timeline checkpoint: `discussions` must be an array");
    }
    for (const disc of input.discussions.slice(0, 10_000)) {
      if (!isPlainObject(disc) || typeof disc.text !== "string") {
        throw new Error("Invalid Timeline checkpoint discussion text.");
      }
      const dText = disc.text.trim();
      if (dText.length === 0 || Array.from(dText).length > 4000) {
        throw new Error("Invalid Timeline checkpoint discussion text.");
      }
      let target;
      if (disc.task != null) {
        if (typeof disc.task !== "string") {
          throw new Error("Invalid Timeline checkpoint discussion task.");
        }
        const tid = disc.task.trim();
        if (!taskIds.has(tid)) {
          throw new Error("Timeline checkpoint discussion refers to an unknown task.");
        }
        target = { kind: "task", tree: treeId, task: tid };
      } else {
        target = { kind: "tree", tree: treeId };
      }
      let reply = null;
      if (disc.reply != null) {
        if (!isPlainObject(disc.reply) || typeof disc.reply.text !== "string") {
          throw new Error("Invalid Timeline checkpoint reply text.");
        }
        const rt = disc.reply.text.trim();
        if (rt.length === 0 || Array.from(rt).length > 4000) {
          throw new Error("Invalid Timeline checkpoint reply text.");
        }
        reply = {
          text: rt,
          createdAt:
            typeof disc.reply.createdAt === "number" ? disc.reply.createdAt : now
        };
      }
      annotations.push({
        id: newId("note", null),
        target,
        text: dText,
        createdAt: typeof disc.createdAt === "number" ? disc.createdAt : now,
        reply
      });
    }
  }

  const elapsed = Math.max(
    0,
    typeof input.elapsedMs === "number" && Number.isFinite(input.elapsedMs)
      ? Math.trunc(input.elapsedMs)
      : 0
  );
  const description =
    typeof input.description === "string"
      ? truncateChars(input.description.trim(), 320)
      : "";
  const tree = {
    id: treeId,
    title,
    description,
    tasks: restoredTasks,
    createdAt: Math.max(0, now - elapsed)
  };
  return { tree, annotations, resumeIds };
}

// ---------------------------------------------------------------------------
// TimelineState replay + mutation

export function createTimelineState(sessionId, createdAt) {
  return {
    sessionId,
    createdAtMs: createdAt,
    hasTurn: false,
    toolCount: 0,
    covered: 0,
    lastReportEnd: createdAt,
    activity: {
      start: createdAt,
      olderWorkMs: 0,
      ranges: [],
      open: null
    },
    view: {
      trees: [],
      annotations: [],
      activeTreeId: null,
      reports: [],
      error: null
    }
  };
}

export function applyMessage(state, message, at) {
  if (!message || typeof message !== "object") return;
  if (message.role === "user") {
    state.hasTurn = true;
    if (state.activity.open == null) state.activity.open = at;
    return;
  }
  if (message.role === "assistant") {
    const content = Array.isArray(message.content) ? message.content : [];
    const toolCalls = content.filter((part) => part && part.type === "toolCall").length;
    state.toolCount += toolCalls;
    if (toolCalls === 0 && state.activity.open != null) {
      const open = state.activity.open;
      state.activity.open = null;
      state.activity.ranges = mergeRanges([
        ...state.activity.ranges,
        [open, Math.max(at, open + 1)]
      ]);
      state.activity = retainActivity(
        state.activity,
        at,
        state.lastReportEnd,
        false
      );
    }
  }
}

function applyTree(state, incoming) {
  const treeId = incoming.id;
  const at = incoming.tasks.reduce(
    (max, task) => Math.max(max, task.updatedAt),
    incoming.createdAt
  );
  const pos = state.view.trees.findIndex((t) => t.id === incoming.id);
  const next = cloneTree(incoming);
  if (pos >= 0) {
    const prevTasks = state.view.trees[pos].tasks;
    next.tasks = recordTaskHistory(prevTasks, next.tasks, at);
    state.view.trees[pos] = next;
  } else {
    next.tasks = recordTaskHistory([], next.tasks, at);
    state.view.trees.push(next);
  }
  state.view.activeTreeId = treeId;
  for (let i = 0; i < state.view.annotations.length; i++) {
    const item = state.view.annotations[i];
    const matches =
      item.target.kind !== "report" && item.target.tree === treeId;
    if (matches) {
      state.view.annotations[i] = reconcileControl(item, state.view.trees, at);
    }
  }
}

export function applyTimelineEvent(state, type, data, at = Date.now()) {
  const view = state.view;
  if (!data || typeof data !== "object") return;
  switch (type) {
    case "timeline_tree_update": {
      if (data.tree) applyTree(state, data.tree);
      return;
    }
    case "timeline_select": {
      if (view.trees.some((t) => t.id === data.treeId)) {
        view.activeTreeId = data.treeId;
      }
      return;
    }
    case "timeline_remove": {
      const idx = view.trees.findIndex((t) => t.id === data.treeId);
      if (idx >= 0) {
        view.trees.splice(idx, 1);
        if (view.activeTreeId === data.treeId) {
          const next = view.trees[idx] ?? view.trees[view.trees.length - 1] ?? null;
          view.activeTreeId = next ? next.id : null;
        }
        view.annotations = view.annotations.filter((note) =>
          note.target.kind === "report" ? true : note.target.tree !== data.treeId
        );
      }
      return;
    }
    case "timeline_import": {
      if (!data.tree) return;
      const annotations = Array.isArray(data.annotations) ? data.annotations : [];
      if (view.annotations.length + annotations.length > MAX_ANNOTATIONS) return;
      const existingIds = new Set(view.annotations.map((a) => a.id));
      const valid = annotations.every((a) => {
        if (existingIds.has(a.id) || a.control != null) return false;
        const target = a.target;
        if (!target) return false;
        if (target.kind === "tree") return target.tree === data.tree.id;
        if (target.kind === "task") {
          return (
            target.tree === data.tree.id &&
            Array.isArray(data.tree.tasks) &&
            data.tree.tasks.some((t) => t.id === target.task)
          );
        }
        return false;
      });
      if (!valid) return;
      if (!view.trees.some((t) => t.id === data.tree.id)) {
        applyTree(state, data.tree);
      } else {
        view.activeTreeId = data.tree.id;
      }
      for (const a of annotations) view.annotations.push(cloneAnnotation(a));
      return;
    }
    case "timeline_annotation_add": {
      const annotation = data.annotation;
      if (!annotation) return;
      const target = normalizeTarget(annotation.target);
      let targetExists;
      if (target.kind === "report") {
        targetExists = view.reports.some((r) => r.id === target.report);
      } else if (target.kind === "tree") {
        targetExists = view.trees.some((t) => t.id === target.tree);
      } else {
        targetExists = view.trees.some(
          (t) =>
            t.id === target.tree &&
            t.tasks.some(
              (tk) => tk.id === target.task && tk.status !== "retired"
            )
        );
      }
      if (
        targetExists &&
        view.annotations.length < MAX_ANNOTATIONS &&
        !view.annotations.some((a) => a.id === annotation.id)
      ) {
        const normalized = cloneAnnotation({ ...annotation, target });
        const reconciled = reconcileControl(
          normalized,
          view.trees,
          normalized.createdAt
        );
        for (const item of view.annotations) {
          if (
            reconciled.control != null &&
            item.control != null &&
            (item.control.outcome == null ||
              item.control.outcome.status === "answered") &&
            controlTargetsOverlap(item.target, reconciled.target, view.trees)
          ) {
            item.control.outcome = {
              status: "superseded",
              at: reconciled.createdAt
            };
          }
        }
        view.annotations.push(reconciled);
      }
      return;
    }
    case "timeline_annotation_delivery": {
      const note = view.annotations.find((a) => a.id === data.annotationId);
      if (note && note.control && note.control.delivery === "sending") {
        note.control.delivery = data.delivery;
      }
      return;
    }
    case "timeline_annotation_reply": {
      const idx = view.annotations.findIndex((a) => a.id === data.annotationId);
      if (idx < 0) return;
      if (view.annotations[idx].reply != null) return;
      const updated = cloneAnnotation(view.annotations[idx]);
      updated.reply = {
        text: data.text,
        createdAt: data.createdAt
      };
      if (updated.control && updated.control.outcome == null) {
        updated.control.outcome = {
          status: "answered",
          at: data.createdAt
        };
      }
      view.annotations[idx] = reconcileControl(updated, view.trees, data.createdAt);
      return;
    }
    case "timeline_priority": {
      const tree = view.trees.find((t) => t.id === data.treeId);
      if (!tree) return;
      if (
        !tree.tasks.some(
          (t) => t.id === data.taskId && t.status !== "retired"
        )
      ) {
        return;
      }
      const prev = tree.tasks.map(cloneTask);
      const next = prev.map((t) => {
        if (t.id !== data.taskId) return t;
        return {
          ...t,
          priority: data.priority ?? null,
          updatedAt: data.createdAt
        };
      });
      tree.tasks = recordTaskHistory(prev, next, data.createdAt);
      return;
    }
    case "timeline_report": {
      const report = data.report;
      if (!report) return;
      if (!(report.end >= report.start)) return;
      const newestEnd = Math.max(state.lastReportEnd, report.end);
      const cutoff = newestEnd - HISTORY_MS;
      if (report.level === 0) {
        state.lastReportEnd = newestEnd;
        state.covered = Math.max(
          state.covered,
          Math.min(state.toolCount, report.covered ?? 0)
        );
      }
      view.reports = view.reports.filter(
        (r) => r.id !== report.id && r.end >= cutoff
      );
      view.reports.push(cloneReport(report));
      const limit = 5 * (HISTORY_MS / MINUTE_MS);
      if (view.reports.length > limit) {
        view.reports.splice(0, view.reports.length - limit);
      }
      state.activity = retainActivity(
        state.activity,
        newestEnd,
        state.lastReportEnd,
        report.level === 0 && report.end >= state.activity.start
      );
      view.error = null;
      const validReportIds = new Set(view.reports.map((r) => r.id));
      view.annotations = view.annotations.filter(
        (a) => a.target.kind !== "report" || validReportIds.has(a.target.report)
      );
      return;
    }
    case "timeline_failure": {
      view.error = data.message ?? null;
      return;
    }
    default:
      return;
  }
}

export function applySnapshot(state, data) {
  if (!data || typeof data !== "object") return;
  if (data.view) state.view = cloneView(data.view);
  const meta = data.meta;
  if (meta && typeof meta === "object") {
    if (typeof meta.createdAtMs === "number") state.createdAtMs = meta.createdAtMs;
    if (typeof meta.hasTurn === "boolean") state.hasTurn = meta.hasTurn;
    if (typeof meta.toolCount === "number") state.toolCount = meta.toolCount;
    if (typeof meta.covered === "number") state.covered = meta.covered;
    if (typeof meta.lastReportEnd === "number") state.lastReportEnd = meta.lastReportEnd;
    if (meta.activity && typeof meta.activity === "object") {
      state.activity = {
        start: typeof meta.activity.start === "number" ? meta.activity.start : state.activity.start,
        olderWorkMs:
          typeof meta.activity.olderWorkMs === "number" ? meta.activity.olderWorkMs : 0,
        ranges: Array.isArray(meta.activity.ranges)
          ? meta.activity.ranges.map((r) => [r[0], r[1]])
          : [],
        open: meta.activity.open ?? null
      };
    }
  }
}
