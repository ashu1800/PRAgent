import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compactDiffFileLabels,
  computeCacheHitRatePct,
  computeSessionMetrics,
  deriveFallbackSessionTitle,
  expandPromptTemplateSinglePass,
  extractPartialToolArgs,
  extractThinkingPreview,
  extractUserPromptText,
  filterScopedModels,
  formatCacheHitRate,
  formatElapsedDuration,
  formatThinkingDuration,
  formatTtftDuration,
  isBackgroundJobNotice,
  isGoalContinuePrompt,
  isInternalContinuationPrompt,
  nextPermissionPolicy,
  normalizePermissionPolicy,
  normalizeWorkspacePathKey,
  reorderWorkspaceOrder,
  sortWorkspaceGroups,
  toRelativeDisplayPath,
} from "../src/lib/agentHelpers.ts";
import { groupEntriesIntoTurns, mergePendingEntries, summarizeTurnDiff, windowTurnGroups } from "../src/lib/chatTurns.ts";
import { isToolSummaryError, planProcessSegments } from "../src/lib/processSegments.ts";
import { applyContextUsage, getContextBreakdown } from "../src/lib/contextStats.ts";
import { isPresetAvailable, modelThinkingLevels, resolveThinkingLevel } from "../src/lib/modelPresets.ts";
import { appendTraceEvent } from "../src/lib/runTrace.ts";
import { teamBlockers, updateTaskAttention, type TaskReminderItem } from "../src/lib/taskReminders.ts";
import { advanceSmoothCursor } from "../src/lib/streamSmoothing.ts";
import { splitStreamingMarkdownBlocks } from "../src/lib/markdownBlocks.ts";
import { resolveProviderIconKey } from "../src/lib/providerBrand.ts";
import { wheelTargetsNestedScroller } from "../src/lib/scroll.ts";
import {
  canFitSessionPanel,
  DEFAULT_SESSION_PANEL_WIDTH,
  MIN_CHAT_WIDTH_FOR_SESSION_PANEL,
} from "../src/lib/layout.ts";

import {
  extractFileName,
  getFileTypeTone,
  isLocalFileHref,
  isProbableInlineFileCode,
  parseFileHrefPath,
  fileLineRange,
  stripFileLocationSuffix,
} from "../src/lib/filePresentation.ts";
import {
  buildHeatmapGrid,
  buildModelChartData,
  buildTokenBreakdownItems,
  formatUsageTokens,
} from "../src/lib/usageStats.ts";
import {
  TimeScale,
  buildCheckpointExport,
  formatProgress,
  latestControl,
  measureAll,
  parseCheckpointPreview,
  pendingControl,
  prioritiesOf,
  reportPeriods,
  validReportPeriods,
} from "../src/lib/timeline.ts";
import type { ResolvedModel, TimelineAnnotation, TimelineTask, TimelineTree } from "../src/types/ipc.ts";
import { applyGithubAlertsAst, parseAlertMarker, type MdastNode } from "../src/lib/markdownAlerts.ts";
import { calculateTokenCostUsd, formatUsd, lookupBuiltinModelCost } from "../src/lib/modelPricing.ts";
import {
  bumpCargoTomlVersion,
  bumpJsonVersion,
  computeNextVersion,
  parseReleaseArgs,
} from "../scripts/release.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

it("does not count normal nonzero command exits as tool summary errors", () => {
  const bashError = { toolName: "bash", status: "error" };
  assert.equal(isToolSummaryError({ ...bashError, details: { exitCode: 1 } }), false);
  assert.equal(isToolSummaryError({ ...bashError, details: { exitCode: 2, jobId: "job-1", status: "finished" } }), false);
  assert.equal(isToolSummaryError({ ...bashError, status: "done", details: { exitCode: 0 } }), false);
});

it("keeps real tool errors and abnormal command termination in the summary", () => {
  const bashError = { toolName: "bash", status: "error" };
  assert.equal(isToolSummaryError(bashError), true);
  for (const details of [
    { exitCode: null }, { exitCode: 0 }, { exitCode: 124, timedOut: true },
    { exitCode: 130, aborted: true }, { exitCode: 130, cancelled: true },
    { exitCode: 143, signal: 15 }, { exitCode: 124, status: "timed_out" },
  ]) {
    assert.equal(isToolSummaryError({ ...bashError, details }), true);
  }
  assert.equal(isToolSummaryError({ toolName: "read", status: "error", details: { exitCode: 1 } }), true);
});

it("only offers model presets for exact catalog entries with supported reasoning levels", () => {
  const model: ResolvedModel = {
    id: "model/one", provider: "local", name: "Model", api: "openai-completions",
    baseUrl: "https://example.invalid", contextWindow: 32_000, maxTokens: 4096,
    reasoning: true, supportsImage: false, headers: {},
    reasoningLevels: [{ level: "Max", apiValue: "high" }],
  };
  const bothModel: ResolvedModel = {
    ...model,
    id: "model/both",
    reasoningLevels: [
      { level: "xhigh", apiValue: "xhigh" },
      { level: "max", apiValue: "max" },
    ],
  };
  const defaultModel: ResolvedModel = { ...model, id: "model/default", reasoningLevels: [] };
  const preset = { provider: "local", modelId: "model/one", thinkingLevel: "max" as const };
  assert.deepEqual(modelThinkingLevels(model), ["off", "max"]);
  assert.deepEqual(modelThinkingLevels(bothModel), ["off", "xhigh", "max"]);
  assert.deepEqual(modelThinkingLevels(defaultModel), ["off", "minimal", "low", "medium", "high", "xhigh"]);
  assert.equal(resolveThinkingLevel("max", ["off", "xhigh"]), "xhigh");
  assert.equal(resolveThinkingLevel("xhigh", ["off", "max"]), "max");
  assert.equal(resolveThinkingLevel("max", ["off", "xhigh", "max"]), "max");
  assert.equal(resolveThinkingLevel("xhigh", ["off", "xhigh", "max"]), "xhigh");
  assert.equal(isPresetAvailable([model], preset), true);
  assert.equal(isPresetAvailable([model], { ...preset, thinkingLevel: "xhigh" }), true);
  assert.equal(isPresetAvailable([model], { ...preset, provider: "other" }), false);
  assert.equal(isPresetAvailable([model], { ...preset, modelId: "deleted" }), false);
  assert.equal(isPresetAvailable([model], { ...preset, thinkingLevel: "low" }), false);
  assert.equal(isPresetAvailable([{ ...model, reasoning: false }], preset), false);
});

