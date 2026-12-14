import { create } from "zustand";
import { useAppStore } from "@/stores/useAppStore";
import {
  createTimelineUiActions,
  DEFAULT_TIMELINE_UI,
  type TimelineUiStoreState,
} from "@/stores/timelineUiActions";

export type { TimelineUiState, TimelineUiStoreState } from "@/stores/timelineUiActions";

export const useTimelineUiStore = create<TimelineUiStoreState>((set) => ({
  timelineUi: { ...DEFAULT_TIMELINE_UI },
  ...createTimelineUiActions(set, (tab) => useAppStore.getState().setActiveWorkbenchTab(tab)),
}));
