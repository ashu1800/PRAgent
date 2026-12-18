// Background interval report scheduler and summarization.
// Ported from src-tauri/src/agent/timeline_reports.rs and session/timeline.rs.

import {
  REPORT_STYLE,
  effectiveIntervalMs,
  effectiveReportMaxTokens,
  effectiveRollupFactors,
  effectiveSummaryPrompt,
  isEnabled,
  isReportsEnabled,
  MINUTE_MS
} from "./constants.mjs";
import {
  activeRanges,
  cloneReport,
  mergeRanges,
  newId,
  parseSummary,
  reportPeriods
} from "./timeline-core.mjs";

const REPORT_CHECK_INTERVAL_MS = 60_000;

function noActivityText(language) {
  switch (language) {
    case "zh-CN":
      return "无活动。";
    case "ja":
      return "活動はありません。";
    case "es":
      return "Sin actividad.";
    case "fr":
      return "Aucune activité.";
    case "de":
      return "Keine Aktivität.";
    case "ru":
      return "Нет активности.";
    case "pt":
      return "Sem atividade.";
    default:
      return "No activity.";
  }
}

function languageLabel(language) {
  switch (language) {
    case "en":
      return "English";
    case "zh-CN":
      return "简体中文";
    case "ja":
      return "日本語";
    case "es":
      return "Español";
    case "fr":
      return "Français";
    case "de":
      return "Deutsch";
    case "ru":
      return "Русский";
    case "pt":
      return "Português (Brasil)";
    default:
      return null;
  }
}

function resolveReportLanguage(settings, appLocale) {
  const configured = settings?.language ?? "ui";
  if (configured === "chat") return null;
  if (configured === "ui") {
    const locale = appLocale ?? "zh-CN";
    if (locale.startsWith("zh")) return "zh-CN";
    if (["ja", "es", "fr", "de", "ru", "pt"].includes(locale)) return locale;
    return "en";
  }
  return languageLabel(configured) ? configured : null;
}

function isoMs(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return String(ms);
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  return date.toISOString();
}

function nextRetryEntry(now, prev) {
  const previousFailures = prev ? prev.consecutiveFailures ?? 0 : 0;
  const failures = Math.min(previousFailures + 1, 0xffffffff);
  const shift = Math.min(Math.max(failures - 1, 0), 4);
  const delayMs = Math.min(MINUTE_MS * 2 ** shift, 15 * MINUTE_MS);
  return {
    retryAt: now + delayMs,
    consecutiveFailures: failures
  };
}

function baseStart(state, sessionCreatedMs, now) {
  if (state.toolCount === 0 && state.lastReportEnd === sessionCreatedMs) {
    return state.activity.open ?? now;
  }
  return state.lastReportEnd;
}

function baseDue(state, sessionCreatedMs, now, period) {
  const start = baseStart(state, sessionCreatedMs, now);
  let last = start;
  for (const report of state.view.reports) {
    if (report.level !== 0) continue;
    const value = Math.max(report.createdAt ?? report.end, report.end);
    if (value > last) last = value;
  }
  if (now - last < period) return false;
  return (
    state.toolCount > state.covered ||
    state.activity.olderWorkMs > 0 ||
    activeRanges(state.activity, start, now).length > 0 ||
    state.activity.open === now
  );
}

function baseEnd(state, snapshot, now) {
  if (state.toolCount === state.covered) return now;
  if (!snapshot) return null;
  if (snapshot.toolCount <= state.covered) return null;
  if (snapshot.toolCount === state.toolCount) return now;
  if (snapshot.time > state.lastReportEnd && snapshot.time <= now) {
    return snapshot.time;
  }
  return null;
}

function reportRanges(report, activity) {
  if (report.ranges != null) {
    return report.ranges.map((range) => [range[0], range[1]]);
  }
  if (report.start >= activity.start) {
    return activeRanges(activity, report.start, report.end);
  }
  return null;
}

