import type { Page } from "@playwright/test";

export async function openMainView(page: Page, name: string | RegExp) {
  const titlebar = page.locator("[data-titlebar-chrome]");
  const chat = typeof name === "string" ? name === "对话" || name === "Chat" : name.test("对话") || name.test("Chat");
  const tab = chat ? titlebar.locator("#main-tab-chat") : titlebar.getByRole("tab", { name, exact: true });
  if (chat || await tab.count()) {
    await tab.click();
  } else {
    await titlebar.getByRole("button", { name: /添加标签|Add tab/ }).click();
    await titlebar.getByRole("option", { name, exact: true }).click();
  }
}

/** Mock 环境的插件 iframe 不加载，用它模拟时间线 dock 上报展开/收起高度。 */
export async function setTimelineDockHeight(page: Page, height: number) {
  await page.evaluate((nextHeight) => {
    const frame = document.querySelector<HTMLIFrameElement>('[data-plugin-panel="dock"] iframe');
    if (!frame?.contentWindow) return;
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "pragent:resize", height: nextHeight },
        source: frame.contentWindow,
      })
    );
  }, height);
}
