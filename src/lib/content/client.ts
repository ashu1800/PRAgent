import { reportContentTiming } from "./performance.ts";
import type {
  ContentRequest, ContentResponse, ContentTask, HighlightInput, TaskOptions,
} from "./protocol.ts";

type Job = {
  id: number;
  task: ContentTask;
  enqueued: number;
  order: () => number;
  cleanup: () => void;
  resolve: (response: ContentResponse) => void;
  reject: (error: Error) => void;
};

// 一次只投递一份工作，待处理项留在主线程，以便取消、调整顺序和合并增量。
// 同级先进先出。较早的后台请求也会排到后续可见请求之前，避免一直饥饿。
const PRIORITY_DELAY = { visible: 0, normal: 250, background: 1000 };

export function createContentQueue(
  start: () => Worker,
  { idleMs = 90_000, timeoutMs = 12_000, retryMs = 30_000 } = {}
) {
  const pending: Job[] = [];
  let worker: Worker | undefined;
  let current: Job | undefined;
  let nextId = 0;
  let wakeScheduled = false;
  let retryAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function stop() {
    clearTimeout(timer);
    if (!worker) return;
    worker.onmessage = worker.onmessageerror = worker.onerror = null;
    worker.terminate();
    worker = undefined;
  }

  function fail() {
    stop();
    retryAt = performance.now() + retryMs;
    if (current) pending.unshift(current);
    current = undefined;
    for (const job of pending.splice(0)) {
      job.cleanup();
      job.reject(new Error("Content worker unavailable"));
    }
  }

  function complete({ data }: MessageEvent<ContentResponse>) {
    const job = current;
    if (!job || data?.id !== job.id) return;
    clearTimeout(timer);
    current = undefined;
    job.cleanup();
    if (data.kind === job.task.kind) {
      reportContentTiming(data.kind === "markdown" ? "worker" : "highlight", job.enqueued);
      job.resolve(data);
    } else {
      job.reject(new Error("Content calculation failed"));
    }
    schedule();
  }

  function pump() {
    wakeScheduled = false;
    if (current) return;
    clearTimeout(timer);
    if (!pending.length) {
      if (worker) timer = setTimeout(stop, idleMs);
      return;
    }
    let first = 0;
    for (let i = 1; i < pending.length; i++) {
      if (pending[i].order() < pending[first].order()) first = i;
    }
    const [job] = pending.splice(first, 1);
    current = job;
    try {
      if (!worker) {
        worker = start();
        worker.onerror = (event) => {
          event.preventDefault();
          fail();
        };
        worker.onmessageerror = fail;
        worker.onmessage = complete;
      }
      timer = setTimeout(fail, timeoutMs);
      worker.postMessage({ ...job.task, id: job.id } satisfies ContentRequest);
    } catch {
      fail();
    }
  }

  function schedule() {
    if (current || wakeScheduled) return;
    wakeScheduled = true;
    queueMicrotask(pump);
  }

  function request(task: ContentTask, { priority = "normal", signal }: TaskOptions = {}) {
    return new Promise<ContentResponse>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason);
      if (performance.now() < retryAt) return reject(new Error("Content worker cooling down"));
      const enqueued = performance.now();
      const job: Job = {
        id: ++nextId, task, resolve, reject, enqueued,
        order: () => enqueued + PRIORITY_DELAY[typeof priority === "function" ? priority() : priority],
        cleanup: () => signal?.removeEventListener("abort", abort),
      };
      function abort() {
        const index = pending.indexOf(job);
        if (index >= 0) pending.splice(index, 1);
        // 已在 WASM 中运行的任务等回包再释放执行槽，取消的订阅者不再接收结果。
        reject(signal!.reason);
      }
      signal?.addEventListener("abort", abort, { once: true });
      pending.push(job);
      schedule();
    });
  }

  function release(documentId: number) {
    try {
      worker?.postMessage({ kind: "release", documentId } satisfies ContentRequest);
    } catch {
      fail();
    }
  }

  return { request, release, dispose: fail };
}

export const contentQueue = createContentQueue(() =>
  new Worker(new URL("./content.worker.ts", import.meta.url), { type: "module", name: "pragent-content" })
);
if (import.meta.hot) import.meta.hot.dispose(contentQueue.dispose);

export async function requestHighlight(input: HighlightInput, options: TaskOptions) {
  const reply = await contentQueue.request({ kind: "highlight", input }, options);
  if (reply.kind !== "highlight") throw new Error("Unexpected highlight response");
  return reply.result;
}
