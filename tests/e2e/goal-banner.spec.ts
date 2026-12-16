import { expect, test } from "@playwright/test";
import { openMainView, setTimelineDockHeight } from "./main-view-helpers";

test("dismisses the goal banner once the goal is complete", async ({ page }) => {
  await page.goto("/?scenario=session&goal=complete");
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
  await expect(page.locator(`[data-task-reminder*='"kind":"goal"']`)).toHaveCount(0);

  await page.reload();
  await expect(page.getByRole("button", { name: "修复 formatDuration", exact: true })).toBeVisible();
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

  // The old rounds pill below the input is gone; the timeline dock card sits above the attached goal bar.
  await expect(page.getByText(/目标 \d+\/\d+/)).toHaveCount(0);
  const tray = page.locator('[data-composer-context-tray="true"]');
  await expect(tray.locator('[data-plugin-panel="dock"]')).toHaveCount(1);
  await setTimelineDockHeight(page, 40);
  await expect(tray).toBeVisible();

  const geometry = await page.evaluate(() => {
    const goalBar = document.querySelector<HTMLElement>('[data-goal-bar="true"]');
    const shell = goalBar?.closest<HTMLElement>(".pragent-composer-shell");
    const composerBox = shell?.querySelector<HTMLElement>('[data-composer-box="true"]');
    const trayEl = document.querySelector<HTMLElement>('[data-composer-context-tray="true"]');
    if (!goalBar || !shell || !composerBox || !trayEl) return null;
    const barRect = goalBar.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    const boxRect = composerBox.getBoundingClientRect();
    const trayRect = trayEl.getBoundingClientRect();
    return {
      insideShell: shell.contains(goalBar),
      widthDelta: Math.abs(barRect.width - shellRect.width),
      gapBelowBar: Math.round(boxRect.top - barRect.bottom),
      trayBottom: Math.round(trayRect.bottom),
      goalTop: Math.round(barRect.top),
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.insideShell).toBe(true);
  expect(geometry!.widthDelta).toBeLessThanOrEqual(3);
  expect(geometry!.gapBelowBar).toBeGreaterThanOrEqual(0);
  expect(geometry!.gapBelowBar).toBeLessThanOrEqual(1);
  expect(geometry!.trayBottom).toBeLessThanOrEqual(geometry!.goalTop);
});

test("pauses and resumes the active-only goal timer visually", async ({ page }) => {
  await page.goto("/?scenario=session&dock=both");
  const bar = page.locator('[data-goal-bar="true"]');
  await expect(bar).toContainText("执行中");
  await bar.getByRole("button", { name: "暂停", exact: true }).click();
  await expect(bar).toContainText("目标已停滞");
  const frozen = await bar.locator('[data-goal-elapsed="true"]').textContent();
  expect(frozen).toMatch(/4h 9m \d+s/);
  await page.waitForTimeout(1200);
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText(frozen!);
});

test("shows the stalled goal bar with frozen time in chat and on the tasks page", async ({
  page,
}) => {
  await page.goto("/?scenario=session&goal=stalled");
  const bar = page.locator('[data-goal-bar="true"]');
  await expect(bar).toContainText("目标已停滞");
  await expect(bar).toContainText("优化任务树与目标卡片的复合展示布局");
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText("4h 9m 1s");
  await expect(bar.getByRole("button", { name: "继续", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: "暂停", exact: true })).toHaveCount(0);
  await page.waitForTimeout(1100);
  await expect(bar.locator('[data-goal-elapsed="true"]')).toHaveText("4h 9m 1s");

  await openMainView(page, "任务");
  const tasksBar = page.locator('[data-goal-bar="true"]:visible');
  await expect(tasksBar).toContainText("目标已停滞");
  await expect(tasksBar.locator('[data-goal-elapsed="true"]')).toHaveText("4h 9m 1s");
});
