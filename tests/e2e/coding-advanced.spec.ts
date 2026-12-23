import { expect, test } from "@playwright/test";

test("编程工具默认收起，说明按需展开，开关计数与窄屏布局同步", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  const header = settings.getByRole("button", { name: /^编程工具/ });
  const debug = settings.getByRole("switch", { name: "本机脚本调试" });
  const review = settings.getByRole("switch", { name: "独立代码审查" });
  const details = settings.getByRole("button", { name: "本机脚本调试说明" });
  await expect(header).toHaveAttribute("aria-expanded", "false");
  await expect(header).toContainText("已开启 0 / 10");
  await expect(debug).toBeHidden();
  await expect(settings.getByRole("combobox", { name: "命令转后台等待时间" })).toBeVisible();
  await header.press("Enter");
  await expect(debug).toHaveAccessibleDescription(/在本机单次暂停 Python 脚本/);
  await expect(review).toHaveAccessibleDescription(/请模型再做一次代码复核/);
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await details.press("Space");
  await expect(settings.getByText(/脚本会真实执行且没有沙箱/)).toBeVisible();
  await expect(debug).not.toBeChecked();
  await settings.getByRole("button", { name: "独立代码审查说明" }).click();
  await expect(details).toHaveAttribute("aria-expanded", "false");
  await expect(settings.getByText(/脚本会真实执行且没有沙箱/)).toBeHidden();
  await expect(settings.getByText(/需要第二意见时请求一次独立复核/)).toBeVisible();
  await expect.poll(async () => (await review.boundingBox())?.y === (await debug.boundingBox())?.y).toBe(true);
  await page.setViewportSize({ width: 540, height: 930 });
  await expect.poll(async () => (await review.boundingBox())?.x === (await debug.boundingBox())?.x).toBe(true);
  await review.click();
  await expect(header).toContainText("已开启 1 / 10");
  await header.click();
  await expect(review).toBeHidden();
  await expect(header).toContainText("已开启 1 / 10");
  await settings.getByPlaceholder(/搜索设置/).fill("code_debug");
  await expect(debug).toBeVisible();
  await expect(review).toBeChecked();
});

test("R6 高级编码开关默认关闭、可搜索并独立持久保存", async ({ page }) => {
  await page.goto("/?scenario=session");
  const openSettingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await openSettingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();

  const search = settings.getByPlaceholder(/搜索设置/);
  for (const keyword of [
    "codeAdvisor",
    "code_advisor",
    "独立代码审查",
    "codeGraph",
    "code_graph",
    "代码关系图",
    "codeDebug",
    "code_debug",
    "本机脚本调试",
    "teamCoordination",
    "team_coordination",
    "团队协作建议",
    "debugpy",
    "收据核验",
  ]) {
    await search.fill(keyword);
    await expect(settings.getByRole("button", { name: "智能体", exact: true })).toBeVisible();
  }
  await expect(settings.getByRole("button", { name: /^编程工具/ })).toHaveAttribute("aria-expanded", "true");
  await search.fill("");

  const advisor = settings.getByRole("switch", { name: "独立代码审查", exact: true });
  const graph = settings.getByRole("switch", { name: "代码关系图", exact: true });
  const debug = settings.getByRole("switch", { name: "本机脚本调试", exact: true });
  const team = settings.getByRole("switch", { name: "团队协作建议", exact: true });
  await expect(advisor).not.toBeChecked();
  await expect(graph).not.toBeChecked();
  await expect(debug).not.toBeChecked();
  await expect(team).not.toBeChecked();

  await settings.getByRole("button", { name: "独立代码审查说明", exact: true }).click();
  await expect(settings.getByText("需要第二意见时请求一次独立复核", { exact: false })).toBeVisible();
  await expect(settings.getByText("可能产生费用", { exact: false })).toBeVisible();
  await settings.getByRole("button", { name: "代码关系图说明", exact: true }).click();
  await expect(settings.getByText("查看符号引用和声明关系", { exact: false })).toBeVisible();
  await settings.getByRole("button", { name: "本机脚本调试说明", exact: true }).click();
  await expect(settings.getByText("在本机指定行暂停 Python 脚本", { exact: false })).toBeVisible();
  await expect(settings.getByText("脚本会真实执行且没有沙箱", { exact: false })).toBeVisible();
  await settings.getByRole("button", { name: "团队协作建议说明", exact: true }).click();
  await expect(settings.getByText("查看 Agent Team 的依赖和冲突", { exact: false })).toBeVisible();
  await expect(settings.getByText("只读，不修改任务或文件", { exact: false })).toBeVisible();

  await advisor.click();
  await expect(advisor).toBeChecked();
  await debug.click();
  await expect(debug).toBeChecked();
  await expect(graph).not.toBeChecked();
  await expect(team).not.toBeChecked();
  const saved = () =>
    page.evaluate(() =>
      window.__PRAGENT_MOCK__?.calls.filter((name) => name === "config_save_settings").length ?? 0
    );
  await expect.poll(saved).toBeGreaterThanOrEqual(2);

  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const reopened = page.getByRole("dialog", { name: "设置", exact: true });
  await reopened.getByRole("button", { name: "智能体", exact: true }).click();
  await reopened.getByRole("button", { name: /^编程工具/ }).click();
  await expect(reopened.getByRole("switch", { name: "独立代码审查", exact: true })).toBeChecked();
  await expect(reopened.getByRole("switch", { name: "代码关系图", exact: true })).not.toBeChecked();
  await expect(reopened.getByRole("switch", { name: "本机脚本调试", exact: true })).toBeChecked();
  await expect(reopened.getByRole("switch", { name: "团队协作建议", exact: true })).not.toBeChecked();

  await reopened.getByRole("switch", { name: "独立代码审查", exact: true }).click();
  await reopened.getByRole("switch", { name: "代码关系图", exact: true }).click();
  await reopened.getByRole("switch", { name: "团队协作建议", exact: true }).click();
  await expect.poll(saved).toBeGreaterThanOrEqual(5);

  await reopened.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const final = page.getByRole("dialog", { name: "设置", exact: true });
  await final.getByRole("button", { name: "智能体", exact: true }).click();
  await final.getByRole("button", { name: /^编程工具/ }).click();
  await expect(final.getByRole("switch", { name: "独立代码审查", exact: true })).not.toBeChecked();
  await expect(final.getByRole("switch", { name: "代码关系图", exact: true })).toBeChecked();
  await expect(final.getByRole("switch", { name: "本机脚本调试", exact: true })).toBeChecked();
  await expect(final.getByRole("switch", { name: "团队协作建议", exact: true })).toBeChecked();
});

