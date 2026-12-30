import { afterEach, expect, it, vi } from "vitest";
import { EarlySpeech } from "./openai-early";

afterEach(() => { vi.unstubAllGlobals(); });

class Port { onmessage?: (event: { data: ArrayBuffer }) => void; }

async function rig() {
  const played: { at: number; samples: number; speed: number }[] = [];
  const mic = { id: "mic" }, line = { id: "line" };
  const port = new Port();
  const ctx = {
    currentTime: 0,
    audioWorklet: { addModule: vi.fn(async () => {}) },
    createMediaStreamSource: () => ({ connect: vi.fn(), disconnect: vi.fn() }),
    createMediaStreamDestination: () => ({ stream: { getAudioTracks: () => [line] } }),
    createBuffer: (_: number, length: number, rate: number) => ({ duration: length / rate, length, getChannelData: () => new Float32Array(length) }),
    createBufferSource: () => {
      const player = { buffer: { length: 0 }, playbackRate: { value: 1 }, connect: vi.fn(), start: (at: number) => played.push({ at, samples: player.buffer.length, speed: player.playbackRate.value }) };
      return player;
    },
  };
  vi.stubGlobal("AudioWorkletNode", class { port = port; disconnect() {} });
  const sender = { replaceTrack: vi.fn(async () => {}) };
  const stream = { getAudioTracks: () => [mic] };
  // SAFETY: the fakes have every member EarlySpeech touches.
  const early = EarlySpeech.hold(ctx as never, stream as never, sender as never)!;
  await vi.waitFor(() => expect(port.onmessage).toBeTypeOf("function"), { interval: 1 });
  const hear = (frames: number, loud: boolean) => {
    for (let i = 0; i < frames; i++) port.onmessage!({ data: new Int16Array(640).fill(loud ? 6_000 : 0).buffer });
  };
  const frames = () => played.reduce((sum, part) => sum + part.samples, 0) / 640;
  return { early, hear, frames, played, ctx, sender, mic, line, port };
}

it("hands the next voice the caller's words once when startup fails", async () => {
  const r = await rig();
  r.hear(3, true);
  const frames = r.early.handOver();
  expect(frames.map(frame => new Int16Array(frame)[0])).toEqual([6_000, 6_000, 6_000]);
  expect(r.early.handOver()).toEqual([]);
  r.early.open();
  expect(r.frames()).toBe(0);
});

it("plays what was said while connecting, whole and in order, then hands over to the microphone", async () => {
  const r = await rig();
  // Nine seconds of speech before the session starts.
  r.hear(225, true);
  expect(r.sender.replaceTrack.mock.calls).toEqual([[null]]);
  r.early.open();
  expect(r.sender.replaceTrack).toHaveBeenLastCalledWith(r.line);
  expect(r.frames()).toBe(225);
  expect(r.early.left).toBeGreaterThan(7_000);
  // The caller talks on. It queues behind.
  r.hear(50, true);
  expect(r.frames()).toBe(275);
  for (let i = 1; i < r.played.length; i++) {
    const last = r.played[i - 1]!;
    expect(r.played[i]!.at).toBeCloseTo(last.at + last.samples / 16_000 / last.speed, 5);
  }
  r.ctx.currentTime = 60;
  r.hear(1, false);
  r.hear(10, false);
  r.ctx.currentTime = 120;
  r.hear(1, false);
  expect(r.sender.replaceTrack).toHaveBeenLastCalledWith(r.mic);
  expect(r.early.left).toBe(0);
});

it("tells words from a click, and forgets them once they are dropped", async () => {
  const r = await rig();
  r.hear(20, false);
  r.hear(1, true);
  expect(r.early.talked).toBe(false);
  r.hear(1, true);
  expect(r.early.talked).toBe(true);
  r.early.direct();
  expect(r.early.talked).toBe(false);
});

it("goes straight to the microphone when nothing was said", async () => {
  const r = await rig();
  r.hear(100, false);
  r.early.open();
  expect(r.sender.replaceTrack).toHaveBeenLastCalledWith(r.mic);
  expect(r.played).toEqual([]);
});

it("shortens a long silence but keeps the words around it", async () => {
  const r = await rig();
  r.hear(10, true);
  r.hear(75, false);
  r.hear(10, true);
  r.early.open();
  expect(r.frames()).toBe(10 + 10 + 5 + 10);
});

