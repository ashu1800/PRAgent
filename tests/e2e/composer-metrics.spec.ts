import { expect, test } from "@playwright/test";

test("current-turn popover keeps the session summary on deliberate lines", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await page.locator("[data-composer-input]").waitFor();

  await page.locator(".dsw-metric-group button").first().hover();
  const popover = page.getByRole("tooltip").filter({ hasText: "当前轮次" });
  await expect(popover).toBeVisible();

  const label = popover.getByText("会话总计", { exact: true });
  const calls = popover.getByText(/轮提问 \/ .* 次调用/);
  const average = popover.getByText(/^平均速度 .+ tok\/s$/);
  await expect(label).toBeVisible();
  await expect(calls).toBeVisible();
  await expect(average).toBeVisible();

  const [labelBox, callsBox, averageBox] = await Promise.all([
    label.boundingBox(),
    calls.boundingBox(),
    average.boundingBox(),
  ]);
  expect(labelBox).not.toBeNull();
  expect(callsBox).not.toBeNull();
  expect(averageBox).not.toBeNull();
  // The label and counters share one row; the average gets its own row below.
  expect(Math.abs(labelBox!.y - callsBox!.y)).toBeLessThan(4);
  expect(averageBox!.y).toBeGreaterThan(callsBox!.y + 10);
});
