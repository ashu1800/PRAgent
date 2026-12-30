import { useEffect, useMemo, useState } from "react";
import type { TurnGroup } from "@/lib/chatTurns";
import {
  createTurnSearchController,
  type TurnSearchResult,
  type TurnSearchWorkerHealth,
  type TurnSearchWorkerLike,
} from "@/lib/turnSearch";
import type { DisplayEntry } from "@/types/ipc";
import { getLoadedSessionToolText, loadSessionToolText } from "@/stores/useSessionStore";

function startWorker(): TurnSearchWorkerLike {
  const worker = new Worker(new URL("../lib/turnSearch.worker.ts", import.meta.url), { type: "module", name: "pragent-turn-search" });
  return worker as unknown as TurnSearchWorkerLike;
}

const EMPTY: TurnSearchResult = { matches: [], pending: false };
const WAITING: TurnSearchResult = { matches: [], pending: true };

// Worker 失败后由本窗口共享的健康位直接走本地索引，避免每次重开查找都再超时一次。
const workerHealth: TurnSearchWorkerHealth = { failed: false };

type MessageEntry = Extract<DisplayEntry, { kind: "message" }>;
interface HydratedEntryCache {
  sessionId: string;
  replacements: { index: number; text: string }[];
  cloned: MessageEntry;
}
const hydratedEntries = new WeakMap<MessageEntry, HydratedEntryCache>();

// 只替换确实含有延迟正文的消息，并复用未变化条目的克隆引用，供控制器增量索引复用。
function hydrate(turns: TurnGroup[], sessionId: string) {
  const missing: { id: string; index: number }[] = [];
  const groups = turns.map((turn) => {
    let entries = turn.entries;
    turn.entries.forEach((entry, pos) => {
      if (entry.kind !== "message" || entry.message.role !== "toolResult") return;
      const message = entry.message;
      if (!message.details?.lazyTextParts) return;
      const replacements: { index: number; text: string }[] = [];
      for (const key of Object.keys(message.details.lazyTextParts)) {
        const index = Number(key);
        if (!Number.isInteger(index) || message.content[index]?.type !== "text") continue;
        const text = getLoadedSessionToolText(sessionId, entry.id, index);
        if (text === undefined) missing.push({ id: entry.id, index });
        else replacements.push({ index, text });
      }
      if (!replacements.length) return;
      const cached = hydratedEntries.get(entry);
      let cloned: MessageEntry;
      if (cached && cached.sessionId === sessionId
        && cached.replacements.length === replacements.length
        && cached.replacements.every((item, i) => item.index === replacements[i].index && item.text === replacements[i].text)) {
        cloned = cached.cloned;
      } else {
        const content = message.content.slice();
        for (const { index, text } of replacements) content[index] = { type: "text", text };
        cloned = { ...entry, message: { ...message, content } };
        hydratedEntries.set(entry, { sessionId, replacements, cloned });
      }
      if (entries === turn.entries) entries = entries.slice();
      entries[pos] = cloned;
    });
    return entries === turn.entries ? turn : { ...turn, entries };
  });
  return { groups, missing };
}

export function useTurnSearch(turns: TurnGroup[], term: string, open: boolean, sessionId?: string | null) {
  const enabled = open && !!term;
  const batch = useMemo(() => enabled && sessionId ? hydrate(turns, sessionId) : { groups: turns, missing: [] },
    [enabled, turns, sessionId]);
  const [loaded, setLoaded] = useState<{ batch: typeof batch; groups: TurnGroup[] }>();
  const groups = batch.missing.length === 0 ? batch.groups : loaded?.batch === batch ? loaded.groups : null;
  useEffect(() => {
    if (!sessionId || !batch.missing.length) return;
    let active = true;
    let cursor = 0;
    const read = async () => {
      while (active && cursor < batch.missing.length) {
        const { id, index } = batch.missing[cursor++];
        // 读取失败仍可搜索原始预览，关闭查找后停止派发后续请求。
        await loadSessionToolText(sessionId, id, index).catch(() => undefined);
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, batch.missing.length) }, read)).then(() => {
      if (active) setLoaded({ batch, groups: hydrate(turns, sessionId).groups });
    });
    return () => { active = false; };
  }, [batch, sessionId, turns]);

  const request = useMemo(() => ({ groups, term, open, sessionId }), [groups, term, open, sessionId]);
  const [result, setResult] = useState<{ request: typeof request; value: TurnSearchResult }>();
  const engine = useMemo(() => {
    let current: typeof request;
    const controller = createTurnSearchController({ onChange: (value) => setResult({ request: current, value }), startWorker, workerHealth });
    return {
      update(next: typeof request) {
        current = next;
        const value = controller.update(next.groups ?? [], next.term, next.open && !!next.groups, next.sessionId ?? undefined);
        setResult({ request: next, value });
      },
      dispose: controller.dispose,
    };
  }, []);
  useEffect(() => engine.dispose, [engine]);
  useEffect(() => { engine.update(request); }, [engine, request]);
  const value = !enabled ? EMPTY : !groups || result?.request !== request ? WAITING : result.value;
  return { ...value, groups: groups ?? turns };
}
