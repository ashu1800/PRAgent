import { expect, test } from "@playwright/test";

test("composer specular edge blade follows the mouse, highlights focus, orbits while running, respects themes, and stays off in plan mode", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark&speed=slow");
  const shell = page.locator(".pragent-composer-shell").first();
  const editor = page.locator("[data-composer-input]");
  await expect(shell).toHaveAttribute("data-composer-glow", "true");

  const glowOpacity = () => shell.evaluate((element) => getComputedStyle(element, "::after").opacity);
  const rimOpacity = () => shell.evaluate((element) => getComputedStyle(element, "::before").opacity);
  const beam = shell.locator(".pragent-composer-beam");
  const glowAnim = () => beam.evaluate((element) => getComputedStyle(element, "::after").animationName);

  // Idle: edge specular blade stays hidden and blur-free.
  await expect.poll(glowOpacity).toBe("0");
  await expect.poll(rimOpacity).toBe("0");

  // Focus-within: illuminates crisp top-edge specular rim (::before) without pointer glow.
  await editor.focus();
  await expect.poll(rimOpacity).toBe("0.78");
  await expect.poll(glowOpacity).toBe("0");

  const moveOverComposer = async (x: number, y: number) => {
    const box = await shell.boundingBox();
    if (!box) throw new Error("找不到聊天输入框");
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y);
  };
  const glowPosition = () => shell.evaluate((element) =>
    ["--composer-glow-x", "--composer-glow-y"].map((property) =>
      Math.round(parseFloat(element.style.getPropertyValue(property))),
    ),
  );
  await moveOverComposer(0.78, 0.34);
  await expect.poll(glowOpacity).toBe("1");
  await expect.poll(rimOpacity).toBe("0");
  await expect.poll(glowPosition).toEqual([78, 34]);
  await moveOverComposer(0.25, 0.55);
  await expect.poll(glowPosition).toEqual([25, 55]);

  // Moving away restores focus-within rim (0.78), and blurring returns to idle (0).
  await page.mouse.move(0, 0);
  await expect.poll(rimOpacity).toBe("0.78");
  await expect.poll(glowOpacity).toBe("0");
  await expect(editor).toBeFocused();
  await editor.evaluate((el) => el.blur());
  await expect.poll(rimOpacity).toBe("0");
  await expect.poll(glowOpacity).toBe("0");

  const colors = () => shell.evaluate((element) => {
    const style = getComputedStyle(element);
    return [style.borderColor, style.getPropertyValue("--composer-glow-secondary").trim()];
  });
  const [initialBorder, initialSecondary] = await colors();
  await page.evaluate(() => { document.documentElement.dataset.palette = "dusk"; });
  await expect.poll(async () => (await colors())[1]).not.toBe(initialSecondary);
  await expect.poll(async () => (await colors())[0]).not.toBe(initialBorder);

  await page.keyboard.press("Shift+Tab");
  await expect(shell).toHaveAttribute("data-plan-mode", "true");
  await expect(shell).not.toHaveAttribute("data-composer-glow", "true");
  await moveOverComposer(0.7, 0.45);
  await expect(shell).not.toHaveAttribute("data-glow-active", "true");

  // Exit plan mode, move pointer outside, and verify running orbital sweep.
  await page.keyboard.press("Shift+Tab");
  await expect(shell).toHaveAttribute("data-composer-glow", "true");
  await page.mouse.move(0, 0);
  await editor.fill("测试极光刃缘运行态流光");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(shell).toHaveAttribute("data-running", "true");
  await expect(beam).toBeVisible();
  // 指针仍在输入框内：悬停光效淡出轨道并显示指针光。
  await expect.poll(glowAnim).toBe("pragent-composer-beam-orbit");
  await expect.poll(() => beam.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
  await expect.poll(glowOpacity).toBe("1");
  // 移开输入框后轨道恢复显示。
  await page.mouse.move(0, 0);
  await expect.poll(() => beam.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await moveOverComposer(0.6, 0.4);
  await expect.poll(() => beam.evaluate((element) => getComputedStyle(element).opacity)).toBe("0");
  await expect.poll(glowOpacity).toBe("1");
  await page.mouse.move(0, 0);
  await expect.poll(() => beam.evaluate((element) => getComputedStyle(element).opacity)).toBe("1");
  await expect(beam).toBeVisible();
});

