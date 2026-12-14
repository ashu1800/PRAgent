import { create } from "zustand";
import { api } from "@/lib/tauri";
import { createSubagentActions, type SubagentStoreState } from "@/stores/subagentActions";

export type { SubagentInspectorTarget, SubagentStoreState } from "@/stores/subagentActions";

export const useSubagentStore = create<SubagentStoreState>((set, get) => ({
  subagentTrees: {},
  subagentInspectorTarget: null,
  ...createSubagentActions(api)(set, get),
}));
