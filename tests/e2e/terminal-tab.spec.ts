import { expect, test } from "@playwright/test";

async function openTerminal(page: import("@playwright/test").Page) {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setActiveMainView("terminal");
  });
  const panel = page.locator("#main-view-terminal");
  await expect(panel.getByRole("tab").first()).toBeVisible({ timeout: 15_000 });
  await expect(panel.locator(".xterm:visible")).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(300);
  return panel;
}

test("directoryRequest set while terminal is visible spawns immediately and is consumed", async ({ page }) => {
  const panel = await openTerminal(page);
  await expect(panel.getByRole("tab")).toHaveCount(1);
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const { useTerminalStore } = await import("/src/stores/useTerminalStore.ts");
    useTerminalStore.setState({ directoryRequest: { cwd: useWorkspaceStore.getState().cwd, directory: "src/lib" } });
  });
  await expect.poll(async () => page.evaluate(async () => {
    const { useTerminalStore } = await import("/src/stores/useTerminalStore.ts");
    return useTerminalStore.getState().directoryRequest;
  }), { timeout: 5_000 }).toBeNull();
  await expect(panel.getByRole("tab")).toHaveCount(2, { timeout: 8_000 });
});

test("rename Escape and Enter restore keyboard focus to the terminal tab", async ({ page }) => {
  const panel = await openTerminal(page);
  const firstTab = panel.getByRole("tab").first();
  await firstTab.dblclick();
  const input = panel.locator(".pragent-term-strip input[type='text']").first();
  await expect(input).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(firstTab).toBeFocused();

  await firstTab.dblclick();
  await expect(input).toBeVisible();
  await input.fill("自定义终端");
  await page.keyboard.press("Enter");
  await expect(firstTab).toBeFocused();
  await expect(firstTab).toContainText("自定义终端");
});

test("terminal search highlights at display column after wide CJK characters", async ({ page }) => {
  const panel = await openTerminal(page);
  await page.evaluate(async () => {
    const { useTerminalStore } = await import("/src/stores/useTerminalStore.ts");
    const activeId = [...useTerminalStore.getState().activeByCwd.values()][0];
    window.dispatchEvent(new CustomEvent(`pty-data-${activeId}`, { detail: "\r\nPRE 中文测试 TARGETWORD END\r\n" }));
  });
  await page.waitForTimeout(300);
  await panel.locator('button[aria-label="查找终端输出..."]').click();
  await panel.locator(".pragent-term-search input").fill("TARGETWORD");
  await expect(panel.locator(".pragent-term-search [role='status']")).toHaveText("1/1", { timeout: 8_000 });
  await page.waitForTimeout(200);

  const selCols = await page.evaluate(() => {
    const visXterm = Array.from(document.querySelectorAll<HTMLElement>(".xterm")).find((x) => x.getBoundingClientRect().width > 0)!;
    const screen = visXterm.querySelector(".xterm-screen") as HTMLElement;
    const rows = visXterm.querySelector(".xterm-rows") as HTMLElement;
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
    probe.textContent = "X".repeat(100);
    rows.appendChild(probe);
    const cellWidth = probe.getBoundingClientRect().width / 100;
    probe.remove();
    const rects = Array.from(visXterm.querySelectorAll<HTMLElement>(".xterm-selection div"))
      .filter((d) => d.getBoundingClientRect().width > 0 && d.getBoundingClientRect().width < cellWidth * 30)
      .map((d) => ({
        startCol: (d.getBoundingClientRect().left - screen.getBoundingClientRect().left) / cellWidth,
        span: d.getBoundingClientRect().width / cellWidth,
      }));
    return rects;
  });
  expect(selCols.length).toBe(1);
  expect(Math.abs(selCols[0].startCol - 13)).toBeLessThan(0.5);
  expect(Math.abs(selCols[0].span - 10)).toBeLessThan(0.5);
});
