import { expect, test, type Page } from "@playwright/test";

async function openSyntheticUserMessage(page: Page, prompt: string) {
  await page.goto("/?scenario=session");
  const message = page.locator('[data-message-id="u1"]').first();
  await expect(message.locator("[data-user-bubble]")).toBeVisible();
  await page.evaluate(async (text) => {
    const path = "/src/stores/useSessionStore.ts";
    const url = performance.getEntriesByType("resource").find(entry => new URL(entry.name).pathname === path)?.name ?? path;
    const { useSessionStore } = await import(url);
    const current = structuredClone(useSessionStore.getState().current);
    current.linearEntries.find((entry: { id: string }) => entry.id === "u1").message.content = [{ type: "text", text }];
    useSessionStore.setState({ current });
  }, prompt);
  return message;
}

test("a message just over the fold height can be read in full", async ({ page }) => {
  const message = await openSyntheticUserMessage(page, Array.from({ length: 14 }, (_, i) => "Line " + i).join("\n"));
  const bubble = message.locator("[data-user-bubble]");
  const expand = message.getByRole("button", { name: "展开更多" });
  await expect(expand).toBeVisible();
  const geometry = await bubble.evaluate(el => [el.clientHeight, el.scrollHeight]);
  expect(geometry[1]).toBeGreaterThan(geometry[0]);
  expect(geometry[1]).toBeLessThan(360);
  await expand.click();
  await expect.poll(() => bubble.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
});

test("folded links follow keyboard visibility and session changes reset expansion", async ({ page }) => {
  const prompt = ["https://example.invalid/first", ...Array(32).fill("line"), "https://example.invalid/last"].join("\n");
  const message = await openSyntheticUserMessage(page, prompt);
  const first = message.getByRole("link", { name: /first$/ });
  const last = message.getByRole("link", { name: /last$/ });
  const expand = message.getByRole("button", { name: "展开更多" });
  await expect(expand).toBeVisible();
  await first.focus();
  await page.keyboard.press("Tab");
  await expect(expand).toBeFocused();
  await expand.press("Enter");
  await first.focus();
  await page.keyboard.press("Tab");
  await expect(last).toBeFocused();

  await page.evaluate(async () => {
    const load = (path: string) => import(performance.getEntriesByType("resource")
      .find(entry => new URL(entry.name).pathname === path)?.name ?? path);
    const { useSessionStore } = await load("/src/stores/useSessionStore.ts");
    const { api } = await load("/src/lib/tauri.ts");
    const copy = structuredClone(useSessionStore.getState().current);
    copy.sessionId = "synthetic-branch";
    copy.sessionPath = "C:/mock/synthetic-branch.jsonl";
    copy.linearEntries.find((entry: { id: string }) => entry.id === "u1").message.content[0].text += "\nBranch copy";
    api.sessionLoad = async () => copy;
    await useSessionStore.getState().openSession(copy.sessionPath);
  });
  await expect(message.locator("[data-user-bubble]")).toContainText("Branch copy");
  await expect(expand).toBeVisible();
});

test("long attachment paths wrap within a narrow bubble and remain readable", async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 780 });
  const path = "C:/mock/" + "longname".repeat(24) + ".txt";
  const message = await openSyntheticUserMessage(page, 'Attachment\n\n<attached_files>\n<file path="' + path + '">\nFile contents\n</file>\n</attached_files>');
  const button = message.getByRole("button", { name: path });
  await expect(button).toBeVisible();
  const overhang = await button.evaluate(el => {
    const chip = el.getBoundingClientRect();
    const bubble = el.closest("[data-user-bubble]")!.getBoundingClientRect();
    return Math.max(bubble.left - chip.left, chip.right - bubble.right);
  });
  expect(overhang).toBeLessThanOrEqual(1);
  await button.click();
  await expect(message.getByText("File contents", { exact: true })).toBeVisible();
});

// Minimal 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aW1QAAAAASUVORK5CYII=",
  "base64"
);

