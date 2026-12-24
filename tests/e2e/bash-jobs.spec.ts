import { expect, test, type Locator, type Page } from "@playwright/test";

async function waitForRailCentered(page: Page, rail: Locator) {
  await expect
    .poll(async () =>
      page.locator("[data-activity-rail]").evaluate((el) => el.getAnimations({ subtree: true }).length)
    )
    .toBe(0);
  await expect
    .poll(async () => {
      const box = await rail.boundingBox();
      const chat = await page.locator("#main-view-chat").boundingBox();
      if (!box || !chat) return Number.POSITIVE_INFINITY;
      return Math.abs(box.y + box.height / 2 - (chat.y + chat.height / 2));
    })
    .toBeLessThan(0.25);
}

test("hides background job completion notices from chat body while keeping subagent results visible", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=wake");
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
  await expect(page.getByText(/后台任务.*完成/)).toHaveCount(0);

  await page.getByRole("button", { name: /已完成/ }).last().click();
  await expect(page.getByText(/子智能体「worker」已结束/)).toBeVisible();
  await expect(page.getByText(/bash-hidden-1/)).toHaveCount(0);
});

test("chat pins one icon per live activity and opens only the selected details to its left", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample&subagents=running");
  const chat = page.locator("#main-view-chat");
  const rail = chat.getByRole("group", { name: "后台活动" });
  const agents = rail.getByRole("button", { name: /子智能体/ });
  const process = rail.getByRole("button", { name: /后台进程: pnpm test --watch/ });
  await expect(agents).toHaveCount(3);
  await expect(rail.getByRole("button")).toHaveCount(4);
  await expect(process).toBeVisible();
  const titlebar = page.locator('[data-titlebar-chrome="true"]');
  await expect(titlebar.getByRole("button", { name: /后台活动|后台进程|子智能体/ })).toHaveCount(0);
  await expect(titlebar.getByRole("button", { name: "添加标签" })).toBeVisible();

  const chatBox = (await chat.boundingBox())!;
  await waitForRailCentered(page, rail);
  const iconBox = (await process.boundingBox())!;
  expect(iconBox.x + iconBox.width).toBeCloseTo(chatBox.x + chatBox.width, 0);
  const tabStyle = await process.locator(".pragent-activity-tab").evaluate((el, right) => {
    const style = getComputedStyle(el);
    const tab = el.getBoundingClientRect();
    return {
      topLeft: style.borderTopLeftRadius,
      topRight: style.borderTopRightRadius,
      bottomRight: style.borderBottomRightRadius,
      bottomLeft: style.borderBottomLeftRadius,
      borderRightWidth: style.borderRightWidth,
      upperArc: getComputedStyle(el, "::before").borderBottomRightRadius,
      lowerArc: getComputedStyle(el, "::after").borderBottomRightRadius,
      rightGap: Math.abs(tab.right - right),
    };
  }, chatBox.x + chatBox.width);
  expect(parseFloat(tabStyle.topLeft)).toBe(17);
  expect(parseFloat(tabStyle.bottomLeft)).toBe(17);
  expect(tabStyle.topRight).toBe("0px");
  expect(tabStyle.bottomRight).toBe("0px");
  expect(tabStyle.borderRightWidth).toBe("0px");
  expect(tabStyle.rightGap).toBeLessThan(0.5);
  expect(tabStyle.upperArc).toBe("100%");
  expect(tabStyle.lowerArc).toBe("100%");
  const railBox = (await rail.boundingBox())!;
  expect(railBox.y + railBox.height / 2).toBeCloseTo(chatBox.y + chatBox.height / 2, 0);
  await process.hover();
  await expect(page.getByRole("tooltip")).toHaveText("pnpm test --watch");
  const details = chat.getByRole("dialog");
  await expect(details).toHaveCount(0);
  await process.click();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await expect(details).toContainText("pnpm test --watch");
  await expect(details).toContainText("build-worker");
  await expect(details).not.toContainText("worker-1");
  await expect(details.getByRole("button", { name: /pnpm test --watch/ })).toHaveCount(0);
  const box = (await details.boundingBox())!;
  expect(box.x + box.width).toBeLessThan(iconBox.x);
  await page.evaluate(() => document.documentElement.setAttribute("data-window-blur", "true"));
  await expect(titlebar).toHaveCSS("opacity", "0.74");
  await expect(details).toHaveCSS("opacity", "1");
  await expect(details).toHaveCSS("background-color", /^rgb\(/);

  const worker = rail.getByRole("button", { name: /worker-1/ });
  await worker.click();
  await expect(details).toHaveCount(1);
  await expect(details).toContainText("worker-1");
  await expect(details).toContainText("mock-sonnet");
  await expect(details.getByRole("button", { name: "停止进程" })).toHaveCount(0);
  await expect(details).not.toContainText("pnpm test --watch");
  await page.keyboard.press("Escape");
  await expect(details).toHaveCount(0);
  await expect(worker).toBeFocused();
  await page.keyboard.press("Enter");
  await details.getByRole("button", { name: "查看记录" }).click();
  await expect(page.getByRole("dialog", { name: "worker-1", exact: true })).toBeVisible();
  await expect(details).toHaveCount(0);
});

