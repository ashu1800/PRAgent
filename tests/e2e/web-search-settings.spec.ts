import { expect, test, type Page } from "@playwright/test";
import { pickOption } from "./select-helpers";

async function openSearch(page: Page) {
  await page.goto("/?scenario=session");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const dialog = page.getByRole("dialog", { name: "设置", exact: true });
  await dialog.getByRole("button", { name: "智能体", exact: true }).click();
  await dialog.getByRole("button", { name: "连接设置", exact: true }).click();
  const keys = dialog.locator('[data-setting="settings.webSearchKeys"]');
  const engine = dialog.getByRole("combobox", { name: "默认搜索引擎" });
  return {
    dialog,
    keys,
    field: keys.locator('input[type="password"]'),
    save: keys.getByRole("button", { name: "保存密钥" }),
    timeout: dialog.getByRole("spinbutton", { name: /搜索超时/ }),
    proxy: dialog.getByLabel(/可选代理地址/),
    check: dialog.locator('[data-setting="settings.webSearchTest"]'),
    select: async (id: string) => {
      await pickOption(page, engine, id);
      await expect(engine).toHaveAttribute("data-value", id);
    },
  };
}

test("搜索密钥草稿按引擎隔离，离开时也保护未选中标签的输入", async ({ page }) => {
  const { dialog, keys, field, save, select, check } = await openSearch(page);
  const tavily = keys.getByRole("button", { name: "Tavily AI" });
  const bocha = keys.getByRole("button", { name: "博查 Bocha" });
  await field.fill("bad-key");
  await select("bocha");
  await expect(bocha).toHaveAttribute("aria-pressed", "true");
  await expect(field).toHaveValue("");
  await expect(save).toBeDisabled();
  await check.click();
  await expect(dialog.getByText(/连接成功.*bocha/)).toBeVisible();
  await dialog.getByRole("button", { name: "模型管理", exact: true }).click();
  const confirm = page.getByRole("alertdialog", { name: "放弃未保存的修改？" });
  await confirm.getByRole("button", { name: "继续编辑" }).click();
  await field.fill("synthetic-b");
  await tavily.click();
  await tavily.click();
  await expect(field).toHaveValue("bad-key");
  await bocha.click();
  await expect(field).toHaveValue("synthetic-b");
  await save.click();
  await expect(field).toHaveValue("");
  await select("tavily");
  await expect(field).toHaveValue("bad-key");
  await check.click();
  await expect(dialog.getByText(/tavily: HTTP 401/)).toBeVisible();
  await bocha.click();
  await dialog.getByRole("button", { name: "关闭", exact: true }).click();
  await confirm.getByRole("button", { name: "放弃修改" }).click();
  await expect(dialog).toHaveCount(0);
});

test("搜索密钥保存完成不清空请求发出后的新输入", async ({ page }) => {
  const { field, save } = await openSearch(page);
  const release = await page.evaluateHandle(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    let done!: () => void;
    const pending = new Promise<void>((resolve) => { done = resolve; });
    api.configSaveAuthKey = async () => pending;
    return done;
  });
  await field.fill("first-draft");
  await save.click();
  await expect(save).toBeDisabled();
  await field.fill("later-draft");
  await release.evaluate((resolve) => resolve());
  await expect(save).toBeEnabled();
  await expect(field).toHaveValue("later-draft");
  await save.click();
  await expect(field).toHaveValue("");
});

test("搜索配置变动后丢弃迟到的成功与失败，已展示的报告也同步失效", async ({ page }) => {
  const { dialog, select, check, proxy, timeout } = await openSearch(page);
  await select("mwmbl");
  const release = await page.evaluateHandle(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    let done!: () => void;
    const pending = new Promise<void>((resolve) => { done = resolve; });
    const original = api.configTestWebSearch;
    api.configTestWebSearch = async (opts) => {
      if (opts.engine === "mwmbl") {
        await pending;
        return { ok: true, usedEngine: "mwmbl", resultCount: 1, latencyMs: 90 };
      }
      if (opts.engine === "github") {
        await pending;
        throw new Error("旧搜索错误");
      }
      return original(opts);
    };
    return done;
  });
  await check.click();
  await expect(check).toBeDisabled();
  await select("github");
  await expect(check).toBeEnabled();
  await check.click();
  await expect(check).toBeDisabled();
  await select("npm");
  await check.click();
  const current = dialog.getByText(/连接成功.*npm/);
  await expect(current).toBeVisible();
  await release.evaluate(async (resolve) => { resolve(); await new Promise(requestAnimationFrame); });
  await expect(current).toBeVisible();
  await expect(dialog).not.toContainText(/旧搜索错误|连接成功.*mwmbl/);
  await proxy.fill("http://127.0.0.1:1234");
  await expect(current).toHaveCount(0);
  await check.click();
  await expect(current).toBeVisible();
  await timeout.fill("31");
  await expect(current).toHaveCount(0);
});

