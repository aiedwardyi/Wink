import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";

import { createChildLink, validFrame } from "./verify-child-link.mjs";
import { startCast } from "./verify-cast.mjs";
import { chunk, decodeChunks } from "./verify-replay.mjs";
import { createCastStream } from "./verify-stream.mjs";

it("validates cast frames and drops before the transport caps", () => {
  const frame = { type: "cast", runId: "run-123456", tile: "desktop", ms: 0, data: Buffer.from([255, 216, 255, 217]).toString("base64") };
  expect(validFrame(frame, "child")).toBe(true);
  for (const patch of [{ tile: "nav" }, { ms: -1 }, { data: "not base64" }, { data: "A".repeat(192 * 1024) }]) expect(validFrame({ ...frame, ...patch }, "child")).toBe(false);
  const errors = [], output = new Writable({ write() {} });
  const link = createChildLink({ nonce: "a".repeat(48), direction: "child", input: new PassThrough(), output, onFrame() {}, onError: e => errors.push(e) });
  const large = { ...frame, data: Buffer.alloc(100_000).toString("base64") };
  for (let i = 0; i < 30; i++) link.send(large);
  expect(link.stats().dropped).toBeGreaterThan(0);
  expect(link.stats().queuedBytes).toBeLessThan(450 * 1024);
  expect(errors).toEqual([]);
  link.close();
});

it("records through the existing adapter and holds acks to four fps", async () => {
  vi.useFakeTimers();
  const events = new EventEmitter(), send = vi.fn(async () => {}), frames = [];
  const cdp = { send, on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } };
  const cast = startCast({ cdp, page: {}, tile: "desktop", started: Date.now(), frame: f => frames.push(f) });
  await Promise.resolve();
  expect(send).toHaveBeenCalledWith("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 720 });
  events.emit("Page.screencastFrame", { data: "/9j/2Q==", sessionId: 1 });
  expect(frames).toHaveLength(1);
  expect(send.mock.calls.some(([method]) => method === "Page.screencastFrameAck")).toBe(false);
  await vi.advanceTimersByTimeAsync(250);
  expect(send).toHaveBeenCalledWith("Page.screencastFrameAck", { sessionId: 1 });
  cast.stop();
  expect(send).toHaveBeenCalledWith("Page.stopScreencast");
  vi.useRealTimers();
});

it("keeps its pictures back until shown, except a shot", async () => {
  const events = new EventEmitter(), frame = vi.fn(), image = { getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) };
  const cdp = { send: vi.fn(async () => {}), on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } };
  const cast = startCast({ cdp, page: { capturePage: async () => image }, tile: "desktop", started: Date.now(), frame, held: true });
  expect(cdp.send).toHaveBeenCalledWith("Page.startScreencast", expect.anything());
  events.emit("Page.screencastFrame", { data: "/9j/2Q==", sessionId: 1 });
  events.emit("Page.screencastFrame", { data: "A".repeat(200 * 1024), sessionId: 2 });
  await new Promise(setImmediate);
  expect(frame).not.toHaveBeenCalled();
  await cast.shot();
  expect(frame).toHaveBeenCalledTimes(1);
  cast.show();
  cast.readerStop();
  await new Promise(setImmediate);
  expect(frame).toHaveBeenCalledTimes(1);
  cast.stop();
});

it("uses nonblocking JPEG fallback only without screencast frames", async () => {
  const frame = vi.fn(), capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  const cast = startCast({ cdp: { send: async () => {}, on: () => () => {} }, page: { capturePage }, tile: "phone", started: Date.now(), frame });
  expect(cast.readerStop()).toBeUndefined();
  await new Promise(setImmediate);
  expect(frame).toHaveBeenCalledWith(expect.objectContaining({ tile: "phone", data: "/9j/2Q==" }));
  cast.stop();
});

it("round trips binary chunks across arbitrary input boundaries", () => {
  const values = [], read = decodeChunks(value => values.push(value));
  const encoded = Buffer.concat([chunk(0, { v: 1, runId: "run-123456" }), chunk(1, { tile: "phone", ms: 250, data: Buffer.from([255, 216, 255, 217]) }), chunk(2, { ms: 10, kind: "part", part: "phone" }), chunk(3, { status: "completed", ms: 500, issues: [], notChecked: [] })]);
  for (const byte of encoded) read.push(Buffer.from([byte]));
  read.end();
  expect(values.map(v => v.kind)).toEqual([0, 1, 2, 3]);
  expect(values[1]).toMatchObject({ tile: "phone", ms: 250, data: Buffer.from([255, 216, 255, 217]) });
  expect(() => decodeChunks(() => {}).push(Buffer.from([255, 255, 255, 255]))).toThrow();
});

it("drops backed-up live frames, seeds late readers and ends without Watch", () => {
  const input = { runId: "run-123456", site: "site/index.html", entry: "index.html" }, pipe = createCastStream(input, 1000);
  const make = () => Object.assign(new EventEmitter(), { values: [], busy: false, writeHead: vi.fn(), write(value) { this.values.push(value); return !this.busy; }, end(value) { if (value) this.values.push(value); this.writableEnded = true; } });
  const first = make(); pipe.open(first);
  pipe.mark({ kind: "start", seq: 1, emittedAt: 1100 });
  first.busy = true;
  const frame = { tile: "desktop", ms: 10, data: "/9j/2Q==" };
  pipe.frame(frame); pipe.frame({ ...frame, ms: 20 });
  expect(first.values.filter(bytes => bytes[4] === 1)).toHaveLength(1);
  const late = make(); pipe.open(late);
  expect(late.values.map(bytes => bytes[4])).toEqual([0, 1, 2]);
  expect(() => pipe.open(make())).toThrow("busy");
  first.busy = false; first.emit("drain"); pipe.frame({ ...frame, ms: 30 });
  expect(first.values.filter(bytes => bytes[4] === 1)).toHaveLength(2);
  pipe.finish({ issues: [], durationMs: 40 });
  expect(first.writableEnded).toBe(true); expect(late.writableEnded).toBe(true);
  const rows = [], decoder = decodeChunks(row => rows.push(row)); decoder.push(Buffer.concat(first.values)); decoder.end();
  expect(rows.at(-1)).toMatchObject({ kind: 3, ms: 140 });
});

