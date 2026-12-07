import { afterEach, expect, it, vi } from "vitest";

import { SileroGate, type SpeechInput, type SpeechResult } from "./speech-gate";
import { CONTEXT } from "./speech-turns";

vi.mock("onnxruntime-web/wasm", () => ({
  env: { wasm: {} },
  Tensor: class {
    constructor(_type: string, readonly data: Float32Array) {}
  },
  InferenceSession: {
    async create() {
      return {
        async run({ input }: { input: { data: Float32Array } }) {
          const speech = input.data.subarray(CONTEXT).some((sample) => sample !== 0);
          return { output: { data: [speech ? 0.9 : 0.1] } };
        },
      };
    },
  },
}));

afterEach(() => vi.unstubAllGlobals());

it("only ends the final silence when quiet speech resumes in queued mic audio", async () => {
  const pending: SpeechInput[] = [];
  const gate = new SileroGate();
  const edges = vi.fn();
  gate.onSpeech = edges;
  let client: { onmessage: (event: { data: SpeechResult }) => void };
  const results = vi.fn((data: SpeechResult) => client.onmessage({ data }));
  const scope = { onmessage: (_event: { data: SpeechInput }) => {}, postMessage: results };
  vi.stubGlobal("Worker", class {
    onmessage = (_event: { data: SpeechResult }) => {};
    constructor() { client = this; }
    postMessage(data: SpeechInput) { pending.push(data); }
  });
  vi.stubGlobal("self", scope);
  await import("./speech-gate.worker");

  const capture = (frames: number, peak: number) => {
    for (let i = 0; i < frames; i += 1) gate.push(new Int16Array(640).fill(peak).buffer);
  };
  const deliver = (frames: number) => {
    for (const data of pending.splice(0, frames)) scope.onmessage({ data });
  };

  capture(8, 0);
  capture(30, 850);
  capture(40, 0);
  capture(21, 850);
  deliver(78);
  await vi.waitFor(() => expect(results).toHaveBeenCalledWith(expect.objectContaining({ speaking: false })));
  expect(edges.mock.calls.map(([speaking]) => speaking)).toEqual([true]);

  capture(91, 850);
  capture(45, 0);
  deliver(pending.length - 7);
  await vi.waitFor(() => expect(results.mock.calls.filter(([data]) => "speaking" in data && !data.speaking)).toHaveLength(2));
  expect(edges.mock.calls.map(([speaking]) => speaking)).toEqual([true, true]);

  deliver(pending.length);
  await vi.waitFor(() => expect(edges.mock.calls.map(([speaking]) => speaking)).toEqual([true, true, false]));
  expect(pending).toEqual([{ endedAt: edges.mock.lastCall?.[1] }]);
});
