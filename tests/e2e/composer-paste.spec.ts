import { expect, test, type Locator } from "@playwright/test";

async function pasteFile(input: Locator, type: string) {
  await input.evaluate((element, mimeType) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File(["fixture"], "clipboard-file", { type: mimeType }));
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, type);
}

test("pastes copied files and folders at the selection even when the webview omits file data", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.fill("看看替换我余下文字");
  await input.evaluate((element: HTMLTextAreaElement) => {
    element.setSelectionRange(2, 5);
    element.dispatchEvent(new ClipboardEvent("paste", {
      clipboardData: new DataTransfer(), bubbles: true, cancelable: true,
    }));
  });
  await expect(input).toHaveValue(/^看看 @"[^"\r\n]+\/测试 文档\.txt" @"[^"\r\n]+\/项目 目录" 余下文字$/u);
  await expect.poll(() => input.evaluate((element: HTMLTextAreaElement) => element.value.slice(element.selectionStart)))
    .toBe("余下文字");
});

test("does not overwrite edits made while native clipboard paths are loading", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?scenario=session&clipboardPaths&slowClipboard");
  const input = page.locator("[data-composer-input]");
  await input.fill("原草稿");
  await pasteFile(input, "text/plain");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).toContain("composer_clipboard_paths");
  await input.fill("新草稿");
  await page.clock.runFor(1500);
  await expect(input).toHaveValue("新草稿");
});

test("handles the paste shortcut even if the webview emits no paste event", async ({ page }) => {
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.fill("查看");
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  await expect(input).toHaveValue(/^查看 @"[^"\r\n]+\/测试 文档\.txt" @"[^"\r\n]+\/项目 目录" $/u);
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls);
  expect(calls?.filter((command) => command === "composer_clipboard_paths")).toHaveLength(1);
});

test("lets the webview paste ordinary text without consulting clipboard paths", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?scenario=session&clipboardPaths");
  const input = page.locator("[data-composer-input]");
  await input.focus();
  await input.dispatchEvent("keydown", { key: "v", ctrlKey: true });
  const allowed = await input.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "普通文本");
    return element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  });
  expect(allowed).toBe(true);
  await page.clock.runFor(150);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("composer_clipboard_paths");
});

test("keeps image previews when the clipboard does not contain file paths", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("原草稿");
  await pasteFile(input, "image/png");
  await expect(page.getByRole("img", { name: "clipboard-file" })).toBeVisible();
  await expect(input).toHaveValue("原草稿");
});
