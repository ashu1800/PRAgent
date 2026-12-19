import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

test("built-in timeline plugin opens its host panel and controls its visibility", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await openMainView(page, "插件");
  const enabled = page.getByRole("navigation", { name: "已启用插件" });
  await enabled.getByRole("button", { name: "时间线" }).click();
  await expect(page.getByText("PRAgent 内置的任务树、批注与进度报告面板。", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "打开任务视图", exact: true }).click();
  await expect(page.getByRole("tab", { name: "任务", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Timeline", exact: true })).toBeVisible();
  await expect(page.getByText("团队协作任务", { exact: true })).toHaveCount(0);

  const settings = page.getByRole("dialog", { name: "设置" });
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "插件", exact: true }).click();
  await expect(settings.getByRole("navigation").getByRole("button", { name: "时间线", exact: true })).toHaveCount(0);
  const timelineCard = settings.getByRole("listitem").filter({ hasText: "pragent.timeline" });
  await expect(timelineCard.getByText("内置插件", { exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: /卸载插件 时间线/ })).toHaveCount(0);

  await expect(settings.getByRole("button", { name: "打开插件页面 时间线", exact: true })).toBeVisible();
  await timelineCard.click();
  await expect(settings.getByRole("heading", { name: "时间线", exact: true })).toBeVisible();
  await expect(settings.getByRole("region", { name: "Timeline settings", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();

  await settings.getByRole("switch", { name: "停用插件 时间线" }).click();
  await expect(page.getByRole("region", { name: "Timeline", exact: true })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: "任务", exact: true })).toHaveCount(0);
  await timelineCard.click();
  await expect(settings.getByText("插件已停用。请启用插件后再查看此页面。", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();

  await settings.getByRole("switch", { name: "启用插件 时间线" }).click();
  await page.keyboard.press("Escape");
  await openMainView(page, "任务");
  await expect(page.getByRole("region", { name: "Timeline", exact: true })).toBeVisible();
});

test("面板桥在执行受控操作前检查插件声明，基础接口仍可用", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await openMainView(page, "任务");
  const frame = page.getByRole("region", { name: "Timeline", exact: true }).locator("iframe");
  // mock 环境不提供桌面端自定义协议的页面，通过同一个沙箱 iframe 发送真实 RPC。
  await frame.evaluate((element: HTMLIFrameElement) => {
    element.srcdoc = `<body><script>
      window.addEventListener('message', ({data}) => {
        if (data.type === 'pragent:rpc-result' || data.type === 'pragent:rpc-error') {
          document.body.append(data.id + ':' + data.type + ' ' + (data.error || ''));
        }
      });
      for (const method of ['host.getInit', 'shell.toast', 'shell.openSettings']) {
        parent.postMessage({type: 'pragent:rpc', id: method, method, params: {text: '面板测试'}}, '*');
      }
    </script></body>`;
  });
  const body = frame.contentFrame().locator("body");
  await expect(body).toContainText("host.getInit:pragent:rpc-result");
  await expect(body).toContainText("shell.toast:pragent:rpc-result");
  await expect(body).toContainText("shell.openSettings:pragent:rpc-error");
  await expect(page.getByRole("dialog", { name: "设置" })).toHaveCount(0);
});

test("built-in timeline plugin follows the English locale", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  const settings = page.getByRole("dialog");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "通用", exact: true }).click();
  await settings.getByRole("button", { name: "English", exact: true }).click();
  await expect(settings).toHaveAttribute("aria-label", "Settings");
  await settings.getByRole("button", { name: "General", exact: true }).click();
  await settings.getByRole("button", { name: "Plugins", exact: true }).click();
  await expect(settings.getByRole("heading", { name: "Timeline", exact: true })).toBeVisible();
  await expect(
    settings.getByRole("listitem").filter({ hasText: "pragent.timeline" }).getByText("Built-in", { exact: true })
  ).toBeVisible();
  await settings.getByRole("button", { name: "Open plugin page Timeline", exact: true }).click();
  await expect(settings.getByRole("region", { name: "Timeline settings", exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "Back to plugins", exact: true }).click();
  await settings.getByRole("button", { name: "Dismiss", exact: true }).click();

  await openMainView(page, "Plugins");
  const enabled = page.getByRole("navigation", { name: "Enabled plugins" });
  await enabled.getByRole("button", { name: "Timeline" }).click();
  await expect(page.getByRole("heading", { name: "Timeline", exact: true })).toBeVisible();
  await expect(page.getByText("PRAgent's built-in task trees, annotations, and progress reports.", { exact: true })).toBeVisible();
});

