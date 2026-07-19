(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  const { debounce, hashString, truncate } = namespace.utils;
  const { ROOT_ID, SCAN_DEBOUNCE_MS } = namespace.constants;
  const NAVIGATION_MAX_ATTEMPTS = 16;
  const NAVIGATION_SETTLE_QUIET_MS = 110;
  const NAVIGATION_SETTLE_MAX_MS = 720;

  class ConversationScanner {
    constructor(adapter, { onState, onActiveMessage } = {}) {
      this.adapter = adapter;
      this.onState = onState;
      this.onActiveMessage = onActiveMessage;
      this.observer = null;
      this.intersectionObserver = null;
      this.activeMessageId = null;
      this.lastSignature = "";
      // ChatGPT and Gemini virtualize long conversations. A message leaving the
      // DOM is not a deletion, so the per-conversation catalog must retain it.
      this.retainMissing = true;
      this.lastScanContext = null;
      this.messageElements = new Set();
      this.liveMessagesById = new Map();
      this.liveElementOwners = new Map();
      this.dirtyMessageElements = new Set();
      this.hasStructuralMutation = false;
      this.navigationController = null;
      this.navigationScrollOverrides = new Map();
      this.searchHighlightGeneration = 0;
      this.explicitNavigationLockUntil = 0;
      this.state = this.emptyState("boot");
      this.scheduleScan = debounce(() => {
        const dirtyElements = new Set(this.dirtyMessageElements);
        const structuralMutation = this.hasStructuralMutation;
        this.dirtyMessageElements.clear();
        this.hasStructuralMutation = false;
        this.scan({ dirtyElements, structuralMutation });
      }, SCAN_DEBOUNCE_MS);
    }

    emptyState(status = "scanning") {
      return {
        status,
        platform: this.adapter.id,
        platformLabel: this.adapter.label,
        conversationKey: this.adapter.getConversationKey(),
        conversationTitle: this.adapter.getConversationTitle(),
        messages: [],
        turns: [],
        attachments: [],
        lastScanAt: 0,
        loadedOnly: true,
        error: null
      };
    }

    start() {
      this.connectObserver();
      this.scan({ force: true });
    }

    connectObserver() {
      this.observer?.disconnect();
      if (!document.body) return;
      this.observer = new MutationObserver((mutations) => {
        if (this.collectRelevantMutations(mutations)) this.scheduleScan();
      });
      this.observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "aria-label",
          "data-file-name",
          "data-filename",
          "data-message-id",
          "data-mime-type",
          "data-test-id",
          "data-testid",
          "href",
          "src",
          "type"
        ]
      });
    }

    collectRelevantMutations(mutations) {
      const extensionHost = document.getElementById(ROOT_ID);
      const conversationRoot = this.adapter.getConversationRoot();
      let relevant = false;

      for (const mutation of mutations) {
        const target =
          mutation.target.nodeType === Node.ELEMENT_NODE
            ? mutation.target
            : mutation.target.parentElement;
        if (!target || extensionHost?.contains(target)) continue;

        const knownMessage = this.findKnownMessageElement(target);
        if (knownMessage) {
          this.dirtyMessageElements.add(knownMessage);
          relevant = true;
          continue;
        }

        const insideConversation =
          conversationRoot instanceof Element && conversationRoot.contains(target);
        if (insideConversation && target.closest("textarea, input, [contenteditable='true']")) {
          continue;
        }

        if (mutation.type === "childList") {
          const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
          const structuralChange = changedNodes.some((node) => {
            if (node.nodeType === Node.TEXT_NODE) {
              return insideConversation && Boolean(String(node.textContent || "").trim());
            }
            if (!(node instanceof Element) || extensionHost?.contains(node)) return false;
            if (node.matches("script, style, link[rel='stylesheet']")) return false;
            return (
              insideConversation ||
              node.contains(conversationRoot) ||
              conversationRoot?.contains(node)
            );
          });
          if (structuralChange) {
            this.hasStructuralMutation = true;
            relevant = true;
          }
        }
      }
      return relevant;
    }

    findKnownMessageElement(target) {
      let current = target;
      while (current instanceof Element) {
        if (this.messageElements.has(current)) return current;
        current = current.parentElement;
      }
      return null;
    }

    scan(options = {}) {
      const force = Boolean(options.force);
      if (Object.prototype.hasOwnProperty.call(options, "retainMissing")) {
        this.retainMissing = Boolean(options.retainMissing);
      }
      const retainMissing = this.retainMissing;
      const prependNew = Boolean(options.prependNew);
      const loadedOnly = Object.prototype.hasOwnProperty.call(options, "loadedOnly")
        ? Boolean(options.loadedOnly)
        : this.state.loadedOnly;

      try {
        if (!force && this.shouldSkipDirtyScan(options)) return this.state;
        const scannedMessages = this.stabilizeMessages(
          this.adapter.getMessages(),
          this.state.messages
        );
        const scanContext = this.captureScanContext(scannedMessages);
        const messages = retainMissing
          ? this.mergeMessages(this.state.messages, scannedMessages, {
              prependNew,
              scanContext
            })
          : scannedMessages;
        messages.forEach((message, index) => {
          message.order = index;
        });
        this.updateLiveBindings(scannedMessages);
        const { turns, attachments } = this.buildTurns(messages);
        const signature = this.getSignature(messages, attachments, loadedOnly);
        const unchanged = !force && signature === this.lastSignature;

        this.lastSignature = signature;
        this.state = {
          status: messages.length > 0 ? "ready" : "empty",
          platform: this.adapter.id,
          platformLabel: this.adapter.label,
          conversationKey: this.adapter.getConversationKey(),
          conversationTitle: this.adapter.getConversationTitle(),
          messages,
          turns,
          attachments,
          lastScanAt: Date.now(),
          loadedOnly,
          error: null
        };
        this.messageElements = new Set(
          scannedMessages
            .map((message) => message.element)
            .filter((element) => element instanceof Element && element.isConnected)
        );
        this.lastScanContext = scanContext;
        if (!unchanged) this.onState?.(this.state);
        this.observeVisibleMessages(scannedMessages);
        return this.state;
      } catch (error) {
        this.state = {
          ...this.state,
          status: "error",
          lastScanAt: Date.now(),
          error: error instanceof Error ? error.message : String(error)
        };
        this.onState?.(this.state);
        return this.state;
      }
    }

    shouldSkipDirtyScan({ dirtyElements, structuralMutation }) {
      if (structuralMutation || !(dirtyElements instanceof Set) || dirtyElements.size === 0) {
        return false;
      }
      const messagesByElement = new Map(
        this.state.messages.map((message) => [message.element, message])
      );
      return [...dirtyElements].every((element) => {
        const message = messagesByElement.get(element);
        if (!message || message.role === "user" || !message.contentElement?.isConnected) {
          return false;
        }
        return this.adapter.extractText(message.contentElement) === message.text;
      });
    }

    stabilizeMessages(messages, previousMessages = []) {
      const previous = Array.isArray(previousMessages) ? previousMessages : [];
      const unusedPrevious = new Set(previous);
      const previousIds = new Set(previous.map((message) => message.id));
      const usedIds = new Set();

      // A text hash is not an identity: users routinely send the same short
      // prompt more than once, and virtual lists recycle the same DOM nodes for
      // unrelated messages. Capture adjacent message identities so anonymous
      // messages can only rebind when their local sequence also agrees.
      messages.forEach((message, index) => {
        message.locatorBefore = this.getMessageLocatorKey(messages[index - 1]);
        message.locatorAfter = this.getMessageLocatorKey(messages[index + 1]);
      });

      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index];
        const candidates = [...unusedPrevious].filter((item) => item.role === message.role);
        let match = this.findStableIdentityMatch(message, candidates, previous);

        if (!match && message.role === "assistant" && message.text.length >= 12) {
          const streamingMatches = candidates.filter((item) => {
            if (message.identityHint || item.identityHint) return false;
            const shorter = item.text.length <= message.text.length ? item.text : message.text;
            const longer = item.text.length <= message.text.length ? message.text : item.text;
            return (
              shorter.length >= 12 &&
              longer.startsWith(shorter) &&
              this.locatorsMatch(item, message, { requireEvidence: true })
            );
          });
          if (streamingMatches.length === 1) match = streamingMatches[0];
        }

        if (match) {
          message.id = match.id;
          message.locatorBefore = match.locatorBefore || message.locatorBefore;
          message.locatorAfter = match.locatorAfter || message.locatorAfter;
          unusedPrevious.delete(match);
        }

        // An unmatched message must never borrow a retained catalog ID. This is
        // what keeps a newly discovered duplicate from replacing the older row.
        const collidesWithRetained = !match && previousIds.has(message.id);
        if (usedIds.has(message.id) || collidesWithRetained) {
          const baseId = message.id;
          let suffix = 2;
          while (
            usedIds.has(`${baseId}-${suffix}`) ||
            previousIds.has(`${baseId}-${suffix}`)
          ) {
            suffix += 1;
          }
          message.id = `${baseId}-${suffix}`;
        }
        usedIds.add(message.id);
        message.order = index;
        message.identityLocator = this.getMessageIdentityLocator(message);
        this.adapter.elementIds?.set(message.element, message.id);
        this.rebindMessageAttachments(message);
      }
      return messages;
    }

    findStableIdentityMatch(message, candidates, previousMessages) {
      if (message.identityHint) {
        const nativeMatches = candidates.filter(
          (item) => item.identityHint === message.identityHint
        );
        if (nativeMatches.length === 1) return nativeMatches[0];
        const contextual = nativeMatches.filter((item) =>
          this.locatorsMatch(item, message, { requireEvidence: true })
        );
        return contextual.length === 1 ? contextual[0] : null;
      }

      // Never downgrade a native identity to a text comparison. Different
      // message IDs remain different even when their role and body are equal.
      const exactAnonymous = candidates.filter(
        (item) =>
          !item.identityHint &&
          item.identityFingerprint === message.identityFingerprint &&
          item.text === message.text
      );
      if (exactAnonymous.length === 0) return null;

      const contextual = exactAnonymous.filter((item) =>
        this.locatorsMatch(item, message, { requireEvidence: true })
      );
      if (contextual.length === 1) return contextual[0];
      if (contextual.length > 1) return null;

      const allEquivalent = previousMessages.filter(
        (item) =>
          item.role === message.role &&
          !item.identityHint &&
          item.identityFingerprint === message.identityFingerprint &&
          item.text === message.text
      );
      if (allEquivalent.length !== 1 || exactAnonymous.length !== 1) return null;

      const candidate = exactAnonymous[0];
      // Known, conflicting neighbours prove that this is another occurrence.
      if (this.locatorsConflict(candidate, message)) return null;
      // With no contextual evidence, only trust a still-connected, exact live
      // owner. Detached/recycled nodes are intentionally not identities.
      const sameLiveOwner =
        candidate.element === message.element &&
        candidate.element instanceof Element &&
        candidate.element.isConnected &&
        this.liveMessagesById.get(candidate.id) === candidate &&
        this.liveElementOwners.get(candidate.element) === candidate.id;
      return sameLiveOwner ? candidate : null;
    }

    getMessageLocatorKey(message) {
      if (!message) return "";
      if (message.identityHint) return `native:${message.role}:${message.identityHint}`;
      if (message.identityFingerprint) {
        return `text:${message.role}:${message.identityFingerprint}`;
      }
      return "";
    }

    getMessageIdentityLocator(message) {
      return `${message.locatorBefore || ""}|${this.getMessageLocatorKey(message)}|${
        message.locatorAfter || ""
      }`;
    }

    locatorsConflict(left, right) {
      const beforeConflict = Boolean(
        left?.locatorBefore &&
        right?.locatorBefore &&
        left.locatorBefore !== right.locatorBefore
      );
      const afterConflict = Boolean(
        left?.locatorAfter &&
        right?.locatorAfter &&
        left.locatorAfter !== right.locatorAfter
      );
      return beforeConflict || afterConflict;
    }

    locatorsMatch(left, right, { requireEvidence = false } = {}) {
      if (!left || !right || this.locatorsConflict(left, right)) return false;
      const beforeMatch = Boolean(
        left.locatorBefore &&
        right.locatorBefore &&
        left.locatorBefore === right.locatorBefore
      );
      const afterMatch = Boolean(
        left.locatorAfter &&
        right.locatorAfter &&
        left.locatorAfter === right.locatorAfter
      );
      return requireEvidence ? beforeMatch || afterMatch : true;
    }

    rebindMessageAttachments(message) {
      for (let index = 0; index < (message.attachments || []).length; index += 1) {
        const attachment = message.attachments[index];
        const localKey =
          attachment.dedupeKey ||
          `${attachment.kind}:${attachment.normalizedName || attachment.name}:${attachment.url}`;
        attachment.messageId = message.id;
        attachment.order = index;
        attachment.id = `${message.id}-file-${hashString(localKey)}`;
      }
    }

    captureScanContext(scannedMessages) {
      const container = this.adapter.getScrollContainer?.();
      if (!container) return null;
      const scrollHeight = Math.max(0, Number(container.scrollHeight) || 0);
      const clientHeight = Math.max(
        1,
        Number(container.clientHeight) || globalThis.innerHeight || 1
      );
      const scrollTop = Math.max(0, Number(container.scrollTop) || 0);
      const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
      const isDocumentScroller =
        container === document.scrollingElement ||
        container === document.documentElement ||
        container === document.body;
      const viewportTop = isDocumentScroller
        ? 0
        : container.getBoundingClientRect?.().top || 0;

      for (const message of scannedMessages) {
        if (!(message.element instanceof Element) || !message.element.isConnected) continue;
        const messageScrollContainer =
          this.adapter.getScrollContainer?.(message.element) || container;
        const messageScrollHeight = Math.max(
          0,
          Number(messageScrollContainer.scrollHeight) || scrollHeight
        );
        const messageScrollTop = Math.max(
          0,
          Number(messageScrollContainer.scrollTop) || 0
        );
        const messageIsDocumentScroller =
          messageScrollContainer === document.scrollingElement ||
          messageScrollContainer === document.documentElement ||
          messageScrollContainer === document.body;
        const messageViewportTop = messageIsDocumentScroller
          ? 0
          : messageScrollContainer.getBoundingClientRect?.().top || 0;
        const rect = message.element.getBoundingClientRect();
        const contentTop = Math.max(
          0,
          messageScrollTop + rect.top - messageViewportTop
        );
        message.navigationScrollContainer = messageScrollContainer;
        message.catalogPosition = {
          ratio: messageScrollHeight > 0
            ? Math.max(0, Math.min(1, contentTop / messageScrollHeight))
            : 0,
          bottomDistance: Math.max(0, messageScrollHeight - contentTop),
          scrollHeight: messageScrollHeight
        };
      }

      return {
        scrollTop,
        scrollHeight,
        maxScrollTop,
        ratio: maxScrollTop > 0 ? Math.max(0, Math.min(1, scrollTop / maxScrollTop)) : 0,
        messageIds: scannedMessages.map((message) => message.id)
      };
    }

    mergeMessages(
      previousMessages,
      scannedMessages,
      { prependNew = false, scanContext = null } = {}
    ) {
      const previous = Array.isArray(previousMessages) ? previousMessages : [];
      const scanned = [];
      const scannedIds = new Set();
      for (const message of Array.isArray(scannedMessages) ? scannedMessages : []) {
        if (!message?.id || scannedIds.has(message.id)) continue;
        scannedIds.add(message.id);
        scanned.push(message);
      }
      if (previous.length === 0) return scanned;
      if (scanned.length === 0) {
        return previous.map((message) => this.detachMessageDom(message));
      }

      const previousIds = new Set(previous.map((message) => message.id));
      const scannedById = new Map(scanned.map((message) => [message.id, message]));
      const refreshed = previous.map(
        (message) => scannedById.get(message.id) || this.detachMessageDom(message)
      );
      const novel = scanned.filter((message) => !previousIds.has(message.id));
      if (novel.length === 0) return refreshed;

      // A virtualized window normally overlaps the previous window. Use those
      // stable IDs as sequence anchors and insert each newly discovered segment
      // beside its nearest anchor instead of blindly appending it.
      const hasAnchor = scanned.some((message) => previousIds.has(message.id));
      if (hasAnchor) {
        const result = [...refreshed];
        let cursor = 0;
        while (cursor < scanned.length) {
          if (previousIds.has(scanned[cursor].id)) {
            cursor += 1;
            continue;
          }
          const segmentStart = cursor;
          while (cursor < scanned.length && !previousIds.has(scanned[cursor].id)) {
            cursor += 1;
          }
          const segment = scanned.slice(segmentStart, cursor);
          const nextAnchorId = cursor < scanned.length ? scanned[cursor].id : "";
          let previousAnchorId = "";
          for (let index = segmentStart - 1; index >= 0; index -= 1) {
            if (previousIds.has(scanned[index].id)) {
              previousAnchorId = scanned[index].id;
              break;
            }
          }

          let insertionIndex = result.length;
          if (nextAnchorId) {
            const nextIndex = result.findIndex((message) => message.id === nextAnchorId);
            if (nextIndex >= 0) insertionIndex = nextIndex;
          } else if (previousAnchorId) {
            const previousIndex = result.findIndex(
              (message) => message.id === previousAnchorId
            );
            if (previousIndex >= 0) insertionIndex = previousIndex + 1;
          }
          result.splice(insertionIndex, 0, ...segment);
        }
        return result;
      }

      // A scrollbar drag can replace the whole virtual window with no overlap.
      // Content-position hints keep independently discovered windows ordered.
      let insertionIndex = null;
      if (!prependNew) {
        const ratios = novel
          .map((message) => Number(message.catalogPosition?.ratio))
          .filter(Number.isFinite)
          .sort((left, right) => left - right);
        const positionedPrevious = refreshed
          .map((message, index) => ({
            index,
            ratio: Number(message.catalogPosition?.ratio)
          }))
          .filter((item) => Number.isFinite(item.ratio));
        if (ratios.length > 0 && positionedPrevious.length > 0) {
          const centerRatio = ratios[Math.floor(ratios.length / 2)];
          const following = positionedPrevious.find((item) => item.ratio > centerRatio);
          insertionIndex = following?.index ?? refreshed.length;
        }
      }

      if (insertionIndex === null) {
        if (prependNew) {
          insertionIndex = 0;
        } else if (scanContext && this.lastScanContext) {
          insertionIndex =
            scanContext.scrollTop < this.lastScanContext.scrollTop - 2
              ? 0
              : refreshed.length;
        } else {
          insertionIndex = scanContext?.ratio < 0.5 ? 0 : refreshed.length;
        }
      }
      return [
        ...refreshed.slice(0, insertionIndex),
        ...novel,
        ...refreshed.slice(insertionIndex)
      ];
    }

    detachMessageDom(message) {
      if (!message || typeof message !== "object") return message;
      return {
        ...message,
        element: null,
        contentElement: null,
        attachments: (message.attachments || []).map((attachment) => ({
          ...attachment,
          element: null
        }))
      };
    }

    updateLiveBindings(scannedMessages) {
      this.liveMessagesById.clear();
      this.liveElementOwners.clear();
      for (const message of scannedMessages || []) {
        const element = message?.element;
        if (!(element instanceof Element) || !element.isConnected || !message.id) continue;
        const existingOwner = this.liveElementOwners.get(element);
        if (existingOwner && existingOwner !== message.id) {
          // One live DOM node cannot precisely represent two messages. Keep it
          // out of the live lookup rather than reporting a false navigation.
          this.liveMessagesById.delete(existingOwner);
          continue;
        }
        this.liveElementOwners.set(element, message.id);
        this.liveMessagesById.set(message.id, message);
      }
    }

    setRetainMissing(enabled) {
      this.retainMissing = Boolean(enabled);
      return this.retainMissing;
    }

    clearRetainedState({ rescan = true } = {}) {
      this.retainMissing = false;
      this.lastScanContext = null;
      this.lastSignature = "";
      if (rescan) {
        return this.scan({ force: true, retainMissing: false, loadedOnly: true });
      }
      return this.state;
    }

    buildTurns(messages) {
      const turns = [];
      const attachments = [];
      let currentTurn = null;

      for (const message of messages) {
        if (message.role === "user" || !currentTurn) {
          currentTurn = {
            id: `${this.adapter.id}-turn-${hashString(message.id)}`,
            order: turns.length,
            title:
              message.role === "user"
                ? truncate(message.preview || "我的提问", 38)
                : `AI 回复 ${turns.length + 1}`,
            userMessageId: message.role === "user" ? message.id : null,
            assistantMessageIds: message.role === "assistant" ? [message.id] : [],
            allMessageIds: [message.id]
          };
          turns.push(currentTurn);
        } else {
          currentTurn.allMessageIds.push(message.id);
          if (message.role === "assistant") {
            currentTurn.assistantMessageIds.push(message.id);
          }
        }

        message.turnId = currentTurn.id;
        message.turnOrder = currentTurn.order;
        for (const attachment of message.attachments || []) {
          attachment.turnId = currentTurn.id;
          attachment.turnOrder = currentTurn.order;
          attachments.push(attachment);
        }
      }

      return { turns, attachments };
    }

    getSignature(messages, attachments, loadedOnly = true) {
      const messageSignature = messages
        .map((message) => `${message.id}:${hashString(message.text)}`)
        .join("|");
      const attachmentSignature = attachments
        .map(
          (attachment) =>
            `${attachment.id}:${attachment.name}:${attachment.kind}:${attachment.url}`
        )
        .join("|");
      return `${this.adapter.getConversationKey()}::${loadedOnly ? "loaded" : "complete"}::${messageSignature}::${attachmentSignature}`;
    }

    observeVisibleMessages(messages) {
      this.intersectionObserver?.disconnect();
      if (!("IntersectionObserver" in globalThis)) return;
      const visibleMessages = messages.filter(
        (message) =>
          message.element instanceof Element &&
          message.element.isConnected &&
          this.liveMessagesById.get(message.id) === message &&
          this.liveElementOwners.get(message.element) === message.id
      );
      const messageIds = new Map(
        visibleMessages.map((message) => [message.element, message.id])
      );
      this.intersectionObserver = new IntersectionObserver(
        (entries) => {
          if (Date.now() < this.explicitNavigationLockUntil) return;
          const visible = entries
            .filter((entry) => entry.isIntersecting)
            .sort((left, right) => right.intersectionRatio - left.intersectionRatio)[0];
          const id = visible?.target ? messageIds.get(visible.target) : null;
          if (id && id !== this.activeMessageId) {
            this.activeMessageId = id;
            this.onActiveMessage?.(id);
          }
        },
        { threshold: [0.15, 0.4, 0.7], rootMargin: "-12% 0px -52% 0px" }
      );
      visibleMessages.forEach((message) => this.intersectionObserver.observe(message.element));
    }

    async navigateToMessage(messageId, navigation = {}) {
      this.cancelNavigation("superseded");
      const controller = new AbortController();
      this.navigationController = controller;
      const signal = controller.signal;
      const scrollTransaction = new Set();
      try {
      this.scheduleScan.cancel();
      this.scan({
        force: true,
        retainMissing: this.retainMissing,
        loadedOnly: this.state.loadedOnly
      });
      const initialMessage = this.state.messages.find((item) => item.id === messageId);
      if (!initialMessage) {
        this.finishNavigationController(controller);
        return false;
      }

      const suppliedMatchStart = navigation?.matchStart;
      const target = {
        id: initialMessage.id,
        role: initialMessage.role,
        order: initialMessage.order,
        identityHint: initialMessage.identityHint || "",
        identityFingerprint: initialMessage.identityFingerprint || "",
        text: initialMessage.text || "",
        locatorBefore: initialMessage.locatorBefore || "",
        locatorAfter: initialMessage.locatorAfter || "",
        identityLocator: initialMessage.identityLocator || "",
        catalogPosition: initialMessage.catalogPosition
          ? { ...initialMessage.catalogPosition }
          : null,
        navigationScrollContainer: initialMessage.navigationScrollContainer || null,
        matchStart:
          suppliedMatchStart !== null &&
          suppliedMatchStart !== "" &&
          Number.isFinite(Number(suppliedMatchStart))
          ? Math.max(0, Math.trunc(Number(suppliedMatchStart)))
          : null,
        matchLength: Number.isFinite(Number(navigation?.matchLength))
          ? Math.max(1, Math.trunc(Number(navigation.matchLength)))
          : 1
      };
      let liveMessage = this.findConnectedNavigationTarget(target);
      if (liveMessage) {
        const result = await this.finishMessageNavigation(
          messageId,
          liveMessage,
          target,
          signal,
          scrollTransaction
        );
        this.finishNavigationController(controller);
        return result;
      }

      let scrollContainer = this.getMessageScrollContainer(initialMessage);
      if (!scrollContainer) {
        this.finishNavigationController(controller);
        return false;
      }
      this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);

      let totalMessages = Math.max(1, this.state.messages.length);
      let targetOrder = Math.max(0, Number(target.order) || 0);
      let lowerRatio = 0;
      let upperRatio = 1;
      let ratio = totalMessages > 1 ? targetOrder / (totalMessages - 1) : 0;
      const initialMetrics = this.getScrollMetrics(scrollContainer);
      if (
        target.catalogPosition &&
        target.navigationScrollContainer === scrollContainer &&
        initialMetrics.maxScrollTop > 0
      ) {
        const landmarkTop = Math.max(
          0,
          initialMetrics.scrollHeight -
            Math.max(0, Number(target.catalogPosition.bottomDistance) || 0)
        );
        ratio = this.clampRatio(
          (landmarkTop - initialMetrics.clientHeight * 0.28) /
            initialMetrics.maxScrollTop
        );
      }
      let lastRatio = -1;
      const retainForNavigation = this.retainMissing || !initialMessage.element?.isConnected;

      for (let attempt = 0; attempt < NAVIGATION_MAX_ATTEMPTS; attempt += 1) {
        if (signal.aborted) {
          this.finishNavigationController(controller);
          return false;
        }

        const currentTargetMessage = this.state.messages.find(
          (message) => message.id === target.id
        );
        const resolvedContainer = this.getMessageScrollContainer(
          currentTargetMessage || initialMessage
        );
        if (resolvedContainer && resolvedContainer !== scrollContainer) {
          scrollContainer = resolvedContainer;
          this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
          lowerRatio = 0;
          upperRatio = 1;
          lastRatio = -1;
          ratio = totalMessages > 1 ? targetOrder / (totalMessages - 1) : 0;
        }

        const metrics = this.getScrollMetrics(scrollContainer);
        const desiredTop = metrics.maxScrollTop * this.clampRatio(ratio);
        this.setNavigationScrollTop(scrollContainer, desiredTop, attempt);
        const settled = await this.waitForNavigationSettle(
          this.adapter.getConversationRoot?.() || document.body,
          signal
        );
        if (!settled || signal.aborted) {
          this.finishNavigationController(controller);
          return false;
        }

        this.scheduleScan.cancel();
        this.dirtyMessageElements.clear();
        this.hasStructuralMutation = false;
        this.scan({
          force: true,
          retainMissing: retainForNavigation,
          loadedOnly: this.state.loadedOnly
        });

        const latestTarget = this.state.messages.find((message) => message.id === target.id);
        totalMessages = Math.max(1, this.state.messages.length);
        if (Number.isFinite(latestTarget?.order)) {
          targetOrder = latestTarget.order;
          target.order = latestTarget.order;
        }

        liveMessage = this.findConnectedNavigationTarget(target);
        if (liveMessage) {
          const result = await this.finishMessageNavigation(
            messageId,
            liveMessage,
            target,
            signal,
            scrollTransaction
          );
          this.finishNavigationController(controller);
          return result;
        }

        const connected = [...this.liveMessagesById.values()];
        if (connected.length === 0) {
          const spread = Math.min(0.45, 0.08 * (Math.floor(attempt / 2) + 1));
          ratio = this.clampRatio(
            targetOrder / Math.max(1, totalMessages - 1) + (attempt % 2 ? spread : -spread)
          );
          continue;
        }

        const orders = connected.map((message) => message.order).filter(Number.isFinite);
        const minimumOrder = Math.min(...orders);
        const maximumOrder = Math.max(...orders);
        const currentMetrics = this.getScrollMetrics(scrollContainer);
        const currentRatio = currentMetrics.maxScrollTop > 0
          ? this.clampRatio(Number(scrollContainer.scrollTop) / currentMetrics.maxScrollTop)
          : this.clampRatio(ratio);

        if (targetOrder < minimumOrder) {
          upperRatio = Math.min(upperRatio, currentRatio);
          ratio = (lowerRatio + upperRatio) / 2;
        } else if (targetOrder > maximumOrder) {
          lowerRatio = Math.max(lowerRatio, currentRatio);
          ratio = (lowerRatio + upperRatio) / 2;
        } else {
          const viewportRatio = currentMetrics.maxScrollTop > 0
            ? Math.max(0.012, currentMetrics.clientHeight / currentMetrics.maxScrollTop)
            : 0.08;
          const direction = attempt % 2 === 0 ? -1 : 1;
          ratio = this.clampRatio(currentRatio + direction * viewportRatio * (1 + attempt / 5));
        }

        if (Math.abs(ratio - lastRatio) < 0.0005) {
          ratio = this.clampRatio((lowerRatio + upperRatio) / 2);
        }
        lastRatio = ratio;
      }

      this.finishNavigationController(controller);
      return false;
      } finally {
        this.restoreNavigationScrollBehavior(scrollTransaction);
        this.finishNavigationController(controller);
      }
    }

    findConnectedNavigationTarget(target) {
      const direct = this.liveMessagesById.get(target.id);
      if (
        this.getLiveNavigationContent(direct) &&
        this.messageMatchesNavigationTarget(direct, target)
      ) {
        return direct;
      }

      const connected = [...this.liveMessagesById.values()].filter(
        (message) =>
          message.role === target.role &&
          Boolean(this.getLiveNavigationContent(message))
      );
      const matches = connected.filter((message) =>
        this.messageMatchesNavigationTarget(message, target)
      );
      return matches.length === 1 ? matches[0] : null;
    }

    getLiveNavigationContent(message) {
      const owner = message?.element;
      if (
        !(owner instanceof Element) ||
        !owner.isConnected ||
        !message.id ||
        this.liveMessagesById.get(message.id) !== message ||
        this.liveElementOwners.get(owner) !== message.id
      ) {
        return null;
      }
      const content = message.contentElement;
      if (!(content instanceof Element) || !content.isConnected) return null;
      return content === owner || owner.contains(content) ? content : null;
    }

    messageMatchesNavigationTarget(message, target) {
      if (!message || !target || message.role !== target.role) return false;
      if (target.identityHint) {
        return Boolean(
          message.identityHint && message.identityHint === target.identityHint
        );
      }
      const sameAnonymousBody = Boolean(
        !message.identityHint &&
        target.identityFingerprint &&
        message.identityFingerprint === target.identityFingerprint &&
        message.text === target.text
      );
      if (!sameAnonymousBody) return false;

      const equivalents = this.state.messages.filter(
        (item) =>
          item.role === target.role &&
          !item.identityHint &&
          item.identityFingerprint === target.identityFingerprint &&
          item.text === target.text
      );
      if (equivalents.length > 1) {
        return Boolean(
          message.id === target.id &&
          this.locatorsMatch(message, target, { requireEvidence: true })
        );
      }
      if (this.locatorsConflict(message, target)) return false;
      if (message.id === target.id) return true;
      return this.locatorsMatch(message, target, { requireEvidence: true });
    }

    getMessageScrollContainer(messageOrElement) {
      const message = messageOrElement?.element instanceof Element
        ? messageOrElement
        : null;
      const element = message?.element ||
        (messageOrElement instanceof Element ? messageOrElement : null);
      const retained = message?.navigationScrollContainer;
      if (element?.isConnected) {
        const direct = this.adapter.getScrollContainer?.(element);
        if (direct) return direct;
      }
      const liveSample = [...this.liveMessagesById.values()].find(
        (item) => item?.element?.isConnected
      );
      const liveContainer = liveSample
        ? this.adapter.getScrollContainer?.(liveSample.element)
        : null;
      if (liveContainer?.isConnected) return liveContainer;
      if (retained?.isConnected) return retained;
      return (
        this.adapter.getScrollContainer?.(element) ||
        this.adapter.getScrollContainer?.() ||
        document.scrollingElement ||
        document.documentElement
      );
    }

    getScrollMetrics(container) {
      const scrollHeight = Number(container.scrollHeight) || 0;
      const clientHeight = Number(container.clientHeight) || globalThis.innerHeight || 1;
      return {
        scrollHeight,
        clientHeight,
        maxScrollTop: Math.max(0, scrollHeight - clientHeight)
      };
    }

    clampRatio(value) {
      return Math.max(0, Math.min(1, Number(value) || 0));
    }

    forceNavigationScrollBehavior(container, transaction) {
      if (!(container instanceof Element) || !(transaction instanceof Set)) return;
      if (transaction.has(container)) return;
      transaction.add(container);
      if (!(this.navigationScrollOverrides instanceof Map)) {
        this.navigationScrollOverrides = new Map();
      }
      const existing = this.navigationScrollOverrides.get(container);
      if (existing) {
        existing.count += 1;
        return;
      }
      const style = container.style;
      const override = {
        count: 1,
        value: style.getPropertyValue("scroll-behavior"),
        priority: style.getPropertyPriority("scroll-behavior")
      };
      this.navigationScrollOverrides.set(container, override);
      style.setProperty("scroll-behavior", "auto", "important");
    }

    restoreNavigationScrollBehavior(transaction) {
      if (!(transaction instanceof Set) || !(this.navigationScrollOverrides instanceof Map)) {
        return;
      }
      for (const container of transaction) {
        const override = this.navigationScrollOverrides.get(container);
        if (!override) continue;
        override.count -= 1;
        if (override.count > 0) continue;
        this.navigationScrollOverrides.delete(container);
        if (!(container instanceof Element)) continue;
        if (override.value) {
          container.style.setProperty(
            "scroll-behavior",
            override.value,
            override.priority || ""
          );
        } else {
          container.style.removeProperty("scroll-behavior");
        }
      }
      transaction.clear();
    }

    setNavigationScrollTop(container, value, attempt) {
      const top = Math.max(0, Number(value) || 0);
      if (typeof container.scrollTo === "function") {
        container.scrollTo({ top, behavior: "auto" });
      } else {
        container.scrollTop = top;
      }
      if (attempt > 0 && Math.abs((Number(container.scrollTop) || 0) - top) < 1) {
        try {
          container.dispatchEvent(new Event("scroll"));
        } catch (_error) {
          // Native scrolling already triggered the platform's virtualization handler.
        }
      }
    }

    waitForNavigationSettle(root, signal) {
      return new Promise((resolve) => {
        if (signal.aborted) {
          resolve(false);
          return;
        }
        const target = root instanceof Node ? root : document.body;
        let quietTimer = null;
        let maxTimer = null;
        let observer = null;
        const cleanup = () => {
          globalThis.clearTimeout(quietTimer);
          globalThis.clearTimeout(maxTimer);
          observer?.disconnect();
          signal.removeEventListener("abort", onAbort);
        };
        const finish = (settled) => {
          cleanup();
          resolve(settled);
        };
        const scheduleQuiet = () => {
          globalThis.clearTimeout(quietTimer);
          quietTimer = globalThis.setTimeout(
            () => finish(true),
            NAVIGATION_SETTLE_QUIET_MS
          );
        };
        const onAbort = () => finish(false);
        signal.addEventListener("abort", onAbort, { once: true });
        observer = new MutationObserver(scheduleQuiet);
        observer.observe(target, { childList: true, subtree: true, characterData: true });
        maxTimer = globalThis.setTimeout(
          () => finish(true),
          NAVIGATION_SETTLE_MAX_MS
        );
        scheduleQuiet();
      });
    }

    async finishMessageNavigation(
      messageId,
      initialLiveMessage,
      target,
      signal,
      scrollTransaction
    ) {
      let liveMessage = initialLiveMessage;
      let navigationElement = this.getLiveNavigationContent(liveMessage);
      if (!navigationElement || !this.messageMatchesNavigationTarget(liveMessage, target)) {
        return false;
      }
      let scrollContainer = this.getMessageScrollContainer(liveMessage);
      if (!scrollContainer) return false;
      this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
      let confirmed = false;

      for (let correction = 0; correction < 3; correction += 1) {
        navigationElement = this.getLiveNavigationContent(liveMessage);
        if (
          signal.aborted ||
          !navigationElement ||
          !this.messageMatchesNavigationTarget(liveMessage, target)
        ) {
          return false;
        }
        const currentContainer = this.getMessageScrollContainer(liveMessage);
        if (!currentContainer) return false;
        if (currentContainer !== scrollContainer) {
          scrollContainer = currentContainer;
          this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
        }
        const viewport = this.getNavigationViewport(scrollContainer);
        const elementRect = navigationElement.getBoundingClientRect();
        const currentPoint = elementRect.top;
        const desiredPoint =
          viewport.top + Math.min(96, Math.max(64, viewport.height * 0.14));
        const delta = currentPoint - desiredPoint;
        if (Math.abs(delta) > 3) {
          this.setNavigationScrollTop(
            scrollContainer,
            (Number(scrollContainer.scrollTop) || 0) + delta,
            correction + 1
          );
          const settled = await this.waitForNavigationSettle(
            this.adapter.getConversationRoot?.() || document.body,
            signal
          );
          if (!settled || signal.aborted) return false;
        } else {
          await new Promise((resolve) => globalThis.requestAnimationFrame(() => resolve()));
        }

        this.scan({
          force: true,
          retainMissing: this.retainMissing,
          loadedOnly: this.state.loadedOnly
        });
        liveMessage = this.findConnectedNavigationTarget(target);
        const finalNavigationElement = this.getLiveNavigationContent(liveMessage);
        if (!finalNavigationElement) return false;
        const finalContainer = this.getMessageScrollContainer(liveMessage);
        if (!finalContainer) return false;
        if (finalContainer !== scrollContainer) {
          scrollContainer = finalContainer;
          this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
        }
        const finalViewport = this.getNavigationViewport(scrollContainer);
        const finalRect = finalNavigationElement.getBoundingClientRect();
        const finalPoint = finalRect.top;
        const finalDesiredPoint =
          finalViewport.top +
          Math.min(96, Math.max(64, finalViewport.height * 0.14));
        const alignmentError = Math.abs(finalPoint - finalDesiredPoint);
        const visible =
          finalRect.bottom > finalViewport.top &&
          finalRect.top < finalViewport.top + finalViewport.height;
        const finalMetrics = this.getScrollMetrics(scrollContainer);
        const finalScrollTop = Number(scrollContainer.scrollTop) || 0;
        const alignmentDelta = finalPoint - finalDesiredPoint;
        const idealTop = finalScrollTop + alignmentDelta;
        const liveOrders = [...this.liveMessagesById.values()]
          .map((message) => message.order)
          .filter(Number.isFinite);
        const catalogTopIsMounted = liveOrders.includes(0);
        const catalogBottomIsMounted = liveOrders.includes(this.state.messages.length - 1);
        const constrainedAtTop =
          finalScrollTop <= 2 &&
            idealTop < 0 &&
            alignmentDelta < 0 &&
            catalogTopIsMounted &&
            finalRect.top >= finalViewport.top - 2;
        const constrainedAtBottom =
          finalScrollTop >= finalMetrics.maxScrollTop - 2 &&
            idealTop > finalMetrics.maxScrollTop &&
            alignmentDelta > 0 &&
            catalogBottomIsMounted &&
            finalRect.bottom <= finalViewport.top + finalViewport.height + 2;
        const constrainedByBoundary = constrainedAtTop || constrainedAtBottom;
        if (
          visible &&
          (alignmentError <= Math.max(24, finalViewport.height * 0.08) || constrainedByBoundary)
        ) {
          confirmed = true;
          break;
        }
      }
      navigationElement = this.getLiveNavigationContent(liveMessage);
      if (signal.aborted || !navigationElement || !confirmed) return false;

      if (Number.isFinite(target.matchStart)) {
        const matchResult = await this.focusSearchMatch(
          target,
          liveMessage,
          scrollContainer,
          signal,
          scrollTransaction
        );
        if (signal.aborted || !matchResult?.matched) return false;
        liveMessage = matchResult.message;
        scrollContainer = matchResult.scrollContainer || scrollContainer;
      }

      const owner = liveMessage?.element;
      if (!this.getLiveNavigationContent(liveMessage) || !(owner instanceof Element)) {
        return false;
      }

      try {
        owner.animate(
          [
            { outline: "0 solid rgba(124, 92, 255, 0)", outlineOffset: "8px" },
            { outline: "3px solid rgba(124, 92, 255, .95)", outlineOffset: "5px" },
            { outline: "0 solid rgba(124, 92, 255, 0)", outlineOffset: "8px" }
          ],
          { duration: 1500, easing: "ease-out" }
        );
      } catch (_error) {
        const originalOutline = owner.style.outline;
        owner.style.outline = "3px solid #7c5cff";
        globalThis.setTimeout(() => {
          if (owner.isConnected) owner.style.outline = originalOutline;
        }, 1500);
      }
      this.explicitNavigationLockUntil = Date.now() + 2300;
      this.activeMessageId = messageId;
      this.onActiveMessage?.(messageId);
      return true;
    }

    async focusSearchMatch(
      target,
      initialLiveMessage,
      initialScrollContainer,
      signal,
      scrollTransaction
    ) {
      let liveMessage = initialLiveMessage;
      let scrollContainer = initialScrollContainer;
      for (let correction = 0; correction < 3; correction += 1) {
        const contentRoot = this.getLiveNavigationContent(liveMessage);
        if (
          signal.aborted ||
          !contentRoot ||
          !this.messageMatchesNavigationTarget(liveMessage, target)
        ) {
          return null;
        }
        const currentContainer = this.getMessageScrollContainer(liveMessage);
        if (!currentContainer) return null;
        if (currentContainer !== scrollContainer) {
          scrollContainer = currentContainer;
          this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
        }
        const rangeInfo = this.createMessageTextRange(
          contentRoot,
          target.matchStart,
          target.matchLength
        );
        if (!rangeInfo) return { message: liveMessage, scrollContainer, matched: false };

        const rect = this.getRangeRect(rangeInfo.range);
        if (!rect) return { message: liveMessage, scrollContainer, matched: false };
        const viewport = this.getNavigationViewport(scrollContainer);
        const delta =
          rect.top + rect.height / 2 -
          (viewport.top + viewport.height / 2);
        if (Math.abs(delta) > 3) {
          this.setNavigationScrollTop(
            scrollContainer,
            (Number(scrollContainer.scrollTop) || 0) + delta,
            correction + 1
          );
          const settled = await this.waitForNavigationSettle(
            this.adapter.getConversationRoot?.() || document.body,
            signal
          );
          if (!settled || signal.aborted) return null;
          this.scan({
            force: true,
            retainMissing: this.retainMissing,
            loadedOnly: this.state.loadedOnly
          });
          liveMessage = this.findConnectedNavigationTarget(target);
          continue;
        }

        const visible =
          rect.bottom > viewport.top &&
          rect.top < viewport.top + viewport.height;
        if (visible) {
          this.highlightSearchRange(rangeInfo.range);
          return { message: liveMessage, scrollContainer, matched: true };
        }
      }

      liveMessage = this.findConnectedNavigationTarget(target);
      const contentRoot = this.getLiveNavigationContent(liveMessage);
      if (!contentRoot) return null;
      const finalContainer = this.getMessageScrollContainer(liveMessage);
      if (!finalContainer) return null;
      if (finalContainer !== scrollContainer) {
        scrollContainer = finalContainer;
        this.forceNavigationScrollBehavior(scrollContainer, scrollTransaction);
      }
      const rangeInfo = this.createMessageTextRange(
        contentRoot,
        target.matchStart,
        target.matchLength
      );
      const rect = rangeInfo ? this.getRangeRect(rangeInfo.range) : null;
      const viewport = this.getNavigationViewport(scrollContainer);
      if (
        rangeInfo &&
        rect &&
        rect.bottom > viewport.top &&
        rect.top < viewport.top + viewport.height
      ) {
        this.highlightSearchRange(rangeInfo.range);
        return { message: liveMessage, scrollContainer, matched: true };
      }
      return { message: liveMessage, scrollContainer, matched: false };
    }

    createMessageTextRange(root, startValue, lengthValue = 1) {
      if (!(root instanceof Element)) return null;
      const start = Math.max(0, Math.trunc(Number(startValue) || 0));
      const length = Math.max(1, Math.trunc(Number(lengthValue) || 1));
      const excludedSelector =
        "script, style, svg, button, [role='button'], [aria-hidden='true'], [data-vcn-ignore]";
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const positions = [];
      let normalizedText = "";
      let pendingWhitespace = null;
      let node = walker.nextNode();

      while (node) {
        const parent = node.parentElement;
        const excluded = parent?.closest?.(excludedSelector);
        if (!excluded || !root.contains(excluded)) {
          const value = String(node.nodeValue || "");
          for (let offset = 0; offset < value.length; offset += 1) {
            const character = value[offset];
            if (character === "\u200B") continue;
            if (/\s/u.test(character)) {
              if (normalizedText && !pendingWhitespace) {
                pendingWhitespace = { node, offset, endOffset: offset + 1 };
              }
              continue;
            }
            if (pendingWhitespace) {
              normalizedText += " ";
              positions.push(pendingWhitespace);
              pendingWhitespace = null;
            }
            normalizedText += character;
            positions.push({ node, offset, endOffset: offset + 1 });
          }
        }
        node = walker.nextNode();
      }

      if (!positions.length || start >= positions.length) return null;
      const endIndex = Math.min(positions.length - 1, start + length - 1);
      const startPosition = positions[start];
      const endPosition = positions[endIndex];
      const range = document.createRange();
      try {
        range.setStart(startPosition.node, startPosition.offset);
        range.setEnd(endPosition.node, endPosition.endOffset);
      } catch (_error) {
        return null;
      }
      return {
        range,
        text: normalizedText.slice(start, endIndex + 1),
        start,
        end: endIndex + 1
      };
    }

    getRangeRect(range) {
      if (!range) return null;
      const rects = [...range.getClientRects()].filter(
        (rect) => rect.width > 0 || rect.height > 0
      );
      return rects[0] || range.getBoundingClientRect?.() || null;
    }

    highlightSearchRange(range) {
      const generation = ++this.searchHighlightGeneration;
      const highlightName = "chat-navigator-search-hit";
      try {
        if (globalThis.CSS?.highlights && typeof globalThis.Highlight === "function") {
          let style = document.getElementById("chat-navigator-search-highlight-style");
          if (!style) {
            style = document.createElement("style");
            style.id = "chat-navigator-search-highlight-style";
            style.textContent = `::highlight(${highlightName}) { background: rgba(255, 201, 74, .82); color: inherit; text-decoration: underline 2px rgba(124, 92, 255, .95); }`;
            (document.head || document.documentElement).append(style);
          }
          globalThis.CSS.highlights.set(highlightName, new globalThis.Highlight(range));
          globalThis.setTimeout(() => {
            if (this.searchHighlightGeneration === generation) {
              globalThis.CSS?.highlights?.delete(highlightName);
            }
          }, 2200);
          return;
        }
      } catch (_error) {
        // Fall through to a lightweight element animation when Custom Highlight
        // is unavailable or blocked by the host page.
      }

      const element = range.startContainer?.parentElement;
      try {
        element?.animate?.(
          [
            { backgroundColor: "rgba(255, 201, 74, 0)" },
            { backgroundColor: "rgba(255, 201, 74, .82)" },
            { backgroundColor: "rgba(255, 201, 74, 0)" }
          ],
          { duration: 1800, easing: "ease-out" }
        );
      } catch (_error) {
        // The message outline still provides a visible navigation confirmation.
      }
    }

    getNavigationViewport(container) {
      const isDocumentScroller =
        container === document.scrollingElement ||
        container === document.documentElement ||
        container === document.body;
      if (isDocumentScroller) {
        return {
          top: 0,
          height: globalThis.innerHeight || container.clientHeight || 1
        };
      }
      const rect = container.getBoundingClientRect();
      return {
        top: rect.top,
        height: container.clientHeight || rect.height || globalThis.innerHeight || 1
      };
    }

    cancelNavigation(reason = "cancelled") {
      if (!this.navigationController) return false;
      try {
        this.navigationController.abort(reason);
      } catch (_error) {
        this.navigationController.abort();
      }
      this.navigationController = null;
      return true;
    }

    finishNavigationController(controller) {
      if (this.navigationController === controller) this.navigationController = null;
    }

    resetForRoute() {
      this.cancelNavigation("route-changed");
      this.scheduleScan.cancel();
      this.adapter.reset();
      this.activeMessageId = null;
      this.explicitNavigationLockUntil = 0;
      this.lastSignature = "";
      this.retainMissing = true;
      this.lastScanContext = null;
      this.messageElements.clear();
      this.liveMessagesById.clear();
      this.liveElementOwners.clear();
      this.dirtyMessageElements.clear();
      this.hasStructuralMutation = false;
      this.intersectionObserver?.disconnect();
      this.state = this.emptyState("scanning");
      this.onState?.(this.state);
      globalThis.setTimeout(() => this.scan({ force: true }), 180);
    }

    destroy() {
      this.cancelNavigation("destroyed");
      this.scheduleScan.cancel();
      this.observer?.disconnect();
      this.intersectionObserver?.disconnect();
      this.liveMessagesById.clear();
      this.liveElementOwners.clear();
    }
  }

  namespace.ConversationScanner = ConversationScanner;
})();
