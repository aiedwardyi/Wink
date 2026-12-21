import { z } from "zod";
import { OPENAI_SEND_PREFIX, isVoiceLine, voiceAnswerContent, type CallLine, type VoiceAnswer } from "../../../shared/live-call";
import { isSentByPerson } from "../../../shared/open-question";
import { isShownMessage } from "@/lib/shown-message";
import type { Message } from "@/state/store-types";
import { MIC_ERRORS, reached, told, type CallState, type Posted } from "./controller";
import { VoiceTranscript, liveEvent } from "./openai-transcript";
import { sendPlain, type PlainMessage } from "./quick";

export type VoicePost = { threadId: string; sdp: string } | PlainMessage |
  { threadId: string; callId: string; recordOnly: true; lines: CallLine[] } |
  { threadId: string; sendId: string; text: string; deliver: "after"; call: { id: string; order: true } };
type Update = { delegation_id: string | null; content: string };
const answerSchema = z.object({ sdp: z.string().min(1) });
type Setup = {
  botId: string;
  threadId: string;
  sound: { ctx: AudioContext; voice: HTMLAudioElement };
  post: (path: string, body: VoicePost) => Promise<Posted>;
  delivery?: (sendId: string, notice: CallState["notice"]) => void;
  korean?: boolean;
};

type RequestTurn = { id: string; from: number; through: number; readyAt?: number };
type Submitted = { id: string; order: string; received?: boolean; settled?: boolean; quiet?: boolean; notice?: CallState["notice"]; proof?: VoiceAnswer };
type Timer = ReturnType<typeof setTimeout>;
const SETTLE_MS = 800;

async function answerText(messages: readonly Message[], proof: VoiceAnswer, order: string) {
  const { questionId, callId, sendId, turnId, answerIds, answerHash } = proof;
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
    if (i <= index || parts.length === answerIds.length) continue;
    if (row.parentId !== messages[i - 1]?.id || row.role === "user" || row.kind === "note" || row.kind === "routine.run" || row.comm?.wake) return;
    if (row.id !== answerIds[parts.length]) continue;
    if (row.role !== "bot" || row.kind !== "text" || row.replyTurnId !== turnId || row.replySource !== "final_answer" ||
        !isShownMessage(row) || !row.text?.trim() || row.placeholder || row.queued || row.quick || row.call || row.replyToId ||
        row.author || row.roomEntryId || row.takenHome || row.turnLineId || row.roomReplyId) return;
    parts.push(row.text);
  }
  if (parts.length !== answerIds.length) return;
  const bytes = new TextEncoder().encode(voiceAnswerContent(sendId, parts));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (hash === answerHash) return parts.join("\n\n");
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

export class OpenAICall {
  private readonly setup: Setup;
  private readonly path: string;
  private readonly callId = "c-" + crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  private readonly listeners = new Set<() => void>();
  private readonly closed = new AbortController();
  private readonly transcript = new VoiceTranscript();
  private readonly delegated = new Set<string>();
  private readonly submitted = new Map<string, Submitted>();
  private observation = 0;
  private snapshot: CallState = { status: "starting", muted: false };
  private started = false;
  private ready = false;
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
  private closing?: Timer;
  private hangUp = false;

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

