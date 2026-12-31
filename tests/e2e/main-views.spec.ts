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
  const pillStyle = (name: string) =>
    page.getByRole("button", { name, exact: true }).evaluate((el) => {
      const style = getComputedStyle(el);
      return [
        style.width,
        style.height,
        style.borderRadius,
        style.borderTopWidth,
        style.borderTopColor,
        style.backgroundColor,
        style.boxShadow,
      ];
    });
  const composerPlus = await pillStyle("快捷输入与模式");
  expect(await pillStyle("添加标签")).toEqual(composerPlus);
  const chatTab = tabs.locator(".pragent-main-tab.pragent-chat-tab");
  const modelTrigger = page.getByRole("button", { name: /Mock Sonnet/ }).first();
  await expect.poll(async () => {
    const [tabRadius, modelRadius] = await Promise.all([
      chatTab.evaluate((el) => getComputedStyle(el).borderRadius),
      modelTrigger.evaluate((el) => getComputedStyle(el).borderRadius),
    ]);
    return tabRadius === modelRadius;
  }).toBe(true);
  await expect(chatTab.locator('[aria-selected="true"] > svg')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const options = page.getByRole("listbox", { name: "添加标签" });

  const views = [
    ["文件", "#main-view-files"],
    ["变更", "#main-view-changes"],
    ["终端", "#main-view-terminal"],
    ["计划", "#main-view-plan"],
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
  await expect(tabs.getByRole("button", { name: "会话菜单" })).toHaveCount(0);
  await expect(tabs.getByRole("tab", { selected: true })).toHaveAccessibleName("插件");
  await openView(page, "对话");
  await expect(composer).toBeVisible();
  await expect.poll(() => composer.evaluate((element) => element.textContent)).toBe("切换视图后保留的草稿");
  await expect(page.locator(".pragent-wb-tab, [id^='wb-panel-']")).toHaveCount(0);
});

