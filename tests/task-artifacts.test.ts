import assert from "node:assert/strict";
import test from "node:test";
import { isValidTaskArtifactUrl } from "../src/lib/taskArtifacts.ts";

test("task artifact URLs require https without credentials, query or backslashes", () => {
  for (const valid of [
    "https://example.com",
    "https://example.com/report#results",
    "HTTPS://EXAMPLE.COM/REPORT",
  ]) {
    assert.equal(isValidTaskArtifactUrl(valid), true, valid);
  }
  for (const invalid of [
    "",
    "   ",
    "http://example.com/report",
    "ftp://example.com/report",
    "https:example.com",
    "https://example.com/?key=secret",
    "https://example.com/path\\evil",
    "https://user:secret@example.com/report",
    "https://user@example.com/report",
    "https://",
    `https://example.com/${"a".repeat(2040)}`,
    "https://example.com/a\u0000b",
  ]) {
    assert.equal(isValidTaskArtifactUrl(invalid), false, invalid);
  }
});
