import type {
  SessionLoadedState,
  TimelineActionResult,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelinePriority,
  TimelineView,
} from "@/types/ipc";

interface TimelineTargetSession {
  sessionId: string;
  sessionPath: string;
  cwd: string;
}

interface TimelineActionDependencies {
  api: TimelinePluginApi;
  getCurrent: () => SessionLoadedState | null;
  sendPrompt: (text: string, target: TimelineTargetSession) => Promise<void>;
  updateTimelineView: (sessionId: string, view: TimelineView) => void;
  removeTimelineView: (sessionId: string, treeId: string, view: TimelineView) => void;
}

interface TimelinePluginApi {
  timelineAnnotate: (
    sessionId: string,
    id: string,
    target: TimelineAnnotationTarget,
    text: string,
  ) => Promise<TimelineActionResult>;
  timelineControlTask: (
    sessionId: string,
    action: TimelineControlAction,
    treeId: string,
    taskId?: string,
  ) => Promise<TimelineActionResult>;
  timelineMarkDelivery: (
    sessionId: string,
    id: string,
    delivery: "accepted" | "unknown",
  ) => Promise<TimelineView>;
  timelineSetPriority: (
    sessionId: string,
    treeId: string,
    taskId: string,
    priority: TimelinePriority | null,
  ) => Promise<TimelineView>;
  timelineImportTree: (
    sessionId: string,
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean,
  ) => Promise<TimelineActionResult>;
  timelineImportFromPath: (
    sessionId: string,
    path: string,
    copy: boolean,
    shouldContinue: boolean,
  ) => Promise<TimelineActionResult>;
  timelineRemoveTree: (sessionId: string, treeId: string) => Promise<TimelineActionResult>;
}

export function createSessionTimelineActions({
  api,
  getCurrent,
  sendPrompt,
  updateTimelineView,
  removeTimelineView,
}: TimelineActionDependencies) {
  const requireSession = () => {
    const current = getCurrent();
    if (!current) throw new Error("No active session");
    return current;
  };

  const deliverActionPrompt = async (
    session: SessionLoadedState,
    prompt: string | undefined,
    notified: boolean,
  ) => {
    if (!prompt) return notified;
    try {
      await sendPrompt(prompt, {
        sessionId: session.sessionId,
        sessionPath: session.sessionPath,
        cwd: session.cwd,
      });
      return true;
    } catch {
      return false;
    }
  };

  return {
    async controlTimelineTask(action: TimelineControlAction, treeId: string, taskId?: string) {
      const session = requireSession();
      const { sessionId } = session;
      const target = {
        sessionId,
        sessionPath: session.sessionPath,
        cwd: session.cwd,
      };
      const result = await api.timelineControlTask(sessionId, action, treeId, taskId);
      updateTimelineView(sessionId, result.view);
      if (result.promptToSend) {
        try {
          await sendPrompt(result.promptToSend, target);
          if (result.annotationId) {
            updateTimelineView(
              sessionId,
              await api.timelineMarkDelivery(sessionId, result.annotationId, "accepted"),
            );
          }
        } catch (error) {
          if (result.annotationId) {
            await api
              .timelineMarkDelivery(sessionId, result.annotationId, "unknown")
              .then((view) => updateTimelineView(sessionId, view))
              .catch(() => {});
          }
          throw error;
        }
      }
    },

    async setTimelinePriority(treeId: string, taskId: string, priority: TimelinePriority | null) {
      const { sessionId } = requireSession();
      updateTimelineView(sessionId, await api.timelineSetPriority(sessionId, treeId, taskId, priority));
    },

    async annotateTimeline(id: string, target: TimelineAnnotationTarget, text: string) {
      const session = requireSession();
      const result = await api.timelineAnnotate(session.sessionId, id, target, text);
      updateTimelineView(session.sessionId, result.view);
      return {
        notified: await deliverActionPrompt(session, result.promptToSend ?? undefined, result.notified),
      };
    },

    async importTimelineTree(callId: string, content: string, copy: boolean, shouldContinue: boolean) {
      const session = requireSession();
      const result = await api.timelineImportTree(
        session.sessionId,
        callId,
        content,
        copy,
        shouldContinue,
      );
      updateTimelineView(session.sessionId, result.view);
      return {
        treeId: result.treeId,
        notified: await deliverActionPrompt(session, result.promptToSend ?? undefined, result.notified),
      };
    },

    async importTimelineFromPath(path: string, copy: boolean, shouldContinue: boolean) {
      const session = requireSession();
      const result = await api.timelineImportFromPath(session.sessionId, path, copy, shouldContinue);
      updateTimelineView(session.sessionId, result.view);
      return {
        treeId: result.treeId,
        notified: await deliverActionPrompt(session, result.promptToSend ?? undefined, result.notified),
        reused: result.reused,
      };
    },

    async removeTimelineTree(treeId: string) {
      const session = requireSession();
      const result = await api.timelineRemoveTree(session.sessionId, treeId);
      removeTimelineView(session.sessionId, treeId, result.view);
      return {
        notified: await deliverActionPrompt(session, result.promptToSend ?? undefined, result.notified),
      };
    },
  };
}

export type TimelinePluginActions = Pick<
  ReturnType<typeof createSessionTimelineActions>,
  | "controlTimelineTask"
  | "setTimelinePriority"
  | "annotateTimeline"
  | "importTimelineTree"
  | "importTimelineFromPath"
  | "removeTimelineTree"
>;
