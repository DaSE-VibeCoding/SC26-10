const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");
const { runTocStabilityContract } = require("./toc-stability.cjs");
const { runNestedNavigationContract } = require("./nested-navigation.cjs");
const { runRecycledDomNavigationContract } = require("./recycled-dom-navigation.cjs");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

async function getSidebarSnapshot(page) {
  return page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    return {
      mounted: Boolean(root),
      messages: root?.querySelector("[data-count='messages']")?.textContent,
      turns: root?.querySelector("[data-count='turns']")?.textContent,
      files: root?.querySelector("[data-count='files']")?.textContent,
      status: root?.querySelector(".cn-status")?.textContent,
      collapsed: host?.dataset.collapsed
    };
  });
}

async function getHostRect(page) {
  return page.locator("#chat-navigator-extension-root").evaluate((host) => {
    const rect = host.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      right: rect.right,
      bottom: rect.bottom
    };
  });
}

async function dragShadowTarget(page, selector, deltaX, deltaY) {
  const box = await page.evaluate((targetSelector) => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const rect = root?.querySelector(targetSelector)?.getBoundingClientRect();
    return rect
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      : null;
  }, selector);
  assert.ok(box, `Interaction target must be visible: ${selector}`);
  const startX = box.x + box.width / 2;
  const startY = box.y + box.height / 2;
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  await page.mouse.move(startX + deltaX, startY + deltaY, { steps: 8 });
  await page.mouse.up();
}

async function doubleClickShadowTarget(page, selector) {
  const box = await page.evaluate((targetSelector) => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const rect = root?.querySelector(targetSelector)?.getBoundingClientRect();
    return rect
      ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
      : null;
  }, selector);
  assert.ok(box, `Interaction target must be visible: ${selector}`);
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
}

