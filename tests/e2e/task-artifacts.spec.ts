import { expect, test, type Page } from "@playwright/test";

async function mountArtifacts(page: Page) {
  await page.evaluate(async () => {
    const resources = performance.getEntriesByType("resource").map((entry) => entry.name);
    const reactUrl = resources.find((url) => /\/deps\/react\.js(\?|$)/.test(url));
    const reactDomUrl = resources.find((url) => /\/deps\/react-dom_client\.js(\?|$)/.test(url));
    if (!reactUrl || !reactDomUrl) throw new Error("未找到 Vite 预构建的 React 模块");
    const [ReactModule, ReactDomModule, mod, store] = await Promise.all([
      import(reactUrl),
      import(reactDomUrl),
      import("/src/components/workbench/TaskArtifacts.tsx"),
      import("/src/stores/useSessionStore.ts"),
    ]);
    const React = ReactModule.default ?? ReactModule;
    const ReactDom = ReactDomModule.default ?? ReactDomModule;
    const host = document.createElement("div");
    host.id = "task-artifacts-f44";
    document.body.append(host);
    const current = store.useSessionStore.getState().current;
    if (!current) throw new Error("缺少当前 Mock 会话");
    ReactDom.createRoot(host).render(React.createElement(mod.TaskArtifacts, {
      sessionId: current.sessionId,
      target: { kind: "team", taskId: "task-f44" },
    }));
  });
}

async function stubArtifactIpc(page: Page, failFirstEdit: boolean) {
  await page.evaluate((failFirst) => {
    const ipc = (window as unknown as {
      __TAURI_INTERNALS__: { invoke(command: string, args?: Record<string, unknown>): Promise<unknown> };
    }).__TAURI_INTERNALS__;
    const original = ipc.invoke.bind(ipc);
    const state = { revision: "rev-1", editCalls: [] as Array<Record<string, unknown>>, failNextEdit: failFirst };
    (window as unknown as { __f44Artifacts: typeof state }).__f44Artifacts = state;
    ipc.invoke = async (command, args) => {
      if (command === "task_list_artifacts") {
        return { revision: state.revision, cwd: "E:/PRAgent", items: [] };
      }
      if (command === "task_edit_artifact") {
        state.editCalls.push((args ?? {}) as Record<string, unknown>);
        if (state.failNextEdit) {
          state.failNextEdit = false;
          throw new Error("Invalid argument: The artifact list changed; refresh and try again");
        }
        const edit = args?.edit as { label: string; link: { kind: "link"; url: string } };
        state.revision = "rev-3";
        return {
          revision: state.revision,
          cwd: "E:/PRAgent",
          items: [{ id: "art-1", label: edit.label, kind: edit.link.kind, url: edit.link.url }],
        };
      }
      return original(command, args);
    };
  }, failFirstEdit);
}

async function openPage(page: Page) {
  await page.goto("/?scenario=session");
  await page.waitForFunction(() => Boolean(window.__PRAGENT_MOCK__));
}

test("rejects non-HTTPS or query-bearing artifact links locally before calling IPC", async ({ page }) => {
  await openPage(page);
  await stubArtifactIpc(page, false);
  await mountArtifacts(page);
  const root = page.locator("#task-artifacts-f44");
  await root.getByRole("button", { name: "关联产物", exact: true }).click();
  await root.getByRole("combobox", { name: "类型", exact: true }).click();
  await page.getByRole("option", { name: "HTTPS 链接", exact: true }).click();
  await root.getByLabel("产物名称").fill("验证报告");
  await root.getByLabel("链接地址").fill("http://example.com/report");

  await root.getByRole("button", { name: "保存关联", exact: true }).click();
  await expect(root.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __f44Artifacts: { editCalls: unknown[] } }).__f44Artifacts.editCalls.length)).toBe(0);

  await root.getByLabel("链接地址").fill("https://example.com/report?token=abc");
  await root.getByRole("button", { name: "保存关联", exact: true }).click();
  await expect(root.getByRole("alert")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __f44Artifacts: { editCalls: unknown[] } }).__f44Artifacts.editCalls.length)).toBe(0);

  await root.getByLabel("链接地址").fill("https://example.com/report#section");
  await root.getByRole("button", { name: "保存关联", exact: true }).click();
  await expect(root.getByText("验证报告", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __f44Artifacts: { editCalls: unknown[] } }).__f44Artifacts.editCalls.length)).toBe(1);
});

test("refreshing artifacts after a failed edit keeps the form draft and reloads revision", async ({ page }) => {
  await openPage(page);
  await stubArtifactIpc(page, true);
  await mountArtifacts(page);
  const root = page.locator("#task-artifacts-f44");
  await root.getByRole("button", { name: "关联产物", exact: true }).click();
  await root.getByLabel("产物名称").fill("构建说明");
  await root.getByLabel("工作区相对路径").fill("dist/report.html");
  await root.getByRole("button", { name: "保存关联", exact: true }).click();
  await expect(root.getByRole("alert")).toContainText("artifact list changed");

  // Simulate another writer bumping the revision that list refresh will observe.
  await page.evaluate(() => { (window as unknown as { __f44Artifacts: { revision: string } }).__f44Artifacts.revision = "rev-2"; });
  await root.getByRole("button", { name: "刷新产物", exact: true }).click();

  await expect(root.getByLabel("产物名称")).toHaveValue("构建说明");
  await expect(root.getByLabel("工作区相对路径")).toHaveValue("dist/report.html");
  await expect(root.getByRole("alert")).toHaveCount(0);
});