  async start() {
    if (this.started || this.ended) return;
    this.started = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false,
      });
      if (this.ended) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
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
        if (this.ready) void this.play();
      };
      rtc.addTrack(track, stream);
      this.handshake = setTimeout(() => this.fail(), 30_000);
      const offer = await rtc.createOffer();
      if (this.ended) return;
      await rtc.setLocalDescription(offer);
      await gathered(rtc, this.closed.signal);
      if (this.ended) return;
      const sdp = rtc.localDescription?.sdp;
      if (!sdp) return this.fail();
      const reply = await this.setup.post(this.path + "/call/openai", { threadId: this.setup.threadId, sdp });
      if (this.ended) return;
      const answer = answerSchema.safeParse(reply.data);
      if (reply.status !== 200 || !answer.success) return this.fail();
      await rtc.setRemoteDescription({ type: "answer", sdp: answer.data.sdp });
    } catch (err) {
      this.fail(err instanceof Error ? MIC_ERRORS[err.name] : undefined);
    }
  }

  private dropped() {
    const voice = this.setup.sound.voice;
    return voice.paused || voice.ended || voice.error || voice.srcObject !== this.remote?.stream;
  }

  private async play() {
    const voice = this.setup.sound.voice;
    const remote = this.remote;
    if (!this.ready || !remote || voice.muted || this.ended) return;
    if (remote.track.readyState === "ended" || !remote.stream.active) return this.fail();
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
    if (noSound !== this.snapshot.noSound) this.set({ noSound });
  }

  private send(type: string, payload?: Update) {
    if (!this.ready || this.ended || this.events?.readyState !== "open") return;
    try {
      this.events.send(JSON.stringify({ type, event_id: crypto.randomUUID(), ...payload }));
    } catch {
      this.fail();
    }
  }

  private update(id: string, content: string, speak = false) {
    const audible = speak && !this.setup.sound.voice.muted && !this.snapshot.noSound;
    this.send(audible ? "session.commentary.append" : "session.thinking.append", { delegation_id: id, content });
  }

  private receive(raw: string) {
    let parsed;
    try { parsed = liveEvent.safeParse(JSON.parse(raw)); } catch { return; }
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.type === "session.closed") {
      if (!this.ended) this.finish();
      this.release();
      return;
    }
    if (this.ended && (!this.hangUp || event.type !== "session.input_transcript.delta")) return;
    if (event.type === "session.error" || event.type === "error") return this.fail();
    if (event.type === "session.started" && !this.ready) {
      clearTimeout(this.handshake);
      this.ready = true;
      this.set({ status: "listening", startedAt: Date.now() });
      if (this.snapshot.muted) this.mute(true);
      void this.play();
      return;
    }
    if (!this.ready) return;
    if (event.type === "session.delegation.created") {
      const id = event.delegation.id;
      if (this.delegated.has(id)) return;
      this.delegated.add(id);
      this.update(id, "");
      if (this.ended) return;
      const turn = this.transcript.begin(event.offset_ms, this.snapshot.muted);
      if (turn) {
        this.turns.push({ id, ...turn, readyAt: performance.now() + SETTLE_MS });
        void this.settle();
      }
      return;
    }
    if (!("delta" in event)) return;
    const user = event.type === "session.input_transcript.delta";
    if (user && this.transcript.omit(event.start_ms, event.end_ms, this.snapshot.muted)) {
      this.turns = this.turns.filter(turn => event.start_ms > turn.through || event.end_ms <= turn.from);
      void this.settle();
      return;
    }
    const added = this.transcript.add(event, user ? "user" : "voice");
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
    if (added.quiet) this.interrupt();
    const { caption } = added;
    const status = this.setup.sound.voice.muted ? "paused" : caption.who === "user" ? "listening" : "speaking";
    this.set({ caption, status });
  }

  // Live has no final transcript event. Let late input settle during the acknowledgment interval.
  private async settle() {
    clearTimeout(this.settling);
    if (this.sending) return;
    while (!this.ended) {
      const index = this.turns.findIndex(t => t.readyAt !== undefined);
      const turn = this.turns[index];
      if (turn?.readyAt === undefined) return;
      const wait = turn.readyAt - performance.now();
      if (wait > 0) {
        this.settling = setTimeout(() => this.settle(), Math.ceil(wait));
        return;
      }
      turn.readyAt = undefined;
      const { requests, withdrawn } = this.transcript.pending(this.turns, false);
      if (turn.through === withdrawn) {
        this.turns.splice(0, index + 1);
        continue;
      }
      const request = requests[0];
      if (request?.through !== turn.through) continue;
      this.transcript.sent(request.correctedThrough ?? turn.through);
      this.turns.splice(0, index + 1);
      this.sending = this.submit(turn.id, request.text);
      await this.sending;
      this.sending = undefined;
    }
  }

  private async submit(id: string, text: string) {
    const sendId = OPENAI_SEND_PREFIX + crypto.randomUUID();
    const { threadId } = this.setup;
    const job: Submitted = { id, order: text, quiet: this.snapshot.muted || this.setup.sound.voice.muted };
    this.submitted.set(sendId, job);
    let refused = false;
    try {
      const { status, data } = await this.setup.post(this.path + "/messages", {
        threadId, sendId, text, deliver: "after", call: { id: this.callId, order: true },
      });
      if (job.settled) return;
      refused = data.cancelled === true || data.dispatchFailed === true || (status >= 400 && status < 500);
      if (status === 202 && data.ok === true && data.threadId === threadId && !data.cancelled && !data.dispatchFailed) {
        this.update(id, data.queued ? "Request queued." : "Request accepted. The outcome is unknown.");
        return;
      }
    } catch {
      // A lost receipt must not cause a second order.
    }
    if (job.settled || (!refused && job.received)) return;
    if (refused) this.submitted.delete(sendId);
    job.notice = { kind: refused ? "notSent" : "unconfirmed", text };
    this.setup.delivery?.(sendId, job.notice);
    if (this.ended) return;
    this.set({ notice: job.notice });
    this.update(id, "Delivery not confirmed. Check the chat before trying again.");
  }

  cancelled(ids: string[]) {
    for (const sendId of ids) {
      const job = this.submitted.get(sendId);
      if (!job || this.ended) continue;
      job.settled = true;
      this.submitted.delete(sendId);
      if (job.notice) this.setup.delivery?.(sendId, undefined);
      this.set({ notice: { kind: "notSent", text: job.order, why: "cancelled" } });
      this.update(job.id, "Queued request cancelled before it ran.");
    }
  }

  async observe(messages: readonly Message[], busy: boolean, proof?: VoiceAnswer) {
    if (!this.submitted.size || this.ended) return;
    if (proof) {
      if (proof.callId !== this.callId || proof.botId !== this.setup.botId || proof.threadId !== this.setup.threadId) return;
      const job = this.submitted.get(proof.sendId);
      if (!job || job.quiet) return;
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
          row.webhook || row.from || row.roomEcho || row.takenHome || row.turnLineId || row.roomReplyId ||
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
      if (!job || job.settled || job.proof) continue;
      job.settled = true;
      this.update(job.id, "There is a reply in the selected chat. Do not describe its contents or assume success.", !job.quiet);
    }
    if (busy) return;
    for (const [sendId, job] of this.submitted) {
      if (!job.proof) continue;
      if (job.quiet || this.snapshot.noSound || this.snapshot.muted || this.setup.sound.voice.muted) {
        job.proof = undefined;
        continue;
      }
      const answer = await answerText(messages, job.proof, job.order).catch(() => undefined);
      if (this.ended || observation !== this.observation) return;
      if (answer === null) continue;
      job.proof = undefined;
      if (!answer || this.submitted.get(sendId) !== job || job.quiet || this.snapshot.muted ||
          this.setup.sound.voice.muted || this.snapshot.noSound) continue;
      job.settled = true;
      this.submitted.delete(sendId);
      this.update(job.id, JSON.stringify({ answer }), true);
    }
  }

  mute(muted: boolean) {
    if (this.ended) return;
    for (const track of this.mic?.getAudioTracks() ?? []) track.enabled = !muted;
    if (muted) {
      for (const job of this.submitted.values()) job.quiet = true;
      this.transcript.mute();
    }
    this.set({ muted });
    this.send(muted ? "session.input_audio.mute" : "session.input_audio.unmute");
  }

  interrupt() {
    if (this.ended || this.setup.sound.voice.muted) return;
    for (const job of this.submitted.values()) job.quiet = true;
    this.setup.sound.voice.muted = true;
    this.set({ status: "paused", noSound: undefined });
    this.send("session.instructions.append", { delegation_id: null, content: "Stay silent until speech resumes. Discard the interrupted answer." });
  }

  resume() {
    if (this.ended) return;
    const { voice, ctx } = this.setup.sound;
    const quiet = voice.muted;
    voice.muted = false;
    this.set({ status: "listening" });
    if (quiet) this.send("session.instructions.append", { delegation_id: null, content: "Speech is enabled again. Wait for a new question. Never replay earlier speech." });
    void ctx.resume().catch(() => {});
    void this.play();
  }

  private fail(message?: string) {
    if (this.ended) return;
    this.finish(message ?? (this.setup.korean ? "OpenAI 음성 연결을 확인해 주세요." : "Check the OpenAI voice connection."));
    this.release();
  }

  revoke() {
    this.transcript.clear();
    this.end(false);
    this.hangUp = false;
    this.release();
  }

  end(sendWords = true) {
    if (this.ended) return;
    const wait = this.ready && this.events?.readyState === "open";
    if (sendWords && this.ready) this.hangUp = true;
    if (wait) this.send("session.close");
    if (this.ended) return;
    this.finish();
    if (wait) this.closing = setTimeout(() => this.release(), 1_500);
    else this.release();
  }

  private finish(error?: string) {
    this.closed.abort();
    clearTimeout(this.handshake);
    clearTimeout(this.settling);
    this.submitted.clear();
    for (const track of this.mic?.getTracks() ?? []) track.stop();
    const { ctx, voice } = this.setup.sound;
    this.remote = undefined;
    voice.pause();
    voice.srcObject = null;
    void ctx.close().catch(() => {});
    this.set({ status: error ? "failed" : "ended", error, caption: undefined, pending: undefined });
  }

  private release() {
    clearTimeout(this.closing);
    const words = this.hangUp ? this.transcript.pending(this.turns, true).requests.map(request => request.text) : [];
    this.hangUp = false;
    this.turns.length = 0;
    const lines = this.transcript.drain(this.snapshot.startedAt ?? Date.now());
    const channel = this.events;
    this.events = undefined;
    if (channel) {
      channel.onclose = null;
      channel.onmessage = null;
      channel.close();
    }
    this.rtc?.close();
    this.rtc = undefined;
    if (lines.length) void this.save(lines, words);
  }

  private async save(lines: CallLine[], words: string[]) {
    const { post, botId, threadId } = this.setup;
    const write = (batch: CallLine[]) => post(this.path + "/call/lines", {
      threadId, callId: this.callId, recordOnly: true, lines: batch,
    }).catch(() => undefined);
    for (let i = 0; i < lines.length; i += 50) {
      const saved = await write(lines.slice(i, i + 50));
      if (saved && [403, 404, 412].includes(saved.status)) return;
    }
    if (this.sending) await this.sending;
    for (const text of words) {
      if (!text) continue;
      const result = await sendPlain(post, botId, threadId, text, crypto.randomUUID());
      if (!reached(result)) await write([{ who: "notice", text: told(result, text), at: Date.now() }]);
    }
  }
}
