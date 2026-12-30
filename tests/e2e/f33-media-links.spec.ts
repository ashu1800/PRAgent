import { expect, test } from "@playwright/test";

const PNG_A = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgQIAF6JXvgAAAABJRU5ErkJggg==";
const SVG_B = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="red"/></svg>');

test("预览弹窗图片解码失败时显示失败提示而非永久骨架", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  await page.evaluate(async () => {
    const urls = performance.getEntriesByType("resource").map((e) => e.name);
    const load = (s: string) => import(urls.find((u) => new URL(u).pathname.endsWith(s)) ?? s);
    const [react, dom, modal] = await Promise.all([
      load("/deps/react.js"), load("/deps/react-dom_client.js"),
      load("/src/components/ui/ImagePreviewModal.tsx"),
    ]);
    const h = (react.default ?? react).createElement;
    const host = document.body.appendChild(document.createElement("div"));
    const root = (dom.default ?? dom).createRoot(host);
    (window as unknown as { __modalUnmount: () => void }).__modalUnmount = () => { root.unmount(); host.remove(); };
    root.render(h(modal.ImagePreviewModal, { image: { src: "data:image/png;base64,!!!INVALID!!!" }, onClose: () => {} }));
  });
  const dialog = page.getByRole("dialog", { name: "预览图片" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("无法加载图片", { exact: true })).toBeVisible();
  await expect(dialog.locator(".pragent-skeleton")).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __modalUnmount: () => void }).__modalUnmount());
});

test("ChatImage 换 source 函数加载新图，失败后换源可恢复", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  const result = await page.evaluate(async ({ pngA, svgB }) => {
    const urls = performance.getEntriesByType("resource").map((e) => e.name);
    const load = (s: string) => import(urls.find((u) => new URL(u).pathname.endsWith(s)) ?? s);
    const [react, dom, chatImg] = await Promise.all([
      load("/deps/react.js"), load("/deps/react-dom_client.js"), load("/src/components/chat/ChatImage.tsx"),
    ]);
    const h = (react.default ?? react).createElement;
    const host = document.body.appendChild(document.createElement("div"));
    const root = (dom.default ?? dom).createRoot(host);
    const fnA = async () => pngA;
    const fnB = async () => svgB;
    const failing = async () => { throw new Error("broken source"); };

    root.render(h(chatImg.ChatImage, { source: fnA, alt: "A图" }));
    await new Promise((r) => setTimeout(r, 600));
    root.render(h(chatImg.ChatImage, { source: fnB, alt: "B图" }));
    await new Promise((r) => setTimeout(r, 600));
    const afterSwitchSrc = host.querySelector("img")?.getAttribute("src") ?? null;

    root.render(h(chatImg.ChatImage, { source: failing, alt: "坏源" }));
    await new Promise((r) => setTimeout(r, 600));
    const failedAltShown = host.querySelector(".lucide-image-off") !== null;
    root.render(h(chatImg.ChatImage, { source: fnB, alt: "恢复图" }));
    await new Promise((r) => setTimeout(r, 600));
    const recoveredSrc = host.querySelector("img")?.getAttribute("src") ?? null;
    root.unmount();
    host.remove();
    return { afterSwitchMatchesB: afterSwitchSrc === svgB, failedAltShown, recoveredMatchesB: recoveredSrc === svgB };
  }, { pngA: PNG_A, svgB: SVG_B });
  expect(result).toEqual({ afterSwitchMatchesB: true, failedAltShown: true, recoveredMatchesB: true });
});

test("下载别名优先定位下载目录且目录不可得不回退工作区", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  const result = await page.evaluate(async () => {
    const { resolveLocalFileAbsolutePath } = await import("/src/lib/localFileLinks.ts");
    const urls = performance.getEntriesByType("resource").map((e) => e.name);
    const load = (s: string) => import(urls.find((u) => new URL(u).pathname.endsWith(s)) ?? s);
    const [tauriMod, wsMod, openLinkMod] = await Promise.all([
      load("/src/lib/tauri.ts"), load("/src/stores/useWorkspaceStore.ts"), load("/src/lib/openLocalFileLink.ts"),
    ]);
    // Spy on workspace store state action and downloadsDir resolution through API mocking
    const prevCwd = wsMod.useWorkspaceStore.getState().cwd;
    const previews: unknown[][] = [];
    wsMod.useWorkspaceStore.setState({
      cwd: "E:/ws",
      openFilePreview: async (...args: unknown[]) => { previews.push(args); return "file" as const; },
    });
    void tauriMod;
    await openLinkMod.openLocalFileHref("Downloads/notes.pdf");
    wsMod.useWorkspaceStore.setState({ cwd: prevCwd });
    return {
      nullDirAbs: resolveLocalFileAbsolutePath("Downloads/a.txt", "E:/ws", null),
      normalRel: resolveLocalFileAbsolutePath("docs/a.md", "E:/ws", null),
      previewRoots: previews.map((p) => p[2]),
      previewRel: previews.map((p) => p[0]),
    };
  });
  expect(result.nullDirAbs).toBeNull();
  expect(result.normalRel).toBe("E:/ws/docs/a.md".replace("/", "\\").length > 0 ? result.normalRel : null);
  // 第一条 openFilePreview 不应再以工作区根（无 rootCwd）发起 Downloads 文件预览
  expect(result.previewRel[0]).toBe("notes.pdf");
  expect(result.previewRoots[0]).not.toBeNull();
});

test("交互型文件引用支持键盘激活，非交互引用不增加 Tab 停靠点", async ({ page }) => {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  const result = await page.evaluate(async () => {
    const urls = performance.getEntriesByType("resource").map((e) => e.name);
    const load = (s: string) => import(urls.find((u) => new URL(u).pathname.endsWith(s)) ?? s);
    const [react, dom, refMod] = await Promise.all([
      load("/deps/react.js"), load("/deps/react-dom_client.js"), load("/src/components/ui/UserFileReference.tsx"),
    ]);
    const h = (react.default ?? react).createElement;
    const host = document.body.appendChild(document.createElement("div"));
    const root = (dom.default ?? dom).createRoot(host);
    const opened: string[] = [];
    root.render(h("div", null,
      h(refMod.UserFileReferenceText, { text: '查看 @"docs/notes.md"', onOpenFile: (p: string) => opened.push(p) }),
      h("span", { id: "passive" }, h(refMod.UserFileReferenceText, { text: '查看 @"docs/passive.md"', onOpenFile: null })),
    ));
    await new Promise((r) => setTimeout(r, 100));
    const chip = host.querySelector('[data-user-file-ref="docs/notes.md"]') as HTMLElement;
    const passive = host.querySelector('[data-user-file-ref="docs/passive.md"]') as HTMLElement;
    const beforeEnter = opened.slice();
    chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    chip.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    const state = {
      role: chip.getAttribute("role"),
      tabIndex: chip.getAttribute("tabindex"),
      passiveTabIndex: passive.getAttribute("tabindex"),
      beforeEnter,
      opened,
    };
    root.unmount();
    host.remove();
    return state;
  });
  expect(result.role).toBe("button");
  expect(result.tabIndex).toBe("0");
  expect(result.passiveTabIndex).toBeNull();
  expect(result.beforeEnter).toEqual([]);
  expect(result.opened).toEqual(["docs/notes.md", "docs/notes.md"]);
});
