(() => {
  "use strict";

  const namespace = (globalThis.__CHAT_NAVIGATOR__ =
    globalThis.__CHAT_NAVIGATOR__ || {});

  const ALLOWED_ROLES = Object.freeze(["user", "assistant", "file"]);
  const DEFAULT_OPTIONS = Object.freeze({
    regex: false,
    roles: ALLOWED_ROLES,
    sort: "order",
    contextChars: 52,
    maxSnippets: 3,
    limit: Infinity
  });

  function asText(value) {
    return value == null ? "" : String(value);
  }

  function clampInteger(value, fallback, minimum, maximum) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(maximum, Math.max(minimum, Math.round(number)));
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function makeError(code, message, details = "") {
    return { code, message, details };
  }

  function queryError(query, error, options = {}) {
    return {
      ok: false,
      error,
      query,
      mode: options.regex ? "regex" : "text",
      terms: [],
      roles: normalizeRoles(options.roles),
      sort: normalizeSort(options),
      scanned: 0,
      total: 0,
      results: [],
      truncated: false
    };
  }

  function normalizeRoles(value) {
    if (value == null || value === "all") return [...ALLOWED_ROLES];
    const supplied = value instanceof Set ? [...value] : Array.isArray(value) ? value : [value];
    const selected = new Set(
      supplied.map((role) => asText(role).toLocaleLowerCase()).filter(Boolean)
    );
    return ALLOWED_ROLES.filter((role) => selected.has(role));
  }

  function normalizeSort(options) {
    return options.sort === "relevance" || options.sortBy === "relevance"
      ? "relevance"
      : "order";
  }

  function parsePlainTerms(query) {
    const terms = [];
    const seen = new Set();
    let cursor = 0;

    while (cursor < query.length) {
      while (cursor < query.length && /\s/u.test(query[cursor])) cursor += 1;
      if (cursor >= query.length) break;

      const opener = query[cursor];
      const closingQuote = opener === "\"" ? "\"" : opener === "“" ? "”" : null;
      let phrase = false;
      let value = "";

      if (closingQuote) {
        phrase = true;
        cursor += 1;
        while (cursor < query.length) {
          const character = query[cursor];
          if (character === "\\" && cursor + 1 < query.length) {
            const next = query[cursor + 1];
            if (next === closingQuote || next === "\\") {
              value += next;
              cursor += 2;
              continue;
            }
          }
          if (character === closingQuote) {
            cursor += 1;
            break;
          }
          value += character;
          cursor += 1;
        }
      } else {
        const start = cursor;
        while (cursor < query.length && !/\s/u.test(query[cursor])) cursor += 1;
        value = query.slice(start, cursor);
      }

      value = value.trim();
      if (!value) continue;
      const dedupeKey = value.toLocaleLowerCase();
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      terms.push({ value, phrase, regex: false });
    }

    return terms;
  }

  function findClosingSlash(value) {
    for (let index = value.length - 1; index > 0; index -= 1) {
      if (value[index] !== "/") continue;
      let backslashes = 0;
      for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) {
        backslashes += 1;
      }
      if (backslashes % 2 === 0) return index;
    }
    return -1;
  }

  function compileRegexQuery(query) {
    let pattern = query;
    let requestedFlags = "";

    if (query.startsWith("/")) {
      const closingSlash = findClosingSlash(query);
      if (closingSlash > 0) {
        const possibleFlags = query.slice(closingSlash + 1);
        if (/^[a-z]*$/i.test(possibleFlags)) {
          pattern = query.slice(1, closingSlash);
          requestedFlags = possibleFlags;
        }
      }
    }

    const unsupported = [...requestedFlags].find((flag) => !"dgimsuvy".includes(flag));
    if (unsupported) {
      return {
        ok: false,
        error: makeError(
          "INVALID_REGEX_FLAGS",
          `不支持正则标志“${unsupported}”。`,
          requestedFlags
        )
      };
    }

    if (new Set(requestedFlags).size !== requestedFlags.length) {
      return {
        ok: false,
        error: makeError("INVALID_REGEX_FLAGS", "正则标志不能重复。", requestedFlags)
      };
    }

    const flagSet = new Set(requestedFlags);
    flagSet.delete("d");
    flagSet.delete("y");
    flagSet.add("g");
    flagSet.add("i");
    const flags = "gimsuv".split("").filter((flag) => flagSet.has(flag)).join("");

    try {
      const expression = new RegExp(pattern, flags);
      return {
        ok: true,
        expression,
        pattern,
        flags,
        terms: [{ value: pattern, phrase: false, regex: true }]
      };
    } catch (error) {
      return {
        ok: false,
        error: makeError(
          "INVALID_REGEX",
          "正则表达式无效，请检查括号、转义和字符组。",
          error instanceof Error ? error.message : asText(error)
        )
      };
    }
  }

  function compileQuery(query, regex) {
    if (!query) {
      return { ok: true, empty: true, mode: regex ? "regex" : "text", terms: [] };
    }
    if (regex) {
      const compiled = compileRegexQuery(query);
      return compiled.ok ? { ...compiled, empty: false, mode: "regex" } : compiled;
    }
    const terms = parsePlainTerms(query);
    return { ok: true, empty: terms.length === 0, mode: "text", terms };
  }

  function advanceAfterEmptyMatch(expression, text) {
    if (expression.lastIndex >= text.length) {
      expression.lastIndex = text.length + 1;
      return;
    }
    const codePoint = text.codePointAt(expression.lastIndex);
    expression.lastIndex += codePoint != null && codePoint > 0xffff ? 2 : 1;
  }

  function findExpressionMatches(text, expression, term, termIndex) {
    const matches = [];
    expression.lastIndex = 0;
    let match;

    while ((match = expression.exec(text)) !== null) {
      const value = match[0];
      matches.push({
        index: match.index,
        end: match.index + value.length,
        length: value.length,
        value,
        term: term.value,
        termIndex,
        phrase: Boolean(term.phrase),
        regex: Boolean(term.regex)
      });
      if (value.length === 0) advanceAfterEmptyMatch(expression, text);
    }
    expression.lastIndex = 0;
    return matches;
  }

  function findTextMatches(text, terms) {
    const matches = [];
    const termCounts = [];

    for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
      const term = terms[termIndex];
      const expression = new RegExp(escapeRegExp(term.value), "giu");
      const termMatches = findExpressionMatches(text, expression, term, termIndex);
      if (termMatches.length === 0) return null;
      matches.push(...termMatches);
      termCounts.push({
        term: term.value,
        phrase: Boolean(term.phrase),
        regex: false,
        count: termMatches.length
      });
    }

    matches.sort((left, right) => left.index - right.index || right.length - left.length);
    return { matches, termCounts };
  }

  function findRegexMatches(text, compiled) {
    const term = compiled.terms[0];
    const matches = findExpressionMatches(text, compiled.expression, term, 0);
    if (matches.length === 0) return null;
    return {
      matches,
      termCounts: [{ term: compiled.pattern, phrase: false, regex: true, count: matches.length }]
    };
  }

  function mergeHighlights(matches, sourceStart, sourceEnd, prefixLength) {
    const ranges = matches
      .filter((match) => match.length > 0 && match.index < sourceEnd && match.end > sourceStart)
      .map((match) => ({
        start: Math.max(match.index, sourceStart) - sourceStart + prefixLength,
        end: Math.min(match.end, sourceEnd) - sourceStart + prefixLength,
        termIndexes: [match.termIndex]
      }))
      .sort((left, right) => left.start - right.start || left.end - right.end);
    const merged = [];

    for (const range of ranges) {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end) {
        previous.end = Math.max(previous.end, range.end);
        previous.termIndexes = [...new Set([...previous.termIndexes, ...range.termIndexes])];
      } else {
        merged.push(range);
      }
    }

    return merged.map((range) => ({
      ...range,
      length: range.end - range.start
    }));
  }

  function buildSnippets(text, matches, contextChars, maxSnippets) {
    if (matches.length === 0 || maxSnippets === 0) return [];
    const maxWindowLength = Math.max(96, contextChars * 2 + 160);
    const windows = [];

    for (const match of matches) {
      const matchEnd = match.length === 0 ? Math.min(text.length, match.index + 1) : match.end;
      const proposed = {
        start: Math.max(0, match.index - contextChars),
        end: Math.min(text.length, matchEnd + contextChars),
        termIndexes: new Set([match.termIndex]),
        hitCount: 1
      };
      const previous = windows[windows.length - 1];
      const unionLength = previous ? Math.max(previous.end, proposed.end) - previous.start : 0;
      if (previous && proposed.start <= previous.end && unionLength <= maxWindowLength) {
        previous.end = Math.max(previous.end, proposed.end);
        previous.termIndexes.add(match.termIndex);
        previous.hitCount += 1;
      } else {
        windows.push(proposed);
      }
    }

    const selected = windows
      .slice()
      .sort(
        (left, right) =>
          right.termIndexes.size - left.termIndexes.size ||
          right.hitCount - left.hitCount ||
          left.start - right.start
      )
      .slice(0, maxSnippets)
      .sort((left, right) => left.start - right.start);

    return selected.map((window) => {
      const leadingEllipsis = window.start > 0;
      const trailingEllipsis = window.end < text.length;
      const prefix = leadingEllipsis ? "…" : "";
      const suffix = trailingEllipsis ? "…" : "";
      const snippetText = `${prefix}${text.slice(window.start, window.end)}${suffix}`;
      return {
        text: snippetText,
        sourceStart: window.start,
        sourceEnd: window.end,
        leadingEllipsis,
        trailingEllipsis,
        highlights: mergeHighlights(matches, window.start, window.end, prefix.length)
      };
    });
  }

  function calculateScore(text, matchData, terms, mode) {
    const firstIndex = matchData.matches[0]?.index ?? text.length;
    const phraseHits = matchData.termCounts.reduce(
      (total, term) => total + (term.phrase ? term.count : 0),
      0
    );
    let score = matchData.matches.length * 10 + phraseHits * 5;
    if (firstIndex === 0) score += 5;
    else score += Math.max(0, 4 - firstIndex / Math.max(25, text.length));

    if (mode === "text") {
      const foldedText = text.toLocaleLowerCase();
      for (const term of terms) {
        const foldedTerm = term.value.toLocaleLowerCase();
        if (foldedText === foldedTerm) score += 20;
        else if (foldedText.startsWith(foldedTerm)) score += 5;
      }
    }
    return Number(score.toFixed(4));
  }

  function attachmentIdentity(attachment, parentMessageId, index) {
    if (attachment?.id != null && attachment.id !== "") return `id:${attachment.id}`;
    return [
      "file",
      attachment?.messageId || parentMessageId || "",
      attachment?.name || "",
      attachment?.url || "",
      attachment?.order ?? index
    ].join(":");
  }

  class SearchEngine {
    /**
     * @param {{messages?: Array, attachments?: Array}} data scanner state or data arrays
     * @param {object} defaults default search options
     */
    constructor(data = {}, defaults = {}) {
      this.defaults = { ...DEFAULT_OPTIONS, ...defaults };
      this.messages = [];
      this.attachments = [];
      this.records = [];
      this.setData(data);
    }

    setData(data = {}) {
      this.messages = Array.isArray(data.messages) ? data.messages.slice() : [];
      const explicitAttachments = Array.isArray(data.attachments) ? data.attachments : [];
      const attachments = [];
      const seen = new Set();

      const addAttachment = (attachment, parentMessageId, index) => {
        if (!attachment || typeof attachment !== "object") return;
        const key = attachmentIdentity(attachment, parentMessageId, index);
        if (seen.has(key)) return;
        seen.add(key);
        attachments.push({ attachment, parentMessageId: attachment.messageId || parentMessageId || null });
      };

      explicitAttachments.forEach((attachment, index) =>
        addAttachment(attachment, attachment?.messageId, index)
      );
      this.messages.forEach((message) => {
        if (!Array.isArray(message?.attachments)) return;
        message.attachments.forEach((attachment, index) =>
          addAttachment(attachment, message.id, index)
        );
      });

      this.attachments = attachments.map((entry) => entry.attachment);
      this.records = this.buildRecords(attachments);
      return this;
    }

    update(data = {}) {
      return this.setData(data);
    }

    clear() {
      this.messages = [];
      this.attachments = [];
      this.records = [];
      return this;
    }

    buildRecords(attachmentEntries) {
      const records = [];
      const buckets = new Map();
      const consumed = new Set();

      attachmentEntries.forEach((entry, index) => {
        const messageId = entry.parentMessageId;
        if (!messageId) return;
        if (!buckets.has(messageId)) buckets.set(messageId, []);
        buckets.get(messageId).push({ ...entry, attachmentIndex: index });
      });

      const pushRecord = (type, role, item, text, sourceIndex) => {
        records.push({ type, role, item, text: asText(text), sourceIndex });
      };

      this.messages.forEach((message, messageIndex) => {
        const role = asText(message?.role).toLocaleLowerCase();
        if (role === "user" || role === "assistant") {
          pushRecord("message", role, message, message?.text || "", messageIndex);
        }
        const messageId = message?.id;
        for (const entry of buckets.get(messageId) || []) {
          consumed.add(entry.attachmentIndex);
          pushRecord(
            "file",
            "file",
            entry.attachment,
            entry.attachment.name || "",
            entry.attachmentIndex
          );
        }
      });

      attachmentEntries.forEach((entry, attachmentIndex) => {
        if (consumed.has(attachmentIndex)) return;
        pushRecord(
          "file",
          "file",
          entry.attachment,
          entry.attachment.name || "",
          attachmentIndex
        );
      });

      return records.map((record, order) => ({ ...record, order }));
    }

    getStats() {
      return {
        messages: this.messages.length,
        attachments: this.attachments.length,
        searchable: this.records.length
      };
    }

    parseQuery(query, options = {}) {
      return SearchEngine.parseQuery(query, { ...this.defaults, ...options });
    }

    search(query, options = {}) {
      const settings = { ...this.defaults, ...options };
      let cleanQuery;
      try {
        cleanQuery = asText(query).trim();
      } catch (error) {
        return queryError(
          "",
          makeError(
            "INVALID_QUERY",
            "无法读取搜索内容。",
            error instanceof Error ? error.message : asText(error)
          ),
          settings
        );
      }

      const compiled = compileQuery(cleanQuery, Boolean(settings.regex));
      if (!compiled.ok) return queryError(cleanQuery, compiled.error, settings);

      const roles = normalizeRoles(settings.roles);
      const roleSet = new Set(roles);
      const sort = normalizeSort(settings);
      const contextChars = clampInteger(settings.contextChars, 52, 0, 500);
      const maxSnippets = clampInteger(settings.maxSnippets, 3, 0, 20);
      const numericLimit = Number(settings.limit);
      const limit = Number.isFinite(numericLimit)
        ? Math.max(0, Math.floor(numericLimit))
        : Infinity;

      if (compiled.empty || roles.length === 0) {
        return {
          ok: true,
          error: null,
          query: cleanQuery,
          mode: compiled.mode,
          terms: compiled.terms,
          roles,
          sort,
          scanned: 0,
          total: 0,
          results: [],
          truncated: false
        };
      }

      const results = [];
      let scanned = 0;
      for (const record of this.records) {
        if (!roleSet.has(record.role)) continue;
        scanned += 1;
        const matchData =
          compiled.mode === "regex"
            ? findRegexMatches(record.text, compiled)
            : findTextMatches(record.text, compiled.terms);
        if (!matchData) continue;

        const snippets = buildSnippets(
          record.text,
          matchData.matches,
          contextChars,
          maxSnippets
        );
        const item = record.item;
        const isFile = record.type === "file";
        results.push({
          id: item?.id || `${record.type}-${record.order}`,
          type: record.type,
          role: record.role,
          messageId: isFile ? item?.messageId || null : item?.id || null,
          turnId: item?.turnId || null,
          turnOrder: Number.isFinite(item?.turnOrder) ? item.turnOrder : null,
          order: record.order,
          sourceOrder: Number.isFinite(item?.order) ? item.order : record.sourceIndex,
          text: record.text,
          matchCount: matchData.matches.length,
          termCounts: matchData.termCounts,
          matches: matchData.matches,
          score: calculateScore(record.text, matchData, compiled.terms, compiled.mode),
          snippet: snippets[0]?.text || "",
          snippets,
          item,
          message: isFile ? null : item,
          attachment: isFile ? item : null
        });
      }

      if (sort === "relevance") {
        results.sort((left, right) => right.score - left.score || left.order - right.order);
      } else {
        results.sort((left, right) => left.order - right.order);
      }

      const total = results.length;
      return {
        ok: true,
        error: null,
        query: cleanQuery,
        mode: compiled.mode,
        terms: compiled.terms.map(({ value, phrase, regex }) => ({ value, phrase, regex })),
        roles,
        sort,
        scanned,
        total,
        results: results.slice(0, limit),
        truncated: total > limit
      };
    }

    static parseQuery(query, options = {}) {
      let cleanQuery;
      try {
        cleanQuery = asText(query).trim();
      } catch (error) {
        return {
          ok: false,
          error: makeError(
            "INVALID_QUERY",
            "无法读取搜索内容。",
            error instanceof Error ? error.message : asText(error)
          )
        };
      }
      const compiled = compileQuery(cleanQuery, Boolean(options.regex));
      if (!compiled.ok) return { ok: false, error: compiled.error };
      return {
        ok: true,
        error: null,
        query: cleanQuery,
        mode: compiled.mode,
        empty: compiled.empty,
        pattern: compiled.pattern || null,
        flags: compiled.flags || null,
        terms: compiled.terms.map(({ value, phrase, regex }) => ({ value, phrase, regex }))
      };
    }

    static search(data, query, options = {}) {
      return new SearchEngine(data).search(query, options);
    }
  }

  SearchEngine.ROLES = ALLOWED_ROLES;
  SearchEngine.DEFAULT_OPTIONS = DEFAULT_OPTIONS;
  namespace.SearchEngine = SearchEngine;
})();
