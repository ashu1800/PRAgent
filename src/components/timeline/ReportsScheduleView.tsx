import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ArrowUpRight } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { Tooltip } from "@/components/ui/Tooltip";
import {
  DEFAULT_REPORT_CADENCE,
  TIMELINE_HISTORY_MS,
  TIMELINE_MINUTE_MS,
  TimeScale,
  formatTimelineDuration,
  formatTimelinePeriod,
  minuteAt,
  reportPeriods,
  savedPeriod,
} from "@/lib/timeline";
import type { TimelineIntervalReport, TimelineView } from "@/types/ipc";

const HOUR_MS = 3_600_000;

function scaleAt(zoom: number, scales: readonly number[]): number {
  const pos = Math.max(0, Math.min(scales.length - 1, zoom));
  const lower = Math.floor(pos);
  const start = scales[lower]!;
  const end = scales[Math.ceil(pos)]!;
  return start * (end / start) ** (pos - lower);
}

function zoomFor(pixels: number, scales: readonly number[]): number {
  const upper = scales.findIndex((val) => val >= pixels);
  if (upper <= 0) return upper === 0 ? 0 : scales.length - 1;
  const low = scales[upper - 1]!;
  const high = scales[upper]!;
  return upper - 1 + Math.log(pixels / low) / Math.log(high / low);
}

export interface ScheduleState {
  zoom: number | null;
  level: number | "all" | null;
  scrollMs: number;
  anchor: number | null;
  historyReport: string | null | undefined;
}

interface ReportsScheduleViewProps {
  view: TimelineView;
  cadence: { intervalMs: number; rollupFactors: number[] };
  schedule: ScheduleState;
  now: number;
  onUpdateSchedule: (patch: Partial<ScheduleState>) => void;
  onOpenReport: (reportId: string) => void;
}

