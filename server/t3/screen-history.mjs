import { randomUUID } from "node:crypto";
import { setImmediate as yieldToServer } from "node:timers/promises";
import { transcriptCard } from "../../shared/chat-cards.ts";
import { visibleText } from "../../shared/chat-text.ts";
import { peerMessage, peerRow, savedExchanges } from "../../shared/peer-message.ts";
import { savedLinks } from "./screen-rows.mjs";
import { savedMessage } from "./screen-media.ts";
import { botCalls, messageText, pictureMarkdown } from "./screen-talk.mjs";
import { nativeMessageId } from "./screen-turns.mjs";

const fold = text => text.toLowerCase().replace(/\s+/g, " ").replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/ς/g, "σ");
const wrap = (index, count) => (index % count + count) % count;

function occurrences(text, query) {
  text = fold(text);
  let hits = 0;
  for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) hits++;
  return hits;
}

function windowAround(entries, index) {
  return entries.length <= 17 ? entries :
    Array.from({ length: 17 }, (_, i) => entries[wrap(index + i - 8, entries.length)]);
}

// The engine searches its private input. When that changes a match, count
// what the page actually received, retaining the real jump targets.
function findMessages(items, questions, input, query) {
  if (!items) return;
  // Most searches need no adjustment. Only examine private references first.
  const message = item => item.messageId && (item.type === "user_message" || item.type === "assistant_message");
  let changed = false;
  for (const item of items()) {
    if (!message(item) || !item.text?.includes("[wink:")) continue;
    if (occurrences(messageText(item, questions), query) !== occurrences(item.text, query)) {
      changed = true;
      break;
    }
  }
  if (!changed) return;
  const rows = [];
  for (const item of items()) {
    if (!message(item)) continue;
    const count = occurrences(messageText(item, questions), query);
    if (count) rows.push({ item, count });
  }
  const entries = [];
  let total = 0, start = 0;
  for (const { item, count } of rows.sort((a, b) => a.item.ordinal - b.item.ordinal)) {
    const entryId = item.messageId;
    if (entryId === input.start?.entryId) start = total + Math.min(input.start.occurrence, count - 1);
    entries.push({ entryId, runId: item.runId, startIndex: total, count });
    total += count;
  }
  return result => {
    const active = !total ? 0 : input.index == null ? wrap(start + (input.offset ?? 0), total) : Math.min(input.index, total - 1);
    const index = entries.findIndex(entry => active < entry.startIndex + entry.count);
    const hit = entries[index];
    result.totalMatches = total;
    result.activeIndex = active;
    result.match = hit ? { entryId: hit.entryId, runId: hit.runId, occurrence: active - hit.startIndex } : null;
    result.navigation = windowAround(entries, index);
  };
}

function savedBody(row) {
  const text = visibleText(row.text ?? "");
  return row.role === "user" ? savedMessage(text) : { text, attachments: [] };
}

// The engine returns at most 17 entries. Use the active path to ask for
// the right window, then use the engine's actual counts at the visible anchors.
function findSaved(rows, input, threadId, saved, query) {
  const entries = [], anchors = new Map();
  let count = 0, local = 0, start;
  for (const row of rows) {
    const hits = occurrences(savedBody(row).text, query);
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
    result.navigation = windowAround(navigation, at);
  };
}

export function visibleEntry(row) {
  if (row.kind === "screen") return row.shown === true && row.role === "bot" && !!pictureMarkdown(row.image, row.text);
  if (row.kind !== "text") return peerRow(row) || transcriptCard(row);
  // A message handed to the queue returns as its own line when its turn comes.
  return !!row.text && !!visibleText(row.text) && !row.summarized && !row.roomEcho && !(row.quick && row.queueId) &&
    (row.role === "bot" || row.role === "user");
}

