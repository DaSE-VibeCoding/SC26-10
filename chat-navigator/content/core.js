(() => {
  "use strict";

  const namespace = (globalThis.__CHAT_NAVIGATOR__ =
    globalThis.__CHAT_NAVIGATOR__ || {});

  namespace.constants = Object.freeze({
    ROOT_ID: "chat-navigator-extension-root",
    SETTINGS_KEY: "chatNavigatorSettingsV1",
    DEFAULT_SETTINGS: Object.freeze({
      collapsed: false,
      activeTab: "outline",
      privacyNoticeDismissed: false,
      panelRect: null,
      platformLayouts: {}
    }),
    SCAN_DEBOUNCE_MS: 320,
    ROUTE_CHECK_MS: 800
  });

  function normalizeWhitespace(value) {
    return String(value || "")
      .replace(/\u200B/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function truncate(value, length = 48) {
    const text = normalizeWhitespace(value);
    if (text.length <= length) return text;
    return `${text.slice(0, Math.max(1, length - 1))}…`;
  }

  function hashString(value) {
    let hash = 2166136261;
    const text = String(value || "");
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(36);
  }

  function debounce(callback, wait) {
    let timer = null;
    function debounced(...args) {
      globalThis.clearTimeout(timer);
      timer = globalThis.setTimeout(() => callback(...args), wait);
    }
    debounced.cancel = () => globalThis.clearTimeout(timer);
    return debounced;
  }

  function getElementText(element) {
    if (!(element instanceof Element)) return "";
    return normalizeWhitespace(element.textContent || "");
  }

  function getConversationKey(platformId) {
    const cleanPath = `${location.origin}${location.pathname}`.replace(/\/$/, "");
    return `${platformId}:${cleanPath}`;
  }

  function safeUrl(value) {
    if (!value) return "";
    try {
      const url = new URL(value, location.href);
      if (!["http:", "https:", "blob:", "data:"].includes(url.protocol)) {
        return "";
      }
      return url.href;
    } catch (_error) {
      return "";
    }
  }

  function getExtension(value) {
    const clean = String(value || "")
      .split(/[?#]/, 1)[0]
      .toLowerCase();
    const match = clean.match(/\.([a-z0-9]{1,8})$/i);
    return match ? match[1] : "";
  }

  function classifyFile({ name = "", url = "", tagName = "", mime = "" }) {
    const extension = getExtension(name) || getExtension(url);
    const tag = String(tagName || "").toLowerCase();
    const type = String(mime || "").toLowerCase();

    if (extension === "pdf" || type.includes("pdf")) return "pdf";
    if (
      tag === "img" ||
      type.startsWith("image/") ||
      ["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic"].includes(extension)
    ) {
      return "image";
    }
    if (
      tag === "video" ||
      tag === "source" ||
      type.startsWith("video/") ||
      ["mp4", "mov", "m4v", "webm", "avi", "mkv", "mpeg", "mpg"].includes(extension)
    ) {
      return "video";
    }
    return "other";
  }

  function fileKindLabel(kind) {
    return {
      pdf: "PDF",
      image: "图片",
      video: "视频",
      other: "其他"
    }[kind] || "其他";
  }

  function compareDomOrder(left, right) {
    if (left === right) return 0;
    const position = left.compareDocumentPosition(right);
    if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  }

  function uniqueTopLevelElements(elements) {
    const unique = [...new Set(elements)].filter((element) => element instanceof Element);
    return unique.filter(
      (element) => !unique.some((other) => other !== element && other.contains(element))
    );
  }

  function sanitizePanelRect(panelRect) {
    if (!panelRect || typeof panelRect !== "object" || Array.isArray(panelRect)) return null;
    if (
      ![panelRect.x, panelRect.y, panelRect.width, panelRect.height].every(
        (value) => Number.isFinite(value) && Math.abs(value) < 100000
      ) ||
      panelRect.width <= 0 ||
      panelRect.height <= 0
    ) {
      return null;
    }
    return {
      x: Math.round(panelRect.x),
      y: Math.round(panelRect.y),
      width: Math.round(panelRect.width),
      height: Math.round(panelRect.height)
    };
  }

  function sanitizePlatformLayouts(layouts) {
    if (!layouts || typeof layouts !== "object" || Array.isArray(layouts)) return {};
    const sanitized = {};
    for (const platform of ["chatgpt", "gemini"]) {
      const candidate = layouts[platform];
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const mode = ["floating", "dock-left", "dock-right"].includes(candidate.mode)
        ? candidate.mode
        : "floating";
      sanitized[platform] = {
        mode,
        panelRect: sanitizePanelRect(candidate.panelRect)
      };
    }
    return sanitized;
  }

  async function readSettings() {
    try {
      const result = await chrome.storage.local.get(namespace.constants.SETTINGS_KEY);
      const stored = result[namespace.constants.SETTINGS_KEY] || {};
      return {
        collapsed: Boolean(stored.collapsed),
        activeTab: stored.activeTab === "files" ? "files" : "outline",
        privacyNoticeDismissed: Boolean(stored.privacyNoticeDismissed),
        panelRect: sanitizePanelRect(stored.panelRect),
        platformLayouts: sanitizePlatformLayouts(stored.platformLayouts)
      };
    } catch (_error) {
      return { ...namespace.constants.DEFAULT_SETTINGS };
    }
  }

  async function writeSettings(settings) {
    const allowed = {
      collapsed: Boolean(settings.collapsed),
      activeTab: settings.activeTab === "files" ? "files" : "outline",
      privacyNoticeDismissed: Boolean(settings.privacyNoticeDismissed),
      panelRect: sanitizePanelRect(settings.panelRect),
      platformLayouts: sanitizePlatformLayouts(settings.platformLayouts)
    };
    try {
      await chrome.storage.local.set({
        [namespace.constants.SETTINGS_KEY]: allowed
      });
    } catch (_error) {
      // The extension may have been reloaded while this page stayed open.
    }
  }

  function createElement(tagName, className, text) {
    const element = document.createElement(tagName);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  namespace.utils = {
    normalizeWhitespace,
    truncate,
    hashString,
    debounce,
    getElementText,
    getConversationKey,
    safeUrl,
    getExtension,
    classifyFile,
    fileKindLabel,
    compareDomOrder,
    uniqueTopLevelElements,
    readSettings,
    writeSettings,
    createElement
  };
})();
