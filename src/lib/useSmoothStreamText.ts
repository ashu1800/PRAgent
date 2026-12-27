import { useLayoutEffect, useRef, useState } from "react";
import { useReducedEffects } from "./useMotionEnabled";
import {
  IMMEDIATE_BACKLOG_CHARS,
  advanceSmoothCursor,
  snapSurrogateBoundary,
  sparseBurstHorizonMs,
  updateBurstCadenceMs,
} from "./streamSmoothing";

// Once the stream has been quiet for a short window, showing the received text
// is more useful than continuing to animate an already finished burst.
const QUIET_FLUSH_MS = 180;
const ADAPTIVE_QUIET_FLUSH_MAX_CHARS = 64;
const BODY_IMMEDIATE_BACKLOG_CHARS = 32;
const BODY_LARGE_BACKLOG_CHARS = 1200;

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
    target,
    paceBursts,
    len: displayedLen,
    carry: 0,
    receivedAt: 0,
    cadenceMs: null as number | null,
    frame: null as number | null,
  }).current;

  useLayoutEffect(() => {
    // 只把已经提交的增量交给动画。新段落在绘制前清零，不能沿用上一段的长度。
    const append = target.startsWith(cursor.target);
    const changed = target !== cursor.target;
    cursor.target = target;
    cursor.paceBursts = paceBursts;
    if (changed) {
      const now = performance.now();
      if (append && cursor.receivedAt > 0) {
        cursor.cadenceMs = updateBurstCadenceMs(cursor.cadenceMs, now - cursor.receivedAt);
      } else if (!append) {
        cursor.cadenceMs = null;
      }
      cursor.receivedAt = now;
    } else if (cursor.receivedAt === 0) {
      // 首个小包会走下方早退分支，必须在早退前记录到达时间以便下一包识别稀疏脉冲间隔。
      cursor.receivedAt = performance.now();
    }
    const backlog = append ? target.length - cursor.len : target.length;
    // 正文的小增量和超大积压（整批回放/工具前后提交）直接落屏，普通脉冲大包继续平滑推进。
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

    // 到包时更新时间，不取消正在等待的帧。高频增量也只保留一个回调；仅在首次启动动画时初始化时间戳。
    if (!changed && cursor.frame === null) cursor.receivedAt = performance.now();
    if (cursor.frame !== null) return;
    let lastFrame: number | null = null;
    const tick = (now: number) => {
      const quietMs = Math.max(0, now - cursor.receivedAt);
      const remaining = cursor.target.length - cursor.len;
      // 尾部收口统一使用较小阈值，避免 40-50 字脉冲包在末尾一口气吐出 32 字。
      if (adaptive && remaining <= IMMEDIATE_BACKLOG_CHARS) {
        cursor.len = cursor.target.length;
        cursor.carry = 0;
        setDisplayedLen(cursor.len);
        cursor.frame = null;
        return;
      }
      const sparseHorizon = sparseBurstHorizonMs(cursor.cadenceMs);
      const quietFlushMs = sparseHorizon !== undefined ? Math.max(QUIET_FLUSH_MS, sparseHorizon) : QUIET_FLUSH_MS;
      // 首帧用 receivedAt 计算间隔并钳制，避免空耗掉第一帧只推进极少字符。
      const rawDt = lastFrame === null ? now - cursor.receivedAt : now - lastFrame;
      const effectiveDt = Math.min(48, Math.max(4, rawDt));
      const { nextLen, nextCarry } = advanceSmoothCursor(
        cursor.len, cursor.target, effectiveDt, cursor.carry, quietMs, cursor.paceBursts, sparseHorizon
      );
      lastFrame = now;
      cursor.carry = nextCarry;
      let resolvedLen = nextLen;
      if (adaptive && quietMs >= quietFlushMs && resolvedLen < cursor.target.length) {
        const catchUpStep = Math.min(
          ADAPTIVE_QUIET_FLUSH_MAX_CHARS,
          Math.max(24, Math.ceil(remaining * 0.35))
        );
        resolvedLen = snapSurrogateBoundary(
          cursor.target,
          Math.min(cursor.target.length, cursor.len + catchUpStep)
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
