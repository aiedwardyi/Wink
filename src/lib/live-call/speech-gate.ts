// Hears when he starts and stops talking from the mic itself, so the call never waits on Google to notice.
import { CHUNK } from "./speech-turns";

export type SpeechResult =
  | { speaking: true; at: number }
  | { speaking: false; at: number; through: number }
  | { failed: true };
export type SpeechInput = ArrayBuffer | { endedAt: number };

export type SpeechGate = {
  /** 16 kHz PCM16 mono, the frames the voice gets; read only. */
  push(pcm: ArrayBuffer): void;
  close(): void;
  onFailure?: () => void;
  /** `at` counts the samples pushed up to where it was heard. */
  onSpeech: (speaking: boolean, at: number) => void;
};

/** Silero in a Worker, started by the first frame: nothing loads before the voice is ready. A gate that fails goes quiet and the call runs as before. */
export class SileroGate implements SpeechGate {
  private worker?: Worker;
  private done = false;
  private samples = 0;
  private endedAt = 0;
  onSpeech: (speaking: boolean, at: number) => void = () => {};

  onFailure?: () => void;

  private fail() {
    if (this.done) return;
    this.close();
    this.onFailure?.();
  }

  push(pcm: ArrayBuffer) {
    if (this.done || !("Worker" in globalThis)) return;
    if (!this.worker) {
      const worker = new Worker(new URL("./speech-gate.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<SpeechResult>) => {
        if (this.done) return;
        if ("failed" in data) return this.fail();
        if (!data.speaking) {
          // A newer onset can still be waiting in a chunk already sent to the worker.
          if (this.samples - data.through >= CHUNK || data.at <= this.endedAt) return;
          this.endedAt = data.at;
          worker.postMessage({ endedAt: data.at } satisfies SpeechInput);
        }
        this.onSpeech(data.speaking, data.at);
      };
      worker.onerror = () => this.fail();
      this.worker = worker;
    }
    this.samples += pcm.byteLength / 2;
    this.worker.postMessage(pcm);
  }

  close() {
    this.done = true;
    this.worker?.terminate();
    this.worker = undefined;
  }
}
