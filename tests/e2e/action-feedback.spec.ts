import { test, expect, type Page } from "@playwright/test";

async function prepare(page: Page, mode: "denied" | "offline" | "ready" | "fallback") {
  await page.goto("/?scenario=session");
  await expect(page.locator(".md-code-block")).toBeVisible();
  await page.evaluate(async (mode) => {
    const load = (file: string) => import(performance.getEntriesByType("resource").find((r) => new URL(r.name).pathname === `/src/${file}.ts`)?.name ?? `/src/${file}.ts`);
    const { useSessionStore } = await load("stores/useSessionStore");
    const { useTerminalStore } = await load("stores/useTerminalStore");
    const { useWorkspaceStore } = await load("stores/useWorkspaceStore");
    const { api } = await load("lib/tauri");
    const current = structuredClone(useSessionStore.getState().current);
    const msg = (id: string) => current.linearEntries.find((entry: {id:string}) => entry.id === id).message;
    msg("a3").content[0].arguments.command = "echo TEST_ONLY";
    msg("r3").details.fullOutputPath = "C:/external/logs/output.log";
    useSessionStore.setState({ current });
    const calls: string[] = [];
    Object.assign(window, { feedbackCalls: calls });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => {
      calls.push(`copy:${value}`);
      if (mode === "denied") throw new Error("denied");
    } } });
    api.workspaceOpenDir = async (path: string) => {
      calls.push(`open:${path}`);
      if (calls.length === 1) throw new Error("unavailable");
    };
    api.terminalWrite = async (id: string, value: string) => {
      calls.push(`send:${id}:${value}`);
      if (mode === "offline") throw new Error(value);
    };
    const cwd = useWorkspaceStore.getState().cwd;
    for (const dir of mode === "ready" || mode === "offline" ? [cwd, "C:/other"] : ["C:/other"]) {
      useTerminalStore.getState().addTab({id: dir === cwd ? "here" : "other", cwd: dir, projectCwd: dir, shellName: "sh", title: "test", exited: false});
    }
  }, mode);
  const receipt = page.getByRole("region", { name: "本轮变更与命令" }).last();
  await receipt.getByRole("button", { name: /本轮变更与命令/ }).click();
  await receipt.getByRole("button", { name: /定位命令输出：echo TEST_ONLY/ }).click();
  await expect(page.locator('[data-result-id="r3"]')).toBeFocused();
}

const calls = (page: Page) => page.evaluate(() => (window as Window & {feedbackCalls?:string[]}).feedbackCalls);
const send = (page: Page) => page.getByRole("button", {name: "发送到终端", exact:true}).click();

test("复制被拒时合并错误，无终端不误报已复制", async ({page}) => {
  await prepare(page, "denied");
  const copy = page.getByRole("button", {name: "复制命令", exact:true});
  await copy.click();
  await copy.click();
  await expect(page.getByRole("alert").filter({hasText:"复制失败"})).toHaveCount(1);
  await send(page);
  await expect(page.getByRole("alert").filter({hasText:"没有可用终端"})).toContainText("剪贴板权限");
  await expect(page.locator("[data-toast-tone]").filter({hasText:"已复制"})).toHaveCount(0);
  // 模拟的系统插件和浏览器回退都调用 navigator.clipboard，每次操作各尝试一次。
  expect(await calls(page)).toEqual(Array(6).fill("copy:echo TEST_ONLY"));
});

test("终端写入失败不自动重发，允许手动复制", async ({page}) => {
  await prepare(page, "offline");
  await send(page);
  const notice = page.getByRole("alert").filter({hasText:"无法写入终端"});
  await expect(notice).not.toContainText("TEST_ONLY");
  await notice.getByRole("button", {name:"复制命令"}).click();
  await expect(page.getByRole("status").filter({hasText:"已复制"})).toBeVisible();
  expect(await calls(page)).toEqual(["send:here:echo TEST_ONLY", "copy:echo TEST_ONLY"]);
});

for (const mode of ["ready", "fallback"] as const) {
  test(`只向当前工作区发送原文或回退到复制：${mode}`, async ({page}) => {
    await prepare(page, mode);
    await send(page);
    await expect(page.getByRole("status").filter({hasText:mode === "ready" ? "已发送到终端" : "已复制命令，请手动粘贴"})).toBeVisible();
    expect(await calls(page)).toEqual([mode === "ready" ? "send:here:echo TEST_ONLY" : "copy:echo TEST_ONLY"]);
  });
}

test("日志所在目录打开失败后按原路径手动重试", async ({page}) => {
  await prepare(page, "ready");
  await page.getByRole("button", {name:/打开完整日志/}).click();
  const notice = page.getByRole("alert").filter({hasText:"无法打开目录"});
  await expect(notice).toContainText("C:/external/logs");
  await notice.getByRole("button", {name:"重试"}).click();
  await expect(notice).toHaveCount(0);
  expect(await calls(page)).toEqual(Array(2).fill("open:C:/external/logs"));
});
