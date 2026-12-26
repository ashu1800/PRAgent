import { expect, test } from "@playwright/test";

test("composer unified metrics capsule collapses groups in priority order as width changes", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const metrics = page.locator("[data-composer-metrics]");
  await expect(metrics).toBeVisible();

  const trigger = metrics.locator("button.pragent-metrics-trigger");
  const triggerBox = await trigger.boundingBox();
  const actionsBox = await page.locator(".pragent-composer-actions").boundingBox();
  expect(triggerBox).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  const triggerRight = triggerBox!.x + triggerBox!.width;
  expect(triggerRight).toBeLessThanOrEqual(actionsBox!.x);
  expect(actionsBox!.x - triggerRight).toBeLessThanOrEqual(20);
  const getRequiredWidths = () =>
    metrics.evaluate((element) => ({
      full: element.querySelector(".dsw-metrics-measure-full")!.getBoundingClientRect().width,
      compact: element.querySelector(".dsw-metrics-measure-compact")!.getBoundingClientRect().width,
    }));
  const setAvailableWidth = (width: number) =>
    metrics.evaluate((element, availableWidth) => {
      (element.querySelector(":scope > .flex") as HTMLElement).style.width = `${availableWidth}px`;
    }, width);

  const { full, compact } = await getRequiredWidths();
  await expect(metrics).toHaveAttribute("data-metrics-layout", "full");
  await expect(trigger.locator(".dsw-metric-tokens")).toBeVisible();
  await expect(trigger.locator(".dsw-metric-speed")).toBeVisible();
  await expect(trigger.locator(".dsw-metric-cache")).toBeVisible();
  await expect(trigger.locator(".pragent-ctx-chip")).toBeVisible();

  await setAvailableWidth((full + compact) / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "compact");
  await expect(trigger.locator(".dsw-metric-tokens")).toBeVisible();
  await expect(trigger.locator(".dsw-metric-speed")).toHaveCount(0);
  await expect(trigger.locator(".dsw-metric-cache")).toBeVisible();
  await expect(trigger.locator(".pragent-ctx-chip")).toBeVisible();

  await setAvailableWidth(compact / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "ctx");
  await expect(trigger.locator(".dsw-metric-tokens")).toHaveCount(0);
  await expect(trigger.locator(".dsw-metric-cache")).toHaveCount(0);
  await expect(trigger.locator(".pragent-ctx-chip")).toBeVisible();

  await setAvailableWidth((full + compact) / 2);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "compact");

  await setAvailableWidth(full + 16);
  await expect(metrics).toHaveAttribute("data-metrics-layout", "full");
  await expect(trigger.locator(".dsw-metric-speed")).toBeVisible();
});

test("运行时收起历史指标，上下文紧张时优先显示余量，恢复后还原", async ({ page }) => {
  await page.goto("/?scenario=session");
  const trigger = page.locator("button.pragent-metrics-trigger");
  await expect(trigger.locator(".dsw-metric-speed")).toBeVisible();
  const setState = await page.evaluateHandle(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore: store } = await import(path);
    const { current } = store.getState();
    return (ratio: number | null) => store.setState({
      runningSessionId: ratio == null ? null : current.sessionId,
      isRunning: ratio != null,
      current: ratio == null ? current : { ...current, contextStats: {
        ...current.contextStats, usageRatio: ratio, estimatedTokens: current.contextStats.contextWindow * ratio,
      } },
    });
  });
  await setState.evaluate((set) => set(0.2));
  await expect(trigger).toContainText("运行中");
  await expect(trigger.locator(".dsw-metric-speed, .dsw-metric-cache")).toHaveCount(0);
  await setState.evaluate((set) => set(0.9));
  await expect(trigger).toContainText("上下文剩余 10%");
  await expect(trigger.locator(".pragent-ctx-chip")).toHaveText("90%");
  await trigger.hover();
  await expect(page.getByRole("tooltip")).toContainText("平均缓存");
  await page.keyboard.press("Escape");
  await setState.evaluate((set) => set(null));
  await expect(trigger.locator(".dsw-metric-speed")).toBeVisible();
  await expect(trigger.locator(".dsw-metric-cache")).toBeVisible();
});

test("没有历史指标时仍提示高占用，窄屏保留可访问的剩余量", async ({ page }) => {
  await page.goto("/?scenario=session");
  const metrics = page.locator("[data-composer-metrics]");
  await expect(metrics).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore: store } = await import(path);
    const { current } = store.getState();
    store.setState({ current: { ...current, linearEntries: [], totalEntries: 0, contextStats: {
      ...current.contextStats, usageRatio: 0.95, estimatedTokens: current.contextStats.contextWindow * 0.95,
    } } });
  });
  const trigger = metrics.locator("button.pragent-metrics-trigger");
  await expect(trigger).toContainText("上下文剩余 5%");
  await expect(trigger.locator(".dsw-metric-tokens")).toHaveCount(0);
  await metrics.locator(":scope > .flex").evaluate((el) => { (el as HTMLElement).style.width = "60px"; });
  await expect(metrics).toHaveAttribute("data-metrics-layout", "ctx");
  await expect(trigger).toHaveAccessibleName("上下文已用 95% · 上下文剩余 5%");
});

