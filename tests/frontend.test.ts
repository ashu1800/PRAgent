import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { matchesHotkey } from "../src/components/layout/shellHotkeys.ts";

import { createPlayer } from "../src/lib/backdrop/playback.ts";
import { createPartialEditBatch } from "../src/lib/partialEditBatch.ts";
import {
  bashCommandTitle,
  compactDiffFileLabels,
  computeCacheHitRatePct,
  computeSessionMetrics,
  deriveFallbackSessionTitle,
  truncateSessionTitle,
    extractPartialToolArgs,
  extractThinkingPreview,
  extractUserPromptText,
  filterScopedModels,
  formatCacheHitRate,
  formatCompactToolName,
  formatElapsedDuration,
  formatThinkingDuration,
  formatToolDuration,
  formatTtftDuration,
  isBackgroundJobNotice,
  isBackgroundJobNoticeEntry,
  isGoalContinuePrompt,
  isInternalContinuationPrompt,
  normalizeWorkspacePathKey,
  pickCompactToolArg,
  reorderWorkspaceOrder,
  resolveWorkspaceDropTarget,
  sortWorkspaceGroups,
  toRelativeDisplayPath,
} from "../src/lib/agentHelpers.ts";
import {
  groupEntriesIntoTurns,
  lastRetryablePromptEntry,
  mergePendingEntries,
  queuedEntry,
  summarizeTurnDiff,
  windowTurnGroups,
  withSteeringTurns,
} from "../src/lib/chatTurns.ts";
import {
  countMergedStreamProcessPrefix,
  hasTrailingProcessEntries,
  hasTrailingProcessToolCall,
  isToolSummaryError,
  LIVE_PROCESS_ENTRY_ID,
  planProcessSegments,
  summarizeToolOutcomes,
  toolOutcome,
} from "../src/lib/processSegments.ts";
import { applyComputerUseStatus, computerApprovalIssue, computerAuthorizationIssue, computerDesktopChangeHint, computerHostReadback, computerReceiptLabel, computerRunInfo, computerToolAction, computerUseIssue, computerUseRecipientKey, findComputerScreenshot, isComputerCommand, isComputerInput, isComputerPointTool, isComputerToolName, keyName, resolveComputerUseRecipient, sanitizeComputerUseEndpoint } from "../src/lib/computerTool.ts";
import { describeRunningCall, summarizeCompletedCalls } from "../src/lib/toolSummary.ts";
import { webSearchSources } from "../src/lib/webSearch.ts";
import { resolveSummaryIconKind, resolveToolIconKind } from "../src/lib/processIcon.ts";
import {
  codeRefactorModifiedPaths,
  countTextLines,
  diffLineCounts,
  getLiveFileStats,
  isCodeRefactorWrite,
  readCodeRefactorFiles,
  toolModifiedPaths,
} from "../src/lib/liveFileStats.ts";
import { applyContextUsage, describeRingArc, formatByteSize, formatContextTokens, getContextBreakdown, withModelContextWindow } from "../src/lib/contextStats.ts";
import { defaultReasoningLevelsForModel, inferModelCapabilities } from "../src/lib/modelCapabilities.ts";
import {
  availableReasoningLevels,
  nextReasoningLevel,
  modelThinkingLevels,
  clampThinkingLevel,
  resolveThinkingLevel,
  sameReasoningLevels,
} from "../src/lib/modelPresets.ts";
import { appendTraceEvent } from "../src/lib/runTrace.ts";
import { teamBlockers, updateTaskAttention, type TaskReminderItem } from "../src/lib/taskReminders.ts";
import {
  installCurrentSessionTaskAttention,
  runTaskAttentionItems,
} from "../src/stores/sessionTaskAttention.ts";
import { durations } from "../src/lib/motionTokens.ts";
import {
  advanceSmoothCursor,
  sparseBurstHorizonMs,
  updateBurstCadenceMs,
} from "../src/lib/streamSmoothing.ts";
import {
  matchesSidebarWorkspaceQuery,
  shouldShowSidebarSessionFold,
  splitSidebarSessions,
} from "../src/lib/sidebarSessions.ts";
import {
  computeSendFlightArch,
  computeSendFlightControlPoint,
  computeSendFlightGeometry,
  SEND_FLIGHT_DURATION_MS,
  sendFlightCurvePoint,
} from "../src/lib/sendFlightGeometry.ts";
import {
  formatBackgroundJobNotice,
  isTerminalJobStatus,
} from "../src/lib/backgroundJobNotice.ts";
import {
  blendWaitSample,
  isSilentModelWait,
  isWaitOvertime,
  waitOvertimeThreshold,
} from "../src/lib/waitSignal.ts";
import { splitStreamingMarkdownBlocks } from "../src/lib/markdownBlocks.ts";
import { resolveProviderIconKey } from "../src/lib/providerBrand.ts";
import { generateProviderId, getProviderDisplayName } from "../src/components/settings/providerConfig.ts";
import { wheelTargetsNestedScroller } from "../src/lib/scroll.ts";
import { bytesToBase64, parseImageDataUrl, resolveClipboardMime } from "../src/lib/imageData.ts";
import { formatGoalDuration, goalActiveElapsedMs } from "../src/lib/goalDuration.ts";
import { normalizeTodoText, summarizeTodoList, todoStatusI18nKey } from "../src/lib/todoList.ts";
import {
  HERO_DRAFT_KEY,
  MAX_IMAGE_BASE64_CHARS,
  parsePersistedDrafts,
  serializeDrafts,
  writePersistedDrafts,
} from "../src/lib/draftPersistence.ts";
import { DraftShelfError, useDraftShelf } from "../src/stores/useDraftShelf.ts";
import {
  appendQueuedInputToDraft,
  assignDraftToNewSession,
  hasUserPrompt,
  installForkDraft,
  preserveDraftAsHero,
  removeSessionDraft,
  selectDraftForNewSession,
} from "../src/stores/sessionDraftLifecycle.ts";
import {
  appendCapped,
  createSessionDeltaBuffer,
  finalizeOpenThinking,
  type DeltaRunState,
} from "../src/stores/sessionDeltaBuffer.ts";
import {
  createEmptyRunState,
  projectRunState,
} from "../src/stores/sessionRunState.ts";
import {
  applyApprovalEvent,
  createEmptyApprovalState,
  type PendingPlanReview,
} from "../src/stores/sessionApprovalState.ts";
import { createEmptyStreamingState } from "../src/stores/sessionStreamingState.ts";
import {
  createEmptyCompactionState,
  finishCompaction,
  startCompaction,
  updateCompactionProgress,
} from "../src/stores/sessionCompactionState.ts";
import {
  createToolResultEntry,
  finishToolExecution,
  readyToolCall,
  startToolCall,
  startToolExecution,
} from "../src/stores/sessionToolEvents.ts";
import {
  applySessionInteractionEvent,
  updatePlanMode,
} from "../src/stores/sessionInteractionEvents.ts";
import {
  finishSessionRun,
  replaceSessionQueues,
  retrySessionRun,
  setSessionCompacting,
  startAssistantMessage,
  startSessionRun,
  startSessionTurn,
  startThinkingSegment,
} from "../src/stores/sessionRunEvents.ts";
import {
  buildAssistantEntry,
  finishAssistantMessage,
} from "../src/stores/sessionMessageEvents.ts";
import {
  appendLoadedSessionEntry,
  appendPendingSessionEntry,
  applySessionContextStats,
  setLoadedSessionEntryLabel,
} from "../src/stores/sessionEntryEvents.ts";
import { renameSessionInState } from "../src/stores/sessionRenameEvents.ts";
import { createSessionTimelineActions } from "../src/stores/sessionTimelineActions.ts";
import {
  BUILTIN_INSTRUCTIONS_PLUGIN_ID,
  BUILTIN_PROGRESS_RULES_PLUGIN_ID,
  builtinPluginKey,
  listBuiltinPlugins,
  listPluginToolTabs,
  mergeBuiltinPlugins,
  PLUGIN_CAPABILITY_LABEL_KEYS,
  pluginAllowsHostMethod,
  pluginCapabilityLabel,
  pluginMinHostVersionLabel,
  pluginPermissionSummaryText,
  setBuiltinPluginEnabled,
  pluginCommandSyntax,
  pluginPromptSyntax,
  isPluginPromptInvocation,
} from "../src/lib/plugins.ts";
import { createSubagentActions, type SubagentStoreState } from "../src/stores/subagentActions.ts";
import {
  createEmptySubagentState,
  removeSubagentSessionState,
  updateSubagentTreeState,
} from "../src/stores/sessionSubagentState.ts";
import {
  applyGitDiffError,
  applyGitDiffSuccess,
  applyWorkspaceTree,
  createEmptyWorkspaceState,
  resetWorkspaceForCwd,
  setWorkspaceTreeSplitPct,
} from "../src/stores/workspaceState.ts";
import { createSessionModelActions } from "../src/stores/sessionModelActions.ts";
import { createSessionPlanActions } from "../src/stores/sessionPlanActions.ts";
import { createSessionGoalActions } from "../src/stores/sessionGoalActions.ts";
import { createSessionReviewActions } from "../src/stores/sessionReviewActions.ts";
import {
  createTimelineUiActions,
  DEFAULT_TIMELINE_UI,
  type TimelineUiStoreState,
} from "../src/stores/timelineUiActions.ts";
import type {
  DisplayEntry,
  GitWorkspaceDiff,
  GoalState,
  SubagentTreeSnapshot,
  ThinkingLevel,
  ToolResultDetails,
} from "../src/types/ipc.ts";
import { filterDesktopChangedRegions } from "../src/types/ipc.ts";
import {
  applySessionWorkspaceEvent,
  sessionWorkspaceAttention,
} from "../src/stores/sessionWorkspaceEvents.ts";
import {
  adjustBottomSpacerForAutoCollapse,
  BOTTOM_SLACK_PX,
  bottomScrollTop,
  hasHiddenConversationTail,
  hasHiddenTail,
  planScrollCorrection,
  trimBottomSpacerOnIdleScroll,
} from "../src/lib/scrollAnchor.ts";
import {
  SLIDE_MAX_MS,
  SLIDE_MAX_PX,
  SLIDE_MIN_MS,
  nextSlideFrom,
  resolveSlideGrowthPx,
  shouldSlide,
  slideDurationMs,
  pixelAlignedSlide,
  smoothGrowthGapMs,
} from "../src/lib/streamSlide.ts";
import {
  isCollapseBusy,
  markCollapseBusy,
  resetUserLayoutIntent,
} from "../src/lib/layoutIntent.ts";
import {
  filterAndRankPaletteItems,
  selectDefaultPaletteItems,
} from "../src/lib/commandPalette.ts";
import { appToast, trimToastItems, useToastStore } from "../src/lib/toast.ts";
import { settleToastRemaining, toastProgressScale } from "../src/lib/toastCountdown.ts";
import { highlightCodeHtml, inferLangFromPath, peekHighlightedHtml, resolveShikiThemeName } from "../src/lib/shiki.ts";
import {
  resolveSidebarSessionBadge,
  shouldSendSystemNotification,
  summarizeNotificationText,
  summarizeWorkspaceStatus,
} from "../src/lib/sessionNotifications.ts";
import {
  groupUserMessageContent,
  isSafeUserLinkUrl,
  parseUserFileReferenceSegments,
  parseUserTextSegments,
  splitAttachedFiles,
  stripUserFileReferences,
} from "../src/lib/userMessageLayout.ts";

import {
  extractFileName,
  getFileTypeTone,
  isBrowserOpenableFile,
  isLocalFileHref,
  isMarkdownFileRef,
  isProbableInlineFileCode,
  parseFileHrefPath,
  fileLineRange,
  stripFileLocationSuffix,
} from "../src/lib/filePresentation.ts";
import { resolveDownloadsFolderRelativePath, resolveLocalFileAbsolutePath } from "../src/lib/localFileLinks.ts";
import {
  buildHeatmapGrid,
  buildModelChartData,
  buildTokenBreakdownItems,
  buildUsageModelRows,
  computeCacheHitRate,
  computeNiceAxisCeiling,
  formatUsageTokens,
  formatUsageUsd,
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
import type { ResolvedModel, SessionLoadedState, TimelineAnnotation, TimelineTask, TimelineTree } from "../src/types/ipc.ts";
import { applyGithubAlertsAst, parseAlertMarker, type MdastNode } from "../src/lib/markdownAlerts.ts";
import { applyMarkdownFileLinksAst } from "../src/lib/markdownFileLinks.ts";
import { calculateTokenCostUsd, formatUsd, lookupBuiltinModelCost } from "../src/lib/modelPricing.ts";
import { summarizeComposerMetrics, summarizeSessionPanelMetrics } from "../src/lib/sessionMetrics.ts";
import { mergeFileToolCalls } from "../src/lib/fileRowMerge.ts";
import {
  applyDomChatContentWidth,
  applyDomComposerWidth,
  applyDomExperiencePrefs,
  clampChatContentWidth,
  clampComposerWidth,
  DEFAULT_EXPERIENCE_PREFS,
  loadExperiencePrefs,
  sanitizeExperiencePrefs,
  saveExperiencePrefs,
} from "../src/lib/experiencePrefs.ts";
import { getRevisionChain, isSupersededSessionPath, recordRevision } from "../src/lib/revisionHistory.ts";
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

it("derives supported thinking levels and clamps stale catalog entries", () => {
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
  assert.deepEqual(modelThinkingLevels(model), ["off", "max"]);
  assert.deepEqual(modelThinkingLevels(bothModel), ["off", "xhigh", "max"]);
  assert.deepEqual(modelThinkingLevels(defaultModel), ["off", "minimal", "low", "medium", "high", "xhigh"]);
  assert.equal(resolveThinkingLevel("max", ["off", "xhigh"]), "xhigh");
  assert.equal(resolveThinkingLevel("xhigh", ["off", "max"]), "max");
  assert.equal(resolveThinkingLevel("max", ["off", "xhigh", "max"]), "max");
  assert.equal(resolveThinkingLevel("xhigh", ["off", "xhigh", "max"]), "xhigh");
  // A stale session level that the (possibly updated) model no longer supports must clamp to the
  // nearest supported tier instead of rendering as the slider's first option, "off".
  assert.equal(clampThinkingLevel("max", ["off", "low", "high", "max"]), "max");
  assert.equal(clampThinkingLevel("xhigh", ["off", "low", "high", "max"]), "max");
  assert.equal(clampThinkingLevel("medium", ["off", "low", "high", "max"]), "high");
  assert.equal(clampThinkingLevel("minimal", ["off", "low", "high", "max"]), "low");
  assert.equal(clampThinkingLevel("max", ["off", "xhigh"]), "xhigh");
  assert.equal(clampThinkingLevel("high", ["off"]), "off");
  assert.equal(clampThinkingLevel("off", ["off", "high"]), "off");
  assert.equal(clampThinkingLevel("high", []), "high");
});

describe("draft persistence", () => {
  const image = (data: string) => ({ data, mimeType: "image/png" });

  it("parses a valid snapshot and keeps text with images", () => {
    const raw = JSON.stringify({
      version: 1,
      drafts: {
        s1: { text: "hello", images: [image("AAA")], updatedAt: 1 },
        [HERO_DRAFT_KEY]: { text: "hero", images: [], updatedAt: 2 },
      },
    });
    assert.deepEqual(parsePersistedDrafts(raw), {
      s1: { text: "hello", images: [image("AAA")] },
      [HERO_DRAFT_KEY]: { text: "hero", images: [] },
    });
  });

  it("ignores malformed payloads instead of throwing", () => {
    assert.deepEqual(parsePersistedDrafts(null), {});
    assert.deepEqual(parsePersistedDrafts("not json"), {});
    assert.deepEqual(parsePersistedDrafts('{"version":9}'), {});
    assert.deepEqual(parsePersistedDrafts("[]"), {});
  });

  it("drops empty drafts and invalid image entries", () => {
    const raw = JSON.stringify({
      version: 1,
      drafts: {
        empty: { text: "", images: [], updatedAt: 1 },
        badImage: { text: "keep", images: [image("A"), { nope: true }], updatedAt: 2 },
      },
    });
    assert.deepEqual(parsePersistedDrafts(raw), {
      badImage: { text: "keep", images: [image("A")] },
    });
  });

  it("keeps only the newest drafts up to the limit", () => {
    const drafts = Object.fromEntries(
      ["a", "b", "c"].map((k) => [k, { text: k, images: [] }])
    );
    const raw = serializeDrafts(drafts, { a: 1, b: 3, c: 2 }, 99, { maxDrafts: 2 });
    assert.deepEqual(Object.keys(JSON.parse(raw).drafts).sort(), ["b", "c"]);
  });

  it("skips an oversized draft without blocking other sessions", () => {
    const raw = serializeDrafts(
      { big: { text: "x".repeat(11), images: [] }, small: { text: "ok", images: [] } },
      { big: 2, small: 1 },
      1,
      { maxTextChars: 10 }
    );
    assert.deepEqual(Object.keys(JSON.parse(raw).drafts), ["small"]);
  });

  it("sheds over-budget images while preserving newest and older draft text", () => {
    const raw = serializeDrafts(
      {
        newest: { text: "first", images: [image("AAAA")] },
        older: { text: "second", images: [image("BBBB")] },
      },
      { newest: 2, older: 1 },
      1,
      { maxImageChars: 4 }
    );
    assert.deepEqual(JSON.parse(raw).drafts, {
      newest: { text: "first", images: [image("AAAA")], updatedAt: 2 },
      older: { text: "second", images: [], updatedAt: 1 },
    });
  });

  it("does not persist an empty hero draft", () => {
    const raw = serializeDrafts({ [HERO_DRAFT_KEY]: { text: "", images: [] } }, {}, 1);
    assert.ok(raw);
    assert.deepEqual(JSON.parse(raw).drafts, {});
  });

  it("does not replace the previous snapshot when storage quota is exceeded", () => {
    const previous = "previous-snapshot";
    const writes: string[] = [];
    const fakeStorage = {
      getItem: () => previous,
      removeItem: () => assert.fail("must not delete existing persisted drafts"),
      setItem: (_key: string, value: string) => {
        writes.push(value);
        if (Object.keys(JSON.parse(value).drafts).length > 1) throw new Error("QuotaExceededError");
      },
    };
    (globalThis as Record<string, unknown>).window = { localStorage: fakeStorage };
    try {
      const ok = writePersistedDrafts({
        newest: { text: "keep newest", images: [image("image-new")] },
        older: { text: "older", images: [image("image-old")] },
      }, { newest: 2, older: 1 }, 3);
      assert.equal(ok, false);
      assert.equal(writes.length, 1);
      assert.equal(Object.keys(JSON.parse(writes[0]).drafts).length, 2);
    } finally {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it("keeps a large image that fits the draft budget", () => {
    let stored = "";
    const fakeStorage = {
      getItem: () => null,
      removeItem: () => assert.fail("must not delete persisted drafts"),
      setItem: (_key: string, value: string) => { stored = value; },
    };
    (globalThis as Record<string, unknown>).window = { localStorage: fakeStorage };
    try {
      const imageData = "x".repeat(2_000_001);
      const ok = writePersistedDrafts(
        { newest: { text: "keep me", images: [image(imageData)] }, other: { text: "other session", images: [] } },
        { newest: 2, other: 1 },
        3,
      );
      assert.equal(ok, true);
      const persisted = parsePersistedDrafts(stored);
      assert.equal(persisted.newest.text, "keep me");
      assert.equal(persisted.newest.images.length, 1);
      assert.equal(persisted.newest.images[0].data.length, imageData.length);
      assert.equal(persisted.other.text, "other session");
    } finally {
      delete (globalThis as Record<string, unknown>).window;
    }
  });

  it("preserves the previous snapshot when an image exceeds the draft budget", () => {
    const previous = JSON.stringify({
      version: 1,
      drafts: { saved: { text: "already saved", images: [image("old")], updatedAt: 1 } },
    });
    const writes: string[] = [];
    const fakeStorage = {
      getItem: () => previous,
      removeItem: () => assert.fail("must not delete existing persisted drafts"),
      setItem: (_key: string, value: string) => { writes.push(value); },
    };
    (globalThis as Record<string, unknown>).window = { localStorage: fakeStorage };
    try {
      const ok = writePersistedDrafts(
        {
          newest: { text: "keep me", images: [image("x".repeat(MAX_IMAGE_BASE64_CHARS + 1))] },
          other: { text: "other session", images: [] },
        },
        { newest: 2, other: 1 },
        3,
      );
      assert.equal(ok, false);
      assert.equal(writes.length, 0);
      assert.equal(fakeStorage.getItem(), previous);
    } finally {
      delete (globalThis as Record<string, unknown>).window;
    }
  });
});

describe("saved draft shelf", () => {
  it("keeps every draft image and preserves the shelf when storage fails", () => {
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const values = new Map<string, string>();
    let failWrites = false;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => {
          if (failWrites) throw new Error("QuotaExceededError");
          values.set(key, value);
        },
        removeItem: (key: string) => { values.delete(key); },
      },
    });
    try {
      useDraftShelf.getState().clear("scope");
      useDraftShelf.getState().save("scope", {
        text: "",
        images: [{ data: "A".repeat(3_000_000), mimeType: "image/png", name: "first.png" }],
      });
      useDraftShelf.getState().save("scope", {
        text: "second",
        images: [{ data: "B".repeat(2_500_000), mimeType: "image/png", name: "second.png" }],
      });
      let drafts = useDraftShelf.getState().drafts;
      assert.equal(drafts.length, 2);
      assert.equal(drafts[0].images[0].data.length, 2_500_000);
      assert.equal(drafts[1].images[0].data.length, 3_000_000);

      failWrites = true;
      assert.throws(
        () => useDraftShelf.getState().save("scope", { text: "third", images: [] }),
        DraftShelfError
      );
      drafts = useDraftShelf.getState().drafts;
      assert.equal(drafts.length, 2);
      assert.equal(drafts[0].text, "second");
      const persisted = JSON.parse(values.get("pragent-saved-drafts-v1:scope") ?? "[]") as Array<{
        images: Array<{ data: string }>;
      }>;
      assert.equal(persisted.length, 2);
      assert.equal(persisted[0].images[0].data.length, 2_500_000);
      assert.equal(persisted[1].images[0].data.length, 3_000_000);
    } finally {
      if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
      useDraftShelf.setState({ drafts: [], scope: "__hero__" });
    }
  });
});

describe("session draft lifecycle", () => {
  const message = (role: "user" | "assistant") => ({
    kind: "message" as const,
    id: role,
    timestamp: "2026-12-14T00:00:00.000Z",
    message: role === "user"
      ? { role, content: [{ type: "text" as const, text: "prompt" }], timestamp: 0 }
      : {
          role,
          content: [{ type: "text" as const, text: "reply" }],
          api: "openai" as const,
          provider: "test",
          model: "test-model",
          timestamp: 0,
        },
  });

  it("recognizes user messages as the point where a session owns its history", () => {
    assert.equal(hasUserPrompt([message("assistant")]), false);
    assert.equal(hasUserPrompt([message("assistant"), message("user")]), true);
    assert.equal(hasUserPrompt(undefined), false);
  });

  it("carries an untouched session draft before falling back to the hero draft", () => {
    const sessionDraft = { text: "session text", images: [] };
    const heroDraft = { text: "hero text", images: [] };
    assert.equal(selectDraftForNewSession({
      sessionId: "s1",
      hasUserPrompt: false,
      draft: sessionDraft,
    }, heroDraft), sessionDraft);
    assert.equal(selectDraftForNewSession({
      sessionId: "s1",
      hasUserPrompt: true,
      draft: sessionDraft,
    }, heroDraft), heroDraft);
    assert.equal(selectDraftForNewSession({
      sessionId: "s1",
      hasUserPrompt: false,
      draft: { text: "", images: [] },
    }, heroDraft), heroDraft);
    const imageOnlyDraft = { text: "", images: [{ data: "image", mimeType: "image/png" }] };
    assert.equal(selectDraftForNewSession({
      sessionId: "s1",
      hasUserPrompt: false,
      draft: imageOnlyDraft,
    }, heroDraft), imageOnlyDraft);
  });

  it("preserves only a non-empty draft from a different untouched session", () => {
    const draft = { text: "unsent", images: [] };
    const drafts = { s1: draft };
    const emptyDrafts = {};
    const previous = { sessionId: "s1", entries: [] };
    const preserved = preserveDraftAsHero(drafts, previous, "s2", "", []);
    assert.equal(preserved[HERO_DRAFT_KEY], draft);
    const mirroredDraft = { text: "composer mirror", images: [] };
    const preservedMirror = preserveDraftAsHero({}, previous, "s2", mirroredDraft.text, mirroredDraft.images);
    assert.deepEqual(preservedMirror[HERO_DRAFT_KEY], mirroredDraft);
    assert.equal(preserveDraftAsHero(drafts, previous, "s1", "", []), drafts);
    assert.equal(preserveDraftAsHero(drafts, {
      sessionId: "s1",
      entries: [message("user")],
    }, "s2", "", []), drafts);
    assert.equal(preserveDraftAsHero(emptyDrafts, previous, "s2", "", []), emptyDrafts);
  });

  it("restores queued text after the draft and appends queued images", () => {
    const existingImage = { data: "first", mimeType: "image/png" };
    const queuedImage = { data: "second", mimeType: "image/jpeg" };
    assert.deepEqual(appendQueuedInputToDraft({
      text: "existing",
      images: [existingImage],
    }, "queued", [queuedImage]), {
      text: "existing\nqueued",
      images: [existingImage, queuedImage],
    });
    assert.deepEqual(appendQueuedInputToDraft({ text: "existing", images: [] }, "", []), {
      text: "existing",
      images: [],
    });
    assert.deepEqual(appendQueuedInputToDraft({ text: "", images: [] }, "queued", []), {
      text: "queued",
      images: [],
    });
  });

  it("assigns the selected draft to a new session and consumes the hero draft", () => {
    const heroDraft = { text: "hero", images: [] };
    const otherDraft = { text: "other", images: [] };
    const drafts = { [HERO_DRAFT_KEY]: heroDraft, other: otherDraft };
    const assigned = assignDraftToNewSession(drafts, "new", heroDraft);
    assert.deepEqual(assigned, { other: otherDraft, new: heroDraft });
    assert.equal(drafts[HERO_DRAFT_KEY], heroDraft);
    assert.deepEqual(assignDraftToNewSession(drafts, "new", undefined), { other: otherDraft });
    assert.deepEqual(assignDraftToNewSession(drafts, "new", { text: "", images: [] }), { other: otherDraft });
  });

  it("removes only the deleted session draft", () => {
    const drafts = {
      deleted: { text: "remove", images: [] },
      keep: { text: "keep", images: [] },
      [HERO_DRAFT_KEY]: { text: "hero", images: [] },
    };
    assert.deepEqual(removeSessionDraft(drafts, "deleted"), {
      keep: drafts.keep,
      [HERO_DRAFT_KEY]: drafts[HERO_DRAFT_KEY],
    });
    assert.equal(removeSessionDraft(drafts, undefined), drafts);
    assert.ok(drafts.deleted);
  });

  it("installs a fork prompt in the fork session while preserving other drafts", () => {
    const existing = { text: "existing", images: [] };
    const forkDraft = { text: "fork prompt", images: [{ data: "image", mimeType: "image/png" }] };
    const drafts = { original: existing };
    const installed = installForkDraft(drafts, "fork", forkDraft);
    assert.equal(installed.draftsBySession.original, existing);
    assert.equal(installed.draftsBySession.fork, forkDraft);
    assert.equal(installed.draft, forkDraft);
    assert.deepEqual(installForkDraft(drafts, "empty-fork", undefined), {
      draftsBySession: drafts,
      draft: { text: "", images: [] },
    });
  });
});

describe("WebGL2 backdrop playback", () => {
  function clock() {
    const saved = {
      requestAnimationFrame: globalThis.requestAnimationFrame,
      cancelAnimationFrame: globalThis.cancelAnimationFrame,
    };
    let pending: FrameRequestCallback | undefined;
    globalThis.requestAnimationFrame = (cb) => { pending = cb; return 1; };
    globalThis.cancelAnimationFrame = () => { pending = undefined; };
    const times: number[] = [];
    const player = createPlayer({ configure() {}, draw(seconds) { times.push(seconds); } }, 60);
    const update = (running: boolean) => player.update({ width: 900, height: 250, dpr: 1.25, dark: true, running });
    return {
      times, update,
      tick: (now: number) => pending?.(now),
      close() {
        player.dispose();
        for (const [name, fn] of Object.entries(saved)) {
          if (fn === undefined) Reflect.deleteProperty(globalThis, name);
          else Reflect.set(globalThis, name, fn);
        }
      },
    };
  }

  it("keeps a three-refresh cadence on a jittery 180 Hz display and skips paused time", (t) => {
    let now = 60.1;
    t.mock.method(performance, "now", () => now);
    const c = clock();
    t.after(c.close);
    c.update(true);
    for (const stamp of [70.1, 75.7, 81.7, 86.7, 92.3, 97.9, 103.4, 109.7, 114.5, 120.1, 125.6, 131.2]) {
      c.tick(stamp);
    }
    assert.deepEqual(c.times.map((s) => Math.round((s - 1.6) * 1000)), [0, 22, 38, 54, 71]);
    c.update(false);
    c.tick(800);
    now = 1040;
    c.update(true);
    c.tick(1057);
    assert.equal(c.times.length, 6);
    assert.ok(Math.abs(c.times[5] - c.times[4] - 0.017) < 1e-6);
    c.tick(1101.4); // Worker 中途漏了 33 ms 的刷新回调。
    c.tick(1106.9);
    assert.equal(c.times.length, 7);
    c.tick(1118.1);
    assert.equal(c.times.length, 8);
    c.tick(1145.9);
    c.tick(1151.4);
    assert.equal(c.times.length, 9);
  });

  it("retains the 60 FPS target on fractional refresh ratios without catch-up draws", (t) => {
    t.mock.method(performance, "now", () => 0);
    for (const hz of [60, 90, 120, 144, 165, 180]) {
      const c = clock();
      try {
        c.update(true);
        for (let i = 1; i <= hz * 2; i++) c.tick(i * 1000 / hz);
        assert.ok(Math.abs(c.times.length - 121) <= 1, `${hz} Hz`);
        const before = c.times.length;
        c.tick(2600);
        assert.equal(c.times.length, before + 1);
        assert.ok(Math.abs(c.times.at(-1)! - 4.2) < 1e-6);
      } finally {
        c.close();
      }
    }
  });
});

describe("session delta buffer", () => {
  interface TestRunState extends DeltaRunState {}

  function emptyRunState(): TestRunState {
    return {
      waitingForModel: true,
      streaming: {
        entryId: "entry",
        parts: [],
        startedAt: 0,
        thinkingStartedAt: {},
        thinkingDurationMs: {},
        toolArgsBuffers: {},
      },
      liveTools: {},
      liveInlineBash: null,
    };
  }

  it("coalesces text deltas per frame and flushes sessions independently", () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (callback) => {
      frames.push(callback);
      return frames.length;
    };
    try {
      const states: Record<string, TestRunState> = {
        first: emptyRunState(),
        second: emptyRunState(),
      };
      const buffer = createSessionDeltaBuffer<TestRunState>((sessionId, update) => {
        states[sessionId] = update(states[sessionId]);
      });

      buffer.enqueueStreamDelta("first", "text", 0, "hel");
      buffer.enqueueStreamDelta("first", "text", 0, "lo");
      buffer.enqueueStreamDelta("second", "text", 0, "other");
      assert.equal(frames.length, 1);
      assert.deepEqual(states.first.streaming?.parts, []);

      buffer.flush("first");
      assert.deepEqual(states.first.streaming?.parts, [{ type: "text", text: "hello" }]);
      assert.deepEqual(states.second.streaming?.parts, []);

      frames[0](0);
      assert.deepEqual(states.second.streaming?.parts, [{ type: "text", text: "other" }]);
      assert.equal(states.first.waitingForModel, false);
    } finally {
      if (originalRequestAnimationFrame) {
        globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      } else {
        delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
      }
    }
  });

  it("discards buffered deltas and caps live output to the newest two million characters", () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (callback) => {
      frames.push(callback);
      return frames.length;
    };
    try {
      const state = emptyRunState();
      const buffer = createSessionDeltaBuffer<TestRunState>((_sessionId, update) => {
        Object.assign(state, update(state));
      });
      buffer.enqueueStreamDelta("session", "text", 0, "discard me");
      buffer.discard("session");
      frames[0](0);
      assert.deepEqual(state.streaming?.parts, []);
      assert.equal(appendCapped("a".repeat(2_000_000), "bc"), "a".repeat(1_999_998) + "bc");
    } finally {
      if (originalRequestAnimationFrame) {
        globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      } else {
        delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
      }
    }
  });

  it("merges tool argument, tool output, and inline bash deltas", () => {
    const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
    const frames: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = (callback) => {
      frames.push(callback);
      return frames.length;
    };
    try {
      const state = emptyRunState();
      state.streaming!.parts = [{
        type: "toolCall",
        id: "call-1",
        name: "write_file",
        arguments: {},
      }];
      state.liveTools["call-1"] = { arguments: {}, output: "old" };
      state.liveInlineBash = { output: "bash" };
      const buffer = createSessionDeltaBuffer<TestRunState>((_sessionId, update) => {
        Object.assign(state, update(state));
      });

      buffer.enqueueStreamDelta("session", "toolArgs", 0, '{"path":"next.ts"}');
      buffer.enqueueToolOutputDelta("session", "call-1", " output");
      buffer.enqueueInlineBashDelta("session", " command");
      buffer.flush("session");

      assert.deepEqual(state.streaming?.parts[0], {
        type: "toolCall",
        id: "call-1",
        name: "write_file",
        arguments: { path: "next.ts" },
      });
      assert.deepEqual(state.liveTools["call-1"], {
        arguments: { path: "next.ts" },
        output: "old output",
      });
      assert.deepEqual(state.liveInlineBash, { output: "bash command" });
      assert.equal(state.waitingForModel, false);
    } finally {
      if (originalRequestAnimationFrame) {
        globalThis.requestAnimationFrame = originalRequestAnimationFrame;
      } else {
        delete (globalThis as { requestAnimationFrame?: typeof requestAnimationFrame }).requestAnimationFrame;
      }
    }
  });

  it("finalizes each unfinished thinking segment once", () => {
    const streaming = {
      entryId: "entry",
      parts: [],
      startedAt: 0,
      thinkingStartedAt: { 0: 10, 1: 30 },
      thinkingDurationMs: { 1: 5 },
      toolArgsBuffers: {},
    };
    const durations = finalizeOpenThinking(streaming, 50);
    assert.deepEqual(durations, { 0: 40, 1: 5 });
    assert.equal(finalizeOpenThinking({ ...streaming, thinkingDurationMs: durations }, 60), durations);
  });
});

