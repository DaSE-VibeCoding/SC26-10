"use strict";

const LOCAL_INDEX_CHANNEL = "chat-navigator:local-index:v1";
const LOCAL_INDEX_VERSION = 1;
const DB_NAME = "chat-navigator-local-index-v1";
const DB_VERSION = 1;
const CONVERSATIONS_STORE = "conversations";
const META_STORE = "meta";
const MAX_CONVERSATIONS = 250;
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGES = 20000;
const MAX_ATTACHMENTS = 10000;
const TRUSTED_HOSTS = new Set([
  "chatgpt.com",
  "chat.openai.com",
  "gemini.google.com"
]);
const ALLOWED_ACTIONS = new Set([
  "enable",
  "disable",
  "status",
  "upsert",
  "search",
  "list",
  "remove",
  "clear",
  "stats"
]);

class LocalIndexError extends Error {
  constructor(message, code = "LOCAL_INDEX_ERROR", details = null) {
    super(message);
    this.name = "LocalIndexError";
    this.code = code;
    this.details = details;
  }
}

let databasePromise = null;

function openDatabase() {
  if (!globalThis.indexedDB) {
    return Promise.reject(
      new LocalIndexError("IndexedDB is unavailable in the extension background.", "UNAVAILABLE")
    );
  }
  if (databasePromise) return databasePromise;

  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(CONVERSATIONS_STORE)) {
        const store = database.createObjectStore(CONVERSATIONS_STORE, {
          keyPath: "conversationKey"
        });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
        store.createIndex("platform", "platform", { unique: false });
      }
      if (!database.objectStoreNames.contains(META_STORE)) {
        database.createObjectStore(META_STORE, { keyPath: "key" });
      }
    };
    request.onerror = () => {
      databasePromise = null;
      reject(
        new LocalIndexError(
          request.error?.message || "Unable to open the local index database.",
          "DATABASE_OPEN_FAILED"
        )
      );
    };
    request.onblocked = () => {
      databasePromise = null;
      reject(
        new LocalIndexError(
          "The local index database is blocked by another extension context.",
          "DATABASE_BLOCKED"
        )
      );
    };
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => {
        database.close();
        databasePromise = null;
      };
      resolve(database);
    };
  });
  return databasePromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
  });
}

function transactionDone(transaction) {
  const completion = new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error || new Error("IndexedDB transaction was aborted."));
    transaction.onerror = () => {
      // onabort supplies the final transaction error and prevents double rejection.
    };
  });
  // A request can fail before its caller reaches `await completion`; attaching
  // a rejection observer now avoids a transient unhandled-rejection report.
  completion.catch(() => {});
  return completion;
}

function text(value, maxLength) {
  const result = String(value ?? "");
  return result.length > maxLength ? result.slice(0, maxLength) : result;
}

function number(value, fallback = 0) {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
}

function integer(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Math.min(max, Math.max(min, Math.trunc(number(value, fallback))));
}

function byteSize(value) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch (_error) {
    throw new LocalIndexError("The conversation snapshot is not serializable.", "INVALID_INPUT");
  }
}

function recordByteSize(record) {
  const { byteSize: _storedByteSize, ...serializable } = record || {};
  return byteSize(serializable);
}

function storedByteSize(record) {
  const stored = number(record?.byteSize, -1);
  return stored >= 0 ? stored : recordByteSize(record);
}

function normalizeMessage(message, order) {
  const allowedRoles = new Set(["user", "assistant", "system", "tool", "other"]);
  const role = text(message?.role || "other", 32).toLowerCase();
  return {
    id: text(message?.id, 512),
    role: allowedRoles.has(role) ? role : "other",
    order: integer(message?.order, order),
    text: text(message?.text, 2000000),
    preview: text(message?.preview, 1000),
    turnId: text(message?.turnId, 512),
    turnOrder: integer(message?.turnOrder)
  };
}

