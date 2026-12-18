import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";
import { pickOption } from "./select-helpers";

async function openChanges(page: Page, git: "review" | "stale" | "hunks") {
  await page.goto(`/?scenario=session&git=${git}`);
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await openMainView(page, "变更");
}

async function stageNotes(page: Page) {
  await expect(page.getByRole("tab", { name: "未暂存 (2)" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: /docs\/new-notes\.md/ }).click();
  await expect(page.getByText("notes from the worktree")).toBeVisible();
  await page.getByRole("button", { name: "暂存整个文件" }).click();
  await expect(page.getByRole("tab", { name: "未暂存 (1)" })).toBeVisible();
  await page.getByRole("tab", { name: "已暂存 (1)" }).click();
  await expect(page.getByText("docs/new-notes.md (A)")).toBeVisible();
  await expect(page.getByRole("button", { name: "暂存整个文件" })).toHaveCount(0);
}

async function confirmCommit(page: Page) {
  await page.getByRole("button", { name: "提交暂存区", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "提交暂存区" });
  await expect(dialog).toContainText("不运行 Git hooks、不签名、不推送");
  await dialog.getByPlaceholder("提交说明").fill("Add reviewed notes");
  await dialog.getByRole("button", { name: "提交暂存区", exact: true }).click();
}

test("stages an untracked file and commits only after explicit confirmation", async ({ page }) => {
  await openChanges(page, "review");
  await stageNotes(page);
  await page.getByRole("button", { name: "提交暂存区", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "提交暂存区" });
  await expect(dialog.getByRole("button", { name: "提交暂存区", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(page.getByRole("tab", { name: "已暂存 (1)" })).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("workspace_git_commit");

  await confirmCommit(page);
  await expect(page.getByRole("status").filter({ hasText: "提交成功：abc1234" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "已暂存 (0)" })).toBeVisible();
  await page.getByRole("tab", { name: "未暂存 (1)" }).click();
  await expect(
    page.locator("#main-view-changes").getByRole("button", { name: /src\/lib\/format\.ts/ })
  ).toBeVisible();
});

test("reports a stale review and refreshes without losing staged changes", async ({ page }) => {
  await openChanges(page, "stale");
  await stageNotes(page);
  await confirmCommit(page);
  await expect(page.getByRole("alert")).toContainText("暂存内容已变化，请重新审查再提交");
  await expect(page.getByRole("tab", { name: "已暂存 (1)" })).toBeVisible();
  await expect(page.getByText("docs/new-notes.md (A)")).toBeVisible();
  await confirmCommit(page);
  await expect(page.getByRole("status").filter({ hasText: "提交成功：abc1234" })).toBeVisible();
});

test("locates a selected hunk and adds only its reference to the unsent chat draft", async ({ page }) => {
  await page.goto("/?scenario=session&git=hunks");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("原有草稿");
  await openMainView(page, "变更");
  await page.getByRole("button", { name: /docs\/new-notes\.md/ }).click();
  await expect(page.getByText("notes from the worktree")).toBeVisible();
  await pickOption(page, page.getByRole("combobox", { name: "差异块", exact: true }), "1");
  await expect(page.getByText("second section of notes")).toBeVisible();
  await expect(page.getByText("notes from the worktree")).toHaveCount(0);
  await page.getByRole("button", { name: "引用到草稿" }).click();
  await expect(page.locator("#main-tab-chat")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => composer.innerText()).toBe('原有草稿\n\n请查看未暂存差异："docs/new-notes.md" -20,0 +21,1（以审查时的行号定位）。');
  await expect(page.getByRole("status").filter({ hasText: "引用已添加到当前对话草稿，未发送。" })).toBeVisible();
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls);
  expect(calls).not.toContain("agent_prompt");
  expect(calls).not.toContain("workspace_git_stage");
});

test("unstages a single file without discarding its worktree diff", async ({ page }) => {
  await openChanges(page, "review");
  await stageNotes(page);
  await page.getByRole("button", { name: "取消暂存" }).click();
  await expect(page.getByRole("tab", { name: "已暂存 (0)" })).toBeVisible();
  await page.getByRole("tab", { name: "未暂存 (2)" }).click();
  await page.getByRole("button", { name: /docs\/new-notes\.md/ }).click();
  await expect(page.getByText("notes from the worktree")).toBeVisible();
});

test("changes and files can locate the same source in both directions", async ({ page }) => {
  await openChanges(page, "review");
  const changes = page.locator("#main-view-changes");
  await changes.getByRole("button", { name: /src\/lib\/format\.ts/ }).click();
  await changes.getByRole("button", { name: "在文件视图中打开" }).click();

  const files = page.locator("#main-view-files");
  await expect(files).toBeVisible();
  await expect(files.getByText("src/lib/format.ts", { exact: true })).toBeVisible();
  await files.getByRole("button", { name: "在变更视图中查看" }).click();
  await expect(changes).toBeVisible();
  await expect(changes.getByText("src/lib/format.ts (M)", { exact: true })).toBeVisible();
});

test("long Git diffs keep file names and hunk controls in view when scrolling", async ({ page }) => {
  await openChanges(page, "review");
  await page.evaluate(() => {
    const lines = Array.from({ length: 410 }, (_, i) => ({ kind: "add" as const, newLine: i + 1, content: "x".repeat(120) }));
    const file = {
      path: "src/components/packages/workbench/preview/helpers/format.ts", status: "M", addedLines: lines.length, removedLines: 0,
      hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: lines.length, lines }],
    };
    window.__PRAGENT_MOCK__!.externalGitDiff = {
      isGitRepo: true, branch: "fix/format-duration", files: [file], staged: [], unstaged: [file],
    };
  });
  const changes = page.locator("#main-view-changes");
  await changes.getByRole("button", { name: "刷新 Git Diff" }).click();
  const pane = changes.getByTestId("changes-diff-pane");
  const rows = pane.locator(".pragent-diff-row");
  await expect(rows).toHaveCount(400);
  await page.setViewportSize({ width: 360, height: 580 });
  const name = pane.getByText("format.ts", { exact: true });
  await expect(name).toBeInViewport({ ratio: 1 });
  expect(await name.evaluate((el) => el.scrollWidth === el.clientWidth)).toBe(true);
  const hunk = pane.getByRole("combobox", { name: "差异块" });
  const before = await hunk.boundingBox();
  const diff = pane.getByRole("group", { name: "代码差异" });
  const gutter = rows.first().locator(".pragent-diff-gutter");
  const left = (await gutter.boundingBox())!.x;
  await diff.evaluate((el) => { el.scrollLeft = 130; el.scrollTop = el.scrollHeight; });
  expect(await diff.evaluate((el) => el.scrollLeft > 0 && el.scrollTop > 0)).toBe(true);
  expect((await gutter.boundingBox())!.x).toBe(left);
  expect(await hunk.boundingBox()).toEqual(before);
  const expand = diff.getByRole("button", { name: "展开全部" });
  await expect(expand).toBeInViewport();
  await expand.click();
  await expect(rows).toHaveCount(410);
});

test("quoting a file returns to chat and keeps the existing draft", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("原有草稿");
  await openMainView(page, "文件");
  const files = page.locator("#main-view-files");
  await files.getByRole("textbox", { name: "过滤文件名..." }).fill("format.ts");
  await files.getByRole("button", { name: "format.ts", exact: true }).click();
  await files.getByTestId("files-preview-pane").getByRole("button", { name: "引用到对话" }).click();
  await expect(composer).toBeFocused();
  await expect.poll(() => composer.innerText()).toBe("原有草稿\n\n@src/lib/format.ts");
});
