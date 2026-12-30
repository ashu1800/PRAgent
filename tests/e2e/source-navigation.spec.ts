import { openMainView } from "./main-view-helpers";

import { expect, test, type Page } from "@playwright/test";

async function openFiles(page: Page) {
  await openMainView(page, "文件");
}

test("workspace image previews open directly in a dialog and close accessibly", async ({ page }) => {
  await page.goto("/?scenario=session&imagePreview");
  await openFiles(page);
  await page.getByRole("button", { name: "preview.png", exact: true }).click();

  let dialog = page.getByRole("dialog", { name: "预览图片", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: "preview.png", exact: true })).toBeVisible();
  // Image files open in the overlay instead of replacing the Files view with an inline preview.
  await expect(page.getByTestId("files-preview-pane")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await page.getByRole("button", { name: "preview.png", exact: true }).click();
  dialog = page.getByRole("dialog", { name: "预览图片", exact: true });
  await dialog.getByRole("button", { name: "关闭预览", exact: true }).click();
  await expect(dialog).toHaveCount(0);
});

async function openSource(page: Page, scenario: "enabled" | "missing" | "go" | "ts") {
  await page.goto(`/?scenario=session&navigation=${scenario}`);
  await openFiles(page);
  const filename = scenario === "go" ? "main.go" : scenario === "ts" ? "main.ts" : "main.rs";
  await page.getByRole("button", { name: filename, exact: true }).click();
  await page.getByRole("button", { name: "代码导航", exact: true }).click();
  const preview = page.getByRole("textbox", { name: "源码预览（只读）" });
  await expect(preview).toBeFocused();
  await preview.evaluate((element: HTMLTextAreaElement) => {
    const position = element.value.indexOf("helper") + 1;
    element.setSelectionRange(position, position);
  });
  return page.getByRole("region", { name: "代码导航" });
}

