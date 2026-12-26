import type { SessionLoadedState } from "../types/ipc.ts";
import { lastRetryablePromptEntry } from "./chatTurns.ts";

type Snapshot = Pick<SessionLoadedState, "linearEntries" | "loadWarnings" | "hasUnknownToolOutcomes" | "worktreeUnavailable">;
type Status = "completed" | "aborted" | "error" | null;

// 只依据活动分支保存的末尾记录判断，不从缺失的答复推断崩溃或用户操作。
export function sessionRecovery(session: Snapshot, status: Status) {
  const { linearEntries: entries, loadWarnings, hasUnknownToolOutcomes, worktreeUnavailable } = session;
  const unsafe = hasUnknownToolOutcomes || loadWarnings?.length || worktreeUnavailable;
  const retry = () => unsafe ? undefined : lastRetryablePromptEntry(entries)?.id;
  if (status === "error") return { reason: "error", retryId: retry() } as const;
  if (status === "aborted") return { reason: "aborted" } as const;
  for (let i = entries.length - 1; i >= 0; --i) {
    const entry = entries[i];
    if (entry.kind !== "message") continue;
    if (entry.source || entry.id.startsWith("pending-")) return null;
    const msg = entry.message;
    if (msg.role === "assistant") {
      if (msg.stopReason === "length") return { reason: "length" } as const;
      if (status === "completed") return null;
      if (msg.stopReason === "aborted") return { reason: "aborted" } as const;
      if (msg.stopReason === "error") return { reason: "error", retryId: retry(), detail: msg.errorMessage } as const;
      if (msg.stopReason !== "toolUse") return null;
    }
    if (status === "completed") return null;
    const retryId = retry();
    return retryId ? { reason: "unfinished", retryId } as const : null;
  }
  return null;
}