describe("processSegments", () => {
  const msg = (id: string, role: string, content: unknown[]) =>
    ({
      kind: "message",
      id,
      timestamp: new Date().toISOString(),
      message:
        role === "toolResult"
          ? { role, toolCallId: "x", toolName: "read", content: [], isError: false, timestamp: 1 }
          : { role, content, timestamp: 1 },
    }) as any;
  const text = (t: string) => ({ type: "text", text: t });
  const think = (t: string) => ({ type: "thinking", thinking: t });
  const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });
  const entries = [
    msg("u1", "user", [text("task")]),
    msg("a1", "assistant", [text("intro"), think("t1"), call("c1")]),
    msg("r1", "toolResult", []),
    msg("a2", "assistant", [think("t2"), call("c2")]),
    msg("a3", "assistant", [think("t3"), text("mid"), think(" "), call("c3")]),
    msg("a4", "assistant", [text("end")]),
  ];

  it("merges all thinking and tool calls between two texts across messages", () => {
    const { byEntry: plan, absorbed } = planProcessSegments(entries, true);
    assert.deepEqual([...absorbed], ["a2"]);
    const seg = plan.get("a1")?.get(1);
    assert.ok(seg);
    assert.deepEqual(
      seg.refs.map((r) => `${r.entryId}:${r.partIdx}`),
      ["a1:1", "a1:2", "a2:0", "a2:1", "a3:0"]
    );
    assert.equal(plan.get("a2")?.get(0), null);
    assert.equal(plan.get("a3")?.get(0), null);
    // A lone call (blank thinking ignored) keeps its native rendering.
    assert.equal(plan.get("a3")?.has(3), false);
  });

  it("skips hidden thinking when merging", () => {
    const { byEntry: plan, absorbed } = planProcessSegments(entries, false);
    assert.deepEqual([...absorbed], ["a2"]);
    assert.deepEqual(
      plan.get("a1")?.get(2)?.refs.map((r) => r.entryId),
      ["a1", "a2"]
    );
    assert.equal(plan.get("a1")?.has(1), false);
    assert.equal(plan.has("a3"), false);
  });
});

describe("redacted run trace", () => {
  it("keeps timing and stage without retaining payload strings", () => {
    const start = appendTraceEvent([], { type: "runStarted", runId: "private-run", sessionId: "private-session" }, 0);
    const waiting = appendTraceEvent(start, { type: "messageStart", entryId: "private-entry", role: "assistant" }, 10);
    const first = appendTraceEvent(waiting, { type: "textDelta", contentIndex: 0, delta: "private-content" }, 28);
    assert.deepEqual(first[2], { phase: "firstOutput", elapsedMs: 28, durationMs: 18, status: undefined });
    assert.equal(appendTraceEvent(first, { type: "textDelta", contentIndex: 0, delta: "private-content" }, 29), first);
    const failed = appendTraceEvent(first, { type: "toolExecEnd", toolCallId: "private-tool", toolName: "mcp__private_account", durationMs: 2, isError: true, result: { content: [{ type: "text", text: "private-output" }] } }, 30);
    const finished = appendTraceEvent(failed, { type: "runFinished", status: "error", runId: "private-run", sessionId: "private-session", error: "private-error" }, 31);
    assert.deepEqual(finished.map(({ phase }) => phase), ["start", "waiting", "firstOutput", "mcp", "finish"]);
    assert.doesNotMatch(JSON.stringify(finished), /private/);
  });
});

it("task reminders deduplicate stable incidents and remove only the resolved category", () => {
  const blocker: TaskReminderItem = { target: { kind: "timeline", treeId: "plan", taskId: "test", createdAt: 1 }, title: "Blocked" };
  const approval: TaskReminderItem = { target: { kind: "approval", id: "request" } };
  const state = updateTaskAttention({}, "first", "first.jsonl", ["timeline", "approval"], [blocker, approval, approval]);
  assert.equal(state.first.items.length, 2);
  assert.equal(updateTaskAttention(state, "first", "first.jsonl", ["approval"], [approval]), state);
  const other = updateTaskAttention(state, "second", "second.jsonl", ["approval"], [approval]);
  const cleared = updateTaskAttention(other, "first", "first.jsonl", ["approval"], []);
  assert.deepEqual(cleared.first.items, [blocker]);
  assert.deepEqual(cleared.second.items, [approval]);
  assert.equal(updateTaskAttention(cleared, "first", "first.jsonl", ["timeline"], []).first, undefined);
});

it("does not mistake an assigned Team task for a dependency blocker", () => {
  const pending = { id: "dependent", revision: 1, subject: "Assigned", description: "", status: "pending" as const,
    ownerId: "member", ready: false, blockedBy: ["upstream"], writeScopes: [], writeScopeWarnings: [] };
  const upstream = { ...pending, id: "upstream", status: "completed" as const, blockedBy: [] };
  assert.deepEqual(teamBlockers({ enabled: true, tasks: [pending, upstream] }), []);
  assert.equal(teamBlockers({ enabled: true, tasks: [pending] }).length, 1);
});

describe("windowTurnGroups", () => {
  const g = (id: string, n: number) => ({ id, entries: Array.from({ length: n }, () => ({}) as never) });
  it("keeps whole newest turns and reports the hidden entry count", () => {
    const groups = [g("a", 5), g("b", 4), g("c", 3)];
    const r = windowTurnGroups(groups, 6);
    assert.deepEqual(r.visible.map((x) => x.id), ["b", "c"]);
    assert.equal(r.hiddenEntryCount, 5);
  });
  it("returns everything (same array) when under the cap", () => {
    const groups = [g("a", 2), g("b", 2)];
    const r = windowTurnGroups(groups, 300);
    assert.equal(r.visible, groups);
    assert.equal(r.hiddenEntryCount, 0);
  });
});

describe("chatTurns", () => {
  it("groups each user prompt and its following entries into one task", () => {
    const user = (id: string, text: string) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
      }) as any;
    const assistant = (id: string) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
          api: "openai-completions",
          provider: "test",
          model: "test",
          timestamp: 2,
        },
      }) as any;

    const groups = groupEntriesIntoTurns([
      user("u1", "first task"),
      assistant("a1"),
      user("u2", "second task"),
      assistant("a2"),
    ]);
    assert.deepEqual(groups.map((group) => group.id), ["u1", "u2"]);
    assert.deepEqual(groups.map((group) => group.entries.length), [2, 2]);
  });

  it("keeps subagent settlement and agent relay messages inside the active turn", () => {
    const user = (id: string, text: string, source?: unknown) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
        ...(source ? { source } : {}),
      }) as any;
    const assistant = (id: string) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: "openai-completions",
          provider: "test",
          model: "test",
          timestamp: 2,
        },
      }) as any;

    const groups = groupEntriesIntoTurns([
      user("u1", "delegate work"),
      assistant("a1"),
      user("sub1", "Background subagent worker finished", {
        kind: "subagentSettled",
        senderSessionId: "c1",
        senderName: "worker",
        stopReason: "completed",
        summary: "Background subagent worker finished.",
      }),
      user("msg1", "Agent worker sent a message: hi", {
        kind: "agentMessage",
        senderSessionId: "c1",
        senderName: "worker",
      }),
      assistant("a2"),
      user("u2", "next human question"),
      assistant("a3"),
    ]);
    assert.deepEqual(groups.map((g) => g.id), ["u1", "u2"]);
    assert.deepEqual(groups.map((g) => g.entries.length), [5, 2]);
  });

  it("summarizes unique modified files and added/removed line counts per turn", () => {
    const tr = (id: string, toolName: string, path: string, addedLines: number, removedLines: number, isError = false) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: {
          role: "toolResult",
          toolCallId: `c-${id}`,
          toolName,
          content: [{ type: "text", text: "ok" }],
          isError,
          details: { path, addedLines, removedLines },
          timestamp: 3,
        },
      }) as any;

    assert.equal(summarizeTurnDiff([tr("r0", "read", "src/a.ts", 0, 0)]), null);
    assert.equal(summarizeTurnDiff([tr("r1", "edit", "src/a.ts", 5, 2, true)]), null);

    const summary = summarizeTurnDiff([
      tr("e1", "edit", "src/a.ts", 10, 3),
      tr("e2", "edit", "src/a.ts", 5, 1),
      tr("w1", "write", "src/b.ts", 26, 4),
    ]);
    assert.deepEqual(summary, {
      fileCount: 2,
      addedLines: 41,
      removedLines: 8,
      files: [
        { path: "src/a.ts", addedLines: 15, removedLines: 4, edits: [
          { id: "e1", tool: "edit", hunks: [] }, { id: "e2", tool: "edit", hunks: [] },
        ] },
        { path: "src/b.ts", addedLines: 26, removedLines: 4, edits: [{ id: "w1", tool: "write", hunks: [] }] },
      ],
      commands: [],
      canRewind: false,
    });
  });

  it("mergePendingEntries keeps a repeated identical prompt but drops its persisted twin", () => {
    const user = (id: string, text: string) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
      }) as any;
    // Backend has flushed the first "继续"; the second is still optimistic only.
    const loaded = [user("real-1", "继续")];
    const pending = [user("pending-1", "继续"), user("pending-2", "继续")];
    const merged = mergePendingEntries(loaded, pending);
    assert.deepEqual(
      merged.map((e) => e.id),
      ["real-1", "pending-2"],
      "one loaded occurrence cancels exactly one pending occurrence"
    );
    // Nothing persisted yet → both optimistic entries survive.
    assert.equal(mergePendingEntries([], pending).length, 2);
  });
});