test("connects a development directory, shows debug output, and disconnects without deleting its source", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=1");
  const settings = page.getByRole("dialog", { name: "设置" });
  const openPlugins = async () => {
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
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
  await expect(enable).toContainText("未声明");
  await enable.getByRole("button", { name: "启用插件", exact: true }).click();
  await page.keyboard.press("Escape");

  await openMainView(page, "插件");
  const enabled = page.getByRole("navigation", { name: "已启用插件" });
  await enabled.getByRole("button", { name: "测试夹具" }).click();
  await page.getByRole("button", { name: "运行夹具", exact: true }).click();
  await expect(page.getByText("开发输出", { exact: false }).first()).toBeVisible();
  await expect(page.getByLabel("插件调试输出（stderr）")).toContainText("开发输出");

  await openMainView(page, "对话");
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
  await page.goto("/?scenario=session&pluginFixture=permissions");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();

  const settings = page.getByRole("dialog", { name: "设置" });
  const fixturePlugin = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  const openPlugins = async () => {
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    await settings.getByRole("button", { name: "插件", exact: true }).click();
  };
  const calls = (command: string) => page.evaluate((id) =>
    window.__PRAGENT_MOCK__?.calls.filter((item) => item === id).length ?? 0, command);

  await openPlugins();
  await settings.getByRole("button", { name: "安装本地插件", exact: true }).click();
  await expect(settings.getByText("测试夹具", { exact: true })).toBeVisible();
  const preview = settings.getByRole("region", { name: "插件信息" });
  await expect(preview.getByText("读取插件设置", { exact: true })).toBeVisible();
  await expect(preview).toContainText(/最低宿主版本.*1\.0\.8/);
  await settings.getByRole("button", { name: "安装", exact: true }).click();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();
  expect(await calls("plugin_invoke")).toBe(0);

  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  const enable = page.getByRole("alertdialog", { name: /启用插件/ });
  await expect(enable).toContainText(/Node\.js|当前用户|操作系统/);
  await expect(enable).toContainText("读取插件设置");
  await expect(enable).toContainText("1.0.8");
  await enable.getByRole("button", { name: "启用插件", exact: true }).click();
  await expect(fixturePlugin.getByText("已启用", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");

  await composer.fill("已有输入");
  await openMainView(page, "插件");
  const enabled = page.getByRole("navigation", { name: "已启用插件" });
  await enabled.getByRole("button", { name: "测试夹具" }).click();
  await page.getByLabel("夹具参数").fill("面板输入");
  await page.setViewportSize({ width: 820, height: 580 });
  await expect(enabled).toBeHidden();
  const picker = page.getByRole("combobox", { name: "已启用插件" });
  await picker.click();
  await page.getByRole("option", { name: "时间线", exact: true }).click();
  await expect(picker).toContainText("时间线");
  await expect(page.getByText("PRAgent 内置的任务树、批注与进度报告面板。", { exact: true })).toBeVisible();
  await expect(page.getByLabel("夹具参数")).toHaveCount(0);
  await picker.click();
  await page.getByRole("option", { name: "测试夹具", exact: true }).click();
  await expect(page.getByLabel("夹具参数")).toHaveValue("面板输入");
  await page.setViewportSize({ width: 1347, height: 932 });
  await page.getByRole("button", { name: "运行夹具", exact: true }).click();
  await expect(page.getByText("夹具返回 面板输入", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "追加到输入框", exact: true }).click();
  await expect(composer).toBeFocused();
  await expect.poll(() => composer.evaluate((element) => (element as HTMLElement).innerText)).toBe("已有输入\n\n夹具返回 面板输入\n\n夹具草稿 面板输入");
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
  await expect(page.getByText(/已执行插件「测试夹具」/)).toBeVisible();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText("等待插件时写的新草稿");
  await openMainView(page, "插件");
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toBeVisible();

  const sidebar = page.locator("aside").first();
  const originalSession = sidebar.locator('button[aria-current="page"]');
  const originalName = await originalSession.getAttribute("aria-label") ?? await originalSession.innerText();
  const otherSession = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await otherSession.click();
  await expect(otherSession).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toHaveCount(0);
  await sidebar.getByRole("button", { name: originalName, exact: true }).click();
  await expect(composer).toBeVisible();
  await expect(composer).toHaveText("等待插件时写的新草稿");
  await openMainView(page, "插件");
  await expect(page.getByText("夹具返回 命令输入", { exact: true })).toBeVisible();

  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "命令面板" });
  await palette.getByPlaceholder("搜索会话、工作区、模型或常用操作…").fill("执行夹具命令");
  await palette.getByRole("option", { name: /执行夹具命令/ }).click();
  await expect.poll(() => calls("plugin_invoke")).toBe(3);
  await openMainView(page, "对话");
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

test("插件配置：增量保存、校验、同步外部修改和重置", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=config");
  const settings = page.getByRole("dialog", { name: "设置" });
  const readConfigCalls = () => page.evaluate(() => window.__PRAGENT_MOCK__?.pluginConfigChanges ?? []);
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "插件", exact: true }).click();
  await settings.getByRole("button", { name: "安装本地插件", exact: true }).click();
  await expect(settings.getByText("测试夹具", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "安装", exact: true }).click();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();
  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  await page.getByRole("alertdialog", { name: /启用插件/ }).getByRole("button", { name: "启用插件", exact: true }).click();
  const fixtureCard = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  await expect(fixtureCard.getByText("已启用", { exact: true })).toBeVisible();

  await settings.getByRole("button", { name: "打开插件页面 测试夹具", exact: true }).click();
  const config = settings.getByRole("region", { name: "插件配置", exact: true });
  await expect(config).toBeVisible();
  const greeting = config.getByLabel("问候语", { exact: true });
  const limit = config.getByLabel("次数上限", { exact: true });
  const verbose = config.getByRole("checkbox", { name: "详细输出" });
  const mode = config.getByRole("combobox", { name: "运行模式" });
  const save = config.getByRole("button", { name: "保存", exact: true });
  const reset = config.getByRole("button", { name: "重置为默认值", exact: true });

  await expect(config.locator("label")).toHaveText(["问候语", "次数上限", "详细输出", "运行模式"]);
  await expect(greeting).toHaveValue("你好");
  await expect(limit).toHaveValue("3");
  await expect(verbose).not.toBeChecked();
  await expect(mode).toContainText("fast");
  await expect(save).toBeDisabled();

  await greeting.fill("欢迎使用");
  await limit.fill("4.5");
  await verbose.check();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(config.getByText("配置已保存。", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  expect((await readConfigCalls())[0]).toEqual({
    id: "test.fixture",
    change: { patch: { greeting: "欢迎使用", limit: 4.5, verbose: true } },
  });

  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();
  await settings.getByRole("button", { name: "打开插件页面 测试夹具", exact: true }).click();
  await expect(config).toBeVisible();
  await expect(greeting).toHaveValue("欢迎使用");
  await expect(limit).toHaveValue("4.5");
  await expect(verbose).toBeChecked();
  await expect(mode).toContainText("fast");

  await mode.click();
  await page.getByRole("option", { name: "slow", exact: true }).click();
  await expect(mode).toContainText("slow");
  await save.click();
  await expect(config.getByText("配置已保存。", { exact: true })).toBeVisible();
  expect((await readConfigCalls())[1]).toEqual({
    id: "test.fixture",
    change: { patch: { mode: "slow" } },
  });

  await greeting.fill("a");
  await limit.fill("11");
  await save.click();
  await expect(greeting).toHaveAttribute("aria-invalid", "true");
  await expect(config.getByText("至少需要 2 个字符。", { exact: true })).toBeVisible();
  await expect(config.getByText("不能大于 10。", { exact: true })).toBeVisible();
  expect(await readConfigCalls()).toHaveLength(2);

  await greeting.fill("这是一个超过十二个字符的问候语测试");
  await save.click();
  await expect(config.getByText("最多允许 12 个字符。", { exact: true })).toBeVisible();
  await expect(config.getByText("不能大于 10。", { exact: true })).toBeVisible();
  expect(await readConfigCalls()).toHaveLength(2);

  await greeting.fill("未保存的草稿");
  await page.evaluate(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: CallableFunction };
    }).__TAURI_INTERNALS__;
    return ipc.invoke("__mock_emit_event", {
      event: "plugin://config-changed",
      payload: {
        pluginId: "test.fixture",
        config: { greeting: "事件问候", limit: 7, verbose: false, mode: "fast" },
      },
    });
  });
  await expect(mode).toContainText("fast");
  await expect(verbose).not.toBeChecked();
  await expect(greeting).toHaveValue("未保存的草稿");
  await expect(limit).toHaveValue("11");

  await reset.click();
  await expect(config.getByText("已恢复默认配置。", { exact: true })).toBeVisible();
  await expect(greeting).toHaveValue("你好");
  await expect(limit).toHaveValue("3");
  await expect(verbose).not.toBeChecked();
  await expect(mode).toContainText("fast");
  await expect(save).toBeDisabled();
  await expect(config.getByText("最多允许 12 个字符。", { exact: true })).toHaveCount(0);
  await expect(config.getByText("不能大于 10。", { exact: true })).toHaveCount(0);

  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();
  await settings.getByRole("button", { name: "打开插件页面 测试夹具", exact: true }).click();
  await expect(config).toBeVisible();
  await expect(greeting).toHaveValue("你好");
  await expect(limit).toHaveValue("3");
  await expect(verbose).not.toBeChecked();
  await expect(mode).toContainText("fast");
});

