import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

async function holdFingerprint(page: Page) {
  const release = await page.evaluateHandle(() => {
    const gate = Promise.withResolvers<void>();
    window.__PRAGENT_MOCK__!.beforeFingerprintResult = gate.promise;
    return gate.resolve;
  });
  return () => release.evaluate((resolve) => resolve());
}

test("多密钥指纹使用模型所绑定的协议与密钥 ID，不发送密钥内容", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  const requests = await page.evaluateHandle(async () => {
    const path = "/src/stores/useConfigStore.ts";
    const { useConfigStore } = await import(path);
    await useConfigStore.getState().saveModels((models: import("../../src/types/ipc").ModelsConfig) => {
      const [provider] = Object.values(models.providers);
      provider.api = "openai-completions";
      provider.apiKeys = [{ id: "default", name: "Primary" }, { id: "team-b", name: "Team B", api: "openai-responses" }];
      provider.models[0].apiKeyId = "team-b";
      delete provider.models[0].api;
    });
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> } }).__TAURI_INTERNALS__;
    const orig = ipc.invoke.bind(ipc);
    const seen: unknown[] = [];
    ipc.invoke = async (cmd, args) => {
      if (cmd === "test_model_fingerprint") {
        seen.push([args?.expectedKeyId, args?.expectedApi, Boolean(args?.apiKey)]);
        throw new Error("modelUnavailable");
      }
      return orig(cmd, args);
    };
    return seen;
  });
  await page.locator(".pragent-model-trigger").click();
  const button = page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" });
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText("Team B · OpenAI Responses");
  await button.click();
  const error = page.locator('[data-toast-tone="error"]');
  await expect(error).toContainText("Team B · OpenAI Responses");
  await expect(error).toContainText("当前密钥无法使用该模型");
  expect(await requests.jsonValue()).toEqual([["team-b", "openai-responses", false]]);
});

test("指纹测试只标记被测模型，期间可调整推理、切换模型和编辑草稿", async ({ page }) => {
  await page.goto("/?scenario=session&computerUseModels");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  const release = await holdFingerprint(page);
  const composer = page.locator("[data-composer-input]");
  await composer.fill("保留这份草稿");
  const trigger = page.locator(".pragent-model-trigger");
  await trigger.click();
  const menu = page.getByRole("menu", { name: "模型", exact: true });
  const sonnet = menu.getByRole("menuitemradio", { name: /Mock Sonnet/ });
  const other = menu.getByRole("menuitemradio", { name: /Mock Text/ });
  const running = menu.getByRole("menuitem", { name: "正在测试模型指纹 · Mock Sonnet" });
  const callsBefore = await page.evaluate(() => window.__PRAGENT_MOCK__!.calls.length);
  await menu.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" }).click();
  await expect(running).toHaveAttribute("aria-busy", "true");
  await expect(menu.locator('[aria-busy="true"]')).toHaveCount(1);
  await expect(page.getByRole("dialog", { name: "正在测试模型指纹" })).toHaveCount(0);
  await expect(sonnet).toBeChecked();
  await expect(other).toBeEnabled();
  await expect(running).toBeDisabled();
  await running.dispatchEvent("click");
  await menu.getByRole("menuitem", { name: "测试 Mock Text 的模型指纹" }).dispatchEvent("click");
  const stop = running.locator("linearGradient stop").first();
  await expect(stop).toHaveCSS("animation-name", "pragent-fingerprint-flow");
  await page.evaluate(() => document.documentElement.setAttribute("data-motion", "reduced"));
  await expect(stop).toHaveCSS("animation-name", "none");
  await expect(running.locator("svg")).toBeVisible();
  await sonnet.hover();
  await running.hover();
  await expect(page.getByRole("tooltip")).toContainText("正在收集样本 · 2/3");
  const slider = page.getByRole("slider", { name: "推理等级" });
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuetext", "极高");
  await other.click();
  await expect(trigger).toContainText("Mock Text");
  await expect(trigger.locator(".pragent-fingerprint-live")).toHaveCount(0);
  await expect(menu).toBeHidden();
  await composer.click();
  await composer.press("End");
  await page.keyboard.insertText("，继续编辑");
  await trigger.click();
  await expect(other).toBeChecked();
  await expect(running).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await composer.click();
  await release();
  const toast = page.locator('[data-toast-tone="success"]').filter({ hasText: "模型指纹测试完成" });
  await expect(toast).toContainText("Mock Sonnet · 满血");
  await expect(composer).toBeFocused();
  await expect(composer).toContainText("保留这份草稿，继续编辑");
  await expect(trigger).toContainText("Mock Text");
  await trigger.click();
  await expect(running).toHaveCount(0);
  await expect(sonnet).toContainText("满血");
  await expect(other).not.toContainText("满血");
  const capRight = await menu.locator(".pragent-model-cap").evaluateAll((caps) =>
    caps.map((cap) => cap.getBoundingClientRect().right)
  );
  expect(capRight[0]).toBeCloseTo(capRight[1], 0);
  const calls = await page.evaluate((offset) => window.__PRAGENT_MOCK__!.calls.slice(offset), callsBefore);
  expect(calls.filter((c) => ["test_model_fingerprint", "agent_prompt", "agent_set_thinking", "agent_set_model", "session_create"].includes(c))).toEqual([
    "test_model_fingerprint", "agent_set_thinking", "agent_set_model",
  ]);
  await expect(toast).toHaveCount(0, { timeout: 8000 });
});

