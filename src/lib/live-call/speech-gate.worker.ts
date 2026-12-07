// Silero VAD off the call's thread: mic frames in, the start and end of his speech out.
import * as ort from "onnxruntime-web/wasm";
import wasm from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { LIVE_VAD } from "../../../shared/live-call";
import model from "./silero-vad.onnx?url";
import type { SpeechInput, SpeechResult } from "./speech-gate";
import { CHUNK, CONTEXT, SpeechTurns } from "./speech-turns";

ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = { wasm };

const turns = new SpeechTurns(LIVE_VAD.silenceDurationMs);
const queue: Float32Array[] = [];
const session = ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
const sr = new ort.Tensor("int64", BigInt64Array.from([16_000n]), []);
let state: ort.Tensor = new ort.Tensor("float32", new Float32Array(2 * 128), [2, 1, 128]);
let running = false;
let failed = false;
// Samples scored so far: each start or end says where in his audio it was heard.
let heard = 0;
let quietAt = 0;

async function drain() {
  if (running || failed) return;
  running = true;
  try {
    const vad = await session;
    while (queue.length) {
      const out = await vad.run({ input: new ort.Tensor("float32", queue.shift()!, [1, CONTEXT + CHUNK]), state, sr });
      state = out.stateN!;
      heard += CHUNK;
      const speaking = turns.score(Number(out.output!.data[0]));
      if (speaking === true) {
        quietAt = 0;
        self.postMessage({ speaking, at: heard } satisfies SpeechResult);
      } else if (speaking === false) quietAt = heard;
    }
    if (quietAt) self.postMessage({ speaking: false, at: quietAt, through: heard } satisfies SpeechResult);
  } catch {
    failed = true;
    queue.length = 0;
    self.postMessage({ failed: true } satisfies SpeechResult);
  }
  running = false;
}

self.onmessage = ({ data }: MessageEvent<SpeechInput>) => {
  if (failed) return;
  if ("endedAt" in data) {
    if (data.endedAt === quietAt) quietAt = 0;
    return;
  }
  queue.push(...turns.chunks(new Int16Array(data)));
  void drain();
};
