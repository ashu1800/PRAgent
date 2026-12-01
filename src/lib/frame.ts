/**
 * Shared read → scroll → write frame phases.
 *
 * Every task queued for a frame first measures the page (`read`), then any scroll
 * write happens (`scroll`), and only afterwards do layout-invalidating writes run
 * (`write`). That ordering keeps a frame from interleaving a forced layout with
 * writes that dirty the same tree, which is what makes observers and React's
 * layout effects fight over the scroll position.
 */

export interface FrameTask {
  read?(now: number): void;
  scroll?(now: number): void;
  write?(now: number): void;
}

let queued: FrameTask[] = [];
const live = new Set<FrameTask>();
let handle = 0;

function runFrame(now: number) {
  handle = 0;
  const tasks = queued;
  queued = [];
  for (const phase of ["read", "scroll", "write"] as const) {
    for (const task of tasks) {
      if (!live.has(task)) continue;
      const run = task[phase];
      if (!run) continue;
      try {
        run(now);
      } catch (error) {
        reportError(error);
      }
      if (phase === "write") live.delete(task);
    }
  }
}

/** Queue `task` for the next frame; the returned cancel also skips its remaining phases. */
export function requestFrame(task: FrameTask): () => void {
  if (live.has(task)) throw new Error("frame: this task is already requested");
  live.add(task);
  queued.push(task);
  if (handle === 0) handle = requestAnimationFrame(runFrame);
  return () => {
    live.delete(task);
    const at = queued.indexOf(task);
    if (at !== -1) queued.splice(at, 1);
    if (queued.length === 0 && handle !== 0) {
      cancelAnimationFrame(handle);
      handle = 0;
    }
  };
}

/**
 * One read in the next frame however many times it is asked for before then, so a
 * batch of mutations costs one measurement pass instead of one per mutation.
 */
export function coalesceRead(read: (now: number) => void): {
  request(): void;
  cancel(): void;
} {
  let cancelQueued: (() => void) | null = null;
  return {
    request() {
      if (cancelQueued !== null) return;
      cancelQueued = requestFrame({
        read: (now) => {
          cancelQueued = null;
          read(now);
        },
      });
    },
    cancel() {
      if (cancelQueued === null) return;
      cancelQueued();
      cancelQueued = null;
    },
  };
}

function reportError(error: unknown) {
  console.error("frame task failed:", error);
}
