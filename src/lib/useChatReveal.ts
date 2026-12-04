import { useEffect, useRef } from "react";
import { isMotionReduced } from "./motion";

const STEP_COUNT = 8;
const REVEAL_DURATION_MS = 240;

/**
 * Progressive character-level fade reveal over `[data-streaming="true"]` containers
 * using the CSS Custom Highlight API (`StaticRange` + `CSS.highlights`), avoiding
 * any DOM span wrapping so Markdown/KaTeX/Shiki structures stay untouched.
 */
export function useChatReveal(
  containerRef: React.RefObject<HTMLElement | null>,
  enabled: boolean,
  active: boolean
): void {
  const revealedTextLenRef = useRef<WeakMap<Text, number>>(new WeakMap());

  useEffect(() => {
    if (
      !enabled ||
      !active ||
      isMotionReduced() ||
      typeof CSS === "undefined" ||
      !("highlights" in CSS) ||
      typeof Highlight === "undefined" ||
      typeof StaticRange === "undefined"
    ) {
      return;
    }

    const root = containerRef.current;
    if (!root) return;

    type Segment = { node: Text; start: number; end: number; bornAt: number };
    const activeSegments: Segment[] = [];
    let rafId = 0;

    const cleanupHighlights = () => {
      for (let i = 0; i < STEP_COUNT; i++) {
        CSS.highlights.delete(`dsh-reveal-${i}`);
      }
    };

    const collectNewText = () => {
      const streamingRoots = root.querySelectorAll<HTMLElement>('[data-streaming="true"]');
      const now = performance.now();
      streamingRoots.forEach((el) => {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let n = walker.nextNode();
        while (n) {
          const textNode = n as Text;
          const len = textNode.nodeValue?.length ?? 0;
          const prev = revealedTextLenRef.current.get(textNode) ?? 0;
          if (len > prev) {
            activeSegments.push({ node: textNode, start: prev, end: len, bornAt: now });
            revealedTextLenRef.current.set(textNode, len);
          } else if (len < prev) {
            revealedTextLenRef.current.set(textNode, len);
          }
          n = walker.nextNode();
        }
      });
    };

    const frame = (now: number) => {
      rafId = 0;
      const buckets: StaticRange[][] = Array.from({ length: STEP_COUNT }, () => []);
      for (let i = activeSegments.length - 1; i >= 0; i--) {
        const seg = activeSegments[i];
        if (!seg.node.isConnected || now - seg.bornAt >= REVEAL_DURATION_MS) {
          activeSegments.splice(i, 1);
          continue;
        }
        const maxLen = seg.node.nodeValue?.length ?? 0;
        const start = Math.min(seg.start, maxLen);
        const end = Math.min(seg.end, maxLen);
        if (end <= start) {
          activeSegments.splice(i, 1);
          continue;
        }

        const progress = Math.max(0, Math.min(0.999, (now - seg.bornAt) / REVEAL_DURATION_MS));
        const bucketIdx = Math.min(STEP_COUNT - 1, Math.floor(progress * STEP_COUNT));
        try {
          buckets[bucketIdx].push(
            new StaticRange({
              startContainer: seg.node,
              startOffset: start,
              endContainer: seg.node,
              endOffset: end,
            })
          );
        } catch {
          activeSegments.splice(i, 1);
        }
      }

      for (let i = 0; i < STEP_COUNT; i++) {
        const name = `dsh-reveal-${i}`;
        if (buckets[i].length > 0) {
          CSS.highlights.set(name, new Highlight(...buckets[i]));
        } else {
          CSS.highlights.delete(name);
        }
      }

      if (activeSegments.length > 0) {
        rafId = window.requestAnimationFrame(frame);
      }
    };

    const observer = new MutationObserver(() => {
      collectNewText();
      if (activeSegments.length > 0 && !rafId) {
        rafId = window.requestAnimationFrame(frame);
      }
    });

    collectNewText();
    if (activeSegments.length > 0 && !rafId) {
      rafId = window.requestAnimationFrame(frame);
    }
    observer.observe(root, { childList: true, characterData: true, subtree: true });

    return () => {
      observer.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      cleanupHighlights();
    };
  }, [containerRef, enabled, active]);
}
