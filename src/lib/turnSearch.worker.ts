/// <reference lib="webworker" />
import { createTurnSearchEngine, type TurnSearchWorkerRequest } from "./turnSearch";
const engine = createTurnSearchEngine();
self.onmessage = (event: MessageEvent<TurnSearchWorkerRequest>) => {
  const message = event.data;
  if (message.kind === "reset") engine.reset();
  else if (message.kind === "drop") engine.drop(message.ids);
  else if (message.kind === "turn") engine.push(message.id, message.text, message.first, message.last);
  else if (message.kind === "search") self.postMessage({ kind: "result", term: message.term, token: message.token, ids: engine.search(message.term) });
};
export {};
