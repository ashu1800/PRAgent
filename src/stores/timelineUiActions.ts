import { TIMELINE_TOOL_TAB_ID } from "../lib/plugins.ts";

export interface TimelineUiState {
  treeId: string | null;
  tab: "tasks" | "reports";
  detail:
    | { kind: "task"; tree: string; task: string }
    | { kind: "report"; report: string }
    | null;
  collapsed: Record<string, string[]>;
  historyOpen: boolean;
}

export interface TimelineUiStoreState {
  timelineUi: TimelineUiState;
  setTimelineUi: (patch: Partial<TimelineUiState>) => void;
  resetTimelineUi: () => void;
  openTimelineTask: (treeId: string, taskId?: string) => void;
  removeTimelineTree: (treeId: string) => void;
}

export const DEFAULT_TIMELINE_UI: TimelineUiState = {
  treeId: null,
  tab: "tasks",
  detail: null,
  collapsed: {},
  historyOpen: false,
};

type StoreSetter = (
  partial: Partial<TimelineUiStoreState> | ((state: TimelineUiStoreState) => Partial<TimelineUiStoreState>)
) => void;
export function createTimelineUiActions(
  set: StoreSetter,
  setActiveMainView: (view: typeof TIMELINE_TOOL_TAB_ID) => void
): Omit<TimelineUiStoreState, "timelineUi"> {
  return {
    setTimelineUi(patch) {
      set((state) => ({ timelineUi: { ...state.timelineUi, ...patch } }));
    },

    resetTimelineUi() {
      set({ timelineUi: { ...DEFAULT_TIMELINE_UI } });
    },

    openTimelineTask(treeId, taskId) {
      set((state) => ({
        timelineUi: {
          ...state.timelineUi,
          treeId,
          tab: "tasks",
          detail: taskId ? { kind: "task", tree: treeId, task: taskId } : null,
        },
      }));
      setActiveMainView(TIMELINE_TOOL_TAB_ID);
    },

    removeTimelineTree(treeId) {
      set((state) => ({
        timelineUi: {
          ...state.timelineUi,
          treeId: state.timelineUi.treeId === treeId ? null : state.timelineUi.treeId,
          detail:
            state.timelineUi.detail?.kind === "task" &&
            state.timelineUi.detail.tree === treeId
              ? null
              : state.timelineUi.detail,
        },
      }));
    },
  };
}
