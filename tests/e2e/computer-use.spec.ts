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
  approvalDecisions?: Array<{ approved: boolean; feedback?: string; observationId?: string; allowForSession?: boolean }>;
};

async function open(page: Page, query = "scenario=session") {
  await page.goto(`/?${query}`);
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await expect(composer(page)).toBeVisible();
}

const probe = (page: Page) =>
  page.evaluate(() => {
    const mock = window.__PRAGENT_MOCK__;
    return {
      calls: mock ? [...mock.calls] : [],
      activeRuns: mock?.activeRuns ?? -1,
      approvalDecisions: mock?.approvalDecisions ? [...mock.approvalDecisions] : undefined,
    } satisfies Probe;
  });

const savedSettings = (page: Page) =>
  page.evaluate(async () => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(cmd: string): Promise<import("../../src/types/ipc").ConfigBundle> };
    }).__TAURI_INTERNALS__;
    return (await ipc.invoke("config_get_state")).globalSettings;
  });

type CapturedPrompt = { text: string; expandResources?: boolean };
type AgentEvent = {
  type?: string;
  toolName?: string;
  isError?: boolean;
  status?: string;
  phase?: string;
  runId?: string;
  taskId?: string;
  approved?: boolean;
  arguments?: Record<string, unknown>;
  entry?: { message?: { content?: Array<{ type?: string; text?: string }> } };
  result?: { content: Array<{ type: string }>; details?: { status?: string } };
};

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
  await expect(option).toHaveCount(1);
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
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: "高级运行时", exact: true }).click();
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

test("授权等待中停止后不执行旧任务，下一任务重新确认并可用键盘操作", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 760 });
  await open(page, "scenario=session&speed=slow&computerUseFast&computerUseAuthorization");

  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const card = approvalCard(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许持续观察并逐轮发送此窗口画面？");
  await expect(card).toContainText("仅在本地观察此窗口，普通 Responses/SSE 每轮最多把一张最新授权画面发送给下方接收方（不是连续视频），模型请求与图片可能逐轮产生费用");
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toHaveAttribute("data-observing", "false");
  await expect(strip).toContainText("mock / gpt-6.1-terra");
  const firstRun = {
    runId: await strip.getAttribute("data-run-id"),
    taskId: await strip.getAttribute("data-task-id"),
  };
  expect(firstRun.runId).toBeTruthy();
  expect(firstRun.taskId).toBeTruthy();

  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await stop.focus();
  await expect(stop).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(card).toHaveCount(0);
  await expect(strip).toHaveCount(0);
  await expect
    .poll(async () => {
      const { calls, activeRuns, approvalDecisions } = await probe(page);
      return {
        aborted: calls.filter((c) => c === "agent_abort").length,
        resolved: calls.filter((c) => c === "agent_resolve_tool_approval").length,
        activeRuns,
        decisions: approvalDecisions?.length ?? 0,
      };
    }, { timeout: 10_000 })
    .toEqual({ aborted: 1, resolved: 0, activeRuns: 0, decisions: 0 });
  expect(
    await page.evaluate(
      ({ runId, taskId }) =>
        window.__PRAGENT_MOCK__!.emitAgentEvent!("mock-session", {
          type: "computerUseStatus", runId, taskId, seq: 999, mode: "fast", phase: "observing",
          observing: true, provider: "mock", modelId: "gpt-6.1-terra", windowLabel: "旧窗口",
        } as never),
      firstRun
    )
  ).toBe(false);
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toHaveCount(0);
  await expect(input).toHaveText("");

  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许持续观察并逐轮发送此窗口画面？");
  const nextStrip = statusStrip(page);
  await expect(nextStrip).toHaveAttribute("data-state", "running");
  await expect(nextStrip).toHaveAttribute("data-observing", "false");
  const nextRunId = await nextStrip.getAttribute("data-run-id");
  expect(nextRunId).toBeTruthy();
  expect(nextRunId).not.toBe(firstRun.runId);

  const approve = card.getByRole("button", { name: "本次允许", exact: true });
  await approve.focus();
  await expect(approve).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card).toHaveCount(0);
  await expect(nextStrip).toHaveAttribute("data-observing", "true", { timeout: 15_000 });
  await expect.poll(async () => (await probe(page)).approvalDecisions).toEqual([
    expect.objectContaining({ approved: true, allowForSession: false, observationId: undefined }),
  ]);

  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(statusStrip(page)).toHaveCount(0);
  expect(await savedSettings(page)).not.toHaveProperty("computerUse");
});

