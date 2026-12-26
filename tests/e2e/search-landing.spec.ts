import { expect, test } from "@playwright/test";

test("查找跨页命中超长工具输出，只挂载附近片段且不抢焦点", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  await page.evaluate(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const { useSessionStore } = await import(path);
    const { current } = useSessionStore.getState();
    const entries = [current.linearEntries[0]];
    for (let i = 0; i < 140; ++i) {
      const id = `c${i}`;
      const name = i >= 4 && i <= 6 ? "read" : "bash";
      entries.push({ kind: "message", id: `a${i}`, timestamp: "", message: {
        role: "assistant", api: "openai-completions", provider: "p", model: "m", timestamp: i + 1,
        content: [
          ...(i === 7 ? [{ type: "thinking", thinking: "thought-target" }] : []),
          { type: "toolCall", name, id, arguments: name === "read" ? { path: "example.ts" } : { command: "pnpm test" } },
        ],
      } }, { kind: "message", id: `r${i}`, timestamp: "", message: {
        role: "toolResult", toolName: name, toolCallId: id, timestamp: i + 1, isError: false,
        content: [{ type: "text", text: i === 2 ? "log\n".repeat(15000) + "unique-target" : i === 5 ? "read-target" : "ok" }],
      } });
    }
    entries.push(current.linearEntries.at(-1));
    useSessionStore.setState({ current: { ...current, linearEntries: entries } });
  });
  await page.locator("[data-composer-input]").press("Control+f");
  const input = page.getByRole("search", { name: "查找当前对话..." }).getByRole("textbox");
  await input.fill("unique-target");
  const excerpt = page.locator('[data-tool-result="r2"] [data-match-excerpt]');
  await expect(excerpt).toBeInViewport();
  await expect(excerpt).toContainText("unique-target");
  expect((await excerpt.innerText()).length).toBeLessThan(210);
  await expect(page.locator("[data-turn-text-match]")).toHaveCount(1);
  await expect(input).toBeFocused();
  await input.fill("read-target");
  await expect(page.locator('[data-tool-result="r5"]')).toBeInViewport();
  await expect(page.locator('[data-result-id="r5"]')).toHaveAttribute("aria-expanded", "true");
  await input.fill("thought-target");
  await expect(page.locator('[data-thinking-key="a7-0"]')).toBeInViewport();
  await expect(input).toBeFocused();
  await input.fill("unique-target");
  await expect(excerpt).toBeInViewport();
  await input.press("Escape");
  await expect(excerpt).toHaveCount(0);
  await expect(page.locator("[data-turn-text-match]")).toHaveCount(0);
});
