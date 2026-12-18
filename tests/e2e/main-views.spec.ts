import { expect, test } from "@playwright/test";
import { openMainView as openView } from "./main-view-helpers";

test("the pinned session and six unique tool tabs preserve the chat draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("切换视图后保留的草稿");
  const tabs = page.locator("[data-titlebar-chrome]");
  await expect(tabs.getByRole("tablist", { name: "主视图标签" })).toBeVisible();
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await expect(tabs.getByRole("tab", { selected: true })).toHaveText("修复 formatDuration");
  await expect(tabs.getByRole("button", { name: /关闭.*标签/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /切换主视图/ })).toHaveCount(0);
  const add = page.getByRole("button", { name: "添加标签" });
  await expect(add).toHaveCSS("app-region", "no-drag");
  await expect(tabs.getByRole("tab").first()).toHaveCSS("app-region", "no-drag");
  const options = page.getByRole("listbox", { name: "添加标签" });

  const views = [
    ["文件", "#main-view-files"],
    ["变更", "#main-view-changes"],
    ["终端", "#main-view-terminal"],
    ["计划", "#main-view-plan"],
    ["任务", '[id="main-view-plugin:pragent.timeline:timeline"]'],
    ["插件", "#main-view-plugins"],
  ] as const;
  for (const [index, [label, selector]] of views.entries()) {
    await add.click();
    await expect(add).toHaveAttribute("aria-controls", "main-view-options");
    await expect(options).toHaveCSS("app-region", "no-drag");
    await expect(options.getByRole("option")).toHaveCount(views.length - index);
    await expect(options.getByRole("option", { name: "对话" })).toHaveCount(0);
    await options.getByRole("option", { name: label, exact: true }).click();
    await expect(tabs.getByRole("tab").last()).toHaveAccessibleName(label);
    await expect(tabs.getByRole("tab", { selected: true })).toHaveAccessibleName(label);
    await expect(page.locator(selector)).toBeVisible();
    await expect(composer).toBeHidden();
  }
  await expect(add).toBeDisabled();
  await page.setViewportSize({ width: 820, height: 580 });
  await expect(tabs.getByRole("tab").first()).toBeInViewport({ ratio: 1 });
  await expect(tabs.getByRole("tab").last()).toBeInViewport({ ratio: 1 });
  await expect(add).toBeInViewport({ ratio: 1 });
  await tabs.getByRole("button", { name: "会话菜单" }).click();
  await expect(tabs.getByRole("menuitem", { name: "重命名" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tabs.getByRole("tab", { selected: true })).toHaveAccessibleName("插件");
  await openView(page, "对话");
  await expect(composer).toBeVisible();
  await expect.poll(() => composer.evaluate((element) => element.textContent)).toBe("切换视图后保留的草稿");
  await expect(page.locator(".pragent-wb-tab, [id^='wb-panel-']")).toHaveCount(0);
});

test("compact titlebar keeps the active tab, window controls and add menu reachable", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  const add = bar.getByRole("button", { name: "添加标签" });
  for (const name of ["文件", "变更", "计划", "插件"]) await openView(page, name);
  for (const width of [820, 600, 480, 360]) {
    await page.setViewportSize({ width, height: 300 });
    const selected = bar.locator(".pragent-tool-tabs [data-active]");
    await expect(selected).toBeInViewport({ ratio: 1 });
    await expect(bar.locator("#main-tab-chat")).toBeInViewport({ ratio: 1 });
    await expect(bar.getByRole("button", { name: "关闭", exact: true })).toBeInViewport({ ratio: 1 });
    const chat = (await bar.locator("#main-tab-chat").boundingBox())!;
    const tool = (await selected.boundingBox())!;
    expect(chat.x + chat.width).toBeLessThanOrEqual(tool.x);
    expect(tool.x + tool.width).toBeLessThanOrEqual((await add.boundingBox())!.x);
    await add.click();
    const options = bar.getByRole("listbox");
    await options.press("End");
    await expect(options.getByRole("option", { selected: true })).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(add).toBeFocused();
  }
});