describe("contextStats", () => {
  it("splits context usage into prompt, tools, messages, and free space", () => {
    const breakdown = getContextBreakdown({
      estimatedTokens: 380,
      contextWindow: 1000,
      usageRatio: 0.38,
      compactionCount: 0,
      systemPromptTokens: 50,
      toolsTokens: 100,
      messagesTokens: 230,
    });

    assert.equal(breakdown.systemPromptTokens, 50);
    assert.equal(breakdown.toolsTokens, 100);
    assert.equal(breakdown.messagesTokens, 230);
    assert.equal(breakdown.freeTokens, 620);
    assert.ok(Math.abs(
      breakdown.systemPromptPct +
        breakdown.toolsPct +
        breakdown.messagesPct +
        breakdown.freePct -
        100
    ) < 0.001);
  });

  it("does not reset a live estimate on zero usage or overcount its parts", () => {
    const initial = { estimatedTokens: 200, contextWindow: 1000, usageRatio: 0.2, compactionCount: 0,
      systemPromptTokens: 50, toolsTokens: 100, systemTokens: 150, messagesTokens: 50, cacheReadTokens: 7 };
    const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    assert.equal(applyContextUsage(initial, empty), initial);

    const updated = applyContextUsage(initial, { ...empty, input: 10, cacheRead: 5, output: 2, totalTokens: 17 });
    assert.equal(updated.estimatedTokens, 17);
    assert.equal(updated.systemPromptTokens + updated.toolsTokens + updated.messagesTokens, 17);
    assert.equal(updated.usageRatio, 0.017);
    assert.equal(updated.cacheReadTokens, 12);
  });
});

describe("agentHelpers", () => {
  it("normalizes and cycles execution permission policies", () => {
    assert.equal(normalizePermissionPolicy(undefined), "full");
    assert.equal(normalizePermissionPolicy("unknown"), "full");
    assert.equal(normalizePermissionPolicy("confirm"), "confirm");
    assert.equal(normalizePermissionPolicy("readOnly"), "readOnly");

    assert.equal(nextPermissionPolicy("full"), "confirm");
    assert.equal(nextPermissionPolicy("confirm"), "readOnly");
    assert.equal(nextPermissionPolicy("readOnly"), "full");
  });

  it("filters scoped models by exact, provider-qualified, and wildcard patterns", () => {
    const models = [
      { provider: "openai", id: "gpt-4o" },
      { provider: "openai", id: "o3-mini" },
      { provider: "anthropic", id: "claude-sonnet-4-5" },
    ];

    assert.equal(filterScopedModels(models, undefined).length, 3);
    assert.equal(filterScopedModels(models, []).length, 3);

    const byWildcard = filterScopedModels(models, ["openai/*"]);
    assert.deepEqual(
      byWildcard.map((m) => m.id),
      ["gpt-4o", "o3-mini"]
    );

    const byMixed = filterScopedModels(models, ["anthropic/claude-sonnet-4-5", "gpt-4o"]);
    assert.deepEqual(
      byMixed.map((m) => `${m.provider}/${m.id}`),
      ["openai/gpt-4o", "anthropic/claude-sonnet-4-5"]
    );
  });

  it("computes session token total and cache hit rate accurately", () => {
    const zeroStats = computeSessionMetrics({
      estimatedTokens: 1200,
      contextWindow: 128000,
      usageRatio: 0.01,
      compactionCount: 0,
      systemPromptTokens: 200,
      toolsTokens: 100,
    });
    assert.equal(zeroStats.totalTokens, 1200);
    assert.equal(zeroStats.cacheHitRatePct, 0);

    const activeStats = computeSessionMetrics({
      estimatedTokens: 999,
      contextWindow: 128000,
      usageRatio: 0.2,
      compactionCount: 1,
      systemPromptTokens: 200,
      toolsTokens: 100,
      uncachedInputTokens: 250,
      cacheReadTokens: 750,
      cacheWriteTokens: 100,
      outputTokens: 300,
    });
    assert.equal(activeStats.totalTokens, 1400);
    assert.equal(activeStats.cacheHitRatePct, 75);
    assert.equal(formatCacheHitRate(activeStats.cacheHitRatePct), "75.00");

    const fractionalPct = computeCacheHitRatePct(695808, 60371 + 695808);
    assert.equal(fractionalPct, 92.02);
    assert.equal(formatCacheHitRate(fractionalPct), "92.02");

    assert.equal(formatElapsedDuration(0, "zh-CN"), "0秒");
    assert.equal(formatElapsedDuration(82_000, "zh-CN"), "1分22秒");
    assert.equal(formatElapsedDuration(123_000, "zh-CN"), "2分3秒");
    assert.equal(formatElapsedDuration(82_000, "en"), "1m 22s");
    assert.equal(formatTtftDuration(2340, "zh-CN"), "2.3秒");
    assert.equal(formatTtftDuration(2340, "en"), "2.3s");

    assert.equal(formatThinkingDuration(0, "zh-CN"), "0 秒");
    assert.equal(formatThinkingDuration(48_500, "zh-CN"), "48 秒");
    assert.equal(formatThinkingDuration(91_000, "zh-CN"), "1 分 31 秒");
    assert.equal(formatThinkingDuration(60_000, "zh-CN"), "1 分");
    assert.equal(formatThinkingDuration(91_000, "en"), "1m 31s");
    assert.equal(
      extractThinkingPreview("First line\n\n  Latest   thought line  \n\n"),
      "Latest thought line"
    );
    assert.equal(extractThinkingPreview("   \n  "), "");
  });

  it("extracts user prompt text without goal continuations or attached_files XML", () => {
    const wrapped =
      'Check main file\n\n<attached_files>\n<file path="src/main.rs">\nfn main() {}\n</file>\n</attached_files>';
    assert.equal(
      extractUserPromptText([{ type: "text", text: wrapped }]),
      "Check main file"
    );

    const goalCont = '<goal_continue round="2" max="10">Continue work</goal_continue>';
    assert.equal(isGoalContinuePrompt(goalCont), true);
    assert.equal(isGoalContinuePrompt("Check main file"), false);
    assert.equal(
      extractUserPromptText([{ type: "text", text: goalCont }]),
      ""
    );
  });

  it("expands prompt templates in a single pass without double-expanding user args", () => {
    assert.equal(
      expandPromptTemplateSinglePass("Hello $1 and $ARGUMENTS!", "$2 $(id)"),
      "Hello $2 and $2 $(id)!"
    );
    assert.equal(
      expandPromptTemplateSinglePass("Tail: ${@:2}", 'first "two words" third'),
      "Tail: two words third"
    );
  });

  it("keeps user workspace order stable and reorders via before/after drag targets", () => {
    const items = [
      { wsKey: "c:\\temp", label: "Temp" },
      { wsKey: "e:\\canvas", label: "Canvas" },
      { wsKey: "e:\\wechat-hk", label: "wechat-hk" },
    ];
    // Unranked workspaces fall back alphabetically (`Canvas`, `Temp`, `wechat-hk`).
    assert.deepEqual(
      sortWorkspaceGroups(items, []).map((x) => x.label),
      ["Canvas", "Temp", "wechat-hk"]
    );

    // Explicit order takes strict precedence regardless of labels or external activity.
    const ordered = sortWorkspaceGroups(items, ["C:\\Temp", "E:/wechat-hk/", "e:\\canvas"]);
    assert.deepEqual(
      ordered.map((x) => x.label),
      ["Temp", "wechat-hk", "Canvas"]
    );

    // Drag `Canvas` before `Temp` -> Canvas moves to index 0.
    const movedUp = reorderWorkspaceOrder(
      ["c:\\temp", "e:\\wechat-hk", "e:\\canvas"],
      ["c:\\temp", "e:\\wechat-hk", "e:\\canvas"],
      "e:\\canvas",
      "c:\\temp",
      "before"
    );
    assert.deepEqual(movedUp, ["e:\\canvas", "c:\\temp", "e:\\wechat-hk"]);

    // Drag `Canvas` after `wechat-hk` while preserving any hidden workspace key in `savedOrder`.
    const movedDown = reorderWorkspaceOrder(
      ["e:\\canvas", "c:\\temp", "e:\\wechat-hk"],
      ["e:\\canvas", "c:\\temp", "d:\\hidden-repo", "e:\\wechat-hk"],
      "e:\\canvas",
      "e:\\wechat-hk",
      "after"
    );
    assert.deepEqual(movedDown, ["c:\\temp", "d:\\hidden-repo", "e:\\wechat-hk", "e:\\canvas"]);
  });

  it("normalizes Windows and POSIX workspace paths consistently", () => {
    assert.equal(
      normalizeWorkspacePathKey("E:\\PRAgent///"),
      normalizeWorkspacePathKey("e:/pragent/")
    );
    assert.equal(normalizeWorkspacePathKey("/home/user/repo///"), "/home/user/repo");
  });

  it("extracts partial path and command fields from incomplete streaming tool JSON", () => {
    const partialEdit = '{"path": "internal/service/sms.go", "oldText": "line1\\nline2';
    assert.deepEqual(extractPartialToolArgs(partialEdit), {
      path: "internal/service/sms.go",
    });

    const partialBash = '{"command": "cargo test --lib", "timeoutMs": 5';
    assert.deepEqual(extractPartialToolArgs(partialBash), {
      command: "cargo test --lib",
    });

    assert.deepEqual(extractPartialToolArgs('{"path": "unterminated'), {});
  });

  it("strips workspace prefix and disambiguates compact file labels", () => {
    assert.equal(
      toRelativeDisplayPath("D:\\Sync\\AICoding\\CodePool\\internal\\httpapi\\public.go", "D:\\Sync\\AICoding\\CodePool"),
      "internal/httpapi/public.go"
    );
    assert.deepEqual(
      compactDiffFileLabels(["internal/httpapi/public.go", "internal/service/sms.go"]),
      ["public.go", "sms.go"]
    );
    assert.deepEqual(
      compactDiffFileLabels(["internal/httpapi/mod.go", "internal/service/mod.go", "README.md"]),
      ["httpapi/mod.go", "service/mod.go", "README.md"]
    );
    assert.equal(
      deriveFallbackSessionTitle([
        {
          kind: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "请帮我审查一下\n\n<attached_files>\ncode\n</attached_files>" }],
          },
        },
      ]),
      "请帮我审查一下"
    );
  });
});