/** The same call on a running clock. Every frame carries its own loudness, so a lost one can be told. */
async function talk() {
  const r = await rig();
  const heard = new Map<number, number>();
  let level = 0;
  const line: { level: number; until: number }[] = [];
  r.ctx.createBuffer = (_, length, rate) => {
    const samples = new Float32Array(length);
    return { duration: length / rate, length, getChannelData: () => samples };
  };
  r.ctx.createBufferSource = () => {
    const player = {
      buffer: { length: 0, getChannelData: () => new Float32Array() }, playbackRate: { value: 1 }, connect: vi.fn(),
      start: (at: number) => {
        const samples = player.buffer.getChannelData();
        for (let i = 0; i < samples.length; i += 640) line.push({ level: Math.round(samples[i]! * 32_768), until: at + (i + 640) / 16_000 / player.playbackRate.value });
        return 0;
      },
    };
    return player;
  };
  // SAFETY: the stand-in names no parameter, but EarlySpeech always passes the track.
  const onMic = () => r.sender.replaceTrack.mock.lastCall?.[0 as never] === r.mic;
  const frame = (loud: number) => {
    if (onMic()) return false;
    if (loud) heard.set(loud, r.ctx.currentTime);
    r.ctx.currentTime += 0.04;
    r.port.onmessage!({ data: new Int16Array(640).fill(loud).buffer });
    return !onMic();
  };
  // Every eighth frame is the soft moment between two syllables.
  const speak = (frames: number) => { for (let i = 0; i < frames && frame(++level % 8 ? 2_000 + level : 500); i++); };
  const pause = (frames: number) => { for (let i = 0; i < frames && frame(0); i++); };
  /** Frames said before the switch that the line did not finish. */
  const lost = () => [...heard.keys()].filter(key => !line.some(part => part.level === key && part.until <= r.ctx.currentTime + 1e-9)).length;
  return { ...r, line, onMic, frame, speak, pause, lost };
}

it("loses no word of 200 calls whose caller talks while the call connects and talks on", async () => {
  let seed = 7;
  const between = (from: number, to: number) => { seed = seed * 48_271 % 2_147_483_647; return Math.round((from + seed / 2_147_483_647 * (to - from)) * 25); };
  const lost: number[] = [];
  let slowest = 0;
  for (let call = 0; call < 200; call++) {
    const r = await talk();
    r.speak(between(1, 4));
    r.early.open();
    const from = r.ctx.currentTime;
    for (let i = 0; i < 50 && !r.onMic(); i++) {
      r.speak(between(1, 3));
      r.pause(between(0.15, 0.8));
    }
    expect(r.onMic()).toBe(true);
    slowest = Math.max(slowest, r.ctx.currentTime - from);
    if (r.lost()) lost.push(r.lost() * 40);
  }
  expect(lost).toEqual([]);
  expect(slowest).toBeLessThan(90);
});

it("keeps up without a gap while the caller talks on", async () => {
  const r = await talk();
  r.speak(50);
  r.early.open();
  r.speak(400);
  expect(r.onMic()).toBe(false);
  for (let i = 1; i < r.line.length; i++) expect(r.line[i]!.until - r.line[i - 1]!.until).toBeLessThan(0.045);
  expect(r.early.left).toBeLessThan(500);
});

it("hands over in noise that never stops, once nobody talks above it", async () => {
  const r = await talk();
  let seed = 3;
  const noise = () => { seed = seed * 48_271 % 2_147_483_647; return 1_500 + seed % 900; };
  for (let i = 0; i < 50; i++) r.frame(noise());
  r.early.open();
  // Someone talks over it for ten seconds.
  const said: number[] = [];
  for (let i = 0; i < 250; i++) {
    const level = i % 8 > 5 ? noise() : 6_000 + i;
    if (level >= 6_000) said.push(level);
    r.frame(level);
  }
  expect(r.onMic()).toBe(false);
  for (let i = 0; i < 200 && r.frame(noise()); i++);
  expect(r.onMic()).toBe(true);
  expect(said.filter(level => !r.line.some(part => part.level === level && part.until <= r.ctx.currentTime))).toEqual([]);
});

it("a mute takes effect at once, whatever is still held", async () => {
  const r = await talk();
  r.speak(100);
  r.early.open();
  r.speak(5);
  r.early.direct();
  expect(r.sender.replaceTrack).toHaveBeenLastCalledWith(r.mic);
  const { length } = r.line;
  r.port.onmessage!({ data: new Int16Array(640).fill(6_000).buffer });
  expect(r.line).toHaveLength(length);
});
