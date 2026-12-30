import { expect, test, type Page } from "@playwright/test";

const draftShelfTrigger = (page: Page) => page.getByRole("button", { name: /^(草稿|Drafts)$/ });
const draftShelfPanel = (page: Page) => page.getByRole("dialog", { name: /^(草稿|Drafts)$/ });

async function saveCurrentDraft(page: Page) {
  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存草稿|Save draft/ }).click();
}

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
  const shelf = draftShelfTrigger(page);
  const save = async (text: string) => {
    await input.fill(text);
    await saveCurrentDraft(page);
    await expect(input).toHaveText("");
  };
  const restore = async (text: string) => {
    await shelf.click();
    await draftShelfPanel(page).getByRole("button", { name: text }).click();
    await expect(input).toHaveText(text);
    await expect(input).toBeFocused();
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

test("navigates drafts by keyboard and closes without stealing the next focus target", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator("[data-composer-input]");
  const trigger = draftShelfTrigger(page);
  const panel = draftShelfPanel(page);
  for (const text of ["较早的草稿", "最近的草稿"]) {
    await input.fill(text);
    await saveCurrentDraft(page);
  }

  await input.fill("输入框原有内容");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByRole("button", { name: /最近的草稿/ })).toBeFocused();
  await expect(panel.getByText(/点选草稿即可继续编辑|原输入会另存为草稿|Select a draft to edit|Current input will be saved/)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  await panel.getByRole("button", { name: /关闭草稿列表|Close draft list/ }).click();
  await expect(panel).toBeHidden();
  await expect(trigger).toBeFocused();

  await trigger.click();
  // 面板从按钮向上展开，可能遮住输入框中心；点击左侧露出的编辑区。
  await input.click({ position: { x: 8, y: 8 } });
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveText("输入框原有内容");

  await trigger.click();
  await page.keyboard.press("ArrowDown");
  await expect(panel.getByRole("button", { name: /较早的草稿/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();
  await expect(input).toHaveText("较早的草稿");
});

test("aligns the draft shelf bottom-left with the trigger top-left", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("用于测试弹窗锚点的草稿");
  await saveCurrentDraft(page);

  const trigger = draftShelfTrigger(page);
  await trigger.click();
  const panel = draftShelfPanel(page);
  await expect(panel).toBeVisible();

  const triggerBounds = (await trigger.boundingBox())!;
  const panelBounds = (await panel.boundingBox())!;
  expect(Math.abs(panelBounds.x - triggerBounds.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(panelBounds.y + panelBounds.height - triggerBounds.y)).toBeLessThanOrEqual(1);
});


test("keeps the draft panel inside a small window and scrolls the list independently", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await page.locator("[data-composer-input]").fill("初始草稿");
  await saveCurrentDraft(page);
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find((name) => name.startsWith("pragent-saved-drafts-v1:"))!;
    localStorage.setItem(key, JSON.stringify(Array.from({ length: 12 }, (_, index) => ({
      id: `draft-${index}`,
      text: `待处理任务 ${index + 1}
${"very-long-file-name-without-spaces-".repeat(30)}`,
      images: [],
    }))));
  });
  await page.reload();
  await draftShelfTrigger(page).click();
  await page.setViewportSize({ width: 560, height: 300 });
  const panel = draftShelfPanel(page);
  const heading = panel.getByRole("heading", { name: /^(草稿|Drafts)$/ });
  await expect(heading).toBeInViewport({ ratio: 1 });
  const bounds = (await panel.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(560);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(300);
  await page.keyboard.press("End");
  const last = panel.getByRole("button", { name: /待处理任务 12/ });
  await expect(last).toBeFocused();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(heading).toBeInViewport({ ratio: 1 });

  await page.keyboard.press("Home");
  const first = panel.getByRole("button", { name: /待处理任务 1\s/ });
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  const third = panel.getByRole("button", { name: /待处理任务 3\s/ });
  await expect(third).toBeFocused();
  await expect(third).toBeInViewport({ ratio: 1 });
  await expect(heading).toBeInViewport({ ratio: 1 });
});

test("returns the caret to the start after saving input as a draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator("[data-composer-input]");
  const caret = page.locator(".dsh-smooth-caret");
  const caretPosition = () => caret.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const editorRect = el.previousElementSibling!.getBoundingClientRect();
    return [Math.round(rect.left - editorRect.left), Math.round(rect.top - editorRect.top)];
  });

  await input.focus();
  await expect(caret).toBeVisible();
  // 平滑光标的位移过渡为 110ms；等它落定后再记录基准点，避免抓到过渡中间值。
  await page.waitForTimeout(200);
  const origin = await caretPosition();
  await page.keyboard.insertText("保存之前，光标停在这里。");
  await expect.poll(caretPosition).not.toEqual(origin);

  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存草稿|Save draft/ }).click();
  await expect(input).toHaveText("");
  await expect(input).toBeFocused();
  await expect.poll(caretPosition).toEqual(origin);
  await page.keyboard.insertText("新输入");
  await expect(input).toHaveText("新输入");
});

test("does not clear input when saving a draft fails", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("既有草稿");
  await saveCurrentDraft(page);
  await expect(input).toHaveText("");
  await input.fill("保留原文");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith("pragent-saved-drafts-v1")) throw new Error("quota");
      return write.call(this, key, value);
    };
  });
  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存草稿|Save draft/ }).click();
  await expect(input).toHaveText("保留原文");
  const shelf = draftShelfTrigger(page);
  await expect(shelf).toBeVisible();
  await shelf.click();
  await expect(draftShelfPanel(page).getByRole("button", { name: "既有草稿" })).toBeVisible();
});

