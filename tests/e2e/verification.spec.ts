import { expect, test } from "@playwright/test";

test("verificationLoop 和 codingMcpHints 默认关闭、可搜索并持久保存", async ({ page }) => {
  await page.goto("/?scenario=session");
  const openSettingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await openSettingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();

  const search = settings.getByPlaceholder(/搜索设置/);
  for (const keyword of ["verificationLoop", "验证与纠错", "codingMcpHints", "按需提示", "@context7"]) {
    await search.fill(keyword);
    await expect(settings.getByRole("button", { name: "智能体", exact: true })).toBeVisible();
  }
  await expect(settings.getByRole("heading", { name: /^编程工具/ })).toBeVisible();
  await search.fill("");
  await settings.getByRole("button", { name: /^高级编程设置/ }).click();

  const verificationLoop = settings.getByRole("switch", { name: "验证与纠错", exact: true });
  const codingMcpHints = settings.getByRole("switch", { name: "编程 MCP 按需提示", exact: true });
  await expect(verificationLoop).not.toBeChecked();
  await expect(codingMcpHints).not.toBeChecked();
  await settings.getByRole("button", { name: "验证与纠错说明", exact: true }).click();
  await expect(settings.getByText("记录测试结果并提示下一步。不会自动运行命令，默认只接受改动后的直接测试。", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "编程 MCP 按需提示说明", exact: true }).click();
  await expect(settings.getByText("需要时查找 Playwright/Context7。不会自动安装、认证或连接。", { exact: true })).toBeVisible();

  await verificationLoop.click();
  await expect(verificationLoop).toBeChecked();
  await codingMcpHints.click();
  await expect(codingMcpHints).toBeChecked();
  const saved = () => page.evaluate(() =>
    window.__PRAGENT_MOCK__?.calls.filter((name) => name === "config_save_settings").length ?? 0);
  await expect.poll(saved).toBeGreaterThanOrEqual(2);

  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const reopened = page.getByRole("dialog", { name: "设置", exact: true });
  await reopened.getByRole("button", { name: "智能体", exact: true }).click();
  await reopened.getByRole("button", { name: /^高级编程设置/ }).click();
  await expect(reopened.getByRole("switch", { name: "验证与纠错", exact: true })).toBeChecked();
  await expect(reopened.getByRole("switch", { name: "编程 MCP 按需提示", exact: true })).toBeChecked();

  await reopened.getByRole("switch", { name: "验证与纠错", exact: true }).click();
  await expect.poll(saved).toBeGreaterThanOrEqual(3);
  await reopened.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const final = page.getByRole("dialog", { name: "设置", exact: true });
  await final.getByRole("button", { name: "智能体", exact: true }).click();
  await final.getByRole("button", { name: /^高级编程设置/ }).click();
  await expect(final.getByRole("switch", { name: "验证与纠错", exact: true })).not.toBeChecked();
  await expect(final.getByRole("switch", { name: "编程 MCP 按需提示", exact: true })).toBeChecked();
});

