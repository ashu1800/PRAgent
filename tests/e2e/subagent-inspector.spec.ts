import { expect, test, type Page } from "@playwright/test";

async function openInspector(page: Page, scenario: "running" | "fork" | "completed" = "running") {
  await page.goto("/?scenario=session&subagents=running&theme=light");
  await expect(page.getByRole("button", { name: /子智能体: worker-1/ })).toBeVisible();
  const update = await page.evaluateHandle(async (scenario) => {
    const { api } = await import("/src/lib/tauri.ts");
    const { useSubagentStore } = await import("/src/stores/useSubagentStore.ts");
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setExperiencePrefs({ palettePreset: "forest" });
    const { current, runStates } = useSessionStore.getState();
    const root = current.sessionId;
    const store = useSubagentStore.getState();
    const tree = store.subagentTrees[root];
    const child = {
      ...tree.subagents[0], name: "integration", label: "验证真实 Agent 结果回查",
      mode: scenario === "fork" ? "fork" : "spawn", modelId: "deepseek-v4.1-flash",
      status: scenario === "completed" ? "completed" : "running",
      startedAt: Date.now() - 24000, finishedAt: scenario === "completed" ? Date.now() : undefined,
    };
    const snapshot = { ...tree, subagents: [child] };
    store.updateSubagentTree(root, snapshot);
    if (scenario !== "completed") {
      useSessionStore.setState({ runStates: { ...runStates, [root]: { ...runStates[root], isRunning: true } } });
    }
    const entry = (id: string, role: string, content: unknown[], extra = {}) => ({
      id, kind: "message", timestamp: new Date().toISOString(),
      message: { role, content, timestamp: Date.now(), ...extra },
    });
    const text = (text: string) => ({ type: "text", text });
    const call = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: "src/lib/format.ts" } });
    const task = scenario === "completed" ? "核对测试结果" : [
      "在 `src-tauri/tests/e2e_agent.rs` 中补充离线端到端测试，用项目已有的虚拟 provider 验证结果回查。",
      "只修改指定测试文件，不要改动其他文件。",
      "覆盖独立会话与分支上下文。",
      "保留已有断言，核对工具输出。",
      "说明验证命令与观察到的结果。",
    ].join("\n\n");
    const note = "\n\nYour final answer is delivered automatically if your parent is still online. Include the result and relevant evidence in that answer; " +
      "the parent does not receive your full transcript, tool output, or reasoning. If your last action is a message to your parent, " +
      "the completion notice omits your final answer; include the result and relevant evidence in that message.";
    const entries = [
      ...(scenario === "fork" ? [entry("parent", "assistant", [call("parent-read")])] : []),
      { ...entry("task", "user", [text(`Agent lead sent a message: ${task}${note}`)]), source: { kind: "agentMessage", senderName: "lead", senderSessionId: root } },
      entry("activity", "assistant", [{ type: "thinking", thinking: "核对测试入口" }, call("read-1")]),
      entry("result", "toolResult", [text("export function formatDuration() {}")], { toolName: "read", toolCallId: "read-1", isError: false }),
    ];
    if (scenario === "completed") entries.push(entry("answer", "assistant", [text("已核对测试结果。") ]));
    api.subagentGetTranscript = async () => ({ ...current, sessionId: child.childId, linearEntries: structuredClone(entries) });
    api.subagentListTree = async () => snapshot;
    api.subagentSendMessage = async (_root: string, _child: string, message: string) => {
      entries.push(entry("reply", "user", [text(message)]));
      return "reply";
    };
    store.openSubagentInspector(root, child.childId);
    return (message: string) => entries.push(entry(`log-${entries.length}`, "assistant", [text(message)]));
  }, scenario);
  const dialog = page.getByRole("dialog", { name: "integration", exact: true });
  await expect(dialog.getByText("委派任务", { exact: true })).toBeVisible();
  return { dialog, update };
}

test("短记录按内容收紧，委派正文和最近调用清晰可读", async ({ page }) => {
  await page.setViewportSize({ width: 1523, height: 942 });
  const { dialog } = await openInspector(page);
  await expect(dialog).not.toContainText("Agent lead sent a message:");
  await expect(dialog).not.toContainText("Your final answer is delivered automatically");
  await expect(dialog).toContainText("来自 lead");
  await expect(dialog.getByText("运行中", { exact: true })).toHaveCount(1);
  await expect(dialog.getByText("最近调用", { exact: true })).toBeVisible();
  await expect(dialog).toContainText("src/lib/format.ts");
  expect((await dialog.boundingBox())!.height).toBeLessThan(650);
  await expect(dialog.getByRole("button", { name: "停止", exact: true })).not.toBeFocused();
  await dialog.getByRole("button", { name: "展开全部" }).click();
  await expect(dialog.getByText("说明验证命令与观察到的结果。")).toBeInViewport();
  await dialog.getByRole("button", { name: "收起", exact: true }).click();
  const input = dialog.getByRole("textbox");
  const height = (await input.boundingBox())!.height;
  await input.fill("追加验证");
  await input.press("Shift+Enter");
  await input.pressSequentially("OK");
  await expect(input).toHaveValue("追加验证\nOK");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(dialog).toContainText("追加验证");
  expect((await input.boundingBox())!.height).toBe(height);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("窄窗口只统计子任务调用，回看历史时可主动返回最新记录", async ({ page }) => {
  const { dialog, update } = await openInspector(page, "fork");
  await page.setViewportSize({ width: 390, height: 600 });
  await expect(dialog).toContainText("1 次工具调用");
  await expect(dialog.getByRole("button", { name: /继承的父对话上下文/ })).toBeVisible();
  const region = dialog.getByRole("region", { name: "查看记录" });
  await dialog.getByRole("button", { name: "展开全部" }).click();
  await dialog.getByRole("button", { name: "收起", exact: true }).click();
  await update.evaluate((append) => append("历史输出\n\n".repeat(48) + "第一轮结束"));
  await expect(dialog.getByText("第一轮结束")).toBeInViewport();
  await region.evaluate((el) => { el.scrollTop = 0; });
  const jump = dialog.getByRole("button", { name: "回到最新记录" });
  await expect(jump).toBeVisible();
  await update.evaluate((append) => append("第二轮结束"));
  await expect(dialog.getByText("第二轮结束")).toBeAttached();
  expect(await region.evaluate((el) => el.scrollTop)).toBe(0);
  await jump.click();
  await expect(dialog.getByText("第二轮结束")).toBeInViewport();
  await expect(dialog.getByRole("textbox")).toBeInViewport({ ratio: 1 });
  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
});

test("已完成的短任务不展示停止、展开和发送操作", async ({ page }) => {
  const { dialog } = await openInspector(page, "completed");
  await expect(dialog).toContainText("已核对测试结果。");
  await expect(dialog.getByRole("button", { name: /^(停止|展开全部)$/ })).toHaveCount(0);
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "关闭", exact: true })).toBeVisible();
});