function normalizeAttachment(attachment, order) {
  const allowedKinds = new Set(["pdf", "image", "video", "audio", "other"]);
  const kind = text(attachment?.kind || "other", 32).toLowerCase();
  return {
    id: text(attachment?.id, 512),
    messageId: text(attachment?.messageId, 512),
    order: integer(attachment?.order, order),
    name: text(attachment?.name, 500),
    kind: allowedKinds.has(kind) ? kind : "other",
    mime: text(attachment?.mime, 160),
    url: text(attachment?.url, 4096),
    linkUsable: Boolean(attachment?.linkUsable),
    turnId: text(attachment?.turnId, 512),
    turnOrder: integer(attachment?.turnOrder)
  };
}

function normalizeSnapshot(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new LocalIndexError("A valid conversation snapshot is required.", "INVALID_INPUT");
  }
  const conversationKey = text(input.conversationKey, 1000).trim();
  if (!conversationKey) {
    throw new LocalIndexError("conversationKey is required.", "INVALID_INPUT");
  }
  if (!Array.isArray(input.messages) || !Array.isArray(input.attachments)) {
    throw new LocalIndexError("messages and attachments must be arrays.", "INVALID_INPUT");
  }
  if (input.messages.length > MAX_MESSAGES || input.attachments.length > MAX_ATTACHMENTS) {
    throw new LocalIndexError(
      "The conversation contains too many index entries.",
      "SNAPSHOT_TOO_LARGE",
      { maxMessages: MAX_MESSAGES, maxAttachments: MAX_ATTACHMENTS }
    );
  }

  const record = {
    schemaVersion: 1,
    conversationKey,
    url: text(input.url, 4096),
    title: text(input.title, 500),
    platform: text(input.platform, 64).toLowerCase(),
    updatedAt: Math.max(0, number(input.updatedAt, Date.now())),
    messages: input.messages.map(normalizeMessage),
    attachments: input.attachments.map(normalizeAttachment)
  };
  record.byteSize = recordByteSize(record);
  if (record.byteSize > MAX_SNAPSHOT_BYTES) {
    throw new LocalIndexError(
      "This conversation is too large for the local index.",
      "SNAPSHOT_TOO_LARGE",
      { bytes: record.byteSize, maxBytes: MAX_SNAPSHOT_BYTES }
    );
  }
  return record;
}

async function getEnabled() {
  const database = await openDatabase();
  const transaction = database.transaction(META_STORE, "readonly");
  const done = transactionDone(transaction);
  const record = await requestResult(transaction.objectStore(META_STORE).get("enabled"));
  await done;
  return record?.value === true;
}

async function setEnabled(enabled) {
  const database = await openDatabase();
  const transaction = database.transaction(META_STORE, "readwrite");
  const done = transactionDone(transaction);
  transaction.objectStore(META_STORE).put({
    key: "enabled",
    value: Boolean(enabled),
    updatedAt: Date.now()
  });
  await done;
  return { enabled: Boolean(enabled) };
}

async function upsertConversation(snapshot) {
  if (!(await getEnabled())) {
    return { stored: false, enabled: false, reason: "disabled" };
  }
  const record = normalizeSnapshot(snapshot);
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(CONVERSATIONS_STORE);
  const existingRecords = await requestResult(store.getAll());
  const existing = existingRecords.find(
    (item) => item.conversationKey === record.conversationKey
  );
  record.createdAt = existing?.createdAt || Date.now();
  record.byteSize = recordByteSize(record);
  if (record.byteSize > MAX_SNAPSHOT_BYTES) {
    transaction.abort();
    try {
      await done;
    } catch (_error) {
      // The intentional abort only closes the oversized write transaction.
    }
    throw new LocalIndexError(
      "This conversation is too large for the local index.",
      "SNAPSHOT_TOO_LARGE",
      { bytes: record.byteSize, maxBytes: MAX_SNAPSHOT_BYTES }
    );
  }

  const retained = existingRecords
    .filter((item) => item.conversationKey !== record.conversationKey)
    .sort((left, right) => number(left.updatedAt) - number(right.updatedAt));
  let totalBytes = record.byteSize + retained.reduce(
    (sum, item) => sum + Math.max(0, storedByteSize(item)),
    0
  );
  const prunedKeys = [];
  while (
    retained.length + 1 > MAX_CONVERSATIONS ||
    (totalBytes > MAX_TOTAL_BYTES && retained.length > 0)
  ) {
    const removed = retained.shift();
    totalBytes -= Math.max(0, storedByteSize(removed));
    prunedKeys.push(removed.conversationKey);
    store.delete(removed.conversationKey);
  }
  store.put(record);
  await done;
  return {
    stored: true,
    enabled: true,
    conversationKey: record.conversationKey,
    byteSize: record.byteSize,
    messages: record.messages.length,
    attachments: record.attachments.length,
    pruned: prunedKeys
  };
}