test("plan mode badge matches the model selector radius and has per-palette styles", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.locator("[data-composer-input]").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".pragent-composer-shell")).toHaveAttribute("data-plan-mode", "true");

  const planPill = page.locator(".pragent-plan-mode-pill");
  await expect(planPill).toBeVisible();
  const metrics = await page.evaluate(() => {
    const planEl = document.querySelector<HTMLElement>(".pragent-plan-mode-pill")!;
    const modelEl = document.querySelector<HTMLElement>(".pragent-model-trigger")!;
    const planStyle = getComputedStyle(planEl);
    const modelStyle = getComputedStyle(modelEl);
    return {
      planRadius: planStyle.borderRadius,
      modelRadius: modelStyle.borderRadius,
      planHeight: planEl.getBoundingClientRect().height,
      modelHeight: modelEl.getBoundingClientRect().height,
      planBorder: planStyle.borderTopWidth,
      modelBorder: modelStyle.borderTopWidth,
    };
  });
  expect(metrics.planRadius).toBe(metrics.modelRadius);
  expect(Number.parseFloat(metrics.planRadius)).toBeGreaterThanOrEqual(metrics.planHeight / 2);
  expect(metrics.planHeight).toBe(metrics.modelHeight);
  expect(metrics.planBorder).toBe(metrics.modelBorder);

  const signatures = await page.evaluate(() => {
    const root = document.documentElement;
    const planEl = document.querySelector<HTMLElement>(".pragent-plan-mode-pill")!;
    planEl.style.transition = "none";
    const result: Record<string, string> = {};
    for (const theme of ["light", "dark"]) {
      for (const palette of ["claude", "harness", "aurora", "forest", "dusk", "rose"]) {
        root.dataset.theme = theme;
        root.dataset.palette = palette;
        const style = getComputedStyle(planEl);
        result[`${theme}:${palette}`] = [
          style.backgroundColor,
          style.backgroundImage,
          style.borderColor,
          style.color,
          style.boxShadow,
        ].join("|");
      }
    }
    return result;
  });
  expect(Object.keys(signatures)).toHaveLength(12);
  expect(new Set(Object.values(signatures)).size).toBe(12);
});

test("command palette opens with Ctrl+K, filters sessions, and switches on Enter", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();

  // Trigger command palette via keyboard shortcut
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "命令面板" });
  await expect(dialog).toBeVisible();

  const search = dialog.getByPlaceholder("搜索会话、工作区、模型或常用操作…");
  await expect(search).toBeFocused();

  // Filter for another mock session and activate it with Enter
  await search.fill("重构侧边栏分组");
  await page.keyboard.press("Enter");

  await expect(dialog).toBeHidden();
  const sidebar = page.locator("aside").first();
  const target = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  await expect(target).toHaveAttribute("aria-current", "page");
});

test("toast notification displays on /reload and /compact and dismisses cleanly", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(composer).toBeVisible();

  await composer.fill("/reload");
  await send.click();

  const toast = page.locator('[data-toast-tone="success"]').first();
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "关闭" }).click();
  await expect(toast).toBeHidden();
});

test("a background result cannot restart its countdown after a burst of notifications", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2000));
  const result = page.getByText("指纹结果", { exact: true });
  await page.evaluate(async () => {
    const { appToast } = await import("/src/lib/toast.ts");
    appToast.success("指纹结果", { durationMs: 5000, placement: "top-right" });
  });
  await expect(result).toBeVisible();
  await page.clock.runFor(4200);
  await page.evaluate(async () => {
    const { appToast } = await import("/src/lib/toast.ts");
    for (const n of [1, 2, 3]) appToast.info(`文件操作 ${n}`, { durationMs: 1200 });
  });
  await expect(page.locator('[data-toast-tone="info"]')).toHaveCount(3);
  await page.clock.runFor(1400);
  await expect(page.locator('[data-toast-tone="info"]')).toHaveCount(0);
  await expect(result).toHaveCount(0);
});

