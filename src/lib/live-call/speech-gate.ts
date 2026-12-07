// Hears when he starts and stops talking from the mic itself, so the call never waits on Google to notice.

export type SpeechGate = {
  /** 16 kHz PCM16 mono, the frames the voice gets; read only. */
  push(pcm: ArrayBuffer): void;
  close(): void;
  /** `at` counts the samples pushed up to where it was heard. */
  onSpeech: (speaking: boolean, at: number) => void;
};

/** Silero in a Worker, started by the first frame: nothing loads before the voice is ready. A gate that fails goes quiet and the call runs as before. */
export class SileroGate implements SpeechGate {
  private worker?: Worker;
  private done = false;
  onSpeech: (speaking: boolean, at: number) => void = () => {};

  push(pcm: ArrayBuffer) {
    if (this.done || !("Worker" in globalThis)) return;
    if (!this.worker) {
      const worker = new Worker(new URL("./speech-gate.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = ({ data }: MessageEvent<{ speaking?: boolean; at?: number; failed?: true }>) => {
        if (data.failed) return this.close();
        if (data.speaking !== undefined && !this.done) this.onSpeech(data.speaking, data.at!);
      };
      worker.onerror = () => this.close();
      this.worker = worker;
    }
    this.worker.postMessage(pcm);
  }

  close() {
    this.done = true;
    this.worker?.terminate();
    this.worker = undefined;
  }
}