test("typing dismisses an open metrics popover without moving focus", async ({ page }) => {
  await page.goto("/?scenario=session");
  const editor = page.locator("[data-composer-input]");
  await editor.fill("检查");
  await page.locator("[data-composer-metrics] button.pragent-metrics-trigger").hover();
  const popover = page.getByRole("tooltip").filter({ hasText: "上下文窗口" });
  await expect(popover).toBeVisible();
  await page.keyboard.type("abc");
  await expect(popover).toBeHidden();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText("检查abc");
});

test("metrics capsule aligns its top edge with neighboring composer controls", async ({ page }) => {
  await page.goto("/?scenario=session");
  const trigger = page.locator("[data-composer-metrics] button.pragent-metrics-trigger");
  await expect(trigger).toBeVisible();
  const alignment = await trigger.evaluate((element) => {
    const row = element.closest("[data-composer-metrics]")!.parentElement!;
    const neighbor = row.querySelector(".pragent-composer-pill")!;
    const a = element.getBoundingClientRect();
    const b = neighbor.getBoundingClientRect();
    return { topDelta: Math.abs(a.top - b.top), heightDelta: Math.abs(a.height - b.height) };
  });
  expect(alignment.topDelta).toBeLessThan(0.5);
  expect(alignment.heightDelta).toBeLessThan(0.5);
});

test("unified context popover shows test tube, session output speed, and cache/cost details without separate popovers", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  await page.locator("[data-composer-input]").waitFor();

  const trigger = page.locator("[data-composer-metrics] button.pragent-metrics-trigger");
  // 每次请求输出 320 个词元，总耗时 4.2 秒（包含首字等待 0.64 秒）。
  await expect(trigger.locator(".dsw-metric-speed")).toHaveText("76.2 词元/秒");
  await expect(trigger).toContainText("42.1K");
  await trigger.hover();

  const popovers = page.getByRole("tooltip");
  await expect(popovers).toHaveCount(1);
  const popover = popovers.first();
  await expect(popover).toContainText("上下文窗口");
  await expect(popover).toContainText("速率");
  await expect(popover.getByText("76.2 词元/秒", { exact: true })).toHaveCount(2);
  await expect(popover).toContainText("首字");
  await expect(popover).toContainText("缓存 · 单轮");
  await expect(popover).toContainText("缓存与费用");
  for (const [label, value] of [
    ["输入词元", "40.8K"],
    ["平均缓存", "88.24%"],
    ["输出词元", "1.3K"],
    ["累计词元", "42.1K"],
  ]) {
    await expect(popover.getByText(label, { exact: true }).locator("..")).toContainText(value);
  }
  await expect(popover).not.toContainText(/全轮次平均缓存|未缓存输入|缓存读取/);
  await expect(popover).toContainText("累计费用");
  await expect(popover.getByRole("button", { name: "立即压缩上下文" })).toHaveCount(0);
  const bottomGap = await popover.getByText("累计费用", { exact: true }).evaluate((label) =>
    label.closest('[role="tooltip"]')!.getBoundingClientRect().bottom - label.getBoundingClientRect().bottom
  );
  expect(bottomGap).toBeLessThan(24);
  await expect(popover.getByText("5h窗口")).toHaveCount(0);
  await expect(popover.getByText("周额度")).toHaveCount(0);
  await expect(popover.getByText("实体试管")).toHaveCount(0);
});

test("composer metrics follow the display language when switched to English", async ({ page }) => {
  await page.goto("/?scenario=session");
  const settings = page.getByRole("dialog", { name: /^(设置|Settings)$/ });
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "通用设置", exact: true }).click();
  await settings.getByRole("button", { name: "English", exact: true }).click();
  await settings.getByRole("button", { name: "Dismiss", exact: true }).click();

  const trigger = page.locator("[data-composer-metrics] button.pragent-metrics-trigger");
  await expect(trigger.locator(".dsw-metric-speed")).toHaveText("76.2 tok/s");
  await expect(trigger).toContainText("42.1K");
  await trigger.hover();
  const popover = page.getByRole("tooltip").filter({ hasText: "Cache & cost" });
  await expect(popover.getByText("76.2 tok/s", { exact: true })).toHaveCount(2);
  for (const label of ["Input tokens", "Average cache", "Output tokens", "Total tokens"]) {
    await expect(popover.getByText(label, { exact: true })).toBeVisible();
  }
});
