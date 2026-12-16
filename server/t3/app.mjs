import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { json, readBody } from "../http-helpers.ts";
import { StoppedSends } from "../send-idempotency.ts";
import { turnIndex } from "../turn-index.ts";
import { isWakeNote } from "../pane-wake.ts";
import { Refusal } from "../../lab/t3/chat/chat.ts";
import { createChat } from "./chat.mjs";
import { createEngine } from "./engine.mjs";
import { startHost } from "./host.mjs";
export { prepareHost } from "./host.mjs";
import { reason } from "./reason.mjs";
import { openTools } from "./tools.mjs";
import { phoneMessage, threadStarts } from "./starts.mjs";
import { savedPage } from "./history.ts";
import { chatWriters } from "./writers.mjs";
import { postedCard } from "../../shared/chat-cards.ts";
import { waitingLine, sendWaiting } from "./waiting.mjs";
import { currentScreen, screenConnected, screenRoute } from "./screen.mjs";
import { parseCallTag } from "../live-call.ts";
import { isVoiceLine } from "../../shared/live-call.ts";
import { ensureCatalog, signedOutSelection } from "./providers.mjs";

function channel(hasScreen) {
  const listeners = new Map();
  const prefix = randomUUID();
  let sequence = 0;
  const cursor = () => prefix + ":" + sequence;
  const ended = res => res.destroyed || res.writableEnded;
  function emit(frame, target) {
    sequence++;
    for (const [res, page] of listeners) {
      if (ended(res) || (target && target !== page)) continue;
      res.write("id: " + cursor() + "\ndata: " + JSON.stringify({ ...frame, seq: sequence }) + "\n\n");
    }
  }
  function events(res, page, chat, starts) {
    if (ended(res)) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    listeners.set(res, page);
    const write = frame => {
      if (listeners.has(res) && !ended(res)) res.write("data: " + JSON.stringify(frame) + "\n\n");
    };
    function release() {
      if (!listeners.delete(res)) return;
      clearInterval(timer);
      starts.checkPeer();
    }
    const timer = setInterval(() => write({ kind: "ping", now: Date.now() }), 10000);
    res.once("close", release);
    res.on("error", error => {
      console.warn("Chat events disconnected", error.name);
      release();
    });
    write({ kind: "hello", resumed: false, cursor: cursor(), now: Date.now() });
    chat.replay(write, starts.requester(page));
  }
  return { emit, events, cursor, connected: () => listeners.size > 0 || hasScreen(), close() { for (const res of listeners.keys()) if (!ended(res)) res.end(); } };
}

function turns(bot) {
  let leaf = bot.activeLeafId;
  const path = bot.messages.toReversed().filter(row => {
    if (row.id !== leaf) return false;
    leaf = row.parentId;
    return true;
  });
  return turnIndex(path.reverse().map(({ id, role, kind, text, at }) => ({ id, role, kind, text, at })));
}

