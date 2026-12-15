import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openT3 } from "../../lab/t3/runtime.mjs";
import { bindLive } from "../../lab/t3/live/bind.mjs";
import { selectModel } from "../../lab/t3/live/models.mjs";
import { createConnection } from "../../lab/t3/chat/connect.ts";
import { openChat, Refusal } from "../../lab/t3/chat/chat.ts";
import { createPager } from "../../lab/t3/chat/paging.ts";
import { chatFolder, history } from "./history.ts";
import { createWorkers } from "./workers.mjs";
import { promptWithReply } from "../replies.ts";
import { createContext } from "../../lab/t3/live/context.mjs";
import { nativeTurns } from "./screen-turns.mjs";

export async function createChat({ root, host, engine, bot, lookup, context, pin, emit, tools, copiedHistory }) {
  const { instances } = host;
  const { id: botId, threadId, cwd } = bot;
  const folder = chatFolder(root, threadId);
  mkdirSync(folder, { recursive: true });
  const store = history(folder);
  let runtime, connection, chat;
  const native = nativeTurns(store, row => chat.worker(row));
  const workers = createWorkers(botId, threadId, row => chat.worker(row), native.observe);
  function attach(scope, projection) {
    tools.bind(scope.t3ThreadId, botId, threadId);
    workers.attach(projection, scope);
  }
  const binding = bindLive({ root: folder, dataDir: root, instances: host.providers,
    onResume: (projection, scope) => attach(scope, projection) });
  const current = () => {
    const found = lookup(threadId, true);
    if (!found || found.id !== botId || found.cwd !== cwd) throw new Refusal(409, "Chat changed");
    return found;
  };
  function selection() {
    for (const saved of [store.selection(), bot.modelSelection]) {
      if (!saved) continue;
      const { instanceId, model, effort } = saved;
      const id = { claude: "claudeAgent", grok: "grokAgent", antigravity: "gemini" }[instanceId] ?? instanceId;
      try { return selectModel(instances, { instanceId: id, model, effort }); } catch {}
      const profile = instances.find(p => p.instanceId === id);
      if (profile) return { instanceId: id, model: profile.models.default };
    }
    return { instanceId: instances[0].instanceId, model: instances[0].models.default };
  }
  // Every chat shares the engine. After a restart it has a new address and new passes.
  const server = () => ({ ...host, cwd, access: undefined, close: async () => {}, renew });
  async function renew(requested) {
    const current = engine ? await engine(requested) : host;
    host = { ...current, ...await current.renew() };
    return server();
  }
  async function close() {
    try {
      if (chat) {
        const active = chat.snapshot().bots[0].trialMessage;
        if (active) await chat.stop(active, { threadId }, false, "shutdown");
      }
    } finally {
      try { await connection?.close(); } finally { binding.close(); store.close(); }
    }
  }
  try {
    const source = copiedHistory?.(threadId);
    const options = {
      root, draftParent: dirname(root), identity: { botId, threadId }, instances, selection: selection(),
      route: host.route && (pick => host.route(pick)), usageLimit: host.usageLimit && ((...args) => host.usageLimit(...args)),
      session: { ownerId: "owner", actorId: "owner", sessionId: "wink" },
      clientIdForPage: page => page,
      loadBot: scope => ({ ...current(), ownerId: scope.ownerId }),
      loadMembership: scope => ({ ...scope, allowed: current().threadId === scope.threadId }),
      loadMemory: () => [],
      prepareProvider(persona, text, replyToId, internal) {
        const bot = current();
        pin(bot);
        const quote = replyToId ? promptWithReply("", store.message(replyToId)) : "";
        const instructions = persona + context(bot);
        if (internal) return host.prepare(instructions + "\n\n" + quote + text, "");
        return host.prepare(instructions + "\n\n[Now reply to the user's latest message:]\n" + quote, text);
      },
      history: store.recover(source && (() => source)),
      command: (payload, scope) => runtime.approve(payload, scope),
      async openRuntime({ live, ...options }) {
        runtime = await openT3({ ...options, live: {
          ...live, ...binding, provider: {}, title: bot.name,
          onThread: attach,
          startServer: async () => server(),
        } });
        return runtime;
      },
    };
    connection = createConnection(options);
    const persona = createContext(options);
    const { chatOptions, openRuntime } = connection;
    const profile = () => {
      const { name, title, description, color } = lookup(botId) ?? bot;
      return { name, title, description, color };
    };
    chat = await openChat(openRuntime, root, (frame, page) => {
      if (frame.kind === "bot") Object.assign(frame.bot, profile());
      store.record(frame);
      emit(frame, page);
    }, chatOptions);
    // A pane can report before its chat reopens after a restart.
    if (source) {
      const saved = new Set(chat.snapshot().bots[0].messages.map(row => row.id));
      for (const row of source) {
        if (!saved.has(row.id) && (row.kind === "launch" || (row.kind === "note" && row.workerSessionId))) chat.launch(row);
      }
    }
    await runtime.resume(threadId);
    const pager = createPager();
    return {
      ...chat, ...chatOptions.handlers, pager, close,
      async screen() {
        current();
        const { instanceId, model, effort } = chat.snapshot().bots[0].modelSelection;
        const scope = await runtime.resume(threadId, { instanceId: host.route({ engine: instanceId, model }), model, effort });
        return { ...scope, get host() { return host; }, current, async reconnect() {
          const active = await runtime.resume(threadId);
          if (scope.t3ThreadId !== active.t3ThreadId) throw new Refusal(409, "Chat changed");
          await host.renew();
        }, async prepare(payload) {
          const choice = payload.modelSelection;
          if (choice) {
            const engine = host.providers.find(row => row.instanceId === choice.instanceId)?.driverKind === "claudeAgent"
              ? "claudeAgent" : choice.instanceId;
            choice.instanceId = host.route({ engine, model: choice.model });
          }
          if (!["message.dispatch", "queued-run.edit"].includes(payload.type)) return;
          const { instructions, text } = await persona({ botId, threadId, ownerId: "owner", actorId: "owner", text: payload.text });
          payload.text = (await options.prepareProvider(instructions, text)).text;
          native.track(payload);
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
        if (body.modelSelection) store.select(bot.pendingModelSelection ?? bot.modelSelection);
        return { bot: { ...pager.botPage(bot), ...profile() } };
      },
      snapshot(page) {
        const snapshot = chat.snapshot(page);
        Object.assign(snapshot.bots[0], profile());
        return snapshot;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
