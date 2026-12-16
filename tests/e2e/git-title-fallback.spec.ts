import { expect, test } from "@playwright/test";

test("Git badge starts where the composer's left rounded corner ends", async ({ page }) => {
  await page.goto("/?scenario=session&theme=dark");
  const badge = page.getByRole("button", {
    name: /点击在变更视图查看当前分支改动|View current branch changes/i,
  });
  const composer = page.locator(".dsw-shadow-composer");
  await expect(badge).toBeVisible();
  await expect(composer).toBeVisible();
  const geometry = await page.evaluate(() => {
    const badgeEl = document.querySelector<HTMLElement>(
      'button[aria-label*="查看当前分支改动"], button[aria-label*="View current branch changes"]'
    );
    const composerEl = document.querySelector<HTMLElement>(".dsw-shadow-composer");
    if (!badgeEl || !composerEl) return null;
    const badgeBox = badgeEl.getBoundingClientRect();
    const composerBox = composerEl.getBoundingClientRect();
    const radius = parseFloat(getComputedStyle(composerEl).borderTopLeftRadius) || 0;
    return {
      radius,
      leftDelta: Math.abs(badgeBox.left - (composerBox.left + radius)),
      verticalGap: composerBox.top - badgeBox.bottom,
    };
  });
  expect(geometry).not.toBeNull();
  expect(geometry!.radius).toBeGreaterThan(0);
  expect(geometry!.leftDelta).toBeLessThanOrEqual(1);
  expect(geometry!.verticalGap).toBeGreaterThanOrEqual(4);
  expect(geometry!.verticalGap).toBeLessThanOrEqual(16);
});

test("a clean Git snapshot clears the titlebar line counts instead of replaying edit-tool stats", async ({
  page,
}) => {
  await page.goto("/?scenario=session&theme=dark&git=clean");
  const branchPill = page.getByRole("button", {
    name: /点击在变更视图查看当前分支改动|View current branch changes/i,
  });
  await expect(branchPill).toBeVisible();
  await expect(branchPill).toContainText("fix/format-duration");

  // The transcript still contains the edit tool result (+4/-2); a loaded, clean snapshot is
  // authoritative and must not fall back to those historical numbers.
  await expect(branchPill).not.toContainText("+4");
  await expect(branchPill).not.toContainText("-2");
});

test("refreshes the titlebar after external edits and commits without reopening the session", async ({ page }) => {
  await page.goto("/?scenario=session&git=clean");
  const branchPill = page.getByRole("button", {
    name: /点击在变更视图查看当前分支改动|View current branch changes/i,
  });
  await expect(branchPill).toContainText("fix/format-duration");

  await page.evaluate(() => {
    const file = { path: "external.txt", status: "M", addedLines: 8, removedLines: 3, hunks: [] };
    window.__PRAGENT_MOCK__!.externalGitDiff = {
      isGitRepo: true, branch: "fix/format-duration", files: [file], staged: [], unstaged: [file],
    };
  });
  await expect(branchPill).toContainText("+8");
  await expect(branchPill).toContainText("-3");

  await page.evaluate(() => {
    window.__PRAGENT_MOCK__!.externalGitDiff = {
      isGitRepo: true, branch: "fix/format-duration", files: [], staged: [], unstaged: [],
    };
  });
  await expect(branchPill).not.toContainText(/\+\d|−\d|-\d/);
});

test("pauses automatic Git reads while hidden and catches up when the window returns", async ({ page }) => {
  await page.clock.install();
  await page.goto("/?scenario=session&git=clean");
  const branchPill = page.getByRole("button", {
    name: /点击在变更视图查看当前分支改动|View current branch changes/i,
  });
  await expect(branchPill).toContainText("fix/format-duration");

  const gitReads = () => page.evaluate(() =>
    window.__PRAGENT_MOCK__!.calls.filter((call) => call === "workspace_git_status_and_diff").length
  );
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const readsWhileHidden = await gitReads();
  await page.clock.runFor(6_000);
  expect(await gitReads()).toBe(readsWhileHidden);

  // Freeze the polling clock so only a window event can trigger the next read.
  // Leave headroom for the protocol round-trip while the installed clock still ticks.
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 2_000));
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(gitReads).toBe(readsWhileHidden + 1);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(gitReads).toBe(readsWhileHidden + 2);
});