test("工作台分别显示原输入回执和随后控件复核的结果", async ({ page }) => {
  await open(page);
  const input = composer(page);
  await input.fill("/computer 测试桌面输入复核");
  await input.press("Enter");
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.getByText("桌面操作已完成。", { exact: true })).toBeVisible();
  const task = turn.locator('.pragent-task-toggle[aria-expanded="false"]');
  if (await task.count()) await task.first().click();
  const processes = turn.locator(".pragent-process-toggle");
  await expect(processes.last()).toBeVisible();
  for (const toggle of await processes.all()) {
    if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  }
  const rows = turn.locator(".pragent-tool-row");
  await expect(rows.filter({ hasText: "输入 5 个字符" }).getByText("已发送，待核实", { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: "读取窗口控件" }).getByText("控件读回相符", { exact: true })).toBeVisible();
});

test("桌面任务中插队纠正同 run 取消旧审批并重新读取，排队追问不打断", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session");
  await captureRunActivity(page);
  const input = composer(page);
  const followUpText = "稍后执行的排队追问";
  const correctionText = "改为只查看窗口";

  await input.fill("/computer 测试桌面纠正");
  await input.press("Enter");
  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toHaveAttribute("data-mode", "standard");
  await expect(strip).toContainText("目标：测试窗口 — fixture.exe (PID 123)");
  const card = approvalCard(page);
  await expect(card).toBeVisible();
  await expect(card.getByRole("button", { name: "本次允许", exact: true })).toBeVisible();
  const runId = await strip.getAttribute("data-run-id");
  const taskId = await strip.getAttribute("data-task-id");
  expect(runId).toBeTruthy();
  expect(taskId).toBeTruthy();
  await expect(strip).toHaveAttribute("data-phase", "acting");

  // 排队追问只进入队列，不打断当前审批或切换到 steering。
  await input.fill(followUpText);
  const queueMode = page.getByRole("button", { name: "排队", exact: true });
  await queueMode.click();
  await expect(queueMode).toHaveAttribute("aria-pressed", "true");
  await input.press("Enter");
  const queueDock = page.getByTestId("queue-dock");
  await expect(queueDock).toBeVisible();
  await expect(queueDock).toContainText("排队追问");
  await expect(queueDock.getByText(followUpText, { exact: true })).toBeVisible();
  await expect(card).toBeVisible();
  await expect(strip).toHaveAttribute("data-phase", "acting");
  await expect(strip).toHaveAttribute("data-run-id", runId!);

  // 默认「插队」直接进入同一 run 的桌面纠正，不需要手动中止重发。
  await input.fill(correctionText);
  const steerMode = page.getByRole("button", { name: "插队", exact: true });
  await expect(steerMode).toHaveAttribute("aria-pressed", "false");
  await steerMode.click();
  await expect(steerMode).toHaveAttribute("aria-pressed", "true");
  await input.press("Enter");

  await expect(card).toHaveCount(0);
  const correctionTurn = page.locator("[data-turn-id]").filter({ hasText: correctionText });
  await expect(correctionTurn.getByText(correctionText, { exact: true })).toBeVisible();
  await expect(correctionTurn.getByRole("button", { name: "立即打断并开始", exact: true })).toHaveCount(0);
  await expect(correctionTurn).toContainText("已按纠正重新读取窗口。");
  await expect(page.getByText("已收到「稍后执行的排队追问」。", { exact: true })).toBeVisible();
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(approvalCard(page)).toHaveCount(0);
  await expect(page.getByRole("group", { name: "待发送队列" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "未发送的消息" })).toHaveCount(0);
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);

  const activity = await probe(page);
  expect(activity.calls.filter((c) => c === "agent_prompt")).toHaveLength(3);
  expect(activity.calls).not.toContain("agent_abort");
  expect(activity.calls).not.toContain("agent_send_recovered");
  expect(activity.calls).not.toContain("agent_resolve_tool_approval");
  expect(activity.approvalDecisions).toBeUndefined();

  const events = await capturedEvents(page);
  expect(events.filter((event) => event.type === "runStarted")).toHaveLength(1);
  const statusEvents = events.filter((event) => event.type === "computerUseStatus");
  expect(statusEvents.length).toBeGreaterThan(0);
  expect(statusEvents.every((event) => event.runId === runId && event.taskId === taskId)).toBe(true);
  const phases = statusEvents.map((event) => event.phase);
  const steeringIndex = phases.indexOf("steering");
  expect(steeringIndex).toBeGreaterThan(-1);
  expect(phases.indexOf("observing", steeringIndex + 1)).toBeGreaterThan(steeringIndex);
  expect(phases.indexOf("ended", steeringIndex + 1)).toBeGreaterThan(steeringIndex);

  const approvals = events.filter((event) => event.type === "toolApprovalRequested");
  expect(approvals).toHaveLength(1);
  expect(approvals[0]).toMatchObject({ toolName: "computer_click" });
  const resolved = events.filter((event) => event.type === "toolApprovalResolved");
  expect(resolved).toHaveLength(1);
  expect(resolved[0]).toMatchObject({ approved: false });

  const clickEnds = events.filter((event) => event.type === "toolExecEnd" && event.toolName === "computer_click");
  expect(clickEnds).toHaveLength(1);
  expect(clickEnds[0]).toMatchObject({
    isError: true,
    result: { details: { status: "skipped" } },
  });
  expect(events.some((event) => event.type === "toolExecStart" && event.toolName === "computer_scroll")).toBe(false);

  const appendedIndex = (text: string) =>
    events.findIndex((event) =>
      event.type === "userMessageAppended" &&
      event.entry?.message?.content?.some((part) => part.text === text));
  const correctionIndex = appendedIndex(correctionText);
  const followUpIndex = appendedIndex(followUpText);
  expect(correctionIndex).toBeGreaterThan(-1);
  expect(followUpIndex).toBeGreaterThan(correctionIndex);
  const observeEnds = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === "toolExecEnd" && event.toolName === "computer_observe");
  expect(observeEnds).toHaveLength(2);
  expect(observeEnds[1].event.isError).toBe(false);
  expect(observeEnds[1].index).toBeGreaterThan(correctionIndex);
  expect(followUpIndex).toBeGreaterThan(observeEnds[1].index);
  const correctionBubbles = page.locator("[data-user-bubble]").filter({ hasText: correctionText });
  await expect(correctionBubbles).toHaveCount(1);
  await expect(page.locator("[data-user-bubble]").filter({ hasText: followUpText })).toHaveCount(1);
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
    await settings.getByRole("button", { name: "智能体", exact: true }).click();
    await expect(settings.getByRole("combobox", { name: "Computer Use 模式", exact: true })).toHaveCount(0);
    await expect(settings.getByRole("combobox", { name: "Computer Use 模型", exact: true })).toHaveCount(0);
    await expect(settings.getByText("Computer Use 模型", { exact: true })).toHaveCount(0);
    await settings.getByRole("button", { name: "高级运行时", exact: true }).click();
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
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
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
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /^桌面自动化 \(Computer Use\)/ }).click();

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
  const confirmRecipient = page.getByRole("button", { name: "确认更换", exact: true });
  await expect(page.getByRole("alertdialog")).toContainText("更换数据接收方？");
  await confirmRecipient.click();
  await expect(confirmRecipient).toHaveCount(0);
  await expect(model).toContainText("Mock / Mock Text · 仅文本");
  await expect(
    settings.getByText("仅文本模型只能列出窗口和读取控件，不能截图或发送输入。", { exact: true })
  ).toBeVisible();
  await expect.poll(() => savedSettings(page)).toEqual({
    ...before,
    computerUse: { modelProvider: "mock", modelId: "mock-text" },
  });

  await pickOptionByName(page, model, "沿用当前对话模型");
  await expect(page.getByRole("alertdialog")).toContainText("更换数据接收方？");
  await page.getByRole("button", { name: "确认更换", exact: true }).click();
  await expect(model).toHaveAttribute("data-value", "");
  await expect.poll(() => savedSettings(page)).toEqual(before);
});

