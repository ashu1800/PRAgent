import type {
  PendingPlanReview,
  PendingToolApproval,
  PendingUserQuestion,
} from "@/stores/sessionRunState";
import type { SessionLoadedState, UserQuestionReply } from "@/types/ipc";

interface SessionReviewApi {
  agentResolvePlanReview: (
    sessionId: string,
    reviewId: string,
    approved: boolean,
    feedback?: string
  ) => Promise<void>;
  agentResolveToolApproval: (
    sessionId: string,
    approvalId: string,
    approved: boolean,
    allowForSession: boolean,
    feedback?: string
  ) => Promise<void>;
  agentResolveUserQuestion: (
    sessionId: string,
    runId: string,
    requestId: string,
    reply: UserQuestionReply
  ) => Promise<void>;
}

interface SessionReviewActionDependencies {
  api: SessionReviewApi;
  getCurrent: () => Pick<SessionLoadedState, "sessionId"> | null;
  getPendingPlanReview: (sessionId: string) => PendingPlanReview | null | undefined;
  getPendingToolApproval: (sessionId: string) => PendingToolApproval | null | undefined;
  clearPendingPlanReview: (sessionId: string) => void;
  clearPendingToolApproval: (sessionId: string) => void;
  setLastError: (sessionId: string, message: string) => void;
}

export interface SessionReviewActions {
  resolvePlanReview: (approved: boolean, feedback?: string) => Promise<void>;
  resolveToolApproval: (
    approved: boolean,
    allowForSession?: boolean,
    feedback?: string
  ) => Promise<void>;
  resolveUserQuestion: (
    request: Pick<PendingUserQuestion, "sessionId" | "runId" | "requestId">,
    reply: UserQuestionReply
  ) => Promise<void>;
}

export function createSessionReviewActions({
  api,
  getCurrent,
  getPendingPlanReview,
  getPendingToolApproval,
  clearPendingPlanReview,
  clearPendingToolApproval,
  setLastError,
}: SessionReviewActionDependencies): SessionReviewActions {
  return {
    async resolvePlanReview(approved, feedback) {
      const current = getCurrent();
      if (!current) return;
      const review = getPendingPlanReview(current.sessionId);
      if (!review) return;
      try {
        await api.agentResolvePlanReview(current.sessionId, review.reviewId, approved, feedback);
        clearPendingPlanReview(current.sessionId);
      } catch (error) {
        setLastError(
          current.sessionId,
          error instanceof Error ? error.message : String(error)
        );
        throw error;
      }
    },

    async resolveToolApproval(approved, allowForSession = false, feedback) {
      const current = getCurrent();
      if (!current) return;
      const request = getPendingToolApproval(current.sessionId);
      if (!request) return;
      try {
        await api.agentResolveToolApproval(
          current.sessionId,
          request.approvalId,
          approved,
          allowForSession,
          feedback
        );
        clearPendingToolApproval(current.sessionId);
      } catch (error) {
        setLastError(
          current.sessionId,
          error instanceof Error ? error.message : String(error)
        );
        throw error;
      }
    },

    async resolveUserQuestion(request, reply) {
      await api.agentResolveUserQuestion(
        request.sessionId,
        request.runId,
        request.requestId,
        reply
      );
    },
  };
}
