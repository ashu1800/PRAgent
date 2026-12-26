import { expect, test } from "@playwright/test";

test("纯命令回执按批展示，失败筛选可定位到早期分页内的同名命令", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current } = useSessionStore.getState();
    const entries = [current.linearEntries[0]];
    for (let i = 0; i < 140; ++i) {
      const timestamp = i + 1;
      const id = `c${i}`;
      entries.push({ kind: "message", id: `a${i}`, timestamp: "", message: {
        role: "assistant", api: "openai-completions", provider: "p", model: "m", timestamp,
        content: [{ type: "toolCall", name: "bash", id, arguments: { command: "pnpm test" } }],
      } }, { kind: "message", id: `r${i}`, timestamp: "", message: {
        role: "toolResult", toolName: "bash", toolCallId: id, timestamp, isError: false,
        details: i === 80 ? { cancelled: true } : i === 110 ? { status: "timed_out" } : { exitCode: i === 2 ? 7 : 0 },
        content: [{ type: "text", text: `marker-${i}-output` }],
      } });
    }
    entries.push(current.linearEntries[current.linearEntries.length - 1]);
    useSessionStore.setState({ current: { ...current, linearEntries: entries } });
  });
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  const header = receipt.getByRole("button", { name: /本轮变更与命令/ });
  await expect(header).toContainText("140 条命令");
  await expect(header).toContainText("3 条失败或中断");
  await expect(receipt).not.toContainText(/仓库变更|预览文件撤销|个文件|\+0/);
  await header.click();
  const rows = receipt.locator("[data-failed]");
  await expect(rows).toHaveCount(32);
  await receipt.getByRole("button", { name: "再显示 32 条命令" }).click();
  await expect(rows).toHaveCount(64);
  await receipt.getByRole("button", { name: "只看失败或中断" }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.first()).toContainText("退出码 7");
  await expect(rows.last()).toContainText("失败或中断，无退出码");
  for (const [index, id] of [2, 80, 110].entries()) {
    await rows.nth(index).getByRole("button", { name: /定位命令输出/ }).click();
    const target = page.locator(`[data-result-id="r${id}"]`);
    await expect(target).toBeFocused();
    await expect(target).toHaveAttribute("aria-expanded", "true");
    const status = ["exit 7", "已中断", "已超时"][index];
    await expect(target).toHaveAccessibleDescription(new RegExp(status));
    await expect(page.locator(`[data-tool-result="r${id}"] .pragent-tool-status`).first()).toContainText(status);
    await expect(page.locator(".pragent-process-toggle").filter({ hasText: ["1 条非零退出", "1 未完成", "1 条超时"][index] }).first()).toBeVisible();
    await expect(page.getByText(`marker-${id}-output`, { exact: true })).toBeInViewport();
  }
});

test("独立 Bash 命令没有助手回复也可从回执展开输出", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current } = useSessionStore.getState();
    useSessionStore.setState({ current: { ...current, linearEntries: [{
      id: "manual", kind: "bashExecution", command: "pwd", output: "manual-output", timestamp: "",
      exitCode: 0, cancelled: false, truncated: false, excludeFromContext: false,
    }] } });
  });
  const toggle = page.locator('[data-result-id="manual"]');
  await toggle.click();
  await expect(page.getByText("manual-output")).toHaveCount(0);
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
  await receipt.getByRole("button", { name: /定位命令输出/ }).click();
  await expect(toggle).toBeFocused();
  await expect(page.getByText("manual-output")).toBeVisible();
});
