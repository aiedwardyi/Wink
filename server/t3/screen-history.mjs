import { randomUUID } from "node:crypto";
import { savedLinks } from "./screen-rows.mjs";
import { savedMessage } from "./screen-media.ts";
import { pictureMarkdown } from "./screen-talk.mjs";
import { nativeMessageId } from "./screen-turns.mjs";

const fold = text => text.toLowerCase().replace(/\s+/g, " ").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/ς/g, "σ");
const wrap = (index, count) => (index % count + count) % count;

// The engine returns at most 17 entries. Use the active path to ask for
// the right window, then use the engine's actual counts at the visible anchors.
function findSaved(rows, input, threadId, saved) {
  if (typeof input.query !== "string" || input.query.length > 200) return;
  const query = fold(input.query.trim());
  if (!query) return;
  const entries = [], anchors = new Map();
  let count = 0, local = 0, start;
  for (const row of rows) {
    const text = fold(row.role === "user" ? savedMessage(row.text).text : (row.text ?? ""));
    let hits = 0;
    for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) hits++;
    if (!saved.has(row.id)) {
      anchors.set(row.id, entries.length);
      local += hits;
      continue;
    }
    const entryId = "saved-" + row.id;
    if (entryId === input.start?.entryId) start = count + local + Math.min(input.start.occurrence, hits);
    if (hits) entries.push({ entryId, runId: "saved-run-" + row.id, startIndex: count, count: hits, local });
    count += hits;
  }
  if (!count) return;

  const { index, offset = 0 } = input;
  if (!input.start) start = 0;
  if (index !== undefined || (start !== undefined && offset)) {
    const target = index ?? start + offset;
    let position = target;
    for (const entry of entries) {
      const before = target - entry.startIndex - entry.local;
      if (before <= 0) break;
      position -= Math.min(before, entry.count);
    }
    if (index !== undefined) input.index = position;
    else input.offset = position;
  }

  return result => {
    if (result.complete === false) return;
    const native = result.totalMatches;
    const total = count + native;
    const hits = [...(result.navigation ?? [])].sort((a, b) => a.startIndex - b.startIndex);
    const navigation = [];
    let inserted = 0, lower = 0, cursor = 0;
    // Native start indices stay absolute even when the window wraps or omits matches.
    function insert(until, upper) {
      while (cursor < until) {
        const { local, ...entry } = entries[cursor++];
        const position = Math.max(lower, Math.min(upper, local));
        entry.startIndex += position;
        if (input.start?.entryId === entry.entryId) start = entry.startIndex + Math.min(input.start.occurrence, entry.count);
        navigation.push(entry);
        inserted += entry.count;
      }
    }
    const origin = native ? wrap(result.activeIndex - offset, native) : 0;
    let from = 0;
    for (const entry of hits) {
      const boundary = anchors.get(nativeMessageId({ threadId, messageId: entry.entryId }));
      if (boundary !== undefined) insert(boundary, entry.startIndex);
      else while (entries[cursor]?.local <= entry.startIndex) insert(cursor + 1, entry.startIndex);
      if (origin >= entry.startIndex && origin < entry.startIndex + entry.count) from = origin + inserted;
      navigation.push({ ...entry, startIndex: entry.startIndex + inserted });
      lower = entry.startIndex + entry.count;
    }
    insert(entries.length, native);
    const activeIndex = index === undefined ? wrap((start ?? from) + offset, total) : Math.min(index, total - 1);
    const at = navigation.findIndex(entry => activeIndex >= entry.startIndex && activeIndex < entry.startIndex + entry.count);
    if (at < 0) return;
    const { entryId, runId, startIndex } = navigation[at];
    result.totalMatches = total;
    result.activeIndex = activeIndex;
    result.match = { entryId, runId, occurrence: activeIndex - startIndex };
    // The page accepts up to 17 adjacent entries and asks again when it leaves that window.
    result.navigation = navigation.length <= 17 ? navigation :
      Array.from({ length: 17 }, (_, i) => navigation[wrap(at + i - 8, navigation.length)]);
  };
}