for (const theme of ["dark", "light"]) {
  test(`session title loses its shimmer on window blur and restores it on focus (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    const tab = page.locator(".pragent-chat-tab[data-active]");
    const label = tab.locator(".pragent-chat-tab-label");
    await tab.hover();
    await expect(label).toHaveCSS("background-clip", "text");

    await page.evaluate(() => document.documentElement.setAttribute("data-window-blur", "true"));
    await expect(label).toHaveCSS("background-image", "none");
    await expect(label).toHaveCSS("animation-name", "none");
    await expect(label).toHaveCSS("-webkit-text-fill-color", await label.evaluate((el) => getComputedStyle(el).color));

    await page.evaluate(() => document.documentElement.removeAttribute("data-window-blur"));
    await expect(label).toHaveCSS("background-image", /linear-gradient/);
    await expect(label).toHaveCSS("background-clip", "text");
  });
}

test("session tab omits the dropdown button and menu", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  await expect(bar.getByRole("button", { name: "会话菜单" })).toHaveCount(0);
  await expect(bar.locator(".pragent-session-menu-btn")).toHaveCount(0);
  await expect(bar.getByRole("menu")).toHaveCount(0);
  await expect(bar.locator(".pragent-main-tab.pragent-chat-tab")).toBeVisible();
});

test("compact titlebar keeps the active tab, window controls and add menu reachable", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  const add = bar.getByRole("button", { name: "添加标签" });
  for (const name of ["文件", "变更", "计划", "插件"]) await openView(page, name);
  for (const width of [820, 980, 600, 480, 360]) {
    await page.setViewportSize({ width, height: 300 });
    const selected = bar.locator(".pragent-tool-tabs [data-active]");
    await expect(selected).toBeInViewport({ ratio: 1 });
    // 缩放后，滚动区两端都不能只剩相邻工具标签的半截标题或关闭按钮。
    await expect.poll(() => bar.locator(".pragent-tool-tabs").evaluate((strip) => {
      const box = strip.getBoundingClientRect();
      const inset = parseFloat(getComputedStyle(strip).paddingLeft);
      const left = box.left + inset;
      const right = box.right - inset;
      return Array.from(strip.children).every((tab) => {
        const rect = tab.getBoundingClientRect();
        return rect.right <= left + 1 || rect.left >= right - 1 ||
          (rect.left >= left - 1 && rect.right <= right + 1);
      });
    })).toBe(true);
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

test("session titles show in-app tooltips on hover and keyboard focus", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-11-27T02:00:30Z"));
  await page.goto("/?scenario=session&theme=light");
  const row = page.locator("[data-session-row][data-active]");
  const session = row.locator("button").first();
  const tooltip = page.getByRole("tooltip");

  await session.getByText("修复 formatDuration", { exact: true }).hover();
  await expect(tooltip).toHaveText("修复 formatDuration · 刚刚");
  await expect(session).toHaveAccessibleDescription("修复 formatDuration · 刚刚");
  await expect(row).not.toHaveAttribute("title");
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);

  await page.getByRole("tab", { name: "修复 formatDuration", exact: true }).focus();
  await expect(tooltip).toHaveText("修复 formatDuration");
  await page.keyboard.press("Escape");
  await expect(tooltip).toHaveCount(0);
});

test("recent session menu returns keyboard focus one level at a time", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 290 });
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  await expect(bar.getByRole("button", { name: "会话菜单" })).toHaveCount(0);
  const chatBox = (await bar.locator(".pragent-main-tab.pragent-chat-tab").boundingBox())!;
  const addBox = (await bar.getByRole("button", { name: "添加标签" }).boundingBox())!;
  expect(chatBox.x + chatBox.width).toBeLessThanOrEqual(addBox.x);
  const recent = bar.getByRole("button", { name: "最近会话" });
  await recent.press("Enter");
  await expect(bar.getByRole("menu")).toBeInViewport({ ratio: 1 });
  const items = bar.getByRole("menuitem");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(recent).toBeFocused();
});

test("closing a tool selects its right then left neighbor without closing the session", async ({ page }) => {
  await page.goto("/?scenario=session");
  const tabs = page.locator("[data-titlebar-chrome]");
  const selected = tabs.getByRole("tab", { selected: true });
  for (const name of ["文件", "变更", "计划", "插件", "变更"]) await openView(page, name);
  await expect(tabs.getByRole("tab")).toHaveCount(5);
  await tabs.getByRole("button", { name: "关闭变更标签" }).click();
  await expect(selected).toHaveAccessibleName("计划");
  await tabs.getByRole("button", { name: "关闭插件标签" }).click();
  await expect(selected).toHaveAccessibleName("计划");
  await tabs.getByRole("button", { name: "关闭计划标签" }).click();
  await expect(selected).toHaveAccessibleName("文件");
  await openView(page, "变更");
  await expect(tabs.getByRole("tab").last()).toHaveAccessibleName("变更");
  await selected.press("Delete");
  await expect(selected).toHaveAccessibleName("文件");
  await selected.press("Delete");
  await expect(selected).toHaveText("修复 formatDuration");
  await selected.press("Delete");
  await expect(tabs.getByRole("tab")).toHaveCount(1);
  await expect(page.locator("#main-view-chat")).toBeVisible();
});

test("chat tab keeps a divider before the first tool tab", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  for (const name of ["文件", "终端"]) await openView(page, name);
  const chatTab = bar.locator(".pragent-main-tab.pragent-chat-tab");
  const divider = () =>
    chatTab.evaluate((el) => {
      const style = getComputedStyle(el, "::after");
      return { content: style.content, width: style.width, height: style.height };
    });
  await expect.poll(divider).toEqual({ content: '""', width: "1px", height: "16px" });
  await bar.getByRole("tab", { name: "文件", exact: true }).hover();
  await expect.poll(async () => (await divider()).content).toBe("none");
  await bar.locator("#main-tab-chat").click();
  await expect.poll(async () => (await divider()).content).toBe("none");
});

test("session tab keeps its width when a tool tab is added or closed", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  const chatTab = bar.locator(".pragent-main-tab.pragent-chat-tab");
  const initial = (await chatTab.boundingBox())!.width;

  await openView(page, "文件");
  await expect.poll(async () => Math.abs((await chatTab.boundingBox())!.width - initial)).toBeLessThanOrEqual(0.5);

  await bar.getByRole("button", { name: "关闭文件标签" }).click();
  await expect.poll(async () => Math.abs((await chatTab.boundingBox())!.width - initial)).toBeLessThanOrEqual(0.5);
});

test("tool tabs fit their titles instead of keeping a fixed width", async ({ page }) => {
  await page.goto("/?scenario=session");
  const bar = page.locator("[data-titlebar-chrome]");
  for (const name of ["文件", "变更"]) await openView(page, name);
  const tabs = bar.locator(".pragent-tool-tabs > .pragent-main-tab");
  await expect(tabs).toHaveCount(2);
  for (const width of await tabs.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width))) {
    expect(width).toBeGreaterThanOrEqual(95.5);
    expect(width).toBeLessThan(110);
  }

  const settings = page.getByRole("dialog");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  await settings.getByRole("button", { name: "通用设置", exact: true }).click();
  await settings.getByRole("button", { name: "English", exact: true }).click();
  await settings.getByRole("button", { name: "Dismiss", exact: true }).click();
  await openView(page, "Terminal");
  const layout = await tabs.evaluateAll((els) =>
    Object.fromEntries(
      els.map((el) => [
        el.querySelector<HTMLElement>('[role="tab"]')!.getAttribute("aria-label")!,
        el.getBoundingClientRect().width,
      ])
    )
  );
  expect(layout.Terminal).toBeGreaterThan(layout.Files + 10);
  expect(layout.Terminal).toBeLessThan(150);
});

test("tool tab order follows the session but not a reload", async ({ page }) => {
  await page.goto("/?scenario=session");
  const tabs = page.locator("[data-titlebar-chrome]").getByRole("tab");
  const sidebar = page.locator("aside").first();
  for (const name of ["文件", "变更", "计划"]) await openView(page, name);
  await tabs.nth(3).dragTo(tabs.nth(1));
  const order = ["修复 formatDuration", "计划", "文件", "变更"];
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

test("lazy folders share pending reads, retry errors and ignore stale children after refresh", async ({ page }) => {
  await page.goto("/?scenario=session&lineLinks");
  await openView(page, "文件");
  const tree = page.getByTestId("files-tree-pane");
  const button = (name: string) => tree.getByRole("button", { name, exact: true });
  const reads = await page.evaluateHandle(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: { relPath?: string }, opts: unknown) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke.bind(ipc);
    const waiting: ReturnType<typeof Promise.withResolvers<unknown>>[] = [];
    ipc.invoke = async (cmd, args, opts) => {
      if (cmd !== "workspace_list_tree") return invoke(cmd, args, opts);
      if (!args.relPath) return [{ name: "src", relPath: "src", isDir: true, children: [
        { name: "lib", relPath: "src/lib", isDir: true, children: null },
        { name: "docs", relPath: "src/docs", isDir: true },
      ] }];
      const pending = Promise.withResolvers<unknown>();
      waiting.push(pending);
      return pending.promise;
    };
    return waiting;
  });
  const count = () => reads.evaluate((pending) => pending.length);
  await button("刷新文件树").click();
  await button("src").click();
  const docs = button("docs");
  await docs.click();
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  await docs.click();
  await docs.click();
  await expect(docs).toHaveAttribute("aria-busy", "true");
  expect(await count()).toBe(1);
  await reads.evaluate(([first]) => first.reject(new Error("暂时无法读取 docs")));
  await expect(docs).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("alert")).toContainText("暂时无法读取 docs");
  await docs.click();
  await expect.poll(count).toBe(2);
  await button("刷新文件树").click();
  await expect.poll(count).toBe(3);
  await reads.evaluate((pending) => pending[2].resolve([{ name: "new.md", relPath: "src/docs/new.md", isDir: false }]));
  await expect(button("new.md")).toBeVisible();
  await reads.evaluate(async (pending) => {
    pending[1].resolve([{ name: "old.md", relPath: "src/docs/old.md", isDir: false }]);
    await new Promise(requestAnimationFrame);
  });
  await expect(button("old.md")).toHaveCount(0);
  await expect(button("new.md")).toBeVisible();
  await button("刷新文件树").click();
  await expect.poll(count).toBe(4);
  await reads.evaluate((pending) => pending[3].resolve([]));
  await expect(docs).not.toHaveAttribute("aria-busy", "true");
  await expect(button("new.md")).toHaveCount(0);
  await docs.click();
  await docs.click();
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  expect(await count()).toBe(4);

  // 原生端以 null 表示未读子目录。从聊天定位时没有目录点击事件。
  await openView(page, "对话");
  await page.keyboard.press("Control+o");
  await page.getByRole("link", { name: "查看第 2–3 行" }).click();
  await expect.poll(count).toBe(5);
  await reads.evaluate((pending) => pending[4].resolve([{ name: "format.ts", relPath: "src/lib/format.ts", isDir: false }]));
  await expect(button("format.ts")).toHaveAttribute("aria-current", "true");
  await expect(button("format.ts")).toBeInViewport();
});

test("clearing a file filter keeps the preview selected and its ancestors open", async ({ page }) => {
  await page.goto("/?scenario=session");
  await openView(page, "文件");
  const tree = page.getByTestId("files-tree-pane");
  const filter = tree.getByRole("textbox");
  const folder = (name: string) => tree.getByRole("button", { name, exact: true });
  await folder("tests").click();
  await filter.fill("format.ts");
  const file = folder("format.ts");
  await file.click();
  await expect(page.getByTestId("files-preview-pane").getByRole("region", { name: "src/lib/format.ts" })).toBeVisible();
  await tree.getByRole("button", { name: "清除搜索" }).click();
  await expect(filter).toBeFocused();
  await expect(file).toHaveAttribute("aria-current", "true");
  await expect(file).toBeInViewport({ ratio: 1 });
  await expect(folder("tests")).toHaveAttribute("aria-expanded", "true");
  await folder("lib").click();
  await expect(file).toBeHidden();
  await filter.fill("format.ts");
  await file.click();
  await filter.fill("");
  await expect(file).toBeInViewport({ ratio: 1 });
});

test("returns to the same source position unless the content or destination changes", async ({ page }) => {
  await page.goto("/?scenario=session&git=review&lineLinks=long");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const source = await page.evaluateHandle(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke: (cmd: string, args: { path?: string }, opts: unknown) => Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const invoke = ipc.invoke.bind(ipc);
    const data = { content: Array.from({ length: 280 }, (_, i) =>
      `export const sample${i + 1} = formatDuration(${i * 12600}); // ${"duration output ".repeat(8)}`
    ).join("\n") };
    ipc.invoke = async (cmd, args, opts) => cmd === "workspace_read_file_preview" && args.path === "src/lib/format.ts"
      ? { relPath: args.path, kind: "text", content: data.content, size: data.content.length, truncated: false }
      : invoke(cmd, args, opts);
    return data;
  });

  await openView(page, "变更");
  const changes = page.locator("#main-view-changes");
  await changes.getByRole("button", { name: /^src\/lib\/format\.ts/ }).click();
  const openSource = changes.getByRole("button", { name: "在文件视图中打开" });
  await openSource.click();
  const files = page.locator("#main-view-files");
  const tree = files.getByTestId("files-tree-pane");
  const format = tree.getByRole("button", { name: "format.ts", exact: true });
  const main = tree.getByRole("button", { name: "main.ts", exact: true });
  const code = files.getByRole("region", { name: "src/lib/format.ts", exact: true });
  const position = () => code.evaluate((el) => ({ top: el.scrollTop, left: el.scrollLeft }));
  await expect(code.locator("pre.shiki")).toBeVisible();
  const saved = { top: 1980, left: 84 };
  await code.evaluate((el, p) => { el.scrollTop = p.top; el.scrollLeft = p.left; }, saved);
  expect(await position()).toEqual(saved);
  await main.click();
  await expect(files.getByRole("region", { name: "src/main.ts" })).toBeVisible();
  await format.click();
  await expect(code.locator("pre.shiki")).toBeVisible();
  await expect.poll(position).toEqual(saved);

  await files.getByRole("button", { name: "在变更视图中查看" }).click();
  await openSource.click();
  await expect(code).toBeVisible();
  await expect.poll(position).toEqual(saved);

  await openView(page, "对话");
  await expect(page.locator("#main-view-chat")).toBeVisible();
  await page.locator("[data-turn-id] .pragent-task-toggle[aria-expanded=false]").first().click();
  await page.getByRole("link", { name: "查看第 120–220 行" }).click();
  const lines = code.locator('pre.shiki mark[data-source-line="120"] .line');
  await expect(lines).toHaveCount(101);
  await expect(lines.first()).toContainText("sample120");
  const inset = await lines.first().evaluate((line) => {
    const rect = line.getBoundingClientRect();
    return (rect.top - line.closest(".pragent-file-preview-body")!.getBoundingClientRect().top) / rect.height;
  });
  expect(inset).toBeCloseTo(2, 0);
  expect((await position()).left).toBe(0);

  await main.click();
  await source.evaluate((data) => { data.content = data.content.replace("sample1 =", "revisedSample ="); });
  await format.click();
  await expect(code.getByText("revisedSample", { exact: true })).toBeInViewport();
  await expect.poll(position).toEqual({ top: 0, left: 0 });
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
  const code = preview.getByRole("region", { name: "src/lib/format.ts" });
  await code.focus();
  await code.press("ArrowRight");
  await expect.poll(() => code.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await lineSpans.first().evaluate((el) => getComputedStyle(el, "::before").position)).toBe("sticky");
  const tree = page.getByTestId("files-tree-pane");
  const splitter = page.getByTestId("files-split-handle");
  const initialWidth = (await tree.boundingBox())!.width;
  expect((await preview.boundingBox())!.width).toBeGreaterThan(initialWidth * 2);
  const rect = (await splitter.boundingBox())!;
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + 120, rect.y + 100);
  await expect(splitter).toHaveAttribute("data-dragging", "true");
  await page.mouse.up();
  await expect(splitter).not.toHaveAttribute("data-dragging");
  expect((await tree.boundingBox())!.width).toBeGreaterThan(initialWidth + 90);
  await splitter.dblclick();
  expect((await tree.boundingBox())!.width).toBeLessThan(initialWidth);
});

