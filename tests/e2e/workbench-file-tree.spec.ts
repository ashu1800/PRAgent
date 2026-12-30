import { expect, test, type Page } from "@playwright/test";

async function openWorkbenchWithTree(page: Page) {
  await page.goto("/?scenario=session");
  await expect(page.locator("[data-composer-input]")).toBeVisible({ timeout: 60_000 });
  await expect(page.locator("[data-turn-id]").first()).toBeVisible();
  const content = Array.from({ length: 200 }, (_, i) => `line ${i + 1}: content body`).join("\n");
  await page.evaluate(async (fileContent) => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    const baseTree = [
      { name: "src", relPath: "src", isDir: true, children: [{ name: "sub", relPath: "src/sub", isDir: true }] },
      { name: "docs", relPath: "docs", isDir: true, children: [{ name: "my note.md", relPath: "docs/my note.md", isDir: false }] },
    ];
    useWorkspaceStore.setState({
      cwd: "E:/ws",
      tree: baseTree,
      dirChildrenCache: { "src/sub": [{ name: "deep.ts", relPath: "src/sub/deep.ts", isDir: false }] },
      expandedDirs: { src: true, "src/sub": true, docs: true },
      openFilePreview: async (relPath: string, range?: { start: number; end: number }) => {
        useWorkspaceStore.setState({
          selectedFile: { relPath, kind: "text", content: fileContent, size: fileContent.length, revision: "r1" },
          selectedFileRange: range,
          loadingPreview: false,
        });
        return "file";
      },
    } as unknown as Parameters<typeof useWorkspaceStore.setState>[0]);
    // Replace only the network call inside real refreshTree via API stub so real applyWorkspaceTree runs.
    const apiMod = await import("/src/lib/tauri.ts");
    const api = apiMod.api as unknown as Record<string, unknown>;
    (window as unknown as { __restoreListTree: () => void }).__restoreListTree = () => {
      api.workspaceListTree = origListTree;
    };
    const origListTree = api.workspaceListTree;
    api.workspaceListTree = async (_cwd: string, relPath?: string) => {
      if (!relPath) {
        await new Promise((r) => setTimeout(r, 30));
        return baseTree;
      }
      await new Promise((r) => setTimeout(r, 150));
      return [{ name: "deep.ts", relPath: "src/sub/deep.ts", isDir: false }];
    };
    useAppStore.getState().setActiveMainView("files");
  }, content);
  await page.getByTestId("files-tree-pane").locator('[data-tree-path="src/sub/deep.ts"]').waitFor({ timeout: 10_000 });
}

test("periodic refreshTree keeps expanded nested directory children mounted", async ({ page }) => {
  await openWorkbenchWithTree(page);
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    void useWorkspaceStore.getState().refreshTree();
  });
  // Sample over 300ms window (expandDir takes 150ms); deep.ts must never disappear
  for (let i = 0; i < 10; i++) {
    await expect(page.getByTestId("files-tree-pane").locator('[data-tree-path="src/sub/deep.ts"]')).toBeVisible();
    await page.waitForTimeout(30);
  }
});

test("ArrowLeft on nested file moves focus to its parent directory row", async ({ page }) => {
  await openWorkbenchWithTree(page);
  const child = page.getByTestId("files-tree-pane").locator('[data-tree-path="src/sub/deep.ts"]');
  await child.focus();
  await page.keyboard.press("ArrowLeft");
  const focusedPath = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.treePath ?? null);
  expect(focusedPath).toBe("src/sub");
});

test("located line preview keeps user scroll position across periodic content refresh", async ({ page }) => {
  await openWorkbenchWithTree(page);
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    await useWorkspaceStore.getState().openFilePreview("docs/my note.md", { start: 100, end: 100 });
  });
  await page.evaluate(async () => {
    const { useAppStore } = await import("/src/stores/useAppStore.ts");
    useAppStore.getState().setActiveMainView("files");
  });
  const previewBody = page.getByTestId("files-preview-pane").locator(".pragent-file-preview-body");
  await expect(previewBody.locator('mark[data-source-line="100"]')).toBeAttached({ timeout: 10_000 });
  await page.waitForTimeout(300);
  const initialTop = await previewBody.evaluate((el) => el.scrollTop);
  await previewBody.evaluate((el) => { el.scrollTop = el.scrollTop - 300; });
  await page.waitForTimeout(100);
  const userTop = await previewBody.evaluate((el) => el.scrollTop);
  expect(userTop).toBeLessThan(initialTop - 50);
  // Simulate refreshSelectedFile replacing selectedFile with a fresh object of identical content
  await page.evaluate(async () => {
    const { useWorkspaceStore } = await import("/src/stores/useWorkspaceStore.ts");
    const cur = useWorkspaceStore.getState().selectedFile!;
    useWorkspaceStore.setState({ selectedFile: { ...cur, content: cur.content } });
  });
  await page.waitForTimeout(100);
  const afterTop = await previewBody.evaluate((el) => el.scrollTop);
  expect(Math.abs(afterTop - userTop)).toBeLessThanOrEqual(4);
});

test("quote to chat writes canonical quoted file reference even for paths with spaces", async ({ page }) => {
  await openWorkbenchWithTree(page);
  await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    useSessionStore.getState().setComposerDraft("");
  });
  const pane = page.getByTestId("files-tree-pane");
  const quoteBtn = pane.locator('[data-tree-path="docs/my note.md"]').locator("..").locator('button[aria-label="引用到对话"]');
  await quoteBtn.click({ force: true });
  const draft = await page.evaluate(async () => {
    const { useSessionStore } = await import("/src/stores/useSessionStore.ts");
    return useSessionStore.getState().composerDraft;
  });
  expect(draft).toBe('@"docs/my note.md"');
});
