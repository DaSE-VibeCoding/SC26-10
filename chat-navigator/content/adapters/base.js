(() => {
  "use strict";

  const namespace = globalThis.__CHAT_NAVIGATOR__;
  const {
    normalizeWhitespace,
    truncate,
    hashString,
    safeUrl,
    classifyFile,
    getExtension
  } = namespace.utils;

  const FILE_EXTENSIONS = new Set([
    "pdf", "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic",
    "mp4", "mov", "m4v", "webm", "avi", "mkv", "mpeg", "mpg", "mp3", "wav", "m4a",
    "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "json", "xml",
    "zip", "rar", "7z", "tar", "gz", "py", "js", "ts", "html", "css", "java", "cpp"
  ]);

  const IMAGE_EXTENSIONS = new Set([
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "tif", "tiff", "heic"
  ]);
  const VIDEO_EXTENSIONS = new Set([
    "mp4", "mov", "m4v", "webm", "avi", "mkv", "mpeg", "mpg"
  ]);
  const GENERIC_ID_HINTS = new Set([
    "message",
    "conversation-turn",
    "user-query",
    "model-response",
    "response-content",
    "user-query-text"
  ]);
  const ATTACHMENT_SELECTOR = [
    "a[href]",
    "img[src]",
    "video",
    "source[src]",
    "[data-file-name]",
    "[data-filename]",
    "[data-testid*='attachment' i]",
    "[data-testid*='file' i]",
    "[data-test-id*='attachment' i]",
    "[data-test-id*='file' i]",
    "user-query-file-preview",
    ".filename-label",
    "button",
    "[role='button']"
  ].join(",");

  class BaseAdapter {
    constructor(id, label) {
      this.id = id;
      this.label = label;
      this.elementIds = new WeakMap();
      this.elementIdentities = new WeakMap();
      this.textCache = new WeakMap();
      this.attachmentCache = new WeakMap();
      this.nextElementId = 1;
    }

    matches() {
      return false;
    }

    getConversationRoot() {
      return document.querySelector("main") || document.body;
    }

    getScrollContainer(targetElement = null) {
      const root = this.getConversationRoot();
      const candidates = new Set();
      let current = targetElement instanceof Element
        ? targetElement
        : root instanceof Element
          ? root
          : null;
      let distance = 0;
      while (current) {
        candidates.add(current);
        const style = globalThis.getComputedStyle(current);
        const scrollRange = current.scrollHeight - current.clientHeight;
        if (
          targetElement instanceof Element &&
          distance > 0 &&
          current.clientHeight >= 120 &&
          scrollRange >= 20 &&
          /auto|scroll|overlay/i.test(`${style.overflowY} ${style.overflow}`)
        ) {
          return current;
        }
        current = current.parentElement;
        distance += 1;
      }

      current = root instanceof Element ? root : null;
      while (current) {
        candidates.add(current);
        current = current.parentElement;
      }

      let best = null;
      let bestScore = -Infinity;
      for (const element of candidates) {
        if (!(element instanceof Element)) continue;
        const style = globalThis.getComputedStyle(element);
        const scrollRange = element.scrollHeight - element.clientHeight;
        if (element.clientHeight < 120 || scrollRange < 20) continue;
        let score = Math.min(scrollRange, 100000) / 1000;
        if (/auto|scroll|overlay/i.test(`${style.overflowY} ${style.overflow}`)) score += 100;
        if (element === root) score += 30;
        if (/infinite-scroller/i.test(element.tagName)) score += 50;
        if (
          element.matches?.(
            "[data-scroll-root], [data-testid*='scroll' i], [data-test-id*='scroll' i]"
          )
        ) score += 60;
        if (score > bestScore) {
          best = element;
          bestScore = score;
        }
      }
      return best || document.scrollingElement || document.documentElement;
    }

    getConversationKey() {
      return namespace.utils.getConversationKey(this.id);
    }

    getConversationTitle() {
      return normalizeWhitespace(document.title)
        .replace(/\s*[|–—-]\s*(ChatGPT|Gemini).*$/i, "") || this.label;
    }

    getMessages() {
      return [];
    }

    reset() {
      this.elementIds = new WeakMap();
      this.elementIdentities = new WeakMap();
      this.textCache = new WeakMap();
      this.attachmentCache = new WeakMap();
      this.nextElementId = 1;
    }

    extractText(element) {
      if (!(element instanceof Element)) return "";
      const raw = element.textContent || "";
      const cached = this.textCache.get(element);
      if (cached && cached.raw === raw) return cached.clean;

      const clone = element.cloneNode(true);
      clone
        .querySelectorAll(
          "script, style, svg, button, [role='button'], [aria-hidden='true'], [data-vcn-ignore]"
        )
        .forEach((node) => node.remove());
      const clean = normalizeWhitespace(clone.textContent || raw);
      this.textCache.set(element, { raw, clean });
      return clean;
    }

    createMessage({ anchor, content, attachmentRoot, role, order, idHint = "" }) {
      if (!(anchor instanceof Element) || !(content instanceof Element)) return null;
      const text = this.extractText(content);
      const existingId = this.elementIds.get(anchor);
      const nativeHint = this.getMessageIdentityHint(anchor, idHint);
      const identityText = normalizeWhitespace(text).normalize("NFKC").toLocaleLowerCase();
      const identityFingerprint = hashString(`${role}:${identityText}`);
      const previousIdentity = this.elementIdentities.get(anchor);
      const canReuseElementId = Boolean(
        existingId &&
          previousIdentity?.role === role &&
          (nativeHint || previousIdentity.nativeHint
            ? nativeHint && nativeHint === previousIdentity.nativeHint
            : identityFingerprint === previousIdentity.identityFingerprint)
      );
      const seed = nativeHint
        ? `native:${nativeHint}`
        : identityText
          ? `text:${identityFingerprint}`
          : `empty:${order}`;
      const stableSeed = `${this.getConversationKey()}:${role}:${seed}`;
      const id = canReuseElementId
        ? existingId
        : `${this.id}-message-${hashString(stableSeed)}`;
      this.nextElementId += 1;
      this.elementIds.set(anchor, id);
      this.elementIdentities.set(anchor, {
        role,
        nativeHint,
        identityFingerprint
      });

      const message = {
        id,
        role,
        order,
        text,
        preview: truncate(text || (role === "user" ? "我的提问" : "AI 回复"), 54),
        element: anchor,
        contentElement: content,
        identityHint: nativeHint,
        identityFingerprint,
        attachments: []
      };

      if (role === "user") {
        message.attachments = this.findAttachments(
          attachmentRoot instanceof Element ? attachmentRoot : content,
          message
        );
      }
      return message;
    }

    getMessageIdentityHint(anchor, suppliedHint = "") {
      const values = [
        suppliedHint,
        anchor.getAttribute("data-message-id"),
        anchor.getAttribute("data-turn-id"),
        anchor.getAttribute("data-test-draft-id"),
        anchor.getAttribute("data-conversation-turn-id"),
        anchor.getAttribute("data-response-id"),
        anchor.getAttribute("data-request-id"),
        anchor.id
      ];
      for (const value of values) {
        const hint = normalizeWhitespace(value).normalize("NFKC").toLocaleLowerCase();
        if (!hint || GENERIC_ID_HINTS.has(hint)) continue;
        if (/^(message|turn|conversation-turn)[-_]?$/i.test(hint)) continue;
        return hint;
      }
      return "";
    }

    findAttachments(root, message) {
      const candidates = [...root.querySelectorAll(ATTACHMENT_SELECTOR)];
      const domSignature = this.getAttachmentDomSignature(candidates);
      const cached = this.attachmentCache.get(root);
      if (cached?.signature === domSignature) {
        return cached.attachments.map((attachment, index) =>
          this.bindAttachmentToMessage(attachment, message, index)
        );
      }

      const attachments = [];

      for (const element of candidates) {
        const attachment = this.parseAttachment(element, message, attachments.length);
        if (!attachment) continue;
        const duplicateIndex = attachments.findIndex((existing) =>
          this.areSameAttachment(existing, attachment)
        );
        if (duplicateIndex < 0) {
          attachments.push(attachment);
        } else {
          attachments[duplicateIndex] = this.mergeAttachments(
            attachments[duplicateIndex],
            attachment,
            message,
            duplicateIndex
          );
        }
      }

      attachments.forEach((attachment, index) => {
        Object.assign(attachment, this.bindAttachmentToMessage(attachment, message, index));
      });
      this.attachmentCache.set(root, {
        signature: domSignature,
        attachments: attachments.map((attachment) => ({ ...attachment }))
      });
      return attachments;
    }

    getAttachmentDomSignature(candidates) {
      return hashString(
        candidates
          .map((element) =>
            [
              element.tagName,
              element.getAttribute("href"),
              element.getAttribute("src"),
              element.getAttribute("data-url"),
              element.getAttribute("data-file-name"),
              element.getAttribute("data-filename"),
              element.getAttribute("data-mime-type"),
              element.getAttribute("data-testid"),
              element.getAttribute("data-test-id"),
              element.getAttribute("type"),
              element.getAttribute("title"),
              element.getAttribute("aria-label"),
              normalizeWhitespace(element.textContent)
            ].join("\u001f")
          )
          .join("\u001e")
      );
    }

    parseAttachment(element, message, order) {
      const tagName = element.tagName.toLowerCase();
      const childLink = tagName === "a" ? element : element.querySelector("a[href]");
      const childMedia = element.matches("img, video, source")
        ? element
        : element.querySelector("img[src], video[src], source[src]");
      const urlValue =
        childLink?.getAttribute("href") ||
        childMedia?.currentSrc ||
        childMedia?.getAttribute("src") ||
        element.getAttribute("data-url") ||
        "";
      const url = safeUrl(urlValue);
      const nameInfo = this.getAttachmentNameInfo(element, childLink, childMedia);
      const name = nameInfo.name;
      const extension = getExtension(name) || getExtension(url);
      const mime =
        element.getAttribute("type") ||
        childMedia?.getAttribute("type") ||
        element.getAttribute("data-mime-type") ||
        "";
      const mediaTag =
        childMedia?.closest("video, audio")?.tagName || childMedia?.tagName || tagName;
      const semanticText = this.getAttachmentSemanticText(
        element,
        childLink,
        childMedia,
        nameInfo.raw
      );
      const hasFileAttribute = Boolean(
        element.getAttribute("data-file-name") ||
          element.getAttribute("data-filename") ||
          element.getAttribute("data-testid")?.match(/file|attachment/i) ||
          element.getAttribute("data-test-id")?.match(/file|attachment/i)
      );
      const urlLooksLikeFile = /\/files?\/|\/attachments?\/|backend-api\/files|\.pdf(?:[?#]|$)/i.test(
        url
      );
      const isMedia = ["img", "video", "source"].includes(String(mediaTag).toLowerCase());
      const semanticKind = this.classifyAttachment({
        name,
        url,
        tagName: mediaTag,
        mime,
        semanticText
      });
      const buttonLooksLikeFile =
        ["button"].includes(tagName) || element.getAttribute("role") === "button"
          ? FILE_EXTENSIONS.has(extension) || semanticKind !== "other"
          : false;
      const isFile =
        isMedia ||
        hasFileAttribute ||
        urlLooksLikeFile ||
        FILE_EXTENSIONS.has(extension) ||
        Boolean(childLink?.hasAttribute("download")) ||
        buttonLooksLikeFile ||
        /\b(?:pdf|image|video)\b|(?:PDF|图片|图像|视频)\s*(?:文件|附件)?/i.test(semanticText);

      if (!isFile) return null;
      if (String(mediaTag).toLowerCase() === "img" && this.isDecorativeImage(childMedia || element)) {
        return null;
      }

      const kind = semanticKind;
      const fallbackName = `${namespace.utils.fileKindLabel(kind)} ${order + 1}`;
      const finalName = truncate(name || fallbackName, 96);
      const normalizedName = this.normalizeAttachmentKey(finalName);
      const normalizedUrl = this.getAttachmentUrlKey(url);
      const dedupeKey = `${kind}|${normalizedName}|${normalizedUrl}`;
      return {
        id: `${message.id}-file-${hashString(dedupeKey || `${kind}:${order}`)}`,
        messageId: message.id,
        order,
        name: finalName,
        normalizedName,
        dedupeKey,
        kind,
        mime,
        url,
        linkUsable: Boolean(url),
        sourceElement: element,
        nameScore: nameInfo.score
      };
    }

    getAttachmentName(element, link, media) {
      return this.getAttachmentNameInfo(element, link, media).name;
    }

    getAttachmentNameInfo(element, link, media) {
      const values = [
        [element.getAttribute("data-file-name"), 100],
        [element.getAttribute("data-filename"), 100],
        [link?.getAttribute("download"), 96],
        [media?.getAttribute("alt"), 92],
        [element.getAttribute("title"), 88],
        [element.getAttribute("aria-label"), 86],
        [link?.getAttribute("aria-label"), 84],
        [link?.textContent, 72],
        [element.textContent, 60]
      ];
      let genericFallback = null;
      for (const [value, score] of values) {
        const raw = normalizeWhitespace(value);
        const clean = this.normalizeAttachmentName(raw);
        if (!clean || clean.length > 180) continue;
        if (/^(?:pdf|image|photo|video|file|attachment|document|图片|图像|照片|视频|文件|附件)$/i.test(clean)) {
          genericFallback ||= { name: clean, raw, score: Math.min(score, 40) };
          continue;
        }
        return { name: clean, raw, score };
      }
      if (link?.href) {
        try {
          const raw = decodeURIComponent(new URL(link.href).pathname.split("/").pop() || "");
          return { name: this.normalizeAttachmentName(raw), raw, score: 64 };
        } catch (_error) {
          return { name: "", raw: "", score: 0 };
        }
      }
      return genericFallback || { name: "", raw: "", score: 0 };
    }

    normalizeAttachmentName(value) {
      let clean = normalizeWhitespace(value).normalize("NFKC");
      clean = clean
        .replace(/^[\s•·|｜:：\-–—]+/, "")
        .replace(
          /^(?:(?:download|preview|open|attachment|uploaded\s+file|file)|(?:下载|预览|打开|附件|上传(?:的)?文件|文件))(?:\s*[:：]\s*|\s+[-–—]?\s*)/i,
          ""
        )
        .replace(
          /^(?:(?:PDF|IMAGE|PHOTO|VIDEO)\s*(?:file|attachment)?|(?:PDF|图片|图像|照片|视频)\s*(?:文件|附件)?)(?:\s*[:：\-–—]\s*|\s+)/i,
          ""
        )
        .replace(/\s+(?:download|preview|下载|预览|打开)$/i, "")
        .replace(/^[\s•·|｜:：\-–—]+|[\s|｜]+$/g, "")
        .trim();

      const repeated = clean.match(/^(.{4,}?)\s+\1$/i);
      if (repeated) clean = repeated[1];
      return clean;
    }

    normalizeAttachmentKey(value) {
      return this.normalizeAttachmentName(value)
        .replace(/\.(?:pdf|png|jpe?g|gif|webp|avif|bmp|tiff?|heic|mp4|mov|m4v|webm|avi|mkv|mpeg|mpg)$/i, "")
        .replace(/[\s._\-–—()[\]{}'"“”‘’…]+/g, "")
        .toLocaleLowerCase();
    }

    normalizeAttachmentUrl(value) {
      if (!value) return "";
      try {
        const url = new URL(value, location.href);
        if (["http:", "https:"].includes(url.protocol)) {
          for (const key of ["download", "disposition", "token", "expires", "signature", "sig"]) {
            url.searchParams.delete(key);
          }
          url.hash = "";
        }
        return url.href;
      } catch (_error) {
        return String(value);
      }
    }

    getAttachmentUrlKey(value) {
      const normalized = this.normalizeAttachmentUrl(value);
      return normalized.length > 240 ? `hash:${hashString(normalized)}` : normalized;
    }

    getAttachmentSemanticText(element, link, media, rawName = "") {
      return normalizeWhitespace(
        [
          rawName,
          element.getAttribute("data-file-name"),
          element.getAttribute("data-filename"),
          element.getAttribute("data-mime-type"),
          element.getAttribute("type"),
          element.getAttribute("title"),
          element.getAttribute("aria-label"),
          element.getAttribute("data-testid"),
          element.getAttribute("data-test-id"),
          link?.getAttribute("download"),
          media?.getAttribute("alt"),
          element.textContent
        ]
          .filter(Boolean)
          .join(" ")
      );
    }

    classifyAttachment({ name, url, tagName, mime, semanticText }) {
      const classified = classifyFile({ name, url, tagName, mime });
      if (classified !== "other") return classified;

      const extension = getExtension(name) || getExtension(url);
      const semantic = String(semanticText || "").toLocaleLowerCase();
      const type = String(mime || "").toLocaleLowerCase();
      const tag = String(tagName || "").toLocaleLowerCase();
      if (extension === "pdf" || type.includes("pdf") || /\bpdf\b|pdf\s*(?:文件|附件)/i.test(semantic)) {
        return "pdf";
      }
      if (
        tag === "img" ||
        type.startsWith("image/") ||
        IMAGE_EXTENSIONS.has(extension) ||
        /\b(?:image|photo|picture)\b|(?:图片|图像|照片)\s*(?:文件|附件)?/i.test(semantic)
      ) {
        return "image";
      }
      if (
        tag === "video" ||
        type.startsWith("video/") ||
        VIDEO_EXTENSIONS.has(extension) ||
        /\bvideo\b|视频\s*(?:文件|附件)?/i.test(semantic)
      ) {
        return "video";
      }
      return "other";
    }

    areSameAttachment(left, right) {
      const sameUrl =
        Boolean(left.url && right.url) &&
        this.normalizeAttachmentUrl(left.url) === this.normalizeAttachmentUrl(right.url);
      if (sameUrl) return true;

      const compatibleKind =
        left.kind === right.kind || left.kind === "other" || right.kind === "other";
      if (!compatibleKind) return false;

      const leftName = left.normalizedName || this.normalizeAttachmentKey(left.name);
      const rightName = right.normalizedName || this.normalizeAttachmentKey(right.name);
      const namesMatch =
        Boolean(leftName && rightName) &&
        (leftName === rightName ||
          (Math.min(leftName.length, rightName.length) >= 8 &&
            (leftName.includes(rightName) || rightName.includes(leftName))));
      if (!namesMatch) return false;

      const nested =
        left.sourceElement?.contains?.(right.sourceElement) ||
        right.sourceElement?.contains?.(left.sourceElement);
      return nested || !left.url || !right.url;
    }

    mergeAttachments(left, right, message, order) {
      const betterName = (right.nameScore || 0) > (left.nameScore || 0) ? right : left;
      const kind = left.kind === "other" ? right.kind : left.kind;
      const url = left.url || right.url;
      const merged = {
        ...left,
        name: betterName.name,
        nameScore: Math.max(left.nameScore || 0, right.nameScore || 0),
        normalizedName: this.normalizeAttachmentKey(betterName.name),
        kind,
        mime: left.mime || right.mime,
        url,
        linkUsable: Boolean(url),
        sourceElement: betterName.sourceElement || left.sourceElement || right.sourceElement
      };
      merged.dedupeKey = `${merged.kind}|${merged.normalizedName}|${this.getAttachmentUrlKey(url)}`;
      return this.bindAttachmentToMessage(merged, message, order);
    }

    bindAttachmentToMessage(attachment, message, order) {
      const dedupeKey =
        attachment.dedupeKey ||
        `${attachment.kind}|${this.normalizeAttachmentKey(attachment.name)}|${this.getAttachmentUrlKey(attachment.url)}`;
      return {
        ...attachment,
        id: `${message.id}-file-${hashString(dedupeKey || `${attachment.kind}:${order}`)}`,
        messageId: message.id,
        order,
        dedupeKey
      };
    }

    isDecorativeImage(image) {
      if (!(image instanceof Element)) return true;
      const alt = normalizeWhitespace(image.getAttribute("alt"));
      const semanticName = normalizeWhitespace(
        image.getAttribute("data-file-name") ||
          image.getAttribute("data-filename") ||
          image.getAttribute("title") ||
          image.getAttribute("aria-label") ||
          alt
      );
      const source = image.getAttribute("src") || "";
      const testId = `${image.getAttribute("data-testid") || ""} ${
        image.getAttribute("data-test-id") || ""
      }`;
      if (/avatar|logo|icon|profile|emoji/i.test(`${semanticName} ${source} ${testId}`)) {
        return true;
      }
      if (source.startsWith("data:image/svg")) return true;
      const explicitUploadSignal =
        /\.(png|jpe?g|gif|webp|avif|bmp|tiff?|heic)$/i.test(semanticName) ||
        /upload|attachment|file-thumbnail|uploaded-img/i.test(testId) ||
        /oaiusercontent|backend-api\/files|\/attachments?\//i.test(source);
      if (explicitUploadSignal) return false;
      const rect = image.getBoundingClientRect();
      const width = rect.width || Number(image.getAttribute("width")) || 0;
      const height = rect.height || Number(image.getAttribute("height")) || 0;
      return width > 0 && height > 0 && (width < 40 || height < 40);
    }
  }

  namespace.BaseAdapter = BaseAdapter;
  namespace.adapters = namespace.adapters || [];
})();
