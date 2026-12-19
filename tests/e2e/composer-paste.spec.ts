import { expect, test, type Locator, type Page } from "@playwright/test";

/**
 * The composer is a contenteditable div: the visible text is its textContent
 * (inline `@"path"` tokens render as basename chips), while the draft string
 * sent to the agent still carries the full `@"path"` references.
 */

async function selectRange(input: Locator, start: number, end: number) {
  await input.evaluate((element, [from, to]) => {
    const text = element.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, from, text, to);
  }, [start, end]);
}

/** Paste `type`-typed file data without any usable path payload. */
async function pasteFile(input: Locator, type: string, name = "clipboard-file") {
  await input.evaluate((element, [mimeType, fileName]) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["fixture"], fileName, { type: mimeType }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, [type, name]);
}

/** Intercept `agent_prompt` payloads without touching the IPC mock fixture. */
async function capturePrompts(page: Page) {
  await page.evaluate(() => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }).__TAURI_INTERNALS__;
    const prev = internals.invoke;
    const captured: string[] = [];
    (window as unknown as { __capturedPrompts?: string[] }).__capturedPrompts = captured;
    internals.invoke = (cmd: string, args: unknown, opts: unknown) => {
      if (cmd === "agent_prompt") captured.push((args as { text: string }).text);
      return prev.call(internals, cmd, args, opts);
    };
  });
}

const capturedPrompts = (page: Page) =>
  page.evaluate(() => (window as unknown as { __capturedPrompts?: string[] }).__capturedPrompts ?? []);

test("a selection update after dismissing file completion does not reopen the same query", async ({ page }) => {
  await page.goto("/?scenario=session");
  const editor = page.locator("[data-composer-input]");
  const options = page.getByRole("listbox").getByRole("option");
  await editor.fill("@format");
  await expect(options).toHaveCount(2);
  await page.locator("[data-chat-content]").dispatchEvent("pointerdown");
  await expect(options).toHaveCount(0);
  await page.evaluate(() => document.dispatchEvent(new Event("selectionchange")));
  await page.waitForTimeout(250); // Wait past the file-search debounce, with the caret still in the editor.
  await expect(options).toHaveCount(0);
  await editor.fill("@src");
  await expect(options).toHaveText("@src/lib/format.ts");
});

test("keyboard file completion in the middle preserves the suffix and sends the latest edits", async ({ page }) => {
  await page.goto("/?scenario=long");
  const input = page.locator("[data-composer-input]");
  const prefix = "检查 @format";
  await input.fill(`${prefix} 后面的内容`);
  await capturePrompts(page);
  await selectRange(input, prefix.length, prefix.length);
  const options = page.getByRole("listbox").getByRole("option");
  await expect(options).toHaveCount(2);
  await input.press("ArrowDown");
  await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
  await input.press("Tab");
  await expect(input.locator("[data-composer-file]")).toHaveText("format.test.ts");
  await expect(options).toHaveCount(0);
  await page.keyboard.type("and");
  await expect(input).toHaveText("检查 format.test.ts and 后面的内容");
  await input.press("Enter");
  await expect.poll(() => capturedPrompts(page)).toEqual(['检查 @"tests/format.test.ts" and 后面的内容']);
});

test("pastes copied files and folders at the selection as inline tokens", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.fill("看看替换我余下文字");
  await selectRange(input, 2, 5);
  await input.evaluate((element) => {
    element.dispatchEvent(new ClipboardEvent("paste", {
      clipboardData: new DataTransfer(), bubbles: true, cancelable: true,
    }));
  });
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(2);
  await expect(input).toHaveText("看看 测试 文档.txt 项目 目录 余下文字");
  // Tokens carry the raw path as attribute + tooltip; the label shows only the basename.
  await expect(chips.nth(0)).toHaveAttribute("data-composer-file", /\/测试 文档\.txt$/);
  await expect(chips.nth(0)).toHaveAttribute("title", /\/测试 文档\.txt$/);
  await expect(chips.nth(0)).toHaveText(/测试 文档\.txt$/);
  await expect(chips.nth(1)).toHaveAttribute("data-composer-file", /\/项目 目录$/);
  await expect(chips.nth(1)).toHaveText("项目 目录");
  const accentInkColor = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--dsw-accent-ink)";
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  await expect(chips.nth(0)).toHaveCSS("color", accentInkColor);
  // The full paths must stay out of the visible draft.
  await expect(input).not.toContainText("E:/demo/pragent-sample/测试 文档.txt");
  // Focus stays after the trailing separator, not swallowing the kept text.
  const selection = await input.evaluate(() => {
    const s = window.getSelection()!;
    const editor = document.querySelector<HTMLElement>("[data-composer-input]")!;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.setEnd(s.focusNode!, s.focusOffset);
    return range.toString();
  });
  expect(selection).toBe("看看 测试 文档.txt 项目 目录 ");
});

