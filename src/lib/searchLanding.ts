import type { DisplayEntry } from "../types/ipc.ts";

export interface SearchLanding {
  sourceId: string;
  resultId?: string;
  thinkingKey?: string;
  excerpt?: string;
}

// 仅解析已选轮次。工具结果自身不渲染，必须回到发起调用的消息所在页。
export function locateSearchEntry(entries: readonly DisplayEntry[], query: string, exactId?: string): SearchLanding | undefined {
  if (exactId) return { sourceId: exactId };
  const term = query.toLowerCase();
  if (!term) return;
  const calls = new Map<string, string>();
  let argumentHit: { sourceId: string; callId: string } | undefined;
  for (const entry of entries) {
    if (entry.kind !== "message") continue;
    const msg = entry.message;
    if (msg.role === "toolResult") {
      const sourceId = calls.get(msg.toolCallId);
      if (!sourceId) continue;
      if (argumentHit?.callId === msg.toolCallId) return { sourceId, resultId: entry.id };
      for (const part of msg.content) {
        if (part.type !== "text") continue;
        const index = part.text.toLowerCase().indexOf(term);
        if (index < 0) continue;
        return { sourceId, resultId: entry.id, excerpt: part.text.slice(Math.max(0, index - 90), index + term.length + 90) };
      }
      continue;
    }
    for (const [index, part] of msg.content.entries()) {
      if (part.type === "thinking" && part.thinking.toLowerCase().includes(term)) {
        return { sourceId: entry.id, thinkingKey: `${entry.id}-${index}` };
      }
      if (part.type === "text" && part.text.toLowerCase().includes(term)) return { sourceId: entry.id };
      if (part.type !== "toolCall") continue;
      calls.set(part.id, entry.id);
      if (!argumentHit && [part.name, ...Object.values(part.arguments ?? {})].some((v) => typeof v === "string" && v.toLowerCase().includes(term))) {
        argumentHit = { sourceId: entry.id, callId: part.id };
      }
    }
  }
  return argumentHit && { sourceId: argumentHit.sourceId };
}