describe("contract checks", () => {
  it("keeps zhCN and en i18n keys and placeholders synchronized", () => {
    const i18nSrc = fs.readFileSync(path.join(ROOT, "src/lib/i18n.ts"), "utf8");
    const zhMatch = /const zhCN = \{([\s\S]*?)\} as const;/.exec(i18nSrc);
    const enMatch = /const en: Record<I18nKey, string> = \{([\s\S]*?)\};/.exec(i18nSrc);
    assert.ok(zhMatch, "zhCN dictionary block missing");
    assert.ok(enMatch, "en dictionary block missing");

    const extractEntries = (block: string) => {
      const map = new Map<string, string>();
      const re = /"([^"]+)":\s*"((?:\\.|[^"\\])*)"/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(block)) !== null) {
        map.set(m[1], m[2]);
      }
      return map;
    };

    const zhMap = extractEntries(zhMatch[1]);
    const enMap = extractEntries(enMatch[1]);
    assert.ok(zhMap.size > 150, `Expected >150 i18n keys, got ${zhMap.size}`);

    for (const [k, zhVal] of zhMap) {
      assert.ok(enMap.has(k), `Missing English translation for key "${k}"`);
      const enVal = enMap.get(k)!;
      const zhVars = [...zhVal.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((x) => x[1]).sort();
      const enVars = [...enVal.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((x) => x[1]).sort();
      assert.deepEqual(enVars, zhVars, `Placeholder mismatch for i18n key "${k}"`);
    }
    for (const k of enMap.keys()) {
      assert.ok(zhMap.has(k), `Extra English key "${k}" not in zhCN`);
    }
  });

  it("ensures every frontend invoke command is registered in Tauri generate_handler", () => {
    const tauriTs = fs.readFileSync(path.join(ROOT, "src/lib/tauri.ts"), "utf8");
    const libRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/lib.rs"), "utf8");

    const invoked = [...tauriTs.matchAll(/invoke(?:<[^>]+>)?\(\s*"([a-zA-Z0-9_]+)"/g)].map(
      (m) => m[1]
    );
    assert.ok(invoked.length >= 25, `Expected >=25 IPC invocations, found ${invoked.length}`);

    for (const cmd of invoked) {
      const fnPattern = new RegExp(`commands::[a-zA-Z0-9_]+::${cmd}\\b`);
      assert.match(libRs, fnPattern, `IPC command "${cmd}" is not registered in lib.rs`);
    }
  });

  it("bundles no proprietary Anthropic font binaries or @font-face declarations", () => {
    const forbiddenAsset = /Anthropic|Styrene|Tiempos|Copernicus/i;
    const forbiddenFontFace = /@font-face\s*\{[^}]*(Anthropic|Styrene|Tiempos|Copernicus)/i;
    const walk = (dir: string, out: string[] = []): string[] => {
      if (!fs.existsSync(dir)) return out;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else out.push(full);
      }
      return out;
    };

    for (const file of [path.join(ROOT, "index.html"), ...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "public"))]) {
      if (/\.(ttf|otf|woff2?|eot)$/i.test(file)) {
        assert.equal(forbiddenAsset.test(path.basename(file)), false, `Forbidden font binary in repo: ${file}`);
      }
      if (/\.(html|css|ts|tsx)$/i.test(file)) {
        const text = fs.readFileSync(file, "utf8");
        assert.equal(forbiddenFontFace.test(text), false, `Forbidden @font-face found in ${file}`);
      }
    }

    const distDir = path.join(ROOT, "dist");
    if (fs.existsSync(distDir)) {
      for (const file of walk(distDir)) {
        if (/\.(ttf|otf|woff2?|eot)$/i.test(file)) {
          assert.equal(forbiddenAsset.test(path.basename(file)), false, `Forbidden font binary in dist/: ${file}`);
        }
        if (/\.(html|css|js)$/i.test(file)) {
          const text = fs.readFileSync(file, "utf8");
          assert.equal(forbiddenFontFace.test(text), false, `Forbidden @font-face found in dist file ${file}`);
        }
      }
    }
  });
});

