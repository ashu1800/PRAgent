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
  set: StoreSetter
): Omit<TimelineUiStoreState, "timelineUi"> {
  return {
    setTimelineUi(patch) {
      set((state) => ({ timelineUi: { ...state.timelineUi, ...patch } }));
    },

    resetTimelineUi() {
      set({ timelineUi: { ...DEFAULT_TIMELINE_UI } });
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