// Only opaque cursors from this screen can page back through the shared store.
export function screenHistory(threadId, rows, path = rows, older, linkOlder, liveItems, linkCard, linkPeer) {
  // A synced reply belongs after the preceding local message on the active
  // branch. Clocks on two PCs need not agree. Keep the original prefix paged.
  const saved = new Set(rows.map(row => row.id));
  const earlier = [], searchable = [];
  const cards = new Map();
  const before = new Map(), after = new Map();
  let anchor, tail = [], indexed = 0;
  // The engine's own call shows what it sent and the answer it waited for. Its
  // item leaves that answer out, so it is the one saved before the call ended.
  function ownRows() {
    const own = new Set(), rows = path.filter(peerRow);
    for (const { bot, message, answered, at, until } of botCalls(liveItems?.() ?? [])) {
      const open = row => !own.has(row) && row.at <= until && row.comm.withBotId?.startsWith(bot);
      // The saved row can land just before the engine notes the call.
      const question = rows.find(row => row.comm.peer === "message" && open(row) && at <= row.at + 60_000 &&
        (message ?? row.text.trim()) === row.text.trim());
      if (!question) continue;
      own.add(question);
      // A question with a task id got its answer after the call.
      const answer = answered && !question.comm.taskId &&
        rows.find(row => row.comm.peer === "reply" && open(row) && row.at >= question.at);
      if (answer) own.add(answer);
    }
    return own;
  }
  // Local turns append to this path until a sync selects a new one.
  function indexRows() {
    let own;
    for (; indexed < path.length; indexed++) {
      const row = path[indexed];
      if (!visibleEntry(row)) continue;
      // A picture the new chat already shows is a live row. Weaving it again would show it twice.
      if (row.kind === "screen" && !saved.has(row.id)) continue;
      if (peerRow(row) && (own ??= ownRows()).has(row)) continue;
      // A local receipt has no engine item. Keep it on the same path as a synced one.
      if (row.kind !== "text" && row.kind !== "screen") saved.add(row.id);
      else searchable.push(row);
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
  if (saved.size || path.some(row => peerRow(row) || transcriptCard(row))) indexRows();
  // Keep cursors relative to the newest saved entry. Fetching an older page or
  // searching must not move an outstanding cursor, even on another device.
  const endPosition = older?.end;
  const window = older?.window, positionOf = older?.position;
  const past = [];
  async function readBack(count) {
    for (let i = 1; older && past.length < count; i++) {
      const { done, value } = older.next();
      if (done) { older = undefined; break; }
      if (visibleEntry(value)) { past.push(value); saved.add(value.id); }
      if (i % 32 === 0) await yieldToServer();
    }
  }
  let warming;
  function warm() {
    return warming ??= readBack(Infinity).finally(() => { warming = undefined; });
  }
  const pages = new Map();
  // The page sorts again on the first live update. Even an empty live
  // snapshot needs to reserve the saved prefix so a send stays at the end.
  const offset = earlier.length ? (endPosition ?? earlier.length) : 0;
  function liveItem(item) {
    if (!offset || item?.ordinal == null) return;
    item.ordinal += offset;
    if (item.deferredWork?.lastOrdinal != null) item.deferredWork.lastOrdinal += offset;
  }
  function livePage(entries, cursor, sequence) {
    if (cursor) pages.set(cursor, { live: true, sequence });
    if (!offset) return;
    for (const { item } of entries ?? []) liveItem(item);
  }
  function liveEntry(id) {
    if (!liveItems) return;
    const hashed = /^[a-f0-9]{64}$/.test(id);
    for (const item of liveItems()) {
      if (!item.messageId || item.threadId !== threadId) continue;
      if (item.id === id || item.messageId === id || (hashed && nativeMessageId(item) === id)) return item.id;
    }
  }
  function cursor(end, sequence) {
    if (end <= -past.length && !older) return null;
    const id = randomUUID();
    pages.set(id, { end, sequence });
    return id;
  }
  function render(rows, first = 0, positions) {
    const messages = [];
    const { replies, joined } = savedExchanges(rows);
    const items = rows.flatMap((row, index) => {
      if (joined.has(row)) return [];
      const position = positions?.[index] ?? first + index;
      const at = new Date(row.at).toISOString();
      const id = "saved-" + row.id;
      const user = row.role === "user";
      const runId = "saved-run-" + row.id;
      if (row.kind === "screen" || peerRow(row)) {
        let sentMessage;
        if (row.kind === "screen") sentMessage = pictureMarkdown(row.image, row.text);
        else {
          const alone = row.comm.peer === "reply", reply = replies.get(row);
          sentMessage = peerMessage(row.comm.withName, alone ? "" : row.text, (alone ? row : reply)?.text).markdown;
          linkPeer?.(id, { id: row.id, peer: true, reply: reply?.id });
        }
        const item = { threadId, id, messageId: id, runId, nodeId: null, ordinal: position, status: "completed",
          title: null, startedAt: at, completedAt: at, updatedAt: at, attachments: [], input: {},
          providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
          type: "dynamic_tool", toolName: "mcp__t3-code__send_to_user", output: { sentMessage } };
        return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
      }
      // Give the page a measurable message with its own id and ordinal. The
      // app draws the card in this row, including on previously unloaded pages.
      const card = row.kind !== "text";
      if (card) {
        if (!cards.has(row.id)) cards.set(row.id, row);
        linkCard?.(cards.get(row.id));
      }
      const common = { threadId, runId, nodeId: null, ...(card ? { text: "\u200b", attachments: [] } : savedBody(row)), updatedAt: at };
      const by = user ? { createdBy: "user", creationSource: "web" } : { createdBy: "agent", creationSource: "provider" };
      messages.push({ ...common, ...by, id, createdAt: at, streaming: false, role: user ? "user" : "assistant" });
      const item = { ...common, id, messageId: id, ordinal: position, status: "completed", title: null,
        startedAt: at, completedAt: at, providerThreadId: null, providerTurnId: null, nativeItemRef: null, parentItemId: null,
        ...(user ? { ...by, type: "user_message", inputIntent: "turn_start" } : { type: "assistant_message", streaming: false }) };
      return { position, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item };
    });
    return { items, messages };
  }
  // The page merges a detached window by ordinal and keeps an explicit gap to the live end.
  function around(id, left, right, sequence, detached) {
    let rows, positions, more;
    // The completed walk already reached the oldest mark on this branch.
    // Keep its saved ordinals without walking the branch boundaries again.
    if (right > 0 && !older && positionOf && past.at(-1)?.id === id) {
      rows = past.slice(-right).reverse();
      if (rows.length < right) rows.push(...earlier.slice(0, right - rows.length));
      positions = rows.map(row => positionOf(row.id) - 1);
      more = false;
    } else if (window) {
      const page = window(earlier.at(-1).id, id, left, right);
      if (!page) return;
      rows = page.rows.map(entry => entry.row);
      positions = page.rows.map(entry => entry.position);
      more = page.more;
    } else {
      const at = earlier.findIndex(row => row.id === id);
      if (at < 0) return;
      const start = Math.max(0, at - left);
      rows = earlier.slice(start, at + right);
      positions = rows.map((_, i) => start + i);
      more = start > 0;
    }
    if (linkOlder) rows.forEach(linkOlder);
    const nextCursor = more && rows.length ? randomUUID() : null;
    if (nextCursor) pages.set(nextCursor, { before: rows[0].id, sequence });
    return { ...render(rows, 0, positions), snapshotSequence: sequence, hasMoreHistory: !!nextCursor, nextCursor,
      ...(detached && { detached: true }) };
  }
  function batch(end, size, snapshotSequence) {
    const first = Math.max(-past.length, end - size);
    const rows = first < 0 ? past.slice(Math.max(0, -end), -first).reverse() : [];
    if (linkOlder) rows.forEach(linkOlder);
    if (end > 0) rows.push(...earlier.slice(Math.max(0, first), end));
    const nextCursor = cursor(first, snapshotSequence);
    const positions = positionOf && rows.map(row => positionOf(row.id) - 1);
    return { ...render(rows, (endPosition ?? earlier.length) - earlier.length + first, positions), snapshotSequence,
      hasMoreHistory: !!nextCursor, nextCursor };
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
    warm,
    // Changing a receipt's status needs no new snapshot or history cursors.
    updateCard(row) {
      if (!cards.has(row.id)) return false;
      cards.set(row.id, row);
      linkCard?.(row);
      return true;
    },
    stop() { older = undefined; },
    links: (items, receipts) => savedLinks(threadId, path, saved, items, receipts),
    calls(before) {
      const end = path.findIndex(row => row.id === before);
      return end < 0 ? [] : path.slice(0, end).filter(row => row.call)
        .map(({ id, role, kind, text, at, call }) => ({ id, role, kind, text, at, call }));
    },
    find(input, questions) {
      if (typeof input.query !== "string" || input.query.length > 200) return;
      const query = fold(input.query.trim());
      if (!query) return;
      if (tail.length) indexRows();
      if (older) return warm().then(() => this.find(input, questions));
      const merge = searchable.length ? findSaved(past.length ? past.toReversed().concat(searchable) : searchable, input, threadId, saved, query) : undefined;
      const correct = findMessages(liveItems, questions, input, query);
      if (!correct) return merge;
      return result => {
        correct(result);
        merge?.(result);
      };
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
      if (frame?.kind === "event" && frame.event?.type === "turn-item.updated") return liveItem(frame.event.payload);
      if (frame?.kind !== "snapshot") return;
      const projection = frame.projection;
      // A reconnect can carry both copies. The page uses the lower ordinal.
      if (offset) projection.turnItems?.forEach(liveItem);
      livePage(projection.visibleTurnItems, frame.hasMoreHistory ? frame.historyCursor : null, frame.snapshotSequence);
      weave(projection, "visibleTurnItems");
      if (!earlier.length || frame.hasMoreHistory) return;
      const page = batch(earlier.length, 64, frame.snapshotSequence);
      projection.visibleTurnItems = page.items.concat(projection.visibleTurnItems ?? []);
      projection.messages = page.messages.concat(projection.messages ?? []);
      frame.hasMoreHistory = page.hasMoreHistory;
      frame.historyCursor = page.nextCursor;
    },
    page(query) {
      const saved = pages.get(query.get("cursor"));
      if (!saved || query.has("view")) return;
      const target = query.get("throughEntryId"), after = query.get("after");
      if (saved.live && !query.has("stay")) {
        // A page row, its message and its saved copy can have different ids.
        if (target?.startsWith("saved-")) {
          const id = target.slice(6);
          const page = earlier.length && around(id, 20, 44, saved.sequence, true);
          if (page) return page;
          const entry = liveEntry(id);
          if (entry) {
            query.set("throughEntryId", entry);
            return;
          }
        } else if (!after) {
          if (target) query.set("throughEntryId", liveEntry(target) ?? target);
          return;
        } else if (after === "saved-" + earlier.at(-1)?.id) {
          query.delete("after");
          return;
        }
      }
      if (query.has("stay") || target?.startsWith("saved-") || after?.startsWith("saved-")) {
        // Keep the gap intact when a jump crosses it or the target no longer exists.
        const unchanged = { items: [], messages: [], snapshotSequence: saved.sequence,
          nextCursor: query.get("cursor"), hasMoreHistory: true, detached: true };
        if (query.has("stay")) return unchanged;
        if (after) return around(after.slice(6), 0, 49, saved.sequence, true) ?? unchanged;
        return around(target.slice(6), 20, 44, saved.sequence, true) ?? unchanged;
      }
      if (saved.before) return around(saved.before, 64, 0, saved.sequence, false);
      if (older && saved.end < 120) return readBack(121 - saved.end).then(() => batch(saved.end, 120, saved.sequence));
      return batch(saved.end, 120, saved.sequence);
    },
    extend(page, work = false) {
      // Details share their turn's ordinals but have their own paging cursor.
      livePage(page.items, work ? null : page.nextCursor, page.snapshotSequence);
      if (work) return page;
      weave(page, "items");
      if (earlier.length && !page.hasMoreHistory) {
        page.nextCursor = cursor(earlier.length, page.snapshotSequence);
        page.hasMoreHistory = true;
      }
      return page;
    },
  };
}
