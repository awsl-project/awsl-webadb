import assert from "node:assert/strict";
import { chromium } from "playwright-core";

export async function checkWorkspace(url) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    await checkAppearance(browser, url);
    await checkHyperConnect(browser, url);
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
        name: index === 11 ? "设置" : "应用 " + String(index).padStart(3, "0"), metadataReady: true,
      }));
      await page.route("**/api/health?devices=1", route => route.fulfill({
        json: { status: "ok", devices: [{ serial: "demo", model: "Demo", transportId: "1", state: "device" }] },
      }));
      await page.route("**/api/apps?*", route => route.fulfill({ json: { apps, locale: "zh-CN" } }));
      if (width === 390) {
        await page.addInitScript(() => {
          const key = "webadb.desktop-settings.v1";
          if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ shortcuts: [] }));
        });
      }
      await page.goto(url);
      const home = page.locator(".phone-home-page:not([inert])");
      const tiles = home.locator(".phone-app-tile");
      await tiles.nth(15).waitFor();
      const dock = await page.locator(".phone-dock").boundingBox();
      assert(await tiles.evaluateAll((buttons, dock) => buttons.every(button => {
        const rect = button.getBoundingClientRect();
        return rect.bottom <= dock.y || rect.left >= dock.x + dock.width;
      }), dock), "Home icons must clear the dock");
      const click = name => page.getByRole("button", { name, exact: true }).click();
      assert.equal(await tiles.count(), 16);
      assert.deepEqual(await tiles.locator(".phone-app-label").allTextContents().then(names => names.slice(0, 7)),
        ["设备连接", "手机镜像", "文件管理", "设备控制", "推流", "WebADB 电话", "WebADB 设置"]);
      if (width < 900) {
        const label = tiles.nth(5).locator(".phone-app-label");
        assert(await label.evaluate(el => el.scrollWidth <= el.clientWidth), "WebADB phone label must fit");
        await click("打开WebADB 电话");
        const panel = page.locator('.desk-panel[data-app="phone"]');
        await panel.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
        assert.deepEqual(await panel.boundingBox(), { x: 0, y: 0, width, height });
        await click("关闭WebADB 电话");
      } else {
        const sims = [1, 2].map(id => ({ id, slot: id - 1, active: true, displayName: "SIM " + id }));
        const status = { transportId: "1", serial: "demo", call: { state: "idle" }, sims, defaultSmsSubId: 1 };
        let phone;
        await page.routeWebSocket("**/ws/phone?*", ws => {
          phone = ws;
          ws.onMessage(data => {
            if (typeof data === "string" && JSON.parse(data).t === "ping") ws.send(JSON.stringify({ t: "pong" }));
          });
          ws.send(JSON.stringify({ t: "bridge", connected: true }));
          ws.send(JSON.stringify({ t: "status", data: status }));
        });
        await page.route("**/api/device/phone/**", route =>
          route.fulfill({ json: { ...status, messages: [], calls: [] } }));
        await click("打开WebADB 电话");
        const live = page.getByText("实时桥接", { exact: true });
        await live.waitFor();
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        const previous = phone;
        await previous.close();
        await page.getByText("ADB 模式", { exact: true }).waitFor();
        await page.evaluate(() => {
          delete document.hidden;
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await live.waitFor();
        assert.notEqual(phone, previous);
        await page.locator("nav").getByText("短信", { exact: true }).click();
        await click("写新短信");
        await page.locator("#pl-compose-number").fill("2025550142");
        await page.locator("#pl-compose-body").fill("test");
        await click("SIM 2");
        await click("发送短信");
        phone.send(JSON.stringify({ t: "status", data: { ...status, sims: [], simsUnavailable: true } }));
        await page.getByText(/暂时无法读取 SIM 卡/).waitFor();
        assert(await page.getByRole("button", { name: "发送短信", exact: true }).isDisabled());
        phone.send(JSON.stringify({ t: "status", data: status }));
        await page.locator(".pl-sim-chip--selected").filter({ hasText: "SIM 2" }).waitFor();
        await page.reload();
        await tiles.nth(15).waitFor();
      }
      await click("打开手机镜像");
      const mirror = page.locator(".mirror-manager-window");
      await mirror.locator('[data-slot="stream-state"]').getByText("Demo").waitFor();
      await click("更多操作");
      const mirrorMenu = page.locator(".app-window-menu");
      await mirrorMenu.getByText("开始镜像", { exact: true }).waitFor();
      if (height >= 590)
        assert(await mirrorMenu.evaluate(el => el.scrollHeight <= el.clientHeight), "Mirror actions should fit in portrait");
      await page.keyboard.press("Escape");
      await click("关闭手机镜像窗口");
      await click("打开文件管理");
      const files = page.locator(".file-manager-window");
      const locations = await files.locator(".files-locations").boundingBox();
      const bar = await files.locator('[data-slot="window-bar"]').boundingBox();
      assert(locations.y >= bar.y + bar.height - 1, "File locations must clear the window title");
      await click("关闭文件管理窗口");
      const trigger = page.locator(".phone-dock .drawer-trigger");
      assert.equal(await trigger.count(), 1);
      assert.equal(await trigger.innerText(), "");
      assert.equal(await page.locator(".dock-shortcut:visible").count(), width === 812 ? 0 : 4);
      if (width === 812) {
        for (const size of [{ width: 568, height: 320 }, { width, height }]) {
          await page.setViewportSize(size);
          const grid = await home.locator(".phone-app-grid").boundingBox();
          const searchBox = await home.locator(".home-search").boundingBox();
          const drawerButton = await trigger.boundingBox();
          assert(searchBox.x + searchBox.width <= drawerButton.x);
          assert(drawerButton.x + drawerButton.width <= grid.x);
          assert.equal((await tiles.nth(4).boundingBox()).x, (await tiles.first().boundingBox()).x);
          assert(await home.evaluate(el => el.scrollHeight <= el.clientHeight));
          const input = page.getByRole("combobox", { name: "搜索或打开全部应用" });
          await input.fill("设");
          const results = await page.locator(".phone-search-results").boundingBox();
          assert(results.x + results.width <= grid.x, "Landscape search must leave the app grid visible");
          await input.press("Escape");
        }
      }
      const goToPage = async number => {
        await click(`第 ${number} 页`);
        await page.waitForFunction(number => {
          const pager = document.querySelector(".phone-home-scroll");
          return Math.abs(pager.scrollLeft - (number - 1) * pager.clientWidth) < 1;
        }, number);
      };
      await goToPage(2);
      assert.equal(await tiles.count(), 3);
      assert.equal(await home.locator(".phone-clock-hero, .home-search").count(), 0);
      await goToPage(1);
      await click("整理");
      await click("从桌面移除推流");
      await page.reload();
      await tiles.nth(15).waitFor();
      assert.equal(await page.getByRole("button", { name: "打开推流", exact: true }).count(), 0);
      await click("整理");
      await click("添加应用到桌面");
      if (width === 390) {
        let release;
        const saving = new Promise(resolve => { release = resolve; });
        await page.route("**/api/favorites?*", async route => {
          if (route.request().method() !== "PUT") return route.continue();
          await saving;
          await route.fulfill({ json: { ok: true } });
        });
        await click("从桌面移除应用 000");
        const query = page.getByLabel("搜索应用或包名");
        await query.fill("设置");
        const settings = page.getByRole("button", { name: "从桌面移除WebADB 设置" });
        assert(await settings.isDisabled());
        await query.press("Enter");
        assert(await settings.isDisabled());
        release();
        await settings.click();
        await page.getByRole("button", { name: "固定到桌面WebADB 设置" }).waitFor();
        await query.fill("");
        await page.getByRole("button", { name: "固定到桌面应用 000" }).waitFor();
      }
      await click("固定到桌面推流");
      await click("关闭全部应用");
      await page.locator(".desk-panel").waitFor({ state: "hidden" });
      const paged = await page.locator(".home-pages").count();
      if (paged) await goToPage(2);
      await click("排序推流");
      if (paged) await goToPage(1);
      await click("排序设备连接");
      await click("完成");
      assert.equal(await tiles.first().getAttribute("aria-label"), "打开推流");
      await click("打开推流");
      await click("关闭推流");
      await page.locator(".desk-panel").waitFor({ state: "hidden" });
      await click("全部应用");
      const list = page.locator(".drawer-scroll");
      await list.locator(".drawer-launch").first().waitFor();
      assert(await list.locator(".drawer-launch").count() < 100);
      if (width === 390) {
        const items = list.locator(".drawer-launch");
        await items.nth(40).evaluate(el => el.scrollIntoView({ block: "start" }));
        await items.nth(80).waitFor({ state: "attached" });
        for (const size of [{ width: 812, height: 375 }, { width: 1360, height: 850 }, { width, height }]) {
          await page.setViewportSize(size);
          await page.waitForFunction(mobile => {
            const drawer = document.querySelector(".drawer-scroll");
            if (Boolean(drawer.closest(".phone-sheet-mobile")) !== mobile) return false;
            const tile = drawer.querySelectorAll(".drawer-launch")[40];
            return Math.abs(tile.getBoundingClientRect().top - drawer.getBoundingClientRect().top) < 24;
          }, size.width <= 900);
        }
      }
      if (width === 812) {
        const columns = await list.locator(".drawer-grid").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length);
        assert.equal(columns, 6);
        assert((await list.locator(".drawer-icon").first().boundingBox()).width >= 48);
        const partialRow = await list.evaluate(async el => {
          const items = el.querySelectorAll(".drawer-launch");
          el.scrollTop = (items[6].offsetTop - items[0].offsetTop) * 1.75;
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const rect = items[6].getBoundingClientRect();
          const top = el.getBoundingClientRect().top;
          return rect.top < top && rect.bottom > top;
        });
        assert(partialRow);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForFunction(() => {
          const drawer = document.querySelector(".drawer-scroll");
          const tile = drawer.querySelectorAll(".drawer-launch")[6];
          const y = tile.getBoundingClientRect().top - drawer.getBoundingClientRect().top;
          return y >= 0 && y < 24;
        });
        await page.setViewportSize({ width, height });
      }
      const search = page.getByLabel("搜索应用或包名");
      await search.fill("手机设置");
      assert.equal(await list.locator(".drawer-launch").count(), 1);
      assert(await list.getByRole("button", { name: "打开手机设置", exact: true }).isVisible());
      await search.fill("推流");
      await list.getByRole("button", { name: "打开推流" }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "从桌面移除" }).click();
      await page.locator(".drawer-launch[data-pinned=false]").waitFor();
      await search.press("Escape");
      assert.equal(await search.inputValue(), "");
      await click("打开推流");
      await page.getByRole("combobox", { name: "输出比例" }).click();
      await page.getByRole("option", { name: /9:16/ }).click();
      await page.getByRole("radio", { name: "本机摄像头" }).click();
      const placeholder = page.locator(".camera-placeholder");
      await page.getByText("开始推流后显示摄像头画面").waitFor();
      assert(await placeholder.evaluate(el => el.clientHeight > 0 && el.scrollHeight <= el.clientHeight));
      if (width === 812) {
        await page.setViewportSize({ width: 568, height: 320 });
        await page.waitForFunction(() => document.querySelector(".camera-options")?.clientHeight <= 224);
        const options = page.locator(".camera-options");
        assert(await options.evaluate(el => el.scrollHeight <= el.clientHeight), "Webcam controls must fit in landscape");
        const facing = page.getByRole("combobox", { name: "摄像头", exact: true });
        await facing.click();
        await page.getByRole("option", { name: "优先后置" }).click();
        await page.getByRole("radio", { name: "媒体链接" }).click();
        assert(await options.evaluate(el => el.scrollHeight <= el.clientHeight), "Media URL controls must fit in landscape");
        const media = page.getByRole("combobox", { name: "链接类型" });
        await media.click();
        await page.getByRole("option", { name: /图片直链/ }).click();
        await click("返回上一级");
        await click("打开推流");
        assert.match(await media.innerText(), /图片直链/);
        await page.getByRole("radio", { name: "本机摄像头" }).click();
        assert.match(await facing.innerText(), /优先后置/);
        await page.setViewportSize({ width, height });
      }
      await page.getByRole("radio", { name: "图片" }).click();
      await page.getByRole("combobox", { name: "输出比例" }).click();
      await page.getByRole("option", { name: /16:9/ }).click();
      await click("返回上一级");
      await click("打开推流");
      assert.match(await page.getByRole("combobox", { name: "输出比例" }).innerText(), /16:9/);
      await click("返回上一级");
      await click("抽屉选项");
      await page.getByRole("menuitemradio", { name: "系统应用" }).click();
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
      if (width === 1360) {
        const pair = ["Alpha", "Beta"].map((name, index) => ({ ...apps[index], name, metadataReady: index !== 0 }));
        await page.route("**/api/apps?*", route => route.fulfill({ json: { apps: pair, locale: "zh-CN" } }));
        let loadName;
        const pendingName = new Promise(resolve => { loadName = resolve; });
        await page.route("**/api/app-metadata?*", async route => {
          await pendingName;
          await route.fulfill({ json: { name: "Zebra", hasIcon: false, version: 1 } });
        });
        await page.reload();
        await click("全部应用");
        await search.fill("org.example");
        const first = list.locator(".drawer-launch").first();
        await first.focus();
        assert.equal(await first.getAttribute("aria-label"), "打开Alpha");
        loadName();
        await list.getByRole("button", { name: "打开Zebra" }).waitFor();
        assert.equal(await first.getAttribute("aria-label"), "打开Zebra");
        await list.locator('.drawer-launch:first-child[aria-label="打开Beta"]').waitFor();

        const session = { ...pair[1], id: "scroll", transportId: "1", width: 1080, height: 1920, revision: 1, focusedAt: 1 };
        await page.route("**/api/app-events", route => route.fulfill({
          contentType: "text/event-stream",
          body: `data: ${JSON.stringify({ sessions: [session], cameras: [] })}\n\n`,
        }));
        const frames = [];
        await page.route("**/api/app-sessions/scroll/screenshot?*", route => {
          const params = new URL(route.request().url()).searchParams;
          const since = params.get("since");
          frames.push(since);
          if (frames.length > 4) return route.fulfill({ status: 204 });
          const header = params.get("tiles") === "1" && since === "a"
            ? "b,t,0,16,32,16,0,0,32,16"
            : since === "b" ? "c,t,0,0,32,16,32,16,32,16" : "a";
          return route.fulfill({ path: "src/web/public/favicon-32.png", headers: { "X-WebADB-Frame": header } });
        });
        await page.route("**/api/app-sessions/scroll", route => route.fulfill({ json: session }));
        const actions = [];
        await page.route("**/api/app-sessions/scroll/action", route => {
          actions.push(route.request().postDataJSON());
          return route.fulfill({ json: { ok: true } });
        });
        await page.reload();
        const canvas = page.locator(".app-stream-layout canvas.live");
        await canvas.waitFor();
        await click("设备状态与快捷控制");
        await page.getByRole("button", { name: "调试信息", pressed: false }).click();
        await page.getByRole("button", { name: "调试信息", pressed: true }).waitFor();
        await page.keyboard.press("Escape");
        await page.locator(".video-stats").filter({ hasText: /32×32 .*FPS/ }).waitFor();
        if (frames.length < 5)
          await page.waitForResponse(response =>
            response.url().includes("/api/app-sessions/scroll/screenshot?") && response.status() === 204);
        assert.deepEqual(frames.slice(0, 5), ["0", "a", "b", "0", "a"],
          "Render the tile strip, then request a full frame after an invalid tile");
        await checkLiveThemeSwitch(page, canvas);
        await click("等比最大化Beta");
        await page.waitForFunction(() => {
          const canvas = document.querySelector(".maximized canvas.live");
          return canvas && Math.abs(canvas.clientWidth - canvas.parentElement.clientWidth) <= 1;
        });
        const title = page.locator(".maximized .window-titlebar");
        const before = await title.boundingBox();
        const drag = await title.locator(".window-title").boundingBox();
        await page.mouse.move(drag.x + 10, drag.y + 20);
        await page.mouse.down();
        await page.mouse.move(drag.x + 110, drag.y + 70);
        await page.mouse.up();
        const after = await title.boundingBox();
        assert.equal(after.x, before.x + 100);
        assert.equal(after.y, before.y);
        assert.equal(after.width, before.width);
        const gesture = deltaY => canvas.evaluate(async (el, deltaY) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          for (let i = 0; i < 40; i++) {
            el.dispatchEvent(new WheelEvent("wheel", {
              deltaY: deltaY * (1 - i / 40), clientX: x + width / 2, clientY: y + height / 2,
            }));
            await new Promise(resolve => setTimeout(resolve, 16));
          }
        }, deltaY);
        await gesture(20);
        assert.equal(actions.length, 1, "Momentum after a fast response must not start another swipe");
        await gesture(-20);
        assert.equal(actions.length, 2);
        assert(actions[0].endY < actions[0].y && actions[1].endY > actions[1].y);
        await page.waitForTimeout(300);
        await gesture(-20);
        assert.equal(actions.length, 3, "A new gesture in the same direction must work after idle");
        await click("还原Beta");
        const resize = () => page.waitForRequest(req =>
          req.method() === "PATCH" && req.url().endsWith("/api/app-sessions/scroll"));
        const filling = resize();
        await click("更多操作");
        await page.getByRole("menuitem", { name: "铺满工作区" }).click();
        assert.equal((await filling).postDataJSON().width, 1920);
        assert.equal((await page.locator(".desktop-window.filled").boundingBox()).width, width);
        const restoring = resize();
        await click("更多操作");
        await page.getByRole("menuitem", { name: "还原", exact: true }).click();
        assert.deepEqual((await restoring).postDataJSON(), { width: 1080, height: 1920 });
        assert.equal(actions[0].fling, false);
        await click("更多操作");
        await page.getByRole("menuitem", { name: "输入文字" }).click();
        const dialog = page.getByRole("dialog");
        const input = dialog.getByRole("textbox");
        await input.fill("中文测试");
        await input.dispatchEvent("keydown", { key: "Enter", isComposing: true });
        assert.equal(actions.length, 3);
        await input.press("Enter");
        await dialog.waitFor({ state: "hidden" });
        assert.deepEqual(actions.slice(3), [{ type: "setText", value: "中文测试" }]);
        await click("更多操作");
        const phoneKeyboard = page.waitForRequest(req =>
          req.method() === "PATCH" && req.url().endsWith("/api/app-sessions/scroll") &&
          req.postDataJSON().nativeKeyboard === true);
        await page.getByRole("menuitemradio", { name: "手机软键盘" }).click();
        await phoneKeyboard;
        await page.setViewportSize({ width, height: 480 });
        const wideDock = page.locator(".desktop-shell .phone-dock");
        assert.equal(await wideDock.locator(".dock-shortcut:visible").count(), 5);
        const bounds = await wideDock.boundingBox();
        assert(Math.abs(bounds.x * 2 + bounds.width - width) < 2, "Keep the desktop dock centered");
      }
      assert.deepEqual(errors, []);
      await page.close();
      console.log(`Workspace ${width}×${height} passed`);
    }
  } finally {
    await browser.close();
  }
}

