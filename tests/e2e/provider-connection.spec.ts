import { expect, test } from "@playwright/test";
import { pickOption } from "./select-helpers";

test("目录测试拒绝含凭据的地址，切换协议后丢弃旧结果并隐藏原始错误", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "添加自定义提供商", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "添加自定义提供商", exact: true });
  const url = dialog.getByRole("textbox", { name: "API 地址", exact: true });
  const check = dialog.getByRole("button", { name: "测试连接" });
  await url.fill("https://example.invalid/v1?key=private-detail");
  await expect(check).toBeDisabled();
  await expect(dialog.locator("code")).toHaveCount(0);
  await url.fill("https://example.invalid/v1");
  const release = await page.evaluateHandle(async () => {
    const path = "/src/lib/tauri.ts";
    const { api } = await import(path);
    let done!: () => void;
    const pending = new Promise<void>((resolve) => { done = resolve; });
    api.configFetchModels = async (_url: string, protocol: string) => {
      if (protocol === "openai-completions") { await pending; return []; }
      throw new Error("HTTP 401 private-detail");
    };
    return done;
  });
  await check.click();
  await expect(dialog.getByRole("button", { name: "测试中…" })).toBeDisabled();
  await pickOption(page, dialog.getByRole("combobox", { name: "API 协议" }), "openai-responses");
  await expect(dialog.getByText("POST https://example.invalid/v1/responses")).toBeVisible();
  await check.click();
  await expect(dialog.getByRole("alert")).toContainText("服务拒绝访问");
  await release.evaluate(async (resolve) => { resolve(); await new Promise(requestAnimationFrame); });
  await expect(dialog.getByRole("alert")).toContainText("服务拒绝访问");
  await expect(dialog).not.toContainText(/private-detail|目录已连接/);
  await url.fill("https://other.invalid");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await pickOption(page, dialog.getByRole("combobox", { name: "API 协议" }), "google-generative-ai");
  await dialog.getByRole("button", { name: "添加模型", exact: true }).click();
  await dialog.getByRole("textbox", { name: "模型 ID" }).fill("models/example");
  await expect(dialog.getByText("POST https://other.invalid/models/example:streamGenerateContent?alt=sse", { exact: true })).toBeVisible();
});