describe("streamSmoothing", () => {
  it("paces burst backlogs smoothly without overshooting or stalling on high refresh frames", () => {
    const target = "a".repeat(200);
    const step1 = advanceSmoothCursor(0, target, 16, 0);
    assert.ok(step1.nextLen > 0 && step1.nextLen < target.length);

    // Small 1-char tail at 120Hz (8ms) accumulates fractional carry and advances cleanly.
    const smallTail = advanceSmoothCursor(199, target, 8, 0);
    assert.ok(smallTail.nextLen === 200 || smallTail.nextCarry > 0);
  });

  it("never splits UTF-16 surrogate pairs mid-character", () => {
    // 4-byte emoji occupies indices 2 and 3 (high + low surrogate).
    const target = "hi😀there";
    const step = advanceSmoothCursor(0, target, 4, 0.7);
    assert.notEqual(step.nextLen, 3);
  });
});

describe("markdownBlocks", () => {
  it("keeps settled prefix blocks stable during streaming without breaking fences or ref-links", () => {
    assert.deepEqual(splitStreamingMarkdownBlocks("short text"), {
      settled: [],
      tail: "short text",
    });

    const p1 = "Section one ".repeat(140).trim();
    const fence = "```ts\nconst x = 1;\n\nconst y = 2;\n```\n\n";
    const p2 = "Tail paragraph";
    const full = `${p1}\n\n${fence}${p2}`;
    const res = splitStreamingMarkdownBlocks(full);
    assert.ok(res.settled.length >= 1);
    assert.equal(res.settled.join("") + res.tail, full);
    // Extending the tail keeps already-settled prefix blocks byte-for-byte identical.
    const extended = splitStreamingMarkdownBlocks(`${full} with more streaming text`);
    assert.deepEqual(extended.settled, res.settled);

    // Must never split at blank lines inside an unclosed fenced code block > 1500 chars.
    const longOpenFence = "```ts\n" + "const a = 1;\n".repeat(120) + "\nconst b = 2;";
    assert.deepEqual(splitStreamingMarkdownBlocks(longOpenFence), {
      settled: [],
      tail: longOpenFence,
    });

    const refDoc = `${p1}\n\n[link][id]\n\n[id]: https://example.com`;
    assert.deepEqual(splitStreamingMarkdownBlocks(refDoc), { settled: [], tail: refDoc });
  });

  it("cuts a loose bullet list between items so the tail stays bounded while streaming", () => {
    const item = (i: number) => `- 第 ${i} 项：这是一个列表条目，用来验证列表切分的问题，包含 **粗体** 和 \`code\`。`;
    const doc = Array.from({ length: 80 }, (_, i) => item(i)).join("\n\n");
    const res = splitStreamingMarkdownBlocks(doc);
    assert.equal(res.settled.join("") + res.tail, doc);
    assert.ok(res.settled.length >= 3, `expected several settled chunks, got ${res.settled.length}`);
    assert.ok(res.tail.length < 2000, `tail should stay bounded, got ${res.tail.length}`);
    // Every settled chunk ends with a complete bullet item; tail starts with one.
    for (const chunk of res.settled) assert.match(chunk.trimEnd(), /^- /m);
    assert.match(res.tail, /^- /);
    // Extending the tail keeps settled chunks byte-identical (memo stability).
    const extended = splitStreamingMarkdownBlocks(`${doc}\n\n${item(80)}`);
    assert.deepEqual(extended.settled.slice(0, res.settled.length), res.settled);
  });

  it("still refuses to cut inside an ordered list (numbering would restart)", () => {
    const doc = Array.from({ length: 80 }, (_, i) => `${i + 1}. 第 ${i} 项`).join("\n\n");
    const res = splitStreamingMarkdownBlocks(doc);
    assert.equal(res.settled.length, 0);
    assert.equal(res.tail, doc);
  });
});

describe("providerBrand", () => {
  it("resolves official vendor icon keys from model names, providers, hosts, and protocols", () => {
    assert.equal(resolveProviderIconKey({ id: "GLM-5.3-Flash", provider: "custom" }), "zhipu");
    assert.equal(resolveProviderIconKey({ id: "glm-5.4", provider: "openai-compat" }), "zhipu");
    assert.equal(resolveProviderIconKey({ id: "GPT-6.1-Sol", provider: "custom" }), "openai");
    assert.equal(resolveProviderIconKey({ id: "DeepSeek-V4.1-Flash", provider: "custom" }), "deepseek");
    assert.equal(resolveProviderIconKey({ id: "claude-sonnet-4-5", provider: "openrouter" }), "claude");
    assert.equal(resolveProviderIconKey({ id: "gemini-2.5-pro", provider: "vertex" }), "gemini");
    assert.equal(resolveProviderIconKey({ id: "qwen3-coder-plus", provider: "bailian" }), "qwen");
    assert.equal(resolveProviderIconKey({ id: "kimi-k2", provider: "moonshot" }), "kimi");
    assert.equal(resolveProviderIconKey({ id: "MiniMax-M2", provider: "minimax" }), "minimax");
    assert.equal(resolveProviderIconKey({ id: "grok-4", provider: "xai" }), "grok");
    assert.equal(resolveProviderIconKey({ id: "mistral-large", provider: "mistral" }), "mistral");
    assert.equal(
      resolveProviderIconKey({ id: "custom-model", provider: "siliconflow", baseUrl: "https://api.siliconflow.cn/v1" }),
      "siliconcloud"
    );
    assert.equal(
      resolveProviderIconKey({ id: "local-7b", provider: "ollama", baseUrl: "http://localhost:11434/v1" }),
      "ollama"
    );
  });
});