function normalizeSearchOptions(options) {
  const source = options && typeof options === "object" && !Array.isArray(options) ? options : {};
  const types = Array.isArray(source.types)
    ? source.types.filter((item) => ["message", "attachment"].includes(item))
    : ["message", "attachment"];
  const roles = Array.isArray(source.roles)
    ? source.roles.map((item) => text(item, 32).toLowerCase())
    : [];
  const kinds = Array.isArray(source.kinds)
    ? source.kinds.map((item) => text(item, 32).toLowerCase())
    : [];
  const terms = Array.isArray(source.terms)
    ? source.terms.map((item) => text(item, 500).trim()).filter(Boolean).slice(0, 24)
    : [];
  return {
    limit: integer(source.limit, 100, 1, 500),
    platform: text(source.platform, 64).toLowerCase(),
    conversationKey: text(source.conversationKey, 1000),
    types: new Set(types.length ? types : ["message", "attachment"]),
    roles: new Set(roles),
    kinds: new Set(kinds),
    terms,
    caseSensitive: Boolean(source.caseSensitive),
    mode: ["phrase", "all", "any"].includes(source.mode) ? source.mode : "phrase",
    from: Math.max(0, number(source.from, 0)),
    to: Math.max(0, number(source.to, Number.MAX_SAFE_INTEGER))
  };
}

function createMatcher(query, options) {
  const source = options.caseSensitive ? query : query.toLocaleLowerCase();
  const tokens = (options.terms.length ? options.terms : source.split(/\s+/))
    .map((term) => options.caseSensitive ? term : term.toLocaleLowerCase())
    .filter(Boolean);
  return (value) => {
    const original = String(value || "");
    const haystack = options.caseSensitive ? original : original.toLocaleLowerCase();
    let matched = false;
    if (options.mode === "all") matched = tokens.length > 0 && tokens.every((token) => haystack.includes(token));
    else if (options.mode === "any") matched = tokens.some((token) => haystack.includes(token));
    else matched = source.length > 0 && haystack.includes(source);
    if (!matched) return null;

    const needle = options.mode === "phrase" ? source : tokens.find((token) => haystack.includes(token));
    const position = Math.max(0, haystack.indexOf(needle || source));
    const start = Math.max(0, position - 110);
    const end = Math.min(original.length, position + Math.max(needle?.length || 0, 1) + 220);
    let occurrences = 0;
    let cursor = 0;
    if (needle) {
      while (occurrences < 20) {
        const found = haystack.indexOf(needle, cursor);
        if (found < 0) break;
        occurrences += 1;
        cursor = found + Math.max(1, needle.length);
      }
    }
    return {
      snippet: `${start > 0 ? "…" : ""}${original.slice(start, end)}${end < original.length ? "…" : ""}`,
      position,
      length: Math.max(1, String(needle || source || " ").length),
      score: 10 + occurrences
    };
  };
}