test("后台进程可以单独停止，收起卡片不终止作业，等待期间禁止重复停止", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample&subagents=running");
  const rail = page.getByRole("group", { name: "后台活动" });
  const process = rail.getByRole("button", { name: /后台进程: pnpm test --watch/ });
  const details = page.getByRole("dialog", { name: /pnpm test --watch/ });
  const stop = details.getByRole("button", { name: "停止进程" });
  const close = details.getByRole("button", { name: "关闭", exact: true });
  await process.click();
  await close.click();
  await expect(process).toBeFocused();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("jobs_stop");

  // 暂缓请求，跨越卡片切换和正常轮询后再交给本地 mock 处理。
  await page.evaluate(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const stopJob = api.jobsStop;
    api.jobsStop = async (...args) => {
      await new Promise<void>((resolve) => window.addEventListener("release-stop", () => resolve(), { once: true }));
      return stopJob(...args);
    };
  });
  await process.click();
  await stop.hover();
  await expect(page.getByRole("tooltip")).toHaveText("停止进程");
  await stop.click();
  await expect(stop).toBeDisabled();
  await expect(details).toContainText("正在停止");
  await close.click();
  await expect(process).toHaveAccessibleName(/正在停止/);
  await process.click();
  await expect(stop).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("release-stop")));
  await expect(process).toHaveCount(0);
  await expect(details).toHaveCount(0);
  await expect(rail.getByRole("button", { name: /子智能体/ })).toHaveCount(3);
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((cmd) => cmd === "jobs_stop")).toHaveLength(1);
  expect(calls).not.toContain("agent_abort");
});

test("停止后台进程失败后可在原卡片重试", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=sample");
  const process = page.getByRole("button", { name: /后台进程: pnpm test --watch/ });
  await process.click();
  await page.evaluate(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const stopJob = api.jobsStop;
    api.jobsStop = async () => {
      api.jobsStop = stopJob;
      throw new Error("mock stop failed");
    };
  });
  const stop = page.getByRole("button", { name: "停止进程" });
  await stop.press("Enter");
  await expect(page.getByText("停止进程失败，请重试。")).toBeVisible();
  await expect(stop).toBeEnabled();
  await expect(process).toHaveAccessibleName(/运行中/);
  await stop.click();
  await expect(process).toHaveCount(0);
});