describe("filePresentation", () => {
  it("strips line anchors and maps file extensions and special names to visual tones", () => {
    assert.equal(stripFileLocationSuffix("src/components/ui/ProviderIcon.tsx#L12-L40"), "src/components/ui/ProviderIcon.tsx");
    assert.equal(stripFileLocationSuffix("src/main.rs:48:3"), "src/main.rs");
    assert.equal(extractFileName("file:///e:/PRAgent/src/App.tsx#L10"), "App.tsx");

    assert.equal(getFileTypeTone("ProviderIcon.tsx"), "react");
    assert.equal(getFileTypeTone("frontend.test.ts"), "typescript");
    assert.equal(getFileTypeTone("vite.config.d.ts"), "typescript");
    assert.equal(getFileTypeTone("skills.rs"), "rust");
    assert.equal(getFileTypeTone("Cargo.toml"), "rust");
    assert.equal(getFileTypeTone("server.go"), "go");
    assert.equal(getFileTypeTone("train.py"), "python");
    assert.equal(getFileTypeTone("global.css"), "style");
    assert.equal(getFileTypeTone("package.json"), "config");
    assert.equal(getFileTypeTone("README.md"), "markdown");
    assert.equal(getFileTypeTone("Dockerfile"), "shell");
    assert.equal(getFileTypeTone("model_menu_dark.png"), "media");
    assert.equal(getFileTypeTone("zhipu-color.svg"), "media");
  });

  it("identifies probable inline file tokens while rejecting domains, versions, and identifiers", () => {
    assert.equal(isProbableInlineFileCode("ProviderIcon.tsx"), true);
    assert.equal(isProbableInlineFileCode("src/lib/filePresentation.ts#L10-L25"), true);
    assert.equal(isProbableInlineFileCode("zhipu-color.svg"), true);
    assert.equal(isProbableInlineFileCode("Cargo.toml"), true);
    assert.equal(isProbableInlineFileCode("Dockerfile"), true);
    assert.equal(isProbableInlineFileCode(".gitignore"), true);

    assert.equal(isProbableInlineFileCode("openai.com"), false);
    assert.equal(isProbableInlineFileCode("v0.2.0"), false);
    assert.equal(isProbableInlineFileCode("s.enabled"), false);
    assert.equal(isProbableInlineFileCode("https://example.com/a.ts"), false);
    assert.equal(isProbableInlineFileCode("pnpm test"), false);
    assert.equal(isProbableInlineFileCode("console.log"), false);
    assert.equal(isProbableInlineFileCode("process.env"), false);
    assert.equal(isProbableInlineFileCode("res.json"), false);
    assert.equal(isProbableInlineFileCode("logs/app.log"), true);
    assert.equal(isProbableInlineFileCode("settings.json"), true);
  });

  it("keeps one-based line ranges and ignores columns and invalid ranges", () => {
    assert.deepEqual(fileLineRange("file:///e:/repo/app.ts?view=raw#L10-L20"), { start: 10, end: 20 });
    assert.deepEqual(fileLineRange("src/main.rs:48:3"), { start: 48, end: 48 });
    assert.deepEqual(fileLineRange("src/main.rs:48:3-54:9"), { start: 48, end: 54 });
    assert.equal(fileLineRange("src/main.rs#L4-L2"), undefined);
    assert.equal(fileLineRange("src/main.rs:0"), undefined);
    assert.equal(fileLineRange("src/main.rs"), undefined);
  });

  it("recognizes file:// and local file links cleanly and normalizes Windows paths", () => {
    assert.equal(isLocalFileHref("file:///e:/PRAgent/src/App.tsx#L10-L20"), true);
    assert.equal(isLocalFileHref("src/lib/filePresentation.ts"), true);
    assert.equal(isLocalFileHref("https://example.com/index.ts"), false);
    assert.equal(isLocalFileHref("#section"), false);
    assert.equal(isLocalFileHref("data.csv"), true);
    assert.equal(isLocalFileHref("src/telemetry.rs"), true);
    assert.equal(isLocalFileHref("blob_store.ts"), true);
    assert.equal(isLocalFileHref("data:text/plain,hi"), false);

    assert.equal(parseFileHrefPath("file:///e:/PRAgent/src/App.tsx#L10-L20"), "e:/PRAgent/src/App.tsx");
    assert.equal(parseFileHrefPath("file:///e%3A/PRAgent/docs/README.md"), "e:/PRAgent/docs/README.md");
    // UNC share: host must survive as a // prefix so it is treated as absolute, not cwd-relative.
    assert.equal(parseFileHrefPath("file://nas/docs/a.md"), "//nas/docs/a.md");
  });
});

describe("usageStats", () => {
  it("formats token magnitudes cleanly across zh-CN and en locales", () => {
    assert.equal(formatUsageTokens(4_190_000_000, "zh-CN"), "41.9 亿");
    assert.equal(formatUsageTokens(86_773_000, "zh-CN"), "8677.3 万");
    assert.equal(formatUsageTokens(5_400, "zh-CN"), "5.4k");
    assert.equal(formatUsageTokens(420, "en"), "420");
    assert.equal(formatUsageTokens(1_500_000, "en"), "1.5M");
  });

  it("builds 52-week heatmap grid, day/month model buckets with Other rollup, and breakdown percentages", () => {
    const heatmap = buildHeatmapGrid(
      [
        {
          date: "2026-11-28",
          totalTokens: 12000,
          inputTokens: 10000,
          outputTokens: 2000,
          cacheReadTokens: 4000,
          costUsd: 0.012,
          sessions: 2,
          turns: 4,
        },
      ],
      "2026-11-28",
      "zh-CN",
      52
    );
    assert.equal(heatmap.weeks.length, 52);
    assert.equal(heatmap.weeks[51][6].date, "2026-11-28");
    assert.equal(heatmap.weeks[51][6].isToday, true);
    assert.equal(heatmap.weeks[51][6].level, 1);
    assert.equal(heatmap.weeks[51][6].costUsd, 0.012);

    const chart = buildModelChartData(
      {
        today: "2026-11-28",
        totalTokens: 700,
        totalCostUsd: 0.35,
        totalSessions: 2,
        totalTurns: 7,
        activeDays: 1,
        daily: [],
        modelDaily: [
          { date: "2026-11-28", modelKey: "p/m1", modelName: "M1", provider: "p", totalTokens: 200, costUsd: 0.2 },
          { date: "2026-11-28", modelKey: "p/m2", modelName: "M2", provider: "p", totalTokens: 100, costUsd: 0.1 },
          { date: "2026-11-28", modelKey: "p/m3", modelName: "M3", provider: "p", totalTokens: 50, costUsd: 0.05 },
        ],
        models: [
          { modelKey: "p/m1", modelName: "M1", provider: "p", totalTokens: 200, inputTokens: 150, outputTokens: 50, costUsd: 0.2, turns: 2 },
          { modelKey: "p/m2", modelName: "M2", provider: "p", totalTokens: 100, inputTokens: 80, outputTokens: 20, costUsd: 0.1, turns: 1 },
          { modelKey: "p/m3", modelName: "M3", provider: "p", totalTokens: 50, inputTokens: 40, outputTokens: 10, costUsd: 0.05, turns: 1 },
        ],
        breakdown: {
          systemPrompt: 10,
          toolDefinitions: 20,
          userMessages: 5,
          injectedContent: 5,
          skillInjections: 10,
          toolCalls: 30,
          modelThinking: 15,
          modelReply: 5,
        },
      },
      "month",
      "zh-CN",
      2,
      (count) => `其他模型 (${count})`
    );
    assert.equal(chart.series.length, 3);
    assert.equal(chart.series[2].key, "__other__");
    assert.equal(chart.series[2].label, "其他模型 (1)");

    const items = buildTokenBreakdownItems({
      systemPrompt: 10,
      toolDefinitions: 20,
      userMessages: 5,
      injectedContent: 5,
      skillInjections: 10,
      toolCalls: 30,
      modelThinking: 15,
      modelReply: 5,
    });
    assert.equal(items.length, 8);
    assert.equal(items.reduce((a, b) => a + b.pct, 0), 100);
  });
});