test("renders mixed images + text cleanly and styles user links as blue clickable anchors", async ({
  page,
}) => {
  await page.goto("/?scenario=session");

  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const fileInput = page.locator('input[type="file"]');
  await fileInput.setInputFiles([
    { name: "first.png", mimeType: "image/png", buffer: TINY_PNG },
    { name: "second.png", mimeType: "image/png", buffer: TINY_PNG },
  ]);

  const composerCard = page.locator(".dsw-shadow-composer").filter({ has: composer });
  await expect(composerCard.getByRole("button", { name: "预览图片" })).toHaveCount(2);

  await composer.fill(
    "请看截图和链接：https://example.com/docs?q=1，以及 [项目主页](https://github.com/Nwflower/dsh-claude-style)"
  );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  const bubble = page.locator("[data-user-bubble]").last();
  await expect(bubble).toBeVisible();

  // Images sit separately above the text bubble with 2 thumbnails arranged side-by-side.
  const gallery = page.locator("[data-user-image-gallery]").last();
  await expect(gallery).toBeVisible();
  await expect(gallery.locator("img")).toHaveCount(2);

  const firstLink = bubble.getByRole("link", { name: "https://example.com/docs?q=1" });
  const mdLink = bubble.getByRole("link", { name: "项目主页" });
  await expect(firstLink).toHaveAttribute("href", "https://example.com/docs?q=1");
  await expect(mdLink).toHaveAttribute("href", "https://github.com/Nwflower/dsh-claude-style");

  // 发送后列表还在跟随滚动，必须在同一帧比较同一条消息的相对位置。
  const layout = await firstLink.evaluate((link) => {
    const bubble = link.closest("[data-user-bubble]")!;
    const gallery = bubble.parentElement!.querySelector("[data-user-image-gallery]")!;
    const [a, b] = Array.from(gallery.querySelectorAll("img"), (img) => img.getBoundingClientRect());
    const top = bubble.getBoundingClientRect().top;
    return {
      thumbOffset: Math.abs(a.y - b.y),
      thumbDistance: b.x - a.x,
      galleryGap: top - gallery.getBoundingClientRect().bottom,
      linkOffset: link.getBoundingClientRect().top - top,
    };
  });
  expect(layout.thumbOffset).toBeLessThanOrEqual(4);
  expect(layout.thumbDistance).toBeGreaterThan(0);
  expect(layout.galleryGap).toBeGreaterThan(0);
  expect(layout.linkOffset).toBeGreaterThanOrEqual(0);

  // 点击已落定的消息，避免临时气泡被历史消息替换时带走它的预览弹窗。
  await expect(page.locator('[data-turn-id^="pending-"]')).toHaveCount(0);

  // Clicking a link opens it via the Tauri opener plugin rather than navigating the webview.
  await firstLink.click();
  await expect
    .poll(() =>
      page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("plugin:opener|open_url"))
    )
    .toBe(true);

  // Clicking an image thumbnail opens the full-size preview dialog.
  await gallery.locator("button").first().click();
  await expect(page.getByRole("dialog", { name: "预览图片" })).toBeVisible();
});

test("image-only user bubbles hug the attachment instead of reserving a full row", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  const image = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 840;
    canvas.height = 480;
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page.locator('input[type="file"]').setInputFiles({
    name: "screenshot.png",
    mimeType: "image/png",
    buffer: Buffer.from(image, "base64"),
  });
  await expect(page.locator(".dsw-shadow-composer").getByRole("button", { name: "预览图片" })).toBeVisible();
  await page.getByRole("button", { name: "发送消息", exact: true }).click();

  const bubble = page.locator("[data-user-bubble]").last();
  const gallery = page.locator("[data-user-image-gallery]").last();
  await expect(bubble).toBeVisible();
  await expect(gallery.locator("img")).toBeVisible();
  const layout = await gallery.evaluate(async (node) => {
    const image = node.querySelector("img")!;
    await image.decode();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return {
      bubbleWidth: node.closest("[data-user-bubble]")!.getBoundingClientRect().width,
      attachmentWidth: node.querySelector("button")!.getBoundingClientRect().width,
    };
  });
  expect(layout.bubbleWidth - layout.attachmentWidth).toBeLessThanOrEqual(28);
});

