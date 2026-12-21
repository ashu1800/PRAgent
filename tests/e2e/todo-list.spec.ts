import { expect, test, type Page } from "@playwright/test";

const disableTimelinePlugin = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem(
      "pragent-builtin-plugin-state",
      JSON.stringify({ "pragent.timeline": false })
    );
  });

const composer = (page: Page) => page.locator("[data-composer-input]");

const waitForRunToFinish = async (page: Page) => {
  await expect(page.locator('.pragent-composer-shell[data-running="true"]')).toHaveCount(0);
};

test("shows the built-in todo dock above the composer when Timeline is disabled", async ({
  page,
}) => {
  await disableTimelinePlugin(page);
  await page.goto("/?scenario=session&todo=sample");

  const dock = page.locator('[data-todo-dock="true"]');
  await expect(dock).toBeVisible();
  await expect(dock).toHaveAttribute("data-todo-progress", "1/3");
  await expect(dock).toContainText("待办清单");
  await expect(dock).toContainText("1/3");
  await expect(dock).toContainText("实现内置 todoList 停靠条与工具卡片");
  await expect(dock.locator('[data-todo-details="true"]')).toHaveCount(0);
  await expect(page.locator('[data-plugin-panel="dock"]')).toHaveCount(0);

  await dock.getByRole("button", { name: "展开待办清单", exact: true }).click();
  await expect(dock).toHaveAttribute("data-todo-expanded", "true");
  await expect(dock.getByRole("button", { name: "收起待办清单", exact: true })).toBeVisible();

  const checklist = dock.locator('[data-todo-details="true"] [data-todo-checklist="true"]');
  await expect(checklist).toBeVisible();
  const items = checklist.locator("li");
  await expect(items).toHaveCount(3);
  await expect(dock.getByRole("button", { name: "定位当前项" })).toHaveCount(0);
  await expect(items.nth(0)).toHaveAttribute("data-todo-status", "completed");
  await expect(items.nth(0)).toContainText("梳理现有对话与停靠条布局");
  await expect(items.nth(1)).toHaveAttribute("data-todo-status", "in_progress");
  await expect(items.nth(1)).toContainText("实现内置 todoList 停靠条与工具卡片");
  await expect(items.nth(1)).toContainText("进行中");
  await expect(items.nth(2)).toHaveAttribute("data-todo-status", "pending");
  await expect(items.nth(2)).toContainText("补充测试并运行验证");

  const geometry = await page.evaluate(() => {
    const dockEl = document.querySelector<HTMLElement>('[data-todo-dock="true"]');
    const tray = document.querySelector<HTMLElement>('[data-composer-context-tray="true"]');
    const shell = document.querySelector<HTMLElement>(".pragent-composer-shell");
    const box = document.querySelector<HTMLElement>('[data-composer-box="true"]');
    if (!dockEl || !tray || !shell || !box) return null;
    const dockRect = dockEl.getBoundingClientRect();
    const trayRect = tray.getBoundingClientRect();
    const shellRect = shell.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    return {
      insideTray: tray.contains(dockEl),
      dockBottom: dockRect.bottom,
      trayBottom: trayRect.bottom,
      trayTop: trayRect.top,
      shellTop: shellRect.top,
      boxTop: boxRect.top,
      widthDelta: Math.abs(trayRect.width - shellRect.width),
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.insideTray).toBe(true);
  expect(geometry!.dockBottom).toBeLessThanOrEqual(geometry!.trayBottom + 1);
  expect(geometry!.trayBottom).toBeLessThanOrEqual(geometry!.boxTop + 1);
  expect(geometry!.widthDelta).toBeLessThanOrEqual(3);

  await dock.getByRole("button", { name: "收起待办清单", exact: true }).click();
  await expect(dock).toHaveAttribute("data-todo-expanded", "false");
  await expect(dock.locator('[data-todo-details="true"]')).toHaveCount(0);
});

test("长清单只滚动明细，展开时定位当前项，更新时保留手动浏览位置", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await disableTimelinePlugin(page);
  await page.goto("/?scenario=session&todo=sample");
  const dock = page.locator("[data-todo-dock]");
  await expect(dock).toBeVisible();
  const updateTodos = (completed: number) => page.evaluate(async (done) => {
    const url = performance.getEntriesByType("resource").find(
      (entry) => new URL(entry.name).pathname === "/src/stores/useSessionStore.ts"
    )!.name;
    const { useSessionStore } = await import(url);
    const { current } = useSessionStore.getState();
    const todoList = Array.from({ length: 50 }, (_, i) => ({
      id: `step-${i + 1}`,
      content: i === 49 ? `检查 ${"long_path_".repeat(30)}` : `验证第 ${i + 1} 项变更`,
      status: i < done ? "completed" : i === done ? "in_progress" : "pending",
    }));
    useSessionStore.setState({ current: { ...current, todoList } });
  }, completed);
  await updateTodos(34);
  await expect(dock).toHaveAttribute("data-todo-progress", "34/50");
  const toggle = dock.getByRole("button", { name: /^(展开|收起)待办清单$/ });
  await toggle.click();
  const details = dock.locator("[data-todo-details]");
  const items = details.getByRole("listitem");
  await expect(items).toHaveCount(50);
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(items.nth(34)).toBeInViewport({ ratio: 1 });
  await expect(details).toHaveCSS("overscroll-behavior-y", "contain");
  await expect(items.first()).not.toBeInViewport();
  await expect(composer(page)).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 960, height: 540 });
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(composer(page)).toBeInViewport({ ratio: 1 });
  expect(await details.evaluate((el) => el.clientHeight)).toBeLessThanOrEqual(540 / 4);
  expect(await details.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await details.press("Home");
  await expect(details).toHaveAttribute("data-scroll-up", "false");
  await expect(items.first()).toBeInViewport({ ratio: 1 });
  await updateTodos(40);
  await expect(dock).toHaveAttribute("data-todo-progress", "40/50");
  await expect(items.first()).toBeInViewport({ ratio: 1 });
  await dock.getByRole("button", { name: "定位当前项" }).click();
  await expect(items.nth(40)).toBeInViewport({ ratio: 1 });
  await details.press("End");
  await expect(details).toHaveAttribute("data-scroll-down", "false");
  await expect(items.last()).toBeInViewport();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await details.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(toggle).toBeFocused();
});

