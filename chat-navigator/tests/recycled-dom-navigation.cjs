const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("playwright");

const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const TOTAL_MESSAGES = 30;
const WINDOW_SIZE = 6;
const NATIVE_DUPLICATE_BODY =
  "Same-role duplicate text whose native message ID must remain authoritative.";
const ANONYMOUS_DUPLICATE_BODY =
  "Same-role anonymous duplicate text with no native message identity.";

function expectedBody(index) {
  if (index === 8 || index === 18) return NATIVE_DUPLICATE_BODY;
  if (index === 10 || index === 12) return ANONYMOUS_DUPLICATE_BODY;
  return `Recycled pool message ${String(index + 1).padStart(2, "0")} has exact body token POOL-BODY-${index + 1}.`;
}

function expectedHint(index) {
  return index === 10 || index === 12 ? "" : `pool-message-${index + 1}`;
}

async function instrumentNavigationResult(page) {
  await page.evaluate(() => {
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    const originalNavigate = scanner.navigateToMessage.bind(scanner);
    scanner.navigateToMessage = async (messageId, options) => {
      const result = await originalNavigate(messageId, options);
      globalThis.__RECYCLED_LAST_NAVIGATION__ = {
        messageId,
        result,
        completedAt: performance.now()
      };
      return result;
    };
  });
}

async function resetAndScan(page, index) {
  await page.evaluate((targetIndex) => {
    const virtual = globalThis.__RECYCLED_POOL_CHAT__;
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    virtual.scrollToIndex(targetIndex);
    scanner.scan({ force: true, retainMissing: true, loadedOnly: false });
  }, index);
  await page.waitForTimeout(35);
}

async function clickDirectoryTarget(page, messageId) {
  await page.evaluate((id) => {
    globalThis.__RECYCLED_LAST_NAVIGATION__ = null;
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const root = document.getElementById("chat-navigator-extension-root")?.shadowRoot ||
      instance.ui.shadow;
    const target = root.querySelector(`.cn-turn-jump[data-message-id="${id}"]`);
    if (!target) throw new Error(`Missing recycled-pool directory target: ${id}`);
    target.click();
  }, messageId);
}

async function waitForNavigationResult(page, messageId) {
  await page.waitForFunction(
    (id) => globalThis.__RECYCLED_LAST_NAVIGATION__?.messageId === id,
    messageId
  );
  return page.evaluate(() => ({ ...globalThis.__RECYCLED_LAST_NAVIGATION__ }));
}

