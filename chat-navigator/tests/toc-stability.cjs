const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";

function range(length, start = 0) {
  return Array.from({ length }, (_, index) => start + index);
}

function assertSubset(previous, current, label) {
  const currentIds = new Set(current);
  assert.equal(
    previous.every((id) => currentIds.has(id)),
    true,
    `${label}: previously discovered message IDs must not disappear`
  );
}

async function getTocSnapshot(page) {
  return page.evaluate(() => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const host = document.getElementById("chat-navigator-extension-root");
    const root = host?.shadowRoot || instance?.ui?.shadow;
    const messages = instance?.scanner?.state?.messages || [];
    return {
      conversationKey: instance?.scanner?.state?.conversationKey || "",
      loadedOnly: instance?.scanner?.state?.loadedOnly,
      retained: Boolean(instance?.scanner?.retainMissing),
      messageCount: messages.length,
      messageCounter: Number(root?.querySelector("[data-count='messages']")?.textContent || 0),
      turnCounter: Number(root?.querySelector("[data-count='turns']")?.textContent || 0),
      messageIds: messages.map((message) => message.id),
      virtualIndices: messages.map((message) => {
        const match = String(message.identityHint || "").match(/(?:message|turn)-(\d+)$/);
        return match ? Number(match[1]) - 1 : NaN;
      }),
      virtualConversations: messages.map((message) => {
        const match = String(message.identityHint || "").match(/^virtual-([^-]+-[^-]+)-/);
        return match?.[1] || "";
      }),
      outlineIds: [...(root?.querySelectorAll(".cn-turn-jump") || [])].map(
        (element) => element.dataset.messageId
      ),
      outlineNumbers: [...(root?.querySelectorAll(".cn-turn-number") || [])].map(
        (element) => element.textContent
      )
    };
  });
}

async function scrollAndScan(page, index) {
  await page.evaluate((targetIndex) => {
    const virtual = globalThis.__VIRTUAL_CHAT__;
    virtual.scrollToIndex(targetIndex);
    globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.scan({ force: true });
  }, index);
  await page.waitForTimeout(30);
  return getTocSnapshot(page);
}

async function runTocStabilityContract(browser) {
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
      const root = instance?.ui?.shadow;
      return (
        globalThis.__VIRTUAL_CHAT__ &&
        instance?.scanner?.state?.messages?.length === 6 &&
        root?.querySelector("[data-count='messages']")?.textContent === "6"
      );
    });

    // Each target mounts the next non-overlapping six-message window. A normal
    // foreground scan must retain every message already seen in this route.
    const discoveryTargets = [4, 10, 16, 22, 29];
    let previous = await getTocSnapshot(page);
    assert.deepEqual(previous.virtualIndices, range(6));
    assert.equal(previous.conversationKey, "chatgpt:virtual:route-a");

    for (let step = 0; step < discoveryTargets.length; step += 1) {
      const snapshot = await scrollAndScan(page, discoveryTargets[step]);
      const expectedCount = (step + 1) * 6;
      assertSubset(previous.messageIds, snapshot.messageIds, `discovery step ${step + 1}`);
      assert.equal(snapshot.messageCount, expectedCount, `discovery step ${step + 1} state count`);
      assert.equal(snapshot.messageCounter, expectedCount, `discovery step ${step + 1} UI count`);
      assert.deepEqual(
        snapshot.virtualIndices,
        range(expectedCount),
        `discovery step ${step + 1} keeps global chronological order`
      );
      previous = snapshot;
    }

    const returnToTop = await scrollAndScan(page, 4);
    assert.deepEqual(returnToTop.messageIds, previous.messageIds, "scrolling back does not shrink the TOC");
    assert.deepEqual(returnToTop.virtualIndices, range(30));
    assert.equal(returnToTop.messageCounter, 30);
    assert.equal(returnToTop.turnCounter, 15);

    // Route B begins at the bottom. The popstate route check must synchronously
    // discard route A's retained 30-message directory before scanning route B.
    const routeReset = await page.evaluate(() => {
      globalThis.__VIRTUAL_CHAT__.switchConversation("route-b", 29);
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const root = instance.ui.shadow;
      return {
        stateCount: instance.scanner.state.messages.length,
        uiCount: Number(root.querySelector("[data-count='messages']")?.textContent || 0),
        conversationKey: instance.scanner.state.conversationKey
      };
    });
    assert.equal(routeReset.stateCount, 0, "route switch immediately clears scanner state");
    assert.equal(routeReset.uiCount, 0, "route switch immediately clears the visible directory");

    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return (
        instance.scanner.state.conversationKey === "chatgpt:virtual:route-b" &&
        instance.scanner.state.messages.length === 6
      );
    });
    const newRoute = await getTocSnapshot(page);
    assert.deepEqual(newRoute.virtualIndices, range(6, 24));
    assert.equal(newRoute.messageCounter, 6);
    assert.equal(newRoute.messageIds.some((id) => id.includes("route-a")), false);
    assert.equal(newRoute.virtualConversations.every((key) => key === "route-b"), true);

    const historyResult = await page.evaluate(async () => {
      const result = await globalThis.__CHAT_NAVIGATOR_INSTANCE__.historyLoader.start({
        timeoutMs: 10000,
        maxSteps: 80,
        settleQuietMs: 20,
        settleMaxMs: 80,
        topStableRounds: 2,
        stepRatio: 0.9,
        minStepPx: 450
      });
      return { status: result.status, reason: result.reason };
    });
    assert.deepEqual(historyResult, { status: "complete", reason: "top-reached" });

    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return (
        instance.scanner.state.messages.length === 30 &&
        instance.ui.shadow.querySelector("[data-count='messages']")?.textContent === "30"
      );
    });
    const complete = await getTocSnapshot(page);
    assert.equal(complete.loadedOnly, false, "complete history is marked complete");
    assert.deepEqual(complete.virtualIndices, range(30), "complete history is chronological");
    assert.equal(complete.turnCounter, 15);
    assert.equal(complete.outlineIds.length, 15);
    assert.deepEqual(
      complete.outlineNumbers,
      range(15, 1).map((number) => String(number).padStart(2, "0"))
    );

    // Once complete, arbitrary viewport changes must leave both scanner state
    // and the rendered directory byte-for-byte stable.
    for (const target of [29, 4, 16, 10, 22, 0, 29]) {
      const snapshot = await scrollAndScan(page, target);
      assert.equal(snapshot.messageCount, 30, `post-index scroll ${target} keeps all messages`);
      assert.equal(snapshot.messageCounter, 30, `post-index scroll ${target} keeps UI count`);
      assert.equal(snapshot.turnCounter, 15, `post-index scroll ${target} keeps turn count`);
      assert.deepEqual(snapshot.messageIds, complete.messageIds, `post-index scroll ${target} keeps IDs/order`);
      assert.deepEqual(snapshot.virtualIndices, complete.virtualIndices, `post-index scroll ${target} keeps chronology`);
      assert.deepEqual(snapshot.outlineIds, complete.outlineIds, `post-index scroll ${target} keeps TOC order`);
    }

    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

module.exports = { runTocStabilityContract };

if (require.main === module) {
  (async () => {
    let browser;
    try {
      browser = await chromium.launch({ executablePath: edgePath, headless: true });
      await runTocStabilityContract(browser);
      console.log(
        "TOC stability test passed: discovery is monotonic, full history is stable, and route changes clear retained state."
      );
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      await browser?.close();
    }
  })().catch((error) => {
    console.error("TOC stability cleanup failed:", error);
    process.exit(1);
  });
}