const mockCommandCalls = (page: Page, command: string) =>
  page.evaluate(
    (id) => window.__PRAGENT_MOCK__?.calls.filter((item) => item === id).length ?? 0,
    command
  );

async function openPluginsWithFixture(page: Page) {
  const settings = page.getByRole("dialog", { name: "设置" });
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "插件", exact: true }).click();
  await settings.getByRole("button", { name: "安装本地插件", exact: true }).click();
  await expect(settings.getByText("测试夹具", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "安装", exact: true }).click();
  await expect(settings.getByText("已停用", { exact: true })).toBeVisible();
  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  await page
    .getByRole("alertdialog", { name: /启用插件/ })
    .getByRole("button", { name: "启用插件", exact: true })
    .click();
  const fixtureCard = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  await expect(fixtureCard.getByText("已启用", { exact: true })).toBeVisible();
  return { settings, fixtureCard };
}

const runtimeField = (region: ReturnType<Page["getByRole"]>, label: string) =>
  region.locator("dl > div").filter({ hasText: label }).locator("dd");

test("插件运行诊断：服务状态、手动刷新与二次确认重启", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=permissions");
  const { fixtureCard } = await openPluginsWithFixture(page);
  const summary = fixtureCard.locator("summary");
  await expect(summary).toContainText("运行诊断");
  expect(await mockCommandCalls(page, "plugin_runtime_status")).toBe(0);

  await summary.click();
  const diagnostics = fixtureCard.getByRole("region", { name: "运行诊断" });
  await expect(diagnostics).toBeVisible();
  await expect(runtimeField(diagnostics, "状态")).toHaveText("退避中");
  await expect(runtimeField(diagnostics, "在途调用")).toHaveText("0");
  await expect(runtimeField(diagnostics, "最近耗时")).toHaveText("120 毫秒");
  await expect(runtimeField(diagnostics, "最近错误")).toHaveText("服务进程异常退出");
  await expect(runtimeField(diagnostics, "重启次数")).toHaveText("1");
  await expect(runtimeField(diagnostics, "最近重启")).not.toHaveText("无");
  await expect(runtimeField(diagnostics, "退避剩余")).toHaveText("1500 毫秒");
  expect(await mockCommandCalls(page, "plugin_runtime_status")).toBeGreaterThanOrEqual(1);

  await diagnostics.getByRole("button", { name: "刷新诊断", exact: true }).click();
  await expect(runtimeField(diagnostics, "状态")).toHaveText("退避中");

  await diagnostics.getByRole("button", { name: "重启服务", exact: true }).click();
  const dialog = page.getByRole("alertdialog", { name: "重启插件服务「测试夹具」？" });
  await expect(dialog).toContainText("中断所有在途调用");
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  expect(await mockCommandCalls(page, "plugin_service_restart")).toBe(0);

  await diagnostics.getByRole("button", { name: "重启服务", exact: true }).click();
  await expect(dialog).toContainText("中断所有在途调用");
  await dialog.getByRole("button", { name: "重启服务", exact: true }).click();
  await expect(runtimeField(diagnostics, "状态")).toHaveText("运行中");
  await expect(runtimeField(diagnostics, "最近错误")).toHaveText("服务进程异常退出");
  await expect(runtimeField(diagnostics, "重启次数")).toHaveText("2");
  await expect(diagnostics.getByText("退避剩余", { exact: true })).toHaveCount(0);
  await expect(diagnostics.getByText("已重启服务「测试夹具」。", { exact: true })).toBeVisible();
  expect(await mockCommandCalls(page, "plugin_service_restart")).toBe(1);
});

