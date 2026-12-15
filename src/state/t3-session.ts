import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { clientId, request } from "@/lib/api-request";
import { openLiveEvents } from "@/lib/live-events";
import { restoreReplyDraft, useReplyDraft } from "@/lib/drafts";
import { useActivityFeed } from "../../lab/t3/chat/activity";
import type { RuntimeEvent } from "../../server/contracts";
import type { Action, AppState, Bot, InstanceInfo, Message } from "./store-types";

type Queue = AppState["pendingQueued"][string];
type Snapshot = { bots: Bot[]; queued?: AppState["pendingQueued"]; cursor?: string };
type Frame = { kind: string; bot?: Bot; threadId?: string; message?: Message;
  event?: RuntimeEvent; sends?: Queue; seq?: number };
type Draft = { id?: string; sendId: string; text: string; replyToId?: string };
const empty: Message[] = [];

// ACP is a shared transport. Give the picker its provider mark without
// changing the instanceId or model slug sent back to the runtime.
const pickerBrands = new Map([["gemini", "antigravityAgent"], ["grokAgent", "grokAgent"], ["muse", "museAgent"]]);

function call(path: string, data?: object, method = data ? "POST" : "GET", target?: string, signal?: AbortSignal) {
  const page = clientId();
  return request("/api/t3/" + path, { method, signal, body: data && JSON.stringify(data),
    headers: { "content-type": "application/json", "x-wink-client": page, "x-trial-page": page,
      ...(target && { "x-trial-message": target }) } });
}

function update(rows: Message[], message: Message, append: boolean) {
  const index = rows.findIndex(row => row.id === message.id);
  if (index < 0) return append ? [...rows, message] : rows;
  return rows.with(index, message);
}

