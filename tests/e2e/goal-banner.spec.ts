import { expect, test, type Page } from "@playwright/test";
import type { GoalState } from "../../src/types/ipc";

test("dismisses the goal banner once the goal is complete", async ({ page }) => {
  await page.goto("/?scenario=session&goal=complete");
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await expect(page.locator(`[data-task-reminder*='"kind":"goal"']`)).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("tab", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await expect(page.locator(`[data-task-reminder*='"kind":"goal"']`)).toHaveCount(0);
});

test("attaches the compact active goal bar to the composer without the bottom goal pill", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/?scenario=session&dock=both");

  const bar = page.locator('[data-goal-bar="true"]');
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("执行中");
  await expect(bar).toContainText("优化任务树与目标卡片的复合展示布局");
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText(/4h 9m \d+s/);
  await expect(bar.getByRole("button", { name: "暂停", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: "编辑目标", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: "清除目标", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: "标记完成", exact: true })).toHaveCount(0);

  // The old rounds pill below the input is gone; the compact goal bar stays attached to the composer.
  await expect(page.getByText(/目标 \d+\/\d+/)).toHaveCount(0);
  await expect(page.locator('[data-plugin-panel="dock"]')).toHaveCount(0);

  const geometry = await page.evaluate(() => {
    const goalBar = document.querySelector<HTMLElement>('[data-goal-bar="true"]');
    const shell = goalBar?.closest<HTMLElement>(".pragent-composer-shell");
    const composerBox = shell?.querySelector<HTMLElement>('[data-composer-box="true"]');
    if (!goalBar || !shell || !composerBox) return null;
    const barRect = goalBar.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    const boxRect = composerBox.getBoundingClientRect();
    return {
      insideShell: shell.contains(goalBar),
      widthDelta: Math.abs(barRect.width - shellRect.width),
      gapBelowBar: Math.round(boxRect.top - barRect.bottom),
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.insideShell).toBe(true);
  expect(geometry!.widthDelta).toBeLessThanOrEqual(3);
  expect(geometry!.gapBelowBar).toBeGreaterThanOrEqual(0);
  expect(geometry!.gapBelowBar).toBeLessThanOrEqual(1);
});

test("pauses and resumes the active-only goal timer visually", async ({ page }) => {
  await page.goto("/?scenario=session&dock=both");
  const bar = page.locator('[data-goal-bar="true"]');
  await expect(bar).toContainText("执行中");
  await bar.getByRole("button", { name: "暂停", exact: true }).click();
  await expect(bar).toContainText("已暂停");
  const frozen = await bar.locator('[data-goal-elapsed="true"]').textContent();
  expect(frozen).toMatch(/4h 9m \d+s/);
  await page.waitForTimeout(1200);
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText(frozen!);
});

test("shows the paused goal bar with frozen time in chat", async ({
  page,
}) => {
  await page.goto("/?scenario=session&goal=stalled");
  const bar = page.locator('[data-goal-bar="true"]');
  await expect(bar).toContainText("已暂停");
  await expect(bar).toContainText("优化任务树与目标卡片的复合展示布局");
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText("4h 9m 1s");
  await expect(bar.getByRole("button", { name: "继续", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: "暂停", exact: true })).toHaveCount(0);
  await page.waitForTimeout(1100);
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText("4h 9m 1s");
});

test("受阻原因可用键盘展开，窄窗口与英文均能读完整文本", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 });
  await page.goto("/?scenario=session&goal=stalled");
  const bar = page.locator("[data-goal-bar]");
  await expect(bar).toBeVisible();
  const reason = "等待确认\n" + "long-path/".repeat(40) + "end";
  const fixture = await page.evaluateHandle(async (reason) => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const update = (blockedReason?: string) => {
      const { current } = useSessionStore.getState();
      useSessionStore.setState({ current: { ...current, goalState: {
        ...current.goalState, phase: "blocked", blockedReason,
      } } });
    };
    update(reason);
    return {
      clearReason: () => update(),
      async english() {
        const path = "/src/stores/useAppStore.ts";
        const { useAppStore } = await import(path);
        useAppStore.getState().setLocale("en");
      },
    };
  }, reason);
  await expect(bar.getByText("受阻", { exact: true })).toBeVisible();
  const disclosure = bar.locator("summary");
  await expect(disclosure).toHaveText("受阻原因");
  await disclosure.focus();
  await disclosure.press("Enter");
  await expect(bar.getByText(reason, { exact: true })).toBeVisible();
  expect(await bar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await fixture.evaluate(f => f.english());
  await expect(bar.getByText("Blocked", { exact: true })).toBeVisible();
  await expect(disclosure).toHaveText("Reason for blocking");
  await fixture.evaluate(f => f.clearReason());
  await expect(disclosure).toHaveCount(0);
});

async function holdGoalResume(page: Page) {
  await page.goto("/?scenario=session&goal=stalled");
  await expect(page.locator("[data-goal-bar]")).toBeVisible();
  return page.evaluateHandle(async () => {
    const sessionPath = "/src/stores/useSessionStore.ts";
    const apiPath = "/src/lib/tauri.ts";
    const [{ useSessionStore }, { api }] = await Promise.all([import(sessionPath), import(apiPath)]);
    const goal: GoalState = useSessionStore.getState().current.goalState;
    const gate = Promise.withResolvers<GoalState>();
    const calls: string[] = [];
    const sent: string[] = [];
    api.agentGoalCommand = (_id: string, action: string) => { calls.push(action); return gate.promise; };
    useSessionStore.setState({ sendPrompt: async (text: string) => { sent.push(text); } });
    return {
      calls: () => calls,
      sent: () => sent,
      replace() {
        const { current } = useSessionStore.getState();
        useSessionStore.setState({ current: { ...current, goalState: {
          ...goal, goalId: "replacement", objective: "新目标", phase: "blocked",
        } } });
      },
      async finish() {
        gate.resolve({ ...goal, phase: "active", revision: goal.revision + 1 });
        await new Promise(requestAnimationFrame);
      },
    };
  });
}

for (const entry of ["横幅", "命令"] as const) {
  test(`${entry}继续操作收到旧回执时保留新目标并跳过发送`, async ({ page }) => {
    const fixture = await holdGoalResume(page);
    const bar = page.locator("[data-goal-bar]");
    if (entry === "横幅") {
      await bar.getByRole("button", { name: "继续", exact: true }).click();
    } else {
      await page.locator("[data-composer-input]").fill("/goal resume");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
    }
    await expect.poll(() => fixture.evaluate(f => f.calls())).toEqual(["resume"]);
    await fixture.evaluate(f => f.replace());
    await expect(bar.locator(".pragent-goal-objective")).toHaveText("新目标");
    await fixture.evaluate(f => f.finish());
    await expect(bar.locator(".pragent-goal-objective")).toHaveText("新目标");
    expect(await fixture.evaluate(f => f.sent())).toEqual([]);
  });
}

test("横幅和命令同时继续同一目标只发送一次", async ({ page }) => {
  const fixture = await holdGoalResume(page);
  const bar = page.locator("[data-goal-bar]");
  await bar.getByRole("button", { name: "继续", exact: true }).dblclick();
  const input = page.locator("[data-composer-input]");
  await input.fill("/goal resume");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(input).toHaveText("");
  await fixture.evaluate(f => f.finish());
  await expect(bar).toContainText("执行中");
  expect(await fixture.evaluate(f => f.calls())).toEqual(["resume"]);
  expect(await fixture.evaluate(f => f.sent())).toEqual(["继续推进当前目标（1/20）：优化任务树与目标卡片的复合展示布局"]);
});
