import { z } from "zod";
import { OPENAI_SEND_PREFIX, VOICE_REFUSALS, isVoiceLine, voiceAnswerContent, type CallLine, type VoiceAnswer, type VoiceOutcome, type VoiceRefusal } from "../../../shared/live-call";
import { answersQuestion, askStates, isAskUserCard, isOpenRequest, isSentByPerson } from "../../../shared/open-question";
import { isShownMessage } from "@/lib/shown-message";
import type { Message } from "@/state/store-types";
import type { RingOpening } from "../../../shared/ring-ask";
import { fetchResponse } from "../api-request";
import { bareYes } from "./consent";
import { callVolume } from "./volume";
import { CLOSE_MS, CLOSE_WAIT_MS, MIC_ERRORS, notice, reached, told, type CallState, type Posted } from "./controller";
import { EarlySpeech } from "./openai-early";
import { spokenPieces } from "./openai-spoken";
import { PAUSE_MS, VoiceTranscript, bareAnswer, liveEvent } from "./openai-transcript";
import { sendPlain, type PlainMessage } from "./quick";
import { lastWord, micOpens } from "./start-ends";

type Said = { threadId: string; callId: string; recordOnly: true; lines: CallLine[]; ms?: number };
export type VoicePost = { threadId: string; sdp: string; callId: string; opener?: string; locale?: string; spoken?: boolean } | PlainMessage |
  Said | (PlainMessage & { said: Said }) |
  { threadId: string; sendId: string; text: string; call: { id: string; order: true } };
type Update = { delegation_id: string | null; content: string };
const answerSchema = z.object({ sdp: z.string().min(1) });
const refusedSchema = z.object({ why: z.enum(VOICE_REFUSALS) });
type Setup = {
  botId: string;
  threadId: string;
  sound: { ctx: AudioContext; voice: HTMLAudioElement };
  post: (path: string, body: VoicePost) => Promise<Posted>;
  delivery?: (sendId: string, notice: CallState["notice"]) => void;
  korean?: boolean;
  ring?: RingOpening;
  /** Hands a call that never got going to the other voice. False keeps it here, failed. */
  fallBack?: (muted: boolean, why: VoiceRefusal) => boolean;
  /** Has the server end this call at OpenAI, or only forget it when it is already `closed`. Must also get through while the page closes. */
  hangUp?: (callId: string, closed?: boolean) => void;
  /** The start's record, once per call, as the call ends. Must also get through while the page closes. */
  record?: (callId: string, stats: { ms?: number; start: OpenAIStart }, hungUp: boolean) => void;
  /** The chat's latest rows, for an answer whose rows a lost connection kept away. */
  rows?: () => Promise<readonly Message[] | undefined>;
};

const START_STEPS = ["mic", "offer", "answer", "event", "sound"] as const;
type StartStep = (typeof START_STEPS)[number];
/** When each start step happened, ms from the tap. `reached`: the last one of a start that never got to the sound. */
export type OpenAIStart = { [step in `${StartStep}Ms`]?: number } & { reached?: "tap" | StartStep };

type RequestTurn = { id: string; from: number; through: number; at: number; readyAt?: number; told?: true; held?: boolean };
/** Without an id it was said in the call before this one, on another device. */
type Submitted = { id: string | null; order: string; received?: boolean; settled?: boolean; quiet?: boolean; notice?: CallState["notice"]; proof?: VoiceAnswer; moving?: boolean; fetched?: boolean };
type Timer = ReturnType<typeof setTimeout>;
const SETTLE_MS = 800;
const CONNECT_MS = 30_000;
// In the real calls a word arrived at most 1.84 s after it was said.
const ARRIVE_MS = 1_900;
// Sound that has brought no word for this long is not speech.
const NOISE_MS = 2_500;
// The same loudness that counts as speech in the other calls.
const LOUD = 0.03;
const NOT_PASSED = "That was not passed on. Say you did not pass it on, or ask the caller to say it again. Never say it was sent.";
const TAKEN_BACK = "The caller took that back before it was sent. Nothing was sent.";
const WITH_BOT = "The earlier request was already passed on and is not cancelled. The caller can press Stop in the chat.";
const SENT_BEFORE = "Those words were already passed on with the request before.";
const PASSED_ON = "The request was passed on. Say only one short line such as 'On it.' in the caller's language. The outcome is unknown.";
const LEFT_OUT = "The code and tables of this answer are in the chat. Say only that.";
/** A call nobody uses ends by itself after this long. */
export const QUIET_MS = 10 * 60_000;
// Never the text of a card, an error or the chat. English, then Korean.
const NOTICES = {
  chat: ["There is a reply in the selected chat. Do not describe its contents or assume success.", "답은 채팅에 있어요."],
  question: ["I have a question for you on the screen.", "화면에 질문을 하나 띄워 뒀어요."],
  failed: ["That did not work. The chat says why.", "잘 안 됐어요. 이유는 채팅에 있어요."],
  stopped: ["That request was stopped.", "그 요청은 중단됐어요."],
  limit: ["My AI's limit is reached. The chat says when it goes on.", "제 AI 사용 한도가 다 찼어요. 언제 다시 되는지는 채팅에 있어요."],
  cancelled: ["That request was cancelled before it ran.", "그 요청은 시작하기 전에 취소됐어요."],
} as const;

