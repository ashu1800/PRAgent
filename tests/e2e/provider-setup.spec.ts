import { expect, test } from "@playwright/test";

test("provider setup keeps connections and draft generation results separate", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  await settings.getByRole("button", { name: /添加.*服务商|添加.*提供商/ }).click();
  const template = settings.getByRole("combobox", { name: /配置模板/ });
  const address = settings.getByRole("textbox", { name: /API.*地址/ });
  const key = settings.getByLabel("API 密钥", { exact: true });
  const catalog = settings.getByRole("button", { name: "测试连接" });
  const generate = settings.getByRole("button", { name: "测试生成" });
  const calls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);

  await template.selectOption("openai");
  await expect(settings.getByRole("textbox", { name: "Provider ID" })).toHaveValue("openai-api");
  await expect(address).toHaveValue("https://api.openai.com/v1");
  await key.fill("bad-key");
  await catalog.click();
  await expect(settings.getByRole("status")).toContainText("拒绝访问模型列表（HTTP 401）");

  await template.selectOption("ollama");
  await expect(key).toHaveValue("");
  await expect(settings.getByRole("status")).toHaveCount(0);
  await expect(address).toHaveValue("http://127.0.0.1:11434/v1");
  expect((await calls()).filter((call) => call === "config_test_provider")).toHaveLength(1);

  await address.fill("http://127.0.0.1:11435/v1");
  await catalog.click();
  await expect(settings.getByRole("status")).toContainText("尚不能据此判断模型可用");
  await settings.getByRole("button", { name: "添加模型", exact: true }).click();
  const model = settings.getByPlaceholder("模型 ID，如 gpt-4o");
  await model.fill("denied-model");
  await generate.click();
  await expect(settings.getByText("生成探测失败，请检查模型与凭据配置。")).toBeVisible();
  await expect(settings.getByRole("status").filter({ hasText: "模型列表可访问：" })).toBeVisible();

  await settings.getByRole("button", { name: "获取可用模型" }).click();
  const importDialog = page.getByRole("dialog", { name: "选择要导入的模型" });
  await expect(importDialog).toBeVisible();
  await importDialog.getByRole("button", { name: /导入所选/ }).click();
  await expect(importDialog).toHaveCount(0);
  await settings.getByRole("combobox", { name: "选择要验证的草稿模型" }).selectOption("mock-sonnet");
  await generate.click();
  await expect(settings.getByText("收到模型文本（42 ms）")).toBeVisible();
  await address.fill("http://127.0.0.1:11435/invalid-catalog");
  await expect(settings.getByText("收到模型文本（42 ms）")).toHaveCount(0);
  await catalog.click();
  await expect(settings.getByText(/端点已响应，但未返回此协议的有效模型列表/)).toBeVisible();
  expect((await calls()).some((call) => call === "config_save_models" || call === "config_save_auth_key")).toBe(false);
});