test("title and recent session menus return keyboard focus one level at a time", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 290 });
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  const title = bar.getByRole("button", { name: "会话菜单" });
  await title.press("ArrowDown");
  const items = bar.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(title).toBeFocused();
  const recent = bar.getByRole("button", { name: "最近会话" });
  await recent.press("Enter");
  await expect(bar.getByRole("menu")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(recent).toBeFocused();
});

test("closing a tool selects its right then left neighbor without closing the session", async ({ page }) => {
  await page.goto("/?scenario=session");
  const tabs = page.locator("[data-titlebar-chrome]");
  const selected = tabs.getByRole("tab", { selected: true });
  for (const name of ["文件", "任务", "计划", "插件", "任务"]) await openView(page, name);
  await expect(tabs.getByRole("tab")).toHaveCount(5);
  await tabs.getByRole("button", { name: "关闭任务标签" }).click();
  await expect(selected).toHaveAccessibleName("计划");
  await tabs.getByRole("button", { name: "关闭插件标签" }).click();
  await expect(selected).toHaveAccessibleName("计划");
  await tabs.getByRole("button", { name: "关闭计划标签" }).click();
  await expect(selected).toHaveAccessibleName("文件");
  await openView(page, "任务");
  await expect(tabs.getByRole("tab").last()).toHaveAccessibleName("任务");
  await selected.press("Delete");
  await expect(selected).toHaveAccessibleName("文件");
  await selected.press("Delete");
  await expect(selected).toHaveText("修复 formatDuration");
  await selected.press("Delete");
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await expect(page.locator("#main-view-chat")).toBeVisible();
});

test("tool tab order follows the session but not a reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  const tabs = page.locator("[data-titlebar-chrome]").getByRole("tab");
  const sidebar = page.locator("aside").first();
  for (const name of ["文件", "任务", "计划"]) await openView(page, name);
  await tabs.nth(3).dragTo(tabs.nth(1));
  const order = ["修复 formatDuration", "计划", "文件", "任务"];
  await expect(tabs).toHaveText(order);
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(tabs).toHaveText(["重构侧边栏分组"]);
  await openView(page, "计划");
  await openView(page, "对话");
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).click();
  await expect(tabs).toHaveText(order);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#main-view-plan")).toBeAttached();
  await expect(page.locator("#main-view-plan")).toBeHidden();
  await page.reload();
  await expect(tabs).toHaveText(["修复 formatDuration"]);
});

test("switching tools by shortcut dismisses the add menu without reopening it on close", async ({ page }) => {
  await page.goto("/?scenario=session");
  const add = page.getByRole("button", { name: "添加标签" });
  const options = page.getByRole("listbox", { name: "添加标签" });
  for (const highlightChanges of [false, true]) {
    await add.click();
    if (highlightChanges) await options.press("ArrowDown");
    await page.keyboard.press("Control+Shift+D");
    await expect(page.locator("#main-tab-changes")).toHaveAttribute("aria-selected", "true");
    await expect(options).toBeHidden();
    await page.getByRole("button", { name: "关闭变更标签" }).click();
    await expect(page.locator("#main-tab-chat")).toHaveAttribute("aria-selected", "true");
    await expect(options).toBeHidden();
  }
});