test("插件运行诊断：一次性命令按需查询、避免重复并仅显示基础数据", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=config");
  const { fixtureCard } = await openPluginsWithFixture(page);
  const summary = fixtureCard.locator("summary");
  expect(await mockCommandCalls(page, "plugin_runtime_status")).toBe(0);

  await page.evaluate(() => {
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = { calls: 0, held: true, release: () => release() };
    (window as unknown as { __runtimeProbe?: typeof probe }).__runtimeProbe = probe;
    ipc.invoke = async (command: string, args: unknown, options: unknown) => {
      if (command !== "plugin_runtime_status") return invoke.call(ipc, command, args, options);
      probe.calls += 1;
      if (probe.held) {
        probe.held = false;
        await gate;
      }
      return invoke.call(ipc, command, args, options);
    };
  });
  const runtimeCalls = () =>
    page.evaluate(
      () =>
        (window as unknown as { __runtimeProbe?: { calls: number } }).__runtimeProbe?.calls ?? 0
    );

  await summary.click();
  const diagnostics = fixtureCard.getByRole("region", { name: "运行诊断" });
  const refresh = diagnostics.getByRole("button", { name: "刷新诊断", exact: true });
  await expect(diagnostics.getByText("正在读取运行诊断…", { exact: true })).toBeVisible();
  await expect(refresh).toBeDisabled();
  await page.waitForTimeout(2300);
  expect(await runtimeCalls()).toBe(1);

  await page.evaluate(() => {
    const probe = (window as unknown as { __runtimeProbe?: { release: () => void } }).__runtimeProbe;
    probe?.release();
  });
  await expect(runtimeField(diagnostics, "状态")).toHaveText("空闲");
  await expect(runtimeField(diagnostics, "在途调用")).toHaveText("0");
  await expect(runtimeField(diagnostics, "最近耗时")).toHaveText("24 毫秒");
  await expect(runtimeField(diagnostics, "最近错误")).toHaveText("请求处理失败");
  await expect(diagnostics.getByRole("button", { name: "重启服务", exact: true })).toHaveCount(0);
  await expect(diagnostics.getByText("重启次数", { exact: true })).toHaveCount(0);
  await expect(diagnostics.getByText("最近重启", { exact: true })).toHaveCount(0);
  await expect(diagnostics.getByText("退避剩余", { exact: true })).toHaveCount(0);

  await expect.poll(runtimeCalls, { timeout: 6000 }).toBeGreaterThanOrEqual(2);
  await summary.click();
  await expect(fixtureCard.getByRole("region", { name: "运行诊断" })).toHaveCount(0);
  await page.waitForTimeout(150);
  const afterCollapse = await runtimeCalls();
  await page.waitForTimeout(2300);
  expect(await runtimeCalls()).toBe(afterCollapse);
});

