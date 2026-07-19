(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  const { createElement, debounce, fileKindLabel, readSettings, writeSettings } = namespace.utils;
  const { ROOT_ID } = namespace.constants;
  const PANEL_MARGIN = 8;
  const PANEL_MIN_WIDTH = 300;
  const PANEL_MIN_HEIGHT = 320;
  const PANEL_COLLAPSED_WIDTH = 48;
  const PANEL_SNAP_DISTANCE = 28;

  class SidebarUI {
    constructor({
      platformId,
      platformLabel,
      onNavigate,
      onRescan,
      getDockTarget,
      onHistoryStart,
      onHistoryCancel,
      onLocalIndexToggle,
      onLocalIndexClear,
      onGlobalSearch,
      onOpenConversation
    }) {
      this.platformId = platformId;
      this.platformLabel = platformLabel;
      this.onNavigate = onNavigate;
      this.onRescan = onRescan;
      this.getDockTarget = getDockTarget;
      this.onHistoryStart = onHistoryStart;
      this.onHistoryCancel = onHistoryCancel;
      this.onLocalIndexToggle = onLocalIndexToggle;
      this.onLocalIndexClear = onLocalIndexClear;
      this.onGlobalSearch = onGlobalSearch;
      this.onOpenConversation = onOpenConversation;
      this.host = null;
      this.shadow = null;
      this.state = {
        status: "boot",
        messages: [],
        turns: [],
        attachments: [],
        loadedOnly: true
      };
      this.settings = { ...namespace.constants.DEFAULT_SETTINGS };
      this.query = "";
      this.searchEngine = namespace.SearchEngine ? new namespace.SearchEngine(this.state) : null;
      this.searchOptions = {
        scope: "current",
        regex: false,
        role: "all",
        sort: "order"
      };
      this.selectedSearchIndex = 0;
      this.globalSearchState = { query: "", status: "idle", response: null, error: null };
      this.globalSearchGeneration = 0;
      this.historyState = {
        running: false,
        phase: "idle",
        status: "idle",
        progress: 0,
        messagesSeen: 0,
        attachmentsSeen: 0
      };
      this.localIndexState = { enabled: false, ready: false, conversations: 0, messages: 0 };
      this.fileFilter = "all";
      this.expandedTurns = new Set();
      this.activeMessageId = null;
      this.layoutMode = "floating";
      this.dockTargetState = null;
      this.activePointerInteraction = null;
      this.handleViewportResize = debounce(() => this.constrainPanelToViewport(), 120);
      this.scheduleGlobalSearch = debounce(() => this.runGlobalSearch(), 180);
      this.handleGlobalShortcut = (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLocaleLowerCase() === "k") {
          event.preventDefault();
          if (this.settings.collapsed) this.setCollapsed(false);
          this.shadow?.querySelector(".cn-search")?.focus();
        }
      };
      this.handleDocumentPointerDown = (event) => {
        if (event.target !== this.host) {
          const menu = this.shadow?.querySelector(".cn-layout-menu");
          if (menu) menu.hidden = true;
        }
      };
    }

    async mount() {
      this.settings = await readSettings();
      const savedLayout = this.settings.platformLayouts?.[this.platformId];
      if (savedLayout) {
        this.layoutMode = savedLayout.mode;
        this.settings.panelRect = savedLayout.panelRect;
      }
      const existing = document.getElementById(ROOT_ID);
      if (existing) existing.remove();

      this.host = document.createElement("div");
      this.host.id = ROOT_ID;
      this.host.dataset.collapsed = String(this.settings.collapsed);
      this.host.dataset.layout = this.layoutMode;
      this.host.dataset.extensionOwned = "true";
      this.shadow = this.host.attachShadow({ mode: "closed" });

      const stylesheet = document.createElement("link");
      stylesheet.rel = "stylesheet";
      stylesheet.href = chrome.runtime.getURL("content/styles.css");
      this.shadow.append(stylesheet, this.createShell());
      document.documentElement.append(this.host);
      this.applyStoredPanelRect();
      this.bindEvents();
      globalThis.addEventListener("resize", this.handleViewportResize);
      document.addEventListener("keydown", this.handleGlobalShortcut, true);
      document.addEventListener("pointerdown", this.handleDocumentPointerDown, true);
      this.render();
    }

    createShell() {
      const shell = document.createElement("aside");
      shell.className = "cn-shell";
      shell.setAttribute("aria-label", "Chat Navigator 对话导航");
      shell.innerHTML = `
        <div class="cn-rail" aria-label="折叠导航">
          <button class="cn-icon-button cn-rail-expand" type="button" aria-label="展开 Chat Navigator" title="展开">›</button>
          <button class="cn-rail-button" type="button" data-rail-tab="outline" aria-label="展开对话目录" title="对话目录">
            <span aria-hidden="true">☷</span><span class="cn-rail-count" data-count="messages">0</span>
          </button>
          <button class="cn-rail-button" type="button" data-rail-tab="files" aria-label="展开文件索引" title="文件索引">
            <span aria-hidden="true">▱</span><span class="cn-rail-count" data-count="files">0</span>
          </button>
        </div>

        <div class="cn-panel">
          <header class="cn-header" data-drag-handle title="拖动移动侧栏；双击恢复默认位置和大小">
            <div class="cn-brand-mark" aria-hidden="true">N</div>
            <div class="cn-brand-copy">
              <div class="cn-brand-line">
                <strong>Chat Navigator</strong>
                <span class="cn-platform"></span>
              </div>
              <span class="cn-conversation-title">当前对话</span>
            </div>
            <span class="cn-drag-grip" aria-hidden="true"></span>
            <button class="cn-icon-button cn-layout-toggle" type="button" aria-label="侧栏布局" title="侧栏布局">▣</button>
            <button class="cn-icon-button cn-collapse" type="button" aria-label="折叠侧栏" title="折叠">›</button>
          </header>

          <div class="cn-layout-menu" hidden>
            <button type="button" data-layout-mode="floating">自由悬浮</button>
            <button type="button" data-layout-mode="dock-left">停靠左侧</button>
            <button type="button" data-layout-mode="dock-right">停靠右侧</button>
            <button type="button" data-layout-reset>恢复默认布局</button>
          </div>

          <section class="cn-privacy-notice" hidden>
            <div>
              <strong>内容只在本机处理</strong>
              <span>默认不保存；开启本机历史后仅保存在浏览器本地。</span>
            </div>
            <button type="button" class="cn-notice-dismiss" aria-label="关闭隐私提示">×</button>
          </section>

          <div class="cn-search-wrap">
            <span class="cn-search-icon" aria-hidden="true">⌕</span>
            <input class="cn-search" type="search" autocomplete="off" spellcheck="false" placeholder="搜索消息或文件名…" aria-label="搜索当前对话" />
            <button class="cn-search-clear" type="button" aria-label="清空搜索" title="清空" hidden>×</button>
          </div>

          <div class="cn-search-toolbar" aria-label="搜索选项">
            <button type="button" data-search-scope="current" class="is-selected">当前对话</button>
            <button type="button" data-search-scope="local" title="搜索已选择保存在本机的对话">本机历史</button>
            <span class="cn-search-toolbar-spacer"></span>
            <button type="button" data-search-role="all" class="is-selected">全部</button>
            <button type="button" data-search-role="user">我</button>
            <button type="button" data-search-role="assistant">AI</button>
            <button type="button" data-search-role="file">文件</button>
            <button type="button" data-search-regex title="正则表达式搜索">.*</button>
            <button type="button" data-search-sort title="切换结果排序">顺序</button>
          </div>

          <div class="cn-tabs" role="tablist" aria-label="内容视图">
            <button class="cn-tab" type="button" role="tab" data-tab="outline">
              目录 <span data-count="turns">0</span>
            </button>
            <button class="cn-tab" type="button" role="tab" data-tab="files">
              文件 <span data-count="files">0</span>
            </button>
          </div>

          <section class="cn-history-bar">
            <div class="cn-history-copy">
              <strong>完整历史</strong>
              <span class="cn-history-status">当前仅索引已加载内容</span>
            </div>
            <div class="cn-history-progress" hidden><i></i></div>
            <button class="cn-history-action" type="button">索引完整历史</button>
          </section>

          <main class="cn-content" tabindex="-1"></main>

          <footer class="cn-footer">
            <button class="cn-privacy-link" type="button">本地处理</button>
            <button class="cn-health" type="button" title="查看适配状态"><i></i><span>检测中</span></button>
            <span class="cn-status">正在扫描…</span>
            <button class="cn-rescan cn-icon-button" type="button" aria-label="重新扫描" title="重新扫描">↻</button>
          </footer>

          <div class="cn-modal-backdrop" hidden>
            <section class="cn-modal" role="dialog" aria-modal="true" aria-labelledby="cn-privacy-title">
              <div class="cn-modal-header">
                <h2 id="cn-privacy-title">隐私与数据说明</h2>
                <button class="cn-modal-close cn-icon-button" type="button" aria-label="关闭">×</button>
              </div>
              <ul>
                <li>只读取当前页面已经加载的消息文本与附件元数据。</li>
                <li>不向任何插件服务器发送聊天内容。</li>
                <li>默认不保存消息正文；只有你主动开启“本机历史搜索”后，才会在扩展自己的本地数据库中建立索引。</li>
                <li>只在浏览器本地保存折叠状态、侧栏位置和尺寸等界面偏好。</li>
                <li>附件链接可能过期；文件项始终可以帮助你回到原消息。</li>
              </ul>
              <section class="cn-local-index-settings">
                <div>
                  <strong>本机历史搜索</strong>
                  <span class="cn-local-index-status">默认关闭</span>
                </div>
                <label class="cn-switch">
                  <input class="cn-local-index-toggle" type="checkbox" />
                  <span aria-hidden="true"></span>
                  <b>允许在本机保存对话搜索索引</b>
                </label>
                <button class="cn-local-index-clear" type="button">清空本机索引</button>
              </section>
              <button class="cn-modal-confirm" type="button">知道了</button>
            </section>
          </div>

          <div class="cn-diagnostics-backdrop" hidden>
            <section class="cn-modal cn-diagnostics" role="dialog" aria-modal="true" aria-labelledby="cn-diagnostics-title">
              <div class="cn-modal-header">
                <h2 id="cn-diagnostics-title">适配诊断</h2>
                <button class="cn-diagnostics-close cn-icon-button" type="button" aria-label="关闭">×</button>
              </div>
              <p>以下信息不含聊天正文、搜索词或文件名，可用于反馈页面适配问题。</p>
              <pre class="cn-diagnostics-output"></pre>
              <button class="cn-diagnostics-copy" type="button">复制诊断信息</button>
            </section>
          </div>
        </div>

        <div class="cn-resize-handle cn-resize-n" data-resize-handle="n" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-ne" data-resize-handle="ne" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-e" data-resize-handle="e" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-se" data-resize-handle="se" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-s" data-resize-handle="s" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-sw" data-resize-handle="sw" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-w" data-resize-handle="w" aria-hidden="true"></div>
        <div class="cn-resize-handle cn-resize-nw" data-resize-handle="nw" aria-hidden="true"></div>`;
      return shell;
    }

    bindEvents() {
      this.shadow.querySelector(".cn-collapse").addEventListener("click", () => {
        this.setCollapsed(true);
      });
      this.shadow.querySelector(".cn-rail-expand").addEventListener("click", () => {
        this.setCollapsed(false);
      });
      this.shadow.querySelectorAll("[data-rail-tab]").forEach((button) => {
        button.addEventListener("click", () => {
          this.settings.activeTab = button.dataset.railTab;
          this.setCollapsed(false);
          this.persistSettings();
          this.render();
        });
      });
      this.shadow.querySelectorAll("[data-tab]").forEach((button) => {
        button.addEventListener("click", () => {
          this.settings.activeTab = button.dataset.tab;
          this.persistSettings();
          this.render();
        });
      });

      const search = this.shadow.querySelector(".cn-search");
      search.addEventListener("input", () => {
        this.query = search.value;
        this.selectedSearchIndex = 0;
        if (this.searchOptions.scope === "local") {
          this.invalidateGlobalSearch();
          this.scheduleGlobalSearch();
        }
        this.renderContent();
        this.updateSearchControls();
      });
      search.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          this.moveSearchSelection(event.key === "ArrowDown" ? 1 : -1);
          return;
        }
        if (event.key === "Enter") {
          const selected = this.shadow.querySelector(".cn-result.is-keyboard-selected");
          if (selected) {
            event.preventDefault();
            selected.click();
          }
          return;
        }
        if (event.key === "Escape" && this.query) {
          event.preventDefault();
          this.clearSearch();
        }
      });
      this.shadow.querySelector(".cn-search-clear").addEventListener("click", () => {
        this.clearSearch();
        search.focus();
      });
      this.shadow.querySelectorAll("[data-search-scope]").forEach((button) => {
        button.addEventListener("click", () => {
          this.searchOptions.scope = button.dataset.searchScope;
          if (this.searchOptions.scope === "local") this.searchOptions.regex = false;
          this.selectedSearchIndex = 0;
          if (this.searchOptions.scope === "local" && this.query.trim()) {
            this.invalidateGlobalSearch();
            this.scheduleGlobalSearch();
          }
          this.render();
        });
      });
      this.shadow.querySelectorAll("[data-search-role]").forEach((button) => {
        button.addEventListener("click", () => {
          this.searchOptions.role = button.dataset.searchRole;
          this.selectedSearchIndex = 0;
          if (this.searchOptions.scope === "local" && this.query.trim()) {
            this.invalidateGlobalSearch();
            this.scheduleGlobalSearch();
          }
          this.render();
        });
      });
      this.shadow.querySelector("[data-search-regex]").addEventListener("click", () => {
        this.searchOptions.regex = !this.searchOptions.regex;
        this.selectedSearchIndex = 0;
        if (this.searchOptions.scope === "local" && this.query.trim()) {
          this.invalidateGlobalSearch();
          this.scheduleGlobalSearch();
        }
        this.render();
      });
      this.shadow.querySelector("[data-search-sort]").addEventListener("click", () => {
        this.searchOptions.sort = this.searchOptions.sort === "order" ? "relevance" : "order";
        this.selectedSearchIndex = 0;
        this.render();
      });
      this.shadow.querySelector(".cn-rescan").addEventListener("click", () => {
        this.setTransientStatus("正在重新扫描…");
        this.onRescan?.();
      });
      this.shadow.querySelector(".cn-history-action").addEventListener("click", () => {
        if (this.historyState.running) this.onHistoryCancel?.();
        else this.onHistoryStart?.();
      });

      this.shadow.querySelector(".cn-notice-dismiss").addEventListener("click", () => {
        this.settings.privacyNoticeDismissed = true;
        this.persistSettings();
        this.renderPrivacyNotice();
      });
      this.shadow.querySelector(".cn-privacy-link").addEventListener("click", () => {
        this.togglePrivacyModal(true);
      });
      this.shadow.querySelector(".cn-modal-close").addEventListener("click", () => {
        this.togglePrivacyModal(false);
      });
      this.shadow.querySelector(".cn-modal-confirm").addEventListener("click", () => {
        this.togglePrivacyModal(false);
      });
      this.shadow.querySelector(".cn-modal-backdrop").addEventListener("click", (event) => {
        if (event.target === event.currentTarget) this.togglePrivacyModal(false);
      });
      this.shadow.querySelector(".cn-local-index-toggle").addEventListener("change", (event) => {
        const toggle = event.currentTarget;
        const enabled = Boolean(toggle.checked);
        toggle.disabled = true;
        Promise.resolve(this.onLocalIndexToggle?.(enabled)).catch(() => {
          toggle.checked = Boolean(this.localIndexState.enabled);
          this.setTransientStatus("本机索引设置失败");
        }).finally(() => {
          this.renderLocalIndexState();
        });
      });
      this.shadow.querySelector(".cn-local-index-clear").addEventListener("click", () => {
        Promise.resolve(this.onLocalIndexClear?.()).catch(() => {
          this.setTransientStatus("清空本机索引失败");
        });
      });

      this.shadow.querySelector(".cn-health").addEventListener("click", () => {
        this.toggleDiagnosticsModal(true);
      });
      this.shadow.querySelector(".cn-diagnostics-close").addEventListener("click", () => {
        this.toggleDiagnosticsModal(false);
      });
      this.shadow.querySelector(".cn-diagnostics-backdrop").addEventListener("click", (event) => {
        if (event.target === event.currentTarget) this.toggleDiagnosticsModal(false);
      });
      this.shadow.querySelector(".cn-diagnostics-copy").addEventListener("click", () => {
        this.copyDiagnostics();
      });

      const layoutMenu = this.shadow.querySelector(".cn-layout-menu");
      this.shadow.querySelector(".cn-layout-toggle").addEventListener("click", (event) => {
        event.stopPropagation();
        layoutMenu.hidden = !layoutMenu.hidden;
      });
      layoutMenu.querySelectorAll("[data-layout-mode]").forEach((button) => {
        button.addEventListener("click", () => {
          this.setLayoutMode(button.dataset.layoutMode);
          layoutMenu.hidden = true;
        });
      });
      layoutMenu.querySelector("[data-layout-reset]").addEventListener("click", () => {
        this.resetPanelRect();
        layoutMenu.hidden = true;
      });
      this.shadow.addEventListener("click", (event) => {
        if (!event.target.closest(".cn-layout-menu, .cn-layout-toggle")) {
          layoutMenu.hidden = true;
        }
      });

      const dragHandle = this.shadow.querySelector("[data-drag-handle]");
      dragHandle.addEventListener("pointerdown", (event) => {
        if (event.target.closest("button, a, input, textarea, select, [role='button']")) return;
        this.beginPointerInteraction("drag", "", event);
      });
      dragHandle.addEventListener("dblclick", (event) => {
        if (event.target.closest("button, a, input, textarea, select, [role='button']")) return;
        event.preventDefault();
        this.resetPanelRect();
      });
      this.shadow.querySelectorAll("[data-resize-handle]").forEach((handle) => {
        handle.addEventListener("pointerdown", (event) => {
          this.beginPointerInteraction("resize", handle.dataset.resizeHandle, event);
        });
      });

      this.shadow.querySelector(".cn-content").addEventListener("click", (event) => {
        const conversationTarget = event.target.closest("[data-conversation-key]");
        if (conversationTarget) {
          void Promise.resolve(
            this.onOpenConversation?.({
              conversationKey: conversationTarget.dataset.conversationKey,
              url: conversationTarget.dataset.conversationUrl || "",
              messageId: conversationTarget.dataset.messageId || "",
              ...this.getNavigationOptions(conversationTarget)
            })
          ).catch(() => this.setTransientStatus("未能打开该搜索结果", 2200));
          return;
        }
        const turnToggle = event.target.closest("[data-turn-toggle]");
        if (turnToggle) {
          const turnId = turnToggle.dataset.turnToggle;
          if (this.expandedTurns.has(turnId)) this.expandedTurns.delete(turnId);
          else this.expandedTurns.add(turnId);
          this.renderContent();
          return;
        }
        const filter = event.target.closest("[data-file-filter]");
        if (filter) {
          this.fileFilter = filter.dataset.fileFilter;
          this.renderContent();
          return;
        }
        const target = event.target.closest("[data-message-id]");
        if (target) {
          void Promise.resolve(
            this.onNavigate?.(
              target.dataset.messageId,
              this.getNavigationOptions(target)
            )
          ).catch(() => this.setTransientStatus("未能定位该消息", 2200));
        }
      });
    }

    getNavigationOptions(element) {
      if (!(element instanceof Element)) return {};
      const matchStart = Number(element.dataset.matchStart);
      const matchLength = Number(element.dataset.matchLength);
      if (!Number.isFinite(matchStart) || matchStart < 0) return {};
      return {
        matchStart: Math.trunc(matchStart),
        matchLength: Number.isFinite(matchLength) && matchLength > 0
          ? Math.trunc(matchLength)
          : 1
      };
    }

    updateState(state) {
      this.state = state;
      this.searchEngine?.update(state);
      this.render();
    }

    setHistoryState(state = {}) {
      this.historyState = { ...this.historyState, ...state };
      this.renderHistoryState();
      this.updateStatus();
    }

    setLocalIndexState(state = {}) {
      this.localIndexState = {
        ...this.localIndexState,
        ...state,
        ready: true,
        error: Boolean(state.error)
      };
      this.renderLocalIndexState();
      this.updateSearchControls();
      if (this.searchOptions.scope === "local" && this.query.trim()) {
        this.invalidateGlobalSearch();
        this.scheduleGlobalSearch();
      }
    }

    resetForRoute() {
      this.query = "";
      this.fileFilter = "all";
      this.expandedTurns.clear();
      this.activeMessageId = null;
      this.historyState = {
        running: false,
        phase: "idle",
        status: "idle",
        progress: 0,
        messagesSeen: 0,
        attachmentsSeen: 0
      };
      this.globalSearchState = { query: "", status: "idle", response: null, error: null };
      this.invalidateGlobalSearch();
      this.render();
    }

    setActiveMessage(messageId) {
      this.activeMessageId = messageId;
      this.shadow?.querySelectorAll("[data-message-id]").forEach((element) => {
        element.classList.toggle("is-active", element.dataset.messageId === messageId);
      });
      const message = this.state.messages.find((item) => item.id === messageId);
      this.shadow?.querySelectorAll("[data-turn-row]").forEach((element) => {
        element.classList.toggle("is-active", element.dataset.turnRow === message?.turnId);
      });
    }

    setCollapsed(collapsed) {
      this.settings.collapsed = collapsed;
      this.host.dataset.collapsed = String(collapsed);
      this.applyLayoutMode();
      this.persistSettings();
    }

    setLayoutMode(mode, { persist = true } = {}) {
      const nextMode = ["floating", "dock-left", "dock-right"].includes(mode)
        ? mode
        : "floating";
      if (nextMode !== this.layoutMode && this.layoutMode === "floating") {
        this.settings.panelRect = this.getCurrentPanelRect();
      }
      this.layoutMode = nextMode;
      this.applyLayoutMode();
      this.renderLayoutControls();
      if (persist) this.persistSettings();
    }

    applyLayoutMode() {
      if (!this.host?.isConnected) return;
      this.host.dataset.layout = this.layoutMode;
      if (this.layoutMode === "floating") {
        this.clearDockCompensation();
        if (this.settings.panelRect) {
          this.applyPanelRect(this.normalizePanelRect(this.settings.panelRect));
        } else {
          this.clearPanelRectStyles();
          if (this.settings.collapsed) this.host.style.width = `${PANEL_COLLAPSED_WIDTH}px`;
        }
        return;
      }
      this.applyDockedGeometry();
      this.applyDockCompensation();
    }

    applyDockedGeometry() {
      const bounds = this.getViewportBounds();
      const preferred = this.normalizePanelRect(
        this.settings.panelRect || { width: 360, height: bounds.maxHeight }
      );
      const width = this.settings.collapsed
        ? PANEL_COLLAPSED_WIDTH
        : this.clamp(preferred.width, bounds.minWidth, Math.max(bounds.minWidth, bounds.width - PANEL_MARGIN));
      this.host.style.top = "0px";
      this.host.style.bottom = "0px";
      this.host.style.height = `${bounds.height}px`;
      this.host.style.width = `${width}px`;
      if (this.layoutMode === "dock-left") {
        this.host.style.left = "0px";
        this.host.style.right = "auto";
      } else {
        this.host.style.left = "auto";
        this.host.style.right = "0px";
      }
    }

    applyDockCompensation() {
      if (!["dock-left", "dock-right"].includes(this.layoutMode) || !this.host?.isConnected) {
        this.clearDockCompensation();
        return;
      }
      const target = this.getDockTarget?.();
      if (!(target instanceof HTMLElement) || target === this.host || this.host.contains(target)) {
        this.clearDockCompensation();
        return;
      }
      if (this.dockTargetState?.target !== target) {
        this.clearDockCompensation();
        const computed = globalThis.getComputedStyle(target);
        this.dockTargetState = {
          target,
          paddingLeft: target.style.paddingLeft,
          paddingRight: target.style.paddingRight,
          transition: target.style.transition,
          basePaddingLeft: Number.parseFloat(computed.paddingLeft) || 0,
          basePaddingRight: Number.parseFloat(computed.paddingRight) || 0,
          appliedPaddingLeft: null,
          appliedPaddingRight: null
        };
      }
      const state = this.dockTargetState;
      if (
        state.appliedPaddingLeft !== null &&
        state.target.style.paddingLeft !== state.appliedPaddingLeft
      ) {
        state.paddingLeft = state.target.style.paddingLeft;
      }
      if (
        state.appliedPaddingRight !== null &&
        state.target.style.paddingRight !== state.appliedPaddingRight
      ) {
        state.paddingRight = state.target.style.paddingRight;
      }
      state.target.style.paddingLeft = state.paddingLeft;
      state.target.style.paddingRight = state.paddingRight;
      const computed = globalThis.getComputedStyle(state.target);
      state.basePaddingLeft = Number.parseFloat(computed.paddingLeft) || 0;
      state.basePaddingRight = Number.parseFloat(computed.paddingRight) || 0;
      const width = this.host.getBoundingClientRect().width + PANEL_MARGIN;
      state.target.style.paddingLeft = this.layoutMode === "dock-left"
        ? `${state.basePaddingLeft + width}px`
        : state.paddingLeft;
      state.target.style.paddingRight = this.layoutMode === "dock-right"
        ? `${state.basePaddingRight + width}px`
        : state.paddingRight;
      state.appliedPaddingLeft = state.target.style.paddingLeft;
      state.appliedPaddingRight = state.target.style.paddingRight;
    }

    clearDockCompensation() {
      const state = this.dockTargetState;
      if (!state) return;
      if (
        state.appliedPaddingLeft === null ||
        state.target.style.paddingLeft === state.appliedPaddingLeft
      ) {
        state.target.style.paddingLeft = state.paddingLeft;
      }
      if (
        state.appliedPaddingRight === null ||
        state.target.style.paddingRight === state.appliedPaddingRight
      ) {
        state.target.style.paddingRight = state.paddingRight;
      }
      state.target.style.transition = state.transition;
      this.dockTargetState = null;
    }

    renderLayoutControls() {
      this.shadow?.querySelectorAll("[data-layout-mode]").forEach((button) => {
        const selected = button.dataset.layoutMode === this.layoutMode;
        button.classList.toggle("is-selected", selected);
        button.setAttribute("aria-pressed", String(selected));
      });
    }

    getViewportBounds() {
      const width = Math.max(
        1,
        document.documentElement.clientWidth || globalThis.innerWidth || 1
      );
      const height = Math.max(
        1,
        document.documentElement.clientHeight || globalThis.innerHeight || 1
      );
      const maxWidth = Math.max(1, width - PANEL_MARGIN * 2);
      const maxHeight = Math.max(1, height - PANEL_MARGIN * 2);
      return {
        width,
        height,
        maxWidth,
        maxHeight,
        minWidth: Math.min(PANEL_MIN_WIDTH, maxWidth),
        minHeight: Math.min(PANEL_MIN_HEIGHT, maxHeight)
      };
    }

    clamp(value, minimum, maximum) {
      return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
    }

    normalizePanelRect(rect) {
      const bounds = this.getViewportBounds();
      const numberOr = (value, fallback) => (Number.isFinite(value) ? value : fallback);
      const fallbackWidth = Math.min(360, bounds.maxWidth);
      const fallbackHeight = bounds.maxHeight;
      const width = this.clamp(
        numberOr(rect?.width, fallbackWidth),
        bounds.minWidth,
        bounds.maxWidth
      );
      const height = this.clamp(
        numberOr(rect?.height, fallbackHeight),
        bounds.minHeight,
        bounds.maxHeight
      );
      const fallbackX = Math.max(PANEL_MARGIN, bounds.width - PANEL_MARGIN - width);
      const x = this.clamp(
        numberOr(rect?.x, fallbackX),
        PANEL_MARGIN,
        bounds.width - PANEL_MARGIN - width
      );
      const y = this.clamp(
        numberOr(rect?.y, PANEL_MARGIN),
        PANEL_MARGIN,
        bounds.height - PANEL_MARGIN - height
      );
      return { x, y, width, height };
    }

    getCurrentPanelRect() {
      const rect = this.host.getBoundingClientRect();
      return this.normalizePanelRect({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height
      });
    }

    applyPanelRect(rect) {
      if (!rect) return;
      const renderedWidth = this.settings.collapsed ? PANEL_COLLAPSED_WIDTH : rect.width;
      const bounds = this.getViewportBounds();
      const rightGap = bounds.width - (rect.x + rect.width);
      const collapsedX = rightGap <= rect.x
        ? rect.x + rect.width - PANEL_COLLAPSED_WIDTH
        : rect.x;
      const renderedX = this.settings.collapsed
        ? this.clamp(collapsedX, PANEL_MARGIN, bounds.width - PANEL_MARGIN - renderedWidth)
        : rect.x;
      this.host.style.left = `${renderedX}px`;
      this.host.style.top = `${rect.y}px`;
      this.host.style.right = "auto";
      this.host.style.bottom = "auto";
      this.host.style.width = `${renderedWidth}px`;
      this.host.style.height = `${rect.height}px`;
    }

    clearPanelRectStyles() {
      ["left", "top", "right", "bottom", "width", "height"].forEach((property) => {
        this.host.style[property] = "";
      });
    }

    applyStoredPanelRect() {
      this.applyLayoutMode();
    }

    beginPointerInteraction(kind, direction, event) {
      if (this.settings.collapsed || event.button !== 0 || event.isPrimary === false) return;
      event.preventDefault();
      event.stopPropagation();

      const target = event.currentTarget;
      const startRect = this.getCurrentPanelRect();
      const startedLayoutMode = this.layoutMode;
      this.host.dataset.interacting = kind;
      this.activePointerInteraction = {
        kind,
        direction,
        pointerId: event.pointerId,
        pointerX: event.clientX,
        pointerY: event.clientY,
        startRect,
        lastRect: startRect,
        moved: false
      };

      const move = (moveEvent) => {
        const interaction = this.activePointerInteraction;
        if (!interaction || moveEvent.pointerId !== interaction.pointerId) return;
        moveEvent.preventDefault();
        const distance = Math.hypot(
          moveEvent.clientX - interaction.pointerX,
          moveEvent.clientY - interaction.pointerY
        );
        if (!interaction.moved && distance < 3) return;
        interaction.moved = true;
        if (interaction.kind === "drag" && this.layoutMode !== "floating") {
          this.layoutMode = "floating";
          this.host.dataset.layout = "floating";
          this.clearDockCompensation();
        }
        const nextRect = this.calculateInteractionRect(interaction, moveEvent);
        interaction.lastRect = nextRect;
        this.applyPanelRect(nextRect);
      };
      const finish = (finishEvent) => {
        const interaction = this.activePointerInteraction;
        if (!interaction || finishEvent.pointerId !== interaction.pointerId) return;
        target.removeEventListener("pointermove", move);
        target.removeEventListener("pointerup", finish);
        target.removeEventListener("pointercancel", finish);
        target.removeEventListener("lostpointercapture", finish);
        const shouldPersist = interaction.moved;
        this.activePointerInteraction = null;
        delete this.host.dataset.interacting;
        try {
          if (target.hasPointerCapture(finishEvent.pointerId)) {
            target.releasePointerCapture(finishEvent.pointerId);
          }
        } catch (_error) {
          // Pointer capture may already have been released by the browser.
        }
        if (shouldPersist) {
          this.settings.panelRect = this.getCurrentPanelRect();
          if (interaction.kind === "drag") {
            const rect = this.host.getBoundingClientRect();
            const nearLeft = rect.left <= PANEL_SNAP_DISTANCE;
            const nearRight = globalThis.innerWidth - rect.right <= PANEL_SNAP_DISTANCE;
            if (nearLeft) this.layoutMode = "dock-left";
            else if (nearRight) this.layoutMode = "dock-right";
          } else if (startedLayoutMode !== "floating") {
            this.layoutMode = startedLayoutMode;
          }
          this.applyLayoutMode();
          this.renderLayoutControls();
          this.persistSettings();
        }
      };

      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", finish);
      target.addEventListener("pointercancel", finish);
      target.addEventListener("lostpointercapture", finish);
      try {
        target.setPointerCapture(event.pointerId);
      } catch (_error) {
        // Older environments can still finish while the pointer stays over the handle.
      }
    }

    calculateInteractionRect(interaction, event) {
      const bounds = this.getViewportBounds();
      const deltaX = event.clientX - interaction.pointerX;
      const deltaY = event.clientY - interaction.pointerY;
      const start = interaction.startRect;
      if (
        interaction.kind === "resize" &&
        this.layoutMode === "dock-left" &&
        interaction.direction === "e"
      ) {
        const width = this.clamp(start.width + deltaX, bounds.minWidth, bounds.width - PANEL_MARGIN);
        return { x: 0, y: 0, width, height: bounds.height };
      }
      if (
        interaction.kind === "resize" &&
        this.layoutMode === "dock-right" &&
        interaction.direction === "w"
      ) {
        const width = this.clamp(start.width - deltaX, bounds.minWidth, bounds.width - PANEL_MARGIN);
        return { x: bounds.width - width, y: 0, width, height: bounds.height };
      }
      if (interaction.kind === "drag") {
        return {
          x: this.clamp(
            start.x + deltaX,
            PANEL_MARGIN,
            bounds.width - PANEL_MARGIN - start.width
          ),
          y: this.clamp(
            start.y + deltaY,
            PANEL_MARGIN,
            bounds.height - PANEL_MARGIN - start.height
          ),
          width: start.width,
          height: start.height
        };
      }

      const direction = interaction.direction;
      const startRight = start.x + start.width;
      const startBottom = start.y + start.height;
      let x = start.x;
      let y = start.y;
      let width = start.width;
      let height = start.height;

      if (direction.includes("w")) {
        x = this.clamp(
          start.x + deltaX,
          PANEL_MARGIN,
          startRight - bounds.minWidth
        );
        width = startRight - x;
      } else if (direction.includes("e")) {
        width = this.clamp(
          start.width + deltaX,
          bounds.minWidth,
          bounds.width - PANEL_MARGIN - start.x
        );
      }

      if (direction.includes("n")) {
        y = this.clamp(
          start.y + deltaY,
          PANEL_MARGIN,
          startBottom - bounds.minHeight
        );
        height = startBottom - y;
      } else if (direction.includes("s")) {
        height = this.clamp(
          start.height + deltaY,
          bounds.minHeight,
          bounds.height - PANEL_MARGIN - start.y
        );
      }

      return this.normalizePanelRect({ x, y, width, height });
    }

    constrainPanelToViewport() {
      if (!this.host?.isConnected) return;
      this.applyLayoutMode();
    }

    resetPanelRect() {
      this.layoutMode = "floating";
      this.settings.panelRect = null;
      this.clearDockCompensation();
      this.clearPanelRectStyles();
      this.host.dataset.layout = "floating";
      this.renderLayoutControls();
      this.persistSettings();
      this.setTransientStatus("已恢复默认位置和大小");
      globalThis.setTimeout(() => this.updateStatus(), 1300);
    }

    persistSettings() {
      this.settings.platformLayouts = {
        ...(this.settings.platformLayouts || {}),
        [this.platformId]: {
          mode: this.layoutMode,
          panelRect: this.settings.panelRect
        }
      };
      writeSettings(this.settings);
    }

    render() {
      if (!this.shadow) return;
      this.host.dataset.collapsed = String(this.settings.collapsed);
      this.host.dataset.layout = this.layoutMode;
      this.shadow.querySelector(".cn-platform").textContent = this.platformLabel;
      const title = this.state.conversationTitle || "当前对话";
      const titleElement = this.shadow.querySelector(".cn-conversation-title");
      titleElement.textContent = title;
      titleElement.title = title;

      const counts = {
        messages: this.state.messages.length,
        turns: this.state.turns.length,
        files: this.state.attachments.length
      };
      Object.entries(counts).forEach(([key, value]) => {
        this.shadow.querySelectorAll(`[data-count='${key}']`).forEach((element) => {
          element.textContent = String(value);
        });
      });

      this.shadow.querySelectorAll("[data-tab]").forEach((button) => {
        const selected = button.dataset.tab === this.settings.activeTab;
        button.classList.toggle("is-selected", selected);
        button.setAttribute("aria-selected", String(selected));
      });
      this.renderPrivacyNotice();
      this.updateSearchControls();
      this.renderHistoryState();
      this.renderLocalIndexState();
      this.renderHealth();
      this.updateStatus();
      this.renderContent();
      this.applyDockCompensation();
      this.renderLayoutControls();
    }

    renderPrivacyNotice() {
      this.shadow.querySelector(".cn-privacy-notice").hidden =
        this.settings.privacyNoticeDismissed;
    }

    updateSearchControls() {
      const input = this.shadow.querySelector(".cn-search");
      if (input.value !== this.query) input.value = this.query;
      this.shadow.querySelector(".cn-search-clear").hidden = !this.query;
      this.shadow.querySelectorAll("[data-search-scope]").forEach((button) => {
        const selected = button.dataset.searchScope === this.searchOptions.scope;
        button.classList.toggle("is-selected", selected);
        button.setAttribute("aria-pressed", String(selected));
      });
      this.shadow.querySelectorAll("[data-search-role]").forEach((button) => {
        const selected = button.dataset.searchRole === this.searchOptions.role;
        button.classList.toggle("is-selected", selected);
        button.setAttribute("aria-pressed", String(selected));
      });
      const regex = this.shadow.querySelector("[data-search-regex]");
      regex.classList.toggle("is-selected", this.searchOptions.regex);
      regex.setAttribute("aria-pressed", String(this.searchOptions.regex));
      regex.hidden = this.searchOptions.scope === "local";
      const sort = this.shadow.querySelector("[data-search-sort]");
      sort.textContent = this.searchOptions.sort === "relevance" ? "相关" : "顺序";
      sort.classList.toggle("is-selected", this.searchOptions.sort === "relevance");
      sort.hidden = this.searchOptions.scope === "local";
      const localScope = this.shadow.querySelector("[data-search-scope='local']");
      localScope.classList.toggle("is-unavailable", !this.localIndexState.enabled);
      localScope.title = this.localIndexState.enabled
        ? "搜索已保存在本机的对话"
        : "请先在“本地处理”中开启本机历史搜索";
    }

    renderHistoryState() {
      if (!this.shadow) return;
      const status = this.shadow.querySelector(".cn-history-status");
      const action = this.shadow.querySelector(".cn-history-action");
      const progress = this.shadow.querySelector(".cn-history-progress");
      const progressValue = Number(this.historyState.progress) || 0;
      const percent = Math.round(Math.max(0, Math.min(100, progressValue <= 1 ? progressValue * 100 : progressValue)));
      progress.hidden = !this.historyState.running;
      progress.querySelector("i").style.width = `${percent}%`;
      if (this.historyState.running) {
        status.textContent = `正在加载更早内容 · ${this.historyState.messagesSeen || 0} 条`;
        action.textContent = "取消";
      } else if (
        this.historyState.status === "complete" ||
        this.historyState.phase === "complete" ||
        this.state.loadedOnly === false
      ) {
        status.textContent = `已完成 · ${this.state.messages.length} 条消息`;
        action.textContent = "重新索引";
      } else if (this.historyState.status === "cancelled") {
        status.textContent = "已取消，保留当前已加载结果";
        action.textContent = "继续索引";
      } else if (this.historyState.status === "blocked") {
        status.textContent = this.historyState.reason === "generating"
          ? "对话正在生成，结束后可重试"
          : "当前无法继续加载，可稍后重试";
        action.textContent = "重试";
      } else if (this.historyState.status === "timeout") {
        status.textContent = "已达到本次加载上限，可继续索引";
        action.textContent = "继续索引";
      } else if (this.historyState.status === "error") {
        status.textContent = "加载失败，可重试";
        action.textContent = "重试";
      } else {
        status.textContent = "当前仅索引已加载内容";
        action.textContent = "索引完整历史";
      }
    }

    renderLocalIndexState() {
      if (!this.shadow) return;
      const toggle = this.shadow.querySelector(".cn-local-index-toggle");
      toggle.checked = Boolean(this.localIndexState.enabled);
      toggle.disabled = !this.localIndexState.ready || Boolean(this.localIndexState.error);
      const conversations =
        this.localIndexState.conversations ??
        this.localIndexState.conversationCount ??
        this.localIndexState.stats?.conversations ??
        0;
      this.shadow.querySelector(".cn-local-index-status").textContent = this.localIndexState.error
        ? "本机索引不可用"
        : this.localIndexState.enabled
          ? `已开启 · ${conversations} 个对话`
          : conversations > 0
            ? `已关闭 · 保留 ${conversations} 个对话`
            : "默认关闭 · 无已保存索引";
      const clear = this.shadow.querySelector(".cn-local-index-clear");
      clear.disabled = !conversations || Boolean(this.localIndexState.error);
    }

    getHealthState() {
      if (["boot", "scanning"].includes(this.state.status)) {
        return { level: "checking", label: "检测中" };
      }
      if (this.state.status === "error") return { level: "error", label: "适配异常" };
      if (this.state.status === "empty") return { level: "warning", label: "未识别" };
      const roles = new Set(this.state.messages.map((message) => message.role));
      if (roles.has("user") && roles.has("assistant")) {
        return { level: "healthy", label: "适配正常" };
      }
      return { level: "warning", label: "部分识别" };
    }

    renderHealth() {
      if (!this.shadow) return;
      const health = this.getHealthState();
      const button = this.shadow.querySelector(".cn-health");
      button.dataset.level = health.level;
      button.querySelector("span").textContent = health.label;
    }

    updateStatus() {
      const status = this.shadow.querySelector(".cn-status");
      if (this.state.status === "error") {
        status.textContent = "扫描失败，可重试";
        status.title = this.state.error || "未知错误";
      } else if (this.state.status === "boot" || this.state.status === "scanning") {
        status.textContent = "正在扫描…";
        status.removeAttribute("title");
      } else if (this.state.status === "empty") {
        status.textContent = "暂未识别到消息";
        status.removeAttribute("title");
      } else {
        status.textContent = `已索引 ${this.state.messages.length} 条 · ${
          this.state.loadedOnly === false ? "完整历史" : "仅已加载内容"
        }`;
        status.removeAttribute("title");
      }
    }

    setTransientStatus(text, duration = 1600) {
      globalThis.clearTimeout(this.transientStatusTimer);
      this.shadow.querySelector(".cn-status").textContent = text;
      if (duration > 0) {
        this.transientStatusTimer = globalThis.setTimeout(() => this.updateStatus(), duration);
      }
    }

    renderContent() {
      const content = this.shadow.querySelector(".cn-content");
      content.replaceChildren();
      if (this.state.status === "error") {
        content.append(
          this.createEmptyState("扫描遇到问题", "页面结构可能发生了变化，请尝试重新扫描。", true)
        );
        return;
      }
      if (this.query.trim()) {
        this.renderSearchResults(content);
      } else if (this.settings.activeTab === "files") {
        this.renderFiles(content);
      } else {
        this.renderOutline(content);
      }
      this.setActiveMessage(this.activeMessageId);
    }

    renderOutline(container) {
      if (this.state.turns.length === 0) {
        container.append(
          this.createEmptyState(
            "还没有可用目录",
            "打开一个对话或等待消息加载完成，然后点击重新扫描。",
            true
          )
        );
        return;
      }

      const list = createElement("div", "cn-outline-list");
      this.state.turns.forEach((turn) => {
        const row = createElement("section", "cn-turn");
        row.dataset.turnRow = turn.id;
        const header = createElement("div", "cn-turn-header");
        const expanded = this.expandedTurns.has(turn.id);
        const toggle = createElement("button", "cn-turn-toggle", expanded ? "−" : "+");
        toggle.type = "button";
        toggle.dataset.turnToggle = turn.id;
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.setAttribute("aria-label", `${expanded ? "收起" : "展开"}第 ${turn.order + 1} 轮`);

        const primaryId = turn.userMessageId || turn.allMessageIds[0];
        const jump = createElement("button", "cn-turn-jump");
        jump.type = "button";
        jump.dataset.messageId = primaryId;
        const number = createElement("span", "cn-turn-number", String(turn.order + 1).padStart(2, "0"));
        const title = createElement("span", "cn-turn-title", turn.title);
        jump.append(number, title);
        header.append(toggle, jump);
        row.append(header);

        if (expanded) {
          const children = createElement("div", "cn-turn-children");
          turn.allMessageIds.forEach((messageId) => {
            const message = this.state.messages.find((item) => item.id === messageId);
            if (!message) return;
            const child = createElement("button", "cn-message-jump");
            child.type = "button";
            child.dataset.messageId = message.id;
            child.append(
              createElement(
                "span",
                `cn-role cn-role-${message.role}`,
                message.role === "user" ? "我" : "AI"
              ),
              createElement("span", "cn-message-preview", message.preview)
            );
            children.append(child);
          });
          row.append(children);
        }
        list.append(row);
      });
      container.append(list);
    }

    renderSearchResults(container) {
      const query = this.query.trim();
      if (this.searchOptions.scope === "local") {
        this.renderGlobalSearchResults(container, query);
        return;
      }

      if (!this.searchEngine) {
        container.append(this.createEmptyState("搜索模块未就绪", "请重新加载扩展后再试。"));
        return;
      }
      const roles = this.searchOptions.role === "all"
        ? ["user", "assistant", "file"]
        : [this.searchOptions.role];
      const output = this.searchEngine.search(query, {
        regex: this.searchOptions.regex,
        roles,
        sort: this.searchOptions.sort,
        contextChars: 48,
        maxSnippets: 2,
        limit: 250
      });
      if (!output.ok) {
        const error = this.createEmptyState("搜索表达式有误", output.error?.message || "请检查搜索条件。" );
        if (output.error?.details) error.title = output.error.details;
        container.append(error);
        return;
      }

      container.append(
        createElement(
          "div",
          "cn-results-summary",
          `“${query}” · ${output.total} 项 · ${output.results.reduce((sum, item) => sum + item.matchCount, 0)} 处命中`
        )
      );
      if (output.results.length === 0) {
        container.append(
          this.createEmptyState("没有找到", "试试更短的关键词，或先滚动页面加载更早的内容。")
        );
        return;
      }

      const list = createElement("div", "cn-results-list");
      output.results.forEach((result, index) => {
        const button = createElement("button", "cn-result");
        button.type = "button";
        button.dataset.searchIndex = String(index);
        button.classList.toggle("is-keyboard-selected", index === this.selectedSearchIndex);
        const message = result.message || this.state.messages.find(
          (item) => item.id === result.attachment?.messageId
        );
        button.dataset.messageId = result.messageId || message?.id || "";
        const primaryMatch = result.type === "file" ? null : result.matches?.[0];
        if (Number.isFinite(primaryMatch?.index)) {
          button.dataset.matchStart = String(Math.max(0, Math.trunc(primaryMatch.index)));
          button.dataset.matchLength = String(
            Math.max(1, Math.trunc(primaryMatch.length || 1))
          );
        }

        const meta = createElement("div", "cn-result-meta");
        const roleText =
          result.type === "file" ? "文件" : result.role === "user" ? "我" : "AI";
        meta.append(
          createElement("span", `cn-role cn-role-${result.type === "file" ? "file" : result.role}`, roleText),
          createElement("span", "", `第 ${(message?.turnOrder ?? result.item?.turnOrder ?? 0) + 1} 轮`),
          createElement("span", "cn-result-hits", `${result.matchCount} 处`)
        );
        const snippet = createElement("div", "cn-result-snippet");
        const snippetData = result.snippets?.[0] || {
          text: result.snippet || result.text || result.item?.name || "",
          highlights: []
        };
        this.appendHighlightedRanges(snippet, snippetData.text, snippetData.highlights || []);
        button.append(meta, snippet);
        list.append(button);
      });
      container.append(list);
    }

    async runGlobalSearch() {
      const query = this.query.trim();
      if (this.searchOptions.scope !== "local" || !query) return;
      if (!this.localIndexState.enabled) {
        this.globalSearchState = { query, status: "disabled", response: null, error: null };
        this.renderContent();
        return;
      }
      if (this.searchOptions.regex) {
        this.globalSearchState = {
          query,
          status: "error",
          response: null,
          error: "本机历史搜索暂不支持正则；切回“当前对话”即可使用。"
        };
        this.renderContent();
        return;
      }
      const requestId = ++this.globalSearchGeneration;
      this.globalSearchRequestId = requestId;
      this.globalSearchState = { query, status: "loading", response: null, error: null };
      this.renderContent();
      try {
        const role = this.searchOptions.role;
        const parsed = this.searchEngine?.parseQuery(query, { regex: false });
        const options = {
          limit: 200,
          mode: "all",
          terms: parsed?.ok ? parsed.terms.map((term) => term.value) : [],
          platform: this.platformId
        };
        if (role === "file") options.types = ["attachment"];
        else if (role !== "all") {
          options.types = ["message"];
          options.roles = [role];
        }
        const response = await this.onGlobalSearch?.(query, options);
        if (this.globalSearchRequestId !== requestId) return;
        this.globalSearchState = {
          query,
          status: "ready",
          response: Array.isArray(response) ? response : [],
          error: null
        };
      } catch (error) {
        if (this.globalSearchRequestId !== requestId) return;
        this.globalSearchState = {
          query,
          status: "error",
          response: null,
          error: error instanceof Error ? error.message : String(error)
        };
      }
      this.renderContent();
    }

    invalidateGlobalSearch() {
      this.globalSearchGeneration += 1;
      this.globalSearchRequestId = null;
      this.globalSearchState = { query: "", status: "idle", response: null, error: null };
    }

    renderGlobalSearchResults(container, query) {
      if (!this.localIndexState.enabled) {
        container.append(
          this.createEmptyState(
            "本机历史搜索尚未开启",
            "点击底部“本地处理”，主动开启后才会在浏览器本机保存可搜索索引。"
          )
        );
        return;
      }
      if (this.globalSearchState.query !== query) {
        this.scheduleGlobalSearch();
        container.append(this.createEmptyState("正在搜索本机历史", "正在读取扩展的本地索引…"));
        return;
      }
      if (this.globalSearchState.status === "loading") {
        container.append(this.createEmptyState("正在搜索本机历史", "正在读取扩展的本地索引…"));
        return;
      }
      if (this.globalSearchState.status === "error") {
        container.append(this.createEmptyState("搜索未完成", this.globalSearchState.error || "请稍后重试。"));
        return;
      }
      const results = this.globalSearchState.response || [];
      container.append(
        createElement("div", "cn-results-summary", `“${query}” · ${results.length} 个本机历史结果`)
      );
      if (!results.length) {
        container.append(this.createEmptyState("没有找到", "索引只包含开启本机历史搜索后访问过的对话。"));
        return;
      }
      const list = createElement("div", "cn-results-list");
      results.forEach((result, index) => {
        const button = createElement("button", "cn-result cn-global-result");
        button.type = "button";
        button.dataset.searchIndex = String(index);
        button.dataset.conversationKey = result.conversationKey || "";
        button.dataset.conversationUrl = result.conversationUrl || "";
        button.dataset.messageId = result.messageId || "";
        if (result.type === "message" && Number.isFinite(result.matchPosition)) {
          button.dataset.matchStart = String(Math.max(0, Math.trunc(result.matchPosition)));
          button.dataset.matchLength = String(
            Math.max(1, Math.trunc(result.matchLength || 1))
          );
        }
        button.classList.toggle("is-keyboard-selected", index === this.selectedSearchIndex);
        const meta = createElement("div", "cn-result-meta");
        meta.append(
          createElement("span", `cn-role cn-role-${result.type === "attachment" ? "file" : result.role}`, result.type === "attachment" ? "文件" : result.role === "user" ? "我" : "AI"),
          createElement("span", "cn-result-conversation", result.conversationTitle || "未命名对话"),
          createElement("span", "", `第 ${(result.turnOrder ?? 0) + 1} 轮`)
        );
        const snippet = createElement("div", "cn-result-snippet", result.snippet || result.name || "");
        button.append(meta, snippet);
        list.append(button);
      });
      container.append(list);
    }

    moveSearchSelection(delta) {
      const results = [...this.shadow.querySelectorAll(".cn-result")];
      if (!results.length) return;
      this.selectedSearchIndex = (this.selectedSearchIndex + delta + results.length) % results.length;
      results.forEach((result, index) => {
        result.classList.toggle("is-keyboard-selected", index === this.selectedSearchIndex);
      });
      results[this.selectedSearchIndex].scrollIntoView({ block: "nearest" });
    }

    appendHighlightedRanges(container, value, highlights) {
      const text = String(value || "");
      let cursor = 0;
      const ranges = [...highlights]
        .filter((range) => Number.isFinite(range.start) && Number.isFinite(range.end))
        .sort((left, right) => left.start - right.start);
      ranges.forEach((range) => {
        const start = Math.max(cursor, Math.min(text.length, range.start));
        const end = Math.max(start, Math.min(text.length, range.end));
        if (start > cursor) container.append(document.createTextNode(text.slice(cursor, start)));
        if (end > start) container.append(createElement("mark", "", text.slice(start, end)));
        cursor = end;
      });
      if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
    }

    renderFiles(container) {
      const kinds = ["all", "pdf", "image", "video", "other"];
      const labels = { all: "全部", pdf: "PDF", image: "图片", video: "视频", other: "其他" };
      const filterBar = createElement("div", "cn-file-filters");
      kinds.forEach((kind) => {
        const count =
          kind === "all"
            ? this.state.attachments.length
            : this.state.attachments.filter((item) => item.kind === kind).length;
        const button = createElement("button", "cn-filter", `${labels[kind]} ${count}`);
        button.type = "button";
        button.dataset.fileFilter = kind;
        button.classList.toggle("is-selected", kind === this.fileFilter);
        filterBar.append(button);
      });
      container.append(filterBar);

      const files = this.state.attachments.filter(
        (attachment) => this.fileFilter === "all" || attachment.kind === this.fileFilter
      );
      if (files.length === 0) {
        container.append(
          this.createEmptyState(
            "暂未发现文件",
            "首版会索引当前已加载消息里的上传附件，并带你回到原消息。"
          )
        );
        return;
      }

      const list = createElement("div", "cn-file-list");
      files.forEach((attachment) => {
        const item = createElement("article", "cn-file-item");
        const jump = createElement("button", "cn-file-jump");
        jump.type = "button";
        jump.dataset.messageId = attachment.messageId;
        const icon = createElement(
          "span",
          `cn-file-icon cn-file-icon-${attachment.kind}`,
          { pdf: "P", image: "I", video: "V", other: "F" }[attachment.kind]
        );
        const copy = createElement("span", "cn-file-copy");
        copy.append(
          createElement("strong", "cn-file-name", attachment.name),
          createElement(
            "span",
            "cn-file-meta",
            `${fileKindLabel(attachment.kind)} · 第 ${attachment.turnOrder + 1} 轮`
          )
        );
        jump.append(icon, copy);
        item.append(jump);
        if (attachment.linkUsable) {
          const open = createElement("a", "cn-file-open", "↗");
          open.href = attachment.url;
          open.target = "_blank";
          open.rel = "noopener noreferrer";
          open.setAttribute("aria-label", `打开 ${attachment.name}`);
          open.title = "打开页面提供的链接（链接可能过期）";
          item.append(open);
        }
        list.append(item);
      });
      container.append(list);
    }

    createEmptyState(title, description, withRescan = false) {
      const empty = createElement("div", "cn-empty");
      empty.append(
        createElement("div", "cn-empty-icon", "◎"),
        createElement("strong", "", title),
        createElement("p", "", description)
      );
      if (withRescan) {
        const button = createElement("button", "cn-empty-action", "重新扫描");
        button.type = "button";
        button.addEventListener("click", () => this.onRescan?.());
        empty.append(button);
      }
      return empty;
    }

    clearSearch() {
      this.query = "";
      this.selectedSearchIndex = 0;
      this.scheduleGlobalSearch.cancel();
      this.invalidateGlobalSearch();
      this.render();
    }

    makeSnippet(text, matchIndex, queryLength) {
      const radiusBefore = 38;
      const radiusAfter = 56;
      const start = Math.max(0, matchIndex - radiusBefore);
      const end = Math.min(text.length, matchIndex + queryLength + radiusAfter);
      return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
    }

    appendHighlighted(container, text, query) {
      const lowerText = text.toLocaleLowerCase();
      const lowerQuery = query.toLocaleLowerCase();
      let cursor = 0;
      let matchIndex = lowerText.indexOf(lowerQuery, cursor);
      while (matchIndex >= 0 && lowerQuery) {
        if (matchIndex > cursor) container.append(document.createTextNode(text.slice(cursor, matchIndex)));
        const mark = createElement("mark", "", text.slice(matchIndex, matchIndex + query.length));
        container.append(mark);
        cursor = matchIndex + query.length;
        matchIndex = lowerText.indexOf(lowerQuery, cursor);
      }
      if (cursor < text.length) container.append(document.createTextNode(text.slice(cursor)));
    }

    togglePrivacyModal(open) {
      const backdrop = this.shadow.querySelector(".cn-modal-backdrop");
      backdrop.hidden = !open;
      if (open) this.shadow.querySelector(".cn-modal-close").focus();
    }

    getSanitizedDiagnostics() {
      const path = location.pathname
        .split("/")
        .map((part) => {
          if (!part) return part;
          if (/^[a-f0-9-]{16,}$/i.test(part) || part.length > 32) return ":conversation-id";
          return part.replace(/\d{5,}/g, ":id");
        })
        .join("/");
      const roleCounts = this.state.messages.reduce((counts, message) => {
        const role = ["user", "assistant"].includes(message.role) ? message.role : "other";
        counts[role] = (counts[role] || 0) + 1;
        return counts;
      }, {});
      let version = "unknown";
      try {
        version = chrome.runtime.getManifest?.().version || version;
      } catch (_error) {
        // Runtime can be temporarily unavailable after an extension reload.
      }
      return {
        generatedAt: new Date().toISOString(),
        extensionVersion: version,
        platform: this.platformId,
        path,
        scannerStatus: this.state.status,
        health: this.getHealthState().level,
        counts: {
          messages: this.state.messages.length,
          turns: this.state.turns.length,
          attachments: this.state.attachments.length,
          roles: roleCounts
        },
        loadedOnly: this.state.loadedOnly !== false,
        dockTargetFound: Boolean(this.getDockTarget?.()),
        connectedMessageElements: this.state.messages.filter(
          (message) => message.element?.isConnected
        ).length,
        layoutMode: this.layoutMode,
        historyPhase: this.historyState.phase,
        localIndexEnabled: Boolean(this.localIndexState.enabled),
        localIndexAvailable: !this.localIndexState.error,
        errorCategory: this.state.error ? "scanner-error" : null
      };
    }

    toggleDiagnosticsModal(open) {
      const backdrop = this.shadow.querySelector(".cn-diagnostics-backdrop");
      backdrop.hidden = !open;
      if (open) {
        this.shadow.querySelector(".cn-diagnostics-output").textContent = JSON.stringify(
          this.getSanitizedDiagnostics(),
          null,
          2
        );
        this.shadow.querySelector(".cn-diagnostics-close").focus();
      }
    }

    async copyDiagnostics() {
      const output = this.shadow.querySelector(".cn-diagnostics-output");
      const value = output.textContent || JSON.stringify(this.getSanitizedDiagnostics(), null, 2);
      try {
        await navigator.clipboard.writeText(value);
      } catch (_error) {
        const textarea = document.createElement("textarea");
        textarea.value = value;
        textarea.style.position = "fixed";
        textarea.style.opacity = "0";
        document.body.append(textarea);
        textarea.select();
        document.execCommand("copy");
        textarea.remove();
      }
      const button = this.shadow.querySelector(".cn-diagnostics-copy");
      button.textContent = "已复制";
      globalThis.setTimeout(() => {
        if (button.isConnected) button.textContent = "复制诊断信息";
      }, 1200);
    }

    destroy() {
      this.handleViewportResize.cancel();
      this.scheduleGlobalSearch.cancel();
      globalThis.clearTimeout(this.transientStatusTimer);
      globalThis.removeEventListener("resize", this.handleViewportResize);
      document.removeEventListener("keydown", this.handleGlobalShortcut, true);
      document.removeEventListener("pointerdown", this.handleDocumentPointerDown, true);
      this.clearDockCompensation();
      this.host?.remove();
    }
  }

  namespace.SidebarUI = SidebarUI;
})();