test("toast countdown pauses for both mouse and keyboard and resumes only the time left", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const toastUrl = await page.evaluate(() => performance.getEntriesByType("resource")
    .find((r) => new URL(r.name).pathname === "/src/lib/toast.ts")!.name);
  await page.clock.install();
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
  await page.evaluate(async (url) => {
    const { appToast } = await import(url);
    appToast.warning("请先选择工作区", { durationMs: 3200, action: { label: "选择", onClick() {} } });
  }, toastUrl);
  const toast = page.locator('[data-toast-tone="warning"]');
  await expect(toast).toBeVisible();
  await expect(toast.locator(".pragent-toast-progress")).toBeVisible();
  const progressScale = () => toast.locator(".pragent-toast-progress").evaluate((bar) => {
    const match = /scaleX\(([\d.]+)\)/.exec((bar as HTMLElement).style.transform);
    return match ? Number(match[1]) : -1;
  });
  await page.clock.runFor(2000);
  await toast.dispatchEvent("mouseover");
  // 暂停时进度条冻结在同一剩余比例（1200/3200），不再倒退或自行前进。
  await expect.poll(progressScale).toBeGreaterThan(0.3);
  await expect.poll(progressScale).toBeLessThan(0.45);
  const pausedScale = await progressScale();
  await page.clock.runFor(4000);
  await expect(toast).toBeVisible();
  expect(await progressScale()).toBe(pausedScale);
  await toast.getByRole("button", { name: "选择" }).focus();
  await toast.dispatchEvent("mouseout");
  await page.clock.runFor(4000);
  await expect(toast).toBeVisible();
  await toast.getByRole("button", { name: "关闭" }).focus();
  await page.clock.runFor(4000);
  await expect(toast).toBeVisible();
  await page.locator("[data-composer-input]").focus();
  // 恢复时从暂停的同一位置继续，不前跳。
  await expect.poll(progressScale).toBe(pausedScale);
  await page.clock.runFor(1100);
  await expect(toast).toBeVisible();
  const resumedScale = await progressScale();
  expect(resumedScale).toBeGreaterThan(0);
  expect(resumedScale).toBeLessThan(pausedScale);
  await page.clock.runFor(200);
  await expect(toast).toHaveCount(0);
});

test("compact confirmations and queued prompts keep their actions inside a short window", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.focus();
  await page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .find((r) => new URL(r.name).pathname === "/src/components/ui/AppDialog.tsx")!.name;
    const { appConfirm, appPrompt } = await import(url);
    const message = "src/packages/desktop/workbench/review/WorkspaceNavigation.tsx\n".repeat(10);
    void appConfirm({ title: "归档会话", message, anchorRect: new DOMRect(242, 231, 24, 24) });
    void appPrompt({ title: "提交暂存区", message, inputLabel: "提交说明", required: true, confirmLabel: "提交" });
  });
  const dialog = page.getByRole("alertdialog", { name: "归档会话" });
  await expect(dialog).toBeVisible();
  await page.setViewportSize({ width: 360, height: 288 });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  const confirm = dialog.getByRole("button", { name: "确定", exact: true });
  const cancel = dialog.getByRole("button", { name: "取消", exact: true });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  const message = dialog.locator("#app-dialog-message");
  await expect(message).toBeFocused();
  await page.keyboard.press("End");
  await expect.poll(() => message.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  const prompt = page.getByRole("dialog", { name: "提交暂存区" });
  const input = prompt.getByRole("textbox");
  const submit = prompt.getByRole("button", { name: "提交", exact: true });
  await expect(input).toBeFocused();
  await expect(prompt).toBeInViewport({ ratio: 1 });
  await expect(input).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await input.fill("   ");
  await input.press("Control+Enter");
  await expect(submit).toBeDisabled();
  await input.fill("修正格式");
  await expect(submit).toBeEnabled();
  await input.press("Enter");
  await expect(prompt).toBeHidden();
  await expect(composer).toBeFocused();
});

test("sidebar resize handle double-click resets width", async ({ page }) => {
  await page.goto("/?scenario=empty");

  // Drag left sidebar splitter and double-click to reset to default width (288px)
  const sidebar = page.locator("aside").first();
  const separator = page.getByRole("separator").first();
  const sepBox = await separator.boundingBox();
  expect(sepBox).toBeTruthy();

  await page.mouse.move(sepBox!.x + sepBox!.width / 2, sepBox!.y + sepBox!.height / 2);
  await page.mouse.down();
  await page.mouse.move(sepBox!.x + 60, sepBox!.y + sepBox!.height / 2, { steps: 4 });
  await page.mouse.up();

  const widenedWidth = await sidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(widenedWidth).toBeGreaterThan(310);

  await separator.dblclick();
  const resetWidth = await sidebar.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  expect(resetWidth).toBe(288);
});

