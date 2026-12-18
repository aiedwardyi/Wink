import { describe, expect, it } from "vitest";

import { CHUNK, CONTEXT, SpeechTurns } from "./speech-turns";

const run = (turns: SpeechTurns, p: number, chunks: number) => Array.from({ length: chunks }, () => turns.score(p)).filter((edge) => edge !== undefined);

describe("SpeechTurns", () => {
  it("re-chunks 640-sample frames into context plus chunk, carrying the context", () => {
    const turns = new SpeechTurns(1_200);
    const frame = Int16Array.from({ length: 640 }, (_, i) => i);
    const first = turns.chunks(frame);
    expect(first).toHaveLength(1);
    expect(first[0]).toHaveLength(CONTEXT + CHUNK);
    expect(first[0]![CONTEXT]).toBe(0);
    expect(first[0]!.at(-1)).toBeCloseTo(511 / 32_768);
    const second = turns.chunks(frame);
    expect(second).toHaveLength(1);
    expect(second[0]![0]).toBeCloseTo((CHUNK - CONTEXT) / 32_768);
    expect(second[0]![CONTEXT]).toBeCloseTo(512 / 32_768);
  });

  it("starts after 250 ms of speech and ends after the silence window", () => {
    const turns = new SpeechTurns(1_200);
    expect(run(turns, 0.9, 7)).toEqual([]);
    expect(run(turns, 0.9, 1)).toEqual([true]);
    expect(run(turns, 0.1, 37)).toEqual([]);
    expect(run(turns, 0.1, 1)).toEqual([false]);
  });

  it("a tap is not speech, and a breath inside a line does not end it", () => {
    const turns = new SpeechTurns(1_200);
    expect(run(turns, 0.9, 3)).toEqual([]);
    expect(run(turns, 0.1, 50)).toEqual([]);
    expect(run(turns, 0.9, 10)).toEqual([true]);
    expect(run(turns, 0.1, 30)).toEqual([]);
    expect(run(turns, 0.9, 1)).toEqual([]);
    expect(run(turns, 0.1, 37)).toEqual([]);
    expect(run(turns, 0.1, 1)).toEqual([false]);
  });
});
