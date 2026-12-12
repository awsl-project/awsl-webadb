import assert from "node:assert/strict";
import { chromium } from "playwright-core";

export async function checkWorkspace(url) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    for (const [width, height] of [[1360, 850], [390, 844], [320, 590], [812, 375]]) {
      const page = await browser.newPage({
        viewport: { width, height }, hasTouch: width < 900, serviceWorkers: "block",
        colorScheme: width === 320 ? "dark" : "light",
      });
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.setDefaultTimeout(6000);
      const apps = Array.from({ length: 600 }, (_, index) => ({
        packageName: "org.example.app" + index, userId: 0, system: index >= 12,
        name: "应用 " + String(index).padStart(3, "0"), metadataReady: true,
      }));
      await page.route("**/api/health?devices=1", route => route.fulfill({
        json: { status: "ok", devices: [{ serial: "demo", model: "Demo", transportId: "1", state: "device" }] },
      }));
      await page.route("**/api/apps?*", route => route.fulfill({ json: { apps, locale: "zh-CN" } }));
      await page.goto(url);
      await page.locator(".phone-app-tile").last().waitFor();
      const dock = await page.locator(".phone-dock").boundingBox();
      const last = await page.locator(".phone-app-tile").last().boundingBox();
      assert(last.y + last.height <= dock.y, "Home icons must clear the dock");
      assert(await page.locator(".phone-dock-label").evaluateAll(labels => labels.every(label => {
        const range = document.createRange();
        range.selectNodeContents(label);
        return range.getBoundingClientRect().width <= label.getBoundingClientRect().width + 0.1;
      })), "Dock labels must fit");

      const click = name => page.getByRole("button", { name, exact: true }).click();
      await click("整理");
      await click("添加应用到桌面");
      await click("固定到桌面推流");
      await click("关闭全部应用");
      await page.locator(".desk-panel").waitFor({ state: "hidden" });
      await click("完成");
      await click("打开推流");
      await click("关闭推流");
      await page.locator(".desk-panel").waitFor({ state: "hidden" });
      await click("全部应用");
      const list = page.locator(".drawer-scroll");
      await list.locator(".drawer-launch").first().waitFor();
      assert(await list.locator(".drawer-launch").count() < 100);
      await click("打开推流");
      await page.getByRole("combobox", { name: "输出比例" }).click();
      await page.getByRole("option", { name: /16:9/ }).click();
      await click("返回上一级");
      await click("打开推流");
      assert.match(await page.getByRole("combobox", { name: "输出比例" }).innerText(), /16:9/);
      await click("返回上一级");
      await page.getByRole("radio", { name: "系统应用" }).click();
      await page.getByLabel("搜索应用或包名").fill("example");
      await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await list.locator(".drawer-launch").nth(80).waitFor({ state: "attached" });
      const position = await list.evaluate(el => el.scrollTop);
      assert(position > 0);
      await click("关闭全部应用");
      await page.locator(".desk-panel").waitFor({ state: "hidden" });
      await click("全部应用");
      assert.equal(await page.getByLabel("搜索应用或包名").inputValue(), "example");
      assert.equal(await list.evaluate(el => el.scrollTop), position);
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`Workspace ${width}×${height} passed`);
    }
  } finally {
    await browser.close();
  }
}