async function openPluginSettings(page: Page) {
  const settings = page.getByRole("dialog", { name: "设置" });
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "插件", exact: true }).click();
  return settings;
}

async function pickPluginPackage(settings: ReturnType<Page["getByRole"]>) {
  await settings.getByRole("button", { name: "选择插件包", exact: true }).click();
  const preview = settings.getByRole("region", { name: "插件信息" });
  await expect(preview).toBeVisible();
  return preview;
}

async function installPickedPluginPackage(
  settings: ReturnType<Page["getByRole"]>,
  preview: ReturnType<Page["getByRole"]>
) {
  await settings.getByRole("button", { name: "安装", exact: true }).click();
  await expect(preview).toHaveCount(0);
}

async function enableFixturePlugin(
  page: Page,
  settings: ReturnType<Page["getByRole"]>,
  fixtureCard: ReturnType<Page["getByRole"]>,
  verifyDialog?: (dialog: ReturnType<Page["getByRole"]>) => Promise<void>
) {
  await settings.getByRole("switch", { name: "启用插件 测试夹具" }).click();
  const dialog = page.getByRole("alertdialog", { name: /启用插件/ });
  if (verifyDialog) await verifyDialog(dialog);
  await dialog.getByRole("button", { name: "启用插件", exact: true }).click();
  await expect(fixtureCard.getByText("已启用", { exact: true })).toBeVisible();
}