describe("session run state", () => {
  it("creates independent empty collections for each run", () => {
    const first = createEmptyRunState();
    const second = createEmptyRunState();
    assert.deepEqual(first, {
      trace: [],
      runId: null,
      isRunning: false,
      runStartedAt: null,
      waitingForModel: false,
      lastRunStatus: null,
      isCompacting: false,
      compactionStartedAt: null,
      compactionProgress: null,
      retryInfo: null,
      compactionNotice: null,
      cacheWarning: null,
      lastError: null,
      steeringQueue: [],
      followUpQueue: [],
      streaming: null,
      liveTools: {},
      liveInlineBash: null,
      pendingPlanReview: null,
      pendingToolApproval: null,
      pendingUserQuestion: null,
      computerUse: null,
      pendingEntries: [],
    });
    assert.notEqual(first.trace, second.trace);
    assert.notEqual(first.liveTools, second.liveTools);
  });

  it("keeps approval and streaming state isolated as separate boundaries", () => {
    const approval = applyApprovalEvent(createEmptyApprovalState(), {
      type: "toolApprovalRequested",
      approvalId: "approval-1",
      toolCallId: "call-1",
      toolName: "write",
      arguments: { path: "file.ts" },
    }, "s1", "run-1");
    const streaming = createEmptyStreamingState();

    assert.equal(approval.pendingToolApproval?.approvalId, "approval-1");
    assert.equal(streaming.streaming, null);
    assert.deepEqual(streaming.liveTools, {});
    assert.notEqual(approval, createEmptyApprovalState());
    assert.notEqual(streaming.liveTools, createEmptyStreamingState().liveTools);
  });

  it("keeps compaction timing stable while progress updates", () => {
    const started = startCompaction(createEmptyCompactionState(), "manual", 10);
    const progress = updateCompactionProgress(started, {
      phase: "summarizing",
      reason: "manual",
      round: 1,
      completedChunks: 1,
      totalChunks: 2,
      receivedChars: 12,
      requestCount: 1,
      splitCount: 0,
    }, 20);
    assert.equal(started.compactionStartedAt, 10);
    assert.equal(progress.compactionStartedAt, 10);
    assert.equal(progress.compactionProgress?.receivedChars, 12);
    assert.deepEqual(finishCompaction(), createEmptyCompactionState());
  });

  it("ignores late compaction progress after compaction has finished", () => {
    const finished = finishCompaction();
    const late = updateCompactionProgress(finished, {
      phase: "summarizing",
      reason: "manual",
      round: 1,
      completedChunks: 0,
      totalChunks: 1,
      receivedChars: 80,
      requestCount: 1,
      splitCount: 0,
    }, 40);
    assert.equal(late.isCompacting, false);
    assert.equal(late.compactionProgress, null);
    assert.deepEqual(late, createEmptyCompactionState());
  });

  it("keeps Computer Use status scoped to one live run and ordered across tasks", () => {
    const run = startSessionRun(createEmptyRunState(), "r", 1);
    const event = {
      type: "computerUseStatus", runId: "r", taskId: "a", seq: 2,
      mode: "fast", phase: "observing", observing: true,
    } as const;
    const active = applyComputerUseStatus(run, event);
    assert.equal(active.computerUse, event);
    assert.equal(applyComputerUseStatus(active, { ...event, seq: 1 }), active);
    assert.equal(applyComputerUseStatus(active, { ...event, runId: "old", seq: 3 }), active);
    const ended = applyComputerUseStatus(active, { ...event, phase: "ended", observing: false, seq: 3 });
    assert.equal(applyComputerUseStatus(ended, { ...event, seq: 4 }), ended);
    const next = applyComputerUseStatus(ended, { ...event, taskId: "b", seq: 5 });
    assert.equal(next.computerUse?.taskId, "b");
    assert.equal(applyComputerUseStatus(next, event), next);
    const stopped = finishSessionRun(next, "r", "aborted", null);
    assert.equal(stopped.computerUse, null);
    assert.equal(applyComputerUseStatus(stopped, { ...event, seq: 6 }), stopped);
  });

  it("drops stale Computer Use previews on correction, not submitted actions", () => {
    const run = startSessionRun(createEmptyRunState(), "r", 1);
    const running = startToolExecution(run, "submitted", "computer_click", 2);
    const preview = startToolCall(startAssistantMessage(running, "pending", 3), 0, "old", "computer_type", 4);
    const next = applyComputerUseStatus(preview, {
      type: "computerUseStatus", runId: "r", taskId: "task", seq: 3,
      mode: "standard", phase: "steering", observing: false,
    });
    assert.equal(next.streaming, null);
    assert.equal(next.liveTools.old, undefined);
    assert.equal(next.liveTools.submitted.status, "running");
  });

  it("projects the requested run fields and scopes the running session id", () => {
    const state = createEmptyRunState();
    state.isRunning = true;
    state.runStartedAt = 123;
    state.waitingForModel = true;
    state.steeringQueue = [{ id: "q1", text: "queued", images: [], mode: "steer", createdAt: 1 }];
    const projected = projectRunState("session-1", state);
    assert.equal(projected.isRunning, true);
    assert.equal(projected.runningSessionId, "session-1");
    assert.equal(projectRunState(null, state).runningSessionId, null);
    assert.equal(projectRunState(undefined, state).runningSessionId, null);
    assert.equal(projected.steeringQueue, state.steeringQueue);
    assert.equal("trace" in projected, false);
    assert.equal("pendingEntries" in projected, false);
  });
});

describe("session tool event transitions", () => {
  it("starts a streamed tool call and finalizes open thinking", () => {
    const state = createEmptyRunState();
    state.waitingForModel = true;
    state.streaming = {
      entryId: "entry",
      parts: [{ type: "thinking", thinking: "reasoning" }],
      startedAt: 10,
      thinkingStartedAt: { 0: 20 },
      thinkingDurationMs: {},
      toolArgsBuffers: {},
    };

    const next = startToolCall(state, 1, "call-1", "write_file", 45);
    assert.equal(next.waitingForModel, false);
    assert.equal(next.streaming?.firstTokenAt, 45);
    assert.deepEqual(next.streaming?.thinkingDurationMs, { 0: 25 });
    assert.deepEqual(next.streaming?.parts[1], {
      type: "toolCall",
      id: "call-1",
      name: "write_file",
      arguments: {},
    });
    assert.equal(next.liveTools["call-1"].status, "streamingArgs");
    assert.equal(next.liveTools["call-1"].startedAt, 45);
  });

  it("updates ready arguments in both live tool and stream content", () => {
    const state = createEmptyRunState();
    state.streaming = {
      entryId: "entry",
      parts: [{ type: "toolCall", id: "call-1", name: "write_file", arguments: {} }],
      startedAt: 1,
      thinkingStartedAt: {},
      thinkingDurationMs: {},
      toolArgsBuffers: { 0: '{"path":"file.ts"}' },
    };
    state.liveTools["call-1"] = {
      toolCallId: "call-1",
      toolName: "write_file",
      arguments: {},
      status: "streamingArgs",
      output: "",
    };

    const ready = readyToolCall(state, "call-1", { path: "file.ts" });
    assert.deepEqual(ready.streaming?.parts[0], {
      type: "toolCall",
      id: "call-1",
      name: "write_file",
      arguments: { path: "file.ts" },
    });
    assert.deepEqual(ready.liveTools["call-1"].arguments, { path: "file.ts" });
    const withoutStream = readyToolCall({ ...state, streaming: null }, "missing", { ok: true });
    assert.equal(withoutStream.streaming, null);
    assert.equal(withoutStream.liveTools.missing, undefined);
  });

  it("starts tool execution while preserving existing start time and output", () => {
    const state = createEmptyRunState();
    state.waitingForModel = true;
    state.liveTools.call = {
      toolCallId: "call",
      toolName: "bash",
      arguments: { command: "pwd" },
      status: "streamingArgs",
      output: "partial",
      startedAt: 20,
    };
    const running = startToolExecution(state, "call", "bash", 40);
    assert.equal(running.waitingForModel, false);
    assert.equal(running.liveTools.call.status, "running");
    assert.equal(running.liveTools.call.startedAt, 20);
    assert.equal(running.liveTools.call.output, "partial");

    const missing = startToolExecution(createEmptyRunState(), "new", "custom", 50);
    assert.equal(missing.liveTools.new.status, "running");
    assert.equal(missing.liveTools.new.startedAt, 50);
  });

  it("finishes tools, appends a result entry, and waits only when no work is active", () => {
    const event = {
      type: "toolExecEnd" as const,
      toolCallId: "call-1",
      toolName: "bash",
      isError: false,
      durationMs: 25,
      result: {
        content: [{ type: "text" as const, text: "done" }],
        details: { path: "file.txt" },
      },
    };
    const entry = createToolResultEntry(event, "entry-1", "2026-12-14T00:00:00.000Z", 50);
    assert.deepEqual(entry, {
      kind: "message",
      id: "entry-1",
      timestamp: "2026-12-14T00:00:00.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "bash",
        content: [{ type: "text", text: "done" }],
        isError: false,
        details: { path: "file.txt", durationMs: 25 },
        timestamp: 50,
      },
    });

    const state = createEmptyRunState();
    state.waitingForModel = false;
    state.liveTools["call-1"] = {
      toolCallId: "call-1",
      toolName: "bash",
      arguments: { command: "pwd" },
      status: "running",
      output: "partial",
    };
    state.liveTools.other = {
      toolCallId: "other",
      toolName: "read",
      arguments: {},
      status: "running",
      output: "",
    };
    const withOtherRunning = finishToolExecution(state, event, entry);
    assert.equal(withOtherRunning.waitingForModel, false);
    assert.equal(withOtherRunning.liveTools["call-1"].status, "done");
    assert.deepEqual(withOtherRunning.liveTools["call-1"].resultContent, event.result.content);
    assert.equal(withOtherRunning.pendingEntries[0], entry);

    const final = finishToolExecution({ ...state, liveTools: { "call-1": state.liveTools["call-1"] } }, event, entry);
    assert.equal(final.waitingForModel, true);
    const whileStreaming = finishToolExecution({
      ...state,
      liveTools: { "call-1": state.liveTools["call-1"] },
      streaming: {
        entryId: "entry-active",
        parts: [],
        startedAt: 1,
        thinkingStartedAt: {},
        thinkingDurationMs: {},
        toolArgsBuffers: {},
      },
    }, event, entry);
    assert.equal(whileStreaming.waitingForModel, false);

    const failed = finishToolExecution(createEmptyRunState(), { ...event, isError: true }, entry);
    assert.equal(failed.liveTools["call-1"].status, "error");
  });
});

describe("session interaction event transitions", () => {
  it("keeps a plan review while plan mode stays on and clears it when mode ends", () => {
    const state = createEmptyRunState();
    const requested = applySessionInteractionEvent(state, {
      type: "planReviewRequested",
      reviewId: "review-1",
      title: "Review plan",
      plan: "Steps",
    }, "s1");
    assert.equal(requested.pendingPlanReview?.reviewId, "review-1");
    assert.equal(updatePlanMode(requested, true), requested);
    assert.equal(updatePlanMode(requested, false).pendingPlanReview, null);
    assert.equal(applySessionInteractionEvent(requested, {
      type: "planReviewResolved",
      reviewId: "stale-review",
      approved: true,
    }, "s1"), requested);
    assert.equal(applySessionInteractionEvent(requested, {
      type: "planReviewResolved",
      reviewId: "review-1",
      approved: true,
    }, "s1").pendingPlanReview, null);
  });

  it("matches approval ids and ignores stale approval resolutions", () => {
    const requested = applySessionInteractionEvent(createEmptyRunState(), {
      type: "toolApprovalRequested",
      approvalId: "approval-1",
      toolCallId: "call-1",
      toolName: "write",
      arguments: { path: "file.ts" },
      projectMcpUrl: "http://localhost/mcp",
    }, "s1");
    assert.equal(requested.pendingToolApproval?.approvalId, "approval-1");
    assert.equal(requested.pendingToolApproval?.projectMcpUrl, "http://localhost/mcp");
    assert.equal(applySessionInteractionEvent(requested, {
      type: "toolApprovalResolved",
      approvalId: "approval-old",
      approved: false,
    }, "s1"), requested);
    assert.equal(applySessionInteractionEvent(requested, {
      type: "toolApprovalResolved",
      approvalId: "approval-1",
      approved: true,
    }, "s1").pendingToolApproval, null);
  });

  it("accepts only questions for the active run and matching request id", () => {
    const active = { ...createEmptyRunState(), runId: "run-1" };
    const stale = applySessionInteractionEvent(active, {
      type: "userQuestionRequested",
      runId: "run-old",
      requestId: "question-old",
      question: { question: "Old?", options: [] },
    }, "s1");
    assert.equal(stale, active);

    const requested = applySessionInteractionEvent(active, {
      type: "userQuestionRequested",
      runId: "run-1",
      requestId: "question-1",
      question: { question: "Continue?", options: [] },
    }, "s1");
    assert.equal(requested.pendingUserQuestion?.sessionId, "s1");
    assert.equal(requested.pendingUserQuestion?.requestId, "question-1");
    const wrongRun = applySessionInteractionEvent(requested, {
      type: "userQuestionResolved",
      runId: "run-old",
      requestId: "question-1",
    }, "s1");
    assert.equal(wrongRun, requested);
    const wrongRequest = applySessionInteractionEvent(requested, {
      type: "userQuestionResolved",
      runId: "run-1",
      requestId: "question-old",
    }, "s1");
    assert.equal(wrongRequest, requested);
    const resolved = applySessionInteractionEvent(requested, {
      type: "userQuestionResolved",
      runId: "run-1",
      requestId: "question-1",
    }, "s1");
    assert.equal(resolved.pendingUserQuestion, null);
  });
});

describe("session workspace event transitions", () => {
  const session: SessionLoadedState = {
    sessionId: "s1",
    sessionPath: "s1.jsonl",
    cwd: ".",
    activeLeafId: null,
    activeProvider: "provider",
    activeModelId: "model",
    thinkingLevel: "off",
    planMode: false,
    linearEntries: [],
    totalEntries: 0,
    contextStats: { estimatedTokens: 0, contextWindow: 100, usageRatio: 0, compactionCount: 0 },
  };

  it("updates and clears blocked goals without opening the task workbench", () => {
    const goal = {
      goalId: "goal-1",
      revision: 1,
      objective: "Finish deployment",
      phase: "blocked" as const,
      roundsUsed: 1,
      maxGoalRounds: 4,
      createdAt: 1,
      updatedAt: 2,
    };
    const goalEvent = { type: "goalUpdated" as const, goal };
    const withGoal = applySessionWorkspaceEvent(session, goalEvent);
    assert.equal(withGoal.current.goalState, goal);
    assert.equal(withGoal.tasksAppeared, false);
    assert.deepEqual(sessionWorkspaceAttention(goalEvent), {
      kind: "goal",
      items: [{ target: { kind: "goal", id: "goal-1" }, title: "Finish deployment" }],
    });

    const clear = { type: "goalUpdated" as const };
    assert.equal(applySessionWorkspaceEvent(withGoal.current, clear).current.goalState, null);
    assert.deepEqual(sessionWorkspaceAttention(clear), { kind: "goal", items: [] });
  });

  it("detects the first timeline tree and ignores empty or subsequent updates", () => {
    const timeline = { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
    const emptyEvent = { type: "timelineUpdated" as const, sessionId: "s1", timeline };
    const empty = applySessionWorkspaceEvent(session, emptyEvent);
    assert.equal(empty.tasksAppeared, false);
    assert.deepEqual(sessionWorkspaceAttention(emptyEvent), { kind: "timeline", items: [] });

    const tree = { id: "tree", title: "Release", description: "", tasks: [], createdAt: 1 };
    const event = { ...emptyEvent, timeline: { ...timeline, trees: [tree] } };
    const first = applySessionWorkspaceEvent(empty.current, event);
    assert.equal(first.current.timelineView, event.timeline);
    assert.equal(first.tasksAppeared, true);
    assert.equal(applySessionWorkspaceEvent(first.current, event).tasksAppeared, false);
    assert.equal(applySessionWorkspaceEvent(first.current, emptyEvent).tasksAppeared, false);
  });

  it("detects the first team task and derives pending dependency reminders", () => {
    const team = {
      enabled: true,
      tasks: [{
        id: "task-2",
        revision: 1,
        subject: "Deploy release",
        description: "",
        status: "pending" as const,
        blockedBy: ["task-1"],
        writeScopes: [],
        ready: false,
        writeScopeWarnings: [],
      }],
    };
    const teamEvent = { type: "teamUpdated" as const, sessionId: "s1", team };
    const first = applySessionWorkspaceEvent(session, teamEvent);
    assert.equal(first.current.teamView, team);
    assert.equal(first.tasksAppeared, true);
    assert.equal(applySessionWorkspaceEvent(first.current, teamEvent).tasksAppeared, false);
    assert.deepEqual(sessionWorkspaceAttention(teamEvent), {
      kind: "team",
      items: [{ target: { kind: "team", taskId: "task-2" }, title: "Deploy release" }],
    });
    const clear = { ...teamEvent, team: { ...team, tasks: [] } };
    assert.equal(applySessionWorkspaceEvent(first.current, clear).tasksAppeared, false);
    assert.deepEqual(sessionWorkspaceAttention(clear), { kind: "team", items: [] });
  });
});

describe("session run event transitions", () => {
  it("starts a run and turn without replacing the original run start time", () => {
    const state = createEmptyRunState();
    const first = startSessionRun(state, "run-1", 100);
    assert.equal(first.runId, "run-1");
    assert.equal(first.isRunning, true);
    assert.equal(first.runStartedAt, 100);
    assert.equal(first.waitingForModel, true);

    const nextRun = startSessionRun({ ...first, runStartedAt: 50, lastError: "old" }, "run-2", 200);
    assert.equal(nextRun.runStartedAt, 50);
    assert.equal(nextRun.lastError, null);
    assert.equal(nextRun.pendingUserQuestion, null);

    const turn = startSessionTurn({ ...nextRun, waitingForModel: false, retryInfo: { attempt: 1, maxAttempts: 3, seconds: 2 } });
    assert.equal(turn.waitingForModel, true);
    assert.equal(turn.retryInfo, null);
  });

  it("finishes a run while preserving its trace and clearing transient state", () => {
    const state = createEmptyRunState();
    state.trace = [{ phase: "start", elapsedMs: 0 }];
    state.isRunning = true;
    state.streaming = {
      entryId: "entry",
      parts: [{ type: "text", text: "partial" }],
      startedAt: 1,
      thinkingStartedAt: {},
      thinkingDurationMs: {},
      toolArgsBuffers: {},
    };
    state.lastError = "stale error";

    const finished = finishSessionRun(state, "run-2", "error", "provider failed");
    assert.deepEqual(finished.trace, state.trace);
    assert.equal(finished.runId, "run-2");
    assert.equal(finished.lastRunStatus, "error");
    assert.equal(finished.lastError, "provider failed");
    assert.equal(finished.isRunning, false);
    assert.equal(finished.streaming, null);
    assert.deepEqual(finished.pendingEntries, []);

    const aborted = finishSessionRun(state, "run-3", "aborted", null);
    assert.equal(aborted.lastRunStatus, "aborted");
    assert.equal(aborted.lastError, null);
  });

  it("starts message and thinking segments while preserving existing thinking parts", () => {
    const message = startAssistantMessage(createEmptyRunState(), "entry-1", 75);
    assert.equal(message.streaming?.entryId, "entry-1");
    assert.equal(message.streaming?.startedAt, 75);
    assert.equal(message.waitingForModel, true);

    const thinking = startThinkingSegment(message, 1, 90);
    assert.deepEqual(thinking.streaming?.parts[1], { type: "thinking", thinking: "" });
    assert.equal(thinking.streaming?.thinkingStartedAt[1], 90);
    assert.equal(thinking.waitingForModel, false);
    const noStreaming = createEmptyRunState();
    assert.equal(startThinkingSegment(noStreaming, 0, 100), noStreaming);
  });

  it("replaces queue snapshots, tracks retry metadata, and toggles compaction", () => {
    const state = createEmptyRunState();
    const steering = [{ id: "steer-1", text: "interrupt", images: [], mode: "steer" as const, createdAt: 1 }];
    const followUp = [{ id: "follow-1", text: "next", images: [], mode: "followUp" as const, createdAt: 2 }];
    const queued = replaceSessionQueues(state, steering, followUp);
    assert.equal(queued.steeringQueue, steering);
    assert.equal(queued.followUpQueue, followUp);

    const retrying = retrySessionRun(queued, 2, 4, 1_600);
    assert.equal(retrying.waitingForModel, true);
    assert.equal(retrying.streaming, null);
    assert.deepEqual(retrying.retryInfo, { attempt: 2, maxAttempts: 4, seconds: 2 });
    assert.equal(setSessionCompacting(retrying, true).isCompacting, true);
    assert.equal(setSessionCompacting(retrying, false).isCompacting, false);
  });
});

describe("session message event transitions", () => {
  it("normalizes assistant usage and creates the persisted assistant entry", () => {
    const state = createEmptyRunState();
    state.streaming = {
      entryId: "entry-1",
      parts: [{ type: "text", text: "answer" }],
      startedAt: 100,
      firstTokenAt: 130,
      thinkingStartedAt: {},
      thinkingDurationMs: {},
      toolArgsBuffers: {},
    };
    const event = {
      type: "messageEnd" as const,
      entryId: "entry-1",
      api: "openai" as const,
      provider: "provider",
      modelId: "model",
      stopReason: "stop" as const,
      usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13 },
    };
    const entry = buildAssistantEntry(event, [{ type: "text", text: "answer" }], event.usage, "timestamp", 200);
    assert.deepEqual(entry, {
      kind: "message",
      id: "entry-1",
      timestamp: "timestamp",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "answer" }],
        api: "openai",
        provider: "provider",
        model: "model",
        usage: event.usage,
        stopReason: "stop",
        timestamp: 200,
      },
    });

    const current: SessionLoadedState = {
      sessionId: "session-1",
      sessionPath: "session.jsonl",
      cwd: ".",
      activeLeafId: null,
      activeProvider: "provider",
      activeModelId: "model",
      thinkingLevel: "off",
      planMode: false,
      linearEntries: [],
      totalEntries: 0,
      contextStats: {
        estimatedTokens: 0,
        contextWindow: 100,
        usageRatio: 0,
        compactionCount: 0,
      },
    };
    state.streaming.thinkingStartedAt[0] = 140;
    const thinkingDurationsByEntryId = {};
    const finished = finishAssistantMessage(
      state,
      current,
      thinkingDurationsByEntryId,
      event,
      200,
      "timestamp",
    );
    assert.equal(finished.entry?.id, "entry-1");
    assert.deepEqual(finished.entry?.kind === "message" ? finished.entry.message.usage : undefined, {
      input: 10,
      output: 3,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 13,
      durationMs: 100,
      ttftMs: 30,
    });
    assert.equal(finished.runState.streaming, null);
    assert.equal(finished.runState.pendingEntries[0], finished.entry);
    assert.equal(finished.runState.waitingForModel, false);
    assert.deepEqual(finished.current?.linearEntries, [finished.entry]);
    assert.equal(finished.current?.contextStats.estimatedTokens, 13);

    const serverUsage = { ...event.usage, durationMs: 100 };
    const withoutFirstToken = finishAssistantMessage(state, current, {}, { ...event, usage: serverUsage }, 200, "timestamp");
    assert.deepEqual(withoutFirstToken.entry?.kind === "message" && withoutFirstToken.entry.message.usage, serverUsage);

    const cached = { input: 882, output: 42, cacheRead: 272_952, cacheWrite: 0, totalTokens: 273_876 };
    const after = finishAssistantMessage(
      state,
      { ...current, contextStats: { estimatedTokens: 32_000, contextWindow: 272_000, usageRatio: 32 / 272, compactionCount: 1 } },
      {},
      { ...event, usage: cached, contextTokens: 32_042 },
      200,
      "timestamp",
    );
    assert.equal(after.current?.contextStats.estimatedTokens, 32_042);
    assert.equal(after.current?.contextStats.usageRatio, 32_042 / 272_000);
    assert.equal(after.current?.contextStats.cacheReadTokens, 272_952);
    assert.equal(after.entry?.kind === "message" && after.entry.message.usage?.totalTokens, 273_876);
    assert.deepEqual(finished.thinkingDurationsByEntryId, { "entry-1": { 0: 60 } });
    assert.deepEqual(thinkingDurationsByEntryId, {});
  });

  it("uses tool activity and stop reason to decide whether the run is waiting", () => {
    const state = createEmptyRunState();
    state.streaming = {
      entryId: "entry",
      parts: [{ type: "text", text: "tool call" }],
      startedAt: 0,
      thinkingStartedAt: {},
      thinkingDurationMs: {},
      toolArgsBuffers: {},
    };
    const messageEnd = {
      type: "messageEnd" as const,
      entryId: "entry",
      api: "openai" as const,
      provider: "provider",
      modelId: "model",
      stopReason: "toolUse" as const,
    };
    const waiting = finishAssistantMessage(state, undefined, {}, messageEnd, 20, "timestamp");
    assert.equal(waiting.runState.waitingForModel, true);
    assert.equal(waiting.current, undefined);

    state.liveTools.call = {
      toolCallId: "call",
      toolName: "bash",
      arguments: {},
      status: "running",
      output: "",
    };
    assert.equal(finishAssistantMessage(state, undefined, {}, messageEnd, 20, "timestamp").runState.waitingForModel, false);
    assert.equal(finishAssistantMessage(state, undefined, {}, { ...messageEnd, stopReason: "stop" }, 20, "timestamp").runState.waitingForModel, false);
    const empty = createEmptyRunState();
    const originalThinkingDurations = { existing: { 1: 25 } };
    const noCurrent: SessionLoadedState = {
      sessionId: "session-2",
      sessionPath: "session.jsonl",
      cwd: ".",
      activeLeafId: null,
      activeProvider: "provider",
      activeModelId: "model",
      thinkingLevel: "off",
      planMode: false,
      linearEntries: [],
      totalEntries: 0,
      contextStats: { estimatedTokens: 0, contextWindow: 100, usageRatio: 0, compactionCount: 0 },
    };
    const noStreaming = finishAssistantMessage(empty, noCurrent, originalThinkingDurations, messageEnd, 20, "timestamp");
    assert.equal(noStreaming.entry, null);
    assert.equal(noStreaming.runState, empty);
    assert.equal(noStreaming.current, noCurrent);
    assert.equal(noStreaming.thinkingDurationsByEntryId, originalThinkingDurations);
  });
});

describe("session entry events", () => {
  it("applies fresh context statistics without replacing the transcript", () => {
    const session: SessionLoadedState = {
      sessionId: "session-1",
      sessionPath: "session.jsonl",
      cwd: ".",
      activeLeafId: null,
      activeProvider: "provider",
      activeModelId: "model",
      thinkingLevel: "off",
      planMode: false,
      linearEntries: [],
      totalEntries: 0,
      contextStats: { estimatedTokens: 25_000, contextWindow: 200_000, usageRatio: 0.125, compactionCount: 0 },
    };
    const compacted = { estimatedTokens: 5_700, contextWindow: 200_000, usageRatio: 0.0285, compactionCount: 1 };
    const updated = applySessionContextStats(session, compacted);

    assert.equal(updated.contextStats, compacted);
    assert.equal(updated.linearEntries, session.linearEntries);
    assert.equal(session.contextStats.estimatedTokens, 25_000);
    assert.equal(applySessionContextStats(updated, compacted), updated);
    assert.equal(applySessionContextStats(updated, undefined), updated, "failed compaction keeps the last statistics");
  });

  it("deduplicates pending and loaded entries and consumes matching recovered input", () => {
    const entry = { kind: "message", id: "entry-1", timestamp: "now", message: {
      role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1,
    } } as const;
    const state = createEmptyRunState();
    const pending = appendPendingSessionEntry(state, entry);
    assert.deepEqual(pending.pendingEntries, [entry]);
    assert.equal(appendPendingSessionEntry(pending, entry), pending);

    const session = {
      sessionId: "session-1",
      sessionPath: "session.jsonl",
      cwd: ".",
      activeLeafId: null,
      activeProvider: "provider",
      activeModelId: "model",
      thinkingLevel: "off",
      planMode: false,
      linearEntries: [],
      totalEntries: 1,
      contextStats: { contextWindow: 100, usedTokens: 0, usage: [] },
      recoveredInputs: [
        { id: "entry-1", text: "hello", images: [], mode: "followUp", createdAt: 1 },
        { id: "entry-2", text: "next", images: [], mode: "followUp", createdAt: 2 },
      ],
    } as const;
    const loaded = appendLoadedSessionEntry(session, entry);
    assert.deepEqual(loaded.linearEntries, [entry]);
    assert.deepEqual(loaded.recoveredInputs?.map((input) => input.id), ["entry-2"]);
    assert.equal(appendLoadedSessionEntry(loaded, entry), loaded);

    const labeled = setLoadedSessionEntryLabel(loaded, "entry-1", "Important");
    assert.equal(labeled.linearEntries[0]?.kind === "message" && labeled.linearEntries[0].label, "Important");
    assert.equal(setLoadedSessionEntryLabel(labeled, "missing", "Ignored"), labeled);
    const cleared = setLoadedSessionEntryLabel(labeled, "entry-1", null);
    assert.equal(cleared.linearEntries[0]?.kind === "message" && cleared.linearEntries[0].label, undefined);
  });
});

describe("session rename events", () => {
  it("updates the matching open session and list summary only", () => {
    const current = {
      sessionId: "session-1",
      sessionPath: "session-1.jsonl",
      cwd: ".",
      activeLeafId: null,
      activeProvider: "provider",
      activeModelId: "model",
      thinkingLevel: "off",
      planMode: false,
      linearEntries: [],
      totalEntries: 0,
      contextStats: { contextWindow: 100, usedTokens: 0, usage: [] },
    };
    const firstSummary = { sessionId: "session-1", sessionPath: "session-1.jsonl", previewText: "old" };
    const otherSummary = { sessionId: "session-2", sessionPath: "session-2.jsonl", previewText: "other" };
    const state = { current, sessions: [firstSummary, otherSummary] };
    const renamed = renameSessionInState(state, "session-1", "Renamed");
    assert.equal(renamed.current?.name, "Renamed");
    assert.equal(renamed.sessions[0].name, "Renamed");
    assert.equal(renamed.sessions[1], otherSummary);

    const background = renameSessionInState(state, "session-2", "Background");
    assert.equal(background.current, current);
    assert.equal(background.sessions[1].name, "Background");
    assert.equal(renameSessionInState(state, "missing", "No-op"), state);
  });
});

