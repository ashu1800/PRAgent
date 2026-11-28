import type {
  TimelineAnnotation,
  TimelineAnnotationTarget,
  TimelineIntervalReport,
  TimelinePriority,
  TimelineTask,
  TimelineTaskStatus,
  TimelineTree,
} from "@/types/ipc";

export const TIMELINE_MINUTE_MS = 60_000;
export const TIMELINE_HISTORY_MS = 7 * 24 * 60 * TIMELINE_MINUTE_MS;
export const CONTROL_WAIT_MS = 2 * TIMELINE_MINUTE_MS;
export const CHECKPOINT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_REPORT_CADENCE = {
  intervalMs: 15 * TIMELINE_MINUTE_MS,
  rollupFactors: [4, 4] as number[],
};
export const DEFAULT_TASK_PROMPT =
  "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.";
export const DEFAULT_SUMMARY_PROMPT =
  "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.";

export const PROGRESS_STATES = ["done", "active", "pending", "blocked"] as const;
export type ProgressStateKey = (typeof PROGRESS_STATES)[number];

export type ProgressParts = Record<
  ProgressStateKey,
  { fraction: number; leaves: number; titles: string[] }
>;

export interface TaskMeasure {
  progress: number;
  remaining: number | null;
  status: TimelineTaskStatus;
  parts?: ProgressParts;
}

function emptyParts(): ProgressParts {
  return {
    done: { fraction: 0, leaves: 0, titles: [] },
    active: { fraction: 0, leaves: 0, titles: [] },
    pending: { fraction: 0, leaves: 0, titles: [] },
    blocked: { fraction: 0, leaves: 0, titles: [] },
  };
}

function remainderState(status: TimelineTaskStatus): "active" | "pending" | "blocked" {
  return status === "active" || status === "blocked" ? status : "pending";
}