test("Computer Use 仅标准偏好独立于模型，验证候选需要确认接收方和费用", async ({ page }) => {
  await open(page, "scenario=session&computerUseModels&computerUseCandidate");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /^桌面自动化 \(Computer Use\)/ }).click();
  const mode = settings.getByRole("combobox", { name: "Computer Use 模式" });
  const model = settings.getByRole("combobox", { name: "Computer Use 模型" });
  const check = settings.getByRole("button", { name: "验证高速候选" });
  const checks = async () => (await probe(page)).calls.filter((c) => c === "config_probe_computer_use").length;
  await expect(mode).toHaveAttribute("data-value", "auto");
  await pickOptionByName(page, mode, "仅标准");
  await expect(check).toHaveCount(0);
  await pickOptionByName(page, model, "Mock / Mock Text · 仅文本");
  await expect(page.getByRole("alertdialog")).toContainText("更换数据接收方？");
  await page.getByRole("button", { name: "确认更换", exact: true }).click();
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    mode: "standard", modelProvider: "mock", modelId: "mock-text",
  });
  await pickOptionByName(page, model, "沿用当前对话模型");
  await expect(page.getByRole("alertdialog")).toContainText("更换数据接收方？");
  await page.getByRole("button", { name: "确认更换", exact: true }).click();
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({ mode: "standard" });
  await pickOptionByName(page, mode, "自动");
  await expect(check).toBeEnabled();
  expect(await checks()).toBe(0);
  await check.click();
  const confirm = page.getByRole("button", { name: "开始验证", exact: true });
  await expect(page.getByText(/mock \/ gpt-6.1-terra.*mock\.invalid.*合成测试图.*可能产生费用/)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  expect(await checks()).toBe(1);
  await check.click();
  await confirm.click();
  await expect(settings.getByText(/图片识别与工具回传验证通过.*本次请求 2 次.*115 词元/)).toBeVisible();
  expect(await checks()).toBe(3);
  await expect(mode).toHaveAttribute("data-value", "auto");
  await expect(model).toHaveAttribute("data-value", "");
});