async function searchConversations(queryValue, rawOptions) {
  const query = text(queryValue, 500).trim();
  if (!query) return [];
  const options = normalizeSearchOptions(rawOptions);
  const matcher = createMatcher(query, options);
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readonly");
  const done = transactionDone(transaction);
  const records = await requestResult(transaction.objectStore(CONVERSATIONS_STORE).getAll());
  await done;
  const results = [];

  for (const record of records) {
    if (options.platform && record.platform !== options.platform) continue;
    if (options.conversationKey && record.conversationKey !== options.conversationKey) continue;
    if (record.updatedAt < options.from || record.updatedAt > options.to) continue;
    const titleMatch = matcher(record.title);

    if (options.types.has("message")) {
      for (const message of record.messages || []) {
        if (options.roles.size && !options.roles.has(message.role)) continue;
        const match = matcher(message.text || message.preview);
        if (!match) continue;
        results.push({
          type: "message",
          conversationKey: record.conversationKey,
          conversationTitle: record.title,
          platform: record.platform,
          conversationUrl: record.url,
          updatedAt: record.updatedAt,
          id: message.id,
          messageId: message.id,
          role: message.role,
          order: message.order,
          turnId: message.turnId,
          turnOrder: message.turnOrder,
          snippet: match.snippet,
          matchPosition: match.position,
          matchLength: match.length,
          score: match.score + (titleMatch ? 3 : 0)
        });
      }
    }

    if (options.types.has("attachment")) {
      for (const attachment of record.attachments || []) {
        if (options.kinds.size && !options.kinds.has(attachment.kind)) continue;
        const match = matcher(`${attachment.name} ${attachment.mime}`);
        if (!match) continue;
        results.push({
          type: "attachment",
          conversationKey: record.conversationKey,
          conversationTitle: record.title,
          platform: record.platform,
          conversationUrl: record.url,
          updatedAt: record.updatedAt,
          id: attachment.id,
          messageId: attachment.messageId,
          name: attachment.name,
          kind: attachment.kind,
          mime: attachment.mime,
          url: attachment.url,
          linkUsable: attachment.linkUsable,
          order: attachment.order,
          turnId: attachment.turnId,
          turnOrder: attachment.turnOrder,
          snippet: match.snippet,
          matchPosition: match.position,
          score: match.score + (titleMatch ? 3 : 0)
        });
      }
    }
  }

  return results
    .sort((left, right) => right.score - left.score || right.updatedAt - left.updatedAt)
    .slice(0, options.limit);
}

async function listConversations(rawOptions) {
  const options = rawOptions && typeof rawOptions === "object" ? rawOptions : {};
  const platform = text(options.platform, 64).toLowerCase();
  const offset = integer(options.offset, 0, 0, 100000);
  const limit = integer(options.limit, 100, 1, 500);
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readonly");
  const done = transactionDone(transaction);
  const records = await requestResult(transaction.objectStore(CONVERSATIONS_STORE).getAll());
  await done;
  return records
    .filter((record) => !platform || record.platform === platform)
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(offset, offset + limit)
    .map((record) => ({
      conversationKey: record.conversationKey,
      url: record.url,
      title: record.title,
      platform: record.platform,
      updatedAt: record.updatedAt,
      createdAt: record.createdAt,
      messageCount: record.messages?.length || 0,
      attachmentCount: record.attachments?.length || 0,
      byteSize: record.byteSize || 0
    }));
}

async function removeConversation(conversationKeyValue) {
  const conversationKey = text(conversationKeyValue, 1000).trim();
  if (!conversationKey) {
    throw new LocalIndexError("conversationKey is required.", "INVALID_INPUT");
  }
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(CONVERSATIONS_STORE);
  const existed = Boolean(await requestResult(store.get(conversationKey)));
  if (existed) store.delete(conversationKey);
  await done;
  return { removed: existed, conversationKey };
}

async function clearConversations() {
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readwrite");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(CONVERSATIONS_STORE);
  const removed = await requestResult(store.count());
  store.clear();
  await done;
  return { cleared: true, removed };
}

