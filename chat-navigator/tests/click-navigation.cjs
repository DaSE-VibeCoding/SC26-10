const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

function fixtureUrl(name) {
  return pathToFileURL(path.join(__dirname, name)).href;
}

async function installHighlightProbe(page) {
  await page.evaluate(() => {
    const originalAnimate = Element.prototype.animate;
    globalThis.__NAVIGATION_HIGHLIGHTS__ = [];
    Element.prototype.animate = function navigationHighlightProbe(keyframes, options) {
      const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__?.scanner;
      const message = scanner?.state?.messages?.find((item) => item.element === this);
      globalThis.__NAVIGATION_HIGHLIGHTS__.push({
        messageId: message?.id || "",
        nativeMessageId:
          this.getAttribute?.("data-message-id") ||
          this.querySelector?.("[data-message-id]")?.getAttribute("data-message-id") ||
          "",
        virtualIndex: Number(this.getAttribute?.("data-virtual-index")),
        at: performance.now()
      });
      return originalAnimate.call(this, keyframes, options);
    };
  });
}

async function shadowClick(page, selector) {
  await page.evaluate((value) => {
    const root = globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const target = root?.querySelector(value);
    if (!target) throw new Error(`Missing navigation control: ${value}`);
    target.click();
  }, selector);
}

async function setCurrentConversationQuery(page, query) {
  await page.evaluate((value) => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const root = instance?.ui?.shadow;
    const currentScope = root?.querySelector("[data-search-scope='current']");
    if (currentScope && !currentScope.classList.contains("is-active")) currentScope.click();
    const input = root?.querySelector(".cn-search");
    if (!input) throw new Error("Missing current-conversation search input");
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, query);
}

async function getMessageTarget(page, order) {
  return page.evaluate((messageOrder) => {
    const message = globalThis.__CHAT_NAVIGATOR_INSTANCE__?.scanner?.state?.messages?.find(
      (item) => item.order === messageOrder
    );
    if (!message) throw new Error(`Missing scanner message at order ${messageOrder}`);
    return {
      id: message.id,
      order: message.order,
      turnId: message.turnId,
      nativeMessageId:
        message.element?.querySelector?.("[data-message-id]")?.getAttribute("data-message-id") ||
        message.element?.getAttribute?.("data-message-id") ||
        ""
    };
  }, order);
}

