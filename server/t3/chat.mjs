import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { ensureCatalog, ensureListed } from "./providers.mjs";
import { projectRuntime } from "./project.mjs";
import { chatPreferences } from "./preferences.mjs";
import { createConnection } from "../../lab/t3/chat/connect.ts";
import { openChat, Refusal } from "../../lab/t3/chat/chat.ts";
import { createPager } from "../../lab/t3/chat/paging.ts";
import { chatFolder, history } from "./history.ts";
import { createWorkers } from "./workers.mjs";
import { mergeHistory, remoteContext, withEarlierPlans } from "./record.ts";
import { installedPlaybookInstructions } from "../installed-playbooks.ts";
import { redactSecretsInText } from "../redact.ts";
import { promptWithReply } from "../replies.ts";
import { postedCard, transcriptCard } from "../../shared/chat-cards.ts";
import { isVoiceLine } from "../../shared/live-call.ts";
import { sameModelSelection } from "../../shared/model-selection.ts";
import { createContext } from "../../lab/t3/live/context.mjs";
import { botSelection, nativeFrame, nativeMessageId, nativeTurns } from "./screen-turns.mjs";
import { screenHistory, visibleEntry } from "./screen-history.mjs";
import { linkScreen, linkTurn } from "./screen-rows.mjs";
import { peerQuestions } from "./peer-questions.mjs";
import { readMentionPicks } from "../../shared/chat-mentions.ts";
import { plainMentions } from "./screen-composer.mjs";
import { mayRecall, personMessage, providerNotes } from "./pickup.mjs";
import { liveNotes } from "./live-notes.mjs";
import { reason } from "./reason.mjs";