describe("built-in plugin host", () => {
  it("registers the built-in progress-rules plugin and persists its enabled state", () => {
    const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    });
    try {
      assert.equal(listBuiltinPlugins().length, 2);
      const progress = listBuiltinPlugins().find(
        (item) => item.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID
      );
      assert.ok(progress);
      assert.equal(progress.isBuiltin, true);
      assert.equal(progress.runtime, "service");
      assert.equal(progress.agent?.requestContext, true);
      assert.equal(progress.agent?.afterStep, true);
      assert.deepEqual(progress.panels?.map((panel) => panel.id), ["settings"]);
      assert.equal(progress.panels?.[0]?.placement, "settings");
      assert.equal(builtinPluginKey(progress), "progressRules");

      const instructions = listBuiltinPlugins().find(
        (item) => item.id === BUILTIN_INSTRUCTIONS_PLUGIN_ID
      );
      assert.ok(instructions);
      assert.equal(instructions.isBuiltin, true);
      assert.equal(instructions.enabled, false);
      assert.equal(instructions.runtime, "service");
      assert.equal(instructions.agent?.requestContext, true);
      assert.equal(instructions.agent?.afterStep, undefined);
      assert.deepEqual(instructions.panels?.map((panel) => panel.id), ["settings"]);
      assert.equal(instructions.panels?.[0]?.placement, "settings");
      assert.deepEqual(instructions.permissions, [
        "session/info",
        "settings/get",
        "settings/set",
        "instructions/get-overview",
        "instructions/save-global-file",
        "instructions/delete-global-file",
      ]);
      assert.equal(builtinPluginKey(instructions), "instructions");
      assert.equal(setBuiltinPluginEnabled(BUILTIN_PROGRESS_RULES_PLUGIN_ID, false).enabled, false);
      assert.equal(
        listBuiltinPlugins().find((item) => item.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID)?.enabled,
        false
      );
      assert.equal(setBuiltinPluginEnabled(BUILTIN_INSTRUCTIONS_PLUGIN_ID, true).enabled, true);
      assert.equal(
        listBuiltinPlugins().find((item) => item.id === BUILTIN_INSTRUCTIONS_PLUGIN_ID)?.enabled,
        true
      );
    } finally {
      if (originalStorage) {
        Object.defineProperty(globalThis, "localStorage", originalStorage);
      } else {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      }
    }
  });

  it("keeps timeline results scoped to the session that initiated an action", async () => {
    const firstSession = {
      sessionId: "first",
      sessionPath: "first.jsonl",
      cwd: "/workspace/first",
    } as SessionLoadedState;
    const secondSession = {
      ...firstSession,
      sessionId: "second",
      sessionPath: "second.jsonl",
    } as SessionLoadedState;
    let current: SessionLoadedState | null = firstSession;
    let release: ((value: { view: SessionLoadedState["timelineView"] }) => void) | undefined;
    let calls: unknown[][] = [];
    const action = createSessionTimelineActions({
      api: {
        timelineSetPriority: (sessionId) => {
          calls.push(["priority", sessionId]);
          return new Promise((resolve) => {
            release = (value) => resolve(value.view!);
          });
        },
      } as never,
      getCurrent: () => current,
      sendPrompt: async () => {},
      updateTimelineView: (sessionId, view) => calls.push(["update", sessionId, view]),
      removeTimelineView: () => {},
    });

    const pending = action.setTimelinePriority("tree", "task", "P1");
    current = secondSession;
    const view = { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
    release?.({ view });
    await pending;

    assert.deepEqual(calls, [["priority", "first"], ["update", "first", view]]);
  });

  it("delivers timeline action prompts and marks delivery for controls", async () => {
    const session = {
      sessionId: "first",
      sessionPath: "first.jsonl",
      cwd: "/workspace/first",
    } as SessionLoadedState;
    const view = { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
    const deliveredView = { ...view, activeTreeId: "delivered" };
    const calls: unknown[][] = [];
    const action = createSessionTimelineActions({
      api: {
        timelineControlTask: async (...args: unknown[]) => {
          calls.push(["control", ...args]);
          return { view, promptToSend: "next prompt", annotationId: "ann-1", reused: false, notified: true };
        },
        timelineMarkDelivery: async (...args: unknown[]) => {
          calls.push(["mark", ...args]);
          return deliveredView;
        },
      } as never,
      getCurrent: () => session,
      sendPrompt: async (text, target) => { calls.push(["send", text, target]); },
      updateTimelineView: (sessionId, next) => calls.push(["update", sessionId, next]),
      removeTimelineView: () => {},
    });

    await action.controlTimelineTask("pause", "tree-1", "task-1");

    assert.deepEqual(calls, [
      ["control", "first", "pause", "tree-1", "task-1"],
      ["update", "first", view],
      ["send", "next prompt", { sessionId: "first", sessionPath: "first.jsonl", cwd: "/workspace/first" }],
      ["mark", "first", "ann-1", "accepted"],
      ["update", "first", deliveredView],
    ]);
  });

  it("rejects when there is no current session and reports failed prompt delivery", async () => {
    const view = { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
    const unknownView = { ...view, activeTreeId: "unknown" };
    const calls: unknown[][] = [];
    const noSession = createSessionTimelineActions({
      api: {} as never,
      getCurrent: () => null,
      sendPrompt: async () => {},
      updateTimelineView: () => {},
      removeTimelineView: () => {},
    });
    await assert.rejects(noSession.controlTimelineTask("resume", "tree-1"), /No active session/);

    const failing = createSessionTimelineActions({
      api: {
        timelineControlTask: async () => ({
          view,
          promptToSend: "next prompt",
          annotationId: "ann-1",
          reused: false,
          notified: false,
        }),
        timelineMarkDelivery: async (...args: unknown[]) => {
          calls.push(["mark", ...args]);
          return unknownView;
        },
      } as never,
      getCurrent: () => ({ sessionId: "first", sessionPath: "first.jsonl", cwd: "/workspace/first" } as SessionLoadedState),
      sendPrompt: async () => { throw new Error("send failed"); },
      updateTimelineView: (sessionId, next) => calls.push(["update", sessionId, next]),
      removeTimelineView: () => {},
    });

    await assert.rejects(failing.controlTimelineTask("resume", "tree-1"), /send failed/);
    assert.deepEqual(calls, [
      ["update", "first", view],
      ["mark", "first", "ann-1", "unknown"],
      ["update", "first", unknownView],
    ]);
  });

  it("runs annotation, import and removal actions with isolated prompt delivery", async () => {
    const session = {
      sessionId: "first",
      sessionPath: "first.jsonl",
      cwd: "/workspace/first",
    } as SessionLoadedState;
    const view = { trees: [], annotations: [], activeTreeId: null, reports: [], error: null };
    const calls: unknown[][] = [];
    const action = createSessionTimelineActions({
      api: {
        timelineAnnotate: async (...args: unknown[]) => {
          calls.push(["annotate", ...args]);
          return { view, promptToSend: "annotation prompt", reused: false, notified: true };
        },
        timelineImportTree: async (...args: unknown[]) => {
          calls.push(["import", ...args]);
          return { view, treeId: "tree-1", promptToSend: "tree prompt", reused: false, notified: false };
        },
        timelineImportFromPath: async (...args: unknown[]) => {
          calls.push(["importPath", ...args]);
          return { view, treeId: "tree-2", promptToSend: null, reused: true, notified: true };
        },
        timelineRemoveTree: async (...args: unknown[]) => {
          calls.push(["remove", ...args]);
          return { view, reused: false, notified: true };
        },
      } as never,
      getCurrent: () => session,
      sendPrompt: async (text, target) => { calls.push(["send", text, target]); },
      updateTimelineView: (sessionId, next) => calls.push(["update", sessionId, next]),
      removeTimelineView: (sessionId, treeId, next) => calls.push(["removeView", sessionId, treeId, next]),
    });

    assert.deepEqual(await action.annotateTimeline("entry-1", { kind: "tree", tree: "tree-1" }, "note"), {
      notified: true,
    });
    assert.deepEqual(await action.importTimelineTree("call-1", "content", true, false), {
      treeId: "tree-1",
      notified: true,
    });
    assert.deepEqual(await action.importTimelineFromPath("tree.json", false, true), {
      treeId: "tree-2",
      notified: true,
      reused: true,
    });
    assert.deepEqual(await action.removeTimelineTree("tree-1"), { notified: true });

    assert.equal(calls.filter(([kind]) => kind === "send").length, 2);
    assert.deepEqual(calls[calls.length - 1], ["removeView", "first", "tree-1", view]);
    assert.ok(calls.some(([kind]) => kind === "removeView"));
  });
});

describe("plugin permissions and compatibility", () => {
  const pseudoTranslate = (key: string, vars?: Record<string, string | number>) => {
    if (vars?.value != null) return `${key}:${vars.value}`;
    if (vars?.version != null) return `${key}:${vars.version}`;
    return key;
  };

  it("treats omitted permissions as legacy unrestricted and explicit [] as denied", () => {
    const controlled = [
      "session.sendPrompt",
      "shell.setMainView",
      "shell.openSettings",
      "shell.toast",
    ];
    assert.equal(Object.keys(PLUGIN_CAPABILITY_LABEL_KEYS).length, 20);
    for (const method of controlled) {
      assert.equal(pluginAllowsHostMethod({}, method), true);
      assert.equal(pluginAllowsHostMethod({ permissions: [] }, method), false);
      assert.equal(pluginAllowsHostMethod({ permissions: [method] }, method), true);
    }
    assert.equal(
      pluginAllowsHostMethod({ permissions: ["session.sendPrompt"] }, "shell.toast"),
      false
    );
    for (const method of ["plugin.call", "host.getInit"]) {
      assert.equal(pluginAllowsHostMethod({ permissions: [] }, method), true);
    }
    const panelSource = fs.readFileSync(
      path.join(ROOT, "src/components/plugins/PluginUiPanel.tsx"),
      "utf8"
    );
    const guardIndex = panelSource.indexOf("pluginAllowsHostMethod(plugin, method)");
    assert.ok(guardIndex > 0, "PluginUiPanel must check plugin permissions for host methods");
    assert.ok(guardIndex < panelSource.indexOf("switch (method)"), "guard must run before execution");
    assert.ok(panelSource.includes("插件未声明受控能力"));
  });

  it("formats readable capability usage and minimum host version", () => {
    assert.equal(pluginPermissionSummaryText({}, pseudoTranslate), "plugins.permissions.legacy");
    assert.equal(pluginPermissionSummaryText({ permissions: [] }, pseudoTranslate), "plugins.permissions.none");
    const summary = pluginPermissionSummaryText(
      { permissions: ["llm/complete", "session.sendPrompt", "shell.toast"] },
      pseudoTranslate
    );
    assert.equal(
      summary,
      [
        "plugins.capability.llmComplete",
        "plugins.capability.sessionSendPrompt",
        "plugins.capability.shellToast",
      ].join("plugins.permissions.listSeparator")
    );
    assert.equal(pluginCapabilityLabel("llm/complete", pseudoTranslate), "plugins.capability.llmComplete");
    assert.equal(pluginCapabilityLabel("unknown/op", pseudoTranslate), "unknown/op");
    assert.equal(
      pluginMinHostVersionLabel({ minHostVersion: "1.2.0" }, pseudoTranslate),
      "plugins.permissions.minHostVersion:1.2.0"
    );
    assert.equal(pluginMinHostVersionLabel({}, pseudoTranslate), null);
  });

  it("declares builtin fallback capabilities and merges missing host declarations", () => {
    const progress = listBuiltinPlugins().find((item) => item.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID);
    assert.ok(progress);
    assert.deepEqual(progress.permissions, ["settings/get", "settings/set", "event/notify"]);
    const instructions = listBuiltinPlugins().find((item) => item.id === BUILTIN_INSTRUCTIONS_PLUGIN_ID);
    assert.ok(instructions);
    assert.deepEqual(instructions.permissions, [
      "session/info",
      "settings/get",
      "settings/set",
      "instructions/get-overview",
      "instructions/save-global-file",
      "instructions/delete-global-file",
    ]);

    const merged = mergeBuiltinPlugins([
      {
        apiVersion: 1,
        id: BUILTIN_PROGRESS_RULES_PLUGIN_ID,
        name: "Progress rules",
        version: "2.0.0",
        isBuiltin: true,
        enabled: true,
      },
    ]);
    const restored = merged.find((item) => item.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID);
    assert.deepEqual(restored?.permissions, ["settings/get", "settings/set", "event/notify"]);
  });
});

describe("subagent store", () => {
  it("keeps tree aliases and inspector cleanup in pure subagent state transitions", () => {
    const snapshot = { rootSessionId: "root", running: 1, limit: 4, subagents: [] };
    const populated = updateSubagentTreeState(
      {
        ...createEmptySubagentState(),
        subagentInspectorTarget: { rootSessionId: "root", childId: "child" },
      },
      "child",
      snapshot,
    );

    assert.equal(populated.subagentTrees.child, snapshot);
    assert.equal(populated.subagentTrees.root, snapshot);
    assert.equal(removeSubagentSessionState(populated, "root").subagentInspectorTarget, null);
    assert.deepEqual(removeSubagentSessionState(populated, "root").subagentTrees, {});
  });

  function createStoreHarness(api: Parameters<typeof createSubagentActions>[0]) {
    let state: SubagentStoreState = {
      subagentTrees: {},
      subagentInspectorTarget: null,
      openSubagentInspector: () => {},
      closeSubagentInspector: () => {},
      updateSubagentTree: () => {},
      removeSession: () => {},
      restoreSession: () => {},
      refreshSubagentTree: async () => null,
      interruptSubagent: async () => false,
      sendSubagentMessage: async () => "",
    };
    const set = (
      partial:
        | Partial<SubagentStoreState>
        | ((state: SubagentStoreState) => Partial<SubagentStoreState>)
    ) => {
      const next = typeof partial === "function" ? partial(state) : partial;
      state = { ...state, ...next };
    };
    const get = () => state;
    state = { ...state, ...createSubagentActions(api)(set, get) };
    return {
      get: () => state,
      set,
    };
  }

  it("does not let a delayed tree refresh overwrite a newer push update", async () => {
    let resolveRefresh: ((snapshot: SubagentTreeSnapshot) => void) | undefined;
    const harness = createStoreHarness({
      subagentListTree: () => new Promise((resolve) => { resolveRefresh = resolve; }),
      subagentInterrupt: async () => true,
      subagentSendMessage: async () => "message-id",
    });
    const refresh = harness.get().refreshSubagentTree("child");
    const latest = { rootSessionId: "root", running: 1, limit: 4, subagents: [] };

    harness.get().updateSubagentTree("child", latest);
    resolveRefresh?.({ rootSessionId: "root", running: 0, limit: 4, subagents: [] });
    await refresh;

    assert.deepEqual(harness.get().subagentTrees.root, latest);
    assert.deepEqual(harness.get().subagentTrees.child, latest);
  });

  it("clears a deleted root tree and its inspector target", () => {
    const harness = createStoreHarness({
      subagentListTree: async () => ({ rootSessionId: "root", running: 0, limit: 4, subagents: [] }),
      subagentInterrupt: async () => true,
      subagentSendMessage: async () => "message-id",
    });
    const snapshot = { rootSessionId: "root", running: 1, limit: 4, subagents: [] };
    harness.get().updateSubagentTree("root", snapshot);
    harness.get().updateSubagentTree("child", snapshot);
    harness.get().openSubagentInspector("root", "child");

    harness.get().removeSession("root");

    assert.deepEqual(harness.get().subagentTrees, {});
    assert.equal(harness.get().subagentInspectorTarget, null);
  });

  it("does not restore a tree from a refresh that finishes after its session is deleted", async () => {
    let resolveRefresh: ((snapshot: SubagentTreeSnapshot) => void) | undefined;
    const harness = createStoreHarness({
      subagentListTree: () => new Promise((resolve) => { resolveRefresh = resolve; }),
      subagentInterrupt: async () => true,
      subagentSendMessage: async () => "message-id",
    });
    const refresh = harness.get().refreshSubagentTree("root");

    harness.get().removeSession("root");
    resolveRefresh?.({ rootSessionId: "root", running: 0, limit: 4, subagents: [] });
    await refresh;

    assert.deepEqual(harness.get().subagentTrees, {});
  });

  it("does not restore a child tree after its root session is deleted", async () => {
    let resolveRefresh: ((snapshot: SubagentTreeSnapshot) => void) | undefined;
    const harness = createStoreHarness({
      subagentListTree: () => new Promise((resolve) => { resolveRefresh = resolve; }),
      subagentInterrupt: async () => true,
      subagentSendMessage: async () => "message-id",
    });
    const refresh = harness.get().refreshSubagentTree("child");

    harness.get().removeSession("root");
    resolveRefresh?.({ rootSessionId: "root", running: 0, limit: 4, subagents: [] });
    await refresh;
    harness.get().updateSubagentTree("child", {
      rootSessionId: "root",
      running: 1,
      limit: 4,
      subagents: [],
    });

    assert.deepEqual(harness.get().subagentTrees, {});
  });
});

describe("workspace state", () => {
  it("resets transient workspace data when cwd changes and preserves bounded split values", () => {
    const state = resetWorkspaceForCwd(
      {
        ...createEmptyWorkspaceState(),
        tree: [{ name: "old", relPath: "old", isDir: true }],
        selectedChangeFile: "old.ts",
        fileFilter: "old",
      },
      "C:/project",
      "C:/project",
    );

    assert.equal(state.cwd, "C:/project");
    assert.deepEqual(state.tree, []);
    assert.equal(state.selectedChangeFile, null);
    assert.equal(state.loadingTree, true);
    assert.equal(setWorkspaceTreeSplitPct(state, 999).treeSplitPct, 72);
    assert.equal(setWorkspaceTreeSplitPct(state, 0).treeSplitPct, 18);
  });

  it("applies tree and git diff transitions without changing unrelated state", () => {
    const initial = createEmptyWorkspaceState();
    const tree = [{ name: "src", relPath: "src", isDir: true }];
    const diff = {
      isGitRepo: true,
      branch: "main",
      headSha: "abc",
      files: [],
      staged: [],
      unstaged: [],
    } as GitWorkspaceDiff;

    const withTree = applyWorkspaceTree({ ...initial, fileFilter: "keep" }, tree);
    const cachedRefresh = applyWorkspaceTree(
      { ...withTree, dirChildrenCache: { "src/sub": [{ name: "a.ts", relPath: "src/sub/a.ts", isDir: false }] } },
      tree
    );
    assert.deepEqual(cachedRefresh.dirChildrenCache["src/sub"], [{ name: "a.ts", relPath: "src/sub/a.ts", isDir: false }]);
    const withDiff = applyGitDiffSuccess(withTree, "C:/project", diff);
    const failed = applyGitDiffError(withDiff, "git unavailable");

    assert.deepEqual(withTree.tree, tree);
    assert.equal(withTree.fileFilter, "keep");
    assert.equal(withDiff.gitDiff, diff);
    assert.equal(withDiff.gitDiffCwd, "C:/project");
    assert.equal(withDiff.loadingGitDiff, false);
    assert.equal(failed.gitDiff, diff);
    assert.equal(failed.gitDiffError, "git unavailable");
  });
});

describe("timeline UI store", () => {
  function createStoreHarness() {
    let state: TimelineUiStoreState = {
      timelineUi: { ...DEFAULT_TIMELINE_UI },
      setTimelineUi: () => {},
      resetTimelineUi: () => {},
      removeTimelineTree: () => {},
    };
    const set = (
      partial:
        | Partial<TimelineUiStoreState>
        | ((state: TimelineUiStoreState) => Partial<TimelineUiStoreState>)
    ) => {
      const next = typeof partial === "function" ? partial(state) : partial;
      state = { ...state, ...next };
    };
    const actions = createTimelineUiActions(set);
    state = { ...state, ...actions };
    return {
      get: () => state,
    };
  }

  it("merges patches and resets navigation for a removed tree", () => {
    const harness = createStoreHarness();
    harness.get().setTimelineUi({
      collapsed: { tree: ["task-a"] },
      historyOpen: true,
      treeId: "tree",
      detail: { kind: "task", tree: "tree", task: "task-b" },
    });
    harness.get().removeTimelineTree("tree");
    assert.equal(harness.get().timelineUi.treeId, null);
    assert.equal(harness.get().timelineUi.detail, null);

    harness.get().setTimelineUi({ tab: "reports", historyOpen: true });
    harness.get().resetTimelineUi();
    assert.deepEqual(harness.get().timelineUi, DEFAULT_TIMELINE_UI);
  });
});

describe("session model actions", () => {
  function createHarness() {
    let current = {
      sessionId: "first",
      activeProvider: "provider-a",
      activeModelId: "model-a",
      thinkingLevel: "medium" as ThinkingLevel,
    };
    const preferences: Array<[string, string, ThinkingLevel]> = [];
    let resolveModel: ((level: ThinkingLevel) => void) | undefined;
    let resolveThinking: (() => void) | undefined;
    const actions = createSessionModelActions({
      api: {
        agentSetModel: async () => new Promise<ThinkingLevel>((resolve) => { resolveModel = resolve; }),
        agentSetThinking: async () => new Promise<void>((resolve) => { resolveThinking = resolve; }),
      },
      getCurrent: () => current,
      setCurrentModel(sessionId, model) {
        if (current.sessionId === sessionId) current = { ...current, ...model };
      },
      setLastModelChoice: (provider, modelId, level) => preferences.push([provider, modelId, level]),
    });
    return {
      actions,
      preferences,
      getCurrent: () => current,
      setCurrent: (next: typeof current) => { current = next; },
      resolveModel: (level: ThinkingLevel) => resolveModel?.(level),
      resolveThinking: () => resolveThinking?.(),
    };
  }

  it("lets a newer thinking choice supersede a delayed model response", async () => {
    const harness = createHarness();
    const modelChange = harness.actions.setModel("provider-b", "model-b");
    const thinkingChange = harness.actions.setThinkingLevel("xhigh");

    harness.resolveThinking();
    await thinkingChange;
    harness.resolveModel("low");
    await modelChange;

    assert.deepEqual(harness.getCurrent(), {
      sessionId: "first",
      activeProvider: "provider-a",
      activeModelId: "model-a",
      thinkingLevel: "xhigh",
    });
    assert.deepEqual(harness.preferences, [["provider-a", "model-a", "xhigh"]]);
  });

  it("does not apply a response after switching sessions", async () => {
    const harness = createHarness();
    const change = harness.actions.setModel("provider-b", "model-b");
    harness.setCurrent({
      sessionId: "second",
      activeProvider: "provider-c",
      activeModelId: "model-c",
      thinkingLevel: "medium",
    });

    harness.resolveModel("high");
    await change;

    assert.deepEqual(harness.getCurrent(), {
      sessionId: "second",
      activeProvider: "provider-c",
      activeModelId: "model-c",
      thinkingLevel: "medium",
    });
    assert.deepEqual(harness.preferences, []);
  });

  it("applies the returned thinking level when the model change succeeds", async () => {
    const harness = createHarness();
    const change = harness.actions.setModel("provider-b", "model-b");
    harness.resolveModel("low");
    await change;

    assert.deepEqual(harness.getCurrent(), {
      sessionId: "first",
      activeProvider: "provider-b",
      activeModelId: "model-b",
      thinkingLevel: "low",
    });
    assert.deepEqual(harness.preferences, [["provider-b", "model-b", "low"]]);
  });

  it("does not overwrite a newer model while applying a thinking change", async () => {
    const harness = createHarness();
    const change = harness.actions.setThinkingLevel("xhigh");
    harness.setCurrent({
      sessionId: "first",
      activeProvider: "provider-b",
      activeModelId: "model-b",
      thinkingLevel: "medium",
    });

    harness.resolveThinking();
    await change;

    assert.deepEqual(harness.getCurrent(), {
      sessionId: "first",
      activeProvider: "provider-b",
      activeModelId: "model-b",
      thinkingLevel: "xhigh",
    });
    assert.deepEqual(harness.preferences, [["provider-a", "model-a", "xhigh"]]);
  });
});

describe("session plan actions", () => {
  function createHarness() {
    let current: { sessionId: string; planMode: boolean } | null = {
      sessionId: "first",
      planMode: false,
    };
    let draftPlanMode = false;
    const calls: Array<[string, boolean]> = [];
    const updates: Array<[string, boolean]> = [];
    const pendingReviews: Record<string, string | null> = {
      first: "review-1",
      second: "review-2",
    };
    let resolvePlanMode: ((enabled: boolean) => void) | undefined;
    const actions = createSessionPlanActions({
      api: {
        agentSetPlanMode: (sessionId, enabled) => {
          calls.push([sessionId, enabled]);
          return new Promise<boolean>((resolve) => { resolvePlanMode = resolve; });
        },
      },
      getCurrent: () => current,
      getDraftPlanMode: () => draftPlanMode,
      setDraftPlanMode: (enabled) => { draftPlanMode = enabled; },
      updatePlanMode: (sessionId, enabled) => {
        updates.push([sessionId, enabled]);
        if (!enabled) pendingReviews[sessionId] = null;
        if (current?.sessionId === sessionId) current = { ...current, planMode: enabled };
      },
    });
    return {
      actions,
      calls,
      updates,
      pendingReviews,
      getCurrent: () => current,
      getDraftPlanMode: () => draftPlanMode,
      setCurrent: (next: typeof current) => { current = next; },
      setDraftPlanMode: (enabled: boolean) => { draftPlanMode = enabled; },
      resolvePlanMode: (enabled: boolean) => resolvePlanMode?.(enabled),
    };
  }

  it("updates only the draft plan mode without a current session", async () => {
    const harness = createHarness();
    harness.setCurrent(null);

    assert.equal(await harness.actions.setPlanMode(true), true);

    assert.equal(harness.getDraftPlanMode(), true);
    assert.deepEqual(harness.calls, []);
    assert.deepEqual(harness.updates, []);
  });

  it("applies the plan mode returned by the RPC to the requesting session", async () => {
    const harness = createHarness();

    const pending = harness.actions.setPlanMode(true);
    assert.deepEqual(harness.calls, [["first", true]]);
    harness.resolvePlanMode(true);

    assert.equal(await pending, true);
    assert.deepEqual(harness.updates, [["first", true]]);
    assert.equal(harness.getCurrent()?.planMode, true);
    assert.equal(harness.pendingReviews.first, "review-1");
  });

  it("clears the pending plan review when the RPC returns false", async () => {
    const harness = createHarness();

    const pending = harness.actions.setPlanMode(false);
    harness.resolvePlanMode(false);

    assert.equal(await pending, false);
    assert.deepEqual(harness.updates, [["first", false]]);
    assert.equal(harness.pendingReviews.first, null);
    assert.equal(harness.pendingReviews.second, "review-2");
    assert.equal(harness.getCurrent()?.planMode, false);
  });

  it("toggles from the current session plan mode", async () => {
    const harness = createHarness();
    harness.setCurrent({ sessionId: "first", planMode: true });

    const pending = harness.actions.togglePlanMode();
    assert.deepEqual(harness.calls, [["first", false]]);
    harness.resolvePlanMode(false);

    assert.equal(await pending, false);
    assert.equal(harness.getCurrent()?.planMode, false);
  });

  it("toggles the draft plan mode when there is no current session", async () => {
    const harness = createHarness();
    harness.setCurrent(null);
    harness.setDraftPlanMode(true);

    assert.equal(await harness.actions.togglePlanMode(), false);
    assert.equal(harness.getDraftPlanMode(), false);
    assert.deepEqual(harness.calls, []);
  });

  it("keeps a late response scoped to the session that started the request", async () => {
    const harness = createHarness();
    const pending = harness.actions.setPlanMode(true);
    harness.setCurrent({ sessionId: "second", planMode: false });

    harness.resolvePlanMode(true);

    assert.equal(await pending, true);
    assert.deepEqual(harness.updates, [["first", true]]);
    assert.deepEqual(harness.getCurrent(), { sessionId: "second", planMode: false });
  });
});


describe("goal duration", () => {
  it("counts only active spans and freezes outside active", () => {
    const base = {
      phase: "active" as const,
      activeMs: 5_000,
      activeSince: 10_000,
      updatedAt: 10_000,
    };
    assert.equal(goalActiveElapsedMs(base, 14_500), 9_500);
    assert.equal(goalActiveElapsedMs({ ...base, phase: "paused", activeSince: undefined }, 99_999), 5_000);
    assert.equal(goalActiveElapsedMs({ ...base, phase: "blocked", activeSince: undefined }, 99_999), 5_000);
    assert.equal(goalActiveElapsedMs({ ...base, phase: "complete", activeSince: undefined }, 99_999), 5_000);
    // Legacy active goals without timing fields fall back to their last update timestamp.
    assert.equal(
      goalActiveElapsedMs({ phase: "active", updatedAt: 1_000 }, 2_500),
      1_500
    );
  });

  it("formats compact elapsed durations", () => {
    assert.equal(formatGoalDuration(0), "0s");
    assert.equal(formatGoalDuration(65_000), "1m 5s");
    assert.equal(formatGoalDuration(14_941_000), "4h 9m 1s");
    assert.equal(formatGoalDuration(90_061_000), "1d 1h 1m 1s");
  });
});

describe("session goal actions", () => {
  function createHarness() {
    let current: { sessionId: string; goalState: GoalState | null } | null = {
      sessionId: "first",
      goalState: null,
    };
    let draftObjective: string | null = null;
    const calls: unknown[][] = [];
    const updates: Array<[string, GoalState | null]> = [];
    let resolveGoal: ((goal: GoalState | null) => void) | undefined;
    const actions = createSessionGoalActions({
      api: {
        agentGoalCommand: (sessionId, action, objective, maxGoalRounds) => {
          calls.push([sessionId, action, objective, maxGoalRounds]);
          return new Promise<GoalState | null>((resolve) => { resolveGoal = resolve; });
        },
      },
      getCurrent: () => current,
      setDraftGoalObjective: (objective) => { draftObjective = objective; },
      updateGoalState: (sessionId, goalState) => {
        updates.push([sessionId, goalState]);
        if (current?.sessionId === sessionId) current = { ...current, goalState };
      },
    });
    return {
      actions,
      calls,
      updates,
      getCurrent: () => current,
      getDraftObjective: () => draftObjective,
      setCurrent: (next: typeof current) => { current = next; },
      setDraftObjective: (objective: string | null) => { draftObjective = objective; },
      resolveGoal: (goal: GoalState | null) => resolveGoal?.(goal),
    };
  }

  const goal: GoalState = {
    goalId: "goal-1",
    revision: 1,
    objective: "完成登录改造",
    phase: "active",
    roundsUsed: 0,
    maxGoalRounds: 5,
    createdAt: 1,
    updatedAt: 1,
  };

  it("stores a trimmed draft objective without a current session", async () => {
    const harness = createHarness();
    harness.setCurrent(null);

    assert.equal(await harness.actions.runGoalAction("set", "  完成登录改造  "), null);

    assert.equal(harness.getDraftObjective(), "完成登录改造");
    assert.deepEqual(harness.calls, []);
    assert.deepEqual(harness.updates, []);
  });

  it("clears the draft objective without a current session", async () => {
    const harness = createHarness();
    harness.setCurrent(null);
    harness.setDraftObjective("旧目标");

    assert.equal(await harness.actions.runGoalAction("clear"), null);

    assert.equal(harness.getDraftObjective(), null);
    assert.deepEqual(harness.calls, []);
  });

  it("applies the goal state returned by the RPC to the requesting session", async () => {
    const harness = createHarness();

    const pending = harness.actions.runGoalAction("set", "完成登录改造", 5);
    assert.deepEqual(harness.calls, [["first", "set", "完成登录改造", 5]]);
    harness.resolveGoal(goal);

    assert.equal(await pending, goal);
    assert.deepEqual(harness.updates, [["first", goal]]);
    assert.equal(harness.getCurrent()?.goalState, goal);
  });

  it("preserves a replaced, cleared or newer goal when a pause receipt arrives late", async () => {
    const receipt = { ...goal, phase: "paused" as const, revision: 2 };
    for (const live of [null, { ...goal, goalId: "replacement" }, { ...goal, revision: 3 }]) {
      const harness = createHarness();
      harness.setCurrent({ sessionId: "first", goalState: goal });
      const pending = harness.actions.runGoalAction("pause");
      harness.setCurrent({ sessionId: "first", goalState: live });
      harness.resolveGoal(receipt);
      assert.equal(await pending, null);
      assert.equal(harness.getCurrent()?.goalState, live);
      assert.deepEqual(harness.updates, []);
    }
  });

  it("preserves a newer goal revision when clear returns late", async () => {
    const harness = createHarness();
    harness.setCurrent({ sessionId: "first", goalState: goal });
    const pending = harness.actions.runGoalAction("clear");
    const newer = { ...goal, revision: 2 };
    harness.setCurrent({ sessionId: "first", goalState: newer });
    harness.resolveGoal(null);
    assert.equal(await pending, null);
    assert.equal(harness.getCurrent()?.goalState, newer);
    assert.deepEqual(harness.updates, []);
  });

  it("keeps a late goal response scoped to the session that started the request", async () => {
    const harness = createHarness();
    const pending = harness.actions.runGoalAction("set", "完成登录改造");
    harness.setCurrent({ sessionId: "second", goalState: null });

    harness.resolveGoal(goal);

    assert.equal(await pending, goal);
    assert.deepEqual(harness.updates, [["first", goal]]);
    assert.deepEqual(harness.getCurrent(), { sessionId: "second", goalState: null });
  });
});

describe("桌面操作审批与结果", () => {
  const approval = {
    approvalId: "a", toolCallId: "c", toolName: "computer_click", arguments: { window: "w", x: 0, y: 49 },
    windowLabel: "fixture.exe", observationId: "first",
  };
  const capture = (id: string, window = "w") => ({
    kind: "message" as const, id, timestamp: "", message: {
      role: "toolResult" as const, toolName: "computer_observe", toolCallId: id, isError: false, timestamp: 0,
      details: { observationId: id }, content: [
        { type: "text" as const, text: JSON.stringify({ window, coordinateSpace: "screenshot", width: 100, height: 50 }) },
        { type: "image" as const, mimeType: "image/jpeg", data: "" },
      ],
    },
  });

  it("自动观察的坐标审批只显示本轮所见画面，错窗或过期时不回退历史", () => {
    const computerFrame = { observationId: "first", window: "w", width: 100, height: 50, data: "mock" };
    const shot = findComputerScreenshot([], { ...approval, computerFrame });
    assert.equal(shot?.part.data, "mock");
    assert.equal(computerApprovalIssue(approval, shot), null);
    for (const invalid of [{ window: "other" }, { observationId: "old" }, { data: "" }]) {
      assert.equal(findComputerScreenshot([capture("first")], {
        ...approval, computerFrame: { ...computerFrame, ...invalid },
      }), undefined);
    }
  });

  it("只接受当前窗口匹配的最新截图，并保留延迟加载所需的索引", () => {
    const shot = findComputerScreenshot([capture("first"), capture("other", "w2")], approval);
    assert.equal(shot?.entryId, "first");
    assert.equal(shot?.index, 1);
    assert.equal(computerApprovalIssue(approval, shot), null);
    assert.equal(findComputerScreenshot([capture("first"), capture("new")], approval), undefined);
    assert.equal(findComputerScreenshot([capture("first", "w2")], approval), undefined);
    assert.equal(computerApprovalIssue(approval), "approval.computer.noImage");
    assert.equal(computerApprovalIssue({ ...approval, windowLabel: undefined }, shot), "approval.computer.noWindow");
    for (const x of [-1, 1.5, 100]) {
      assert.equal(computerApprovalIssue({ ...approval, arguments: { ...approval.arguments, x } }, shot), "approval.computer.outside");
    }
  });

  it("识别滚动方向、按 Unicode 字符计数，并区分拒绝和执行失败", () => {
    const t = (key: string, vars?: Record<string, string | number>) => `${key}:${vars?.count ?? ""}`;
    const scroll = { ...approval, toolName: "computer_scroll", arguments: { ...approval.arguments, delta: 0 } };
    assert.equal(computerApprovalIssue(scroll, findComputerScreenshot([capture("first")], scroll)), "approval.computer.invalidScroll");
    assert.equal(computerToolAction(scroll.toolName, { ...scroll.arguments, delta: -3 }, t), "approval.computer.scrollDown:3");
    assert.equal(computerToolAction("computer_type", { text: "草稿𠮷" }, t), "approval.computer.type:3");
    const denied = { toolName: "computer_click", status: "error", details: { status: "denied" } };
    assert.equal(isToolSummaryError(denied), false);
    assert.equal(summarizeCompletedCalls([denied], t, "zh-CN"), "computer.deniedSummary:");
    assert.equal(isToolSummaryError({ ...denied, details: {} }), true);
  });

  it("窗口切换只取当前目标标签，任务结束后恢复普通聊天", () => {
    const user = (id: string, text: string) => ({
      kind: "message" as const, id, timestamp: "",
      message: { role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 },
    });
    const entries = { linearEntries: [user("u1", "/computer 整理草稿")] };
    let run = startAssistantMessage(startSessionRun(createEmptyRunState(), "run-1", 10), "a-1", 11);
    const observe = (index: number, id: string, window: string, label: string, now: number) => {
      let next = startToolExecution(readyToolCall(startToolCall(run, index, id, "computer_observe", now), id, { window }), id, "computer_observe", now + 1);
      const event = {
        type: "toolExecEnd" as const, toolCallId: id, toolName: "computer_observe", isError: false, durationMs: 1,
        result: { content: [], details: { windowLabel: label } },
      };
      run = finishToolExecution(next, event, createToolResultEntry(event));
    };
    observe(0, "o-a", "w-a", "记事本", 20);
    observe(1, "o-b", "w-b", "终端", 30);
    assert.equal(computerRunInfo(entries, run, true).target, "终端");
    const clickB = startToolExecution(readyToolCall(startToolCall(run, 2, "click-b", "computer_click", 40), "click-b", { window: "w-b", x: 1, y: 1 }), "click-b", "computer_click", 41);
    run = applySessionInteractionEvent(clickB, {
      type: "toolApprovalRequested", approvalId: "ap-a", toolCallId: "click-b",
      toolName: "computer_click", arguments: { window: "w-a", x: 1, y: 1 },
    }, "s1");
    const approval = computerRunInfo(entries, run, true);
    assert.equal(approval.waitingApproval, true);
    assert.equal(approval.target, "记事本");
    const finished = finishSessionRun(run, "run-1", "completed", null);
    assert.equal(computerRunInfo(entries, finished, true).active, false);
    const chat = startSessionRun(finished, "run-2", 60);
    assert.equal(computerRunInfo({ linearEntries: [user("u1", "/computer 整理草稿"), user("u2", "继续普通聊天")] }, chat, true).active, false);
  });

  it("拖放审批校验两端落点、同点、过期截图与组合键边界", () => {
    const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? JSON.stringify(vars) : ""}`;
    const drag = {
      ...approval, approvalId: "drag", toolName: "computer_drag",
      arguments: { window: "w", x: 16, y: 12, toX: 60, toY: 36 },
    };
    assert.equal(isComputerToolName("computer_drag"), true);
    assert.equal(isComputerInput("computer_drag"), true);
    assert.equal(isComputerPointTool("computer_drag"), true);
    assert.equal(resolveToolIconKind("computer_drag"), "computer");
    const shot = findComputerScreenshot([capture("first")], drag);
    assert.equal(shot?.entryId, "first");
    assert.equal(computerApprovalIssue(drag, shot), null);
    assert.equal(computerApprovalIssue(drag), "approval.computer.noImage");
    assert.equal(findComputerScreenshot([capture("first"), capture("new")], drag), undefined);
    assert.equal(findComputerScreenshot([capture("first", "w2")], drag), undefined);
    assert.equal(computerApprovalIssue({ ...drag, windowLabel: undefined }, shot), "approval.computer.noWindow");
    for (const bad of [{ x: -1 }, { toX: 100 }, { toY: 50 }, { toX: 1.5 }]) {
      assert.equal(computerApprovalIssue({ ...drag, arguments: { ...drag.arguments, ...bad } }, shot), "approval.computer.outside", JSON.stringify(bad));
    }
    assert.equal(computerApprovalIssue({ ...drag, arguments: { ...drag.arguments, toX: 16, toY: 12 } }, shot), "approval.computer.samePoint");
    assert.equal(computerToolAction("computer_drag", drag.arguments, t), 'approval.computer.drag{"x":16,"y":12,"toX":60,"toY":36}');
    assert.equal(computerToolAction("computer_drag", { x: 16, y: 12, toX: -1, toY: 36 }, t), "tool.computer");
    assert.equal(summarizeCompletedCalls([{ toolName: "computer_drag", argumentsObj: drag.arguments, status: "done" }], t, "zh-CN"), "computer.sentSummary");
    assert.equal(describeRunningCall({ toolName: "computer_drag", argumentsObj: drag.arguments, status: "running" }, t), 'approval.computer.drag{"x":16,"y":12,"toX":60,"toY":36}');

    const key = (value: unknown) => ({ ...approval, toolName: "computer_key", arguments: { window: "w", key: value }, observationId: undefined });
    assert.equal(keyName("Ctrl+A"), "Ctrl+A");
    assert.equal(keyName(" ctrl+z "), "Ctrl+Z");
    assert.equal(resolveToolIconKind("computer_key"), "computer");
    assert.equal(computerApprovalIssue(key("Ctrl+A"), shot), null);
    assert.equal(computerApprovalIssue(key(" ctrl+z "), shot), null);
    for (const bad of ["ctrl+x", "ctrl", "a", "", 1]) {
      assert.equal(computerApprovalIssue(key(bad), shot), "approval.computer.invalidKey", String(bad));
    }
    assert.equal(computerToolAction("computer_key", { key: "ctrl+a" }, t), 'approval.computer.key{"key":"Ctrl+A"}');
    assert.equal(summarizeCompletedCalls([{ toolName: "computer_key", argumentsObj: { key: "ctrl+a" }, status: "done" }], t, "zh-CN"), "computer.sentSummary");
  });

  it("输入行保留原回执，控件读回单独显示，不能把画面变化或工具参数当作核实", () => {
    const t = (key: string) => key;
    const input = { toolName: "computer_type", status: "error", argumentsObj: { actionState: "verified" } };
    const actionId = "action-2";
    const review = { actionId, source: "uia", status: "verified", needsFrame: false } as const;
    const read = { toolName: "computer_inspect", status: "done", details: { desktopReview: review } };
    assert.equal(summarizeCompletedCalls([input], t, "zh-CN"), "tool.computer");
    for (const state of ["blocked", "unknown"] as const) {
      assert.equal(summarizeCompletedCalls([{ ...input, details: { actionId, actionState: state } }], t, "zh-CN"), `computer.${state}`);
    }
    assert.equal(summarizeCompletedCalls([read], t, "zh-CN"), "computer.readbackMatched");
    assert.equal(computerReceiptLabel("computer_key", "done", { actionId, actionState: "verified" }), "computer.verified");
    assert.equal(computerReceiptLabel("computer_type", "done", { actionId, actionState: "sent" }), null);
    assert.equal(computerReceiptLabel("computer_inspect", "done", { desktopReview: { ...review, status: "refuted" } }), "computer.readbackMismatch");
    assert.equal(computerReceiptLabel("computer_observe", "done", { desktopChange: "changed", desktopReview: { ...review, source: "frame" } }), "computer.unverified");
    assert.equal(computerReceiptLabel("computer_inspect", "error", read.details), null);
  });

  it("输入回执仅在宿主同窗同动作 UIA 读回相符时显示额外摘要，不改写已发送状态", () => {
    const actionId = "action-9";
    const window = "w-1";
    const review = { actionId, status: "verified", source: "uia", needsFrame: false } as const;
    const read = {
      source: "host",
      toolName: "computer_inspect",
      data: { window, controls: [{ role: "Edit", name: "草稿已写入", value: "草稿已写入" }] },
      details: { desktopReview: review, desktopChange: "changed", desktopChangedRegions: [{ column: 0, row: 0 }] },
    };
    const receipt = { actionId, actionState: "sent" } as const;
    for (const toolName of ["computer_click", "computer_scroll", "computer_drag", "computer_type", "computer_key"]) {
      assert.equal(computerHostReadback(toolName, "done", { ...receipt, desktopRead: read }, window), "computer.hostReadback.verified", toolName);
    }
    // 只认宿主附带的同窗 UIA verified；错窗、错动作、frame、无宿主或截图变化都不能显示核实。
    const wrongWindow = { ...read, data: { ...read.data, window: "w-2" } };
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: wrongWindow }, window), null);
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: { ...read, data: { window: "  " } } }, window), null);
    for (const bad of [{ ...review, actionId: "action-other" }, { ...review, source: "frame" }, { ...review, needsFrame: true }, { ...review, status: "unverified" }, { ...review, status: "refuted" }, { ...review, status: "noProgress" }, { ...review, status: "stopped" }]) {
      assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: { ...read, details: { desktopReview: bad } } }, window), null, JSON.stringify(bad));
    }
    for (const bad of [{ ...read, source: "model" }, { ...read, source: undefined }, { ...read, toolName: "computer_observe" }, { ...read, toolName: undefined }, { ...read, details: {} }]) {
      assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: bad as never }, window), null, JSON.stringify(bad));
    }
    assert.equal(computerHostReadback("computer_type", "done", receipt, window), null);
    // 值相等或截图/界面变化本身不能代替 verified 复核。
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: { ...read, details: { desktopReview: { ...review, status: "unverified" }, desktopChange: "changed", desktopChangedRegions: [{ column: 1, row: 1 }] } } }, window), null);
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: { source: "host", toolName: "computer_inspect", data: { window }, details: { desktopChange: "changed" } } }, window), null);
    // unknown/blocked/未经实际输入或未完成都不改变输入状态，也不显示额外核实摘要。
    for (const actionState of ["unknown", "blocked", "verified", undefined] as const) {
      assert.equal(computerHostReadback("computer_type", "done", { ...receipt, actionState, desktopRead: read } as never, window), null, String(actionState));
    }
    assert.equal(computerHostReadback("computer_type", "done", { actionState: "sent", desktopRead: read }, window), null);
    assert.equal(computerHostReadback("computer_type", "error", { ...receipt, desktopRead: read }, window), null);
    assert.equal(computerHostReadback("computer_type", "running", { ...receipt, desktopRead: read }, window), null);
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: read }, undefined), null);
    assert.equal(computerHostReadback("computer_type", "done", { ...receipt, desktopRead: read }, "w-2"), null);
    for (const toolName of ["computer_inspect", "computer_observe", "computer_windows"]) {
      assert.equal(computerHostReadback(toolName, "done", { ...receipt, desktopRead: read }, window), null, toolName);
    }
    // 原输入回执的已发送状态与独立 computer_inspect 的 review 展示保持原样。
    assert.equal(computerReceiptLabel("computer_type", "done", { ...receipt, desktopRead: read }), null);
    assert.equal(computerReceiptLabel("computer_inspect", "done", { desktopReview: review }), "computer.readbackMatched");
    assert.equal(summarizeCompletedCalls([{ toolName: "computer_type", status: "done", details: { ...receipt, desktopRead: read } }], (key) => key, "zh-CN"), "computer.sentSummary");
    const source = fs.readFileSync(path.join(ROOT, "src/components/tools/ComputerToolResult.tsx"), "utf8");
    assert.ok(source.includes("computerHostReadback("));
    assert.ok(source.includes('data-host-readback="verified"'));
    assert.ok(source.includes("t(hostReadback)"));
    assert.ok(source.includes('t("computer.verify")'));
    assert.ok(!source.includes("desktopRead.data"));
    const i18nSource = fs.readFileSync(path.join(ROOT, "src/lib/i18n.ts"), "utf8");
    assert.ok(i18nSource.includes('"computer.hostReadback.verified": "宿主控件读回相符"'));
    assert.ok(i18nSource.includes('"computer.hostReadback.verified": "Host control readback matched"'));
  });

  it("仅成功的截图或控件读取展示界面变化提示，不把变化当作任务成功", () => {
    assert.equal(computerDesktopChangeHint("computer_observe", "done", { desktopChange: "changed" }), "computer.desktopChange.changed");
    assert.equal(computerDesktopChangeHint("computer_inspect", "done", { desktopChange: "unchanged" }), "computer.desktopChange.unchanged");
    assert.equal(computerDesktopChangeHint("computer_observe", "error", { desktopChange: "changed" }), null);
    assert.equal(computerDesktopChangeHint("computer_inspect", "running", { desktopChange: "unchanged" }), null);
    assert.equal(computerDesktopChangeHint("computer_click", "done", { desktopChange: "changed" }), null);
    assert.equal(computerDesktopChangeHint("computer_observe", "done", {}), null);
    assert.equal(computerDesktopChangeHint("computer_observe", "done", { desktopChange: "other" as never }), null);
  });

  it("仅成功的 changed 提示旁展示过滤后的 4×4 变化格，unchanged 与错误不呈现区域", () => {
    const rawRegions = [
      { column: 0, row: 0 },
      { column: 3, row: 2 },
      { column: 2, row: 1 },
      { column: -1, row: 0 },
      { column: 4, row: 0 },
      { column: 0, row: 4 },
      { column: 1.5, row: 0 },
      { column: "2", row: 0 },
      { row: 0 },
      null,
      { column: 2, row: 1 },
    ];
    assert.deepEqual(filterDesktopChangedRegions(rawRegions), [
      { column: 0, row: 0 },
      { column: 3, row: 2 },
      { column: 2, row: 1 },
    ]);
    assert.deepEqual(filterDesktopChangedRegions(undefined), []);
    assert.deepEqual(filterDesktopChangedRegions({ column: 0, row: 0 }), []);

    // 组件只在成功 observe/inspect 的 changed 提示旁渲染变化格；unchanged/error 不显示区域。
    const source = fs.readFileSync(
      path.join(ROOT, "src/components/tools/ComputerToolResult.tsx"),
      "utf8"
    );
    assert.ok(source.includes('desktopChangeHint === "computer.desktopChange.changed"'));
    assert.ok(source.includes("filterDesktopChangedRegions(details?.desktopChangedRegions)"));
    assert.ok(source.includes("desktopChangedRegionsText &&"));
    assert.ok(source.includes('t("computer.desktopChange.region", { row: row + 1, column: column + 1 })'));
    assert.ok(source.includes('Array.isArray(data?.controls)'));
    assert.ok(source.includes('t("computer.semanticControls", { count: rows.length })'));
    assert.ok(source.includes('Array.isArray(data?.nodes)'));
    const i18nSource = fs.readFileSync(path.join(ROOT, "src/lib/i18n.ts"), "utf8");
    assert.ok(i18nSource.includes('"computer.semanticControls": "读取了 {count} 个语义控件"'));
    assert.ok(i18nSource.includes('"computer.semanticControls": "Semantic controls read: {count}"'));
    assert.equal(computerDesktopChangeHint("computer_observe", "done", { desktopChange: "unchanged" }), "computer.desktopChange.unchanged");
    assert.equal(computerDesktopChangeHint("computer_observe", "error", { desktopChange: "changed" }), null);
  });

  it("仅成功的 observe 且 frameSettled === false 时显示短帧未静止提示，不影响变化格与任务成功语义", () => {
    const source = fs.readFileSync(
      path.join(ROOT, "src/components/tools/ComputerToolResult.tsx"),
      "utf8"
    );
    assert.ok(source.includes('toolName === "computer_observe" && status === "done" && details?.frameSettled === false'));
    assert.ok(source.includes('t("computer.frameSettled.notSettled")'));
    assert.ok(source.includes("data-frame-settled=\"false\""));
    const i18nSource = fs.readFileSync(path.join(ROOT, "src/lib/i18n.ts"), "utf8");
    assert.ok(i18nSource.includes('"computer.frameSettled.notSettled": "短帧采样未静止；当前截图仍是可绑定快照，但不能据此判断应用已就绪"'));
    assert.ok(i18nSource.includes('"computer.frameSettled.notSettled": "Short-frame sampling did not settle; the current screenshot is still a bindable snapshot, but it is not proof that the app is ready."'));
    assert.equal(computerDesktopChangeHint("computer_observe", "done", { desktopChange: "changed", frameSettled: false }), "computer.desktopChange.changed");
    assert.deepEqual(filterDesktopChangedRegions([{ column: 2, row: 1 }]), [{ column: 2, row: 1 }]);
  });

  it("识别 /computer 命令并限制平台和计划模式", () => {
    for (const text of ["/computer 整理草稿", " /computer\t点击确定 ", "/computer\n滚动"]) assert.equal(isComputerCommand(text), true, text);
    for (const text of ["/computerize", "/Computer 任务", "请 /computer 任务", "/computer/任务"]) assert.equal(isComputerCommand(text), false, text);
    assert.equal(computerUseIssue({ windows: false, planMode: false }), "computerUse.unavailable.notWindows");
    assert.equal(computerUseIssue({ windows: true, planMode: true }), "computerUse.unavailable.planMode");
    assert.equal(computerUseIssue({ windows: true, planMode: false }), null);
  });

  it("端点只显示协议、主机与端口，授权说明只来自宿主字段且不依赖模型参数", () => {
    assert.equal(sanitizeComputerUseEndpoint("https://user:secret@api.example.com:8443/v1/tokens/tok?api_key=leak#frag"), "https://api.example.com:8443");
    assert.equal(sanitizeComputerUseEndpoint("  http://127.0.0.1:8080/v1/chat?key=1 "), "http://127.0.0.1:8080");
    assert.equal(sanitizeComputerUseEndpoint("https://user:secret@example.invalid/v1?token=1"), "https://example.invalid");
    assert.equal(sanitizeComputerUseEndpoint(""), "");
    assert.equal(sanitizeComputerUseEndpoint("ftp://user:secret@example.invalid/v1"), "");
    assert.equal(sanitizeComputerUseEndpoint("not-a-url /v1?token=secret"), "");
    const base = {
      approvalId: "auth-1", toolCallId: "task-1", toolName: "computer_observe",
      arguments: { window: "forged-token", action: "click" }, windowLabel: "测试窗口 — fixture.exe (PID 123)",
      computerAuthorization: {
        provider: "mock", modelId: "gpt-6.1-terra",
        endpoint: "https://user:secret@example.invalid/v1?token=leaked",
        scope: "continuous" as const,
      },
    };
    assert.equal(computerAuthorizationIssue(base), null);
    const repl = {
      ...base, toolName: "cua_repl", windowLabel: undefined,
      arguments: { code: "await cua.getScreenScreenshot()", allowScreenshots: true },
      computerAuthorization: { ...base.computerAuthorization, scope: "replScreenshot" as const },
    };
    assert.equal(computerAuthorizationIssue(repl), null);
    assert.equal(computerApprovalIssue(repl), null);
    assert.equal(computerApprovalIssue({ ...repl, computerAuthorization: undefined }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...repl, computerAuthorization: undefined }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...repl, computerAuthorization: base.computerAuthorization }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...repl, arguments: { code: "console.log(0)" } }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...repl, toolName: "computer_observe" }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...repl, computerAuthorization: { ...repl.computerAuthorization, endpoint: "" } }), "approval.computer.auth.noEndpoint");
    assert.equal(computerAuthorizationIssue({ ...base, computerAuthorization: { ...base.computerAuthorization, scope: "screenshot" } }), null);
    assert.equal(computerAuthorizationIssue({ ...base, toolName: "computer_click" }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...base, computerAuthorization: undefined }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...base, computerAuthorization: { ...base.computerAuthorization, scope: "other" as never } }), "approval.computer.auth.invalid");
    assert.equal(computerAuthorizationIssue({ ...base, windowLabel: undefined }), "approval.computer.auth.noTarget");
    assert.equal(computerAuthorizationIssue({ ...base, computerAuthorization: { ...base.computerAuthorization, provider: " " } }), "approval.computer.auth.noRecipient");
    assert.equal(computerAuthorizationIssue({ ...base, computerAuthorization: { ...base.computerAuthorization, endpoint: "  " } }), "approval.computer.auth.noEndpoint");
  });

  it("解析桌面数据接收方及能力，手选失效不改投，沿用与显式同模型共享身份", () => {
    const providers = [{
      id: "mock", name: "Mock", baseUrl: "https://user:secret@example.invalid/v1?token=1",
      models: [
        { id: "mock-sonnet", name: "Mock Sonnet", supportsImage: true, desktopProfile: "pixels" as const },
        { id: "mock-text", name: "Mock Text", supportsImage: false },
      ],
    }];
    const dedicated = resolveComputerUseRecipient({
      computerUse: { modelProvider: "mock", modelId: "mock-sonnet" }, providers,
    });
    assert.equal(dedicated?.available, true);
    assert.equal(dedicated?.endpoint, "https://example.invalid");
    assert.equal(dedicated?.desktopProfile, "pixels");
    const text = resolveComputerUseRecipient({
      computerUse: { modelProvider: "mock", modelId: "mock-text" }, providers,
    });
    assert.equal(text?.supportsImage, false);
    assert.equal(text?.desktopProfile, "readOnly");
    const inherited = resolveComputerUseRecipient({
      providers, fallback: { provider: "mock", modelId: "mock-sonnet" },
    });
    assert.equal(inherited?.dedicated, false);
    assert.equal(inherited?.modelId, "mock-sonnet");
    const stale = resolveComputerUseRecipient({
      computerUse: { modelProvider: "mock", modelId: "removed-model" },
      providers,
      fallback: { provider: "mock", modelId: "mock-sonnet" },
    });
    assert.equal(stale?.available, false);
    assert.equal(stale?.modelId, "removed-model");
    assert.equal(stale?.endpoint, "https://example.invalid");
    assert.equal(computerUseRecipientKey(dedicated), computerUseRecipientKey(inherited));
    assert.notEqual(computerUseRecipientKey(dedicated), computerUseRecipientKey(text));
    assert.equal(resolveComputerUseRecipient({ computerUse: {}, providers }), null);
  });

  it("设置和审批卡保存独立偏好，并只用宿主授权说明展示单次确认", () => {
    const settingsSource = fs.readFileSync(path.join(ROOT, "src/components/settings/SettingsModal.tsx"), "utf8");
    assert.ok(settingsSource.includes('screenshots: value === "never" ? "never" : "onDemand"'));
    assert.ok(settingsSource.includes('continuousObservation: value === "never" ? "never" : "ask"'));
    assert.ok(settingsSource.includes("computerUseRecipientConfirmTitle"));
    assert.ok(settingsSource.includes("hasOtherPreferences"));
    const cardSource = fs.readFileSync(path.join(ROOT, "src/components/chat/ToolApprovalCard.tsx"), "utf8");
    assert.ok(cardSource.includes("computerAuthorizationIssue(approval)"));
    assert.ok(cardSource.includes("approval.computer.auth.replNotice"));
    assert.ok(cardSource.includes("approval.computer.auth.replScope"));
    assert.ok(cardSource.includes("approval.computer.auth.replScopeWindows"));
    assert.ok(cardSource.includes("allowForSession && (!authorization || (isWindowsDesktop() && replCapture))"));
    assert.ok(cardSource.includes("sanitizeComputerUseEndpoint(authorization.endpoint)"));
    const i18nSource = fs.readFileSync(path.join(ROOT, "src/lib/i18n.ts"), "utf8");
    for (const key of [
      "settings.computerUseScreenshots", "settings.computerUseObservation", "settings.computerUseRecipient",
      "settings.computerUseRecipientConfirmTitle", "approval.computer.auth.continuousTitle",
      "approval.computer.auth.screenshotTitle", "approval.computer.auth.replTitle",
      "approval.computer.auth.replTarget", "approval.computer.auth.replNotice", "approval.computer.auth.replScope",
      "approval.computer.auth.replScopeWindows",
    ]) {
      assert.ok(i18nSource.includes(`"${key}":`), key);
    }
  });
});

describe("session review actions", () => {
  function createHarness() {
    let current: { sessionId: string } | null = { sessionId: "first" };
    let planReview: PendingPlanReview | null = { reviewId: "review-1", plan: "A" };
    let toolApproval: { approvalId: string; observationId?: string } | null = { approvalId: "approval-1" };
    const calls: unknown[][] = [];
    const cleared: string[] = [];
    const errors: Array<[string, string]> = [];
    let failPlan: unknown;
    let failTool: unknown;
    const actions = createSessionReviewActions({
      api: {
        agentResolvePlanReview: async (...args) => {
          calls.push(["plan", ...args]);
          if (failPlan) throw failPlan;
        },
        agentResolveToolApproval: async (...args) => {
          calls.push(["tool", ...args]);
          if (failTool) throw failTool;
        },
        agentResolveUserQuestion: async (...args) => { calls.push(["question", ...args]); },
      },
      getCurrent: () => current,
      getPendingPlanReview: () => planReview,
      getPendingToolApproval: () => toolApproval,
      setPendingPlanReview: (sessionId, next) => {
        if (!next) cleared.push(`plan:${sessionId}`);
        planReview = next;
      },
      clearPendingToolApproval: (sessionId) => {
        cleared.push(`tool:${sessionId}`);
        toolApproval = null;
      },
      setLastError: (sessionId, message) => { errors.push([sessionId, message]); },
    });
    return {
      actions,
      calls,
      cleared,
      errors,
      setCurrent: (next: typeof current) => { current = next; },
      setPlanReview: (next: typeof planReview) => { planReview = next; },
      setToolApproval: (next: typeof toolApproval) => { toolApproval = next; },
      failPlan: (error: unknown) => { failPlan = error; },
      failTool: (error: unknown) => { failTool = error; },
    };
  }

  it("ignores resolutions without a current session or pending request", async () => {
    const harness = createHarness();
    harness.setCurrent(null);
    await harness.actions.resolvePlanReview(true);
    await harness.actions.resolveToolApproval(true);

    harness.setCurrent({ sessionId: "first" });
    harness.setPlanReview(null);
    harness.setToolApproval(null);
    await harness.actions.resolvePlanReview(true);
    await harness.actions.resolveToolApproval(true);

    assert.deepEqual(harness.calls, []);
    assert.deepEqual(harness.cleared, []);
  });

  it("同一审核只提交一次，旧回执和失败不会清除或污染后续审核", async () => {
    for (const failure of [false, true]) {
      const harness = createHarness();
      if (failure) harness.failPlan(new Error("合成延迟错误"));
      const first = harness.actions.resolvePlanReview(false, "拆开第二步");
      const duplicate = harness.actions.resolvePlanReview(true);
      harness.setPlanReview({ reviewId: "next", plan: "B" });
      if (failure) await assert.rejects(first, /合成延迟错误/);
      else await first;
      await duplicate;
      assert.deepEqual(harness.calls, [["plan", "first", "review-1", false, "拆开第二步"]]);
      assert.deepEqual(harness.cleared, []);
      assert.deepEqual(harness.errors, []);
    }
  });

  it("只提交当前审批看过的截图，迟到的回执不清除下一条审批", async () => {
    const harness = createHarness();
    const reviewed = { sessionId: "first", approvalId: "a", observationId: "frame" };
    harness.setToolApproval(reviewed);
    await harness.actions.resolveToolApproval(true, false, undefined, { ...reviewed, observationId: "old" });
    await harness.actions.resolveToolApproval(true, false, undefined, { ...reviewed, approvalId: "old" });
    const sent = harness.actions.resolveToolApproval(true, false, undefined, reviewed);
    harness.setToolApproval({ approvalId: "b" });
    await sent;
    assert.deepEqual(harness.calls, [["tool", "first", "a", true, false, undefined, "frame"]]);
    assert.deepEqual(harness.cleared, []);
  });

  it("resolves plan reviews and tool approvals with feedback and clears pending state", async () => {
    const harness = createHarness();

    await harness.actions.resolvePlanReview(false, "需要调整");
    await harness.actions.resolveToolApproval(true, true, "允许本会话");
    await harness.actions.resolveUserQuestion(
      { sessionId: "second", runId: "run-2", requestId: "req-2" },
      { type: "answer", optionId: "compat" }
    );

    assert.deepEqual(harness.calls, [
      ["plan", "first", "review-1", false, "需要调整"],
      ["tool", "first", "approval-1", true, true, "允许本会话", undefined],
      ["question", "second", "run-2", "req-2", { type: "answer", optionId: "compat" }],
    ]);
    assert.deepEqual(harness.cleared, ["plan:first", "tool:first"]);
  });

  it("records errors and rethrows failed plan or approval resolutions", async () => {
    const harness = createHarness();
    harness.failPlan(new Error("plan failed"));
    harness.failTool("tool failed");

    await assert.rejects(harness.actions.resolvePlanReview(true), /plan failed/);
    await assert.rejects(harness.actions.resolveToolApproval(false), /tool failed/);

    assert.deepEqual(harness.errors, [
      ["first", "plan failed"],
      ["first", "tool failed"],
    ]);
    assert.deepEqual(harness.cleared, []);
  });
});

describe("image clipboard data", () => {
  it("parses base64 data URLs and keeps the mime type", () => {
    assert.deepEqual(parseImageDataUrl("data:image/jpeg;base64,AAEC"), {
      data: "AAEC",
      mimeType: "image/jpeg",
    });
  });

  it("falls back to png when the data URL has no mime type", () => {
    assert.equal(parseImageDataUrl("data:;base64,AAEC")?.mimeType, "image/png");
  });

  it("keeps a valid source mime when writing a clipboard fallback item", () => {
    const jpegType = parseImageDataUrl("data:image/jpeg;base64,AAEC")?.mimeType ?? "";
    assert.equal(resolveClipboardMime(jpegType), jpegType);
    const defaultType = parseImageDataUrl("data:;base64,AAEC")?.mimeType ?? "";
    assert.equal(resolveClipboardMime(), defaultType);
    assert.equal(resolveClipboardMime("text/plain"), defaultType);
  });

  it("strips whitespace inside the payload", () => {
    assert.equal(parseImageDataUrl("data:image/png;base64,AA EC\n")?.data, "AAEC");
  });

  it("rejects empty payloads and non-data URLs", () => {
    assert.equal(parseImageDataUrl("data:image/png;base64,   "), null);
    assert.equal(parseImageDataUrl("https://example.com/a.png"), null);
    assert.equal(parseImageDataUrl(""), null);
  });

  it("encodes bytes in chunks without dropping data", () => {
    const bytes = new Uint8Array(70000).map((_, index) => index % 256);
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded, Buffer.from(bytes).toString("base64"));
  });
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

  it("ignores background job completion notices when merging process segments", () => {
    const bgWake = msg("w1", "user", [
      text('<background_job_completed job_id="bash-1" status="succeeded" exit_code="0">\nok\n</background_job_completed>'),
    ]);
    const withWake = [
      msg("u1", "user", [text("task")]),
      msg("a1", "assistant", [think("t1"), call("c1")]),
      msg("r1", "toolResult", []),
      bgWake,
      msg("a2", "assistant", [think("t2"), call("c2")]),
    ];
    assert.equal(hasTrailingProcessEntries(withWake, true), true);
    assert.equal(hasTrailingProcessToolCall(withWake.slice(0, 4)), true);
    const { byEntry: plan, absorbed } = planProcessSegments(withWake, true);
    assert.deepEqual([...absorbed], ["a2"]);
    const seg = plan.get("a1")?.get(0);
    assert.ok(seg);
    assert.deepEqual(
      seg.refs.map((r) => `${r.entryId}:${r.partIdx}`),
      ["a1:0", "a1:1", "a2:0", "a2:1"]
    );
  });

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

describe("current session task attention subscription", () => {
  it("updates current-session blockers only when the relevant view changes", () => {
    type State = Parameters<Parameters<typeof installCurrentSessionTaskAttention>[0]>[0];
    let listener: ((state: State, previous: State) => void) | undefined;
    let unsubscribeCount = 0;
    let attention: State["taskAttention"] = {};
    const unsubscribe = installCurrentSessionTaskAttention(
      (subscribeListener) => {
        listener = subscribeListener;
        return () => { unsubscribeCount += 1; };
      },
      (next) => { attention = next; },
    );
    const current: NonNullable<State["current"]> = {
      sessionId: "s1",
      sessionPath: "/sessions/s1.jsonl",
      goalState: { goalId: "g1", objective: "Deliver", phase: "blocked", round: 1, maxRounds: 3, updatedAt: 1 },
    };
    const initial: State = { current, taskAttention: attention };

    listener?.(initial, { current: null, taskAttention: attention });
    assert.equal(attention.s1.items[0]?.target.kind, "goal");
    assert.equal(attention.s1.items[0]?.target.kind === "goal" ? attention.s1.items[0].target.id : "", "g1");

    const unchanged: State = { current, taskAttention: attention };
    listener?.(unchanged, unchanged);
    assert.equal(attention.s1.items.length, 1);

    const clearCurrent = { ...current, goalState: null };
    listener?.({ current: clearCurrent, taskAttention: attention }, unchanged);
    assert.equal(attention.s1, undefined);

    unsubscribe();
    assert.equal(unsubscribeCount, 1);
  });

  it("collects only active run attention targets", () => {
    const run = {
      ...createEmptyRunState(),
      runId: "run-1",
      pendingToolApproval: {
        approvalId: "approval-1",
        toolCallId: "call-1",
        toolName: "write",
        arguments: {},
      },
      pendingPlanReview: { reviewId: "plan-1", plan: "Plan" },
      pendingUserQuestion: {
        sessionId: "s1",
        requestId: "question-1",
        runId: "run-1",
        question: { question: "Continue?", options: [] },
      },
    };
    assert.deepEqual(runTaskAttentionItems(run).map(({ target }) => target), [
      { kind: "approval", id: "approval-1" },
      { kind: "plan", id: "plan-1" },
      { kind: "question", id: "question-1" },
    ]);
    assert.deepEqual(runTaskAttentionItems({
      ...createEmptyRunState(),
      runId: "run-error",
      lastError: "Failed",
      lastRunStatus: "error",
    }).map(({ target }) => target), [{ kind: "failure", id: "run-error" }]);
    assert.deepEqual(runTaskAttentionItems({
      ...createEmptyRunState(),
      runId: "run-aborted",
      lastError: "Aborted",
      lastRunStatus: "aborted",
    }), []);
  });
});

describe("windowTurnGroups", () => {
  const g = (id: string, n: number) => ({ id, entries: Array.from({ length: n }, () => ({}) as never) });
  it("keeps whole newest turns and reports the hidden entry count", () => {
    const groups = [g("a", 5), g("b", 4), g("c", 3)];
    const r = windowTurnGroups(groups, 6);
    assert.deepEqual(r.visible.map((x) => x.id), ["b", "c"]);
    assert.equal(r.hiddenEntryCount, 5);
  });
  it("limits the first view by whole turns and restores the normal history window", () => {
    const groups = Array.from({ length: 160 }, (_, i) => g(`lu${i}`, 4));
    const first = windowTurnGroups(groups, 300, 12);
    const full = windowTurnGroups(groups, 300);
    assert.deepEqual(first.visible, groups.slice(-12));
    assert.equal(first.hiddenEntryCount, 592);
    assert.equal(full.visible.length, 75);
    assert.equal(full.hiddenEntryCount, 340);
    assert.equal(full.visible[63], first.visible[0]);
    assert.deepEqual(windowTurnGroups(groups, 6, 12), windowTurnGroups(groups, 6));
  });
  it("returns everything (same array) when under the cap", () => {
    const groups = [g("a", 2), g("b", 2)];
    const r = windowTurnGroups(groups, 300);
    assert.equal(r.visible, groups);
    assert.equal(r.hiddenEntryCount, 0);
  });
});

describe("sidebar session preview", () => {
  const make = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ sessionId: `s${i}`, updatedAt: i }));

  it("matches workspace paths and aliases case-insensitively, while empty queries match all", () => {
    assert.equal(matchesSidebarWorkspaceQuery("", "E:/Projects/PRAgent", "Agent App"), true);
    assert.equal(matchesSidebarWorkspaceQuery("  ", "E:/Projects/PRAgent", "Agent App"), true);
    assert.equal(matchesSidebarWorkspaceQuery("pragent", "E:/Projects/PRAgent", "Agent App"), true);
    assert.equal(matchesSidebarWorkspaceQuery("agent app", "E:/Projects/PRAgent", "Agent App"), true);
    assert.equal(matchesSidebarWorkspaceQuery("studio", "E:/Projects/PRAgent", "Agent App"), false);
  });

  it("previews the newest three sessions and folds the rest", () => {
    const slice = splitSidebarSessions(make(9));
    assert.deepEqual(slice.visible.map((s) => s.sessionId), ["s0", "s1", "s2"]);
    assert.deepEqual(slice.hidden.map((s) => s.sessionId), ["s3", "s4", "s5", "s6", "s7", "s8"]);
    assert.equal(slice.truncated, true);
  });

  it("shows everything when the workspace fits or the user expands it", () => {
    const three = splitSidebarSessions(make(3));
    assert.equal(three.visible.length, 3);
    assert.deepEqual(three.hidden, []);
    assert.equal(three.truncated, false);

    const expanded = splitSidebarSessions(make(9), { expanded: true });
    assert.equal(expanded.visible.length, 9);
    assert.deepEqual(expanded.hidden, []);
    assert.equal(expanded.truncated, true);

    // Search results must never be hidden behind the "show more" row.
    const searching = splitSidebarSessions(make(9), { searching: true });
    assert.equal(searching.visible.length, 9);
  });

  it("never folds a pinned or currently open session away", () => {
    const slice = splitSidebarSessions(make(9), {
      pinned: new Set(["s8"]),
      activeSessionId: "s6",
    });
    assert.deepEqual(
      slice.visible.map((s) => s.sessionId),
      ["s0", "s1", "s2", "s6", "s8"],
      "folded rows keep their original order around the kept ones"
    );
    assert.deepEqual(slice.hidden.map((s) => s.sessionId), ["s3", "s4", "s5", "s7"]);
  });

  it("keeps the active session visible without exceeding the preview when possible", () => {
    // 6 sessions, the oldest is open: the active row is kept in addition to the newest three.
    const slice = splitSidebarSessions(make(6), { activeSessionId: "s5" });
    assert.equal(slice.visible.length, 4);
    assert.deepEqual(slice.hidden.map((s) => s.sessionId), ["s3", "s4"]);
    assert.equal(slice.truncated, true);
    assert.equal(shouldShowSidebarSessionFold(slice, false), true);
    // Once expanded, the toggle stays so the user can collapse the list again.
    assert.equal(shouldShowSidebarSessionFold(slice, true), true);

    const folded = splitSidebarSessions(make(9));
    assert.equal(shouldShowSidebarSessionFold(folded, false), true);
    assert.equal(shouldShowSidebarSessionFold(folded, true), true);
    const fits = splitSidebarSessions(make(3));
    assert.equal(shouldShowSidebarSessionFold(fits, false), false);
  });
});

describe("send flight geometry", () => {
  const viewport = { width: 1280, height: 800 };

  it("starts the target-sized card on the typed text and lands on the bubble", () => {
    // 640x120 bubble with 14px/10px padding; input text sits at (300, 640), 600x22.
    const geometry = computeSendFlightGeometry(
      { left: 300, top: 640, width: 600, height: 22 },
      { left: 420, top: 240, width: 640, height: 120 },
      { left: 14, top: 10 },
      viewport
    );
    // Text origin (300,640) minus padding puts the card's content exactly on the input line.
    assert.equal(geometry.startLeft, 286);
    assert.equal(geometry.startTop, 630);
    assert.equal(geometry.dx, 420 - 286);
    assert.equal(geometry.dy, 240 - 630);
  });

  it("never lets a tall folded message start off-screen", () => {
    const geometry = computeSendFlightGeometry(
      { left: 300, top: 780, width: 600, height: 22 },
      { left: 120, top: 30, width: 640, height: 360 },
      { left: 14, top: 10 },
      viewport
    );
    // 360px tall card cannot start below 800-360-8 = 432.
    assert.equal(geometry.startTop, 432);
    assert.ok(geometry.startLeft >= 8);
    assert.ok(geometry.startLeft + 640 <= viewport.width - 8);
  });

  it("keeps the flight short enough to feel instant", () => {
    assert.ok(SEND_FLIGHT_DURATION_MS > 180 && SEND_FLIGHT_DURATION_MS <= 360);
  });

  it("bows the guide ribbon upward and still lands exactly on the bubble", () => {
    const startX = 286;
    const startY = 630;
    const endX = 420;
    const endY = 240;
    const arch = computeSendFlightArch(endX - startX, endY - startY);
    assert.ok(arch > 20 && arch <= 84);
    const control = computeSendFlightControlPoint(startX, startY, endX, endY, arch);
    const mid = sendFlightCurvePoint(startX, startY, control, endX, endY, 0.5);
    // The midpoint rises above the straight chord so the ribbon gives the card a swept glide.
    assert.ok(mid.y < (startY + endY) / 2);
    assert.ok(mid.x < (startX + endX) / 2);
    const landed = sendFlightCurvePoint(startX, startY, control, endX, endY, 1);
    assert.ok(Math.abs(landed.x - endX) < 1e-6);
    assert.ok(Math.abs(landed.y - endY) < 1e-6);
    assert.equal(computeSendFlightArch(0, 0), 0);
  });
});

describe("background job notice", () => {
  const job = {
    jobId: "bash-1",
    sessionId: "s1",
    runId: "r1",
    agentName: null,
    command: "pnpm build",
    cwd: "/w",
    status: "succeeded" as const,
    elapsedMs: 42_000,
    exitCode: 0,
    notifyOnComplete: true,
  };

  it("uses the same wrapper the runner injects so the model sees one shape", () => {
    const notice = formatBackgroundJobNotice(job, "done\n", false);
    assert.ok(notice.startsWith('<background_job_completed job_id="bash-1" status="succeeded" exit_code="0">'));
    assert.ok(notice.endsWith("</background_job_completed>"));
    assert.ok(notice.includes("Command: pnpm build"));
    assert.ok(notice.includes("Duration: 42s"));
    assert.ok(notice.includes("done"));
  });

  it("marks truncation without inventing an exit code", () => {
    const notice = formatBackgroundJobNotice(
      { ...job, status: "timed_out", exitCode: null },
      "partial",
      true
    );
    assert.ok(notice.includes('status="timed_out"'));
    assert.ok(!notice.includes("exit_code="));
    assert.ok(notice.includes("[Only recent output is retained.]"));
    // `timed_out` is a real terminal state, so no "ended unexpectedly" note is added.
    assert.ok(!notice.includes("ended with status"));
    assert.equal(isTerminalJobStatus("timed_out"), true);
    assert.equal(isTerminalJobStatus("cancelled"), true);
    assert.equal(isTerminalJobStatus("running"), false);
  });
});

describe("wait signal", () => {
  it("flags only the current silent wait, never the age of the whole run", () => {
    // A fresh turn after minutes of tool work must not read as unresponsive.
    assert.equal(isWaitOvertime(1_500, 60_000), false);
    assert.equal(isWaitOvertime(9_900, 4_200), false);
    assert.equal(isWaitOvertime(10_100, 4_200), true);
    // A slow provider raises the bar instead of flagging every normal wait.
    assert.equal(waitOvertimeThreshold(4_200), 10_000);
    assert.equal(waitOvertimeThreshold(20_000), 40_000);
    assert.equal(isWaitOvertime(12_000, 20_000), false);
  });

  it("stays quiet while a tool, approval, retry, or local command is the blocker", () => {
    const base = {
      visible: true,
      waitingForModel: true,
      hasRunningTool: false,
      hasVisibleOutput: false,
    };
    assert.equal(isSilentModelWait(base), true);
    // Executing a tool is activity even though `streaming.parts` is empty then.
    assert.equal(isSilentModelWait({ ...base, hasRunningTool: true }), false);
    assert.equal(isSilentModelWait({ ...base, hasVisibleOutput: true }), false);
    assert.equal(isSilentModelWait({ ...base, visible: false }), false);
    assert.equal(isSilentModelWait({ ...base, waitingForModel: false }), false);
    // A run parked on background shell jobs / subagents is working, not stalled.
    assert.equal(isSilentModelWait({ ...base, waitingOnBackgroundWork: true }), false);
    for (const blocker of [
      { compacting: true },
      { retrying: true },
      { inlineBash: true },
      { pendingApproval: true },
      { pendingPlanReview: true },
      { pendingQuestion: true },
    ]) {
      assert.equal(
        isSilentModelWait({ ...base, ...blocker }),
        false,
        `must not flag ${Object.keys(blocker)[0]} as an unresponsive model`
      );
    }
  });

  it("learns latency without letting outliers or tool hand-offs skew it", () => {
    assert.equal(blendWaitSample(4_200, 10_000), 5_940);
    // A three-minute outlier is clamped to the 25s ceiling.
    assert.equal(blendWaitSample(1_000, 180_000), 8_200);
    // Sub-second samples are clamped to the floor rather than collapsing the baseline.
    assert.equal(blendWaitSample(1_000, 100), 940);
  });
});

describe("chatTurns", () => {
  it("shows steering immediately after the active turn and promotes it once by queue ID", () => {
    const first = { id: "s1", mode: "steer" as const, text: "同一段话", createdAt: 42, images: [{ data: "AQ==", mimeType: "image/png" }] };
    const second = { ...first, id: "s2" };
    const pending = [first, second, { ...first, id: "q1", mode: "followUp" as const }];
    const current = queuedEntry({ ...first, id: "original" });
    const turns = groupEntriesIntoTurns([current]);
    const shown = withSteeringTurns(turns, pending);
    assert.deepEqual(shown.map((turn) => turn.id), ["original", "s1", "s2"]);
    assert.equal(shown[0], turns[0]);
    assert.equal(turns.length, 1);
    const preview = shown[1].entries[0];
    assert.ok(preview.kind === "message" && preview.message.role === "user");
    assert.deepEqual(preview.message.content[1], { type: "image", data: "AQ==", mimeType: "image/png" });
    const saved = groupEntriesIntoTurns([current, queuedEntry({ ...first, text: "已入库" })]);
    const promoted = withSteeringTurns(saved, pending);
    assert.equal(promoted[1], saved[1]);
    assert.deepEqual(promoted.map((turn) => turn.id), ["original", "s1", "s2"]);
    assert.equal(withSteeringTurns(saved, [first]), saved);
    assert.equal(withSteeringTurns(turns, []), turns);
  });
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

  it("offers retry only for the unanswered prompt at the end of the active branch", () => {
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

    assert.equal(lastRetryablePromptEntry([]), null);
    const prompt = user("u1", "failed run");
    assert.equal(lastRetryablePromptEntry([prompt])?.id, "u1");
    // A persisted reply means the turn finished: retrying would duplicate the prompt.
    assert.equal(lastRetryablePromptEntry([prompt, assistant("a1")]), null);
    const partial = assistant("partial");
    partial.message.stopReason = "error";
    const call = assistant("read");
    call.message.content = [{ type: "toolCall", id: "t1", name: "read", arguments: {} }];
    const result = { ...call, id: "result", message: { role: "toolResult", toolCallId: "t1" } };
    assert.equal(lastRetryablePromptEntry([prompt, partial])?.id, "u1");
    assert.equal(lastRetryablePromptEntry([prompt, call, result])?.id, "u1");
    assert.equal(lastRetryablePromptEntry([prompt, call, result, partial])?.id, "u1");
    assert.equal(lastRetryablePromptEntry([prompt, call, result, assistant("done")]), null);
    assert.equal(lastRetryablePromptEntry([prompt, call]), null);
    assert.equal(lastRetryablePromptEntry([prompt, result]), null);
    assert.equal(lastRetryablePromptEntry([user("pending-1", "not saved")]), null);
    // Subagent notices are not user turns.
    assert.equal(
      lastRetryablePromptEntry([
        prompt,
        user("sub1", "subagent finished", { kind: "subagentSettled" }),
      ])?.id,
      "u1"
    );
    // Later prompts supersede earlier ones.
    assert.equal(lastRetryablePromptEntry([prompt, user("u2", "next")])?.id, "u2");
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

  it("ignores code_refactor previews and merges per-file writes with rewind limits", () => {
    const result = (id: string, details: Record<string, unknown>, isError = false) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: {
          role: "toolResult",
          toolCallId: `c-${id}`,
          toolName: "code_refactor",
          content: [{ type: "text", text: "ok" }],
          isError,
          details,
          timestamp: 3,
        },
      }) as any;
    const edit = (id: string, details: Record<string, unknown>) =>
      ({
        kind: "message",
        id,
        timestamp: new Date().toISOString(),
        message: {
          role: "toolResult",
          toolCallId: `c-${id}`,
          toolName: "edit",
          content: [{ type: "text", text: "ok" }],
          isError: false,
          details,
          timestamp: 3,
        },
      }) as any;
    const file = (path: string, fileRewindId?: string, addedLines = 1, removedLines = 0) => ({
      path,
      ...(fileRewindId !== undefined ? { fileRewindId } : {}),
      addedLines,
      removedLines,
      hunks: [],
      diff: "",
    });
    const hunk = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [] };

    // 预览和影响查询不改文件，不计入差异，也不参与回退。
    assert.equal(
      summarizeTurnDiff([
        result("preview", { fileUnchanged: true, path: "src/a.ts", addedLines: 5, removedLines: 2, hunks: [hunk], diff: "" }),
      ]),
      null
    );
    assert.equal(
      summarizeTurnDiff([result("failed", { files: [file("src/a.ts", "rw")] }, true)]),
      null
    );

    const summary = summarizeTurnDiff([
      result("cr1", {
        files: [
          { ...file("src\\a.ts", "rw1", 4, 1), hunks: [hunk], diff: "" },
          file("src\\b.ts", "rw2", 3, 2),
          { ...file("SRC\\A.TS", "rw3", 2, 1), recordedPath: "src\\a.ts" },
        ],
      }),
      edit("e1", { path: "src\\a.ts", fileRewindId: "rw4", addedLines: 1, removedLines: 1, hunks: [] }),
    ]);
    assert.deepEqual(summary, {
      fileCount: 2,
      addedLines: 10,
      removedLines: 5,
      files: [
        {
          path: "src\\a.ts",
          addedLines: 7,
          removedLines: 3,
          edits: [
            { id: "cr1", tool: "code_refactor", hunks: [hunk] },
            { id: "cr1", tool: "code_refactor", hunks: [] },
            { id: "e1", tool: "edit", hunks: [] },
          ],
        },
        {
          path: "src\\b.ts",
          addedLines: 3,
          removedLines: 2,
          edits: [{ id: "cr1", tool: "code_refactor", hunks: [] }],
        },
      ],
      commands: [],
      canRewind: true,
    });

    assert.equal(summarizeTurnDiff([result("one", { files: [file("src\\a.ts", "rw")] }), edit("e", { path: "src\\b.ts", fileRewindId: "rw2", addedLines: 1, removedLines: 0 })])?.canRewind, true);
    assert.equal(summarizeTurnDiff([result("missing-id", { files: [file("src\\a.ts", "rw"), file("src\\b.ts")] })])?.canRewind, false);
    assert.equal(summarizeTurnDiff([result("no-files", { path: "src\\a.ts" }), edit("e", { path: "src\\a.ts", fileRewindId: "rw", addedLines: 1, removedLines: 0 })])?.canRewind, false);
    assert.equal(summarizeTurnDiff([result("empty-files", { files: [] }), edit("e", { path: "src\\a.ts", fileRewindId: "rw", addedLines: 1, removedLines: 0 })])?.canRewind, false);
    const corruptedFile = file("src\\c.ts", "rw-c");
    delete (corruptedFile as Record<string, unknown>).fileRewindId;
    assert.equal(summarizeTurnDiff([result("corrupted", { files: [null, "bad", corruptedFile] })])?.canRewind, false);
    assert.equal(summarizeTurnDiff([result("blank-id", { files: [file("src\\d.ts", "   ")] })])?.canRewind, false);
    assert.equal(summarizeTurnDiff([result("bad-path", { files: [{ ...file("src\\e.ts", "rw-e"), path: " " }] })])?.canRewind, false);
    const ids = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => file(`src/${prefix}${index}.ts`, `rw-${prefix}${index}`));
    assert.equal(summarizeTurnDiff([result("cap32", { files: ids(32, "a") })])?.canRewind, true);
    assert.equal(summarizeTurnDiff([result("cap33", { files: ids(33, "a") })])?.canRewind, false);
    assert.equal(summarizeTurnDiff([result("part1", { files: ids(20, "a") }), result("part2", { files: ids(13, "b") })])?.canRewind, false);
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
  it("formats token counts in K, M, and B", () => {
    assert.equal(formatContextTokens(128), "128");
    assert.equal(formatContextTokens(42_080), "42.1K");
    assert.equal(formatContextTokens(1_500_000), "1.5M");
    assert.equal(formatContextTokens(1_200_000_000), "1.2B");
  });

  it("formats byte sizes in B, KiB, and MiB", () => {
    assert.equal(formatByteSize(512), "512 B");
    assert.equal(formatByteSize(2048), "2.0 KiB");
    assert.equal(formatByteSize(20 * 1024), "20 KiB");
    assert.equal(formatByteSize(4 * 1024 * 1024), "4.0 MiB");
    assert.equal(formatByteSize(500 * 1024 * 1024), "500 MiB");
  });

  it("uses the selected model window without changing session usage", () => {
    const snapshot = { estimatedTokens: 5_700, contextWindow: 500_000, usageRatio: 0.0114,
      compactionCount: 1, systemPromptTokens: 2_600, toolsTokens: 3_100, messagesTokens: 0 };
    const stats = withModelContextWindow(snapshot, 272_000);
    assert.deepEqual(stats, { ...snapshot, contextWindow: 272_000, usageRatio: 5_700 / 272_000 });
    assert.equal(getContextBreakdown(stats).freeTokens, 266_300);
    for (const window of [undefined, 0, NaN, 500_000]) {
      assert.equal(withModelContextWindow(snapshot, window), snapshot);
    }
  });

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

  it("computes exact SVG ring arc geometry for empty, partial, and full states", () => {
    assert.deepEqual(describeRingArc(0, 24, 24, 18), { kind: "empty" });
    assert.deepEqual(describeRingArc(Number.NaN, 24, 24, 18), { kind: "empty" });
    assert.deepEqual(describeRingArc(0.996, 24, 24, 18), { kind: "full" });
    const quarter = describeRingArc(0.25, 24, 24, 18);
    assert.equal(quarter.kind, "arc");
    if (quarter.kind === "arc") {
      assert.equal(quarter.path, "M 24.000 6.000 A 18 18 0 0 1 42.000 24.000");
    }
    const threeQuarters = describeRingArc(0.75, 24, 24, 18);
    assert.equal(threeQuarters.kind, "arc");
    if (threeQuarters.kind === "arc") {
      assert.equal(threeQuarters.path, "M 24.000 6.000 A 18 18 0 1 1 6.000 24.000");
    }
  });
});

describe("agentHelpers", () => {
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
    assert.equal(formatToolDuration(0), "0ms");
    assert.equal(formatToolDuration(200), "200ms");
    assert.equal(formatToolDuration(999.6), "1s");
    assert.equal(formatToolDuration(1000), "1s");
    assert.equal(formatToolDuration(1520), "1.5s");
    assert.equal(formatToolDuration(22_796), "22.8s");
    assert.equal(formatToolDuration(59_980), "1m");
    assert.equal(formatToolDuration(60_000), "1m");
    assert.equal(formatToolDuration(82_000), "1m 22s");
    assert.equal(formatToolDuration(3_600_000), "1h");
    assert.equal(formatToolDuration(3_900_000), "1h 5m");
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

    // Pointer hit-testing resolves before/after across gaps and skips no-op adjacent edges.
    const rects = [
      { wsKey: "a", top: 100, bottom: 130 },
      { wsKey: "b", top: 142, bottom: 172 },
      { wsKey: "c", top: 184, bottom: 214 },
    ];
    assert.deepEqual(resolveWorkspaceDropTarget(105, rects, "c"), { wsKey: "a", edge: "before" });
    assert.deepEqual(resolveWorkspaceDropTarget(210, rects, "a"), { wsKey: "c", edge: "after" });
    assert.equal(resolveWorkspaceDropTarget(125, rects, "a"), null);
    assert.equal(resolveWorkspaceDropTarget(145, rects, "a"), null);
  });

  it("normalizes Windows and POSIX workspace paths consistently", () => {
    assert.equal(
      normalizeWorkspacePathKey("E:\\PRAgent///"),
      normalizeWorkspacePathKey("e:/pragent/")
    );
    assert.equal(normalizeWorkspacePathKey("/home/user/repo///"), "/home/user/repo");
  });

  it("extracts partial path and command fields from incomplete streaming tool JSON", () => {
    const partialEdit = '{"file_path": "internal/service/sms.go", "old_string": "line1\\nline2';
    assert.deepEqual(extractPartialToolArgs(partialEdit), {
      file_path: "internal/service/sms.go",
      old_string: "line1\nline2",
    });

    const partialBash = '{"command": "cargo test --lib", "timeoutMs": 5';
    assert.deepEqual(extractPartialToolArgs(partialBash), {
      command: "cargo test --lib",
    });

    assert.deepEqual(extractPartialToolArgs('{"path": "unterminated'), {});

    // File bodies stream as unterminated strings so line counters can tick up early.
    const partialWrite =
      '{"file_path": "src/a.ts", "content": "export const a = 1;\\nconsole.log(a);\\nexport';
    assert.deepEqual(extractPartialToolArgs(partialWrite), {
      file_path: "src/a.ts",
      content: "export const a = 1;\nconsole.log(a);\nexport",
    });
    // A trailing partial escape must not corrupt the decoded tail.
    assert.deepEqual(extractPartialToolArgs('{"content": "a\\n\\u00'), {
      content: "a\n",
    });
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

  it("limits auto and fallback session titles to 10 Chinese / 20 English characters", () => {
    assert.equal(
      truncateSessionTitle("修复会话标题生成规则长度限制过长的标题"),
      "修复会话标题生成规则"
    );
    assert.equal(truncateSessionTitle("请帮我审查一下"), "请帮我审查一下");
    assert.equal(
      truncateSessionTitle("Fix session title generation length limit now"),
      "Fix session title"
    );
    assert.equal(truncateSessionTitle("Fix session title"), "Fix session title");
    assert.equal(
      truncateSessionTitle("修复 formatDuration 解析问题"),
      "修复 formatDuration"
    );
    // Surrogate pairs never split and fallback derives from the first user prompt.
    assert.equal(
      truncateSessionTitle("测试" + "😀".repeat(12)),
      "测试" + "😀".repeat(8)
    );
    assert.equal(
      deriveFallbackSessionTitle([
        {
          kind: "message",
          message: {
            role: "user",
            content: [{ type: "text", text: "请帮我分析一下这个代码错误的具体原因和修复方案" }],
          },
        },
      ]),
      "请帮我分析一下这个代"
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
    const invoked = ["src/lib/tauri.ts", "src/lib/plugins.ts"].flatMap((file) => {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      return [...source.matchAll(/invoke(?:<[^>]+>)?\(\s*"([a-zA-Z0-9_]+)"/g)].map((match) => match[1]);
    });
    const libRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/lib.rs"), "utf8");
    assert.ok(invoked.length >= 25, `Expected >=25 IPC invocations, found ${invoked.length}`);

    for (const cmd of invoked) {
      const fnPattern = new RegExp(`commands::[a-zA-Z0-9_]+::${cmd}\\b`);
      assert.match(libRs, fnPattern, `IPC command "${cmd}" is not registered in lib.rs`);
    }
  });

  it("keeps production CSP off localhost and limits Tauri capabilities", () => {
    const conf = JSON.parse(
      fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8")
    );
    const csp = String(conf.app.security.csp);
    assert.equal(csp.includes("ws://localhost"), false);
    assert.equal(csp.includes("http://localhost:*"), false);
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
    const devCsp = String(conf.app.security.devCsp);
    assert.ok(devCsp.includes("ws://localhost:*"));

    const capabilities = JSON.parse(
      fs.readFileSync(path.join(ROOT, "src-tauri/capabilities/default.json"), "utf8")
    );
    const permissions = JSON.stringify(capabilities.permissions);
    for (const forbidden of [
      "updater:default",
      "process:default",
      "opener:default",
      "dialog:default",
      "clipboard-manager:default",
      "notification:default",
    ]) {
      assert.equal(permissions.includes(`\"${forbidden}\"`), false, forbidden);
    }
    const opener = capabilities.permissions.find(
      (permission: unknown) =>
        typeof permission === "object" &&
        permission !== null &&
        (permission as { identifier?: string }).identifier === "opener:allow-open-url"
    ) as { allow?: Array<{ url: string }> } | undefined;
    assert.ok(opener?.allow);
    assert.deepEqual(
      opener.allow.map((entry) => entry.url),
      ["mailto:*", "tel:*", "http://*", "https://*", "vscode://file/*"]
    );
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

describe("motion timing", () => {
  it("keeps CSS, message flight and streaming glide durations in sync", () => {
    const css = fs.readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
    for (const [name, value] of Object.entries({
      fast: durations.press, snap: durations.fast, base: durations.standard,
      layout: durations.layout, panel: durations.panel, page: durations.page,
    })) assert.ok(css.includes(`--ui-dur-${name}: ${value}ms;`));
    assert.equal(SLIDE_MAX_MS, durations.layout);
    assert.equal(SEND_FLIGHT_DURATION_MS, durations.page);
  });

  it("keeps streamed glyphs intact and converges across refresh rates and a delayed frame", () => {
    const text = "流式阅读😀".repeat(32);
    for (const hz of [60, 90, 120, 144, 165, 240]) {
      for (const paced of [false, true]) {
        let elapsed = 0;
        let visible = 0;
        let carry = 0;
        while (visible < text.length && elapsed < 400) {
          const dt = 1000 / hz;
          elapsed += dt;
          const step = advanceSmoothCursor(visible, text, dt, carry, elapsed, paced);
          assert.ok(step.nextLen >= visible && step.nextLen <= text.length);
          assert.ok(!text.slice(0, step.nextLen).endsWith("😀".charAt(0)));
          visible = step.nextLen;
          carry = step.nextCarry;
        }
        assert.equal(visible, text.length);
        assert.ok(elapsed <= 200 + 2 * (1000 / hz), `${hz}Hz, paced=${paced}, took ${elapsed}ms`);
      }
      const early = slideOffsetAt(90, 1000 / hz, durations.layout);
      assert.ok(early > 0 && early < 90);
      assert.equal(slideOffsetAt(90, durations.layout, durations.layout), 0);
    }
    assert.equal(advanceSmoothCursor(0, text, 1200, 0, 1200).nextLen, text.length);
  });
});

describe("streamSmoothing", () => {
  it("paces burst backlogs smoothly without overshooting or stalling on high refresh frames", () => {
    const target = "a".repeat(200);
    const step1 = advanceSmoothCursor(0, target, 16, 0);
    assert.ok(step1.nextLen > 0 && step1.nextLen < target.length);

    // Small tail at 120Hz (8ms) is shown immediately instead of stalling on fractional carries.
    const smallTail = advanceSmoothCursor(199, target, 8, 0);
    assert.equal(smallTail.nextLen, 200);
  });

  it("shows ordinary model deltas immediately and only smooths whole bursts", () => {
    const target = "流式输出很快".repeat(20);
    for (const backlog of [1, 4, 9, 16]) {
      const step = advanceSmoothCursor(target.length - backlog, target, 16, 0.4, 0, true);
      assert.equal(step.nextLen, target.length);
      assert.equal(step.nextCarry, 0);
    }
    const burst = advanceSmoothCursor(0, "x".repeat(600), 16, 0, 0, true);
    assert.ok(burst.nextLen > 0 && burst.nextLen <= 16);
  });

  it("spreads rapid bursts across frames and respects line and surrogate boundaries", () => {
    const target = "高速输出😀".repeat(400);
    for (const dt of [6, 16, 33, 90]) {
      const step = advanceSmoothCursor(0, target, dt, 0, 0, true);
      assert.ok(step.nextLen > 0 && step.nextLen <= 16);
      assert.doesNotMatch(target.slice(0, step.nextLen), /[\uD800-\uDBFF]$/);
    }
    const lines = "首行\n下一行\n".repeat(30);
    assert.ok(advanceSmoothCursor(0, lines, 48, 0, 0, true).nextLen <= 16);
    const emoji = "文".repeat(23) + "😀" + "字".repeat(200);
    const ontoSurrogate = advanceSmoothCursor(0, emoji, 48, 0, 0, true);
    assert.ok(ontoSurrogate.nextLen <= 16);
    assert.doesNotMatch(emoji.slice(0, ontoSurrogate.nextLen), /[\uD800-\uDBFF]$/);
    // The default pacing remains available to the other palettes.
    assert.ok(advanceSmoothCursor(0, target, 16, 0).nextLen > 40);
  });

  it("drains a normal burst in 200 ms and never dumps a large backlog at the deadline", () => {
    for (const size of [192, 2400]) {
      const target = "字".repeat(size);
      let len = 0;
      let carry = 0;
      for (let elapsed = 16; elapsed <= 768 && len < size; elapsed += 16) {
        const step = advanceSmoothCursor(len, target, 16, carry, elapsed, true);
        const delta = step.nextLen - len;
        assert.ok(delta > 0 && delta <= (elapsed <= 208 ? 40 : 120));
        if (size - len <= 320) assert.ok(delta <= 44);
        len = step.nextLen;
        carry = step.nextCarry;
        if (elapsed === 208 && size === 192) assert.equal(len, size);
      }
      assert.equal(len, size);
    }
  });

  it("catches up within 200 ms of the last burst without skipping the paced frames", () => {
    const target = "连续输出😀".repeat(400);
    for (const dt of [8, 16, 32, 48]) {
      let len = 0;
      let carry = 0;
      for (let elapsed = dt; elapsed < 200 + dt; elapsed += dt) {
        const step = advanceSmoothCursor(len, target, dt, carry, elapsed);
        if (elapsed === dt) assert.ok(step.nextLen > 0 && step.nextLen < target.length);
        assert.ok(step.nextLen >= len && step.nextLen <= target.length);
        assert.doesNotMatch(target.slice(0, step.nextLen), /[\uD800-\uDBFF]$/);
        len = step.nextLen;
        carry = step.nextCarry;
      }
      assert.equal(len, target.length);
    }
  });

  it("never splits UTF-16 surrogate pairs mid-character", () => {
    // 4-byte emoji occupies indices 2 and 3 (high + low surrogate).
    const target = "hi😀there";
    const step = advanceSmoothCursor(0, target, 4, 0.7);
    assert.notEqual(step.nextLen, 3);
  });

  it("stretches pacing for sparse ~500ms bursts and quickly drops back on rapid arrivals", () => {
    // Idle pauses reset cadence; sparse arrivals converge; rapid arrivals snap below threshold.
    assert.equal(updateBurstCadenceMs(500, 2500), null);
    const sparse = updateBurstCadenceMs(null, 500);
    assert.equal(sparse, 500);
    const horizon = sparseBurstHorizonMs(sparse);
    assert.ok(horizon !== undefined && horizon >= 350 && horizon <= 400);

    const spedUp = updateBurstCadenceMs(sparse, 80)!;
    assert.ok(spedUp < 260);
    assert.equal(sparseBurstHorizonMs(spedUp), undefined);

    // 100-char burst on a ~390ms horizon spreads steadily instead of draining in ~90ms.
    const target = "流".repeat(100);
    for (const paceBursts of [false, true]) {
      let len = 0;
      let carry = 0;
      let frames = 0;
      let elapsed = 0;
      while (len < target.length && elapsed < 500) {
        elapsed += 16;
        const step = advanceSmoothCursor(len, target, 16, carry, elapsed, paceBursts, horizon);
        assert.ok(step.nextLen >= len && step.nextLen <= target.length);
        len = step.nextLen;
        carry = step.nextCarry;
        frames++;
      }
      assert.equal(len, target.length);
      assert.ok(frames >= 16, `paceBursts=${paceBursts} drained too fast in ${frames} frames`);
      assert.ok(elapsed <= 450, `paceBursts=${paceBursts} dragged to ${elapsed}ms`);
    }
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

  it("keeps small streamed chunks at safe paragraph boundaries", () => {
    const prefix = "段落".repeat(160) + "\n\n";
    const doc = prefix + "正文".repeat(180);
    assert.deepEqual(splitStreamingMarkdownBlocks(doc), { settled: [], tail: doc });
    assert.deepEqual(splitStreamingMarkdownBlocks(prefix + "正", 320), { settled: [prefix], tail: "正" });
    assert.deepEqual(splitStreamingMarkdownBlocks(doc, 320), { settled: [prefix], tail: doc.slice(prefix.length) });
    for (const source of ["```ts\n" + doc, "$$\n" + doc, doc + "\n\n[id]: https://example.com"]) {
      assert.deepEqual(splitStreamingMarkdownBlocks(source, 320), { settled: [], tail: source });
    }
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

describe("custom provider IDs", () => {
  it("generates timestamp-based IDs and avoids collisions", () => {
    assert.equal(generateProviderId({}, 1234), "custom-1234");
    assert.equal(generateProviderId({ "custom-1234": {} }, 1234), "custom-1234-1");
    assert.equal(
      generateProviderId({ "custom-1234": {}, "custom-1234-1": {} }, 1234),
      "custom-1234-2",
    );
  });

  it("uses configured names or the API host instead of legacy IDs", () => {
    assert.equal(getProviderDisplayName({ id: "legacy-key", name: "legacy-key", baseUrl: "https://api.example.com/v1" }), "api.example.com");
    assert.equal(getProviderDisplayName({ id: "new-key", name: "Visible Name", baseUrl: "https://api.example.com/v1" }), "Visible Name");
    assert.equal(getProviderDisplayName({ id: "legacy-key", name: "legacy-key", baseUrl: "invalid" }), "legacy-key");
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

  it("distinguishes browser-openable files from source files", () => {
    assert.equal(isBrowserOpenableFile("docs/report.html"), true);
    assert.equal(isBrowserOpenableFile("docs/theme.css"), true);
    assert.equal(isBrowserOpenableFile("docs/note.md"), true);
    assert.equal(isBrowserOpenableFile("preview.png"), true);
    assert.equal(isBrowserOpenableFile("report.pdf"), true);
    assert.equal(isBrowserOpenableFile("src/components/chat/Composer.tsx"), false);
    assert.equal(isBrowserOpenableFile("src/main.rs"), false);
    assert.equal(isBrowserOpenableFile("Dockerfile"), false);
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

describe("localFileLinks", () => {
  it("resolves relative, absolute, file URL, and line-suffixed hrefs to absolute paths", () => {
    assert.equal(
      resolveLocalFileAbsolutePath("docs/report.html#L10-L20", "/home/demo/project"),
      "/home/demo/project/docs/report.html"
    );
    assert.equal(
      resolveLocalFileAbsolutePath("./docs/../docs/guide.md", String.raw`E:\demo\project`),
      String.raw`E:\demo\project\docs\guide.md`
    );
    assert.equal(
      resolveLocalFileAbsolutePath("file:///E:/demo/project/report.html", "/ignored"),
      String.raw`E:\demo\project\report.html`
    );
    assert.equal(
      resolveLocalFileAbsolutePath("file://nas/share/a.html", null),
      String.raw`\\nas\share\a.html`
    );
    assert.equal(resolveLocalFileAbsolutePath("docs/note.md", null), null);
  });

  it("resolves localized Downloads folder aliases to the user Downloads directory", () => {
    assert.equal(
      resolveDownloadsFolderRelativePath("下载\\TelBot-首次登录密码.txt"),
      "TelBot-首次登录密码.txt"
    );
    assert.equal(
      resolveDownloadsFolderRelativePath("Downloads/sub/report.html#L3"),
      "sub/report.html"
    );
    assert.equal(resolveDownloadsFolderRelativePath("./下载/note.txt"), "note.txt");
    assert.equal(resolveDownloadsFolderRelativePath("docs/下载/note.txt"), null);
    assert.equal(resolveDownloadsFolderRelativePath("D:\\下载\\note.txt"), null);
    assert.equal(resolveDownloadsFolderRelativePath("file:///C:/Users/demo/Downloads/note.txt"), null);
    assert.equal(
      resolveLocalFileAbsolutePath(
        "下载\\TelBot-首次登录密码.txt",
        String.raw`E:\demo\project`,
        "C:/Users/demo/Downloads"
      ),
      String.raw`C:\Users\demo\Downloads\TelBot-首次登录密码.txt`
    );
    assert.equal(
      resolveLocalFileAbsolutePath("Downloads/sub/report.html#L3", "/home/demo/project", "/home/demo/Downloads"),
      "/home/demo/Downloads/sub/report.html"
    );
    assert.equal(resolveLocalFileAbsolutePath("docs/note.md", null, "C:/Users/demo/Downloads"), null);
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

    const sampleReport = {
      today: "2026-11-28",
      totalTokens: 700,
      totalInputTokens: 540,
      totalOutputTokens: 160,
      totalCacheReadTokens: 324,
      totalCacheWriteTokens: 20,
      totalCostUsd: 0.35,
      totalSessions: 2,
      totalTurns: 7,
      activeDays: 1,
      daily: [],
      modelDaily: [
        { date: "2026-11-28", modelKey: "m1", modelId: "m1", modelName: "Model One", totalTokens: 200, costUsd: 0.2 },
        { date: "2026-11-28", modelKey: "m2", modelId: "m2", modelName: "m2", totalTokens: 100, costUsd: 0.1 },
        { date: "2026-11-28", modelKey: "m3", modelId: "m3", modelName: "Model Three", totalTokens: 50, costUsd: 0.05 },
      ],
      models: [
        { modelKey: "m1", modelId: "m1", modelName: "Model One", totalTokens: 200, inputTokens: 150, outputTokens: 50, cacheReadTokens: 120, cacheWriteTokens: 0, costUsd: 0.2, turns: 2 },
        { modelKey: "m2", modelId: "m2", modelName: "m2", totalTokens: 100, inputTokens: 80, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.1, turns: 5 },
        { modelKey: "m3", modelId: "m3", modelName: "Model Three", totalTokens: 50, inputTokens: 40, outputTokens: 10, cacheReadTokens: 20, cacheWriteTokens: 0, costUsd: 0.05, turns: 1 },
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
    };
    const chart = buildModelChartData(
      sampleReport,
      "month",
      "zh-CN",
      2,
      (count) => `其他模型 (${count})`
    );
    assert.equal(chart.series.length, 3);
    assert.equal(chart.series[0].label, "m1");
    assert.equal(chart.series[0].displayName, "Model One");
    assert.equal(chart.series[1].displayName, undefined);
    assert.equal(chart.series[2].key, "__other__");
    assert.equal(chart.series[2].label, "其他模型 (1)");
    assert.equal(chart.windowTotalTokens, 350);

    const rowsByTurns = buildUsageModelRows(
      sampleReport,
      chart.seriesColorByKey,
      new Set(["m1", "m2"]),
      "turns"
    );
    assert.equal(rowsByTurns[0].modelId, "m2");
    assert.equal(rowsByTurns[1].modelId, "m1");
    assert.equal(rowsByTurns[1].cacheHitRate, 80);
    assert.equal(rowsByTurns[2].seriesKey, "__other__");
    assert.equal(computeCacheHitRate(324, 540), 60);
    assert.equal(computeCacheHitRate(10, 0), null);
    assert.equal(computeNiceAxisCeiling(4_190_000_000, 100), 5_000_000_000);
    assert.equal(computeNiceAxisCeiling(0.01, 0.04), 0.04);
    assert.equal(formatUsageUsd(1216.25, "en"), "$1,216.25");
    assert.equal(formatUsageUsd(0.0123, "zh-CN"), "$0.0123");
    assert.equal(formatUsageUsd(0, "zh-CN"), "$0.00");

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

    const carbon = lookupBuiltinModelCost("gemini-4-carbon-preview");
    assert.ok(carbon);
    assert.equal(carbon.input, 4.0);
    assert.equal(carbon.output, 20.0);
    assert.equal(carbon.cacheRead, 0.2);
    const neon = lookupBuiltinModelCost("google/gemini-4-neon");
    assert.ok(neon);
    assert.equal(neon.input, 3.0);
    assert.equal(neon.output, 15.0);
    const hydrogen = lookupBuiltinModelCost("gemini-4-hydrogen");
    assert.ok(hydrogen);
    assert.equal(hydrogen.input, 1.5);
    assert.equal(hydrogen.cacheRead, 0.075);
    assert.equal(lookupBuiltinModelCost("gemini-4-argon")?.input, 4.0);
    assert.equal(lookupBuiltinModelCost("gemini-4-live")?.input, 0.75);
    assert.equal(lookupBuiltinModelCost("gemini-4-live-translate")?.input, 3.5);

    const minimaxM4 = lookupBuiltinModelCost("MiniMax-M4");
    assert.ok(minimaxM4);
    assert.equal(minimaxM4.input, 0.8);
    assert.equal(minimaxM4.output, 3.1);
    assert.equal(minimaxM4.cacheRead, 0.05);
    assert.equal(minimaxM4.cacheWrite, 0);

    const usd = calculateTokenCostUsd(
      { input: 1_000_000, output: 500_000, cacheRead: 1_000_000, cacheWrite: 0 },
      lookupBuiltinModelCost("deepseek-chat")!
    );
    assert.ok(Math.abs(usd - 0.518) < 1e-9);
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(0.01234), "$0.0123");
    assert.equal(formatUsd(1.5), "$1.50");

    // Relay, Bedrock region, `[1m]`, `@rev`, and tier-first Claude aliases
    assert.equal(lookupBuiltinModelCost("claude-sonnet-4-6[1m]")?.input, 3.0);
    assert.equal(lookupBuiltinModelCost("us.anthropic.claude-sonnet-4-6-v1:0")?.input, 3.0);
    assert.equal(lookupBuiltinModelCost("claude-4.5-sonnet")?.input, 3.0);
    assert.equal(lookupBuiltinModelCost("[vip]claude-sonnet-4-6@20250929")?.input, 3.0);
    assert.equal(lookupBuiltinModelCost("kimi-k2-turbo-preview")?.input, 0.6);
    assert.equal(lookupBuiltinModelCost("qwen3.5-plus")?.input, 0.4);
    assert.equal(lookupBuiltinModelCost("glm-4.7-flash")?.input, 0.01);

    // A dotted version bump is a new model version, not a variant: v4.1 Flash must
    // keep Flash rates instead of inheriting the much pricier `deepseek-v4` tier.
    const v41Flash = lookupBuiltinModelCost("magpie/deepseek-v4.1-flash");
    assert.ok(v41Flash);
    assert.equal(v41Flash.input, 0.3);
    assert.equal(v41Flash.output, 1.2);
    assert.equal(v41Flash.cacheRead, 0.006);
    assert.deepEqual(
      lookupBuiltinModelCost("deepseek-v4.1-flash-1017"),
      v41Flash
    );
    // An unknown dotted version keeps the family tier instead of inheriting a
    // shorter, pricier id (`deepseek-v4` is the Pro tier).
    assert.deepEqual(lookupBuiltinModelCost("deepseek-v4.2-flash"), v41Flash);
    assert.equal(lookupBuiltinModelCost("glm-5.4")?.input, 1.2);
    assert.equal(lookupBuiltinModelCost("gpt-6.2-sol")?.input, 2.0);
    const gpt63Astra = lookupBuiltinModelCost("gpt-6.3-astra");
    assert.ok(gpt63Astra);
    assert.equal(gpt63Astra.input, 8.0);
    assert.equal(gpt63Astra.output, 40.0);
    assert.equal(gpt63Astra.cacheRead, 0.4);
    assert.equal(gpt63Astra.cacheWrite, 0);
  });

  it("summarizes SessionPanel metrics with latest-turn cache hit rate and zero-cost fallback", () => {
    const entries = [
      {
        kind: "message" as const,
        id: "u1",
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 },
      },
      {
        kind: "message" as const,
        id: "a1",
        timestamp: "2026-12-01T00:00:01Z",
        message: {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "step 1" }],
          api: "anthropic-messages" as const,
          provider: "relay",
          model: "claude-sonnet-4-6[1m]",
          usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 },
          stopReason: "stop" as const,
          timestamp: 2,
        },
      },
      {
        kind: "message" as const,
        id: "u2",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "next" }], timestamp: 3 },
      },
      {
        kind: "message" as const,
        id: "a2",
        timestamp: "2026-12-01T00:00:03Z",
        message: {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "step 2" }],
          api: "anthropic-messages" as const,
          provider: "relay",
          model: "claude-sonnet-4-6[1m]",
          usage: { input: 200, output: 100, cacheRead: 800, cacheWrite: 0, totalTokens: 1100 },
          stopReason: "stop" as const,
          timestamp: 4,
        },
      },
    ];
    // Configured provider carries an all-zero ModelCost (e.g. default template); must fall back to built-in pricing.
    const providers = [
      {
        id: "relay",
        name: "Relay",
        baseUrl: "https://example.com",
        api: "anthropic-messages" as const,
        headers: {},
        isBuiltin: false,
        models: [
          {
            id: "claude-sonnet-4-6[1m]",
            name: "Claude Sonnet 4.6",
            provider: "relay",
            api: "anthropic-messages" as const,
            baseUrl: "https://example.com",
            reasoning: true,
            reasoningLevels: [],
            supportsImage: true,
            contextWindow: 1000000,
            maxTokens: 8192,
            headers: {},
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    ];
    const metrics = summarizeSessionPanelMetrics(entries, providers);
    assert.equal(metrics.turns, 2);
    assert.equal(metrics.steps, 2);
    assert.equal(metrics.totalTokens, 2200);
    // Latest request only: 800 / (200 + 800) = 80%, NOT cumulative 800 / 2000 = 40%.
    assert.equal(metrics.cachePct, 80);
    assert.ok(metrics.totalCostUsd > 0, `expected positive cost, got ${metrics.totalCostUsd}`);
  });

  it("summarizes ComposerMetricsBar speeds, latency, output mix, and session averages", () => {
    const entries = [
      {
        kind: "message" as const,
        id: "u1",
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 },
      },
      {
        kind: "message" as const,
        id: "a1",
        timestamp: "2026-12-01T00:00:04Z",
        message: {
          role: "assistant" as const,
          content: [
            { type: "thinking" as const, thinking: "a".repeat(40) },
            { type: "text" as const, text: "b".repeat(60) },
          ],
          api: "anthropic-messages" as const,
          provider: "relay",
          model: "claude-sonnet-4-6[1m]",
          usage: {
            input: 100,
            output: 200,
            cacheRead: 900,
            cacheWrite: 0,
            totalTokens: 1200,
            durationMs: 2500,
            ttftMs: 500,
          },
          stopReason: "stop" as const,
          timestamp: 2,
        },
      },
    ];
    const m = summarizeComposerMetrics(entries, undefined);
    assert.equal(m.turns, 1);
    assert.equal(m.steps, 1);
    assert.equal(m.assistantCalls, 1);
    assert.equal(m.streamTokPerSec, 80); // 200 个输出词元 / 2.5 秒总耗时
    assert.equal(m.latestTtftMs, 500);
    assert.equal(m.latestStreamMs, 2000);
    assert.equal(m.cachePct, 90);
    assert.equal(m.avgCachePct, 90);
    assert.equal(m.latestThinkingPct, 40);
    assert.equal(m.latestContentPct, 60);
  });

  it("aggregates session token usage while keeping the latest step separate", () => {
    const assistant = (id: string, usage: Record<string, number>) => ({
      kind: "message" as const,
      id,
      timestamp: "2026-12-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: "anthropic-messages" as const,
        provider: "mock",
        model: "mock-sonnet",
        usage: {
          totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
          ...usage,
        },
        stopReason: "stop" as const,
        timestamp: 1,
      },
    });
    const entries = [
      {
        kind: "message" as const,
        id: "u1",
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "hi" }], timestamp: 1 },
      },
      assistant("a1", { input: 100, output: 20, cacheRead: 900, cacheWrite: 50 }),
      assistant("a2", { input: 200, output: 30, cacheRead: 1100, cacheWrite: 0 }),
    ];
    const m = summarizeComposerMetrics(entries as any, undefined);
    assert.equal(m.totalInput, 2350);
    assert.equal(m.totalOutput, 50);
    assert.equal(m.totalCacheRead, 2000);
    assert.equal(m.totalCacheWrite, 50);
    assert.equal(m.totalTokens, 2400);
    assert.equal(m.avgCachePct, 86.96);
    assert.equal(m.latestInput, 200);
    assert.equal(m.latestOutput, 30);
    assert.equal(m.latestCacheRead, 1100);
    assert.equal(m.latestCacheWrite, 0);
  });

  it("matches sub2api output TPS with and without first-token timing", () => {
    const request = {
      kind: "message" as const,
      id: "a1",
      timestamp: "2026-12-01T00:00:31Z",
      message: {
        role: "assistant" as const,
        content: [{ type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a.png" } }],
        api: "openai-responses" as const,
        provider: "mock",
        model: "mock",
        usage: {
          input: 88701, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 89701,
          durationMs: 20000, ttftMs: 10000,
        },
        stopReason: "toolUse" as const,
        timestamp: 31000,
      },
    };
    const m = summarizeComposerMetrics([request], undefined);
    assert.equal(m.latestStreamMs, 10000);
    assert.equal(m.streamTokPerSec, 50);
    assert.equal(m.totalTokens, 89701);

    const untimed = {
      ...request,
      message: { ...request.message, usage: { ...request.message.usage, ttftMs: undefined } },
    };
    const withoutFirstToken = summarizeComposerMetrics([untimed], undefined);
    assert.equal(withoutFirstToken.streamTokPerSec, 50);
    assert.equal(withoutFirstToken.latestStreamMs, undefined);
    assert.equal(withoutFirstToken.latestTurnDurationMs, 20000);
  });

  it("weights session output TPS by full request durations and skips invalid samples", () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      kind: "message" as const,
      id: `a${i}`,
      timestamp: "2026-12-01T00:00:00Z",
      message: {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "x" }],
        api: "anthropic-messages" as const,
        provider: "mock",
        model: "mock-sonnet",
        usage: {
          input: 10,
          output: i + 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: i + 11,
          durationMs: i === 24 ? 2000 : 1000,
          ttftMs: i === 24 ? 1500 : 0,
        },
        stopReason: "stop" as const,
        timestamp: i + 1,
      },
    }));
    const m = summarizeComposerMetrics(entries, undefined);
    assert.equal(m.assistantCalls, 25);
    assert.equal(m.streamTokPerSec, 325 / 26);

    const sample = entries[0];
    const extra = [
      { totalTokens: 0, input: 0, output: 0 },
      { totalTokens: 10, output: 0 },
      { output: -1 },
      { output: NaN },
      { output: Infinity },
      { durationMs: undefined },
      { durationMs: 0 },
      { durationMs: -1 },
      { durationMs: NaN },
      { durationMs: Infinity },
    ].map((overrides, i) => ({
      ...sample,
      id: `extra${i}`,
      message: { ...sample.message, usage: { ...sample.message.usage, ...overrides } },
    }));
    assert.equal(summarizeComposerMetrics(extra, undefined).streamTokPerSec, undefined);
    assert.equal(summarizeComposerMetrics([...entries, ...extra], undefined).streamTokPerSec, 325 / 26);
  });

  it("counts one step per model request rather than per tool result", () => {
    const entries = [
      {
        kind: "message" as const,
        id: "u1",
        timestamp: "2026-12-01T00:00:00Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "run tools" }], timestamp: 1 },
      },
      {
        kind: "message" as const,
        id: "a1",
        timestamp: "2026-12-01T00:00:01Z",
        message: {
          role: "assistant" as const,
          content: [
            { type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a.ts" } },
            { type: "toolCall" as const, id: "c2", name: "read", arguments: { path: "b.ts" } },
          ],
          stopReason: "toolUse" as const,
          timestamp: 2,
        },
      },
      {
        kind: "message" as const,
        id: "t1",
        timestamp: "2026-12-01T00:00:02Z",
        message: { role: "toolResult" as const, toolCallId: "c1", toolName: "read", content: [{ type: "text" as const, text: "a" }], isError: false, timestamp: 3 },
      },
      {
        kind: "message" as const,
        id: "t2",
        timestamp: "2026-12-01T00:00:03Z",
        message: { role: "toolResult" as const, toolCallId: "c2", toolName: "read", content: [{ type: "text" as const, text: "b" }], isError: false, timestamp: 4 },
      },
      {
        kind: "message" as const,
        id: "a2",
        timestamp: "2026-12-01T00:00:04Z",
        message: {
          role: "assistant" as const,
          content: [{ type: "text" as const, text: "done" }],
          stopReason: "stop" as const,
          timestamp: 5,
        },
      },
    ];
    const m = summarizeComposerMetrics(entries as any, undefined);
    assert.equal(m.turns, 1);
    assert.equal(m.steps, 2);
    assert.equal(m.assistantCalls, 2);
    assert.equal(m.latestTurnSteps, 2);
  });

  it("counts only user-authored turns, not agent relays or internal continuation notices", () => {
    const userEntry = (id: string, text: string, source?: unknown) => ({
      kind: "message" as const,
      id,
      timestamp: "2026-12-01T00:00:00Z",
      ...(source ? { source } : {}),
      message: {
        role: "user" as const,
        content: [{ type: "text" as const, text }],
        timestamp: 1,
      },
    });
    const entries = [
      userEntry("u1", "first"),
      userEntry("relay1", "Subagent worker completed", {
        kind: "subagentSettled",
        senderSessionId: "c1",
        senderName: "worker",
        stopReason: "completed",
        summary: "done",
      }),
      userEntry(
        "bg1",
        '<background_job_completed job_id="j1" status="succeeded"></background_job_completed>'
      ),
      userEntry("goal1", '<goal_continue goal_id="g1">continue</goal_continue>'),
      userEntry("u2", "second"),
    ] as any;
    const m = summarizeComposerMetrics(entries, undefined);
    assert.equal(m.turns, 2);
  });

  it("counts saved results and successful lookups, including a net increase", () => {
    const result = (toolName: string, details: ToolResultDetails, isError = false): DisplayEntry => ({
      kind: "message", id: toolName, timestamp: "2026-12-01T00:00:01Z",
      message: { role: "toolResult", toolCallId: toolName, toolName, content: [], isError, details, timestamp: 1 },
    });
    const entries = [
      result("bash", { smartContext: { id: "r_1", originalBytes: 20000, previewBytes: 4000, indexedBytes: 60000 } }),
      result("grep", { smartContext: { id: "r_2", originalBytes: 10000, previewBytes: 2000, indexedBytes: 10000 } }),
      result("read", { smartContext: { id: "r_3", originalBytes: NaN, previewBytes: -1, indexedBytes: 1000 } }),
      result("context_search", { searchBytes: 5000 }),
      result("context_search", { searchBytes: 9999 }, true),
    ];
    const metrics = summarizeComposerMetrics(entries, undefined);
    assert.equal(metrics.scProcessedBytes, 30000);
    assert.equal(metrics.scNetReductionBytes, 19000);
    assert.equal(metrics.scLookups, 1);
    const full = result("bash", { smartContext: { id: "r_4", originalBytes: 20000, previewBytes: 20000, indexedBytes: 20000 } });
    assert.equal(summarizeComposerMetrics([full, ...entries.slice(3)], undefined).scNetReductionBytes, -5000);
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
      waitAll: false,
      promoteTag: "",
      verifyTag: "",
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

describe("chat scroll reconciliation", () => {
  const snap = (patch: Partial<{
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    anchorTop: number | null;
  }>) => ({
    scrollTop: 0,
    scrollHeight: 2000,
    clientHeight: 600,
    anchorTop: null as number | null,
    ...patch,
  });

  it("follows the bottom while new content is appended at the bottom", () => {
    const prev = snap({ scrollTop: 1400, scrollHeight: 2000 });
    const next = snap({ scrollTop: 1400, scrollHeight: 2060 });
    assert.deepEqual(planScrollCorrection(prev, next, { autoStick: true }), {
      kind: "stick",
      top: 1460,
    });
  });

  it("keeps the bottom pinned when a block above the viewport collapses while following", () => {
    const prev = snap({ scrollTop: 1400, scrollHeight: 2000 });
    const next = snap({ scrollTop: 1160, scrollHeight: 1760 });
    assert.deepEqual(planScrollCorrection(prev, next, { autoStick: true }), {
      kind: "stick",
      top: 1160,
    });
  });

  it("holds the reading anchor when the reader scrolled up", () => {
    // Reader parked mid-history: an anchor 120px below the scroller top.
    const prev = snap({ scrollTop: 500, scrollHeight: 4000, anchorTop: 120 });
    // A thinking block above it collapsed by 240px: everything shifted up.
    const next = snap({ scrollTop: 500, scrollHeight: 3760, anchorTop: -120 });
    const plan = planScrollCorrection(prev, next, { autoStick: false });
    assert.equal(plan.kind, "compensate");
    if (plan.kind !== "compensate") return;
    // scrollTop moves up with the anchor so the anchor stays at 120px.
    assert.equal(plan.top, 260);
    assert.equal(plan.delta, -240);
  });

  it("compensates a growth above the viewport so the anchor does not drift", () => {
    const prev = snap({ scrollTop: 800, scrollHeight: 4000, anchorTop: 60 });
    const next = snap({ scrollTop: 800, scrollHeight: 4120, anchorTop: 180 });
    const plan = planScrollCorrection(prev, next, { autoStick: false });
    assert.equal(plan.kind, "compensate");
    if (plan.kind !== "compensate") return;
    assert.equal(plan.top, 920);
  });

  it("falls back to the height delta when no anchor is on screen", () => {
    const prev = snap({ scrollTop: 1200, scrollHeight: 4000 });
    const next = snap({ scrollTop: 1200, scrollHeight: 3600 });
    const plan = planScrollCorrection(prev, next, { autoStick: false });
    assert.equal(plan.kind, "compensate");
    if (plan.kind !== "compensate") return;
    assert.equal(plan.top, 800);
  });

  it("does not move when nothing changed", () => {
    const prev = snap({ scrollTop: 700, anchorTop: 100 });
    const next = snap({ scrollTop: 700, anchorTop: 100 });
    assert.equal(planScrollCorrection(prev, next, { autoStick: true }).kind, "hold");
    assert.equal(planScrollCorrection(prev, next, { autoStick: false }).kind, "hold");
  });

  it("does not stick when the reader deliberately scrolled away from the bottom", () => {
    const prev = snap({ scrollTop: 400, scrollHeight: 2000, anchorTop: 80 });
    const next = snap({ scrollTop: 400, scrollHeight: 2200, anchorTop: 80 });
    const plan = planScrollCorrection(prev, next, { autoStick: true });
    // 1000px from the bottom: growth happens below the viewport, so nothing moves.
    assert.equal(plan.kind, "hold");
    assert.equal(bottomScrollTop({ scrollHeight: 2200, clientHeight: 600 }), 1600);
  });

  it("clamps the compensated position to the valid scroll range", () => {
    const prev = snap({ scrollTop: 20, scrollHeight: 1000, anchorTop: 10 });
    const next = snap({ scrollTop: 20, scrollHeight: 700, anchorTop: -200 });
    const plan = planScrollCorrection(prev, next, { autoStick: false });
    assert.equal(plan.kind, "compensate");
    if (plan.kind !== "compensate") return;
    assert.equal(plan.top, 0);
  });

  it("holds position when content grows without an anchor while scrolled up", () => {
    const prev = snap({ scrollTop: 600, scrollHeight: 2000, anchorTop: null });
    const next = snap({ scrollTop: 600, scrollHeight: 2150, anchorTop: null });
    assert.deepEqual(planScrollCorrection(prev, next, { autoStick: false }), { kind: "hold" });
  });

  it("reports no hidden tail exactly at the bottom slack edge, and one past it", () => {
    // floor = 1400. At the edge nothing below the viewport is hidden, so the hint stays off;
    // one pixel further up the newest turn is out of sight.
    assert.equal(BOTTOM_SLACK_PX, 64);
    assert.equal(hasHiddenTail(snap({ scrollTop: 1400 })), false);
    assert.equal(hasHiddenTail(snap({ scrollTop: 1400 - BOTTOM_SLACK_PX })), false);
    assert.equal(hasHiddenTail(snap({ scrollTop: 1400 - BOTTOM_SLACK_PX - 1 })), true);
  });

  it("reports no hidden tail for a conversation that fits the viewport", () => {
    assert.equal(hasHiddenTail(snap({ scrollTop: 0, scrollHeight: 600 })), false);
    // A scroller clamped to 0 with no overflow has nothing below it either.
    assert.equal(hasHiddenTail(snap({ scrollTop: 0, scrollHeight: 0 })), false);
  });

  it("counts only real conversation hidden behind the composer, not bottom spacer air", () => {
    // The composer begins at y=700. With a 220px bottom spacer the latest content ends
    // above the composer (bottom=480) even though the scroller is 220px above its floor.
    assert.equal(hasHiddenConversationTail(480, 700), false);
    // Scrolling up inside that blank spacer still leaves the newest content fully visible.
    assert.equal(hasHiddenConversationTail(630, 700), false);
    // Moving the spacer + slack pushes real content behind the composer and enables the hint.
    assert.equal(hasHiddenConversationTail(700 + BOTTOM_SLACK_PX, 700), false);
    assert.equal(hasHiddenConversationTail(700 + BOTTOM_SLACK_PX + 1, 700), true);
  });

  it("reads the live position after a collapse clamps the reader to the bottom", () => {
    // The reader parked 200px up; a collapse raised the floor past them and the browser clamped
    // scrollTop down to it. The sticky "reader scrolled up" flag still says yes; the position does not.
    assert.equal(hasHiddenTail(snap({ scrollTop: 1400, scrollHeight: 2000 })), false);
    assert.equal(hasHiddenTail(snap({ scrollTop: 1200, scrollHeight: 2000 })), true);
    // Same content, taller viewport: the floor drops to 1100 and the reader lands on it.
    assert.equal(hasHiddenTail(snap({ scrollTop: 1100, scrollHeight: 2000, clientHeight: 900 })), false);
    // A stale scrollTop above the new floor (clamped on the next frame) must not read as hidden.
    assert.equal(hasHiddenTail(snap({ scrollTop: 1200, scrollHeight: 2000, clientHeight: 900 })), false);
  });
});

// 模拟极光的 WAAPI 整体缓动，浏览器给出的进度已应用这条曲线。
function slideOffsetAt(from: number, elapsed: number, duration: number) {
  return pixelAlignedSlide(from, 1)!.offsetAt(1 - (1 - elapsed / duration) ** 3);
}

describe("streamSlide and collapse busy guards", () => {
  it("caps carried slide distance and eases monotonically to rest", () => {
    assert.equal(nextSlideFrom(0, 40), 40);
    assert.equal(nextSlideFrom(1180, 100), SLIDE_MAX_PX);
    assert.equal(slideOffsetAt(100, 0, 200), 100);
    assert.equal(slideOffsetAt(100, 200, 200), 0);
    const mid = slideOffsetAt(100, 100, 200);
    assert.ok(mid > 0 && mid < 50, `expected ease-out midpoint < 50, got ${mid}`);
  });

  it("snaps every glide and its carried offset to physical pixels across display scales", () => {
    for (const ratio of [0.8, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.625]) {
      const slide = pixelAlignedSlide(23.375, ratio)!;
      const pixels = Math.round(23.375 * ratio);
      assert.equal(slide.easing, `steps(${pixels + 1}, jump-none)`);
      assert.equal(slide.offsetAt(0), slide.from);
      assert.equal(slide.offsetAt(1), 0);
      let previous = slide.from;
      for (let frame = 0; frame <= 240; frame++) {
        const progress = 1 - (1 - frame / 240) ** 3;
        const offset = slide.offsetAt(progress);
        assert.ok(offset >= 0 && offset <= previous);
        assert.ok(Math.abs(offset * ratio - Math.round(offset * ratio)) < 1e-8);
        assert.ok(Math.abs(offset * ratio - pixels * (1 - progress)) < 1);
        previous = offset;
      }
    }
    assert.equal(pixelAlignedSlide(0.2, 1), null);
    assert.equal(pixelAlignedSlide(0.8, 1.25)?.easing, "steps(2, jump-none)");
  });

  it("tightens duration immediately on faster arrivals and resets after idle pauses", () => {
    assert.equal(slideDurationMs(null), SLIDE_MAX_MS);
    assert.equal(slideDurationMs(500), SLIDE_MAX_MS);
    assert.equal(slideDurationMs(20), SLIDE_MIN_MS);
    const first = smoothGrowthGapMs(null, 180);
    assert.equal(first, 180);
    // Faster arrival drops immediately rather than lagging behind an older slow average.
    assert.equal(smoothGrowthGapMs(180, 70), 70);
    // Slower arrival smooths upward.
    const slower = smoothGrowthGapMs(70, 170);
    assert.ok(slower !== null && slower > 70 && slower < 170);
    // Long pause resets cadence.
    assert.equal(smoothGrowthGapMs(70, 500), null);
  });

  it("carries a fraction of the previous line into the next without extending a long pause", () => {
    const duration = slideDurationMs(80, true);
    const carried = slideOffsetAt(24, 80, duration);
    assert.equal(carried, 3);
    assert.equal(nextSlideFrom(carried, 24), 27);
    assert.equal(slideDurationMs(20, true), 2 * SLIDE_MIN_MS);
    assert.equal(slideDurationMs(210, true), SLIDE_MAX_MS);
    assert.equal(slideDurationMs(80), 80);
  });

  it("stands down when collapse animation or user layout intent is active", () => {
    const base = {
      following: true,
      streaming: true,
      holding: false,
      userIntent: false,
      collapseBusy: false,
      grewPx: 32,
    };
    assert.equal(shouldSlide(base), true);
    assert.equal(shouldSlide({ ...base, collapseBusy: true }), false);
    assert.equal(shouldSlide({ ...base, userIntent: true }), false);
    assert.equal(shouldSlide({ ...base, grewPx: 0.2 }), false);
  });

  it("tracks collapse busy state cleanly", () => {
    resetUserLayoutIntent();
    assert.equal(isCollapseBusy(), false);
    markCollapseBusy(200);
    assert.equal(isCollapseBusy(), true);
    resetUserLayoutIntent();
    assert.equal(isCollapseBusy(), false);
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
    assert.equal(
      isBackgroundJobNoticeEntry({
        kind: "message",
        id: "bg1",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: [{ type: "text", text: wakeXml }], timestamp: 1 },
      } as any),
      true
    );
    assert.equal(
      isBackgroundJobNoticeEntry({
        kind: "message",
        id: "sub1",
        timestamp: new Date().toISOString(),
        source: {
          kind: "subagentSettled",
          senderSessionId: "c1",
          senderName: "worker",
          stopReason: "completed",
          summary: "done",
        },
        message: { role: "user", content: [{ type: "text", text: "Subagent worker completed" }], timestamp: 1 },
      } as any),
      false
    );
  });
});

describe("sessionNotifications", () => {
  it("prioritizes sidebar badges from question/attention/running/error to unread completion", () => {
    assert.equal(
      resolveSidebarSessionBadge({
        awaitingAnswer: true,
        needsAttention: true,
        isRunning: true,
        hasError: true,
        unreadCount: 2,
        lastRunStatus: "completed",
      }),
      "question",
    );
    assert.equal(
      resolveSidebarSessionBadge({
        awaitingAnswer: false,
        needsAttention: false,
        isRunning: false,
        hasError: false,
        unreadCount: 1,
        lastRunStatus: "completed",
      }),
      "completed",
    );
    assert.equal(
      resolveSidebarSessionBadge({
        awaitingAnswer: false,
        needsAttention: false,
        isRunning: false,
        hasError: false,
        unreadCount: 1,
        lastRunStatus: "aborted",
      }),
      null,
    );
  });

  it("summarizes workspace status across child sessions", () => {
    const summary = summarizeWorkspaceStatus(
      [
        { sessionId: "s-q" },
        { sessionId: "s-done" },
        { sessionId: "s-run" },
        { sessionId: "s-err" },
      ],
      { "s-done": 2 },
      {
        "s-q": { pendingUserQuestion: { requestId: "q1" } },
        "s-done": { lastRunStatus: "completed" },
        "s-err": { lastRunStatus: "error" },
      },
      { "s-run": true },
    );
    assert.deepEqual(summary, {
      questionCount: 1,
      attentionCount: 0,
      runningCount: 1,
      errorCount: 1,
      completedUnreadCount: 1,
      unreadTotal: 2,
    });
  });

  it("gates system notifications against active focused current sessions", () => {
    assert.equal(
      shouldSendSystemNotification({
        enabled: false,
        isBackgroundSession: true,
        isWindowFocused: false,
        isWindowVisible: false,
      }),
      false,
    );
    assert.equal(
      shouldSendSystemNotification({
        enabled: true,
        isBackgroundSession: false,
        isWindowFocused: true,
        isWindowVisible: true,
      }),
      false,
    );
    assert.equal(
      shouldSendSystemNotification({
        enabled: true,
        isBackgroundSession: true,
        isWindowFocused: true,
        isWindowVisible: true,
      }),
      true,
    );
    assert.equal(
      shouldSendSystemNotification({
        enabled: true,
        isBackgroundSession: false,
        isWindowFocused: false,
        isWindowVisible: false,
      }),
      true,
    );
  });

  it("normalizes and truncates notification text", () => {
    assert.equal(summarizeNotificationText("  line1\n\nline2  "), "line1 line2");
    assert.equal(summarizeNotificationText("abcdef", 5), "abcd…");
  });
});

describe("userMessageLayout", () => {
  it("preserves URLs and file references inside inline code", () => {
    assert.deepEqual(parseUserTextSegments('`https://example.org` and `read @"a.txt"` then https://example.org'), [
      { type: "code", text: "https://example.org" },
      { type: "text", text: " and " },
      { type: "code", text: 'read @"a.txt"' },
      { type: "text", text: " then " },
      { type: "link", label: "https://example.org", href: "https://example.org" },
    ]);
    assert.deepEqual(parseUserTextSegments('[use `x`](https://example.org) @"a`b`c.txt"'), [
      { type: "link", label: "use `x`", href: "https://example.org" },
      { type: "text", text: " " },
      { type: "file", path: "a`b`c.txt", label: "a`b`c.txt" },
    ]);
  });

  it("parses bare URLs, Markdown links, angle-bracket URLs, and www domains while trimming punctuation", () => {
    const segs = parseUserTextSegments(
      "参考 (https://en.wikipedia.org/wiki/Foo_(bar)), [设计](https://example.com/a?x=1)，<http://localhost:3000> 以及 www.a.com www.b.com。",
    );
    const links = segs.filter((s) => s.type === "link");
    assert.deepEqual(links, [
      {
        type: "link",
        label: "https://en.wikipedia.org/wiki/Foo_(bar)",
        href: "https://en.wikipedia.org/wiki/Foo_(bar)",
      },
      {
        type: "link",
        label: "设计",
        href: "https://example.com/a?x=1",
      },
      {
        type: "link",
        label: "http://localhost:3000",
        href: "http://localhost:3000",
      },
      {
        type: "link",
        label: "www.a.com",
        href: "https://www.a.com",
      },
      {
        type: "link",
        label: "www.b.com",
        href: "https://www.b.com",
      },
    ]);
    assert.equal(segs.map((s) => (s.type === "link" ? s.label : s.text)).join(""), "参考 (https://en.wikipedia.org/wiki/Foo_(bar)), 设计，http://localhost:3000 以及 www.a.com www.b.com。");

    const cjkAdjacent = parseUserTextSegments("请看https://example.com/docs?q=1，以及打开www.example.org/test这个页面");
    assert.deepEqual(
      cjkAdjacent.filter((s) => s.type === "link"),
      [
        { type: "link", label: "https://example.com/docs?q=1", href: "https://example.com/docs?q=1" },
        { type: "link", label: "www.example.org/test", href: "https://www.example.org/test" },
      ],
    );
  });

  it("rejects unsafe schemes and avoids false-positive identifier links", () => {
    assert.equal(isSafeUserLinkUrl("javascript:alert(1)"), false);
    assert.equal(isSafeUserLinkUrl("https://example.com"), true);
    assert.deepEqual(parseUserTextSegments("window.location.href 与 [bad](javascript:alert(1))"), [
      { type: "text", text: "window.location.href 与 [bad](javascript:alert(1))" },
    ]);
  });

  it("parses quoted @file references and keeps emails and plain mentions as text", () => {
    const text = '请阅读 @"docs/开发需求.md" 和 @"src/lib/format.ts"，再看 https://example.com/docs?q=1';
    assert.deepEqual(parseUserTextSegments(text), [
      { type: "text", text: "请阅读 " },
      { type: "file", path: "docs/开发需求.md", label: "开发需求.md" },
      { type: "text", text: " 和 " },
      { type: "file", path: "src/lib/format.ts", label: "format.ts" },
      { type: "text", text: "，再看 " },
      { type: "link", label: "https://example.com/docs?q=1", href: "https://example.com/docs?q=1" },
    ]);
    assert.equal(stripUserFileReferences('@"docs/开发需求.md" 请阅读'), "开发需求.md 请阅读");
    assert.equal(stripUserFileReferences('请阅读 @"C:\\repo\\docs\\开发需求.md"'), "请阅读 开发需求.md");
    assert.deepEqual(parseUserFileReferenceSegments("联系 a@b.com 或 @someone"), [
      { type: "text", text: "联系 a@b.com 或 @someone" },
    ]);
    assert.deepEqual(parseUserFileReferenceSegments('@"   " 空引用'), [
      { type: "text", text: '@"   " 空引用' },
    ]);
  });

  it("groups multiple images into a unified gallery above a single prompt block and drops empty text", () => {
    const img1 = { type: "image" as const, data: "a", mimeType: "image/png" };
    const img2 = { type: "image" as const, data: "b", mimeType: "image/jpeg" };

    const mixed = groupUserMessageContent([{ type: "text", text: "看看这两张图" }, img1, img2]);
    assert.equal(mixed.length, 2);
    assert.equal(mixed[0].kind, "images");
    assert.equal(mixed[0].images.length, 2);
    assert.equal(mixed[1].kind, "text");
    assert.equal(mixed[1].block.prompt, "看看这两张图");

    const imageOnly = groupUserMessageContent([{ type: "text", text: "   " }, img1]);
    assert.equal(imageOnly.length, 1);
    assert.equal(imageOnly[0].kind, "images");
  });

  it("splits attached file metadata and ignores malformed markers", () => {
    const parsed = splitAttachedFiles(
      '请检查\n\n<attached_files>\n<file path="src/main.rs" note="kind&quot;主入口&quot;">\nfn main() {}\n</file>\n</attached_files>',
    );
    assert.equal(parsed.prompt, "请检查");
    assert.deepEqual(parsed.files, [
      {
        path: "src/main.rs",
        note: 'kind"主入口"',
        body: "fn main() {}",
      },
    ]);
    assert.deepEqual(splitAttachedFiles("plain text"), { prompt: "plain text", files: [] });
    assert.deepEqual(splitAttachedFiles("prompt\n\n<attached_files>\nno files\n</attached_files>"), {
      prompt: "prompt\n\n<attached_files>\nno files\n</attached_files>",
      files: [],
    });
  });
});

describe("experience preferences", () => {
  it("formats plugin command and prompt syntax", () => {
    assert.equal(pluginCommandSyntax("demo", "run"), "/plugin:demo:run");
    assert.equal(pluginPromptSyntax("demo", "review"), "/plugin:demo:prompt:review");
    assert.equal(isPluginPromptInvocation("/plugin:demo:prompt:review"), true);
    assert.equal(isPluginPromptInvocation("/plugin:demo:prompt:review arg"), true);
    assert.equal(isPluginPromptInvocation("/plugin:demo:run"), false);
  });
  function withGlobal<T>(name: string, value: unknown, run: () => T): T {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    try {
      return run();
    } finally {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete (globalThis as Record<string, unknown>)[name];
    }
  }

  it("sanitizes invalid values and clamps custom chat width", () => {
    assert.deepEqual(sanitizeExperiencePrefs(null), DEFAULT_EXPERIENCE_PREFS);
    assert.equal(DEFAULT_EXPERIENCE_PREFS.palettePreset, "aurora");
    assert.equal(sanitizeExperiencePrefs({ palettePreset: "deepseek" }).palettePreset, "harness");
    assert.equal(sanitizeExperiencePrefs({ palettePreset: "parchment" }).palettePreset, "aurora");
    const sanitized = sanitizeExperiencePrefs({
      palettePreset: "rose",
      homeLayout: "studio",
      processLayout: "flat",
      collapseTiming: "next-input",
      turnNavPosition: "right-center",
      proseFont: "serif",
      codeLigatures: false,
      chatContentWidth: 99999,
      composerWidth: 99999,
      homeRipple: false,
    });
    assert.equal(sanitized.palettePreset, "rose");
    assert.equal(sanitized.homeLayout, "studio");
    assert.equal(sanitized.processLayout, "flat");
    assert.equal(sanitized.collapseTiming, "next-input");
    assert.equal(sanitized.turnNavPosition, "right-center");
    assert.equal(sanitized.proseFont, "serif");
    assert.equal(sanitized.codeLigatures, false);
    assert.equal(sanitized.homeRipple, false);
    assert.equal(sanitized.chatContentWidth, 1600);
    assert.equal(sanitized.composerWidth, 1600);
    assert.equal(clampChatContentWidth(100), 520);
    assert.equal(clampChatContentWidth(900), 900);
    assert.equal(clampComposerWidth(100), 520);
    assert.equal(clampComposerWidth(900), 900);
  });

  it("loads and saves preferences with fallback on absent or corrupt storage", () => {
    const values = new Map<string, string>();
    withGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    }, () => {
      assert.deepEqual(loadExperiencePrefs(), DEFAULT_EXPERIENCE_PREFS);
      const prefs = { ...DEFAULT_EXPERIENCE_PREFS, palettePreset: "forest" as const, chatContentWidth: 900 };
      saveExperiencePrefs(prefs);
      assert.deepEqual(loadExperiencePrefs(), prefs);
      values.set("pragent-experience-prefs-v1", "{bad json");
      assert.deepEqual(loadExperiencePrefs(), DEFAULT_EXPERIENCE_PREFS);
    });
    withGlobal("localStorage", undefined, () => {
      assert.deepEqual(loadExperiencePrefs(), DEFAULT_EXPERIENCE_PREFS);
      saveExperiencePrefs(DEFAULT_EXPERIENCE_PREFS);
    });
  });

  it("applies chat width and experience attributes to the document root", () => {
    const attributes = new Map<string, string>();
    const properties = new Map<string, string>();
    const root = {
      style: {
        setProperty: (key: string, value: string) => properties.set(key, value),
        removeProperty: (key: string) => properties.delete(key),
      },
      setAttribute: (key: string, value: string) => attributes.set(key, value),
    };
    withGlobal("document", { documentElement: root }, () => {
      applyDomChatContentWidth(900);
      assert.equal(attributes.get("data-chat-width-mode"), "custom");
      assert.equal(properties.get("--dsh-chat-content-width"), "900px");
      assert.equal(properties.has("--dsh-composer-card-max-width"), false);

      applyDomChatContentWidth(null);
      assert.equal(attributes.get("data-chat-width-mode"), "auto");
      assert.equal(properties.has("--dsh-chat-content-width"), false);

      applyDomComposerWidth(860);
      assert.equal(attributes.get("data-composer-width-mode"), "custom");
      assert.equal(properties.get("--dsh-composer-card-max-width"), "860px");

      applyDomComposerWidth(null);
      assert.equal(attributes.get("data-composer-width-mode"), "auto");
      assert.equal(properties.has("--dsh-composer-card-max-width"), false);

      applyDomExperiencePrefs({
        ...DEFAULT_EXPERIENCE_PREFS,
        palettePreset: "forest",
        homeLayout: "studio",
        processLayout: "flat",
        turnNavPosition: "right-center",
        proseFont: "sans",
        codeLigatures: false,
      });
      assert.equal(attributes.get("data-palette"), "forest");
      assert.equal(attributes.get("data-home-layout"), "studio");
      assert.equal(attributes.get("data-process-layout"), "flat");
      assert.equal(attributes.get("data-turn-nav-position"), "right-center");
      assert.equal(attributes.get("data-prose-font"), "sans");
      assert.equal(attributes.get("data-code-ligatures"), "false");
    });
    withGlobal("document", undefined, () => {
      applyDomChatContentWidth(900);
      applyDomExperiencePrefs(DEFAULT_EXPERIENCE_PREFS);
    });
  });
});

describe("index.html first-frame bootstrap", () => {
  function runFirstFrame(options: {
    storage?: Record<string, string>;
    prefersDark?: boolean;
  } = {}) {
    const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
    const match = /<script>\s*([\s\S]*?)<\/script>/.exec(html);
    assert.ok(match, "index.html must contain an inline bootstrap script");
    const attributes = new Map<string, string>();
    const properties = new Map<string, string>();
    const storage = new Map<string, string>(Object.entries(options.storage ?? {}));
    const documentElement = {
      lang: "",
      style: {
        setProperty: (key: string, value: string) => properties.set(key, value),
        removeProperty: (key: string) => properties.delete(key),
      },
      setAttribute: (key: string, value: string) => attributes.set(key, value),
      getAttribute: (key: string) => attributes.get(key) ?? null,
    };
    const document = {
      documentElement,
      getElementById: () => null,
      createElement: () => ({}),
    };
    const window = {
      matchMedia: (query: string) => ({
        matches: query === "(prefers-color-scheme: dark)" ? Boolean(options.prefersDark) : false,
      }),
    };
    const localStorage = {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        storage.set(key, String(value));
      },
    };
    vm.runInNewContext(match[1], { document, window, localStorage });
    return { attributes, properties, documentElement };
  }

  it("writes defaults for every first-frame preference", () => {
    const { attributes, properties, documentElement } = runFirstFrame();
    assert.equal(attributes.get("data-theme"), "light");
    assert.equal(attributes.get("data-palette"), "aurora");
    assert.equal(attributes.get("data-process-layout"), "column");
    assert.equal(attributes.get("data-home-layout"), "classic");
    assert.equal(attributes.get("data-turn-nav-position"), "left-center");
    assert.equal(attributes.get("data-prose-font"), "auto");
    assert.equal(attributes.get("data-code-ligatures"), "true");
    assert.equal(attributes.get("data-chat-width-mode"), "auto");
    assert.equal(attributes.get("data-composer-width-mode"), "auto");
    assert.equal(properties.has("--dsw-font-size-base"), false);
    assert.equal(properties.has("--dsh-chat-content-width"), false);
    assert.equal(properties.has("--dsh-composer-card-max-width"), false);
    assert.equal(documentElement.lang, "zh-CN");
  });

  it("falls back for invalid theme, font size, locale and sidebar values", () => {
    const { attributes, properties, documentElement } = runFirstFrame({
      storage: {
        "pragent-theme": "sepia",
        "pragent-font-size": "99",
        "pragent-locale": "fr",
        "pragent-sidebar-width": "9999",
      },
    });
    assert.equal(attributes.get("data-theme"), "light");
    assert.equal(properties.has("--dsw-font-size-base"), false);
    assert.equal(properties.has("--ui-sidebar-w"), false);
    assert.equal(documentElement.lang, "zh-CN");
  });

  it("resolves system theme preferences", () => {
    const dark = runFirstFrame({ storage: { "pragent-theme": "system" }, prefersDark: true });
    assert.equal(dark.attributes.get("data-theme"), "dark");
    const light = runFirstFrame({ storage: { "pragent-theme": "system" }, prefersDark: false });
    assert.equal(light.attributes.get("data-theme"), "light");
  });

  it("applies experience prefs and migrations consistently with runtime", () => {
    const { attributes, properties } = runFirstFrame({
      storage: {
        "pragent-experience-prefs-v1": JSON.stringify({
          palettePreset: "deepseek",
          processLayout: "flat",
          homeLayout: "studio",
          turnNavPosition: "right-center",
          proseFont: "serif",
          codeLigatures: false,
          chatContentWidth: 900,
          composerWidth: 700,
        }),
      },
    });
    assert.equal(attributes.get("data-palette"), "harness");
    assert.equal(attributes.get("data-process-layout"), "flat");
    assert.equal(attributes.get("data-home-layout"), "studio");
    assert.equal(attributes.get("data-turn-nav-position"), "right-center");
    assert.equal(attributes.get("data-prose-font"), "serif");
    assert.equal(attributes.get("data-code-ligatures"), "false");
    assert.equal(properties.get("--dsh-chat-content-width"), "900px");
    assert.equal(attributes.get("data-chat-width-mode"), "custom");
    assert.equal(properties.get("--dsh-composer-card-max-width"), "700px");
    assert.equal(attributes.get("data-composer-width-mode"), "custom");
  });

  it("does not derive composer width from chat width and clamps out-of-range widths", () => {
    const chatOnly = runFirstFrame({
      storage: {
        "pragent-experience-prefs-v1": JSON.stringify({ chatContentWidth: 900 }),
      },
    });
    assert.equal(chatOnly.properties.get("--dsh-chat-content-width"), "900px");
    assert.equal(chatOnly.properties.has("--dsh-composer-card-max-width"), false);
    assert.equal(chatOnly.attributes.get("data-composer-width-mode"), "auto");

    const clamped = runFirstFrame({
      storage: {
        "pragent-experience-prefs-v1": JSON.stringify({
          chatContentWidth: 99999,
          composerWidth: 100,
        }),
      },
    });
    assert.equal(clamped.properties.get("--dsh-chat-content-width"), "1600px");
    assert.equal(clamped.properties.get("--dsh-composer-card-max-width"), "520px");
  });

  it("keeps defaults when stored experience prefs JSON is corrupt", () => {
    const { attributes, properties } = runFirstFrame({
      storage: { "pragent-experience-prefs-v1": "{not-json" },
    });
    assert.equal(attributes.get("data-palette"), "aurora");
    assert.equal(attributes.get("data-prose-font"), "auto");
    assert.equal(attributes.get("data-code-ligatures"), "true");
    assert.equal(attributes.get("data-chat-width-mode"), "auto");
    assert.equal(properties.has("--dsh-chat-content-width"), false);
  });
});

describe("shell hotkeys", () => {
  const event = (
    key: string,
    mods: Partial<Record<"ctrl" | "meta" | "shift" | "alt", boolean>> = {},
    code?: string
  ) => ({
    key,
    code,
    ctrlKey: Boolean(mods.ctrl),
    metaKey: Boolean(mods.meta),
    shiftKey: Boolean(mods.shift),
    altKey: Boolean(mods.alt),
  });

  it("matches mod combos with exactly one of Ctrl or Meta", () => {
    assert.equal(matchesHotkey(event("b", { ctrl: true }), "Mod+B"), true);
    assert.equal(matchesHotkey(event("b", { meta: true }), "Mod+B"), true);
    assert.equal(matchesHotkey(event("b", { ctrl: true, meta: true }), "Mod+B"), false);
    assert.equal(matchesHotkey(event("b", { shift: true }), "Mod+B"), false);
    assert.equal(matchesHotkey(event("b", { ctrl: true, shift: true }), "Mod+B"), false);
    assert.equal(matchesHotkey(event("b", { ctrl: true, alt: true }), "Mod+B"), false);
    assert.equal(matchesHotkey(event("b"), "Mod+B"), false);
  });

  it("keeps Ctrl and Meta exact when the combo has no mod", () => {
    assert.equal(matchesHotkey(event("k", { ctrl: true }), "Ctrl+K"), true);
    assert.equal(matchesHotkey(event("k", { meta: true }), "Ctrl+K"), false);
    assert.equal(matchesHotkey(event("k", { ctrl: true, meta: true }), "Ctrl+K"), false);
    assert.equal(matchesHotkey(event("k", { ctrl: true, shift: true }), "Ctrl+K"), false);
    assert.equal(matchesHotkey(event("k", { meta: true }), "Meta+K"), true);
    assert.equal(matchesHotkey(event("k", { ctrl: true }), "Meta+K"), false);
  });

  it("matches Alt/Shift combos, Escape, Tab and backquote", () => {
    assert.equal(matchesHotkey(event("ArrowLeft", { alt: true }), "Alt+ArrowLeft"), true);
    assert.equal(matchesHotkey(event("ArrowLeft"), "Alt+ArrowLeft"), false);
    assert.equal(matchesHotkey(event("Escape"), "Escape"), true);
    assert.equal(matchesHotkey(event("Escape", { shift: true }), "Escape"), false);
    assert.equal(matchesHotkey(event("Tab", { shift: true }), "Shift+Tab"), true);
    assert.equal(matchesHotkey(event("Unidentified", {}, "Tab"), "Shift+Tab"), false);
    assert.equal(matchesHotkey(event("Tab", {}, "Tab"), "Tab"), true);
    assert.equal(matchesHotkey(event("`", {}, "Backquote"), "`"), true);
  });

  it("is case-insensitive and rejects empty combos", () => {
    assert.equal(matchesHotkey(event("B", { ctrl: true }), "mod+b"), true);
    assert.equal(matchesHotkey(event("b", { ctrl: true }), "MOD+B"), true);
    assert.equal(matchesHotkey(event("b", { ctrl: true }), ""), false);
    assert.equal(matchesHotkey(event("b", { ctrl: true }), "   "), false);
  });
});

describe("web search presentation", () => {
  it("keeps the primary search source and deduplicates merged contributors", () => {
    assert.deepEqual(webSearchSources("github", ["github", "mwmbl", "juejin"]), ["github", "mwmbl", "juejin"]);
    assert.deepEqual(webSearchSources("github", undefined), ["github"]);
    assert.deepEqual(webSearchSources(" github ", ["github_issues", "github", ""]), ["github", "github_issues"]);
    assert.deepEqual(webSearchSources(undefined, ["github", "github"]), ["github"]);
    assert.deepEqual(webSearchSources(undefined, undefined), []);
  });

  it("exposes every engine ID in the settings selector", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const ipcSrc = fs.readFileSync(path.join(root, "src/types/ipc.ts"), "utf8");
    const settingsSrc = fs.readFileSync(path.join(root, "src/components/settings/WebSearchSettings.tsx"), "utf8");
    const union = /export type WebSearchEngine =([\s\S]*?);/.exec(ipcSrc)?.[1] ?? "";
    const engineIds = [...union.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    const optionIds = [...settingsSrc.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);

    assert.deepEqual(new Set(optionIds), new Set(engineIds));
    for (const keyless of [
      "mwmbl",
      "juejin",
      "csdn",
      "github",
      "github_issues",
      "stackoverflow",
      "crates",
      "npm",
      "pypi",
    ]) {
      assert.ok(optionIds.includes(keyless), `Missing ${keyless} option`);
      assert.ok(settingsSrc.includes(`value="${keyless}"`), `Missing ${keyless} selector value`);
    }
    const chineseGroup = /<optgroup label=\{t\("settings\.webSearchGroup\.chinese"\)\}>([\s\S]*?)<\/optgroup>/.exec(settingsSrc)?.[1] ?? "";
    for (const id of ["juejin", "csdn"]) {
      assert.ok(chineseGroup.includes(`value="${id}"`), `Missing ${id} in Chinese engines group`);
    }
  });

  it("documents site-scoped engines and deep prefetch without absolute connectivity claims", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const settingsSrc = fs.readFileSync(path.join(root, "src/components/settings/WebSearchSettings.tsx"), "utf8");
    const i18nSrc = fs.readFileSync(path.join(root, "src/lib/i18n.ts"), "utf8");

    assert.ok(settingsSrc.includes('t("settings.webSearchDesc")'), "Search description should be visible in settings");
    const guide = fs.readFileSync(path.join(root, "docs/12-WORKBENCH.md"), "utf8");
    assert.match(guide, /`deep=true`.*预读最多 3 个公开结果页.*默认不预读/);
    assert.match(guide, /掘金和 CSDN.*通用引擎限定域名补搜/);
    assert.match(i18nSrc, /"settings\.webSearchDesc": "[^"]*(?:搜索互联网|多引擎检索)[^"]*(?:读取网页|网页正文提取)/);
    assert.match(i18nSrc, /"settings\.webSearchDesc": "[^"]*search[^"]*(?:read page content|page extraction)/);
    assert.match(i18nSrc, /"settings\.webSearchEngine\.juejin": "掘金[^"]*(?:站内|仅 juejin\.cn)/);
    assert.match(i18nSrc, /"settings\.webSearchEngine\.csdn": "CSDN[^"]*(?:站内|仅 csdn\.net)/);
    assert.match(i18nSrc, /"settings\.webSearchEngine\.juejin": "Juejin[^"]*(?:Site only|juejin\.cn only)/);
    assert.match(i18nSrc, /"settings\.webSearchEngine\.csdn": "CSDN[^"]*(?:Site only|csdn\.net only)/);
    assert.ok(!i18nSrc.includes("国内外直连可用"));
    assert.ok(!i18nSrc.includes("works globally and in CN"));
  });
});

