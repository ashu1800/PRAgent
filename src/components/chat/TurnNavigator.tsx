import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAppStore } from "@/stores/useAppStore";
import { useI18n } from "@/lib/i18n";
import { extractUserPromptText } from "@/lib/agentHelpers";
import { isUserTurnBoundary } from "@/lib/chatTurns";
import type { DisplayEntry } from "@/types/ipc";

interface TurnNavigatorProps {
  entries: DisplayEntry[];
  activeTurnId: string | null;
  onSelectTurn: (entryId: string) => void;
}

const ITEM_PITCH_PX = 24;

let landingTimerId: number | null = null;
let landingTargetEl: HTMLElement | null = null;

function triggerLandingHighlight(entryId: string) {
  if (landingTimerId !== null) {
    window.clearTimeout(landingTimerId);
    landingTimerId = null;
  }
  if (landingTargetEl && landingTargetEl.isConnected) {
    landingTargetEl.removeAttribute("data-turn-nav-landed");
  }
  const el = document.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(entryId)}"]`);
  if (!el) return;
  landingTargetEl = el;
  el.setAttribute("data-turn-nav-landed", "true");
  landingTimerId = window.setTimeout(() => {
    landingTimerId = null;
    if (el.isConnected) el.removeAttribute("data-turn-nav-landed");
    if (landingTargetEl === el) landingTargetEl = null;
  }, 1400);
}