export const ReportsScheduleView: React.FC<ReportsScheduleViewProps> = ({
  view,
  cadence,
  schedule,
  now,
  onUpdateSchedule,
  onOpenReport,
}) => {
  const { locale, t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState(360);
  const fontSize = 12;

  const clock = minuteAt(now);
  const liveAnchor = view.reports.reduce(
    (latest, r) => (r.end < clock + TIMELINE_MINUTE_MS ? Math.max(latest, r.end) : latest),
    clock
  );
  const anchor = schedule.anchor ?? liveAnchor;
  const pastLiveWindow = anchor <= liveAnchor - TIMELINE_HISTORY_MS;
  const scales = useMemo(() => [2, 24, 120, 360, 1200, 3600, viewport * 60], [viewport]);

  const effectiveCadence =
    cadence.intervalMs >= TIMELINE_MINUTE_MS ? cadence : DEFAULT_REPORT_CADENCE;
  const configured = useMemo(() => reportPeriods(effectiveCadence), [effectiveCadence]);
  const spans = useMemo(() => {
    const totalLevels = view.reports.reduce(
      (cnt, r) => Math.max(cnt, r.level + 1),
      configured.length
    );
    return Array.from({ length: totalLevels }, (_, index) => {
      const saved = [...view.reports].reverse().find((r) => r.level === index);
      return configured[index] ?? (saved ? savedPeriod(saved) : undefined) ?? TIMELINE_MINUTE_MS;
    });
  }, [configured, view.reports]);

  const blocks = useMemo(
    () => [...view.reports].sort((a, b) => b.end - a.end),
    [view.reports]
  );
  const available = useMemo(
    () => blocks.filter((r) => r.end > anchor - TIMELINE_HISTORY_MS && r.start < anchor),
    [blocks, anchor]
  );
  const latest = useMemo(() => blocks.find((r) => r.end <= liveAnchor), [blocks, liveAnchor]);
  const lastReceived = view.reports.length > 0 ? view.reports[view.reports.length - 1].id : null;
  const newReports =
    schedule.historyReport !== undefined &&
    schedule.historyReport !== lastReceived &&
    lastReceived !== null;
  const historyReport = schedule.anchor === null ? lastReceived : schedule.historyReport;

  const firstLevel = Math.max(
    0,
    spans.findIndex((_, index) => available.some((r) => r.level === index))
  );
  const canCollapse = spans.length > 1;
  const level =
    schedule.level === "all" && canCollapse
      ? null
      : typeof schedule.level === "number" && schedule.level >= 0 && schedule.level < spans.length
        ? schedule.level
        : firstLevel;

  const windowFor = (
    index: number,
    target?: TimelineIntervalReport,
    at = anchor,
    near = at - schedule.scrollMs
  ) => {
    const candidates = blocks.filter(
      (r) => r.level === index && r.end > at - TIMELINE_HISTORY_MS && r.start < at
    );
    const distance = (r: TimelineIntervalReport) => Math.max(r.start - near, near - r.end, 0);
    const nearest =
      target ??
      candidates.reduce<TimelineIntervalReport | undefined>(
        (best, r) => (best === undefined || distance(r) < distance(best) ? r : best),
        undefined
      );
    const pos = candidates.findIndex((r) => r === nearest);
    const first = Math.max(0, Math.min(pos - 1, candidates.length - 3));
    const durations = candidates
      .slice(first, first + 3)
      .map((r) => r.end - r.start)
      .sort((a, b) => a - b);
    const span = spans[index] ?? TIMELINE_MINUTE_MS;
    const typical = Math.max(
      TIMELINE_MINUTE_MS,
      target === undefined
        ? (durations[Math.floor(durations.length / 2)] ?? span)
        : target.end - target.start
    );
    const fitted =
      (viewport * HOUR_MS) /
      (typical * (target === undefined ? (durations.length || 3) + 0.5 : 1.25));
    const readable =
      target === undefined
        ? 0
        : (fontSize * 8 * HOUR_MS) / Math.max(1, target.end - target.start);
    const density = Math.max(
      viewport / (TIMELINE_HISTORY_MS / HOUR_MS),
      Math.min(viewport * 60, Math.max(fitted, readable))
    );
    const nextScale = new TimeScale(at, density);
    const off = Math.max(
      0,
      Math.min(nextScale.height - viewport, nextScale.position(nearest?.end ?? at) - viewport * 0.08)
    );
    return { zoom: zoomFor(density, scales), scrollMs: at - nextScale.time(off) };
  };

  const initial =
    schedule.zoom === null
      ? windowFor(level ?? firstLevel)
      : { zoom: schedule.zoom, scrollMs: schedule.scrollMs };
  const { zoom, scrollMs } = initial;
  const pixelsPerHour = Math.max(scaleAt(zoom, scales), viewport / (TIMELINE_HISTORY_MS / HOUR_MS));
  const scale = useMemo(() => new TimeScale(anchor, pixelsPerHour), [anchor, pixelsPerHour]);
  const height = Math.max(viewport, scale.height);
  const followLatest = schedule.anchor === null && schedule.zoom !== null && schedule.scrollMs > 0;
  const position = followLatest
    ? scale.position(available[0]?.end ?? anchor) - viewport * 0.08
    : scale.position(anchor - scrollMs);
  const offset = Math.max(0, Math.min(height - viewport, position));

  const upper = scale.time(Math.max(0, offset - viewport));
  const lower = scale.time(offset + viewport * 2);
  const visibleReports = available.filter(
    (r) => r.level < spans.length && r.end >= lower && r.start <= upper
  );

  const major = scale.ticks(Math.max(0, offset - viewport), viewport * 3, fontSize * 8);
  const majorTimes = new Set(major.map((d) => d.getTime()));
  const minor = scale
    .ticks(Math.max(0, offset - viewport), viewport * 3, fontSize * 3)
    .filter(
      (tick) =>
        !majorTimes.has(tick.getTime()) &&
        major.every(
          (val) => Math.abs(scale.position(val.getTime()) - scale.position(tick.getTime())) > fontSize * 1.6
        )
    );

  const columns = `52px ${spans
    .map((_, idx) => `minmax(48px, ${idx === level ? 10 : 1}fr)`)
    .join(" ")}`;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientHeight > 0) setViewport(el.clientHeight);
    };
    measure();
    const obs = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : undefined;
    obs?.observe(el);
    return () => obs?.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (scrollRef.current && Math.abs(scrollRef.current.scrollTop - offset) > 0.5) {
      scrollRef.current.scrollTop = offset;
    }
  }, [offset]);

  useEffect(() => {
    if (schedule.zoom === null && available.length > 0) {
      onUpdateSchedule({ zoom, scrollMs });
    }
  }, [schedule.zoom, available.length, zoom, scrollMs, onUpdateSchedule]);

  const zoomAt = (value: number, pointer: number, scrollTop: number) => {
    const nextZoom = Math.max(0, Math.min(scales.length - 1, value));
    const nextScaleVal = Math.max(
      scaleAt(nextZoom, scales),
      viewport / (TIMELINE_HISTORY_MS / HOUR_MS)
    );
    const atPointer = scale.time(scrollTop + pointer);
    const nextScale = new TimeScale(anchor, nextScaleVal);
    const nextOffset = Math.max(
      0,
      Math.min(Math.max(0, nextScale.height - viewport), nextScale.position(atPointer) - pointer)
    );
    const pinned = schedule.anchor !== null || nextOffset > 0;
    onUpdateSchedule({
      zoom: nextZoom,
      anchor: pinned ? anchor : null,
      historyReport: pinned ? historyReport : undefined,
      scrollMs: anchor - nextScale.time(nextOffset),
    });
  };

  const focus = (index: number, target?: TimelineIntervalReport) => {
    const nextAnchor = target === undefined && !pastLiveWindow ? liveAnchor : anchor;
    const fitted = windowFor(index, target, nextAnchor, scale.time(offset + viewport * 0.35));
    const pinned = schedule.anchor !== null || fitted.scrollMs > 0;
    onUpdateSchedule({
      level: index,
      ...fitted,
      anchor: pinned ? nextAnchor : null,
      historyReport: pinned ? historyReport : undefined,
    });
  };

  // The handler closes over many render-scoped values (zoomAt → scale/anchor/schedule/...), so
  // keep the latest closure in a ref and bind the listener once instead of every render.
  const wheelHandlerRef = useRef<(event: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (event: WheelEvent) => {
    const el = scrollRef.current;
    if (!el) return;
    if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
    event.preventDefault();
    const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport : 1);
    zoomAt(
      zoom - Math.max(-240, Math.min(240, delta)) / 300,
      Math.max(0, Math.min(viewport, event.clientY - el.getBoundingClientRect().top)),
      el.scrollTop
    );
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => wheelHandlerRef.current(event);
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const formatTick = (ms: number) =>
    new Date(ms).toLocaleString(locale, {
      ...(new Date(ms).toDateString() !== new Date(anchor).toDateString() ||
      (viewport / pixelsPerHour) * HOUR_MS >= 86_400_000
        ? { month: "short" as const, day: "numeric" as const }
        : {}),
      ...((viewport / pixelsPerHour) * HOUR_MS >= 86_400_000
        ? {}
        : { hour: "2-digit" as const, minute: "2-digit" as const }),
    });

  return (
    <section className="flex flex-col space-y-2" aria-label={t("tl.reports")}>
      <p className="text-[10.5px] text-tx-muted">{t("tl.scrollHint")}</p>

      <div className="relative overflow-hidden rounded-[var(--ui-radius-card)] border border-[var(--ui-border-card)] bg-[var(--ui-bg-card)]">
        <div className="overflow-x-auto">
          <div style={{ minWidth: 52 + spans.length * 48 }}>
            {/* Column Headers */}
            <div
              className="grid items-center border-b border-bd-subtle bg-surface/60 px-1 py-1.5 text-[10.5px]"
              style={{ gridTemplateColumns: columns }}
            >
              <span className="px-1 font-medium text-tx-muted">{t("tl.time")}</span>
              {spans.map((span, idx) => {
                const isFocused = level === idx;
                return (
                  <Tooltip
                    key={idx}
                    content={t("tl.equalColumns")}
                    disabled={!canCollapse || !isFocused}
                    wrapperClassName="contents"
                  >
                    <button
                      type="button"
                      aria-pressed={isFocused}
                      onClick={() => {
                        if (canCollapse && isFocused) onUpdateSchedule({ level: "all" });
                        else focus(idx);
                      }}
                      className={`mx-0.5 flex items-center justify-center gap-1 rounded-md px-1.5 py-0.5 font-mono transition-colors cursor-pointer ${
                        isFocused
                          ? "bg-active font-semibold text-tx-primary"
                          : "text-tx-tertiary hover:bg-hover hover:text-tx-primary"
                      }`}
                    >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        idx === 0 ? "bg-accent" : idx === 1 ? "bg-success" : "bg-warning"
                      }`}
                    />
                    <span>{formatTimelinePeriod(span)}</span>
                    </button>
                  </Tooltip>
                );
              })}
            </div>

            {/* Vertical Reverse Time Ruler + Columns */}
            <div
              ref={scrollRef}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "+" || e.key === "=" || e.key === "-") {
                  e.preventDefault();
                  zoomAt(
                    zoom + (e.key === "-" ? -1 : 1),
                    viewport / 2,
                    e.currentTarget.scrollTop
                  );
                }
              }}
              onScroll={(e) => {
                if (Math.abs(e.currentTarget.scrollTop - offset) < 1) return;
                const nextScrollMs = anchor - scale.time(e.currentTarget.scrollTop);
                const pinned = nextScrollMs > 0 || pastLiveWindow;
                onUpdateSchedule({
                  zoom,
                  scrollMs: nextScrollMs,
                  anchor: pinned ? anchor : null,
                  historyReport: pinned ? historyReport : undefined,
                });
              }}
              className="relative h-[340px] overflow-y-auto pt-6 focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
            >
              <div className="relative w-full" style={{ height }}>
                <div className="sticky top-0 z-10 border-b border-accent/30 bg-elevated px-2 py-0.5 text-[10px] font-medium text-accent">
                  {schedule.anchor === null ? t("tl.now") : t("tl.history")} ·{" "}
                  {new Date(anchor).toLocaleString(locale, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </div>

                {minor.map((tick) => (
                  <div
                    key={`min-${tick.getTime()}`}
                    style={{ top: scale.position(tick.getTime()) }}
                    className="pointer-events-none absolute inset-x-0 border-t border-bd-subtle/40"
                  />
                ))}
                {major.map((tick) => (
                  <div
                    key={`maj-${tick.getTime()}`}
                    style={{ top: scale.position(tick.getTime()) }}
                    className="pointer-events-none absolute inset-x-0 border-t border-bd-subtle"
                  >
                    <time className="inline-block w-[50px] bg-canvas/80 px-1 font-mono text-[9.5px] text-tx-muted">
                      {formatTick(tick.getTime())}
                    </time>
                  </div>
                ))}

                <div
                  className="absolute inset-0 grid"
                  style={{ gridTemplateColumns: columns }}
                >
                  <span />
                  {spans.map((_, colIdx) => (
                    <div
                      key={colIdx}
                      className={`relative border-l border-bd-subtle/60 ${
                        level === colIdx ? "bg-surface/20" : ""
                      }`}
                    >
                      {visibleReports
                        .filter((r) => r.level === colIdx)
                        .map((report) => {
                          const [excerpt] = report.summary.progress;
                          const top = scale.position(Math.min(anchor, report.end));
                          const size = Math.max(
                            18,
                            Math.min(height, scale.position(report.start)) - top
                          );
                          const isFocusedCol = report.level === level;
                          const density = size >= 52 ? "full" : size >= 28 ? "compact" : "bar";
                          const needsFocus = !isFocusedCol;

                          return (
                            <button
                              key={report.id}
                              type="button"
                              aria-label={excerpt || t(report.source === "no-activity" ? "tl.noActivity" : "tl.reports")}
                              style={{ top, height: size }}
                              onClick={() => {
                                if (needsFocus) focus(report.level, report);
                                else onOpenReport(report.id);
                              }}
                              className={`absolute inset-x-1 overflow-hidden rounded-lg border px-1.5 text-left transition-colors cursor-pointer ${
                                density === "bar" ? "py-0.5 flex items-center" : "py-1"
                              } ${
                                report.source === "no-activity"
                                  ? "border-bd-subtle bg-surface/50 text-tx-muted"
                                  : isFocusedCol
                                    ? "border-accent/40 bg-elevated hover:border-accent"
                                    : "border-bd-subtle bg-surface/80 hover:border-bd-strong"
                              }`}
                            >
                              {density !== "bar" && (
                                <div className="flex items-center justify-between gap-1 text-[9.5px] text-tx-muted">
                                  <span className="truncate font-mono">
                                    {new Date(report.end).toLocaleTimeString(locale, {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    })}{" "}
                                    ·{" "}
                                    {report.end - report.start < 1000
                                      ? t("tl.underSecond")
                                      : formatTimelineDuration(report.end - report.start)}
                                  </span>
                                  <ArrowUpRight className="h-2.5 w-2.5 shrink-0 opacity-70" />
                                </div>
                              )}
                              <div
                                className={`${
                                  density === "bar" ? "truncate text-[10px]" : "line-clamp-2 text-[10.5px] leading-snug"
                                } text-tx-primary`}
                              >
                                {excerpt || (report.source === "no-activity" ? t("tl.noActivity") : "")}
                              </div>
                            </button>
                          );
                        })}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>

        {(schedule.anchor !== null || offset > 2) && (
          <button
            type="button"
            onClick={() => {
              scrollRef.current?.focus({ preventScroll: true });
              onUpdateSchedule({
                anchor: null,
                historyReport: undefined,
                scrollMs: 0,
                zoom,
              });
            }}
            className="absolute bottom-2.5 right-4 z-20 inline-flex items-center gap-1 rounded-full border border-bd-strong bg-elevated px-2.5 py-1 text-[11px] font-medium text-tx-primary dsw-shadow-popover hover:bg-hover cursor-pointer"
          >
            <ArrowUp className="h-3 w-3 text-accent" />
            <span>{t(newReports ? "tl.returnNowNewReports" : "tl.returnNow")}</span>
          </button>
        )}
      </div>

      {available.length === 0 && (
        <div className="rounded-xl border border-bd-subtle bg-surface/40 p-3 text-center space-y-2">
          <p className="text-[11px] text-tx-muted">{t("tl.emptyReports")}</p>
          {latest && (
            <button
              type="button"
              onClick={() => {
                onUpdateSchedule({
                  level: latest.level,
                  anchor: Math.max(latest.end, latest.start + 1),
                  historyReport,
                  scrollMs: 0,
                  zoom: null,
                });
                scrollRef.current?.focus({ preventScroll: true });
              }}
              className="rounded-lg border border-bd-strong bg-surface px-2.5 py-1 text-[11px] font-medium text-tx-primary hover:bg-hover cursor-pointer"
            >
              {t("tl.jumpToLastReport")}
            </button>
          )}
        </div>
      )}
    </section>
  );
};