test("shows a warning when auto-saving a draft exceeds localStorage quota", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await page.evaluate(() => {
    const original = Storage.prototype.setItem;
    Object.defineProperty(Storage.prototype, "__originalSetItem", { value: original, configurable: true });
    Storage.prototype.setItem = function(key, value) {
      if (key === "pragent-drafts-v1") throw new Error("quota");
      return original.call(this, key, value);
    };
  });
  await input.fill("自动保存失败的草稿");
  await expect(page.getByRole("status").filter({ hasText: /未能自动保存|could not be saved automatically/ })).toBeVisible();
  await page.evaluate(() => {
    const original = (Storage.prototype as Storage & { __originalSetItem: Storage["setItem"] }).__originalSetItem;
    Storage.prototype.setItem = original;
    delete (Storage.prototype as Storage & { __originalSetItem?: Storage["setItem"] }).__originalSetItem;
  });
  await input.fill("恢复正常后的草稿");
  await expect(page.getByRole("status").filter({ hasText: /未能自动保存|could not be saved automatically/ })).toHaveCount(0);
});

test("does not replace the current input when it is too large to save during restore", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator("[data-composer-input]");
  await input.fill("先前保存的草稿");
  await saveCurrentDraft(page);
  const oversized = "x".repeat(400_001);
  await input.fill(oversized);

  await draftShelfTrigger(page).click();
  const panel = draftShelfPanel(page);
  const row = panel.getByRole("button", { name: /先前保存的草稿/ });
  await row.click();
  await expect(panel.getByRole("alert")).toContainText(/草稿过大|too large to save/);
  await expect(row).toBeVisible();
  expect(await input.textContent()).toBe(oversized);
});

test("preserves a large attached image across draft save and reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator('input[type=file][accept*="image/png"]');
  await input.setInputFiles({
    name: "large-draft.png",
    mimeType: "image/png",
    buffer: Buffer.concat([
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==", "base64"),
      Buffer.alloc(1_200_000, 0x41),
    ]),
  });
  const image = page.getByAltText("large-draft.png", { exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => {
      const payload = JSON.parse(localStorage.getItem("pragent-drafts-v1") ?? "{}");
      return Object.values(payload.drafts ?? {}).reduce((max: number, draft: any) =>
        Math.max(max, draft.images?.[0]?.data.length ?? 0), 0);
    }))
    .toBeGreaterThan(1_500_000);

  await saveCurrentDraft(page);
  await expect(image).toHaveCount(0);
  await page.reload();
  await draftShelfTrigger(page).click();
  const imageDraft = draftShelfPanel(page).getByRole("button", { name: /1 张图片|Images: 1/ });
  await expect(imageDraft).toBeVisible();
  await imageDraft.click();
  const restoredImage = page.getByAltText("large-draft.png", { exact: true });
  await expect(restoredImage).toBeVisible();
  await expect.poll(() => restoredImage.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
});


test("compresses an oversized image before it is persisted and restores it after reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  const input = page.locator('input[type=file][accept*="image/png"]');
  await input.setInputFiles({
    name: "oversized-draft.png",
    mimeType: "image/png",
    buffer: Buffer.concat([
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==", "base64"),
      Buffer.alloc(1_600_000, 0x41),
    ]),
  });
  const image = page.getByAltText("oversized-draft.png", { exact: true });
  await expect(image).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => {
      const payload = JSON.parse(localStorage.getItem("pragent-drafts-v1") ?? "{}");
      return Object.values(payload.drafts ?? {}).reduce((max: number, draft: any) =>
        Math.max(max, draft.images?.[0]?.data.length ?? 0), 0);
    }))
    .toBeLessThan(100_000);
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
    .toEqual([1, 1]);

  await saveCurrentDraft(page);
  await expect(image).toHaveCount(0);
  await page.reload();
  await draftShelfTrigger(page).click();
  const imageDraft = draftShelfPanel(page).getByRole("button", { name: /1 张图片|Images: 1/ });
  await expect(imageDraft).toBeVisible();
  await imageDraft.click();
  const restoredImage = page.getByAltText("oversized-draft.png", { exact: true });
  await expect(restoredImage).toBeVisible();
  await expect.poll(() => restoredImage.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
    .toEqual([1, 1]);
});


test("restores an image-only draft after reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  // 附件会绑定会话 ID；等 mock 会话加载完成再附加，避免被当成已过期的加载。
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await page.locator('input[type=file][accept*="image/png"]').setInputFiles({
    name: "draft.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==", "base64"),
  });
  const image = page.getByAltText("draft.png", { exact: true });
  await expect(image).toBeVisible();
  await page.getByRole("button", { name: /快捷输入与模式|Actions & modes/ }).click();
  await page.getByRole("menuitem", { name: /保存草稿|Save draft/ }).click();
  await expect(image).toHaveCount(0);
  await page.reload();
  await draftShelfTrigger(page).click();
  const imageDraft = draftShelfPanel(page).getByRole("button", { name: /1 张图片|Images: 1/ });
  const thumbnail = imageDraft.locator("img");
  await expect(thumbnail).toBeVisible();
  await expect.poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
  await imageDraft.click();
  await expect(image).toBeVisible();
});
