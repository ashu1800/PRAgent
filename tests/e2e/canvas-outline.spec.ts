import { expect, test } from "@playwright/test";
import { openMainView } from "./main-view-helpers";

test("the shell uses straight dividers and the active tab stays separate from the canvas", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  const sidebar = page.locator(".pragent-desktop-sidebar");
  const canvas = page.locator(".pragent-main-canvas");
  const expectJoinedDividers = () => expect.poll(() => sidebar.evaluate((el) => {
    const side = el.getBoundingClientRect();
    const bar = document.querySelector("[data-titlebar-chrome]")!.getBoundingClientRect();
    const main = document.querySelector(".pragent-main-canvas")!;
    const body = main.getBoundingClientRect();
    const divider = getComputedStyle(el, "::after");
    const style = getComputedStyle(main);
    return {
      canvasFillsMainArea: body.left === side.right && body.top === bar.bottom &&
        body.right === bar.right && body.bottom === side.bottom,
      verticalDivider: divider.content !== "none" && divider.width === "1px" &&
        divider.right === "0px" && divider.top === `${-bar.height}px` && divider.bottom === "0px",
      horizontalDivider: style.borderTopWidth === "1px" && style.borderTopColor === divider.backgroundColor,
      noOuterFrame: style.borderRightWidth === "0px" && style.borderBottomWidth === "0px" &&
        style.borderTopLeftRadius === "0px" && style.boxShadow === "none",
    };
  })).toEqual({ canvasFillsMainArea: true, verticalDivider: true, horizontalDivider: true, noOuterFrame: true });

  await expectJoinedDividers();
  const resize = sidebar.getByRole("separator");
  await resize.press("ArrowRight");
  await expect(resize).toHaveAttribute("aria-valuenow", "296");
  await expectJoinedDividers();

  for (const view of ["文件", "对话"]) {
    await openMainView(page, view);
    const activeTab = page.locator(".pragent-main-tab[data-active]");
    await expect(activeTab).toHaveCSS("border-bottom-width", "1px");
    const tabBox = (await activeTab.boundingBox())!;
    expect(tabBox.y + tabBox.height).toBeLessThan((await canvas.boundingBox())!.y);
    await expectJoinedDividers();
  }

  await page.getByRole("button", { name: /收起侧边栏/ }).click();
  await expect.poll(() => canvas.evaluate((el) => el.getBoundingClientRect().left)).toBe(0);
  await expect.poll(() => sidebar.evaluate((el) => getComputedStyle(el, "::after").width)).toBe("0px");
  await page.setViewportSize({ width: 360, height: 600 });
  await expect(sidebar).toBeHidden();
  await expect(canvas).toHaveCSS("border-top-width", "1px");
  await expect(page.getByRole("tab", { selected: true })).toBeInViewport({ ratio: 1 });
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