test("titled bash tool shows title while collapsed and reveals actual command when expanded", async ({
  page,
}) => {
  await page.goto("/?scenario=empty&speed=slow");
  const composer = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(composer).toBeVisible();

  await composer.fill("测试命令标题");
  await send.click();

  // While running, the collapsed header displays the title instead of the raw command.
  const toolTitle = page.getByText("查找代理工具/池", { exact: true }).first();
  await expect(toolTitle).toBeVisible();
  await expect(page.getByText("rg -n proxy src/")).toHaveCount(0);

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), { timeout: 10_000 }).toBe(0);
  await expect(page.getByText("rg -n proxy src/")).toHaveCount(0);

  // Completed turn collapses its process list under "已完成"; expanding it shows the command title first,
  // still keeping the raw command hidden until clicking the tool row itself.
  await page.getByRole("button", { name: /已完成/ }).first().click();
  await expect(toolTitle).toBeVisible();
  await expect(page.getByText("rg -n proxy src/")).toHaveCount(0);

  // Expanding tool details reveals the raw command and its output.
  await page.getByRole("button", { name: "已运行命令", exact: true }).first().click();
  const command = page.getByText("rg -n proxy src/");
  const output = page.getByText("src/proxy.ts:1:proxyPool");
  await expect(command).toBeVisible();
  await expect(output).toBeVisible();
  expect((await command.boundingBox())!.x).toBeCloseTo((await output.boundingBox())!.x, 0);
});

test("thinking preview collapse leaves bottom spacer to keep existing prose steady and resets on next prompt", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await page.goto("/?scenario=long&speed=slow");
  const composer = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });
  await expect(composer).toBeVisible();

  await composer.fill("长思考：测试流式收起留白不跳动");
  await send.click();

  // Wait-for-model operation row appears inline inside the turn until thinking arrives.
  const waitRow = page.locator('[data-streaming-wait-row="true"]');
  await expect(waitRow).toBeVisible();

  // Capture the prose position both at full thinking cap and as the block closes, so the
  // assertion covers the collapse transition itself rather than the later idle reclaim.
  const collapse = await page.evaluate(
    () =>
      new Promise<{
        topBefore: number;
        topAfter: number;
        maxDrift: number;
        spacerHeight: number;
        scrollTop: number;
        scrollHeight: number;
      } | null>((resolve) => {
        let sawFullCap = false;
        let topBefore: number | null = null;
        let closedAt: number | null = null;
        let maxDrift = 0;
        const deadline = performance.now() + 50_000;
        const measureTop = (node: HTMLElement) => {
          const content = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')
            ?.previousElementSibling as HTMLElement | null;
          const matrix = content ? getComputedStyle(content).transform : "none";
          const slideY = matrix && matrix !== "none" ? new DOMMatrixReadOnly(matrix).m42 : 0;
          return node.getBoundingClientRect().top - slideY;
        };
        const step = () => {
          const inner = document.querySelector<HTMLElement>(".dsh-thinking-scroll");
          const block = inner?.closest(".dsh-collapse") as HTMLElement | null;
          // The same prose is visible in the lazy fallback before Markdown creates its <p>.
          const prevTurn = document.querySelector<HTMLElement>('[data-turn-id="lu159"] .prose-dsh');
          let el = prevTurn;
          while (el && getComputedStyle(el).overflowY !== "auto") el = el.parentElement;
          // 先由应用的 ResizeObserver 补回折叠高度。rAF 内强制读布局会读到浏览器
          // 临时夹紧的 scrollTop，它可能在本帧绘制前就恢复。逐帧核对校正后的位置。
          if (closedAt !== null && topBefore !== null && prevTurn && el) {
            const scroller = el;
            const baseline = topBefore;
            const lastFrame = performance.now() - closedAt >= 220;
            const observer = new ResizeObserver(() => {
              observer.disconnect();
              const topAfter = measureTop(prevTurn);
              maxDrift = Math.max(maxDrift, Math.abs(topAfter - baseline));
              if (!lastFrame) {
                requestAnimationFrame(step);
                return;
              }
              const spacer = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]');
              resolve({
                topBefore: baseline,
                topAfter,
                maxDrift,
                spacerHeight: spacer ? Math.round(spacer.getBoundingClientRect().height) : 0,
                scrollTop: scroller.scrollTop,
                scrollHeight: scroller.scrollHeight,
              });
            });
            observer.observe(prevTurn);
            return;
          }
          if (inner && block && prevTurn && el) {
            if (
              block.dataset.open === "true" &&
              inner.clientHeight >= 258 &&
              inner.scrollHeight > inner.clientHeight + 20
            ) {
              sawFullCap = true;
            } else if (sawFullCap && block.dataset.open === "false") {
              // Anchor to the pre-collapse position (the block may still grow a few pixels
              // while streaming); the spacer must keep this position stable afterwards.
              closedAt ??= performance.now();
              topBefore ??= measureTop(prevTurn);
            }
          }
          if (performance.now() > deadline) {
            resolve(null);
            return;
          }
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      })
  );
  expect(collapse).not.toBeNull();
  await test.info().attach("collapse-position", { body: JSON.stringify(collapse), contentType: "application/json" });
  expect(collapse!.spacerHeight, JSON.stringify(collapse)).toBeGreaterThan(40);
  expect(collapse!.maxDrift, JSON.stringify(collapse)).toBeLessThanOrEqual(3);

  // Wait for the run to finish; the idle path then reclaims the temporary spacer.
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), { timeout: 60_000 }).toBe(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Math.round(
          document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0
        )
      )
    )
    .toBe(0);
  const scrollerBox = await page.locator('[data-bottom-spacer="true"]').evaluate((el) => {
    let cur = el.parentElement;
    while (cur && getComputedStyle(cur).overflowY !== "auto") cur = cur.parentElement;
    if (!cur) return null;
    const r = cur.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
  expect(scrollerBox).not.toBeNull();
  await page.mouse.move(scrollerBox!.x, scrollerBox!.y);
  await page.mouse.wheel(0, 400);
  await expect
    .poll(() =>
      page.evaluate(() =>
        Math.round(document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0)
      )
    )
    .toBe(0);

  // Sending a new prompt resets the trailing bottom spacer cleanly.
  await composer.fill("新一轮消息重置留白");
  await send.click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Math.round(document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.getBoundingClientRect().height ?? 0)
      )
    )
    .toBe(0);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns), { timeout: 60_000 }).toBe(0);
});

