import { expect, test } from "@playwright/test";

test("a collapsed workspace updates its badges without expanding the session list", async ({ page }) => {
  await page.goto("/?scenario=session");
  const toggle = page.locator("aside").first().getByRole("button", { name: /another-repo/ }).first();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  // 只改变后台会话状态，不更新会话列表、未读数或运行 ID，确保折叠时仍在订阅角标。
  const change = await page.evaluateHandle(async () => {
    const url = performance.getEntriesByType("resource").find((r) => new URL(r.name).pathname === "/src/stores/useSessionStore.ts")!.name;
    const { useSessionStore } = await import(url);
    const id = "mock-other-3";
    return (status: string) => {
      const { runStates } = useSessionStore.getState();
      useSessionStore.setState({
        runStates: {
          ...runStates,
          [id]: {
            ...runStates[id],
            pendingToolApproval: status === "approval" ? {} : null,
            lastRunStatus: status === "error" ? "error" : null,
          },
        },
      });
    };
  });
  await change.evaluate((set) => set("approval"));
  await expect(toggle.locator('[data-ws-badge="question"]')).toHaveText("1");
  await change.evaluate((set) => set("error"));
  await expect(toggle.locator('[data-ws-badge="question"]')).toHaveCount(0);
  await expect(toggle.locator('[data-ws-badge="error"]')).toBeVisible();
  await change.evaluate((set) => set("idle"));
  await expect(toggle.locator("[data-ws-badge]")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("shows sidebar badges and fires system notifications when background sessions ask questions or finish", async ({
  page,
}) => {
  await page.goto("/?scenario=session");
  const sidebar = page.locator("aside").first();
  const source = sidebar.getByRole("button", { name: /修复 formatDuration/ });
  const other = sidebar.getByRole("button", { name: /重构侧边栏分组/ });
  const composer = page.locator("[data-composer-input]");
  const send = page.getByRole("button", { name: "发送消息", exact: true });

  // 不用固定延时猜测侧栏切换速度，确认会话已在后台后才放行模拟回复。
  const sendInBackground = async (text: string) => {
    await composer.fill(text);
    const release = await page.evaluateHandle(() => {
      const gate = Promise.withResolvers<void>();
      window.__PRAGENT_MOCK__!.beforeReply = gate.promise;
      return gate.resolve;
    });
    await send.click();
    await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(1);
    await other.click();
    await expect(other).toHaveAttribute("aria-current", "page");
    await release.evaluate((resolve) => resolve());
  };

  await sendInBackground("测试问答 延迟");

  await expect(source.locator('[data-session-badge="question"]')).toHaveText("待回答");
  await expect(source.getByLabel("等待你的回答")).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate(() => window.__PRAGENT_MOCK__?.notifications?.at(-1)?.title ?? "")
    )
    .toContain("等待你的回答");
  await expect
    .poll(async () =>
      page.evaluate(() => window.__PRAGENT_MOCK__?.notifications?.at(-1)?.extra?.sessionPath ?? "")
    )
    .toBe("E:/demo/pragent-sample/.pragent/sessions/mock-session.jsonl");

  // 2. Collapse the workspace and verify the collapsed workspace badge stays visible.
  const wsKey = await source
    .locator("xpath=ancestor::*[@data-workspace-group][1]")
    .getAttribute("data-workspace-group");
  expect(wsKey).toBeTruthy();
  const escapedWsKey = wsKey!.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const wsHeader = sidebar.locator(`[data-workspace-group="${escapedWsKey}"] > div`).first();
  await wsHeader.click();
  await expect(wsHeader.locator('[data-ws-badge="question"]')).toHaveText("1");
  await wsHeader.click();

  // 3. Re-open the session and answer the question so it completes cleanly.
  await source.click();
  const form = page.getByRole("form", { name: /Agent 提问/ });
  await expect(form).toBeVisible();
  // A pending question no longer replaces the composer; queueing stays available.
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  await form.getByRole("radio", { name: "保持兼容" }).click();
  await form.getByRole("button", { name: "提交回答" }).click();
  await expect.poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.activeRuns)).toBe(0);

  // 4. Start a slow run, switch away, and verify background completion badge + notification.
  await sendInBackground("请简要总结当前实现");
  await expect(source.locator('[data-session-badge="completed"]')).toHaveText("已完成");
  await expect
    .poll(async () =>
      page.evaluate(() => window.__PRAGENT_MOCK__?.notifications?.at(-1)?.title ?? "")
    )
    .toContain("运行完成");

  // Collapsed workspace also surfaces the unread completion count.
  await wsHeader.click();
  await expect(wsHeader.locator('[data-ws-badge="completed"]')).toHaveText("1");
  await wsHeader.click();

  // Opening the session clears the completed unread hint.
  await source.click();
  await expect(source.locator('[data-session-badge="completed"]')).toHaveCount(0);
});
