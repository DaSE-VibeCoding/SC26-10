const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

async function getShadowRootHandle(page) {
  return page.evaluateHandle(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    return host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
  });
}

async function resetToBottom(page) {
  await page.evaluate(() => {
    const virtual = globalThis.__VIRTUAL_CHAT__;
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    virtual.scrollToIndex(virtual.totalMessages - 1);
    scanner.scan({ force: true, retainMissing: true });
  });
  await page.waitForFunction(() =>
    globalThis.__VIRTUAL_CHAT__.renderedIndices.includes(
      globalThis.__VIRTUAL_CHAT__.totalMessages - 1
    )
  );
}

async function clickOutlineTarget(page, messageId) {
  await page.evaluate((id) => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const target = root?.querySelector(`.cn-turn-jump[data-message-id="${id}"]`);
    if (!target) throw new Error(`Missing virtual outline target: ${id}`);
    target.click();
  }, messageId);
}

async function getResolvedTarget(page, target) {
  return page.evaluate(({ id, order }) => {
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    const message = scanner.state.messages.find((item) => item.id === id);
    if (!message?.element?.isConnected) {
      return { connected: false, order: message?.order, virtualIndex: null, centerDelta: Infinity };
    }
    const scrollerRect = globalThis.__VIRTUAL_CHAT__.scroller.getBoundingClientRect();
    const navigationElement = message.contentElement?.isConnected
      ? message.contentElement
      : message.element;
    const messageRect = navigationElement.getBoundingClientRect();
    const scrollTop = Number(globalThis.__VIRTUAL_CHAT__.scroller.scrollTop) || 0;
    const maxScrollTop = Math.max(
      0,
      globalThis.__VIRTUAL_CHAT__.scroller.scrollHeight -
        globalThis.__VIRTUAL_CHAT__.scroller.clientHeight
    );
    return {
      connected: true,
      order: message.order,
      virtualIndex: Number(message.element.dataset.virtualIndex),
      visible: messageRect.bottom > scrollerRect.top && messageRect.top < scrollerRect.bottom,
      centerDelta: Math.abs(
        (messageRect.top + messageRect.bottom) / 2 -
          (scrollerRect.top + scrollerRect.bottom) / 2
      ),
      topOffset: messageRect.top - scrollerRect.top,
      desiredTopOffset: Math.min(96, Math.max(64, scrollerRect.height * 0.14)),
      constrainedByBoundary: scrollTop <= 2 || scrollTop >= maxScrollTop - 2,
      expectedOrder: order
    };
  }, target);
}

async function waitForResolvedTarget(page, target, label) {
  await page.waitForFunction(
    ({ id, order }) => {
      const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
      const message = scanner.state.messages.find((item) => item.id === id);
      if (!message?.element?.isConnected) return false;
      if (Number(message.element.dataset.virtualIndex) !== order) return false;
      const scrollerRect = globalThis.__VIRTUAL_CHAT__.scroller.getBoundingClientRect();
      const navigationElement = message.contentElement?.isConnected
        ? message.contentElement
        : message.element;
      const messageRect = navigationElement.getBoundingClientRect();
      const centerDelta = Math.abs(
        (messageRect.top + messageRect.bottom) / 2 -
          (scrollerRect.top + scrollerRect.bottom) / 2
      );
      const scroller = globalThis.__VIRTUAL_CHAT__.scroller;
      const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const constrainedByBoundary = scroller.scrollTop <= 2 || scroller.scrollTop >= maxScrollTop - 2;
      const visible = messageRect.bottom > scrollerRect.top && messageRect.top < scrollerRect.bottom;
      const desiredTopOffset = Math.min(96, Math.max(64, scrollerRect.height * 0.14));
      const topOffset = messageRect.top - scrollerRect.top;
      return visible && (Math.abs(topOffset - desiredTopOffset) <= 32 || constrainedByBoundary);
    },
    target
  );
  const result = await getResolvedTarget(page, target);
  assert.equal(result.connected, true, `${label} target is mounted`);
  assert.equal(result.order, target.order, `${label} retained order remains stable`);
  assert.equal(result.virtualIndex, target.order, `${label} resolves the intended DOM node`);
  assert.equal(result.visible, true, `${label} target is visible in the virtual viewport`);
  assert.ok(
    Math.abs(result.topOffset - result.desiredTopOffset) <= 32 || result.constrainedByBoundary,
    `${label} target start is anchored or placed at a legal scroll boundary`
  );
}

