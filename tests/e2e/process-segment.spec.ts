import { expect, test, type Page } from "@playwright/test";

async function openProcessFixture(page: Page) {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  return page.evaluateHandle(async () => {
    const urls = performance.getEntriesByType("resource").map(entry => entry.name);
    const load = (path: string) => import(urls.find(url => new URL(url).pathname.endsWith(path)) ?? path);
    const [react, dom, { ToolCard }, { ToolCallGroup }, { ProcessSegmentRow }, { LIVE_PROCESS_ENTRY_ID },
      { useBashJobsStore }, { useSessionStore }, { useAppStore }, { useSubagentStore }] = await Promise.all([
      load("/deps/react.js"), load("/deps/react-dom_client.js"), load("/src/components/tools/ToolCard.tsx"),
      load("/src/components/tools/ToolCallGroup.tsx"), load("/src/components/chat/ProcessSegmentRow.tsx"),
      load("/src/lib/processSegments.ts"), load("/src/stores/useBashJobsStore.ts"),
      load("/src/stores/useSessionStore.ts"), load("/src/stores/useAppStore.ts"), load("/src/stores/useSubagentStore.ts"),
    ]);
    const h = (react.default ?? react).createElement;
    const host = document.body.appendChild(document.createElement("div"));
    host.id = "process-fixture";
    const root = (dom.default ?? dom).createRoot(host);
    const call = { toolName: "read", toolCallId: "read", resultEntryId: "read-result", status: "done",
      argumentsObj: { file_path: "example.txt" }, resultContent: [{ type: "text", text: "example" }] };
    const miss = { ...call, status: "error", details: { recoverableMiss: true } };
    return {
      cards() {
        const failure = { ...call, status: "error" };
        const cards = [
          { ...miss, resultEntryId: "single" },
          { ...call, resultEntryId: "mixed", mergedFileCalls: [miss, call] },
          { ...miss, resultEntryId: "failure", mergedFileCalls: [failure, miss] },
        ];
        root.render(h("div", null, cards.map(props => h(ToolCard, { ...props, key: props.resultEntryId }))));
      },
      row(active: boolean, partIdx = 0, waiting = false) {
        const text = partIdx === 0 ? "第一段思考" : "第二段思考";
        const segment = { key: "segment", refs: [
          { entryId: "a", partIdx: 0, part: { type: "toolCall", id: "todo", name: "todo_write", arguments: {} } },
          { entryId: LIVE_PROCESS_ENTRY_ID, partIdx, part: { type: "thinking", thinking: text } },
        ] };
        root.render(h(ProcessSegmentRow, { segment, liveThinkingActive: active, liveThinkingStartedAt: partIdx + 1,
          awaitingFollowup: waiting, toolResultMap: { todo: { entryId: "result", content: [], isError: false } } }));
      },
      group() {
        root.render(h(ToolCallGroup, { calls: [call, { ...call, toolCallId: "read-2" }], awaitingFollowup: true }));
      },
      backgroundJob() {
        const sid = useSessionStore.getState().current.sessionId;
        useBashJobsStore.setState({ bySession: { [sid]: { jobs: [{ id: "synthetic", status: "running" }] } } });
      },
      waitForChild() {
        const sid = useSessionStore.getState().current.sessionId;
        useSubagentStore.setState({ subagentTrees: { [sid]: { rootSessionId: sid, running: 1, limit: 4,
          subagents: [{ childId: "child", name: "child", status: "running", sessionPath: "/mock/child" }] } } });
        useBashJobsStore.setState({ bySession: {} });
      },
      english() { useAppStore.getState().setLocale("en"); },
    };
  });
}

test("未命中与真实失败在单卡和合并文件卡上可区分", async ({ page }) => {
  const fixture = await openProcessFixture(page);
  await fixture.evaluate(f => f.cards());
  const host = page.locator("#process-fixture");
  for (const id of ["single", "mixed"]) {
    const card = host.locator(`[data-tool-result="${id}"]`);
    await expect(card.getByRole("button").first()).toHaveAccessibleDescription(/未命中/);
    await expect(card.locator('[data-process-icon="error"]')).toHaveCount(0);
    await expect(card.locator(".pragent-tool-status")).toContainText("未命中");
  }
  await host.locator('[data-result-id="single"]').click();
  const output = host.locator('[data-tool-result="single"] .pragent-tool-io-label').filter({ hasText: "OUT" });
  await expect(output).toBeVisible();
  await expect(output).not.toHaveAttribute("data-tone", "error");
  const failure = host.locator('[data-tool-result="failure"]');
  await expect(failure.locator('[data-process-icon="error"]')).toHaveCount(1);
  await expect(failure.locator('.pragent-tool-status[data-tone="error"]')).toBeVisible();
});

test("合并行保留思考节点至退出并显示下一段", async ({ page }) => {
  const fixture = await openProcessFixture(page);
  await fixture.evaluate(f => f.row(true));
  const host = page.locator("#process-fixture");
  const live = host.locator('.dsh-thinking-scroll[data-thinking-streaming="true"]');
  await expect(live).toHaveText("第一段思考");
  const closed = await live.evaluateHandle(el => {
    const container = el.closest('.dsh-collapse[style*="140ms"]')!;
    let startedClosing = false;
    const observer = new MutationObserver(() => {
      if (container.isConnected && container.getAttribute("data-open") === "false") startedClosing = true;
      if (!container.isConnected) observer.disconnect();
    });
    observer.observe(container.parentElement!, { attributes: true, attributeFilter: ["data-open"], childList: true, subtree: true });
    return () => startedClosing && !container.isConnected;
  });
  await fixture.evaluate(f => f.row(false));
  await expect.poll(() => closed.evaluate(done => done())).toBe(true);
  const toggle = host.locator(".pragent-process-toggle.group");
  await expect(toggle).toContainText("已更新待办清单");
  await fixture.evaluate(f => f.english());
  await expect(toggle).toContainText("Updated todo list");
  await fixture.evaluate(f => f.row(true, 1));
  await expect(live).toHaveText("第二段思考");
});

test("两种分组等待提示随当前会话切换", async ({ page }) => {
  const fixture = await openProcessFixture(page);
  const toggle = page.locator("#process-fixture .pragent-process-toggle.group");
  await fixture.evaluate(f => { f.backgroundJob(); f.group(); });
  await expect(toggle).toContainText("等待 1 个后台任务");
  await fixture.evaluate(f => f.row(false, 0, true));
  await expect(toggle).toContainText("等待 1 个后台任务");
  await fixture.evaluate(f => f.waitForChild());
  await expect(toggle).toContainText("等待 1 个子智能体");
  await page.locator("aside").first().getByRole("button", { name: /重构侧边栏分组/ }).click();
  await expect(toggle).toContainText("等待模型响应");
  await expect(toggle).not.toContainText("后台任务");
});