test("definition and references use the UTF-16 caret and open the exact source line", async ({ page }) => {
  const navigation = await openSource(page, "enabled");
  await expect(navigation.getByText("要改动时，点“让 Agent 修改”", { exact: false })).toBeVisible();
  expect(await page.evaluate(() => window.__PRAGENT_MOCK__?.calls)).not.toContain("workspace_navigate");
  await navigation.getByRole("button", { name: "查找引用" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的引用：1");
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的定义：1");
  await navigation.getByRole("button", { name: /support\.rs.*3:8/ }).click();
  await expect(page.locator('[data-source-line="3"]')).toContainText("pub fn helper() {}");
  await expect(navigation).toHaveCount(0);
});

test("source navigation sends the current file and line to the chat for a quick edit", async ({ page }) => {
  const navigation = await openSource(page, "enabled");
  await navigation.getByRole("button", { name: "让 Agent 修改" }).click();
  await expect(page.locator("[data-composer-input]")).toContainText("@main.rs#L1");
  await expect(navigation).toHaveCount(0);
});
test("missing Rust server leaves explicitly labelled text matching available", async ({ page }) => {
  const navigation = await openSource(page, "missing");
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("alert")).toContainText("找不到 rust-analyzer");
  await navigation.getByRole("button", { name: "搜索同名文本" }).click();
  await expect(navigation.getByRole("status")).toHaveText("同名文本匹配：1");
  await expect(navigation.getByText("不是语义引用", { exact: false })).toBeVisible();
});

test("Go previews identify gopls and open the semantic result in the workspace", async ({ page }) => {
  const navigation = await openSource(page, "go");
  await expect(navigation.getByText(/本机 gopls/)).toBeVisible();
  await expect(navigation.getByRole("button", { name: "查找类型定义" })).toHaveCount(0);
  await expect(navigation.getByRole("button", { name: "查看悬浮信息" })).toHaveCount(0);
  await expect(navigation.getByRole("button", { name: "列出符号" })).toHaveCount(0);
  await expect(navigation.getByRole("button", { name: "查看诊断" })).toHaveCount(0);
  await navigation.getByRole("button", { name: "跳转定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的定义：1");
  await navigation.getByRole("button", { name: /support\.go.*3:6/ }).click();
  await expect(page.locator('[data-source-line="3"]')).toContainText("func helper() {}");
});

test("Rust previews expose type definition, hover, symbols and diagnostics", async ({ page }) => {
  const navigation = await openSource(page, "enabled");
  await navigation.getByRole("button", { name: "查找类型定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的类型定义：1");
  await expect(navigation.getByRole("button", { name: /support\.rs.*3:8/ })).toBeVisible();
  await navigation.getByRole("button", { name: "查看悬浮信息" }).click();
  await expect(navigation.getByRole("status")).toHaveText("悬浮信息");
  await expect(navigation.getByText("fn helper()", { exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "列出符号" }).click();
  await expect(navigation.getByRole("status")).toHaveText("文档符号：2");
  await expect(navigation.getByRole("button", { name: /main.*1:4/ })).toBeVisible();
  await navigation.getByRole("button", { name: "查看诊断" }).click();
  await expect(navigation.getByRole("status")).toHaveText("诊断：1");
  await expect(navigation.getByText("unused helper", { exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: /unused helper.*2:19/ }).click();
  await expect(navigation).toHaveCount(0);
  await expect(page.locator('[data-source-line="2"]')).toContainText("helper();");
});

test("TypeScript previews identify tsserver and query semantic results", async ({ page }) => {
  const navigation = await openSource(page, "ts");
  await expect(navigation.getByText(/本机 tsserver/)).toBeVisible();
  await navigation.getByRole("button", { name: "查找类型定义" }).click();
  await expect(navigation.getByRole("status")).toHaveText("工作区内的类型定义：1");
  await expect(navigation.getByRole("button", { name: /support\.ts.*3:17/ })).toBeVisible();
  await navigation.getByRole("button", { name: "查看悬浮信息" }).click();
  await expect(navigation.getByText("function helper(): Date", { exact: true })).toBeVisible();
  await navigation.getByRole("button", { name: "列出符号" }).click();
  await expect(navigation.getByRole("status")).toHaveText("文档符号：2");
  await navigation.getByRole("button", { name: "查看诊断" }).click();
  await expect(navigation.getByRole("status")).toHaveText("诊断：1");
  await expect(navigation.getByText("unused helper", { exact: true })).toBeVisible();
});

test("diagnosticsAfterEdit defaults off and saves from Agent settings", async ({ page }) => {
  await page.goto("/?scenario=session");
  const openSettingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await openSettingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  const toggle = settings.getByRole("switch", { name: "编辑后检查错误", exact: true });
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("config_save_settings")))
    .toBe(true);
  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const reopened = page.getByRole("dialog", { name: "设置", exact: true });
  await reopened.getByRole("button", { name: "智能体", exact: true }).click();
  await expect(reopened.getByRole("switch", { name: "编辑后检查错误", exact: true })).toBeChecked();
});

test("codeStructure and codeStructureIndex default off, honor dependency and persist", async ({ page }) => {
  await page.goto("/?scenario=session");
  const openSettingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await openSettingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();
  await settings.getByRole("button", { name: /^高级编程设置/ }).click();

  const structure = settings.getByRole("switch", { name: "理解代码结构", exact: true });
  const index = settings.getByRole("switch", { name: "代码结构声明索引", exact: true });
  await expect(structure).not.toBeChecked();
  await expect(index).not.toBeChecked();
  await expect(index).toBeDisabled();

  await structure.click();
  await expect(structure).toBeChecked();
  await expect(index).toBeEnabled();
  await index.click();
  await expect(index).toBeChecked();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("config_save_settings")))
    .toBe(true);

  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const reopened = page.getByRole("dialog", { name: "设置", exact: true });
  await reopened.getByRole("button", { name: "智能体", exact: true }).click();
  await reopened.getByRole("button", { name: /^高级编程设置/ }).click();
  const reopenedStructure = reopened.getByRole("switch", { name: "理解代码结构", exact: true });
  const reopenedIndex = reopened.getByRole("switch", { name: "代码结构声明索引", exact: true });
  await expect(reopenedStructure).toBeChecked();
  await expect(reopenedIndex).toBeChecked();
  await expect(reopenedIndex).toBeEnabled();

  await reopenedStructure.click();
  await expect(reopenedStructure).not.toBeChecked();
  await expect(reopenedIndex).toBeDisabled();
});

test("codeRefactor defaults off, is independent of codeStructure and persists", async ({ page }) => {
  await page.goto("/?scenario=session");
  const openSettingsButton = page.locator("aside").first().getByRole("button", { name: /^软件设置/ });
  await openSettingsButton.click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "智能体", exact: true }).click();

  const search = settings.getByPlaceholder(/搜索设置/);
  await search.fill("code_refactor");
  await expect(settings.getByRole("button", { name: "智能体", exact: true })).toBeVisible();
  await search.fill("重构");
  await expect(settings.getByRole("button", { name: "智能体", exact: true })).toBeVisible();
  await expect(settings.getByRole("heading", { name: /^编程工具/ })).toBeVisible();
  await search.fill("");
  await settings.getByRole("button", { name: /^高级编程设置/ }).click();

  const structure = settings.getByRole("switch", { name: "理解代码结构", exact: true });
  const refactor = settings.getByRole("switch", { name: "代码重构工具", exact: true });
  await expect(structure).not.toBeChecked();
  await expect(refactor).not.toBeChecked();
  await expect(refactor).toBeEnabled();
  await settings.getByRole("button", { name: "代码重构工具说明", exact: true }).click();
  await expect(settings.getByText("依赖本机语言服务", { exact: false })).toBeVisible();

  await refactor.click();
  await expect(refactor).toBeChecked();
  await expect(structure).not.toBeChecked();
  await expect
    .poll(() => page.evaluate(() => window.__PRAGENT_MOCK__?.calls.includes("config_save_settings")))
    .toBe(true);

  await settings.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(settings).toHaveCount(0);
  await openSettingsButton.click();
  const reopened = page.getByRole("dialog", { name: "设置", exact: true });
  await reopened.getByRole("button", { name: "智能体", exact: true }).click();
  await reopened.getByRole("button", { name: /^高级编程设置/ }).click();
  const reopenedStructure = reopened.getByRole("switch", { name: "理解代码结构", exact: true });
  const reopenedRefactor = reopened.getByRole("switch", { name: "代码重构工具", exact: true });
  await expect(reopenedStructure).not.toBeChecked();
  await expect(reopenedRefactor).toBeChecked();
  await expect(reopenedRefactor).toBeEnabled();

  await reopenedStructure.click();
  await expect(reopenedStructure).toBeChecked();
  await reopenedStructure.click();
  await expect(reopenedStructure).not.toBeChecked();
  await expect(reopenedRefactor).toBeChecked();
  await expect(reopenedRefactor).toBeEnabled();
});