test("指纹测试不阻止发送消息，离开对话后右上角仍提示失败原因并自动消失", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const trigger = page.locator(".pragent-model-trigger");
  await trigger.click();
  const release = await holdFingerprint(page);
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.fingerprintOutcome = "rateLimited"; });
  await page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" }).click();
  const composer = page.locator("[data-composer-input]");
  // 菜单展开时，编辑器右半边有推理等级滑杆，点击左侧可见的输入区域。
  await composer.click({ position: { x: 12, y: 12 } });
  await expect(page.locator(".pragent-model-list")).toBeHidden();
  await expect(trigger.locator(".pragent-fingerprint-live")).toBeVisible();
  await composer.fill("测试时也能正常发送");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.calls)).toContain("agent_prompt");
  await openMainView(page, "文件");
  await expect(page.locator("#main-tab-files")).toHaveAttribute("aria-selected", "true");
  await release();
  const toast = page.locator('[data-toast-tone="error"]').filter({ hasText: "模型指纹测试失败" });
  await expect(toast).toContainText("Mock Sonnet");
  await expect(toast).toContainText("提供商限制了请求频率");
  const rect = (await toast.boundingBox())!;
  expect(rect.y).toBeLessThan(150);
  expect(rect.x + rect.width).toBeGreaterThan(page.viewportSize()!.width - 40);
  await expect(toast).toHaveCount(0, { timeout: 8000 });
  await openMainView(page, "对话");
  await expect(trigger.locator(".pragent-fingerprint-live")).toHaveCount(0);
  await trigger.click();
  await expect(page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" })).toBeEnabled();
});

test("切换会话后指纹任务继续，同 ID 的其他提供商不会显示进度或评级", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  await page.evaluate(async () => {
    const url = performance.getEntriesByType("resource").find((entry) =>
      new URL(entry.name).pathname === "/src/stores/useConfigStore.ts"
    )!.name;
    const { useConfigStore } = await import(url);
    await useConfigStore.getState().saveModels((models: import("../../src/types/ipc").ModelsConfig) => {
      const [source] = Object.values(models.providers);
      models.providers.second = { ...source, name: "Second" };
    });
  });
  const release = await holdFingerprint(page);
  const trigger = page.locator(".pragent-model-trigger");
  await trigger.click();
  await page.getByRole("menuitem", { name: "测试 Second / Mock Sonnet 的模型指纹" }).click();
  const otherSession = page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ });
  await otherSession.click();
  await expect(otherSession).toHaveAttribute("aria-current", "page");
  await expect(trigger.locator(".pragent-fingerprint-live")).toHaveCount(0);
  await trigger.click();
  const rows = page.locator(".pragent-model-row");
  const target = rows.filter({ hasText: "Second" });
  await expect(rows).toHaveCount(2);
  await expect(rows.locator('[aria-busy="true"]')).toHaveCount(1);
  await expect(target.locator(".pragent-fingerprint-live")).toBeVisible();
  await release();
  await expect(page.locator('[data-toast-tone="success"]')).toContainText("Second / Mock Sonnet · 满血");
  await expect(target).toContainText("满血");
  await expect(rows.locator(".pragent-model-grade")).toHaveCount(1);
});

test("后台指纹结果使用完成时的界面语言，忙碌时再次激活只提交一次", async ({ page }) => {
  await page.goto("/?scenario=session");
  const trigger = page.locator(".pragent-model-trigger");
  await trigger.click();
  const release = await holdFingerprint(page);
  const button = page.locator(".pragent-model-test").first();
  await button.click();
  await expect(button).toHaveAttribute("aria-busy", "true");
  await button.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.locator(".pragent-model-list")).toHaveCount(0);
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setLocale("en");
  });
  await release();
  const result = page.locator('[data-placement="top-right"]');
  await expect(result).toContainText("Model fingerprint test completed");
  await expect(result).toContainText("Mock Sonnet · Full");
  await expect(result).toContainText("Closest match");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__!.calls.filter((cmd) => cmd === "test_model_fingerprint"))).toHaveLength(1);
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

test("指纹重试进度在悬停时可见，打开设置不打断测试，重试耗尽不覆盖评级", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.getByRole("tab", { name: "修复 formatDuration" })).toBeVisible();
  await page.locator(".pragent-model-trigger").click();
  const button = page.getByRole("menuitem", { name: "测试 Mock Sonnet 的模型指纹" });
  const row = page.getByRole("menuitemradio", { name: /Mock Sonnet/ });
  await button.hover();
  await expect(page.getByRole("tooltip")).toContainText("重试可能额外消耗 API 额度");
  await button.click();
  await expect(row).toContainText("满血");
  const release = await holdFingerprint(page);
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.fingerprintOutcome = "retryExhausted"; });
  await button.click();
  await row.hover();
  await page.getByRole("menuitem", { name: /正在测试模型指纹/ }).hover();
  const status = page.getByRole("tooltip").getByRole("status");
  await expect(status).toContainText("2/3");
  await release();
  await expect(status).toHaveText(/2\/3.*样本 3 暂时失败，2 秒后重试（1\/2）/);
  await expect(status).toHaveText(/2\/3.*正在重试样本 3（2\/2）/);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(settings).toBeVisible();
  await expect(page.getByRole("alert").filter({ hasText: "样本重试 2 次后仍未完成" })).toBeVisible();
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await page.locator(".pragent-model-trigger").click();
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

test("参考库可手动同步并保留旧评级，自动更新保持内置开启", async ({ page }) => {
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
    await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  };
  await openModels();
  const reference = settings.locator('[data-setting="model.fingerprint"]');
  await expect(reference).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByRole("button", { name: "检查参考库更新", exact: true })).toHaveCount(0);
  await reference.click();
  await expect(reference).toHaveAttribute("aria-expanded", "true");
  const check = settings.getByRole("button", { name: "检查参考库更新", exact: true });
  await expect(settings.getByRole("switch", { name: "自动更新参考库" })).toHaveCount(0);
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
});