test("custom themed tray popup renders 4-character zh-CN labels and toggles light/dark theme", async ({
  page,
}) => {
  await page.setViewportSize({ width: 216, height: 188 });
  await page.goto("/?view=tray-menu&theme=light");

  const card = page.locator('[data-tray-menu-card="true"]');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-resolved-theme", "light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  const items = page.locator('[role="menuitem"]');
  await expect(items).toHaveCount(4);
  const labels = await items.allInnerTexts();
  expect(labels.map((s) => s.trim())).toEqual(["显示窗口", "新建会话", "切换主题", "退出应用"]);
  for (const label of labels) {
    expect(Array.from(label.trim()).length).toBe(4);
  }

  await expect(card).toBeFocused();
  const theme = page.getByRole("menuitem", { name: "切换主题" });
  await expect(theme).toHaveAccessibleDescription(/浅色/);
  const geometry = await items.evaluateAll((buttons) => buttons.map((button) => {
    const row = button.getBoundingClientRect();
    const card = button.parentElement!.getBoundingClientRect();
    return {
      height: button.offsetHeight,
      topInset: row.top - card.top,
      bottomInset: card.bottom - row.bottom,
      textLeft: button.querySelector("span")!.offsetLeft,
    };
  }));
  expect(geometry[0].height).toBeGreaterThanOrEqual(34);
  expect(new Set(geometry.map((item) => item.height)).size).toBe(1);
  expect(new Set(geometry.map((item) => item.textLeft)).size).toBe(1);
  expect(geometry[0].topInset).toBeCloseTo(geometry[3].bottomInset);

  await theme.click();
  await expect(card).toHaveAttribute("data-resolved-theme", "dark");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(theme).toHaveAccessibleDescription(/深色/);
  await expect(theme).toBeFocused();
  await page.keyboard.press("Space");
  await expect(card).toHaveAttribute("data-resolved-theme", "light");
});

test("托盘菜单在键盘和鼠标间只高亮一项，支持首尾循环和关闭", async ({ page }) => {
  await page.setViewportSize({ width: 216, height: 188 });
  await page.goto("/?view=tray-menu&theme=dark");
  const menu = page.getByRole("menu");
  const items = menu.getByRole("menuitem");
  const highlighted = () => items.evaluateAll((buttons) => buttons
    .filter((button) => getComputedStyle(button).backgroundColor !== "rgba(0, 0, 0, 0)")
    .map((button) => button.getAttribute("data-tray-action")));
  await expect(menu).toBeFocused();
  await expect.poll(highlighted).toEqual([]);
  await items.nth(1).hover();
  await expect.poll(highlighted).toEqual(["newSession"]);
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  await expect.poll(highlighted).toEqual(["quit"]);
  await page.keyboard.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await items.nth(2).hover();
  await expect.poll(highlighted).toEqual(["toggleTheme"]);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  await page.mouse.click(2, 2);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__!.calls
    .filter((call) => call.startsWith("tray_") && call !== "tray_get_state")))
    .toEqual(["tray_hide_menu", "tray_hide_menu", "tray_hide_menu"]);
});

