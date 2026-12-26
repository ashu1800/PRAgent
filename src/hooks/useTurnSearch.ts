import { useEffect, useMemo, useState } from "react";
import type { TurnGroup } from "@/lib/chatTurns";
import { createTurnSearchController, type TurnSearchResult, type TurnSearchWorkerLike } from "@/lib/turnSearch";
import { getLoadedSessionToolText, loadSessionToolText } from "@/stores/useSessionStore";
import type { DisplayEntry, ToolResultContentPart } from "@/types/ipc";

function startWorker(): TurnSearchWorkerLike {
  const worker = new Worker(new URL("../lib/turnSearch.worker.ts", import.meta.url), { type: "module", name: "pragent-turn-search" });
  return worker as unknown as TurnSearchWorkerLike;
}

function hydrateEntry(entry: DisplayEntry, sessionId: string): { entry: DisplayEntry; pending: Promise<unknown>[] } {
  if (entry.kind !== "message" || entry.message.role !== "toolResult" || !entry.message.details?.lazyTextParts) {
    return { entry, pending: [] };
  }
  const pending: Promise<unknown>[] = [];
  let content = entry.message.content;
  for (const key of Object.keys(entry.message.details.lazyTextParts)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= content.length || content[index]?.type !== "text") continue;
    const loaded = getLoadedSessionToolText(sessionId, entry.id, index);
    if (loaded !== undefined) {
      if (content === entry.message.content) content = content.slice();
      content[index] = { type: "text", text: loaded } as ToolResultContentPart;
    } else {
      pending.push(loadSessionToolText(sessionId, entry.id, index));
    }
  }
  if (content === entry.message.content) return { entry, pending };
  return { entry: { ...entry, message: { ...entry.message, content } }, pending };
}

export function useTurnSearch(
  turns: TurnGroup[],
  term: string,
  open: boolean,
  sessionId: string | null | undefined,
): { matches: string[]; pending: boolean } {
  const [result, setResult] = useState<TurnSearchResult>({ matches: [], pending: false });
  const [hydrationVersion, setHydrationVersion] = useState(0);
  const controller = useMemo(() => createTurnSearchController({ onChange: setResult, startWorker }), []);
  const hydratedTurns = useMemo(() => {
    if (!open || !sessionId) return turns;
    return turns.map((turn) => ({
      ...turn,
      entries: turn.entries.map((entry) => hydrateEntry(entry, sessionId).entry),
    }));
  }, [turns, open, sessionId, hydrationVersion]);

  useEffect(() => {
    if (!open || !sessionId) return;
    let active = true;
    const requests: Promise<unknown>[] = [];
    for (const turn of turns) {
      for (const entry of turn.entries) {
        if (entry.kind !== "message" || entry.message.role !== "toolResult" || !entry.message.details?.lazyTextParts) continue;
        for (const key of Object.keys(entry.message.details.lazyTextParts)) {
          const index = Number(key);
          if (!Number.isInteger(index) || index < 0 || index >= entry.message.content.length || entry.message.content[index]?.type !== "text") continue;
          if (getLoadedSessionToolText(sessionId, entry.id, index) === undefined) {
            requests.push(loadSessionToolText(sessionId, entry.id, index));
          }
        }
      }
    }
    if (requests.length > 0) {
      void Promise.allSettled(requests).then(() => {
        if (active) setHydrationVersion((version) => version + 1);
      });
    }
    return () => { active = false; };
  }, [turns, open, sessionId]);

  useEffect(() => () => controller.dispose(), [controller]);
  useEffect(() => {
    const next = controller.update(hydratedTurns, term, open, sessionId ?? undefined);
    setResult(next);
  }, [controller, hydratedTurns, term, open, sessionId]);
  return result;
}
