import { expect, test } from "@playwright/test";

test("built-in timeline plugin opens its host panel and controls its visibility", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "插件", exact: true }).click();
  await expect(page.getByRole("region", { name: "时间线", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "打开时间线工作台", exact: true }).click();
  await expect(page.getByRole("tab", { name: "任务", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "内置插件：时间线" })).toBeVisible();
  await expect(page.getByText("团队协作任务", { exact: true })).toBeVisible();

  const settings = page.getByRole("dialog", { name: "设置" });
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  await settings.getByRole("button", { name: "插件", exact: true }).click();
  await expect(settings.getByText("内置插件", { exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: /卸载插件 时间线/ })).toHaveCount(0);
  await settings.getByRole("switch", { name: "停用插件 时间线" }).click();
  await expect(page.getByRole("region", { name: "内置插件：时间线" })).toHaveCount(0);
  await expect(page.getByText("团队协作任务", { exact: true })).toBeVisible();

  await settings.getByRole("switch", { name: "启用插件 时间线" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("region", { name: "内置插件：时间线" })).toBeVisible();
});

test("built-in timeline plugin follows the English locale", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  const settings = page.getByRole("dialog");
  await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
  await settings.getByRole("button", { name: "通用", exact: true }).click();
  await settings.getByRole("button", { name: "English", exact: true }).click();
  await expect(settings).toHaveAttribute("aria-label", "Settings");
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await settings.getByRole("button", { name: "Plugins", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Timeline", exact: true })).toBeVisible();
  await expect(settings.getByText("Built-in", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Dismiss", exact: true }).click();

  await page.getByRole("button", { name: /Right Workbench/i }).click();
  await page.getByRole("tab", { name: "Plugins", exact: true }).click();
  await expect(page.getByRole("region", { name: "Timeline", exact: true })).toBeVisible();
  await expect(page.getByText("PRAgent's built-in task trees, annotations, and progress reports.", { exact: true })).toBeVisible();
});

test("connects a development directory, shows debug output, and disconnects without deleting its source", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=1");
  const settings = page.getByRole("dialog", { name: "设置" });
  const openPlugins = async () => {
    await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
    await settings.getByRole("button", { name: "插件", exact: true }).click();
  };

  await openPlugins();
  await settings.getByRole("button", { name: "连接开发目录", exact: true }).click();
  await expect(settings.getByRole("region", { name: "开发插件目录预览" })).toBeVisible();
  await expect(settings.getByRole("region", { name: "开发插件目录预览" })).toContainText("后续保存和构建");
  await settings.getByRole("button", { name: "连接并保持停用", exact: true }).click();
  await expect(settings.getByText("开发链接", { exact: true })).toBeVisible();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();

  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  const enable = page.getByRole("alertdialog", { name: /启用插件/ });
  await expect(enable).toContainText("C:/plugins/test-fixture");
  await expect(enable).toContainText("之后保存或构建的更改");
  await enable.getByRole("button", { name: "启用插件", exact: true }).click();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "插件", exact: true }).click();
  await page.getByRole("button", { name: "运行夹具", exact: true }).click();
  await expect(page.getByText("开发输出", { exact: false }).first()).toBeVisible();
  await expect(page.getByLabel("插件调试输出（stderr）")).toContainText("开发输出");

  const composer = page.locator("[data-composer-input]");
  await composer.fill("/plugin:test.fixture:verify fail");
  await composer.press("Enter");
  await expect(page.getByLabel("插件命令执行失败")).toContainText("dev stack trace: expected fixture failure");
  await expect(composer).toHaveText("/plugin:test.fixture:verify fail");

  await openPlugins();
  await settings.getByRole("button", { name: "断开", exact: true }).click();
  const disconnect = page.getByRole("alertdialog", { name: /断开开发插件/ });
  await expect(disconnect).toContainText("不会删除开发目录或源码");
  await disconnect.getByRole("button", { name: "断开", exact: true }).click();
  await expect(settings.getByText("test.fixture", { exact: true })).toHaveCount(0);
  await expect(settings.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("plugin_uninstall"))).toBe(true);
});

