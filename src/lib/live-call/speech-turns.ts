// Silero VAD's chunking and its start and end of speech, apart from the model so tests need no runtime.

/** New 16 kHz samples per model run, and the samples it sees again from the run before. */
export const CHUNK = 512;
export const CONTEXT = 64;
const CHUNK_MS = (CHUNK / 16_000) * 1_000;
// Silero's own defaults: speech at 0.5, quiet below 0.35, in between holds.
const SPEECH = 0.5;
const QUIET = 0.35;
// Shorter is a tap or a cough, not a line.
const MIN_SPEECH_MS = 250;

export class SpeechTurns {
  private readonly window = new Float32Array(CONTEXT + CHUNK);
  private filled = CONTEXT;
  private speaking = false;
  private speechMs = 0;
  private quietMs = 0;

  constructor(private readonly silenceMs: number) {}

  /** The worklet's PCM16 frames as model inputs: each its context then a chunk. */
  chunks(pcm: Int16Array): Float32Array[] {
    const out: Float32Array[] = [];
    for (const sample of pcm) {
      this.window[this.filled++] = sample / 32_768;
      if (this.filled < this.window.length) continue;
      out.push(this.window.slice());
      this.window.copyWithin(0, CHUNK);
      this.filled = CONTEXT;
    }
    return out;
  }

  /** One chunk's speech score: true when he starts talking, false once he has been quiet for the silence window. */
  score(p: number): boolean | undefined {
    if (p >= SPEECH) {
      this.quietMs = 0;
      this.speechMs += CHUNK_MS;
      if (!this.speaking && this.speechMs >= MIN_SPEECH_MS) return (this.speaking = true);
      return;
    }
    if (p >= QUIET) return;
    if (!this.speaking) {
      this.speechMs = 0;
      return;
    }
    this.quietMs += CHUNK_MS;
    if (this.quietMs < this.silenceMs) return;
    this.speaking = false;
    this.speechMs = this.quietMs = 0;
    return false;
  }
}
