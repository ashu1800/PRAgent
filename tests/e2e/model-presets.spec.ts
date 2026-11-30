import { expect, test, type Page } from "@playwright/test";

const sidebar = (page: Page) => page.locator("aside").first();
const modelButton = (page: Page) => page.locator('button[aria-haspopup="menu"]').filter({ hasText: /Mock Sonnet|Mock Fast/ });
const presetGroup = (page: Page) => page.getByRole("group", { name: "工作区模型预设" });

async function openSettings(page: Page) {
  await sidebar(page).getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  await settings.getByText("工作区模型预设", { exact: true }).click();
  return settings;
}

async function bindPreset(page: Page, slot: string, model: string, level?: string) {
  const settings = await openSettings(page);
  const group = settings.getByRole("group", { name: slot, exact: true });
  await group.getByRole("combobox", { name: "模型", exact: true }).selectOption({ label: model });
  if (level) await group.getByRole("combobox", { name: "推理等级", exact: true }).selectOption(level);
  const save = group.getByRole("button", { name: "保存预设" });
  await save.click();
  await expect(save).toBeDisabled();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
}

test("workspace presets switch route and effort, persist on reopen, and stay within the owning project", async ({ page }) => {
  await page.goto("/?scenario=session&presets=1");
  const original = sidebar(page).getByRole("button", { name: "修复 formatDuration" });
  await expect(original).toHaveAttribute("aria-current", "page");
  await bindPreset(page, "快速", "Mock Fast · mock/mock-fast");
  await bindPreset(page, "审查", "Mock Sonnet · mock/mock-sonnet", "high");

  await modelButton(page).click();
  await presetGroup(page).getByRole("menuitem", { name: /^快速/ }).click();
  await expect(modelButton(page)).toContainText("Mock Fast");
  await modelButton(page).click();
  await presetGroup(page).getByRole("menuitem", { name: /^审查/ }).click();
  await expect(modelButton(page)).toContainText(/Mock Sonnet\s*· High/);

  const otherWorkspace = sidebar(page).locator('[role="button"]', { hasText: "another-repo" }).first();
  await otherWorkspace.click();
  await sidebar(page).getByRole("button", { name: "排查终端乱码" }).click();
  await modelButton(page).click();
  await expect(presetGroup(page)).toContainText("尚未配置预设");
  await sidebar(page).locator('[role="button"]', { hasText: "pragent-sample" }).first().click();
  await original.click();
  await expect(modelButton(page)).toContainText(/Mock Sonnet\s*· High/);

  await sidebar(page).getByRole("button", { name: "新建独立会话" }).first().click();
  await page.getByRole("dialog", { name: "新建独立会话" }).getByRole("button", { name: "创建工作区" }).click();
  await expect(sidebar(page).getByRole("button", { name: /独立工作区 独立会话/ })).toHaveAttribute("aria-current", "page");
  await modelButton(page).click();
  await presetGroup(page).getByRole("menuitem", { name: /^快速/ }).click();
  await expect(modelButton(page)).toContainText("Mock Fast");
  const settings = await openSettings(page);
  const fast = settings.getByRole("group", { name: "快速", exact: true });
  await fast.getByRole("combobox", { name: "模型", exact: true }).selectOption("");
  const save = fast.getByRole("button", { name: "保存预设" });
  await save.click();
  await expect(save).toBeDisabled();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await modelButton(page).click();
  await expect(presetGroup(page).getByRole("menuitem", { name: /^快速/ })).toHaveCount(0);
  await expect(presetGroup(page).getByRole("menuitem", { name: /^审查/ })).toBeVisible();
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((call) => call === "agent_apply_model_preset")).toHaveLength(3);
  expect(calls).not.toContain("agent_set_thinking");
  expect(calls).not.toContain("config_save_settings");
});

test("presets cannot be chosen while the session awaits a user reply", async ({ page }) => {
  await page.goto("/?scenario=session&presets=1");
  await bindPreset(page, "快速", "Mock Fast · mock/mock-fast");
  await page.locator("[data-composer-input]").fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();
  await modelButton(page).click();
  await expect(presetGroup(page).getByRole("menuitem", { name: /^快速/ })).toBeDisabled();
  await expect(presetGroup(page)).toContainText("会话结束运行后可切换预设");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_apply_model_preset");
});

test("an explicit preset from the empty composer creates a session without sending its draft", async ({ page }) => {
  await page.goto("/?scenario=empty&presets=1");
  await bindPreset(page, "深度", "Mock Sonnet · mock/mock-sonnet", "high");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("保留这份草稿");
  await modelButton(page).click();
  await presetGroup(page).getByRole("menuitem", { name: /^深度/ }).click();
  await expect(modelButton(page)).toContainText(/Mock Sonnet\s*· High/);
  await expect(composer).toHaveValue("保留这份草稿");
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((call) => call === "session_create")).toHaveLength(1);
  expect(calls).not.toContain("agent_prompt");
});