test("托盘菜单保留英文文案，重新打开时同步配色、减少动效偏好和焦点", async ({ page }) => {
  await page.setViewportSize({ width: 216, height: 188 });
  await page.goto("/?view=tray-menu&theme=light&locale=en");
  const html = page.locator("html");
  const menu = page.getByRole("menu");
  const items = menu.getByRole("menuitem");
  const theme = menu.getByRole("menuitem", { name: "Switch Theme" });
  await expect(html).toHaveAttribute("lang", "en");
  await theme.click();
  await expect(theme).toHaveAccessibleDescription(/Dark/);
  await expect(items).toHaveText(["Show Window", "New Session", "Switch Theme", "Quit App"]);
  for (const width of [216, 168, 164]) {
    await page.setViewportSize({ width, height: 188 });
    expect(await items.evaluateAll((buttons) => buttons.every((button) => {
      const label = button.querySelector("span")!;
      return label.scrollWidth <= label.clientWidth && button.scrollWidth <= button.clientWidth;
    }))).toBe(true);
  }
  await page.keyboard.press("End");
  await expect(items.last()).toBeFocused();
  await page.evaluate(async () => {
    localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ palettePreset: "forest" }));
    const ipc = (window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }).__TAURI_INTERNALS__;
    const payload = await ipc.invoke("tray_get_state");
    await ipc.invoke("__mock_emit_event", { event: "tray-menu://opened", payload });
  });
  await expect(menu).toBeFocused();
  await expect(html).toHaveAttribute("data-palette", "forest");
  await expect(theme).toHaveAccessibleDescription(/Dark/);
});

test("prose markdown references open file preview and parenthesized md refs render in jump blue", async ({
  page,
}) => {
  await page.goto("/?scenario=session&theme=light");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试文档预览");
  await composer.press("Enter");

  const parenInlineChip = page
    .locator('[data-md-file="true"][data-in-parens="true"]', { hasText: "docs/workflow.md" })
    .first();
  const parenBareLink = page
    .locator('a[data-md-file="true"][data-in-parens="true"]', { hasText: "docs/guide.md" })
    .first();
  const outerLink = page.locator('a[data-md-file="true"]:not([data-in-parens="true"])', {
    hasText: "CHANGELOG.md",
  }).first();

  await expect(parenInlineChip).toBeVisible();
  await expect(parenBareLink).toBeVisible();
  await expect(outerLink).toBeVisible();

  // Parenthesized markdown references use the accent-ink jump blue color rather than black body text.
  const chipColor = await parenInlineChip.evaluate((el) => getComputedStyle(el).color);
  const bodyColor = await page.locator(".prose-dsh p").last().evaluate((el) => getComputedStyle(el).color);
  expect(chipColor).not.toBe(bodyColor);

  await parenInlineChip.click();
  const preview = page.getByTestId("files-preview-pane");
  await expect(preview.getByText("docs/workflow.md").first()).toBeVisible();
  await expect(preview.getByRole("heading", { name: "7.9 节" })).toBeVisible();

  await page.locator("#main-tab-chat").click();
  await outerLink.click();
  await expect(preview.getByText("CHANGELOG.md").first()).toBeVisible();
});

