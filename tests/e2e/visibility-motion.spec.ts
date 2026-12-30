import { expect, test } from "@playwright/test";

test("隐藏页面暂停运行加载动画和计时，恢复后继续", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async () => {
    const sessionPath = "/src/stores/useSessionStore.ts";
    const appPath = "/src/stores/useAppStore.ts";
    const [{ useSessionStore }, { useAppStore }] = await Promise.all([
      import(sessionPath),
      import(appPath),
    ]);
    const session = useSessionStore.getState().current;
    if (!session) throw new Error("mock session unavailable");
    const appState = useAppStore.getState();
    useAppStore.setState({
      experience: { ...appState.experience, palettePreset: "aurora" },
    });
    useSessionStore.setState({ isRunning: true, runningSessionId: session.sessionId });
  });

  const status = page.locator(".pragent-live-status");
  const timer = status.getByRole("timer");
  await expect(status).toBeVisible();
  await expect(status.locator("svg .pragent-wait-orbit-spin")).toHaveCount(1);
  const initial = await timer.innerText();
  await expect.poll(() => timer.innerText()).not.toBe(initial);

  const setPageVisible = (visible: boolean) => page.evaluate((isVisible) => {
    Object.defineProperty(document, "hidden", { configurable: true, value: !isVisible });
    Object.defineProperty(document, "visibilityState", { configurable: true, value: isVisible ? "visible" : "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  }, visible);
  await setPageVisible(false);
  await expect(status.locator("svg .pragent-wait-orbit-spin")).toHaveCount(0);
  const frozen = await timer.innerText();
  await page.waitForTimeout(450);
  await expect(timer).toHaveText(frozen);

  await setPageVisible(true);
  await expect(status.locator("svg .pragent-wait-orbit-spin")).toHaveCount(1);
  await expect.poll(() => timer.innerText()).not.toBe(frozen);
});

test("运行计时跨工具轮次、后台和会话切换保持同一起点", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await page.evaluate(() => { window.__PRAGENT_MOCK__!.beforeReply = new Promise<void>(() => {}); });
  await composer.fill("计时回归");
  await composer.press("Enter");
  const timer = page.locator(".pragent-live-status").getByRole("timer");
  await expect(timer).toBeVisible();
  const fixture = await page.evaluateHandle(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current, runStartedAt, runStates } = useSessionStore.getState();
    const id = current.sessionId;
    const first = runStates[id].live.getState().streaming.entryId;
    const emit = window.__PRAGENT_MOCK__!.emitAgentEvent!;
    let elapsed = 20_000;
    Date.now = () => runStartedAt + elapsed;
    return {
      async nextTurn() {
        emit(id, { type: "toolCallStart", contentIndex: 0, toolCallId: "read-clock", toolName: "read" });
        emit(id, { type: "toolCallReady", toolCallId: "read-clock", toolName: "read", arguments: { path: "sample.ts" } });
        emit(id, { type: "messageEnd", entryId: first, stopReason: "toolUse", api: "anthropic-messages", provider: "mock", modelId: "mock" });
        emit(id, { type: "toolExecStart", toolCallId: "read-clock", toolName: "read" });
        emit(id, { type: "toolExecEnd", toolCallId: "read-clock", toolName: "read", isError: false, durationMs: 5, result: { content: [] } });
        emit(id, { type: "messageStart", entryId: "after-tool", role: "assistant" });
        elapsed = 25_000;
        await new Promise(requestAnimationFrame);
      },
      time(ms: number) { elapsed = ms; },
      visible(value: boolean) {
        Object.defineProperty(document, "hidden", { configurable: true, value: !value });
        Object.defineProperty(document, "visibilityState", { configurable: true, value: value ? "visible" : "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      },
    };
  });
  await fixture.evaluate(f => f.nextTurn());
  await expect(timer).toHaveText("25.0s");
  await fixture.evaluate(f => f.visible(false));
  await fixture.evaluate(f => f.time(33_000));
  await expect(timer).toHaveText("25.0s");
  await fixture.evaluate(f => f.visible(true));
  await expect(timer).toHaveText("33.0s");
  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(timer).toBeHidden();
  await fixture.evaluate(f => f.time(48_000));
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).first().click();
  await expect(timer).toHaveText("48.0s");
});
