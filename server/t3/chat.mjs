import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { projectRuntime } from "./project.mjs";
import { chatPreferences } from "./preferences.mjs";
import { createConnection } from "../../lab/t3/chat/connect.ts";
import { openChat, Refusal } from "../../lab/t3/chat/chat.ts";
import { createPager } from "../../lab/t3/chat/paging.ts";
import { chatFolder, history } from "./history.ts";
import { createWorkers } from "./workers.mjs";
import { mergeHistory, remoteContext } from "./record.ts";
import { promptWithReply } from "../replies.ts";
import { postedCard } from "../../shared/chat-cards.ts";
import { sameModelSelection } from "../../shared/model-selection.ts";
import { createContext } from "../../lab/t3/live/context.mjs";
import { nativeFrame, nativeTurns, routeSelection } from "./screen-turns.mjs";
import { screenHistory } from "./screen-history.mjs";
import { reason } from "./reason.mjs";

export async function createChat({ root, host, engine, getHost = () => host, bot, lookup, context, pin, emit, tools, bind = tools?.bind, pick, copiedHistory, record, omit, imported, rights, media }) {
  const { id: botId, threadId } = bot;
  const folder = chatFolder(root, threadId);
  mkdirSync(folder, { recursive: true });
  const store = history(folder, record && { ...record, threadId, omit });
  let connection, chat;
  const native = nativeTurns(store, row => chat.worker(row), (run, event) => {
    const bot = lookup(threadId, true);
    if (!bot) return;
    const { instanceId } = run.modelSelection;
    const driver = getHost()?.providers.find(row => row.instanceId === instanceId)?.driverKind;
    emit(nativeFrame(threadId, run, event, driver, rights?.(undefined, bot, getHost()?.modes?.get(instanceId))));
  });
  const workers = createWorkers(botId, threadId, row => chat.worker(row), native.observe);
  const current = () => {
    const found = lookup(threadId, true);
    if (!found || found.id !== botId) throw new Refusal(409, "Chat changed");
    return found;
  };
  const preferences = chatPreferences(() => getHost()?.instances ?? [], current, store, pick);
  const runtime = projectRuntime({ root, folder, store, current, host: getHost, engine, bind, workers, rights, snapshot: () => chat.snapshot().bots[0] });
  async function close() {
    try {
      if (chat) {
        const active = chat.snapshot().bots[0].trialMessage;
        if (active) await chat.stop(active, { threadId }, false, "shutdown");
      }
    } finally {
      try { await connection?.close(); } finally { store.close(); }
    }
  }
  try {
    const source = copiedHistory?.(threadId);
    const options = {
      root, draftParent: dirname(root), identity: { botId, threadId }, preferences,
      instances: preferences.instances(), selection: preferences.selection(),
      route: input => getHost().route?.(input) ?? input.engine,
      usageLimit: (...args) => getHost().usageLimit?.(...args),
      session: { ownerId: "owner", actorId: "owner", sessionId: "wink" },
      clientIdForPage: page => page,
      loadBot: scope => ({ ...current(), ownerId: scope.ownerId }),
      loadMembership: scope => ({ ...scope, allowed: current().threadId === scope.threadId }),
      loadMemory: () => [],
      prepareProvider(persona, text, replyToId, internal) {
        const bot = current();
        const previous = runtime.context() || remoteContext(chat.snapshot().bots[0].messages, store.local);
        pin(bot);
        const host = getHost();
        if (host.prepareTurn) return host.prepareTurn(bot, text, replyToId, internal, previous);
        const instructions = persona + context(bot) + previous;
        const quote = replyToId ? promptWithReply("", store.message(replyToId)) : "";
        if (internal) return host.prepare(instructions + "\n\n" + quote + text, "");
        return host.prepare(instructions + "\n\n[Now reply to the user's latest message:]\n" + quote, text);
      },
      history: await store.recover(source && (() => source)),
      command: (payload, scope) => runtime.approve(payload, scope),
      openRuntime: runtime.open,
    };
    connection = createConnection(options);
    const persona = createContext(options);
    const { chatOptions, openRuntime } = connection;
    const decorate = thread => {
      const { name, title, description, color } = lookup(botId) ?? bot;
      const last = !thread.busy && store.meter();
      if (last && sameModelSelection(last.model, thread.modelSelection)) thread.trialAccountId = last.account;
      return Object.assign(thread, { name, title, description, color });
    };
    chat = await openChat(openRuntime, root, (frame, page) => {
      if (frame.kind === "bot") {
        const thread = frame.bot;
        if (!thread.busy) runtime.idle();
        else if (thread.trialAccountId && thread.turnStartedAt) store.used(thread.trialAccountId, thread.modelSelection);
        decorate(thread);
      }
      store.record(frame);
      emit(frame, page);
    }, { ...chatOptions, protectOutput: true, takeHistory: true });
    // A pane can report before its chat reopens after a restart.
    if (source) {
      const saved = new Set(chat.snapshot().bots[0].messages.map(row => row.id));
      for (const row of source) {
        if (postedCard(row)) chat.card(row);
        else if (!saved.has(row.id) && (row.kind === "launch" || (row.kind === "note" && row.workerSessionId))) chat.launch(row);
      }
    }
    const pager = createPager();
    return {
      ...chat, ...chatOptions.handlers, pager, close, waitForProject: runtime.waitForProject,
      refreshRights: runtime.refreshRights,
      refreshChoice() {
        const { messages: _, ...bot } = chat.snapshot().bots[0];
        emit({ kind: "bot", bot: decorate(bot) });
      },
      async beforeSend(exclude) {
        await record?.pull?.(threadId);
        await record?.settle?.(threadId);
        if (store.refresh && !chat.snapshot().bots[0].busy) {
          const rows = await store.refresh(exclude);
          if (rows) await mergeHistory(chat, rows, threadId, imported);
        }
      },
      async screen() {
        await this.beforeSend();
        await engine?.();
        const { instanceId, model, effort } = chat.snapshot().bots[0].modelSelection;
        // A disabled provider cannot own a new native thread. Keep the saved
        // conversation readable without creating a thread on another account.
        const host = getHost();
        const initial = host.screenInstance ? host.screenInstance(instanceId) : instanceId;
        if (!initial || !model || host.display?.some(p => p.instanceId === instanceId && p.snapshot.state === "unavailable")) {
          return { unavailable: true };
        }
        let scope;
        try { scope = await runtime.resume(threadId, { instanceId: initial, model, effort }); } catch (error) {
          if (error instanceof Refusal) throw error;
          // The saved conversation and its model picker stay usable when the engine cannot open this model or folder.
          console.warn("Chat opened without its engine:", reason(error));
          return { unavailable: true };
        }
        const saved = screenHistory(scope.t3ThreadId, store.earlier(chat.snapshot().bots[0].messages));
        return { ...scope, saved, media, get host() { return getHost(); }, current, async reconnect() {
          const active = await runtime.resume(threadId);
          if (scope.t3ThreadId !== active.t3ThreadId) throw new Refusal(409, "Chat changed");
        }, async prepare(payload, attached) {
          if (payload.modelSelection) payload.modelSelection = routeSelection(getHost(), payload.modelSelection);
          if (!["message.dispatch", "queued-run.edit"].includes(payload.type)) return;
          await runtime.refreshRights(payload.modelSelection?.instanceId);
          const { instructions, text } = await persona({ botId, threadId, ownerId: "owner", actorId: "owner", text: payload.text });
          payload.text = (await options.prepareProvider(instructions, text)).text;
          runtime.transferred();
          native.track(payload, attached);
        } };
      },
      react(messageId, emoji, by) {
        const message = chat.snapshot().bots[0].messages.find(row => row.id === messageId);
        if (!message) return null;
        store.react(message, emoji, by);
        emit({ kind: "message.patch", threadId, message });
        return message;
      },
      patch(body) {
        const { bot } = chat.patch(body);
        return { bot: pager.botPage(decorate(bot)) };
      },
      snapshot(page) {
        const snapshot = chat.snapshot(page);
        decorate(snapshot.bots[0]);
        return snapshot;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
