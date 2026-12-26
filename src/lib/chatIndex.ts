import { isBackgroundJobNoticeEntry, isInternalContinuationPrompt } from "./agentHelpers.ts";
import type { TurnGroup } from "./chatTurns.ts";
import type { DisplayEntry } from "../types/ipc.ts";
import type { PairedToolResult } from "../components/chat/MessageBubble.tsx";
import type { TurnUsage } from "../components/chat/TaskTurn.tsx";

interface ChatIndex {
  source: readonly DisplayEntry[];
  turns: TurnGroup[];
  count: number;
  latestUserTurnId: string | null;
  latestAssistantId?: string;
  toolResultMap: Record<string, PairedToolResult>;
  historyResults: Record<string, PairedToolResult>;
  firstCallTurn: Record<string, number>;
  usage: Record<string, TurnUsage>;
  pending?: TurnUsage;
  model: string;
}

// 字典仅作按 ID 查找。把小批新增键放在独立层，定期合并，限制查找深度并保持旧快照不变。
function extend<T>(previous: Record<string, T>): Record<string, T> {
  let depth = 0;
  for (let layer = previous; layer; layer = Object.getPrototypeOf(layer)) depth++;
  if (depth < 32) return Object.create(previous);
  const flat = Object.create(null);
  for (const key in previous) flat[key] = previous[key];
  return flat;
}

export function indexChat(source: readonly DisplayEntry[], previous?: ChatIndex): ChatIndex {
  // 撤回、标签修改、分支切换和重新加载均可能具有相同的消息 ID，只能复用对象未变的前缀。
  if (previous && previous.source.length <= source.length && previous.source.every((e, i) => e === source[i])) {
    if (previous.source.length === source.length) return previous;
  } else {
    previous = undefined;
  }
  const index: ChatIndex = previous ? { ...previous, source, turns: previous.turns.slice() } : {
    source, turns: [], count: 0, latestUserTurnId: null,
    toolResultMap: Object.create(null), historyResults: Object.create(null), firstCallTurn: Object.create(null),
    usage: Object.create(null), model: "",
  };
  const turns = index.turns;
  let turn = turns[turns.length - 1];
  const inherited = turn;
  for (let i = previous?.source.length ?? 0; i < source.length; i++) {
    const entry = source[i];
    if (isBackgroundJobNoticeEntry(entry)) continue;
    index.count++;
    let boundary = false;
    if (entry.kind === "message") {
      const m = entry.message;
      if (m.role === "user") {
        const text = m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
        if (!isInternalContinuationPrompt(text)) {
          if (index.pending && index.latestAssistantId) {
            if (index.usage === previous?.usage) index.usage = extend(index.usage);
            index.usage[index.latestAssistantId] = index.pending;
          }
          index.pending = undefined;
          index.model = "";
          boundary = !entry.source;
          if (boundary) index.latestUserTurnId = entry.id;
        }
      } else if (m.role === "assistant") {
        // 同名调用可能跨轮重复，保留最早的轮次，迟到或覆盖的结果仍要刷新历史卡片。
        for (const part of m.content) {
          if (part.type !== "toolCall" || index.firstCallTurn[part.id] !== undefined) continue;
          if (index.firstCallTurn === previous?.firstCallTurn) index.firstCallTurn = extend(index.firstCallTurn);
          index.firstCallTurn[part.id] = Math.max(0, turns.length - 1);
        }
        index.latestAssistantId = entry.id;
        index.model = m.model || index.model;
        const u = m.usage;
        if (u || index.pending) {
          index.pending = {
            model: index.model,
            input: (index.pending?.input ?? 0) + (u?.input ?? 0),
            cacheRead: (index.pending?.cacheRead ?? 0) + (u?.cacheRead ?? 0),
            output: (index.pending?.output ?? 0) + (u?.output ?? 0),
          };
        }
      } else if (m.role === "toolResult") {
        if (index.toolResultMap === previous?.toolResultMap) index.toolResultMap = extend(index.toolResultMap);
        index.toolResultMap[m.toolCallId] = { entryId: entry.id, isError: m.isError, content: m.content, details: m.details };
        if (index.firstCallTurn[m.toolCallId] < turns.length - 1) index.historyResults = index.toolResultMap;
      }
    }
    if (!turn || boundary) {
      // 同一批写入完成后字典只读。下一批普通追加只扩展当前轮的字典。
      if (boundary) index.historyResults = index.toolResultMap;
      turn = { id: entry.id, entries: [] };
      turns.push(turn);
    } else if (turn === inherited) {
      turn = { id: turn.id, entries: turn.entries.slice() };
      turns[turns.length - 1] = turn;
    }
    turn.entries.push(entry);
  }
  return index;
}

export function visibleUsage(index: ChatIndex, running: boolean) {
  if (running || !index.pending || !index.latestAssistantId) return index.usage;
  const usage = extend(index.usage);
  usage[index.latestAssistantId] = index.pending;
  return usage;
}