test("mixed activities append below existing icons and recenter without covering right turn navigation", async ({ page }) => {
  await page.goto("/?scenario=long&jobs=sample&subagents=running");
  const rail = page.getByRole("group", { name: "后台活动" });
  const icons = rail.getByRole("button");
  await expect(icons).toHaveCount(4);
  const labels = () => icons.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
  await waitForRailCentered(page, rail);
  const initial = await labels();
  const before = (await rail.boundingBox())!;
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setExperiencePrefs({ turnNavPosition: "right-center" });
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    const next = { ...tree.subagents[0], name: "worker-4", childId: "worker-4", startedAt: Date.now() };
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree, running: 4, subagents: [next, ...tree.subagents.slice().reverse()],
    });
  });
  await expect(icons).toHaveCount(5);
  expect(await labels()).toEqual([...initial, expect.stringContaining("worker-4")]);
  await waitForRailCentered(page, rail);
  const after = (await rail.boundingBox())!;
  const chat = (await page.locator("#main-view-chat").boundingBox())!;
  expect(after.y + after.height / 2).toBeCloseTo(chat.y + chat.height / 2, 0);
  expect(before.y - after.y).toBeCloseTo((after.height - before.height) / 2, 0);
  const nav = (await page.locator("[data-turn-nav-right] [data-turn-nav-rail]").boundingBox())!;
  expect(nav.x + nav.width).toBeLessThanOrEqual(after.x);
  await icons.last().click();
  const detail = (await page.getByRole("dialog", { name: /worker-4/ }).boundingBox())!;
  expect(detail.x + detail.width).toBeLessThanOrEqual(nav.x);
});

test("overflowing activities stay centered and scroll by whole icons above the composer", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 580 });
  await page.goto("/?scenario=session&jobs=sample&subagents=running");
  const chat = page.locator("#main-view-chat");
  const rail = chat.getByRole("group", { name: "后台活动" });
  const icons = rail.getByRole("button");
  await expect(icons).toHaveCount(4);
  await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    const extra = Array.from({ length: 7 }, (_, i) => ({
      ...tree.subagents[0], childId: `child-${i}`, name: `child-${i}`, startedAt: Date.now(),
    }));
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree, running: 10, limit: 10, subagents: [...tree.subagents, ...extra],
    });
  });
  await expect(icons).toHaveCount(11);
  const view = (await chat.boundingBox())!;
  await waitForRailCentered(page, rail);
  const list = (await rail.boundingBox())!;
  expect(list.y + list.height / 2).toBeCloseTo(view.y + view.height / 2, 0);
  expect(list.y + list.height).toBeLessThan((await chat.locator(".dsw-composer-seat").boundingBox())!.y);
  await icons.last().click();
  await expect(chat.getByRole("dialog", { name: /child-6/ })).toBeVisible();
  expect(await rail.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  const last = (await icons.last().boundingBox())!;
  expect(list.height % last.height).toBe(0);
  expect(last.y + last.height).toBeCloseTo(list.y + list.height, 0);
});

test("scrolling the conversation keeps the icons fixed, and settled subagents leave the rail", async ({ page }) => {
  await page.goto("/?scenario=long&subagents=running");
  const rail = page.getByRole("group", { name: "后台活动" });
  const worker = rail.getByRole("button", { name: /worker-1/ });
  await worker.click();
  const before = await worker.boundingBox();
  const chat = page.locator("[data-chat-content]");
  const top = (await chat.boundingBox())!.y;
  await page.mouse.move(650, 350);
  await page.mouse.wheel(0, -500);
  await expect.poll(async () => (await chat.boundingBox())!.y).toBeGreaterThan(top);
  expect(await worker.boundingBox()).toEqual(before);
  const details = page.getByRole("dialog", { name: /worker-1/ });
  await expect(details).toBeVisible();

  await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree,
      running: 1,
      subagents: tree.subagents.map((sub, i) => ({
        ...sub, status: ["completed", "waiting", "aborted"][i],
      })),
    });
  });
  await expect(details).toHaveCount(0);
  await expect(rail.getByRole("button")).toHaveCount(1);
  await expect(rail.getByRole("button", { name: /worker-2.*等待中/ })).toBeVisible();
  await waitForRailCentered(page, rail);
  const remaining = (await rail.boundingBox())!;
  const view = (await page.locator("#main-view-chat").boundingBox())!;
  expect(remaining.y + remaining.height / 2).toBeCloseTo(view.y + view.height / 2, 0);
});

