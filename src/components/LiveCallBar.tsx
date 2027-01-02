import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Volume2 } from "lucide-react";

import { useStore, useStoreDispatch, visibleMessages, type Bot } from "@/state/store";
import { useJoinedRoom } from "@/lib/joined-rooms";
import { hostLines, isTeamRoom, joinedLines, roomTeamBots, type RoomLine } from "@/lib/team-rooms";
import { fetchResponse, responseBody } from "@/lib/api-request";
import { endCall, startCall, useOnCall } from "@/lib/call";
import { isPushToTalkPress } from "@/lib/push-to-talk";
import { lazyView } from "@/lib/stale-build";
import { CARD_BUTTON, PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { translate, useI18n, type LocaleId } from "@/lib/i18n";
import { claimCall, dismissCallNote, dropCall, endTaken, lastCall, onQueueCancelled, revokeCall, switchAnswer, useActiveCall, type ActiveCall, type CallNote, type Owner } from "@/lib/live-call/active";
import { CallAudio } from "@/lib/live-call/audio";
import { LiveCall, MIC_BLOCKED, MIC_BUSY, MIC_MISSING, MIC_STUCK, VOICE_OUT, type CallState, type CallStatus, type Posted } from "@/lib/live-call/controller";
import { GeminiLive } from "@/lib/live-call/gemini";
import { SileroGate } from "@/lib/live-call/speech-gate";
import { useCallVolume } from "@/lib/live-call/volume";
import { serverErrorKey } from "@/lib/server-error-text";
import { usePresence } from "@/lib/use-presence";
import { firstNeed } from "../../shared/call-status";
import { JSON_BODY_BYTES } from "../../shared/http-body";
import { ORDER_EXPIRY_MS, type VoiceRefusal } from "../../shared/live-call";
import { CallIntro, seenIntro } from "./CallIntro";
import { DismissButton } from "./DismissButton";
import { Fold } from "./Fold";

const PRIVACY_SEEN = "wink.liveCall.privacyNote";
const ROOM_PRIVACY_SEEN = "wink.liveCall.roomPrivacyNote";

export const WORDS: Record<LocaleId, Record<CallStatus | "send" | "yes" | "no" | "notSent" | "noReply" | "mute" | "unmute" | "end" | "noSound" | "privacy" | "captions" | "you" | "micBlocked" | "micMissing" | "micBusy" | "micStuck" | "voiceOut" | "openSettings" | "openCall" | "micSilent" | "soundInput" | "roomPrivacy" | "postRoom" | "postFailed" | "keyChat", string>> = {
  en: {
    starting: "Connecting…",
    needsKey: "Add a Gemini key in the chat to call.",
    listening: "Listening",
    speaking: "Speaking",
    working: "Working",
    paused: "Tap to resume",
    noSound: "Tap to hear {bot}",
    ended: "Call ended",
    failed: "Call failed",
    send: "Ask {bot} to do this?",
    yes: "Yes",
    no: "No",
    notSent: "Not sent",
    noReply: "No reply",
    mute: "Mute",
    unmute: "Unmute",
    end: "End",
    privacy: "Free Gemini: Google may use call audio to improve its products.",
    captions: "Captions",
    you: "You",
    micBlocked: "Microphone is off for Wink.",
    micMissing: "No microphone found. Plug one in, or type in the chat instead.",
    micBusy: "Your microphone is in use by another app.",
    micStuck: "Your microphone didn't start. Close Wink and open it again.",
    voiceOut: "Out of voice for today. Keep typing, I'm still here.",
    openSettings: "Open settings",
    openCall: "Back to the call with {bot}",
    micSilent: "Can't hear your mic. Check your sound input.",
    soundInput: "sound input",
    roomPrivacy: "This call reads the room chat and sends it to Google on your Gemini key.",
    postRoom: "Post in {room}?",
    postFailed: "Couldn't post. Try again.",
    keyChat: "Add a Gemini key in {bot}'s chat to call.",
  },
  ko: {
    starting: "연결 중…",
    needsKey: "통화하려면 채팅에 Gemini 키를 추가하세요.",
    listening: "듣는 중",
    speaking: "말하는 중",
    working: "작업 중",
    paused: "탭해서 통화 이어가기",
    noSound: "{bot} 목소리 듣기",
    ended: "통화 종료",
    failed: "통화 실패",
    send: "{bot}에게 이렇게 요청할까요?",
    yes: "예",
    no: "아니요",
    notSent: "보내지 않음",
    noReply: "답 없음",
    mute: "음소거",
    unmute: "음소거 해제",
    end: "종료",
    privacy: "무료 Gemini: Google이 통화 음성을 제품 개선에 사용할 수 있습니다.",
    captions: "자막",
    you: "나",
    micBlocked: "Wink에서 마이크가 꺼져 있습니다.",
    micMissing: "마이크를 찾을 수 없습니다. 마이크를 연결하거나 채팅으로 입력하세요.",
    micBusy: "다른 앱에서 마이크를 사용 중입니다.",
    micStuck: "마이크가 켜지지 않았습니다. Wink를 닫았다가 다시 여세요.",
    voiceOut: "오늘 음성 통화는 여기까지입니다. 채팅으로 계속 이야기하세요.",
    openSettings: "설정 열기",
    openCall: "{bot} 통화로 돌아가기",
    micSilent: "마이크 소리가 안 들려요. 입력 장치를 확인해 주세요.",
    soundInput: "입력 장치",
    roomPrivacy: "이 통화는 채팅방 대화를 읽고 내 Gemini 키로 Google에 전송합니다.",
    postRoom: "{room}에 올릴까요?",
    postFailed: "올리지 못했습니다. 다시 시도하세요.",
    keyChat: "통화하려면 {bot} 채팅에서 Gemini 키를 추가하세요.",
  },
};

// Known outcome reasons; anything else (a server error) shows as sent in English and is dropped elsewhere.
const REASONS: Record<LocaleId, Record<string, string>> = {
  en: {},
  ko: { declined: "거절됨", expired: "시간 초과", replaced: "다른 요청으로 바뀜", "needs a yes": "확인 필요", cancelled: "취소됨", "call ended": "통화 종료" },
};

const NO_ANSWER = { en: "OpenAI didn't answer. Gemini is.", ko: "OpenAI가 응답이 없어 Gemini가 받았어요." };
const TOOK_OVER: Record<LocaleId, Record<VoiceRefusal, string>> = {
  en: { key: "OpenAI turned your key down. Gemini is answering.", credit: "Your OpenAI credit is used up. Gemini is answering.", access: NO_ANSWER.en, other: NO_ANSWER.en },
  ko: { key: "OpenAI가 키를 거절해서 Gemini가 받았어요.", credit: "OpenAI 크레딧이 떨어져서 Gemini가 받았어요.", access: NO_ANSWER.ko, other: NO_ANSWER.ko },
};

/** Which voice answers a call that was placed on OpenAI, and why. */
export function TookOver({ why }: { why?: VoiceRefusal }) {
  const { locale } = useI18n();
  return why ? <p data-live-call-took-over={why} role="status" className="px-1 pb-2 text-xs text-ink-secondary">{(TOOK_OVER[locale] ?? TOOK_OVER.en)[why]}</p> : null;
}

export function noticeText(notice: NonNullable<CallState["notice"]>, locale: LocaleId): string {
  if (notice.kind === "unconfirmed") return locale === "ko"
    ? "전송 여부를 확인할 수 없어요. 다시 보내기 전에 채팅을 확인하세요."
    : "Delivery unconfirmed. Check the chat before sending again.";
  const words = WORDS[locale] ?? WORDS.en;
  const why = notice.why && (REASONS[locale]?.[notice.why] ?? (locale === "en" ? notice.why : ""));
  return `${words[notice.kind]}: ${notice.text}${why ? ` (${why})` : ""}`;
}

// The call's own reasons. OpenAI's two come in the language of the call.
const CALL_REASONS: Record<LocaleId, string>[] = [
  { en: "The call dropped", ko: "중간에 연결이 끊겼어요" },
  { en: "The call is no longer available", ko: "이 통화는 더 이상 사용할 수 없어요" },
  { en: "The call went on elsewhere", ko: "다른 곳에서 통화가 이어졌어요" },
  { en: "Voice calls unavailable", ko: "음성 통화를 사용할 수 없어요" },
  { en: "OpenAI ended the call", ko: "OpenAI가 통화를 끝냈어요" },
  { en: "Check the OpenAI voice connection", ko: "OpenAI 음성 연결을 확인해 주세요" },
];

/** Why a call failed, in the app's language; a line nobody knows is the shared one. */
function failedReason(raw: string, locale: LocaleId): string {
  const own = CALL_REASONS.find((reason) => Object.values(reason).includes(raw.replace(/\.$/, "")));
  if (own) return own[locale];
  if (raw === translate(locale, "errors.connection")) return raw;
  return translate(locale, serverErrorKey(raw) ?? "errors.request");
}

/** "Call failed: X. Not sent: Y"; a reason may bring its own period. */
export function failedText(snap: Pick<CallState, "error" | "notice">, locale: LocaleId): string {
  const words = WORDS[locale] ?? WORDS.en;
  if (snap.error === MIC_MISSING) return words.micMissing;
  if (snap.error === MIC_BUSY) return words.micBusy;
  if (snap.error === MIC_STUCK) return words.micStuck;
  if (snap.error === MIC_BLOCKED) return words.micBlocked;
  if (snap.error === VOICE_OUT) return words.voiceOut;
  const error = snap.error !== undefined && failedReason(snap.error, locale).replace(/\.$/, "");
  return [error ? `${words.failed}: ${error}` : words.failed, ...(snap.notice ? [noticeText(snap.notice, locale)] : [])].join(". ");
}

export function CallFailure({ note }: { note: CallNote }) {
  const { locale } = useI18n();
  return (
    <p role="alert" className="flex items-start gap-2 text-xs text-ink-secondary">
      <span className="min-w-0 flex-1 break-words">
        {note.sendId && note.notice ? noticeText(note.notice, locale) : failedText(note, locale)}
        {note.error === MIC_BLOCKED && window.ogb?.permOpenSettings && (
          <button type="button" onClick={() => void window.ogb?.permOpenSettings("mic")} className="ml-2 font-medium text-accent hover:underline">{WORDS[locale].openSettings}</button>
        )}
      </span>
      <DismissButton onClick={() => dismissCallNote(note)} />
    </p>
  );
}

// The browser refuses keepalive requests that hold over 64 KB together, each until its answer is read.
let underWay = 0;

export async function post(path: string, body: object): Promise<Posted> {
  const text = JSON.stringify(/\/call\/(token|openai)$/.test(path) ? { ...body, ended: lastCall() } : body);
  // A call's last words also go out as the page goes away. They bring the lines of every save before them, so only a save with the call's length is one.
  const last = !("sdp" in body) && (!path.endsWith("/call/lines") || ("ms" in body && body.ms !== undefined));
  const bytes = last || text.length * 3 > JSON_BODY_BYTES ? new TextEncoder().encode(text).length : 0;
  if (bytes > JSON_BODY_BYTES) {
    // Even one line can push a long order over the limit. Save its words before sending it once.
    if ("said" in body && body.said && typeof body.said === "object") {
      const saved = await post(path.replace(/\/(?:messages|call\/end)$/, "/call/lines"), {
        ...("threadId" in body && { threadId: body.threadId }), ...body.said,
      });
      return saved.status >= 400 ? saved : post(path, { ...body, said: undefined });
    }
    if ("lines" in body && Array.isArray(body.lines) && body.lines.length > 1) {
      const cut = Math.floor(body.lines.length / 2);
      const saved = await post(path, { ...body, lines: body.lines.slice(0, cut), ms: undefined });
      return saved.status >= 400 ? saved : post(path, { ...body, lines: body.lines.slice(cut) });
    }
  }
  const keepalive = last && underWay + bytes <= 64 * 1024;
  if (keepalive) underWay += bytes;
  try {
    const res = await fetchResponse(path, { method: "POST", headers: { "content-type": "application/json" }, body: text, keepalive });
    return { status: res.status, data: ((await responseBody(res)) ?? {}) as Record<string, any> };
  } finally {
    if (keepalive) underWay -= bytes;
  }
}

function seenPrivacy(key = PRIVACY_SEEN): boolean {
  try {
    return Boolean(localStorage.getItem(key));
  } catch {
    return false;
  }
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Shared controls for calls, including the optional voice trial. */
type CallHandle = Pick<LiveCall, "subscribe" | "state" | "resume" | "mute" | "end"> & Partial<Pick<LiveCall, "answer" | "answerPost">> & { interrupt?: () => void };
export type Live = { call: CallHandle; level: (mic: boolean) => number; trial?: true };
const OpenAILiveSession = lazyView(() => import("./OpenAILiveSession").then((m) => ({ default: m.OpenAILiveSession })));
const SameBotSession = lazyView(() => import("./SameBotSession").then((m) => ({ default: m.SameBotSession })));

// The box controls live in the composer, which remounts on a task switch; the call must not.
const lives = new Map<string, Live>();
const temporarilyUnmuted = new WeakSet<object>();
const watchers = new Set<() => void>();

export function publish(botId: string, live: Live | undefined) {
  if (live) lives.set(botId, live);
  else lives.delete(botId);
  for (const fn of [...watchers]) fn();
}

function watch(fn: () => void) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

export function useLive(botId: string): Live | undefined {
  return useSyncExternalStore(watch, () => lives.get(botId), () => undefined);
}

// Time, not decoration: it runs under reduced motion too.
function TimeLeft({ expiresAt }: { expiresAt: number }) {
  const [elapsed] = useState(() => Math.max(0, ORDER_EXPIRY_MS - (expiresAt - Date.now())));
  return (
    <div
      data-live-call-time-left
      data-progress
      className="h-0.5 origin-left bg-accent/60"
      style={{ animation: `call-time-left ${ORDER_EXPIRY_MS}ms linear -${elapsed}ms forwards` }}
    />
  );
}

/** Owns the live call above every view, so switching chats or opening a room never ends it. */
export function LiveCallHost({ active, bot }: { active: ActiveCall; bot: Bot }) {
  if (active.openaiTrial) return <OpenAILiveSession active={active} bot={bot} />;
  return active.answer === "bot" ? <SameBotSession active={active} bot={bot} /> : <Session active={active} bot={bot} />;
}

export function callPost(active: ActiveCall): typeof post {
  return async (path, body) => {
    if (!path.includes("/call/")) return post(path, body);
    const result = await post(path, { ...body, threadId: active.bot.threadId });
    if (result.data.taken) endTaken(active);
    else if ([403, 404, 412].includes(result.status)) revokeCall(active);
    return result;
  };
}

/** A pick of who answers made during the call moves it to the other session once nothing is in flight; the true ref tells the unmount to leave the call up. */
export function useAnswerSwitch(active: ActiveCall, call: { idle(): boolean }, audio: CallAudio, snap: CallState): RefObject<boolean> {
  const { state } = useStore();
  const want = active.room ? "gemini" : state.config?.liveCall?.answer ?? "gemini";
  // A call the bot rang answers on Gemini voice whatever the setting; only a pick made during the call moves it.
  const [placed] = useState(want);
  const picked = useRef(false);
  const moved = useRef(false);
  useEffect(() => {
    picked.current ||= want !== placed;
    if (moved.current || !picked.current || want === (active.answer ?? "gemini") || !call.idle()) return;
    if (!switchAnswer(active, want, { audio, muted: snap.muted || temporarilyUnmuted.has(call) })) return;
    moved.current = true;
    audio.handOver();
  }, [active, audio, call, placed, snap, want]);
  return moved;
}

export function useCallEnd(active: ActiveCall, call: Owner, snap: CallState) {
  useLayoutEffect(() => claimCall(active, call), [active, call]);
  const owner = useOnCall();
  const owned = useRef(false);
  const onEnd = useCallback(() => dropCall(active), [active]);
  // The first render still reads the call it replaces as owner; only a later switch hangs this one up.
  useEffect(() => {
    if (owner === active.botId) owned.current = true;
    const replaced = owned.current && owner !== null && owner !== active.botId;
    if (!replaced && snap.status !== "failed" && snap.status !== "ended") return;
    endCall(active.botId);
    dropCall(active, snap.status === "failed" ? snap : undefined);
  }, [active, owner, snap]);
  return onEnd;
}

export function useCallEntry(botId: string) {
  const { state } = useStore();
  const configured = Boolean(state.config?.gemini?.configured);
  const listed = state.bots.some((bot) => bot.id === botId);
  // A bot may still be loading on entry. Once listed, it must still be there after key setup.
  const known = useRef(false);
  known.current ||= listed;
  const entry = useRef({ configured, allowed: true });
  entry.current = { configured, allowed: Boolean(state.config?.features?.voiceCalls) && (!known.current || listed) };
  return entry;
}

function Session({ active, bot }: { active: ActiveCall; bot: Bot }) {
  const { locale } = useI18n();
  const { state } = useStore();
  const entry = useCallEntry(bot.id);
  const [live] = useState(() => {
    const audio = active.handoff?.audio ?? new CallAudio(active.sound);
    const call = new LiveCall({
      entry,
      botId: bot.id,
      botName: bot.name,
      device: matchMedia("(pointer: coarse)").matches ? "phone" : "desktop",
      engine: () => new GeminiLive(),
      audio,
      gate: new SileroGate(),
      post: callPost(active),
      opener: active.opener,
      ring: active.ring,
      prefs: bot.call,
      room: active.room && { id: active.room.id, kind: active.room.kind },
      tookOver: active.tookOver,
    });
    if (active.handoff?.muted || active.muted) call.mute(true);
    return { call, audio, level: (mic: boolean) => audio.level(mic) };
  });
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  const moved = useAnswerSwitch(active, call, live.audio, snap);
  const onEnd = useCallEnd(active, call, snap);
  const mounted = useRef(false);
  const kicked = useRef(false);
  const { configured } = entry.current;
  const [fresh, setFresh] = useState(() => !active.handoff && !seenIntro());
  // A key saved mid-call shows the intro too, so the call never goes live unseen.
  const intro = (fresh && configured && !state.config?.gemini?.introSeen) || (snap.status === "needsKey" && configured);
  const introShown = usePresence(intro);
  const messages = visibleMessages(bot);

  useEffect(() => {
    if (intro) return;
    publish(bot.id, live);
    return () => publish(bot.id, undefined);
  }, [bot.id, intro, live]);

  useEffect(() => {
    if (!state.config || kicked.current) return;
    kicked.current = true;
    if (!intro) void call.start();
  }, [call, intro, state.config]);

  useEffect(() => {
    mounted.current = true;
    startCall(bot.id);
    const onVisible = () => call.hidden(document.hidden);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted.current = false;
      document.removeEventListener("visibilitychange", onVisible);
      // StrictMode remounts at once; only a real unmount hangs up.
      queueMicrotask(() => {
        if (mounted.current) return;
        call.end();
        if (moved.current) return;
        endCall(bot.id);
        onEnd();
      });
    };
  }, [bot.id, call, moved, onEnd]);

  useEffect(() => {
    call.observe({ busy: Boolean(bot.busy), messages, threadId: bot.threadId, needs: firstNeed(messages, locale === "en" ? undefined : translate(locale, "ask.asks", { name: bot.name })) });
  }, [bot.busy, bot.name, bot.threadId, call, locale, messages]);

  useEffect(() => onQueueCancelled((sendIds) => call.dequeued(sendIds)), [call]);

  const picks = bot.call;
  const volume = useCallVolume();
  useEffect(() => call.retune(picks ?? {}, volume), [call, picks?.voice, picks?.speed, picks?.style, picks?.language, volume]);

  return (
    <>
      {active.room?.kind === "host" && <HostRoomFeed call={call} roomId={active.room.id} />}
      {active.room?.kind === "joined" && <JoinedRoomFeed call={call} roomId={active.room.id} />}
      {introShown.mounted && <CallIntro closing={introShown.closing} onStart={() => { setFresh(false); void call.start(); }} onLater={() => onEnd()} />}
    </>
  );
}

// The room a call was placed from keeps reaching the voice whatever screen is open.
function useRoomFeed(call: LiveCall, lines: readonly RoomLine[] | undefined) {
  useEffect(() => {
    if (lines) call.observeRoom(lines);
  }, [call, lines]);
}

function HostRoomFeed({ call, roomId }: { call: LiveCall; roomId: string }) {
  const { state } = useStore();
  const group = state.groups.find((candidate) => isTeamRoom(candidate) && candidate.hosted.roomId === roomId);
  const messages = group?.messages;
  const teamBots = group && roomTeamBots(group);
  useRoomFeed(call, useMemo(() => messages && hostLines(messages, teamBots), [messages, teamBots]));
  return null;
}

function JoinedRoomFeed({ call, roomId }: { call: LiveCall; roomId: string }) {
  const room = useJoinedRoom(roomId);
  useLayoutEffect(() => {
    if (room !== undefined && room?.status !== "joined") call.revoke();
  }, [call, room]);
  useRoomFeed(call, useMemo(() => room ? joinedLines(room.entries, [...(room.state?.bots ?? []), ...(room.state?.teamBots ?? [])], room.me.id) : undefined, [room]));
  return null;
}

const TARGET = cn(CARD_BUTTON, "inline-flex min-h-9 items-center justify-center px-4 text-sm font-medium max-md:min-h-12 max-md:flex-1");

export function OrderCard({ bot, live, narrow = false }: { bot: Bot; live: Live; narrow?: boolean }) {
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  if (live.trial) return null;
  const answer = (yes: boolean) => call.answer?.(yes);
  return (
    <div data-live-call-order className="mb-2 overflow-hidden rounded-2xl border border-hairline/50 bg-card shadow-sm">
      {snap.pending && <TimeLeft key={snap.pending.expiresAt} expiresAt={snap.pending.expiresAt} />}
      <div className={cn("flex items-center gap-2 p-3", narrow ? "flex-wrap" : "max-md:flex-wrap")}>
        <div className={cn("min-w-0 flex-1 text-sm text-ink", narrow ? "basis-full" : "max-md:basis-full")}>
          <p>{words.send.replace("{bot}", () => bot.name)}</p>
          <p className="font-medium break-words">{snap.pending?.order}</p>
        </div>
        <button type="button" onClick={() => void answer(true)} className={cn(TARGET, "bg-accent text-accent-ink", narrow && "flex-1")}>{words.yes}</button>
        <button type="button" onClick={() => void answer(false)} className={cn(TARGET, "bg-control text-ink", narrow && "flex-1")}>{words.no}</button>
      </div>
    </div>
  );
}

function PostCard({ live, room }: { live: Live; room: string }) {
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  return (
    <div data-live-call-post className="mb-2 rounded-2xl border border-hairline/50 bg-card p-3 shadow-sm">
      <div className="flex items-center gap-2 max-md:flex-wrap">
        <div className="min-w-0 flex-1 text-sm text-ink max-md:basis-full">
          <p>{words.postRoom.replace("{room}", () => room)}</p>
          <p className="font-medium whitespace-pre-wrap break-words">{snap.postOffer?.text}</p>
          {snap.postFailed && <p role="alert" className="mt-1 text-xs text-danger">{words.postFailed}</p>}
        </div>
        <button type="button" disabled={snap.posting} onClick={() => void call.answerPost?.(true)} className={cn(TARGET, "bg-accent text-accent-ink disabled:opacity-40")}>{words.yes}</button>
        <button type="button" disabled={snap.posting} onClick={() => void call.answerPost?.(false)} className={cn(TARGET, "bg-control text-ink disabled:opacity-40")}>{words.no}</button>
      </div>
    </div>
  );
}

export function ResumeButton({ live }: { live: Live }) {
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  return (
    <button type="button" data-live-call-resume onClick={() => live.call.resume()} className="px-1 pb-1.5 text-left text-xs font-medium text-accent hover:underline max-md:min-h-10">
      {words.paused}
    </button>
  );
}

/** The phone would not play the voice: one tap in the call row lets it. */
export function SoundPill({ bot, live }: { bot: Bot; live: Live }) {
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  return (
    <button type="button" data-live-call-sound onClick={() => live.call.resume()} className={cn(CARD_BUTTON, "flex h-8 min-w-0 shrink items-center gap-1.5 pl-2.5 pr-3 text-[13px] font-medium max-md:h-10", PRIMARY_BUTTON)}>
      <Volume2 size={16} aria-hidden className="shrink-0 animate-pulse motion-reduce:animate-none" />
      <span className="min-w-0 truncate">{words.noSound.replace("{bot}", () => bot.name)}</span>
    </button>
  );
}

/** The call's notes and order card in its own chat or the team room it was placed from. */
export function LiveCallBar({ bot, failure }: { bot: Bot; failure?: CallNote }) {
  const live = useLive(bot.id);
  if (failure) return <div className="px-6 pb-2 max-md:px-4"><CallFailure note={failure} /></div>;
  return live ? <Bar bot={bot} live={live} /> : null;
}

function Bar({ bot, live }: { bot: Bot; live: Live }) {
  useEffect(() => {
    const { call } = live;
    const press = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isPushToTalkPress(event)) return;
      const { muted, status } = call.state();
      if (!muted || status !== "listening") return;
      event.preventDefault();
      temporarilyUnmuted.add(call);
      call.mute(false);
    };
    const finish = () => {
      if (temporarilyUnmuted.delete(call) && !call.state().muted) call.mute(true);
    };
    const release = (event: KeyboardEvent) => {
      if (!temporarilyUnmuted.has(call) || (event.ctrlKey && event.altKey)) return;
      event.preventDefault();
      finish();
    };
    window.addEventListener("keydown", press);
    window.addEventListener("keyup", release);
    window.addEventListener("blur", finish);
    return () => {
      window.removeEventListener("keydown", press);
      window.removeEventListener("keyup", release);
      window.removeEventListener("blur", finish);
      finish();
    };
  }, [live]);
  const dispatch = useStoreDispatch();
  const active = useActiveCall();
  const room = active?.room;
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  const snap = useSyncExternalStore(live.call.subscribe, live.call.state, live.call.state);
  const [privacy] = useState(() => !seenPrivacy());
  const [roomPrivacy] = useState(() => Boolean(room) && !seenPrivacy(ROOM_PRIVACY_SEEN));
  const note = snap.status === "needsKey" ? words.needsKey : snap.notice ? noticeText(snap.notice, locale) :
    live.trial ? (locale === "ko" ? "OpenAI 음성 통화" : "OpenAI voice") :
    privacy ? words.privacy : "";

  // Marked once shown, not at mount: a restarted render would hide it before anyone saw it.
  useEffect(() => {
    if (note !== words.privacy) return;
    try {
      localStorage.setItem(PRIVACY_SEEN, "1");
    } catch {
      // shown again next time
    }
  }, [note, words.privacy]);

  useEffect(() => {
    if (!roomPrivacy) return;
    try {
      localStorage.setItem(ROOM_PRIVACY_SEEN, "1");
    } catch {
      // shown again next time
    }
  }, [roomPrivacy]);

  return (
    <div data-live-call={snap.status} className="px-5 max-md:px-3">
      {roomPrivacy && <p data-live-call-room-privacy className="px-1 pb-2 text-xs text-ink-secondary">{words.roomPrivacy}</p>}
      <Fold open={Boolean(snap.postOffer)} soft keep>
        <PostCard live={live} room={room?.name ?? ""} />
      </Fold>
      <Fold open={Boolean(snap.pending)} soft keep>
        <OrderCard bot={bot} live={live} />
      </Fold>
      {snap.status === "paused" && !snap.noSound && <ResumeButton live={live} />}
      <TookOver why={active?.tookOver} />
      {note && (
        <p data-live-call-notice={snap.notice?.kind} role={snap.notice ? "status" : undefined} className="px-1 pb-2 text-xs text-ink-secondary">
          {room && snap.status === "needsKey"
            ? <button type="button" onClick={() => dispatch({ type: "select", id: bot.id })} className="text-left text-accent hover:underline">{words.keyChat.replace("{bot}", () => bot.name)}</button>
            : note}
        </p>
      )}
    </div>
  );
}