(async () => {
  let browser;
  let page;
  try {
    browser = await chromium.launch({ executablePath: edgePath, headless: true });
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(12000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const fixtureUrl = pathToFileURL(
      path.join(__dirname, "fixture-chatgpt-virtualized.html")
    ).href;
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return instance?.scanner?.state?.messages?.length === 6 && globalThis.__VIRTUAL_CHAT__;
    });

    const accumulated = await page.evaluate(() => {
      const { scanner } = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const virtual = globalThis.__VIRTUAL_CHAT__;
      scanner.setRetainMissing(true);
      for (let start = 0; start < virtual.totalMessages; start += virtual.windowSize) {
        virtual.scrollToIndex(Math.min(start + 4, virtual.totalMessages - 1));
        scanner.scan({ force: true, retainMissing: true });
      }
      virtual.scrollToIndex(virtual.totalMessages - 1);
      scanner.scan({ force: true, retainMissing: true });
      return {
        count: scanner.state.messages.length,
        orders: scanner.state.messages.map((message) => message.order),
        targets: [0, 14, 28].map((order) => ({
          id: scanner.state.messages[order]?.id,
          order
        })),
        connectedOrders: scanner.state.messages
          .filter((message) => message.element?.isConnected)
          .map((message) => message.order)
      };
    });

    assert.equal(accumulated.count, 30, "pre-scan accumulates all virtual messages");
    assert.deepEqual(accumulated.orders, Array.from({ length: 30 }, (_, index) => index));
    assert.equal(accumulated.targets.every((target) => Boolean(target.id)), true);
    assert.deepEqual(accumulated.connectedOrders, [24, 25, 26, 27, 28, 29]);

    const shadowRoot = await getShadowRootHandle(page);
    await page.waitForFunction(
      (root) => root?.querySelector("[data-count='messages']")?.textContent === "30",
      shadowRoot
    );

    for (const [label, target] of [
      ["top", accumulated.targets[0]],
      ["middle", accumulated.targets[1]],
      ["bottom", accumulated.targets[2]]
    ]) {
      await resetToBottom(page);
      await clickOutlineTarget(page, target.id);
      await waitForResolvedTarget(page, target, label);
    }

    const [topTarget, middleTarget] = accumulated.targets;
    await resetToBottom(page);
    await page.evaluate(({ firstId, lastId }) => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      root.querySelector(`.cn-turn-jump[data-message-id="${firstId}"]`).click();
      root.querySelector(`.cn-turn-jump[data-message-id="${lastId}"]`).click();
    }, { firstId: topTarget.id, lastId: middleTarget.id });
    await waitForResolvedTarget(page, middleTarget, "rapid last-click");
    await page.waitForTimeout(700);
    await waitForResolvedTarget(page, middleTarget, "rapid last-click remains final");

    const rapidContract = await page.evaluate(({ firstId, lastId }) => {
      const state = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state;
      const first = state.messages.find((message) => message.id === firstId);
      const last = state.messages.find((message) => message.id === lastId);
      return {
        firstConnected: Boolean(first?.element?.isConnected),
        lastConnected: Boolean(last?.element?.isConnected),
        renderedIndices: globalThis.__VIRTUAL_CHAT__.renderedIndices
      };
    }, { firstId: topTarget.id, lastId: middleTarget.id });
    assert.equal(rapidContract.lastConnected, true, "the latest rapid target wins");
    assert.equal(rapidContract.firstConnected, false, "the superseded target does not win later");
    assert.ok(rapidContract.renderedIndices.includes(middleTarget.order));
    assert.deepEqual(pageErrors, []);

    console.log(
      "Virtualized jump test passed: top/middle/bottom targets remount and center; rapid clicks keep only the latest target."
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await page?.close();
    await browser?.close();
  }
})().catch((error) => {
  console.error("Virtualized jump cleanup failed:", error);
  process.exit(1);
});