test("activity rail animates entry, exit, reflow, and honors reduced motion", async ({ page }) => {
  await page.goto("/?scenario=long&jobs=sample&subagents=running");
  const railGroup = page.getByRole("group", { name: "后台活动" });
  const rail = page.locator("[data-activity-rail]");
  const icons = railGroup.getByRole("button");
  await expect(icons).toHaveCount(4);
  await waitForRailCentered(page, railGroup);
  await expect.poll(async () => rail.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);

  // 在触发更新的页面内取同一帧，避免多次跨进程查询跨过短暂的入场和退场。
  const entry = await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    const next = { ...tree.subagents[0], name: "worker-4", childId: "worker-4", startedAt: Date.now() };
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree, running: 4, subagents: [next, ...tree.subagents.slice().reverse()],
    });
    await new Promise(requestAnimationFrame);
    const rail = document.querySelector("[data-activity-rail]")!;
    const added = Array.from(rail.querySelectorAll('[role="group"] button')).at(-1)!;
    return {
      label: added.getAttribute("aria-label"),
      trigger: added.getAnimations().length,
      badge: added.querySelector(".pragent-activity-badge")!.getAnimations().length,
      rail: rail.getAnimations().length,
    };
  });
  await expect(icons).toHaveCount(5);
  expect(entry.label).toContain("worker-4");
  expect(entry.trigger).toBeGreaterThan(0);
  expect(entry.badge).toBeGreaterThan(0);
  expect(entry.rail).toBeGreaterThan(0);
  await waitForRailCentered(page, railGroup);
  await expect.poll(async () => rail.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);

  const labels = await icons.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label") ?? ""));
  const targetIndex = labels.findIndex((label, index) => label.startsWith("子智能体:") && index < labels.length - 1);
  const targetLabel = labels[targetIndex];
  const targetName = targetLabel.slice("子智能体: ".length, targetLabel.lastIndexOf(" · "));
  const exit = await page.evaluate(async (name) => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree,
      running: Math.max(0, (tree.running ?? tree.subagents.length) - 1),
      subagents: tree.subagents.map((sub) => (sub.name === name ? { ...sub, status: "completed" } : sub)),
    });
    await new Promise(requestAnimationFrame);
    const rail = document.querySelector("[data-activity-rail]")!;
    const ghosts = rail.querySelectorAll("[data-activity-exit]");
    return {
      count: ghosts.length,
      animated: ghosts[0]?.getAnimations().length,
      moving: Array.from(rail.querySelectorAll('[role="group"] button')).some((node) => node.getAnimations().length > 0),
    };
  }, targetName);
  await expect(icons).toHaveCount(4);
  expect(exit.count).toBe(1);
  expect(exit.animated).toBeGreaterThan(0);
  expect(exit.moving).toBe(true);
  await expect(page.locator("[data-activity-exit]")).toHaveCount(0);
  await waitForRailCentered(page, railGroup);
  await expect.poll(async () => rail.evaluate((el) => el.getAnimations({ subtree: true }).length)).toBe(0);

  await page.evaluate(() => document.documentElement.setAttribute("data-motion", "reduced"));
  await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    const next = { ...tree.subagents[0], name: "worker-5", childId: "worker-5", startedAt: Date.now() };
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree, running: 5, subagents: [...tree.subagents, next],
    });
  });
  await expect(icons).toHaveCount(5);
  expect(await icons.last().evaluate((el) => el.getAnimations().length)).toBe(0);
  expect(await rail.evaluate((el) => el.getAnimations().length)).toBe(0);
  await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree,
      running: 4,
      subagents: tree.subagents.map((sub) => (sub.childId === "worker-5" ? { ...sub, status: "completed" } : sub)),
    });
  });
  await expect(icons).toHaveCount(4);
  await expect(page.locator("[data-activity-exit]")).toHaveCount(0);
});

