import { expect, test } from "@playwright/test";

test("saved queue stays in its session and sends only the selected item", async ({ page }) => {
  await page.goto("/?scenario=session&queue=sample");
  const queue = page.getByRole("region", { name: "未发送的消息" });
  const original = page.locator("aside").first().getByRole("button", { name: /修复 formatDuration/ });
  const other = page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ });
  await expect(queue.getByText("之前保存的插队消息", { exact: true })).toBeVisible();
  await other.click();
  await expect(queue).toHaveCount(0);
  await original.click();
  await expect(queue.getByText("之前保存的追问", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_prompt");

  const composer = page.locator("[data-composer-input]");
  await composer.fill("/tree");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  const tree = page.getByRole("dialog", { name: /会话分支树/ });
  await expect(tree.getByText(/处理未发送的消息，再切换分支/)).toBeVisible();
  await expect(tree.getByRole("button", { name: "跳转到此节点" })).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(tree).toHaveCount(0);

  await queue.getByRole("button", { name: "编辑排队消息" }).first().click();
  await queue.getByRole("textbox", { name: "编辑排队消息" }).fill("审阅后手动发送");
  await queue.getByRole("button", { name: "保存修改" }).click();
  await expect(queue.getByText("审阅后手动发送", { exact: true })).toBeVisible();
  await queue.getByRole("button", { name: "发送此消息" }).first().click();
  await expect(queue.getByText("审阅后手动发送", { exact: true })).toHaveCount(0);
  await expect(page.getByText("审阅后手动发送", { exact: true })).toBeVisible();
  await expect(queue.getByText("之前保存的追问", { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  // Closing an unsent message retracts it into the composer instead of discarding it.
  await queue.getByRole("button", { name: "取消并恢复到输入框" }).click();
  await expect(queue).toHaveCount(0);
  await expect(page.locator("[data-composer-input]")).toHaveText("之前保存的追问");
  await other.click();
  await original.click();
  await expect(queue).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) => cmd === "agent_send_recovered").length)).toBe(1);
});

test("collapses extra queued prompts and toggles the full preview", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();

  const dock = page.getByTestId("queue-dock");
  await composer.fill("第一条排队");
  await composer.press("Alt+Enter");
  await expect(dock.getByText("第一条排队", { exact: true })).toBeVisible();
  await expect(dock.getByTestId("queue-preview-toggle")).toHaveCount(0);

  await composer.fill("第二条排队");
  await composer.press("Alt+Enter");
  await expect(dock.locator(".queue-dock-count")).toHaveText("2");
  await expect(dock.getByText("第一条排队", { exact: true })).toBeVisible();
  await expect(dock.getByText("第二条排队", { exact: true })).toHaveCount(0);

  const toggle = dock.getByTestId("queue-preview-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(dock.getByText("第二条排队", { exact: true })).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  await toggle.click();
  await expect(dock.getByText("第二条排队", { exact: true })).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("interrupts the current run and immediately sends only the selected queued message", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  const question = page.getByRole("form", { name: /Agent 提问/ });
  const dock = page.getByTestId("queue-dock");
  const unsent = page.getByRole("region", { name: "未发送的消息" });
  const first = "保留第一条排队消息";
  const selected = "立即发送第二条排队消息";

  await composer.fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(question).toBeVisible();
  await composer.fill(first);
  await composer.press("Enter");
  await expect(dock.getByText(first, { exact: true })).toBeVisible();
  await composer.fill(selected);
  await composer.press("Alt+Enter");
  await dock.getByTestId("queue-preview-toggle").click();
  await composer.fill("独立草稿");

  const row = dock.locator(".queue-item").filter({ hasText: selected });
  await row.getByRole("button", { name: "中断并立即发送" }).click();
  await expect(question).toHaveCount(0);
  await expect(unsent.getByText(first, { exact: true })).toBeVisible();
  await expect(dock.getByText(selected, { exact: true })).toHaveCount(0);
  await expect(page.getByText(selected, { exact: true })).toHaveCount(1);
  await expect(page.getByText(first, { exact: true })).toHaveCount(1);
  await expect(composer).toHaveText("独立草稿");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls.filter((cmd) =>
    cmd === "agent_abort" || cmd === "agent_send_recovered"
  ))).toEqual(["agent_abort", "agent_send_recovered"]);
});

test("steering input does not finish or collapse the current process until the run naturally ends", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试插队保持过程展开");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await expect(page.locator(".dsh-thinking-scroll")).toBeVisible();

  await composer.fill("插队消息内容");
  await composer.press("Enter");
  const insertedMessage = page.locator("[data-user-bubble]").filter({ hasText: "插队消息内容" });
  await expect(insertedMessage).toBeVisible();

  const originalTurn = page.locator("[data-turn-id]").filter({ hasText: "测试插队保持过程展开" });
  const process = originalTurn.locator(".pragent-task-toggle");
  await expect(process).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(process).toHaveAttribute("aria-expanded", "false");
});

test("next-input collapses an expanded finished process when the next turn is sent", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "pragent-experience-prefs-v1",
      JSON.stringify({ collapseTiming: "next-input" })
    );
  });
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试命令标题");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);

  const firstTurn = page.locator("[data-turn-id]").filter({ hasText: "测试命令标题" });
  const process = firstTurn.locator(".pragent-task-toggle");
  await expect(process).toBeVisible();
  if ((await process.getAttribute("aria-expanded")) !== "true") await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");

  await composer.fill("长思考第二轮验证");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await expect(process).toHaveAttribute("aria-expanded", "false", { timeout: 1_000 });
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
});

test("finishing a run keeps a manually expanded older turn open", async ({ page }) => {
  await page.goto("/?scenario=session");
  const olderTurn = page.locator('[data-turn-id="u1"]');
  const process = olderTurn.locator(".pragent-task-toggle");
  await expect(process).toHaveAttribute("aria-expanded", "false");

  const composer = page.locator("[data-composer-input]");
  await composer.fill("长思考验证手动展开");
  await composer.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");

  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);
  await expect(process).toHaveAttribute("aria-expanded", "true");
});

test("stopping an active run keeps both queue modes without adding conversation messages", async ({ page }) => {
  await page.goto("/?scenario=session");
  const composer = page.locator("[data-composer-input]");
  await composer.fill("测试问答");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect(page.getByRole("form", { name: /Agent 提问/ })).toBeVisible();
  await composer.fill("中断前插队");
  await composer.press("Enter");
  await expect(page.getByText("中断前插队", { exact: true })).toBeVisible();
  await composer.fill("中断前追问");
  await composer.press("Alt+Enter");
  const dock = page.getByTestId("queue-dock");
  await dock.getByTestId("queue-preview-toggle").click();
  await expect(page.getByText("中断前追问", { exact: true })).toBeVisible();
  // Both the pending question card and the composer expose a stop control now.
  await page
    .getByRole("form", { name: /Agent 提问/ })
    .getByRole("button", { name: "停止生成", exact: true })
    .click();
  const queue = page.getByRole("region", { name: "未发送的消息" });
  await expect(queue.getByText("中断前插队", { exact: true })).toBeVisible();
  await expect(queue.getByText("中断前追问", { exact: true })).toBeVisible();
  await expect(page.getByText("中断前追问", { exact: true })).toHaveCount(1);
});
