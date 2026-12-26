import { expect, test, type Page } from "@playwright/test";

function controls(page: Page) {
  const sidebar = page.locator("aside").first();
  return {
    input: page.locator("[data-composer-input]"),
    other: sidebar.getByRole("button", { name: /重构侧边栏分组/ }),
    original: sidebar.getByRole("button", { name: /修复 formatDuration/ }),
    clear: page.getByRole("button", { name: "清空草稿" }),
    undo: page.locator("[data-toast-tone]").getByRole("button", { name: "撤销" }),
  };
}

test("清空文字保留附件，撤销追加到新输入且不发送", async ({ page }) => {
  await page.goto("/?scenario=session");
  const { input, clear, undo } = controls(page);
  await expect(input).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    useSessionStore.getState().setComposerImages([{
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", mimeType: "image/png", name: "a.png",
    }]);
  });
  await input.fill("**旧文字**");
  await clear.click();
  await expect(input).toHaveText("");
  await expect(page.locator(".pragent-attachment-preview img")).toBeVisible();
  await input.fill("新文字");
  await undo.click();
  await expect.poll(() => input.innerText()).toBe("新文字\n**旧文字**");
  await expect(page.locator(".pragent-attachment-preview img")).toHaveCount(1);
  await expect(page.locator("[data-user-bubble]").filter({ hasText: "旧文字" })).toHaveCount(0);
});

test("切换会话后撤销清空只恢复原草稿", async ({ page }) => {
  await page.goto("/?scenario=session");
  const { input, clear, undo, other, original } = controls(page);
  await input.fill("**原会话文字**");
  await clear.click();
  await other.click();
  await expect(page.locator("[data-turn-id]").filter({ hasText: "formatDuration" })).toHaveCount(0);
  await input.fill("另一份草稿");
  await undo.click();
  await expect(input).toHaveText("另一份草稿");
  await original.click();
  await expect(input).toHaveText("**原会话文字**");
});

test("排队编辑跨会话保留，取消与保存均清理编辑状态", async ({ page }) => {
  await page.goto("/?scenario=session&queue=sample");
  const { input, other, original } = controls(page);
  const dock = page.getByTestId("queue-dock");
  const edit = dock.getByRole("button", { name: "编辑排队消息" }).last();
  const field = dock.getByRole("textbox", { name: "编辑排队消息" });
  await input.fill("普通草稿");
  await edit.click();
  await field.fill("临时修改");
  await other.click();
  await expect(dock).toHaveCount(0);
  await original.click();
  await expect(field).toHaveValue("临时修改");
  await field.press("Escape");
  await edit.click();
  await expect(field).toHaveValue("之前保存的追问");
  await field.fill("正式修改");
  await field.press("Control+Enter");
  await expect(field).toHaveCount(0);
  await expect(dock).toContainText("正式修改");
  await expect(input).toHaveText("普通草稿");
});
