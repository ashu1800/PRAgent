import { expect, test, type Page } from "@playwright/test";

async function openFiles(page: Page) {
  const tab = page.getByRole("tab", { name: "文件", exact: true });
  if (!(await tab.isVisible())) {
    await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  }
  await tab.click();
}

async function openSource(page: Page, scenario: "enabled" | "missing" | "go") {
  await page.goto(`/?scenario=session&navigation=${scenario}`);
  await openFiles(page);
  await page.getByRole("button", { name: scenario === "go" ? "main.go" : "main.rs", exact: true }).click();
  await page.getByRole("button", { name: "代码导航", exact: true }).click();
  const preview = page.getByRole("textbox", { name: "只读源码" });
  await expect(preview).toBeFocused();
  await preview.evaluate((element: HTMLTextAreaElement) => {
    const position = element.value.indexOf("helper") + 1;
    element.setSelectionRange(position, position);
  });
  return page.getByRole("region", { name: "代码导航" });
}

test("definition and references use the UTF-16 caret and open the exact source line", async ({ page }) => {
  const navigation = await openSource(page, "enabled");
  await expect(navigation.getByText(/以当前用户权限运行，不在沙箱中/)).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("workspace_navigate");
  await navigation.getByRole("button", { name: "查找引用" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的引用：1");
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的定义：1");
  await navigation.getByRole("button", { name: /support\.rs.*3:8/ }).click();
  await expect(page.locator('[data-source-line="3"]')).toContainText("pub fn helper() {}");
  await expect(navigation).toHaveCount(0);
});

test("missing Rust server leaves explicitly labelled text matching available", async ({ page }) => {
  const navigation = await openSource(page, "missing");
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("alert")).toContainText("找不到 rust-analyzer");
  await navigation.getByRole("button", { name: "搜索同名文本" }).click();
  await expect(navigation.getByRole("status")).toHaveText("同名文本匹配：1");
  await expect(navigation.getByText("不是语义引用", { exact: false })).toBeVisible();
});

test("Go previews identify gopls and open the semantic result in the workspace", async ({ page }) => {
  const navigation = await openSource(page, "go");
  await expect(navigation.getByText(/本机 gopls/)).toBeVisible();
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的定义：1");
  await navigation.getByRole("button", { name: /support\.go.*3:6/ }).click();
  await expect(page.locator('[data-source-line="3"]')).toContainText("func helper() {}");
});
