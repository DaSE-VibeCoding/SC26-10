(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  const { compareDomOrder, uniqueTopLevelElements } = namespace.utils;

  class ChatGPTAdapter extends namespace.BaseAdapter {
    constructor() {
      super("chatgpt", "ChatGPT");
    }

    matches() {
      return location.hostname === "chatgpt.com" || location.hostname === "chat.openai.com";
    }

    getConversationRoot() {
      return (
        document.querySelector("#thread") ||
        document.querySelector("main #thread") ||
        document.querySelector("main [role='presentation']") ||
        document.querySelector("main") ||
        document.body
      );
    }

    getMessages() {
      const root = this.getConversationRoot();
      const roleSelectors = [
        "[data-message-author-role='user']",
        "[data-message-author-role='assistant']",
        "[data-turn='user']",
        "[data-turn='assistant']",
        "[data-turn-role='user']",
        "[data-turn-role='assistant']",
        "section[data-turn-id][data-turn]",
        "article[data-turn-id][data-turn]"
      ];
      let roleElements = uniqueTopLevelElements([
        ...root.querySelectorAll(roleSelectors.join(","))
      ]).sort(compareDomOrder);

      if (roleElements.length === 0) {
        roleElements = [...root.querySelectorAll("[data-testid^='conversation-turn-']")].sort(
          compareDomOrder
        );
      }

      const messages = [];
      for (const roleElement of roleElements) {
        const explicitRoleElement =
          roleElement.matches("[data-message-author-role], [data-turn], [data-turn-role]")
            ? roleElement
            : roleElement.querySelector(
                "[data-message-author-role], [data-turn='user'], [data-turn='assistant'], [data-turn-role]"
              );
        const rawRole =
          explicitRoleElement?.getAttribute("data-message-author-role") ||
          explicitRoleElement?.getAttribute("data-turn-role") ||
          explicitRoleElement?.getAttribute("data-turn") ||
          this.inferRole(roleElement);
        const role = rawRole === "assistant" ? "assistant" : rawRole === "user" ? "user" : "";
        if (!role) continue;

        const messageContainer =
          roleElement.closest(
            "section[data-turn-id], section[data-testid^='conversation-turn-'], article[data-turn-id], article[data-testid^='conversation-turn-'], article"
          ) ||
          roleElement;
        const scope = explicitRoleElement || roleElement;
        // A recent ChatGPT layout can place user and assistant role elements
        // inside one outer <article>. Using that article as both anchors makes
        // distinct directory items scroll to the same place. The role-bearing
        // scope is the smallest message-specific navigation anchor; the outer
        // container is retained only for attachment discovery and ID fallback.
        const anchor = scope;
        const content = this.findContentElement(scope, role);
        const idHint =
          scope.getAttribute("data-message-id") ||
          messageContainer.getAttribute("data-message-id") ||
          messageContainer.getAttribute("data-turn-id") ||
          messageContainer.getAttribute("data-testid") ||
          "";
        const message = this.createMessage({
          anchor,
          content,
          attachmentRoot: messageContainer,
          role,
          order: messages.length,
          idHint
        });
        if (message) messages.push(message);
      }
      return messages;
    }

    findContentElement(scope, role) {
      const selectors =
        role === "assistant"
          ? [
              "[data-message-content]",
              ".markdown",
              "[class*='prose']",
              "[class*='markdown']"
            ]
          : [
              "[data-message-content]",
              "[class*='whitespace-pre-wrap']",
              "[class*='break-words']"
            ];
      for (const selector of selectors) {
        const element = scope.querySelector(selector);
        if (element) return element;
      }
      return scope;
    }

    inferRole(element) {
      const headingText = [...element.querySelectorAll("h1, h2, h3, h4, h5, h6")]
        .map((heading) => heading.textContent || "")
        .join(" ");
      if (/you said|你说|你的消息/i.test(headingText)) return "user";
      if (/chatgpt said|assistant|chatgpt 说/i.test(headingText)) return "assistant";
      return "";
    }
  }

  namespace.adapters.push(new ChatGPTAdapter());
})();
