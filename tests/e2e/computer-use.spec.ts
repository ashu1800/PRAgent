import { expect, test, type Page } from "@playwright/test";
import { openMenu, pickOptionByName } from "./select-helpers";

const WINDOWS_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const LINUX_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const composer = (page: Page) => page.locator("[data-composer-input]");
const statusStrip = (page: Page) => page.locator('[data-computer-use-status="true"]');
const approvalCard = (page: Page) => page.locator('[data-task-reminder*="approval"]');
const commandMenu = (page: Page) => page.getByTestId("composer-command-menu");

type Probe = {
  calls: string[];
  activeRuns: number;
};

async function open(page: Page, query = "scenario=session") {
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await expect(composer(page)).toBeVisible();
}

const probe = (page: Page) =>
  page.evaluate(() => {
    const mock = window.__PRAGENT_MOCK__!;
    return { calls: [...mock.calls], activeRuns: mock.activeRuns } satisfies Probe;
  });

const savedSettings = (page: Page) =>
  page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).globalSettings;
  });

type CapturedPrompt = { text: string; expandResources?: boolean };
type AgentEvent = { type?: string; toolName?: string; isError?: boolean; status?: string };

async function captureRunActivity(page: Page) {
  await page.evaluate(() => {
    const internals = (
      window as unknown as {
        __TAURI_INTERNALS__: {
          invoke: CallableFunction;
          runCallback: (id: number, data: unknown) => void;
        };
      }
    ).__TAURI_INTERNALS__;
    const prevInvoke = internals.invoke;
    const prevCallback = internals.runCallback.bind(internals);
    const captured: CapturedPrompt[] = [];
    const events: AgentEvent[] = [];
    const host = window as unknown as { __capturedPrompts?: CapturedPrompt[]; __agentEvents?: AgentEvent[] };
    host.__capturedPrompts = captured;
    host.__agentEvents = events;
    internals.invoke = (cmd: string, args: unknown, opts: unknown) => {
      if (cmd === "agent_prompt") {
        const payload = args as { text: string; expandResources?: boolean };
        captured.push({ text: payload.text, expandResources: payload.expandResources });
      }
      return prevInvoke.call(internals, cmd, args, opts);
    };
    internals.runCallback = (id: number, data: unknown) => {
      const message = (data as { message?: AgentEvent } | null)?.message;
      if (message?.type) events.push(message);
      prevCallback(id, data);
    };
  });
}

const capturedPrompts = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { __capturedPrompts?: CapturedPrompt[] }).__capturedPrompts ?? []
  );

const capturedEvents = (page: Page) =>
  page.evaluate(() => (window as unknown as { __agentEvents?: AgentEvent[] }).__agentEvents ?? []);

const waitForOrdinaryReadTurn = async (page: Page) => {
  await expect
    .poll(async () => {
      const events = await capturedEvents(page);
      return events.some((ev) => ev.type === "toolExecEnd" && ev.toolName === "read" && ev.isError === false);
    })
    .toBe(true);
  await expect
    .poll(async () => (await capturedEvents(page)).some((ev) => ev.type === "runFinished" && ev.status === "completed"))
    .toBe(true);
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
};

test.use({ userAgent: WINDOWS_UA });

test("finds /computer in the command menu, previews its argument, and does not expand it as a prompt", async ({
  page,
}) => {
  await open(page);
  const input = composer(page);

  await input.fill("/");
  const panel = commandMenu(page);
  await expect(panel).toBeVisible();
  const option = panel.getByRole("option", { name: "/computer", exact: true });
  await expect(option).toBeVisible();
  await expect(option).toBeInViewport({ ratio: 1 });
  await expect(option).toContainText("PRAgent Computer Use · 用独立上下文操作 Windows 应用");
  await expect(panel.getByRole("group", { name: "桌面操作", exact: true })).toBeVisible();

  await input.fill("/comp");
  await expect(panel.getByRole("option", { name: "/computer", exact: true })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await input.fill("/computer");
  await expect(page.getByTestId("command-argument-preview")).toContainText("<要在电脑上完成的任务>");
  await option.click();
  await expect(input).toHaveText("/computer ");
  await expect(panel).toBeHidden();
  await expect(input).toBeFocused();

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "composing");
  await expect(strip).toContainText("Computer Use");
  await expect(strip).toContainText("独立任务");
  await expect(strip).toContainText("输入要完成的桌面任务，例如：在已打开的记事本中输入草稿");
  await expect(strip).toContainText("完全权限 · 连续执行，无需逐步确认");
  expect((await strip.boundingBox())!.height).toBeLessThanOrEqual(44);

  await input.fill("/computer 查看已打开的窗口");
  await expect(strip).toContainText("独立任务");
  await expect(strip).toContainText("不携带聊天记录；请写明应用、任务和完成条件");
  await captureRunActivity(page);
  await input.press("Enter");
  await expect.poll(() => capturedPrompts(page)).toEqual([
    { text: "/computer 查看已打开的窗口", expandResources: false },
  ]);
  await expect(strip).toHaveCount(0);
  await waitForOrdinaryReadTurn(page);
});

