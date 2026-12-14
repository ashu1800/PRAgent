import type { AgentStreamEvent, SessionLoadedState } from "../types/ipc.ts";
import {
  goalBlocker,
  teamBlockers,
  timelineBlockers,
  type TaskReminderItem,
  type TaskReminderTarget,
} from "../lib/taskReminders.ts";

type SessionWorkspaceEvent = Extract<
  AgentStreamEvent,
  { type: "goalUpdated" | "timelineUpdated" | "teamUpdated" }
>;

interface SessionWorkspaceAttention {
  kind: Extract<TaskReminderTarget["kind"], "goal" | "timeline" | "team">;
  items: TaskReminderItem[];
}

export function applySessionWorkspaceEvent(
  session: SessionLoadedState,
  event: SessionWorkspaceEvent,
): { current: SessionLoadedState; tasksAppeared: boolean } {
  switch (event.type) {
    case "goalUpdated":
      return { current: { ...session, goalState: event.goal ?? null }, tasksAppeared: false };
    case "timelineUpdated":
      return {
        current: { ...session, timelineView: event.timeline },
        tasksAppeared: !session.timelineView?.trees.length && event.timeline.trees.length > 0,
      };
    case "teamUpdated":
      return {
        current: { ...session, teamView: event.team },
        tasksAppeared: !session.teamView?.tasks.length && event.team.tasks.length > 0,
      };
  }
}

export function sessionWorkspaceAttention(
  event: SessionWorkspaceEvent,
): SessionWorkspaceAttention {
  switch (event.type) {
    case "goalUpdated":
      return { kind: "goal", items: goalBlocker(event.goal) };
    case "timelineUpdated":
      return { kind: "timeline", items: timelineBlockers(event.timeline) };
    case "teamUpdated":
      return { kind: "team", items: teamBlockers(event.team) };
  }
}
