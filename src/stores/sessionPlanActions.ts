import type { SessionLoadedState } from "@/types/ipc";

interface PlanModeApi {
  agentSetPlanMode: (sessionId: string, enabled: boolean) => Promise<boolean>;
}

interface SessionPlanActionDependencies {
  api: PlanModeApi;
  getCurrent: () => Pick<SessionLoadedState, "sessionId" | "planMode"> | null;
  getDraftPlanMode: () => boolean;
  setDraftPlanMode: (enabled: boolean) => void;
  updatePlanMode: (sessionId: string, enabled: boolean) => void;
}

export interface SessionPlanActions {
  setPlanMode: (enabled: boolean) => Promise<boolean>;
  togglePlanMode: () => Promise<boolean>;
}

export function createSessionPlanActions({
  api,
  getCurrent,
  getDraftPlanMode,
  setDraftPlanMode,
  updatePlanMode,
}: SessionPlanActionDependencies): SessionPlanActions {
  const setPlanMode = async (enabled: boolean) => {
    const current = getCurrent();
    if (!current) {
      setDraftPlanMode(enabled);
      return enabled;
    }
    const next = await api.agentSetPlanMode(current.sessionId, enabled);
    updatePlanMode(current.sessionId, next);
    return next;
  };

  return {
    setPlanMode,
    async togglePlanMode() {
      const current = getCurrent();
      const currentFlag = current ? current.planMode : getDraftPlanMode();
      return setPlanMode(!currentFlag);
    },
  };
}
