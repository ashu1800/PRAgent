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

interface TurnNavItem {
  id: string;
  index: number;
  preview: string;
  reply: string;
}

const ITEM_PITCH_PX = 10;
const RAIL_PADDING_Y_PX = 6;
const REPLY_PREVIEW_MAX_CHARS = 140;
const PREVIEW_HEIGHT_PX = 100;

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

/** First assistant prose in the turn, collapsed to a single line-friendly snippet. */
function extractAssistantReplyPreview(
  content: Array<{ type: string; text?: string }>
): string {
  const raw = content
    .filter(
      (p): p is { type: "text"; text: string } =>
        p.type === "text" && typeof p.text === "string"
    )
    .map((p) => p.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!raw) return "";
  return raw.length > REPLY_PREVIEW_MAX_CHARS
    ? `${raw.slice(0, REPLY_PREVIEW_MAX_CHARS).trimEnd()}…`
    : raw;
}

export const TurnNavigator: React.FC<TurnNavigatorProps> = memo(
  ({ entries, activeTurnId, onSelectTurn }) => {
    const position = useAppStore((s) => s.experience.turnNavPosition);
    const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
    const [railScrollTop, setRailScrollTop] = useState(0);
    const [railHeight, setRailHeight] = useState(0);
    const [fitsParent, setFitsParent] = useState(true);
    const wrapperRef = useRef<HTMLDivElement>(null);
    const railRef = useRef<HTMLDivElement>(null);
    const closeTimerRef = useRef<number | null>(null);
    const { t } = useI18n();

    const userTurns = useMemo(() => {
      const out: TurnNavItem[] = [];
      let current: TurnNavItem | null = null;
      for (const e of entries) {
        if (isUserTurnBoundary(e) && e.kind === "message") {
          const clean = extractUserPromptText(e.message.content);
          current = {
            id: e.id,
            index: out.length + 1,
            preview: clean || t("turn.imageMsg"),
            reply: "",
          };
          out.push(current);
          continue;
        }
        if (!current || e.kind !== "message" || e.message.role !== "assistant") continue;
        if (!current.reply) {
          current.reply = extractAssistantReplyPreview(e.message.content);
        }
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

    // Keep the active mark inside the rail without moving it while the pointer
    // is working the rail (matches the transcript-driven activation behaviour).
    useEffect(() => {
      const rail = railRef.current;
      if (!rail || hoveredIdx !== null) return;
      const found = userTurns.findIndex((u) => u.id === activeTurnId);
      const index = found >= 0 ? found : userTurns.length - 1;
      const center = RAIL_PADDING_Y_PX + index * ITEM_PITCH_PX + ITEM_PITCH_PX / 2;
      const viewTop = rail.scrollTop;
      const viewHeight = rail.clientHeight;
      if (center >= viewTop + 16 && center <= viewTop + viewHeight - 16) return;
      rail.scrollTop = Math.max(0, Math.min(center - viewHeight / 2, rail.scrollHeight - viewHeight));
    }, [activeTurnId, userTurns, hoveredIdx]);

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
    };

    const scheduleClose = () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = window.setTimeout(() => {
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

    const foundIdx = userTurns.findIndex((u) => u.id === activeTurnId);
    const activeIdx = foundIdx >= 0 ? foundIdx : userTurns.length - 1;
    const hoveredTurn = hoveredIdx !== null ? userTurns[hoveredIdx] : null;
    // DSH pins the preview inside the rail's frame; the card keeps a fixed
    // 100px height so the clamp stays stable while the pointer moves.
    const previewCenter =
      RAIL_PADDING_Y_PX +
      (hoveredIdx ?? 0) * ITEM_PITCH_PX +
      ITEM_PITCH_PX / 2 -
      railScrollTop;
    const cardTop = Math.max(
      0,
      Math.min(
        previewCenter - PREVIEW_HEIGHT_PX / 2,
        Math.max(0, railHeight - PREVIEW_HEIGHT_PX)
      )
    );

    return (
      <div
        ref={wrapperRef}
        onMouseLeave={scheduleClose}
        onFocus={scheduleOpen}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            scheduleClose();
          }
        }}
        className={`${fitsParent ? "hidden min-[900px]:flex" : "hidden"} absolute z-20 items-start ${wrapperPosClass}`}
      >
        <div className="group/nav relative flex flex-col items-center">
          <div
            aria-hidden="true"
            className="mb-1 rounded-full bg-elevated/85 px-1.5 py-0.5 font-mono text-[9.5px] leading-none text-tx-muted tabular-nums opacity-65 transition-opacity group-hover/nav:opacity-100 border-[0.5px] border-bd-subtle"
          >
            {(hoveredIdx ?? activeIdx) + 1}/{userTurns.length}
          </div>
          <div className="relative flex items-center">
          {/* 10px-pitch tick marks with vertical fade edge mask. The rail scrolls, but its
              scrollbar is hidden: the thin ticks are the only chrome beside the messages. */}
          <div
            ref={railRef}
            data-turn-nav-rail="true"
            onScroll={() => {
              setRailScrollTop(railRef.current?.scrollTop ?? 0);
              setRailHeight(railRef.current?.clientHeight ?? 0);
            }}
            className="flex max-h-[min(56vh,420px)] flex-col overflow-y-auto overscroll-contain py-1.5 px-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_bottom,transparent_0,#000_16px,#000_calc(100%-16px),transparent_100%)]"
          >
            {userTurns.map((turn, i) => {
              const isActive =
                activeTurnId === turn.id || (!activeTurnId && i === userTurns.length - 1);
              const isHovered = hoveredIdx === i;
              return (
                <button
                  key={turn.id}
                  type="button"
                  data-turn-nav-mark={i}
                  onMouseEnter={() => {
                    scheduleOpen();
                    setHoveredIdx(i);
                    setRailHeight(railRef.current?.clientHeight ?? 0);
                  }}
                  onFocus={() => {
                    setHoveredIdx(i);
                    setRailHeight(railRef.current?.clientHeight ?? 0);
                  }}
                  onClick={(e) => {
                    e.stopPropagation();
                    jumpWithLanding(turn.id);
                  }}
                  style={{ height: `${ITEM_PITCH_PX}px` }}
                  className={`relative flex w-7 shrink-0 items-center cursor-pointer ${
                    isRight ? "justify-end" : "justify-start"
                  }`}
                  aria-label={`${t("turn.jumpTo", { index: turn.index })}: ${turn.preview}`}
                  title={turn.preview}
                >
                  <span
                    data-active={isActive ? "true" : "false"}
                    data-hovered={isHovered ? "true" : "false"}
                    className={`pragent-turn-nav-tick block h-[2px] rounded-full transition-all duration-[140ms] ease-out ${
                      isActive
                        ? "w-5 bg-accent"
                        : isHovered
                          ? "w-[18px] bg-tx-primary"
                          : "w-3 bg-bd-strong/75"
                    }`}
                  />
                </button>
              );
            })}
          </div>

          {/* Single-turn preview card, aligned to the hovered/focused tick.
              It never intercepts the pointer, so the transcript stays readable. */}
          {hoveredTurn && (
            <div
              role="tooltip"
              data-turn-nav-preview="true"
              style={{ top: `${cardTop}px` }}
              className={`pragent-turn-nav-card pragent-animate-popover pointer-events-none absolute z-30 box-border max-h-[100px] w-[300px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border-[0.5px] border-bd-strong bg-elevated/95 px-3 py-2.5 text-tx-primary backdrop-blur-sm dsw-shadow-popover ${
                isRight ? "right-full mr-2.5" : "left-full ml-2.5"
              }`}
            >
              <div className="flex items-center gap-1.5">
                <span className="pragent-turn-nav-index shrink-0 font-mono text-[10px] text-accent-ink tabular-nums">
                  #{String(hoveredTurn.index).padStart(2, "0")}
                </span>
                <p className="line-clamp-1 break-words text-[13px] font-semibold leading-snug">
                  {hoveredTurn.preview}
                </p>
              </div>
              {hoveredTurn.reply && (
                <p className="mt-1 line-clamp-3 break-words text-[12px] leading-relaxed text-tx-secondary">
                  {hoveredTurn.reply}
                </p>
              )}
            </div>
          )}
        </div>
        </div>
      </div>
    );
  }
);

TurnNavigator.displayName = "TurnNavigator";