it.each([["desktop", 1280, 1280, 1280, 720], ["phone", 392, 392, 784, 1600]])("keeps the %s page's own pixels and fits each frame under the link cap", async (tile, captured, width, maxWidth, maxHeight) => {
  const frame = vi.fn(), send = vi.fn(async () => {}), sizes = [];
  const toJPEG = vi.fn(quality => Buffer.alloc(quality > 50 ? 200 * 1024 : 1000, 1));
  const capturePage = vi.fn(async () => ({ getSize: () => ({ width: captured, height: 0 }), resize: size => { sizes.push(size); return { toJPEG }; } }));
  const cast = startCast({ cdp: { send, on: () => () => {} }, page: { capturePage }, tile, started: Date.now(), frame });
  await cast.shot();
  expect(send).toHaveBeenCalledWith("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth, maxHeight });
  expect(sizes).toEqual([{ width }]);
  expect(toJPEG.mock.calls.map(([quality]) => quality)).toEqual([70, 50]);
  expect(validFrame({ type: "cast", runId: "run-123456", ...frame.mock.calls[0][0] }, "child")).toBe(true);
  cast.stop();
});

it("halves a frame the page's own pixels cannot fit under the link cap, and sends none that never fits", async () => {
  const frame = vi.fn(), sizes = [];
  let fits = 640;
  const capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: size => { sizes.push(size.width); return { toJPEG: () => Buffer.alloc(size.width <= fits ? 1000 : 200 * 1024, 1) }; } }));
  const cast = startCast({ cdp: { send: async () => {}, on: () => () => {} }, page: { capturePage }, tile: "desktop", started: Date.now(), frame });
  await cast.shot();
  expect(sizes).toEqual([1280, 640]);
  expect(validFrame({ type: "cast", runId: "run-123456", ...frame.mock.calls[0][0] }, "child")).toBe(true);
  fits = 0;
  await cast.shot();
  expect(frame).toHaveBeenCalledTimes(1);
  cast.stop();
});

it("sends no screencast frame the link would drop, so the capture fallback still runs", async () => {
  const events = new EventEmitter(), frames = [], capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  const cast = startCast({ cdp: { send: async () => {}, on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } }, page: { capturePage }, tile: "desktop", started: Date.now(), frame: f => frames.push(f) });
  events.emit("Page.screencastFrame", { data: "A".repeat(192 * 1024), sessionId: 1 });
  expect(frames).toEqual([]);
  cast.readerStop();
  await new Promise(setImmediate);
  expect(frames).toEqual([expect.objectContaining({ data: "/9j/2Q==" })]);
  cast.stop();
});

it.each([["after", 300, [2]], ["within the 250 ms throttle of", 100, [2, 3]]])("captures the page when a click's frame is too big %s the last accepted frame", async (_when, gap, sessions) => {
  vi.useFakeTimers();
  const events = new EventEmitter(), frames = [], capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  const cast = startCast({ cdp: { send: async () => {}, on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } }, page: { capturePage }, tile: "desktop", started: Date.now(), frame: f => frames.push(f) });
  events.emit("Page.screencastFrame", { data: "/9j/4A==", sessionId: 1 });
  await vi.advanceTimersByTimeAsync(gap);
  for (const sessionId of sessions) events.emit("Page.screencastFrame", { data: "A".repeat(192 * 1024), sessionId });
  cast.readerStop();
  await vi.advanceTimersByTimeAsync(250);
  expect(frames.map(f => f.data)).toEqual(["/9j/4A==", "/9j/2Q=="]);
  expect(capturePage).toHaveBeenCalledTimes(1);
  cast.stop();
  vi.useRealTimers();
});

it("drops a held capture retry on stop", async () => {
  vi.useFakeTimers();
  const events = new EventEmitter(), frames = [], capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  const cast = startCast({ cdp: { send: async () => {}, on: (name, cb) => { events.on(name, cb); return () => events.off(name, cb); } }, page: { capturePage }, tile: "desktop", started: Date.now(), frame: f => frames.push(f) });
  events.emit("Page.screencastFrame", { data: "/9j/4A==", sessionId: 1 });
  await vi.advanceTimersByTimeAsync(100);
  events.emit("Page.screencastFrame", { data: "A".repeat(192 * 1024), sessionId: 2 });
  cast.stop();
  await vi.advanceTimersByTimeAsync(1000);
  expect(capturePage).not.toHaveBeenCalled();
  expect(frames).toHaveLength(1);
  vi.useRealTimers();
});

it("captures a frame on demand for the scroll stop it was asked at", async () => {
  const frame = vi.fn(), capturePage = vi.fn(async () => ({ getSize: () => ({ width: 1280, height: 720 }), resize: () => ({ toJPEG: () => Buffer.from([255, 216, 255, 217]) }) }));
  const cast = startCast({ cdp: { send: async () => {}, on: () => () => {} }, page: { capturePage }, tile: "desktop", started: Date.now(), frame });
  await cast.shot();
  expect(frame).toHaveBeenCalledWith(expect.objectContaining({ tile: "desktop", data: "/9j/2Q==" }));
  cast.stop();
});
