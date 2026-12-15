import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { openT3 } from "../../lab/t3/runtime.mjs";
import { bindLive } from "../../lab/t3/live/bind.mjs";
import { selectModel } from "../../lab/t3/live/models.mjs";
import { createConnection } from "../../lab/t3/chat/connect.ts";
import { openChat, Refusal } from "../../lab/t3/chat/chat.ts";
import { createPager } from "../../lab/t3/chat/paging.ts";
import { chatFolder, history } from "./history.ts";
import { mergeHistory, remoteContext } from "./record.ts";
import { promptWithReply } from "../replies.ts";

export async function createChat({ root, host, bot, lookup, context, pin, emit, tools, copiedHistory, record, omit, imported }) {
  const { instances } = host;
  const { id: botId, threadId, cwd } = bot;
  const folder = chatFolder(root, threadId);
  mkdirSync(folder, { recursive: true });
  const store = history(folder, record && { ...record, threadId, omit });
  const binding = bindLive({ root: folder, dataDir: root, instances: host.providers });
  let runtime, connection, chat;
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
    connection = createConnection({
      root, draftParent: dirname(root), identity: { botId, threadId }, instances, selection: selection(),
      route: host.route, usageLimit: host.usageLimit,
      session: { ownerId: "owner", actorId: "owner", sessionId: "wink" },
      clientIdForPage: page => page,
      loadBot: scope => ({ ...current(), ownerId: scope.ownerId }),
      loadMembership: scope => ({ ...scope, allowed: current().threadId === scope.threadId }),
      loadMemory: () => [],
      prepareProvider(persona, text, replyToId, internal) {
        const bot = current();
        pin(bot);
        const quote = replyToId ? promptWithReply("", store.message(replyToId)) : "";
        const instructions = persona + context(bot) + remoteContext(chat.snapshot().bots[0].messages, store.local);
        if (internal) return host.prepare(instructions + "\n\n" + quote + text, "");
        return host.prepare(instructions + "\n\n[Now reply to the user's latest message:]\n" + quote, text);
      },
      history: await store.recover(copiedHistory && (() => copiedHistory(threadId))),
      command: (payload, scope) => runtime.approve(payload, scope),
      async openRuntime({ live, ...options }) {
      runtime = await (host.openT3 ?? openT3)({ ...options, live: {
          ...live, ...binding, provider: {}, title: bot.name,
          onThread: scope => tools.bind(scope.t3ThreadId, botId, threadId),
          startServer: async () => ({ ...host, cwd, access: undefined, close: async () => {} }),
        } });
        try {
          await runtime.resume(threadId);
          return runtime;
        } catch (error) {
          await runtime.close();
          throw error;
        }
      },
    });
    const { chatOptions, openRuntime } = connection;
    const profile = () => {
      const { name, title, description, color } = lookup(botId) ?? bot;
      return { name, title, description, color };
    };
    chat = await openChat(openRuntime, root, (frame, page) => {
      if (frame.kind === "bot") Object.assign(frame.bot, profile());
      store.record(frame);
      emit(frame, page);
    }, { ...chatOptions, protectOutput: true, takeHistory: true });
    const pager = createPager();
    return {
      ...chat, ...chatOptions.handlers, pager, close,
      async beforeSend(exclude) {
        await record?.pull?.(threadId);
        await record?.settle?.(threadId);
        if (store.refresh && !chat.snapshot().bots[0].busy) {
          const rows = await store.refresh(exclude);
          if (rows) await mergeHistory(chat, rows, threadId, imported);
        }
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
