import type { AgentStreamEvent } from "../types/ipc.ts";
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
      return {
        ...state,
        pendingPlanReview: {
          reviewId: event.reviewId,
          title: event.title,
          plan: event.plan,
        },
      };

    case "planReviewResolved":
      return state.pendingPlanReview?.reviewId === event.reviewId
        ? { ...state, pendingPlanReview: null }
        : state;

    case "toolApprovalRequested":
      return {
        ...state,
        pendingToolApproval: {
          approvalId: event.approvalId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          arguments: event.arguments,
          projectMcpUrl: event.projectMcpUrl,
          windowLabel: event.windowLabel,
        },
      };

    case "toolApprovalResolved":
      return state.pendingToolApproval?.approvalId === event.approvalId
        ? { ...state, pendingToolApproval: null }
        : state;

    case "userQuestionRequested":
      if (event.runId !== state.runId) return state;
      return {
        ...state,
        pendingUserQuestion: {
          sessionId,
          requestId: event.requestId,
          runId: event.runId,
          question: event.question,
        },
      };

    case "userQuestionResolved":
      if (event.runId !== state.runId) return state;
      return state.pendingUserQuestion?.requestId === event.requestId
        ? { ...state, pendingUserQuestion: null }
        : state;
  }
}