async function hashed(sendId: string, parts: readonly string[]) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(voiceAnswerContent(sendId, parts)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

/** The first text after a request joined a running turn. Only the server saw when the bot read the request. */
async function joinedText(messages: readonly Message[], { questionId, sendId, turnId, answerIds, answerHash }: VoiceAnswer) {
  const ask = messages.find(row => row.id === questionId);
  const row = messages.find(({ id }) => id === answerIds[0]);
  if (!ask || !row) return null;
  if (ask.sendId !== sendId || !ask.call?.order || !isSentByPerson(ask) || row.role !== "bot" || row.kind !== "text" ||
      row.replyTurnId !== turnId || row.stopped || !isShownMessage(row) || !row.text?.trim()) return;
  if (await hashed(sendId, [row.text]) === answerHash) return row.text;
}

async function answerText(messages: readonly Message[], proof: VoiceAnswer, order: string) {
  if (proof.joined) return joinedText(messages, proof);
  const { questionId, callId, sendId, turnId, answerIds, answerHash, answerFrom = 0 } = proof;
  const source = proof.byTurn ? "answer" : "final_answer";
  if (!turnId || !answerHash || !Array.isArray(answerIds) || !answerIds.length) return;
  const missing = new Set(answerIds);
  if (missing.size !== answerIds.length) return;
  for (const row of messages) missing.delete(row.id);
  const index = messages.findIndex(row => row.id === questionId);
  const ask = messages[index];
  // Only missing rows can keep a proof pending.
  if (!ask || missing.size) return null;
  if (!isSentByPerson(ask) || ask.call?.id !== callId || !ask.call.order || ask.call.ask ||
      ask.sendId !== sendId || ask.text !== order || ask.placeholder || ask.queued || ask.steered || ask.quick ||
      ask.webhook || ask.comm || ask.replyToId || ask.roomEntryId || ask.turnLineId || ask.roomReplyId) return;
  const parts: string[] = [];
  for (const [i, row] of messages.entries()) {
    if (row !== ask && row.sendId === sendId) return;
    if (row.replyTurnId === turnId) {
      if (i <= index || row.comm || row.from || row.webhook || row.stopped) return;
      if (row.replySource === "final_answer" && isShownMessage(row) && row.id !== answerIds[parts.length]) return;
    }
    // The call's own lines are saved while the bot works.
    if (i <= index || parts.length === answerIds.length || isVoiceLine(row)) continue;
    if (row.parentId !== messages[i - 1]?.id || row.role === "user" || row.kind === "note" || row.kind === "routine.run" || row.comm?.wake) return;
    if (row.id !== answerIds[parts.length]) continue;
    if (row.role !== "bot" || row.kind !== "text" || row.replyTurnId !== turnId || row.replySource !== source ||
        !isShownMessage(row) || !row.text?.trim() || row.placeholder || row.queued || row.quick || row.call || row.replyToId ||
        row.author || row.roomEntryId || row.takenHome || row.turnLineId || row.roomReplyId) return;
    parts.push(row.text.slice(answerFrom));
  }
  if (parts.length !== answerIds.length) return;
  if (await hashed(sendId, parts) === answerHash) return parts.join("\n\n");
}

function gathered(peer: RTCPeerConnection, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const check = () => {
      if (!signal.aborted && peer.iceGatheringState !== "complete") return;
      peer.removeEventListener("icegatheringstatechange", check);
      signal.removeEventListener("abort", check);
      resolve();
    };
    if (peer.iceGatheringState === "complete" || signal.aborted) return resolve();
    signal.addEventListener("abort", check);
    peer.addEventListener("icegatheringstatechange", check);
  });
}

function meter(ctx: AudioContext, stream: MediaStream) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return () => {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.min(1, Math.sqrt(sum / samples.length) * 8);
  };
}

/** When the microphone last heard something as loud as speech. Reads far enough back for a poll to miss nothing. */
function listen(ctx: AudioContext, stream: MediaStream, first = false) {
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 32_768;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  let loudAt: number | undefined;
  return () => {
    // A phone can hold the sound back. Then nothing tells whether someone speaks.
    if (ctx.state === "suspended") return;
    analyser.getFloatTimeDomainData(samples);
    const last = first ? samples.findIndex(sample => Math.abs(sample) > LOUD) : samples.findLastIndex(sample => Math.abs(sample) > LOUD);
    if (last >= 0) loudAt = performance.now() - (samples.length - 1 - last) / ctx.sampleRate * 1000;
    return loudAt;
  };
}

export class OpenAICall {
  private readonly setup: Setup;
  private readonly path: string;
  readonly callId = "c-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  private readonly listeners = new Set<() => void>();
  private readonly closed = new AbortController();
  private readonly transcript = new VoiceTranscript();
  private readonly delegated = new Set<string>();
  private readonly submitted = new Map<string, Submitted>();
  /** Requests whose one outcome the voice has. */
  private readonly told = new Set<string>();
  /** Answered with the short line, so the end of the work is still to be told. */
  private readonly working = new Set<string>();
  private observation = 0;
  private snapshot: CallState = { status: "starting", muted: false };
  private started = false;
  private tapAt = 0;
  private readonly begin: OpenAIStart = {};
  private ready = false;
  /** When the session started, which is where its clock begins. */
  private zero = 0;
  /** When each open card was first in the chat. The voice may hear of it later. */
  private readonly cardsSeen = new Map<string, number>();
  private used = false;
  private rtc?: RTCPeerConnection;
  private events?: RTCDataChannel;
  private mic?: MediaStream;
  private remote?: { stream: MediaStream; track: MediaStreamTrack };
  private plays = 0;
  private input?: () => number;
  private output?: () => number;
  private turns: RequestTurn[] = [];
  private settling?: Timer;
  private sending?: Promise<void>;
  private handshake?: Timer;
  private partingTimer?: Timer;
  private requestAudio?: AudioBufferSourceNode;
  private askedLive = false;
  private firstSound?: () => number | undefined;
  private ringListening = false;
  private inHistory = false;
  private closing?: Timer;
  private hangUp = false;
  /** Words of a call that ended before it was open: still to be played into the line, or all out. */
  private held?: "waiting" | "played";
  private early?: EarlySpeech;
  private lastLoud?: () => number | undefined;
  private listening?: ReturnType<typeof setInterval>;
  private heardAt = 0;
  private lastWord?: { at: number; end: number };
  private endedAt = 0;
  private length?: number;
  private readonly spoken = new Map<string, string | null>();
  private chat?: { messages: readonly Message[]; busy: boolean };
  /** The request whose turn asked the question the caller was told about. `over`: that question is over, the turn may ask another. */
  private question?: { sendId: string; seen?: true; over?: boolean };
  /** The sound stays on after End for words still being played into the line. */
  private draining = false;
  /** Sentences about a request that wait for the tap a phone needs. */
  private unheard: [string | null, string][] = [];
  private outbox: CallLine[] = [];
  private keeping?: Timer;
  private recorded = false;
  private parting?: CallLine;
  private readonly gone = new AbortController();
  /** The server may hold this call open. */
  private offered = false;
  private noCall?: VoiceRefusal;
  private goodbye = false;
  private hushed = "";

  constructor(setup: Setup) {
    this.setup = setup;
    this.path = "/api/bots/" + encodeURIComponent(setup.botId);
  }

  state = () => this.snapshot;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  level = (mic: boolean) => (mic ? this.input : this.output)?.() ?? 0;