async function checkLiveThemeSwitch(page, surface) {
  const original = await surface.elementHandle();
  await page.getByRole("button", { name: "快捷打开WebADB 设置" }).click();
  for (const name of ["One Half", "Liquid"]) {
    await page.getByRole("radio", { name, exact: true }).click();
    assert(await original.evaluate(el => el.isConnected), "Changing style should retain the projection");
  }
  await page.getByRole("button", { name: "关闭WebADB 设置" }).click();
  await page.locator(".desk-panel").waitFor({ state: "hidden" });
}

async function checkAppearance(browser, url) {
  const page = await browser.newPage({
    viewport: { width: 820, height: 1180 }, hasTouch: true, colorScheme: "dark", serviceWorkers: "block",
  });
  page.setDefaultTimeout(6000);
  await page.addInitScript(() => {
    const key = "webadb.desktop-settings.v1";
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({
      wallpaper: "ocean", theme: "light", iconSize: "compact", reduceMotion: true,
    }));
  });
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const choose = name => page.getByRole("radio", { name, exact: true }).click();
  await page.route("**/auth/status", route => route.fulfill({
    json: { initialized: true, authenticated: false, totpEnabled: false, passkeyCount: 0 },
  }));
  await page.goto(url);
  await page.locator('html[data-skin="liquid"][data-theme="light"] .console-form').waitFor();
  await page.evaluate(() => {
    const key = "webadb.desktop-settings.v1";
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), theme: "system" }));
  });
  await page.reload();
  await page.locator('html[data-theme="dark"] .console-form').waitFor();
  await page.emulateMedia({ colorScheme: "light" });
  await page.locator('html[data-theme="light"] .console-form').waitFor();
  await page.unroute("**/auth/status");
  await page.reload();
  await page.locator('html[data-skin="liquid"] .desktop-shell.reduce-motion[data-theme="light"][data-wallpaper="ocean"][data-icon-size="compact"]').waitFor();
  await click("快捷打开WebADB 设置");
  await page.locator(".desk-panel:not(.phone-sheet-mobile)").waitFor();
  assert(await page.getByRole("radio", { name: "Liquid" }).evaluate(el => el.getBoundingClientRect().height >= 44));
  await page.emulateMedia({ colorScheme: "dark" });
  await choose("潮汐");
  await choose("自动");
  await choose("One Half");
  await click("关闭WebADB 设置");
  await page.reload();
  await page.locator('html[data-skin="one-half"] .app-shell[data-theme="dark"][data-wallpaper="tide"]').waitFor();
  assert.equal(await page.locator(".phone-dock button").count(), 1);
  await page.setViewportSize({ width: 390, height: 844 });
  await click("打开WebADB 设置");
  await page.locator(".phone-sheet-mobile").waitFor();
  await choose("Liquid");
  await click("关闭WebADB 设置");
  await page.reload();
  await page.locator('html[data-skin="liquid"] .mobile-shell .dock-shortcut').first().waitFor();
  await click("快捷打开手机镜像");
  await page.locator(".desktop-window:visible").waitFor();
  await click("最小化手机镜像");
  await page.setViewportSize({ width: 320, height: 590 });
  assert(await page.locator(".phone-dock").evaluate(el =>
    [...el.querySelectorAll("button")].every(button => {
      const bounds = button.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth && bounds.bottom <= innerHeight;
    })));
  await click("运行中的应用，1 个");
  await page.locator(".running-item").first().click();
  await page.setViewportSize({ width: 932, height: 430 });
  await page.locator(".mobile-shell .desktop-window:visible").waitFor();
  await page.waitForFunction(() => document.querySelector(".desktop-window").offsetWidth === innerWidth);
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.locator(".desktop-shell .desktop-window:visible").waitFor();
  await click("关闭手机镜像窗口");
  await page.close();
  console.log("Liquid / One Half preferences, touch layouts and task switching passed");
}