test("hides the todo dock while Timeline is enabled and restores it after disabling", async ({
  page,
}) => {
  const settings = page.getByRole("dialog", { name: "设置" });
  const openPlugins = async () => {
    await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
    await settings.getByRole("button", { name: "插件", exact: true }).click();
  };

  await page.goto("/?scenario=session&todo=sample");
  const dock = page.locator('[data-todo-dock="true"]');
  await expect(dock).toHaveCount(0);

  await openPlugins();
  await settings.getByRole("switch", { name: "停用插件 时间线" }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(dock).toBeVisible();
  await expect(dock).toHaveAttribute("data-todo-progress", "1/3");

  await openPlugins();
  await settings.getByRole("switch", { name: "启用插件 时间线" }).click();
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
  await expect(dock).toHaveCount(0);
});

test("renders the todo_write tool card as a read-only checklist", async ({ page }) => {
  await page.goto("/?scenario=session&todo=sample");

  await page.getByRole("button", { name: /已完成，用时/ }).first().click();
  const rowButton = page.getByRole("button", { name: "已更新待办清单", exact: true });
  await expect(rowButton).toBeVisible();
  await expect(page.getByText("1/3 项已完成")).toBeVisible();
  await rowButton.click();

  const card = page.locator('[data-todo-tool-card="true"]');
  await expect(card).toBeVisible();
  const items = card.locator('[data-todo-checklist="true"] li');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toHaveAttribute("data-todo-status", "completed");
  await expect(items.nth(1)).toHaveAttribute("data-todo-status", "in_progress");
  await expect(items.nth(2)).toHaveAttribute("data-todo-status", "pending");
  await expect(card).toContainText("实现内置 todoList 停靠条与工具卡片");
});

test("updates the todo dock live from tool events and hides it after an empty update", async ({
  page,
}) => {
  await disableTimelinePlugin(page);
  await page.goto("/?scenario=session");

  const dock = page.locator('[data-todo-dock="true"]');
  await expect(dock).toHaveCount(0);

  await composer(page).fill("测试待办清单");
  await composer(page).press("Enter");
  await expect(dock).toBeVisible();
  await expect(dock).toHaveAttribute("data-todo-progress", "1/3");
  await expect(dock).toContainText("实现内置 todoList 停靠条与工具卡片");
  await waitForRunToFinish(page);

  await composer(page).fill("清空待办清单");
  await composer(page).press("Enter");
  await expect(dock).toHaveCount(0);
  await waitForRunToFinish(page);
});

test("hides the todo dock after all items complete and restores it for new work", async ({
  page,
}) => {
  await disableTimelinePlugin(page);
  await page.goto("/?scenario=session");

  const dock = page.locator('[data-todo-dock="true"]');
  await expect(dock).toHaveCount(0);

  await composer(page).fill("测试待办清单");
  await composer(page).press("Enter");
  await expect(dock).toHaveAttribute("data-todo-progress", "1/3");
  await waitForRunToFinish(page);

  await composer(page).fill("完成待办清单");
  await composer(page).press("Enter");
  await expect(dock).toHaveAttribute("data-todo-progress", "3/3");
  await expect(dock).toContainText("全部完成");
  await expect(dock).toHaveCount(0, { timeout: 3_000 });
  await waitForRunToFinish(page);

  await composer(page).fill("测试待办清单");
  await composer(page).press("Enter");
  await expect(dock).toBeVisible();
  await expect(dock).toHaveAttribute("data-todo-progress", "1/3");
  await waitForRunToFinish(page);
});
