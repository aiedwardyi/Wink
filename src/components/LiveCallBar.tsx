import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { Volume2 } from "lucide-react";

import { useStore, useStoreDispatch, visibleMessages, type Bot } from "@/state/store";
import { useJoinedRoom } from "@/lib/joined-rooms";
import { hostLines, isTeamRoom, joinedLines, roomTeamBots, type RoomLine } from "@/lib/team-rooms";
import { fetchResponse, responseBody } from "@/lib/api-request";
import { endCall, startCall, useOnCall } from "@/lib/call";
import { isPushToTalkPress } from "@/lib/push-to-talk";
import { lazyView } from "@/lib/stale-build";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { cn } from "@/lib/cn";
import { useI18n, type LocaleId } from "@/lib/i18n";
import { dismissCallNote, dropCall, onQueueCancelled, switchAnswer, useActiveCall, type ActiveCall, type CallNote } from "@/lib/live-call/active";
import { CallAudio } from "@/lib/live-call/audio";
import { LiveCall, MIC_BLOCKED, MIC_BUSY, MIC_MISSING, VOICE_OUT, type CallState, type CallStatus, type Posted } from "@/lib/live-call/controller";
import { GeminiLive } from "@/lib/live-call/gemini";
import { SileroGate } from "@/lib/live-call/speech-gate";
import { useCallVolume } from "@/lib/live-call/volume";
import { usePresence } from "@/lib/use-presence";
import { firstNeed } from "../../shared/call-status";
import { ORDER_EXPIRY_MS } from "../../shared/live-call";
import { CallIntro, seenIntro } from "./CallIntro";
import { DismissButton } from "./DismissButton";
import { Fold } from "./Fold";

const PRIVACY_SEEN = "wink.liveCall.privacyNote";
const ROOM_PRIVACY_SEEN = "wink.liveCall.roomPrivacyNote";