async function getStrictTargetSnapshot(page, target) {
  return page.evaluate(({ id, index, hint, body }) => {
    const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
    const scanner = instance.scanner;
    const root = document.getElementById("chat-navigator-extension-root")?.shadowRoot ||
      instance.ui.shadow;
    const catalogMessage = scanner.state.messages.find((message) => message.id === id);
    const liveMessage = scanner.liveMessagesById.get(id);
    const element = liveMessage?.element;
    const content = liveMessage?.contentElement;
    const viewport = globalThis.__RECYCLED_POOL_CHAT__.scroller.getBoundingClientRect();
    const rect = content?.getBoundingClientRect?.() || element?.getBoundingClientRect?.();
    const liveIds = new Set(scanner.liveMessagesById.keys());
    const foreignConnectedCatalog = scanner.state.messages
      .filter(
        (message) =>
          !liveIds.has(message.id) &&
          message.element instanceof Element &&
          message.element.isConnected
      )
      .map((message) => ({
        id: message.id,
        virtualIndex: Number(message.element.dataset.virtualIndex)
      }));
    const ownerMismatches = [...scanner.liveMessagesById.entries()]
      .filter(
        ([messageId, message]) =>
          !message.element?.isConnected ||
          scanner.liveElementOwners.get(message.element) !== messageId
      )
      .map(([messageId]) => messageId);
    const activeDirectoryItems = [...root.querySelectorAll("[data-message-id].is-active")].map(
      (node) => node.dataset.messageId
    );
    const maxScrollTop = Math.max(
      0,
      globalThis.__RECYCLED_POOL_CHAT__.scroller.scrollHeight -
        globalThis.__RECYCLED_POOL_CHAT__.scroller.clientHeight
    );
    const scrollTop = globalThis.__RECYCLED_POOL_CHAT__.scroller.scrollTop;
    const topOffset = rect ? rect.top - viewport.top : Infinity;
    const desiredTopOffset = Math.min(96, Math.max(64, viewport.height * 0.14));

    return {
      expected: { id, index, hint, body },
      activeMessageId: scanner.activeMessageId,
      catalogId: catalogMessage?.id || "",
      catalogOrder: catalogMessage?.order,
      catalogElementIsLiveElement: catalogMessage?.element === element,
      liveId: liveMessage?.id || "",
      liveOrder: liveMessage?.order,
      identityHint: liveMessage?.identityHint || "",
      text: liveMessage?.text || "",
      connected: Boolean(element?.isConnected),
      virtualIndex: Number(element?.dataset.virtualIndex),
      nativeMessageId: element?.dataset.messageId || "",
      nativeTurnId: element?.dataset.turnId || "",
      innerMessageId:
        element?.querySelector("[data-message-author-role]")?.dataset.messageId || "",
      owner: element ? scanner.liveElementOwners.get(element) || "" : "",
      visible: Boolean(rect && rect.bottom > viewport.top && rect.top < viewport.bottom),
      aligned:
        Boolean(rect) &&
        (Math.abs(topOffset - desiredTopOffset) <= 32 ||
          scrollTop <= 2 ||
          scrollTop >= maxScrollTop - 2),
      liveCount: scanner.liveMessagesById.size,
      renderedIndices: [...globalThis.__RECYCLED_POOL_CHAT__.renderedIndices],
      foreignConnectedCatalog,
      ownerMismatches,
      activeDirectoryItems
    };
  }, target);
}

async function assertSuccessfulExactNavigation(page, target, label) {
  const resetIndex = target.index >= 24 ? 0 : TOTAL_MESSAGES - 1;
  await resetAndScan(page, resetIndex);

  const disconnectedBeforeClick = await page.evaluate((id) => {
    const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
    const message = scanner.state.messages.find((item) => item.id === id);
    return {
      live: scanner.liveMessagesById.has(id),
      catalogElementConnected: Boolean(message?.element?.isConnected)
    };
  }, target.id);
  assert.deepEqual(
    disconnectedBeforeClick,
    { live: false, catalogElementConnected: false },
    `${label}: remote target must not borrow a currently connected recycled node before click`
  );

  await clickDirectoryTarget(page, target.id);
  const navigation = await waitForNavigationResult(page, target.id);
  assert.equal(navigation.result, true, `${label}: scanner reports a confirmed navigation`);

  await page.waitForFunction(
    ({ id, index, hint, body }) => {
      const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
      const message = scanner.liveMessagesById.get(id);
      return Boolean(
        scanner.activeMessageId === id &&
        message?.element?.isConnected &&
        scanner.liveElementOwners.get(message.element) === id &&
        Number(message.element.dataset.virtualIndex) === index &&
        (message.identityHint || "") === hint &&
        message.text === body
      );
    },
    target
  );

  const snapshot = await getStrictTargetSnapshot(page, target);
  assert.equal(snapshot.activeMessageId, target.id, `${label}: active ID is exact`);
  assert.equal(snapshot.catalogId, target.id, `${label}: catalog ID is stable`);
  assert.equal(snapshot.catalogOrder, target.index, `${label}: catalog order is stable`);
  assert.equal(snapshot.liveId, target.id, `${label}: only the target live ID resolves`);
  assert.equal(snapshot.liveOrder, target.index, `${label}: live order is exact`);
  assert.equal(snapshot.identityHint, target.hint, `${label}: native identity is exact`);
  assert.equal(snapshot.text, target.body, `${label}: target body is exact`);
  assert.equal(snapshot.connected, true, `${label}: target body is mounted`);
  assert.equal(snapshot.virtualIndex, target.index, `${label}: virtual index is exact`);
  assert.equal(
    snapshot.nativeMessageId,
    `pool-message-${target.index + 1}`,
    `${label}: current native message ID is exact`
  );
  assert.equal(
    snapshot.nativeTurnId,
    `pool-turn-${target.index + 1}`,
    `${label}: current native turn ID is exact`
  );
  assert.equal(
    snapshot.innerMessageId,
    `pool-inner-message-${target.index + 1}`,
    `${label}: nested native message ID is exact`
  );
  assert.equal(snapshot.owner, target.id, `${label}: live element owner is exact`);
  assert.equal(snapshot.catalogElementIsLiveElement, true, `${label}: catalog rebinds to live target`);
  assert.equal(snapshot.visible, true, `${label}: exact target is visible`);
  assert.equal(snapshot.aligned, true, `${label}: exact target is aligned or at a legal boundary`);
  assert.equal(snapshot.liveCount, WINDOW_SIZE, `${label}: only the current pool window is live`);
  assert.deepEqual(snapshot.foreignConnectedCatalog, [], `${label}: retained IDs cannot borrow pool nodes`);
  assert.deepEqual(snapshot.ownerMismatches, [], `${label}: every pool node has one current owner`);
  assert.ok(snapshot.activeDirectoryItems.includes(target.id), `${label}: exact directory item is active`);
}