function near(actual, expected, label, tolerance = 2) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${expected}, got ${actual}`
  );
}

function assertRectNear(actual, expected, label) {
  near(actual.x, expected.x, `${label}.x`);
  near(actual.y, expected.y, `${label}.y`);
  near(actual.width, expected.width, `${label}.width`);
  near(actual.height, expected.height, `${label}.height`);
}

async function setSearchQuery(page, query) {
  await page.evaluate((value) => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const input = root.querySelector(".cn-search");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, query);
}

async function clickShadow(page, selector) {
  await page.evaluate((targetSelector) => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const target = root.querySelector(targetSelector);
    if (!target) throw new Error(`Missing shadow target: ${targetSelector}`);
    target.click();
  }, selector);
}

async function getSearchSnapshot(page) {
  return page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    return {
      count: root.querySelectorAll(".cn-result").length,
      ids: [...root.querySelectorAll(".cn-result")].map((item) => item.dataset.messageId),
      selected: root.querySelector(".cn-result.is-keyboard-selected")?.dataset.searchIndex,
      empty: root.querySelector(".cn-empty")?.textContent || "",
      summary: root.querySelector(".cn-results-summary")?.textContent || ""
    };
  });
}

async function selectLayoutMode(page, mode) {
  await clickShadow(page, ".cn-layout-toggle");
  await clickShadow(page, `[data-layout-mode='${mode}']`);
}

async function pressSearchKey(page, key) {
  await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    root.querySelector(".cn-search").focus();
  });
  await page.keyboard.press(key);
}

async function runVirtualizedNavigationContract(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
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

    assert.equal(accumulated.count, 30, "virtual fixture pre-accumulates all messages");
    assert.deepEqual(accumulated.orders, Array.from({ length: 30 }, (_, index) => index));
    assert.equal(accumulated.targets.every((target) => Boolean(target.id)), true);
    assert.deepEqual(
      accumulated.connectedOrders,
      [24, 25, 26, 27, 28, 29],
      "only the bottom virtual window remains mounted after accumulation"
    );
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return root?.querySelector("[data-count='messages']")?.textContent === "30";
    });

    async function resetToBottom() {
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

    async function clickOutlineTarget(messageId) {
      await page.evaluate((id) => {
        const host = document.getElementById("chat-navigator-extension-root");
        const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
        const target = root?.querySelector(`.cn-turn-jump[data-message-id="${id}"]`);
        if (!target) throw new Error(`Missing virtual outline target: ${id}`);
        target.click();
      }, messageId);
    }

    async function waitForResolvedTarget(target, label) {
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
      const result = await page.evaluate(({ id, order }) => {
        const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
        const message = scanner.state.messages.find((item) => item.id === id);
        const scrollerRect = globalThis.__VIRTUAL_CHAT__.scroller.getBoundingClientRect();
        const navigationElement = message.contentElement?.isConnected
          ? message.contentElement
          : message.element;
        const messageRect = navigationElement.getBoundingClientRect();
        const scroller = globalThis.__VIRTUAL_CHAT__.scroller;
        const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        return {
          order: message.order,
          virtualIndex: Number(message.element.dataset.virtualIndex),
          connected: message.element.isConnected,
          visible: messageRect.bottom > scrollerRect.top && messageRect.top < scrollerRect.bottom,
          centerDelta: Math.abs(
            (messageRect.top + messageRect.bottom) / 2 -
              (scrollerRect.top + scrollerRect.bottom) / 2
          ),
          topOffset: messageRect.top - scrollerRect.top,
          desiredTopOffset: Math.min(96, Math.max(64, scrollerRect.height * 0.14)),
          constrainedByBoundary: scroller.scrollTop <= 2 || scroller.scrollTop >= maxScrollTop - 2
        };
      }, target);
      assert.equal(result.connected, true, `${label} target is mounted`);
      assert.equal(result.order, target.order, `${label} retained order remains stable`);
      assert.equal(result.virtualIndex, target.order, `${label} resolves the intended DOM node`);
      assert.equal(result.visible, true, `${label} target is visible in the virtual viewport`);
      assert.ok(
        Math.abs(result.topOffset - result.desiredTopOffset) <= 32 || result.constrainedByBoundary,
        `${label} target start is anchored or placed at a legal scroll boundary`
      );
    }

    for (const [label, target] of [
      ["top", accumulated.targets[0]],
      ["middle", accumulated.targets[1]],
      ["bottom", accumulated.targets[2]]
    ]) {
      await resetToBottom();
      await clickOutlineTarget(target.id);
      await waitForResolvedTarget(target, label);
    }

    const [topTarget, middleTarget] = accumulated.targets;
    await resetToBottom();
    await page.evaluate(({ firstId, lastId }) => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      root.querySelector(`.cn-turn-jump[data-message-id="${firstId}"]`).click();
      root.querySelector(`.cn-turn-jump[data-message-id="${lastId}"]`).click();
    }, { firstId: topTarget.id, lastId: middleTarget.id });
    await waitForResolvedTarget(middleTarget, "rapid last-click");
    await page.waitForTimeout(700);
    await waitForResolvedTarget(middleTarget, "rapid last-click remains final");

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
  } finally {
    await page.close();
  }
}

(async () => {
  let browser;
  try {
    browser = await chromium.launch({ executablePath: edgePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(10000);
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    const fixtureUrl = pathToFileURL(path.join(__dirname, "fixture-chatgpt.html")).href;
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return root?.querySelector("[data-count='messages']")?.textContent === "4";
    });

    let snapshot = await getSidebarSnapshot(page);
    const visualContract = await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const shell = root.querySelector(".cn-shell");
    const hostStyle = getComputedStyle(host);
    const shellStyle = getComputedStyle(shell);
    return {
      hostPosition: hostStyle.position,
      hostWidth: Math.round(Number.parseFloat(hostStyle.width)),
      shellDisplay: shellStyle.display,
      shellRadius: Math.round(Number.parseFloat(shellStyle.borderRadius))
    };
    });
    assert.deepEqual(visualContract, {
      hostPosition: "fixed",
      hostWidth: 360,
      shellDisplay: "flex",
      shellRadius: 18
    });
    const attachmentDebug = await page.evaluate(() =>
      globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state.attachments.map((item) => ({
        name: item.name,
        kind: item.kind,
        url: item.url.slice(0, 40)
      }))
    );
    assert.deepEqual(
      attachmentDebug.map(({ name, kind }) => ({ name, kind })),
      [
        { name: "research-report.pdf", kind: "pdf" },
        { name: "architecture.png", kind: "image" },
        { name: "demo.mp4", kind: "video" }
      ]
    );
    const nestedPdfContract = await page.evaluate(() => ({
      duplicateDomNodes: document.querySelectorAll(
        "[data-file-name='research-report.pdf'], a[href$='research-report.pdf']"
      ).length,
      indexedItems: globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state.attachments.filter(
        (item) => item.name === "research-report.pdf"
      ).length
    }));
    assert.ok(nestedPdfContract.duplicateDomNodes >= 3);
    assert.equal(nestedPdfContract.indexedItems, 1);
    assert.deepEqual(
      { messages: snapshot.messages, turns: snapshot.turns, files: snapshot.files },
      { messages: "4", turns: "2", files: "3" }
    );

    const defaultRect = await getHostRect(page);
    await dragShadowTarget(page, "[data-resize-handle='s']", 0, -280);
    const shortenedRect = await getHostRect(page);
    near(shortenedRect.height, defaultRect.height - 280, "south resize height");
    near(shortenedRect.width, defaultRect.width, "south resize width");
    near(shortenedRect.x, defaultRect.x, "south resize x");
    near(shortenedRect.y, defaultRect.y, "south resize y");

    await dragShadowTarget(page, "[data-drag-handle]", -320, 110);
    const movedRect = await getHostRect(page);
    near(movedRect.x, shortenedRect.x - 320, "drag x");
    near(movedRect.y, shortenedRect.y + 110, "drag y");
    near(movedRect.width, shortenedRect.width, "drag width");
    near(movedRect.height, shortenedRect.height, "drag height");

    const resizeCases = [
      { direction: "n", dx: 0, dy: -24, expected: { x: 0, y: -24, width: 0, height: 24 } },
      { direction: "ne", dx: 24, dy: -24, expected: { x: 0, y: -24, width: 24, height: 24 } },
      { direction: "e", dx: 24, dy: 0, expected: { x: 0, y: 0, width: 24, height: 0 } },
      { direction: "se", dx: 24, dy: 24, expected: { x: 0, y: 0, width: 24, height: 24 } },
      { direction: "s", dx: 0, dy: 24, expected: { x: 0, y: 0, width: 0, height: 24 } },
      { direction: "sw", dx: -24, dy: 24, expected: { x: -24, y: 0, width: 24, height: 24 } },
      { direction: "w", dx: -24, dy: 0, expected: { x: -24, y: 0, width: 24, height: 0 } },
      { direction: "nw", dx: -24, dy: -24, expected: { x: -24, y: -24, width: 24, height: 24 } }
    ];
    for (const resizeCase of resizeCases) {
      const before = await getHostRect(page);
      const selector = `[data-resize-handle='${resizeCase.direction}']`;
      await dragShadowTarget(page, selector, resizeCase.dx, resizeCase.dy);
      const after = await getHostRect(page);
      near(after.x, before.x + resizeCase.expected.x, `${resizeCase.direction}.x`);
      near(after.y, before.y + resizeCase.expected.y, `${resizeCase.direction}.y`);
      near(
        after.width,
        before.width + resizeCase.expected.width,
        `${resizeCase.direction}.width`
      );
      near(
        after.height,
        before.height + resizeCase.expected.height,
        `${resizeCase.direction}.height`
      );
      await dragShadowTarget(page, selector, -resizeCase.dx, -resizeCase.dy);
      assertRectNear(await getHostRect(page), before, `${resizeCase.direction}.restore`);
    }

    const customRect = await getHostRect(page);
    const storedCustomRect = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("chatNavigatorSettingsV1")).panelRect
    );
    assertRectNear(storedCustomRect, customRect, "stored custom rect");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return root?.querySelector("[data-count='messages']")?.textContent === "4";
    });
    assertRectNear(await getHostRect(page), customRect, "reload custom rect");

    await clickShadow(page, ".cn-collapse");
    await page.waitForTimeout(240);
    near((await getHostRect(page)).width, 48, "collapsed width", 0.5);
    await clickShadow(page, ".cn-rail-expand");
    await page.waitForTimeout(240);
    assertRectNear(await getHostRect(page), customRect, "expanded custom rect");

    await doubleClickShadowTarget(page, "[data-drag-handle]");
    assertRectNear(await getHostRect(page), defaultRect, "double-click reset");
    const resetStoredRect = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("chatNavigatorSettingsV1")).panelRect
    );
    assert.equal(resetStoredRect, null);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return root?.querySelector("[data-count='messages']")?.textContent === "4";
    });
    assertRectNear(await getHostRect(page), defaultRect, "reload reset rect");

    await selectLayoutMode(page, "dock-left");
    await page.waitForFunction(
      () => document.getElementById("chat-navigator-extension-root")?.dataset.layout === "dock-left"
    );
    let dockContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const rect = host.getBoundingClientRect();
      const main = document.querySelector("main");
      return {
        layout: host.dataset.layout,
        left: rect.left,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        mainPaddingLeft: Number.parseFloat(main.style.paddingLeft) || 0,
        mainPaddingRight: Number.parseFloat(main.style.paddingRight) || 0
      };
    });
    assert.equal(dockContract.layout, "dock-left");
    near(dockContract.left, 0, "left dock x", 0.5);
    near(dockContract.top, 0, "left dock y", 0.5);
    near(dockContract.bottom, 1000, "left dock bottom", 0.5);
    assert.ok(dockContract.mainPaddingLeft >= dockContract.width);
    assert.equal(dockContract.mainPaddingRight, 0);
    const storedLeftLayout = await page.evaluate(() =>
      JSON.parse(sessionStorage.getItem("chatNavigatorSettingsV1")).platformLayouts.chatgpt.mode
    );
    assert.equal(storedLeftLayout, "dock-left");

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return (
        root?.querySelector("[data-count='messages']")?.textContent === "4" &&
        host.dataset.layout === "dock-left"
      );
    });
    dockContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const rect = host.getBoundingClientRect();
      return {
        left: rect.left,
        width: rect.width,
        mainPaddingLeft: Number.parseFloat(document.querySelector("main").style.paddingLeft) || 0
      };
    });
    near(dockContract.left, 0, "persisted left dock x", 0.5);
    assert.ok(dockContract.mainPaddingLeft >= dockContract.width);

    await selectLayoutMode(page, "dock-right");
    dockContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const rect = host.getBoundingClientRect();
      const main = document.querySelector("main");
      return {
        layout: host.dataset.layout,
        right: rect.right,
        width: rect.width,
        mainPaddingLeft: Number.parseFloat(main.style.paddingLeft) || 0,
        mainPaddingRight: Number.parseFloat(main.style.paddingRight) || 0
      };
    });
    assert.equal(dockContract.layout, "dock-right");
    near(dockContract.right, 1440, "right dock edge", 0.5);
    assert.equal(dockContract.mainPaddingLeft, 0);
    assert.ok(dockContract.mainPaddingRight >= dockContract.width);

    await dragShadowTarget(page, "[data-drag-handle]", -420, 100);
    let dragDockContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const main = document.querySelector("main");
      return {
        layout: host.dataset.layout,
        rect: host.getBoundingClientRect().toJSON(),
        paddingLeft: main.style.paddingLeft,
        paddingRight: main.style.paddingRight
      };
    });
    assert.equal(dragDockContract.layout, "floating");
    assert.ok(dragDockContract.rect.x > 28);
    assert.equal(dragDockContract.paddingLeft, "");
    assert.equal(dragDockContract.paddingRight, "");

    await dragShadowTarget(page, "[data-drag-handle]", -1000, 0);
    await page.waitForFunction(
      () => document.getElementById("chat-navigator-extension-root")?.dataset.layout === "dock-left"
    );
    dragDockContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      return {
        layout: host.dataset.layout,
        left: host.getBoundingClientRect().left,
        paddingLeft: Number.parseFloat(document.querySelector("main").style.paddingLeft) || 0
      };
    });
    assert.equal(dragDockContract.layout, "dock-left");
    near(dragDockContract.left, 0, "edge snap left", 0.5);
    assert.ok(dragDockContract.paddingLeft > 0);

    await clickShadow(page, ".cn-layout-toggle");
    await clickShadow(page, "[data-layout-reset]");
    await page.waitForFunction(
      () => document.getElementById("chat-navigator-extension-root")?.dataset.layout === "floating"
    );
    assertRectNear(await getHostRect(page), defaultRect, "dock reset rect");
    const restoredMainPadding = await page.evaluate(() => ({
      left: document.querySelector("main").style.paddingLeft,
      right: document.querySelector("main").style.paddingRight
    }));
    assert.deepEqual(restoredMainPadding, { left: "", right: "" });

    const historyScrollBefore = await page.evaluate(() => {
      const scroller = document.scrollingElement || document.documentElement;
      scroller.scrollTop = Math.min(280, Math.max(0, scroller.scrollHeight - scroller.clientHeight));
      return scroller.scrollTop;
    });
    await clickShadow(page, ".cn-history-action");
    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return (
        instance?.historyLoader?.state?.status === "complete" &&
        instance?.scanner?.state?.loadedOnly === false
      );
    });
    const historyContract = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      const scroller = document.scrollingElement || document.documentElement;
      return {
        scrollTop: scroller.scrollTop,
        loadedOnly: globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state.loadedOnly,
        phase: globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.historyState.phase,
        status: root.querySelector(".cn-history-status").textContent,
        action: root.querySelector(".cn-history-action").textContent
      };
    });
    assert.equal(historyContract.loadedOnly, false);
    assert.equal(historyContract.phase, "complete");
    assert.match(historyContract.status, /已完成/);
    assert.match(historyContract.action, /重新索引/);
    near(historyContract.scrollTop, historyScrollBefore, "history scroll restoration", 4);

    await setSearchQuery(page, "alpha beta");
    let searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 2, "plain multi-keyword search uses AND semantics");

    await setSearchQuery(page, '"exact phrase"');
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 2, "quoted phrase remains contiguous");

    await clickShadow(page, "[data-search-role='user']");
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 1, "user role filter");
    await clickShadow(page, "[data-search-role='assistant']");
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 1, "assistant role filter");
    await clickShadow(page, "[data-search-role='all']");

    await clickShadow(page, "[data-search-regex]");
    await setSearchQuery(page, "alpha\\s+beta");
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 2, "valid regular expression search");
    await setSearchQuery(page, "[");
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 0, "invalid regular expression has no stale results");
    assert.ok(searchSnapshot.empty.length > 0, "invalid regular expression renders an error state");
    const invalidRegexCode = await page.evaluate(() =>
      globalThis.__CHAT_NAVIGATOR__.SearchEngine.search(
        globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state,
        "[",
        { regex: true }
      ).error?.code
    );
    assert.equal(invalidRegexCode, "INVALID_REGEX");
    await clickShadow(page, "[data-search-regex]");

    await setSearchQuery(page, "Project");
    searchSnapshot = await getSearchSnapshot(page);
    assert.equal(searchSnapshot.count, 4);
    assert.equal(searchSnapshot.selected, "0");
    await pressSearchKey(page, "ArrowDown");
    assert.equal((await getSearchSnapshot(page)).selected, "1");
    await pressSearchKey(page, "ArrowUp");
    assert.equal((await getSearchSnapshot(page)).selected, "0");
    await pressSearchKey(page, "ArrowDown");
    const expectedKeyboardTarget = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      const id = root.querySelector(".cn-result.is-keyboard-selected").dataset.messageId;
      const message = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state.messages.find(
        (item) => item.id === id
      );
      if (!message) throw new Error(`Missing keyboard navigation message: ${id}`);
      return id;
    });
    await pressSearchKey(page, "Enter");
    await page.waitForFunction(
      (expected) => globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.activeMessageId === expected,
      expectedKeyboardTarget
    );

    await clickShadow(page, ".cn-health");
    const diagnostics = await page.evaluate(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      const raw = root.querySelector(".cn-diagnostics-output").textContent;
      return { raw, parsed: JSON.parse(raw) };
    });
    assert.equal(diagnostics.parsed.counts.messages, 4);
    assert.equal(diagnostics.parsed.counts.attachments, 3);
    for (const privateValue of [
      "Project atlas",
      "exact phrase",
      "research-report.pdf",
      "architecture.png",
      "demo.mp4"
    ]) {
      assert.equal(
        diagnostics.raw.includes(privateValue),
        false,
        `diagnostics must not include private value: ${privateValue}`
      );
    }
    await clickShadow(page, ".cn-diagnostics-close");

    const defaultLocalIndexState = await page.evaluate(() => ({
      memoryEnabled: globalThis.__LOCAL_INDEX_MEMORY__.enabled,
      uiEnabled: globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.localIndexState.enabled
    }));
    assert.deepEqual(defaultLocalIndexState, { memoryEnabled: false, uiEnabled: false });
    await clickShadow(page, ".cn-privacy-link");
    await clickShadow(page, ".cn-local-index-toggle");
    await page.waitForFunction(
      () =>
        globalThis.__LOCAL_INDEX_MEMORY__.enabled &&
        globalThis.__LOCAL_INDEX_MEMORY__.conversations.size === 1
    );
    const enabledLocalIndexState = await page.evaluate(() => ({
      enabled: globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.localIndexState.enabled,
      conversations: globalThis.__LOCAL_INDEX_MEMORY__.conversations.size
    }));
    assert.deepEqual(enabledLocalIndexState, { enabled: true, conversations: 1 });
    await clickShadow(page, ".cn-modal-close");
    await clickShadow(page, "[data-search-scope='local']");
    await setSearchQuery(page, "atlas");
    await page.waitForFunction(() => {
      const host = document.getElementById("chat-navigator-extension-root");
      const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
      return root?.querySelectorAll(".cn-global-result").length === 2;
    });
    assert.equal((await getSearchSnapshot(page)).count, 2, "local history index search");
    const localSearchPlatform = await page.evaluate(() =>
      globalThis.__LOCAL_INDEX_MEMORY__.requests
        .filter((request) => request.action === "search")
        .at(-1)?.payload?.options?.platform
    );
    assert.equal(localSearchPlatform, "chatgpt", "local history search is platform-isolated");
    await clickShadow(page, ".cn-privacy-link");
    await clickShadow(page, ".cn-local-index-clear");
    await page.waitForFunction(
      () =>
        globalThis.__LOCAL_INDEX_MEMORY__.conversations.size === 0 &&
        globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.localIndexState.conversations === 0
    );
    await clickShadow(page, ".cn-modal-close");
    await clickShadow(page, "[data-search-scope='current']");
    await clickShadow(page, ".cn-search-clear");

  await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const input = root.querySelector(".cn-search");
    input.value = "索引";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const resultCount = (await getSearchSnapshot(page)).count;
  assert.equal(resultCount, 2);

  await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    root.querySelector(".cn-search-clear").click();
    root.querySelector("[data-tab='files']").click();
  });
  const fileItems = await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    return root.querySelectorAll(".cn-file-item").length;
  });
  assert.equal(fileItems, 3);

  await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    root.querySelector(".cn-collapse").click();
  });
  snapshot = await getSidebarSnapshot(page);
  assert.equal(snapshot.collapsed, "true");

  await page.evaluate(() => {
    const next = document.createElement("section");
    next.dataset.turn = "assistant";
    next.dataset.turnId = "turn-5";
    next.innerHTML =
      '<div data-message-author-role="assistant"><div class="markdown">流式更新后的补充回复。</div></div>';
    document.getElementById("thread").append(next);
  });
  await page.waitForFunction(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    return root?.querySelector("[data-count='messages']")?.textContent === "5";
  });

  const geminiFixtureUrl = pathToFileURL(path.join(__dirname, "fixture-gemini.html")).href;
  await page.goto(geminiFixtureUrl, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    return root?.querySelector("[data-count='messages']")?.textContent === "4";
  });

  snapshot = await getSidebarSnapshot(page);
  assert.deepEqual(
    { messages: snapshot.messages, turns: snapshot.turns, files: snapshot.files },
    { messages: "4", turns: "2", files: "2" }
  );
  const geminiAttachments = await page.evaluate(() =>
    globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state.attachments.map(({ name, kind }) => ({
      name,
      kind
    }))
  );
  assert.deepEqual(geminiAttachments, [
    { name: "experiment-data.csv", kind: "other" },
    { name: "trend-screenshot.png", kind: "image" }
  ]);

  await page.evaluate(() => {
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host.shadowRoot || globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const input = root.querySelector(".cn-search");
    input.value = "Gemini";
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const geminiSearchResults = (await getSearchSnapshot(page)).count;
  assert.equal(geminiSearchResults, 2);

  await runVirtualizedNavigationContract(browser);
  await runTocStabilityContract(browser);
  await runNestedNavigationContract(browser);
  await runRecycledDomNavigationContract(browser);

  assert.deepEqual(pageErrors, []);
  console.log(
    "Smoke test passed: ChatGPT + Gemini scan/files, exact nested/recycled/virtualized TOC navigation, advanced search, history loading, local index, diagnostics, docking, drag/resize and persistence."
  );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await browser?.close();
  }
})().catch((error) => {
  console.error("Smoke test cleanup failed:", error);
  process.exit(1);
});
