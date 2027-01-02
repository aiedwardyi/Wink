// A bot blocked on the user rings their phone: a call-style push, rung again while nobody answers.
import { randomUUID } from "node:crypto";

import { ringAsk } from "../shared/ring-ask.ts";
import { en, ko } from "../src/lib/i18n-catalog.ts";
import { buildNotification, type NotifyBot } from "./notify.ts";
import { redactSecretsInText } from "./redact.ts";
import type { TaskResumePacket } from "./task-state.ts";
import { pushPayload, type PushPayload } from "./web-push.ts";

const CALL_RINGS = 3;
export const CALL_RING_GAP_MS = 45_000;

type Blocker = TaskResumePacket["blockers"][number];
export type RingRecord = { id: string; botId: string; kind: string; ring: number; seconds: number; pickedUp: boolean };
type Ringing = {
  id: string;
  botId: string;
  timer?: ReturnType<typeof setTimeout>;
  pending?: RingRecord;
  line?: string;
  clip?: { locale: string; ready: Promise<Buffer | undefined>; stop: AbortController };
};

export type BotCallDeps = {
  send: (payload: PushPayload) => void;
  /** The thread's stored blockers: other writes (a turn completing) clear them too, so each re-ring checks. */
  current: (threadId: string) => readonly Blocker[];
  /** A call is the bot's own voice on its own thread, so a room's blocker keeps its normal alert. */
  chat: (threadId: string) => string | undefined;
  skip: (threadId: string) => boolean;
  /** False sends one plain alert per blocker and never rings; read per blocker so a team enrolment applies at once. */
  calls: () => boolean;
  prepare?: (line: string, signal: AbortSignal, generated: (seconds: number) => void) => Promise<Buffer | undefined>;
  record?: (row: RingRecord) => void;
};

const calls = (blocker: Blocker) => blocker.kind === "login" || blocker.kind === "engine";
const keyOf = (blocker: Blocker) => `${blocker.kind}\n${blocker.note}`;

function botCallPayload(bot: NotifyBot, threadId: string, note: string, call: { id: string; state: "ring" | "missed" | "plain" }): PushPayload | null {
  const alert = buildNotification("question", bot, threadId, note);
  if (!alert) return null;
  const base = pushPayload({ title: alert.title, message: alert.body, icon: alert.icon }, { botId: bot.id, threadId });
  const tag = `wink-call:${bot.id}`;
  const key = call.state === "ring" ? "notify.call" : "notify.needsYou";
  base.title = en[key].replace("{name}", () => bot.name);
  base.titleKo = ko[key].replace("{name}", () => bot.name);
  if (call.state === "missed") base.bodyKo = ringAsk(note, "ko");
  if (call.state !== "ring") return { ...base, tag };
  const url = new URL(base.url, "http://wink");
  url.searchParams.set("call", base.body);
  url.searchParams.set("ring", call.id);
  return { ...base, tag, url: `${url.pathname}${url.search}`, call: call.id, askKo: ringAsk(note, "ko"), actionsKo: [ko["notify.answer"], ko["connector.notNow"]] };
}