test("keyboard navigation and recent tools stay session-scoped", async ({ page }) => {
  await page.goto("/?scenario=session");
  const add = page.getByRole("button", { name: "添加标签" });
  await add.focus();
  await page.keyboard.press("ArrowDown");
  const options = page.getByRole("listbox", { name: "添加标签" });
  await expect(options).toBeVisible();
  await page.keyboard.press("ArrowUp");
  await expect(options).toHaveAttribute("aria-activedescendant", "main-option-plugins");
  await page.keyboard.press("Enter");
  await expect(page.locator("#main-view-plugins")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-plugins")).toBeVisible();

  await openView(page, "变更");
  await page.locator("#main-tab-changes").press("Shift+ArrowLeft");
  const tabs = page.locator("[data-titlebar-chrome]").getByRole("tab");
  await expect(tabs.nth(1)).toHaveAccessibleName("变更");
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#main-tab-plugins")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  const sidebar = page.locator("aside").first();
  const otherSession = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await otherSession.click();
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.keyboard.press("Control+Backslash");
  await expect(page.locator("#main-view-files")).toBeVisible();
});

test("fallback code preview stacks long files vertically instead of hiding lines off-screen", async ({ page }) => {
  const lines = Array.from({ length: 520 }, (_, i) => `line ${String(i).padStart(3, "0")} ${"x".repeat(190)}`);
  await page.goto("/?scenario=session");
  await page.waitForSelector("[data-composer-input]");
  await page.evaluate((content) => {
    const internals = (window as unknown as { __TAURI_INTERNALS__: { invoke: (...args: unknown[]) => unknown } }).__TAURI_INTERNALS__;
    const prev = internals.invoke;
    internals.invoke = (cmd: unknown, args: unknown, opts: unknown) =>
      cmd === "workspace_read_file_preview"
        ? { relPath: "src/lib/format.ts", kind: "text", content, size: content.length, truncated: false, revision: "src-1" }
        : prev.call(internals, cmd, args, opts);
  }, lines.join("\n"));
  await openView(page, "文件");
  const files = page.locator("#main-view-files");
  await files.getByRole("textbox", { name: "过滤文件名..." }).fill("format.ts");
  await files.getByRole("button", { name: "format.ts", exact: true }).click();
  const preview = page.getByTestId("files-preview-pane");
  await expect(preview.locator(".pragent-code-lines pre.shiki")).toHaveCount(0);
  const lineSpans = preview.locator(".pragent-code-lines code > .line");
  await expect(lineSpans).toHaveCount(520);
  const tops = await lineSpans.evaluateAll((els) =>
    els.slice(0, 3).map((el) => el.getBoundingClientRect().top)
  );
  expect(tops[1] - tops[0]).toBeGreaterThanOrEqual(16);
  expect(tops[2] - tops[1]).toBeGreaterThanOrEqual(16);
});

test("files and changes prioritize content at the minimum window size", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 580 });
  await page.goto("/?scenario=session&git=review&jobs=sample&subagents=running");
  const activities = page.getByRole("group", { name: "后台活动" });
  await expect(activities.getByRole("button")).toHaveCount(4);
  const process = activities.getByRole("button", { name: /pnpm test --watch/ });
  await process.click();
  const details = page.getByRole("dialog", { name: /pnpm test --watch/ });
  await expect(details).toBeVisible();
  expect((await details.boundingBox())!.x).toBeGreaterThanOrEqual((await page.locator("#main-view-chat").boundingBox())!.x);
  await openView(page, "文件");
  await expect(activities).toBeHidden();
  await expect(details).toBeHidden();
  const spacer = page.locator("[data-titlebar-spacer]");
  expect(await spacer.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(32);
  const files = page.locator("#main-view-files");
  await files.getByRole("textbox", { name: "过滤文件名..." }).fill("format.ts");
  await files.getByRole("button", { name: "format.ts", exact: true }).click();

  const tree = page.getByTestId("files-tree-pane");
  const preview = page.getByTestId("files-preview-pane");
  await expect(tree).toBeHidden();
  await expect(preview).toBeVisible();
  await preview.getByRole("button", { name: "目录" }).click();
  await expect(tree).toBeVisible();
  await preview.getByRole("button", { name: "目录" }).click();
  await expect(tree).toBeHidden();

  await openView(page, "变更");
  const changes = page.locator("#main-view-changes");
  const changesList = page.getByTestId("changes-file-list");
  const diff = page.getByTestId("changes-diff-pane");
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();
  await changes.getByRole("button", { name: "文件列表" }).click();
  await expect(changesList).toBeVisible();
  await changesList.getByRole("button", { name: /format\.ts/ }).click();
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();
});