test("取消进行中的合成图验证，不启动桌面任务", async ({ page }) => {
  await open(page, "scenario=session&computerUseCandidate&computerUseSlowProbe");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /^桌面自动化 \(Computer Use\)/ }).click();
  await settings.getByRole("button", { name: "验证高速候选" }).click();
  await page.getByRole("button", { name: "开始验证" }).click();
  await settings.getByRole("button", { name: "取消", exact: true }).click();
  await expect(settings.getByText(/验证已取消.*本次请求 1 次/)).toBeVisible();
  await expect(settings.getByText(/已报告用量/)).toHaveCount(0);
  const activity = await probe(page);
  expect(activity.calls).toContain("config_cancel_computer_use_probe");
  expect(activity.calls).not.toContain("agent_prompt");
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
  await expect(
    settings.getByText(/ordinary Responses\/SSE sends at most one latest authorized image per turn, not continuous video; model requests and images may be billed each turn/)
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

test("Computer Use 设置展示接收方与停止方式，偏好独立保存并在更换接收方前确认", async ({ page }) => {
  await open(page, "scenario=session&computerUseModels&computerUseSecretEndpoint");
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /^桌面自动化 \(Computer Use\)/ }).click();

  const recipientRow = settings.locator(".pragent-setting-row").filter({ hasText: "数据接收方" });
  await expect(recipientRow).toContainText("供应商：Mock（mock）");
  await expect(recipientRow).toContainText("模型：Mock Sonnet（mock-sonnet）");
  await expect(recipientRow).toContainText("端点：https://example.invalid");
  await expect(recipientRow).not.toContainText("secret");
  await expect(recipientRow).not.toContainText("tok-123");
  await expect(recipientRow).not.toContainText("api_key");
  await expect(recipientRow).toContainText("图片输入；坐标制式：仅读取窗口和控件");
  await expect(recipientRow).toContainText("费用：桌面任务每轮可能发送一张最新授权画面并产生模型与图片费用");
  await expect(recipientRow).toContainText("停止观察");
  await expect(recipientRow).toContainText("停止按钮");
  await expect(recipientRow).toContainText("终止本次桌面任务意图并停止采样");
  await expect(settings.getByText(/每轮最多发送一张最新授权画面，不是连续视频，模型请求与图片可能逐轮计费/)).toBeVisible();
  await expect(settings.getByText(/授权后普通 Responses\/SSE 每轮最多把一张最新授权画面发送给下方接收方，可能逐轮产生模型请求与图片费用/)).toBeVisible();
  await expect(settings.getByText(/在截图授权之外再单独确认一次.*每轮最多发送一张最新授权画面，不是连续视频，可能逐轮产生模型请求与图片费用/)).toBeVisible();

  const mode = settings.getByRole("combobox", { name: "Computer Use 模式", exact: true });
  const model = settings.getByRole("combobox", { name: "Computer Use 模型", exact: true });
  const screenshots = settings.getByRole("combobox", { name: "截图与图片输入", exact: true });
  const observation = settings.getByRole("combobox", { name: "持续观察", exact: true });
  await expect(screenshots).toHaveAttribute("data-value", "onDemand");
  await expect(observation).toHaveAttribute("data-value", "ask");

  await pickOptionByName(page, screenshots, "从不截图");
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({ screenshots: "never" });
  await pickOptionByName(page, observation, "从不持续观察");
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    screenshots: "never", continuousObservation: "never",
  });
  await pickOptionByName(page, screenshots, "按需截图");
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    screenshots: "onDemand", continuousObservation: "never",
  });
  await pickOptionByName(page, observation, "每次询问");
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    screenshots: "onDemand", continuousObservation: "ask",
  });

  await pickOptionByName(page, mode, "仅标准");
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    mode: "standard", screenshots: "onDemand", continuousObservation: "ask",
  });
  await expect(
    settings.getByText("只用下方选择的模型，不检查高速候选，也不启动持续采样；按需截图仍需单独授权，每次请求最多携带一张最新授权画面。", { exact: true })
  ).toBeVisible();
  await expect(settings.getByRole("button", { name: "验证高速候选" })).toHaveCount(0);

  const before = await savedSettings(page);
  await pickOptionByName(page, model, "Mock / Mock Text · 仅文本");
  const confirmDialog = page.getByRole("alertdialog");
  await expect(confirmDialog).toContainText("更换数据接收方？");
  await expect(confirmDialog).toContainText("Mock (mock) / Mock Text (mock-text)");
  await expect(confirmDialog).toContainText("端点：https://example.invalid");
  await expect(confirmDialog).toContainText("同意后每轮最多发送一张最新授权画面，可能逐轮产生模型与图片费用");
  await confirmDialog.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByRole("button", { name: "确认更换", exact: true })).toHaveCount(0);
  expect(await savedSettings(page)).toEqual(before);
  await expect(model).toHaveAttribute("data-value", "");

  await pickOptionByName(page, model, "Mock / Mock Text · 仅文本");
  await page.getByRole("button", { name: "确认更换", exact: true }).click();
  await expect.poll(async () => (await savedSettings(page)).computerUse).toEqual({
    mode: "standard", screenshots: "onDemand", continuousObservation: "ask",
    modelProvider: "mock", modelId: "mock-text",
  });
  await expect(model).toHaveAttribute("data-value", JSON.stringify(["mock", "mock-text"]));
  await expect(recipientRow).toContainText("模型：Mock Text（mock-text）");
  await expect(recipientRow).toContainText("仅文本或只读");
});