describe("tool summary coverage", () => {
  const t = (key: string) => key;


  it("distinguishes goal inspection from goal creation and update", () => {
    const translate = (key: string) => key;
    assert.equal(
      describeRunningCall({ toolName: "get_goal", argumentsObj: { action: "inspect" }, status: "done" }, translate),
      "tool.verb.getGoal"
    );
    assert.equal(
      describeRunningCall({ toolName: "create_goal", argumentsObj: { objective: "Ship it" }, status: "done" }, translate),
      "tool.running.goal · Ship it"
    );
  });
  it("maps every built-in tool verb and falls back for unknown tools", () => {
    const expected = new Map<string, string>([
      ["bash", "tool.verb.bash"],
      ["todo_write", "tool.verb.todoList"],
      ["read", "tool.verb.read"],
      ["edit", "tool.verb.edit"],
      ["write", "tool.verb.write"],
      ["grep", "tool.verb.grep"],
      ["find", "tool.verb.find"],
      ["ls", "tool.verb.ls"],
      ["web_search", "tool.verb.webSearch"],
      ["web_fetch", "tool.verb.webFetch"],
      ["record_verification", "tool.verb.recordVerification"],
      ["exit_plan_mode", "tool.verb.plan"],
      ["ask_user", "question.title"],
      ["get_goal", "tool.verb.getGoal"],
      ["create_goal", "tool.verb.createGoal"],
      ["update_goal", "tool.verb.goal"],
      ["timeline_tree", "tl.tool.verb.tree"],
      ["timeline_task_create", "tl.tool.verb.taskCreate"],
      ["timeline_task_update", "tl.tool.verb.taskUpdate"],
      ["timeline_pull", "tl.tool.verb.pull"],
      ["timeline_read", "tl.tool.verb.read"],
      ["timeline_reply", "tl.tool.verb.reply"],
      ["subagent", "tool.subagent.spawn"],
      ["subagent_fork", "tool.subagent.fork"],
      ["list_subagent_models", "tool.subagent.listModels"],
      ["list_agents", "tool.subagent.listAgents"],
      ["send_message", "tool.subagent.sendMessage"],
      ["wait_agent", "tool.subagent.waitAgent"],
      ["interrupt_agent", "tool.subagent.interrupt"],
    ]);
    for (const [toolName, key] of expected) {
      assert.equal(summarizeCompletedCalls([{ toolName }], t, "en"), key, toolName);
    }
    const otherCalls = [
      { toolName: "unknown_one" },
      { toolName: "unknown_two" },
      { toolName: "unknown_three" },
    ];
    assert.equal(summarizeCompletedCalls([otherCalls[0]], t, "en"), "tool.verb.other");
    assert.equal(summarizeCompletedCalls(otherCalls.slice(0, 2), t, "en"), "tool.verb.other");
    assert.equal(summarizeCompletedCalls(otherCalls, t, "zh-CN"), "tool.verb.otherMany");
  });

  it("keeps live file targets workspace-relative without mistaking source code for paths", () => {
    const edit = { toolName: "edit", status: "streamingArgs" };
    const args = { old_string: "import x", new_string: "import y", file_path: "D:/Repo/src/中文 文件.ts" };
    assert.equal(describeRunningCall({ ...edit, argumentsObj: args }, t, "d:/repo/"), "tool.running.edit · src/中文 文件.ts");
    assert.equal(describeRunningCall({ ...edit, argumentsObj: { edits: [args] } }, t), "tool.running.edit");
    const longPath = "src/" + "directory/".repeat(12) + "target.ts";
    assert.ok(describeRunningCall({ ...edit, argumentsObj: { file_path: longPath } }, t).endsWith("/target.ts"));
    assert.equal(describeRunningCall({ toolName: "write", argumentsObj: { file_path: "/other/file" } }, t, "/repo"), "tool.running.write · /other/file");
  });

  it("describes running calls across argument sources and collapses long output", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ toolName: "ask_user" }, "question.title"],
      [{ toolName: "todo_write", argumentsObj: { todos: [] } }, "tool.running.todoList"],
      [{ toolName: "bash", argumentsObj: { job_id: "job-9" } }, "tool.running.bash · job:job-9"],
      [{ toolName: "bash", argumentsObj: { command: "echo hi" } }, "tool.running.bash · echo hi"],
      [{ toolName: "grep", argumentsObj: { pattern: "needle" } }, "tool.running.grep · needle"],
      [{ toolName: "find", argumentsObj: { pattern: "*.ts" } }, "tool.running.find · *.ts"],
      [{ toolName: "exit_plan_mode", argumentsObj: { title: "Ship it" } }, "tool.running.plan · Ship it"],
      [{ toolName: "create_goal", argumentsObj: { objective: "Finish" } }, "tool.running.goal · Finish"],
      [{ toolName: "web_search", argumentsObj: { query: "docs" } }, "tool.running.webSearch · docs"],
      [{ toolName: "web_fetch", argumentsObj: { url: "https://example.com" } }, "tool.running.webFetch · https://example.com"],
      [{ toolName: "unknown_tool", argumentsObj: { cmd: "x" } }, "tool.running.other · x"],
      [{ toolName: "read", argumentsObj: {} }, "tool.running.read"],
      [{ toolName: "edit", argumentsObj: {} }, "tool.running.edit"],
      [{ toolName: "write", argumentsObj: {} }, "tool.running.write"],
      [
        { toolName: "write", argumentsObj: { file_path: "src/app.ts", content: "secret body" } },
        "tool.running.write · src/app.ts",
      ],
      [
        { toolName: "write", argumentsObj: { content: "streamed body before path" } },
        "tool.running.write",
      ],
      [
        { toolName: "edit", argumentsObj: { oldText: "old body", newText: "new body" } },
        "tool.running.edit",
      ],
      [
        { toolName: "read", argumentsObj: { file_path: "src/read.ts" } },
        "tool.running.read · src/read.ts",
      ],
      [{ toolName: "ls", argumentsObj: {} }, "tool.running.ls"],
      [{ toolName: "record_verification", argumentsObj: {} }, "tool.running.recordVerification"],
      [{ toolName: "get_goal", argumentsObj: {} }, "tool.verb.getGoal"],
      [{ toolName: "timeline_tree", argumentsObj: {} }, "tl.tool.running.tree"],
      [{ toolName: "timeline_task_create", argumentsObj: {} }, "tl.tool.running.taskCreate"],
      [{ toolName: "timeline_task_update", argumentsObj: {} }, "tl.tool.running.taskUpdate"],
      [{ toolName: "timeline_pull", argumentsObj: {} }, "tl.tool.running.pull"],
      [{ toolName: "timeline_read", argumentsObj: {} }, "tl.tool.running.read"],
      [{ toolName: "timeline_reply", argumentsObj: {} }, "tl.tool.running.reply"],
    ];
    for (const [call, expected] of cases) {
      assert.equal(describeRunningCall({ status: "running", ...call } as never, t), expected);
    }
    const long = "x".repeat(120);
    const described = describeRunningCall({ toolName: "bash", argumentsObj: { command: long }, status: "running" }, t);
    assert.ok(described.endsWith("…"));
    assert.ok(described.length < 120);
  });
});