describe("timeline helpers", () => {
  const makeTask = (overrides: Partial<TimelineTask>): TimelineTask => ({
    id: "t",
    parent: null,
    title: "Task",
    description: "",
    status: "pending",
    done: [0, 1],
    timeShare: 1,
    remaining: null,
    mode: "serial",
    note: "",
    details: "",
    priority: null,
    history: [],
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  });

  it("computes weighted rollup progress, retired exclusion, and <100% incomplete cap", () => {
    const tasks: TimelineTask[] = [
      makeTask({ id: "root", title: "Root" }),
      makeTask({
        id: "a",
        parent: "root",
        status: "done",
        done: [1, 1],
        timeShare: 3,
        remaining: 0,
      }),
      makeTask({
        id: "b",
        parent: "root",
        status: "active",
        done: [1, 2],
        timeShare: 1,
        remaining: 10,
      }),
      makeTask({
        id: "c",
        parent: "root",
        status: "retired",
        done: [0, 1],
        timeShare: 10,
      }),
    ];

    const measured = measureAll(tasks, true);
    const rootMeasure = measured.get("root");
    assert.ok(rootMeasure);
    assert.equal(rootMeasure.status, "active");
    assert.equal(rootMeasure.remaining, 10);
    // (3*1 + 1*0.5) / 4 = 0.875
    assert.ok(Math.abs(rootMeasure.progress - 0.875) < 1e-6);
    assert.equal(rootMeasure.parts?.done.leaves, 1);
    assert.equal(rootMeasure.parts?.active.leaves, 1);

    assert.equal(formatProgress(0.99999, 2), "99.99");
    assert.equal(formatProgress(1, 2), "100.00");
  });

  it("inherits and overrides priorities down the task hierarchy", () => {
    const tasks: TimelineTask[] = [
      makeTask({ id: "p", priority: "high" }),
      makeTask({ id: "c1", parent: "p", priority: null }),
      makeTask({ id: "c2", parent: "p", priority: "low" }),
      makeTask({ id: "g", parent: "c2", priority: null }),
    ];
    const prios = prioritiesOf(tasks);
    assert.equal(prios.get("p"), "high");
    assert.equal(prios.get("c1"), "high");
    assert.equal(prios.get("c2"), "low");
    assert.equal(prios.get("g"), "low");
  });

  it("validates report cadence periods and TimeScale coordinate mapping", () => {
    const periods = reportPeriods({ intervalMs: 15 * 60_000, rollupFactors: [4, 4] });
    assert.deepEqual(periods, [900_000, 3_600_000, 14_400_000]);
    assert.equal(validReportPeriods(periods), true);
    assert.equal(validReportPeriods([30_000]), false);

    const anchor = 1_700_000_000_000;
    const scale = new TimeScale(anchor, 80);
    assert.equal(scale.position(anchor), 0);
    assert.equal(scale.time(0), anchor);
    assert.ok(scale.ticks(0, 600, 60).length > 0);
  });

  it("round-trips checkpoint export and preview and inspects pending controls", () => {
    const now = Date.now();
    const tree: TimelineTree = {
      id: "tree-1",
      title: "Migrate Auth",
      description: "Move to OAuth2",
      createdAt: now - 60_000,
      tasks: [
        makeTask({ id: "root", title: "Phase 1" }),
        makeTask({ id: "leaf", parent: "root", title: "Implement", status: "done", done: [1, 1] }),
      ],
    };
    const annotations: TimelineAnnotation[] = [
      {
        id: "note-1",
        target: { kind: "tree", tree: "tree-1" },
        text: "Check tokens",
        createdAt: now - 5_000,
        reply: null,
      },
      {
        id: "ctrl-1",
        target: { kind: "tree", tree: "tree-1" },
        text: "Pause tree",
        createdAt: now - 1_000,
        reply: null,
        control: { action: "pause", delivery: "accepted", outcome: null },
      },
    ];

    assert.equal(latestControl(annotations, { kind: "tree", tree: "tree-1" })?.id, "ctrl-1");
    assert.equal(
      pendingControl(annotations, { kind: "task", tree: "tree-1", task: "leaf" }, [tree], now)?.id,
      "ctrl-1"
    );

    const exported = buildCheckpointExport(tree, annotations, "sess-1");
    const preview = parseCheckpointPreview(exported);
    assert.equal(preview.title, "Migrate Auth");
    assert.equal(preview.taskCount, 2);
    assert.equal(preview.progress, 1);
  });
});

describe("markdownAlerts", () => {
  it("parses case-insensitive GitHub alert markers and rejects plain text", () => {
    assert.deepEqual(parseAlertMarker("[!note]\nDetails"), { kind: "NOTE", rest: "Details" });
    assert.deepEqual(parseAlertMarker("[!WARNING] Watch out"), {
      kind: "WARNING",
      rest: "Watch out",
    });
    assert.equal(parseAlertMarker("[!NOTE]no-space"), null);
    assert.equal(parseAlertMarker("Regular quote"), null);
  });

  it("transforms alert blockquotes while preserving nested inline code and leaving standard quotes untouched", () => {
    const tree: MdastNode = {
      type: "root",
      children: [
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [
                { type: "text", value: "[!NOTE]\nRun " },
                { type: "inlineCode", value: "git push" },
              ],
            },
          ],
        },
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "[!CAUTION]" }, { type: "break" }],
            },
            {
              type: "list",
              children: [{ type: "listItem", children: [] }],
            },
          ],
        },
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "Normal quote text" }],
            },
          ],
        },
      ],
    };

    applyGithubAlertsAst(tree);
    const noteQuote = tree.children![0];
    assert.equal(noteQuote.data?.hProperties?.["data-github-alert"], "NOTE");
    assert.equal(noteQuote.children![0].children![0].value, "Run ");
    assert.equal(noteQuote.children![0].children![1].type, "inlineCode");

    const cautionQuote = tree.children![1];
    assert.equal(cautionQuote.data?.hProperties?.["data-github-alert"], "CAUTION");
    assert.equal(cautionQuote.children!.length, 1);
    assert.equal(cautionQuote.children![0].type, "list");

    const normalQuote = tree.children![2];
    assert.equal(normalQuote.data?.hProperties, undefined);
  });
});

describe("modelPricing", () => {
  it("resolves prefixed, variant, and legacy models from built-in LiteLLM pricing table", () => {
    const glmFlash = lookupBuiltinModelCost("magpie/GLM-5.3-Flash");
    assert.ok(glmFlash);
    assert.equal(glmFlash.input, 0.15);
    assert.equal(glmFlash.output, 0.5);

    const claude = lookupBuiltinModelCost("anthropic/claude-sonnet-4.6:thinking");
    assert.ok(claude);
    assert.equal(claude.input, 3.0);
    assert.equal(claude.cacheWrite, 3.75);

    const gptMini = lookupBuiltinModelCost("gpt-4o-mini-2024-07-18");
    assert.ok(gptMini);
    assert.equal(gptMini.input, 0.15);

    const usd = calculateTokenCostUsd(
      { input: 1_000_000, output: 500_000, cacheRead: 1_000_000, cacheWrite: 0 },
      lookupBuiltinModelCost("deepseek-chat")!
    );
    assert.ok(Math.abs(usd - 0.518) < 1e-9);
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.01234), "$0.0123");
    assert.equal(formatUsd(1.5), "$1.50");
  });
});

