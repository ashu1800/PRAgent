import { expect, test } from "@playwright/test";

test("keeps an unsent draft across a page reload", async ({ page }) => {
  await page.goto("/?scenario=empty");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const draft = "这是一段还没发送的长草稿，关掉窗口也不能丢。";
  await composer.fill(draft);
  // The store persists on a short debounce, so type-then-reload must still land it.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const raw = localStorage.getItem("pragent-drafts-v1");
        return raw ? raw.includes("还没发送的长草稿") : false;
      })
    )
    .toBe(true);

  await page.reload();
  await expect(page.locator("[data-composer-input]")).toHaveText(draft);
});

test("keeps per-session drafts separate across reloads", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const draft = "会话草稿-重载后应恢复";
  await composer.fill(draft);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("pragent-drafts-v1")?.includes("会话草稿") ?? false))
    .toBe(true);

  await page.reload();
  await expect(page.locator("[data-composer-input]")).toHaveText(draft);
});

test("saves multiple drafts, swaps existing input, and hides the empty shelf", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  const shelf = page.getByRole("button", { name: /^(草稿|Drafts)$/ });
  const save = async (text: string) => {
    await input.fill(text);
    await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
    await page.getByRole("menuitem", { name: /保存为草稿|Save as draft/ }).click();
    await expect(input).toHaveText("");
  };
  const restore = async (text: string) => {
    await shelf.click();
    await page.getByRole("dialog", { name: /^(草稿|Drafts)$/ }).getByRole("button", { name: text, exact: true }).click();
    await expect(input).toHaveText(text);
  };
  await expect(shelf).toHaveCount(0);
  await save("草稿一");
  await save("草稿二");
  await page.reload();
  await expect(input).toHaveText("");
  await input.fill("当前的输入");
  await restore("草稿一");
  await input.fill("");
  await restore("当前的输入");
  await input.fill("");
  await restore("草稿二");
  await expect(shelf).toHaveCount(0);
});

test("returns the caret to the start after saving input as a draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator("[data-composer-input]");
  const caret = page.locator(".dsh-smooth-caret");
  const caretPosition = () => caret.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const editorRect = el.previousElementSibling!.getBoundingClientRect();
    return [Math.round(rect.left - editorRect.left), Math.round(rect.top - editorRect.top)];
  });

  await input.focus();
  await expect(caret).toBeVisible();
  const origin = await caretPosition();
  await page.keyboard.insertText("保存之前，光标停在这里。");
  await expect.poll(caretPosition).not.toEqual(origin);

  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存为草稿|Save as draft/ }).click();
  await expect(input).toHaveText("");
  await expect(input).toBeFocused();
  await expect.poll(caretPosition).toEqual(origin);
  await page.keyboard.insertText("新输入");
  await expect(input).toHaveText("新输入");
});

test("does not clear input when saving a draft fails", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("保留原文");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("pragent-saved-drafts-v1")) throw new Error("quota");
      return write.call(this, key, value);
    };
  });
  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存为草稿|Save as draft/ }).click();
  await expect(input).toHaveText("保留原文");
  await expect(page.getByRole("button", { name: /^(草稿|Drafts)$/ })).toHaveCount(0);
});

test("restores an image-only draft after reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  // 附件会绑定会话 ID；等 mock 会话加载完成再附加，避免被当成已过期的加载。
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await page.locator('input[type=file][accept*="image/png"]').setInputFiles({
    name: "draft.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==", "base64"),
  });
  const image = page.getByAltText("draft.png", { exact: true });
  await expect(image).toBeVisible();
  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存为草稿|Save as draft/ }).click();
  await expect(image).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", {name: /^(草稿|Drafts)$/}).click();
  await page.getByRole("dialog", { name: /^(草稿|Drafts)$/ }).getByRole("button", {name: /1 张图片|Images: 1/}).click();
  await expect(image).toBeVisible();
});
