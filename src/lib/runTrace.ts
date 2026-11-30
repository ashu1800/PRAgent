import type { AgentStreamEvent } from "../types/ipc";

export type TracePhase = "start" | "waiting" | "firstOutput" | "retry" | "fallback" | "model" | "tool" | "mcp" | "approval" | "question" | "compaction" | "finish";
export type TraceStatus = "completed" | "error" | "aborted" | "retry";
export interface TraceRow {
  phase: TracePhase;
  elapsedMs: number;
  durationMs?: number;
  status?: TraceStatus;
}

export function appendTraceEvent(rows: TraceRow[], event: AgentStreamEvent, elapsedMs: number): TraceRow[] {
  let phase: TracePhase;
  let status: TraceStatus | undefined;
  let durationMs: number | undefined;
  switch (event.type) {
    case "runStarted": return [{ phase: "start", elapsedMs: 0 }];
    case "messageStart": phase = "waiting"; break;
    case "textDelta":
    case "thinkingDelta":
    case "toolCallStart": {
      const waiting = rows[rows.length - 1];
      if (waiting?.phase !== "waiting") return rows;
      phase = "firstOutput";
      durationMs = Math.max(0, elapsedMs - waiting.elapsedMs);
      break;
    }
    case "messageEnd":
      phase = "model";
      status = event.stopReason === "error" || event.stopReason === "aborted" ? event.stopReason : "completed";
      durationMs = event.usage?.durationMs;
      break;
    case "retrying": phase = "retry"; status = "retry"; durationMs = event.delayMs; break;
    case "modelFallback": phase = "fallback"; break;
    case "toolExecEnd":
      phase = event.toolName.startsWith("mcp__") || ["mcp_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(event.toolName) ? "mcp" : "tool";
      status = event.isError ? "error" : "completed";
      durationMs = event.durationMs;
      break;
    case "compactionEnd": phase = "compaction"; status = event.entryId ? "completed" : "error"; break;
    case "runFinished": phase = "finish"; status = event.status; break;
    default: return rows;
  }
  if (rows.length === 0) return rows;
  return [...rows.slice(-79), { phase, elapsedMs, durationMs, status }];
}