describe("release script helpers", () => {
  it("computes patch, minor, major, and explicit semver versions and rejects invalid targets", () => {
    assert.equal(computeNextVersion("0.3.7", "patch"), "0.3.8");
    assert.equal(computeNextVersion("0.3.7", "minor"), "0.4.0");
    assert.equal(computeNextVersion("0.3.7", "major"), "1.0.0");
    assert.equal(computeNextVersion("0.3.7", "v0.5.0"), "0.5.0");
    assert.throws(() => computeNextVersion("0.3.7", "0.3.7"));
    assert.throws(() => computeNextVersion("0.3.7", "bad-target"));
  });

  it("parses release CLI flags and updates only [package] version in Cargo.toml", () => {
    const parsed = parseReleaseArgs([
      "--",
      "minor",
      "--dry-run",
      "--no-push",
      "--no-wait",
      "--no-publish",
      "-m",
      "Add release automation",
    ]);
    assert.deepEqual(parsed, {
      target: "minor",
      dryRun: true,
      skipChecks: false,
      noPush: true,
      noWait: true,
      noPublish: true,
      promoteTag: "",
      force: false,
      message: "Add release automation",
      help: false,
    });

    const promoted = parseReleaseArgs(["--promote", "0.3.7", "--force"]);
    assert.equal(promoted.promoteTag, "v0.3.7");
    assert.equal(promoted.force, true);

    const sampleToml = `[package]\nname = "pragent"\nversion = "0.3.7"\n\n[dependencies]\ngetrandom = { version = "0.3.7" }\n`;
    const bumpedToml = bumpCargoTomlVersion(sampleToml, "0.3.8");
    assert.match(bumpedToml, /\[package\]\nname = "pragent"\nversion = "0\.3\.8"/);
    assert.match(bumpedToml, /getrandom = \{ version = "0\.3\.7" \}/);

    const sampleJson = `{\n  "name": "pragent",\n  "version": "0.3.7"\n}\n`;
    assert.match(bumpJsonVersion(sampleJson, "0.3.8"), /"version": "0\.3\.8"/);
  });
});

describe("nested scroller wheel chaining", () => {
  type FakeEl = {
    parentElement: FakeEl | null;
    overflowY: string;
    overscrollBehaviorY: string;
    scrollHeight: number;
    clientHeight: number;
    scrollTop: number;
  };
  const el = (parent: FakeEl | null, style: Partial<FakeEl> = {}): FakeEl => ({
    parentElement: parent,
    overflowY: "visible",
    overscrollBehaviorY: "auto",
    scrollHeight: 0,
    clientHeight: 0,
    scrollTop: 0,
    ...style,
  });
  const styles = new Map<object, FakeEl>();
  const originalGetComputedStyle = globalThis.getComputedStyle;
  const withDom = (run: () => void) => {
    globalThis.getComputedStyle = ((node: object) => {
      const s = styles.get(node);
      if (!s) throw new Error("unstyled fake element");
      return { overflowY: s.overflowY, overscrollBehaviorY: s.overscrollBehaviorY } as CSSStyleDeclaration;
    }) as typeof getComputedStyle;
    try {
      run();
    } finally {
      globalThis.getComputedStyle = originalGetComputedStyle;
    }
  };

  it("keeps a tick inside a thinking area that can still scroll", () => {
    const chat = el(null, { overflowY: "auto", scrollHeight: 900, clientHeight: 500, scrollTop: 400 });
    const inner = el(chat, { overflowY: "auto", overscrollBehaviorY: "contain", scrollHeight: 340, clientHeight: 260, scrollTop: 80 });
    const text = el(inner);
    styles.set(chat, chat);
    styles.set(inner, inner);
    styles.set(text, text);
    withDom(() => {
      assert.equal(wheelTargetsNestedScroller(text, chat, -120), true);
      assert.equal(wheelTargetsNestedScroller(inner, chat, 120), true);
    });
  });

  it("keeps a tick on an overscroll-contained area even with nothing to scroll", () => {
    const chat = el(null, { overflowY: "auto", scrollHeight: 900, clientHeight: 500, scrollTop: 400 });
    const inner = el(chat, { overflowY: "auto", overscrollBehaviorY: "contain", scrollHeight: 21, clientHeight: 21, scrollTop: 0 });
    const text = el(inner);
    styles.set(chat, chat);
    styles.set(inner, inner);
    styles.set(text, text);
    withDom(() => {
      assert.equal(wheelTargetsNestedScroller(text, chat, -120), true);
      assert.equal(wheelTargetsNestedScroller(inner, chat, -120), true);
    });
  });

  it("lets a tick aimed at the conversation release auto-stick", () => {
    const chat = el(null, { overflowY: "auto", scrollHeight: 900, clientHeight: 500, scrollTop: 400 });
    const bubble = el(chat);
    const text = el(bubble);
    styles.set(chat, chat);
    styles.set(bubble, bubble);
    styles.set(text, text);
    withDom(() => {
      assert.equal(wheelTargetsNestedScroller(text, chat, -120), false);
      assert.equal(wheelTargetsNestedScroller(chat, chat, -120), false);
      assert.equal(wheelTargetsNestedScroller(null, chat, -120), false);
    });
  });

  it("chains past an un-contained scroller that is already at its edge", () => {
    const chat = el(null, { overflowY: "auto", scrollHeight: 900, clientHeight: 500, scrollTop: 400 });
    const code = el(chat, { overflowY: "auto", scrollHeight: 300, clientHeight: 120, scrollTop: 0 });
    const line = el(code);
    styles.set(chat, chat);
    styles.set(code, code);
    styles.set(line, line);
    withDom(() => {
      // Scrolling up at the top edge of a plain code block chains to the chat.
      assert.equal(wheelTargetsNestedScroller(line, chat, -120), false);
      // Scrolling down is still consumed by the code block itself.
      assert.equal(wheelTargetsNestedScroller(line, chat, 120), true);
    });
  });
});

describe("canFitSessionPanel", () => {
  it("requires center width >= panelWidth + MIN_CHAT_WIDTH_FOR_SESSION_PANEL", () => {
    const threshold = DEFAULT_SESSION_PANEL_WIDTH + MIN_CHAT_WIDTH_FOR_SESSION_PANEL;
    assert.equal(canFitSessionPanel(threshold), true);
    assert.equal(canFitSessionPanel(threshold - 1), false);
    assert.equal(canFitSessionPanel(threshold + 200), true);
  });

  it("supports custom panel widths and rejects invalid numbers", () => {
    assert.equal(canFitSessionPanel(750, 250), true);
    assert.equal(canFitSessionPanel(749, 250), false);
    assert.equal(canFitSessionPanel(Number.NaN), false);
    assert.equal(canFitSessionPanel(1000, 0), false);
  });
});

describe("Attention Budget & Background Wake Helpers", () => {
  it("prioritizes immediate human-decision reminders ahead of background blockers", () => {
    const unsorted: TaskReminderItem[] = [
      { target: { kind: "team", taskId: "t1" }, title: "Team task" },
      { target: { kind: "timeline", treeId: "tr1", taskId: "tl1", createdAt: 1 }, title: "Timeline" },
      { target: { kind: "failure", id: "f1" }, title: "Failed" },
      { target: { kind: "question", id: "q1" }, title: "Question" },
      { target: { kind: "approval", id: "a1" }, title: "Approval" },
      { target: { kind: "plan", id: "p1" }, title: "Plan" },
      { target: { kind: "goal", id: "g1" }, title: "Goal" },
    ];
    const next = updateTaskAttention({}, "s1", "/tmp/s1.jsonl", ["team", "timeline", "failure", "question", "approval", "plan", "goal"], unsorted);
    assert.deepEqual(
      next.s1.items.map((item) => item.target.kind),
      ["approval", "question", "plan", "failure", "goal", "timeline", "team"],
    );
  });

  it("treats background job completion wakeups as internal continuation events rather than user prompts", () => {
    const wakeXml = '<background_job_completed job_id="bash-1" status="succeeded" exit_code="0">\nok\n</background_job_completed>';
    assert.equal(isBackgroundJobNotice(wakeXml), true);
    assert.equal(isInternalContinuationPrompt(wakeXml), true);
    assert.equal(extractUserPromptText([{ type: "text", text: wakeXml }]), "");
  });
});
