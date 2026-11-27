import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compactDiffFileLabels,
  computeCacheHitRatePct,
  computeSessionMetrics,
  expandPromptTemplateSinglePass,
  extractPartialToolArgs,
  extractUserPromptText,
  filterScopedModels,
  formatCacheHitRate,
  formatElapsedDuration,
  formatTtftDuration,
  isGoalContinuePrompt,
  nextPermissionPolicy,
  normalizePermissionPolicy,
  normalizeWorkspacePathKey,
  toRelativeDisplayPath,
} from "../src/lib/agentHelpers.ts";
import { groupEntriesIntoTurns, summarizeTurnDiff, windowTurnGroups } from "../src/lib/chatTurns.ts";
import { planProcessSegments } from "../src/lib/processSegments.ts";
import { getContextBreakdown } from "../src/lib/contextStats.ts";
import { advanceSmoothCursor, computeReasoningStep } from "../src/lib/streamSmoothing.ts";
import { splitStreamingMarkdownBlocks } from "../src/lib/markdownBlocks.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
    assert.deepEqual(summary, { fileCount: 2, addedLines: 41, removedLines: 8 });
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

  it("computes uncapped window height and GPU capped translateY steps", () => {
    const growing = computeReasoningStep({
      textHeightPx: 142.3,
      currentOffsetPx: 0,
      capPx: 280,
      sinceLastStepMs: null,
    });
    assert.deepEqual(growing, {
      windowHeightPx: 143,
      capped: false,
      targetOffsetPx: 0,
      transitionMs: 110,
    });

    const slowWrap = computeReasoningStep({
      textHeightPx: 320,
      currentOffsetPx: 20,
      capPx: 280,
      sinceLastStepMs: 400,
    });
    assert.equal(slowWrap.capped, true);
    assert.equal(slowWrap.windowHeightPx, 280);
    assert.equal(slowWrap.targetOffsetPx, 40);
    assert.equal(slowWrap.transitionMs, 360);

    const largeBurst = computeReasoningStep({
      textHeightPx: 500,
      currentOffsetPx: 20,
      capPx: 280,
      sinceLastStepMs: 400,
    });
    assert.equal(largeBurst.targetOffsetPx, 220);
    assert.ok(largeBurst.transitionMs <= 160);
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
});