async function assertUnavailableDoesNotActivate(page, target, label, expectedDecoyIndex = null) {
  await resetAndScan(page, TOTAL_MESSAGES - 1);
  await page.evaluate((index) => {
    globalThis.__RECYCLED_POOL_CHAT__.setIndexBlocked(index, true);
  }, target.index);

  await clickDirectoryTarget(page, target.id);
  const navigation = await waitForNavigationResult(page, target.id);
  const snapshot = await page.evaluate(
    ({ id, blockedIndex, decoyIndex }) => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      const scanner = instance.scanner;
      const root = document.getElementById("chat-navigator-extension-root")?.shadowRoot ||
        instance.ui.shadow;
      const live = scanner.liveMessagesById.get(id);
      const connectedPool = globalThis.__RECYCLED_POOL_CHAT__.poolNodes.map((element) => ({
        index: Number(element.dataset.virtualIndex),
        owner: scanner.liveElementOwners.get(element) || "",
        blocked: Number(element.dataset.blockedVirtualIndex) === blockedIndex
      }));
      return {
        activeMessageId: scanner.activeMessageId,
        targetIsLive: scanner.liveMessagesById.has(id),
        targetLiveVirtualIndex: Number(live?.element?.dataset.virtualIndex),
        targetElementConnected: Boolean(live?.element?.isConnected),
        targetDirectoryActive: Boolean(
          root.querySelector(`.cn-turn-jump[data-message-id="${id}"].is-active`)
        ),
        status: root.querySelector(".cn-status")?.textContent || "",
        connectedPool,
        decoyOwnedAsTarget: connectedPool.some(
          (item) => item.index === decoyIndex && item.owner === id
        )
      };
    },
    { id: target.id, blockedIndex: target.index, decoyIndex: expectedDecoyIndex }
  );

  assert.equal(navigation.result, false, `${label}: an unmounted target must report failure`);
  assert.notEqual(snapshot.activeMessageId, target.id, `${label}: failure must not set active ID`);
  assert.equal(snapshot.targetIsLive, false, `${label}: unavailable target has no live lookup`);
  assert.equal(snapshot.targetElementConnected, false, `${label}: unavailable target has no live element`);
  assert.equal(snapshot.targetDirectoryActive, false, `${label}: failure must not only highlight the directory`);
  assert.match(snapshot.status, /未能定位/, `${label}: UI exposes the failed navigation`);
  assert.equal(snapshot.decoyOwnedAsTarget, false, `${label}: a duplicate decoy cannot own the target ID`);
  assert.ok(
    snapshot.connectedPool.some((item) => item.blocked),
    `${label}: the connected blocked pool slot exercised the recycled-node trap`
  );

  await page.evaluate((index) => {
    globalThis.__RECYCLED_POOL_CHAT__.setIndexBlocked(index, false);
    globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner.scan({
      force: true,
      retainMissing: true,
      loadedOnly: false
    });
  }, target.index);
}