async function waitForNavigation(page, target, options = {}) {
  const { virtual = false, label = "navigation" } = options;
  await page.waitForFunction(
    ({ id, order, virtualTarget }) => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const message = instance?.scanner?.state?.messages?.find((item) => item.id === id);
      if (!message?.element?.isConnected) return false;
      if (virtualTarget && Number(message.element.dataset.virtualIndex) !== order) return false;

      const container = virtualTarget
        ? globalThis.__VIRTUAL_CHAT__?.scroller
        : document.scrollingElement || document.documentElement;
      if (!container) return false;
      const viewport = virtualTarget
        ? container.getBoundingClientRect()
        : { top: 0, bottom: globalThis.innerHeight, height: globalThis.innerHeight };
      const rect = message.element.getBoundingClientRect();
      const visible = rect.bottom > viewport.top && rect.top < viewport.bottom;
      const activeUi = [...instance.ui.shadow.querySelectorAll("[data-message-id].is-active")]
        .some((element) => element.dataset.messageId === id);
      const highlighted = (globalThis.__NAVIGATION_HIGHLIGHTS__ || [])
        .some((entry) => entry.messageId === id);
      return (
        visible &&
        instance.scanner.activeMessageId === id &&
        instance.ui.activeMessageId === id &&
        activeUi &&
        highlighted
      );
    },
    { id: target.id, order: target.order, virtualTarget: virtual }
  );
  // IntersectionObserver callbacks can run immediately after scrolling. The
  // clicked target must remain active after that settling turn, not only for a
  // transient frame during navigation completion.
  await page.waitForTimeout(220);

  const result = await page.evaluate(
    ({ id, order, virtualTarget }) => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const message = instance.scanner.state.messages.find((item) => item.id === id);
      const container = virtualTarget
        ? globalThis.__VIRTUAL_CHAT__.scroller
        : document.scrollingElement || document.documentElement;
      const viewport = virtualTarget
        ? container.getBoundingClientRect()
        : { top: 0, bottom: globalThis.innerHeight, height: globalThis.innerHeight };
      const rect = message.element.getBoundingClientRect();
      const maxScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
      return {
        connected: message.element.isConnected,
        resolvedOrder: message.order,
        virtualIndex: virtualTarget ? Number(message.element.dataset.virtualIndex) : null,
        visible: rect.bottom > viewport.top && rect.top < viewport.bottom,
        centerDelta: Math.abs(
          rect.top + rect.height / 2 - (viewport.top + viewport.height / 2)
        ),
        constrainedByBoundary:
          Number(container.scrollTop) <= 2 || Number(container.scrollTop) >= maxScrollTop - 2,
        scrollTop: Number(container.scrollTop),
        scannerActive: instance.scanner.activeMessageId,
        uiActive: instance.ui.activeMessageId,
        activeSelectors: [...instance.ui.shadow.querySelectorAll("[data-message-id].is-active")]
          .map((element) => ({
            messageId: element.dataset.messageId,
            className: element.className
          })),
        highlights: (globalThis.__NAVIGATION_HIGHLIGHTS__ || [])
          .filter((entry) => entry.messageId === id)
      };
    },
    { id: target.id, order: target.order, virtualTarget: virtual }
  );

  assert.equal(result.connected, true, `${label}: target DOM is connected`);
  assert.equal(result.resolvedOrder, target.order, `${label}: resolved message order`);
  if (virtual) {
    assert.equal(result.virtualIndex, target.order, `${label}: intended virtual row is mounted`);
  }
  assert.equal(result.visible, true, `${label}: target is visible in the conversation viewport`);
  assert.ok(
    result.centerDelta <= (virtual ? 80 : 100) || result.constrainedByBoundary,
    `${label}: target is centered or constrained by a legal scroll boundary`
  );
  assert.equal(result.scannerActive, target.id, `${label}: scanner active message`);
  assert.equal(result.uiActive, target.id, `${label}: sidebar active message`);
  assert.ok(
    result.activeSelectors.some((item) => item.messageId === target.id),
    `${label}: clicked sidebar item receives is-active`
  );
  assert.ok(result.highlights.length > 0, `${label}: target receives navigation highlight`);
  return result;
}

async function accumulateVirtualConversation(page) {
  return page.evaluate(() => {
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
      messages: scanner.state.messages.length,
      turns: scanner.state.turns.length,
      orders: scanner.state.messages.map((message) => message.order)
    };
  });
}

async function resetVirtualTo(page, order) {
  await page.evaluate((targetOrder) => {
    const virtual = globalThis.__VIRTUAL_CHAT__;
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    virtual.scrollToIndex(targetOrder);
    scanner.scan({ force: true, retainMissing: true });
    globalThis.__NAVIGATION_HIGHLIGHTS__ = [];
  }, order);
  await page.waitForFunction((targetOrder) =>
    globalThis.__VIRTUAL_CHAT__.renderedIndices.includes(targetOrder), order);
}

