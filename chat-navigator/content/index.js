(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  if (!namespace || globalThis.__CHAT_NAVIGATOR_INSTANCE__) return;
  const PENDING_NAVIGATION_KEY = "chatNavigatorPendingNavigationV1";
  const PENDING_NAVIGATION_MAX_AGE_MS = 2 * 60 * 1000;

  async function boot() {
    const adapter = namespace.adapters.find((candidate) => candidate.matches());
    if (!adapter || !document.documentElement) return;

    let scanner = null;
    let historyLoader = null;
    let routeGeneration = 0;
    let historyRunGeneration = 0;
    let navigationGeneration = 0;
    let latestState = null;
    let localIndexEnabled = false;
    const localIndex = namespace.LocalConversationIndex
      ? new namespace.LocalConversationIndex({
          onError: (error) => console.warn("[Chat Navigator] 本机索引操作失败", error)
        })
      : null;

    const serializeCurrentConversation = () => ({
      ...(latestState || {}),
      url: location.href,
      title: latestState?.conversationTitle || adapter.getConversationTitle(),
      platform: adapter.id,
      updatedAt: Date.now()
    });

    const refreshLocalIndexState = async () => {
      if (!localIndex) return;
      try {
        const stats = await localIndex.getStats();
        localIndexEnabled = Boolean(stats.enabled);
        ui.setLocalIndexState(stats);
      } catch (_error) {
        localIndexEnabled = false;
        ui.setLocalIndexState({ enabled: false, error: true });
      }
    };

    const scheduleLocalUpsert = namespace.utils.debounce(async () => {
      if (!localIndex || !localIndexEnabled || !latestState?.messages?.length) return;
      try {
        await localIndex.upsertConversation(serializeCurrentConversation());
        const stats = await localIndex.getStats();
        localIndexEnabled = Boolean(stats.enabled);
        ui.setLocalIndexState(stats);
      } catch (error) {
        console.warn("[Chat Navigator] 无法更新本机搜索索引", error);
      }
    }, 900);

    const navigateToMessage = async (messageId, navigation = {}) => {
      if (!scanner || !messageId) return false;
      const generation = ++navigationGeneration;
      let historyAttempted = false;
      const targetIsKnown = () =>
        scanner.state.messages.some((message) => message.id === messageId);
      const loadHistory = async () => {
        if (!historyLoader) return false;
        historyAttempted = true;
        historyRunGeneration = routeGeneration;
        ui.setTransientStatus("正在加载目标消息所在位置…", 0);
        await historyLoader.start();
        return generation === navigationGeneration;
      };

      if (historyLoader?.isRunning()) {
        const historyRun = historyLoader.start();
        if (targetIsKnown()) {
          historyLoader.cancel("navigation-started");
        } else {
          historyAttempted = true;
          ui.setTransientStatus("正在加载目标消息所在位置…", 0);
        }
        await historyRun;
        if (generation !== navigationGeneration) return false;
      }

      if (!targetIsKnown() && scanner.state.loadedOnly !== false) {
        const current = await loadHistory();
        if (!current) return false;
      }

      ui.setTransientStatus("正在定位目标消息…", 0);
      let found = targetIsKnown()
        ? await scanner.navigateToMessage(messageId, navigation)
        : false;
      if (generation !== navigationGeneration) return found;
      if (
        !found &&
        !historyAttempted &&
        scanner.state.loadedOnly !== false
      ) {
        const current = await loadHistory();
        if (!current) return false;
        found = targetIsKnown()
          ? await scanner.navigateToMessage(messageId, navigation)
          : false;
      }
      if (generation !== navigationGeneration) return found;
      ui.setTransientStatus(
        found ? "已定位到目标消息" : "未能定位该消息，请重新索引完整历史",
        found ? 1300 : 2800
      );
      return found;
    };

    const savePendingNavigation = async (pending) => {
      try {
        await chrome.storage.local.set({
          [PENDING_NAVIGATION_KEY]: {
            conversationKey: String(pending.conversationKey || "").slice(0, 1000),
            messageId: String(pending.messageId || "").slice(0, 512),
            matchStart: Number.isFinite(Number(pending.matchStart))
              ? Math.max(0, Math.trunc(Number(pending.matchStart)))
              : null,
            matchLength: Number.isFinite(Number(pending.matchLength))
              ? Math.max(1, Math.trunc(Number(pending.matchLength)))
              : 1,
            createdAt: Date.now()
          }
        });
        return true;
      } catch (_error) {
        return false;
      }
    };

    const clearPendingNavigation = async () => {
      try {
        if (typeof chrome.storage.local.remove === "function") {
          await chrome.storage.local.remove(PENDING_NAVIGATION_KEY);
        } else {
          await chrome.storage.local.set({ [PENDING_NAVIGATION_KEY]: null });
        }
      } catch (_error) {
        // A reloaded extension can make storage temporarily unavailable.
      }
    };

    const ui = new namespace.SidebarUI({
      platformId: adapter.id,
      platformLabel: adapter.label,
      onNavigate: navigateToMessage,
      onRescan: () => scanner?.scan({ force: true }),
      getDockTarget: () => {
        const root = adapter.getConversationRoot?.();
        return root?.closest?.("main") || document.querySelector("main") || root || null;
      },
      onHistoryStart: () => {
        if (historyLoader?.isRunning()) return historyLoader.getState();
        historyRunGeneration = routeGeneration;
        return historyLoader?.start();
      },
      onHistoryCancel: () => historyLoader?.cancel("user-cancelled"),
      onLocalIndexToggle: async (enabled) => {
        if (!localIndex) return false;
        if (!enabled) scheduleLocalUpsert.cancel();
        localIndexEnabled = enabled
          ? await localIndex.enable()
          : await localIndex.disable();
        await refreshLocalIndexState();
        if (localIndexEnabled) scheduleLocalUpsert();
        return localIndexEnabled;
      },
      onLocalIndexClear: async () => {
        if (!localIndex) return;
        scheduleLocalUpsert.cancel();
        await localIndex.clear();
        await refreshLocalIndexState();
      },
      onGlobalSearch: async (query, options) => {
        if (!localIndex || !localIndexEnabled) return [];
        return localIndex.search(query, options);
      },
      onOpenConversation: async ({
        conversationKey,
        url,
        messageId,
        matchStart,
        matchLength
      }) => {
        const navigation = { matchStart, matchLength };
        if (conversationKey && conversationKey === scanner?.state?.conversationKey) {
          return navigateToMessage(messageId, navigation);
        }
        try {
          const destination = new URL(url);
          const trustedHosts = new Set(["chatgpt.com", "chat.openai.com", "gemini.google.com"]);
          if (destination.protocol === "https:" && trustedHosts.has(destination.hostname)) {
            await savePendingNavigation({
              conversationKey,
              messageId,
              ...navigation
            });
            location.assign(destination.href);
          }
        } catch (_error) {
          // Ignore stale or malformed URLs retained in a local index entry.
        }
      }
    });
    await ui.mount();

    scanner = new namespace.ConversationScanner(adapter, {
      onState: (state) => {
        latestState = state;
        ui.updateState(state);
        if (state.status === "ready" && localIndexEnabled) scheduleLocalUpsert();
      },
      onActiveMessage: (messageId) => ui.setActiveMessage(messageId)
    });
    historyLoader = namespace.HistoryLoader
      ? new namespace.HistoryLoader(adapter, scanner)
      : null;
    const unsubscribeHistory = historyLoader?.subscribe((state) => {
      if (historyRunGeneration === routeGeneration) ui.setHistoryState(state);
    });
    scanner.start();
    refreshLocalIndexState();

    const resumePendingNavigation = async (attempt = 0) => {
      let pending = null;
      try {
        const stored = await chrome.storage.local.get(PENDING_NAVIGATION_KEY);
        pending = stored[PENDING_NAVIGATION_KEY];
      } catch (_error) {
        return;
      }
      if (!pending || typeof pending !== "object") return;
      if (
        !Number.isFinite(pending.createdAt) ||
        Date.now() - pending.createdAt > PENDING_NAVIGATION_MAX_AGE_MS
      ) {
        await clearPendingNavigation();
        return;
      }
      if (pending.conversationKey !== adapter.getConversationKey()) return;

      const found = await navigateToMessage(pending.messageId, {
        matchStart: pending.matchStart,
        matchLength: pending.matchLength
      });
      if (found) {
        await clearPendingNavigation();
      } else if (attempt < 2 && Date.now() - pending.createdAt <= PENDING_NAVIGATION_MAX_AGE_MS) {
        globalThis.setTimeout(() => resumePendingNavigation(attempt + 1), 700 * (attempt + 1));
      }
    };
    globalThis.setTimeout(resumePendingNavigation, 220);

    let lastConversationKey = adapter.getConversationKey();
    const handlePossibleRouteChange = () => {
      const nextConversationKey = adapter.getConversationKey();
      if (nextConversationKey === lastConversationKey) return;
      routeGeneration += 1;
      navigationGeneration += 1;
      historyLoader?.cancel("route-changed");
      lastConversationKey = nextConversationKey;
      ui.resetForRoute();
      scanner.resetForRoute();
    };
    const routeTimer = globalThis.setInterval(
      handlePossibleRouteChange,
      namespace.constants.ROUTE_CHECK_MS
    );
    globalThis.addEventListener("popstate", handlePossibleRouteChange);
    globalThis.addEventListener("hashchange", handlePossibleRouteChange);

    globalThis.__CHAT_NAVIGATOR_INSTANCE__ = {
      adapter,
      ui,
      scanner,
      historyLoader,
      localIndex,
      destroy() {
        globalThis.clearInterval(routeTimer);
        globalThis.removeEventListener("popstate", handlePossibleRouteChange);
        globalThis.removeEventListener("hashchange", handlePossibleRouteChange);
        historyLoader?.cancel("destroyed");
        unsubscribeHistory?.();
        scheduleLocalUpsert.cancel();
        scanner.destroy();
        ui.destroy();
        delete globalThis.__CHAT_NAVIGATOR_INSTANCE__;
      }
    };
  }

  boot().catch((error) => {
    console.warn("[Chat Navigator] 启动失败", error);
  });
})();