async function setupEnabledFixturePackage(page: Page) {
  const settings = await openPluginSettings(page);
  const preview = await pickPluginPackage(settings);
  await installPickedPluginPackage(settings, preview);
  const fixtureCard = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  await expect(fixtureCard.getByText("v1.0.0", { exact: true })).toBeVisible();
  await enableFixturePlugin(page, settings, fixtureCard);
  return { settings, fixtureCard };
}

test("插件包：安装、取消升级与新增权限后重新启用", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=upgrade");
  const settings = await openPluginSettings(page);
  const preview = await pickPluginPackage(settings);
  await expect(preview.getByText("C:/plugins/test-fixture-1.0.0.pragent-plugin", { exact: true })).toBeVisible();
  await expect(preview.getByText("插件包", { exact: true })).toBeVisible();
  await expect(preview).toContainText("不是来源签名");
  await installPickedPluginPackage(settings, preview);
  await expect(settings.getByText("测试夹具", { exact: true })).toBeVisible();
  const fixtureCard = settings.getByRole("listitem").filter({ hasText: "test.fixture" });
  await expect(fixtureCard.getByText("v1.0.0", { exact: true })).toBeVisible();
  await expect(fixtureCard.getByText("已停用", { exact: true })).toBeVisible();
  await enableFixturePlugin(page, settings, fixtureCard, async (dialog) => {
    await expect(dialog).toContainText("读取插件设置");
  });

  await settings.getByRole("button", { name: "打开插件页面 测试夹具", exact: true }).click();
  const config = settings.getByRole("region", { name: "插件配置" });
  await expect(config).toBeVisible();
  await config.getByLabel("问候语", { exact: true }).fill("升级前");
  await config.getByRole("button", { name: "保存", exact: true }).click();
  await expect(config.getByText("配置已保存。", { exact: true })).toBeVisible();
  await settings.getByRole("button", { name: "返回插件列表", exact: true }).click();

  let upgradePreview = await pickPluginPackage(settings);
  await expect(upgradePreview.getByText("C:/plugins/test-fixture-2.0.0.pragent-plugin", { exact: true })).toBeVisible();
  await expect(upgradePreview).toContainText("v1.0.0 → v2.0.0");
  await expect(upgradePreview).toContainText("升级已有插件");
  await expect(upgradePreview).toContainText("新增能力权限");
  await expect(upgradePreview.getByText("读取会话信息", { exact: true }).first()).toBeVisible();
  await expect(upgradePreview).toContainText("更新后插件会被停用");
  await expect(upgradePreview).toContainText("升级会保留插件配置与私有设置");
  await expect(upgradePreview).toContainText("更新会中断当前插件的在途请求");
  await expect(upgradePreview).toContainText("不是来源签名");
  await settings.getByRole("button", { name: "取消", exact: true }).click();
  await expect(upgradePreview).toHaveCount(0);
  expect(await mockCommandCalls(page, "plugin_update")).toBe(0);
  await expect(fixtureCard.getByText("v1.0.0", { exact: true })).toBeVisible();
  await expect(fixtureCard.getByText("已启用", { exact: true })).toBeVisible();

  upgradePreview = await pickPluginPackage(settings);
  await settings.getByRole("button", { name: "更新插件", exact: true }).click();
  await expect(upgradePreview).toHaveCount(0);
  await expect(
    settings.getByText("已更新插件「测试夹具」，插件已停用，请重新启用并确认权限说明。", { exact: true })
  ).toBeVisible();
  await expect(fixtureCard.getByText("v2.0.0", { exact: true })).toBeVisible();
  await expect(fixtureCard.getByText("已停用", { exact: true })).toBeVisible();
  expect(await mockCommandCalls(page, "plugin_update")).toBe(1);

  await enableFixturePlugin(page, settings, fixtureCard, async (dialog) => {
    await expect(dialog).toContainText("读取插件设置");
    await expect(dialog).toContainText("读取会话信息");
  });
  await settings.getByRole("button", { name: "打开插件页面 测试夹具", exact: true }).click();
  await expect(config).toBeVisible();
  await expect(config.getByLabel("问候语", { exact: true })).toHaveValue("升级前");
});