test("R6 新工具在工具卡中显示中文标签、摘要和结果", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));

  await page.evaluate(async () => {
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    const reactUrl = resources.find((url) => /\/deps\/react\.js(\?|$)/.test(url));
    const reactDomUrl = resources.find((url) => /\/deps\/react-dom_client\.js(\?|$)/.test(url));
    if (!reactUrl || !reactDomUrl) throw new Error("未找到 Vite 预构建的 React 模块");
    const [ReactModule, ReactDomModule, toolCard, store] = await Promise.all([
      import(reactUrl),
      import(reactDomUrl),
      import("/src/components/tools/ToolCard.tsx"),
      import("/src/stores/useAppStore.ts"),
    ]);
    const React = ReactModule.default ?? ReactModule;
    const ReactDom = ReactDomModule.default ?? ReactDomModule;
    store.useAppStore.getState().setLocale("zh-CN");
    const host = document.createElement("div");
    host.id = "coding-advanced-toolcard-test";
    document.body.append(host);
    const cards = [
      {
        toolCallId: "advisor",
        toolName: "code_advisor",
        argumentsObj: { question: "检查并发逻辑", context: "private material" },
        status: "done",
        resultContent: [{ type: "text", text: "审查输出：未发现竞态" }],
      },
      {
        toolCallId: "graph",
        toolName: "code_graph",
        argumentsObj: { path: "src/graph.ts", line: 12, column: 3 },
        status: "done",
        resultContent: [{ type: "text", text: "引用：src/use.ts:8" }],
      },
      {
        toolCallId: "debug",
        toolName: "code_debug",
        argumentsObj: { path: "scripts/run.py", line: 7 },
        status: "running",
      },
      {
        toolCallId: "team",
        toolName: "team_coordination",
        argumentsObj: { task_id: "task-1" },
        status: "done",
        resultContent: [{ type: "text", text: "建议并行任务 A 与 B" }],
      },
    ];
    ReactDom.createRoot(host).render(
      React.createElement(
        "div",
        null,
        cards.map((props) => React.createElement(toolCard.ToolCard, { key: props.toolCallId, ...props }))
      )
    );
  });

  const host = page.locator("#coding-advanced-toolcard-test");
  const advisorRow = host.getByRole("button", { name: "已审查代码", exact: true }).locator("..");
  await expect(advisorRow).toContainText("完成");
  await expect(advisorRow).toContainText("检查并发逻辑");
  await expect(advisorRow).not.toContainText("private material");

  const graphRow = host.getByRole("button", { name: "已查询代码关系", exact: true }).locator("..");
  await expect(graphRow).toContainText("完成");
  await expect(graphRow).toContainText("src/graph.ts (L12:3)");

  const debugRow = host.getByRole("button", { name: "正在调试脚本", exact: true }).locator("..");
  await expect(debugRow).toContainText("执行中");
  await expect(debugRow).toContainText("scripts/run.py (L7)");

  const teamRow = host.getByRole("button", { name: "已分析团队协作", exact: true }).locator("..");
  await expect(teamRow).toContainText("完成");
  await expect(teamRow).toContainText("task-1");

  await host.getByRole("button", { name: "已审查代码", exact: true }).click();
  await expect(host.getByText("审查输出：未发现竞态", { exact: true })).toBeVisible();
  await host.getByRole("button", { name: "已分析团队协作", exact: true }).click();
  await expect(host.getByText("建议并行任务 A 与 B", { exact: true })).toBeVisible();
});