test("标准模式首次截图经工作台单次确认，不保存长期授权，拒绝后不再截取", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&computerUseScreenshotAuthorization");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const card = approvalCard(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许截取并发送窗口画面？");
  await expect(card).toContainText("目标窗口：测试窗口 — fixture.exe (PID 123)");
  await expect(card).toContainText("数据接收方：mock / mock-sonnet");
  await expect(card).toContainText("端点：https://example.invalid");
  await expect(card).not.toContainText("secret");
  await expect(card).not.toContainText("leaked");
  await expect(card).toContainText("本任务可按需多次截取此窗口并发送给下方接收方");
  await expect(card).toContainText("普通 Responses/SSE 每轮最多发送一张最新授权画面，可能产生多轮模型请求与图片费用");
  await expect(card).toContainText("不会开启持续观察");
  await expect(card).toContainText("不包含音频或连续视频");
  await expect(card).toContainText("仅本次任务与该窗口有效，不保存持久授权；更换目标窗口或接收方时会再次询问。");
  await expect(card).toContainText("停止方式：用停止按钮中止任务，停止后不再截图。");
  await expect(card).not.toContainText("停止观察");
  await expect(card.getByRole("button", { name: "本次运行允许相同操作", exact: true })).toHaveCount(0);
  await expect(card.getByRole("textbox")).toHaveCount(0);

  await card.getByRole("button", { name: "本次允许", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("桌面操作已完成。", { exact: true })).toBeVisible();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  let decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions).toEqual([
    expect.objectContaining({ approved: true, allowForSession: false, observationId: undefined }),
  ]);
  expect(await savedSettings(page)).not.toHaveProperty("computerUse");

  await input.fill("/computer 测试桌面再次确认");
  await input.press("Enter");
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许截取并发送窗口画面？");
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByText("桌面操作已停止。", { exact: true })).toBeVisible();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions).toHaveLength(2);
  expect(decisions[1]).toEqual(expect.objectContaining({ approved: false, allowForSession: false }));
});

