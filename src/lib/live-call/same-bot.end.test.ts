import { expect, it, vi } from "vitest";

import { SameBotCall } from "./same-bot";
import { route } from "./gemini";
import type { LiveEvents } from "./engine";

const words = (s: string) => s.match(/[\p{L}\p{N}]+/gu) ?? [];
const next = (n: number) => () => ((n = (Math.imul(n, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const modes = ["starting", "ready", "mid-speech", "quiet", "speaking", "read", "mute", "missing", "late", "pieces", "lost", "interrupt", "resume", "turn", "early", "long", "pause", "unmarked"];
function inputs(seed: number) {
  const random = next(seed ^ 0x74338f);
  const pick = <T>(a: T[]) => a[Math.floor(random() * a.length)];
  const mode = modes[seed % modes.length];
  const ko = random() < .4;
  const first = ko ? "정원 조명을 켜줘" : "light the garden";
  const last = ko ? " 그리고 창문을 닫아줘" : " then close windows";
  const period = mode === "unmarked" || random() < .6;
  const pause = pick([0, 1, 45, 680, 1199, 1200, 1201, 1900, 2999, 3000, 3001, 5600, Math.floor(random() * 16000)]);
  const mark = mode === "unmarked" ? undefined : pick([undefined, false, undefined, true]);
  return { seed, mode, first: first + (period ? "." : ""), last, pause, mark, split: Math.floor(random() * (first.length - 1)) + 1,
    delay: pick([0, 40, 170, 600, 1199, 2999, 3000, 3001, 4500]), silence: 450 + Math.floor(random() * 1000) };
}

async function replay(row: ReturnType<typeof inputs>) {
  const { mode, first, last, mark, split, pause, delay, silence } = row;
  let events!: LiveEvents;
  let mic!: (pcm: ArrayBuffer) => void;
  let socket: number | undefined, audioClosed: number | undefined, end = 0, samples = 0, serverEnds = 0;
  const actual: string[] = [], ids: string[] = [], expected: string[] = [];
  const gate = { push() {}, close() {}, onSpeech(_on: boolean, _at: number) {} };
  const audio = { playing: false, async capture(send: typeof mic) { mic = send; }, stopMic() {}, async heal() { return true; },
    play() { this.playing = true; }, endTurn() {}, tune() {}, flush() { this.playing = false; }, close() { audioClosed = Date.now(); },
    boop() {}, heardShare: () => 1, micLevel: () => 0, onIdle() {}, onStart() {} };
  const engine = { connect(_: unknown, handler: LiveEvents) { events = handler; }, sendAudio() {}, sendText() {}, sendContext() {},
    audioPaused() {}, sendToolResult() {}, close() { socket = Date.now(); } };
  const call = new SameBotCall({ botId: "fern", engine: () => engine, audio, gate,
    post: async (url) => {
      if (url.endsWith("/end")) serverEnds++;
      return { status: 200, data: { callId: "c-0123456789ab", token: "fixture", model: "test" } };
    }, send: (text, id) => { actual.push(text); ids.push(id); } });
  const turn = { answering: false };
  const content = (serverContent: Parameters<typeof route>[0]["serverContent"]) => route({ serverContent }, events, turn);
  const hear = (text: string, finished?: boolean) => content({ inputTranscription: { text, finished } });
  const tick = (ms: number) => vi.advanceTimersByTime(ms);
  const speak = (text: string) => {
    const pcm = new Int16Array(1600).fill(4200);
    mic(pcm.buffer);
    if (!call.state().muted) {
      samples += pcm.length;
      expected.push(...words(text));
      gate.onSpeech(true, samples);
    }
  };
  const quiet = () => {
    mic(new Int16Array(silence * 16).buffer);
    samples += silence * 16;
    tick(silence);
    gate.onSpeech(false, samples);
  };
  const hang = () => { end = Date.now(); call.end(); };
  const start = call.start();
  if (mode === "starting") hang();
  await start;
  if (mode === "ready") hang();
  if (!end) {
    events.ready();
    if (["speaking", "read", "interrupt"].includes(mode)) {
      speak("describe tulips");
      hear("describe tulips", true);
      content({ turnComplete: true });
      call.observe({ busy: false, messages: [
        { id: "u", role: "user", kind: "text", text: "describe tulips", at: 1, sendId: ids[0] },
        { id: "b", role: "bot", kind: "text", text: "Purple flowers bloom.", at: 2 },
      ] });
      content({ outputTranscription: { text: "Purple flowers bloom." } });
      if (mode === "speaking") events.audio(new Int16Array(320));
    }
    if (mode === "mute") { call.mute(true); speak("hidden"); call.mute(false); }
    const two = ["pieces", "unmarked", "resume", "turn", "long"].includes(mode);
    speak(first + (two ? last : ""));
    if (!["late", "missing", "early"].includes(mode)) {
      hear(first.slice(0, split));
      if (mode === "mid-speech") hang();
      tick(mode === "mid-speech" ? delay : 10);
      hear(first.slice(split), two ? (mode === "unmarked" ? undefined : false) : mark);
    }
    if (!end) {
      if (mode === "interrupt") content({ interrupted: true });
      if (mode === "early") hang();
      else {
        quiet();
        if (mode === "mute") call.mute(true);
        if (mode === "pause") {
          tick(pause);
          speak(last);
          hear(last, true);
          quiet();
        }
        if (mode === "long") tick(3400);
        else tick(pause);
        if (mode === "resume") { hear(last, true); content({ turnComplete: true }); }
        hang();
      }
    }
    if (mode === "lost") events.closed(1006, "fixture");
    tick(delay);
    if (mode === "late" || mode === "early") hear(first, true);
    if (mode === "mid-speech" || mode === "interrupt") content({ turnComplete: true });
    if (two && mode !== "resume") {
      hear(last, mode === "turn" ? undefined : true);
      if (mode === "turn") content({ turnComplete: true });
    }
  }
  tick(3100);
  await Promise.resolve();
  const late = delay >= 3_000;
  let available = expected;
  if (mode === "missing" || (late && (mode === "early" || mode === "late"))) available = [];
  else if (late && mode === "mid-speech") available = words(first.slice(0, split)).filter(word => expected.includes(word));
  else if (late && ["pieces", "unmarked", "turn", "long"].includes(mode)) available = words(first);
  const closeMs = socket == null ? (events ? -1 : 0) : socket - end;
  expect(words(actual.join(" ")), String(row.seed)).toEqual(available);
  expect(audioClosed, String(row.seed)).toBe(end);
  expect(serverEnds, String(row.seed)).toBe(1);
  expect(closeMs, String(row.seed)).toBeGreaterThanOrEqual(0);
  expect(closeMs, String(row.seed)).toBeLessThanOrEqual(3_000);
}

it("delivers the words received by the deadline once and in order across 500 calls", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  try {
    for (let seed = 0; seed < 500; seed++) await replay(inputs(seed));
  } finally {
    vi.useRealTimers();
  }
});