test("compact terminals keep the active tab and actions reachable while switching and searching", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 360, height: 580 });
  await page.goto("/?scenario=session");
  await openView(page, "终端");
  const panel = page.locator("#main-view-terminal");
  const tabs = panel.getByRole("tab");
  await expect(panel.locator(".xterm")).toContainText("mock");
  for (let i = 2; i <= 5; i++) {
    await panel.getByRole("button", { name: "新建终端" }).click();
    await expect(tabs).toHaveCount(i);
  }
  await expect(panel.locator(".xterm:visible")).toContainText("mock");
  await expect(tabs.last()).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("button", { name: "关闭终端" }).last()).toBeInViewport({ ratio: 1 });
  await expect(panel.getByRole("button", { name: "增大字号" })).toBeInViewport({ ratio: 1 });
  await tabs.last().press("ArrowRight");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(tabs.first()).toBeInViewport({ ratio: 1 });
  const search = panel.getByRole("button", { name: "查找终端输出..." });
  await search.click();
  const input = panel.getByRole("textbox", { name: "查找终端输出..." });
  await expect(input).toBeFocused();
  await input.fill("mock");
  await expect(panel.getByRole("status")).toHaveText("1/1");
  await expect(panel.getByRole("button", { name: /上一处/ })).toBeEnabled();
  await expect(panel.getByRole("button", { name: /下一处/ })).toBeEnabled();
  await input.press("Escape");
  await expect(search).toBeFocused();
  await panel.getByRole("button", { name: "关闭终端" }).first().click();
  await page.getByRole("alertdialog").getByRole("button", { name: "关闭终端" }).click();
  await expect(tabs).toHaveCount(4);
  expect(errors).toEqual([]);
});

