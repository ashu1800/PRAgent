// Builds the per-turn Timeline reminder injected by the host before each turn.
// Ported from src-tauri/src/agent/timeline_exec.rs::build_timeline_turn_reminder.

import {
  measureAll,
  prioritizedTasks,
  prioritiesOf
} from "./timeline-core.mjs";

const CONTEXT_ITEM_LIMIT = 12;
const CONTEXT_NOTE_LIMIT = 160;

function priorityKey(prios, id) {
  const p = prios.get(id);
  return p != null ? p : "P4";
}

export function buildTimelineTurnReminder(
  view,
  staleSteps,
  reminderIterations,
  includePlanSnapshot
) {
  const sections = [];
  const treeSummaries = [];

  for (const tree of view.trees) {
    const prios = prioritiesOf(tree.tasks);
    const parents = new Set(
      tree.tasks
        .filter((t) => t.status !== "retired")
        .map((t) => t.parent)
        .filter((p) => p != null)
    );
    const unfinished = tree.tasks
      .filter(
        (t) =>
          !parents.has(t.id) && t.status !== "done" && t.status !== "retired"
      )
      .slice()
      .sort((a, b) => {
        const pa = priorityKey(prios, a.id);
        const pb = priorityKey(prios, b.id);
        return pa < pb ? -1 : pa > pb ? 1 : 0;
      });
    const unfinishedCount = unfinished.length;
    const tasksSlice = unfinished.slice(0, CONTEXT_ITEM_LIMIT);
    const byId = new Map(tree.tasks.map((t) => [t.id, t]));
    const groups = new Set();
    for (const task of tasksSlice) {
      let parent = task.parent ?? null;
      while (parent != null) {
        if (groups.size >= CONTEXT_ITEM_LIMIT || groups.has(parent)) break;
        groups.add(parent);
        parent = byId.get(parent)?.parent ?? null;
      }
    }
    const status = measureAll(tree.tasks).get(null)?.status ?? "pending";

    const obj = {
      id: tree.id,
      title: tree.title,
      status
    };
    if (unfinishedCount > 0) obj.unfinished = unfinishedCount;
    if (view.activeTreeId === tree.id) {
      if (groups.size > 0) {
        const grpList = tree.tasks
          .filter((t) => groups.has(t.id))
          .map((t) => {
            const g = { id: t.id, title: t.title };
            if (t.parent != null) g.parent = t.parent;
            return g;
          });
        obj.groups = grpList;
      }
      const taskList = tasksSlice.map((t) => {
        const item = {
          id: t.id,
          title: t.title,
          status: t.status
        };
        if (t.parent != null) item.parent = t.parent;
        if (!(t.done[0] === 0 && t.done[1] === 1)) item.done = [t.done[0], t.done[1]];
        if (t.note && t.note.length > 0) {
          item.note = Array.from(t.note).slice(0, CONTEXT_NOTE_LIMIT).join("");
        }
        const prio = prios.get(t.id);
        if (prio != null) item.priority = prio;
        return item;
      });
      obj.tasks = taskList;
    }
    treeSummaries.push(obj);
  }

  const openAnns = view.annotations.filter(
    (a) =>
      a.reply == null &&
      (a.control == null || a.control.outcome == null)
  );

  if ((treeSummaries.length > 0 && includePlanSnapshot) || openAnns.length > 0) {
    const prios = prioritizedTasks(view.trees, CONTEXT_ITEM_LIMIT);
    const planObj = {
      selectedTree: view.activeTreeId ?? null,
      trees: treeSummaries
    };
    if (prios.length > 0) planObj.priorities = prios;
    if (openAnns.length > 0) {
      planObj.openAnnotations = openAnns.slice(0, CONTEXT_ITEM_LIMIT).map((a) => {
        const item = { id: a.id, target: a.target };
        if (a.control) item.requestedAction = a.control.action;
        return item;
      });
    }
    let text = `<timeline_state>${JSON.stringify(planObj)}</timeline_state>`;
    if (openAnns.length > 0) {
      text +=
        "\nAddress open discussions at a safe checkpoint. Use timeline_read with annotation set to the ID if you need the full message or context. Save replies with timeline_reply. Apply pause or continue to the requested scope before confirming it.";
    }
    sections.push(text);
  }

  if (view.trees.length > 0 && staleSteps >= reminderIterations) {
    sections.push(
      "Checkpoint: update the current goal's task tree silently before or alongside your next step if progress has changed, and use timeline_pull before final completion."
    );
  }

  return sections.length > 0 ? sections.join("\n\n") : null;
}