test("任务收据区分模型记录与命令实测，并展示实测次数和纠错动作", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=verification");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));

  await page.evaluate(async () => {
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    const reactUrl = resources.find((url) => /\/deps\/react\.js(\?|$)/.test(url));
    const reactDomUrl = resources.find((url) => /\/deps\/react-dom_client\.js(\?|$)/.test(url));
    if (!reactUrl || !reactDomUrl) throw new Error("未找到 Vite 预构建的 React 模块");
    const [ReactModule, ReactDomModule, receipt, store] = await Promise.all([
      import(reactUrl),
      import(reactDomUrl),
      import("/src/components/workbench/TaskEvidenceSection.tsx"),
      import("/src/stores/useSessionStore.ts"),
    ]);
    const React = ReactModule.default ?? ReactModule;
    const ReactDom = ReactDomModule.default ?? ReactDomModule;
    const host = document.createElement("div");
    host.id = "verification-receipt-test";
    document.body.append(host);
    const current = store.useSessionStore.getState().current;
    if (!current) throw new Error("缺少当前 Mock 会话");
    ReactDom.createRoot(host).render(React.createElement(receipt.TaskEvidenceSection, {
      sessionId: current.sessionId,
      target: { kind: "timeline", treeId: "receipt-tree", taskId: "timeline-test" },
    }));
  });

  const receipt = page.locator("#verification-receipt-test").getByRole("region", { name: "任务收据", exact: true });
  await receipt.getByRole("button", { name: "任务收据", exact: true }).click();
  await expect(receipt.getByText("显示最近一次任务更新前", { exact: false })).toBeVisible();

  const verification = receipt.getByRole("region", { name: "验证证据", exact: true });
  const modelRow = verification.locator("button").filter({ hasText: "修复后格式化测试通过" });
  await expect(modelRow).toContainText("已通过");
  await expect(modelRow).toContainText("模型记录");
  await expect(modelRow).not.toContainText("退出码");
  await modelRow.click();
  const modelItem = modelRow.locator("..");
  await expect(modelItem).toContainText("模型记录：以下摘要和修前/修后结果均由模型提供，未经本轮命令实测核对。");
  await expect(modelItem).toContainText("1 passed");

  const commandRow = verification.locator("button").filter({ hasText: "复测 pnpm test -- format" });
  await expect(commandRow).toContainText("命令实测 · 退出码 0");
  await commandRow.click();
  const commandItem = commandRow.locator("..");
  await expect(commandItem).toContainText("退出码来自本轮实际命令；摘要、复现输入和修前/修后结果仍是模型提供的描述。");

  const repairRow = receipt.locator("button").filter({ hasText: "已给出修复提示" });
  await expect(repairRow).toContainText("pnpm test -- format");
  await expect(repairRow).toContainText("测试失败");
  await expect(repairRow).toContainText("退出码 1");
  await expect(repairRow).toContainText("第 1 次实测");
  await expect(repairRow).toContainText("复测未通过");
  await repairRow.click();
  const repairItem = repairRow.locator("..");
  await expect(repairItem).toContainText("format suite: 1 failed");
  await expect(repairItem).toContainText("验证与纠错：第 1 次实测，复测结果：复测未通过；后续动作：已给出修复提示。");

  const stopRow = receipt.locator("button").filter({ hasText: "已给出停止提示" });
  await expect(stopRow).toContainText("pnpm test -- format");
  await expect(stopRow).toContainText("测试失败");
  await expect(stopRow).toContainText("退出码 1");
  await expect(stopRow).toContainText("第 2 次实测");
  await expect(stopRow).toContainText("复测未通过");
  await expect(stopRow).not.toContainText("拦截");
  await stopRow.click();
  const stopItem = stopRow.locator("..");
  await expect(stopItem).toContainText("format suite: 1 failed again");
  await expect(stopItem).toContainText("验证与纠错：第 2 次实测，复测结果：复测未通过；后续动作：已给出停止提示。");
  await expect(stopItem).toContainText("停止提示仅建议模型结束自动修复，不会拦截命令执行。");
  await expect(receipt).not.toContainText("命令被拦截");
  await expect(receipt).not.toContainText("已拦截");

  const passRow = receipt.locator("button").filter({ hasText: "已确认通过" });
  await expect(passRow).toContainText("pnpm test -- format");
  await expect(passRow).toContainText("测试通过");
  await expect(passRow).toContainText("退出码 0");
  await expect(passRow).toContainText("第 1 次实测");
  await expect(passRow).toContainText("复测通过");
  await passRow.click();
  const passItem = passRow.locator("..");
  await expect(passItem).toContainText("format suite: 12 passed");
  await expect(passItem).toContainText("验证与纠错：第 1 次实测，复测结果：复测通过；后续动作：已确认通过。");

  const unverifiedRow = receipt.locator("button").filter({ hasText: "pnpm test -- format --watch" });
  await expect(unverifiedRow).toContainText("未记录最终结果");
  await expect(unverifiedRow).toContainText("第 1 次实测");
  await expect(unverifiedRow).toContainText("复测未验证");
  await expect(unverifiedRow).toContainText("未验证");

  const plainRow = receipt.locator("button").filter({ hasText: "pnpm lint" });
  await expect(plainRow).toContainText("命令成功");
  await expect(plainRow).toContainText("退出码 0");
  await expect(plainRow).not.toContainText("次实测");
});