test("installs, enables, invokes, and removes a local extension through its public surfaces", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=1");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const settings = page.getByRole("dialog", { name: "设置" });
  const fixturePlugin = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  const openPlugins = async () => {
    await page.locator("aside").first().getByRole("button", { name: "软件设置", exact: true }).click();
    await settings.getByRole("button", { name: "插件", exact: true }).click();
  };
  const calls = (command: string) => page.evaluate((id) =>
    window.__PRAGENT_MOCK__?.calls.filter((item) => item === id).length ?? 0, command);

  await openPlugins();
  await settings.getByRole("button", { name: "安装本地插件", exact: true }).click();
  await expect(settings.getByText("测试夹具", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "安装", exact: true }).click();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();
  expect(await calls("plugin_invoke")).toBe(0);

  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  const enable = page.getByRole("alertdialog", { name: /启用插件/ });
  await expect(enable).toContainText(/Node\.js|当前用户|操作系统/);
  await enable.getByRole("button", { name: "启用插件", exact: true }).click();
  await expect(fixturePlugin.getByText("已启用", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "插件", exact: true }).click();
  await page.getByLabel("夹具参数").fill("面板输入");
  await page.getByRole("button", { name: "运行夹具", exact: true }).click();
  await expect(page.getByText("夹具返回 面板输入", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "追加到输入框", exact: true }).click();
  await expect(composer).toHaveText("夹具草稿 面板输入");
  expect(await calls("agent_prompt")).toBe(0);

  await page.evaluate(() => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    const released = new Promise<void>((resolve) => {
      window.addEventListener("plugin-test-release", () => resolve(), { once: true });
    });
    ipc.invoke = async (command: string, args: unknown, options: unknown) => {
      const result = await invoke.call(ipc, command, args, options);
      if (command === "plugin_invoke") await released;
      return result;
    };
  });
  await composer.fill("/plugin:test.fixture:verify 命令输入");
  await composer.press("Enter");
  await expect.poll(() => calls("plugin_invoke")).toBe(2);
  await composer.fill("等待插件时写的新草稿");
  await page.evaluate(() => window.dispatchEvent(new Event("plugin-test-release")));
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toBeVisible();
  await expect(composer).toHaveText("等待插件时写的新草稿");

  const sidebar = page.locator("aside").first();
  const originalSession = sidebar.locator('button[aria-current="page"]');
  const originalName = await originalSession.getAttribute("aria-label") ?? await originalSession.innerText();
  const otherSession = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await otherSession.click();
  await expect(otherSession).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toHaveCount(0);
  await sidebar.getByRole("button", { name: originalName, exact: true }).click();
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toBeVisible();

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await palette.getByPlaceholder("搜索会话、工作区、模型或常用操作…").fill("执行夹具命令");
  await palette.getByRole("option", { name: /执行夹具命令/ }).click();
  await expect.poll(() => calls("plugin_invoke")).toBe(3);

  await composer.fill("/plugin:test.fixture:prompt:");
  await expect(page.getByText("/plugin:test.fixture:prompt:template", { exact: true })).toBeVisible();
  await openPlugins();
  await settings.getByRole("switch", { name: "停用插件 测试夹具" }).click();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByText("夹具面板", { exact: true })).toHaveCount(0);
  await composer.fill("/plugin:test.fixture:verify 再次运行");
  await composer.press("Enter");
  expect(await calls("plugin_invoke")).toBe(3);
  expect(await calls("agent_prompt")).toBe(0);

  await openPlugins();
  await settings.getByRole("button", { name: "卸载插件 测试夹具" }).click();
  await page.getByRole("alertdialog", { name: /卸载插件/ }).getByRole("button", { name: "卸载", exact: true }).click();
  await expect(settings.getByText("test.fixture", { exact: true })).toHaveCount(0);
});
