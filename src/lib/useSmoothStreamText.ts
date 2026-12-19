import { useEffect, useRef, useState } from "react";
import { advanceSmoothCursor } from "./streamSmoothing";

function snapSurrogateBoundary(str: string, len: number): number {
  const clamped = Math.max(0, Math.min(str.length, len));
  if (clamped > 0 && clamped < str.length) {
    const code = str.charCodeAt(clamped - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      return clamped + 1;
    }
  }
  return clamped;
}

/**
 * Smoothly paces incoming streaming text at display refresh cadence while `active` is true.
 * Immediately returns the full `target` string once streaming finishes.
 */
export function useSmoothStreamText(target: string, active: boolean, initialChars = 4): string {
  const [displayedLen, setDisplayedLen] = useState<number>(() =>
    active ? snapSurrogateBoundary(target, initialChars) : target.length
  );

  const targetRef = useRef(target);
  const activeRef = useRef(active);
  const prevTargetRef = useRef(target);
  const displayedLenRef = useRef(displayedLen);
  const carryRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const lastFrameRef = useRef<number>(0);
  const lastChunkAtRef = useRef(0);

  targetRef.current = target;
  activeRef.current = active;

  // Reset cursor cleanly if the target string restarted or shrunk. The state must be
  // reset in the same render (React's "adjust state during render" pattern): resetting
  // only the ref let the first frame of a new segment slice with the old length,
  // flashing a chunk of text before snapping back.
  let renderLen = displayedLen;
  if (
    target.length < prevTargetRef.current.length ||
    (prevTargetRef.current.length > 0 &&
      target.length > 0 &&
      !target.startsWith(prevTargetRef.current))
  ) {
    const resetLen = active ? 0 : target.length;
    displayedLenRef.current = resetLen;
    carryRef.current = 0;
    renderLen = resetLen;
    if (displayedLen !== resetLen) setDisplayedLen(resetLen);
  }
  prevTargetRef.current = target;

  useEffect(() => {
    if (!active) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      displayedLenRef.current = target.length;
      carryRef.current = 0;
      setDisplayedLen(target.length);
      return;
    }

    if (displayedLenRef.current > target.length) {
      displayedLenRef.current = 0;
      carryRef.current = 0;
      setDisplayedLen(0);
    }

    if (displayedLenRef.current >= target.length) {
      return;
    }

    lastChunkAtRef.current = performance.now();
    if (rafRef.current !== null) {
      return;
    }

    lastFrameRef.current = lastChunkAtRef.current;

    const tick = (now: number) => {
      if (!activeRef.current) {
        rafRef.current = null;
        return;
      }
      const curTarget = targetRef.current;
      const dtMs = now - lastFrameRef.current;
      lastFrameRef.current = now;

      const { nextLen, nextCarry } = advanceSmoothCursor(
        displayedLenRef.current,
        curTarget,
        dtMs,
        carryRef.current,
        now - lastChunkAtRef.current
      );
      carryRef.current = nextCarry;

      if (nextLen !== displayedLenRef.current) {
        displayedLenRef.current = nextLen;
        setDisplayedLen(nextLen);
      }

      if (nextLen < curTarget.length) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
      }
    };

    rafRef.current = requestAnimationFrame(tick);
  }, [target, active]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, []);

  if (!active) return target;
  return target.slice(0, renderLen);
}
