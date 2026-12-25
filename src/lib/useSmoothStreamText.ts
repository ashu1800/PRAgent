import { useLayoutEffect, useRef, useState } from "react";
import { useReducedEffects } from "./useMotionEnabled";
import {
  IMMEDIATE_BACKLOG_CHARS,
  advanceSmoothCursor,
  snapSurrogateBoundary,
} from "./streamSmoothing";

// Once the stream has been quiet for a short window, showing the received text
// is more useful than continuing to animate an already finished burst.
const QUIET_FLUSH_MS = 180;
const BODY_IMMEDIATE_BACKLOG_CHARS = 32;
const BODY_LARGE_BACKLOG_CHARS = 384;

/** Pace only live text. Completed messages always show the full source immediately. */
export function useSmoothStreamText(
  target: string,
  streaming: boolean,
  paceBursts: boolean,
  initialChars = 4,
  adaptive = false,
): string {
  const reduced = useReducedEffects();
  const active = streaming && !reduced;
  const immediateBacklogChars = adaptive ? BODY_IMMEDIATE_BACKLOG_CHARS : IMMEDIATE_BACKLOG_CHARS;
  const largeBacklogChars = adaptive ? BODY_LARGE_BACKLOG_CHARS : Infinity;
  const [displayedLen, setDisplayedLen] = useState(() =>
    active && target.length < largeBacklogChars ? snapSurrogateBoundary(target, initialChars) : target.length
  );
  const cursor = useRef({
    target, paceBursts, len: displayedLen, carry: 0, receivedAt: 0, frame: null as number | null,
  }).current;

  useLayoutEffect(() => {
    // 只把已经提交的增量交给动画。新段落在绘制前清零，不能沿用上一段的长度。
    const append = target.startsWith(cursor.target);
    cursor.target = target;
    cursor.paceBursts = paceBursts;
    const backlog = append ? target.length - cursor.len : target.length;
    // 正文的小增量和大量积压都直接提交，避免渐显拖住可读的文本。
    if (!active || backlog <= immediateBacklogChars || backlog >= largeBacklogChars) {
      if (cursor.frame !== null) cancelAnimationFrame(cursor.frame);
      cursor.frame = null;
      cursor.len = target.length;
      cursor.carry = 0;
      setDisplayedLen(target.length);
      return;
    }
    if (!append) {
      cursor.len = 0;
      cursor.carry = 0;
      setDisplayedLen(0);
    }

    // 到包时更新时间，不取消正在等待的帧。高频增量也只保留一个回调。
    cursor.receivedAt = performance.now();
    if (cursor.frame !== null) return;
    let lastFrame = cursor.receivedAt;
    const tick = (now: number) => {
      const quietMs = now - cursor.receivedAt;
      if (adaptive && (quietMs >= QUIET_FLUSH_MS || cursor.target.length - cursor.len <= immediateBacklogChars)) {
        cursor.len = cursor.target.length;
        cursor.carry = 0;
        setDisplayedLen(cursor.len);
        cursor.frame = null;
        return;
      }
      const { nextLen, nextCarry } = advanceSmoothCursor(
        cursor.len, cursor.target, now - lastFrame, cursor.carry, quietMs, cursor.paceBursts
      );
      lastFrame = now;
      cursor.carry = nextCarry;
      if (nextLen !== cursor.len) {
        cursor.len = nextLen;
        setDisplayedLen(nextLen);
      }
      cursor.frame = nextLen < cursor.target.length ? requestAnimationFrame(tick) : null;
    };
    cursor.frame = requestAnimationFrame(tick);
  }, [target, active, paceBursts, adaptive, cursor, immediateBacklogChars, largeBacklogChars]);

  useLayoutEffect(() => () => {
    if (cursor.frame !== null) cancelAnimationFrame(cursor.frame);
    cursor.frame = null;
  }, [active, cursor]);

  return active ? target.slice(0, displayedLen) : target;
}