test("composer seat backdrop never extends above the footer to fade body text", async ({ page }) => {
  await page.goto("/?scenario=long&theme=light");
  const seat = page.locator("#main-view-chat .dsw-composer-seat");
  await expect(seat).toHaveCount(1);
  const pseudo = await seat.evaluate((el) => {
    const style = getComputedStyle(el, "::before");
    return {
      top: Number.parseFloat(style.top),
      bottom: Number.parseFloat(style.bottom),
      height: Number.parseFloat(style.height),
      seatHeight: el.getBoundingClientRect().height,
    };
  });
  expect(pseudo.top).toBeGreaterThanOrEqual(0);
  expect(pseudo.bottom).toBeLessThanOrEqual(0);
  expect(pseudo.height).toBeLessThanOrEqual(pseudo.seatHeight + 1);
  const canvas = seat.locator("[data-aurora-wave]");
  await expect(canvas).toBeVisible();
  const footer = (await seat.boundingBox())!;
  const wave = (await canvas.boundingBox())!;
  expect(wave.y).toBeGreaterThanOrEqual(footer.y);
  expect(wave.y + wave.height).toBeLessThanOrEqual(footer.y + footer.height + 1);
});

test("发送图文时上轮长过程收起，图片和提示词仍完整停在输入框上方", async ({ page }) => {
  await page.setViewportSize({ width: 1347, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ collapseTiming: "next-input" }));
  });
  await page.goto("/?scenario=session&theme=light");
  const previous = page.locator('[data-turn-id="u1"]');
  const toggle = previous.locator(".pragent-task-toggle");
  await expect(toggle).toBeVisible();
  const image = await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const { api } = await import("/src/lib/tauri.ts");
    const current = structuredClone(useSessionStore.getState().current);
    current.linearEntries.find((entry) => entry.id === "a2").message.content[0].text = "上轮分步核查的详细过程。".repeat(240);
    useSessionStore.setState({ current });
    // 保持首字等待，避免后续回答增长消耗错误占位，掩盖发送时的错位。
    api.agentPrompt = async (sessionId, _text, _images, _mode, emit) => {
      emit({ type: "runStarted", sessionId, runId: "image-landing" });
      emit({ type: "turnStarted", turnIndex: 0 });
      return { runId: "image-landing", queued: false };
    };
    const canvas = document.createElement("canvas");
    canvas.width = 840;
    canvas.height = 480;
    return canvas.toDataURL().split(",")[1];
  });
  await toggle.click();
  await expect.poll(() => previous.locator(".pragent-turn-process").evaluate((el) => el.clientHeight)).toBeGreaterThan(700);
  await page.locator('input[type="file"]').setInputFiles({
    name: "screenshot.png", mimeType: "image/png", buffer: Buffer.from(image, "base64"),
  });
  await expect(page.locator(".dsw-shadow-composer").getByRole("button", { name: "预览图片" })).toBeVisible();
  const editor = page.locator("[data-composer-input]");
  await editor.fill("请检查截图里插队消息的显示状态，并优化对应的图标按钮。".repeat(3));
  await editor.press("Enter");
  await expect(previous.locator(".pragent-turn-process")).toHaveCount(0);
  await expect(page.locator("[data-streaming-wait-row]")).toBeVisible();
  const gallery = page.locator("[data-user-image-gallery]").last();
  const layout = await gallery.evaluate(async (node) => {
    await node.querySelector("img")!.decode();
    // 等待历史轮离屏估高恢复、ResizeObserver 校正以及消息落位。
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const image = node.getBoundingClientRect();
    const prompt = node.closest("[data-turn-id]")!.querySelector("[data-user-bubble]")!.getBoundingClientRect();
    const wait = rect("[data-streaming-wait-row]");
    return {
      imageTop: image.top - rect(".pragent-chat-scroll").top,
      imageHeight: image.height,
      textGap: prompt.top - image.bottom,
      waitGap: wait.top - prompt.bottom,
      dockGap: rect(".dsw-composer-seat").top - wait.bottom,
      spacer: rect("[data-bottom-spacer]").height,
    };
  });
  expect(layout.imageHeight).toBeGreaterThan(150);
  expect(layout.imageTop).toBeGreaterThan(24);
  expect(layout.textGap).toBeGreaterThan(0);
  expect(layout.waitGap).toBeGreaterThan(0);
  expect(layout.dockGap).toBeGreaterThanOrEqual(0);
  expect(layout.dockGap).toBeLessThan(64);
  expect(layout.spacer).toBe(0);
});
