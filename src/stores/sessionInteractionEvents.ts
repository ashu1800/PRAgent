import type { AgentStreamEvent } from "../types/ipc.ts";
import { applyApprovalEvent } from "./sessionApprovalState.ts";
import type { SessionRunState } from "./sessionRunState.ts";

type SessionInteractionEvent = Extract<
  AgentStreamEvent,
  {
    type:
      | "planModeChanged"
      | "planReviewRequested"
      | "planReviewResolved"
      | "toolApprovalRequested"
      | "toolApprovalResolved"
      | "userQuestionRequested"
      | "userQuestionResolved";
  }
>;

export function updatePlanMode(
  state: SessionRunState,
  planMode: boolean,
): SessionRunState {
  return planMode ? state : { ...state, pendingPlanReview: null };
}

export function applySessionInteractionEvent(
  state: SessionRunState,
  event: SessionInteractionEvent,
  sessionId: string,
): SessionRunState {
  switch (event.type) {
    case "planModeChanged":
      return updatePlanMode(state, event.planMode);

    case "planReviewRequested":
    case "planReviewResolved":
    case "toolApprovalRequested":
    case "toolApprovalResolved":
    case "userQuestionRequested":
    case "userQuestionResolved": {
      const approval = applyApprovalEvent(state, event, sessionId, state.runId);
      return approval === state ? state : { ...state, ...approval };
    }
  }
}
