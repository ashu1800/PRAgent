import { create } from "zustand";
import { api } from "@/lib/tauri";
import { createEmptySubagentState } from "@/stores/sessionSubagentState";
import { createSubagentActions, type SubagentStoreState } from "@/stores/subagentActions";

export type { SubagentInspectorTarget, SubagentState, SubagentStoreState } from "@/stores/subagentActions";

export const useSubagentStore = create<SubagentStoreState>((set, get) => ({
  ...createEmptySubagentState(),
  ...createSubagentActions(api)(set, get),
}));
