import type { GoalState, SessionLoadedState } from "@/types/ipc";
import type { I18nKey } from "@/lib/i18n";

type GoalAction = "set" | "edit" | "pause" | "resume" | "complete" | "clear";
type Translate = (key: I18nKey, vars?: Record<string, string | number>) => string;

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
  getCurrent: () => Pick<SessionLoadedState, "sessionId" | "goalState"> | null;
  isSessionRunning?: (sessionId: string) => boolean;
  sendContinuePrompt?: (sessionId: string, text: string) => Promise<void>;
  setDraftGoalObjective: (objective: string | null) => void;
  updateGoalState: (sessionId: string, goalState: GoalState | null) => void;
}

export interface SessionGoalActions {
  runGoalAction: (
    action: GoalAction,
    objective?: string,
    maxGoalRounds?: number
  ) => Promise<GoalState | null>;
  continueGoal: (t: Translate) => Promise<boolean>;
}

export function createSessionGoalActions({
  api,
  getCurrent,
  isSessionRunning,
  sendContinuePrompt,
  setDraftGoalObjective,
  updateGoalState,
}: SessionGoalActionDependencies): SessionGoalActions {
  const requestSeqBySession = new Map<string, number>();
  const continuingBySession = new Map<string, Promise<boolean>>();

  async function runGoalAction(
    action: GoalAction,
    objective?: string,
    maxGoalRounds?: number
  ): Promise<GoalState | null> {
    const current = getCurrent();
    if (!current) {
      if (action === "set" && objective?.trim()) {
        setDraftGoalObjective(objective.trim());
      } else if (action === "clear") {
        setDraftGoalObjective(null);
      }
      return null;
    }
    const sessionId = current.sessionId;
    const requestSeq = (requestSeqBySession.get(sessionId) ?? 0) + 1;
    requestSeqBySession.set(sessionId, requestSeq);
    const baseGoal = current.goalState ?? null;
    const nextGoal = await api.agentGoalCommand(
      sessionId,
      action,
      objective,
      maxGoalRounds
    );

    // A newer command for the same session supersedes this one even if the view moved away.
    if (requestSeqBySession.get(sessionId) !== requestSeq) return null;
    const fresh = getCurrent();
    // Only judge goal freshness when that session's state is still the one on screen.
    if (fresh?.sessionId === sessionId) {
      const liveGoal = fresh.goalState ?? null;
      const unchanged = baseGoal === null || liveGoal === null
        ? baseGoal === liveGoal
        : baseGoal.goalId === liveGoal.goalId
          && baseGoal.revision === liveGoal.revision
          && baseGoal.phase === liveGoal.phase;
      if (!unchanged) return null;
      if (nextGoal && liveGoal
        && nextGoal.goalId === liveGoal.goalId
        && nextGoal.revision < liveGoal.revision) {
        return null;
      }
    }

    updateGoalState(sessionId, nextGoal);
    return nextGoal;
  }

  return {
    runGoalAction,
    continueGoal(t) {
      const current = getCurrent();
      if (!current) return Promise.resolve(false);
      const sessionId = current.sessionId;
      const inFlight = continuingBySession.get(sessionId);
      if (inFlight) return inFlight;

      const task = (async () => {
        try {
          const updated = await runGoalAction("resume");
          const fresh = getCurrent();
          if (!updated || updated.phase !== "active" || fresh?.sessionId !== sessionId) return false;
          const liveGoal = fresh.goalState ?? null;
          if (!liveGoal || liveGoal.goalId !== updated.goalId || liveGoal.phase !== "active") return false;
          if (isSessionRunning?.(sessionId)) return false;
          if (sendContinuePrompt) {
            await sendContinuePrompt(sessionId, t("goal.continuePrompt", {
              used: updated.roundsUsed,
              max: updated.maxGoalRounds,
              objective: updated.objective,
            }));
          }
          return true;
        } finally {
          continuingBySession.delete(sessionId);
        }
      })();
      continuingBySession.set(sessionId, task);
      return task;
    },
  };
}
