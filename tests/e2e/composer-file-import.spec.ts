import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

const chats = (page: Page) => page.evaluate(
  (name) => window.__PRAGENT_MOCK__!.calls.filter((item) => item === name).length,
  "composer_stage_paths"
);

async function emitTauri(page: Page, event: string, payload: unknown) {
  await page.evaluate(([name, data]) => {
    const internals = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: unknown) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    return internals.invoke("__mock_emit_event", { event: name, payload: data });
  }, [event, payload] as const);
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

test("native OS file drops stage videos and insert a file reference", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("看看这个视频");
  const position = { x: 200, y: 200 };

  await emitTauri(page, "tauri://drag-enter", { paths: [String.raw`C:\Users\Ashu\Videos\demo.mp4`], position });
  await expect(page.getByText("释放以添加到当前消息")).toBeVisible();
  await emitTauri(page, "tauri://drag-drop", { paths: [String.raw`C:\Users\Ashu\Videos\demo.mp4`], position });

  await expect(page.getByText("释放以添加到当前消息")).toHaveCount(0);
  const chip = input.locator("[data-composer-file]");
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText("demo.mp4");
  await expect(chip).toHaveAttribute("data-composer-file", /\/demo\.mp4$/);
  expect(await chats(page)).toBe(1);

  await capturePrompts(page);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect.poll(async () => {
    const prompts = await capturedPrompts(page);
    return prompts.length === 1 && /^看看这个视频 @"E:\/demo\/pragent-attachments\/[0-9a-f]{8}\/demo\.mp4"$/.test(prompts[0]);
  }).toBe(true);
});

test("native drag leave hides the overlay without attaching files", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await emitTauri(page, "tauri://drag-enter", {
    paths: [String.raw`C:\Users\Ashu\Videos\demo.mp4`],
    position: { x: 20, y: 20 },
  });
  await expect(page.getByText("释放以添加到当前消息")).toBeVisible();
  await emitTauri(page, "tauri://drag-leave", null);
  await expect(page.getByText("释放以添加到当前消息")).toHaveCount(0);
  expect(await chats(page)).toBe(0);
});

test("dropping a video file without a native path stages its bytes", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await input.fill("拖入视频");
  await page.locator("[data-composer-input]").evaluate((element) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["video-bytes"], "drag-drop.mp4", { type: "video/mp4" }));
    const root = element.closest(".relative.flex-1") ?? document.body;
    root.dispatchEvent(new DragEvent("dragenter", { dataTransfer, bubbles: true, cancelable: true }));
    root.dispatchEvent(new DragEvent("dragover", { dataTransfer, bubbles: true, cancelable: true }));
    root.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }));
  });
  const chip = input.locator("[data-composer-file]");
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText("drag-drop.mp4");
  await expect(chip).toHaveAttribute("data-composer-file", /\/drag-drop\.mp4$/);
  await expect(input).toContainText("拖入视频");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.calls)).toContain("composer_stage_files");
});

test("native file drops are ignored when chat is hidden or a modal is open", async ({ page }) => {
  await page.goto("/?scenario=session");
  const input = page.locator("[data-composer-input]");
  await expect(input).toBeVisible();
  await openMainView(page, "文件");

  const payload = {
    paths: [String.raw`C:\Users\Ashu\Videos\hidden.mp4`],
    position: { x: 200, y: 200 },
  };
  await emitTauri(page, "tauri://drag-enter", payload);
  await expect(page.getByText("释放以添加到当前消息")).toHaveCount(0);
  await emitTauri(page, "tauri://drag-drop", payload);
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);
  expect(await chats(page)).toBe(0);

  await openMainView(page, "对话");
  await page.keyboard.press("Control+Comma");
  await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeVisible();
  await emitTauri(page, "tauri://drag-enter", payload);
  await expect(page.getByText("释放以添加到当前消息")).toHaveCount(0);
  await emitTauri(page, "tauri://drag-drop", payload);
  await expect(input.locator("[data-composer-file]")).toHaveCount(0);
  expect(await chats(page)).toBe(0);
});