test("持续观察首次使用经工作台单次确认，不保存长期授权且拒绝后保持标准模式", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&speed=slow&computerUseFast&computerUseAuthorization");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const card = approvalCard(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许持续观察并逐轮发送此窗口画面？");
  await expect(card).toContainText("目标窗口：测试窗口 — fixture.exe (PID 123)");
  await expect(card).toContainText("数据接收方：mock / gpt-6.1-terra");
  await expect(card).toContainText("端点：https://example.invalid");
  await expect(card).not.toContainText("secret");
  await expect(card).not.toContainText("leaked");
  await expect(card).toContainText("仅在本地观察此窗口，普通 Responses/SSE 每轮最多把一张最新授权画面发送给下方接收方（不是连续视频），模型请求与图片可能逐轮产生费用");
  await expect(card).toContainText("拒绝后本任务继续按标准按需单张路径执行，不改投其他模型");
  await expect(card).toContainText("不包含音频或连续视频");
  await expect(card).toContainText("仅本次任务与该窗口有效，不保存持久授权；更换目标窗口或接收方时会再次询问。");
  await expect(card).toContainText("停止方式：可在工作台状态条点击「停止观察」，终止本次桌面任务意图并停止采样；或用停止按钮随时中止任务。");
  await expect(card.getByRole("button", { name: "本次运行允许相同操作", exact: true })).toHaveCount(0);
  await expect(card.getByRole("textbox")).toHaveCount(0);

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-observing", "false");
  await card.getByRole("button", { name: "本次允许", exact: true }).click();
  await expect(card).toHaveCount(0);
  await expect(strip).toHaveAttribute("data-observing", "true", { timeout: 15_000 });
  await expect(strip).toContainText("持续观察中");
  let decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions).toEqual([
    expect.objectContaining({ approved: true, allowForSession: false, observationId: undefined }),
  ]);
  expect(await savedSettings(page)).not.toHaveProperty("computerUse");

  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(strip).toHaveCount(0);

  await captureRunActivity(page);
  await input.fill("/computer 测试桌面再次确认");
  await input.press("Enter");
  await expect(card).toBeVisible();
  await expect(card).toContainText("允许持续观察并逐轮发送此窗口画面？");
  await card.getByRole("button", { name: "拒绝", exact: true }).click();
  await expect(card).toHaveCount(0);
  const nextStrip = statusStrip(page);
  await expect(nextStrip).toHaveAttribute("data-mode", "standard");
  await expect(nextStrip).toHaveAttribute("data-observing", "false");
  await expect(nextStrip).toContainText("按需观察");
  decisions = (await probe(page)).approvalDecisions ?? [];
  expect(decisions).toHaveLength(2);
  expect(decisions[1]).toEqual(expect.objectContaining({ approved: false, allowForSession: false }));
  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(statusStrip(page)).toHaveCount(0);
  const events = await capturedEvents(page);
  expect(events.filter((ev) => ev.type === "toolExecStart").map((ev) => ev.toolName)).toEqual([
    "computer_windows", "computer_observe", "computer_inspect",
  ]);
  const results = events.filter((ev) => ev.type === "toolExecEnd");
  expect(results.find((ev) => ev.toolName === "computer_observe")).toMatchObject({
    isError: true, result: { details: { status: "denied" } },
  });
  expect(results.some((ev) => ev.result?.content.some((part) => part.type === "image"))).toBe(false);
});