test("localizes the /computer entry, argument preview and status in English", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" }))
  );
  await open(page);
  const input = composer(page);

  await input.fill("/computer");
  await expect(commandMenu(page).getByRole("option", { name: "/computer", exact: true })).toContainText(
    "PRAgent Computer Use · Control Windows apps without chat history"
  );
  await expect(page.getByTestId("command-argument-preview")).toContainText("<desktop task>");

  await input.fill("/computer type");
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "composing");
  await expect(strip).toContainText("Computer Use");
  await expect(strip).toContainText("Standalone task");
  await expect(strip).toContainText("Chat history is not included. Name the app, task and success check");
  await expect(strip).toContainText("Full permissions · Runs continuously without per-step approval");
});

test("普通会话直接执行命令，输入框和 Agent 设置不再提供权限选项", async ({ page }) => {
  await open(page);
  await expect(page.locator(".pragent-composer-shell").getByRole("button", {
    name: /完全权限|审批确认|只读模式|执行权限/,
  })).toHaveCount(0);
  // 模拟旧版客户端发来的设置补丁，已移除的字段不应写回或影响本次运行。
  await page.evaluate(async () => {
    const ipc = window.__TAURI_INTERNALS__ as unknown as { invoke(cmd: string, args: unknown): Promise<void> };
    await ipc.invoke("config_save_settings", { scope: "global", settings: { permissionMode: "readOnly" } });
  });
  await captureRunActivity(page);
  await composer(page).fill("运行 bash 命令");
  await composer(page).press("Enter");
  await expect.poll(async () => (await capturedEvents(page)).some((event) =>
    event.type === "runFinished" && event.status === "completed"
  )).toBe(true);
  const events = await capturedEvents(page);
  expect(events).toContainEqual(expect.objectContaining({ type: "toolExecEnd", toolName: "bash", isError: false }));
  expect(events.some((event) => event.type === "toolApprovalRequested")).toBe(false);

  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "Agent", exact: true }).click();
  await expect(settings.getByRole("combobox", { name: "压缩模型", exact: true })).toBeVisible();
  await expect(settings.getByText(/执行权限|完全权限|审批确认|只读模式/)).toHaveCount(0);
  expect(await savedSettings(page)).not.toHaveProperty("permissionMode");
});

test("plan mode explains the boundary and keeps the /computer draft", async ({ page }) => {
  await open(page);
  await page.getByRole("button", { name: "快捷输入与模式", exact: true }).click();
  await page.getByRole("menuitemcheckbox", { name: /计划模式/ }).click();
  await expect(page.locator(".pragent-composer-shell")).toHaveAttribute("data-plan-mode", "true");
  await captureRunActivity(page);

  const input = composer(page);
  const draft = "/computer 测试桌面点击审批";
  await input.fill(draft);
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "unavailable");
  await expect(strip).toContainText("计划模式下不能操作桌面。请先退出计划模式（/plan off）。");

  await input.press("Enter");
  await expect(input).toHaveText(draft);
  await expect.poll(() => capturedPrompts(page)).toEqual([]);
});

test("full permissions run continuously with a visible target while keeping the existing stop button with a draft", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&theme=dark&speed=slow");

  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "composing");
  await expect(strip).toContainText("完全权限 · 连续执行，无需逐步确认");

  await input.press("Enter");
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toContainText("运行中");
  await expect(strip).toContainText("完全权限 · 连续执行");
  await expect(strip).toContainText("可用停止按钮随时中止");
  await expect(approvalCard(page)).toHaveCount(0);
  await expect(strip).toContainText("目标：测试窗口 — fixture.exe (PID 123)", { timeout: 15_000 });

  const draft = "运行结束后发送的普通草稿";
  await input.fill(draft);
  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await expect(stop).toBeVisible();
  await expect(page.getByRole("button", { name: "发送消息", exact: true })).toBeVisible();
  await expect(strip).toHaveAttribute("data-state", "running");
  await stop.click();

  await expect.poll(async () => (await probe(page)).calls.filter((c) => c === "agent_abort").length).toBe(1);
  await expect(strip).toHaveCount(0);
  await expect(input).toHaveText(draft);
  await expect(approvalCard(page)).toHaveCount(0);
  await expect(page.getByText("已发送，待核实", { exact: true })).toHaveCount(0);
  await expect(page.getByText("在 (60, 36) 向下滚动 3 格", { exact: true })).toHaveCount(0);
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
});

