const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const ANCHOR_TOLERANCE_PX = 30;

function fixtureUrl(name) {
  return pathToFileURL(path.join(__dirname, name)).href;
}

async function shadowClick(page, selector) {
  await page.evaluate((value) => {
    const root = globalThis.__CHAT_NAVIGATOR_INSTANCE__?.ui?.shadow;
    const target = root?.querySelector(value);
    if (!target) throw new Error(`Missing nested navigation control: ${value}`);
    target.click();
  }, selector);
}

async function resetAwayFromTarget(page, messageId) {
  return page.evaluate((id) => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const nested = globalThis.__NESTED_CHAT__;
    const message = instance.scanner.state.messages.find((item) => item.id === id);
    if (!message?.contentElement) throw new Error(`Missing nested target message: ${id}`);

    const absoluteTargetTop =
      message.contentElement.getBoundingClientRect().top -
      nested.scroller.getBoundingClientRect().top +
      nested.scroller.scrollTop;
    const startingTop = absoluteTargetTop < nested.scroller.scrollHeight / 2
      ? nested.maxScrollTop
      : 0;
    nested.scroller.scrollTop = startingTop;
    nested.scroller.dispatchEvent(new Event("scroll"));
    document.scrollingElement.scrollTop = 0;
    nested.thread.scrollTop = 0;
    return {
      startingTop,
      absoluteTargetTop,
      documentTop: document.scrollingElement.scrollTop,
      threadTop: nested.thread.scrollTop
    };
  }, messageId);
}

async function waitForNavigationCompletion(page, messageId) {
  await page.waitForFunction((id) => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const activeUi = [...instance.ui.shadow.querySelectorAll("[data-message-id].is-active")]
      .some((item) => item.dataset.messageId === id);
    return (
      instance.scanner.activeMessageId === id &&
      instance.ui.activeMessageId === id &&
      activeUi
    );
  }, messageId);
  await page.waitForTimeout(260);
}

async function assertExactContentAnchor(page, target, before, label) {
  const resolved = await page.evaluate(({ id, role, number }) => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const nested = globalThis.__NESTED_CHAT__;
    const message = instance.scanner.state.messages.find((item) => item.id === id);
    const expectedContent = nested.content(role, number);
    const scrollerRect = nested.scroller.getBoundingClientRect();
    const contentRect = expectedContent.getBoundingClientRect();
    const anchorRect = message.element.getBoundingClientRect();
    const desiredTop = scrollerRect.top + nested.anchorOffset;
    const pointX = Math.min(contentRect.right - 2, Math.max(contentRect.left + 2, contentRect.left + 12));
    const pointY = Math.min(contentRect.bottom - 2, Math.max(contentRect.top + 2, desiredTop + 2));
    const hit = document.elementFromPoint(pointX, pointY);
    const activeUi = [...instance.ui.shadow.querySelectorAll("[data-message-id].is-active")]
      .some((item) => item.dataset.messageId === id);
    return {
      adapterScrollerId: instance.adapter?.getScrollContainer?.()?.id || "",
      messageContentIsExpected: message.contentElement === expectedContent,
      messageAnchorTag: message.element?.tagName || "",
      messageAnchorPair: message.element?.dataset?.pairIndex || "",
      contentConnected: Boolean(expectedContent?.isConnected),
      contentVisible:
        contentRect.bottom > scrollerRect.top + 44 &&
        contentRect.top < scrollerRect.bottom,
      contentTop: contentRect.top,
      desiredTop,
      topOffset: contentRect.top - scrollerRect.top,
      topError: Math.abs(contentRect.top - desiredTop),
      navigationAnchorTop: anchorRect.top,
      navigationAnchorHeight: anchorRect.height,
      actualScrollTop: nested.scroller.scrollTop,
      scrollBehavior: getComputedStyle(nested.scroller).scrollBehavior,
      inlineScrollBehavior: nested.scroller.style.scrollBehavior,
      maxScrollTop: nested.maxScrollTop,
      threadScrollTop: nested.thread.scrollTop,
      documentScrollTop: document.scrollingElement.scrollTop,
      scannerActive: instance.scanner.activeMessageId,
      uiActive: instance.ui.activeMessageId,
      activeUi,
      hitBelongsToContent: Boolean(hit && expectedContent.contains(hit))
    };
  }, target);

  assert.equal(resolved.adapterScrollerId, "conversation-scrollport", `${label}: real scroll container`);
  assert.equal(resolved.messageContentIsExpected, true, `${label}: scanner retains exact role content`);
  assert.equal(resolved.contentConnected, true, `${label}: exact content remains connected`);
  assert.equal(resolved.scannerActive, target.id, `${label}: scanner active target`);
  assert.equal(resolved.uiActive, target.id, `${label}: sidebar active target`);
  assert.equal(resolved.activeUi, true, `${label}: clicked item is visibly active`);
  assert.equal(resolved.documentScrollTop, 0, `${label}: document must not be scrolled`);
  assert.equal(resolved.threadScrollTop, 0, `${label}: #thread is not the scroll container`);
  assert.equal(resolved.scrollBehavior, "smooth", `${label}: host scroll behavior is restored`);
  assert.equal(resolved.inlineScrollBehavior, "", `${label}: navigation leaves no inline override`);
  assert.ok(
    Math.abs(resolved.actualScrollTop - before.startingTop) > 80,
    `${label}: the real nested scroll container must actually move`
  );
  assert.equal(resolved.contentVisible, true, `${label}: exact ${target.role} content is visible`);
  assert.ok(
    resolved.topError <= ANCHOR_TOLERANCE_PX,
    `${label}: exact ${target.role} content start must land at the ${
      72
    }px viewport anchor; got offset ${resolved.topOffset.toFixed(1)}px ` +
      `(navigation anchor top ${resolved.navigationAnchorTop.toFixed(1)}px, ` +
      `height ${resolved.navigationAnchorHeight.toFixed(1)}px)`
  );
  assert.equal(
    resolved.hitBelongsToContent,
    true,
    `${label}: content at the anchor must not be hidden by the sticky toolbar`
  );
  return resolved;
}

