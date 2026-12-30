import assert from "node:assert/strict";
import test from "node:test";
import { initialSourceCaretOffset } from "../src/lib/sourceNavigation.ts";

test("initial source caret skips leading indentation on the target line", () => {
  assert.equal(initialSourceCaretOffset("    let a = 1;\nfn main() {}", 1), 4);
  assert.equal(initialSourceCaretOffset("first\r\n\t\tvalue = 2\r\n", 2), "first\r\n".length + 2);
  assert.equal(initialSourceCaretOffset("fn main() {}", 1), 0);
  // Blank or out-of-range lines fall back to the line start without throwing.
  assert.equal(initialSourceCaretOffset("   \nnext", 1), 0);
  assert.equal(initialSourceCaretOffset("   \nnext", 2), 4);
  assert.equal(initialSourceCaretOffset("abc", 99), 0);
});