test("新增模型按 ID 匹配图片与推理档位，手动选择只锁定对应字段", async ({
  page,
}) => {
  await page.goto("/?scenario=session");
  await page.getByRole("button", { name: /软件设置|App Settings/i }).first().click();
  const settings = page.getByRole("dialog", { name: "设置" });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();
  await settings.getByRole("button", { name: "编辑", exact: true }).first().click();
  const editor = page.getByRole("dialog", { name: "编辑提供商 Mock", exact: true });
  await editor.getByRole("button", { name: "添加模型", exact: true }).click();

  const idInput = editor.getByPlaceholder("模型 ID，如 gpt-4o").last();
  const reasoningToggle = editor.getByRole("switch", { name: "推理等级" }).last();
  const image = editor.getByRole("checkbox", { name: "图片", exact: true }).last();

  await idInput.fill("glm-5.3-flash");
  await expect(image).toBeChecked();
  await expect(reasoningToggle).toBeChecked();
  await expect(editor.getByRole("combobox", { name: "档位 1" })).toHaveAttribute("data-value", "low");
  await expect(editor.getByRole("combobox", { name: "档位 2" })).toHaveAttribute("data-value", "high");
  await expect(editor.getByRole("combobox", { name: "档位 3" })).toHaveAttribute("data-value", "max");

  await idInput.fill("glm-5.3");
  await expect(image).not.toBeChecked();
  await expect(reasoningToggle).toBeChecked();

  await idInput.fill("claude-opus-4-6");
  await expect(reasoningToggle).toBeChecked();
  await expect(editor.getByRole("combobox", { name: "档位 4" })).toHaveAttribute("data-value", "max");

  await idInput.fill("gpt-4o-mini");
  await expect(image).toBeChecked();
  await expect(reasoningToggle).not.toBeChecked();
  await image.uncheck();
  await idInput.fill("openai/gpt-5.4");
  await expect(image).not.toBeChecked();
  await expect(reasoningToggle).toBeChecked();

  await editor.getByRole("button", { name: "添加模型", exact: true }).click();
  await idInput.fill("deepseek-r1");
  await reasoningToggle.uncheck();
  await idInput.fill("glm-5.3-flash");
  await expect(reasoningToggle).not.toBeChecked();
  await expect(image).toBeChecked();
  await idInput.fill("my-custom-model");
  await expect(image).not.toBeChecked();
});