test("等待桌面审批时停止会清掉审批且不再执行后续动作", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&toolApproval");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const card = approvalCard(page);
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: "本次允许", exact: true })).toBeVisible();
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toContainText("等待确认");
  await expect(strip).toContainText("可用停止按钮随时中止");

  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("button", { name: "本次允许", exact: true })).toHaveCount(0);
  await expect
    .poll(
      async () => {
        const { calls, activeRuns } = await probe(page);
        return { aborted: calls.filter((c) => c === "agent_abort").length, activeRuns };
      },
      { timeout: 10_000 }
    )
    .toEqual({ aborted: 1, activeRuns: 0 });

  const afterStop = await probe(page);
  expect(afterStop.calls).not.toContain("agent_resolve_tool_approval");
  await expect(strip).toHaveCount(0);
  await expect(page.getByText("截取窗口画面", { exact: true })).toHaveCount(0);
  await expect(page.getByText("点击 (16, 12)", { exact: true })).toHaveCount(0);
  await expect(page.getByText("在 (60, 36) 向下滚动 3 格", { exact: true })).toHaveCount(0);
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toHaveCount(0);

  await captureRunActivity(page);
  await input.fill("停止后继续普通聊天");
  await input.press("Enter");
  await expect.poll(() => capturedPrompts(page)).toEqual([
    { text: "停止后继续普通聊天", expandResources: false },
  ]);
  await waitForOrdinaryReadTurn(page);
  await expect(page.getByText("停止后继续普通聊天", { exact: true }).last()).toBeVisible();
  await expect(approvalCard(page)).toHaveCount(0);
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(input).toHaveText("");
});

test.describe("non-Windows platform", () => {
  test.use({ userAgent: LINUX_UA });

  test("hides /computer from the menu and keeps a manually typed command as a draft", async ({ page }) => {
    await open(page);
    const input = composer(page);

    await input.fill("/comp");
    const panel = commandMenu(page);
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("option", { name: "/computer", exact: true })).toHaveCount(0);
    await expect(panel.getByRole("option", { name: "/compact", exact: true })).toBeVisible();

    await captureRunActivity(page);
    const draft = "/computer 测试桌面点击审批";
    await input.fill(draft);
    const strip = statusStrip(page);
    await expect(strip).toHaveAttribute("data-state", "unavailable");
    await expect(strip).toContainText("PRAgent Computer Use 仅支持 Windows 桌面。");
    await input.press("Enter");
    await expect(input).toHaveText(draft);
    await expect.poll(() => capturedPrompts(page)).toEqual([]);
  });

  test("hides the Computer Use model setting while keeping other Agent settings", async ({ page }) => {
    await open(page, "scenario=session&computerUseModels");
    await page.keyboard.press("Control+Comma");
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "Agent", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Computer Use 模型", exact: true })).toHaveCount(0);
    await expect(settings.getByText("Computer Use 模型", { exact: true })).toHaveCount(0);
    await expect(settings.getByRole("combobox", { name: "压缩模型", exact: true })).toBeVisible();
  });
});

test("ordinary chat keeps its draft free of Computer Use status", async ({ page }) => {
  await open(page);
  const input = composer(page);
  await input.fill("普通聊天维持原样");
  await expect(statusStrip(page)).toHaveCount(0);
  await captureRunActivity(page);
  await input.press("Enter");
  await expect.poll(() => capturedPrompts(page)).toEqual([
    { text: "普通聊天维持原样", expandResources: false },
  ]);
  await waitForOrdinaryReadTurn(page);
  await expect(page.getByText("普通聊天维持原样", { exact: true }).last()).toBeVisible();
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(input).toHaveText("");
});

