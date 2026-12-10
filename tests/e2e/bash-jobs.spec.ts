import { expect, test } from "@playwright/test";

test("task panel shows owned jobs, refreshes logs and stops only the selected job", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample", { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "任务", exact: true }).click();
  const jobs = page.getByRole("region", { name: "Shell 后台作业" });
  await expect(jobs.getByText("退出码 7")).toBeVisible();
  const running = jobs.getByRole("button", { name: /pnpm test --watch.*build-worker/ });
  await running.click();
  const output = jobs.getByLabel("作业输出");
  await expect(output).toContainText("watcher ready");
  await expect(output).toContainText("watcher still running");
  await expect(jobs.getByText("mock-background-run")).toBeVisible();
  await expect(jobs.getByText("工作目录")).toBeVisible();

  const sidebar = page.locator("aside").first();
  await sidebar.getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(jobs.getByText("本会话在当前应用进程中没有后台作业。")).toBeVisible();
  await expect(running).toHaveCount(0);
  await sidebar.getByRole("button", { name: /修复 formatDuration/ }).click();
  await running.click();

  const stop = jobs.getByRole("button", { name: "停止作业", exact: true });
  await stop.click();
  const dialog = page.getByRole("alertdialog", { name: "停止后台作业？" });
  await dialog.getByRole("button", { name: "取消" }).click();
  await expect(stop).toBeEnabled();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("jobs_stop");
  await stop.click();
  await dialog.getByRole("button", { name: "停止作业" }).click();
  await expect(jobs.getByText("已停止", { exact: true })).toBeVisible();
  await expect(output).toContainText("watcher stopped");
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_abort");
  await jobs.getByRole("button", { name: /pnpm build/ }).click();
  await expect(output).toContainText("build failed");
  await expect(jobs.getByText("仅显示最近的 32 KiB 输出。")).toBeVisible();
});

test("shows an expired-job receipt without output or stop controls", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=receipts");
  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "任务", exact: true }).click();
  const receipts = page.getByRole("region", { name: "已保存的结束回执" });
  await expect(receipts).toContainText("退出码 9");
  await expect(receipts).toContainText("previous-run-id");
  await expect(receipts.getByRole("button")).toHaveCount(0);
  await expect(receipts.getByLabel("作业输出")).toHaveCount(0);
});

test("hides background job completion notices from chat body while keeping subagent results visible", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=wake");
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
  await expect(page.getByText(/后台任务.*完成/)).toHaveCount(0);

  await page.getByRole("button", { name: /已完成/ }).last().click();
  await expect(page.getByText(/子智能体「worker」已结束/)).toBeVisible();
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
});

test("titlebar activity island lists live jobs and subagents on hover", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample&subagents=running");
  const island = page.getByRole("button", { name: /后台活动|Background activity/ });
  await expect(island).toBeVisible();
  await expect(island).toContainText(/子智能体|Subagents/);
  await expect(island).toContainText(/后台进程|Background processes/);

  const workbench = page.getByRole("button", { name: /右侧工作台|Right Workbench/i });
  const islandBox = (await island.boundingBox())!;
  const workbenchBox = (await workbench.boundingBox())!;
  const rightEdge = islandBox.x + islandBox.width;
  const gap = workbenchBox.x - rightEdge;
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(12);

  const titlebar = page.locator('[data-titlebar-chrome="true"]');
  await page.evaluate(() => document.documentElement.setAttribute("data-window-blur", "true"));
  await expect(titlebar).toHaveCSS("opacity", "0.74");

  await island.hover();
  const popover = page.getByRole("dialog", { name: /后台活动|Background activity/ });
  await expect(popover).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-window-blur", "true");
  await expect(titlebar).toHaveCSS("opacity", "1");
  await expect(popover).toHaveCSS("opacity", "1");
  await expect(popover).toHaveCSS("background-color", /^rgb\(/);
  await expect.poll(async () => {
    const box = (await popover.boundingBox())!;
    return Math.abs(box.x + box.width - rightEdge);
  }).toBeLessThanOrEqual(1);
  await expect(popover).toContainText("worker-1");
  await expect(popover).toContainText("pnpm test --watch");
  await expect(popover).toContainText("build-worker");

  // The job row leads to its output/stop controls.
  await popover.getByRole("button", { name: /pnpm test --watch/ }).click();
  await expect(page.getByRole("region", { name: "Shell 后台作业" })).toBeVisible();
});

