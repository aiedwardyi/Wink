// The live call outlives the chat it started in: a host above every view owns it, chats and the widget only read it.
import { pauseReading } from "@/lib/tts/reading";
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";

import type { AppState, Bot } from "@/state/store-types";
import { activeLocale } from "@/lib/i18n";
import { ringAsk, type RingOpening } from "../../../shared/ring-ask";
import type { CallAnswer, CallRoom, VoiceAnswer, VoiceOutcome, VoiceRefusal } from "../../../shared/live-call";
import type { CallAudio } from "./audio";
import type { CallState } from "./controller";
import { holdReloadOpen } from "../reload-hold";
import { keepScreenOn } from "../screen-lock";
import { trackScreen } from "../usage-stats";
import { callAudio, type CallSound } from "./warm-audio";

/** `bot` is the bot as it was when called, including the task the call belongs to; `opener` is the blocker a bot call rang about; `room` the team room it was placed from; `answer` who answers; `muted` a mute kept from a voice that could not start; `tookOver` why OpenAI did not answer, so Gemini does; `handoff` the audio and mute of the session it took over from. */
export type ActiveCall = { id: number; botId: string; bot: Bot; sound: CallSound; opener?: string; ring?: RingOpening; room?: CallRoom & { name: string }; answer?: CallAnswer; openaiTrial?: true; muted?: boolean; tookOver?: VoiceRefusal; handoff?: { audio: CallAudio; muted: boolean } };

let calls = 0;
let call: ActiveCall | null = null;
export type Owner = { readonly callId?: string; revoke(): void; takenOver(): void };
let session: Owner | undefined;
export type CallNote = Pick<CallState, "error" | "notice"> & { botId: string; callId?: string; inChat: boolean; threadId?: string; sendId?: string };
let note: CallNote | null = null;
const deliveries = new Map<string, CallNote>();
let inView = 0;
let releaseReload: (() => void) | null = null;
// Android gives a web page no microphone once the screen is dark, so a call would stop hearing.
let releaseScreen: (() => void) | null = null;
const watchers = new Set<() => void>();
const cancels = new Set<(sendIds: string[]) => void>();
const answers = new Set<(answer: VoiceAnswer) => void>();

export function voiceAnswered(answer: VoiceAnswer) {
  for (const fn of answers) fn(answer);
}

export function onVoiceAnswer(fn: (answer: VoiceAnswer) => void) {
  answers.add(fn);
  return () => { answers.delete(fn); };
}

const outcomes = new Set<(outcome: VoiceOutcome) => void>();

export function voiceSettled(outcome: VoiceOutcome) {
  for (const fn of outcomes) fn(outcome);
}

export function onVoiceOutcome(fn: (outcome: VoiceOutcome) => void) {
  outcomes.add(fn);
  return () => { outcomes.delete(fn); };
}

function notify() {
  for (const fn of [...watchers]) fn();
}

function watch(fn: () => void) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

// An http page on a phone has no mic API, so a Call button there could only fail.
export function callsSupported(): boolean {
  return typeof AudioContext !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);
}

export function claimCall(active: ActiveCall, owner: Owner) {
  if (active === call) session = owner;
}

// A lazy session may still be loading when its call is dropped.
function releaseUnclaimed() {
  if (!call || session) return;
  if (call.handoff) return call.handoff.audio.revoke();
  call.sound.voice.pause();
  void call.sound.ctx.close().catch(() => {});
}

export function placeCall(bot: Bot, sound: CallSound, opener?: string, room?: ActiveCall["room"], answer?: CallAnswer, openaiTrial?: true, ringId?: string): ActiveCall {
  pauseReading();
  rung = null;
  releaseUnclaimed();
  letGo();
  call = { id: ++calls, botId: bot.id, bot, sound, opener, room, answer };
  if (opener) call.ring = { line: ringAsk(opener, activeLocale()), id: ringId, spoken: false };
  if (openaiTrial && !room && answer !== "bot") call.openaiTrial = true;
  releaseReload ??= holdReloadOpen();
  releaseScreen ??= keepScreenOn();
  trackScreen("live-call");
  note = null;
  notify();
  return call;
}

/** The same call, now answered by the other session: it keeps the mic and speaker the old one hands over. */
export function switchAnswer(from: ActiveCall, answer: CallAnswer, handoff: NonNullable<ActiveCall["handoff"]>): boolean {
  if (call !== from) return false;
  session = undefined;
  call = { ...from, id: ++calls, opener: undefined, ring: undefined, tookOver: undefined, answer, handoff };
  notify();
  return true;
}

/** OpenAI could not start this call, so Gemini answers it on the same tap. */
export function fallBack(from: ActiveCall, muted: boolean, tookOver: VoiceRefusal): boolean {
  if (call !== from) return false;
  session = undefined;
  call = { ...from, id: ++calls, muted, tookOver };
  delete call.openaiTrial;
  notify();
  return true;
}

/** A tapped bot call: the page may open with no tap of its own yet, so the first one lets the voice play. */
export function answerCall(bot: Bot | undefined, opener: string | null, voiceCalls: boolean, openaiTrial?: true, ringId?: string): ActiveCall | null {
  if (!voiceCalls || !bot || !opener || call || !callsSupported()) return null;
  const sound = callAudio();
  if (sound.ctx.state === "suspended") {
    addEventListener("pointerdown", () => {
      if (call?.sound !== sound) return;
      void sound.ctx.resume();
      sound.voice.play().catch(() => {});
    }, { once: true });
  }
  return placeCall(bot, sound, opener, undefined, undefined, openaiTrial, ringId);
}

