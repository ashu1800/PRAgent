import type { SubagentTreeSnapshot } from "@/types/ipc";
import {
  removeSubagentSessionState,
  setSubagentInspectorTarget,
  updateSubagentTreeState,
  type SubagentState,
} from "./sessionSubagentState.ts";

export type { SubagentInspectorTarget, SubagentState } from "./sessionSubagentState.ts";

export interface SubagentStoreState extends SubagentState {
  openSubagentInspector: (rootSessionId: string, childId: string) => void;
  closeSubagentInspector: () => void;
  updateSubagentTree: (sessionId: string, snapshot: SubagentTreeSnapshot) => void;
  removeSession: (sessionId: string) => void;
  restoreSession: (sessionId: string) => void;
  refreshSubagentTree: (sessionId: string) => Promise<SubagentTreeSnapshot | null>;
  interruptSubagent: (rootSessionId: string, childId: string) => Promise<boolean>;
  sendSubagentMessage: (rootSessionId: string, childId: string, message: string) => Promise<string>;
}

export interface SubagentApi {
  subagentListTree: (sessionId: string) => Promise<SubagentTreeSnapshot>;
  subagentInterrupt: (rootSessionId: string, childId: string) => Promise<boolean>;
  subagentSendMessage: (rootSessionId: string, childId: string, message: string) => Promise<string>;
}

type StoreSetter = (
  partial: Partial<SubagentStoreState> | ((state: SubagentStoreState) => Partial<SubagentStoreState>)
) => void;
type StoreGetter = () => SubagentStoreState;

export function createSubagentActions(subagentApi: SubagentApi) {
  let treeClock = 0;
  const treeEpoch = new Map<string, number>();
  const deletedSessions = new Set<string>();
  const bumpTreeEpoch = (sessionId: string) => {
    const epoch = ++treeClock;
    treeEpoch.set(sessionId, epoch);
    return epoch;
  };

  return (set: StoreSetter, get: StoreGetter): Omit<
    SubagentStoreState,
    "subagentTrees" | "subagentInspectorTarget"
  > => ({
    openSubagentInspector(rootSessionId, childId) {
      set((state) => setSubagentInspectorTarget(state, { rootSessionId, childId }));
    },

    closeSubagentInspector() {
      set((state) => setSubagentInspectorTarget(state, null));
    },

    updateSubagentTree(sessionId, snapshot) {
      bumpTreeEpoch(sessionId);
      bumpTreeEpoch(snapshot.rootSessionId);
      if (deletedSessions.has(sessionId) || deletedSessions.has(snapshot.rootSessionId)) return;
      set((state) => updateSubagentTreeState(state, sessionId, snapshot));
    },

    removeSession(sessionId) {
      deletedSessions.add(sessionId);
      bumpTreeEpoch(sessionId);
      set((state) => {
        for (const [key, snapshot] of Object.entries(state.subagentTrees)) {
          if (snapshot.rootSessionId === sessionId) bumpTreeEpoch(key);
        }
        return removeSubagentSessionState(state, sessionId);
      });
    },

    restoreSession(sessionId) {
      deletedSessions.delete(sessionId);
      bumpTreeEpoch(sessionId);
    },

    async refreshSubagentTree(sessionId) {
      const epoch = bumpTreeEpoch(sessionId);
      try {
        const snapshot = await subagentApi.subagentListTree(sessionId);
        if (
          deletedSessions.has(sessionId) ||
          deletedSessions.has(snapshot.rootSessionId) ||
          treeEpoch.get(sessionId) !== epoch
        ) return snapshot;
        const rootEpoch = treeEpoch.get(snapshot.rootSessionId) ?? 0;
        const canWriteRoot =
          snapshot.rootSessionId === sessionId || rootEpoch <= epoch;
        if (canWriteRoot && snapshot.rootSessionId !== sessionId) {
          treeEpoch.set(snapshot.rootSessionId, epoch);
        }
        set((state) => updateSubagentTreeState(state, sessionId, snapshot, canWriteRoot));
        return snapshot;
      } catch {
        return null;
      }
    },

    async interruptSubagent(rootSessionId, childId) {
      const interrupted = await subagentApi.subagentInterrupt(rootSessionId, childId);
      void get().refreshSubagentTree(rootSessionId);
      return interrupted;
    },

    async sendSubagentMessage(rootSessionId, childId, message) {
      const id = await subagentApi.subagentSendMessage(rootSessionId, childId, message);
      void get().refreshSubagentTree(rootSessionId);
      return id;
    },
  });
}
