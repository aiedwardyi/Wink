import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { personalInstructions } from "../../lab/t3/live/context.mjs";
import { promptWithReply } from "../replies.ts";
import { toldInstructions } from "./told.mjs";
import { chatFolder, history } from "./history.ts";
import { withEarlierPlans } from "./record.ts";
import { closedAskNotes } from "../ask-user.ts";
import { holdWorkerNotes, routineCardsSinceLastUserTurn } from "../context-compaction.ts";
import { callLinesSinceLastUserTurn } from "../live-call.ts";
import { mailForTurn, markMailRead, markPaneMailRead } from "../mail.ts";
import { roomEchoesSinceLastUserTurn, roomEchoesTaken } from "../one-mind.ts";
import { planPaneDelivery } from "../pane-delivery.ts";
import { endsNoteWindow } from "../pane-wake.ts";
import { quickAnswersSinceLastUserTurn, quickAnswersTaken } from "../quick-ask.ts";
import { stoppedRepliesSinceLastUserTurn } from "../stopped-reply.ts";
import { autoOwnerTurn, turnStartedByUser } from "../turn-context.ts";
import { supportsWorkspaceFiles } from "../workspace.ts";

export function personMessage(source) {
  return turnStartedByUser(source) && !source.peerSender && !source.unattended && !source.guest && !source.groupReply;
}

export function mayRecall(bot, source) {
  return personMessage(source) || !source.peerSender && !source.groupReply && autoOwnerTurn(bot, source);
}

// Read the active branch at pickup. A queued message may have been edited,
// and its user row may already be there when the engine asks for its input.
export function providerNotes(notes, bot, source, message, { driver, instanceId, model, session, fresh, history }) {
  if (!notes) return "";
  const { id, threadId } = bot;
  const { store, keepGoing, memoryLookup } = notes;
  const task = store.taskByThread(id, threadId);
  const rows = store.activePath(threadId);
  const skip = new Set([message.id, ...(source.excludeMessageIds ?? [])]);
  // A hidden wake leaves no user row. A result can patch even the last row it saw.
  const through = notes.through.get(threadId);
  const bound = through?.id ?? task.providerSessionBoundId;
  const last = rows.findLast(row => row.id === task.providerSessionBoundId || !skip.has(row.id) && endsNoteWindow(row));
  const since = Math.max(last?.at ?? 0, through?.at ?? 0);
  const confirmed = [];
  for (const row of rows) {
    if (history && (row.call || row.stopped || row.quick) && row.text && history.includes('"text":' + JSON.stringify(row.text))) skip.add(row.id);
    if (through && row.routineRun && (row.routineRun.finishedAt ?? row.at) <= through.at) skip.add(row.id);
    const request = row.card?.routineRequest;
    if (request?.appliedAt > since && row.card.answered === "allow" && !skip.has(row.id)) {
      confirmed.push(JSON.stringify({ confirmed: row.card.title, resultId: request.resultId }));
    }
  }
  const typed = personMessage(source);
  const account = notes.accountNotices.forTurn(id);
  // A pane wake already has both parts in its private message.
  const window = notes.window(id, threadId, instanceId, model) ?? 128_000;
  if (source.commsDepth || source.peerSender) holdWorkerNotes(rows, skip, task.paneNotesDeliveredId, task.paneNotesPendingIds);
  const pane = source.paneNoteWake ? undefined : planPaneDelivery(rows, skip, task, window);
  const mail = pane ? mailForTurn(store, threadId, pane.ids, window, pane.tokens) : [];
  const recall = mayRecall(bot, source) && supportsWorkspaceFiles(driver)
    ? memoryLookup.take(id, threadId, fresh ? undefined : session, message.text) : [];
  const lines = [
    account.text, ...(pane?.notes ?? []), ...mail.map(part => part.text),
    ...confirmed, ...routineCardsSinceLastUserTurn(rows, skip, task.providerSessionBoundId),
    ...quickAnswersSinceLastUserTurn(rows, skip, bound, threadId),
    ...roomEchoesSinceLastUserTurn(rows, skip, notes.owner(), threadId, driver, model),
    ...callLinesSinceLastUserTurn(rows, skip, bound), ...stoppedRepliesSinceLastUserTurn(rows, skip, bound),
    ...(typed ? closedAskNotes(rows, message.text, rows.some(row => row.id === message.id) ? message.id : undefined) : []),
    ...notes.sync(threadId), ...recall,
  ].filter(Boolean);
  const tip = rows.at(-1)?.id;
  function settle(event) {
    roomEchoesTaken(store, event);
    quickAnswersTaken(store, event);
    if (event.type === "item.completed" || event.ok || event.promptAccepted) {
      if (source.cardContinuation && tip) notes.through.set(threadId, { id: tip, at: message.at });
      else notes.through.delete(threadId);
      account.commit();
      if (pane?.ids.length) {
        store.markPaneNotesDelivered(id, threadId, pane.ids.at(-1), pane.ids);
        markPaneMailRead(store, threadId, pane.ids, event.turnId, "fold");
      }
      markMailRead(store, threadId, mail, event.turnId);
      if (recall.length) memoryLookup.accepted(id, threadId);
    } else if (recall.length) memoryLookup.release(id, threadId);
    void memoryLookup.settled(id, threadId, session);
  }
  notes.taken.set(JSON.stringify([threadId, message.id]), { ids: pane?.ids ?? [], settle });
  return lines.length ? "\n\n" + lines.join("\n\n") : "";
}