async function runLongSearchClickContract(browser) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 520 } });
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
    await page.goto(fixtureUrl("fixture-chatgpt.html"), { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() =>
      globalThis.__CHAT_NAVIGATOR_INSTANCE__?.scanner?.state?.messages?.length === 4);
    await installHighlightProbe(page);

    const searchFixture = await page.evaluate(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const target = instance.scanner.state.messages.find((message) => message.order === 1);
      if (!target?.contentElement) throw new Error("Missing long-search target content");
      const filler = Array.from(
        { length: 720 },
        (_, index) => `contextword${String(index + 1).padStart(4, "0")}`
      ).join(" ");
      const needle = "precise-search-needle-7f3a";
      target.contentElement.textContent = `${filler} ${needle} trailing-context`;
      instance.scanner.scan({ force: true });
      const refreshed = instance.scanner.state.messages.find((message) => message.order === 1);
      const matchStart = refreshed.text.indexOf(needle);
      if (matchStart < 0) throw new Error("Long-search needle was not scanned");
      document.scrollingElement.scrollTop = 0;
      globalThis.__NAVIGATION_HIGHLIGHTS__ = [];
      return {
        id: refreshed.id,
        order: refreshed.order,
        needle,
        matchStart,
        matchLength: needle.length,
        messageHeight: refreshed.element.getBoundingClientRect().height
      };
    });
    assert.ok(
      searchFixture.messageHeight > 520 * 3,
      "search fixture message must be much taller than the正文 viewport"
    );

    await setCurrentConversationQuery(page, searchFixture.needle);
    await page.waitForFunction((id) => {
      const root = globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow;
      return root.querySelectorAll(".cn-result").length === 1 &&
        root.querySelector(".cn-result")?.dataset.messageId === id;
    }, searchFixture.id);

    const resultMetadata = await page.evaluate((id) => {
      const button = globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow
        .querySelector(`.cn-result[data-message-id="${id}"]`);
      return {
        matchStart: button?.dataset.matchStart,
        matchLength: button?.dataset.matchLength
      };
    }, searchFixture.id);
    assert.equal(
      Number(resultMetadata.matchStart),
      searchFixture.matchStart,
      "current-search result exposes the first exact match start"
    );
    assert.equal(
      Number(resultMetadata.matchLength),
      searchFixture.matchLength,
      "current-search result exposes the first exact match length"
    );

    await shadowClick(page, `.cn-result[data-message-id="${searchFixture.id}"]`);
    await page.waitForFunction(
      ({ id, matchStart, matchLength }) => {
        const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
        const message = instance.scanner.state.messages.find((item) => item.id === id);
        if (!message?.element?.isConnected || !message.contentElement) return false;
        const textNode = message.contentElement.firstChild;
        if (!(textNode instanceof Text)) return false;
        const range = document.createRange();
        range.setStart(textNode, matchStart);
        range.setEnd(textNode, matchStart + matchLength);
        const rangeRect = range.getBoundingClientRect();
        const cssHit = globalThis.CSS?.highlights?.get("chat-navigator-search-hit");
        const cssHitMatches = cssHit
          ? [...cssHit].some((highlightRange) => highlightRange.toString() === range.toString())
          : false;
        const activeUi = [...instance.ui.shadow.querySelectorAll("[data-message-id].is-active")]
          .some((element) => element.dataset.messageId === id);
        const highlighted = (globalThis.__NAVIGATION_HIGHLIGHTS__ || [])
          .some((entry) => entry.messageId === id);
        return (
          rangeRect.bottom > 0 &&
          rangeRect.top < globalThis.innerHeight &&
          instance.scanner.activeMessageId === id &&
          instance.ui.activeMessageId === id &&
          activeUi &&
          cssHitMatches &&
          highlighted
        );
      },
      searchFixture
    );
    await page.waitForTimeout(220);

    const resolved = await page.evaluate(({ id, matchStart, matchLength }) => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const message = instance.scanner.state.messages.find((item) => item.id === id);
      const textNode = message.contentElement.firstChild;
      const range = document.createRange();
      range.setStart(textNode, matchStart);
      range.setEnd(textNode, matchStart + matchLength);
      const rangeRect = range.getBoundingClientRect();
      const messageRect = message.element.getBoundingClientRect();
      const cssHit = globalThis.CSS?.highlights?.get("chat-navigator-search-hit");
      return {
        rangeText: range.toString(),
        rangeTop: rangeRect.top,
        rangeBottom: rangeRect.bottom,
        rangeVisible: rangeRect.bottom > 0 && rangeRect.top < globalThis.innerHeight,
        messageTop: messageRect.top,
        messageBottom: messageRect.bottom,
        scannerActive: instance.scanner.activeMessageId,
        uiActive: instance.ui.activeMessageId,
        resultActive: Boolean(instance.ui.shadow.querySelector(
          `.cn-result.is-active[data-message-id="${id}"]`
        )),
        cssHighlightTexts: cssHit ? [...cssHit].map((highlightRange) => highlightRange.toString()) : [],
        highlightCount: (globalThis.__NAVIGATION_HIGHLIGHTS__ || [])
          .filter((entry) => entry.messageId === id).length
      };
    }, searchFixture);

    assert.equal(resolved.rangeText, searchFixture.needle, "resolved DOM Range is the query hit");
    assert.equal(resolved.rangeVisible, true, "matched text range enters正文 viewport");
    assert.equal(resolved.scannerActive, searchFixture.id);
    assert.equal(resolved.uiActive, searchFixture.id);
    assert.equal(resolved.resultActive, true, "clicked current-search result receives is-active");
    assert.ok(
      resolved.cssHighlightTexts.includes(searchFixture.needle),
      "named CSS Highlight marks the exact matched text range"
    );
    assert.ok(resolved.highlightCount > 0, "long-search target receives navigation highlight");
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