describe("UX polish, layout hysteresis, command palette, and toast queue", () => {
  it("selects default items per category so a large session list cannot starve actions or workspaces", () => {
    const sessions = Array.from({ length: 40 }, (_, index) => ({
      id: `session-${index}`,
      category: "session" as const,
      title: `Session ${index}`,
      priorityBoost: 500 - index,
    }));
    const items = [
      ...sessions,
      { id: "action", category: "action" as const, title: "Open settings", priorityBoost: 10 },
      { id: "model", category: "model" as const, title: "Model X", priorityBoost: 5 },
      { id: "workspace", category: "workspace" as const, title: "Project", priorityBoost: 0 },
    ];

    const selected = selectDefaultPaletteItems(
      items,
      ["session", "action", "model", "workspace"],
      { session: 8, action: 5, model: 5, workspace: 5 }
    );
    assert.equal(selected.length, 11);
    assert.deepEqual(selected.slice(0, 8).map((item) => item.id), sessions.slice(0, 8).map((item) => item.id));
    assert.deepEqual(selected.slice(8).map((item) => item.category), ["action", "model", "workspace"]);
  });

  it("ranks command palette items by priorityBoost and query prefix matches", () => {
    const items = [
      { id: "a", category: "session" as const, title: "Fix login", subtitle: "web", priorityBoost: 10 },
      { id: "b", category: "session" as const, title: "Waiting question", subtitle: "app", priorityBoost: 500 },
      { id: "c", category: "action" as const, title: "Toggle Theme", keywords: "dark light", priorityBoost: 5 },
    ];

    const empty = filterAndRankPaletteItems(items, "");
    assert.deepEqual(
      empty.map((i) => i.id),
      ["b", "a", "c"]
    );

    const matched = filterAndRankPaletteItems(items, "fix web");
    assert.deepEqual(
      matched.map((i) => i.id),
      ["a"]
    );
  });

  it("caps visible toasts and supports dismiss/clear", () => {
    appToast.clear();
    const ids = [1, 2, 3, 4, 5].map((n) => appToast.info(`Toast ${n}`));
    let items = useToastStore.getState().items;
    assert.equal(items.length, 4);
    assert.deepEqual(
      items.map((t) => t.title),
      ["Toast 2", "Toast 3", "Toast 4", "Toast 5"]
    );

    appToast.dismiss(ids[2]);
    items = useToastStore.getState().items;
    assert.equal(items.length, 3);
    assert.equal(items.some((t) => t.id === ids[2]), false);

    appToast.clear();
    assert.equal(useToastStore.getState().items.length, 0);
  });

  it("keeps bottom-center confirmations when the top notification stack overflows", () => {
    appToast.clear();
    const undo = appToast.success("已归档", {
      durationMs: 2000,
      placement: "bottom-center",
      pauseOnInteraction: false,
      action: { label: "撤销", onClick() {} },
    });
    for (let n = 1; n <= 6; n++) appToast.info(`通知 ${n}`);
    const items = useToastStore.getState().items;
    assert.equal(items.some((item) => item.id === undo), true);
    assert.deepEqual(
      items.filter((item) => item.placement !== "bottom-center").map((item) => item.title),
      ["通知 3", "通知 4", "通知 5", "通知 6"]
    );
    // 直接验证分组计数，不依赖 store 状态。
    const raw = [1, 2, 3, 4, 5, 6].map((id) => ({
      id,
      tone: "info" as const,
      title: `分组 ${id}`,
      durationMs: 3200,
    }));
    const trimmed = trimToastItems(raw);
    assert.equal(trimmed.length, 4);
    assert.deepEqual(trimmed.map((item) => item.title), ["分组 3", "分组 4", "分组 5", "分组 6"]);
    appToast.clear();
  });

  it("settles toast remaining time and progress on a shared clock", () => {
    assert.equal(settleToastRemaining(3200, 2000, 3200), 1200);
    assert.equal(settleToastRemaining(3200, 9999, 3200), 0);
    assert.equal(settleToastRemaining(1200, -100, 3200), 1200);
    assert.equal(settleToastRemaining(100, 0, 0), 0);
    assert.equal(toastProgressScale(1200, 3200), 0.375);
    assert.equal(toastProgressScale(0, 3200), 0);
    assert.equal(toastProgressScale(3200, 0), 0);
  });

  it("distinguishes warnings from errors and keeps explicit toast lifetimes", () => {
    appToast.clear();
    appToast.warning("请先选择工作区");
    appToast.info("已切换模式");
    appToast.success("已复制");
    appToast.error("无法打开文件", { durationMs: 0 });
    assert.deepEqual(useToastStore.getState().items.map((item) => [item.tone, item.durationMs]), [
      ["warning", 4800], ["info", 3200], ["success", 3200], ["error", 0],
    ]);
    appToast.clear();
  });

  it("returns null synchronously from peekHighlightedHtml for plain or uncached code", () => {
    assert.equal(peekHighlightedHtml("hello", "plain", "dark"), null);
    assert.equal(peekHighlightedHtml("const uncached = 42;", "typescript", "dark"), null);
  });

  it("maps each of the 6 palette presets to curated light/dark Shiki themes", () => {
    assert.equal(resolveShikiThemeName("light", "claude"), "github-light-default");
    assert.equal(resolveShikiThemeName("dark", "claude"), "vesper");
    assert.equal(resolveShikiThemeName("light", "harness"), "github-light-default");
    assert.equal(resolveShikiThemeName("dark", "harness"), "github-dark-default");
    assert.equal(resolveShikiThemeName("light", "aurora"), "catppuccin-latte");
    assert.equal(resolveShikiThemeName("dark", "aurora"), "tokyo-night");
    assert.equal(resolveShikiThemeName("light", "forest"), "everforest-light");
    assert.equal(resolveShikiThemeName("dark", "forest"), "everforest-dark");
    assert.equal(resolveShikiThemeName("light", "dusk"), "catppuccin-latte");
    assert.equal(resolveShikiThemeName("dark", "dusk"), "catppuccin-mocha");
    assert.equal(resolveShikiThemeName("light", "rose"), "rose-pine-dawn");
    assert.equal(resolveShikiThemeName("dark", "rose"), "rose-pine-moon");
  });

  it("keeps palette secondary text and links at WCAG AA contrast on their surfaces", () => {
    const css = fs.readFileSync(new URL("../src/styles/tokens.css", import.meta.url), "utf8");
    const readTokens = (selector: string) => {
      const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`));
      assert.ok(match, `Missing palette token block: ${selector}`);
      return Object.fromEntries(
        [...match[1].matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(([, name, value]) => [name, value.trim()])
      );
    };
    const contrastRatio = (foreground: string, background: string) => {
      const luminance = (hex: string) => {
        const channels = hex.slice(1).match(/../g)?.map((channel) => parseInt(channel, 16) / 255);
        assert.equal(channels?.length, 3, `Expected a hex color, received ${hex}`);
        const [r, g, b] = channels!.map((channel) =>
          channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
        );
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
      return (values[0] + 0.05) / (values[1] + 0.05);
    };

    const lightHarness = readTokens('[data-theme="light"][data-palette="harness"]');
    for (const backgroundName of [
      "--ui-bg-canvas", "--ui-bg-surface", "--ui-bg-elevated", "--ui-bg-sidebar", "--ui-bg-selector", "--ui-bg-code",
    ]) {
      const ratio = contrastRatio(lightHarness["--dsh-claude-link"], lightHarness[backgroundName]);
      assert.ok(ratio >= 4.5, `Harness light link on ${backgroundName} is ${ratio.toFixed(2)}:1`);
    }

    for (const [palette, backgroundName] of [
      ["harness", "--ui-bg-elevated"],
      ["harness", "--ui-bg-selector"],
      ["dusk", "--ui-bg-selector"],
      ["rose", "--ui-bg-selector"],
    ]) {
      const tokens = readTokens(`[data-theme="dark"][data-palette="${palette}"]`);
      const ratio = contrastRatio(tokens["--ui-text-muted"], tokens[backgroundName]);
      assert.ok(ratio >= 4.5, `${palette} dark muted text on ${backgroundName} is ${ratio.toFixed(2)}:1`);
    }
  });

  it("infers languages and reuses cached Shiki highlight output", async () => {
    assert.equal(inferLangFromPath("src/App.tsx"), "tsx");
    assert.equal(inferLangFromPath("src/main.rs"), "rust");
    assert.equal(inferLangFromPath("Dockerfile"), "dockerfile");
    assert.equal(inferLangFromPath("Makefile"), "make");
    assert.equal(inferLangFromPath("CMakeLists.txt"), "cmake");
    assert.equal(inferLangFromPath("notes.unknown"), "text");

    const html = await highlightCodeHtml("const cachedValue = 42;", "typescript", "dark");
    assert.ok(html?.includes("<pre"));
    assert.equal(peekHighlightedHtml("const cachedValue = 42;", "typescript", "dark"), html);
    assert.equal(await highlightCodeHtml("plain", "plain", "dark"), null);
    assert.equal(await highlightCodeHtml("unknown", "no-such-lang", "dark"), null);
  });

  it("keeps chat contrast corrections out of cached file previews", async () => {
    const args = ["const seconds = 60; // 一分钟", "typescript", "light", "forest"] as const;
    const preview = await highlightCodeHtml(...args);
    assert.ok(preview?.includes("<pre"));
    assert.equal(peekHighlightedHtml(...args, "chat"), null);
    const chat = await highlightCodeHtml(...args, "chat");
    assert.ok(chat?.includes("<pre"));
    assert.notEqual(chat, preview);
    assert.equal(peekHighlightedHtml(...args, "chat"), chat);
    assert.equal(peekHighlightedHtml(...args), preview);
  });

  it("extracts normalized bashCommandTitle from description/title and streaming args", () => {
    assert.equal(
      bashCommandTitle({ description: "  查找代理工具/池\n测试  ", command: "rg -n proxy src/" }),
      "查找代理工具/池 测试"
    );
    assert.equal(
      bashCommandTitle({ title: "运行单元测试", command: "pnpm test" }),
      "运行单元测试"
    );
    assert.equal(bashCommandTitle({ description: "   ", command: "ls -la" }), undefined);
    assert.deepEqual(
      extractPartialToolArgs('{"description":"查找代理工具/池","command":"rg'),
      { description: "查找代理工具/池" }
    );
  });

  it("transfers automatic collapse height into bottom spacer and consumes it as new content grows", () => {
    const collapsed = adjustBottomSpacerForAutoCollapse({
      currentSpacerPx: 0,
      prevContentHeight: 1200,
      nextContentHeight: 960,
      prevScrollHeight: 1200,
      nextScrollHeight: 960,
      clientHeight: 700,
      autoStick: true,
      absorbCollapse: true,
    });
    assert.equal(collapsed.nextSpacerPx, 240);
    assert.equal(collapsed.nextEffectiveScrollHeight, 1200);

    // Partial fill consumes spacer without growing effectiveScrollHeight.
    const partialFill = adjustBottomSpacerForAutoCollapse({
      currentSpacerPx: 240,
      prevContentHeight: 960,
      nextContentHeight: 1060,
      prevScrollHeight: 1200,
      nextScrollHeight: 1300,
      clientHeight: 700,
      autoStick: true,
      absorbCollapse: true,
    });
    assert.equal(partialFill.nextSpacerPx, 140);
    assert.equal(partialFill.nextEffectiveScrollHeight, 1200);

    // Manual scroll up (autoStick=false) never mutates spacer.
    const scrolledUp = adjustBottomSpacerForAutoCollapse({
      currentSpacerPx: 0,
      prevContentHeight: 1200,
      nextContentHeight: 960,
      prevScrollHeight: 1200,
      nextScrollHeight: 960,
      clientHeight: 700,
      autoStick: false,
      absorbCollapse: true,
    });
    assert.equal(scrolledUp.nextSpacerPx, 0);

    // Caps huge multi-step / task collapses so readable content stays in the viewport.
    const capped = adjustBottomSpacerForAutoCollapse({
      currentSpacerPx: 0,
      prevContentHeight: 2000,
      nextContentHeight: 1000,
      prevScrollHeight: 2000,
      nextScrollHeight: 1000,
      clientHeight: 700,
      autoStick: true,
      absorbCollapse: true,
    });
    assert.equal(capped.nextSpacerPx, 480);

    // Subtracts docked footer height and enforces explicit maxSpacerCapPx when provided.
    const footerAndCapBound = adjustBottomSpacerForAutoCollapse({
      currentSpacerPx: 0,
      prevContentHeight: 2000,
      nextContentHeight: 1200,
      prevScrollHeight: 2000,
      nextScrollHeight: 1200,
      clientHeight: 700,
      footerHeightPx: 140,
      maxSpacerCapPx: 300,
      autoStick: true,
      absorbCollapse: true,
    });
    assert.equal(footerAndCapBound.nextSpacerPx, 300);

    // Scrolling up in an idle session reclaims off-screen tail without moving the viewport.
    assert.deepEqual(
      trimBottomSpacerOnIdleScroll({
        currentSpacerPx: 300,
        contentHeight: 2000,
        scrollTop: 1100,
        clientHeight: 700,
        movedDown: false,
      }),
      { nextSpacerPx: 0, nextScrollTop: null }
    );

    // Scrolling down stops at the real bottom of content rather than rolling into blank spacer.
    assert.deepEqual(
      trimBottomSpacerOnIdleScroll({
        currentSpacerPx: 300,
        contentHeight: 2000,
        scrollTop: 1450,
        clientHeight: 700,
        movedDown: true,
      }),
      { nextSpacerPx: 0, nextScrollTop: 1300 }
    );

    // Sticky footer inside the scroll container shifts the true scroll floor down by footerHeightPx.
    assert.deepEqual(
      trimBottomSpacerOnIdleScroll({
        currentSpacerPx: 300,
        contentHeight: 2000,
        footerHeightPx: 140,
        scrollTop: 1450,
        clientHeight: 700,
        movedDown: true,
      }),
      { nextSpacerPx: 0, nextScrollTop: 1440 }
    );
    assert.deepEqual(
      trimBottomSpacerOnIdleScroll({
        currentSpacerPx: 300,
        contentHeight: 2000,
        footerHeightPx: 140,
        scrollTop: 1440,
        clientHeight: 700,
        movedDown: false,
      }),
      { nextSpacerPx: 0, nextScrollTop: null }
    );
  });

  it("annotates inline markdown references inside parentheses and converts bare md paths to clickable links", () => {
    assert.equal(isMarkdownFileRef("docs/workflow.md"), true);
    assert.equal(isMarkdownFileRef("docs/workflow.md#L10-L20"), true);
    assert.equal(isMarkdownFileRef("README.mdx"), true);
    assert.equal(isMarkdownFileRef("src/app.ts"), false);

    const ast: MdastNode = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "文档（README + " },
            { type: "inlineCode", value: "docs/workflow.md" },
            { type: "text", value: " 7.9 节 + docs/guide.md）已更新，详见 CHANGELOG.md 与 https://example.com/docs/a.md。" },
          ],
        },
        {
          type: "code",
          value: "docs/should-stay-plain.md",
        },
      ],
    };

    applyMarkdownFileLinksAst(ast);

    const paraChildren = ast.children?.[0]?.children ?? [];
    const inlineCodeNode = paraChildren.find((n) => n.type === "inlineCode");
    assert.equal(inlineCodeNode?.data?.hProperties?.["data-in-parens"], "true");

    const guideLink = paraChildren.find(
      (n) => n.type === "link" && (n as MdastNode & { url?: string }).url === "docs/guide.md"
    );
    assert.ok(guideLink);
    assert.equal(guideLink.data?.hProperties?.["data-in-parens"], "true");

    const changelogLink = paraChildren.find(
      (n) => n.type === "link" && (n as MdastNode & { url?: string }).url === "CHANGELOG.md"
    );
    assert.ok(changelogLink);
    assert.equal(changelogLink.data?.hProperties?.["data-in-parens"], undefined);

    const remoteUrlLink = paraChildren.find(
      (n) => n.type === "link" && (n as MdastNode & { url?: string }).url?.includes("example.com")
    );
    assert.equal(remoteUrlLink, undefined);
    assert.equal(ast.children?.[1]?.type, "code");
  });

  it("infers supported reasoning levels cleanly across model families when adding models", () => {
    const glm = inferModelCapabilities("glm-5.3-flash");
    assert.equal(glm.matched, true);
    assert.equal(glm.reasoning, true);
    assert.deepEqual(glm.input, ["text", "image"]);
    assert.deepEqual(glm.reasoningLevels.map((l) => l.level), ["low", "high", "max"]);

    const opus = inferModelCapabilities("claude-opus-4-6");
    assert.equal(opus.reasoning, true);
    assert.deepEqual(opus.reasoningLevels.map((l) => l.level), ["low", "medium", "high", "max"]);

    const codex = inferModelCapabilities("openai/gpt-5.2-codex");
    assert.equal(codex.reasoning, true);
    assert.deepEqual(codex.reasoningLevels.map((l) => l.level), ["low", "medium", "high", "xhigh"]);

    const nonReasoning = inferModelCapabilities("gpt-4o-mini");
    assert.deepEqual(nonReasoning.input, ["text", "image"]);
    assert.equal(nonReasoning.reasoning, false);
    assert.deepEqual(nonReasoning.reasoningLevels, []);

    assert.deepEqual(
      defaultReasoningLevelsForModel("unknown-custom", "anthropic-messages").map((l) => l.level),
      ["low", "medium", "high", "max"]
    );
    assert.equal(sameReasoningLevels(glm.reasoningLevels, defaultReasoningLevelsForModel("glm-5.4")), true);
  });

  it("offers only unused reasoning tiers and appends the tier after the last configured one", () => {
    const levels = (names: string[]) => names.map((level) => ({ level, apiValue: level }));
    assert.deepEqual(
      availableReasoningLevels(levels(["low", "high"]), "low"),
      ["minimal", "low", "medium", "xhigh", "max"]
    );
    assert.equal(nextReasoningLevel([]), "minimal");
    assert.equal(nextReasoningLevel(levels(["low"])), "medium");
    assert.equal(nextReasoningLevel(levels(["low", "high"])), "xhigh");
    assert.equal(nextReasoningLevel(levels(["low", "medium", "high"])), "xhigh");
    assert.equal(nextReasoningLevel(levels(["max"])), null);
    assert.equal(
      nextReasoningLevel(levels(["minimal", "low", "medium", "high", "xhigh", "max"])),
      null
    );
    assert.equal(nextReasoningLevel(levels(["custom"])), "minimal");
  });

  it("按完整型号区分图片输入，识别渠道、版本和本地标签", () => {
    for (const id of [
      " [VIP]GLM-5.3-Flash:free ", "us.anthropic.claude-opus-4-6-v1:0", "models/gemini-4-carbon",
      "Qwen/Qwen3-VL-8B-Instruct", "kimi-k2.5", "llama3.2-vision:11b", "google/gemma-3-27b-it", "pixtral-12b-2409",
    ]) {
      assert.deepEqual(inferModelCapabilities(id).input, ["text", "image"], id);
    }
    for (const id of [
      "glm-5.3", "o3-mini", "deepseek-r1", "qwen3-coder-plus", "kimi-k2-thinking",
      "gpt-4o-mini-tts", "gemini-embedding-001", "gemma3:1b", "",
    ]) {
      assert.deepEqual(inferModelCapabilities(id).input, ["text"], id);
    }
    assert.deepEqual(inferModelCapabilities("unknown-custom"), {
      matched: false, input: ["text"], reasoning: false, reasoningLevels: [],
    });
  });

  it("preloads reasoning tiers for the built-in vendor families", () => {
    const tiers = (id: string) => inferModelCapabilities(id).reasoningLevels.map((l) => l.level);
    assert.deepEqual(tiers("claude-sonnet-4-5-20250929"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("claude-opus-4-6"), ["low", "medium", "high", "max"]);
    assert.deepEqual(tiers("gpt-5.1-codex-max"), ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(tiers("gpt-oss-120b"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("gemini-3-flash-preview"), ["minimal", "low", "medium", "high"]);
    assert.deepEqual(tiers("grok-4.1-fast-reasoning"), ["low", "high"]);
    assert.deepEqual(tiers("grok-4.1-fast-non-reasoning"), []);
    assert.deepEqual(tiers("grok-code-fast-1"), ["low", "high"]);
    assert.deepEqual(tiers("deepseek-v4.1-flash"), ["low", "high", "max"]);
    assert.deepEqual(tiers("deepseek-v3.2-exp"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("kimi-k2.5"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("minimax-m2.1"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("glm-4.6"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("qwen3-max-thinking"), ["low", "medium", "high"]);
    assert.deepEqual(tiers("qwen3-coder-plus"), []);
    assert.deepEqual(tiers("Qwen/Qwen3-VL-8B-Instruct"), []);
    assert.deepEqual(tiers("openai/gpt-6.3-astra"), ["low", "medium", "high", "xhigh", "max"]);
  });

  it("summarizes consecutive MCP and custom tools without repeating verbs and formats running args", () => {
    const tZh = (key: string, vars?: Record<string, string | number>) => {
      const dict: Record<string, string> = {
        "tool.verb.read": "已读取",
        "tool.verb.other": "已执行 {name}",
        "tool.verb.otherMany": "已执行 {first} 等 {count} 项",
        "tool.running.bash": "正在运行命令",
        "tool.running.other": "正在执行 {name}",
      };
      let out = dict[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) out = out.replace(`{${k}}`, String(v));
      }
      return out;
    };
    const tEn = (key: string, vars?: Record<string, string | number>) => {
      const dict: Record<string, string> = {
        "tool.verb.read": "Read",
        "tool.verb.other": "Ran {name}",
        "tool.verb.otherMany": "Ran {count} tools ({first}…)",
        "tool.running.other": "Running {name}",
      };
      let out = dict[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) out = out.replace(`{${k}}`, String(v));
      }
      return out;
    };

    const threeMcpCalls = [
      { toolCallId: "1", toolName: "mcp__ssh__execute_command", argumentsObj: {}, status: "done" as const },
      { toolCallId: "2", toolName: "mcp__ssh__start_background_command", argumentsObj: {}, status: "done" as const },
      { toolCallId: "3", toolName: "mcp__ssh__get_background_command", argumentsObj: {}, status: "done" as const },
    ];
    assert.equal(
      summarizeCompletedCalls(threeMcpCalls, tZh as never, "zh-CN"),
      "已执行 ssh · execute_command 等 3 项"
    );
    assert.equal(
      summarizeCompletedCalls(threeMcpCalls, tEn as never, "en"),
      "Ran 3 tools (ssh · execute_command…)"
    );
    assert.equal(
      summarizeCompletedCalls(threeMcpCalls.slice(0, 2), tZh as never, "zh-CN"),
      "已执行 ssh · execute_command、start_background_command"
    );
    assert.equal(
      summarizeCompletedCalls(
        [{ toolCallId: "0", toolName: "read", argumentsObj: {}, status: "done" as const }, ...threeMcpCalls],
        tZh as never,
        "zh-CN"
      ),
      "已读取，已执行 ssh · execute_command 等 3 项"
    );
    assert.equal(formatCompactToolName("mcp__ssh__execute_command"), "ssh · execute_command");
    assert.equal(
      pickCompactToolArg({ command: "ps -eo pid,etime,cmd" }),
      "ps -eo pid,etime,cmd"
    );
    assert.equal(
      describeRunningCall(
        {
          toolCallId: "4",
          toolName: "mcp__ssh__execute_command",
          argumentsObj: { command: "ps -eo pid,etime,cmd | grep docker" },
          status: "running",
        },
        tZh as never
      ),
      "正在执行 ssh · execute_command · ps -eo pid,etime,cmd | grep docker"
    );
    // Streaming multi-line bash commands must stay single-line and hold raw command while `description` streams in.
    assert.equal(
      describeRunningCall(
        {
          toolCallId: "5",
          toolName: "bash",
          argumentsObj: { command: "cd /tmp\nnode - <<'EOF'\nconsole.log(1)\nEOF" },
          status: "streamingArgs",
        },
        tZh as never
      ),
      "正在运行命令"
    );
    const flatRunningBash = describeRunningCall(
      {
        toolCallId: "6",
        toolName: "bash",
        argumentsObj: { command: "cd /tmp\nnode - <<'EOF'\nconsole.log(1)\nEOF" },
        status: "running",
      },
      tZh as never
    );
    assert.equal(flatRunningBash.includes("\n"), false);
    assert.equal(flatRunningBash, "正在运行命令 · cd /tmp node - <<'EOF' console.log(1) EOF");
  });

  it("labels subagent control tools instead of falling back to raw tool names", () => {
    const dict: Record<string, string> = {
      "tool.subagent.spawn": "委派子智能体",
      "tool.subagent.sendMessage": "发送智能体消息",
      "tool.subagent.waitAgent": "等待后台任务或消息",
      "tool.running.other": "正在执行 {name}",
      "tool.verb.other": "已执行 {name}",
    };
    const t = (key: string, vars?: Record<string, string | number>) => {
      let out = dict[key] ?? key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) out = out.replace(`{${k}}`, String(v));
      }
      return out;
    };

    // `wait_agent` waits for any new input (background jobs and user steering included),
    // so it must not be labelled as a subagent-only wait.
    assert.equal(
      describeRunningCall(
        { toolName: "wait_agent", argumentsObj: { timeout_ms: 60000 }, status: "running" },
        t as never
      ),
      "等待后台任务或消息"
    );
    assert.equal(
      describeRunningCall(
        {
          toolName: "send_message",
          argumentsObj: { agent: "alpha", message: "hi" },
          status: "running",
        },
        t as never
      ),
      "发送智能体消息 · alpha"
    );
    assert.equal(
      describeRunningCall(
        {
          toolName: "subagent",
          argumentsObj: { description: "Verify edge case X" },
          status: "running",
        },
        t as never
      ),
      "委派子智能体 · Verify edge case X"
    );
    assert.equal(
      summarizeCompletedCalls(
        [{ toolName: "wait_agent", argumentsObj: {}, status: "done" }],
        t as never,
        "zh-CN"
      ),
      "等待后台任务或消息"
    );
    // Unknown tools keep the raw-name fallback.
    assert.equal(
      describeRunningCall(
        { toolName: "mcp__ssh__execute_command", argumentsObj: {}, status: "running" },
        t as never
      ),
      "正在执行 ssh · execute_command"
    );
  });

  it("folds leading live streaming tool calls into the trailing persisted process segment", () => {
    const persisted = [
      {
        kind: "message" as const,
        id: "u1",
        timestamp: "2026-01-01T00:00:00Z",
        message: { role: "user" as const, content: [{ type: "text" as const, text: "check" }], timestamp: 1 },
      },
      {
        kind: "message" as const,
        id: "a1",
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "assistant" as const,
          content: [{ type: "toolCall" as const, id: "tc1", name: "mcp__ssh__execute_command", arguments: {} }],
          api: "openai-completions" as const,
          provider: "p",
          model: "m",
          timestamp: 2,
        },
      },
      {
        kind: "message" as const,
        id: "tr1",
        timestamp: "2026-01-01T00:00:02Z",
        message: {
          role: "toolResult" as const,
          toolCallId: "tc1",
          toolName: "mcp__ssh__execute_command",
          content: [{ type: "text" as const, text: "ok" }],
          isError: false,
          timestamp: 3,
        },
      },
    ];
    assert.equal(hasTrailingProcessEntries(persisted, true), true);
    assert.equal(hasTrailingProcessToolCall(persisted), true);

    // Live tool call merges into the single trailing row, leaving subsequent answer text in streaming section.
    const mergedCount = countMergedStreamProcessPrefix(
      persisted,
      [
        { type: "toolCall", id: "tc2", name: "mcp__ssh__start_background_command", arguments: {} },
        { type: "text", text: "Done" },
      ],
      true,
      -1
    );
    assert.equal(mergedCount, 1);

    // Active streaming thinking block merges directly into the trailing process row so
    // "Analyzing request" replaces/hosts the top row without spawning a duplicate header.
    assert.equal(
      countMergedStreamProcessPrefix(persisted, [{ type: "thinking", thinking: "pondering" }], true, 0),
      1
    );
    assert.equal(
      countMergedStreamProcessPrefix(persisted, [{ type: "thinking", thinking: "" }], true, 0),
      1
    );
    // When thinking is hidden by settings, hidden thinking alone stays unmerged.
    assert.equal(
      countMergedStreamProcessPrefix(persisted, [{ type: "thinking", thinking: "pondering" }], false, 0),
      0
    );

    const withLive = [
      ...persisted,
      {
        kind: "message" as const,
        id: LIVE_PROCESS_ENTRY_ID,
        timestamp: "",
        message: {
          role: "assistant" as const,
          content: [{ type: "toolCall" as const, id: "tc2", name: "mcp__ssh__start_background_command", arguments: {} }],
          api: "openai-completions" as const,
          provider: "p",
          model: "m",
          timestamp: 0,
        },
      },
    ];
    const plan = planProcessSegments(withLive, true);
    assert.equal(plan.trailingSegmentKey, "seg-a1-0");
    assert.equal(plan.absorbed.has(LIVE_PROCESS_ENTRY_ID), true);
    assert.equal(plan.byEntry.get("a1")?.get(0)?.refs.length, 2);
  });

  it("maps semantic process icons for active stages and settled mixed rows", () => {
    assert.equal(resolveToolIconKind("edit"), "edit");
    assert.equal(resolveToolIconKind("write"), "write");
    assert.equal(resolveToolIconKind("read"), "read");
    assert.equal(resolveToolIconKind("bash"), "bash");
    assert.equal(resolveToolIconKind("grep"), "grep");

    // Live operation takes precedence over historical tool calls.
    assert.equal(
      resolveSummaryIconKind({
        runningToolName: "edit",
        liveThinking: false,
        toolNames: ["read", "bash"],
        hasThinking: true,
      }),
      "edit"
    );
    assert.equal(
      resolveSummaryIconKind({
        runningToolName: "read",
        toolNames: ["edit"],
      }),
      "read"
    );
    assert.equal(
      resolveSummaryIconKind({
        liveThinking: true,
        toolNames: ["bash", "edit"],
        hasThinking: true,
      }),
      "thinking"
    );

    // Settled rows prioritize file edits/writes > commands > reads > thinking.
    assert.equal(
      resolveSummaryIconKind({ toolNames: ["read", "edit", "bash"], hasThinking: true }),
      "edit"
    );
    assert.equal(
      resolveSummaryIconKind({ toolNames: ["write", "bash"], hasThinking: true }),
      "write"
    );
    assert.equal(
      resolveSummaryIconKind({ toolNames: ["bash"], hasThinking: true }),
      "bash"
    );
    assert.equal(resolveSummaryIconKind({ toolNames: [], hasThinking: true }), "thinking");
    assert.equal(resolveSummaryIconKind({ errorCount: 1, toolNames: ["edit"] }), "error");
    assert.equal(resolveSummaryIconKind({ awaitingFollowup: true }), "thinking");
    assert.equal(resolveSummaryIconKind({ hasThinking: true }), "thinking");
    assert.equal(resolveSummaryIconKind({ toolNames: ["unknown_tool"] }), "bash");
    assert.equal(resolveSummaryIconKind({ toolNames: ["read", "grep"] }), "read");

    const mappings: Record<string, string> = {
      ask_user: "question",
      timeline_read: "read",
      exit_plan_mode: "plan",
      get_goal: "goal",
      create_goal: "goal",
      update_goal: "goal",
      subagent: "subagent",
      subagent_fork: "fork",
      list_subagent_models: "cpu",
      list_agents: "users",
      send_message: "send",
      wait_agent: "clock",
      interrupt_agent: "interrupt",
      web_search: "web",
      web_fetch: "web",
      record_verification: "verify",
      todo_write: "todo",
      timeline_tree: "timeline",
      unknown_tool: "bash",
      find: "find",
      ls: "ls",
    };
    for (const [toolName, kind] of Object.entries(mappings)) {
      assert.equal(resolveToolIconKind(toolName), kind, toolName);
    }
  });

  it("never triggers a downward slide when restoring clamped scrollTop after an auto-collapse spacer swap", () => {
    assert.equal(
      resolveSlideGrowthPx({ movedPx: 110, grewPx: 0, restoredClamp: true }),
      0
    );
    assert.equal(
      resolveSlideGrowthPx({ movedPx: 110, grewPx: 110, restoredClamp: true }),
      0
    );
    assert.equal(
      resolveSlideGrowthPx({ movedPx: 80, grewPx: 0, restoredClamp: false }),
      0
    );
    assert.equal(
      resolveSlideGrowthPx({ movedPx: 42, grewPx: 60, restoredClamp: false }),
      42
    );
  });

  it("merges consecutive or repeated read/write/edit calls on the same normalized file path", () => {
    const merged = mergeFileToolCalls([
      {
        toolCallId: "t1",
        toolName: "read",
        argumentsObj: { file_path: "e:\\PRAgent\\src\\App.tsx" },
        status: "done" as const,
        durationMs: 12,
      },
      {
        toolCallId: "t2",
        toolName: "bash",
        argumentsObj: { command: "pnpm lint" },
        status: "done" as const,
        durationMs: 40,
      },
      {
        toolCallId: "t3",
        toolName: "edit",
        argumentsObj: { file_path: "E:/PRAgent/src/App.tsx" },
        status: "done" as const,
        durationMs: 25,
        details: { addedLines: 5, removedLines: 2 },
      },
      {
        toolCallId: "t4",
        toolName: "edit",
        argumentsObj: { file_path: "E:/PRAgent/src/App.tsx" },
        status: "running" as const,
        details: { addedLines: 3, removedLines: 0 },
      },
    ]);

    assert.equal(merged.length, 2);
    assert.equal(merged[0].kind, "file");
    assert.equal(merged[0].mergedCalls?.length, 3);
    assert.equal(merged[0].latestOp, "edit");
    assert.equal(merged[0].readCount, 1);
    assert.equal(merged[0].editCount, 2);
    assert.equal(merged[0].addedLines, 8);
    assert.equal(merged[0].removedLines, 2);
    assert.equal(merged[0].call.status, "running");
    assert.equal(merged[1].kind, "single");
    assert.equal(merged[1].call.toolCallId, "t2");
  });

  it("sanitizes experience preferences cleanly and preserves valid fields", () => {
    const sanitized = sanitizeExperiencePrefs({
      palettePreset: "harness",
      homeLayout: "studio",
      processLayout: "invalid" as unknown as "column",
      collapseTiming: "immediate",
      turnNavPosition: "right-center",
      composerMarkdownEnabled: true,
      chatContentWidth: 960,
    });

    assert.equal(sanitized.palettePreset, "harness");
    assert.equal(sanitized.homeLayout, "studio");
    assert.equal(sanitized.processLayout, DEFAULT_EXPERIENCE_PREFS.processLayout);
    assert.equal(sanitized.collapseTiming, "immediate");
    assert.equal(sanitized.turnNavPosition, "right-center");
    assert.equal(sanitized.composerMarkdownEnabled, true);
    assert.equal(sanitized.sendFlightEnabled, DEFAULT_EXPERIENCE_PREFS.sendFlightEnabled);
    assert.equal(sanitized.chatContentWidth, 960);

    assert.equal(clampChatContentWidth(300), 520);
    assert.equal(clampChatContentWidth(2400), 1600);
    assert.equal(sanitizeExperiencePrefs({ chatContentWidth: 200 }).chatContentWidth, 520);
    assert.equal(sanitizeExperiencePrefs({ chatContentWidth: "bad" }).chatContentWidth, null);
    assert.equal(sanitizeExperiencePrefs({}).chatContentWidth, null);
  });

  it("tracks revision lineage chains across forked session paths in memory/storage", () => {
    const store = new Map<string, string>();
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
      clear: () => { store.clear(); },
      key: () => null,
      length: 0,
    };

    recordRevision({
      sessionId: "s2",
      sessionPath: "/tmp/s2.jsonl",
      title: "Edited prompt",
      parentSessionPath: "/tmp/s1.jsonl",
      parentEntryId: "e1",
      kind: "edit",
      createdAt: 1000,
    });
    recordRevision({
      sessionId: "s3",
      sessionPath: "/tmp/s3.jsonl",
      title: "Rerun prompt",
      parentSessionPath: "/tmp/s2.jsonl",
      parentEntryId: "e2",
      kind: "rerun",
      createdAt: 2000,
    });

    assert.equal(isSupersededSessionPath("/tmp/s1.jsonl"), true);
    assert.equal(isSupersededSessionPath("/tmp/s2.jsonl"), true);
    assert.equal(isSupersededSessionPath("/tmp/s3.jsonl"), false);

    const chain = getRevisionChain("/tmp/s2.jsonl");
    assert.equal(chain.length, 3);
    assert.deepEqual(
      chain.map((r) => r.sessionPath),
      ["/tmp/s1.jsonl", "/tmp/s2.jsonl", "/tmp/s3.jsonl"]
    );
  });
});

describe("progress rules plugin contract", () => {
  it("keeps the built-in plugin manifest and host settings shell aligned", () => {
    const pluginJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, "plugins/progress-rules/plugin.json"), "utf8")
    ) as {
      id: string;
      version: string;
      runtime: string;
      agent?: { requestContext?: boolean; afterStep?: boolean };
      panels?: Array<{ id: string; placement?: string; ui?: string }>;
    };
    assert.equal(pluginJson.id, BUILTIN_PROGRESS_RULES_PLUGIN_ID);
    assert.equal(pluginJson.runtime, "service");
    assert.equal(pluginJson.agent?.requestContext, true);
    assert.equal(pluginJson.agent?.afterStep, true);
    assert.deepEqual(pluginJson.panels?.map((panel) => panel.id), ["settings"]);
    assert.equal(pluginJson.panels?.[0]?.placement, "settings");
    assert.equal(pluginJson.panels?.[0]?.ui, "ui.html");

    const builtin = listBuiltinPlugins().find(
      (item) => item.id === BUILTIN_PROGRESS_RULES_PLUGIN_ID
    );
    assert.ok(builtin);
    assert.equal(builtin.version, pluginJson.version);
    assert.deepEqual(builtin.panels?.map((panel) => panel.id), ["settings"]);

    const modal = fs.readFileSync(
      path.join(ROOT, "src/components/settings/SettingsModal.tsx"),
      "utf8"
    );
    assert.equal(modal.includes('id: "progressRules"'), false);
    assert.equal(modal.includes("ProgressRulesSettings"), false);
    const store = fs.readFileSync(path.join(ROOT, "src/stores/useAppStore.ts"), "utf8");
    assert.equal(store.includes('| "progressRules"'), false);
  });

  it("keeps the built-in instructions plugin manifest aligned and out of the settings nav", () => {
    const pluginJson = JSON.parse(
      fs.readFileSync(path.join(ROOT, "plugins/instructions/plugin.json"), "utf8")
    ) as {
      id: string;
      version: string;
      runtime: string;
      permissions?: string[];
      agent?: { requestContext?: boolean };
      panels?: Array<{ id: string; placement?: string; ui?: string }>;
    };
    assert.equal(pluginJson.id, BUILTIN_INSTRUCTIONS_PLUGIN_ID);
    assert.equal(pluginJson.runtime, "service");
    assert.equal(pluginJson.agent?.requestContext, true);
    assert.deepEqual(pluginJson.panels?.map((panel) => panel.id), ["settings"]);
    assert.equal(pluginJson.panels?.[0]?.placement, "settings");
    assert.equal(pluginJson.panels?.[0]?.ui, "ui.html");

    const builtin = listBuiltinPlugins().find(
      (item) => item.id === BUILTIN_INSTRUCTIONS_PLUGIN_ID
    );
    assert.ok(builtin);
    assert.equal(builtin.version, pluginJson.version);
    assert.equal(builtin.enabled, false);
    assert.deepEqual(builtin.permissions, pluginJson.permissions);

    const modal = fs.readFileSync(
      path.join(ROOT, "src/components/settings/SettingsModal.tsx"),
      "utf8"
    );
    assert.equal(modal.includes('id: "instructions"'), false);
    assert.equal(modal.includes("InstructionsSettings"), false);
    const store = fs.readFileSync(path.join(ROOT, "src/stores/useAppStore.ts"), "utf8");
    assert.equal(store.includes('| "instructions"'), false);
  });
});

describe("todoList helpers", () => {
  it("summarizes progress and selects the current item", () => {
    const summary = summarizeTodoList([
      { id: "inspect", content: "Inspect files", status: "completed" },
      { id: "edit", content: "Implement todoList", status: "in_progress" },
      { id: "test", content: "Run tests", status: "pending" },
      { id: "docs", content: "Update docs", status: "pending" },
    ]);
    assert.equal(summary.total, 4);
    assert.equal(summary.completed, 1);
    assert.equal(summary.inProgress, 1);
    assert.equal(summary.pending, 2);
    assert.equal(summary.progress, 0.25);
    assert.equal(summary.allCompleted, false);
    assert.equal(summary.current?.id, "edit");

    const noActive = summarizeTodoList([
      { id: "done", content: "Done", status: "completed" },
      { id: "next", content: "Next", status: "pending" },
      { id: "later", content: "Later", status: "pending" },
    ]);
    assert.equal(noActive.current?.id, "next");
  });

  it("handles empty and completed lists", () => {
    const empty = summarizeTodoList(undefined);
    assert.equal(empty.total, 0);
    assert.equal(empty.progress, 0);
    assert.equal(empty.allCompleted, false);
    assert.equal(empty.current, null);

    const done = summarizeTodoList([
      { id: "a", content: "A", status: "completed" },
      { id: "b", content: "B", status: "completed" },
    ]);
    assert.equal(done.completed, 2);
    assert.equal(done.progress, 1);
    assert.equal(done.allCompleted, true);
    assert.equal(done.current, null);
  });

  it("normalizes task text and maps status labels", () => {
    assert.equal(normalizeTodoText("  run   tests\n now "), "run tests now");
    assert.equal(todoStatusI18nKey("pending"), "todo.status.pending");
    assert.equal(todoStatusI18nKey("in_progress"), "todo.status.inProgress");
    assert.equal(todoStatusI18nKey("completed"), "todo.status.completed");
  });
});

describe("liveFileStats", () => {
  it("counts write lines without treating a trailing newline as an extra line", () => {
    assert.equal(countTextLines(""), 0);
    assert.equal(countTextLines("a"), 1);
    assert.equal(countTextLines("a\n"), 1);
    assert.equal(countTextLines("a\nb"), 2);
    assert.equal(countTextLines("a\r\nb\r\n"), 2);
  });

  it("diffs edit snippets by line with common prefix/suffix trimming", () => {
    assert.deepEqual(diffLineCounts("keep\na\nb\nkeep", "keep\na\nc\nd\nkeep"), {
      addedLines: 2,
      removedLines: 1,
    });
    assert.deepEqual(diffLineCounts("", "a\nb"), { addedLines: 2, removedLines: 0 });
    assert.deepEqual(diffLineCounts("a\nb", ""), { addedLines: 0, removedLines: 2 });
    assert.deepEqual(diffLineCounts("same", "same"), { addedLines: 0, removedLines: 0 });
  });

  it("derives live write/edit stats from partially streamed arguments", () => {
    assert.deepEqual(getLiveFileStats("write", { path: "a.ts", content: "l1\nl2" }), {
      kind: "write",
      lines: 2,
    });
    assert.deepEqual(
      getLiveFileStats("edit", { file_path: "a.ts", old_string: "one", new_string: "one\ntwo" }),
      { kind: "edit", addedLines: 1, removedLines: 0 }
    );
    assert.equal(getLiveFileStats("write", { file_path: "a.ts" }), null);
    assert.equal(getLiveFileStats("read", { file_path: "a.ts" }), null);
    // `new_string` still streaming: do not advertise deletions until replacement text arrives.
    assert.equal(getLiveFileStats("edit", { file_path: "a.ts", old_string: "one" }), null);
  });

  it("derives canonical edit stats from literal replacement arguments", () => {
    assert.deepEqual(
      getLiveFileStats("edit", {
        file_path: "a.ts",
        old_string: "one\ntwo",
        new_string: "one\nthree",
      }),
      { kind: "edit", addedLines: 1, removedLines: 1 }
    );
    assert.deepEqual(
      getLiveFileStats("edit", { file_path: "a.ts", old_string: "one", new_string: "" }),
      { kind: "edit", addedLines: 0, removedLines: 1 }
    );
    // Removed snapshot and camelCase fields are not interpreted as canonical edits.
    assert.equal(
      getLiveFileStats("edit", { path: "a.ts", oldText: "one", newText: "one\ntwo" }),
      null
    );
    assert.equal(
      getLiveFileStats("edit", { file_path: "a.ts", edits: [{ op: "delete", start: 3, end: 3, content: "" }] }),
      null
    );
  });

  it("decodes only complete batch objects across arbitrary packet boundaries", () => {
    const file_path = 'dir/a"b.txt';
    const edits = [
      { old_string: 'a{"quoted"}', new_string: "b\\\nc" },
      { old_string: "drop", new_string: "" },
    ];
    for (const args of [{ edits, file_path }, { file_path, edits }]) {
      const raw = JSON.stringify(args);
      const ends = edits.map(edit => raw.indexOf(JSON.stringify(edit)) + JSON.stringify(edit).length);
      const read = createPartialEditBatch();
      for (let i = 1; i <= raw.length; i++) {
        const partial = read(raw.slice(0, i));
        const count = ends.filter(end => end <= i).length;
        assert.deepEqual(partial?.edits ?? [], edits.slice(0, count));
      }
      assert.deepEqual(read(raw), args);
    }
  });

  it("counts completed literal replacements in a batch, including deletions", () => {
    const first = { old_string: "a", new_string: "b", replace_all: true };
    const partial = { old_string: "c" };
    const invalid = [null, {}, partial, { ...first, new_string: "a" }, { ...first, replace_all: 1 }];
    assert.equal(getLiveFileStats("edit", { edits: invalid }), null);
    assert.deepEqual(getLiveFileStats("edit", { edits: [first, ...invalid] }), { kind: "batch", blocks: 1 });
    assert.deepEqual(getLiveFileStats("edit", { edits: [first, { ...partial, new_string: "" }] }),
      { kind: "batch", blocks: 2 });
  });

  it("reads code_refactor files but only reports applied writes as changes", () => {
    const file = (path: string, extra: Record<string, unknown> = {}) => ({
      path,
      addedLines: 2,
      removedLines: 1,
      hunks: [],
      diff: "",
      ...extra,
    });
    const preview = {
      fileUnchanged: true,
      files: [file("src/a.ts"), file("src/b.ts", { recordedPath: "src/real/b.ts" })],
    };
    assert.equal(isCodeRefactorWrite(preview), false);
    assert.deepEqual(codeRefactorModifiedPaths(preview), []);
    assert.deepEqual(toolModifiedPaths("code_refactor", false, preview), []);
    assert.deepEqual(
      readCodeRefactorFiles(preview).map((entry) => entry.path),
      ["src/a.ts", "src/b.ts"]
    );

    const applied = {
      files: [file("src/a.ts"), file("src/b.ts", { recordedPath: "src/real/b.ts" })],
    };
    assert.equal(isCodeRefactorWrite(applied), true);
    assert.deepEqual(codeRefactorModifiedPaths(applied), ["src/a.ts", "src/real/b.ts"]);
    assert.deepEqual(toolModifiedPaths("code_refactor", false, applied), ["src/a.ts", "src/real/b.ts"]);
    assert.deepEqual(toolModifiedPaths("code_refactor", true, applied), []);
    const label = (details: ToolResultDetails) => summarizeCompletedCalls(
      [{ toolName: "code_refactor", details }], key => key, "zh-CN"
    );
    assert.equal(label(preview), "tool.codeRefactor");
    assert.equal(label(applied), "tool.verb.codeRefactor");
    assert.equal(describeRunningCall({ toolName: "code_refactor", argumentsObj: { previewId: "abc" } }, key => key), "tool.running.codeRefactor");

    // 影响查询没有逐文件差异，缺失或空白记录不计为写入。
    assert.deepEqual(toolModifiedPaths("code_refactor", false, { fileUnchanged: true }), []);
    assert.deepEqual(readCodeRefactorFiles(undefined), []);
    assert.deepEqual(readCodeRefactorFiles({ files: [file(""), file("  ")] }), []);
    assert.equal(isCodeRefactorWrite({ files: [] }), false);

    assert.deepEqual(toolModifiedPaths("edit", false, { path: "src/a.ts" }), ["src/a.ts"]);
    assert.deepEqual(toolModifiedPaths("write", false, { path: "src/b.ts" }), ["src/b.ts"]);
    assert.deepEqual(toolModifiedPaths("write", false, { path: "" }), []);
    assert.deepEqual(toolModifiedPaths("write", false, { fileUnchanged: true, path: "src/b.ts" }), []);
    assert.deepEqual(toolModifiedPaths("edit", true, { path: "src/a.ts" }), []);
    assert.deepEqual(toolModifiedPaths("bash", false, {}), []);
  });

  it("separates recoverable edit/read misses from hard tool failures", () => {
    const missCall = {
      status: "error",
      toolName: "edit",
      details: { recoverableMiss: true, errorKind: "edit_not_found" },
      durationMs: 2,
    };
    const hardCall = {
      status: "error",
      toolName: "write",
      durationMs: 5,
    };
    assert.equal(toolOutcome(missCall), "miss");
    assert.equal(toolOutcome(hardCall), "failed");
    const summary = summarizeToolOutcomes([missCall]);
    assert.equal(summary.missed, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.errorCount, 0);
    const mixed = summarizeToolOutcomes([missCall, hardCall]);
    assert.equal(mixed.missed, 1);
    assert.equal(mixed.failed, 1);
    assert.equal(mixed.errorCount, 1);
  });
});