export function measureAll(
  tasks: readonly TimelineTask[],
  withParts = false
): Map<string | null, TaskMeasure> {
  const children = new Map<string | null, TimelineTask[]>();
  for (const task of tasks) {
    if (task.status === "retired") continue;
    const list = children.get(task.parent);
    if (list) list.push(task);
    else children.set(task.parent, [task]);
  }

  const result = new Map<string | null, TaskMeasure>();

  const visit = (id: string | null, mode: "serial" | "parallel"): TaskMeasure | undefined => {
    const rows = children.get(id);
    if (!rows || rows.length === 0) return undefined;

    const values = rows.map((task) => {
      const value: TaskMeasure =
        visit(task.id, task.mode) ?? {
          progress:
            task.status === "done"
              ? 1
              : Math.max(0, Math.min(1, task.done[0] / (task.done[1] || 1))),
          remaining: task.status === "done" ? 0 : task.remaining,
          status: task.status,
        };
      if (withParts && !value.parts) {
        value.parts = emptyParts();
        value.parts.done.fraction = value.progress;
        value.parts[remainderState(value.status)].fraction = 1 - value.progress;
        const part =
          value.parts[value.status === "done" ? "done" : remainderState(value.status)];
        part.leaves = 1;
        part.titles = [task.title];
      }
      result.set(task.id, value);
      return { task, value };
    });

    const largest = Math.max(...rows.map((t) => t.timeShare), Number.MIN_VALUE);
    const total = values.reduce((sum, { task }) => sum + task.timeShare / largest, 0);
    const states = values.map(({ value }) => value.status);
    const status: TimelineTaskStatus = states.every((s) => s === "done")
      ? "done"
      : states.includes("active")
        ? "active"
        : states.includes("blocked")
          ? "blocked"
          : states.includes("paused")
            ? "paused"
            : "pending";

    const durations = values.map(({ value }) => value.remaining ?? 0);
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

    const out: TaskMeasure = {
      progress,
      remaining: values.some(({ value }) => value.remaining === null)
        ? null
        : mode === "parallel"
          ? Math.max(...durations)
          : durations.reduce((sum, d) => sum + d, 0),
      status,
    };

    if (withParts) {
      const parts = emptyParts();
      for (const { task, value } of values) {
        const childParts = value.parts!;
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
      for (const state of ["active", "pending", "blocked"] as const) {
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

export function prioritiesOf(
  tasks: readonly TimelineTask[]
): Map<string, TimelinePriority | null> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const result = new Map<string, TimelinePriority | null>();
  const visiting = new Set<string>();

  const visit = (task: TimelineTask): TimelinePriority | null => {
    if (result.has(task.id)) return result.get(task.id) ?? null;
    if (visiting.has(task.id)) return task.priority ?? null;
    visiting.add(task.id);
    const parent = task.parent ? byId.get(task.parent) : undefined;
    const prio = task.priority ?? (parent ? visit(parent) : null);
    visiting.delete(task.id);
    result.set(task.id, prio);
    return prio;
  };

  for (const task of tasks) visit(task);
  return result;
}

export function formatProgress(value: number, decimals: 0 | 1 | 2 | 3 = 2): string {
  const clamped = Math.max(0, Math.min(1, value));
  const percent = clamped * 100;
  return Math.min(percent, clamped < 1 ? 100 - 10 ** -decimals : 100).toFixed(decimals);
}

export function formatWeight(weight: number): string {
  return String(Number(weight.toFixed(2)));
}

export function formatTimelinePeriod(ms: number): string {
  const [unit, size] =
    ms >= 86_400_000
      ? (["d", 86_400_000] as const)
      : ms >= 3_600_000
        ? (["h", 3_600_000] as const)
        : ms >= 60_000
          ? (["m", 60_000] as const)
          : (["s", 1000] as const);
  return `${Number((ms / size).toFixed(2))}${unit}`;
}

export function formatTimelineDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}

export function formatMinutesCompact(minutes: number): string {
  return minutes < 1
    ? "<1m"
    : minutes < 60
      ? `${minutes}m`
      : formatTimelineDuration(minutes * TIMELINE_MINUTE_MS);
}

export function reportPeriods(policy: {
  intervalMs: number;
  rollupFactors: readonly number[];
}): number[] {
  const periods = [policy.intervalMs];
  let period = policy.intervalMs;
  for (const factor of policy.rollupFactors) {
    period = Math.round(period * factor);
    periods.push(period);
  }
  return periods;
}

export function validReportPeriods(periods: readonly number[]): boolean {
  const base = periods[0];
  return (
    base !== undefined &&
    base <= 86_400_000 &&
    periods.length <= 5 &&
    periods.every(
      (p, i) =>
        Number.isSafeInteger(p) &&
        p >= TIMELINE_MINUTE_MS &&
        p <= TIMELINE_HISTORY_MS &&
        p > (periods[i - 1] ?? 0)
    )
  );
}

export function savedPeriod(report: TimelineIntervalReport): number | undefined {
  try {
    const values = JSON.parse(report.policy) as unknown;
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

export function minuteAt(time: number): number {
  return Math.floor(time / TIMELINE_MINUTE_MS) * TIMELINE_MINUTE_MS;
}

const TICK_STEPS_MS = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  3_600_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  86_400_000,
  2 * 86_400_000,
];

export class TimeScale {
  private readonly start: number;
  readonly height: number;
  private readonly anchor: number;

  constructor(anchor: number, pixelsPerHour: number) {
    this.anchor = anchor;
    this.start = anchor - TIMELINE_HISTORY_MS;
    this.height = (TIMELINE_HISTORY_MS / 3_600_000) * pixelsPerHour;
  }

  private clampTime(time: number): number {
    return Math.max(this.start, Math.min(this.anchor, time));
  }

  position(time: number): number {
    return this.height * (1 - (this.clampTime(time) - this.start) / TIMELINE_HISTORY_MS);
  }

  time(position: number): number {
    const fraction = this.height > 0 ? position / this.height : 0;
    return this.clampTime(this.anchor * (1 - fraction) + this.start * fraction);
  }

  ticks(top: number, height: number, spacing: number): Date[] {
    const tHigh = this.time(top);
    const tLow = this.time(top + height);
    const spanMs = Math.max(1, tHigh - tLow);
    const targetCount = Math.max(1, height / Math.max(1, spacing));
    const approxStep = spanMs / targetCount;
    const step =
      TICK_STEPS_MS.find((s) => s >= approxStep) ?? TICK_STEPS_MS[TICK_STEPS_MS.length - 1];

    const first = Math.ceil(tLow / step) * step;
    const raw: Date[] = [];
    for (let t = first; t <= tHigh; t += step) {
      if (t % TIMELINE_MINUTE_MS === 0) {
        raw.push(new Date(t));
      }
      if (raw.length > 500) break;
    }
    raw.sort((a, b) => b.getTime() - a.getTime());

    const out: Date[] = [];
    let previous = -Infinity;
    for (const d of raw) {
      const pos = this.position(d.getTime());
      if (pos - previous < spacing * 0.65) continue;
      previous = pos;
      out.push(d);
    }
    return out;
  }
}

export type TimelineControlTarget = Exclude<TimelineAnnotationTarget, { kind: "report" }>;

function sameControlTarget(
  left: TimelineAnnotationTarget,
  right: TimelineAnnotationTarget
): boolean {
  return (
    left.kind === right.kind &&
    left.kind !== "report" &&
    right.kind !== "report" &&
    left.tree === right.tree &&
    (left.kind !== "task" || (right.kind === "task" && left.task === right.task))
  );
}

export function latestControl(
  annotations: readonly TimelineAnnotation[],
  target: TimelineControlTarget
): TimelineAnnotation | undefined {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const item = annotations[i];
    if (item.control !== undefined && sameControlTarget(item.target, target)) {
      return item;
    }
  }
  return undefined;
}

export function controlTargetsOverlap(
  left: TimelineAnnotationTarget,
  right: TimelineAnnotationTarget,
  trees: readonly TimelineTree[]
): boolean {
  if (left.kind === "report" || right.kind === "report" || left.tree !== right.tree) return false;
  if (left.kind === "tree" || right.kind === "tree") return true;
  const tree = trees.find((t) => t.id === left.tree);
  const contains = (parent: string, child: string): boolean => {
    const seen = new Set<string>();
    let id: string | null = child;
    while (id !== null && !seen.has(id)) {
      if (id === parent) return true;
      seen.add(id);
      id = tree?.tasks.find((t) => t.id === id)?.parent ?? null;
    }
    return false;
  };
  return contains(left.task, right.task) || contains(right.task, left.task);
}

export function pendingControl(
  annotations: readonly TimelineAnnotation[],
  target: TimelineControlTarget,
  trees: readonly TimelineTree[],
  now: number
): TimelineAnnotation | undefined {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const item = annotations[i];
    if (
      item.control?.outcome === null &&
      now - item.createdAt < CONTROL_WAIT_MS &&
      controlTargetsOverlap(item.target, target, trees)
    ) {
      return item;
    }
  }
  return undefined;
}

export function buildCheckpointExport(
  tree: TimelineTree,
  annotations: readonly TimelineAnnotation[],
  sessionId: string
): string {
  const now = Date.now();
  const done = tree.tasks.every((t) => t.status === "done" || t.status === "retired");
  const end = done ? Math.max(tree.createdAt, ...tree.tasks.map((t) => t.updatedAt)) : now;
  const parents = new Set(
    tree.tasks.filter((t) => t.status !== "retired").map((t) => t.parent)
  );
  const discussions = annotations
    .filter(
      (note) =>
        note.control === undefined &&
        note.target.kind !== "report" &&
        note.target.tree === tree.id
    )
    .map((note) => ({
      ...(note.target.kind === "task" ? { task: note.target.task } : {}),
      text: note.text,
      createdAt: note.createdAt,
      ...(note.reply === null ? {} : { reply: note.reply }),
    }));

  const payload = {
    format: "dsh-timeline-tree",
    version: 1,
    title: tree.title,
    ...(tree.description ? { description: tree.description } : {}),
    ...(end - tree.createdAt > 0 ? { elapsedMs: Math.max(0, end - tree.createdAt) } : {}),
    tasks: tree.tasks.map((task) => ({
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
      ...(task.priority === null ? {} : { priority: task.priority }),
      ...(task.history.length === 0 ? {} : { history: task.history }),
    })),
    ...(discussions.length > 0 ? { discussions } : {}),
    metadata: {
      plugin: "@deepseek-ai/dsh-timeline",
      exportedAt: new Date(now).toISOString(),
      sourceSessionId: sessionId,
      sourceTreeId: tree.id,
      treeCreatedAt: new Date(tree.createdAt).toISOString(),
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export function parseCheckpointPreview(text: string): {
  title: string;
  taskCount: number;
  progress: number;
} {
  if (new TextEncoder().encode(text).byteLength > CHECKPOINT_BYTES) {
    throw new Error("Timeline checkpoint exceeds 2 MiB");
  }
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (raw.format !== "dsh-timeline-tree" || raw.version !== 1 || typeof raw.title !== "string") {
    throw new Error("Invalid Timeline checkpoint format");
  }
  const tasksRaw = Array.isArray(raw.tasks) ? (raw.tasks as Array<Record<string, unknown>>) : [];
  const fakeTasks: TimelineTask[] = tasksRaw.map((t, idx) => ({
    id: String(t.id ?? `t-${idx}`),
    parent: typeof t.parent === "string" ? t.parent : null,
    title: String(t.title ?? ""),
    description: typeof t.description === "string" ? t.description : "",
    status: (typeof t.status === "string" ? t.status : "pending") as TimelineTaskStatus,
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
    updatedAt: 0,
  }));
  const progress = measureAll(fakeTasks).get(null)?.progress ?? 0;
  return {
    title: raw.title.trim() || "Timeline",
    taskCount: tasksRaw.length,
    progress,
  };
}

export function newTimelineId(kind: "tree" | "report" | "note"): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${kind}-${hex}`;
}
