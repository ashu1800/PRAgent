import { test, expect } from "@playwright/test";

test("imports a ZCode session from the sidebar import dialog", async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto("/?e2e=1");
  await expect(page.getByTestId("sidebar-import-session")).toBeVisible();
  await page.getByTestId("sidebar-import-session").click();

  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("combobox")).toHaveCount(0);
  await expect(dialog).not.toContainText("导入到");
  await expect(dialog).not.toContainText("存储位置");
  const rescan = dialog.getByTestId("session-import-rescan");
  await expect(rescan).toBeVisible();
  await expect(rescan).toHaveAccessibleName("重新扫描");
  await expect(rescan).toHaveText("");
  await expect(page.getByTestId("session-import-source-zcode")).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await expect(page.getByText("ZCode 历史会话")).toBeVisible();

  await page.getByTestId("session-import-source-dsh").click();
  await expect(page.getByText("DeepSeek Harness 历史会话")).toBeVisible();
  await page.getByTestId("session-import-source-zcode").click();

  const folders = dialog.getByTestId("session-import-folders");
  await expect(folders).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toHaveCount(0);

  await folders.getByRole("button", { name: /other-project/ }).click();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toHaveCount(0);

  await folders.getByRole("button", { name: /全部文件夹/ }).click();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-zcode-mock-3")).toBeVisible();

  const row = page.getByTestId("session-import-row-zcode-mock-1");
  await row.getByRole("checkbox").click();
  await expect(page.getByText("已选 1 个会话")).toBeVisible();
  await page.getByTestId("session-import-apply").click();
  await expect(dialog.getByText("已导入 1 个会话")).toBeVisible();
});

test("keeps the import dialog open until an explicit close button is used", async ({ page }) => {
  await page.goto("/?e2e=1", { waitUntil: "domcontentloaded" });
  const openImport = page.getByTestId("sidebar-import-session");
  await openImport.click();
  const dialog = page.getByTestId("session-import-modal");
  const checkbox = dialog.getByTestId("session-import-row-zcode-mock-1").getByRole("checkbox");
  await checkbox.click();
  await expect(checkbox).toBeChecked();

  const bounds = (await dialog.boundingBox())!;
  await page.mouse.click(bounds.x / 2, bounds.y + bounds.height / 2);
  await expect(dialog).toBeVisible();
  await expect(checkbox).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  await expect(checkbox).toBeChecked();

  const close = dialog.getByRole("button", { name: "关闭", exact: true });
  await close.last().click();
  await expect(dialog).toBeHidden();
  await openImport.click();
  await close.first().click();
  await expect(dialog).toBeHidden();
});

test("caps one import batch at 50 sessions and keeps the rest selectable after clearing", async ({
  page,
}) => {
  await page.goto("/?e2e=1&importBulk=1");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog.getByTestId("session-import-row-bulk-0")).toBeVisible();

  const selectAll = dialog.getByRole("button", { name: "全选可导入" });
  await selectAll.click();
  await expect(page.getByText("已选 50 个会话")).toBeVisible();
  await expect(selectAll).toBeDisabled();
  await expect(page.getByText("单次最多导入 50 个会话")).toBeVisible();

  // The first row past the cap stays unticked and disabled instead of silently dropping.
  await expect(dialog.getByTestId("session-import-row-bulk-49").getByRole("checkbox")).toBeDisabled();

  await dialog.getByTestId("session-import-row-bulk-0").getByRole("checkbox").click();
  await expect(page.getByText("已选 49 个会话")).toBeVisible();
  await expect(selectAll).toBeEnabled();
  await expect(dialog.getByTestId("session-import-row-bulk-49").getByRole("checkbox")).toBeEnabled();
});

test("a slow scan for another source does not clear the visible selection", async ({ page }) => {
  await page.goto("/?e2e=1&importDelay=dsh");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  const row = dialog.getByTestId("session-import-row-zcode-mock-1");
  await expect(row).toBeVisible();

  // Start a slow DSH scan, then switch back to the already-cached ZCode list and tick a row.
  await page.getByTestId("session-import-source-dsh").click();
  await page.getByTestId("session-import-source-zcode").click();
  await row.getByRole("checkbox").click();
  await expect(page.getByText("已选 1 个会话")).toBeVisible();

  // When the DSH scan lands it belongs to the hidden source and must not reset ZCode.
  await page.waitForTimeout(1_600);
  await expect(page.getByText("已选 1 个会话")).toBeVisible();
  await expect(row.getByRole("checkbox")).toBeChecked();
});

test("shows non-fatal scan warnings without hiding importable sessions", async ({ page }) => {
  await page.goto("/?e2e=1&importWarn=1");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  const warning = dialog.getByTestId("session-import-warnings");
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("已恢复有效前缀");
  await expect(dialog.getByTestId("session-import-row-zcode-mock-1")).toBeVisible();

  await dialog.getByTestId("session-import-row-zcode-mock-1").getByRole("checkbox").click();
  await dialog.getByTestId("session-import-apply").click();
  await expect(dialog.getByText("已导入 1 个会话")).toBeVisible();
  await expect(dialog.getByText("导入时仅保留了有效前缀")).toBeVisible();
});

test("import dialog background follows the active theme and palette", async ({ page }) => {
  await page.goto("/?e2e=1&theme=light");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog).toBeVisible();

  const readDialog = () =>
    dialog.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        background: style.backgroundColor,
        layers: style.backgroundImage,
        border: style.borderTopColor,
      };
    });

  const light = await readDialog();
  const lightElevated = await page.locator("html").evaluate((root) => {
    const probe = document.createElement("span");
    probe.style.backgroundColor = "var(--ui-bg-elevated)";
    root.appendChild(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  });
  expect(light.background).toBe(lightElevated);

  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setExperiencePrefs({ palettePreset: "forest" });
  });
  await expect(page.locator("html")).toHaveAttribute("data-palette", "forest");
  await expect.poll(async () => (await readDialog()).layers).not.toBe(light.layers);
  const forest = await readDialog();

  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setTheme("dark");
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(async () => (await readDialog()).background).not.toBe(light.background);
  const dark = await readDialog();
  expect(dark.layers).not.toBe(forest.layers);
});

test("lists Claude Code, Codex CLI, and generic JSONL import sources", async ({ page }) => {
  await page.goto("/?e2e=1");
  await page.getByTestId("sidebar-import-session").click();
  const dialog = page.getByTestId("session-import-modal");

  await page.getByTestId("session-import-source-claude-code").click();
  await expect(page.getByText("Claude Code 历史会话", { exact: true })).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-claude-mock-1")).toBeVisible();

  await page.getByTestId("session-import-source-codex").click();
  await expect(page.getByText("Codex CLI 历史会话", { exact: true })).toBeVisible();
  await expect(dialog.getByTestId("session-import-row-codex-mock-1")).toBeVisible();

  await page.getByTestId("session-import-source-generic").click();
  await expect(page.getByText("通用 JSONL 历史会话", { exact: true })).toBeVisible();
  await dialog.getByTestId("session-import-row-generic-mock-1").getByRole("checkbox").click();
  await page.getByTestId("session-import-apply").click();
  await expect(dialog.getByText("已导入 1 个会话")).toBeVisible();
});
