(() => {
  "use strict";

  const namespace = (globalThis.__CHAT_NAVIGATOR__ =
    globalThis.__CHAT_NAVIGATOR__ || {});
  const CHANNEL = "chat-navigator:local-index:v1";
  const VERSION = 1;
  const DEFAULT_TIMEOUT_MS = 25000;

  class LocalIndexClientError extends Error {
    constructor(message, code = "LOCAL_INDEX_ERROR", details = null) {
      super(message);
      this.name = "LocalIndexClientError";
      this.code = code;
      this.details = details;
    }
  }

  function cleanText(value, maxLength) {
    const text = String(value ?? "");
    return text.length > maxLength ? text.slice(0, maxLength) : text;
  }

  function finiteNumber(value, fallback = 0) {
    return Number.isFinite(Number(value)) ? Number(value) : fallback;
  }

  function serializeAttachment(attachment, fallbackMessageId = "") {
    if (!attachment || typeof attachment !== "object") return null;
    return {
      id: cleanText(attachment.id, 512),
      messageId: cleanText(attachment.messageId || fallbackMessageId, 512),
      order: Math.max(0, Math.trunc(finiteNumber(attachment.order))),
      name: cleanText(attachment.name, 500),
      kind: cleanText(attachment.kind || "other", 32),
      mime: cleanText(attachment.mime, 160),
      url: cleanText(attachment.url, 4096),
      linkUsable: Boolean(attachment.linkUsable),
      turnId: cleanText(attachment.turnId, 512),
      turnOrder: Math.max(0, Math.trunc(finiteNumber(attachment.turnOrder)))
    };
  }

  function serializeSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") {
      throw new LocalIndexClientError("A conversation snapshot is required.", "INVALID_INPUT");
    }
    const nestedAttachments = [];
    const messages = (Array.isArray(snapshot.messages) ? snapshot.messages : []).map(
      (message, index) => {
        for (const attachment of message?.attachments || []) {
          const clean = serializeAttachment(attachment, message?.id);
          if (clean) nestedAttachments.push(clean);
        }
        return {
          id: cleanText(message?.id, 512),
          role: cleanText(message?.role || "other", 32),
          order: Math.max(0, Math.trunc(finiteNumber(message?.order, index))),
          text: cleanText(message?.text, 2000000),
          preview: cleanText(message?.preview, 1000),
          turnId: cleanText(message?.turnId, 512),
          turnOrder: Math.max(0, Math.trunc(finiteNumber(message?.turnOrder)))
        };
      }
    );

    const attachmentSource = [
      ...(Array.isArray(snapshot.attachments) ? snapshot.attachments : []),
      ...nestedAttachments
    ];
    const attachments = [];
    const seenAttachments = new Set();
    for (const attachment of attachmentSource) {
      const clean = serializeAttachment(attachment);
      if (!clean) continue;
      const key = clean.id || `${clean.messageId}|${clean.kind}|${clean.name}|${clean.url}`;
      if (seenAttachments.has(key)) continue;
      seenAttachments.add(key);
      attachments.push(clean);
    }

    return {
      conversationKey: cleanText(snapshot.conversationKey, 1000),
      url: cleanText(snapshot.url || globalThis.location?.href || "", 4096),
      title: cleanText(
        snapshot.title || snapshot.conversationTitle || document.title || "",
        500
      ),
      platform: cleanText(snapshot.platform || snapshot.platformId, 64),
      updatedAt: finiteNumber(snapshot.updatedAt || snapshot.lastScanAt, Date.now()),
      messages,
      attachments
    };
  }

  class LocalConversationIndex {
    constructor(options = {}) {
      this.timeoutMs = Math.max(1000, finiteNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS));
      this.onError = typeof options.onError === "function" ? options.onError : null;
    }

    async enable() {
      const result = await this.send("enable");
      return Boolean(result.enabled);
    }

    async disable() {
      const result = await this.send("disable");
      return Boolean(result.enabled);
    }

    async isEnabled() {
      const result = await this.send("status");
      return Boolean(result.enabled);
    }

    async upsertConversation(snapshot) {
      return this.send("upsert", { snapshot: serializeSnapshot(snapshot) }, 45000);
    }

    async search(query, options = {}) {
      return this.send("search", {
        query: cleanText(query, 500),
        options: options && typeof options === "object" ? options : {}
      });
    }

    async list(options = {}) {
      return this.send("list", {
        options: options && typeof options === "object" ? options : {}
      });
    }

    async remove(conversationKey) {
      return this.send("remove", { conversationKey: cleanText(conversationKey, 1000) });
    }

    async clear() {
      return this.send("clear");
    }

    async getStats() {
      return this.send("stats");
    }

    send(action, payload = {}, timeoutMs = this.timeoutMs) {
      return new Promise((resolve, reject) => {
        if (!globalThis.chrome?.runtime?.id) {
          reject(
            new LocalIndexClientError(
              "The extension runtime is unavailable. Reload the page after reloading the extension.",
              "RUNTIME_UNAVAILABLE"
            )
          );
          return;
        }

        let settled = false;
        const finishReject = (error) => {
          if (settled) return;
          settled = true;
          globalThis.clearTimeout(timer);
          try {
            this.onError?.(error);
          } catch (_error) {
            // Error observers are isolated from the RPC promise.
          }
          reject(error);
        };
        const timer = globalThis.setTimeout(() => {
          finishReject(
            new LocalIndexClientError("The local index request timed out.", "TIMEOUT")
          );
        }, Math.max(1000, timeoutMs));

        try {
          chrome.runtime.sendMessage(
            { channel: CHANNEL, version: VERSION, action, payload },
            (response) => {
              if (settled) return;
              const runtimeError = chrome.runtime.lastError;
              if (runtimeError) {
                finishReject(
                  new LocalIndexClientError(runtimeError.message, "RUNTIME_ERROR")
                );
                return;
              }
              if (!response || response.ok !== true) {
                const remote = response?.error || {};
                finishReject(
                  new LocalIndexClientError(
                    remote.message || "The local index request failed.",
                    remote.code || "LOCAL_INDEX_ERROR",
                    remote.details || null
                  )
                );
                return;
              }
              settled = true;
              globalThis.clearTimeout(timer);
              resolve(response.result);
            }
          );
        } catch (error) {
          finishReject(
            error instanceof LocalIndexClientError
              ? error
              : new LocalIndexClientError(
                  error instanceof Error ? error.message : String(error),
                  "MESSAGE_SEND_FAILED"
                )
          );
        }
      });
    }

    static serializeSnapshot(snapshot) {
      return serializeSnapshot(snapshot);
    }
  }

  namespace.LocalConversationIndex = LocalConversationIndex;
  namespace.LocalIndexClientError = LocalIndexClientError;
  namespace.localIndexProtocol = Object.freeze({ channel: CHANNEL, version: VERSION });
})();
