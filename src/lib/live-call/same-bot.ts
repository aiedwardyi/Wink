// A same-bot call: his words go to the bot as a chat message, and the bot's own reply is read out. Gemini Live is only the ears and the mouth.
import { toUtterances } from "../../../server/tts/speech-text.ts";
import { IN_FLIGHT_MS, SAME_BOT_SEND_PREFIX, callPace, isVoiceLine, spokenText, type CallPrefs } from "../../../shared/live-call";
import { activeLocale } from "@/lib/i18n";
import { answerRows, askedFrom, isShownMessage, isWorkingNote } from "@/lib/shown-message";
import type { Message } from "@/state/store-types";
import { wasTaken } from "./active";
import { bareYes } from "./consent";
import { MAX_RECONNECTS, MIC_ERRORS, MIC_MISSING, openCall, READY_MS, VOICE_OUT, type CallAudioPort, type CallEntry, type CallState, type Posted } from "./controller";
import type { LiveEngine, LiveEvents, LiveSession } from "./engine";
import { afterNods, echoOf, readOn, readTo } from "./guard";
import { takesBack } from "./quick";
import type { SpeechGate } from "./speech-gate";
import { lastWord, micOpens, tokenArrives } from "./start-ends";

const OPEN_CAPTION_MS = 3_000;
const CAPTION_GRACE_MS = 1_200;
const SENTENCE_END = /[.!?。！？]["'”’)]*\s*$/;
const DO_NOT = /\s(?:not|never|\w+n['’]t|말고)$|(?:[^는은인]지[는도를만]?|[^사]진)\s*(?:좀\s*)?[마말않못]\S*$/i;
const QUOTA = /quota|resource.?exhausted/i;
const READ = "[READ]\n";
// A mutter is not a message to the bot; a yes or a no is.
const MUTTER = /^(?:h?m+|mhm|u[hm]+|uh-?huh|er+|음+|어+)[.!?,\s]*$/i;

function loud(pcm: ArrayBuffer): boolean {
  for (const sample of new Int16Array(pcm)) if (sample > 1_000 || sample < -1_000) return true;
  return false;
}

type Deps = {
  entry?: CallEntry;
  botId: string;
  engine: () => LiveEngine;
  audio: CallAudioPort;
  gate?: SpeechGate;
  post: (path: string, body: object) => Promise<Posted>;
  /** The same send a typed message takes; unsent runs once when the bot never gets it, stopped when Stop took it back. */
  send: (text: string, sendId: string, unsent: (stopped?: boolean) => void) => void;
  prefs?: CallPrefs;
  now?: () => number;
};

export class SameBotCall {
  private readonly deps: Deps;
  private readonly now: () => number;
  private listeners = new Set<() => void>();
  private snapshot: CallState = { status: "starting", muted: false };
  private engine: LiveEngine | null = null;
  private connected = false;
  callId?: string;
  private attempts = 0;
  private prefs?: CallPrefs;
  /** What the live session speaks with; a pick that differs swaps it. */
  private voice?: string;
  private language?: string;
  private swapping = false;
  private handle?: string;
  private reconnects = 0;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private stalled = false;
  private busy = false;
  /** This call's sends: only the bot's replies to these are read. */
  private sends = new Set<string>();
  /** Sent to the bot, its turn not settled yet. */
  private waiting = new Set<string>();
  private readIds = new Set<string>();
  /** The line the voice was asked to read; a reconnect that cuts it reads it again. */
  private reading?: string;
  private heard = "";
  private said = "";
  /** Heard while it reads, not yet his: it may be the voice coming back. */
  private over = "";
  /** A sound reached Google while it read: until Google's turn for it, its words may be the voice's own, even once the read is over. */
  private overSound = false;
  /** Its own voice already dropped from what was heard over it: after the read only the words of the read that come next are its voice too. */
  private echoed = "";
  /** The read is over: what is heard is his unless it goes on from where its own words written back reached. */
  private overLate = false;
  private lastSaid = "";
  /** Whose words the voice is answering: his (never played) or a [READ] it was sent. */
  private turn: "user" | "read" | null = null;
  private asked = false;
  private reads: string[] = [];
  /** Tapped to stop: the rest of the read turn never plays. */
  private cut = false;
  private micOpen = false;
  private samples = 0;
  private loudThrough = 0;
  private speechStart = 0;
  private endedThrough = 0;
  /** A pause can release a message while its transcription is still open. */
  private quiet: "waiting" | "sent" | "open" | undefined;
  private streamed = false;
  private sentAtPause = "";
  private captionTimer?: ReturnType<typeof setTimeout>;
  private captionFinished?: boolean;
  private draining?: LiveEngine;
  private shownAtEnd = "";
  private loudAt = 0;
  private spokeAt = 0;
  private captions = 0;
  readonly firstWordMs: number[] = [];

  constructor(deps: Deps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.prefs = deps.prefs;
    if (deps.gate) {
      deps.gate.onSpeech = (speaking, at) => this.speech(speaking, at);
      deps.gate.onFailure = () => {
        this.resetSpeech();
        this.readNext();
      };
    }
    deps.audio.onMicEnded = () => this.revoke(MIC_MISSING);
    deps.audio.onStart = () => {
      if (this.spokeAt) this.firstWordMs.push(this.now() - this.spokeAt);
      this.spokeAt = 0;
      this.refresh();
    };
    deps.audio.onIdle = () => {
      this.readNext();
      this.refresh();
    };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };

  state = (): CallState => this.snapshot;

  private set(patch: Partial<CallState>) {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  private get ended() {
    return this.snapshot.status === "ended" || this.snapshot.status === "failed";
  }

  private get speaking() {
    return this.deps.audio.playing || (!this.cut && (this.turn === "read" || this.asked));
  }

  private refresh() {
    const { status } = this.snapshot;
    if (status === "ended" || status === "failed" || status === "needsKey" || status === "starting") return;
    const next = this.stalled ? "paused" : this.speaking ? "speaking" : this.busy || this.waiting.size ? "working" : "listening";
    if (next !== status) this.set({ status: next });
  }

  private capture() {
    return micOpens(this.deps.audio.capture((pcm) => this.frame(pcm))).then((played) => {
      if (played === false) {
        this.stalled = true;
        this.set({ noSound: true });
      }
      return null;
    }, (error) => error ?? new Error("mic failed"));
  }

  async start() {
    if (this.ended) return;
    const attempt = ++this.attempts;
    globalThis.addEventListener?.("pagehide", this.leave);
    this.set({ status: "starting", error: undefined });
    const opened = await openCall(this, this.deps.entry, () => this.token(), () => this.capture());
    if (!opened) return;
    const { session: granted, mic } = opened;
    if (!granted) {
      void mic.then(() => { if (attempt === this.attempts && !this.connected) this.deps.audio.stopMic(); });
      return;
    }
    const error = await mic;
    if (this.ended) return;
    if (error) return this.fail((error instanceof Error && MIC_ERRORS[error.name]) || String(error));
    this.set({ startedAt: this.now() });
    this.connect(granted.session, granted.language);
  }

  /** A swap that cannot be had leaves the live session as it is. */
  private async token(swap = false): Promise<{ session: LiveSession; language: string } | null> {
    const lose = (error: string) => {
      if (!swap) this.fail(error);
      return null;
    };
    const base = { locale: activeLocale(), mode: "bot", call: this.prefs };
    const body = !this.callId ? base : swap ? { ...base, callId: this.callId, swap: true } : { ...base, callId: this.callId, resume: true };
    let posted: Posted;
    try {
      posted = await tokenArrives(this.deps.post(`/api/bots/${encodeURIComponent(this.deps.botId)}/call/token`, body));
    } catch (error) {
      return lose(error instanceof Error ? error.message : String(error));
    }
    if (this.ended) {
      // Hung up while the server was still opening it, so it learns the end now.
      if (posted.status === 200 && !this.callId) {
        this.callId = posted.data.callId;
        this.sayEnd();
      }
      return null;
    }
    if (posted.status === 409 && !this.callId) {
      this.set({ status: "needsKey" });
      return null;
    }
    if (posted.status === 429) return lose(VOICE_OUT);
    if (posted.status !== 200) return lose(String(posted.data.error ?? `call failed (${posted.status})`));
    this.callId = posted.data.callId;
    if (wasTaken(posted.data.callId)) {
      this.takenOver();
      return null;
    }
    return {
      session: { url: posted.data.url, token: posted.data.token, model: posted.data.model, voice: posted.data.voice, ...(this.handle ? { handle: this.handle } : {}) },
      language: posted.data.locale === "ko" ? "ko" : "en",
    };
  }

  private connect(session: LiveSession, language: string) {
    const engine = this.deps.engine();
    this.engine = engine;
    this.voice = session.voice;
    this.language = language;
    clearTimeout(this.readyTimer);
    this.readyTimer = setTimeout(() => { if (this.engine === engine && !this.ended) void this.reconnect(); }, READY_MS);
    engine.connect(session, this.events(engine));
  }

  private frame(pcm: ArrayBuffer) {
    if (!this.connected || this.snapshot.muted) return;
    this.micOpen = true;
    this.samples += pcm.byteLength / 2;
    if (loud(pcm)) {
      this.loudThrough = this.samples;
      if (this.speaking) this.overSound = true;
      else this.loudAt = this.now();
    }
    this.engine?.sendAudio(pcm);
    this.deps.gate?.push(pcm);
  }

  private resetSpeech() {
    clearTimeout(this.captionTimer);
    this.speechStart = 0;
    this.endedThrough = this.samples;
    this.quiet = undefined;
    this.streamed = false;
    this.sentAtPause = "";
    this.captionFinished = undefined;
  }

  private speech(speaking: boolean, at: number) {
    if (!this.connected || this.snapshot.muted || at <= this.endedThrough) return;
    if (speaking) {
      this.speechStart = at;
      if (this.quiet) this.finishSpeech();
      return;
    }
    if (!this.speechStart && this.loudThrough <= this.endedThrough) return;
    // Acknowledge quiet without sending a caption across newer sound.
    if (at < this.loudThrough) {
      this.speechStart = 0;
      this.readNext();
      return;
    }
    this.speechStart = 0;
    this.endedThrough = at;
    if (this.speaking) return;
    this.quiet = "waiting";
    this.engine?.audioPaused();
    if (this.captionFinished) this.finishSpeech();
    else this.waitForCaption();
  }

  private waitForCaption() {
    clearTimeout(this.captionTimer);
    if (!this.quiet || !this.heard || this.loudThrough > this.endedThrough) return;
    this.quiet = "waiting";
    const open = this.captionFinished === false || !SENTENCE_END.test(this.heard);
    this.captionTimer = setTimeout(() => {
      if (this.loudThrough <= this.endedThrough) this.finishSpeech(true);
    }, open ? OPEN_CAPTION_MS : CAPTION_GRACE_MS);
  }

  private finishSpeech(keepQuiet = false) {
    this.commit(keepQuiet);
    if (this.turn === "user") this.turn = null;
    this.readNext();
    this.refresh();
  }

  private events(engine: LiveEngine): LiveEvents {
    const mine = () => this.engine === engine && !this.ended;
    const turnDone = () => {
      if (this.draining === engine && this.captionFinished !== false && (this.heard || this.sentAtPause)) return this.finishEnd(this.heard);
      if (!mine()) return;
      if (this.turn === "read") {
        this.deps.audio.endTurn();
        this.reading = undefined;
        this.lastSaid += ` ${this.said}`;
      } else {
        this.overSound = false;
        this.dropHeld();
        if (spokenText(this.heard)) {
          this.endedThrough = this.samples;
          this.speechStart = 0;
        }
        this.commit();
      }
      this.turn = null;
      this.said = "";
      this.cut = false;
      this.readNext();
      this.refresh();
      this.restyle();
    };
    return {
      ready: () => {
        if (!mine()) return;
        clearTimeout(this.readyTimer);
        this.connected = true;
        this.reconnects = 0;
        if (this.snapshot.status === "starting") this.set({ status: "listening" });
        this.refresh();
        this.readNext();
        this.restyle();
      },
      audio: (pcm) => {
        if (!mine() || this.turn !== "read" || this.cut || !pcm.length) return;
        this.deps.audio.play(pcm);
      },
      heard: (text) => {
        if (this.draining === engine) {
          this.heard += text;
          this.captionFinished = undefined;
          return;
        }
        if (!mine()) return;
        if (this.speaking || this.overSound) return this.overlap(text);
        this.hear(text);
      },
      transcription: (finished) => {
        if (this.draining === engine) {
          this.captionFinished = finished;
          if (finished) this.finishEnd(this.heard);
          return;
        }
        if (!mine() || (!this.heard && !this.sentAtPause) || this.speaking || this.overSound) return;
        this.captionFinished = finished;
        if (finished && this.quiet && this.loudThrough <= this.endedThrough) this.finishSpeech();
        else this.waitForCaption();
      },
      said: (text) => {
        if (!mine() || this.turn !== "read" || this.cut) return;
        this.said += text;
        this.caption("voice", this.said);
      },
      answering: () => {
        if (!mine()) return;
        this.turn = this.asked ? "read" : "user";
        this.asked = false;
      },
      generationDone: () => {
        if (!mine() || this.turn !== "read") return false;
        turnDone();
        return true;
      },
      turnDone,
      interrupted: () => {
        if (!mine()) return;
        if (this.turn === "read") {
          this.deps.audio.flush();
          this.reading = undefined;
          this.reads = [];
        }
        this.turn = null;
        this.refresh();
        this.restyle();
      },
      toolCall: () => {},
      toolCancel: () => {},
      resumable: (handle) => { if (mine()) this.handle = handle; },
      goAway: () => { if (mine()) void this.reconnect(); },
      usage: () => {},
      closed: (_code, reason) => {
        if (this.draining === engine) return this.finishEnd();
        if (this.engine !== engine || this.ended) return;
        if (QUOTA.test(reason)) return this.fail(VOICE_OUT);
        void this.reconnect();
      },
    };
  }

  /** Words heard while it reads: its own voice coming back, even behind a nod, is dropped and a nod lets it go on; anything else stops it like a tap and is his line. After the read only its next words are its voice: a nod, a "not" or another number is his. */
  private overlap(text: string) {
    const voice = `${this.lastSaid} ${this.said}`;
    const next = (heard: string) => readOn(heard, voice, readTo(this.echoed, voice));
    if (!this.speaking && !this.overLate) {
      this.overLate = true;
      this.echoed += this.over.slice(0, this.over.length - next(this.over).length);
      this.over = "";
    }
    this.over += text;
    let his = this.over;
    if (this.overLate) {
      his = next(this.over);
      this.echoed += this.over.slice(0, this.over.length - his.length);
      this.over = "";
      if (!spokenText(his)) return;
    } else {
      const words = afterNods(spokenText(this.over));
      if (!words) return;
      const echo = echoOf(words, voice, true);
      if (echo === "echo") {
        this.echoed += this.over;
        this.over = "";
      }
      if (echo !== "no") return;
    }
    this.interrupt();
    this.overSound = false;
    this.hear(his);
  }

  private hear(text: string) {
    this.dropHeld();
    this.streamed ||= !!this.heard;
    this.heard += text;
    this.caption("user", this.heard);
    this.waitForCaption();
  }

  /** What is still held from the read is its own voice or a nod while it talked. */
  private dropHeld() {
    this.over = "";
    this.echoed = "";
    this.overLate = false;
  }

  private caption(who: "user" | "voice", text: string) {
    const words = spokenText(text);
    if (!words) return;
    const last = this.snapshot.caption;
    this.set({ caption: { id: last?.who === who ? last.id : ++this.captions, who, text: words } });
  }

  private commit(keepQuiet = false) {
    clearTimeout(this.captionTimer);
    const open = this.captionFinished === false || this.streamed || this.samples > this.endedThrough || (this.loudThrough > 0 && !SENTENCE_END.test(this.heard));
    this.quiet = keepQuiet ? open ? "open" : "sent" : undefined;
    this.streamed = false;
    this.captionFinished = undefined;
    const text = spokenText(this.heard);
    this.heard = "";
    this.sentAtPause = keepQuiet ? text : "";
    if (!text || MUTTER.test(text)) return;
    const sendId = `${SAME_BOT_SEND_PREFIX}${crypto.randomUUID()}`;
    this.sends.add(sendId);
    this.waiting.add(sendId);
    this.spokeAt = this.loudAt;
    if (this.snapshot.notice) this.set({ notice: undefined });
    this.deps.send(text, sendId, (stopped) => this.unsent(sendId, text, stopped));
  }

  /** A send the bot never got: the call stops working on it and, unless Stop took it back, says so, as a Gemini call does. Its row may already have settled it. */
  private unsent(sendId: string, text: string, stopped?: boolean) {
    this.waiting.delete(sendId);
    if (this.ended || !this.sends.delete(sendId)) return;
    if (!stopped) this.set({ notice: { kind: "notSent", text } });
    this.refresh();
  }

  /** The bot's replies to this call's own sends, each read once and in order once its turn settles; another task or older chat stays unread. */
  observe({ busy, messages }: { busy: boolean; messages: Message[] }) {
    this.busy = busy;
    if (!busy) this.settle(messages);
    this.refresh();
  }

  /** A completed turn, including a task no longer on screen. */
  settle(messages: Message[]) {
    if (this.ended) return;
    let ours = false;
    const asked: string[] = [];
    for (const [at, message] of messages.entries()) {
      if (message.role === "user") {
        ours = Boolean(message.sendId && this.sends.has(message.sendId));
        if (ours) asked.push(message.sendId!);
        continue;
      }
      if (!isShownMessage(message)) continue;
      for (const sendId of asked.splice(0)) this.waiting.delete(sendId);
      if (!ours || message.role !== "bot" || message.kind !== "text" || message.beforeLine || "unfinished" in message || isVoiceLine(message) || !message.text?.trim() || this.readIds.has(message.id)) continue;
      if (isWorkingNote(message) && !answerRows(messages.slice(askedFrom(messages, at)).filter((row) => row.replyTurnId === message.replyTurnId)).includes(message)) continue;
      this.readIds.add(message.id);
      this.read(message.text);
    }
    this.refresh();
  }

  private read(text: string) {
    if (!this.speaking) {
      this.lastSaid = "";
      this.dropHeld();
    }
    this.reads.push(...toUtterances(text));
    this.readNext();
  }

  // One utterance per voice turn: the next goes out when the last is generated, so it queues behind the words still playing.
  private readNext() {
    if (this.ended || !this.engine || !this.connected || this.turn || this.asked || this.speechStart || spokenText(this.heard)) return;
    const next = this.reads.shift();
    if (!next) return;
    this.asked = true;
    this.reading = next;
    this.engine.sendText(`${READ}${next}`);
    this.refresh();
  }

  /** A tap while it reads: the rest is dropped and the mic opens. */
  interrupt() {
    if (!this.speaking) return;
    this.reads = [];
    this.reading = undefined;
    this.cut = this.turn === "read" || this.asked;
    this.deps.audio.flush();
    this.refresh();
  }

  /** Nothing read, heard or waited on: another session can take over and lose nothing. */
  idle(): boolean {
    return this.snapshot.status === "listening" && !this.turn && !this.asked && !this.reads.length && !spokenText(this.heard);
  }

  retune(prefs: CallPrefs, volume = 1) {
    this.deps.audio.tune(callPace(prefs), volume);
    this.prefs = prefs;
    this.restyle();
  }

  // A new voice or language opens a new session, never mid-word: it waits until nothing is being said or heard.
  private restyle() {
    const prefs = this.prefs;
    if (!prefs || !this.connected || this.ended || this.swapping || this.turn || this.asked || spokenText(this.heard)) return;
    if ((prefs.voice ?? this.voice) === this.voice && (prefs.language ?? (activeLocale() === "ko" ? "ko" : "en")) === this.language) return;
    this.swapping = true;
    void this.swap();
  }

  private async swap() {
    try {
      const granted = await this.token(true);
      if (!granted || !this.connected || this.ended || this.turn || this.asked || spokenText(this.heard)) return;
      const old = this.engine;
      this.engine = null;
      this.connected = false;
      this.handle = undefined;
      old?.close();
      this.connect(granted.session, granted.language);
    } finally {
      this.swapping = false;
    }
  }

  mute(muted: boolean) {
    this.set({ muted });
    if (muted && this.micOpen) this.engine?.audioPaused();
    if (muted) this.resetSpeech();
    this.micOpen = false;
  }

  hidden(isHidden: boolean) {
    if (!isHidden) void this.heal();
  }

  resume() {
    void this.heal();
  }

  private async heal() {
    if (this.ended || this.snapshot.startedAt === undefined) return;
    const ok = await this.deps.audio.heal();
    if (this.ended) return;
    this.stalled = !ok;
    if (ok && this.snapshot.noSound) this.set({ noSound: undefined });
    this.refresh();
  }

  private async reconnect() {
    const old = this.engine;
    this.engine = null;
    this.connected = false;
    this.turn = null;
    this.asked = false;
    this.resetSpeech();
    if (this.reading) this.reads.unshift(this.reading);
    this.reading = undefined;
    old?.close();
    if (this.ended) return;
    if (!this.handle || this.reconnects >= MAX_RECONNECTS) return this.fail("The call dropped");
    this.reconnects += 1;
    const granted = await this.token();
    if (granted && !this.ended) this.connect(granted.session, granted.language);
  }

  private fail(error: string) {
    if (this.ended) return;
    this.teardown();
    this.set({ status: "failed", error });
  }

  revoke(error?: string) {
    if (this.draining) return this.finishEnd("");
    if (this.ended) return;
    this.teardown(true);
    this.set(error ? { status: "failed", error } : { status: "ended" });
  }

  takenOver() { this.end(false); }

  private readonly leave = () => this.end(false);
  /** The person pressed End, so the next call takes nothing over. */
  private hungUp = false;

  private endWords() {
    const text = this.heard;
    // Without a "not" at its end the request turns into its opposite, so half of one stays too.
    if (this.captionFinished || SENTENCE_END.test(text) || bareYes(text) || DO_NOT.test(text)) return text;
    const whole = text.replace(/\S+$/, "");
    // The late words can be the same line again.
    if (SENTENCE_END.test(this.shownAtEnd)) return this.shownAtEnd.startsWith(text.slice(this.shownAtEnd.length).trim()) ? this.shownAtEnd : whole;
    const quiet = !this.speechStart && this.loudThrough <= this.endedThrough;
    const continued = this.shownAtEnd && text !== this.shownAtEnd && this.captionFinished !== false;
    if (quiet && this.captionFinished === undefined) return text;
    if ((quiet || continued) && /\s/.test(text.trim())) return text;
    if (/\s(?:a|an|the|my|your|our|on|off)$/i.test(text)) return text;
    return whole;
  }

  private sendAtEnd(text: string) {
    if (!text || takesBack(this.heard)) return;
    this.heard = text;
    this.commit();
  }

  end(boop = true) {
    if (this.snapshot.status === "ended") return;
    if (this.snapshot.status !== "failed") {
      this.hungUp = boop;
      const inFlight = this.loudThrough > this.endedThrough || this.quiet === "waiting" || this.quiet === "open" || this.speechStart > 0;
      if (this.engine && this.connected && !this.snapshot.muted && !this.speaking && !this.overSound && inFlight && !this.captionFinished) {
        this.draining = this.engine;
      } else if (this.connected) this.sendAtEnd(this.endWords());
      if (boop && this.connected && !this.snapshot.muted) this.deps.audio.boop();
      this.teardown();
    }
    this.set({ status: "ended" });
  }

  private finishEnd(text = this.shownAtEnd && this.endWords()) {
    const engine = this.draining;
    if (!engine) return;
    this.draining = undefined;
    clearTimeout(this.readyTimer);
    engine.close();
    // A final caption can repeat the whole line across several chunks. Behind a space a new sentence can begin with the same words.
    const shown = this.sentAtPause || this.shownAtEnd;
    const late = this.sentAtPause ? text : text.slice(this.shownAtEnd.length);
    const line = late.trimStart();
    const prefix = line === late ? shown.replace(SENTENCE_END, "") : shown.trim();
    if (prefix && line.startsWith(prefix)) {
      const tail = line.slice(prefix.length);
      const whole = !tail || /^[\s\p{P}]/u.test(tail);
      if (!this.sentAtPause) text = whole || line === late ? line : text;
      else if (whole) text = tail.replace(/^[.!?。！？]+/, "");
    }
    this.sendAtEnd(text);
  }

  private teardown(revoked = false) {
    clearTimeout(this.captionTimer);
    const engine = this.engine;
    globalThis.removeEventListener?.("pagehide", this.leave);
    this.engine = null;
    this.connected = false;
    this.reads = [];
    clearTimeout(this.readyTimer);
    this.deps.audio.close();
    this.deps.gate?.close();
    if (this.draining) {
      // Words first heard after End need a final caption or a completed turn. Bound the socket lifetime.
      this.shownAtEnd = this.heard;
      this.readyTimer = setTimeout(() => this.finishEnd(), IN_FLIGHT_MS);
      if (!this.sentAtPause) this.draining.audioPaused();
    } else engine?.close();
    if (!revoked) this.sayEnd();
  }

  private sayEnd() {
    if (!this.callId) return;
    const started = this.snapshot.startedAt ?? this.now();
    const sorted = [...this.firstWordMs].sort((a, b) => a - b);
    const at = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : null);
    const body = { callId: this.callId, hungUp: this.hungUp && !wasTaken(this.callId), stats: { ms: Math.max(0, this.now() - started), ttfaMs: { p50: at(0.5), p90: at(0.9) } } };
    lastWord(() => this.deps.post(`/api/bots/${encodeURIComponent(this.deps.botId)}/call/end`, body));
  }
}
