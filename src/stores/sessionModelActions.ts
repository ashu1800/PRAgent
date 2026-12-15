import type { ThinkingLevel } from "@/types/ipc";

interface SessionModelState {
  sessionId: string;
  activeProvider: string;
  activeModelId: string;
  thinkingLevel: ThinkingLevel;
}

interface SessionModelApi {
  agentSetModel: (sessionId: string, provider: string, modelId: string) => Promise<ThinkingLevel>;
  agentSetThinking: (sessionId: string, level: ThinkingLevel) => Promise<void>;
}

interface SessionModelActionDependencies {
  api: SessionModelApi;
  getCurrent: () => SessionModelState | null;
  setCurrentModel: (
    sessionId: string,
    model: Pick<SessionModelState, "activeProvider" | "activeModelId" | "thinkingLevel">
  ) => void;
  setLastModelChoice: (provider: string, modelId: string, level: ThinkingLevel) => void;
}

export interface SessionModelActions {
  setModel: (provider: string, modelId: string) => Promise<void>;
  setThinkingLevel: (level: ThinkingLevel) => Promise<void>;
}

let modelConfigSeq = 0;

export function getSessionModelConfigSeq(): number {
  return modelConfigSeq;
}

export function createSessionModelActions({
  api,
  getCurrent,
  setCurrentModel,
  setLastModelChoice,
}: SessionModelActionDependencies): SessionModelActions {
  return {
    async setModel(provider, modelId) {
      const current = getCurrent();
      if (!current) return;
      const seq = ++modelConfigSeq;
      const thinkingLevel = await api.agentSetModel(current.sessionId, provider, modelId);
      if (seq !== modelConfigSeq || getCurrent()?.sessionId !== current.sessionId) return;
      setLastModelChoice(provider, modelId, thinkingLevel);
      setCurrentModel(current.sessionId, {
        activeProvider: provider,
        activeModelId: modelId,
        thinkingLevel,
      });
    },

    async setThinkingLevel(level) {
      const current = getCurrent();
      if (!current) return;
      const seq = ++modelConfigSeq;
      await api.agentSetThinking(current.sessionId, level);
      if (seq !== modelConfigSeq || getCurrent()?.sessionId !== current.sessionId) return;
      setLastModelChoice(current.activeProvider, current.activeModelId, level);
      setCurrentModel(current.sessionId, {
        activeProvider: current.activeProvider,
        activeModelId: current.activeModelId,
        thinkingLevel: level,
      });
    },
  };
}
