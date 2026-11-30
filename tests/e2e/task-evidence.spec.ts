import { expect, test } from "@playwright/test";

test("Timeline task opens its historical diff, passing test and recorded output", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  await page.getByRole("button", { name: /核对格式化测试/ }).click();
  const receipt = page.locator("article").getByRole("region", { name: "任务收据" });
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("task_get_evidence");
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await receipt.getByRole("button", { name: /src\/lib\/format\.ts/ }).click();
  await expect(receipt.getByText("return formattedDuration;")).toBeVisible();
  await receipt.getByRole("button", { name: /pnpm test.*测试通过.*退出码 0/ }).click();
  await expect(receipt.getByText("format suite: 12 passed")).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_bash");
});

test("a receipt distinguishes verified net changes, historical edits and current observations", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=net");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  await page.getByRole("button", { name: /核对格式化测试/ }).click();
  const receipt = page.locator("article").getByRole("region", { name: "任务收据" });
  await receipt.getByRole("button", { name: "任务收据" }).click();
  const net = receipt.getByRole("region", { name: "已验证的历史净差异" });
  const observed = receipt.getByRole("region", { name: "当前文件与历史快照的差异" });
  await net.getByRole("button", { name: /format\.ts/ }).click();
  await expect(net.getByText("return finalDuration;")).toBeVisible();
  await expect(net.getByText("return externalDuration;")).toHaveCount(0);
  await expect(receipt.getByText(/无法验证连续快照/)).toBeVisible();
  await expect(receipt.getByText(/部分当前文件无法安全比较/)).toBeVisible();
  await observed.getByRole("button", { name: /format\.ts/ }).click();
  await expect(observed.getByText(/观察到的变化来源未知/)).toBeVisible();
  await expect(observed.getByText("return externalDuration;")).toBeVisible();
  await expect(net.getByRole("button", { name: /format\.ts/ })).toHaveAttribute("aria-expanded", "false");
});

test("Team distinguishes a failed test from a missing result or legacy receipt", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const failed = page.getByRole("region", { name: "任务收据" }).nth(0);
  const legacy = page.getByRole("region", { name: "任务收据" }).nth(1);
  await failed.getByRole("button", { name: "任务收据" }).click();
  await expect(failed.getByText("完成代理：build-worker")).toBeVisible();
  await failed.getByRole("button", { name: /src\/build\.rs/ }).click();
  await expect(failed.getByText("fn verify_build() {}")).toBeVisible();
  await failed.getByRole("button", { name: /cargo test.*测试失败.*退出码 101/ }).click();
  await expect(failed.getByText("1 failed")).toBeVisible();
  await failed.getByRole("button", { name: /go test.*未记录最终结果/ }).click();
  await expect(failed.getByText("background job started")).toBeVisible();
  await legacy.getByRole("button", { name: "任务收据" }).click();
  await expect(legacy.getByText("未记录可识别的测试运行。")).toBeVisible();
  await expect(page.getByText("测试通过", { exact: true })).toHaveCount(0);
});

test("a task receipt response does not leak into another session", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=slow");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const receipt = page.getByRole("region", { name: "任务收据" }).first();
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await expect(receipt.getByRole("status")).toHaveText("正在读取任务收据…");
  await page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ }).click();
  await receipt.getByRole("button", { name: "任务收据" }).click();
  await expect(receipt.getByText("当前分支没有可关联的任务更新记录。")).toBeVisible();
  await expect(receipt.getByText("完成代理：build-worker")).toHaveCount(0);
});

test("task artifacts are explicit, scoped to the task, and open via the workbench", async ({ page }) => {
  await page.goto("/?scenario=session&taskEvidence=sample");
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  const team = page.getByRole("region", { name: "任务收据" }).first();
  await team.getByRole("button", { name: "任务收据" }).click();
  await team.getByRole("button", { name: "关联产物" }).click();
  await team.getByLabel("产物名称").fill("格式化源码");
  await team.getByLabel("工作区相对路径").fill("../outside.txt");
  await team.getByRole("button", { name: "保存关联" }).click();
  await expect(team.getByRole("alert")).toContainText("not available in this workspace");
  await team.getByLabel("工作区相对路径").fill("src/lib/format.ts");
  await team.getByRole("button", { name: "保存关联" }).click();
  const file = team.getByRole("button", { name: /格式化源码.*src\/lib\/format\.ts/ });
  await expect(file).toBeVisible();
  await file.click();
  await expect(page.getByText("export function formatDuration", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "任务", exact: true }).first().click();
  await team.getByRole("button", { name: "任务收据" }).click();
  await team.getByRole("button", { name: "解除关联：格式化源码" }).click();
  await expect(team.getByText("尚未关联交付产物。")).toBeVisible();

  await page.getByRole("button", { name: /核对格式化测试/ }).click();
  const timeline = page.locator("article").getByRole("region", { name: "任务收据" });
  await timeline.getByRole("button", { name: "任务收据" }).click();
  await timeline.getByRole("button", { name: "关联产物" }).click();
  await timeline.getByLabel("类型").selectOption("link");
  await timeline.getByLabel("产物名称").fill("审查记录");
  await timeline.getByLabel("链接地址").fill("https://example.invalid/review#summary");
  await timeline.getByRole("button", { name: "保存关联" }).click();
  const link = timeline.getByRole("button", { name: /^审查记录 https:\/\/example\.invalid/ });
  await expect(link).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("plugin:opener|open_url");
  await page.context().route("https://example.invalid/review", (route) => route.fulfill({ body: "review fixture" }));
  const [opened] = await Promise.all([page.context().waitForEvent("page"), link.click()]);
  await expect(opened).toHaveURL("https://example.invalid/review#summary");
  await opened.close();
  await page.getByRole("button", { name: "返回", exact: true }).click();
  if (await team.getByRole("button", { name: "任务收据", expanded: false }).count()) {
    await team.getByRole("button", { name: "任务收据" }).click();
  }
  await expect(team.getByText("尚未关联交付产物。")).toBeVisible();
});
