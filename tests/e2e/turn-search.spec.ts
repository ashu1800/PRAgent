import { expect, test, type Page } from "@playwright/test";

async function loadModules(page: Page, suffixes: string[]) {
  return page.evaluateHandle(async (paths: string[]) => {
    const urls = performance.getEntriesByType("resource").map((entry) => entry.name);
    const load = (suffix: string) =>
      import(urls.find((url) => new URL(url).pathname.endsWith(suffix)) ?? suffix);
    return Promise.all(paths.map(load));
  }, suffixes);
}

test("查找 Worker 失败后重开查找直接走本地索引，不再重复创建 Worker", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  const fixture = await page.evaluateHandle(async () => {
    const urls = performance.getEntriesByType("resource").map((entry) => entry.name);
    const load = (suffix: string) =>
      import(urls.find((url) => new URL(url).pathname.endsWith(suffix)) ?? suffix);
    const [react, dom, hookMod] = await Promise.all([
      load("/deps/react.js"),
      load("/deps/react-dom_client.js"),
      load("/src/hooks/useTurnSearch.ts"),
    ]);
    const h = (react.default ?? react).createElement;
    const OriginalWorker = window.Worker;
    let workerStarts = 0;
    let workerErrors = 0;
    class FailingWorker {
      onmessage: ((event: unknown) => void) | null = null;
      onerror: ((event?: { preventDefault?: () => void }) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      constructor() {
        workerStarts += 1;
        setTimeout(() => { workerErrors += 1; this.onerror?.({ preventDefault() {} }); }, 0);
      }
      postMessage() {}
      terminate() {}
    }
    (window as unknown as { Worker: unknown }).Worker = FailingWorker;

    const host = document.body.appendChild(document.createElement("div"));
    const root = (dom.default ?? dom).createRoot(host);
    let latest: { matches: string[]; pending: boolean } = { matches: [], pending: false };
    function Probe({ turns, term, open }: { turns: unknown[]; term: string; open: boolean }) {
      latest = hookMod.useTurnSearch(turns, term, open, "mock-session");
      return null;
    }
    const turns = [{
      id: "t1",
      entries: [{ id: "u1", kind: "message", message: { role: "user", content: [{ type: "text", text: "alpha beta" }], timestamp: 1 } }],
    }];
    return {
      async mount(term: string, open: boolean) {
        root.render(h(Probe, { turns, term, open }));
      },
      snapshot: () => ({ ...latest, workerStarts, workerErrors }),
      dispose() {
        root.unmount();
        host.remove();
        window.Worker = OriginalWorker;
      },
    };
  });

  try {
    await fixture.evaluate((f: any) => f.mount("alpha", true));
    await expect.poll(() => fixture.evaluate((f: any) => f.snapshot())).toMatchObject({ pending: false, matches: ["t1"] });
    await expect.poll(() => fixture.evaluate((f: any) => f.snapshot().workerErrors)).toBeGreaterThan(0);
    await page.waitForTimeout(200);
    const startsBefore = (await fixture.evaluate((f: any) => f.snapshot())).workerStarts;
    await fixture.evaluate((f: any) => f.mount("alpha", false));
    await fixture.evaluate((f: any) => f.mount("alpha", true));
    await expect.poll(() => fixture.evaluate((f: any) => f.snapshot())).toMatchObject({ pending: false, matches: ["t1"] });
    const after = await fixture.evaluate((f: any) => f.snapshot());
    expect(after.workerStarts).toBe(startsBefore);
  } finally {
    await fixture.evaluate((f: any) => f.dispose());
  }
});