export const wakePickup = new AsyncLocalStorage();

// The engine reuses the pending map across restarts, including after a failed turn.
const failedInputs = new WeakMap();

// T3 already stores the queued text, order and run state. Keep only the
// routing information needed to expand its opaque prefix across host restarts.
export function createPickup(root, { lookup, context, record, museServers, owner }, internal = new Map()) {
  const db = new DatabaseSync(join(root, "chat-inputs.sqlite"), { timeout: 3000 });
  db.exec(`CREATE TABLE IF NOT EXISTS inputs (
    id TEXT PRIMARY KEY, botId TEXT NOT NULL, threadId TEXT NOT NULL,
    cwd TEXT NOT NULL, replyToId TEXT NOT NULL, length INTEGER NOT NULL,
    UNIQUE (botId, threadId, cwd, replyToId, length)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS input_aliases (id TEXT PRIMARY KEY, target TEXT NOT NULL) STRICT`);
  const insert = db.prepare("INSERT OR IGNORE INTO inputs VALUES (?, ?, ?, ?, ?, ?)");
  const find = db.prepare("SELECT id FROM inputs WHERE botId = ? AND threadId = ? AND cwd = ? AND replyToId = ? AND length = ?");
  const alias = db.prepare("INSERT INTO input_aliases VALUES (?, ?)");
  const read = db.prepare("SELECT * FROM inputs WHERE id = coalesce((SELECT target FROM input_aliases WHERE id = ?), ?)");

  const told = toldInstructions(db);
  const standing = bot => personalInstructions(bot) + context(bot);
  const retries = failedInputs.get(internal) ?? new Map();
  failedInputs.set(internal, retries);

  function brief(key) {
    const [conversation, engineThread, started, replaces] = JSON.parse(Buffer.from(key, "base64url"));
    const binding = owner?.(engineThread);
    const bot = binding && lookup(binding.threadId, true);
    if (!bot || bot.id !== binding.botId || bot.threadId !== binding.threadId) {
      console.warn("Chat instructions unavailable for an unknown thread");
      return;
    }
    const base = standing(bot);
    told.begin(conversation, base, started, replaces);
    return base;
  }

  function prepareTurn(bot, text, replyToId, hidden, previous = "", task, delivery) {
    const { id: botId, threadId, cwd } = bot;
    const id = randomUUID();
    if (!hidden) {
      const scope = [botId, threadId, cwd, replyToId ?? "", text.length];
      // An equal-length message can still be queued after a restart.
      if (!insert.run(id, ...scope).changes) alias.run(id, find.get(...scope).id);
    }
    const wake = hidden && !delivery?.liveNote ? wakePickup.getStore() : undefined;
    internal.set(id, { botId, threadId, cwd, replyToId, text: hidden ? text : undefined, previous, task, delivery, wake });
    return { text: "[wink:" + id + "]\n" + (hidden ? "" : text) };
  }

  function resolve(id, conversation) {
    const input = internal.get(id) ?? retries.get(id) ?? read.get(id, id);
    if (!input) return;
    // Withdrawn, not missing: the running reply goes on without this report.
    if (input.delivery?.liveNote && !input.delivery.liveNote()) return false;
    const bot = lookup(input.threadId, true);
    if (!bot || bot.id !== input.botId || bot.threadId !== input.threadId || bot.cwd !== input.cwd) return;
    const same = input.rendered !== undefined && input.conversation === conversation;
    const prior = told.current(conversation);
    if (same && internal.has(id) && input.delivered === prior) return input.rendered;
    let quote = input.quote ?? "";
    if (input.once === undefined && input.replyToId) {
      if (record) {
        quote = promptWithReply("", record.store.row(input.threadId, input.replyToId));
      } else {
        const store = history(chatFolder(root, input.threadId));
        try { quote = promptWithReply("", store.message(input.replyToId)); }
        finally { store.close(); }
      }
      if (!quote) return;
    }
    if (input.once === undefined && conversation && input.delivery?.freshContext) told.compacted(conversation);
    if (!same || prior?.fresh || prior?.stale) input.standing = standing(bot);
    if (input.once === undefined) input.turnKey = input.delivery?.turnKey;
    const { text, fresh } = told.next(conversation, input.standing, input.threadId, input.turnKey);
    if (input.once === undefined) {
      input.once = ((typeof input.previous === "function" ? input.previous() : input.previous) ?? "") + (input.task?.(fresh) ?? "");
      input.quote = quote;
    }
    input.conversation = conversation;
    input.delivered = told.current(conversation);
    // A session that already holds the chat does not need its plans quoted again.
    const instructions = text + (record && (fresh || !conversation)
      ? withEarlierPlans(record.store.activePath(input.threadId), input.once) : input.once);
    const prefix = instructions ? instructions + "\n\n" : "";
    input.rendered = input.text !== undefined
      ? prefix + quote + input.text
      : prefix + (instructions ? "[Now reply to the user's latest message:]\n" : "") + quote;
    internal.set(id, input);
    if (input.wake) input.wake.taken = true;
    input.delivery?.pickedUp?.();
    return input.rendered;
  }

  function cancelled(threadId, messageId) {
    if (!messageId) return;
    for (const [id, input] of internal) {
      if (input.threadId !== threadId || input.delivery?.pageMessageId !== messageId || input.rendered !== undefined) continue;
      internal.delete(id);
      db.prepare("DELETE FROM input_aliases WHERE id = ?").run(id);
    }
  }

  function ended(chat, ok, turnKey) {
    told.ended(chat, ok, turnKey);
    const matches = input => input.threadId === chat && (!turnKey || !input.turnKey || input.turnKey === turnKey);
    for (const [id, input] of retries) if (matches(input)) retries.delete(id);
    for (const [id, input] of internal) {
      if (input.delivery?.liveNote) {
        if (input.threadId === chat && input.delivery.turnKey === turnKey) internal.delete(id);
        continue;
      }
      if (!matches(input) || input.rendered === undefined) continue;
      internal.delete(id);
      if (ok) input.delivery?.accepted?.();
      else {
        // A retry of the last failed run reuses its marker without another prepare.
        retries.set(id, input);
        if (retries.size > 100) retries.delete(retries.keys().next().value);
      }
    }
  }

  let input, updated;
  function send(packet) {
    // Readline also splits on literal Unicode line and paragraph separators.
    input.write(JSON.stringify(packet).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029") + "\n");
  }
  function geminiKeys(keys) {
    if (!input.writable) throw new Error("Chat engine unavailable");
    updated = Promise.withResolvers();
    send({ geminiKeys: keys });
    return updated.promise;
  }

  function attach(child) {
    input = child.stdin;
    const unavailable = () => updated?.reject(new Error("Chat engine unavailable"));
    input.on("error", unavailable);
    child.stdout.once("close", unavailable);
    createInterface({ input: child.stdout }).on("line", line => {
      if (line === "wink:gemini-ready") {
        updated?.resolve();
        updated = undefined;
        return;
      }
      if (line.startsWith("wink:told:")) {
        try {
          const { conversation, was } = JSON.parse(Buffer.from(line.slice(10), "base64url"));
          if (was) told.moved(was, conversation);
          else if (conversation) told.compacted(conversation);
        } catch { /* Ignore malformed engine notifications. */ }
        return;
      }
      const match = /^wink:pickup:([a-f0-9-]{36}):((?:muse|brief):[\w.-]+|[a-f0-9-]{36}(?::[\w-]+)?)$/.exec(line);
      if (!match || !child.stdin.writable) return;
      const [, request, id] = match;
      const [key, data] = id.split(":");
      let instructions;
      try {
        if (key === "muse") instructions = museServers(data);
        else if (key === "brief") instructions = brief(data);
        else instructions = resolve(key, data && Buffer.from(data, "base64url").toString());
      } catch { /* A missing binding or unavailable project must fail the turn. */ }
      send({ request, id, instructions: instructions ?? null });
    });
  }
  return { prepareTurn, resolve, ended, cancelled, attach, geminiKeys, close() { if (db.isOpen) db.close(); } };
}