async function runRecycledDomNavigationContract(browser) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  try {
    const fixtureUrl = pathToFileURL(
      path.join(__dirname, "fixture-chatgpt-recycled-pool.html")
    ).href;
    await page.goto(fixtureUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => {
      const instance = globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      return Boolean(
        globalThis.__RECYCLED_POOL_CHAT__ &&
        instance?.scanner?.state?.messages?.length === 6 &&
        instance?.ui?.shadow?.querySelector("[data-count='messages']")?.textContent === "6"
      );
    });
    await instrumentNavigationResult(page);

    const accumulated = await page.evaluate(() => {
      const virtual = globalThis.__RECYCLED_POOL_CHAT__;
      const scanner = globalThis.__CHAT_NAVIGATOR_INSTANCE__.scanner;
      scanner.setRetainMissing(true);
      // Index 12 keeps 10 and 12 in one overlapping window first, so both
      // anonymous duplicate occurrences receive independent catalog locators.
      for (const index of [4, 10, 12, 16, 22, 29]) {
        virtual.scrollToIndex(index);
        scanner.scan({ force: true, retainMissing: true, loadedOnly: false });
      }
      virtual.scrollToIndex(29);
      scanner.scan({ force: true, retainMissing: true, loadedOnly: false });
      const messages = scanner.state.messages;
      const liveIds = new Set(scanner.liveMessagesById.keys());
      return {
        count: messages.length,
        poolNodeCount: virtual.poolNodes.length,
        layerChildCount: virtual.poolNodes[0].parentElement.childElementCount,
        poolSerials: [...virtual.poolSerials],
        catalog: messages.map((message) => ({
          id: message.id,
          order: message.order,
          role: message.role,
          hint: message.identityHint || "",
          text: message.text,
          connected: Boolean(message.element?.isConnected),
          live: liveIds.has(message.id)
        })),
        liveEntries: [...scanner.liveMessagesById.entries()].map(([id, message]) => ({
          id,
          index: Number(message.element.dataset.virtualIndex),
          owner: scanner.liveElementOwners.get(message.element) || ""
        })),
        targets: [0, 4, 8, 10, 12, 18, 20, 28].map((index) => ({
          id: messages[index]?.id || "",
          index,
          hint: messages[index]?.identityHint || "",
          body: messages[index]?.text || ""
        }))
      };
    });

    assert.equal(accumulated.poolNodeCount, WINDOW_SIZE, "fixture owns exactly six pool nodes");
    assert.equal(accumulated.layerChildCount, WINDOW_SIZE, "pool nodes are never replaced or appended");
    assert.deepEqual(
      accumulated.poolSerials,
      Array.from({ length: WINDOW_SIZE }, (_, index) => `fixed-pool-node-${index}`),
      "the same six creation identities survive all discovery scrolls"
    );
    assert.equal(
      accumulated.count,
      TOTAL_MESSAGES,
      "recycled discovery must retain both equal-body messages when their native IDs differ"
    );
    assert.deepEqual(
      accumulated.catalog.map((message) => message.order),
      Array.from({ length: TOTAL_MESSAGES }, (_, index) => index),
      "recycled catalog stays globally ordered"
    );
    assert.deepEqual(
      accumulated.liveEntries.map((entry) => entry.index),
      [24, 25, 26, 27, 28, 29],
      "only the current six recycled identities are live"
    );
    assert.equal(
      accumulated.liveEntries.every((entry) => entry.owner === entry.id),
      true,
      "each currently live recycled element has exactly one current ID owner"
    );
    assert.equal(
      accumulated.catalog.filter((message) => message.connected).length,
      WINDOW_SIZE,
      "retained offscreen catalog messages do not keep connected pool references"
    );
    assert.equal(
      accumulated.catalog.filter((message) => message.live).length,
      WINDOW_SIZE,
      "live lookup contains only the current virtual window"
    );

    for (const target of accumulated.targets) {
      assert.ok(target.id, `catalog target ${target.index} has an ID`);
      assert.equal(target.hint, expectedHint(target.index), `target ${target.index} hint contract`);
      assert.equal(target.body, expectedBody(target.index), `target ${target.index} body contract`);
    }

    const nativeDuplicateA = accumulated.targets.find((target) => target.index === 8);
    const nativeDuplicateB = accumulated.targets.find((target) => target.index === 18);
    assert.equal(nativeDuplicateA.body, nativeDuplicateB.body, "native-ID duplicate bodies are equal");
    assert.notEqual(nativeDuplicateA.hint, nativeDuplicateB.hint, "native hints distinguish equal bodies");
    assert.notEqual(nativeDuplicateA.id, nativeDuplicateB.id, "catalog IDs distinguish equal bodies");

    for (const target of [
      accumulated.targets.find((item) => item.index === 0),
      nativeDuplicateA,
      nativeDuplicateB,
      accumulated.targets.find((item) => item.index === 20),
      accumulated.targets.find((item) => item.index === 28)
    ]) {
      await assertSuccessfulExactNavigation(
        page,
        target,
        `recycled target ${target.index + 1}`
      );
    }

    await assertUnavailableDoesNotActivate(
      page,
      accumulated.targets.find((item) => item.index === 4),
      "unique unavailable recycled target"
    );

    const anonymousTarget = accumulated.targets.find((item) => item.index === 10);
    const anonymousDecoy = accumulated.targets.find((item) => item.index === 12);
    assert.equal(anonymousTarget.body, anonymousDecoy.body, "anonymous duplicate bodies are equal");
    assert.equal(anonymousTarget.hint, "", "anonymous target has no native identity");
    assert.equal(anonymousDecoy.hint, "", "anonymous decoy has no native identity");
    assert.notEqual(
      anonymousTarget.id,
      anonymousDecoy.id,
      "anonymous duplicate occurrences keep independent catalog IDs"
    );
    await assertUnavailableDoesNotActivate(
      page,
      anonymousTarget,
      "anonymous duplicate recycled target",
      anonymousDecoy.index
    );

    const finalPoolContract = await page.evaluate(() => ({
      childCount: globalThis.__RECYCLED_POOL_CHAT__.poolNodes[0].parentElement.childElementCount,
      serials: [...globalThis.__RECYCLED_POOL_CHAT__.poolSerials],
      everyRenderReusedSameSerials: globalThis.__RECYCLED_POOL_CHAT__.renderLog.every(
        (entry) =>
          JSON.stringify(entry.serials) ===
          JSON.stringify(globalThis.__RECYCLED_POOL_CHAT__.poolSerials)
      )
    }));
    assert.equal(finalPoolContract.childCount, WINDOW_SIZE);
    assert.deepEqual(finalPoolContract.serials, accumulated.poolSerials);
    assert.equal(finalPoolContract.everyRenderReusedSameSerials, true);
    assert.deepEqual(pageErrors, []);
  } finally {
    await page.close();
  }
}

module.exports = { runRecycledDomNavigationContract };

if (require.main === module) {
  (async () => {
    let browser;
    try {
      browser = await chromium.launch({ executablePath: edgePath, headless: true });
      await runRecycledDomNavigationContract(browser);
      console.log(
        "Recycled DOM navigation test passed: exact live identity wins and unavailable duplicates never become active."
      );
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    } finally {
      await browser?.close();
    }
  })().catch((error) => {
    console.error("Recycled DOM navigation cleanup failed:", error);
    process.exit(1);
  });
}
