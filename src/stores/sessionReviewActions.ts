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
    feedback?: string,
    observationId?: string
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
  setPendingPlanReview: (sessionId: string, review: PendingPlanReview | null) => void;
  clearPendingToolApproval: (sessionId: string) => void;
  setLastError: (sessionId: string, message: string) => void;
}

export interface SessionReviewActions {
  setPlanReviewFeedback: (sessionId: string, reviewId: string, feedback: string) => void;
  resolvePlanReview: (approved: boolean, feedback?: string, reviewed?: { sessionId: string; reviewId: string }) => Promise<void>;
  resolveToolApproval: (
    approved: boolean,
    allowForSession?: boolean,
    feedback?: string,
    reviewed?: { sessionId: string; approvalId: string; observationId?: string }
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
  setPendingPlanReview,
  clearPendingToolApproval,
  setLastError,
}: SessionReviewActionDependencies): SessionReviewActions {
  return {
    setPlanReviewFeedback(sessionId, reviewId, feedback) {
      const review = getPendingPlanReview(sessionId);
      if (review?.reviewId === reviewId && !review.submitting) {
        setPendingPlanReview(sessionId, { ...review, feedback });
      }
    },

    async resolvePlanReview(approved, feedback, reviewed) {
      const sessionId = getCurrent()?.sessionId;
      if (!sessionId || (reviewed && reviewed.sessionId !== sessionId)) return;
      const review = getPendingPlanReview(sessionId);
      if (!review || review.submitting || (reviewed && review.reviewId !== reviewed.reviewId)) return;
      setPendingPlanReview(sessionId, { ...review, submitting: true, error: undefined });
      try {
        await api.agentResolvePlanReview(sessionId, review.reviewId, approved, feedback);
        if (getPendingPlanReview(sessionId)?.reviewId === review.reviewId) setPendingPlanReview(sessionId, null);
      } catch (error) {
        if (getPendingPlanReview(sessionId)?.reviewId === review.reviewId) {
          const message = error instanceof Error ? error.message : String(error);
          setPendingPlanReview(sessionId, { ...review, submitting: false, error: message });
          setLastError(sessionId, message);
        }
        throw error;
      }
    },

    async resolveToolApproval(approved, allowForSession = false, feedback, reviewed) {
      const current = getCurrent();
      if (!current) return;
      const request = getPendingToolApproval(current.sessionId);
      if (!request || (reviewed && (reviewed.sessionId !== current.sessionId || reviewed.approvalId !== request.approvalId))) return;
      if (approved && request.observationId !== reviewed?.observationId) return;
      try {
        await api.agentResolveToolApproval(
          current.sessionId,
          request.approvalId,
          approved,
          allowForSession,
          feedback,
          reviewed?.observationId
        );
        // 连续审批时下一条请求可能先于上一条 IPC 回执到达。
        if (getPendingToolApproval(current.sessionId)?.approvalId === request.approvalId) {
          clearPendingToolApproval(current.sessionId);
        }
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