test("窄窗口下高速任务显示实际路由与阶段，并可独立停止持续观察", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 760 });
  await open(page, "scenario=session&speed=slow&computerUseFast");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toHaveAttribute("data-mode", "fast");
  await expect(strip).toContainText("高速");
  await expect(strip).toContainText("mock / gpt-6.1-terra");
  await expect(strip).toHaveAttribute("data-observing", "false");
  await expect(strip).toContainText("正在规划");
  await expect(strip).toContainText("正在查找目标窗口…");
  await expect(strip).toHaveAttribute("data-observing", "true", { timeout: 15_000 });
  await expect(strip).toContainText("持续观察中");
  await expect(strip).toContainText("目标：测试窗口 — fixture.exe (PID 123)");
  await expect(strip).toContainText(/正在观察|正在操作|正在核对/);

  const layout = await strip.evaluate((el) => ({
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.clientWidth + 1);

  const runId = await strip.getAttribute("data-run-id");
  const taskId = await strip.getAttribute("data-task-id");
  expect(runId).toBeTruthy();
  expect(taskId).toBeTruthy();
  await page.evaluate(() => {
    window.__PRAGENT_MOCK__!.stopObservationDelayMs = 500;
  });
  const stopObservation = strip.getByRole("button", { name: "停止观察", exact: true });
  await expect(stopObservation).toBeVisible();
  await stopObservation.focus();
  await expect(stopObservation).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(strip.getByRole("button", { name: "正在停止观察…", exact: true })).toBeDisabled();
  await expect(strip).toContainText("持续观察中");
  await expect(strip).toContainText("按需观察", { timeout: 10_000 });
  await expect(strip.getByRole("button", { name: "停止观察", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.computerObservationStops ?? [])).toEqual([
    { sessionId: "mock-session", runId, taskId },
  ]);

  await expect(page.getByRole("button", { name: "停止生成", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(strip).toHaveCount(0);
});

test("中文标准模式展示回退原因与按需观察，不提供持续采集停止入口", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&speed=slow&computerUseReason=noImage");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toHaveAttribute("data-mode", "standard");
  await expect(strip).toHaveAttribute("data-observing", "false");
  await expect(strip).toHaveAttribute("data-reason", "noImage");
  await expect(strip).toContainText("标准");
  await expect(strip).toContainText("mock / mock-sonnet");
  await expect(strip).toContainText("按需观察");
  await expect(strip).toContainText("高速候选不支持图片输入");
  await expect(strip).toContainText("完全权限 · 连续执行");
  await expect(strip).toContainText("可用停止按钮随时中止");
  await expect(strip.getByRole("button", { name: "停止观察", exact: true })).toHaveCount(0);

  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(strip).toHaveCount(0);
});

test("英文界面等待审批时保留实际路由、回退原因与停止提示", async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() =>
    localStorage.setItem("pragent-mock-ui-prefs", JSON.stringify({ locale: "en" }))
  );
  await open(page, "scenario=session&speed=slow&toolApproval&computerUseReason=noImage");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-state", "running");
  await expect(strip).toHaveAttribute("data-mode", "standard");
  await expect(strip).toHaveAttribute("data-observing", "false");
  await expect(strip).toHaveAttribute("data-reason", "noImage");
  await expect(strip).toContainText("Computer Use");
  await expect(strip).toContainText("Standard");
  await expect(strip).toContainText("mock / mock-sonnet");
  await expect(strip).toContainText("On-demand observation");
  await expect(strip).toContainText("Fast candidate does not support images");
  await expect(strip).toContainText("Waiting for approval", { timeout: 15_000 });
  await expect(strip).toContainText("Stop button available anytime");
  await expect(strip.getByRole("button", { name: "Stop observation", exact: true })).toHaveCount(0);
  await expect(approvalCard(page)).toBeVisible();

  await page.getByRole("button", { name: "Stop generation", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(strip).toHaveCount(0);
});

test("切换会话后仍显示其他会话的持续观察，并可从当前界面停止", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&speed=slow&computerUseFast");
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-observing", "true", { timeout: 15_000 });
  await expect(strip).toContainText("持续观察中");
  const runId = await strip.getAttribute("data-run-id");
  const taskId = await strip.getAttribute("data-task-id");

  const sidebar = page.locator("aside").first();
  const other = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await other.click();
  await expect(other).toHaveAttribute("aria-current", "page");

  const otherStrip = statusStrip(page);
  await expect(otherStrip).toHaveAttribute("data-state", "observing-elsewhere");
  await expect(otherStrip).toHaveAttribute("data-observing", "true");
  await expect(otherStrip).toHaveAttribute("data-session-id", "mock-session");
  await expect(otherStrip).toContainText("其他会话正在持续观察");
  await expect(otherStrip).toContainText("持续观察中");
  await expect(otherStrip).toContainText("会话：修复 formatDuration");
  await expect(otherStrip).toContainText("mock / gpt-6.1-terra");
  await expect(otherStrip).toContainText("目标：测试窗口 — fixture.exe (PID 123)");

  await page.evaluate(() => {
    window.__PRAGENT_MOCK__!.stopObservationDelayMs = 500;
  });
  await otherStrip.getByRole("button", { name: "停止观察", exact: true }).click();
  await expect(otherStrip.getByRole("button", { name: "正在停止观察…", exact: true })).toBeDisabled();
  await expect(otherStrip).toContainText("持续观察中");
  await expect(statusStrip(page)).toHaveCount(0, { timeout: 10_000 });
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.computerObservationStops ?? [])).toEqual([
    { sessionId: "mock-session", runId, taskId },
  ]);
  expect((await probe(page)).activeRuns).toBe(1);
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 15_000 }).toBe(0);
  await expect(statusStrip(page)).toHaveCount(0);
});

