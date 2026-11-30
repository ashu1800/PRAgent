import { expect, test } from "@playwright/test";

test("task reminders locate the original blocked task, pending approval, and failure across sessions", async ({ page }) => {
  await page.goto("/?scenario=session&taskReminders=1");
  const reminders = page.getByRole("region", { name: "任务提醒", exact: true });
  const trigger = page.getByRole("button", { name: /^任务提醒（/ });
  const sidebar = page.locator("aside").first();
  const source = sidebar.getByRole("button", { name: /^修复 formatDuration/ });
  const other = sidebar.getByRole("button", { name: /^长会话压力测试/ });
  const input = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });

  await expect(trigger).toHaveAccessibleName("任务提醒（2）");
  await other.click();
  await trigger.click();
  await expect(reminders.getByRole("button", { name: "任务阻塞 等待依赖模块", exact: true })).toHaveCount(1);
  await reminders.getByRole("button", { name: "任务阻塞 等待依赖模块", exact: true }).click();
  await expect(source).toHaveAttribute("aria-current", "page");
  await expect(page.locator("article[data-task-reminder]").filter({ hasText: "等待依赖模块" })).toBeFocused();

  await trigger.click();
  await reminders.getByRole("button", { name: "任务阻塞 等待接口确认", exact: true }).click();
  await expect(page.locator("[data-task-reminder]").filter({ hasText: "等待接口确认" })).toBeFocused();

  await input.fill("请执行需要审批的命令");
  await send.click();
  await expect(trigger).toHaveAccessibleName("任务提醒（3）");
  await other.click();
  await trigger.click();
  await reminders.getByRole("button", { name: "工具待审批", exact: true }).click();
  await expect(page.locator('[data-task-reminder*="approval"]')).toBeFocused();
  await page.getByRole("button", { name: "本次允许", exact: true }).click();
  await expect(trigger).toHaveAccessibleName("任务提醒（2）");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);

  await input.fill("测试运行失败");
  await send.click();
  await expect(trigger).toHaveAccessibleName("任务提醒（3）");
  await other.click();
  await trigger.click();
  await reminders.getByRole("button", { name: "运行失败", exact: true }).click();
  const failure = page.locator('[data-task-reminder*="failure"]').filter({ hasText: "测试运行失败详情" });
  await expect(failure).toBeFocused();
  await failure.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(trigger).toHaveAccessibleName("任务提醒（2）");
  await trigger.click();
  await trigger.press("Escape");
  await expect(reminders).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
