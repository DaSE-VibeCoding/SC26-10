(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  const { compareDomOrder, uniqueTopLevelElements } = namespace.utils;

  class GeminiAdapter extends namespace.BaseAdapter {
    constructor() {
      super("gemini", "Gemini");
    }

    matches() {
      return location.hostname === "gemini.google.com";
    }

    getConversationRoot() {
      return (
        document.querySelector("#chat-history > infinite-scroller.chat-history") ||
        document.querySelector("infinite-scroller[data-test-id='chat-history-container']") ||
        document.querySelector("#chat-history infinite-scroller") ||
        document.querySelector("main") ||
        document.querySelector("chat-window") ||
        document.body
      );
    }

    getMessages() {
      const root = this.getConversationRoot();
      let candidates = [...root.querySelectorAll("user-query, model-response")].sort(
        compareDomOrder
      );
      if (candidates.length === 0) {
        candidates = uniqueTopLevelElements([
          ...root.querySelectorAll(
            "[data-test-id='user-query'], [data-testid='user-query'], [data-test-id='model-response'], [data-testid='model-response']"
          )
        ]).sort(compareDomOrder);
      }
      if (candidates.length === 0) {
        candidates = uniqueTopLevelElements([
          ...root.querySelectorAll(".user-query-container, .model-response-container")
        ]).sort(compareDomOrder);
      }

      const messages = [];
      for (const candidate of candidates) {
        const role = this.getRole(candidate);
        if (!role) continue;
        const content = this.findContentElement(candidate, role);
        const identityContainer = candidate.closest(
          "[data-message-id], [data-turn-id], [data-test-draft-id], [data-conversation-turn-id], [data-response-id], [data-request-id]"
        );
        const idHint =
          candidate.getAttribute("data-message-id") ||
          candidate.getAttribute("data-turn-id") ||
          candidate.getAttribute("data-test-draft-id") ||
          candidate.getAttribute("data-response-id") ||
          identityContainer?.getAttribute("data-message-id") ||
          identityContainer?.getAttribute("data-turn-id") ||
          identityContainer?.getAttribute("data-test-draft-id") ||
          identityContainer?.getAttribute("data-conversation-turn-id") ||
          identityContainer?.getAttribute("data-response-id") ||
          identityContainer?.getAttribute("data-request-id") ||
          candidate.getAttribute("data-test-id") ||
          candidate.getAttribute("data-testid") ||
          candidate.id ||
          "";
        const message = this.createMessage({
          anchor: candidate,
          content,
          attachmentRoot: candidate,
          role,
          order: messages.length,
          idHint
        });
        if (message) messages.push(message);
      }
      return messages;
    }

    getRole(element) {
      const identity = `${element.tagName} ${element.className || ""} ${
        element.getAttribute("data-test-id") || element.getAttribute("data-testid") || ""
      }`.toLowerCase();
      if (identity.includes("user-query")) return "user";
      if (identity.includes("model-response")) return "assistant";
      return "";
    }

    findContentElement(scope, role) {
      const selectors =
        role === "user"
          ? [
              "[data-test-id='user-query-text']",
              "[data-testid='user-query-text']",
              ".query-text",
              ".user-query-bubble-with-background"
            ]
          : [
              "message-content",
              ".model-response-text",
              "[data-test-id='response-content']",
              "[data-testid='response-content']",
              ".response-content"
            ];
      for (const selector of selectors) {
        const element = scope.querySelector(selector);
        if (element) return element;
      }
      return scope;
    }
  }

  namespace.adapters.push(new GeminiAdapter());
})();
