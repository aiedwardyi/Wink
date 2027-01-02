import { expect, it } from "vitest";
import { fitRoom } from "./fit-room.ts";
import { tidyNote } from "./tidy-note.ts";
import { buildResumeFallback, replayLine, type ReplayMessage } from "./turn-context.ts";

const u = (text: string) => ({ role: "user", text } as const);
const a = (text: string) => ({ role: "assistant", text } as const);
const note = (text: string) => ({ ...u(text), helper: true as const });
const hook = { driverKind: "claudeAgent", model: "m", summarized: false };

function retry(rows: ReplayMessage[], nativeHistory = false) {
  const prompt = "go";
  const fallback = buildResumeFallback({ text: prompt, transcript: rows });
  const history = () => rows.map(r => ({ ...r, text: replayLine(r) }));
  const fixed = fallback.length - history().map(r => r.text).join("\n").length;
  return fitRoom({
    window: 8192, system: "s".repeat(28672 - 1540 - fixed),
    ownTools: false, held: 1, text: prompt, prompt,
    fallback, history, nativeHistory, record: [],
  });
}

it("keeps the answer behind remember that", () => {
  const result = retry([
    u("x".repeat(1400)), note("progress"),
    a("Choose amber".padEnd(300, "!")),
    u("remember that"), a("OK"),
  ]);
  expect(result.fallback).toContain("Choose amber");
});

it("keeps the result when skipping a huge report", () => {
  const transcript = [
    u("Run tests"), a("Started."),
    note("x".repeat(4000)),
    note("Result: FAILED".padEnd(300, "!")),
  ];
  expect(tidyNote({ ...hook, transcript, room: 1000 }).join("\n")).toContain("Result: FAILED");
});

it("does not bill an omission as a native message", () => {
  const pair = (s: string) => [u(s.repeat(345)), a(s.repeat(340))];
  const r = retry([note("n".repeat(600)), ...pair("a"), ...pair("b")], true);
  expect(r.nativeHistory?.lines).toHaveLength(4);
});