test("last activity exits in place before the rail unmounts", async ({ page }) => {
  await page.goto("/?scenario=long&subagents=running");
  const rail = page.getByRole("group", { name: "后台活动" });
  const icons = rail.getByRole("button");
  await expect(icons).toHaveCount(3);
  await waitForRailCentered(page, rail);
  const before = (await icons.first().boundingBox())!;

  const exit = await page.evaluate(async () => {
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const store = useSubagentStore.getState();
    const tree = Object.values(store.subagentTrees)[0];
    store.updateSubagentTree(tree.rootSessionId, {
      ...tree,
      running: 0,
      subagents: tree.subagents.map((sub) => ({ ...sub, status: "completed" })),
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const ghosts = document.querySelectorAll("[data-activity-exit]");
    return { count: ghosts.length, top: ghosts[0]?.getBoundingClientRect().top ?? null };
  });
  expect(exit.count).toBe(3);
  expect(exit.top).toBeCloseTo(before.y, 0);
  await expect(page.locator("[data-activity-rail]")).toHaveCount(0);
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
  const waitRow = page.locator('[data-streaming-wait-row="true"]');
  await expect(waitRow).toBeVisible();
  await expect(waitRow).toContainText(/等待 1 个后台任务|Waiting for 1 background/);
  await expect(waitRow).not.toContainText(/等待模型响应|Waiting for model/);
  await expect(page.getByText(/暂未响应|Slow response/)).toHaveCount(0);
});

test("a detached job that finishes calls the model back with a hidden completion notice", async ({
  page,
}) => {
  await page.goto("/?scenario=session&jobs=callback");
  const answer = page.getByText(/浏览器 mock 的流式回复/).last();
  // Nothing starts a turn until the job's completion is observed.
  await expect(answer).toBeVisible({ timeout: 20_000 });
  // The callback is internal context and must not create a visible user message.
  await expect(page.locator('[data-user-bubble]:has-text("background_job_completed")')).toHaveCount(0);
  await expect(page.locator('[data-user-bubble]:has-text("pnpm run build:slow")')).toHaveCount(0);
  await expect(page.getByRole("group", { name: /后台活动|Background activity/ })).toHaveCount(0);

  // React StrictMode runs the snapshot effect twice; the completion must still be delivered once.
  await page.waitForTimeout(1_000);
  const wakeCalls = await page.evaluate(
    () => window.__PRAGENT_MOCK__?.calls.filter((call) => call === "jobs_wake").length ?? 0
  );
  expect(wakeCalls).toBe(1);
});

test("手动停止已订阅完成通知的进程后，模型收到回调且会话中不显示内部通知", async ({ page }) => {
  await page.goto("/?scenario=session&jobs=callback-stop");
  const process = page.getByRole("button", { name: /后台进程: pnpm run build:slow/ });
  await process.click();
  await page.getByRole("button", { name: "停止进程" }).click();
  await expect(process).toHaveCount(0);
  await expect(page.getByText(/已收到后台进程的结束通知/)).toBeVisible();
  await expect(page.getByText(/background_job_completed/)).toHaveCount(0);
  const calls = await page.evaluate(() => window.__PRAGENT_MOCK__?.calls ?? []);
  expect(calls.filter((cmd) => ["jobs_stop", "jobs_wake", "agent_prompt", "agent_abort"].includes(cmd)))
    .toEqual(["jobs_stop", "jobs_wake", "agent_prompt"]);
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
  await page.goto("/?scenario=session&inline=slow&jobs=sample");
  const rail = page.getByRole("group", { name: "后台活动" });
  await expect(rail.getByRole("button", { name: /pnpm test --watch/ })).toBeVisible();
  const input = page.locator("[data-composer-input]");
  await input.fill("!pnpm run lint");
  await input.press("Enter");

  const stop = page.getByRole("button", { name: "停止生成", exact: true });
  await expect(stop).toBeVisible();
  const activity = rail.getByRole("button", { name: /后台进程: pnpm run lint/ });
  await expect(rail.getByRole("button").last()).toHaveAccessibleName(/pnpm run lint/);
  await activity.click();
  await page.keyboard.press("Escape");
  await expect(activity).toBeFocused();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("agent_abort");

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
  await expect(activity).toHaveCount(0);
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