  private set(patch: Partial<CallState>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of this.listeners) fn();
  }

  private get ended() { return this.closed.signal.aborted; }
  private get released() { return this.gone.signal.aborted; }

  private reach(step: StartStep) { this.begin[`${step}Ms`] ??= Math.round(performance.now() - this.tapAt); }

  private watchRequest() {
    clearTimeout(this.handshake);
    this.handshake = setTimeout(() => {
      this.hearRequest();
      if (!this.setup.ring?.spoken || !this.ringListening || this.dropped()) this.fail();
    }, 4_000);
  }

  async start() {
    if (this.started || this.ended) return;
    this.started = true;
    this.tapAt = performance.now();
    if (this.setup.ring) {
      this.watchRequest();
      void this.playRequest(this.setup.ring).catch(() => {});
    }
    try {
      const stream = await micOpens(navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
      }).then((opened) => {
        if (this.ended) for (const track of opened.getTracks()) track.stop();
        return opened;
      }));
      if (this.ended) return;
      this.reach("mic");
      this.mic = stream;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("No audio track");
      track.enabled = !this.snapshot.muted;
      track.addEventListener("ended", () => this.fail());
      this.input = meter(this.setup.sound.ctx, stream);
      const rtc = this.rtc = new RTCPeerConnection();
      const events = this.events = rtc.createDataChannel("oai-events");
      events.onmessage = (event) => this.receive(event.data);
      events.onerror = () => this.fail();
      events.onclose = () => this.ended ? this.release() : this.fail();
      rtc.onconnectionstatechange = () => {
        if (rtc.connectionState === "failed" || rtc.connectionState === "closed") this.fail();
      };
      const { voice, ctx } = this.setup.sound;
      const { signal } = this.closed;
      for (const type of ["pause", "emptied", "ended", "error"]) {
        voice.addEventListener(type, () => {
          if (this.ready && this.remote && !voice.muted && this.dropped()) this.set({ noSound: true });
        }, { signal });
      }
      rtc.ontrack = (event) => {
        if (this.ended) return;
        const stream = event.streams[0] ?? new MediaStream([event.track]);
        const remote = this.remote = { stream, track: event.track };
        if (remote.track.readyState === "ended" || !stream.active) return this.fail();
        const lost = () => { if (this.remote === remote) this.fail(); };
        remote.track.addEventListener("ended", lost, { signal });
        stream.addEventListener("inactive", lost, { signal });
        voice.srcObject = stream;
        this.output = meter(ctx, stream);
        if (this.setup.ring && !this.setup.ring.spoken) this.firstSound = listen(ctx, stream, true);
        if (this.ready) void this.play();
      };
      this.early = EarlySpeech.hold(ctx, stream, rtc.addTrack(track, stream));
      if (!this.setup.ring) this.handshake = setTimeout(() => this.fail(), CONNECT_MS);
      const offer = await rtc.createOffer();
      if (this.released) return;
      await rtc.setLocalDescription(offer);
      await gathered(rtc, this.gone.signal);
      if (this.released) return;
      const sdp = rtc.localDescription?.sdp;
      if (!sdp) return this.fail();
      if (!this.ended) this.watchQuiet();
      this.reach("offer");
      this.offered = true;
      const { threadId, ring, korean } = this.setup;
      this.inHistory = ring?.spoken === true;
      const reply = await this.setup.post(this.path + "/call/openai", {
        threadId, sdp, callId: this.callId,
        ...(ring && { opener: ring.line, locale: korean ? "ko" : "en", spoken: this.inHistory }),
      });
      this.offered = reply.status === 200;
      // The end of the call may have overtaken the offer, so the server never heard it.
      if (this.released) return this.leaveServer();
      const answer = answerSchema.safeParse(reply.data);
      // Lost access or another chat ends the call. Any other refusal is OpenAI's.
      if (reply.status === 403 || reply.status === 409) this.used = true;
      this.noCall = refusedSchema.safeParse(reply.data).data?.why;
      // Without access the server takes no line either.
      if (this.held && reply.status === 403) return this.revoke();
      if (!this.offered || !answer.success) return this.fail();
      this.reach("answer");
      await rtc.setRemoteDescription({ type: "answer", sdp: answer.data.sdp });
    } catch (err) {
      this.fail(err instanceof Error ? MIC_ERRORS[err.name] : undefined);
    }
  }

  /** Compares clock times, so a hidden tab's slow timers end the call at most one tick late. */
  private watchQuiet() {
    let last = Date.now();
    let { caption } = this.snapshot;
    const off = this.subscribe(() => {
      if (this.snapshot.caption === caption) return;
      caption = this.snapshot.caption;
      last = Date.now();
    });
    const timer = setInterval(() => {
      const waiting = (this.working.size > 0 && this.chat?.busy && !this.asked) ||
        [...this.submitted.values()].some(job => (this.chat?.busy && !this.asked) || job.proof || job.moving);
      if (waiting || !this.ready) last = Date.now();
      else if (Date.now() - last >= QUIET_MS) this.endQuiet();
    }, 15_000);
    this.closed.signal.addEventListener("abort", () => { clearInterval(timer); off(); });
  }

  /** The turn that runs now waits for the caller's tap. The card of a turn that is over has a later request after it. */
  private get asked() {
    const last = this.chat?.messages.findLast(row => isOpenRequest(row) || (isSentByPerson(row) && !row.queued && !row.steered && !isVoiceLine(row)));
    return Boolean(last && isOpenRequest(last));
  }

  /** Ends the mark of an open question once its card is over or the caller wrote after it. */
  private followQuestion() {
    const { question, chat } = this;
    if (!question || !chat) return;
    const from = chat.messages.findLastIndex(row => row.sendId === question.sendId);
    if (from < 0 && (!question.seen || !chat.messages.length)) return;
    question.seen = true;
    // A list that starts below the request still holds its card. Without the card both left the chat.
    const rows = chat.messages.slice(from + 1);
    const last = rows.findLastIndex(row => row.kind === "options" && row.card);
    if (from >= 0 && last < 0) return;
    const wrote = last < 0 || rows.slice(last + 1).some(row => answersQuestion(row) && !row.queued);
    const states = askStates(rows);
    const open = !wrote && rows.some(row => isAskUserCard(row) ? states.get(row)?.state === "waiting" : row.kind === "options" && row.card && !row.card.answered && !row.card.dismissed);
    if (!open) {
      if (!question.over) this.transcript.questionOver(wrote);
      question.over = true;
      if (wrote) this.question = undefined;
    } else if (question.over) {
      question.over = false;
      this.questionUp();
    }
  }

  /** A question the caller can answer aloud is on the screen. A word that arrives now may still be from before it. */
  private questionUp() {
    const seen = this.cardsSeen.get(this.openCard?.id ?? "");
    this.transcript.answered("?", "open", this.place(seen ?? performance.now()));
  }

  /** The newest card since the caller's last message, while it waits. */
  private get openCard() {
    const last = this.chat?.messages.findLast(row => (isSentByPerson(row) && !isVoiceLine(row)) || (row.kind === "options" && row.card));
    return last?.card && !last.card.answered && !last.card.dismissed ? last : undefined;
  }

  /** Where a word said at that moment lies on the session clock. After a gap in the line that clock can be behind, which the last word shows. */
  private place(at: number) {
    const heard = this.lastWord ? this.lastWord.end + at - this.lastWord.at + ARRIVE_MS : Infinity;
    return Math.min(at - this.zero + (this.early?.left ?? 0), heard);
  }

  private endQuiet() {
    const minutes = QUIET_MS / 60_000;
    const text = this.setup.korean ? `${minutes}분 동안 조용해서 통화를 끝냈어요.` : `Ended after ${minutes} quiet minutes.`;
    this.parting = { who: "notice", text, at: Date.now(), quiet: true };
    this.end(true, false);
  }

  private dropped() {
    const voice = this.setup.sound.voice;
    return voice.paused || voice.ended || voice.error || voice.srcObject !== this.remote?.stream;
  }

  private async playRequest(ring: RingOpening) {
    if (!ring.id || ring.spoken) return;
    const { sound: { ctx }, threadId, korean } = this.setup;
    const res = await fetchResponse(this.path + "/call/ring", {
      method: "POST", signal: this.closed.signal,
      body: JSON.stringify({ id: ring.id, threadId, locale: korean ? "ko" : "en" }),
    });
    if (!res.ok || res.status === 204) return;
    const pcm = new Int16Array(await res.arrayBuffer());
    const first = pcm.findIndex(value => Math.abs(value) > 100);
    if (first < 0 || this.ended || this.askedLive || ring.spoken) return;
    const samples = pcm.subarray(first);
    const audio = ctx.createBuffer(1, samples.length, 24_000);
    const channel = audio.getChannelData(0);
    for (let i = 0; i < samples.length; i++) channel[i] = samples[i]! / 32_768;
    const source = ctx.createBufferSource();
    const volume = ctx.createGain();
    volume.gain.value = callVolume();
    volume.connect(ctx.destination);
    source.buffer = audio;
    source.connect(volume);
    source.onended = () => { this.requestAudio = undefined; };
    source.start();
    this.requestAudio = source;
    const started = () => {
      if (this.ended || ctx.state !== "running" || ring.spoken) return;
      ring.spoken = true;
      this.reach("sound");
      if (this.ringListening) this.openRequest(ring);
    };
    started();
    if (!ring.spoken) ctx.addEventListener("statechange", started, { signal: this.closed.signal });
  }

  private openRequest(ring: RingOpening) {
    if (!this.inHistory) this.update(null, "Opening question played by the app: " + ring.line);
    this.early?.open();
  }

  // A remote track and even a transcript can both arrive before the first sound.
  private hearRequest() {
    const { ring, sound } = this.setup;
    if (!ring || ring.spoken || !this.askedLive || this.dropped() || sound.voice.muted) return;
    const at = this.firstSound?.();
    if (at === undefined) return;
    ring.spoken = true;
    this.firstSound = undefined;
    this.early?.open();
    this.begin.soundMs = Math.max(0, Math.round(at - this.tapAt));
    clearTimeout(this.handshake);
  }

  private async play() {
    const voice = this.setup.sound.voice;
    const remote = this.remote;
    if (!this.ready || !remote || voice.muted || this.ended) return;
    if (remote.track.readyState === "ended" || !remote.stream.active) return this.fail();
    const { ring } = this.setup;
    if (ring && !this.ringListening) {
      this.ringListening = true;
      if (ring.spoken) this.openRequest(ring);
    }
    const run = ++this.plays;
    let played = false;
    try {
      if (voice.srcObject !== remote.stream || voice.error || voice.ended) voice.srcObject = remote.stream;
      await voice.play();
      played = !this.dropped();
    } catch {
      // A phone may require another tap.
    }
    if (this.ended || voice.muted || run !== this.plays) return;
    const noSound = played ? undefined : true;
    if (played && !ring) this.reach("sound");
    if (ring && (!played || ring.spoken || this.requestAudio)) clearTimeout(this.handshake);
    else if (ring && this.snapshot.noSound) this.watchRequest();
    if (played && ring && !this.requestAudio && !ring.spoken && !this.askedLive) {
      this.askedLive = true;
      this.send("session.commentary.append", { delegation_id: null, content: JSON.stringify({ answer: ring.line }) });
    }
    if (noSound !== this.snapshot.noSound) {
      this.set({ noSound });
      if (ring && noSound) globalThis.addEventListener?.("pointerdown", () => {
        if (this.snapshot.noSound) this.resume();
      }, { once: true, signal: this.closed.signal });
      if (!noSound) {
        this.sayUnheard();
        if (this.chat) void this.observe(this.chat.messages, this.chat.busy);
      }
    }
  }

  private send(type: string, payload?: Update) {
    if (!this.ready || this.ended || this.events?.readyState !== "open") return;
    const event_id = crypto.randomUUID();
    try {
      this.events.send(JSON.stringify({ type, event_id, ...payload }));
      return event_id;
    } catch {
      this.fail();
    }
  }

  private update(id: string | null, content: string, speak = false) {
    const audible = speak && !this.setup.sound.voice.muted && !this.snapshot.noSound;
    return this.send(audible ? "session.commentary.append" : "session.thinking.append", { delegation_id: id, content });
  }

  /** The verified answer, read out in order. */
  private speak(id: string | null, answer: string) {
    this.transcript.answered(answer);
    const { pieces, left } = spokenPieces(answer);
    for (const piece of pieces) {
      const event = this.update(id, JSON.stringify({ answer: piece }), true);
      if (event) this.spoken.set(event, id);
    }
    if (left) this.update(id, LEFT_OUT, true);
  }

  /** OpenAI turned one message down. The call goes on. */
  private refused(event: string) {
    const id = this.spoken.get(event);
    if (id === undefined) return;
    for (const [other, owner] of this.spoken) if (owner === id) this.spoken.delete(other);
    this.say(id, "chat");
  }

  private receive(raw: string) {
    let parsed;
    try { parsed = liveEvent.safeParse(JSON.parse(raw)); } catch { return; }
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.type === "session.closed") {
      this.goodbye = true;
      const started = this.ready && (!this.setup.ring || this.used);
      if (!this.ended) this.fail(started ? (this.setup.korean ? "OpenAI가 통화를 끝냈어요." : "OpenAI ended the call.") : undefined);
      this.release();
      return;
    }
    // After End the last words still land, and so does the handover that says they are for the bot.
    const last = event.type === "session.input_transcript.delta" || event.type === "session.delegation.created";
    if (this.ended && !(this.hangUp && last) && !(this.held && event.type !== "session.output_transcript.delta")) return;
    if (event.type === "session.error" || (event.type === "error" && !this.ready)) return this.fail();
    if (event.type === "error") {
      if (event.error?.client_event_id) this.refused(event.error.client_event_id);
      return;
    }
    if (event.type === "session.started" && !this.ready) {
      this.reach("event");
      if (!this.setup.ring) clearTimeout(this.handshake);
      this.ready = true;
      this.zero = performance.now();
      if (this.held) return this.playHeld();
      if (this.mic) this.lastLoud = listen(this.setup.sound.ctx, this.mic);
      this.listening = setInterval(() => {
        this.lastLoud?.();
        if (this.firstSound) this.hearRequest();
      }, 250);
      this.set({ status: "listening", startedAt: Date.now() });
      if (!this.setup.ring) this.early?.open();
      if (this.snapshot.muted) this.mute(true);
      void this.play();
      return;
    }
    if (!this.ready) return;
    if (!this.setup.ring || (this.remote && this.setup.ring.spoken)) this.used = true;
    if (event.type === "session.delegation.created") {
      const id = event.delegation.id;
      if (this.delegated.has(id)) return;
      this.delegated.add(id);
      this.update(id, "");
      if (this.released) return;
      const turn = this.transcript.begin(event.offset_ms, this.snapshot.muted);
      if (turn) {
        const at = performance.now();
        this.turns.push({ id, ...turn, at, readyAt: at + SETTLE_MS });
        void this.settle();
      } else this.update(id, this.snapshot.muted ? NOT_PASSED : SENT_BEFORE, this.snapshot.muted);
      return;
    }
    if (!("delta" in event)) return;
    const user = event.type === "session.input_transcript.delta";
    if (user && this.transcript.omit(event.start_ms, event.end_ms, this.snapshot.muted)) {
      const waiting = this.turns.filter(turn => event.start_ms > turn.through || event.end_ms <= turn.from);
      const text = this.transcript.revokes(event.delta, event.start_ms, waiting) && this.transcript.pending(waiting, false).requests.at(-1)?.text;
      this.turns = text ? [] : waiting;
      if (text && !this.ended) this.set({ notice: { kind: "notSent", text } });
      this.hold();
      void this.settle();
      return;
    }
    const now = performance.now();
    if (user) {
      this.heardAt = now;
      this.lastWord = { at: now, end: event.end_ms };
    }
    const added = this.transcript.add(event, user ? "user" : "voice", now);
    if (added) this.keep();
    if (!added || this.ended) return;
    if (user) {
      let turn = this.turns.find(t => event.start_ms > t.from && event.start_ms <= t.through);
      const last = this.turns.at(-1);
      if (last && event.start_ms > last.through) {
        const { requests, withdrawn } = this.transcript.pending(this.turns, false);
        const corrected = requests.find(request => request.correctedThrough !== undefined);
        turn = this.turns.find(t => t.through === (corrected?.through ?? withdrawn));
      }
      if (turn) {
        turn.readyAt = performance.now() + SETTLE_MS;
        void this.settle();
      }
    }
    if (added.quiet && !this.setup.sound.voice.muted) this.hushed = added.caption.text;
    if (added.quiet) this.interrupt();
    const { caption } = added;
    const ring = this.setup.ring;
    if (ring) {
      if (user) {
        clearTimeout(this.partingTimer);
        this.partingTimer = undefined;
        if (caption.who === "user" && bareYes(caption.text) && !this.asked && !this.submitted.size && !this.working.size) this.partAfter(CLOSE_WAIT_MS);
      } else if (this.partingTimer !== undefined) this.partAfter(CLOSE_MS);
    }
    const status = this.setup.sound.voice.muted ? "paused" : caption.who === "user" ? "listening" : "speaking";
    this.set({ caption, status });
  }

  private partAfter(ms: number) {
    clearTimeout(this.partingTimer);
    this.partingTimer = setTimeout(() => {
      if (!this.asked && !this.submitted.size && !this.working.size && !this.sending) this.end();
    }, ms);
  }

  /** Words spoken just before a mute land after it. */
  private hold() {
    for (const turn of this.turns) if (turn.readyAt !== undefined) turn.readyAt = performance.now() + SETTLE_MS;
  }

  /** When every word said so far has arrived. It moves on while the caller speaks. Undefined when nothing tells. */
  private wordsDue() {
    const loud = this.lastLoud?.();
    const left = this.early?.left ?? 0;
    if (left) return performance.now() + left + ARRIVE_MS;
    return loud === undefined ? undefined : loud + ARRIVE_MS;
  }

  /** The words are all in. A microphone too quiet to measure gets the fixed wait instead. */
  private dueAt(turn: RequestTurn, readyAt: number) {
    const due = this.wordsDue();
    if (due === undefined || due < this.heardAt) return readyAt;
    if (!this.transcript.heard(turn)) return Math.max(readyAt, Math.min(due, turn.at + NOISE_MS));
    return Math.min(due, this.heardAt + NOISE_MS);
  }

  /** The words of a handover may still be on their way, also when the microphone tells nothing. Then it settles once more after them. */
  private wordsMayCome(turn: RequestTurn) {
    const left = turn.at + ARRIVE_MS - performance.now();
    if (left <= 0) return false;
    turn.readyAt = performance.now();
    this.settling = setTimeout(() => this.settle(), Math.ceil(left));
    return true;
  }

  // Live has no final transcript event. Let late input settle during the acknowledgment interval.
  private async settle() {
    clearTimeout(this.settling);
    if (this.sending) return;
    while (!this.ended) {
      const index = this.turns.findIndex(t => t.readyAt !== undefined);
      const turn = this.turns[index];
      if (turn?.readyAt === undefined) return;
      const wait = this.dueAt(turn, turn.readyAt) - performance.now();
      if (wait > 0) {
        turn.held ||= performance.now() + wait > turn.readyAt;
        this.settling = setTimeout(() => this.settle(), Math.ceil(wait));
        return;
      }
      turn.readyAt = undefined;
      const { requests, withdrawn, cancelled, dropped } = this.transcript.pending(this.turns, false);
      const request = requests[0];
      // Speech that ran on past the handover belongs to it. No second handover is certain to come.
      const more = request?.through === turn.through && turn.held && this.turns.length === 1 && requests[1]?.last !== undefined ? requests[1] : undefined;
      const text = request?.through !== turn.through ? this.transcript.heard(turn) : more ? request.text + " " + more.text : request.text;
      if (this.partingTimer !== undefined && bareYes(text)) {
        this.turns.splice(0, index + 1);
        continue;
      }
      // Only a tap answers that card. A yes or no kept for later would answer something else.
      if (this.asked && !dropped && bareAnswer(text)) {
        if (this.wordsMayCome(turn)) return;
        this.turns.splice(0, index + 1);
        this.say(turn.id, "question");
        continue;
      }
      if (request?.through !== turn.through) {
        if (turn.through === withdrawn) {
          this.transcript.withdraw(cancelled);
          this.turns.splice(0, index + 1);
          this.update(turn.id, dropped ? TAKEN_BACK : this.transcript.anySent ? WITH_BOT : NOT_PASSED, true);
        } else if (!turn.told) {
          // A later handover may still speak for this one.
          const later = withdrawn > turn.through || (request && request.through > turn.through);
          const before = this.transcript.alreadySent(turn);
          if (!later && !before && this.wordsMayCome(turn)) return;
          turn.told = true;
          if (!later) this.update(turn.id, before ? SENT_BEFORE : NOT_PASSED, !before);
          // The caller is asked to say it again, so words that still land for it stay out.
          if (!later && !before) this.turns.splice(index, 1);
        }
        continue;
      }
      this.transcript.sent(more?.last ?? request.correctedThrough ?? turn.through);
      this.turns.splice(0, index + 1);
      // "Stop" only began this request, it was not meant for the voice.
      if (/\p{L}$/u.test(this.hushed) && request.text.startsWith(this.hushed + " ")) this.resume();
      this.sending = this.submit(turn.id, text, turn.through);
      await this.sending;
      this.sending = undefined;
    }
  }

  private async submit(id: string, text: string, through: number) {
    const sendId = OPENAI_SEND_PREFIX + crypto.randomUUID();
    const { threadId } = this.setup;
    const job: Submitted = { id, order: text, quiet: this.setup.sound.voice.muted };
    this.submitted.set(sendId, job);
    let refused = false;
    try {
      const { status, data } = await this.setup.post(this.path + "/messages", {
        threadId, sendId, text, call: { id: this.callId, order: true },
      });
      if (job.settled) return;
      refused = data.cancelled === true || data.dispatchFailed === true || (status >= 400 && status < 500);
      if (status === 202 && data.ok === true && data.threadId === threadId && !data.cancelled && !data.dispatchFailed) {
        // It waits behind a card that only a tap answers.
        if ((data.queued || data.steered) && this.chat?.busy && this.asked) return this.say(id, "question");
        // The empty message at the handover cancelled OpenAI's own "On it", so this is the one the caller hears.
        const spoke = this.transcript.spokeSince(through);
        this.update(id, spoke ? (data.queued ? "Request queued." : "Request accepted. The outcome is unknown.") : PASSED_ON, !spoke);
        return;
      }
    } catch {
      // A lost receipt must not cause a second order.
    }
    if (job.settled || (!refused && job.received)) return;
    if (refused) {
      this.submitted.delete(sendId);
      this.told.add(sendId);
    }
    job.notice = { kind: refused ? "notSent" : "unconfirmed", text };
    this.setup.delivery?.(sendId, job.notice);
    if (this.ended) return;
    this.set({ notice: job.notice });
    this.update(id, "Delivery not confirmed. Check the chat before trying again.", true);
  }

  cancelled(ids: string[]) {
    for (const sendId of ids) {
      const job = this.submitted.get(sendId);
      if (!job || this.ended) continue;
      job.settled = true;
      this.submitted.delete(sendId);
      if (job.notice) this.setup.delivery?.(sendId, undefined);
      this.set({ notice: { kind: "notSent", text: job.order, why: "cancelled" } });
      this.tell(sendId, job, "cancelled");
    }
  }

  /** The server's word on what became of a request whose answer is not read out. */
  outcome({ botId, threadId, callId, sendId, outcome, also }: VoiceOutcome) {
    if (this.ended || callId !== this.callId || botId !== this.setup.botId || threadId !== this.setup.threadId) return;
    this.settleWith(also);
    const job = this.submitted.get(sendId);
    if (job?.settled || (this.told.has(sendId) && !this.working.has(sendId))) return;
    if (outcome !== "moving") this.tell(sendId, job, outcome);
    else if (job) job.moving = true;
  }

  /** What is said for one request speaks for these too. */
  private settleWith(sendIds: readonly string[] = []) {
    for (const sendId of sendIds) {
      const job = this.submitted.get(sendId);
      if (job) job.settled = true;
      this.submitted.delete(sendId);
      this.working.delete(sendId);
      this.told.add(sendId);
    }
  }

  private tell(sendId: string, job: Submitted | undefined, outcome: keyof typeof NOTICES) {
    this.told.add(sendId);
    this.working.delete(sendId);
    this.submitted.delete(sendId);
    if (job) job.settled = true;
    if (outcome === "question") {
      this.questionUp();
      this.question = { sendId };
      this.followQuestion();
    }
    // A request whose receipt was refused has no hand-off left to answer.
    this.say(job?.id ?? null, outcome, job?.quiet);
  }

  private say(id: string | null, outcome: keyof typeof NOTICES, quiet = false) {
    const text = NOTICES[outcome][this.setup.korean ? 1 : 0];
    if (this.snapshot.noSound && !quiet) this.unheard.push([id, text]);
    else this.update(id, text, !quiet);
  }

  private sayUnheard() {
    for (const [id, text] of this.unheard.splice(0)) this.update(id, text, true);
  }

  async observe(messages: readonly Message[], busy: boolean, proof?: VoiceAnswer) {
    this.chat = { messages, busy };
    const card = this.openCard;
    if (card && !this.cardsSeen.has(card.id)) this.cardsSeen.set(card.id, performance.now());
    this.followQuestion();
    if ((!this.submitted.size && !proof?.joined) || this.ended) return;
    if (proof) {
      if (proof.callId !== this.callId || proof.botId !== this.setup.botId || proof.threadId !== this.setup.threadId) return;
      this.settleWith(proof.also);
      let job = this.submitted.get(proof.sendId);
      if (!job && proof.joined && !this.told.has(proof.sendId)) {
        job = { id: null, order: "" };
        this.submitted.set(proof.sendId, job);
      }
      if (!job) return;
      if (job.quiet) return this.tell(proof.sendId, job, "chat");
      job.proof = proof;
    }
    const observation = ++this.observation;
    const turns = new Map<string, Message | undefined>();
    let request: Message | undefined;
    for (const [index, row] of messages.entries()) {
      if (isVoiceLine(row)) continue;
      if (row.role === "user") {
        request = undefined;
        const { sendId } = row;
        const job = sendId && this.submitted.get(sendId);
        if (!sendId || !job || row.placeholder || row.queued || row.call?.id !== this.callId ||
            !row.call.order || !isSentByPerson(row) || row.webhook || row.comm) continue;
        if (!job.received) {
          job.received = true;
          if (job.notice) {
            this.setup.delivery?.(sendId, undefined);
            if (this.snapshot.notice === job.notice) this.set({ notice: undefined });
          }
        }
        // A steer joins existing work, so its receipt alone cannot claim that turn.
        if (!row.steered && !row.quick && row.text === job.order) request = row;
        continue;
      }
      if (busy) continue;
      if (row.kind === "note" || row.kind === "routine.run" || row.comm?.wake) request = undefined;
      const turn = row.replyTurnId;
      if (row.kind !== "text" || !turn || !row.replySource || row.placeholder || row.queued || row.call || row.quick ||
          row.webhook || row.from || row.roomEcho || row.takenHome || (row.turnLineId && row.turnLineId !== (turns.get(turn) ?? request)?.id) || row.roomReplyId ||
          (row.parentId !== undefined && row.parentId !== messages[index - 1]?.id)) continue;

      // Only the first shown block of a peer turn carries the stamp.
      if (row.comm) {
        turns.set(turn, undefined);
        continue;
      }
      // Only the first new turn can answer an ask. Its final block may arrive after another ask.
      if (!turns.has(turn)) {
        if (row.replyToId && row.replyToId !== request?.id) continue;
        turns.set(turn, request);
        request = undefined;
      }
      const ask = turns.get(turn);
      if (!ask?.sendId || (row.replyToId && row.replyToId !== ask.id) ||
          !isShownMessage(row) || row.stopped || !row.text?.trim()) continue;
      // Quoted replies cannot carry proof. Other Codex finals must wait for it, even after idle.
      const linkedFinal = row.replySource === "final_answer" && row.replyToId === ask.id &&
        row.role === "bot" && !row.author && !row.roomEntryId;
      if (row.replySource !== "answer" && !linkedFinal) continue;
      const job = this.submitted.get(ask.sendId);
      if (!job || job.settled || job.proof || job.moving) continue;
      this.tell(ask.sendId, job, "chat");
    }
    for (const [sendId, job] of this.submitted) {
      if (!job.proof || (busy && !job.proof.joined)) continue;
      if (job.quiet || this.setup.sound.voice.muted) {
        this.tell(sendId, job, "chat");
        continue;
      }
      // The answer waits for the tap that lets a phone play it.
      if (this.snapshot.noSound) continue;
      const answer = await answerText(messages, job.proof, job.order).catch(() => undefined);
      if (this.ended || observation !== this.observation) return;
      if (this.snapshot.noSound || this.submitted.get(sendId) !== job) continue;
      if (answer === null && !job.fetched) {
        if (job.fetched === undefined) void this.refetch(job);
        continue;
      }
      if (!answer || job.quiet || this.setup.sound.voice.muted) {
        this.tell(sendId, job, "chat");
        continue;
      }
      job.settled = true;
      this.told.add(sendId);
      this.submitted.delete(sendId);
      if (job.proof.joined) this.working.add(sendId);
      this.speak(job.id, answer);
    }
  }

  /** Looks once more for the rows a proof needs. Without them the reply is only in the chat. */
  private async refetch(job: Submitted) {
    job.fetched = false;
    const rows = await this.setup.rows?.().catch(() => undefined);
    job.fetched = true;
    if (this.chat) await this.observe(rows ?? this.chat.messages, this.chat.busy);
  }

  mute(muted: boolean) {
    if (this.ended) return;
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = !muted;
    if (muted) {
      this.early?.direct();
      this.transcript.mute();
      this.hold();
    }
    this.set({ muted });
    this.send(muted ? "session.input_audio.mute" : "session.input_audio.unmute");
  }

  interrupt() {
    this.requestAudio?.stop();
    if (this.ended || this.setup.sound.voice.muted) return;
    for (const job of this.submitted.values()) job.quiet = true;
    this.setup.sound.voice.muted = true;
    this.set({ status: "paused", noSound: undefined });
    this.sayUnheard();
    this.send("session.instructions.append", { delegation_id: null, content: "Stay silent until speech resumes. Discard the interrupted answer." });
  }

  resume() {
    if (this.ended) return;
    const { voice, ctx } = this.setup.sound;
    const quiet = voice.muted;
    voice.muted = false;
    this.hushed = "";
    this.set({ status: "listening" });
    if (quiet) this.send("session.instructions.append", { delegation_id: null, content: "Speech is enabled again. Wait for a new question. Never replay earlier speech." });
    void ctx.resume().catch(() => {});
    void this.play();
  }

  private fail(message?: string) {
    if (this.held === "waiting") this.release();
    if (this.ended) return;
    if (this.firstSound) this.hearRequest();
    if (!message && !this.used && this.setup.fallBack?.(this.snapshot.muted, this.noCall ?? "other")) {
      if (!this.setup.ring?.spoken) this.requestAudio?.stop();
      if (this.setup.ring) this.setup.ring.early = this.early?.handOver();
      this.send("session.close");
      this.stop(false);
      this.release();
      return;
    }
    const unsent = this.ready ? this.transcript.pending(this.turns, true, performance.now()).requests.map(request => request.text).join(" ") : "";
    if (unsent) {
      this.set({ notice: { kind: "notSent", text: unsent } });
      this.parting = { who: "notice", text: told("not sent: call ended", unsent), at: Date.now() };
    }
    this.finish(message ?? (this.setup.korean ? "OpenAI 음성 연결을 확인해 주세요." : "Check the OpenAI voice connection."));
    this.release();
  }

  revoke() {
    // Without access the server takes no record.
    this.started = false;
    this.end(false);
    this.hangUp = false;
    if (this.held) this.transcript.clear();
    this.held = undefined;
    this.release();
  }

  takenOver() {
    if (!this.ready) this.early?.direct();
    this.end();
  }

  /** `hungUp`: the person pressed End, so the next call takes nothing over. */
  end(sendWords = true, hungUp = sendWords) {
    if (this.ended) return;
    const wait = this.ready && this.events?.readyState === "open";
    if (sendWords && !this.ready && this.early?.talked) this.held = "waiting";
    if (sendWords && (this.ready || this.held)) this.hangUp = true;
    // The last words are still on their way, so the line stays open for them.
    this.early?.finish();
    const due = !wait || !sendWords ? 0 :
      this.early?.left || this.setup.sound.ctx.state === "suspended" ? ARRIVE_MS :
      Math.max((this.wordsDue() ?? 0) - performance.now(), ARRIVE_MS - (this.early?.since ?? Infinity));
    if (wait && due <= 0) this.send("session.close");
    if (this.ended) return;
    this.finish(undefined, hungUp);
    if (!sendWords) this.leave();
    if (!this.held && (!wait || !sendWords)) return this.release();
    // The page may go away while the last words or OpenAI's goodbye are still on their way.
    globalThis.addEventListener?.("pagehide", this.release);
    if (this.held) {
      this.length = Math.round(performance.now() - this.tapAt);
      this.handshake = setTimeout(this.release, CONNECT_MS - this.length + (this.begin.micMs ?? 0));
    } else if (due <= 0) this.closeLater();
    else this.closeIn(due);
  }

  /** The line of a call that ended first is open now. */
  private playHeld() {
    clearTimeout(this.handshake);
    this.snapshot = { ...this.snapshot, startedAt: Date.now() };
    this.early?.open();
    this.closeIn(ARRIVE_MS);
  }

  /** Counts from when the held words are out. Only the sound's own clock tells: it stands still while a phone holds the sound back. */
  private closeIn(ms: number, until = performance.now() + (this.early?.left ?? 0) + CONNECT_MS) {
    const left = this.early?.left ?? 0;
    this.closing = setTimeout(() => {
      if (left) return performance.now() < until ? this.closeIn(ms, until) : this.release();
      if (this.held) this.held = "played";
      try {
        this.events?.send(JSON.stringify({ type: "session.close", event_id: crypto.randomUUID() }));
      } catch {
        return this.release();
      }
      this.closeLater();
    }, left ? Math.max(left, 50) : Math.ceil(ms));
  }

  /** The call's one last word to the server. */
  private leaveServer() {
    if (!this.offered) return;
    if (this.goodbye) this.setup.hangUp?.(this.callId, true);
    else this.setup.hangUp?.(this.callId);
  }

  private closeLater() {
    this.closing = setTimeout(this.release, 1_500);
  }

  private stop(hungUp: boolean) {
    this.closed.abort();
    clearTimeout(this.handshake);
    clearTimeout(this.partingTimer);
    clearTimeout(this.settling);
    clearTimeout(this.keeping);
    clearInterval(this.listening);
    this.endedAt = performance.now();
    if (this.snapshot.startedAt !== undefined) this.length = Date.now() - this.snapshot.startedAt;
    if (this.started) {
      // Told at the tap: a call placed while the goodbye is still on its way takes nothing over.
      const reached = START_STEPS.findLast(step => this.begin[`${step}Ms`] !== undefined) ?? "tap";
      this.setup.record?.(this.callId, { ms: this.length, start: { ...this.begin, ...(reached !== "sound" && { reached }) } }, hungUp);
    }
    this.submitted.clear();
    for (const track of this.mic?.getTracks() ?? []) track.stop();
    this.remote = undefined;
    this.setup.sound.voice.srcObject = null;
  }

  private finish(error?: string, hungUp = false) {
    this.requestAudio?.stop();
    this.stop(hungUp);
    const { ctx, voice } = this.setup.sound;
    voice.pause();
    this.draining = Boolean(this.held || this.early?.left);
    if (!this.draining) void ctx.close().catch(() => {});
    this.set({ status: error ? "failed" : "ended", error, caption: undefined, pending: undefined });
  }

  private release = () => {
    if (this.released) return;
    this.gone.abort();
    clearTimeout(this.closing);
    clearTimeout(this.handshake);
    globalThis.removeEventListener?.("pagehide", this.release);
    this.leaveServer();
    const channel = this.events;
    this.events = undefined;
    if (channel) {
      channel.onclose = null;
      channel.onmessage = null;
      channel.close();
    }
    this.rtc?.close();
    this.rtc = undefined;
    if (this.draining) void this.setup.sound.ctx.close().catch(() => {});
    let words = this.hangUp ? this.transcript.pending(this.turns, true, this.endedAt).requests.map(request => request.text).filter(text => !(this.asked && bareAnswer(text))) : [];
    this.hangUp = false;
    this.turns.length = 0;
    const lines = this.transcript.take(this.snapshot.startedAt ?? Date.now());
    this.transcript.clear();
    if (this.held) {
      const text = words.join(" ");
      const whole = this.held === "played" && lines.length > 0;
      words = whole && text ? [text] : [];
      if (!whole) this.parting = { who: "notice", text: text ? told("not sent: call ended", text) : notice().callEnded, at: Date.now() };
    }
    if (this.parting) lines.push(this.parting);
    if (lines.length || this.outbox.length || this.length !== undefined) void this.save(lines, words);
  };

  /** Saves each line once four seconds have passed since its last word. */
  private keep() {
    if (this.keeping !== undefined || this.ended) return;
    this.keeping = setTimeout(() => {
      this.keeping = undefined;
      const lines = this.transcript.take(this.snapshot.startedAt ?? Date.now(), performance.now() - PAUSE_MS);
      if (lines.length) {
        this.outbox.push(...lines);
        void this.flush().catch(() => {});
      }
      if (this.transcript.unsaved) this.keep();
    }, 1_000);
  }

  /** The page may be gone in a moment, so what is left goes out now. The chat keeps a line it already has once. */
  private leave() {
    this.outbox.push(...this.transcript.take(this.snapshot.startedAt ?? Date.now()));
    const { length } = this;
    this.length = undefined;
    if (this.outbox.length || this.recorded) void this.flush(length).catch(() => {});
    this.outbox = [];
  }

  private said(): Said {
    for (const line of this.outbox) line.id ??= crypto.randomUUID();
    return { threadId: this.setup.threadId, callId: this.callId, recordOnly: true, lines: [...this.outbox] };
  }

  /** Sends every line not known to be saved, also one still on its way. */
  private async flush(ms?: number) {
    const said = this.said();
    if (!said.lines.length && ms === undefined) return;
    this.recorded = true;
    const answer = await this.setup.post(this.path + "/call/lines", { ...said, ms });
    if (answer.status < 400 || [403, 404, 412].includes(answer.status)) this.outbox = this.outbox.filter(line => !said.lines.includes(line));
    return answer;
  }

  private async save(lines: CallLine[], words: string[]) {
    const { post, botId, threadId } = this.setup;
    this.outbox.push(...lines);
    const { length } = this;
    this.length = undefined;
    if (!this.outbox.length && !this.recorded) return;
    // The words bring their lines themselves: a save that never answers holds nothing back.
    const said = this.said();
    lastWord(() => this.flush(length));
    if (this.sending) await this.sending;
    for (const text of words) {
      if (!text) continue;
      const result = await sendPlain((path, body) => post(path, { ...body, said }), botId, threadId, text, crypto.randomUUID());
      if (reached(result)) continue;
      this.outbox.push({ who: "notice", text: told(result, text), at: Date.now() });
      lastWord(() => this.flush(length));
    }
  }
}