export function createBotCalls(deps: BotCallDeps) {
  const threads = new Map<string, Map<string, Ringing>>();

  function finish(ringing: Ringing, pickedUp = false) {
    const row = ringing.pending;
    ringing.pending = undefined;
    if (row) deps.record?.({ ...row, pickedUp: row.pickedUp || pickedUp });
  }

  function stop(ringing: Ringing, pickedUp = false) {
    clearTimeout(ringing.timer);
    ringing.timer = undefined;
    ringing.clip?.stop.abort();
    ringing.clip = undefined;
    finish(ringing, pickedUp);
  }

  function active(botId: string, threadId: string, id: string) {
    return [...(threads.get(threadId)?.values() ?? [])].find(call => call.id === id && call.botId === botId && call.pending && !call.pending.pickedUp);
  }

  const ring = (ringing: Ringing, bot: NotifyBot, threadId: string, blocker: Blocker, n: number) => {
    const rings = deps.calls();
    const key = keyOf(blocker);
    if (n > 1 && !deps.current(threadId).some((held) => keyOf(held) === key)) return forget(threadId, key);
    const calling = rings && n <= CALL_RINGS;
    const line = ringing.line ??= ringAsk(redactSecretsInText(blocker.note), "en", blocker.kind);
    const state = calling ? "ring" : ringing.pending ? "missed" : "plain";
    const payload = botCallPayload(bot, threadId, state === "plain" ? blocker.note : line, { id: ringing.id, state });
    if (!payload) return stop(ringing);
    if (calling) {
      finish(ringing);
      ringing.pending = { id: ringing.id, botId: bot.id, kind: blocker.kind, ring: n, seconds: 0, pickedUp: false };
    } else stop(ringing);
    deps.send(payload);
    if (ringing.pending) ringing.timer = setTimeout(() => ring(ringing, bot, threadId, blocker, n + 1), CALL_RING_GAP_MS);
  };

  const forget = (threadId: string, key: string) => {
    const thread = threads.get(threadId);
    if (!thread) return;
    const ringing = thread.get(key);
    if (ringing) stop(ringing);
    thread.delete(key);
    if (!thread.size) threads.delete(threadId);
  };

  function answered(botId: string, id?: string) {
    for (const thread of threads.values()) {
      for (const ringing of thread.values()) {
        if (ringing.botId === botId && !ringing.pending?.pickedUp) stop(ringing, ringing.id === id);
      }
    }
  }

  return {
    answered,
    async prepare(botId: string, threadId: string, id: string, locale: "en" | "ko") {
      const call = active(botId, threadId, id);
      if (!call?.line || !call.pending || call.clip || !deps.prepare || !deps.calls()) return;
      const stop = new AbortController();
      const ready = deps.prepare(ringAsk(call.line, locale), stop.signal, seconds => {
        if (call.pending) call.pending.seconds = seconds;
      }).catch(() => undefined);
      call.clip = { locale, stop, ready };
      const audio = await ready;
      if (audio && call.pending) call.pending.seconds = audio.length / 48_000;
    },
    async pickup(botId: string, threadId: string, id: string, locale: "en" | "ko") {
      const call = active(botId, threadId, id);
      if (!call?.pending || !deps.calls()) return;
      if (call.clip?.locale !== locale) {
        answered(botId, id);
        return;
      }
      // The last packet may still beat the live voice. Claim it before another tap can.
      call.pending.pickedUp = true;
      clearTimeout(call.timer);
      answered(botId, id);
      const audio = await call.clip.ready;
      if (!call.pending) return;
      stop(call, true);
      return audio;
    },
    close() {
      for (const thread of threads.values()) for (const call of thread.values()) stop(call);
      threads.clear();
    },
    /** One call per login or engine blocker a write adds; a blocker the write drops stops its rings. */
    blockers(bot: NotifyBot, threadId: string, before: readonly Blocker[], after: readonly Blocker[]) {
      const thread = threads.get(threadId) ?? new Map<string, Ringing>();
      const live = new Set(after.filter(calls).map(keyOf));
      for (const [key, ringing] of thread) {
        if (live.has(key)) continue;
        stop(ringing);
        thread.delete(key);
      }
      const had = new Set(before.map(keyOf));
      for (const blocker of after.filter(calls)) {
        const key = keyOf(blocker);
        if (had.has(key) || thread.has(key) || deps.skip(threadId) || deps.chat(threadId)) continue;
        const ringing: Ringing = { id: randomUUID(), botId: bot.id };
        thread.set(key, ringing);
        ring(ringing, bot, threadId, blocker, 1);
      }
      if (thread.size) threads.set(threadId, thread);
      else threads.delete(threadId);
    },
  };
}

export type BotCalls = ReturnType<typeof createBotCalls>;