test("桌面制式跟随模型保存，更换模型 ID 不继承输入能力", async ({ page }) => {
  await open(page, "scenario=session&computerUseModels");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  const edit = async () => {
    await settings.getByRole("button", { name: "编辑", exact: true }).click();
    await editor.getByRole("button", { name: "Mock Sonnet", exact: true }).click();
  };
  await edit();
  const profile = editor.getByRole("combobox", { name: "桌面操作协议" });
  await expect(profile).toHaveAttribute("data-value", "readOnly");
  await pickOptionByName(page, profile, "相对坐标（0–1000）");
  await editor.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(editor).toHaveCount(0);
  await edit();
  await expect(profile).toHaveAttribute("data-value", "relative1000");
  await pickOptionByName(page, profile, "截图像素");
  await expect(profile).toHaveAttribute("data-value", "pixels");
  await editor.getByRole("textbox", { name: "显示名称", exact: true }).first().fill("Alias");
  await expect(profile).toHaveAttribute("data-value", "pixels");
  await editor.getByRole("textbox", { name: "模型 ID", exact: true }).first().fill("another-model");
  await expect(profile).toHaveAttribute("data-value", "readOnly");
});

test("Computer Use model classifies vision and text-only options, saves separately and resets", async ({
  page,
}) => {
  await open(page, "scenario=session&computerUseModels");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "Agent", exact: true }).click();

  const model = settings.getByRole("combobox", { name: "Computer Use 模型", exact: true });
  await expect(model).toHaveAttribute("data-value", "");
  await expect(settings.getByText(/\/computer 从首轮使用/)).toBeVisible();
  const before = await savedSettings(page);
  expect(before.computerUse).toBeUndefined();

  await model.focus();
  await model.press("ArrowDown");
  const listbox = page.getByRole("listbox", { name: "Computer Use 模型", exact: true });
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option", { name: "沿用当前对话模型", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(
    listbox.getByRole("option", { name: "Mock / Mock Sonnet · 视觉", exact: true })
  ).toBeFocused();
  await page.keyboard.press("Enter");

  const route = { modelProvider: "mock", modelId: "mock-sonnet" };
  await expect(model).toHaveAttribute("data-value", JSON.stringify([route.modelProvider, route.modelId]));
  await expect(model).toContainText("Mock / Mock Sonnet · 视觉");
  await expect.poll(() => savedSettings(page)).toEqual({ ...before, computerUse: route });

  const menu = await openMenu(page, model);
  await expect(menu.getByRole("option")).toHaveCount(3);
  await menu.getByRole("option", { name: "Mock / Mock Text · 仅文本", exact: true }).click();
  await expect(model).toContainText("Mock / Mock Text · 仅文本");
  await expect(
    settings.getByText("仅文本模型只能列出窗口和读取控件，不能截图或发送输入。", { exact: true })
  ).toBeVisible();
  await expect.poll(() => savedSettings(page)).toEqual({
    ...before,
    computerUse: { modelProvider: "mock", modelId: "mock-text" },
  });

  await pickOptionByName(page, model, "沿用当前对话模型");
  await expect(model).toHaveAttribute("data-value", "");
  await expect.poll(() => savedSettings(page)).toEqual(before);
});

test("English settings search finds Computer Use model and keeps an unavailable route visible", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" }))
  );
  await open(page, "scenario=session&computerUseModels&computerUseStale");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "Settings", exact: true });
  const search = settings.getByPlaceholder("Search settings...");
  await search.fill("computer use");
  await expect(settings.getByRole("button", { name: "Agent", exact: true })).toBeVisible();
  await expect(settings.getByRole("button", { name: "General", exact: true })).toBeHidden();
  await search.press("Enter");
  await expect(settings.getByRole("heading", { level: 1, name: "Agent", exact: true })).toBeVisible();

  const model = settings.getByRole("combobox", { name: "Computer Use model", exact: true });
  await expect(model).toBeVisible();
  await expect(
    settings.getByText(
      "/computer uses this model from the first turn. Ordinary chat switches after a desktop tool is selected. Screenshots and input require tool calling, image input and a desktop coordinate profile in Models.",
      { exact: true }
    )
  ).toBeVisible();
  await expect(model).toContainText("Unavailable: mock/removed-model");
  await expect(model).toHaveAttribute("data-value", JSON.stringify(["mock", "removed-model"]));
  await expect(settings.getByText(/\/computer uses this model from the first turn/)).toBeVisible();
  await expect
    .poll(async () => (await savedSettings(page)).computerUse)
    .toEqual({ modelProvider: "mock", modelId: "removed-model" });

  const menu = await openMenu(page, model);
  await expect(
    menu.getByRole("option", { name: "Use current conversation model", exact: true })
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: "Unavailable: mock/removed-model", exact: true })
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: "Mock / Mock Sonnet · Vision", exact: true })
  ).toBeVisible();
  await expect(
    menu.getByRole("option", { name: "Mock / Mock Text · Text only", exact: true })
  ).toBeVisible();
});