test("搜索来源和超时写入被拒后恢复已保存值，随后可正常重试", async ({ page }) => {
  const { dialog, timeout } = await openSearch(page);
  await page.evaluate(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const original = api.configSaveSettings;
    let count = 0;
    api.configSaveSettings = async (...args) => {
      if (args[0].webSearch && ++count <= 3) throw new Error(`模拟拒写 ${count}`);
      return original(...args);
    };
  });
  const row = dialog.locator('[data-health-engine="mwmbl"]');
  const disable = row.getByRole("button", { name: "禁用", exact: true });
  const pin = row.getByRole("button", { name: "置顶", exact: true });
  await disable.click();
  await expect(dialog.getByText("模拟拒写 1")).toBeAttached();
  await pin.click();
  await expect(dialog.getByText("模拟拒写 2")).toBeAttached();
  await timeout.fill("47");
  await timeout.press("Tab");
  await expect(dialog.getByText("模拟拒写 3")).toBeAttached();
  await expect(timeout).toHaveValue("15");
  await expect(disable).toBeVisible();
  await expect(pin).toBeVisible();
  await pin.click();
  await expect(row).toContainText("优先 #1");
  await expect(dialog.getByText("模拟拒写 3")).toHaveCount(0);
});

test("搜索超时将 0 限制到最小值，仅空白使用默认值", async ({ page }) => {
  const { timeout } = await openSearch(page);
  for (const [raw, expected] of [["0", "3"], ["72", "60"], ["10.7", "11"], ["", "15"]]) {
    await timeout.fill(raw);
    await timeout.press("Tab");
    await expect(timeout).toBeEnabled();
    await expect(timeout).toHaveValue(expected);
  }
});

for (const address of ["代理", "实例"]) {
  test(`搜索${address}地址保存未完成时保留新草稿，清空后不恢复旧地址`, async ({ page }) => {
    const { keys, proxy, timeout } = await openSearch(page);
    await keys.getByRole("button", { name: /SearXNG/ }).click();
    const input = address === "代理" ? proxy : keys.getByLabel(/实例地址/);
    const release = await page.evaluateHandle(async () => {
      const { api } = await import("/src/lib/tauri.ts");
      const original = api.configSaveSettings;
      let done!: () => void;
      const pending = new Promise<void>((resolve) => { done = resolve; });
      api.configSaveSettings = async (...args) => {
        await pending;
        return original(...args);
      };
      return done;
    });
    await input.fill("http://127.0.0.1:9101");
    await input.press("Tab");
    await expect(timeout).toBeDisabled();
    if (address === "代理") {
      await input.fill("http://127.0.0.1:9102");
    } else {
      await input.clear();
      await input.press("Tab");
    }
    await release.evaluate((resolve) => resolve());
    await expect(timeout).toBeEnabled();
    await expect(input).toHaveValue(address === "代理" ? "http://127.0.0.1:9102" : "");
    await input.press("Tab");
    await expect.poll(async () => page.evaluate(async (kind) => {
      const { useConfigStore } = await import("/src/stores/useConfigStore.ts");
      const ws = useConfigStore.getState().bundle?.globalSettings.webSearch;
      return kind === "代理" ? ws?.proxyUrl : ws?.searxngUrl;
    }, address)).toBe(address === "代理" ? "http://127.0.0.1:9102" : undefined);
  });
}

test("搜索测试使用正在保存的超时，显式传递已清空的代理和实例地址", async ({ page }) => {
  const { dialog, timeout, proxy, keys, check } = await openSearch(page);
  await keys.getByRole("button", { name: /SearXNG/ }).click();
  const instance = keys.getByLabel(/实例地址/);
  const release = await page.evaluateHandle(async () => {
    const { api } = await import("/src/lib/tauri.ts");
    const original = api.configSaveSettings;
    let done!: () => void;
    const pending = new Promise<void>((resolve) => { done = resolve; });
    api.configSaveSettings = async (...args) => {
      await pending;
      return original(...args);
    };
    api.configTestWebSearch = async ({ timeoutSecs, proxyUrl, searxngUrl }) => ({
      ok: true, usedEngine: "mwmbl", resultCount: 1, latencyMs: 10,
      sampleTitle: `budget=${timeoutSecs} cleared=${proxyUrl === "" && searxngUrl === ""}`,
    });
    return done;
  });
  await proxy.fill("http://127.0.0.1:9876");
  await proxy.clear();
  await instance.fill("http://127.0.0.1:7777");
  await instance.clear();
  await timeout.fill("27");
  await check.click();
  const result = dialog.getByText(/budget=27 cleared=true/);
  await expect(result).toBeVisible();
  await release.evaluate((resolve) => resolve());
  await expect(timeout).toBeEnabled();
  await expect(timeout).toHaveValue("27");
  await expect(result).toBeVisible();
});