// Only opaque cursors from this screen can page back through the shared store.
export function screenHistory(threadId, rows, path = rows) {
  // A synced reply belongs after the preceding local message on the active
  // branch. Clocks on two PCs need not agree. Keep the original prefix paged.
  const saved = new Set(rows.map(row => row.id));
  const earlier = [], searchable = [];
  const before = new Map(), after = new Map();
  let anchor, tail = [], indexed = 0;
  // Local turns append to this path until a sync selects a new one.
  function indexRows() {
    for (; indexed < path.length; indexed++) {
      const row = path[indexed];
      const picture = row.kind === "screen" && row.shown === true && row.role === "bot" && pictureMarkdown(row.image, row.text);
      const text = row.kind === "text" && row.text && !row.summarized && !row.quick && !row.roomEcho &&
        (row.role === "bot" || row.role === "user");
      if (!text && !picture) continue;
      // A picture the new chat already shows is a live row. Weaving it again would show it twice.
      if (picture && !saved.has(row.id)) continue;
      searchable.push(row);
      if (!saved.has(row.id)) {
        // Resume and other server sends use independent UUIDs. Keep their
        // following imports at the end until the next screen turn anchors them.
        anchor = /^[a-f0-9]{64}$/.test(row.id) ? row.id : null;
        if (anchor && tail.length) {
          before.set(anchor, tail);
          tail = [];
        }
        continue;
      }
      if (anchor === undefined) earlier.push(row);
      else if (anchor === null) tail.push(row);
      else {
        if (!after.has(anchor)) after.set(anchor, []);
        after.get(anchor).push(row);
      }
    }
  }
  if (saved.size) indexRows();
  const pages = new Map();
  function cursor(end, sequence) {
    if (!end) return null;
    const id = randomUUID();
    pages.set(id, { end, sequence });
    return id;
  }
  function render(rows, first = 0) {
    const messages = [];
    const items = rows.map((row, index) => {
      const position = first + index;
      const at = new Date(row.at).toISOString();
      const id = "saved-" + row.id;
      const user = row.role === "user";
      const runId = "saved-run-" + row.id;
      if (row.kind === "screen") {
        const sentMessage = pictureMarkdown(row.image, row.text);
        const item = { threadId, id, messageId: id, runId, nodeId: null, ordinal: position, status: "completed",
          title: null, startedAt: at, completedAt: at, updatedAt: at, attachments: [], input: {},
          providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
          type: "dynamic_tool", toolName: "mcp__t3-code__send_to_user", output: { sentMessage } };
        return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
      }
      const common = { threadId, runId, nodeId: null, ...(user ? savedMessage(row.text) : { text: row.text, attachments: [] }), updatedAt: at };
      const by = user ? { createdBy: "user", creationSource: "web" } : { createdBy: "agent", creationSource: "provider" };
      messages.push({ ...common, ...by, id, createdAt: at, streaming: false, role: user ? "user" : "assistant" });
      const item = { ...common, id, messageId: id, ordinal: position, status: "completed", title: null,
        startedAt: at, completedAt: at, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
        ...(user ? { ...by, type: "user_message", inputIntent: "turn_start" } : { type: "assistant_message", streaming: false }) };
      return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
    });
    return { items, messages };
  }
  function batch(end, size, snapshotSequence) {
    const first = Math.max(0, end - size);
    return { ...render(earlier.slice(first, end), first), snapshotSequence,
      hasMoreHistory: first > 0, nextCursor: cursor(first, snapshotSequence) };
  }
  function weave(page, field) {
    if (tail.length) indexRows();
    if (!after.size && !before.size && !tail.length) return;
    const additions = new Map();
    page[field] = (page[field] ?? []).flatMap(entry => {
      const messageId = entry.item.messageId;
      if (!messageId || additions.has(messageId)) return [entry];
      const key = nativeMessageId({ threadId, messageId });
      if (!before.has(key) && !after.has(key)) return [entry];
      const left = render(before.get(key) ?? []), right = render(after.get(key) ?? []);
      additions.set(messageId, { left: left.messages, right: right.messages });
      return [...left.items, entry, ...right.items];
    });
    if (page.messages) page.messages = page.messages.flatMap(row => {
      const extra = additions.get(row.id);
      return extra ? [...extra.left, row, ...extra.right] : [row];
    });
    if (field === "visibleTurnItems" && tail.length) {
      const end = render(tail);
      page[field] = page[field].concat(end.items);
      page.messages = (page.messages ?? []).concat(end.messages);
    }
  }
  return {
    links: (items, receipts) => savedLinks(threadId, path, saved, items, receipts),
    calls(before) {
      const end = path.findIndex(row => row.id === before);
      return end < 0 ? [] : path.slice(0, end).filter(row => row.call)
        .map(({ id, role, kind, text, at, call }) => ({ id, role, kind, text, at, call }));
    },
    find(input) {
      if (tail.length) indexRows();
      if (searchable.length) return findSaved(searchable, input, threadId, saved);
    },
    // Imported messages have no engine event sequence. A replay alone misses them.
    requests(frames) {
      if (!saved.size) return frames;
      return frames.map(raw => {
        if (!raw.includes("orchestration.subscribeThread")) return raw;
        let frame;
        try { frame = JSON.parse(raw); } catch { return raw; } // Let the socket reject malformed requests.
        if (frame.tag !== "orchestration.subscribeThread" || frame.payload?.afterSequence == null) return raw;
        delete frame.payload.afterSequence;
        return JSON.stringify(frame);
      });
    },
    prepend(frame) {
      if (frame?.kind !== "snapshot") return;
      weave(frame.projection, "visibleTurnItems");
      if (!earlier.length || frame.hasMoreHistory) return;
      const page = batch(earlier.length, 64, frame.snapshotSequence);
      const projection = frame.projection;
      projection.visibleTurnItems = page.items.concat(projection.visibleTurnItems ?? []);
      projection.messages = page.messages.concat(projection.messages ?? []);
      frame.hasMoreHistory = page.hasMoreHistory;
      frame.historyCursor = page.nextCursor;
    },
    page(query) {
      const saved = pages.get(query.get("cursor"));
      if (!saved || query.has("view")) return;
      return batch(saved.end, 120, saved.sequence);
    },
    extend(page) {
      weave(page, "items");
      if (earlier.length && !page.hasMoreHistory) {
        page.nextCursor = cursor(earlier.length, page.snapshotSequence);
        page.hasMoreHistory = true;
      }
      return page;
    },
  };
}