test("sends the full @-quoted paths and keeps the tokens when the draft is restored", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths=windows");
  const input = page.locator("[data-composer-input]");
  await input.fill("查看");
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(2);
  const heroPath = await chips.nth(0).getAttribute("data-composer-file");
  const folderPath = await chips.nth(1).getAttribute("data-composer-file");
  // Paths outside the workspace are staged into the attachment store before referencing.
  expect(heroPath).toMatch(/^E:\/demo\/pragent-attachments\/[0-9a-f]{8}\/Hero\.txt$/);
  expect(folderPath).toMatch(/^E:\/demo\/pragent-attachments\/[0-9a-f]{8}\/项目 目录$/);
  await expect(chips.nth(0)).toHaveText("Hero.txt");
  await expect(input).not.toContainText("C:\\Users\\Ashu\\Desktop\\Hero.txt");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((c) => c === "composer_clipboard_paths")))
    .toHaveLength(1);

  await capturePrompts(page);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(() => capturedPrompts(page)).toEqual([
    `查看 @"${heroPath}" @"${folderPath}"`,
  ]);

  // The draft is empty after sending; switching sessions away and back must not resurrect chips.
  await expect(input).toHaveText("");
  const other = page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ });
  await other.click();
  const original = page.locator("aside").first().getByRole("button", { name: /修复 formatDuration/ });
  await original.click();
  await expect(input).toHaveText("");
  await expect(chips).toHaveCount(0);
});

test("restores inline tokens with an unsent draft across session switches", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths=windows");
  const input = page.locator("[data-composer-input]");
  await input.fill("查看");
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(2);
  const other = page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ });
  await other.click();
  const original = page.locator("aside").first().getByRole("button", { name: /修复 formatDuration/ });
  await original.click();
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-composer-file", /\/Hero\.txt$/);
  await expect(chips.nth(0)).toHaveText("Hero.txt");
  await expect(input).toContainText("查看");
});

test("handles the paste shortcut mid-selection even if the webview emits no paste event", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.fill("看看替换我余下文字");
  await selectRange(input, 2, 5);
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(2);
  await expect(chips.nth(0)).toHaveAttribute("data-composer-file", /\/测试 文档\.txt$/);
  await expect(input).toHaveText(/^看看 测试 文档\.txt 项目 目录 余下文字$/u);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((c) => c === "composer_clipboard_paths")))
    .toHaveLength(1);
});

test("does not overwrite edits made while native clipboard paths are loading", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?scenario=session&clipboardPaths&slowClipboard");
  const input = page.locator("[data-composer-input]");
  await input.fill("原草稿");
  // A paste carrying neither plain text nor files still consults native clipboard paths.
  await input.click();
  await input.press("End");
  await input.evaluate((element) => {
    element.dispatchEvent(new ClipboardEvent("paste", {
      clipboardData: new DataTransfer(), bubbles: true, cancelable: true,
    }));
  });
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).toContain("composer_clipboard_paths");
  await input.fill("新草稿");
  await page.clock.runFor(1500);
  await expect(input).toHaveText("新草稿");
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);
});

test("pastes ordinary text inline without consulting clipboard paths", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.fill("前缀 ");
  await input.click();
  await input.press("End");
  // The handler now prevents default and inserts sanitized plain text itself.
  const allowed = await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "普通文本");
    return element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  expect(allowed).toBe(false);
  await expect(input).toHaveText("前缀 普通文本");
  await page.clock.runFor(150);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("composer_clipboard_paths");
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);

  // Multi-line text keeps its line breaks without importing foreign markup.
  await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "第一行\n第二行");
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(input).toHaveText("前缀 普通文本第一行第二行");
  await expect.poll(() => input.innerText()).toBe("前缀 普通文本第一行\n第二行");
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);
});

test("deletes a token with a single Backspace and undoes the paste as a whole", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths=windows");
  const input = page.locator("[data-composer-input]");
  const chips = input.locator("[data-composer-file]");
  const pasteShortcut = () => input.dispatchEvent("keydown", { key: "v", ctrlKey: true });

  await input.fill("查看");
  await pasteShortcut();
  await expect(chips).toHaveCount(2);
  // 一次撤销就撤掉整次粘贴，只留下原草稿。
  await input.press("Control+z");
  await expect(chips).toHaveCount(0);
  await expect(input).toHaveText("查看");

  // 重新粘贴：第一次 Backspace 删除末尾分隔空格，第二次整体删除一个引用。
  await pasteShortcut();
  await expect(chips).toHaveCount(2);
  await input.press("Backspace"); // 删除末尾的分隔空格。
  await input.press("Backspace"); // 整体删除文件引用。
  await expect(chips).toHaveCount(1);
  await input.press("Control+z");
  await expect(chips).toHaveCount(2);
});