async function getStats() {
  const database = await openDatabase();
  const transaction = database.transaction(CONVERSATIONS_STORE, "readonly");
  const done = transactionDone(transaction);
  const records = await requestResult(transaction.objectStore(CONVERSATIONS_STORE).getAll());
  await done;
  let quota = null;
  let usage = null;
  try {
    const estimate = await navigator.storage?.estimate?.();
    quota = Number.isFinite(estimate?.quota) ? estimate.quota : null;
    usage = Number.isFinite(estimate?.usage) ? estimate.usage : null;
  } catch (_error) {
    // The application-level byte counters remain available.
  }
  return {
    enabled: await getEnabled(),
    conversations: records.length,
    messages: records.reduce((sum, record) => sum + (record.messages?.length || 0), 0),
    attachments: records.reduce((sum, record) => sum + (record.attachments?.length || 0), 0),
    indexedBytes: records.reduce((sum, record) => sum + number(record.byteSize), 0),
    maxConversations: MAX_CONVERSATIONS,
    maxSnapshotBytes: MAX_SNAPSHOT_BYTES,
    maxTotalBytes: MAX_TOTAL_BYTES,
    originUsage: usage,
    originQuota: quota
  };
}

function isTrustedSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const candidate = sender.url || sender.origin || sender.tab?.url || "";
  try {
    const url = new URL(candidate);
    if (url.protocol === "chrome-extension:" && url.hostname === chrome.runtime.id) return true;
    return url.protocol === "https:" && TRUSTED_HOSTS.has(url.hostname);
  } catch (_error) {
    return false;
  }
}

function assertPayload(action, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new LocalIndexError("The request payload must be an object.", "INVALID_REQUEST");
  }
  const allowedKeys = {
    enable: [],
    disable: [],
    status: [],
    upsert: ["snapshot"],
    search: ["query", "options"],
    list: ["options"],
    remove: ["conversationKey"],
    clear: [],
    stats: []
  }[action];
  if (Object.keys(payload).some((key) => !allowedKeys.includes(key))) {
    throw new LocalIndexError("The request contains unsupported fields.", "INVALID_REQUEST");
  }

  const assertOptionKeys = (value, allowed) => {
    if (value === undefined) return;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new LocalIndexError("Request options must be an object.", "INVALID_REQUEST");
    }
    if (Object.keys(value).some((key) => !allowed.includes(key))) {
      throw new LocalIndexError("Request options contain unsupported fields.", "INVALID_REQUEST");
    }
  };
  if (action === "search") {
    assertOptionKeys(payload.options, [
      "limit",
      "platform",
      "conversationKey",
      "types",
      "roles",
      "kinds",
      "caseSensitive",
      "mode",
      "terms",
      "from",
      "to"
    ]);
  }
  if (action === "list") {
    assertOptionKeys(payload.options, ["platform", "offset", "limit"]);
  }
}

async function dispatch(action, payload) {
  assertPayload(action, payload);
  switch (action) {
    case "enable":
      return setEnabled(true);
    case "disable":
      return setEnabled(false);
    case "status":
      return { enabled: await getEnabled() };
    case "upsert":
      return upsertConversation(payload.snapshot);
    case "search":
      return searchConversations(payload.query, payload.options);
    case "list":
      return listConversations(payload.options);
    case "remove":
      return removeConversation(payload.conversationKey);
    case "clear":
      return clearConversations();
    case "stats":
      return getStats();
    default:
      throw new LocalIndexError("Unsupported local index action.", "INVALID_REQUEST");
  }
}

function errorResponse(error) {
  let code = error?.code || "LOCAL_INDEX_ERROR";
  if (error?.name === "QuotaExceededError") code = "STORAGE_QUOTA_EXCEEDED";
  if (error?.name === "DataError") code = "INVALID_INPUT";
  return {
    ok: false,
    error: {
      code,
      message: error instanceof Error ? error.message : String(error),
      details: error?.details || null
    }
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    !message ||
    message.channel !== LOCAL_INDEX_CHANNEL ||
    message.version !== LOCAL_INDEX_VERSION
  ) {
    return false;
  }
  if (!ALLOWED_ACTIONS.has(message.action)) {
    sendResponse(errorResponse(new LocalIndexError("Unknown action.", "INVALID_REQUEST")));
    return false;
  }
  if (!isTrustedSender(sender)) {
    sendResponse(errorResponse(new LocalIndexError("Untrusted sender.", "UNTRUSTED_SENDER")));
    return false;
  }

  dispatch(message.action, message.payload || {})
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse(errorResponse(error)));
  return true;
});
