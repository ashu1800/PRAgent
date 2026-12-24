import { useLayoutEffect, useRef, useState } from "react";
import { useReducedEffects } from "./useMotionEnabled";
import {
  IMMEDIATE_BACKLOG_CHARS,
  advanceSmoothCursor,
  snapSurrogateBoundary,
} from "./streamSmoothing";

/** Pace only live text. Completed messages always show the full source immediately. */
export function useSmoothStreamText(target: string, streaming: boolean, paceBursts: boolean, initialChars = 4): string {
  const reduced = useReducedEffects();
  const active = streaming && !reduced;
  const [displayedLen, setDisplayedLen] = useState(() =>
    active ? snapSurrogateBoundary(target, initialChars) : target.length
  );
  const cursor = useRef({
    target, paceBursts, len: displayedLen, carry: 0, receivedAt: 0, frame: null as number | null,
  }).current;

  useLayoutEffect(() => {
    // 只把已经提交的增量交给动画。新段落在绘制前清零，不能沿用上一段的长度。
    if (!active || !target.startsWith(cursor.target)) {
      cursor.len = active ? 0 : target.length;
      cursor.carry = 0;
      setDisplayedLen(cursor.len);
    }
    cursor.target = target;
    cursor.paceBursts = paceBursts;
    if (!active || cursor.len >= target.length) return;
    // 小增量直接同步提交，不等下一帧再逐字追赶。
    if (target.length - cursor.len <= IMMEDIATE_BACKLOG_CHARS) {
      cursor.len = target.length;
      cursor.carry = 0;
      setDisplayedLen(target.length);
      return;
    }

    // 到包时更新时间，不取消正在等待的帧。高频增量也只保留一个回调。
    cursor.receivedAt = performance.now();
    if (cursor.frame !== null) return;
    let lastFrame = cursor.receivedAt;
    const tick = (now: number) => {
      const { nextLen, nextCarry } = advanceSmoothCursor(
        cursor.len, cursor.target, now - lastFrame, cursor.carry, now - cursor.receivedAt, cursor.paceBursts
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
  }, [target, active, paceBursts, cursor]);

  useLayoutEffect(() => () => {
    if (cursor.frame !== null) cancelAnimationFrame(cursor.frame);
    cursor.frame = null;
  }, [active, cursor]);

  return active ? target.slice(0, displayedLen) : target;
}
