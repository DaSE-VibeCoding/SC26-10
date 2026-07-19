(() => {
  "use strict";

  const namespace = (globalThis.__CHAT_NAVIGATOR__ =
    globalThis.__CHAT_NAVIGATOR__ || {});

  const DEFAULT_OPTIONS = Object.freeze({
    timeoutMs: 90000,
    maxSteps: 240,
    settleQuietMs: 180,
    settleMaxMs: 900,
    topStableRounds: 3,
    topStabilityMs: 1500,
    topProbeMs: 180,
    stepRatio: 0.72,
    minStepPx: 360
  });

  class HistoryLoader {
    constructor(adapter, scanner, options = {}) {
      if (adapter && typeof adapter === "object" && adapter.adapter && !scanner) {
        options = adapter;
        scanner = options.scanner;
        adapter = options.adapter;
      }
      if (!adapter || !scanner) {
        throw new TypeError("HistoryLoader requires an adapter and a scanner.");
      }

      this.adapter = adapter;
      this.scanner = scanner;
      this.options = { ...DEFAULT_OPTIONS, ...options };
      this.onProgress =
        typeof options.onProgress === "function" ? options.onProgress : null;
      this.listeners = new Set();
      this.controller = null;
      this.runningPromise = null;
      this.cancelReason = "cancelled";
      this.state = this.createState();
    }

    createState(overrides = {}) {
      return {
        running: false,
        phase: "idle",
        status: "idle",
        reason: "",
        progress: 0,
        steps: 0,
        messagesSeen: 0,
        attachmentsSeen: 0,
        elapsedMs: 0,
        startedAt: 0,
        ...overrides
      };
    }

    getState() {
      return { ...this.state };
    }

    subscribe(listener) {
      if (typeof listener !== "function") return () => {};
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }

    emit(patch, callback = this.onProgress) {
      this.state = { ...this.state, ...patch };
      const snapshot = this.getState();
      try {
        callback?.(snapshot);
      } catch (_error) {
        // Progress callbacks must never interrupt history loading.
      }
      for (const listener of this.listeners) {
        try {
          listener(snapshot);
        } catch (_error) {
          // A UI listener is isolated from the loader lifecycle.
        }
      }
      return snapshot;
    }

    isRunning() {
      return Boolean(this.runningPromise);
    }

    start(options = {}) {
      if (this.runningPromise) return this.runningPromise;
      const runOptions = { ...this.options, ...options };
      this.runningPromise = this.run(runOptions).finally(() => {
        this.runningPromise = null;
        this.controller = null;
      });
      return this.runningPromise;
    }

    cancel(reason = "cancelled") {
      if (!this.controller) return false;
      this.cancelReason = String(reason || "cancelled");
      this.controller.abort();
      return true;
    }

    async run(options) {
      const startedAt = Date.now();
      const seenMessageIds = new Set();
      const seenAttachmentIds = new Set();
      const controller = new AbortController();
      this.controller = controller;
      this.cancelReason = "cancelled";
      const signal = controller.signal;
      const initiallyLoadedOnly = this.scanner?.state?.loadedOnly !== false;
      const progressCallback =
        typeof options.onProgress === "function" ? options.onProgress : this.onProgress;

      const updateSeen = () => {
        const state = this.scanner?.state || {};
        for (const message of state.messages || []) {
          seenMessageIds.add(message.id || `${message.role}:${message.order}:${message.text}`);
        }
        for (const attachment of state.attachments || []) {
          seenAttachmentIds.add(
            attachment.id || `${attachment.messageId}:${attachment.kind}:${attachment.name}`
          );
        }
      };

      const emitProgress = (patch) =>
        this.emit(
          {
            messagesSeen: seenMessageIds.size,
            attachmentsSeen: seenAttachmentIds.size,
            elapsedMs: Date.now() - startedAt,
            ...patch
          },
          progressCallback
        );

      this.state = this.createState({
        running: true,
        phase: "checking",
        status: "running",
        startedAt
      });
      emitProgress({});

      if (await this.isGenerating()) {
        return emitProgress({
          running: false,
          phase: "blocked",
          status: "blocked",
          reason: "generating"
        });
      }

      const scrollContainer = this.findScrollContainer();
      if (!scrollContainer) {
        return emitProgress({
          running: false,
          phase: "error",
          status: "error",
          reason: "scroll-container-not-found"
        });
      }

      const anchor = this.captureViewAnchor(scrollContainer);
      const originalScrollBehavior = scrollContainer.style?.scrollBehavior || "";
      if (scrollContainer.style) scrollContainer.style.scrollBehavior = "auto";
      let accumulationStarted = false;
      let finalStatus = "complete";
      let finalReason = "top-reached";
      let steps = 0;
      let stableAtTop = 0;

      try {
        emitProgress({ phase: "preparing", progress: 0.02 });
        await this.beginAccumulation();
        accumulationStarted = true;
        await this.scanAccumulated("begin");
        updateSeen();

        // Starting at the newest end makes the upward traversal deterministic,
        // while captureViewAnchor() lets us return the reader to the exact view.
        this.setScrollTop(scrollContainer, this.maxScrollTop(scrollContainer));
        await this.waitForSettle(
          this.adapter.getConversationRoot?.() || document.body,
          options,
          signal
        );
        await this.scanAccumulated("bottom");
        updateSeen();

        while (steps < options.maxSteps) {
          if (signal.aborted) {
            finalStatus = "cancelled";
            finalReason = this.cancelReason;
            break;
          }
          if (Date.now() - startedAt >= options.timeoutMs) {
            finalStatus = "timeout";
            finalReason = "timeout";
            break;
          }
          if (await this.isGenerating()) {
            finalStatus = "blocked";
            finalReason = "generating";
            break;
          }

          const before = this.historySnapshot(scrollContainer, seenMessageIds.size);
          const stepSize = Math.max(
            options.minStepPx,
            Math.round(before.clientHeight * options.stepRatio)
          );
          this.setScrollTop(scrollContainer, Math.max(0, before.scrollTop - stepSize));
          await this.waitForSettle(
            this.adapter.getConversationRoot?.() || document.body,
            options,
            signal
          );

          await this.scanAccumulated("step");
          updateSeen();
          steps += 1;
          const after = this.historySnapshot(scrollContainer, seenMessageIds.size);
          const contentGrew =
            Math.abs(after.scrollHeight - before.scrollHeight) > 2 ||
            after.uniqueMessageCount > before.uniqueMessageCount ||
            after.firstMessageId !== before.firstMessageId;
          const atTop = after.scrollTop <= 2;

          stableAtTop = 0;

          emitProgress({
            phase: "loading",
            steps,
            reason: "",
            progress: Math.min(0.96, 0.04 + steps / (steps + 16))
          });

          if (atTop && !contentGrew) {
            const topResult = await this.waitForTopStability(
              scrollContainer,
              options,
              signal,
              {
                startedAt,
                getUniqueMessageCount: () => seenMessageIds.size,
                onProbe: async () => {
                  await this.scanAccumulated("top");
                  updateSeen();
                }
              }
            );

            if (topResult.status === "stable") {
              stableAtTop = Math.max(1, Number(options.topStableRounds) || 1);
              break;
            }
            if (topResult.status === "timeout") {
              finalStatus = "timeout";
              finalReason = "timeout";
              break;
            }
            // A delayed prepend changed the mounted first message, accumulated
            // count, scroll geometry, or top position. Resume traversal at once;
            // the long stability grace is paid only at an apparent top boundary.
          }
        }

        if (steps >= options.maxSteps && stableAtTop < options.topStableRounds) {
          finalStatus = "timeout";
          finalReason = "step-limit";
        }
      } catch (error) {
        if (signal.aborted || error?.name === "AbortError") {
          finalStatus = "cancelled";
          finalReason = this.cancelReason;
        } else {
          finalStatus = "error";
          finalReason = error instanceof Error ? error.message : String(error);
        }
      } finally {
        emitProgress({ phase: "restoring", steps, progress: 0.98 });
        if (accumulationStarted) {
          try {
            await this.endAccumulation(
              finalStatus,
              initiallyLoadedOnly && finalStatus !== "complete"
            );
            updateSeen();
          } catch (error) {
            if (finalStatus === "complete") {
              finalStatus = "error";
              finalReason = error instanceof Error ? error.message : String(error);
            }
          }
        }
        const finalLoadedOnly = initiallyLoadedOnly && finalStatus !== "complete";
        if (typeof this.scanner.setRetainMissing === "function") {
          this.scanner.setRetainMissing(true);
        }
        try {
          await this.restoreViewAnchor(scrollContainer, anchor);
          this.scanner.scan?.({
            force: true,
            retainMissing: true,
            prependNew: false,
            loadedOnly: finalLoadedOnly
          });
          await this.restoreViewAnchor(scrollContainer, anchor);
          this.scanner.scan?.({
            force: true,
            retainMissing: true,
            prependNew: false,
            loadedOnly: finalLoadedOnly
          });
          updateSeen();
        } catch (_error) {
          // A route change can remove the saved anchor; the distance-from-bottom
          // fallback in restoreViewAnchor handles the normal virtualization case.
        }
        if (scrollContainer.style) {
          scrollContainer.style.scrollBehavior = originalScrollBehavior;
        }
      }

      return emitProgress({
        running: false,
        phase: finalStatus,
        status: finalStatus,
        reason: finalReason,
        steps,
        progress: finalStatus === "complete" ? 1 : this.state.progress
      });
    }

    async isGenerating() {
      for (const source of [this.adapter, this.scanner]) {
        if (typeof source?.isGenerating === "function") {
          try {
            const result = await source.isGenerating();
            if (typeof result === "boolean") return result;
          } catch (_error) {
            // Fall through to conservative DOM signals.
          }
        }
      }
      if (this.scanner?.state?.status === "generating") return true;

      const selector = [
        "button[data-testid='stop-button']",
        "button[data-testid='stop-response-button']",
        "[data-test-id='stop-button']",
        "button[aria-label*='stop generating' i]",
        "button[aria-label*='stop response' i]",
        "button[aria-label*='停止生成']",
        "button[aria-label*='停止回答']",
        ".stop-button"
      ].join(",");
      return [...document.querySelectorAll(selector)].some((element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden"
        );
      });
    }

    findScrollContainer() {
      try {
        const connectedMessage = (this.scanner?.state?.messages || []).find(
          (message) => message?.element?.isConnected
        );
        const custom = this.adapter.getScrollContainer?.(
          connectedMessage?.element || null
        );
        const normalized = this.normalizeScrollContainer(custom);
        if (normalized) return normalized;
      } catch (_error) {
        // Continue with scored DOM candidates.
      }

      const root = this.adapter.getConversationRoot?.() || document.querySelector("main");
      const candidates = new Set();
      let current = root instanceof Element ? root : null;
      while (current) {
        candidates.add(current);
        current = current.parentElement;
      }
      document
        .querySelectorAll(
          "infinite-scroller, [data-testid*='scroll' i], [data-test-id*='scroll' i], main, [role='main']"
        )
        .forEach((element) => candidates.add(element));

      let best = null;
      let bestScore = -Infinity;
      for (const element of candidates) {
        if (!(element instanceof Element)) continue;
        const style = getComputedStyle(element);
        const overflow = `${style.overflowY} ${style.overflow}`;
        const scrollRange = element.scrollHeight - element.clientHeight;
        if (element.clientHeight < 120 || scrollRange < 20) continue;
        let score = Math.min(scrollRange, 100000) / 1000;
        if (/auto|scroll|overlay/i.test(overflow)) score += 100;
        if (element === root) score += 20;
        if (root instanceof Element && element.contains(root)) score += 30;
        if (root instanceof Element && root.contains(element)) score += 10;
        if (/infinite-scroller/i.test(element.tagName)) score += 50;
        if (score > bestScore) {
          bestScore = score;
          best = element;
        }
      }
      return best || document.scrollingElement || document.documentElement;
    }

    normalizeScrollContainer(value) {
      if (!value) return null;
      if (
        value === globalThis ||
        value === document ||
        value === document.body ||
        value === document.documentElement
      ) {
        return document.scrollingElement || document.documentElement;
      }
      return value instanceof Element ? value : null;
    }

    measure(container) {
      return {
        scrollTop: Number(container.scrollTop) || 0,
        scrollHeight: Number(container.scrollHeight) || 0,
        clientHeight: Number(container.clientHeight) || globalThis.innerHeight || 0
      };
    }

    maxScrollTop(container) {
      const { scrollHeight, clientHeight } = this.measure(container);
      return Math.max(0, scrollHeight - clientHeight);
    }

    setScrollTop(container, value) {
      const top = Math.max(0, Number(value) || 0);
      if (typeof container.scrollTo === "function") container.scrollTo({ top, behavior: "auto" });
      else container.scrollTop = top;
    }

    historySnapshot(container, uniqueMessageCount = 0) {
      const measurement = this.measure(container);
      return {
        ...measurement,
        firstMessageId: this.firstMessageId(),
        uniqueMessageCount: Math.max(0, Number(uniqueMessageCount) || 0)
      };
    }

    snapshotsDiffer(left, right) {
      if (!left || !right) return true;
      return (
        left.firstMessageId !== right.firstMessageId ||
        left.uniqueMessageCount !== right.uniqueMessageCount ||
        Math.abs(left.scrollHeight - right.scrollHeight) > 2 ||
        Math.abs(left.scrollTop - right.scrollTop) > 2
      );
    }

    async waitForTopStability(
      container,
      options,
      signal,
      { startedAt, getUniqueMessageCount, onProbe } = {}
    ) {
      const stabilityMs = Math.max(250, Number(options.topStabilityMs) || 1500);
      const requiredRounds = Math.max(1, Number(options.topStableRounds) || 1);
      const configuredProbeMs = Math.max(50, Number(options.topProbeMs) || 180);
      const probeMs = Math.min(
        configuredProbeMs,
        Math.max(50, Math.floor(stabilityMs / requiredRounds))
      );
      const stabilityDeadline = Date.now() + stabilityMs;
      const runDeadline =
        (Number(startedAt) || Date.now()) + Math.max(1, Number(options.timeoutMs) || 1);
      let baseline = this.historySnapshot(
        container,
        typeof getUniqueMessageCount === "function" ? getUniqueMessageCount() : 0
      );
      let stableRounds = 0;

      while (Date.now() < stabilityDeadline) {
        if (signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (Date.now() >= runDeadline) return { status: "timeout", snapshot: baseline };

        const waitMs = Math.max(
          1,
          Math.min(probeMs, stabilityDeadline - Date.now(), runDeadline - Date.now())
        );
        await this.waitWithSignal(waitMs, signal);
        if (Date.now() >= runDeadline) return { status: "timeout", snapshot: baseline };

        if (typeof onProbe === "function") await onProbe();
        const current = this.historySnapshot(
          container,
          typeof getUniqueMessageCount === "function" ? getUniqueMessageCount() : 0
        );
        if (this.snapshotsDiffer(baseline, current) || current.scrollTop > 2) {
          return { status: "changed", snapshot: current };
        }
        baseline = current;
        stableRounds += 1;
      }

      return {
        status: stableRounds >= requiredRounds ? "stable" : "changed",
        snapshot: baseline
      };
    }

    waitWithSignal(durationMs, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const timer = globalThis.setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, Math.max(0, Number(durationMs) || 0));
        const onAbort = () => {
          globalThis.clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          reject(new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    captureViewAnchor(container) {
      const measurement = this.measure(container);
      const isDocumentScroller =
        container === document.scrollingElement ||
        container === document.documentElement ||
        container === document.body;
      const containerRect = isDocumentScroller
        ? { top: 0, bottom: globalThis.innerHeight || measurement.clientHeight }
        : container.getBoundingClientRect();
      const viewportTop = containerRect.top;
      const viewportBottom = isDocumentScroller
        ? containerRect.bottom
        : Math.min(containerRect.bottom, viewportTop + measurement.clientHeight);
      const anchorLine = viewportTop + (viewportBottom - viewportTop) * 0.2;
      const visibleMessages = (this.scanner?.state?.messages || [])
        .filter((message) => message.element?.isConnected)
        .map((message) => ({ message, rect: message.element.getBoundingClientRect() }))
        .filter(({ rect }) => rect.bottom > viewportTop && rect.top < viewportBottom)
        .sort((left, right) =>
          Math.abs(left.rect.top - anchorLine) -
          Math.abs(right.rect.top - anchorLine)
        );
      const visible = visibleMessages[0];
      return {
        messageId: visible?.message?.id || "",
        element: visible?.message?.element || null,
        viewportTop: visible?.rect?.top ?? null,
        scrollTop: measurement.scrollTop,
        scrollHeight: measurement.scrollHeight,
        distanceFromBottom: Math.max(
          0,
          measurement.scrollHeight - measurement.scrollTop - measurement.clientHeight
        )
      };
    }

    async restoreViewAnchor(container, anchor) {
      if (!anchor) return;
      const targetTop = Math.max(
        0,
        this.maxScrollTop(container) - Math.max(0, anchor.distanceFromBottom || 0)
      );
      this.setScrollTop(container, targetTop);
      await this.nextFrame();

      const currentMessage = (this.scanner?.state?.messages || []).find(
        (message) => message.id === anchor.messageId
      );
      const element = currentMessage?.element?.isConnected
        ? currentMessage.element
        : anchor.element?.isConnected
          ? anchor.element
          : null;
      if (element && Number.isFinite(anchor.viewportTop)) {
        const delta = element.getBoundingClientRect().top - anchor.viewportTop;
        this.setScrollTop(container, this.measure(container).scrollTop + delta);
        await this.nextFrame();
      }
    }

    firstMessageId() {
      const root = this.adapter.getConversationRoot?.();
      try {
        const mountedMessages = this.adapter.getMessages?.();
        if (Array.isArray(mountedMessages)) {
          const firstMounted = mountedMessages.find((message) => {
            const element = message?.element;
            if (!element?.isConnected) return false;
            return !(root instanceof Element) || root.contains(element);
          });
          if (firstMounted) return firstMounted.id || "";
        }
      } catch (_error) {
        // Fall back to the scanner's connected entries if an adapter is
        // temporarily between virtualized renders.
      }

      const message = (this.scanner?.state?.messages || []).find((item) => {
        const element = item?.element;
        if (!element?.isConnected) return false;
        return !(root instanceof Element) || root.contains(element);
      });
      return message?.id || "";
    }

    async beginAccumulation() {
      if (typeof this.scanner.setRetainMissing === "function") {
        await this.scanner.setRetainMissing(true);
      }
      if (typeof this.scanner.beginAccumulation === "function") {
        await this.scanner.beginAccumulation({ source: "history-loader" });
      } else if (typeof this.scanner.startAccumulation === "function") {
        await this.scanner.startAccumulation({ source: "history-loader" });
      }
    }

    async scanAccumulated(phase) {
      const prependNew = phase === "step" || phase === "top";
      const options = {
        force: true,
        accumulate: true,
        retainMissing: true,
        prependNew,
        loadedOnly: true,
        historyLoading: true,
        historyPhase: phase
      };
      if (typeof this.scanner.scanAccumulated === "function") {
        return this.scanner.scanAccumulated(options);
      }
      if (typeof this.scanner.accumulateScan === "function") {
        return this.scanner.accumulateScan(options);
      }
      return this.scanner.scan?.(options);
    }

    async endAccumulation(status, loadedOnly = status !== "complete") {
      const options = {
        source: "history-loader",
        status,
        commit: true,
        force: true,
        accumulate: true,
        retainMissing: true,
        prependNew: true,
        loadedOnly: Boolean(loadedOnly),
        finalizeAccumulation: true,
        historyLoading: false
      };
      if (typeof this.scanner.endAccumulation === "function") {
        return this.scanner.endAccumulation(options);
      }
      if (typeof this.scanner.finishAccumulation === "function") {
        return this.scanner.finishAccumulation(options);
      }
      return this.scanner.scan?.(options);
    }

    waitForSettle(root, options, signal) {
      return new Promise((resolve, reject) => {
        if (signal.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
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
        const finish = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          cleanup();
          reject(new DOMException("Aborted", "AbortError"));
        };
        const scheduleQuiet = () => {
          globalThis.clearTimeout(quietTimer);
          quietTimer = globalThis.setTimeout(finish, options.settleQuietMs);
        };

        signal.addEventListener("abort", onAbort, { once: true });
        try {
          observer = new MutationObserver(scheduleQuiet);
          observer.observe(target, { childList: true, subtree: true, characterData: true });
        } catch (_error) {
          observer = null;
        }
        scheduleQuiet();
        maxTimer = globalThis.setTimeout(finish, options.settleMaxMs);
      });
    }

    nextFrame() {
      return new Promise((resolve) => globalThis.requestAnimationFrame(() => resolve()));
    }
  }

  namespace.HistoryLoader = HistoryLoader;
})();
