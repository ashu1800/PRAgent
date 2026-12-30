import type { AgentStreamEvent } from "../types/ipc.ts";

export interface PendingPlanReview {
  reviewId: string;
  title?: string;
  plan: string;
  feedback?: string;
  submitting?: boolean;
  error?: string;
}

export type PendingToolApproval = Omit<
  Extract<AgentStreamEvent, { type: "toolApprovalRequested" }>,
  "type"
>;

export type PendingUserQuestion = Omit<
  Extract<AgentStreamEvent, { type: "userQuestionRequested" }>,
  "type"
> & { sessionId: string };

export interface ApprovalState {
  pendingPlanReview: PendingPlanReview | null;
  pendingToolApproval: PendingToolApproval | null;
  pendingUserQuestion: PendingUserQuestion | null;
}

export function createEmptyApprovalState(): ApprovalState {
  return {
    pendingPlanReview: null,
    pendingToolApproval: null,
    pendingUserQuestion: null,
  };
}

type ApprovalEvent = Extract<
  AgentStreamEvent,
  | { type: "planReviewRequested" }
  | { type: "planReviewResolved" }
  | { type: "toolApprovalRequested" }
  | { type: "toolApprovalResolved" }
  | { type: "userQuestionRequested" }
  | { type: "userQuestionResolved" }
>;

export function applyApprovalEvent(
  state: ApprovalState,
  event: ApprovalEvent,
  sessionId: string,
  runId: string | null,
): ApprovalState {
  switch (event.type) {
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

    case "toolApprovalRequested": {
      const { type: _, ...pendingToolApproval } = event;
      return { ...state, pendingToolApproval };
    }

    case "toolApprovalResolved":
      return state.pendingToolApproval?.approvalId === event.approvalId
        ? { ...state, pendingToolApproval: null }
        : state;

    case "userQuestionRequested":
      if (event.runId !== runId) return state;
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
      if (event.runId !== runId) return state;
      return state.pendingUserQuestion?.requestId === event.requestId
        ? { ...state, pendingUserQuestion: null }
        : state;
  }
}
