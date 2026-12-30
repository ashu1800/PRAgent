import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findTerminalMatchesInLine } from "../src/lib/terminalSearch.ts";

describe("terminal search column mapping", () => {
  it("maps ASCII and CJK prefixes to display columns instead of UTF-16 indices", () => {
    const hits = findTerminalMatchesInLine("PRE 中文测试 TARGETWORD END", "TARGETWORD");
    assert.deepEqual(hits, [{ col: 13, length: 10 }]);
  });

  it("computes wide length for CJK and emoji queries and finds multiple matches", () => {
    assert.deepEqual(findTerminalMatchesInLine("中文 abc 中文", "中文"), [
      { col: 0, length: 4 },
      { col: 9, length: 4 },
    ]);
    assert.deepEqual(findTerminalMatchesInLine("🙂🙂 marker", "marker"), [{ col: 5, length: 6 }]);
    assert.deepEqual(findTerminalMatchesInLine("plain text", "missing"), []);
  });
});
