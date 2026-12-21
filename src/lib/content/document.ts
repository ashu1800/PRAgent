import type { Root } from "hast";
import { contentQueue } from "./client.ts";
import { applyMarkdownPatch } from "./tablePatch.ts";
import type { TaskOptions } from "./protocol.ts";
import { measureContent } from "./performance.ts";

export interface MarkdownSnapshot {
  source: string;
  tree: Root;
}

let nextDocumentId = 0;

// 短正文留在主线程，已有分块器会把普通长文收敛为短尾。表格、引用和公式
// 在长度相同的情况下需要处理更多节点，提前交给 Worker。
export function shouldParseInWorker(source: string, math: boolean): boolean {
  if (source.length >= 4000) return true;
  if (math && source.length >= 160) return true;
  if (source.length < 640) return false;
  return /^(?:[ \t]*(?:\||(?:[-*+]|\d+[.)])\s|>|\[[^\]\n]+\]:)|[^\n|]*\|[ \t]*:?-+:?[ \t]*\|)/m.test(source);
}

type Update = { source: string; streaming: boolean; priority: TaskOptions["priority"] };

/** 每个挂载的复杂块最多一个在途版本和一份最新输入，其余内容不排队。 */
export function createMarkdownDocument(
  publish: (snapshot: MarkdownSnapshot | null) => void,
  queue = contentQueue
) {
  const documentId = ++nextDocumentId;
  let latest: Update | undefined;
  let previous: MarkdownSnapshot | undefined;
  let revision = 0;
  let running: AbortController | undefined;
  let disposed = false;

  async function drain() {
    if (disposed || running || !latest) return;
    const { source, streaming, priority } = latest;
    latest = undefined;
    const controller = new AbortController();
    running = controller;
    const canAppend = streaming && previous && source.startsWith(previous.source);
    const request = (base: number, delta: string) => queue.request({
      kind: "markdown", input: { documentId, base, delta, streaming },
    }, { signal: controller.signal, priority });
    try {
      let reply = await (canAppend ? request(revision, source.slice(previous!.source.length)) : request(0, source));
      // 空闲释放或缓存淘汰后，完整重送这一个块。最多恢复一次。
      if (reply.kind === "markdown" && reply.result.kind === "reset" && !disposed) reply = await request(0, source);
      if (disposed || controller.signal.aborted) return;
      if (reply.kind !== "markdown" || reply.result.kind === "reset") throw new Error("Invalid Markdown revision");
      const patch = reply.result;
      const tree = patch.kind === "rows"
        ? measureContent("patch", () => applyMarkdownPatch(previous?.tree, patch))
        : patch.tree;
      previous = { source, tree };
      revision = reply.id;
      // 连续追加可先显示已经完成的前缀；替换、撤销和切换会话不能带回旧文档。
      if (isCurrent(source)) publish(previous);
    } catch {
      if (!disposed && !controller.signal.aborted) {
        measureContent("fallback", dispose);
        publish(null);
      }
    } finally {
      running = undefined;
      if (latest) void drain();
    }
  }

  function isCurrent(source: string) {
    return !latest || latest.source.startsWith(source);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    latest = previous = undefined;
    running?.abort();
    queue.release(documentId);
  }

  return {
    update(next: Update) {
      if (disposed) return;
      latest = next;
      void drain();
    },
    dispose,
  };
}
