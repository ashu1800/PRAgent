import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { computeHighlight } from "../src/lib/content/highlight.ts";
import { highlightCodeHtml, peekHighlightedHtml, resolveShikiThemeName } from "../src/lib/shiki.ts";
import { PALETTE_PRESETS } from "../src/lib/experiencePrefs.ts";

const SAMPLE = "const seconds = 60; // 一分钟";

describe("background highlight compute", () => {
  it("highlights valid input and distinguishes chat from preview output", async () => {
    const base = { code: SAMPLE, lang: "typescript", themeName: "everforest-light" };
    const preview = await computeHighlight({ ...base, surface: "preview" });
    const chat = await computeHighlight({ ...base, surface: "chat" });
    assert.ok(preview?.includes("<pre"));
    assert.ok(chat?.includes("<pre"));
    assert.notEqual(chat, preview);
  });

  it("returns null for invalid languages and throws for unknown themes", async () => {
    assert.equal(await computeHighlight({ code: "plain", lang: "plain", themeName: "no-such-theme", surface: "preview" }), null);
    assert.equal(await computeHighlight({ code: "x", lang: "no-such-lang", themeName: "no-such-theme", surface: "chat" }), null);
    await assert.rejects(computeHighlight({ code: SAMPLE, lang: "typescript", themeName: "no-such-theme", surface: "preview" }));
  });

  it("loads a working Shiki theme for every palette preset and color mode", async () => {
    for (const preset of PALETTE_PRESETS) {
      for (const mode of ["light", "dark"] as const) {
        const themeName = resolveShikiThemeName(mode, preset);
        const html = await computeHighlight({ code: SAMPLE, lang: "typescript", themeName, surface: "chat" });
        assert.ok(html?.includes('class="shiki'), `palette=${preset} mode=${mode} theme=${themeName} should highlight`);
      }
    }
  });
});

describe("main-thread highlight scheduling", () => {
  it("returns null for an already-aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    assert.equal(
      await highlightCodeHtml("const abortedBefore = 1;", "typescript", "dark", "aurora", "preview", {
        signal: controller.signal,
        priority: "visible",
      }),
      null
    );
  });

  it("dedupes identical requests and keeps the task alive when one subscriber cancels", async () => {
    const code = "const dedupedVisible = 1; // subscriber cancellation";
    const first = new AbortController();
    const second = new AbortController();
    const p1 = highlightCodeHtml(code, "typescript", "dark", "aurora", "preview", {
      signal: first.signal,
      priority: "visible",
    });
    const p2 = highlightCodeHtml(code, "typescript", "dark", "aurora", "preview", {
      signal: second.signal,
      priority: "visible",
    });
    first.abort();
    assert.equal(await p1, null);
    const html = await p2;
    assert.ok(html?.includes("<pre"));
    assert.equal(peekHighlightedHtml(code, "typescript", "dark", "aurora", "preview"), html);
  });

  it("aborts the shared task when every subscriber cancels and can recover afterwards", async () => {
    const code = "const allCancelled = 1; // abort shared task";
    const first = new AbortController();
    const second = new AbortController();
    const p1 = highlightCodeHtml(code, "typescript", "dark", "aurora", "preview", {
      signal: first.signal,
      priority: "visible",
    });
    const p2 = highlightCodeHtml(code, "typescript", "dark", "aurora", "preview", {
      signal: second.signal,
      priority: "visible",
    });
    first.abort();
    second.abort();
    assert.equal(await p1, null);
    assert.equal(await p2, null);
    assert.equal(peekHighlightedHtml(code, "typescript", "dark", "aurora", "preview"), null);

    const html = await highlightCodeHtml(code, "typescript", "dark", "aurora", "preview", { priority: "visible" });
    assert.ok(html?.includes("<pre"));
  });
});