function rollupBatch(reports, level, period, policy, now) {
  const parents = reports.filter((r) => r.level === level && r.policy === policy);
  const used = new Set();
  for (const parent of parents) {
    for (const childId of parent.children ?? []) used.add(childId);
  }
  const available = reports
    .filter(
      (r) =>
        r.level === Math.max(0, level - 1) &&
        r.policy === policy &&
        Math.max(r.createdAt ?? r.end, r.end) <= now &&
        !used.has(r.id)
    )
    .map(cloneReport)
    .sort((a, b) => a.end - b.end);

  const start =
    parents.length === 0
      ? (available[0]?.start ?? now)
      : parents.reduce(
          (max, r) => Math.max(max, Math.max(r.createdAt ?? r.end, r.end)),
          -Infinity
        );
  if (!Number.isFinite(start)) return [];
  return now - start >= period ? available : [];
}

async function summarizeReport(
  runtime,
  sessionId,
  draft,
  snapshot,
  children,
  previousSummary,
  settings,
  language
) {
  const label = language ? languageLabel(language) : null;
  const style = label
    ? `${REPORT_STYLE}\n\nAll titles, descriptions, user-facing texts must be written in ${label}.`
    : REPORT_STYLE;
  const promptList = Array.isArray(settings.levelPrompts)
    ? settings.levelPrompts
    : [];
  const extraRaw = promptList[draft.level];
  const extra =
    typeof extraRaw === "string" && extraRaw.trim().length > 0
      ? extraRaw.trim()
      : null;

  let question = `Write a Timeline report for ${isoMs(draft.start)} to ${isoMs(draft.end)}.\n`;
  if (children.length === 0) {
    question +=
      "Report changes supported by the available record for this period. Use earlier work as background.\nDo not call any tools. Output ONLY the raw JSON object.\n\n";
  } else {
    question += "Use the completed child reports as evidence for this period.\n\n";
  }
  question += `Reporting focus:\n${effectiveSummaryPrompt(settings)}`;
  if (extra) question += `\n\nLevel guidance:\n${extra}`;
  question += "\n\n";
  if (children.length === 0) {
    if (previousSummary) {
      question += `Previous summary (for comparison only):\n${JSON.stringify(previousSummary)}`;
    }
  } else {
    const childItems = children.map((child) => ({
      start: isoMs(child.start),
      end: isoMs(child.end),
      summary: child.summary
    }));
    question += `Combine these completed child reports:\n${JSON.stringify(childItems)}`;
  }

  const messages = [
    {
      role: "user",
      content: [{ type: "text", text: question }],
      timestamp: Date.now()
    }
  ];
  const maxTokens = effectiveReportMaxTokens(settings);
  const response = await runtime.host.llm.complete(sessionId, {
    purpose: "report",
    systemPrompt: style,
    messages,
    maxTokens
  });
  const text = typeof response?.text === "string" ? response.text : "";
  return parseSummary(text, language);
}

