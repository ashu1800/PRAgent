import { expect, test, type Page } from "@playwright/test";

const composer = (page: Page) => page.locator("[data-composer-input]");
const sidebar = (page: Page) => page.locator("aside").first();

type CapturedPrompt = { sessionId: string; text: string };

/**
 * Captures `agent_prompt` targets and holds `/plan` and `/goal` IPC calls until released, so the
 * test can switch sessions while the slash command is still awaiting.
 */
async function gateSessionCommands(page: Page, failPrompt = false) {
  await page.evaluate((failPrompt) => {
    const internals = (
      window as unknown as { __TAURI_INTERNALS__: { invoke: CallableFunction } }
    ).__TAURI_INTERNALS__;
    const prev = internals.invoke;
    const gates: Array<() => void> = [];
    const prompts: CapturedPrompt[] = [];
    const host = window as unknown as {
      __sessionCommandGates: Array<() => void>;
      __releaseSessionCommands: () => void;
      __capturedPrompts: CapturedPrompt[];
    };
    host.__sessionCommandGates = gates;
    host.__capturedPrompts = prompts;
    host.__releaseSessionCommands = () => {
      gates.splice(0).forEach((run) => run());
    };
    internals.invoke = (cmd: string, args: unknown, opts: unknown) => {
      if (cmd === "agent_prompt") {
        const payload = args as { sessionId: string; text: string };
        prompts.push({ sessionId: payload.sessionId, text: payload.text });
        if (failPrompt) return Promise.reject(new Error("test prompt rejected"));
      }
      if (cmd === "agent_set_plan_mode" || cmd === "agent_goal_command") {
        return new Promise((resolve, reject) => {
          gates.push(() => {
            if (cmd === "agent_goal_command" && (args as { action: string }).action === "resume") {
              resolve({ phase: "active", objective: "继续登录改造", roundsUsed: 1, maxGoalRounds: 20 });
              return;
            }
            void Promise.resolve(prev.call(internals, cmd, args, opts)).then(resolve, reject);
          });
        });
      }
      return prev.call(internals, cmd, args, opts);
    };
  }, failPrompt);
}

async function submitCommand(page: Page, command: string) {
  await composer(page).fill(command);
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __sessionCommandGates: unknown[] }).__sessionCommandGates.length))
    .toBe(1);
}

async function releaseCommand(page: Page) {
  await page.evaluate(() =>
    (window as unknown as { __releaseSessionCommands: () => void }).__releaseSessionCommands()
  );
}

async function switchBack(page: Page) {
  const original = sidebar(page).getByRole("button", { name: /修复 formatDuration/ });
  await original.click();
  await expect(original).toHaveAttribute("aria-current", "page");
}

async function switchAwayWithDraft(page: Page, draft: string) {
  const other = sidebar(page).getByRole("button", { name: /重构侧边栏分组/ });
  await other.click();
  await expect(other).toHaveAttribute("aria-current", "page");
  await composer(page).fill(draft);
}

test("/plan pins the awaiting command to its starting session and keeps the switched draft", async ({
  page,
}) => {
  await page.goto("/?scenario=session");
  await expect(sidebar(page).getByRole("button", { name: /修复 formatDuration/ })).toBeVisible();
  const input = composer(page);
  await gateSessionCommands(page);

  await submitCommand(page, "/plan 分析登录流程");
  await switchAwayWithDraft(page, "切换后的新草稿");
  await releaseCommand(page);

  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __capturedPrompts: CapturedPrompt[] }).__capturedPrompts))
    .toEqual([{ sessionId: "mock-session", text: "分析登录流程" }]);
  // The switched-to conversation keeps its own draft instead of being cleared by the command.
  await expect(input).toHaveText("切换后的新草稿");

  // Switching back must not resurrect the already-sent `/plan` draft for a duplicate send.
  await switchBack(page);
  await expect(input).toHaveText("");
});

for (const [command, objective] of [
  ["/goal 完成登录改造", "完成登录改造"],
  ["/goal resume", "继续登录改造"],
]) {
  test(`${command} pins the continuation prompt to its starting session and keeps the switched draft`, async ({ page }) => {
    await page.goto(command === "/goal resume" ? "/?scenario=session&dock=both" : "/?scenario=session");
    await expect(sidebar(page).getByRole("button", { name: /修复 formatDuration/ })).toBeVisible();
    const input = composer(page);
    await gateSessionCommands(page);

    await submitCommand(page, command);
    await switchAwayWithDraft(page, "另一个会话的草稿");
    await releaseCommand(page);

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __capturedPrompts: CapturedPrompt[] }).__capturedPrompts))
      .toEqual([{ sessionId: "mock-session", text: expect.stringContaining(objective) }]);
    await expect(input).toHaveText("另一个会话的草稿");
    await switchBack(page);
    await expect(input).toHaveText("");
  });
}

for (const command of ["/plan 分析登录流程", "/goal 完成登录改造"]) {
  test(`${command} restores text and attachments in the original session after a failed send`, async ({ page }) => {
    await page.goto("/?scenario=session");
    await expect(sidebar(page).getByRole("button", { name: /修复 formatDuration/ })).toBeVisible();
    await gateSessionCommands(page, true);
    const input = composer(page);
    await input.evaluate((element) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File(["fixture"], "login.png", { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
    const image = page.getByRole("img", { name: "login.png" });
    await expect(image).toBeVisible();
    await submitCommand(page, command);
    await switchAwayWithDraft(page, "另一个会话的草稿");
    await releaseCommand(page);
    await expect(page.getByText(/test prompt rejected/).first()).toBeVisible();
    await expect(input).toHaveText("另一个会话的草稿");
    await expect(image).toHaveCount(0);
    await switchBack(page);
    await expect(input).toHaveText(command);
    await expect(image).toBeVisible();
  });
}

test("a failed /plan does not replace edits made after switching back", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(sidebar(page).getByRole("button", { name: /修复 formatDuration/ })).toBeVisible();
  await gateSessionCommands(page, true);
  await submitCommand(page, "/plan 分析登录流程");
  await switchAwayWithDraft(page, "另一份草稿");
  await switchBack(page);
  await composer(page).fill("后来编辑的内容");
  await releaseCommand(page);
  await expect(page.getByText(/test prompt rejected/).first()).toBeVisible();
  await expect(composer(page)).toHaveText("后来编辑的内容");
});
