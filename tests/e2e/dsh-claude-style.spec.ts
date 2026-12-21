import { expect, test } from "@playwright/test";
import { setTimelineDockHeight } from "./main-view-helpers";

test.describe("DSH + dsh-claude-style UI & interactions", () => {
  test("switches presets and studio home layout in Settings", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=empty");

    const heroHeadline = page.locator("text=/今天想|build|Ask anything|准备好/i").first();
    await expect(heroHeadline).toBeVisible();

    // Open Settings and switch palette preset to DeepSeek Blue & Home Layout to Studio
    await page.keyboard.press("Control+Comma");
    const dialog = page.getByRole("dialog", { name: /设置|Settings/i });
    await expect(dialog).toBeVisible();

    await dialog.getByRole("button", { name: /DeepSeek/i }).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", "deepseek");

    await dialog.getByRole("button", { name: /外观预设与交互|Presets & Interaction/i }).click();
    await dialog.getByRole("button", { name: /^工作台$|^Studio$/i }).click();
    await page.keyboard.press("Escape");

    // Studio dashboard cards + bottom inline composer should appear.
    await expect(page.locator("[data-composer-input]")).toBeVisible();
  });

  test("home workspace menu keeps long lists on screen and returns keyboard focus", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 550 });
    await page.goto("/?scenario=empty");
    const trigger = page.locator(".pragent-workspace-tray button");
    await expect(trigger).toBeVisible();
    await page.evaluate(async () => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setFontSize(17);
      useAppStore.setState({ recentCwds: Array.from({ length: 12 }, (_, i) => `E:/demo/agent-project-${i}`) });
    });
    await trigger.press("ArrowDown");
    const menu = page.getByRole("menu", { name: "选择工作区" });
    const items = menu.getByRole("menuitem");
    await expect(items).toHaveCount(13);
    await expect(items.first()).toBeFocused();
    await expect(menu).toBeInViewport({ ratio: 1 });
    await items.first().press("End");
    await expect(items.last()).toBeFocused();
    await expect(items.last()).toBeInViewport({ ratio: 1 });
    await items.last().press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("compact conversation find keeps matches, branch and jump actions separate", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 550 });
    await page.goto("/?scenario=long");
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    await page.evaluate(async () => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setFontSize(17);
    });
    await composer.press("Control+f");
    const find = page.getByRole("search", { name: "查找当前对话..." });
    const input = find.getByRole("textbox");
    await expect(input).toBeFocused();
    await input.fill("value80");
    await expect(find.getByRole("status")).toHaveText("1/1");
    await expect(find).toBeInViewport({ ratio: 1 });
    const jump = page.getByRole("button", { name: "回到底部", exact: true });
    const branch = page.getByRole("button", { name: /查看当前分支改动/ });
    await expect(jump).toBeInViewport({ ratio: 1 });
    const badge = (await branch.boundingBox())!;
    expect(badge.x + badge.width).toBeLessThan((await jump.boundingBox())!.x);
    const findBox = (await find.boundingBox())!;
    const scroller = page.locator(".pragent-chat-scroll");
    expect(findBox.y + findBox.height).toBeLessThan((await scroller.boundingBox())!.y);
    const hit = (await page.locator('[data-turn-id="lu80"] code').filter({ hasText: "value80" }).boundingBox())!;
    expect(hit.y).toBeGreaterThan(findBox.y + findBox.height);
    expect(hit.y + hit.height).toBeLessThan((await jump.boundingBox())!.y);
    await input.fill("not-a-real-match");
    await expect(find.getByRole("status")).toHaveText("无匹配");
    await expect(find.getByRole("button", { name: /下一处/ })).toBeDisabled();
    await find.getByRole("button").last().press("Escape");
    await expect(find).toBeHidden();
    await expect(composer).toBeFocused();
    await jump.click();
    await expect(jump).toBeHidden();
    await branch.click();
    await expect(page.locator("#main-view-changes")).toBeVisible();
  });

  test("find updates one highlighted hit, wraps over older turns, and gives way to the latest output", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/?scenario=long&theme=dark");
    const composer = page.locator("[data-composer-input]");
    await composer.press("Control+f");
    const find = page.getByRole("search", { name: "查找当前对话..." });
    const input = find.getByRole("textbox");
    const hit = page.locator('[data-turn-landing="find"]');
    const highlightedText = () => page.evaluate(() =>
      Array.from(CSS.highlights.get("pragent-conversation-match") ?? [], (range) => range.toString()));

    await expect(page.locator('[data-turn-id="lu7"]')).toHaveCount(0);
    await input.dispatchEvent("compositionstart");
    await input.fill("第 8");
    await expect(hit).toHaveCount(0);
    await input.dispatchEvent("compositionend", { data: "第 8" });
    await expect(find.getByRole("status")).toHaveText("11/11");
    await expect(hit).toHaveAttribute("data-turn-id", "lu88");
    await expect.poll(highlightedText).toEqual(["第 8"]);
    await expect(page.locator("[data-turn-nav-mark][data-match]")).toHaveCount(11);
    await input.press("Enter");
    await expect(hit).toHaveAttribute("data-turn-id", "lu7");
    await input.press("Enter");
    await expect(hit).toHaveCount(1);
    await expect(hit).toHaveAttribute("data-turn-id", "lu79");
    await expect(page.locator('[data-turn-nav-mark="79"]')).toHaveAttribute("aria-current", "true");
    await expect(find.getByRole("status")).toHaveText("2/11");
    await input.press("Shift+Enter");
    await expect(hit).toHaveAttribute("data-turn-id", "lu7");

    await page.getByRole("button", { name: "回到底部", exact: true }).click();
    await expect(find).toBeHidden();
    await expect(hit).toHaveCount(0);
    await expect.poll(highlightedText).toEqual([]);
    await expect(composer).toBeFocused();
    await expect.poll(() => page.locator(".pragent-chat-scroll").evaluate((el) =>
      el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(4);
  });

  test("turn rail takes one Tab stop, previews on arrows and jumps only when activated", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/?scenario=long");
    const rail = page.getByRole("group", { name: "对话轮次" });
    const current = rail.locator('[aria-current="true"]');
    const last = rail.locator("[data-turn-nav-mark]").last();
    await expect(last).toHaveAttribute("aria-current", "true");
    await expect(rail.locator('button[tabindex="0"]')).toHaveCount(1);
    await current.focus();
    await page.keyboard.press("Home");
    await expect(rail.locator('[data-turn-nav-mark="0"]')).toBeFocused();
    await expect(page.locator("[data-turn-nav-preview]")).toContainText("第 1 轮");
    await expect(last).toHaveAttribute("aria-current", "true");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(current).toHaveAttribute("data-turn-nav-mark", "1");
    const landed = page.locator('[data-turn-landing="jump"]');
    await expect(landed).toHaveAttribute("data-turn-id", "lu1");
    expect(await landed.evaluate((el) => getComputedStyle(el, "::after").animationName)).toBe("none");
    await page.keyboard.press("Tab");
    await expect(rail.locator(":focus")).toHaveCount(0);
  });

  test("composer width grows with the window instead of staying fixed", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session");
    await page.locator("[data-turn-id]").first().waitFor();

    const composerWidth = () =>
      page.evaluate(() => {
        const box = document
          .querySelector('[data-composer-box="true"]')
          ?.closest(".dsw-shadow-composer");
        return box ? Math.round(box.getBoundingClientRect().width) : 0;
      });

    const narrow = await composerWidth();
    expect(narrow).toBeGreaterThan(600);

    await page.setViewportSize({ width: 1920, height: 1000 });
    await expect.poll(composerWidth).toBeGreaterThan(narrow + 100);
    const wide = await composerWidth();
    expect(wide).toBeGreaterThanOrEqual(940);
  });

  test("composer popovers stay above the sticky running status", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session&theme=dark&speed=slow");
    const composer = page.locator("[data-composer-input]");
    await composer.fill("检查输入框浮层层级");
    await composer.press("Enter");

    const runningStatus = page.locator('[role="status"][aria-live="polite"]');
    await expect(runningStatus).toBeVisible();
    // 避免每帧对状态条后方滚动的正文重新模糊，挤占输入框的绘制时间。
    await expect(runningStatus).toHaveCSS("backdrop-filter", "none");
    // hover() 会先滚动目标，可能让聊天区脱离贴底，连带隐藏运行状态条。
    const meter = page.locator('button[aria-label^="上下文已用"]');
    await expect(meter).toBeInViewport({ ratio: 1 });
    const box = (await meter.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const popover = page.getByRole("tooltip").filter({ hasText: "上下文窗口" });
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("缓存与费用");
    await expect(runningStatus).toBeVisible();

    // 在实际重叠处检查最上层的元素，避免浮层可见但部分文字被状态条挡住。
    const onTop = await popover.evaluate((panel) => {
      const status = document.querySelector('[role="status"][aria-live="polite"]')!;
      const a = status.getBoundingClientRect();
      const b = panel.getBoundingClientRect();
      const left = Math.max(a.left, b.left);
      const right = Math.min(a.right, b.right);
      const top = Math.max(a.top, b.top);
      const bottom = Math.min(a.bottom, b.bottom);
      if (left >= right || top >= bottom) return false;
      return panel.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
    });
    expect(onTop, "上下文窗口").toBe(true);
  });

  test("模型选择器紧邻左侧快捷入口，统计和发送按钮互不遮挡", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session&theme=light&computerUseModels");
    const shell = page.locator(".pragent-composer-shell");
    const plus = shell.getByRole("button", { name: "快捷输入与模式", exact: true });
    const model = shell.locator(".pragent-model-trigger");
    const meter = shell.locator('button[aria-label^="上下文已用"]');
    const actions = shell.locator(".pragent-composer-actions");
    await expect(model).toHaveCount(1);
    await expect(actions.locator(".pragent-model-trigger")).toHaveCount(0);
    await expect(meter).toBeVisible();
    const plusBox = (await plus.boundingBox())!;
    const modelBox = (await model.boundingBox())!;
    const meterBox = (await meter.boundingBox())!;
    const actionsBox = (await actions.boundingBox())!;
    const gap = modelBox.x - (plusBox.x + plusBox.width);
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(32);
    expect(modelBox.y).toBeCloseTo(plusBox.y, 0);
    expect(modelBox.x + modelBox.width).toBeLessThanOrEqual(meterBox.x);
    expect(meterBox.x + meterBox.width).toBeLessThanOrEqual(actionsBox.x);

    await model.click();
    const menu = shell.locator(".pragent-model-popover");
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate((el) => el.offsetWidth)).toBeLessThanOrEqual(328);
    await expect.poll(async () => (await menu.boundingBox())?.x).toBeCloseTo(modelBox.x, 0);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await page.setViewportSize({ width: 360, height: 550 });
    for (const control of [plus, model, meter, actions]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    await expect.poll(() => shell.evaluate((element) => {
      const boxes = Array.from(element.querySelectorAll(
        ".pragent-model-trigger, .pragent-metrics-trigger, .pragent-composer-actions"
      ), (button) => button.getBoundingClientRect());
      return boxes.some((a, i) => boxes.slice(i + 1).some((b) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top
      ));
    })).toBe(false);
    await model.click();
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(menu.getByRole("slider", { name: "推理等级" })).toBeInViewport({ ratio: 1 });
  });

  test("多供应商模型菜单紧凑排布，长列表只滚动模型区", async ({ page }) => {
    await page.goto("/?scenario=session&fingerprintModels&computerUseModels");
    const trigger = page.locator(".pragent-model-trigger");
    await expect(trigger).toContainText("Mock Sonnet");
    await page.evaluate(async () => {
      const { useConfigStore } = await import("/src/stores/useConfigStore.ts");
      await useConfigStore.getState().saveModels((models: import("../../src/types/ipc").ModelsConfig) => {
        const [source] = Object.values(models.providers);
        models.providers.studio = { ...source, name: "Studio" };
      });
    });
    await trigger.press("ArrowDown");
    const panel = page.locator(".pragent-model-popover");
    const list = panel.getByRole("menu", { name: "模型", exact: true });
    const rows = list.getByRole("menuitemradio");
    const slider = panel.getByRole("slider");
    await expect(rows).toHaveCount(8);
    await expect(rows.nth(4)).toContainText("Studio");
    expect(await panel.evaluate((el) => el.offsetWidth)).toBeLessThanOrEqual(352);
    expect(await panel.evaluate((el) => el.offsetHeight)).toBeLessThanOrEqual(332);
    await expect(rows.nth(4)).toBeInViewport({ ratio: 1 });
    await page.setViewportSize({ width: 360, height: 420 });
    await page.keyboard.press("End");
    await expect(rows.last()).toBeFocused();
    await expect(rows.last()).toBeInViewport({ ratio: 1 });
    await expect(rows.first()).not.toBeInViewport();
    await expect(panel).toBeInViewport({ ratio: 1 });
    await expect(slider).toBeInViewport({ ratio: 1 });
    expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  });

  test("renders TurnUsageBadge, TurnNavigator, and clean full-height chat stream without redundant header tabs", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session");

    // Ensure redundant Trajectory/Context/Stats view tabs are absent
    await expect(page.getByRole("tab", { name: "轨迹" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "上下文" })).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "统计" })).toHaveCount(0);

    // TurnUsageBadge pill opens anchored popover on click
    const usageBtn = page.locator("button.pragent-usage-badge").filter({ hasText: "42.1K" });
    await expect(usageBtn).toBeVisible();
    await usageBtn.click();
    await expect(page.getByRole("dialog", { name: "本轮用量" })).toBeVisible();
  });

  test("blinks the smooth caret at rest and restarts its blink phase after horizontal movement", async ({
    page,
  }) => {
    await page.goto("/?scenario=empty&theme=dark");
    const editor = page.locator("[data-composer-input]");
    await editor.click();
    await editor.type("caret");

    const blink = page.locator(".dsh-smooth-caret-blink");
    await expect(blink).toBeVisible();
    await expect
      .poll(() => blink.evaluate((el) => getComputedStyle(el).animationName), { timeout: 3000 })
      .toBe("dsh-caret-blink");
    await expect
      .poll(() => blink.evaluate((el) => getComputedStyle(el).animationDuration))
      .toBe("1.1s");
    await expect
      .poll(() => page.locator(".dsh-smooth-caret").evaluate((el) => getComputedStyle(el).transitionDuration))
      .toContain("0.11s");

    const blinkKey = await blink.getAttribute("data-blink-key");
    await page.keyboard.press("ArrowLeft");
    await expect
      .poll(() => blink.getAttribute("data-blink-key"), { timeout: 1000 })
      .not.toBe(blinkKey);
  });

  test("remeasures the smooth caret when the composer width changes", async ({ page }) => {
    await page.goto("/?scenario=session");
    const editor = page.locator("[data-composer-input]");
    await editor.click();
    await editor.type("caret follows layout changes ".repeat(3));

    const blink = page.locator(".dsh-smooth-caret-blink");
    await expect(blink).toBeVisible();
    const beforeKey = await blink.getAttribute("data-blink-key");

    // Simulate a sidebar/workbench resize without a window resize event.
    await editor.evaluate((el) => {
      (el.parentElement as HTMLElement).style.width = "240px";
    });

    await expect
      .poll(() => blink.getAttribute("data-blink-key"), { timeout: 2000 })
      .not.toBe(beforeKey);
    await expect(blink).toBeVisible();
  });

  test("keeps a single scrollbar in inline composer and advances smooth caret onto the new line after Shift+Enter", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session");

    const editor = page.locator("[data-composer-input]");
    await editor.click();
    await editor.type("first line");

    const offsetLine1 = await page.evaluate(() => {
      const caret = document.querySelector<HTMLElement>(".dsh-smooth-caret");
      const ed = document.querySelector<HTMLElement>("[data-composer-input]");
      return caret && ed ? caret.getBoundingClientRect().top - ed.getBoundingClientRect().top : null;
    });
    expect(offsetLine1).not.toBeNull();

    await page.keyboard.press("Shift+Enter");
    await page.waitForTimeout(120);

    const afterFirstBreak = await page.evaluate(() => {
      const caret = document.querySelector<HTMLElement>(".dsh-smooth-caret");
      const ed = document.querySelector<HTMLElement>("[data-composer-input]");
      return caret && ed
        ? { visible: true, offsetY: caret.getBoundingClientRect().top - ed.getBoundingClientRect().top }
        : { visible: false, offsetY: null };
    });
    if (afterFirstBreak.visible && afterFirstBreak.offsetY !== null) {
      expect(afterFirstBreak.offsetY).toBeGreaterThanOrEqual(offsetLine1! + 16);
    }

    await page.keyboard.press("Shift+Enter");
    await editor.type("third line");
    await page.waitForTimeout(120);

    const afterThirdLine = await page.evaluate(() => {
      const caret = document.querySelector<HTMLElement>(".dsh-smooth-caret");
      const ed = document.querySelector<HTMLElement>("[data-composer-input]");
      return {
        text: ed?.innerText ?? "",
        caretOffsetY:
          caret && ed ? caret.getBoundingClientRect().top - ed.getBoundingClientRect().top : null,
      };
    });
    expect(afterThirdLine.text).toContain("third line");
    expect(afterThirdLine.caretOffsetY).not.toBeNull();
    expect(afterThirdLine.caretOffsetY!).toBeGreaterThanOrEqual(offsetLine1! + 32);

    // Fill enough lines to force vertical overflow and verify only ONE vertical scroller exists in the box.
    const manyLines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
    await editor.fill(manyLines);
    const scrollerCount = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('[data-composer-box="true"]');
      if (!box) return -1;
      const all = [box, ...Array.from(box.querySelectorAll<HTMLElement>("*"))];
      return all.filter((el) => {
        const oy = getComputedStyle(el).overflowY;
        return (oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 2;
      }).length;
    });
    expect(scrollerCount).toBe(1);
  });

  test("submitting a tall foldable user prompt does not inflate bottom spacer or drop auto-stick", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=long&speed=slow");

    const editor = page.locator("[data-composer-input]");
    const tallPrompt = Array.from({ length: 35 }, (_, i) => `局部变量 行_${i + 1} = "${"x".repeat(24)}"`).join("\n");
    await editor.fill(tallPrompt);
    await editor.press("Enter");

    await expect(page.locator("[data-user-bubble]").last()).toHaveClass(/dsh-message-fold-collapsed/);

    const layout = await page.evaluate(() => {
      const spacer = document.querySelector<HTMLElement>('[data-bottom-spacer="true"]');
      const jumpBtn = document.querySelector('button[aria-label*="底部"], button[aria-label*="bottom" i]');
      return {
        spacerHeight: spacer ? Math.round(spacer.getBoundingClientRect().height) : 0,
        hasJumpButton: Boolean(jumpBtn),
      };
    });
    expect(layout.spacerHeight).toBeLessThanOrEqual(40);
    expect(layout.hasJumpButton).toBe(false);
  });

  test("enables the prompt purge per session and isolates it from other sessions", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=session");

    // The panel remains available from the composer's /purge command, but is no longer a sidebar tab.
    const openPurgePanel = async () => {
      const editor = page.locator("[data-composer-input]");
      await editor.click();
      await editor.fill("/purge");
      // Control+Enter sends; a bare Enter would pick the highlighted slash-command suggestion instead.
      await editor.press("Control+Enter");
    };
    const panel = page.getByRole("dialog", { name: /会话设置|Session settings/ });
    await openPurgePanel();
    await expect(panel).toBeVisible();
    await expect(page.getByRole("tab", { name: /^破限$|^Purge$/ })).toHaveCount(0);
    const purgeTitle = panel.getByText(/提示词重写（仅当前会话）|Session prompt rewrite/);
    await expect(purgeTitle).toBeVisible();
    await page.keyboard.press("Control+Shift+D");
    await expect(page.locator("#main-view-chat")).toBeVisible();

    await expect(purgeTitle).toBeVisible();
    // Strict is the upstream default mode; only the full built-in prompt is offered.
    await expect(page.getByRole("button", { name: /^严格$|^Strict$/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await expect(page.getByText(/^内置完整提示词$|^Built-in full prompt$/)).toBeVisible();

    // The master switch is per session and the composer pill mirrors it.
    const purgeSwitch = page.getByRole("switch", {
      name: /为此会话启用完整提示词|Enable the full prompt for this session/,
    });
    await purgeSwitch.click();
    await expect(page.getByText(/已开启 · 热生效|On · Live/)).toBeVisible();
    await expect(page.getByRole("button", { name: /提示词已重写|Purge On/ })).toBeVisible();

    // Switching the composition mode keeps the switch on.
    await page.getByRole("button", { name: /^替换$|^Replace$/ }).click();
    await expect(page.getByRole("button", { name: /^替换$|^Replace$/ })).toHaveAttribute(
      "aria-pressed",
      "true"
    );

    // `/purge off` affects only this session, never a global switch.
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    const editor = page.locator("[data-composer-input]");
    await editor.fill("/purge off");
    await editor.press("Enter");
    await expect(page.getByText(/已关闭，恢复 PRAgent 原生提示词|Disabled; native PRAgent prompt restored/)).toBeVisible();
    await expect(page.getByRole("button", { name: /提示词已重写|Purge On/ })).toHaveCount(0);

    // Re-enable, then switch sessions: the other conversation must start with purge off.
    await editor.fill("/purge on");
    await editor.press("Enter");
    await page.getByRole("button", { name: /提示词已重写|Purge On/ }).click();
    await expect(panel.getByText(/已开启 · 热生效|On · Live/)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    await page
      .locator("aside")
      .getByText(/重构侧边栏分组|Refactor sidebar grouping/)
      .first()
      .click();
    // Reopen through the composer entry so the selected session is reflected in the panel.
    await openPurgePanel();
    // The other conversation never inherited the switch: purge is off for it.
    await expect(page.getByText(/已关闭 · 原生提示词|Off · Native prompt/)).toBeVisible();
    await expect(page.getByRole("button", { name: /提示词已重写|Purge On/ })).toHaveCount(0);
  });

  test("attaches the goal bar to the composer beneath the timeline dock card", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto("/?scenario=session");
    await expect(page.locator('[data-composer-context-tray="true"]')).toBeHidden();
    await expect(page.locator('[data-goal-bar="true"]')).toHaveCount(0);

    await page.goto("/?scenario=session&dock=both&speed=slow");
    const tray = page.locator('[data-composer-context-tray="true"]');
    await expect(page.locator('[data-plugin-panel="dock"]')).toHaveCount(1);
    // 插件 iframe 在 mock 环境不会加载，先保持折叠，模拟 dock 上报高度后再展开。
    await expect(tray).toBeHidden();
    await setTimelineDockHeight(page, 40);
    await expect(tray).toBeVisible();
    const goalBar = page.locator('[data-goal-bar="true"]');
    await expect(goalBar).toBeVisible();
    await expect(goalBar).toContainText("优化任务树与目标卡片的复合展示布局");
    await expect(page.getByText("目标 1/20", { exact: true })).toHaveCount(0);

    const editor = page.locator("[data-composer-input]");
    await editor.fill("继续执行");
    await editor.press("Enter");

    const statusPill = page.locator('[role="status"][aria-live="polite"]').last();
    await expect(statusPill).toBeVisible();
    const geometry = await page.evaluate(() => {
      const trayEl = document.querySelector<HTMLElement>('[data-composer-context-tray="true"]');
      const barEl = document.querySelector<HTMLElement>('[data-goal-bar="true"]');
      const shellEl = barEl?.closest<HTMLElement>(".pragent-composer-shell");
      const pillEl = Array.from(
        document.querySelectorAll<HTMLElement>('[role="status"][aria-live="polite"]')
      ).at(-1);
      if (!trayEl || !barEl || !shellEl || !pillEl) return null;
      const trayBox = trayEl.getBoundingClientRect();
      const barBox = barEl.getBoundingClientRect();
      const shellBox = shellEl.getBoundingClientRect();
      const pillBox = pillEl.getBoundingClientRect();
      return {
        trayTop: Math.round(trayBox.top),
        trayBottom: Math.round(trayBox.bottom),
        trayHeight: Math.round(trayBox.height),
        barWidth: Math.round(barBox.width),
        barTop: Math.round(barBox.top),
        shellWidth: Math.round(shellBox.width),
        pillWidth: Math.round(pillBox.width),
        pillBottom: Math.round(pillBox.bottom),
        attachedToShell: shellEl.contains(barEl),
      };
    });
    expect(geometry).not.toBeNull();
    expect(geometry!.attachedToShell).toBe(true);
    expect(geometry!.trayBottom).toBeLessThanOrEqual(geometry!.barTop);
    expect(geometry!.trayHeight).toBeLessThanOrEqual(80);
    expect(geometry!.pillBottom).toBeLessThanOrEqual(geometry!.trayTop + 1);
    expect(Math.abs(geometry!.barWidth - geometry!.shellWidth)).toBeLessThanOrEqual(3);
    expect(geometry!.pillWidth).toBeLessThan(geometry!.shellWidth * 0.65);

    await setTimelineDockHeight(page, 1);
    await expect(tray).toBeHidden();
  });

  test("sidebar keeps new session at the top, opens projects from the workspace header and settings from the logo", async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 500 });
    await page.goto("/?scenario=session");
    const sidebar = page.getByRole("complementary").first();
    const topActions = sidebar.getByTestId("sidebar-top-actions");

    await expect(topActions.getByRole("button")).toHaveCount(1);
    await expect(topActions.getByRole("button", { name: "新建会话", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: "新建独立会话", exact: true })).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: "导入会话", exact: true })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: "搜索工作区或会话...", exact: true })).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: /^(全部展开|全部折叠)$/ })).toHaveCount(0);

    await sidebar.getByRole("button", { name: /^软件设置/ }).click();
    const dialog = page.getByRole("dialog", { name: "设置", exact: true });
    await expect(dialog.getByRole("button", { name: "通用", exact: true })).toHaveAttribute("aria-current", "page");
    await dialog.getByRole("button", { name: "模型", exact: true }).click();
    await expect(dialog.getByText("工作区模型预设", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText("工作区备用模型", { exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // The workspace header exposes "添加工作区" with a local/remote menu; picking the local
    // entry opens the directory picker and creates a session in that workspace.
    await sidebar.getByRole("button", { name: "添加工作区", exact: true }).click();
    await sidebar.getByRole("menuitem", { name: "本地工作区…", exact: true }).click();
    await expect.poll(() => page.evaluate(() =>
      window.__PRAGENT_MOCK__?.calls.filter((call) =>
        call === "workspace_pick_directory" || call === "session_create"
      )
    )).toEqual(["workspace_pick_directory", "session_create"]);
  });

  test("turn rail hides its scrollbar and previews one turn beside the hovered mark", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/?scenario=long");

    const rail = page.locator("[data-turn-nav-rail]");
    await expect(rail).toBeVisible();
    await expect(rail).toHaveCSS("scrollbar-width", "none");

    await page.locator('[data-turn-nav-mark="80"]').hover();
    const preview = page.locator("[data-turn-nav-preview]");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("第 81 轮");
    await expect(preview).toContainText("value80");
  });

  test("turn rail and reading width handle leave the disclosure clickable at large font sizes", async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 720 });
    await page.goto("/?scenario=long&jobs=sample");
    const rail = page.locator("[data-turn-nav-rail]");
    const toggle = page.locator(".pragent-task-toggle").last();
    const composer = page.locator(".pragent-composer-shell");
    await expect(rail).toBeVisible();
    await expect(page.locator("[data-activity-rail]")).toBeVisible();
    await page.evaluate(async () => {
      const { useAppStore } = await import("/src/stores/useAppStore.ts");
      useAppStore.getState().setFontSize(17);
    });
    await expect(toggle).toBeInViewport();
    const initial = (await composer.boundingBox())!;
    for (const position of ["left-center", "left-top", "right-center"] as const) {
      await page.evaluate(async (turnNavPosition) => {
        const { useAppStore } = await import("/src/stores/useAppStore.ts");
        useAppStore.getState().setExperiencePrefs({ turnNavPosition });
      }, position);
      await expect.poll(async () => {
        const nav = (await rail.boundingBox())!;
        const turn = (await page.locator("[data-turn-id]").last().boundingBox())!;
        const handle = (await page.locator('[data-chat-width-handle="left"]').boundingBox())!;
        return Math.min(turn.x - handle.x - handle.width, position === "right-center"
          ? nav.x - turn.x - turn.width : handle.x - nav.x - nav.width);
      }).toBeGreaterThanOrEqual(0);
      const nav = (await rail.boundingBox())!;
      expect(nav.y + nav.height).toBeLessThan((await page.locator(".dsw-composer-seat").boundingBox())!.y);
      await expect(rail.locator('[aria-current="true"]')).toBeInViewport({ ratio: 1 });
      const box = (await composer.boundingBox())!;
      expect(box.x).toBeCloseTo(initial.x, 0);
      expect(box.width).toBeCloseTo(initial.width, 0);
      const arrow = (await toggle.boundingBox())!;
      await page.mouse.click(arrow.x + 7, arrow.y + arrow.height / 2);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
    }
    await page.setViewportSize({ width: 820, height: 580 });
    await expect(rail).toBeHidden();
    await page.setViewportSize({ width: 1024, height: 475 });
    await expect(rail.locator('[aria-current="true"]')).toBeInViewport({ ratio: 1 });
    const resized = (await rail.boundingBox())!;
    expect(resized.y + resized.height).toBeLessThan((await page.locator(".dsw-composer-seat").boundingBox())!.y);
  });

  test("shows a stale session reasoning level instead of falling back to off", async ({ page }) => {
    // The mock model does not advertise "max"; a session started at that level (e.g. before
    // an app update narrowed the tiers) must clamp for display rather than render "Off".
    await page.goto("/?scenario=session&thinking=stale");

    const trigger = page.getByRole("button", { name: /Mock Sonnet/ }).first();
    await expect(trigger).toBeVisible();
    await expect(trigger).not.toContainText(/·\s*Off/);
    await expect(trigger).toContainText("XHigh");

    await trigger.click();
    const slider = page.getByRole("slider", { name: /推理|Reasoning/i });
    await expect(slider).toHaveAttribute("aria-valuetext", "XHigh");
  });

  test("resizes chat reading column symmetrically without changing the composer, and persists across reload", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?scenario=session");
    await page.locator("[data-turn-id]").first().waitFor();

    const measureContentWidth = () =>
      page.evaluate(() => {
        const content = document
          .querySelector("[data-turn-id]")
          ?.closest('[class*="--dsh-chat-content-width"]');
        return content ? Math.round(content.getBoundingClientRect().width) : 0;
      });
    const measureComposerWidth = () =>
      page.evaluate(() => {
        const box = document
          .querySelector('[data-composer-box="true"]')
          ?.closest(".dsw-shadow-composer");
        return box ? Math.round(box.getBoundingClientRect().width) : 0;
      });

    const initialContentW = await measureContentWidth();
    const initialComposerW = await measureComposerWidth();
    expect(initialContentW).toBeGreaterThan(900);

    // Drag left edge inward (+90px right) -> narrows column symmetrically (~180px).
    const leftHandle = page.locator('[data-chat-width-handle="left"]');
    await expect(leftHandle).toBeVisible();
    const leftBox = (await leftHandle.boundingBox())!;
    const startX = leftBox.x + leftBox.width / 2;
    const startY = leftBox.y + leftBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 90, startY, { steps: 6 });
    await expect(page.locator("[data-chat-width-hud]")).toBeVisible();
    await page.mouse.up();

    const narrowedW = await measureContentWidth();
    expect(narrowedW).toBeLessThan(initialContentW - 120);
    expect(Math.abs((await measureComposerWidth()) - initialComposerW)).toBeLessThanOrEqual(2);
    await expect(page.locator("html")).toHaveAttribute("data-chat-width-mode", "custom");

    // Reload and verify width persists across sessions.
    await page.reload();
    await page.locator("[data-turn-id]").first().waitFor();
    await expect(page.locator("html")).toHaveAttribute("data-chat-width-mode", "custom");
    expect(Math.abs((await measureContentWidth()) - narrowedW)).toBeLessThanOrEqual(2);

    // Right edge no longer exposes a resize handle; only the left edge resizes the column.
    await expect(page.locator('[data-chat-width-handle="right"]')).toHaveCount(0);

    // Drag left edge outward (-50px left) -> widens column symmetrically (~100px).
    const leftBox2 = (await leftHandle.boundingBox())!;
    const wStartX = leftBox2.x + leftBox2.width / 2;
    const wStartY = leftBox2.y + leftBox2.height / 2;
    await page.mouse.move(wStartX, wStartY);
    await page.mouse.down();
    await page.mouse.move(wStartX - 50, wStartY, { steps: 6 });
    await page.mouse.up();

    const widenedW = await measureContentWidth();
    expect(widenedW).toBeGreaterThan(narrowedW + 60);

    // Double-click the handle -> resets back to responsive auto width.
    await leftHandle.dblclick();
    await expect(page.locator("html")).toHaveAttribute("data-chat-width-mode", "auto");
    await expect.poll(measureContentWidth).toBeGreaterThanOrEqual(initialContentW - 2);
  });

  test("resizes composer width by dragging its borders and persists across reload", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/?scenario=session");
    await page.locator("[data-turn-id]").first().waitFor();

    const measureComposerWidth = () =>
      page.evaluate(() => {
        const box = document
          .querySelector('[data-composer-box="true"]')
          ?.closest(".dsw-shadow-composer");
        return box ? Math.round(box.getBoundingClientRect().width) : 0;
      });

    const initialW = await measureComposerWidth();
    expect(initialW).toBeGreaterThan(600);
    await expect(page.locator("html")).toHaveAttribute("data-composer-width-mode", "auto");

    const rightHandle = page.locator('[data-composer-width-handle="right"]');
    await expect(rightHandle).toBeVisible();
    const rightBox = (await rightHandle.boundingBox())!;
    const startX = rightBox.x + rightBox.width / 2;
    const startY = rightBox.y + rightBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 60, startY, { steps: 5 });
    await expect(page.locator("[data-composer-width-hud]")).toBeVisible();
    await page.mouse.up();

    const widenedW = await measureComposerWidth();
    expect(widenedW).toBeGreaterThan(initialW + 80);
    await expect(page.locator("html")).toHaveAttribute("data-composer-width-mode", "custom");

    await page.reload();
    await page.locator("[data-turn-id]").first().waitFor();
    await expect(page.locator("html")).toHaveAttribute("data-composer-width-mode", "custom");
    expect(Math.abs((await measureComposerWidth()) - widenedW)).toBeLessThanOrEqual(2);

    const leftHandle = page.locator('[data-composer-width-handle="left"]');
    await leftHandle.dblclick();
    await expect(page.locator("html")).toHaveAttribute("data-composer-width-mode", "auto");
    await expect.poll(measureComposerWidth).toBeLessThanOrEqual(initialW + 2);
  });
});
