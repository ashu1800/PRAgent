import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  computeCacheHitRatePct,
  computeSessionMetrics,
  expandPromptTemplateSinglePass,
  extractUserPromptText,
  filterScopedModels,
  formatCacheHitRate,
  formatElapsedDuration,
  formatTtftDuration,
  isGoalContinuePrompt,
  nextPermissionPolicy,
  normalizePermissionPolicy,
  normalizeWorkspacePathKey,
} from "../src/lib/agentHelpers.ts";
import { groupEntriesIntoTurns } from "../src/lib/chatTurns.ts";
import { getContextBreakdown } from "../src/lib/contextStats.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
});