export const TurnNavigator: React.FC<TurnNavigatorProps> = memo(
  ({ entries, activeTurnId, onSelectTurn }) => {
    const position = useAppStore((s) => s.experience.turnNavPosition);
    const [directoryOpen, setDirectoryOpen] = useState(false);
    const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
    const [fitsParent, setFitsParent] = useState(true);
    const wrapperRef = useRef<HTMLDivElement>(null);
    const railRef = useRef<HTMLDivElement>(null);
    const dirRef = useRef<HTMLDivElement>(null);
    const closeTimerRef = useRef<number | null>(null);
    const { t } = useI18n();

    const userTurns = useMemo(() => {
      const out: Array<{ id: string; index: number; preview: string }> = [];
      for (const e of entries) {
        if (!isUserTurnBoundary(e) || e.kind !== "message") continue;
        const clean = extractUserPromptText(e.message.content);
        out.push({
          id: e.id,
          index: out.length + 1,
          preview: clean || t("turn.imageMsg"),
        });
      }
      return out;
    }, [entries, t]);

    const jumpWithLanding = useCallback(
      (entryId: string) => {
        onSelectTurn(entryId);
        window.requestAnimationFrame(() => triggerLandingHighlight(entryId));
      },
      [onSelectTurn]
    );

    // Alt + ArrowUp / ArrowDown turn stepping
    useEffect(() => {
      if (userTurns.length < 2) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)
        ) {
          return;
        }
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        const curIdx = userTurns.findIndex((u) => u.id === activeTurnId);
        const resolvedIdx = curIdx >= 0 ? curIdx : userTurns.length - 1;
        const nextIdx =
          e.key === "ArrowUp"
            ? Math.max(0, resolvedIdx - 1)
            : Math.min(userTurns.length - 1, resolvedIdx + 1);
        const targetTurn = userTurns[nextIdx];
        if (targetTurn) jumpWithLanding(targetTurn.id);
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }, [userTurns, activeTurnId, jumpWithLanding]);

    useEffect(() => {
      return () => {
        if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      };
    }, []);

    useEffect(() => {
      const parent = wrapperRef.current?.parentElement;
      if (!parent || typeof ResizeObserver === "undefined") return;
      const update = () => setFitsParent(parent.clientWidth >= 680);
      update();
      const ro = new ResizeObserver(update);
      ro.observe(parent);
      return () => ro.disconnect();
    }, [userTurns.length]);

    if (userTurns.length < 2) {
      return null;
    }

    const scheduleOpen = () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
      setDirectoryOpen(true);
    };

    const scheduleClose = () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = window.setTimeout(() => {
        setDirectoryOpen(false);
        setHoveredIdx(null);
      }, 140);
    };

    const isRight = position === "right-center";
    const wrapperPosClass =
      position === "left-top"
        ? "left-3 top-14"
        : position === "right-center"
          ? "right-3 top-1/2 -translate-y-1/2"
          : "left-3 top-1/2 -translate-y-1/2";

    const syncScroll = (source: HTMLDivElement | null, peer: HTMLDivElement | null) => {
      if (!source || !peer) return;
      if (Math.abs(peer.scrollTop - source.scrollTop) > 1) {
        peer.scrollTop = source.scrollTop;
      }
    };

    return (
      <div
        ref={wrapperRef}
        onMouseEnter={scheduleOpen}
        onMouseLeave={scheduleClose}
        onFocus={scheduleOpen}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            scheduleClose();
          }
        }}
        className={`${fitsParent ? "hidden min-[900px]:flex" : "hidden"} absolute z-20 items-start ${wrapperPosClass}`}
      >
        <div className="relative flex items-center">
          {/* 24px-pitch tick marks with vertical fade edge mask */}
          <div
            ref={railRef}
            onScroll={() => syncScroll(railRef.current, dirRef.current)}
            className="flex max-h-[min(56vh,360px)] flex-col overflow-y-auto py-2 px-1 [mask-image:linear-gradient(to_bottom,transparent_0,#000_14px,#000_calc(100%-14px),transparent_100%)]"
          >
            {userTurns.map((turn, i) => {
              const isActive =
                activeTurnId === turn.id || (!activeTurnId && i === userTurns.length - 1);
              const isHovered = hoveredIdx === i;
              return (
                <button
                  key={turn.id}
                  type="button"
                  onMouseEnter={() => setHoveredIdx(i)}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpWithLanding(turn.id);
                  }}
                  style={{ height: `${ITEM_PITCH_PX}px` }}
                  className={`group relative flex w-7 shrink-0 items-center cursor-pointer ${
                    isRight ? "justify-end" : "justify-start"
                  }`}
                  aria-label={`${t("turn.jumpTo", { index: turn.index })}: ${turn.preview}`}
                  title={turn.preview}
                >
                  <span
                    className={`block h-[2px] rounded-full transition-all duration-150 ${
                      isActive
                        ? "w-5 bg-tx-primary"
                        : isHovered
                          ? "w-4 bg-accent"
                          : "w-2.5 bg-bd-divider group-hover:w-4 group-hover:bg-tx-secondary"
                    }`}
                  />
                </button>
              );
            })}
          </div>

          {/* 288px aligned hover directory card */}
          {directoryOpen && (
            <div
              onMouseEnter={scheduleOpen}
              onMouseLeave={scheduleClose}
              className={`pragent-animate-popover absolute top-0 z-30 w-[288px] rounded-2xl border-[0.5px] border-bd-strong bg-elevated/95 p-1.5 backdrop-blur-sm dsw-shadow-popover ${
                isRight ? "right-full mr-1.5" : "left-full ml-1.5"
              }`}
            >
              <div
                ref={dirRef}
                onScroll={() => syncScroll(dirRef.current, railRef.current)}
                className="max-h-[min(56vh,360px)] overflow-y-auto py-1"
              >
                {userTurns.map((turn, i) => {
                  const isActive =
                    activeTurnId === turn.id || (!activeTurnId && i === userTurns.length - 1);
                  return (
                    <button
                      key={turn.id}
                      type="button"
                      onMouseEnter={() => setHoveredIdx(i)}
                      onClick={(e) => {
                        e.stopPropagation();
                        jumpWithLanding(turn.id);
                        setDirectoryOpen(false);
                      }}
                      style={{ height: `${ITEM_PITCH_PX}px` }}
                      className={`flex w-full items-center gap-2 rounded-lg px-2 text-left text-[12px] transition-colors cursor-pointer ${
                        isActive
                          ? "bg-accent-subtle text-tx-primary font-medium"
                          : hoveredIdx === i
                            ? "bg-hover text-tx-primary"
                            : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                      }`}
                    >
                      <span className="w-5 shrink-0 font-mono text-[10.5px] text-tx-muted tabular-nums">
                        #{turn.index}
                      </span>
                      <span className="truncate flex-1">{turn.preview}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }
);

TurnNavigator.displayName = "TurnNavigator";