export async function createChat({ root, host, engine, getHost = () => host, bot, lookup, context, mentions, skills, tasks, sending, pin, emit, screenSent, screenJoined, tools, bind = tools?.bind, pick, copiedHistory, record, omit, imported, rights, media, page, screenOnly }) {
  const { id: botId, threadId } = bot;
  const folder = chatFolder(root, threadId);
  mkdirSync(folder, { recursive: true });
  const store = history(folder, record && { ...record, threadId, omit });
  let connection, chat, screen, request, taskFolder, serviceTurn;
  const pageRows = new WeakMap();
  function save(row, run) { pageRows.set(row, run.id); chat.worker(row); }
  function joined(runId) {
    const service = runId === chat.activeRun();
    if (service || native.target(runId)) screenJoined?.(service);
  }
  const native = nativeTurns(store, save, (run, event, error, firstInput, exitedHost) => {
    const bot = lookup(threadId, true);
    if (!bot) return;
    if (event.type === "turn.started" && run.id === chat.activeRun()) joined(run.id);
    const { instanceId } = run.modelSelection;
    const driver = getHost()?.providers.find(row => row.instanceId === instanceId)?.driverKind;
    const frame = nativeFrame(threadId, run, event, driver, rights?.(undefined, bot, getHost()?.modes?.get(instanceId)));
    if (error) {
      const usageLimit = getHost()?.usageLimit?.(frame.event.providerInstanceId, error);
      save({ id: randomUUID(), role: "bot", kind: "activity", at: Date.now(),
        tool: { name: "error: " + redactSecretsInText(error), ok: false, ...(usageLimit && { usageLimit, usageProvider: frame.event.provider }) } }, run);
    }
    if (event.type === "turn.completed") {
      frame.inputId = nativeMessageId({ threadId: run.threadId, messageId: firstInput });
      reports.clear(frame.inputId);
      (exitedHost ?? getHost())?.ended?.(threadId, event.ok, frame.inputId);
      tasks?.landed(threadId, frame.inputId, event.ok);
    }
    emit(frame);
    if (event.type === "turn.completed") settle();
  }, { botId, threadId }, page, messageId => getHost()?.cancelled?.(threadId, messageId), joined);
  function onTurnMessage(runId, row) {
    if (screen && runId) linkTurn(screen, native.read(runId), row);
  }
  const workers = createWorkers(botId, threadId, (row, runId) => {
    onTurnMessage(runId, row);
    chat.worker(row);
  }, (frames, projection) => {
    reports.projected(frames, projection);
    native.observe(frames, projection);
    chat.refreshQueue();
  }, () => getHost()?.providers ?? []);
  const current = () => {
    const found = lookup(threadId, true);
    if (!found || found.id !== botId) throw new Refusal(409, "Chat changed");
    return found;
  };
  const noteStore = record?.store ?? tasks?.notes?.store;
  function pausePaneWakes() {
    noteStore?.patchBot(botId, { paneWakePaused: true });
  }
  const reports = liveNotes({
    host: getHost, store: noteStore, current,
    target: () => native.target() ?? native.read(chat.activeRun())?.run,
    input: run => native.ownerInput(run.id) ?? serviceTurn, notes: tasks?.notes,
  });
  const preferences = chatPreferences(() => getHost()?.instances ?? [], current, store, pick);
  function snapshot() {
    const thread = chat.snapshot().bots[0];
    return native.busy() ? { ...thread, busy: true } : thread;
  }
  const runtime = projectRuntime({ root, folder, store, current, host: getHost, engine, bind, workers, rights, snapshot, exited: native.exited,
    verifyWake: () => sending?.getStore()?.source?.verifyWake?.() });
  let deferred;
  function settle() {
    if (snapshot().busy) return;
    runtime.idle();
    if (deferred && page) page.run(() => deferred?.()).catch(error => console.warn("Chat history update failed", error.name));
  }
  // The page follows a pick made at the top of the chat, and a turn that ends moves it to a pick made meanwhile.
  async function refreshRights() {
    if (!screen) return runtime.refreshRights();
    await getHost()?.checking?.catch(error => console.warn("Engine list unavailable", reason(error)));
    let selection;
    try { selection = botSelection(getHost(), preferences.selection()); } catch { /* The next message says why. */ }
    await runtime.refreshRights(selection?.instanceId);
    if (selection) await runtime.setModel(selection);
  }
  let closed = false;
  async function close() {
    closed = true;
    reports.clear();
    screen?.saved.stop();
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
    runtime.recoverEdit(threadId, record);
    const source = copiedHistory?.(threadId);
    const options = {
      root, draftParent: dirname(root), identity: { botId, threadId }, preferences,
      instances: preferences.instances(), selection: preferences.selection(),
      route(input) {
        // Chat sends are serialized. The page passes its own identity directly.
        request = { id: input.messageId, steer: input.mode === "steer", ...sending?.getStore() };
        const provider = getHost().route?.(input) ?? input.engine;
        if (request.source?.limitWaitId) {
          const { engine, model, effort } = input;
          tasks.checkResume(botId, request.source.limitWaitId, { instanceId: engine, model, effort }, provider);
        }
        return provider;
      },
      usageLimit: (...args) => getHost().usageLimit?.(...args),
      session: { ownerId: "owner", actorId: "owner", sessionId: "wink" },
      clientIdForPage: page => page,
      loadBot: scope => ({ ...current(), ownerId: scope.ownerId }),
      loadMembership: scope => ({ ...scope, allowed: current().threadId === scope.threadId }),
      loadMemory: () => [],
      async prepareProvider(persona, text, replyToId, internal, send = request) {
        const source = send?.source ?? {};
        if (send?.id && !send.steer && mayRecall(current(), source)) {
          const ready = tasks?.notes?.memoryLookup.ready(botId);
          if (ready) await ready;
        }
        const bot = current();
        const rows = chat.snapshot().bots[0].messages;
        const transfer = runtime.context();
        let history = transfer || remoteContext(rows, store.local);
        const tagged = !internal && personMessage(source) ? send?.tagged ?? mentions?.(bot, text) : "";
        const playbook = (skills?.(text) ?? "") + installedPlaybookInstructions(text, bot.playbooks);
        const previous = () => {
          if (transfer && runtime.context() !== transfer) history = "";
          return playbook + history + (tagged ?? "");
        };
        pin(bot);
        const host = getHost();
        const { instanceId, model } = send?.choice ?? preferences.selection();
        const driver = host.providers.find(row => row.instanceId === instanceId)?.driverKind ?? instanceId;
        const session = JSON.stringify([bot.cwd, instanceId, model]);
        const task = tasks && send?.id ? renew => {
          const message = { id: send.id, at: send.source?.userMessage?.at ?? Date.now(), text: send.text ?? text };
          const report = personMessage(source) && tasks.notes?.report?.(source.transcriptText ?? message.text);
          const note = report ? "\n\n" + report : "";
          if (send.steer || send.messageId && native.promoted(send.messageId)) return note;
          const fresh = renew || taskFolder !== session;
          const block = tasks.input(bot, source, message, fresh);
          if (block === undefined) return "";
          taskFolder = session;
          return block + providerNotes(tasks.notes, bot, source, message, { driver, instanceId, model, session, fresh, history }) + note;
        } : undefined;
        if (host.prepareTurn) {
          const prepared = host.prepareTurn(bot, text, replyToId, internal, transfer ? previous : previous(), task, {
            // A queued message can be promoted between preparation and pickup.
            get turnKey() {
              const target = send?.steerRun ?? native.promotedRun(send?.messageId);
              return (target && native.ownerInput(target)) || ((target || send?.steer) && serviceTurn) || send?.id;
            },
            pageMessageId: send?.messageId, freshContext: send?.freshContext,
            accepted: transfer ? () => runtime.transferred(transfer) : undefined,
          });
          if (internal) screen?.questions.remember(prepared.text, source);
          return prepared;
        }
        const instructions = persona + context(bot) + withEarlierPlans(rows, previous()) + (task?.() ?? "");
        const quote = replyToId ? promptWithReply("", store.message(replyToId)) : "";
        if (internal) return host.prepare(instructions + "\n\n" + quote + text, "");
        return host.prepare(instructions + "\n\n[Now reply to the user's latest message:]\n" + quote, text);
      },
      history: await store.recover(source && (() => source), screenOnly && !source ? visibleEntry : undefined),
      command: (payload, scope) => runtime.approve(payload, scope),
      openRuntime: runtime.open,
    };
    connection = createConnection(options);
    const persona = createContext(options);
    const { chatOptions, openRuntime } = connection;
    const decorate = thread => {
      native.decorate(thread);
      const { name, title, description, color } = lookup(botId) ?? bot;
      const last = !thread.busy && store.meter();
      if (last && sameModelSelection(last.model, thread.modelSelection)) thread.trialAccountId = last.account;
      return Object.assign(thread, { name, title, description, color });
    };
    chat = await openChat(openRuntime, root, (frame, page) => {
      if (frame.event?.type === "turn.started") serviceTurn ??= frame.event.turnId;
      if (frame.event?.type === "turn.completed" && !frame.retrying) {
        reports.clear(serviceTurn);
        getHost()?.ended?.(threadId, frame.event.ok, serviceTurn);
        tasks?.landed(threadId, serviceTurn, frame.event.ok);
        serviceTurn = undefined;
      }
      if (frame.kind === "bot") {
        const thread = frame.bot;
        if (!thread.busy && !native.busy()) settle();
        else if (thread.trialAccountId && thread.turnStartedAt) store.used(thread.trialAccountId, thread.modelSelection);
        decorate(thread);
      }
      if (frame.kind === "message" && isVoiceLine(frame.message)) {
        // Already in the shared store and on its event feed. Keep this an
        // imported row so the page includes it on every subsequent open.
        imported?.({ ...frame, imported: true });
        showHistory(chat.snapshot().bots[0].messages);
        return;
      }
      const runId = pageRows.get(frame.message);
      store.record(frame);
      emit(frame, page, runId);
      if (screen && !screen.stale && frame.message && transcriptCard(frame.message) && !screen.saved.updateCard(frame.message)) {
        showHistory(chat.snapshot().bots[0].messages);
      }
    }, { ...chatOptions, protectOutput: true, takeHistory: true, editPrompts: true, onTurnMessage, rewind,
      queueHeld: native.queueHeld, resumed: runtime.resumed });
    // A pane can report before its chat reopens after a restart.
    if (source) {
      const saved = new Set(chat.snapshot().bots[0].messages.map(row => row.id));
      for (const row of source) {
        if (postedCard(row)) chat.card(row);
        else if (!saved.has(row.id) && (row.kind === "launch" || (row.kind === "note" && row.workerSessionId))) chat.launch(row);
      }
    }
    const pager = createPager();
    function replacePage(page, editedThreadId) {
      if (!page) return;
      page.stale = true;
      page.editedThreadId = editedThreadId;
      for (const channel of page.channels?.values() ?? []) channel.rewind();
    }
    function waiting() {
      return workers.busy() || native.queuedCount() || chat.snapshot().queued[threadId]?.length;
    }
    async function rewind(prompt, sendId, text) {
      // The phone can edit before a page has reconnected the waiting messages and helpers.
      if (runtime.closed && store.binding()) await runtime.resume(threadId);
      const { messages, busy } = snapshot();
      // Stop leaves desktop messages on the current engine thread, even while the bot is idle.
      if (busy || waiting()) {
        throw new Refusal(409, "The chat has changed");
      }
      const index = messages.findIndex(row => row.id === prompt.id);
      if (index < 0) throw new Refusal(409, "The chat has changed");
      const previousFolder = taskFolder;
      const restore = await runtime.rewind(record && sendId ? { id: sendId, source: prompt.id } : undefined);
      taskFolder = undefined;
      const pageToReplace = screen;
      if (!sendId) return replacePage(pageToReplace);
      // Pickup reads only the kept plans and notes. Leave the saved head and sync outbox alone until delivery.
      const kept = messages.slice(0, index);
      chat.replaceHistory(kept);
      store.preview?.(kept);
      return {
        receipt: () => runtime.receipt(threadId, sendId),
        commit() {
          store.preview?.();
          if (record && !record.store.branchMessage(threadId, prompt.id, text, sendId)) throw new Refusal(409, "The chat has changed");
          if (record) store.finishEdit();
          replacePage(pageToReplace, pageToReplace && runtime.receipt(threadId, sendId)?.threadId);
        },
        async undo() {
          store.preview?.();
          chat.replaceHistory(messages);
          taskFolder = previousFolder;
          await restore();
          if (pageToReplace) await runtime.resume(threadId);
        },
      };
    }
    function linkVersion(row) {
      if (row.role !== "user" || row.kind !== "text") return;
      const versions = store.versions?.(row);
      if (versions) screen.link("saved-" + row.id, { versions });
    }
    function savedRows(id, rows) {
      return screenHistory(id, store.earlier(rows), rows, store.older?.(), linkVersion, native.items,
        card => screen.link("saved-" + card.id, { card }), (id, link) => screen.link(id, link));
    }
    // Sending and editing use the complete branch. Expanding a saved page is
    // not a sync event and must not publish the older messages as new replies.
    let expansion, queued, checkBranch = true;
    async function readHistory() {
      await screen?.saved.warm();
      if (closed) return;
      const rows = await store.readPath();
      // A queue drain can join after the read starts. Its prewritten row is
      // still waiting to be sent and must not be mistaken for a duplicate.
      if (!closed) {
        chat.replaceHistory(queued ? rows.filter(row => row.id !== queued) : rows);
        checkBranch = true;
      }
    }
    function expand(exclude) {
      if (closed || !store.paged?.()) return expansion;
      if (exclude) queued = exclude;
      return expansion ??= readHistory().finally(() => { expansion = queued = undefined; });
    }
    async function refreshHistory(exclude) {
      if (expansion) await expansion;
      if (!store.refresh) return;
      if (snapshot().busy) { deferred = refreshHistory; return; }
      deferred = undefined;
      const rows = await store.refresh(exclude, rows => {
        if (!snapshot().busy) return mergeHistory(chat, rows, threadId, imported);
        deferred = refreshHistory;
        return false;
      });
      if (rows) checkBranch = true;
      if (!checkBranch) return;
      const { messages, busy } = snapshot();
      const changed = store.offBranch(messages);
      if (busy || changed && waiting()) { deferred = refreshHistory; return; }
      if (changed) {
        await runtime.rewind();
        taskFolder = undefined;
        replacePage(screen);
      } else {
        runtime.refreshContext();
        if (rows) showHistory(messages);
      }
      checkBranch = false;
    }
    function showHistory(rows) {
      if (screen && !screen.stale) {
        screen.saved = savedRows(screen.t3ThreadId, rows);
        // A new subscription gets both the current engine turns and the new branch.
        for (const channel of screen.channels?.values() ?? []) channel.refresh();
      }
    }
    async function beforeSend(exclude) {
      await record?.pull?.(threadId);
      await record?.settle?.(threadId);
      await refreshHistory(exclude);
    }
    return {
      ...chat, ...chatOptions.handlers, ...native.controls(getHost, chat.stop), pager, close, waitForProject: runtime.waitForProject,
      steerNote: reports.send, pausePaneWakes,
      beforeSend, paged: store.paged, expand,
      async switchBranch(messageId) {
        const row = record?.store.row(threadId, messageId);
        if (!row) throw new Refusal(404, "No such message");
        const prompt = snapshot().messages.find(m => m.role === "user" && m.parentId === row.parentId);
        if (!prompt || row.role !== "user") throw new Refusal(409, "The chat has changed");
        await rewind(prompt);
        const activeLeafId = record.store.setActiveLeaf(threadId, messageId);
        await refreshHistory();
        return { activeLeafId };
      },
      refreshHistory,
      refreshRights,
      refreshChoice() {
        const { messages: _, ...bot } = chat.snapshot().bots[0];
        emit({ kind: "bot", bot: decorate(bot) });
      },
      async recheck(header) {
        await engine?.();
        await ensureListed(getHost(), preferences.selection(header).instanceId);
      },
      // A message that cannot go out says why in the same words as the chat's own page.
      checkChoice(header) {
        const choice = preferences.selection(header);
        const engine = preferences.instances().find(row => row.instanceId === choice.instanceId);
        if (!engine?.models.options.some(row => row.id === choice.model)) botSelection(getHost(), choice);
        return choice;
      },
      async screen() {
        await beforeSend();
        await engine?.();
        const host = getHost();
        if (!host.checking) await ensureCatalog(host);
        const selected = preferences.selection().instanceId;
        if (host.changed?.(selected)) await ensureListed(host, selected);
        const { instanceId, model, effort } = preferences.selection();
        // A disabled provider cannot own a new native thread. Keep the saved
        // conversation readable without creating a thread on another account.
        const initial = host.screenInstance ? host.screenInstance(instanceId) : instanceId;
        const listed = !host.instances.length || host.checking || host.instances.some(p => p.instanceId === instanceId);
        if (!initial || !model || !listed) return { unavailable: true };
        let scope;
        try { scope = await runtime.resume(threadId, { instanceId: initial, model, effort }); } catch (error) {
          if (error instanceof Refusal) throw error;
          // The saved conversation and its model picker stay usable when the engine cannot open this model or folder.
          console.warn("Chat opened without its engine:", reason(error));
          return { unavailable: true };
        }
        const saved = savedRows(scope.t3ThreadId, chat.snapshot().bots[0].messages);
        const questions = peerQuestions(() => runtime.accepted(scope), store.message);
        screen = { ...scope, questions, children: workers.children, cwd: current().cwd, saved, media, uploads: store.uploads, stopped: store.stopped, writer: page, through: native.through,
          // A receipt on the previous version still counts, even when that
          // prompt is no longer on the selected path after an edit.
          received: row => !!store.message(nativeMessageId(row)) ||
            !!store.message(nativeMessageId({ ...row, threadId: scope.t3ThreadId })),
          rows: () => record?.store.activePath(threadId) ?? chat.snapshot().bots[0].messages,
          instance: () => preferences.selection().instanceId, get host() { return getHost(); }, current, async reconnect() {
          const active = await runtime.resume(threadId);
          if (scope.t3ThreadId !== active.t3ThreadId) throw new Refusal(409, "Chat changed");
        }, async prepare(payload, headers) {
          if (scope.t3ThreadId !== screen.t3ThreadId) throw new Refusal(409, "Chat changed");
          function followEdit() {
            // Only a fresh send already waiting on this page follows the accepted edit.
            if (!screen.editedThreadId || payload.type !== "message.dispatch" || store.isNative(payload.messageId) ||
                screen.cwd !== current().cwd) throw new Refusal(409, "Chat changed");
            payload.threadId = screen.editedThreadId;
            payload.dispatchMode = { type: "queue_after_active" };
            delete payload.deliveryIntent;
          }
          if (screen.stale) followEdit();
          if (payload.type === "thread.stop" || payload.type === "run.interrupt") {
            const id = payload.type === "thread.stop" ? native.target()?.id ?? chat.activeRun() : payload.runId;
            if (id && (native.target(id) || chat.activeRun() === id)) {
              pausePaneWakes();
              if (payload.type === "thread.stop") Object.assign(payload, { type: "run.interrupt", runId: id, holdQueue: true });
            }
            return;
          }
          if (payload.type === "queued-message.promote-to-steer") return native.promote(payload);
          const message = ["message.dispatch", "queued-run.edit"].includes(payload.type);
          if (!message && !payload.modelSelection) return;
          if (runtime.closed) await screen.reconnect();
          const host = getHost();
          // The header may already show a new choice while its save is in flight.
          // The embedded editor's own model can still belong to the previous answer.
          const header = payload.type === "message.dispatch" ? payload.headerSelection : undefined;
          delete payload.headerSelection;
          const choice = preferences.selection(header);
          const target = native.steerTarget(payload, host, choice);
          const steer = target?.modelSelection;
          await (steer ? ensureCatalog(host) : ensureListed(host, choice.instanceId));
          if (header && !steer && !host.instances.some(row => row.instanceId === choice.instanceId)) {
            throw new Refusal(409, "This engine isn't connected. Open Settings > Connections.");
          }
          payload.modelSelection = steer ?? botSelection(host, choice);
          if (!message) return;
          const { text, picks } = readMentionPicks(plainMentions(payload.text));
          payload.text = text;
          // Another computer may have added to this chat since the page opened.
          await expand();
          await beforeSend().catch(error => console.warn("Chat history update failed", error.name));
          if (screen.stale && !screen.editedThreadId) {
            const next = await runtime.resume(threadId, choice);
            screen.editedThreadId = next.t3ThreadId;
            followEdit();
          }
          await runtime.refreshRights(payload.modelSelection.instanceId);
          // Reject stale chips before recording a send. Never fall back to a namesake.
          const tagged = picks.length ? mentions?.(current(), text, picks) : undefined;
          if (picks.length && !tagged) {
            throw new Refusal(409, headers?.["accept-language"]?.startsWith("ko")
              ? "선택한 봇을 더 이상 사용할 수 없어요. 봇을 다시 선택해 주세요."
              : "A selected bot is no longer available. Pick a bot again.");
          }
          // The embedded composer bypasses the host's send action. Reconnects and edits
          // reuse the message id recorded by track(), including a queued steer.
          const firstSend = payload.type === "message.dispatch" && payload.messageId && !store.isNative(payload.messageId);
          const messageId = native.track(payload);
          if (firstSend) screenSent?.(threadId, headers);
          const id = messageId && nativeMessageId({ threadId: screen.editedThreadId ?? scope.t3ThreadId, messageId });
          const replay = !firstSend && id && Boolean(store.message(id));
          // The engine runs this command itself and only knows it word for word.
          if (payload.text.trim().toLowerCase() === "/compact" && !payload.attachments?.length) {
            runtime.context();
            return { replay };
          }
          const { instructions } = host.prepareTurn ? {}
            : await persona({ botId, threadId, ownerId: "owner", actorId: "owner", text: payload.text });
          payload.text = (await options.prepareProvider(instructions, payload.text, undefined, false, { id, messageId, choice, steer, steerRun: target?.id, tagged, freshContext: payload.freshContext })).text;
          return { replay };
        } };
        linkScreen(screen, saved.links(native.items(), runtime.accepted(scope)));
        if (record) {
          // Look up just the prompts on a page. A complete chat can use the
          // store's single lookup for all its versions.
          const versions = store.paged?.() ? undefined : record.store.messageVersions(threadId);
          for (const row of chat.snapshot().bots[0].messages) {
            if (!versions) { linkVersion(row); continue; }
            const ids = versions.get(row.parentId);
            if (ids?.includes(row.id)) screen.links.set("saved-" + row.id, { versions: ids });
          }
        }
        refreshRights().catch(error => console.warn("Chat model update failed", reason(error)));
        return screen;
      },
      react(messageId, emoji, by) {
        const message = chat.snapshot().bots[0].messages.find(row => row.id === messageId);
        if (!message) return store.message(messageId)?.comm?.peer ? undefined : null;
        if (!store.react(message, emoji, by)) return null;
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
