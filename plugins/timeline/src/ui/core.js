"use strict";

// Pure timeline calculations shared with the host app's src/lib/timeline.ts.
const MINUTE_MS = 60_000;
const HISTORY_MS = 7 * 24 * 60 * MINUTE_MS;
const CONTROL_WAIT_MS = 2 * MINUTE_MS;
const CHECKPOINT_BYTES = 2 * 1024 * 1024;
const DEFAULT_REPORT_CADENCE = {
  intervalMs: 15 * MINUTE_MS,
  rollupFactors: [4, 4]
};
const DEFAULT_TASK_PROMPT =
  "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.";
const DEFAULT_SUMMARY_PROMPT =
  "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.";

const PROGRESS_STATES = ["done", "active", "pending", "blocked"];
const PRIORITIES = ["P0", "P1", "P2", "P3"];
const PART_LABEL_KEYS = {
  done: "tl.completedWork",
  active: "tl.activeWork",
  pending: "tl.pendingWork",
  blocked: "tl.blockedWork"
};
const LANGUAGE_OPTIONS = [
  { value: "ui", labelKey: "tl.followAppLanguage" },
  { value: "chat", labelKey: "tl.followChatLanguage" },
  { value: "zh-CN", fixedLabel: "简体中文" },
  { value: "en", fixedLabel: "English" },
  { value: "ja", fixedLabel: "日本語" },
  { value: "es", fixedLabel: "Español" },
  { value: "fr", fixedLabel: "Français" },
  { value: "de", fixedLabel: "Deutsch" },
  { value: "ru", fixedLabel: "Русский" },
  { value: "pt", fixedLabel: "Português (Brasil)" }
];
const DEFAULT_SETTINGS = {
  enabled: true,
  reportsEnabled: true,
  intervalMs: DEFAULT_REPORT_CADENCE.intervalMs,
  rollupFactors: DEFAULT_REPORT_CADENCE.rollupFactors.slice(),
  language: "ui",
  progressDecimals: 2,
  segmentedProgress: true,
  reminderIterations: 24,
  taskPrompt: DEFAULT_TASK_PROMPT,
  summaryPrompt: DEFAULT_SUMMARY_PROMPT,
  levelPrompts: []
};

function emptyParts() {
  return {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] }
  };
}

function remainderState(status) {
  return status === "active" || status === "blocked" ? status : "pending";
}

function measureAll(tasks, withParts) {
  const children = new Map();
  for (const task of tasks || []) {
    if (task.status === "retired") continue;
    const list = children.get(task.parent);
    if (list) list.push(task);
    else children.set(task.parent, [task]);
  }

  const result = new Map();
  const visit = (id, mode) => {
    const rows = children.get(id);
    if (!rows || rows.length === 0) return undefined;

    const values = rows.map((task) => {
      const value = visit(task.id, task.mode) || {
        progress:
          task.status === "done"
            ? 1
            : Math.max(0, Math.min(1, task.done[0] / (task.done[1] || 1))),
        remaining: task.status === "done" ? 0 : task.remaining,
        status: task.status
      };
      if (withParts && !value.parts) {
        value.parts = emptyParts();
        value.parts.done.fraction = value.progress;
        value.parts[remainderState(value.status)].fraction = 1 - value.progress;
        const part = value.parts[value.status === "done" ? "done" : remainderState(value.status)];
        part.leaves = 1;
        part.titles = [task.title];
      }
      result.set(task.id, value);
      return { task, value };
    });

    const largest = Math.max(...rows.map((t) => t.timeShare), Number.MIN_VALUE);
    const total = values.reduce((sum, { task }) => sum + task.timeShare / largest, 0);
    const states = values.map(({ value }) => value.status);
    const status = states.every((s) => s === "done")
      ? "done"
      : states.includes("active")
        ? "active"
        : states.includes("blocked")
          ? "blocked"
          : states.includes("paused")
            ? "paused"
            : "pending";

    const durations = values.map(({ value }) => value.remaining || 0);
    const progress =
      status === "done"
        ? 1
        : total <= 0
          ? 0
          : Math.min(
              0.9999,
              values.reduce(
                (sum, { task, value }) => sum + (task.timeShare / largest) * value.progress,
                0
              ) / total
            );

    const out = {
      progress,
      remaining: values.some(({ value }) => value.remaining === null)
        ? null
        : mode === "parallel"
          ? Math.max(...durations)
          : durations.reduce((sum, d) => sum + d, 0),
      status
    };

    if (withParts) {
      const parts = emptyParts();
      for (const { task, value } of values) {
        const childParts = value.parts;
        for (const state of PROGRESS_STATES) {
          const part = childParts[state];
          parts[state].fraction += (task.timeShare / largest / total) * part.fraction;
          parts[state].leaves += part.leaves;
          if (parts[state].titles.length < 6) {
            parts[state].titles.push(...part.titles.slice(0, 6 - parts[state].titles.length));
          }
        }
      }
      parts.done.fraction = out.progress;
      const rest = parts.active.fraction + parts.pending.fraction + parts.blocked.fraction;
      for (const state of ["active", "pending", "blocked"]) {
        parts[state].fraction = rest === 0 ? 0 : (parts[state].fraction / rest) * (1 - out.progress);
      }
      if (rest === 0) parts[remainderState(status)].fraction = 1 - out.progress;
      out.parts = parts;
    }

    result.set(id, out);
    return out;
  };

  visit(null, "serial");
  return result;
}

