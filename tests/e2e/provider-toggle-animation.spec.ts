import { expect, test } from "@playwright/test";
import { durations } from "../../src/lib/motionTokens";

type FlipCall = { transform: string; duration?: number; easing?: string };

declare global {
  interface Window {
    __providerFlipCalls?: FlipCall[];
  }
}

test("provider cards animate to their new positions when toggling enabled", async ({ page }) => {
  await page.addInitScript(() => {
    const originalAnimate = Element.prototype.animate;
    const calls: FlipCall[] = [];
    window.__providerFlipCalls = calls;
    Element.prototype.animate = function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      if (this.hasAttribute("data-provider-card") && Array.isArray(keyframes)) {
        const first = keyframes[0] as Keyframe | undefined;
        if (typeof first?.transform === "string" && first.transform.includes("translateY")) {
          calls.push({
            transform: first.transform,
            duration: typeof options === "object" && options ? (options.duration as number) : undefined,
            easing: typeof options === "object" && options ? (options.easing as string) : undefined,
          });
        }
      }
      const animation = originalAnimate.call(this, keyframes, options);
      // 暂停这一帧，确保测试能区分主动取消与自然结束。
      if (this.hasAttribute("data-provider-card")) animation.pause();
      return animation;
    };
  });

  await page.setViewportSize({ width: 1200, height: 900 });
  await page.goto("/?scenario=session&theme=light&multiProviders");
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "模型管理", exact: true }).click();

  const cards = settings.locator("[data-provider-card]");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toHaveAttribute("data-provider-card", "alpha-provider");
  await expect(cards.nth(1)).toHaveAttribute("data-provider-card", "mock");
  await expect(cards.nth(2)).toHaveAttribute("data-provider-card", "beta-provider");

  await settings.getByRole("switch", { name: "启用 Alpha Provider", exact: true }).click();
  await expect(cards.nth(0)).toHaveAttribute("data-provider-card", "mock");
  await expect(cards.nth(1)).toHaveAttribute("data-provider-card", "alpha-provider");
  await expect(cards.nth(2)).toHaveAttribute("data-provider-card", "beta-provider");

  await expect.poll(() => page.evaluate(() => window.__providerFlipCalls?.length ?? 0)).toBeGreaterThan(0);
  const calls = await page.evaluate(() => window.__providerFlipCalls ?? []);
  expect(calls.every((call) => call.transform.startsWith("translateY("))).toBe(true);
  expect(calls.every((call) => call.duration === durations.layout)).toBe(true);
  expect(calls.every((call) => call.easing === "cubic-bezier(0.22, 1, 0.36, 1)")).toBe(true);
  const moving = () => cards.evaluateAll((nodes) => nodes.filter((el) => el.getAnimations().length).length);
  expect(await moving()).toBeGreaterThan(0);
  // 取消被暂停的 FLIP 动画，确认清理逻辑恢复卡片层级后再次切换会重新触发动画。
  await cards.evaluateAll((nodes) => nodes.forEach((el) => el.getAnimations().forEach((animation) => animation.cancel())));
  await expect.poll(() => cards.evaluateAll((nodes) => nodes.every((el) => !el.style.zIndex))).toBe(true);
  await settings.getByRole("switch", { name: "启用 Alpha Provider", exact: true }).click();
  await expect(cards.first()).toHaveAttribute("data-provider-card", "alpha-provider");
  await expect.poll(() => page.evaluate(() => window.__providerFlipCalls?.length ?? 0)).toBeGreaterThan(calls.length);
});
