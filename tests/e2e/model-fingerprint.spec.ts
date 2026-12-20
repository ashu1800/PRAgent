import { expect, test } from "@playwright/test";

test("模型指纹测试锁住操作，不切换模型或发送草稿，结束后只标记被测行", async ({ page }) => {
  await page.goto("/?scenario=session&computerUseModels&speed=slow");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  const composer = page.locator("[data-composer-input]");
  await composer.fill("保留这份草稿");
  const trigger = page.getByRole("button", { name: /Mock Sonnet/ });
  await trigger.click();
  const menu = page.getByRole("menu", { name: "模型", exact: true });
  const current = menu.getByRole("menuitemradio", { checked: true });
  const other = menu.getByRole("menuitemradio", { name: /Mock Text/ });
  const button = menu.getByRole("menuitem", { name: "测试 Mock Text 的模型指纹" });
  const bounds = (await other.boundingBox())!;
  const callsBefore = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls.length);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "正在测试模型指纹" });
  await expect(dialog).toHaveText(/Mock Text.*测试结果仅作参考，并不代表真实水平/);
  await expect(dialog.getByRole("status")).toContainText("正在收集样本");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Comma");
  await page.keyboard.press("Control+Shift+E");
  await page.keyboard.press("2");
  await page.keyboard.press("Enter");
  await page.mouse.click(bounds.x + 20, bounds.y + 10);
  await page.mouse.click(10, 10);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveCount(0, { timeout: 10000 });
  await expect(page.getByRole("dialog", { name: "设置" })).toHaveCount(0);
  await expect(trigger).toContainText("Mock Sonnet");
  await expect(composer).toContainText("保留这份草稿");
  await expect(current).not.toContainText("满血");
  await expect(other).toContainText("满血");
  // 一行有选中标记，另一行有评级，两行的容量仍应右对齐。
  const capRight = await menu.locator(".pragent-model-cap").evaluateAll((caps) =>
    caps.map((cap) => cap.getBoundingClientRect().right)
  );
  expect(capRight[0]).toBeCloseTo(capRight[1], 0);
  const calls = await page.evaluate((offset) => window.__PRAGENT_MOCK__!.calls.slice(offset), callsBefore);
  expect(calls.filter((c) => ["test_model_fingerprint", "agent_prompt", "agent_set_thinking", "agent_set_model", "session_create"].includes(c))).toEqual(["test_model_fingerprint"]);
  await other.click();
  await expect(trigger).toHaveCount(0);
  await expect(page.locator(".pragent-model-trigger")).toContainText("Mock Text");
});

test("模型指纹复测覆盖评级，失败保留旧徽章，未收录只显示匹配信息", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  await page.getByRole("button", { name: /Mock Sonnet/ }).click();
  const menu = page.getByRole("menu", { name: "模型", exact: true });
  const row = menu.getByRole("menuitemradio", { name: /Mock Sonnet/ });
  const button = menu.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" });
  const run = async (outcome: "partial" | "degraded" | "error" | null) => {
    await page.evaluate((value) => { window.__PRAGENT_MOCK__!.fingerprintOutcome = value; }, outcome);
    await button.click();
    await expect(page.getByRole("dialog", { name: "正在测试模型指纹" })).toHaveCount(0);
    await expect(button).toBeEnabled();
  };
  await run("partial");
  await expect(row).toContainText("残血");
  await run("error");
  await expect(page.getByText("模型指纹测试失败", { exact: true })).toBeVisible();
  await expect(row).toContainText("残血");
  await run("degraded");
  await expect(row).toContainText("降智");
  await run(null);
  await expect(row).not.toContainText(/满血|残血|降智/);
  await row.hover();
  await button.hover();
  const tooltip = page.getByRole("tooltip");
  await expect(tooltip).toContainText("参考库未收录该型号，暂不评级");
  await expect(tooltip).toContainText("最接近 gpt-5.4");
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("指纹重试期间保留成功样本进度和操作锁，重试耗尽不覆盖评级", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  await page.locator(".pragent-model-trigger").click();
  const button = page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" });
  const row = page.getByRole("menuitemradio", { name: /Mock Sonnet/ });
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText("重试可能额外消耗 API 额度");
  await button.click();
  await expect(row).toContainText("满血");
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.fingerprintOutcome = "retryExhausted"; });
  await button.click();
  const dialog = page.getByRole("dialog", { name: "正在测试模型指纹" });
  const status = dialog.getByRole("status");
  await expect(status).toHaveText(/2\/3.*样本 3 暂时失败，2 秒后重试（1\/2）/);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Comma");
  await expect(status).toHaveText(/2\/3.*正在重试样本 3（2\/2）/);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "设置" })).toHaveCount(0);
  await expect(page.getByText("样本重试 2 次后仍未完成，请稍后再试。")).toBeVisible();
  await expect(row).toContainText("满血");
  await expect(button).toBeEnabled();
});

