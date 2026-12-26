import { useEffect } from "react";
import { durations } from "./motionTokens";

const STEP_COUNT = 12;
const REVEAL_DURATION_MS = durations.standard;
const STREAMING = '[data-streaming="true"]';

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
  useEffect(() => {
    if (
      !enabled ||
      !active ||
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
    const lastBucketState = new Array<string>(STEP_COUNT).fill("");
    let rafId = 0;

    const cleanupHighlights = () => {
      for (let i = 0; i < STEP_COUNT; i++) {
        CSS.highlights.delete(`dsh-reveal-${i}`);
        lastBucketState[i] = "";
      }
    };

    const lengths = new WeakMap<Text, number>();
    const visit = (node: Node, bornAt?: number) => {
      const collect = (text: Text) => {
        const previous = lengths.get(text) ?? 0;
        if (text.length === previous) return;
        lengths.set(text, text.length);
        if (bornAt !== undefined && text.length > previous) {
          activeSegments.push({ node: text, start: previous, end: text.length, bornAt });
        }
      };
      if (node instanceof Text) return collect(node);
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) collect(text as Text);
    };

    const frame = (now: number) => {
      rafId = 0;
      const buckets: StaticRange[][] = Array.from({ length: STEP_COUNT }, () => []);
      const bucketKeys: string[] = Array.from({ length: STEP_COUNT }, () => "");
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
          bucketKeys[bucketIdx] += `${i}:${start}:${end};`;
        } catch {
          activeSegments.splice(i, 1);
        }
      }

      for (let i = 0; i < STEP_COUNT; i++) {
        const name = `dsh-reveal-${i}`;
        if (bucketKeys[i] === lastBucketState[i]) continue;
        lastBucketState[i] = bucketKeys[i];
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

    // 高频增量只看变更节点。相邻的历史消息、工具卡和思考区不参与逐字遍历。
    const observer = new MutationObserver((records) => {
      const now = performance.now();
      for (const record of records) {
        if (record.type === "characterData") {
          if (record.target.parentElement?.closest(STREAMING)) visit(record.target, now);
          continue;
        }
        if (record.type === "attributes") {
          if ((record.target as Element).matches(STREAMING)) visit(record.target, now);
          continue;
        }
        if (!record.addedNodes.length) continue;
        const streaming = (record.target as Element).closest(STREAMING);
        for (const node of record.addedNodes) {
          if (streaming) visit(node, now);
          else if (node instanceof Element) {
            if (node.matches(STREAMING)) visit(node, now);
            else node.querySelectorAll(STREAMING).forEach((el) => visit(el, now));
          }
        }
      }
      if (activeSegments.length > 0 && !rafId) rafId = window.requestAnimationFrame(frame);
    });

    const stop = () => {
      observer.disconnect();
      if (rafId) window.cancelAnimationFrame(rafId);
      rafId = 0;
      activeSegments.length = 0;
      cleanupHighlights();
    };
    const syncVisibility = () => {
      if (document.hidden) return stop();
      // 恢复窗口或重启动效时，已读文字直接保留，只渐显之后收到的增量。
      root.querySelectorAll(STREAMING).forEach((el) => visit(el));
      observer.observe(root, { childList: true, characterData: true, subtree: true, attributeFilter: ["data-streaming"] });
    };
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => {
      document.removeEventListener("visibilitychange", syncVisibility);
      stop();
    };
  }, [containerRef, enabled, active]);
}