test("keeps the draft text intact when the clipboard carries image files only", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("原草稿");
  await pasteFile(input, "image/png");
  await expect(page.getByRole("img", { name: "clipboard-file" })).toBeVisible();
  await expect(input).toHaveText("原草稿");
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);
});

test("stages pasted non-image file bytes as a file reference", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("原草稿");
  await pasteFile(input, "video/mp4", "clip.mp4");
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveText("clip.mp4");
  await expect(chips).toHaveAttribute("data-composer-file", /\/clip\.mp4$/);
  await expect(input).toContainText("原草稿");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).toContain("composer_stage_files");
});

test("inserts a staged non-image file reference at the caret", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("看看然后");
  await input.focus();
  await selectRange(input, 2, 2);
  await pasteFile(input, "video/mp4", "clip.mp4");
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveText("clip.mp4");
  await expect(input).toHaveText("看看 clip.mp4 然后");
});

test("keeps both image and non-image files from a mixed paste without paths", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.focus();
  await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["image-bytes"], "mix.png", { type: "image/png" }));
    clipboardData.items.add(new File(["video-bytes"], "mix.mp4", { type: "video/mp4" }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  await expect(page.getByRole("img", { name: "mix.png" })).toBeVisible();
  const chips = input.locator("[data-composer-file]");
  await expect(chips).toHaveCount(1);
  await expect(chips).toHaveText("mix.mp4");
});

test("copies a draft selection back as plain @-quoted references", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths=windows");
  const input = page.locator("[data-composer-input]");
  await input.fill("A ");
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  await expect(input.locator("[data-composer-file]")).toHaveCount(2);
  const copied = await input.evaluate((element) => {
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
    const event = new ClipboardEvent("copy", { clipboardData: new DataTransfer(), bubbles: true, cancelable: true });
    element.dispatchEvent(event);
    return event.clipboardData!.getData("text/plain");
  });
  expect(copied).toMatch(
    /^A @"E:\/demo\/pragent-attachments\/[0-9a-f]{8}\/Hero\.txt" @"E:\/demo\/pragent-attachments\/[0-9a-f]{8}\/项目 目录" $/
  );
});

/** Defer the actual FileReader work so a send can happen while an image is still decoding. */
async function deferImageReads(page: Page) {
  await page.evaluate(() => {
    const original = FileReader.prototype.readAsDataURL;
    const pending: Array<() => void> = [];
    (window as unknown as { __pendingImageReads?: Array<() => void> }).__pendingImageReads = pending;
    (window as unknown as { __flushImageReads?: () => void }).__flushImageReads = () => {
      pending.splice(0).forEach((run) => run());
    };
    FileReader.prototype.readAsDataURL = function (blob: Blob) {
      pending.push(() => original.call(this, blob));
    };
  });
}

const pendingImageReads = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __pendingImageReads?: unknown[] }).__pendingImageReads?.length ?? 0
  );

test("does not re-attach a pasted image after its draft is sent while the read is pending", async ({
  page,
}) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await deferImageReads(page);

  await input.fill("带图草稿");
  await pasteFile(input, "image/png");
  await expect.poll(() => pendingImageReads(page)).toBe(1);

  // Send first, let the attachment-less draft leave the composer, then finish the read.
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(input).toHaveText("");
  await page.evaluate(() =>
    (window as unknown as { __flushImageReads: () => void }).__flushImageReads()
  );

  await expect(page.getByRole("img", { name: "clipboard-file" })).toHaveCount(0);
  await expect(input).toHaveText("");
});

test("appends several images pasted into the same draft once their reads finish", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await input.fill("多图草稿");
  await input.click();
  await input.press("End");
  await deferImageReads(page);

  await pasteFile(input, "image/png");
  await expect.poll(() => pendingImageReads(page)).toBe(1);
  await pasteFile(input, "image/png");
  await expect.poll(() => pendingImageReads(page)).toBe(2);

  await page.evaluate(() =>
    (window as unknown as { __flushImageReads: () => void }).__flushImageReads()
  );
  await expect(page.getByRole("img", { name: "clipboard-file" })).toHaveCount(2);
  await expect(input).toHaveText("多图草稿");
});