export function useT3Session(id: string, threadId: string, engines: InstanceInfo[], preference: Bot["modelSelection"]) {
  const base = "bots/" + encodeURIComponent(id);
  const [bot, setBot] = useState<Bot>();
  const reply = useReplyDraft(threadId, `bot:${id}:${threadId}`, bot?.messages ?? empty);
  const [catalog, setInstances] = useState<InstanceInfo[]>([]);
  const instances = useMemo(() => catalog.map(instance => {
    const engine = engines.find(row => row.driverKind === instance.driverKind && (!row.accountOf || row.accountOf === row.instanceId));
    if (!engine) return instance;
    const labels = new Map(engine.models.options.map(option => [option.id, option.label]));
    const options = instance.models.options.map(option => ({ ...option, label: labels.get(option.id) ?? option.label }));
    return { ...instance, models: { ...instance.models, options } };
  }), [catalog, engines]);
  const [queue, setQueue] = useState<Queue>([]);
  const [partial, setPartial] = useState("");
  const [reasoning, setReasoning] = useState(false);
  const [sendingSince, setSendingSince] = useState<number>();
  const [error, setError] = useState("");
  const [online, setOnline] = useState(false);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState<Bot["modelSelection"]>();
  const modelSave = useRef<Promise<boolean> | undefined>(undefined);
  const { view, feed } = useActivityFeed();
  const busy = useRef(false);
  const thread = useRef("");
  const delivered = useRef(new Set<string>());
  const key = "wink.t3.composer." + id + "." + threadId;
  const [draft, setDraft] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem(key) ?? "null") ?? { text: "", seen: [] }; }
    catch { return { text: "", seen: [] }; }
  });
  const current = useRef<{ text: string; seen: string[] }>(draft);
  const write = useCallback((text: string, seen = current.current.seen) => {
    const next = { text, seen };
    current.current = next;
    setDraft(next);
    try { sessionStorage.setItem(key, JSON.stringify(next)); } catch { /* session storage disabled */ }
  }, [key]);

  const restore = useCallback(async (threadId: string, returned: Draft[] = [], skip?: string) => {
    const path = "threads/" + encodeURIComponent(threadId) + "/drafts";
    const held: Draft[] = (await call(path).catch(() => null))?.drafts ?? [];
    const seen = new Set(current.current.seen);
    if (skip) seen.add(skip);
    const drafts: Draft[] = [];
    for (const row of [...returned, ...held]) {
      if (!row.sendId || seen.has(row.sendId) || !row.text?.trim()) continue;
      seen.add(row.sendId);
      drafts.push(row);
    }
    if (drafts.length === 1 && drafts[0].replyToId && !current.current.text) restoreReplyDraft(threadId, drafts[0].replyToId);
    if (drafts.length || skip) write([...drafts.map(row => row.text), current.current.text].filter(Boolean).join("\n\n"), [...seen].slice(-512));
    const ids = held.filter(row => seen.has(row.sendId)).map(row => row.id);
    if (ids.length) await call(path + "/ack", { ids }).catch(() => {});
  }, [write]);

  const report = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const catalogVersion = useRef(0);
  const refreshInstances = useCallback(async () => {
    const version = ++catalogVersion.current;
    try {
      const { instances }: { instances: InstanceInfo[] } = await call("instances?botId=" + encodeURIComponent(id));
      if (catalogVersion.current !== version) return;
      setInstances(instances.map(instance => ({
        ...instance, driverKind: pickerBrands.get(instance.instanceId) ?? instance.driverKind,
        models: { ...instance.models, nativeCatalog: true },
      })));
    } catch (e) { if (catalogVersion.current === version) report(e); }
  }, [id]);
  const accountState = JSON.stringify([preference, engines.map(row => [
    row.instanceId, row.accountMain, row.accountState, row.loginState, row.drain,
    row.snapshot.state, row.snapshot.authenticated, row.snapshot.accountIdentity,
  ])]);
  useEffect(() => {
    void refreshInstances();
    return () => { catalogVersion.current++; };
  }, [accountState, refreshInstances]);
  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({ botId: id, page: clientId() });
    let turn: string | undefined;
    let pending: Frame[] | null = [];
    let generation = 0;
    const drop = (ids: string[]) => {
      for (const item of ids) delivered.current.add(item);
      setQueue(rows => rows.filter(row => !ids.includes(row.queueId)));
    };
    function apply(frame: Frame) {
      const { kind, bot, message, event } = frame;
      if (frame.threadId && frame.threadId !== thread.current) return;
      if (kind === "bot" && bot?.id === id && bot.threadId === thread.current) {
        setBot(prev => prev && { ...prev, ...bot, messages: prev.messages });
      } else if ((kind === "message" || kind === "message.patch") && message) {
        if (message.role === "user") drop([message.sendId ?? message.id]);
        // Peer replies also arrive as bot text. Only turn.completed ends the stream.
        setBot(prev => prev && { ...prev, messages: update(prev.messages, message, kind === "message"),
          workerHistory: prev.workerHistory && update(prev.workerHistory, message, false),
          activeLeafId: kind === "message" ? message.id : prev.activeLeafId });
      } else if (kind === "queue.cancelled") {
        drop((frame.sends ?? []).map(send => send.queueId));
      } else if (kind === "turn.dispatch") {
        turn = undefined;
        setReasoning(false);
        feed.reset();
        setPartial("");
      } else if (kind === "runtime" && event?.threadId === thread.current) {
        if (event.type === "turn.started" || event.type === "turn.retrying") {
          if (turn !== event.turnId) {
            setPartial("");
            setReasoning(false);
          }
          turn = event.turnId;
          setBot(prev => prev && { ...prev, busy: true, turnStartedAt: prev.turnStartedAt ?? Date.parse(event.createdAt) });
          feed.start(event);
        } else if (turn && event.turnId === turn) {
          if (event.type === "content.delta" && event.streamKind === "assistant_text") setPartial(text => text + event.delta);
          else if (event.type === "content.delta" && event.streamKind === "reasoning_text") setReasoning(true);
          else feed.observe(event);
          if (event.type === "turn.completed") {
            turn = undefined;
            setReasoning(false);
            setSendingSince(undefined);
            setBot(prev => prev && { ...prev, busy: false, turnStartedAt: undefined });
            setPartial("");
          }
        }
      }
    }
    const close = openLiveEvents({
      url: () => "/api/t3/events?" + params,
      onError() { generation++; setOnline(false); feed.reset(); },
      async onSnapshotRequired() {
        const version = ++generation;
        pending = [];
        try {
          const snapshot: Snapshot = await call("bots?botId=" + encodeURIComponent(id) + "&messages=200", undefined, "GET", undefined, abort.signal);
          if (version !== generation || abort.signal.aborted) return false;
          const bot = snapshot.bots.find(row => row.id === id);
          if (!bot) throw new Error("Chat unavailable");
          thread.current = bot.threadId;
          turn = undefined;
          setReasoning(false);
          feed.reset();
          setPartial("");
          setBot(bot);
          setQueue(snapshot.queued?.[bot.threadId] ?? []);
          const through = Number(snapshot.cursor?.split(":").at(-1));
          for (const frame of pending) {
            if (frame.kind !== "runtime" && frame.seq && frame.seq <= through) continue;
            apply(frame);
          }
          pending = null;
          setOnline(true);
          void restore(bot.threadId);
          return true;
        } catch (e) {
          if (!abort.signal.aborted) report(e);
          return false;
        }
      },
      onFrame(frame) { if (pending) pending.push(frame as Frame); else apply(frame as Frame); },
    });
    return () => { generation++; abort.abort(); close(); };
  }, [id, feed, restore]);

  async function run(action: () => Promise<void>) {
    if (busy.current || !online) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try { await action(); } catch (e) {
      report(e);
      if (e instanceof Error && "status" in e && e.status === 400) void refreshInstances();
    }
    finally { busy.current = false; setSaving(false); setSendingSince(undefined); }
  }

  async function send(text: string, after: boolean, replyToId?: string, answer?: { cardId: string; answered: string }) {
    if (!bot?.busy) setSendingSince(Date.now());
    const body = await call(base + "/messages", { threadId: thread.current, text, replyToId, ...answer, sendId: crypto.randomUUID(), deliver: after ? "after" : undefined });
    if (body.queued && !delivered.current.has(body.queueId)) {
      setQueue(rows => [...rows.filter(row => row.queueId !== body.queueId), { queueId: body.queueId, sendId: body.queueId, text, replyToId }]);
    }
  }
  const submit = (after: boolean) => run(async () => {
    const text = current.current.text;
    if (!text.trim()) return;
    write("");
    const target = reply.replyTo;
    if (target) reply.consumeReply();
    let accepted = false;
    try {
      if (modelSave.current && !await modelSave.current) return;
      await send(text, after, target?.id);
      accepted = true;
    } finally {
      if (!accepted) {
        write([text, current.current.text].filter(Boolean).join("\n\n"));
        if (target) reply.restoreReply(target, threadId);
      }
    }
  });
  const stop = () => run(async () => {
    if (!bot?.trialMessage) return;
    const result = await call(base + "/interrupt", { threadId: bot.threadId }, "POST", bot.trialMessage);
    if (result.stopped) await restore(bot.threadId, result.returned);
  });
  const changeQueue = (queueId: string, intent: "remove" | "promote" | "edit", replacement?: string) => run(async () => {
    const result = await call(base + "/queue/" + encodeURIComponent(queueId), {}, "DELETE");
    if (!result.cancelled || result.send?.sendId !== queueId) return;
    setQueue(rows => rows.filter(row => row.queueId !== queueId));
    await restore(thread.current, [], queueId);
    if (intent === "remove") return;
    const text = replacement ?? result.send.text;
    try { await send(text, intent === "edit", result.send.replyToId); }
    catch (e) {
      if (result.send.replyToId) restoreReplyDraft(threadId, result.send.replyToId);
      write([text, current.current.text].filter(Boolean).join("\n\n"));
      throw e;
    }
  });
  const dispatch = (action: Action) => {
    if (action.type !== "setModel" || action.botId !== id || !online) return;
    // Quick saves on every click. Preserve pick order even when the previous
    // PATCH is still in flight and let Enter wait for the selected model.
    setPicking(action.selection);
    const previous = modelSave.current;
    const save = (async () => {
      if (previous) await previous;
      try {
        const result = await call(base, { modelSelection: action.selection }, "PATCH");
        action.onApplied?.(result.bot);
        return true;
      } catch (e) {
        report(e);
        action.onFailure?.();
        return false;
      }
    })();
    modelSave.current = save;
    void save.then(() => {
      if (modelSave.current !== save) return;
      modelSave.current = undefined;
      setPicking(undefined);
    });
  };
  const retry = (message: Message) => run(async () => {
    setSendingSince(Date.now());
    await call(base + "/messages/" + encodeURIComponent(message.id) + "/edit", { text: message.text });
  });
  const respond = (requestId: string, behavior: "allow" | "deny" | "answer", message?: string) => run(async () => {
    await call(base + "/respond", { requestId, behavior, message });
  });
  const older = (target?: string) => run(async () => {
    const before = bot?.messages[0]?.id;
    if (!before) return;
    const path = "threads/" + encodeURIComponent(thread.current) + "/messages?limit=200&pages=" + (target ? 5 : 1) + "&before=";
    const pages: Message[][] = [];
    let cursor = before;
    let hasMore: boolean;
    do {
      const page: { messages: Message[]; hasMore: boolean } = await call(path + encodeURIComponent(cursor));
      const next = page.messages[0]?.id;
      if (next === cursor) return;
      pages.push(page.messages);
      hasMore = page.hasMore;
      if (!target || !next || page.messages.some(row => row.id === target)) break;
      cursor = next;
    } while (hasMore);
    const messages = pages.reverse().flat();
    setBot(prev => !prev || prev.messages[0]?.id !== before ? prev :
      { ...prev, messages: [...messages, ...prev.messages], hasMore });
  });
  const shown = bot && picking ? { ...bot, pendingModelSelection: picking } : bot;
  return { bot: shown, queue, partial, reasoning, sendingSince, ...reply, activity: view, error, clearError: () => setError(""), disabled: !online || saving,
    draft: current.current.text, write, submit, stop, changeQueue, retry, respond, older,
    answerCard: (cardId: string, answered: string, text: string) => run(() => send(text, false, undefined, { cardId, answered })),
    picker: { state: { instances, selectedId: id }, dispatch, refreshInstances } };
}
export type T3Session = ReturnType<typeof useT3Session>;