async function checkSessionReports(runtime, sessionId) {
  const settings = await runtime.getSettings();
  if (!isEnabled(settings) || !isReportsEnabled(settings)) return;

  const intervalMs = effectiveIntervalMs(settings);
  const rollupFactors = effectiveRollupFactors(settings);
  const periods = reportPeriods(intervalMs, rollupFactors);
  const policy = JSON.stringify([intervalMs, ...rollupFactors]);
  const language = resolveReportLanguage(settings, null);
  const retryMap = runtime.retryMapFor(sessionId);

  let snapshotLoaded = false;
  let cachedSnapshot = null;
  async function getSnapshot(state) {
    if (snapshotLoaded) return cachedSnapshot;
    snapshotLoaded = true;
    try {
      const res = await runtime.getSessionMessages(sessionId);
      const messages = Array.isArray(res?.messages) ? res.messages : [];
      let count = 0;
      for (const message of messages) {
        if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part && part.type === "toolCall") count++;
        }
      }
      const toolCount = Math.max(count, state?.toolCount ?? 0);
      cachedSnapshot = {
        messages,
        toolCount,
        seq: toolCount,
        time: Date.now()
      };
    } catch (error) {
      runtime.warn(
        "failed to read session messages for report:",
        error instanceof Error ? error.message : error
      );
      cachedSnapshot = null;
    }
    return cachedSnapshot;
  }

  // Level 0 report.
  let plan0 = null;
  await runtime.withSessionLock(sessionId, async () => {
    const state = await runtime.ensureState(sessionId, {
      force: true,
      includeSession: true
    });
    const now = Date.now();
    const createdAtMs = state.createdAtMs;
    const retry = retryMap.get(0);
    if (now < (retry?.retryAt ?? 0)) return;
    if (!baseDue(state, createdAtMs, now, periods[0])) return;

    const snapshot = await getSnapshot(state);
    const end = baseEnd(state, snapshot, now);
    if (end == null) return;
    const count = snapshot ? snapshot.toolCount : state.toolCount;
    const start = baseStart(state, createdAtMs, now);
    const ranges = activeRanges(state.activity, start, end);
    const older = start === state.lastReportEnd ? state.activity.olderWorkMs : 0;
    const workMs = ranges.reduce((sum, [from, to]) => sum + (to - from), older);
    const isModel = count > state.covered;
    const draft = {
      id: newId("report", null),
      level: 0,
      start,
      end,
      policy,
      children: [],
      source: isModel ? "model" : "no-activity",
      toolCount: Math.max(0, count - state.covered),
      covered: count,
      contextSeq: snapshot?.seq ?? 0,
      workMs,
      ranges,
      summary: {
        progress: [noActivityText(language)],
        uncertainties: [],
        userActions: []
      }
    };
    const previous = state.view.reports
      .slice()
      .reverse()
      .find((r) => r.level === 0 && r.end <= start);
    plan0 = {
      draft,
      isModel,
      snapshot,
      previousSummary: previous?.summary ?? null
    };
  });

  if (plan0) {
    let summary = plan0.draft.summary;
    let failure = null;
    if (plan0.isModel) {
      if (!plan0.snapshot) {
        failure = "Session messages are unavailable for the report.";
      } else {
        try {
          summary = await summarizeReport(
            runtime,
            sessionId,
            plan0.draft,
            plan0.snapshot,
            [],
            plan0.previousSummary,
            settings,
            language
          );
        } catch (error) {
          failure = error instanceof Error ? error.message : String(error);
        }
      }
    }
    await runtime.withSessionLock(sessionId, async () => {
      const state = await runtime.ensureState(sessionId);
      if (failure == null) {
        const report = { ...plan0.draft, summary, createdAt: Date.now() };
        try {
          await runtime.appendEvents(sessionId, [
            { type: "timeline_report", data: { report } }
          ]);
          retryMap.delete(0);
          await runtime.publishState(sessionId);
        } catch (error) {
          const prev = retryMap.get(0);
          retryMap.set(0, nextRetryEntry(Date.now(), prev));
          runtime.warn(
            "failed to append level 0 Timeline report:",
            error instanceof Error ? error.message : error
          );
        }
      } else {
        const prev = retryMap.get(0);
        retryMap.set(0, nextRetryEntry(Date.now(), prev));
        try {
          await runtime.appendEvents(sessionId, [
            {
              type: "timeline_failure",
              data: { reportId: plan0.draft.id, message: failure }
            }
          ]);
          await runtime.publishState(sessionId);
        } catch (error) {
          runtime.warn(
            "failed to append Timeline report failure:",
            error instanceof Error ? error.message : error
          );
        }
      }
      void state;
    });
  }

  // Rollup levels.
  for (let level = 1; level < periods.length; level++) {
    const now0 = Date.now();
    let plan = null;
    await runtime.withSessionLock(sessionId, async () => {
      const state = await runtime.ensureState(sessionId);
      const retry = retryMap.get(level);
      if (now0 < (retry?.retryAt ?? 0)) return;
      const children = rollupBatch(
        state.view.reports,
        level,
        periods[level],
        policy,
        now0
      );
      if (children.length === 0) return;
      const hasModelChild = children.some((c) => c.source === "model");
      let snapshot = null;
      if (hasModelChild) {
        snapshot = await getSnapshot(state);
        if (!snapshot) return;
      }
      const first = children[0];
      const last = children[children.length - 1];
      const childPeriod = periods[level - 1];
      let combined = [];
      let rangesOk = true;
      for (const child of children) {
        const ranges = reportRanges(child, state.activity);
        if (ranges == null) {
          rangesOk = false;
          break;
        }
        combined.push(...ranges);
      }
      const ranges = rangesOk ? mergeRanges(combined) : null;
      const draft = {
        id: newId("report", null),
        level,
        start: first.start,
        end: last.end,
        policy,
        children: children.map((c) => c.id),
        source: hasModelChild ? "model" : "no-activity",
        toolCount: children.reduce((sum, c) => sum + (c.toolCount ?? 0), 0),
        covered: last.covered,
        contextSeq: last.contextSeq,
        workMs: children.reduce(
          (sum, c) => sum + (c.workMs ?? childPeriod),
          0
        ),
        summary: {
          progress: [noActivityText(language)],
          uncertainties: [],
          userActions: []
        }
      };
      if (ranges != null) draft.ranges = ranges;
      plan = {
        draft,
        hasModelChild,
        children,
        snapshot
      };
    });
    if (!plan) continue;

    let summary = plan.draft.summary;
    let failure = null;
    if (plan.hasModelChild) {
      try {
        summary = await summarizeReport(
          runtime,
          sessionId,
          plan.draft,
          plan.snapshot,
          plan.children,
          null,
          settings,
          language
        );
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }

    let stopAfter = false;
    await runtime.withSessionLock(sessionId, async () => {
      await runtime.ensureState(sessionId);
      if (failure == null) {
        const report = { ...plan.draft, summary, createdAt: Date.now() };
        try {
          await runtime.appendEvents(sessionId, [
            { type: "timeline_report", data: { report } }
          ]);
          retryMap.delete(level);
          await runtime.publishState(sessionId);
        } catch (error) {
          const prev = retryMap.get(level);
          retryMap.set(level, nextRetryEntry(Date.now(), prev));
          runtime.warn(
            `failed to append level ${level} Timeline report:`,
            error instanceof Error ? error.message : error
          );
        }
      } else {
        const prev = retryMap.get(level);
        retryMap.set(level, nextRetryEntry(Date.now(), prev));
        try {
          await runtime.appendEvents(sessionId, [
            {
              type: "timeline_failure",
              data: { reportId: plan.draft.id, message: failure }
            }
          ]);
          await runtime.publishState(sessionId);
        } catch (error) {
          runtime.warn(
            "failed to append Timeline rollup failure:",
            error instanceof Error ? error.message : error
          );
        }
        stopAfter = true;
      }
    });
    if (stopAfter) break;
  }
}