export const WORDS: Record<LocaleId, Record<CallStatus | "send" | "yes" | "no" | "notSent" | "noReply" | "mute" | "unmute" | "end" | "noSound" | "privacy" | "captions" | "you" | "micBlocked" | "micMissing" | "micBusy" | "voiceOut" | "openSettings" | "openCall" | "micSilent" | "soundInput" | "roomPrivacy" | "postRoom" | "postFailed" | "keyChat", string>> = {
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

export function noticeText(notice: NonNullable<CallState["notice"]>, locale: LocaleId): string {
  const words = WORDS[locale] ?? WORDS.en;
  const why = notice.why && (REASONS[locale]?.[notice.why] ?? (locale === "en" ? notice.why : ""));
  return `${words[notice.kind]}: ${notice.text}${why ? ` (${why})` : ""}`;
}

/** "Call failed: X. Not sent: Y"; a server error may bring its own period. */
export function failedText(snap: Pick<CallState, "error" | "notice">, locale: LocaleId): string {
  const words = WORDS[locale] ?? WORDS.en;
  if (snap.error === MIC_MISSING) return words.micMissing;
  if (snap.error === MIC_BUSY) return words.micBusy;
  if (snap.error === MIC_BLOCKED) return words.micBlocked;
  if (snap.error === VOICE_OUT) return words.voiceOut;
  const error = snap.error?.endsWith(".") ? snap.error.slice(0, -1) : snap.error;
  return [error ? `${words.failed}: ${error}` : words.failed, ...(snap.notice ? [noticeText(snap.notice, locale)] : [])].join(". ");
}

export function CallFailure({ note }: { note: CallNote }) {
  const { locale } = useI18n();
  return (
    <p role="alert" className="flex items-start gap-2 text-xs text-ink-secondary">
      <span className="min-w-0 flex-1 break-words">
        {failedText(note, locale)}
        {note.error === MIC_BLOCKED && window.ogb?.permOpenSettings && (
          <button type="button" onClick={() => void window.ogb?.permOpenSettings("mic")} className="ml-2 font-medium text-accent hover:underline">{WORDS[locale].openSettings}</button>
        )}
      </span>
      <DismissButton onClick={dismissCallNote} />
    </p>
  );
}

export async function post(path: string, body: object): Promise<Posted> {
  const res = await fetchResponse(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: ((await responseBody(res)) ?? {}) as Record<string, any> };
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

/** What the call's bar, box and widget drive: a same-bot call has no orders or room posts, and only it can be stopped mid-reply. */
type CallHandle = Pick<LiveCall, "subscribe" | "state" | "resume" | "mute" | "end"> & Partial<Pick<LiveCall, "answer" | "answerPost">> & { interrupt?: () => void };
export type Live = { call: CallHandle; level: (mic: boolean) => number };
const SameBotSession = lazyView(() => import("./SameBotSession").then((m) => ({ default: m.SameBotSession })));

// The box controls live in the composer, which remounts on a task switch; the call must not.
const lives = new Map<string, Live>();
// A press overrides mute for this session, not the one that takes over.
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
export function LiveCallHost() {
  const active = useActiveCall();
  const { state } = useStore();
  const bot = active && (state.bots.find((candidate) => candidate.id === active.botId) ?? active.bot);
  if (!active || !bot) return null;
  return active.answer === "bot" ? <Suspense fallback={null}><SameBotSession key={active.id} active={active} bot={bot} /></Suspense> : <Session key={active.id} active={active} bot={bot} />;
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

export function useCallEnd(active: ActiveCall, snap: CallState) {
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

function Session({ active, bot }: { active: ActiveCall; bot: Bot }) {
  const { state } = useStore();
  const [live] = useState(() => {
    const audio = active.handoff?.audio ?? new CallAudio(active.sound);
    const call = new LiveCall({
      botId: bot.id,
      botName: bot.name,
      device: matchMedia("(pointer: coarse)").matches ? "phone" : "desktop",
      engine: () => new GeminiLive(),
      audio,
      gate: new SileroGate(),
      post,
      opener: active.opener,
      prefs: bot.call,
      room: active.room && { id: active.room.id, kind: active.room.kind },
    });
    if (active.handoff?.muted) call.mute(true);
    return { call, audio, level: (mic: boolean) => audio.level(mic) };
  });
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  const moved = useAnswerSwitch(active, call, live.audio, snap);
  const onEnd = useCallEnd(active, snap);
  const mounted = useRef(false);
  const kicked = useRef(false);
  const configured = Boolean(state.config?.gemini?.configured);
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
    call.observe({ busy: Boolean(bot.busy), messages, threadId: bot.threadId, needs: firstNeed(messages) });
  }, [bot.busy, bot.threadId, call, messages]);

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
  useRoomFeed(call, useMemo(() => room ? joinedLines(room.entries, [...(room.state?.bots ?? []), ...(room.state?.teamBots ?? [])], room.me.id) : undefined, [room]));
  return null;
}

const TARGET = "inline-flex min-h-9 items-center justify-center rounded-full px-4 text-sm font-medium max-md:min-h-12 max-md:flex-1";

export function OrderCard({ bot, live, narrow = false }: { bot: Bot; live: Live; narrow?: boolean }) {
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  const { call } = live;
  const snap = useSyncExternalStore(call.subscribe, call.state, call.state);
  return (
    <div data-live-call-order className="mb-2 overflow-hidden rounded-2xl border border-hairline/50 bg-card shadow-sm">
      {snap.pending && <TimeLeft key={snap.pending.expiresAt} expiresAt={snap.pending.expiresAt} />}
      <div className={cn("flex items-center gap-2 p-3", narrow ? "flex-wrap" : "max-md:flex-wrap")}>
        <div className={cn("min-w-0 flex-1 text-sm text-ink", narrow ? "basis-full" : "max-md:basis-full")}>
          <p>{words.send.replace("{bot}", () => bot.name)}</p>
          <p className="font-medium break-words">{snap.pending?.order}</p>
        </div>
        <button type="button" onClick={() => void call.answer?.(true)} className={cn(TARGET, "bg-accent text-accent-ink", narrow && "flex-1")}>{words.yes}</button>
        <button type="button" onClick={() => void call.answer?.(false)} className={cn(TARGET, "bg-control text-ink", narrow && "flex-1")}>{words.no}</button>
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
    <button type="button" data-live-call-sound onClick={() => live.call.resume()} className={cn("flex h-8 min-w-0 shrink items-center gap-1.5 rounded-full pl-2.5 pr-3 text-[13px] font-medium max-md:h-10", PRIMARY_BUTTON)}>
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
    let held = false, muted = false;
    let source: Window | null = null;
    const press = (event: KeyboardEvent) => {
      if (held || event.defaultPrevented || !isPushToTalkPress(event) || call.state().status !== "listening") return;
      event.preventDefault();
      held = true;
      muted = call.state().muted;
      // Forwarded key events target the iframe. Its window, not the host,
      // gets blur if another app takes focus while the editor is active.
      source = event.target instanceof HTMLIFrameElement ? event.target.contentWindow : null;
      source?.addEventListener("blur", finish);
      if (muted) {
        temporarilyUnmuted.add(call);
        call.mute(false);
      }
    };
    const finish = () => {
      if (!held) return;
      held = false;
      source?.removeEventListener("blur", finish);
      source = null;
      temporarilyUnmuted.delete(call);
      if (call.state().muted) return;
      // Both voices close the current audio stream on mute. Leave hands-free
      // listening enabled if that was how the call started the hold.
      call.mute(true);
      if (!muted) call.mute(false);
    };
    const release = (event: KeyboardEvent) => {
      if (!held || (event.ctrlKey && event.altKey)) return;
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
  const room = useActiveCall()?.room;
  const { locale } = useI18n();
  const words = WORDS[locale] ?? WORDS.en;
  const snap = useSyncExternalStore(live.call.subscribe, live.call.state, live.call.state);
  const [privacy] = useState(() => !seenPrivacy());
  const [roomPrivacy] = useState(() => Boolean(room) && !seenPrivacy(ROOM_PRIVACY_SEEN));
  const note = snap.status === "needsKey" ? words.needsKey : snap.notice ? noticeText(snap.notice, locale) : privacy ? words.privacy : "";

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
