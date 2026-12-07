import { afterEach, expect, it, vi } from "vitest";

import { SileroGate, type SpeechInput, type SpeechResult } from "./speech-gate";

afterEach(() => vi.unstubAllGlobals());

it("only forwards the final silence when quiet speech resumes in queued mic audio", () => {
  let reply!: (data: SpeechResult) => void;
  const post = vi.fn();
  vi.stubGlobal("Worker", class {
    onmessage?: (event: { data: SpeechResult }) => void;
    constructor() { reply = (data) => this.onmessage?.({ data }); }
    postMessage(data: SpeechInput) { post(data); }
  });

  const gate = new SileroGate();
  const edges = vi.fn();
  gate.onSpeech = edges;
  const capture = (frames: number, peak: number) => {
    for (let i = 0; i < frames; i += 1) gate.push(new Int16Array(640).fill(peak).buffer);
  };

  capture(8, 0);
  capture(30, 850);
  capture(40, 0);
  capture(21, 850);
  reply({ speaking: true, at: 10_240 });
  reply({ speaking: false, at: 41_472, through: 49_664 });
  expect(edges.mock.calls).toEqual([[true, 10_240]]);

  capture(91, 850);
  capture(45, 0);
  reply({ speaking: true, at: 54_784 });
  reply({ speaking: false, at: 141_312, through: 145_920 });
  expect(edges.mock.calls).toEqual([[true, 10_240], [true, 54_784]]);

  reply({ speaking: false, at: 141_312, through: 150_016 });
  reply({ speaking: false, at: 141_312, through: 150_016 });
  expect(edges.mock.calls).toEqual([[true, 10_240], [true, 54_784], [false, 141_312]]);
  expect(post).toHaveBeenCalledTimes(236);
  expect(post).toHaveBeenLastCalledWith({ endedAt: 141_312 });
});
