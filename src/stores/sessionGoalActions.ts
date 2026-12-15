import type { GoalState, SessionLoadedState } from "@/types/ipc";

type GoalAction = "set" | "edit" | "pause" | "resume" | "complete" | "clear";

interface GoalModeApi {
  agentGoalCommand: (
    sessionId: string,
    action: GoalAction,
    objective?: string,
    maxGoalRounds?: number
  ) => Promise<GoalState | null>;
}

interface SessionGoalActionDependencies {
  api: GoalModeApi;
  getCurrent: () => Pick<SessionLoadedState, "sessionId"> | null;
  setDraftGoalObjective: (objective: string | null) => void;
  updateGoalState: (sessionId: string, goalState: GoalState | null) => void;
}

export interface SessionGoalActions {
  runGoalAction: (
    action: GoalAction,
    objective?: string,
    maxGoalRounds?: number
  ) => Promise<GoalState | null>;
}

export function createSessionGoalActions({
  api,
  getCurrent,
  setDraftGoalObjective,
  updateGoalState,
}: SessionGoalActionDependencies): SessionGoalActions {
  return {
    async runGoalAction(action, objective, maxGoalRounds) {
      const current = getCurrent();
      if (!current) {
        if (action === "set" && objective?.trim()) {
          setDraftGoalObjective(objective.trim());
        } else if (action === "clear") {
          setDraftGoalObjective(null);
        }
        return null;
      }
      const nextGoal = await api.agentGoalCommand(
        current.sessionId,
        action,
        objective,
        maxGoalRounds
      );
      updateGoalState(current.sessionId, nextGoal);
      return nextGoal;
    },
  };
}