test("模型指纹只在 V4.1 Flash 通用 ID 满血时显示对应快照，悬停可查匹配方式", async ({ page }) => {
  await page.goto("/?scenario=session&fingerprintModels");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  await page.locator(".pragent-model-trigger").click();
  const menu = page.getByRole("menu", { name: "模型", exact: true });
  for (const [id, version, kind] of [
    ["deepseek-flash", "1214", "同产品线别名"],
    ["deepseek-v4.1-flash", "1017", "同型号快照版本"],
  ]) {
    await page.evaluate((value) => { window.__PRAGENT_MOCK__!.fingerprintVersion = value; }, version);
    await menu.getByRole("menuitem", { name: `测试 ${id} 的模型指纹` }).click();
    const row = menu.getByRole("menuitemradio", { name: id });
    const badge = row.locator(".pragent-model-grade");
    await expect(badge).toHaveText(version);
    await badge.hover();
    const tip = page.getByRole("tooltip");
    await expect(tip).toContainText(`声明型号：${id}`);
    await expect(tip).toContainText(`最接近 deepseek-v4.1-flash-${version}`);
    await expect(tip).toContainText(`匹配方式：${kind}`);
    await expect(tip).toContainText("库内置信度 91%");
    await expect(tip).toContainText("测试结果仅作参考，并不代表真实水平");
  }
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.fingerprintOutcome = "partial"; });
  await menu.getByRole("menuitem", { name: "测试 deepseek-flash 的模型指纹" }).click();
  await expect(menu.getByRole("menuitemradio", { name: /deepseek-flash/ })).toContainText("残血");
  await expect(menu.getByRole("menuitemradio", { name: /deepseek-v4.1-flash/ })).toContainText("1017");
});

test("参考库可手动同步、保留旧评级，关闭自动更新后重启仍生效", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  const calls = () => page.evaluate(() => window.__PRAGENT_MOCK__!.calls);
  await expect.poll(calls).toContain("reference:automatic");
  const trigger = page.locator(".pragent-model-trigger");
  const button = page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" });
  const row = page.getByRole("menuitemradio", { name: /Mock Sonnet/ });
  await trigger.click();
  await button.click();
  await expect(row).toContainText("满血");
  await page.keyboard.press("Escape");

  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  const openModels = async () => {
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    await settings.getByRole("button", { name: "模型", exact: true }).click();
  };
  await openModels();
  const toggle = settings.getByRole("switch", { name: "自动更新参考库" });
  const check = settings.getByRole("button", { name: "检查参考库更新", exact: true });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(settings.getByText("84 个模型", { exact: true })).toBeVisible();
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.referenceOutcome = "updated"; });
  await check.click();
  await expect(settings.getByText("85 个模型", { exact: true })).toBeVisible();
  await expect(settings.getByText(/数据版本 · 2026-12-20/)).toBeVisible();
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.referenceOutcome = "failed"; });
  await check.click();
  await expect(settings.getByText("同步失败，继续使用本地参考库。")).toBeVisible();
  await expect(settings.getByText("85 个模型", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await trigger.click();
  await expect(row).toContainText("满血");
  await row.getByText("满血").hover();
  await expect(page.getByRole("tooltip")).toContainText("基于旧版参考库，建议重新测试");
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText("基于旧版参考库，建议重新测试");
  expect((await calls()).filter((c) => c === "test_model_fingerprint")).toHaveLength(1);
  await page.reload();
  await openModels();
  await expect(toggle).not.toBeChecked();
  expect(await calls()).not.toContain("reference:automatic");
});
