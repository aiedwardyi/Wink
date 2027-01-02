import { CAPTURE_WORKLET } from "./capture-worklet";

const RATE = 16_000;
const LOUD = 1_000;
// Frames are 40 ms. A longer silence is cut to this many before and after the words, so the call catches up.
const PAUSE_FRAMES = 10;
const LEAD_FRAMES = 5;
const SPEED = 1.2;
// Nobody talks for five seconds without a quieter moment, so that much even sound is noise.
const STEADY_FRAMES = 125;

/** Keeps what the caller says while the call still connects and plays it into the line once it is open. */
export class EarlySpeech {
  private readonly ctx: AudioContext;
  private readonly track: MediaStreamTrack;
  private readonly sender: RTCRtpSender;
  private readonly source: MediaStreamAudioSourceNode;
  private node?: AudioWorkletNode;
  private line?: MediaStreamAudioDestinationNode;
  private frames: Int16Array[] = [];
  private lead: Int16Array[] = [];
  private quiet = PAUSE_FRAMES;
  private peaks: number[] = [];
  private playedUntil = 0;
  private loudFrames = 0;
  private finishing = false;
  private done = false;

  static hold(ctx: AudioContext, stream: MediaStream, sender: RTCRtpSender | undefined) {
    const track = stream.getAudioTracks()[0];
    if (!track || !sender?.replaceTrack || !ctx.audioWorklet) return;
    return new EarlySpeech(ctx, stream, track, sender);
  }

  private constructor(ctx: AudioContext, stream: MediaStream, track: MediaStreamTrack, sender: RTCRtpSender) {
    this.ctx = ctx;
    this.track = track;
    this.sender = sender;
    this.source = ctx.createMediaStreamSource(stream);
    // Nothing goes out before the session starts, so no word can arrive twice.
    this.swap(null);
    void this.listen();
  }

  private swap(track: MediaStreamTrack | null) {
    void this.sender.replaceTrack(track).catch(() => {});
  }

  private async listen() {
    const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
    try {
      await this.ctx.audioWorklet.addModule(url);
    } catch {
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
    if (this.done) return;
    this.node = new AudioWorkletNode(this.ctx, "capture-16k");
    this.node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => this.take(new Int16Array(event.data));
    this.source.connect(this.node);
  }

  private take(frame: Int16Array) {
    if (this.done) return;
    const peak = frame.reduce((most, sample) => Math.max(most, Math.abs(sample)), 0);
    this.peaks = [...this.peaks.slice(1 - STEADY_FRAMES), peak];
    if (peak > LOUD) {
      this.loudFrames++;
      this.frames.push(...this.lead, frame);
      this.lead = [];
      this.quiet = 0;
    } else if (this.quiet < PAUSE_FRAMES) {
      this.frames.push(frame);
      this.quiet++;
    } else {
      this.lead.push(frame);
      if (this.lead.length > LEAD_FRAMES) this.lead.shift();
    }
    if (this.line) this.play(this.finishing);
  }

  /** Words are held, not a click: one loud frame is the tap on End. */
  get talked() { return !this.done && this.loudFrames > 1; }

  /** The session started. */
  open() {
    if (this.done) return;
    if (!this.frames.length) return this.direct();
    this.line = this.ctx.createMediaStreamDestination();
    this.swap(this.line.stream.getAudioTracks()[0] ?? null);
    this.play(true);
  }

  handOver() {
    const frames = this.frames.map(frame => frame.slice().buffer);
    this.direct();
    return frames;
  }

  /** The last moments hold nothing above a noise that never stops. */
  private get steady() {
    return this.peaks.length === STEADY_FRAMES && Math.max(...this.peaks.slice(-2 * PAUSE_FRAMES)) <= 2 * Math.min(...this.peaks);
  }

  private play(all = false) {
    const caughtUp = this.left < 100;
    const paused = this.quiet >= PAUSE_FRAMES;
    // A few frames at a time, so their edges are not heard.
    if (this.frames.length >= PAUSE_FRAMES || ((all || paused || caughtUp) && this.frames.length >= (all || paused ? 1 : 3))) {
      const buffer = this.ctx.createBuffer(1, this.frames.length * this.frames[0]!.length, RATE);
      const samples = buffer.getChannelData(0);
      let at = 0;
      for (const frame of this.frames) for (const sample of frame) samples[at++] = sample / 32_768;
      this.frames = [];
      const player = this.ctx.createBufferSource();
      player.buffer = buffer;
      const speed = player.playbackRate.value = caughtUp && !all ? 1 : SPEED;
      player.connect(this.line!);
      const start = Math.max(this.playedUntil, this.ctx.currentTime + 0.02);
      player.start(start);
      this.playedUntil = start + buffer.duration / speed;
      // Only in a pause, so no word is lost. In steady noise that is a moment without a voice above it.
      if (caughtUp && !all && this.steady) this.direct();
    } else if (paused && !this.left) this.direct();
  }

  /** How long until all of it is out, in ms. */
  get left() {
    if (this.done || !this.line) return 0;
    return Math.max(0, this.playedUntil - this.ctx.currentTime) * 1000;
  }

  /** How long it has been out, in ms. */
  get since() { return this.line ? Math.max(0, this.ctx.currentTime - this.playedUntil) * 1000 : Infinity; }

  /** The caller pressed End. What was said is still on its way. */
  finish() {
    // Its last frames can land after this, and no more come to fill a batch.
    this.finishing = true;
    if (this.line) this.play(true);
    this.source.disconnect();
  }

  /** From here on the microphone itself is on the line. */
  direct() {
    if (this.done) return;
    this.done = true;
    this.source.disconnect();
    this.node?.disconnect();
    this.frames = [];
    this.swap(this.track);
  }
}