test("插件包：旧版权限模式警示与取消升级", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=upgradeLegacy");
  const { settings, fixtureCard } = await setupEnabledFixturePackage(page);

  const upgradePreview = await pickPluginPackage(settings);
  await expect(upgradePreview).toContainText("v1.0.0 → v2.0.0");
  await expect(upgradePreview).toContainText("新增能力权限");
  await expect(upgradePreview.getByText("读取会话信息", { exact: true })).toBeVisible();
  await expect(upgradePreview).toContainText("新版本未声明能力权限，将转为旧版模式");
  await expect(upgradePreview).toContainText("更新后插件会被停用");
  await settings.getByRole("button", { name: "取消", exact: true }).click();
  await expect(upgradePreview).toHaveCount(0);
  expect(await mockCommandCalls(page, "plugin_update")).toBe(0);
  await expect(fixtureCard.getByText("v1.0.0", { exact: true })).toBeVisible();
});

test("插件包：无新增权限升级保留启用状态", async ({ page }) => {
  await page.goto("/?scenario=session&pluginFixture=upgradeKeep");
  const { settings, fixtureCard } = await setupEnabledFixturePackage(page);

  const upgradePreview = await pickPluginPackage(settings);
  await expect(upgradePreview).toContainText("更新后插件保持启用");
  await expect(upgradePreview).not.toContainText("新增能力权限");
  await expect(upgradePreview).not.toContainText("新版本未声明能力权限");
  await settings.getByRole("button", { name: "更新插件", exact: true }).click();
  await expect(
    settings.getByText("已更新插件「测试夹具」，插件保持启用。", { exact: true })
  ).toBeVisible();
  await expect(fixtureCard.getByText("v2.0.0", { exact: true })).toBeVisible();
  await expect(fixtureCard.getByText("已启用", { exact: true })).toBeVisible();
});
