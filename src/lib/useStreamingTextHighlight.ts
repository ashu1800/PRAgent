import { useEffect, useRef, type RefObject } from "react";

const REVEAL_STEP_COUNT = 8;
const REVEAL_DURATION_MS = 230;
const HIGHLIGHT_PREFIX = "pragent-reveal-";

interface RevealBatch {
  start: number;
  end: number;
  startedAt: number;
}

type HighlightRegistryApi = {
  set: (name: string, value: unknown) => void;
  delete: (name: string) => void;
};

// Shared across active streaming instances so concurrent highlights do not clobber each other.
const activeBucketsByOwner = new Map<symbol, Map<number, StaticRange[]>>();

function getHighlightApi(): {
  highlights: HighlightRegistryApi;
  HighlightCtor: new (...ranges: AbstractRange[]) => unknown;
} | null {
  if (typeof window === "undefined" || typeof CSS === "undefined") {
    return null;
  }
  const cssWithHighlights = CSS as unknown as { highlights?: HighlightRegistryApi };
  const highlightCtor = (globalThis as unknown as {
    Highlight?: new (...ranges: AbstractRange[]) => unknown;
  }).Highlight;
  if (!cssWithHighlights.highlights || typeof highlightCtor !== "function" || typeof StaticRange !== "function") {
    return null;
  }
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    return null;
  }
  return {
    highlights: cssWithHighlights.highlights,
    HighlightCtor: highlightCtor,
  };
}

function flushSharedHighlights(owner: symbol, nextBuckets: Map<number, StaticRange[]> | null) {
  const api = getHighlightApi();
  if (!api) return;

  if (nextBuckets && nextBuckets.size > 0) {
    activeBucketsByOwner.set(owner, nextBuckets);
  } else {
    activeBucketsByOwner.delete(owner);
  }

  for (let step = 0; step < REVEAL_STEP_COUNT; step += 1) {
    const merged: StaticRange[] = [];
    for (const buckets of activeBucketsByOwner.values()) {
      const list = buckets.get(step);
      if (list && list.length > 0) {
        merged.push(...list);
      }
    }
    const name = `${HIGHLIGHT_PREFIX}${step}`;
    if (merged.length > 0) {
      api.highlights.set(name, new api.HighlightCtor(...merged));
    } else {
      api.highlights.delete(name);
    }
  }
}

/**
 * Fades newly appended characters of `text` from faint to solid using Chromium's zero-DOM-churn
 * `CSS.highlights` API (`StaticRange` + 8 opacity buckets). Safely no-ops when unsupported or reduced motion is enabled.
 */
export function useStreamingTextHighlight(
  textSpanRef: RefObject<HTMLElement | null>,
  text: string,
  active: boolean
): void {
  const ownerRef = useRef<symbol | null>(null);
  if (ownerRef.current === null) {
    ownerRef.current = Symbol("reveal");
  }

  const prevLenRef = useRef(0);
  const batchesRef = useRef<RevealBatch[]>([]);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const owner = ownerRef.current!;

    if (!active || !getHighlightApi()) {
      batchesRef.current = [];
      prevLenRef.current = text.length;
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      flushSharedHighlights(owner, null);
      return;
    }

    if (text.length < prevLenRef.current) {
      batchesRef.current = [];
      prevLenRef.current = text.length;
      flushSharedHighlights(owner, null);
      return;
    }

    if (text.length > prevLenRef.current) {
      const now = performance.now();
      batchesRef.current.push({
        start: prevLenRef.current,
        end: text.length,
        startedAt: now,
      });
      prevLenRef.current = text.length;
    }

    if (batchesRef.current.length === 0 || rafRef.current !== null) {
      return;
    }

    const paintFrame = (now: number) => {
      rafRef.current = null;
      const host = textSpanRef.current;
      const textNode = host?.firstChild;

      if (!host || !textNode || textNode.nodeType !== Node.TEXT_NODE) {
        batchesRef.current = [];
        flushSharedHighlights(owner, null);
        return;
      }

      const maxLen = (textNode as Text).length;
      const nextBatches: RevealBatch[] = [];
      const buckets = new Map<number, StaticRange[]>();

      for (const batch of batchesRef.current) {
        const elapsed = now - batch.startedAt;
        if (elapsed >= REVEAL_DURATION_MS) {
          continue;
        }
        const start = Math.max(0, Math.min(batch.start, maxLen));
        const end = Math.max(start, Math.min(batch.end, maxLen));
        if (end <= start) {
          continue;
        }

        const t = Math.max(0, elapsed / REVEAL_DURATION_MS);
        const step = Math.min(REVEAL_STEP_COUNT - 1, Math.floor(t * REVEAL_STEP_COUNT));
        const range = new StaticRange({
          startContainer: textNode,
          startOffset: start,
          endContainer: textNode,
          endOffset: end,
        });
        const list = buckets.get(step);
        if (list) {
          list.push(range);
        } else {
          buckets.set(step, [range]);
        }
        nextBatches.push(batch);
      }

      batchesRef.current = nextBatches;
      flushSharedHighlights(owner, buckets);

      if (nextBatches.length > 0) {
        rafRef.current = requestAnimationFrame(paintFrame);
      }
    };

    rafRef.current = requestAnimationFrame(paintFrame);
  }, [textSpanRef, text, active]);

  useEffect(() => {
    const owner = ownerRef.current!;
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      batchesRef.current = [];
      flushSharedHighlights(owner, null);
    };
  }, []);
}