type Rung = { botId: string; threadId: string; opener: string | null; ringId?: string };
const RUNG_MS = 30_000;
let rung: (Rung & { at: number }) | null = null;

export function answerFromStore({ bots, hydrated, config }: Pick<AppState, "bots" | "hydrated" | "config">, next?: Rung) {
  return answerOnThread(hydrated ? bots : undefined, config ? config.features?.voiceCalls === true : undefined, next, config?.liveCall?.openaiTrial || undefined);
}

/** The voice briefs from the bot's active thread, so a tapped call waits for the switch to its thread to land; one that never lands lapses. */
export function answerOnThread(bots: readonly Bot[] | undefined, voiceCalls: boolean | undefined, next?: Rung, openaiTrial?: true): ActiveCall | null {
  if (next) rung = next.opener ? { ...next, at: Date.now() } : null;
  const want = rung;
  if (!want) return null;
  if (voiceCalls === false || Date.now() - want.at > RUNG_MS) return (rung = null);
  if (!bots) return null;
  const bot = bots.find((candidate) => candidate.id === want.botId);
  if (!bot) return (rung = null);
  if (bot.threadId !== want.threadId) return null;
  if (!voiceCalls) return null;
  rung = null;
  return answerCall(bot, want.opener, voiceCalls, openaiTrial, want.ringId);
}

export function revokeCall(active: ActiveCall) {
  if (active !== call) return;
  session?.revoke();
  dropCall(active);
}

const taken = new Set<string>();

/** The person's call went on on another device: this one ends as on End, and one that already failed says nothing more. */
export function callTaken(callId: string) {
  taken.add(callId);
  if (session?.callId === callId) session.takenOver();
  if (note?.callId === callId) dismissCallNote();
}

let last: string | undefined;
/** The call that ended here before, for the next one: its own End may come late or never. */
export function lastCall() { return last; }

function letGo() {
  const callId = session?.callId;
  if (callId && !taken.has(callId)) last = callId;
  session = undefined;
  return callId;
}

/** A call learns its own id late, so it may have been taken over before that. */
export function wasTaken(callId: string) { return taken.has(callId); }

export function endTaken(active: ActiveCall) {
  if (active !== call || !session) return;
  if (session.callId) taken.add(session.callId);
  session.takenOver();
}

export function useEndCallUnlessAllowed(active: ActiveCall | null, allowed: boolean, configured?: boolean) {
  // A missing key can start setup. Removing the key ends a call that used it.
  const keyed = useRef<CallSound | null>(null);
  useLayoutEffect(() => {
    if (!active || active.openaiTrial) keyed.current = null;
    else if (configured) keyed.current = active.sound;
    if (active && (!allowed || (configured === false && keyed.current === active.sound))) revokeCall(active);
  }, [active, allowed, configured]);
}

/** Only drops this call: a late teardown of an old one never hangs up a newer one. */
export function dropCall(ended: ActiveCall, failure?: CallState) {
  if (call !== ended) return;
  releaseUnclaimed();
  const callId = letGo();
  call = null;
  releaseReload?.();
  releaseReload = null;
  releaseScreen?.();
  releaseScreen = null;
  if (failure) note = { botId: ended.botId, callId, inChat: inView > 0, error: failure.error, notice: failure.notice };
  notify();
}

export function reportDelivery(botId: string, threadId: string, sendId: string, notice: CallState["notice"]) {
  if (notice) deliveries.set(sendId, { botId, threadId, sendId, notice, inChat: true });
  else deliveries.delete(sendId);
  notify();
}

export function dismissCallNote(target?: CallNote) {
  if (target?.sendId) {
    deliveries.delete(target.sendId);
    notify();
    return;
  }
  if (!note) return;
  note = null;
  notify();
}

/** Queued sends the server cancelled before they ran: only the call that sent one can end its wait. */
export function queueCancelled(sendIds: string[]) {
  for (const fn of [...cancels]) fn(sendIds);
}

export function onQueueCancelled(fn: (sendIds: string[]) => void): () => void {
  cancels.add(fn);
  return () => { cancels.delete(fn); };
}

/** The call's own chat is on screen while any returned release is unused. */
export function showCallChat(): () => void {
  inView++;
  notify();
  return () => {
    inView--;
    notify();
  };
}

export function useActiveCall(): ActiveCall | null {
  return useSyncExternalStore(watch, () => call, () => null);
}

export function useCallNote(bot?: Bot): CallNote | null {
  const current = useSyncExternalStore(watch, () => {
    if (bot && call?.botId !== bot.id && note?.botId !== bot.id) {
      for (const issue of deliveries.values()) {
        if (issue.botId === bot.id && issue.threadId === bot.threadId) return issue;
      }
    }
    return note;
  }, () => null);
  const landed = current?.sendId && current.notice?.kind === "unconfirmed" && bot?.messages.some(row =>
    row.role === "user" && !row.placeholder && !row.queued && row.sendId === current.sendId);
  useEffect(() => {
    if (current && landed) dismissCallNote(current);
  }, [current, landed]);
  return landed ? null : current;
}

export function useCallChatShown(): boolean {
  return useSyncExternalStore(watch, () => inView > 0, () => false);
}