test("terminal search follows the active terminal and resets its result position", async ({ page }) => {
  await page.goto("/?scenario=session");
  await openView(page, "终端");
  const panel = page.locator("#main-view-terminal");
  await expect(panel.locator(".xterm:visible")).toContainText("mock");
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent("pty-data-term-1", { detail: "\r\nneedle needle\r\n$ " }));
  });
  const search = panel.getByRole("button", { name: "查找终端输出..." });
  await search.click();
  const input = panel.getByRole("textbox", { name: "查找终端输出..." });
  await input.fill("needle");
  await expect(panel.getByRole("status")).toHaveText("1/2");

  await panel.getByRole("button", { name: "新建终端" }).click();
  const tabs = panel.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  await expect(panel.getByRole("status")).toHaveText("无匹配");

  await tabs.first().click();
  await expect(panel.getByRole("status")).toHaveText("1/2");
  expect(await input.inputValue()).toBe("needle");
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
  const tree = page.getByTestId("files-tree-pane");
  const filter = tree.getByRole("textbox", { name: "过滤文件名..." });
  const preview = page.getByTestId("files-preview-pane");
  const source = preview.getByRole("region", { name: "src/lib/format.ts" });
  const directory = preview.getByRole("button", { name: "目录", exact: true });
  const currentFile = tree.getByRole("button", { name: "format.ts", exact: true });
  await filter.fill("format.ts");
  await filter.press("Enter");
  await expect(tree).toBeHidden();
  await expect(source).toBeFocused();
  for (const width of [820, 360]) {
    await page.setViewportSize({ width, height: 580 });
    await directory.press("Enter");
    await expect(currentFile).toBeFocused();
    await expect(source).toBeHidden();
    await expect(directory).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(tree).toBeHidden();
    await expect(directory).toBeFocused();
    await expect(source).toBeVisible();
    await expect(preview.getByRole("button", { name: "在文件所在目录新建终端" })).toBeInViewport({ ratio: 1 });
  }
  await directory.press("Space");
  await filter.fill(".ts");
  await filter.press("Enter");
  await expect(currentFile).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(tree.getByRole("button", { name: "main.ts", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(preview.getByRole("region", { name: "src/main.ts" })).toBeFocused();
  await expect(tree).toBeHidden();
  await page.setViewportSize({ width: 820, height: 580 });

  await openView(page, "变更");
  const changes = page.locator("#main-view-changes");
  const changesList = page.getByTestId("changes-file-list");
  const diff = page.getByTestId("changes-diff-pane");
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();
  await page.setViewportSize({ width: 360, height: 580 });

  const listToggle = changes.getByRole("button", { name: "文件列表" });
  const notes = changesList.getByRole("button", { name: /new-notes\.md/ });
  const format = changesList.getByRole("button", { name: /format\.ts/ });
  await listToggle.press("Enter");
  await expect(listToggle).toHaveAttribute("aria-expanded", "true");
  await expect(notes).toBeFocused();
  await expect(diff).toBeHidden();
  await page.keyboard.press("ArrowDown");
  await expect(format).toBeFocused();
  await expect(notes).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(listToggle).toBeFocused();
  await expect(changesList).toBeHidden();
  await expect(diff).toBeVisible();

  await listToggle.press("Space");
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await expect(changesList).toBeHidden();
  await expect(diff.getByRole("group", { name: "代码差异" })).toBeFocused();
  await expect(diff.getByText("format.ts", { exact: true })).toBeVisible();
  await expect(diff.getByRole("button", { name: "在文件所在目录新建终端" })).toBeInViewport({ ratio: 1 });
  await listToggle.press("Enter");
  await expect(format).toBeFocused();
});
