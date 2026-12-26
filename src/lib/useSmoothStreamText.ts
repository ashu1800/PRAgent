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
    let lastFrame: number | null = null;
    const tick = (now: number) => {
      if (lastFrame === null) lastFrame = now;
      const quietMs = Math.max(0, now - cursor.receivedAt);
      const remaining = cursor.target.length - cursor.len;
      if (adaptive && remaining <= immediateBacklogChars) {
        cursor.len = cursor.target.length;
        cursor.carry = 0;
        setDisplayedLen(cursor.len);
        cursor.frame = null;
        return;
      }
      // Taper adaptive catch-up after quietMs instead of hard-dumping hundreds of chars in one frame.
      const effectiveDt = Math.max(4, now - lastFrame);
      const { nextLen, nextCarry } = advanceSmoothCursor(
        cursor.len, cursor.target, effectiveDt, cursor.carry, quietMs, cursor.paceBursts
      );
      lastFrame = now;
      cursor.carry = nextCarry;
      let resolvedLen = nextLen;
      if (adaptive && quietMs >= QUIET_FLUSH_MS && resolvedLen < cursor.target.length) {
        resolvedLen = snapSurrogateBoundary(
          cursor.target,
          Math.min(cursor.target.length, cursor.len + Math.max(24, Math.ceil(remaining * 0.45)))
        );
      }
      if (resolvedLen !== cursor.len) {
        cursor.len = resolvedLen;
        setDisplayedLen(resolvedLen);
      }
      cursor.frame = resolvedLen < cursor.target.length ? requestAnimationFrame(tick) : null;
    };
    cursor.frame = requestAnimationFrame(tick);
  }, [target, active, paceBursts, adaptive, cursor, immediateBacklogChars, largeBacklogChars]);

  useLayoutEffect(() => () => {
    if (cursor.frame !== null) cancelAnimationFrame(cursor.frame);
    cursor.frame = null;
  }, [active, cursor]);

  return active ? target.slice(0, displayedLen) : target;
}