async function getTargets(page) {
  return page.evaluate(() => {
    const state = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.state;
    return state.turns.map((turn, index) => {
      const user = state.messages.find((message) => message.id === turn.userMessageId);
      const assistant = state.messages.find(
        (message) => message.id === turn.assistantMessageIds[0]
      );
      return {
        turnId: turn.id,
        number: index + 1,
        user: { id: user.id, role: "user", number: index + 1 },
        assistant: { id: assistant.id, role: "assistant", number: index + 1 },
        sharedOuterArticle:
          user.element?.closest("article") === assistant.element?.closest("article"),
        distinctMessageAnchors: user.element !== assistant.element,
        userContentKey: user.contentElement?.dataset?.navigationContent || "",
        assistantContentKey: assistant.contentElement?.dataset?.navigationContent || ""
      };
    });
  });
}

async function runNestedNavigationContract(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 760 } });
  page.setDefaultTimeout(10000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
    await page.goto(fixtureUrl("fixture-chatgpt-nested-scroll.html"), {
      waitUntil: "domcontentloaded"
    });
    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return (
        globalThis.__NESTED_CHAT__ &&
        instance?.scanner?.state?.messages?.length === 12 &&
        instance?.scanner?.state?.turns?.length === 6
      );
    });

    const fixtureContract = await page.evaluate(() => {
      const nested = globalThis.__NESTED_CHAT__;
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return {
        adapterScroller: instance.adapter.getScrollContainer()?.id || "",
        scrollerRange: nested.maxScrollTop,
        threadRange: nested.thread.scrollHeight - nested.thread.clientHeight,
        documentRange:
          document.scrollingElement.scrollHeight - document.scrollingElement.clientHeight,
        messageCount: instance.scanner.state.messages.length,
        turnCount: instance.scanner.state.turns.length,
        scrollBehavior: getComputedStyle(nested.scroller).scrollBehavior
      };
    });
    assert.equal(fixtureContract.adapterScroller, "conversation-scrollport");
    assert.ok(fixtureContract.scrollerRange > 3000, "fixture has a substantial nested scroll range");
    assert.equal(fixtureContract.threadRange, 0, "#thread itself is deliberately not scrollable");
    assert.equal(fixtureContract.documentRange, 0, "the page document is deliberately not scrollable");
    assert.equal(fixtureContract.scrollBehavior, "smooth", "fixture exercises host smooth scrolling");
    assert.deepEqual(
      { messages: fixtureContract.messageCount, turns: fixtureContract.turnCount },
      { messages: 12, turns: 6 }
    );

    const targets = await getTargets(page);
    assert.equal(targets.length, 6);
    assert.equal(
      targets.every((target) => target.sharedOuterArticle),
      true,
      "each realistic outer article intentionally contains both user and assistant roles"
    );
    assert.equal(
      targets.every((target) => target.distinctMessageAnchors),
      true,
      "the adapter must preserve distinct role-specific navigation anchors inside a shared article"
    );
    targets.forEach((target) => {
      assert.equal(target.userContentKey, `user-${target.number}`);
      assert.equal(target.assistantContentKey, `assistant-${target.number}`);
    });

    // Every top-level directory row must use the exact user content as its
    // scroll destination. Resetting to the opposite end prevents a stale
    // active class from making the test pass without real scrolling.
    for (const target of targets) {
      const before = await resetAwayFromTarget(page, target.user.id);
      await shadowClick(page, `.cn-turn-jump[data-message-id="${target.user.id}"]`);
      await waitForNavigationCompletion(page, target.user.id);
      await assertExactContentAnchor(
        page,
        target.user,
        before,
        `turn ${target.number} directory click`
      );
    }

    // Expanded assistant rows share their outer <article> with the user row,
    // so this specifically proves navigation is tied to the concrete role
    // content rather than merely centering that shared article.
    for (const target of targets) {
      await shadowClick(page, `[data-turn-toggle="${target.turnId}"]`);
      await page.waitForFunction((id) => Boolean(
        globalThis.__CHAT_NAVIGATOR_INSTANCE__.ui.shadow.querySelector(
          `.cn-message-jump[data-message-id="${id}"]`
        )
      ), target.assistant.id);
      const before = await resetAwayFromTarget(page, target.assistant.id);
      await shadowClick(page, `.cn-message-jump[data-message-id="${target.assistant.id}"]`);
      await waitForNavigationCompletion(page, target.assistant.id);
      await assertExactContentAnchor(
        page,
        target.assistant,
        before,
        `turn ${target.number} expanded AI click`
      );
    }

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

module.exports = { runNestedNavigationContract };

if (require.main === module) {
  (async () => {
    let browser;
    try {
      browser = await chromium.launch({ executablePath: edgePath, headless: true });
      await runNestedNavigationContract(browser);
      console.log(
        "Nested navigation test passed: all directory and expanded-AI clicks move the real scrollport and anchor exact role content."
      );
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      await browser?.close();
    }
  })().catch((error) => {
    console.error("Nested navigation cleanup failed:", error);
    process.exit(1);
  });
}
