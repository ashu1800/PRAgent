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

test("消息菜单支持键盘导航，取消回退后回到原按钮", async ({ page }) => {
  await page.goto("/?scenario=session");
  const trigger = page.locator('[data-turn-id="u1"]').getByRole("button", { name: "更多操作" }).last();
  const items = page.getByRole("menu").getByRole("menuitem");
  await trigger.press("ArrowDown");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("Home");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await trigger.press("Enter");
  await page.keyboard.press("End");
  await expect(items.last()).toHaveAccessibleName("删除本轮");
  await expect(items.last()).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "回退确认" });
  await dialog.getByRole("button", { name: "关闭" }).click();
  await expect(trigger).toBeFocused();
});

test("回退预览失败后可重试，仅成功预览后提供文件撤销", async ({ page }) => {
  await page.goto("/?scenario=session&rewind=ok");
  const rerun = page.getByRole("button", { name: "重试此轮" }).last();
  await expect(rerun).toBeVisible();
  const request = await page.evaluateHandle(async () => {
    const path = "/src/lib/tauri.ts";
    const url = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === path)?.name ?? path;
    const { api } = await import(url);
    let settle: (result: "fail" | "empty" | "files") => void;
    api.sessionPreviewFileRewind = () => new Promise((resolve, reject) => {
      settle = result => result === "fail" ? reject(new Error("synthetic preview failure"))
        : resolve({ token: "mock", files: result === "files" ? [{ path: "mock.txt", action: "restore" }] : [] });
    });
    return (result: "fail" | "empty" | "files") => settle(result);
  });
  const dialog = page.getByRole("dialog", { name: "回退确认" });
  const apply = dialog.getByRole("button", { name: "回退并撤销文件更改" });
  await rerun.click();
  await expect(dialog.getByText("正在检查…")).toBeVisible();
  await expect(apply).toHaveCount(0);
  await request.evaluate(finish => finish("fail"));
  await expect(dialog.getByRole("alert")).toContainText("文件");
  await expect(dialog.getByRole("button", { name: "仅回退对话" })).toBeEnabled();
  await expect(apply).toHaveCount(0);
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect(dialog.getByText("正在检查…")).toBeVisible();
  await request.evaluate(finish => finish("files"));
  await expect(dialog.getByText("mock.txt")).toBeVisible();
  await expect(apply).toBeEnabled();
  await page.keyboard.press("Escape");
  await rerun.click();
  await expect(dialog.getByText("正在检查…")).toBeVisible();
  await expect(apply).toHaveCount(0);
  await request.evaluate(finish => finish("empty"));
  await expect(dialog.getByText("正在检查…")).toHaveCount(0);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(apply).toHaveCount(0);
});

test("消息复制成功后更新可访问名称，再次复制延长反馈", async ({ page }) => {
  await page.goto("/?scenario=session");
  const copy = page.locator('[data-turn-id="u1"] [data-copy-state]').first();
  await expect(copy).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => {} } });
  });
  await page.clock.install();
  await copy.click();
  await expect(copy).toHaveAccessibleName("已复制");
  await page.clock.fastForward(1000);
  await copy.click();
  await page.clock.fastForward(800);
  await expect(copy).toHaveAccessibleName("已复制");
  await page.clock.fastForward(1500);
  await expect(copy).toHaveAccessibleName("复制");
});

test("消息卸载后完成复制不会再启动反馈计时器", async ({ page }) => {
  await page.goto("/?scenario=session");
  const copy = page.locator('[data-turn-id="u1"] [data-copy-state]').first();
  await expect(copy).toBeVisible();
  const pending = await page.evaluateHandle(async () => {
    const path = "/src/stores/useSessionStore.ts";
    const url = performance.getEntriesByType("resource").find(r => new URL(r.name).pathname === path)?.name ?? path;
    const { useSessionStore } = await import(url);
    let finish: (() => void) | undefined;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => new Promise<void>(resolve => { finish = resolve; }) },
    });
    return {
      started: () => Boolean(finish),
      close: () => useSessionStore.setState({ current: null }),
      async finishAfterUnmount() {
        const schedule = window.setTimeout.bind(window);
        let feedbackTimers = 0;
        window.setTimeout = (handler, delay, ...args) => {
          if (delay === 1500) feedbackTimers++;
          return schedule(handler, delay, ...args);
        };
        try {
          finish!();
          await new Promise(resolve => schedule(resolve, 0));
          return feedbackTimers;
        } finally {
          window.setTimeout = schedule;
        }
      },
    };
  });
  await copy.click();
  await expect.poll(() => pending.evaluate(p => p.started())).toBe(true);
  await pending.evaluate(p => p.close());
  await expect(copy).toHaveCount(0);
  expect(await pending.evaluate(p => p.finishAfterUnmount())).toBe(0);
});
