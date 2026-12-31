import { expect, test } from "@playwright/test";

test("closing session import dialog never crashes the app and can be reopened", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(err.message));

  await page.goto("/?e2e=1", { waitUntil: "domcontentloaded" });
  const openImport = page.getByTestId("sidebar-import-session");
  await expect(openImport).toBeVisible();
  await openImport.click();
  const dialog = page.getByTestId("session-import-modal");
  await expect(dialog).toBeVisible();

  await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
  await expect(dialog).toBeHidden();

  // Main shell must still be mounted (a hooks-order crash replaces the whole app with ErrorBoundary).
  await expect(openImport).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(pageErrors).toEqual([]);

  // Can open and close a second time via the header close button.
  await openImport.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "关闭", exact: true }).first().click();
  await expect(dialog).toBeHidden();
  await expect(openImport).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("session tree dialog renders its closing state before unmounting", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await page.evaluate(async () => {
    const store = await import("/src/stores/useAppStore.ts");
    (window as unknown as { __appStore: typeof store.useAppStore }).__appStore = store.useAppStore;
  });
  await page.evaluate(() =>
    (window as unknown as { __appStore: { setState(p: Record<string, boolean>): void } }).__appStore
      .setState({ treeModalOpen: true })
  );

  const dialog = page.locator('[role="dialog"][data-state]');
  await expect(dialog.first()).toBeVisible();
  await expect(dialog.first()).toHaveAttribute("data-state", "open");

  await page.evaluate(() =>
    (window as unknown as { __appStore: { setState(p: Record<string, boolean>): void } }).__appStore
      .setState({ treeModalOpen: false })
  );
  // During the exit window the dialog stays mounted in "closing" state rather than vanishing on the first frame.
  await expect.poll(() => dialog.count(), { timeout: 60 }).toBe(1);
  await expect(dialog.first()).toHaveAttribute("data-state", "closing");
  await expect(dialog).toHaveCount(0, { timeout: 2000 });
});
