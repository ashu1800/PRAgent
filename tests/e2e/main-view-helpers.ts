import type { Page } from "@playwright/test";

export async function openMainView(page: Page, name: string | RegExp) {
  await page.getByRole("button", { name: /切换主视图|Switch main view/ }).click();
  await page.getByRole("option", { name, exact: true }).click();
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