function prioritiesOf(tasks) {
  const byId = new Map((tasks || []).map((t) => [t.id, t]));
  const result = new Map();
  const visiting = new Set();

  const visit = (task) => {
    if (result.has(task.id)) return result.get(task.id) ?? null;
    if (visiting.has(task.id)) return task.priority ?? null;
    visiting.add(task.id);
    const parent = task.parent ? byId.get(task.parent) : undefined;
    const prio = task.priority ?? (parent ? visit(parent) : null);
    visiting.delete(task.id);
    result.set(task.id, prio);
    return prio;
  };

  for (const task of tasks || []) visit(task);
  return result;
}

function formatProgress(value, decimals) {
  const dec = decimals === 0 || decimals === 1 || decimals === 2 || decimals === 3 ? decimals : 2;
  const clamped = Math.max(0, Math.min(1, Number(value) || 0));
  const percent = clamped * 100;
  return Math.min(percent, clamped < 1 ? 100 - 10 ** -dec : 100).toFixed(dec);
}

function formatWeight(weight) {
  return String(Number((Number(weight) || 0).toFixed(2)));
}

function formatTimelinePeriod(ms) {
  const value = Number(ms) || 0;
  const [unit, size] =
    value >= 86_400_000
      ? ["d", 86_400_000]
      : value >= 3_600_000
        ? ["h", 3_600_000]
        : value >= 60_000
          ? ["m", 60_000]
          : ["s", 1000];
  return `${Number((value / size).toFixed(2))}${unit}`;
}

function formatTimelineDuration(ms) {
  const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

function formatMinutesCompact(minutes) {
  return minutes < 1
    ? "<1m"
    : minutes < 60
      ? `${minutes}m`
      : formatTimelineDuration(minutes * MINUTE_MS);
}

function reportPeriods(policy) {
  const periods = [policy.intervalMs];
  let period = policy.intervalMs;
  for (const factor of policy.rollupFactors || []) {
    period = Math.round(period * factor);
    periods.push(period);
  }
  return periods;
}

function validReportPeriods(periods) {
  const base = periods[0];
  return (
    base !== undefined &&
    base <= 86_400_000 &&
    periods.length <= 5 &&
    periods.every(
      (p, i) =>
        Number.isSafeInteger(p) &&
        p >= MINUTE_MS &&
        p <= HISTORY_MS &&
        p > (periods[i - 1] ?? 0)
    )
  );
}

function savedPeriod(report) {
  try {
    const values = JSON.parse(report.policy);
    if (!Array.isArray(values) || report.level >= values.length) return undefined;
    let acc = Number(values[0]);
    if (!Number.isFinite(acc) || acc <= 0) return undefined;
    for (let i = 1; i <= report.level; i++) {
      const f = Number(values[i]);
      if (!Number.isFinite(f) || f <= 0) return undefined;
      acc = Math.round(acc * f);
    }
    return acc;
  } catch {
    return undefined;
  }
}

function sameControlTarget(left, right) {
  return (
    left.kind === right.kind &&
    left.kind !== "report" &&
    right.kind !== "report" &&
    left.tree === right.tree &&
    (left.kind !== "task" || (right.kind === "task" && left.task === right.task))
  );
}

function latestControl(annotations, target) {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const item = annotations[i];
    if (item.control && sameControlTarget(item.target, target)) return item;
  }
  return undefined;
}

