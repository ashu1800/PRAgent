import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeReleaseNotes,
  releaseBody,
  releaseSubject,
  splitClauses,
} from "../scripts/releaseNotes.mjs";

describe("release notes formatting", () => {
  it("splits a one-line summary into bullets", () => {
    const notes = normalizeReleaseNotes(
      "修复进度浮层被裁切的问题，修正模型单价档位误匹配，新增过程纪律提醒"
    );
    assert.equal(
      notes,
      ["- 修复进度浮层被裁切的问题", "- 修正模型单价档位误匹配", "- 新增过程纪律提醒"].join("\n")
    );
  });

  it("keeps commas nested inside brackets", () => {
    assert.deepEqual(splitClauses("新增提醒（默认连续 15 步，未输出正文），修复拖拽"), [
      "新增提醒（默认连续 15 步，未输出正文）",
      "修复拖拽",
    ]);
  });

  it("leaves a single clause untouched", () => {
    assert.equal(normalizeReleaseNotes("修复拖拽失效"), "修复拖拽失效");
  });

  it("decodes escaped newlines and bulletizes plain lines", () => {
    assert.equal(
      normalizeReleaseNotes("修复拖拽失效\\n修正模型单价"),
      ["- 修复拖拽失效", "- 修正模型单价"].join("\n")
    );
  });

  it("preserves authored Markdown lists and blank lines", () => {
    const input = ["修复拖拽失效", "", "- 修正模型单价", "- 新增过程纪律"].join("\n");
    assert.equal(normalizeReleaseNotes(input), input);
  });

  it("collapses runs of blank lines but keeps paragraph breaks", () => {
    const input = "## 修复\n\n\n\n第一段\n\n第二段";
    assert.equal(normalizeReleaseNotes(input), "## 修复\n\n第一段\n\n第二段");
  });

  it("derives commit subject and body from a multi-line summary", () => {
    const input = "修复拖拽失效\n\n- 修正模型单价\n- 新增过程纪律";
    assert.equal(releaseSubject(input), "修复拖拽失效");
    assert.equal(releaseBody(input), "- 修正模型单价\n- 新增过程纪律");
  });

  it("returns empty values for an empty summary", () => {
    assert.equal(normalizeReleaseNotes(""), "");
    assert.equal(releaseSubject(""), "");
    assert.equal(releaseBody(""), "");
  });
});
