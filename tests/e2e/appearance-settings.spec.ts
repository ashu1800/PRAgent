import { expect, test, type Page } from "@playwright/test";

async function openAppearance(page: Page) {
  await page.locator("aside").first().getByRole("button", { name: /^软件设置/ }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await settings.getByRole("button", { name: "外观与对话", exact: true }).click();
  return settings;
}

test("自定义字体列表格式错误时仅该项回退，重载保留原文，修正后恢复预览", async ({ page }) => {
  await page.goto("/?scenario=session&theme=light");
  const settings = await openAppearance(page);
  const details = settings.getByRole("button", { name: /排版与布局细节/ });
  await details.click();
  const sans = settings.getByRole("textbox", { name: "界面字体 (Sans)" });
  const mono = settings.getByRole("textbox", { name: "代码与终端字体" });
  const prose = settings.locator(".prose-dsh");
  const code = prose.locator("pre code");
  const defaultSans = await prose.evaluate((el) => getComputedStyle(el).fontFamily);
  const defaultMono = await code.evaluate((el) => getComputedStyle(el).fontFamily);

  await mono.fill('"Custom, Mono", Consolas');
  await sans.fill("Inter,");
  await expect(prose).toHaveCSS("font-family", defaultSans);
  await expect(code).toHaveCSS("font-family", /^"Custom, Mono", Consolas,/);
  await expect(sans).toHaveAttribute("aria-invalid", "true");
  await expect(sans).toHaveAccessibleDescription(/内置字体/);
  await expect(mono).not.toHaveAttribute("aria-invalid", "true");
  await mono.fill('"Demo (Mono)"');
  await expect(code).toHaveCSS("font-family", /^"Demo \(Mono\)",/);
  for (const invalid of ['"Unfinished', "Foo /*", "var(--missing-font)"]) {
    await mono.fill(invalid);
    await expect(mono).toHaveAttribute("aria-invalid", "true");
    await expect(code).toHaveCSS("font-family", defaultMono);
  }
  await mono.fill("Fira Code, , Consolas");
  await expect(code).toHaveCSS("font-family", defaultMono);
  await expect.poll(() => page.evaluate(() =>
    JSON.parse(localStorage.getItem("pragent-mock-ui-prefs") ?? "{}").fontFamilyMono
  )).toBe("Fira Code, , Consolas");

  await page.reload();
  await openAppearance(page);
  await details.click();
  await expect(sans).toHaveValue("Inter,");
  await expect(mono).toHaveValue("Fira Code, , Consolas");
  await expect(mono).toHaveAccessibleDescription(/内置字体/);
  await expect(prose).toHaveCSS("font-family", defaultSans);
  await expect(code).toHaveCSS("font-family", defaultMono);
  await page.setViewportSize({ width: 360, height: 720 });
  await mono.scrollIntoViewIfNeeded();
  expect(await settings.locator(".pragent-settings-scroll").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

  await sans.fill("Inter, Noto Sans SC");
  await expect(prose).toHaveCSS("font-family", /^Inter, "Noto Sans SC",/);
  await expect(sans).not.toHaveAttribute("aria-invalid", "true");
  await expect(code).toHaveCSS("font-family", defaultMono);
  await mono.fill("Fira Code");
  await expect(code).toHaveCSS("font-family", /^"Fira Code",/);
  await expect(mono).not.toHaveAttribute("aria-invalid", "true");
  await mono.clear();
  await expect(code).toHaveCSS("font-family", defaultMono);
  await expect(mono).toHaveAccessibleDescription("");
});

test("正文宽度滑块与保存的任意整数像素一致，方向键可精确往返", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("pragent-experience-prefs-v1", JSON.stringify({ chatContentWidth: 900 }));
  });
  await page.goto("/?scenario=session");
  const settings = await openAppearance(page);
  const width = settings.getByRole("slider", { name: "正文显示宽度" });
  const checkWidth = async (value: number) => {
    await expect(width).toHaveValue(String(value));
    await expect(width).toHaveAttribute("aria-valuetext", `${value} px`);
    await expect(page.locator("html")).toHaveCSS("--dsh-chat-content-width", `${value}px`);
    expect(await page.evaluate(() =>
      JSON.parse(localStorage.getItem("pragent-experience-prefs-v1") ?? "{}").chatContentWidth
    )).toBe(value);
  };
  await checkWidth(900);
  await width.press("ArrowRight");
  await checkWidth(901);
  await width.press("ArrowLeft");
  await checkWidth(900);
  await width.press("Home");
  await checkWidth(520);
  await width.press("End");
  await checkWidth(1600);
  await settings.getByRole("button", { name: "恢复自适应宽度" }).click();
  await expect(width).toHaveAttribute("aria-valuetext", "自适应");
  await expect(page.locator("html")).toHaveAttribute("data-chat-width-mode", "auto");
});