test("multi-step MCP tool calls merge live streaming step into one single row and deduplicate summary", async ({
  page,
}) => {
  // Stretch the mock's two short-lived states, leaving text pacing and transitions at real speed.
  await page.goto("/?scenario=long&speed=slow");
  const composer = page.locator("[data-composer-input]");
  await expect(composer).toBeVisible();
  await expect(page.locator(".prose-dsh p").last()).toBeVisible();
  await composer.fill("测试多步MCP合并");

  // Record visual top of existing prose across every rAF from thinking start through tool-call merge
  // so no downward slide flash occurs when ThinkingBlock folds into the single process row.
  const driftPromise = page.evaluate(() =>
    new Promise<{
      baseLayoutTop: number | null;
      previewUpdates: number;
      maxLayoutDrift: number;
      maxTransformSpike: number;
      maxAnalyzingButtonsWhileThinking: number;
      maxSeparateExecButtonsWhileThinking: number;
      sawThinkingIconDuringThinking: boolean;
      sawThinkingIconBackground: boolean;
    }>((resolve) => {
      const prevTurn = Array.from(document.querySelectorAll<HTMLElement>(".prose-dsh p")).at(-1) ?? null;
      const content = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]')?.previousElementSibling as HTMLElement | null;
      const previewLengths = new Set<number>();
      let baseLayoutTop: number | null = null;
      let maxLayoutDrift = 0;
      let maxTransformSpike = 0;
      let maxAnalyzingButtonsWhileThinking = 0;
      let maxSeparateExecButtonsWhileThinking = 0;
      let sawThinkingIconDuringThinking = false;
      let sawThinkingIconBackground = false;
      const start = performance.now();
      const tick = () => {
        const thinkingEl = document.querySelector(".dsh-thinking-scroll");
        if (thinkingEl) {
          previewLengths.add(thinkingEl.textContent?.length ?? 0);
          const buttons = Array.from(document.querySelectorAll("button"));
          const analyzingBtns = buttons.filter((btn) => btn.textContent?.includes("正在分析请求"));
          maxAnalyzingButtonsWhileThinking = Math.max(
            maxAnalyzingButtonsWhileThinking,
            analyzingBtns.length
          );
          if (
            analyzingBtns.some((btn) =>
              btn.querySelector('[data-process-icon="thinking"][data-process-icon-active="true"]')
            )
          ) {
            sawThinkingIconDuringThinking = true;
            const activeIcon = analyzingBtns
              .map((btn) => btn.querySelector('[data-process-icon="thinking"][data-process-icon-active="true"]'))
              .find(Boolean);
            const iconParts = activeIcon ? [activeIcon, ...activeIcon.querySelectorAll("*")] : [];
            if (iconParts.some((el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)")) {
              sawThinkingIconBackground = true;
            }
          }
          maxSeparateExecButtonsWhileThinking = Math.max(
            maxSeparateExecButtonsWhileThinking,
            buttons.filter((btn) => /^\s*已执行 ssh/.test(btn.textContent ?? "")).length
          );
        }
        if (previewLengths.size && prevTurn) {
          const matrix = content ? getComputedStyle(content).transform : "none";
          const slideY = matrix && matrix !== "none" ? new DOMMatrixReadOnly(matrix).m42 : 0;
          const layoutTop = prevTurn.getBoundingClientRect().top - slideY;
          if (baseLayoutTop === null) baseLayoutTop = layoutTop;
          else maxLayoutDrift = Math.max(maxLayoutDrift, Math.abs(layoutTop - baseLayoutTop));
          if (!thinkingEl) {
            // Once ThinkingBlock folds into the tool row, no large downward slide transform should fire.
            maxTransformSpike = Math.max(maxTransformSpike, slideY);
          }
        }
        if ((previewLengths.size && !thinkingEl && !window.__PRAGENT_MOCK__?.activeRuns &&
            document.body.innerText.includes("服务进程正常运行中。")) || performance.now() - start > 20_000) {
          resolve({
            baseLayoutTop,
            previewUpdates: previewLengths.size,
            maxLayoutDrift,
            maxTransformSpike,
            maxAnalyzingButtonsWhileThinking,
            maxSeparateExecButtonsWhileThinking,
            sawThinkingIconDuringThinking,
            sawThinkingIconBackground,
          });
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })
  );

  await composer.press("Enter");

  // While step 4 is actively running, persisted steps 1-3 + live step 4 stay in a SINGLE row.
  const activeSummary = page.getByRole("button", {
    name: /正在执行 ssh · execute_command · ps -eo pid,etime,cmd \| grep docker/,
  });
  // 在同一帧核对唯一的可见标题和它唯一的活动图标。
  await expect.poll(() => activeSummary.evaluateAll((buttons) => {
    const visible = (el: Element) => el.checkVisibility() && el.clientWidth > 0 && el.clientHeight > 0;
    return buttons.map((button) => ({
      title: visible(button),
      icons: Array.from(button.querySelectorAll('[data-process-icon="bash"][data-process-icon-active="true"]'), visible),
    }));
  }), { intervals: [100], timeout: 12_000 }).toEqual([{ title: true, icons: [true] }]);
  await expect(page.getByText("已执行 mcp__ssh__execute_command")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /已执行 ssh · execute_command/ })).toHaveCount(0);

  await expect(page.getByText("服务进程正常运行中。")).toBeVisible({ timeout: 12_000 });
  const drift = await driftPromise;
  await test.info().attach("process-preview-position", { body: JSON.stringify(drift), contentType: "application/json" });
  expect(drift.baseLayoutTop).not.toBeNull();
  expect(drift.previewUpdates).toBeGreaterThan(1);
  expect(drift.maxAnalyzingButtonsWhileThinking).toBe(1);
  expect(drift.maxSeparateExecButtonsWhileThinking).toBe(0);
  expect(drift.sawThinkingIconDuringThinking).toBe(true);
  expect(drift.sawThinkingIconBackground).toBe(false);
  expect(drift.maxLayoutDrift, JSON.stringify(drift)).toBeLessThanOrEqual(4);
  expect(drift.maxTransformSpike, JSON.stringify(drift)).toBeLessThanOrEqual(4);

  // Expand completed task turn and confirm concise deduplicated MCP summary ("等 3 项").
  await page.getByRole("button", { name: /^已完成/ }).last().click();
  const completedSummary = page.getByRole("button", { name: /已执行 ssh · execute_command 等 3 项/ });
  await expect(completedSummary).toBeVisible();
  await expect(completedSummary.locator('[data-process-icon="bash"]')).toBeVisible();
  // 最后一次调用和回答共用一条消息：只在过程组中展示调用，正文始终可见。
  const turn = page.locator("[data-turn-id]").last();
  await expect(turn.locator(".pragent-tool-row")).toHaveCount(0);
  await completedSummary.click();
  const calls = turn.locator(".pragent-turn-process .pragent-tool-row");
  await expect(calls).toHaveCount(4);
  await calls.last().getByRole("button", { name: "已执行 ssh · execute_command", exact: true }).click();
  await expect(turn.getByText("101 02:10 dockerd", { exact: true })).toBeVisible();
  await expect(turn.getByText("服务进程正常运行中。", { exact: true })).toHaveCount(1);
});
