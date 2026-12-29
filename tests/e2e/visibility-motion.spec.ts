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