test("code_refactor cards show per-file preview and applied diffs without counting previews as writes", async ({ page }) => {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();

  await page.evaluate(async () => {
    const url = performance.getEntriesByType("resource")
      .find((entry) => new URL(entry.name).pathname === "/src/stores/useSessionStore.ts")!.name;
    const { useSessionStore } = await import(url);
    const current = useSessionStore.getState().current!;
    const timestamp = Date.now();
    const iso = new Date(timestamp).toISOString();
    const hunk = (line: number, oldText: string, newText: string) => ({
      oldStart: line,
      oldLines: 1,
      newStart: line,
      newLines: 1,
      lines: [
        { kind: "del", oldLine: line, content: oldText },
        { kind: "add", newLine: line, content: newText },
      ],
    });
    const files = [
      { path: "src/lib/format.ts", addedLines: 1, removedLines: 1, replacements: 1,
        hunks: [hunk(13, "export function formatDuration() {}", "export function formatTime() {}")],
        diff: "--- a\n+++ b\n@@ -13 +13 @@\n-export function formatDuration() {}\n+export function formatTime() {}\n" },
      { path: "src/lib/blank.ts", addedLines: 1, removedLines: 1, replacements: 1,
        hunks: [hunk(1, "import { formatDuration } from './format';", "import { formatTime } from './format';")],
        diff: "--- a\n+++ b\n@@ -1 +1 @@\n-import { formatDuration } from './format';\n+import { formatTime } from './format';\n" },
    ];
    const assistant = (id: string, content: any[], stopReason: string) => ({
      kind: "message" as const,
      id,
      timestamp: iso,
      message: {
        role: "assistant" as const,
        content,
        api: "anthropic-messages" as const,
        provider: "mock",
        model: "mock-sonnet",
        stopReason,
        timestamp,
      },
    });
    const toolResult = (id: string, toolCallId: string, text: string, details: Record<string, unknown>) => ({
      kind: "message" as const,
      id,
      timestamp: iso,
      message: {
        role: "toolResult" as const,
        toolCallId,
        toolName: "code_refactor",
        content: [{ type: "text", text }],
        isError: false,
        details,
        timestamp,
      },
    });
    const entries = [
      { kind: "message" as const, id: "u-refactor-e2e", timestamp: iso,
        message: { role: "user" as const, content: [{ type: "text", text: "重命名 formatDuration" }], timestamp } },
      assistant("a-refactor-preview", [{ type: "toolCall", id: "cr-preview-call", name: "code_refactor", arguments: { mode: "rename", path: "src/lib/format.ts", line: 13, column: 17, newName: "formatTime" } }], "toolUse"),
      toolResult("r-refactor-preview", "cr-preview-call", "预览", { fileUnchanged: true, files }),
      assistant("a-refactor-apply", [{ type: "toolCall", id: "cr-apply-call", name: "code_refactor", arguments: { mode: "apply", previewId: "preview-1" } }], "toolUse"),
      toolResult("r-refactor-apply", "cr-apply-call", "已应用", {
        fileUnchanged: false,
        files: files.map((file, index) => ({ ...file, recordedPath: file.path, fileRewindId: `rewind-${index + 1}` })),
      }),
      assistant("a-refactor-final", [{ type: "text", text: "重构完成" }], "stop"),
    ];
    useSessionStore.setState({ current: { ...current, linearEntries: [...current.linearEntries, ...entries] } });
  });

  const turn = page.locator('[data-turn-id="u-refactor-e2e"]');
  await expect(turn).toBeVisible();
  const processToggle = turn.locator(".pragent-task-toggle");
  if ((await processToggle.getAttribute("aria-expanded")) === "false") await processToggle.click();
  await turn.getByRole("button", { name: "重构，已重构", exact: true }).click();

  const preview = turn.getByRole("button", { name: "重构", exact: true });
  await expect(preview).toHaveAttribute("aria-description", "2 个文件");
  await preview.click();
  await expect(turn.getByRole("group", { name: "代码差异" })).toHaveCount(2);
  await expect(turn.getByText("src/lib/format.ts", { exact: true }).first()).toBeVisible();
  await expect(turn.getByText("src/lib/blank.ts", { exact: true }).first()).toBeVisible();

  const applied = turn.getByRole("button", { name: "已重构", exact: true });
  await applied.click();
  await expect(turn.getByRole("group", { name: "代码差异" })).toHaveCount(4);
  await expect(turn.getByRole("region", { name: "本轮变更与命令" }).getByRole("button", {
    name: "本轮变更与命令 2 个文件 · 0 条命令 +2 −2", exact: true,
  })).toBeVisible();
});

test("source navigation places the initial caret after leading indentation", async ({ page }) => {
  await page.goto("/?scenario=session&navigation=enabled");
  await openFiles(page);
  await page.getByRole("button", { name: "main.rs", exact: true }).first().waitFor();
  await page.evaluate(() => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const original = ipc.invoke.bind(ipc);
    ipc.invoke = async (command, args) => {
      if (command === "workspace_read_file_preview" && args?.path === "main.rs") {
        const content = "    let helper = 1;\nfn main() {}\n";
        return { relPath: "main.rs", kind: "text", content, size: content.length, truncated: false, revision: "indent-rev-1" };
      }
      return original(command, args);
    };
  });
  await page.getByRole("button", { name: "main.rs", exact: true }).click();
  await page.getByRole("button", { name: "代码导航", exact: true }).click();
  const preview = page.getByRole("textbox", { name: "源码预览（只读）" });
  await expect(preview).toBeFocused();
  const selectionStart = await preview.evaluate((el: HTMLTextAreaElement) => el.selectionStart);
  expect(selectionStart).toBe(4);
  await expect(page.getByText("第 1 行，第 5 列", { exact: true })).toBeVisible();
});