function controlTargetsOverlap(left, right, trees) {
  if (left.kind === "report" || right.kind === "report" || left.tree !== right.tree) return false;
  if (left.kind === "tree" || right.kind === "tree") return true;
  const tree = trees.find((t) => t.id === left.tree);
  const contains = (parent, child) => {
    const seen = new Set();
    let id = child;
    while (id !== null && !seen.has(id)) {
      if (id === parent) return true;
      seen.add(id);
      id = tree?.tasks.find((t) => t.id === id)?.parent ?? null;
    }
    return false;
  };
  return contains(left.task, right.task) || contains(right.task, left.task);
}

function pendingControl(annotations, target, trees, now) {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const item = annotations[i];
    if (
      item.control &&
      item.control.outcome == null &&
      now - item.createdAt < CONTROL_WAIT_MS &&
      controlTargetsOverlap(item.target, target, trees)
    ) {
      return item;
    }
  }
  return undefined;
}

function normalizeSettings(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const decRaw = Number(s.progressDecimals);
  const decimals = Number.isInteger(decRaw) ? Math.min(3, Math.max(0, decRaw)) : 2;
  const intervalRaw = Number(s.intervalMs);
  const intervalMs =
    Number.isFinite(intervalRaw) && intervalRaw >= MINUTE_MS
      ? Math.round(intervalRaw)
      : DEFAULT_REPORT_CADENCE.intervalMs;
  let rollupFactors = Array.isArray(s.rollupFactors)
    ? s.rollupFactors.map(Number).filter((n) => Number.isFinite(n) && n > 1)
    : [];
  if (rollupFactors.length === 0) rollupFactors = DEFAULT_REPORT_CADENCE.rollupFactors.slice();
  const reminderRaw = Number(s.reminderIterations);
  const reminderIterations =
    Number.isFinite(reminderRaw) && reminderRaw >= 1 ? Math.floor(reminderRaw) : 24;
  return {
    ...DEFAULT_SETTINGS,
    ...s,
    progressDecimals: decimals,
    segmentedProgress: s.segmentedProgress !== false,
    reportsEnabled: s.reportsEnabled !== false,
    intervalMs,
    rollupFactors,
    reminderIterations,
    taskPrompt: typeof s.taskPrompt === "string" && s.taskPrompt ? s.taskPrompt : DEFAULT_TASK_PROMPT,
    summaryPrompt:
      typeof s.summaryPrompt === "string" && s.summaryPrompt ? s.summaryPrompt : DEFAULT_SUMMARY_PROMPT,
    levelPrompts: Array.isArray(s.levelPrompts) ? s.levelPrompts.map((v) => (typeof v === "string" ? v : "")) : [],
    language: typeof s.language === "string" ? s.language : "ui"
  };
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

// Minimal safe Markdown rendering: escape first, then only emit a small set of inline tags.
function mdToHtml(value) {
  const source = String(value ?? "");
  if (!source) return "";
  const parts = source.split(/```/);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) {
        const body = part.replace(/^[A-Za-z0-9_+-]*\r?\n/, "");
        return `<pre class="md-pre">${escapeHtml(body)}</pre>`;
      }
      let text = escapeHtml(part);
      text = text.replace(/`([^`\n]+)`/g, '<code class="md-code">$1</code>');
      text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
      return text ? `<span class="md-text">${text}</span>` : "";
    })
    .join("");
}

function newTimelineId(kind) {
  const bytes = new Uint8Array(8);
  if (window.crypto && typeof window.crypto.getRandomValues === "function") {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${kind}-${hex}`;
}

function buildCheckpointExport(tree, annotations, sessionId) {
  const now = Date.now();
  const tasks = tree.tasks || [];
  const done = tasks.every((t) => t.status === "done" || t.status === "retired");
  const end = done ? Math.max(tree.createdAt, ...tasks.map((t) => t.updatedAt || 0)) : now;
  const parents = new Set(
    tasks.filter((t) => t.status !== "retired").map((t) => t.parent)
  );
  const discussions = (annotations || [])
    .filter(
      (note) =>
        note.control === undefined &&
        note.target &&
        note.target.kind !== "report" &&
        note.target.tree === tree.id
    )
    .map((note) => ({
      ...(note.target.kind === "task" ? { task: note.target.task } : {}),
      text: note.text,
      createdAt: note.createdAt,
      ...(note.reply === null || note.reply === undefined ? {} : { reply: note.reply })
    }));

  const payload = {
    format: "dsh-timeline-tree",
    version: 1,
    title: tree.title,
    ...(tree.description ? { description: tree.description } : {}),
    ...(end - tree.createdAt > 0 ? { elapsedMs: Math.max(0, end - tree.createdAt) } : {}),
    tasks: tasks.map((task) => ({
      id: task.id,
      title: task.title,
      ...(task.parent === null ? {} : { parent: task.parent }),
      ...(task.description ? { description: task.description } : {}),
      ...(parents.has(task.id) || task.status === "pending" ? {} : { status: task.status }),
      ...(parents.has(task.id) || (task.done[0] === 0 && task.done[1] === 1)
        ? {}
        : { done: task.done }),
      ...(task.timeShare === 1 ? {} : { weight: task.timeShare }),
      ...(task.note ? { note: task.note } : {}),
      ...(task.details ? { details: task.details } : {}),
      ...(task.priority === null || task.priority === undefined ? {} : { priority: task.priority }),
      ...(!task.history || task.history.length === 0 ? {} : { history: task.history })
    })),
    ...(discussions.length > 0 ? { discussions } : {}),
    metadata: {
      plugin: "@deepseek-ai/dsh-timeline",
      exportedAt: new Date(now).toISOString(),
      sourceSessionId: sessionId,
      sourceTreeId: tree.id,
      treeCreatedAt: new Date(tree.createdAt).toISOString()
    }
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

function parseCheckpointPreview(text) {
  if (new TextEncoder().encode(text).byteLength > CHECKPOINT_BYTES) {
    throw new Error("Timeline checkpoint exceeds 2 MiB");
  }
  const raw = JSON.parse(text);
  if (raw.format !== "dsh-timeline-tree" || raw.version !== 1 || typeof raw.title !== "string") {
    throw new Error("Invalid Timeline checkpoint format");
  }
  const tasksRaw = Array.isArray(raw.tasks) ? raw.tasks : [];
  const fakeTasks = tasksRaw.map((entry, idx) => {
    const t = entry && typeof entry === "object" ? entry : {};
    return {
      id: String(t.id ?? `t-${idx}`),
      parent: typeof t.parent === "string" ? t.parent : null,
      title: String(t.title ?? ""),
      description: typeof t.description === "string" ? t.description : "",
      status: typeof t.status === "string" ? t.status : "pending",
      done:
        Array.isArray(t.done) && t.done.length === 2
          ? [Number(t.done[0]) || 0, Number(t.done[1]) || 1]
          : [0, 1],
      timeShare: typeof t.weight === "number" && t.weight > 0 ? t.weight : 1,
      remaining: null,
      mode: "serial",
      note: typeof t.note === "string" ? t.note : "",
      details: typeof t.details === "string" ? t.details : "",
      priority: null,
      history: [],
      createdAt: 0,
      updatedAt: 0
    };
  });
  const progress = measureAll(fakeTasks, false).get(null)?.progress ?? 0;
  return {
    title: (raw.title || "").trim() || "Timeline",
    taskCount: tasksRaw.length,
    progress
  };
}