export function createApp(options, services = { openTools, startHost }) {
  const chats = new Map();
  const sending = new AsyncLocalStorage();
  // Both sync readers announce the selected leaf after committing its rows.
  const unsubscribe = options.record?.store.onChange(change => {
    if (change.type === "message" && !change.imported && isVoiceLine(change.message)) {
      // The call route already saved this line. Append it before a running
      // job can land its reply on the previous leaf.
      void chats.get(change.threadId)?.then(({ chat }) => chat.worker(options.clientMessage?.(change.message) ?? change.message))
        .catch(error => console.warn("Call transcript unavailable", error.name));
    }
    if (change.type !== "thread") return;
    void chats.get(change.threadId)?.then(({ chat, run }) => run(() => chat.refreshHistory()))
      .catch(error => console.warn("Chat history update failed", error.name));
  });
  const { write, page: pageWriter, idle, writer, waiting, stop: stopWaiting } = chatWriters(options);
  // A message taken back while it waited for its engine's update never starts, also when its sender missed the answer and asks again.
  // The sender gets it back like a cancelled one. A new press of Send on the same words is a new message.
  const takenBack = new Set();
  const stoppedSends = new StoppedSends();
  const pressOf = ({ threadId }, { sendId, actedAt, sendSeq }) => JSON.stringify([threadId, sendId, actedAt, sendSeq]);
  async function writeOrReturn(bot, chat, work, press, returned) {
    if (!takenBack.has(press?.key)) {
      try {
        return await write(bot, chat, work, undefined, press?.enqueue);
      } catch (error) {
        if (!error?.stopped) throw error;
        if (press) takenBack.add(press.key);
      }
    }
    returned?.("The queued turn was cancelled.");
    return { cancelled: true, unsent: true, threadId: bot.threadId };
  }
  let closing, tools;
  let prepared = options.prepared;
  const engine = createEngine(async contexts => {
    await options.restoreAccounts();
    // Running chats stay bound to these tools while the engine restarts.
    tools ??= await services.openTools(options.integrations);
    const hostOptions = { ...options, museServers: tools.museServers, owner: tools.owner };
    if (prepared) {
      const start = prepared;
      prepared = undefined;
      return start(tools.mcpServers, options.claudeAccounts, contexts, hostOptions);
    }
    return services.startHost(options.root, tools.mcpServers, options.claudeAccounts, contexts, hostOptions);
  });
  function warm() {
    void engine.get().catch(error => console.warn("Chat startup failed", reason(error)));
  }
  async function server() {
    const current = engine.current();
    const running = await engine.get();
    if (running.checking || !running.instances?.length) await ensureCatalog(running);
    else if (current === running) {
      try {
        await running.refresh?.();
      } catch (error) {
        // The catalog uses the same expiring browser pass as the event feed.
        if (!running.renew || engine.current() !== running) throw error;
        Object.assign(running, await running.renew());
        await running.refresh();
      }
    }
    return running;
  }
  async function open(bot, existing, screenOnly) {
    const stream = channel(() => screenConnected(chat));
    let activeTurn;
    let commands = Promise.resolve();
    function run(job) {
      const result = commands.then(job);
      commands = result.catch(() => {});
      return result;
    }
    const page = pageWriter(bot, () => chat, engine.current, run, options.prepare);
    const starts = threadStarts(bot, { ...options, unanswered: (threadId, turnId) => {
      void interrupt(threadId, turnId).catch(error => console.warn("Chat interrupt failed", error.name));
    } }, stream);
    // A legacy queue drain appends the user row before calling startTurn.
    // Importing that row on first open would make the send look like a duplicate.
    const copiedHistory = existing && options.copiedHistory
      ? id => options.copiedHistory(id).filter(row => row.id !== existing.id)
      : options.copiedHistory;
    const chat = await createChat({ ...options, copiedHistory, bot, engine: engine.get, getHost: engine.current, sending, page, screenOnly,
      omit: existing?.id, imported: stream.emit, bind: (...args) => tools.bind(...args), rights: starts.rights, screenJoined: starts.joined,
      emit(frame, page, runId) {
        if (!frame.native && frame.event?.type === "turn.started") activeTurn = frame.event.turnId;
        if (!frame.native && frame.event?.type === "turn.completed") activeTurn = undefined;
        if ((frame.kind === "bot" && !frame.bot.busy) ||
            (frame.event?.type === "turn.completed" && !frame.retrying && !chat.snapshot().bots[0].busy)) idle(bot);
        starts.emit(frame, page, runId);
      } });
    if (options.queue) page.line = waitingLine(bot, chat, options, stoppedSends);
    return {
      chat, stream, starts, run, line: page.line, currentTurn: () => starts.nativeRun() ?? activeTurn,
      async close() {
        stream.close();
        await commands;
        starts.close();
        page.close();
        await chat.close();
      },
    };
  }
  async function getChat(bot, existing, screenOnly = false) {
    const { threadId } = bot;
    if (!chats.has(threadId)) chats.set(threadId, open(bot, existing, screenOnly).catch(error => { chats.delete(threadId); throw error; }));
    const session = await chats.get(threadId);
    if (!screenOnly && session.chat.paged?.()) await session.run(() => session.chat.expand(existing?.id));
    return session;
  }
  function messageLookup(method, url) {
    const match = /^\/api\/threads\/([\w-]+)\/(messages|respond)$/.exec(url.pathname);
    return Boolean(match && method === (match[2] === "messages" ? "GET" : "POST") && options.lookup(match[1], true));
  }
  async function prepareHistory(threadId) {
    const session = await chats.get(threadId);
    await session?.chat.expand();
  }
  async function page(threadId, limit) {
    const session = await chats.get(threadId);
    if (session?.chat.paged?.()) return;
    if (!session) return options.record ? undefined : savedPage(options.root, threadId, limit);
    const { messages, activeLeafId } = session.chat.snapshot().bots[0];
    const start = Math.max(0, messages.length - (limit ?? messages.length));
    return { messages: messages.slice(start), hasMore: start > 0, activeLeafId };
  }
  async function react(threadId, messageId, emoji, by) {
    const bot = options.lookup(threadId, true);
    if (!bot) return;
    if (closing) return null;
    const { chat, run } = await getChat(bot);
    return run(() => closing || options.lookup(bot.id)?.threadId !== threadId ? null : chat.react(messageId, emoji, by));
  }
  function target(botId, source = {}) {
    if (source.groupReply || source.guest || source.runOn === "cloud" ||
        (source.peerComm && options.hosted?.(source.peerComm.groupId))) return;
    const bot = source.threadId ? options.lookup(source.threadId, true) : options.lookup(botId);
    if (bot?.id === botId) return bot;
  }
  function owns(botId, source) {
    return Boolean(target(botId, source));
  }
  function assertLegacy(botId, source) {
    if (owns(botId, source)) throw new Error("The legacy engine cannot start in this chat");
  }
  async function dispatch(bot, body, { source, resolve, page, phone, call }) {
    if (source?.webReader || source?.readOnly) throw new Refusal(403, "This chat cannot run a read-only turn");
    const { chat, starts, run, line } = await getChat(bot, source?.userMessage);
    await chat.waitForProject?.();
    if (closing) throw new Refusal(409, "Chat unavailable");
    const enqueue = () => {
      if (stoppedSends.has(bot.threadId, body.sendId)) return { cancelled: true, unsent: true, threadId: bot.threadId };
      return line.add(body, page);
    };
    const press = { key: pressOf(bot, body), enqueue: !source && line && enqueue };
    const returned = reason => {
      resolve?.({ replied: false, text: reason });
      source?.onDispatchError?.(reason);
    };
    // The next message may already hold the line.
    if (takenBack.has(press.key)) return writeOrReturn(bot, chat, undefined, press, returned);
    return run(async () => {
      await server();
      await chat.recheck?.(body.headerSelection);
      const choice = chat.checkChoice?.(body.headerSelection);
      await chat.beforeSend?.(source?.userMessage?.id);
      if (closing || target(bot.id, source)?.threadId !== bot.threadId) throw new Refusal(409, "Chat changed");
      if (phone && chat.snapshot().bots[0].busy) body.deliver = "after";
      const { cardId, answered, waitingFolder, headerSelection, ...input } = body;
      if (headerSelection) input.headerSelection = choice;
      const finish = cardId === undefined ? undefined : options.answerCard(bot.threadId, cardId, answered);
      const work = () => {
        // A folder can change without changing the task, even during an update.
        if (!chat.knows(input.sendId)) {
          const changed = waitingFolder !== undefined &&
            (waitingFolder ?? options.workspace?.(bot.id)) !== options.lookup(bot.id)?.cwd;
          if (changed || stoppedSends.has(bot.threadId, input.sendId)) {
            return { cancelled: true, unsent: true, threadId: bot.threadId, ...(changed && { folderChanged: true }) };
          }
        }
        return sending.run({ source, choice, text: input.text }, () => starts.send(chat, input, page, source, resolve, call));
      };
      // A repeat of a message the chat already has starts nothing, so it waits for no update.
      const receipt = await (chat.knows(input.sendId) ? work() : writeOrReturn(bot, chat, work, press, returned));
      if (!receipt.cancelled) finish?.();
      return receipt;
    });
  }
  async function start(botId, text, source = {}, resolve) {
    const bot = target(botId, source);
    if (closing || !bot) throw new Refusal(409, "Chat unavailable");
    const sendId = source.userMessage?.id ?? source.sendId ?? randomUUID();
    const body = { threadId: bot.threadId, sendId, text, replyToId: source.replyTo?.id ?? source.userMessage?.replyToId };
    return dispatch(bot, body, { source, resolve });
  }
  async function ask(botId, text, root, source = {}) {
    const result = Promise.withResolvers();
    await start(botId, text, { ...source, commsDepth: source.commsDepth || 1, commsRoot: root ?? null }, result.resolve);
    return result.promise;
  }
  async function interrupt(threadId, turnId) {
    const session = await chats.get(threadId);
    if (!session) return false;
    // A message that waits for an update holds this chat's line of commands. Stop ends a running reply without waiting behind it, and takes it back only when nothing runs.
    const target = turnId ?? session.currentTurn();
    if (!target) return stopWaiting(threadId);
    const stop = () => session.starts.interrupt(session.chat, target);
    return waiting(threadId) ? stop() : session.run(stop);
  }
  async function route(req, res, url, owner) {
    const { method, headers } = req;
    const path = url.pathname.replace(/^\/api(?:\/t3)?\//, "");
    const query = new URLSearchParams(url.search);
    if (closing) throw new Refusal(503, "Closing");
    if (path === "screen" || path.startsWith("screen/")) {
      return screenRoute(req, res, url, owner, options.lookup, bot => getChat(bot, undefined, true), engine.current,
        bot => signedOutSelection((bot.pendingModelSelection ?? bot.modelSelection).instanceId, options),
        () => options.record?.store?.bots ?? []);
    }
    if (!owner) throw new Refusal(403, "Access denied");
    if (path === "instances" && method === "GET") {
      const engine = await server();
      const id = query.get("botId");
      const bot = id && options.lookup(id);
      if (bot) (await chats.get(bot.threadId))?.chat.refreshChoice();
      return json(res, 200, { instances: engine.display ?? engine.instances });
    }
    const match = /^(bots|threads)\/([\w.-]+)(\/.*)?$/.exec(path);
    const page = headers["x-trial-page"] ?? (path === "events" ? query.get("page") : null) ?? "local";
    if (typeof page !== "string" || !/^[\w.-]{1,128}$/.test(page)) throw new Refusal(400, "Invalid page");
    const thread = match?.[1] === "threads";
    const id = match?.[2] ?? query.get("botId");
    const stopping = !thread && match?.[3] === "/interrupt" && writer(id);
    const bot = stopping ? options.lookup(stopping, true) : id && options.lookup(id, thread);
    if (!bot) throw new Refusal(404, "Chat not found");
    if (method === "POST" && !thread && match?.[3] === "/prewarm") {
      warm();
      if (query.get("history") === bot.threadId) {
        void chats.get(bot.threadId)?.then(({ chat }) => chat.expand())
          .catch(error => console.warn("Chat history unavailable", reason(error)));
      }
      return json(res, 200, { ok: true, prepared: true });
    }
    const { threadId } = bot;
    const reading = method === "GET" && thread && match[3] === "/messages";
    const { chat, stream, run, starts, currentTurn } = await getChat(bot, undefined, reading);
    const current = () => stopping ? writer(id) : options.lookup(id, thread)?.threadId;
    if (closing || current() !== threadId) throw new Refusal(409, "Chat changed");
    const action = match?.[3] ?? "";
    if (method === "GET") {
      if (path === "events") return stream.events(res, page, chat, starts);
      const state = chat.snapshot(page);
      const current = state.bots[0];
      if (path === "bots") {
        query.delete("botId");
        return json(res, 200, { ...state, bots: [chat.pager.botPage(current, query.size ? query : undefined)], cursor: stream.cursor() });
      }
      if (reading) {
        // Scrolling the saved transcript while the page opens usually asks
        // for rows we already have. Only go further for a missing window.
        const cursor = query.get("before") ?? query.get("around");
        const known = !chat.paged?.() || !cursor || current.messages.some(row => row.id === cursor);
        let result = known && chat.pager.messages(current.messages, query);
        if (!result || (!result.hasMore && chat.paged?.())) {
          await run(() => chat.expand());
          result = chat.pager.messages(chat.snapshot(page).bots[0].messages, query);
        }
        if (options.clientMessage) result.messages = result.messages.map(options.clientMessage);
        return json(res, 200, result);
      }
      if (thread && action === "/drafts") return json(res, 200, await chat.recover(page));
      if (thread && action === "/turns") return json(res, 200, turns(current));
    }
    if (!match) throw new Refusal(404, "Unknown chat route");
    // A second window's send may finish preparing while Stop waits for the command queue.
    const turn = stopping && currentTurn();
    const nativeRun = stopping && starts.nativeRun();
    const message = stopping && !nativeRun && chat.snapshot().bots[0].trialMessage;
    const body = await readBody(req, 512000);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "Expected JSON");
    const legacy = !url.pathname.startsWith("/api/t3/");
    const cancel = !thread && method === "DELETE" && /^\/queue\/([\w.-]+)$/.exec(action);
    // Remember the ID before waiting behind the send in the chat's write queue.
    if (cancel && !chat.knows(cancel[1])) stoppedSends.add(threadId, cancel[1]);
    const held = waiting(threadId);
    const returned = stopping && !turn && !message && !body.turnId && !headers["x-trial-message"] &&
      (body.threadId ?? threadId) === threadId && stopWaiting(threadId);
    if (stopping && method === "POST" && (body.threadId ?? threadId) === threadId) {
      const target = headers["x-trial-message"];
      const matches = target ? target === chat.snapshot().bots[0].trialMessage : legacy && turn && (body.turnId ?? turn) === turn;
      if (returned || (matches && turn === currentTurn())) chat.pausePaneWakes();
    }
    if (!thread && method === "POST" && action === "/messages") {
      const input = legacy ? { ...phoneMessage(body, threadId), waitingFolder: body.waitingFolder, headerSelection: body.headerSelection } : body;
      const tag = legacy && parseCallTag(body.call);
      const call = tag && (tag.ask || tag.order ? tag : body.call.sameBot === true ? { id: tag.id, sameBot: true } : undefined);
      const receipt = await dispatch(bot, input, { page, call, phone: legacy && !headers["x-trial-page"] });
      options.sent?.(req, threadId);
      return json(res, 200, legacy ? { ...receipt, ok: true } : receipt);
    }
    // Nor does an answer to the turn that is running.
    const line = held && ["/respond", "/interrupt"].includes(action) ? job => job() : run;
    const result = await line(async () => {
      if (returned) return { stopped: true, returned: [] };
      if (stopping && legacy && !headers["x-trial-message"] && (turn !== currentTurn() || (body.turnId ?? turn) !== turn)) {
        return { stopped: false, returned: [] };
      }
      if (!thread && (method === "PATCH" && body.modelSelection || method === "POST" && action.endsWith("/edit"))) await server();
      if (closing || current() !== threadId) throw new Refusal(409, "Chat changed");
      if (method === "POST" && action === "/respond") {
        const { requestId, behavior, message } = body;
        if (!requestId || typeof requestId !== "string" || !["allow", "deny", "answer"].includes(behavior) ||
            (message !== undefined && typeof message !== "string")) throw new Refusal(400, "Invalid decision");
        return options.respondCard?.(res, threadId, requestId, behavior) ??
          chat.respond(starts.requester(page), { requestId, behavior, message });
      }
      if (thread && method === "POST" && action === "/drafts/ack" && Array.isArray(body.ids)) return chat.acknowledge(page, body.ids);
      if (!thread) {
        if (method === "PATCH" && !action) return chat.patch(body);
        if (method === "POST" && action === "/interrupt") {
          if (!legacy || headers["x-trial-message"]) return chat.stop(headers["x-trial-message"], body, false, page);
          if (body.threadId !== undefined && body.threadId !== threadId) throw new Refusal(409, "Wrong thread");
          if (nativeRun) return { stopped: await starts.interrupt(chat, nativeRun), returned: [] };
          if (!message || message !== chat.snapshot().bots[0].trialMessage) return { stopped: false, returned: [] };
          delete body.turnId;
          return chat.stop(message, body, false, page);
        }
        if (method === "POST" && action === "/active-branch") {
          await chat.beforeSend?.();
          return chat.switchBranch(body.messageId);
        }
        const edit = /^\/messages\/([\w.-]+)\/edit$/.exec(action);
        if (method === "POST" && edit) {
          await chat.beforeSend?.();
          return writeOrReturn(bot, chat, () => chat.retry(edit[1], body, page));
        }
        if (cancel) {
          if (!chat.knows(cancel[1])) return { cancelled: true };
          return chat.stop(cancel[1], body, true, page);
        }
      }
      throw new Refusal(404, "Unknown chat route");
    });
    if (!res.writableEnded) json(res, 200, result);
  }

  function pending(bot) {
    return bot && options.queue?.list(bot.id, bot.threadId).length;
  }
  function canStop(id) {
    return Boolean(writer(id) || pending(options.lookup(id)));
  }
  async function deliver(id, threadId, item) {
    if (closing) return;
    const bot = options.lookup(threadId, true);
    if (bot?.id !== id) return;
    let session;
    try {
      await options.queue.take(id, threadId, item.messageId, item.sendId, async () => {
        session = await getChat(bot);
        const { run, chat, starts } = session;
        const { page, payload } = item.chat;
        if (closing) throw new Refusal(409, "Closing");
        if (page) {
          await run(async () => {
            await server();
            const choice = chat.checkChoice(payload.headerSelection);
            await chat.beforeSend();
            if (closing || options.lookup(threadId, true)?.id !== id) throw new Refusal(409, "Chat changed");
            const { cardId, answered, waitingFolder, ...input } = payload;
            await write(bot, chat, () => sending.run({ choice, text: input.text },
              () => starts.send(chat, { ...input, deliver: "after" }, page)));
          });
        } else {
          const screen = await run(() => currentScreen(chat) ?? chat.screen());
          await sendWaiting(screen, payload);
        }
        return { ok: true };
      });
      session.line.changed();
      // A window opened during the wait has a placeholder even for a native message.
      options.publish?.({ kind: "queue.cancelled", botId: id, sends: [{ threadId, queueId: item.messageId }] });
      if (!closing && options.queue.has(id)) options.drainQueuedSends(id);
    } catch (error) {
      if (!closing) console.warn("Queued message could not start", reason(error));
    }
  }
  async function handle(req, res, url, owner) {
    try {
      const action = owner && !closing && /^\/api\/(?:t3\/)?bots\/([\w.-]+)\/(interrupt|queue\/([\w.-]+))$/.exec(url.pathname);
      if (action && (action[3] ? req.method === "DELETE" : req.method === "POST")) {
        const bot = options.lookup(action[1]);
        if (pending(bot) && (action[3] || writer(bot.id) !== bot.threadId)) {
          const { line, chat } = await getChat(bot);
          const items = line.list();
          const cancel = item => line.cancel(item, currentScreen(chat));
          const body = await readBody(req, 512000);
          if (body?.threadId !== undefined && body.threadId !== bot.threadId) throw new Refusal(409, "Wrong thread");
          if (action[3]) {
            const item = items.find(row => row.messageId === action[3] || row.sendId === action[3]);
            return json(res, 200, item ? cancel(item) : { cancelled: false });
          }
          const returned = items.map(item => cancel(item).send).filter(Boolean);
          return json(res, 200, { stopped: returned.length > 0, returned });
        }
      }
      await route(req, res, url, owner);
    } catch (error) {
      if (res.headersSent) return res.end();
      if (error instanceof Refusal) return json(res, error.status, { error: error.message });
      if (error.status === 409) return json(res, 409, { error: error.message });
      if ([400, 413].includes(error.status)) return json(res, error.status, { error: "Invalid body" });
      console.warn("Wink chat failed", reason(error));
      json(res, error.uncertain ? 409 : 502, { error: "Chat engine unavailable" });
    }
  }
  async function close() {
    closing = true;
    unsubscribe?.();
    stopWaiting();
    await Promise.allSettled([...chats.values()].map(async job => (await job).close()));
    try { await engine.close(); } finally { tools?.close(); }
  }
  async function card(threadId, row) {
    if (closing || !postedCard(row)) return;
    const session = await chats.get(threadId);
    session?.chat.card(row);
  }
  function launch(threadId, row) {
    if (closing) return;
    // Keep the row eligible across user rows and restarts until the provider takes it.
    const store = options.record?.store;
    const bot = store && isWakeNote(row) && options.lookup(threadId, true);
    if (bot) {
      store.holdPaneNotes(bot.id, threadId, [row.id]);
      store.flushSaves();
      // Reserve the fallback before mailbox attention or a concurrent turn end.
      options.paneNote?.(bot.id, threadId, row.workerSessionId);
    }
    return chats.get(threadId)?.then(({ chat, starts }) => {
      chat.launch(row);
      if (bot && starts.acceptsNotes()) return chat.steerNote(row);
    }).catch(() => {}); // A refused or unavailable steer leaves the wake armed.
  }
  function reply(threadId, id, from, text) {
    if (closing) return;
    const bot = options.lookup(threadId, true);
    if (bot) void getChat(bot, { id }).then(({ chat }) => chat.peerReply(id, from, text))
      .catch(error => console.warn("Could not show peer reply", error.name));
  }
  return { handle, start, canStop, deliver, owns, assertLegacy, interrupt, ask, reply, launch, react, messageLookup, prepareHistory, page, close, writer,
    warm, card, refresh: id => tools?.refresh(id),
    refreshRights(id) {
      if (closing) return;
      void chats.get(writer(id) ?? options.lookup(id)?.threadId)?.then(({ chat }) => chat.refreshRights())
        .catch(error => console.warn("Chat access update failed", error.name));
    } };
}
