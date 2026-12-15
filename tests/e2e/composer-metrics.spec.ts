import { expect, test } from "@playwright/test";

test("composer metrics hide and restore groups in priority order as width changes", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const metrics = page.locator("[data-composer-metrics]");
  await expect(metrics).toBeVisible();

  const turns = metrics.locator(".dsw-metric-turns");
  const usage = metrics.locator(".dsw-metric-usage");
  const getRequiredWidths = () =>
    metrics.evaluate((element) => ({
      full: element.querySelector(".dsw-metrics-measure-full")!.getBoundingClientRect().width,
      usage: element.querySelector(".dsw-metrics-measure-usage")!.getBoundingClientRect().width,
    }));
  const setAvailableWidth = (width: number) =>
    metrics.evaluate((element, availableWidth) => {
      (element.querySelector(".flex.justify-center") as HTMLElement).style.width = `${availableWidth}px`;
    }, width);

  const { full, usage: usageWidth } = await getRequiredWidths();
  await expect(metrics).toHaveAttribute("data-metrics-layout", "full");
  await expect(turns).toBeVisible();
  await expect(usage).toBeVisible();

  await setAvailableWidth((full + usageWidth) / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "usage");
  await expect(turns).toBeHidden();
  await expect(usage).toBeVisible();

  await setAvailableWidth(usageWidth / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "none");
  await expect(usage).toBeHidden();
  await expect(metrics.locator(".dsw-metrics-cluster:visible")).toHaveCount(0);

  await setAvailableWidth((full + usageWidth) / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "usage");
  await expect(usage).toBeVisible();
  await expect(turns).toBeHidden();

  await setAvailableWidth(full);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "full");
  await expect(turns).toBeVisible();
  await expect(usage).toBeVisible();
});


test("current-turn popover keeps the session summary on deliberate lines", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await page.locator("[data-composer-input]").waitFor();

  const speed = page.locator(".dsw-metric-turns button").first();
  // 每次请求输出 320 个 token，生成耗时 3.56 秒（总用时 4.2 秒减去首字等待 0.64 秒）。
  await expect(speed).toContainText("89.9 tok/s");
  await speed.hover();
  const popover = page.getByRole("tooltip").filter({ hasText: "当前轮次" });
  await expect(popover).toBeVisible();

  const label = popover.getByText("会话总计", { exact: true });
  const calls = popover.getByText(/轮提问 \/ .* 次调用/);
  await expect(popover.getByText("平均速度", { exact: true })).toBeVisible();
  await expect(popover.getByText("89.9 tok/s", { exact: true })).toBeVisible();
  await expect(popover.getByText("上次输出速度")).toHaveCount(0);
  await expect(label).toBeVisible();
  await expect(calls).toBeVisible();

  const [labelBox, callsBox] = await Promise.all([
    label.boundingBox(),
    calls.boundingBox(),
  ]);
  expect(labelBox).not.toBeNull();
  expect(callsBox).not.toBeNull();
  // The label and counters share one row.
  expect(Math.abs(labelBox!.y - callsBox!.y)).toBeLessThan(4);
});
