import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const THEMES = ["dark", "light"] as const;

async function expectNoAxeViolations(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const violations = results.violations.map((violation) => {
    const targets = violation.nodes.map((node) => `${node.target.join(" ")} :: ${node.failureSummary?.split("\n").slice(1).join(" ") ?? ""}`);
    return `${violation.id} [${violation.impact}] ${violation.nodes.length} node(s):\n  ${targets.join("\n  ")}`;
  });
  expect(violations, `axe violations (${label}):\n${violations.join("\n")}`).toEqual([]);
}

for (const theme of THEMES) {
  test(`chat workspace passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await expect(page.locator(".prose-dsh p").first()).toBeVisible();
    await expectNoAxeViolations(page, `chat-${theme}`);
  });

  test(`expanded turn tools and receipt pass WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1240, height: 1800 });
    await page.goto(`/?scenario=session&theme=${theme}`);
    const turn = page.locator("[data-turn-id]").last();
    await turn.locator(".pragent-task-toggle").click();
    await turn.getByRole("button", { name: /思考过程/ }).click();
    await turn.getByRole("button", { name: /已编辑，已运行/ }).click();
    for (const name of ["已读取", "已编辑", "已运行命令"]) {
      await turn.getByRole("button", { name, exact: true }).click();
    }
    const receipt = turn.getByRole("region", { name: "本轮变更与命令" });
    await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
    await receipt.getByRole("button", { name: /^src\/lib\/format.ts/ }).click();
    await expect(turn.locator(".pragent-diff-shell")).toHaveCount(2);
    await expect(receipt.locator('[data-failed="false"]').first()).toBeVisible();
    await page.mouse.move(0, 0);
    await expectNoAxeViolations(page, `expanded-turn-${theme}`);
  });

  test(`file preview, Git changes and terminal search pass WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}&git=review`);
    await openMainView(page, "文件");
    const files = page.locator("#main-view-files");
    await files.getByRole("textbox", { name: "过滤文件名..." }).fill("format.ts");
    await files.getByRole("button", { name: "format.ts", exact: true }).click();
    await expect(files.locator("pre.shiki")).toBeVisible();
    await page.mouse.move(0, 0);
    await expectNoAxeViolations(page, `files-${theme}`);
    await page.setViewportSize({ width: 360, height: 580 });
    await files.getByRole("button", { name: "目录", exact: true }).press("Enter");
    await expect(files.getByRole("button", { name: "format.ts", exact: true })).toBeFocused();
    await expectNoAxeViolations(page, `directory-360-${theme}`);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1347, height: 932 });
    await openMainView(page, "变更");
    const changes = page.locator("#main-view-changes");
    await changes.getByRole("button", { name: /src\/lib\/format\.ts/ }).click();
    await expect(changes.locator('[data-kind="del"]').first()).toBeVisible();
    await expectNoAxeViolations(page, `changes-${theme}`);
    await page.setViewportSize({ width: 360, height: 580 });
    await changes.getByRole("button", { name: "文件列表" }).click();
    await expect(changes.getByTestId("changes-diff-pane")).toBeHidden();
    await expectNoAxeViolations(page, `changes-list-360-${theme}`);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1347, height: 932 });
    await openMainView(page, "终端");
    const term = page.locator("#main-view-terminal");
    await expect(term.locator(".xterm")).toContainText("mock");
    await term.getByRole("button", { name: "查找终端输出..." }).click();
    await term.getByRole("textbox", { name: "查找终端输出..." }).fill("mock");
    await expect(term.getByRole("status")).toHaveText("1/1");
    await expectNoAxeViolations(page, `terminal-${theme}`);
  });

  test(`open model and reasoning picker passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await page.getByRole("button", { name: /Mock Sonnet/ }).click();
    await expect(page.getByRole("slider", { name: "推理等级" })).toBeVisible();
    await expectNoAxeViolations(page, `model-picker-${theme}`);
  });

  test(`settings dialog passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await page.keyboard.press("Control+Comma");
    await expect(page.getByRole("dialog", { name: "设置", exact: true })).toBeVisible();
    await expectNoAxeViolations(page, `settings-${theme}`);

    // 森野的选中项在两种亮度下都出现过文字对比度不足，弹层挂载在对话框外。
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "外观与对话", exact: true }).click();
    await settings.getByRole("button", { name: /森野苔绿/ }).click();
    await expect(page.locator("html")).toHaveAttribute("data-palette", "forest");
    await settings.getByRole("button", { name: "排版与布局细节" }).click();
    await expect(settings.locator(".prose-dsh pre code")).toBeVisible();
    await expectNoAxeViolations(page, `settings-typography-${theme}`);
    await settings.getByRole("button", { name: "智能体", exact: true }).click();
    await settings.getByRole("button", { name: "上下文压缩", exact: true }).click();
    const select = settings.getByRole("combobox", { name: "压缩模型" });
    await select.press("ArrowDown");
    await expect(page.getByRole("option", { selected: true })).toBeFocused();
    await expect.poll(() =>
      page.locator(".pragent-select-menu").evaluate((el) => getComputedStyle(el).opacity)
    ).toBe("1");
    await expectNoAxeViolations(page, `settings-options-${theme}`);
    await page.keyboard.press("Escape");
    await expect(select).toBeFocused();
  });

  test(`Skills list and editor pass WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-turn-id]").first()).toBeVisible();
    await page.keyboard.press("Control+Comma");
    const settings = page.getByRole("dialog", { name: "设置", exact: true });
    await settings.getByRole("button", { name: "扩展能力", exact: true }).click();
    await settings.getByRole("button", { name: /\/skill:code-review/ }).click();
    await expectNoAxeViolations(page, `skills-${theme}`);
    await settings.getByRole("button", { name: "编辑 code-review" }).click();
    await expect(settings.getByRole("textbox", { name: "触发描述" })).toBeFocused();
    await expectNoAxeViolations(page, `skills-editor-${theme}`);
  });

  test(`command palette passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    await expect(page.locator("[data-composer-input]")).toBeVisible();
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", { name: "命令面板" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder("搜索会话、工作区、模型或常用操作…")).toBeFocused();
    await expectNoAxeViolations(page, `command-palette-${theme}`);
    const search = dialog.getByRole("combobox");
    await search.fill("no-matching-item-8943");
    await expect(dialog.getByRole("status")).toContainText("没有匹配的会话或命令");
    await expect(search).toHaveAttribute("aria-expanded", "false");
    await expectNoAxeViolations(page, `empty-command-palette-${theme}`);
    await search.press("Tab");
    await expect(dialog.getByRole("button", { name: "清除搜索" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(dialog.getByRole("listbox")).toBeVisible();
  });

  test(`session prompt and workspace destructive confirmation pass WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    const composer = page.locator("[data-composer-input]");
    await composer.fill("/name");
    await composer.press("Escape");
    await composer.press("Enter");
    const input = page.getByRole("dialog", { name: "重命名会话" }).getByRole("textbox");
    await expect(input).toBeFocused();
    await input.fill("修改标题");
    await expectNoAxeViolations(page, `prompt-${theme}`);
    await input.press("Escape");
    await expect(input).toBeHidden();
    const workspace = page.locator("aside").first().getByRole("button", { name: "pragent-sample", exact: true });
    const workspaceMore = workspace.locator("xpath=..").getByRole("button", { name: "更多工作区操作" });
    await workspaceMore.click();
    await page.getByRole("menuitem", { name: "删除工作区", exact: true }).click();
    const confirm = page.getByRole("alertdialog", { name: "删除工作区" });
    await expect(confirm.getByRole("button", { name: "取消" })).toBeFocused();
    await expectNoAxeViolations(page, `delete-confirm-${theme}`);
    await page.keyboard.press("Escape");
    await expect(confirm).toBeHidden();
    await expect(workspaceMore).toBeFocused();
  });

  test(`user question card passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}`);
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    await composer.fill("测试问答");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();
    await expectNoAxeViolations(page, `user-question-${theme}`);
  });

  test(`tool approval card passes WCAG A/AA axe checks (${theme})`, async ({ page }) => {
    await page.goto(`/?scenario=session&theme=${theme}&toolApproval`);
    const composer = page.locator("[data-composer-input]");
    await expect(composer).toBeVisible();
    await composer.fill("请执行需要审批的命令");
    await page.getByRole("button", { name: "发送消息", exact: true }).click();
    await expect(page.getByRole("button", { name: "本次允许", exact: true })).toBeVisible();
    const confirm = page.getByRole("button", { name: "本次运行允许相同操作", exact: true });
    await expect(confirm).toBeVisible();
    await expectNoAxeViolations(page, `tool-approval-${theme}`);
    await confirm.hover();
    await expectNoAxeViolations(page, `tool-approval-hover-${theme}`);
  });
}
