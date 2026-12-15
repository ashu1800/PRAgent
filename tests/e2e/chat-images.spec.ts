import { expect, test, type Page } from "@playwright/test";
import { LANDSCAPE_PNG, PORTRAIT_PNG } from "../../src/mocks/fixtures";

const calls = (page: Page, command: string) => page.evaluate(
  (name) => window.__PRAGENT_MOCK__!.calls.filter((item) => item === name).length, command
);
const dialog = (page: Page) => page.getByRole("dialog", { name: "预览图片" });
const dataUrl = (data: string) => `data:image/png;base64,${data}`;
const copiedImage = (page: Page) => page.evaluate(() => window.__PRAGENT_MOCK__!.copiedImage);

test("Markdown images open in the lightbox and copy their loaded pixels", async ({ page }) => {
  await page.goto("/?scenario=session&chatImages", { waitUntil: "domcontentloaded" });
  await expect(page.getByAltText("工作区图片")).toHaveJSProperty("naturalWidth", 80);
  await expect(page.getByAltText("内嵌图片")).toHaveJSProperty("naturalHeight", 64);
  await expect(page.getByText("缺失图片", { exact: true })).toBeVisible();
  const remote = page.getByRole("button", { name: "预览图片：外链图片" });
  await remote.press("Enter");
  await expect(dialog(page).getByAltText("外链图片")).toHaveAttribute("src", dataUrl(LANDSCAPE_PNG));
  await dialog(page).getByRole("button", { name: "放大" }).click();
  await expect(dialog(page)).toContainText("125%");
  await dialog(page).getByRole("button", { name: "复制图片" }).click();
  await expect.poll(() => copiedImage(page)).toBe(LANDSCAPE_PNG);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  await expect(remote).toBeFocused();
  expect(await calls(page, "preview_remote_image")).toBe(1);
  await page.getByAltText("内嵌图片").click({ button: "right" });
  await expect.poll(() => copiedImage(page)).toBe(PORTRAIT_PNG);
  await page.getByAltText("矢量图").click({ button: "right" });
  await expect.poll(async () => {
    const png = Buffer.from((await copiedImage(page))!, "base64");
    return [png.toString("ascii", 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)];
  }).toEqual(["PNG", 32, 24]);
});

for (const groupToolCalls of [true, false]) {
  test(`historical images load on expansion and retain content indexes (grouped=${groupToolCalls})`, async ({ page }) => {
    await page.addInitScript((group) => {
      localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ groupToolCalls: group }));
    }, groupToolCalls);
    await page.goto("/?scenario=session&chatImages", { waitUntil: "domcontentloaded" });
    await expect(page.getByAltText("工作区图片")).toBeVisible();
    expect(await calls(page, "session_get_tool_image")).toBe(0);
    const process = page.locator(".pragent-task-toggle");
    await process.click();
    const images = page.getByRole("button", { name: "已查看 2 张图片" });
    await expect(images).toHaveAttribute("aria-expanded", "true");
    const first = page.getByAltText("shots.png · 1");
    const second = page.getByAltText("shots.png · 2");
    await expect(first).toHaveAttribute("src", dataUrl(LANDSCAPE_PNG));
    await expect(second).toHaveAttribute("src", dataUrl(PORTRAIT_PNG));
    await second.click();
    await expect(dialog(page).getByAltText("shots.png · 2")).toHaveAttribute("src", dataUrl(PORTRAIT_PNG));
    await dialog(page).getByRole("button", { name: "复制图片" }).click();
    await expect.poll(() => copiedImage(page)).toBe(PORTRAIT_PNG);
    await page.keyboard.press("Escape");
    await images.click();
    await expect(first).toBeHidden();
    await images.click();
    await expect(first).toBeVisible();
    await process.click();
    await expect(images).toHaveCount(0);
    await process.click();
    await expect(second).toBeVisible();
    expect(await calls(page, "session_get_tool_image")).toBe(2);
  });
}

test("streaming Markdown and a live read result are visible without a history fetch", async ({ page }) => {
  await page.goto("/?scenario=empty");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试流式图片");
  await composer.press("Enter");
  await expect(page.getByAltText("实时图片")).toHaveJSProperty("naturalWidth", 80);
  const live = page.getByAltText("live.png");
  await expect(live).toHaveAttribute("src", dataUrl(PORTRAIT_PNG));
  await live.click();
  await expect(dialog(page)).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.activeRuns)).toBe(0);
  await expect(dialog(page).getByAltText("live.png")).toHaveAttribute("src", dataUrl(PORTRAIT_PNG));
  await dialog(page).getByRole("button", { name: "复制图片" }).click();
  await expect.poll(() => copiedImage(page)).toBe(PORTRAIT_PNG);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);
  expect(await calls(page, "session_get_tool_image")).toBe(0);
});