async function checkHyperConnect(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1360, height: 850 }, serviceWorkers: "block" });
  page.setDefaultTimeout(6000);
  const click = name => page.getByRole("button", { name, exact: true }).click();
  const device = {
    id: "demo", accountId: "example", ip: "192.0.2.1", name: "示例手机", state: "device",
    capabilities: {
      mirror: true, appWindows: true, recentApps: true, clipboard: true, mishare: true,
      filesSync: true, shell: true, camera: true, phoneLink: true,
    },
  };
  const app = {
    packageName: "org.example.maps", name: "地图",
    iconBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  };
  const music = { packageName: "org.example.music", name: "音乐" };
  let recent = [music];
  let connected = false;
  let adbOffline = false;
  let adbSelected = false;
  let firstAppRequest;
  let busyMirrorReplies = 0;
  const adbApp = { packageName: "org.example.adb", name: "ADB 应用", userId: 0, system: false, metadataReady: true };
  const screens = [];
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/health?devices=1", route => route.fulfill(connected && !adbOffline
    ? { json: { status: "ok", devices: [{ serial: device.ip + ":5555", model: device.name, transportId: "3", state: "device" }] } }
    : { status: 503, json: { status: "error" } }));
  await page.route("**/api/apps?*", route => {
    if (adbSelected && new URL(route.request().url()).searchParams.get("transportId") === "3") {
      return route.fulfill({ json: { apps: [adbApp], locale: "zh-CN" } });
    }
    errors.push("Unexpected ADB catalog request");
    return route.abort();
  });
  await page.route("**/api/hyperconnect/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/events")) return route.fulfill({ status: 204 });
    let json = [];
    if (path.endsWith("/status")) json = { available: true, running: true };
    if (path.endsWith("/accounts")) json = [{
      id: "example", region: "cn", active: true, displayName: "示例账号",
      rememberedDevices: [{ name: device.name, ip: device.ip, paused: true }],
    }];
    if (path.endsWith("/devices/connect")) {
      connected = true;
      json = device;
    }
    if (path.endsWith("/devices")) json = connected ? [device] : [];
    if (path.endsWith("/desktop/input/mouse") && route.request().postDataJSON().action === 1) recent = [app, music];
    if (path.endsWith("/recent")) {
      if (adbSelected) errors.push("Unexpected Hyper Connect recent apps request");
      json = recent;
    }
    if (path.endsWith("/screens")) {
      const request = route.request().postDataJSON();
      if (request.kind === "desktop" && busyMirrorReplies > 0) {
        busyMirrorReplies--;
        return route.fulfill({ status: 400, json: { message: "this app or desktop mirror is already open; close the existing window first" } });
      }
      if (request.kind === "app" && !firstAppRequest) {
        firstAppRequest = request;
        return route.fulfill({ status: 504, json: { message: "timed out waiting for phone to create app screen" } });
      }
      screens.push(request);
      json = { ...request, deviceId: device.id, streamId: request.kind, width: 720, height: 1280 };
    }
    return route.fulfill({ json });
  });
  await page.routeWebSocket("**/ws/hyperconnect/media/*", () => {});
  await page.goto(url);
  await click("打开设备连接");
  await page.getByText("示例手机 · Hyper Connect", { exact: true }).waitFor();
  await click("澎湃互联");
  await page.getByText(/已暂停自动重连/).waitFor();
  await page.getByPlaceholder(/手机 IP/).fill(device.ip);
  await click("直连");
  await page.getByRole("button", { name: "打开音乐" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "打开音乐" }).waitFor();
  const adbTools = '[data-tool="files"], [data-tool="controls"], [data-tool="phone"], [data-tool="camera"]';
  const home = page.locator(".phone-home");
  assert.equal(await home.locator(adbTools).count(), 0);
  assert.equal(await page.locator(".phone-dock").locator(adbTools).count(), 0);
  await click("设备状态与快捷控制");
  assert.equal(await page.locator(".phone-quick-toggles").count(), 0);
  await page.getByRole("button", { name: "调试信息", pressed: false }).waitFor();
  await click("管理设备");
  await click("关闭设备连接");
  await click("全部应用");
  const drawerTools = page.locator(".app-drawer:visible");
  await drawerTools.getByRole("button", { name: "打开WebADB 设置" }).waitFor();
  assert.equal(await drawerTools.locator(adbTools).count(), 0);
  await click("抽屉选项");
  await page.getByRole("menuitem", { name: "整理桌面" }).click();
  await click("从桌面移除WebADB 设置");
  await click("固定到桌面WebADB 设置");
  await click("关闭全部应用");
  const keyframe = page.waitForRequest(req => req.url().endsWith("/desktop/keyframe"));
  await click("打开手机镜像");
  await keyframe;
  const win = page.locator(".desktop-window:visible");
  await win.waitFor();
  await checkLiveThemeSwitch(page, win.locator("video"));
  assert.equal(await win.getByText(/请在手机上解锁/).count(), 0);
  assert.equal(await win.evaluate(el => getComputedStyle(el).resize), "none");
  assert.equal(await win.locator(".cursor-nwse-resize > span").count(), 0);
  assert.equal(await win.getByTitle("刷新画面关键帧").count(), 0);
  const navigation = async (mirror, adb = false) => {
    assert.equal(await mirror.locator(".screen-sidebar").count(), 0);
    await mirror.getByRole("button", { name: "更多操作" }).click();
    const menu = page.locator('[data-slot="dropdown-menu-content"].app-window-menu');
    for (const name of ["返回 (Esc)", "主页 (Home)", "最近任务"]) {
      await menu.getByRole("menuitem", { name, exact: true }).waitFor();
    }
    if (adb) {
      await menu.getByRole("menuitem", { name: /画质/ }).click();
      await page.getByRole("menuitemradio", { name: "流畅" }).waitFor();
    }
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "hidden" });
  };
  await navigation(win);
  const display = win.locator(".hyperconnect-display");
  await win.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  const beforeResize = await display.boundingBox();
  assert.equal(beforeResize.width, (await win.locator(".window-body").boundingBox()).width);
  const grip = await win.locator(".cursor-nwse-resize").boundingBox();
  await page.mouse.move(grip.x + 10, grip.y + 10);
  await page.mouse.down();
  await page.mouse.move(grip.x - 40, grip.y + 10);
  await page.mouse.up();
  const afterResize = await display.boundingBox();
  assert(afterResize.width < beforeResize.width - 40);
  assert(Math.abs(afterResize.width / afterResize.height - 720 / 1280) < 0.005);
  await win.locator("video").click();
  await page.getByRole("button", { name: "打开地图" }).waitFor({ timeout: 8000 });
  await click("显示桌面");
  await click("全部应用");
  const list = page.getByRole("region", { name: "最近应用" });
  const labels = await list.locator(".drawer-launch").evaluateAll(items => items.map(item => item.ariaLabel));
  assert.deepEqual(labels, ["打开地图", "打开音乐"]);
  await list.locator("img").evaluate(image => image.decode());
  const search = page.getByPlaceholder("搜索应用或输入完整包名");
  await search.fill("org.example.map");
  const results = page.locator(".app-drawer:visible .drawer-launch > span.truncate");
  assert.deepEqual(await results.allTextContents(), ["按包名打开", "地图"]);
  await search.fill(app.packageName);
  assert.deepEqual(await results.allTextContents(), ["地图"]);
  await search.fill("");
  await list.getByRole("button", { name: "打开地图" }).click();
  await click("重试投屏");
  assert.equal(firstAppRequest.width, 1080);
  assert(Math.abs(firstAppRequest.height / firstAppRequest.width - 16 / 9) < 0.01);
  assert.equal(firstAppRequest.density, 274);
  await win.waitFor();
  assert.equal(await win.locator(".window-title").innerText(), "地图");
  await win.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitemcheckbox", { name: "视频调试信息" }).click();
  await win.locator(".video-stats").filter({ hasText: /H.264 .*FPS/ }).waitFor();
  const landscape = page.waitForRequest(request => {
    if (!request.url().endsWith("/resize")) return false;
    const { width, height } = request.postDataJSON();
    return width > height;
  });
  await win.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitem", { name: "旋转为横屏" }).click();
  const compact = (await landscape).postDataJSON();
  assert(Math.abs(compact.width / compact.height - 1.5) < 0.01);
  const body = await win.locator(".window-body").boundingBox();
  assert.equal((await display.boundingBox()).height, body.height);
  const changeScale = async label => {
    const resized = page.waitForRequest(req => req.url().endsWith("/app/resize"));
    await win.getByRole("button", { name: "更多操作" }).click();
    await page.getByRole("menuitem", { name: label, exact: true }).click();
    return (await resized).postDataJSON();
  };
  await page.route("**/screens/app/resize", route => route.fulfill({ status: 503, json: {} }), { times: 1 });
  const standard = await changeScale("恢复标准显示");
  assert(Math.abs(standard.density - 160 * standard.width / body.width) <= 1);
  const retrySize = page.waitForRequest(req => req.url().endsWith("/app/resize"));
  await click("重试调整窗口尺寸");
  const retried = (await retrySize).postDataJSON();
  assert(compact.sequence < standard.sequence && standard.sequence < retried.sequence);
  assert.deepEqual(retried, { ...standard, sequence: retried.sequence });
  await page.getByRole("button", { name: "重试调整窗口尺寸" }).waitFor({ state: "hidden" });
  assert(Math.abs(compact.width / standard.width - 1.5) < 0.01);
  assert(Math.abs(compact.height / standard.height - 1.5) < 0.01);
  assert.equal(compact.density, standard.density);
  assert.deepEqual(await win.locator(".window-body").boundingBox(), body);
  const restored = await changeScale("紧凑显示");
  assert(restored.sequence > retried.sequence);
  assert.deepEqual(restored, { ...compact, sequence: restored.sequence });
  await click("等比最大化地图");
  const fitted = await display.boundingBox();
  assert(Math.abs(fitted.width / fitted.height - 1.5) < 0.01);
  await click("还原地图");
  await win.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitem", { name: "铺满工作区" }).click();
  assert.equal((await win.boundingBox()).width, page.viewportSize().width);
  await win.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitem", { name: "还原", exact: true }).click();
  assert.deepEqual(await win.locator(".window-body").boundingBox(), body);
  await page.setViewportSize({ width: 320, height: 590 });
  await page.locator(".mobile-shell .app-window:visible").waitFor();
  await win.getByRole("button", { name: "更多操作" }).click();
  await page.getByRole("menuitem", { name: "输入文字" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
  assert.equal(await win.locator(".window-titlebar").evaluate(el => el.scrollWidth <= el.clientWidth), true);
  await page.setViewportSize({ width: 1360, height: 850 });
  await page.locator(".desktop-shell .app-window:visible").waitFor();
  await click("显示桌面");
  await click("打开设备连接");
  await click("澎湃互联");
  await click("最近应用");
  await click("地图");
  await win.waitFor();
  assert.deepEqual(screens, [{ kind: "desktop" }, { kind: "app", packageName: app.packageName }]);
  const closed = page.waitForRequest(req => req.method() === "DELETE" && req.url().endsWith("/screens/app"));
  await win.getByRole("button", { name: /关闭地图/ }).click();
  await closed;
  await click("打开设备连接");
  const desktopClosed = page.waitForRequest(req => req.method() === "DELETE" && req.url().endsWith("/screens/desktop"));
  adbSelected = true;
  await page.locator(".device-card").filter({ hasText: ":5555" }).click();
  await desktopClosed;
  await home.getByRole("button", { name: "打开文件管理" }).waitFor();
  assert.equal(await home.locator(adbTools).count(), 4);
  const mirror = page.locator(".mirror-manager-window:visible");
  assert.equal(await mirror.count(), 0);
  await click("打开手机镜像");
  await mirror.waitFor();
  await navigation(mirror, true);
  await click("显示桌面");
  await click("全部应用");
  const drawer = page.locator(".app-drawer:visible");
  await drawer.getByRole("button", { name: "打开ADB 应用" }).waitFor();
  assert.equal(await list.count(), 0);
  assert.equal(await drawer.getByRole("button", { name: "打开地图" }).count(), 0);
  await click("关闭全部应用");
  const refresh = () => page.evaluate(() => window.dispatchEvent(new Event("online")));
  adbOffline = true;
  await refresh();
  await page.locator(".connection-banner").waitFor();
  adbOffline = false;
  await refresh();
  await page.locator(".connection-banner").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "打开ADB 应用" }).waitFor();
  await page.reload();
  await page.getByRole("button", { name: "打开ADB 应用" }).waitFor();
  await click("设备状态与快捷控制");
  const switcher = page.getByRole("region", { name: "切换设备" });
  await switcher.getByRole("button", { name: /ADB/, pressed: true }).waitFor();
  adbSelected = false;
  await switcher.getByRole("button", { name: /Hyper Connect/ }).click();
  await page.getByRole("button", { name: "打开地图" }).waitFor();
  await click("设备状态与快捷控制");
  adbSelected = true;
  await switcher.getByRole("button", { name: /ADB/ }).click();
  await page.getByRole("button", { name: "打开ADB 应用" }).waitFor();
  assert.equal(await mirror.count(), 0);
  await click("设备状态与快捷控制");
  adbSelected = false;
  await switcher.getByRole("button", { name: /Hyper Connect/ }).click();
  await page.getByRole("button", { name: "打开地图" }).waitFor();
  connected = false;
  await page.reload();
  await click("设备状态与快捷控制");
  const reconnect = page.waitForRequest(req => req.url().endsWith("/devices/connect"));
  await switcher.getByRole("button", { name: /Hyper Connect.*重新连接/ }).click();
  assert.deepEqual((await reconnect).postDataJSON(), { accountId: "example", ip: device.ip });
  await page.getByRole("button", { name: "打开地图" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "打开ADB 应用" }).count(), 0);
  await click("打开手机镜像");
  await win.waitFor();
  const released = page.waitForRequest(req => req.method() === "DELETE" && req.url().endsWith("/screens/desktop"));
  let rotatePhone;
  const rotated = new Promise(resolve => { rotatePhone = resolve; });
  await page.route("**/api/hyperconnect/events", async route => {
    await rotated;
    const screen = { deviceId: device.id, streamId: "desktop", kind: "desktop", width: 1280, height: 720, landscape: true };
    await route.fulfill({
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify({ type: "screen_updated", screen })}\n\n`,
    });
  }, { times: 1 });
  await page.reload();
  await released;
  await page.getByRole("button", { name: "打开地图" }).waitFor();
  assert.equal(await win.count(), 0);
  busyMirrorReplies = 7;
  await click("打开手机镜像");
  await win.waitFor({ timeout: 15_000 });
  assert.equal(busyMirrorReplies, 0);
  rotatePhone();
  await page.waitForFunction(() => {
    const display = document.querySelector(".hyperconnect-display");
    return display && display.clientWidth > display.clientHeight;
  });
  const wide = await display.boundingBox();
  assert(Math.abs(wide.width / wide.height - 1280 / 720) < 0.005);
  const closeButton = await win.getByRole("button", { name: /关闭手机镜像/ }).boundingBox();
  assert(closeButton.x + closeButton.width <= page.viewportSize().width);
  await click("显示桌面");
  adbOffline = true;
  const offline = page.waitForResponse(res => res.url().endsWith("/api/health?devices=1") && res.status() === 503);
  await refresh();
  await offline;
  assert.equal(await page.locator(".connection-banner").count(), 0);
  await page.getByRole("button", { name: "打开地图" }).waitFor();
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Hyper Connect recent apps and windows passed");
}
