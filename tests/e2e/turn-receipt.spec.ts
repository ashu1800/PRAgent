import { expect, test, type Page } from "@playwright/test";

async function openCommandHistory(page: Page, mixed?: "independent" | "merged") {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async (placement) => {
    const path = "/src/stores/useSessionStore.ts";
    const url = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === path)?.name ?? path;
    const { useSessionStore } = await import(url);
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
    if (placement) {
      const call = { type: "toolCall", name: "bash", id: "last-call", arguments: { command: "echo LAST" } };
      const text = { type: "text", text: "Final answer" };
      const timestamp = 141;
      entries.push({ kind: "message", id: "mixed", timestamp: "", message: {
        role: "assistant", api: "openai-completions", provider: "p", model: "m", timestamp,
        content: placement === "merged" ? [call, text] : [text, call],
      } }, { kind: "message", id: "last-result", timestamp: "", message: {
        role: "toolResult", toolName: "bash", toolCallId: call.id, isError: true, timestamp,
        details: { exitCode: 1 }, content: [{ type: "text", text: "unique-final-output" }],
      } });
    } else {
      entries.push(current.linearEntries[current.linearEntries.length - 1]);
    }
    useSessionStore.setState({ current: { ...current, linearEntries: entries } });
  }, mixed);
}

for (const placement of ["independent", "merged"] as const) {
  test(`最终回复命令定位保留过程分页：${placement}`, async ({ page }) => {
    await openCommandHistory(page, placement);
    const receipt = page.getByRole("region", { name: "本轮变更与命令" });
    const process = page.locator(".pragent-task-toggle").first();
    await expect(process).toHaveAttribute("aria-expanded", "false");
    await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
    await receipt.getByRole("button", { name: "只看失败或中断" }).click();
    await receipt.getByRole("button", { name: /定位命令输出.*LAST/ }).click();
    await expect(page.locator('[data-result-id="last-result"]')).toBeFocused();
    await expect(process).toHaveAttribute("aria-expanded", String(placement === "merged"));
    await expect(page.locator('[data-message-id="a0"]')).toHaveCount(0);
  });

  test(`搜索最终命令输出保留过程分页：${placement}`, async ({ page }) => {
    await openCommandHistory(page, placement);
    await page.locator("[data-composer-input]").press("Control+f");
    const input = page.getByRole("search").getByRole("textbox");
    await input.fill("unique-final-output");
    await expect(page.locator('[data-result-id="last-result"]')).toHaveAttribute("aria-expanded", "true");
    await expect(input).toBeFocused();
    await expect(page.locator(".pragent-task-toggle").first()).toHaveAttribute("aria-expanded", String(placement === "merged"));
    await expect(page.locator('[data-message-id="a0"]')).toHaveCount(0);

    await input.fill("marker-2-output");
    await expect(page.locator('[data-result-id="r2"]')).toHaveAttribute("aria-expanded", "true");
    await expect(input).toBeFocused();
    await input.fill("unique-final-output");
    await expect(page.locator('[data-result-id="last-result"]')).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator('[data-message-id="a0"]')).toHaveCount(1);
  });
}

test("纯命令回执按批展示，失败筛选可定位到早期分页内的同名命令", async ({ page }) => {
  await openCommandHistory(page);
  const receipt = page.getByRole("region", { name: "本轮变更与命令" });
  const header = receipt.getByRole("button", { name: /本轮变更与命令/ });
  await expect(header).toContainText("140 条命令");
  await expect(header).not.toContainText("失败或中断");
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
    const groupStatus = ["", "1 未完成", "1 条超时"][index];
    if (groupStatus) await expect(page.locator(".pragent-process-toggle").filter({ hasText: groupStatus }).first()).toBeVisible();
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