async function runVirtualClickContract(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(14000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
    await page.goto(fixtureUrl("fixture-chatgpt-virtualized.html"), {
      waitUntil: "domcontentloaded"
    });
    await page.waitForFunction(() =>
      globalThis.__CHAT_NAVIGATOR_INSTANCE__?.scanner?.state?.messages?.length === 6 &&
      globalThis.__VIRTUAL_CHAT__);
    await installHighlightProbe(page);

    const accumulated = await accumulateVirtualConversation(page);
    assert.equal(accumulated.messages, 30);
    assert.equal(accumulated.turns, 15);
    assert.deepEqual(accumulated.orders, Array.from({ length: 30 }, (_, index) => index));
    await page.waitForFunction(() =>
      globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow
        .querySelector("[data-count='messages']")?.textContent === "30");

    // 1. A turn header must jump from the bottom window to its far-away user message.
    const turnTarget = await getMessageTarget(page, 0);
    await resetVirtualTo(page, 29);
    const beforeTurnJump = await page.evaluate(() => globalThis.__VIRTUAL_CHAT__.scroller.scrollTop);
    await shadowClick(page, `.cn-turn-jump[data-message-id="${turnTarget.id}"]`);
    const turnResult = await waitForNavigation(page, turnTarget, {
      virtual: true,
      label: "virtual turn click"
    });
    assert.ok(turnResult.scrollTop < beforeTurnJump, "virtual turn click changes正文 scroll position");

    // 2. Expanding a turn and clicking its concrete assistant message must use that exact row.
    const concreteTarget = await getMessageTarget(page, 29);
    await resetVirtualTo(page, 0);
    await shadowClick(page, `[data-turn-toggle="${concreteTarget.turnId}"]`);
    await page.waitForFunction((id) =>
      Boolean(globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow
        .querySelector(`.cn-message-jump[data-message-id="${id}"]`)), concreteTarget.id);
    const beforeConcreteJump = await page.evaluate(() => globalThis.__VIRTUAL_CHAT__.scroller.scrollTop);
    await shadowClick(page, `.cn-message-jump[data-message-id="${concreteTarget.id}"]`);
    const concreteResult = await waitForNavigation(page, concreteTarget, {
      virtual: true,
      label: "virtual concrete-message click"
    });
    assert.ok(
      concreteResult.scrollTop > beforeConcreteJump,
      "concrete-message click changes正文 scroll position"
    );

    // 3. A current-conversation search result must jump to the exact retained message.
    const searchTarget = await getMessageTarget(page, 14);
    await resetVirtualTo(page, 29);
    await setCurrentConversationQuery(page, "Virtual route-a message 15");
    await page.waitForFunction((id) => {
      const root = globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow;
      return root.querySelectorAll(".cn-result").length === 1 &&
        root.querySelector(".cn-result")?.dataset.messageId === id;
    }, searchTarget.id);
    const beforeSearchJump = await page.evaluate(() => globalThis.__VIRTUAL_CHAT__.scroller.scrollTop);
    await shadowClick(page, `.cn-result[data-message-id="${searchTarget.id}"]`);
    const searchResult = await waitForNavigation(page, searchTarget, {
      virtual: true,
      label: "virtual current-search click"
    });
    assert.ok(searchResult.scrollTop < beforeSearchJump, "search click changes正文 scroll position");

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

async function runClickNavigationContract(browser) {
  await runLongSearchClickContract(browser);
  await runVirtualClickContract(browser);
}

module.exports = {
  runClickNavigationContract,
  runLongSearchClickContract,
  runVirtualClickContract
};

if (require.main === module) {
  (async () => {
    let browser;
    try {
      browser = await chromium.launch({ executablePath: edgePath, headless: true });
      await runClickNavigationContract(browser);
      console.log(
        "Click navigation test passed: turn, concrete message, and current-search clicks scroll, activate, and highlight exact virtual targets."
      );
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      await browser?.close();
    }
  })().catch((error) => {
    console.error("Click navigation cleanup failed:", error);
    process.exit(1);
  });
}