test("迟到、旧 run 与结束事件不会污染当前或下一任务", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "scenario=session&toolApproval&computerUseFast");
  await captureRunActivity(page);
  const input = composer(page);
  await input.fill("/computer 测试桌面点击审批");
  await input.press("Enter");
  // 批准列窗，停在观察审批处。下一轮普通聊天仍可按正常速度完成。
  await approvalCard(page).getByRole("button", { name: "本次允许", exact: true }).click();

  const strip = statusStrip(page);
  await expect(strip).toHaveAttribute("data-observing", "true", { timeout: 15_000 });
  const runId = await strip.getAttribute("data-run-id");
  const taskId = await strip.getAttribute("data-task-id");
  expect(runId).toBeTruthy();
  expect(taskId).toBeTruthy();

  const emitStatus = async (event: Record<string, unknown>) => {
    const delivered = await page.evaluate(
      (payload) => window.__PRAGENT_MOCK__!.emitAgentEvent!("mock-session", payload as never),
      event
    );
    expect(delivered).toBe(true);
  };

  const seq = Number(await strip.getAttribute("data-seq"));
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: seq + 10, mode: "fast", phase: "steering",
    observing: true, provider: "mock", modelId: "gpt-6.1-terra", windowLabel: "测试窗口 — fixture.exe (PID 123)",
  });
  await expect(strip).toHaveAttribute("data-phase", "steering");
  await expect(strip).toContainText("正在按纠正调整");
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: seq + 11, mode: "fast", phase: "verifying",
    observing: true, provider: "mock", modelId: "gpt-6.1-terra", windowLabel: "测试窗口 — fixture.exe (PID 123)",
  });
  await expect(strip).toHaveAttribute("data-phase", "verifying");
  await expect(strip).toContainText("正在核对");
  // 状态事件清空目标后不能再沿用旧的窗口标签。
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: seq + 12, mode: "fast", phase: "observing",
    observing: true, provider: "mock", modelId: "gpt-6.1-terra",
  });
  await expect(strip).toContainText("正在查找目标窗口…");
  await expect(strip).not.toContainText("测试窗口 — fixture.exe");

  // 同 run 旧序号：不能把当前任务改成标准/已结束。
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: 1, mode: "standard", phase: "ended",
    observing: false, reason: "noImage", provider: "other", modelId: "other-model",
  });
  await expect(strip).toHaveAttribute("data-mode", "fast");
  await expect(strip).toHaveAttribute("data-observing", "true");
  await expect(strip).toContainText("mock / gpt-6.1-terra");

  // 旧 run：即使序号更大也不能污染当前任务。
  await emitStatus({
    type: "computerUseStatus", runId: "run-stale", taskId, seq: 9999, mode: "standard",
    phase: "ended", observing: false, reason: "noImage", provider: "other", modelId: "other-model",
  });
  await expect(strip).toHaveAttribute("data-mode", "fast");
  await expect(statusStrip(page)).toHaveCount(1);

  // ended 清理后，同任务的迟到事件不能复活状态条。
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: 999, mode: "fast", phase: "ended",
    observing: false, provider: "mock", modelId: "gpt-6.1-terra",
  });
  await expect(statusStrip(page)).toHaveCount(0);
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: 1000, mode: "fast", phase: "acting",
    observing: true, provider: "mock", modelId: "gpt-6.1-terra",
  });
  await expect(statusStrip(page)).toHaveCount(0);

  await page.getByRole("button", { name: "停止生成", exact: true }).click();
  await expect.poll(async () => (await probe(page)).activeRuns, { timeout: 10_000 }).toBe(0);
  await expect(statusStrip(page)).toHaveCount(0);

  // 下一轮普通聊天不继承旧桌面任务的状态或模型。
  await input.fill("普通聊天恢复");
  await input.press("Enter");
  await expect.poll(async () => (await probe(page)).activeRuns).toBe(1);
  await emitStatus({
    type: "computerUseStatus", runId, taskId, seq: 1001, mode: "fast", phase: "observing",
    observing: true, provider: "mock", modelId: "gpt-6.1-terra", windowLabel: "旧窗口",
  });
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(page.getByText("普通聊天恢复", { exact: true }).last()).toBeVisible();
  await waitForOrdinaryReadTurn(page);
  await expect(statusStrip(page)).toHaveCount(0);
  await expect(input).toHaveText("");
});