async function runReportCycle(runtime) {
  if (runtime.reportRunning) return;
  runtime.reportRunning = true;
  try {
    const settings = await runtime.getSettings();
    if (!isEnabled(settings) || !isReportsEnabled(settings)) return;
    let sessions = [];
    try {
      const res = await runtime.host.sessions.loaded();
      sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    } catch (error) {
      runtime.warn(
        "failed to list loaded sessions for reports:",
        error instanceof Error ? error.message : error
      );
      return;
    }
    for (const entry of sessions) {
      const sessionId =
        typeof entry === "string"
          ? entry
          : typeof entry?.sessionId === "string"
            ? entry.sessionId
            : null;
      if (!sessionId) continue;
      try {
        await checkSessionReports(runtime, sessionId);
      } catch (error) {
        runtime.warn(
          `Timeline report check failed for session ${sessionId}:`,
          error instanceof Error ? error.message : error
        );
      }
    }
  } finally {
    runtime.reportRunning = false;
  }
}

export function startReportScheduler(
  runtime,
  intervalMs = REPORT_CHECK_INTERVAL_MS
) {
  runtime.reportCheckRunner = () => runReportCycle(runtime);
  const timer = setInterval(() => {
    runtime.triggerReportCheck();
  }, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  let stopped = false;
  return function stopReportScheduler() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (runtime.reportCheckRunner) runtime.reportCheckRunner = null;
  };
}

export { runReportCycle, checkSessionReports, nextRetryEntry };
