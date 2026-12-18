import { expect, test } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

test("the canvas outline joins only the active tab, including in the compact title bar", async ({ page }) => {
  await page.goto("/?scenario=session");
  const path = page.locator(".pragent-canvas-outline path");
  await expect(path).toHaveCount(1);

  const expectJoinedOutline = () => expect.poll(() => path.evaluate((element) => {
    const outline = element as SVGPathElement;
    const frame = outline.ownerSVGElement!.getBoundingClientRect();
    const card = document.querySelector(".pragent-main-canvas")!.getBoundingClientRect();
    const tab = document.querySelector('.pragent-main-tab[data-active]')!.getBoundingClientRect();
    const point = (x: number, y: number) => new DOMPoint(x - frame.left, y - frame.top);
    const center = tab.left + tab.width / 2;
    const join = point(center, card.top + 0.5);
    return {
      tabTopIsOutlined: outline.isPointInStroke(point(center, tab.top + 0.5)),
      tabJoinsCanvas: outline.isPointInFill(join) && !outline.isPointInStroke(join),
      canvasTopIsOutlined: outline.isPointInStroke(point(card.right - 22, card.top + 0.5)),
      canvasCornerIsRounded: !outline.isPointInFill(point(card.right - 1, card.top + 1)),
    };
  })).toEqual({
    tabTopIsOutlined: true,
    tabJoinsCanvas: true,
    canvasTopIsOutlined: true,
    canvasCornerIsRounded: true,
  });

  await expectJoinedOutline();
  for (const view of ["文件", "变更", "计划"]) await openMainView(page, view);
  await expectJoinedOutline();
  await page.setViewportSize({ width: 360, height: 600 });
  await expect(page.getByRole("tab", { selected: true })).toBeInViewport({ ratio: 1 });
  await expectJoinedOutline();
  await openMainView(page, "对话");
  await expectJoinedOutline();
});

test("chat fades at the upper edge only when it is scrolled away from the top", async ({ page }) => {
  await page.goto("/?scenario=long");
  const scroller = page.locator(".pragent-chat-scroll");
  const fade = () => scroller.evaluate((el) => {
    const style = getComputedStyle(el.parentElement!, "::after");
    return { image: style.backgroundImage, height: style.height, pointerEvents: style.pointerEvents };
  });
  const visibleFade = { image: expect.stringMatching(/^linear-gradient\(/), height: "36px", pointerEvents: "none" };
  await expect.poll(fade).toEqual(visibleFade);

  await scroller.hover({ position: { x: 120, y: 100 } });
  await page.mouse.wheel(0, -100000);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0);
  await expect.poll(async () => (await fade()).image).toBe("none");

  await page.mouse.wheel(0, 150);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(1);
  await expect.poll(fade).toEqual(visibleFade);
});