test("已加载延迟正文的轮次在追加新轮时不会被重新全文索引", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  const handle = await page.evaluateHandle(async () => {
    const urls = performance.getEntriesByType("resource").map((entry) => entry.name);
    const load = (suffix: string) =>
      import(urls.find((url) => new URL(url).pathname.endsWith(suffix)) ?? suffix);
    const [react, dom, hookMod, storeMod, tauriMod] = await Promise.all([
      load("/deps/react.js"),
      load("/deps/react-dom_client.js"),
      load("/src/hooks/useTurnSearch.ts"),
      load("/src/stores/useSessionStore.ts"),
      load("/src/lib/tauri.ts"),
    ]);
    const h = (react.default ?? react).createElement;
    const OriginalWorker = window.Worker;
    const lazyTurnMessages: { text: string; first: boolean }[] = [];
    class RecordingWorker {
      onmessage: ((event: unknown) => void) | null = null;
      onerror: ((event?: unknown) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      postMessage(message: { kind: string; id?: string; text?: string; first?: boolean; term?: string; token?: number }) {
        if (message.kind === "turn" && message.id === "t-lazy") {
          lazyTurnMessages.push({ text: message.text ?? "", first: Boolean(message.first) });
        } else if (message.kind === "search") {
          setTimeout(() => this.onmessage?.({ data: { kind: "result", term: message.term, token: message.token, ids: ["t-lazy"] } }), 0);
        }
      }
      terminate() {}
    }
    (window as unknown as { Worker: unknown }).Worker = RecordingWorker;
    tauriMod.api.sessionGetToolText = async () => "full-hidden-needle-xyz " + "详细正文".repeat(400);
    await storeMod.loadSessionToolText("mock-session", "lazy-tool", 0);
    const baseTurns = [{
      id: "t-lazy",
      entries: [
        { id: "u-lazy", kind: "message", message: { role: "user", content: [{ type: "text", text: "问" }], timestamp: 1 } },
        { id: "lazy-tool", kind: "message", message: {
          role: "toolResult", toolCallId: "tc1", toolName: "bash",
          content: [{ type: "text", text: "预览尾部" }],
          details: { lazyTextParts: { 0: "lazy summary" } }, timestamp: 2,
        } },
      ],
    }];
    const host = document.body.appendChild(document.createElement("div"));
    const root = (dom.default ?? dom).createRoot(host);
    let latest = { matches: [] as string[], pending: true };
    function Probe({ turns }: { turns: unknown[] }) {
      latest = hookMod.useTurnSearch(turns, "详细正文", true, "mock-session");
      return null;
    }
    root.render(h(Probe, { turns: baseTurns }));
    return {
      latest: () => latest,
      lazyMessages: () => [...lazyTurnMessages],
      clearLazy() { lazyTurnMessages.length = 0; },
      append() {
        const next = [...baseTurns, {
          id: "t-stream",
          entries: [{ id: "u-s", kind: "message", message: { role: "user", content: [{ type: "text", text: "stream delta" }], timestamp: 4 } }],
        }];
        root.render(h(Probe, { turns: next }));
      },
      dispose() {
        root.unmount();
        host.remove();
        window.Worker = OriginalWorker;
      },
    };
  });
  try {
    await expect.poll(() => handle.evaluate((s: any) => s.latest())).toMatchObject({ matches: ["t-lazy"], pending: false });
    await expect.poll(() => handle.evaluate((s: any) => s.lazyMessages().length)).toBeGreaterThan(0);
    await handle.evaluate((s: any) => s.clearLazy());
    await handle.evaluate((s: any) => s.append());
    await page.waitForTimeout(250);
    expect(await handle.evaluate((s: any) => s.lazyMessages())).toEqual([]);
  } finally {
    await handle.evaluate((s: any) => s.dispose());
  }
});

test("回合导航聚焦刻度超出缩短后的轮数时保留唯一 Tab 停靠点", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible();
  const fixture = await loadModules(page, [
    "/deps/react.js",
    "/deps/react-dom_client.js",
    "/src/components/chat/TurnNavigator.tsx",
  ]);
  const handle = await fixture.evaluateHandle(async ([react, dom, navMod]: any[]) => {
    const h = (react.default ?? react).createElement;
    const host = document.body.appendChild(document.createElement("div"));
    host.style.position = "relative";
    host.style.width = "900px";
    document.body.appendChild(host);
    const root = (dom.default ?? dom).createRoot(host);
    const makeTurns = (n: number) => Array.from({ length: n }, (_, i) => ({
      id: `nav-turn-${i + 1}`,
      entries: [{ id: `nav-u-${i + 1}`, kind: "message", message: { role: "user", content: [{ type: "text", text: `第 ${i + 1} 轮问题` }], timestamp: i + 1 } }],
    }));
    return {
      render(n: number) {
        root.render(h(navMod.TurnNavigator, {
          turns: makeTurns(n),
          activeTurnId: `nav-turn-${n}`,
          findMatches: new Set(),
          onSelectTurn: () => {},
        }));
      },
      focusMark(index: number) {
        host.querySelector<HTMLButtonElement>(`[data-turn-nav-mark="${index}"]`)?.focus();
      },
      tabStops: () => host.querySelectorAll('button[data-turn-nav-mark][tabindex="0"]').length,
      dispose() { root.unmount(); host.remove(); },
    };
  });
  try {
    await handle.evaluate((s: any) => s.render(5));
    await expect.poll(() => handle.evaluate((s: any) => s.tabStops())).toBe(1);
    await handle.evaluate((s: any) => s.focusMark(4));
    await expect.poll(() => handle.evaluate((s: any) => s.tabStops())).toBe(1);
    await handle.evaluate((s: any) => s.render(1));
    await handle.evaluate((s: any) => s.render(3));
    await expect.poll(() => handle.evaluate((s: any) => s.tabStops())).toBe(1);
  } finally {
    await handle.evaluate((s: any) => s.dispose());
  }
});