test("status pill says it is waiting for background jobs instead of calling the model silent", async ({
  page,
}) => {
  // `jobs=sample` seeds a running job; `waitStall` keeps the model quiet long enough that
  // the old logic would have flagged "no response" while the run was actually parked.
  await page.goto("/?scenario=session&jobs=sample&waitStall=11500");
  await page.locator("[data-composer-input]").fill("后台任务还在跑");
  await page.locator("[data-composer-input]").press("Enter");

  const status = page.getByRole("status").filter({ hasText: /等待|Waiting/ });
  await expect(status).toBeVisible({ timeout: 10_000 });
  await expect(status).toContainText(/等待 1 个后台任务|Waiting for 1 background/);
  await expect(page.getByText(/暂未响应|Slow response/)).toHaveCount(0);
});

test("a detached job that finishes calls the model back with a hidden completion notice", async ({
  page,
}) => {
  await page.goto("/?scenario=session&jobs=callback");
  const answer = page.getByText(/浏览器 mock 的流式回复/).last();
  // Nothing starts a turn until the job's completion is observed.
  await expect(answer).toBeVisible({ timeout: 20_000 });
  // The callback is internal context: no user bubble may show the raw notice. (The mock
  // reply echoes the first characters it was given, so only user bubbles are inspected.)
  // No bubble may be showing the raw notice (a `:has-text` selector avoids strict-mode
  // ambiguity now that the transcript holds more than one user message).
  await expect(page.locator('[data-user-bubble]:has-text("background_job_completed")')).toHaveCount(0);
  await expect(page.locator('[data-user-bubble]:has-text("pnpm run build:slow")')).toHaveCount(0);
  // The job is finished, so it must no longer count as running in the titlebar island.
  await expect(
    page.getByRole("button", { name: /后台活动|Background activity/ })
  ).toHaveCount(0);

  // React StrictMode runs the snapshot effect twice; the completion must still be delivered once.
  await page.waitForTimeout(1_000);
  const wakeCalls = await page.evaluate(
    () => window.__PRAGENT_MOCK__?.calls.filter((call) => call === "jobs_wake").length ?? 0
  );
  expect(wakeCalls).toBe(1);
});

test("delivers an auto-promoted job after its notify flag is upgraded", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=promote");
  // The job is terminal but opted out first: it must not wake the model yet.
  await page.waitForTimeout(1_800);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? [])).not.toContain(
    "jobs_wake"
  );

  // Once the backend upgrades notifyOnComplete, the same job becomes deliverable.
  await expect(page.getByText(/浏览器 mock 的流式回复/).last()).toBeVisible({ timeout: 20_000 });
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? [])).toContain("jobs_wake");
});

test("inline shell keeps stop available and refuses queued input", async ({ page }) => {
  await page.goto("/?scenario=session&inline=slow");
  const input = page.locator("[data-composer-input]");
  await input.fill("!pnpm test --watch");
  await input.press("Enter");

  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await expect(stop).toBeVisible();

  // Typing while the inline command runs must not turn the stop control into a queue action.
  await input.fill("这条消息不该被排队");
  await expect(stop).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "发送消息" })).toHaveCount(0);
  await input.press("Enter");

  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? [])).not.toContain(
    "agent_prompt"
  );
  expect(await input.textContent()).toContain("这条消息不该被排队");

  await stop.click();
  await expect
    .poll(async () => page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []))
    .toContain("agent_abort");
});

test("a job finishing mid-run wakes the model silently instead of queueing a visible prompt", async ({
  page,
}) => {
  // The job finishes ~1.2s in while the model is still stalled on its own turn, so the
  // completion must be injected into that run — not surfaced as an editable queued prompt.
  await page.goto("/?scenario=session&jobs=callback&waitStall=8000");
  await page.locator("[data-composer-input]").fill("顺便跑个构建");
  await page.locator("[data-composer-input]").press("Enter");

  // Give the callback time to fire well before the model's first token.
  await page.waitForTimeout(3_000);
  await expect(page.getByText(/排队追问|Queued follow-up/)).toHaveCount(0);
  await expect(page.locator('[data-user-bubble]:has-text("background_job_completed")')).toHaveCount(0);
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).toContain("jobs_wake");
  // The run is untouched: still the same turn, still waiting on the model.
  await expect(
    page.getByRole("status").filter({ hasText: /正在处理|Working/ })
  ).toBeVisible();
});

test("shows jobs without a recorded outcome and never offers to re-attach or stop them", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=recovered");
  await page.getByRole("button", { name: /右侧工作台|Right Workbench/i }).click();
  await page.getByRole("tab", { name: "任务", exact: true }).click();
  const recovered = page.getByRole("region", { name: "上次未正常结束的作业" });
  await expect(recovered).toContainText("结果未知");
  await expect(recovered).toContainText("pnpm test --watch");
  await expect(recovered.getByRole("button", { name: "停止作业", exact: true })).toHaveCount(0);
  await recovered.getByRole("button", { name: /pnpm test --watch/ }).click();
  await expect(recovered).toContainText("✓ first.test.ts");
});
