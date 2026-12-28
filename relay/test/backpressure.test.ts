import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { afterEach, expect, it, vi } from "vitest";
import { captureClientHello, event, makePc, openControl, openData, rawConnect, startRelay, type Harness } from "./fixtures.ts";
import { awaitGo } from "./pc-side.ts";

let h: Harness | undefined;
const open: Socket[] = [];
afterEach(async () => {
  // Client sockets go first so close() never waits on a stalled splice.
  for (const socket of open.splice(0)) socket.destroy();
  await h?.close();
  h = undefined;
});

const CHUNK = 1024 * 1024;
const MAX_BULK = 256 * CHUNK;

/**
 * Writes random chunks until write() has returned false and QUEUE bytes sit
 * in the phone socket's own queue, which the kernel and the relay refused to
 * take. Bounded by MAX_BULK. One large write proves nothing: Windows can
 * accept a 32 MiB write whole.
 */
const QUEUE = 16 * CHUNK;
interface Filled {
  bytes: number;
  digest: string;
  refused: boolean;
  queued: boolean;
}
async function fillUntilBackpressure(socket: Socket): Promise<Filled> {
  const hash = createHash("sha256");
  let bytes = 0;
  let refused = false;
  while (bytes < MAX_BULK) {
    if (refused && socket.writableLength >= QUEUE) return { bytes, digest: hash.digest("hex"), refused, queued: true };
    if (socket.writableLength < QUEUE) {
      const chunk = randomBytes(CHUNK);
      hash.update(chunk);
      bytes += chunk.length;
      if (!socket.write(chunk)) refused = true;
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { bytes, digest: hash.digest("hex"), refused, queued: false };
}

/** sha256 of exactly `n` bytes read from `socket`, without holding them. */
function digestExactly(socket: Socket, n: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let size = 0;
    const finish = (error?: Error) => {
      socket.off("data", onData);
      socket.off("error", finish);
      if (error) reject(error);
      else resolve(hash.digest("hex"));
    };
    const onData = (chunk: Buffer) => {
      const take = chunk.subarray(0, n - size);
      hash.update(take);
      size += take.length;
      if (size >= n) finish();
    };
    socket.on("data", onData);
    socket.on("error", finish);
  });
}

/** Resolves with exactly `n` bytes read from `socket` after `prefix`. */
function readExactly(socket: Socket, n: number, prefix: Buffer = Buffer.alloc(0)): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks = [prefix];
    let size = prefix.length;
    const finish = (error?: Error) => {
      socket.off("data", onData);
      socket.off("error", finish);
      if (error) reject(error);
      else resolve(Buffer.concat(chunks).subarray(0, n));
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= n) finish();
    };
    if (size >= n) {
      resolve(prefix.subarray(0, n));
      return;
    }
    socket.on("data", onData);
    socket.on("error", finish);
  });
}

async function splicePair(h: Harness, session: string, token: string, hello: Buffer) {
  const data = await openData(h, session, token);
  await h.waitLog(event("join", { reason: "parked" }), (pairs += 1));
  const phone = await rawConnect(h);
  open.push(data, phone);
  const go = awaitGo(data);
  phone.write(hello);
  const { rest } = await go;
  // The PC end first consumes the ClientHello the relay forwarded.
  // SAFETY: resume() returns the socket itself, which openData opened as a TLSSocket.
  const helloAtPc = await readExactly(data.resume() as TLSSocket, hello.length, rest);
  expect(helloAtPc.equals(hello)).toBe(true);
  return { data, phone };
}
let pairs = 0;

async function onePair() {
  pairs = 0;
  h = await startRelay();
  const pc = makePc();
  const ctl = await openControl(h, pc);
  open.push(ctl.socket);
  const hello = await captureClientHello(`${pc.label}.${h.base}`);
  const { hub } = h.relay;
  const dispatch = vi.spyOn(hub, "dispatchPhone");
  const join = vi.spyOn(hub, "join");
  const pair = await splicePair(h, ctl.ready.session, ctl.ready.poolToken, hello);
  const toPhone = dispatch.mock.calls[0]![1];
  const toPc = join.mock.calls[0]![2];
  dispatch.mockRestore();
  join.mockRestore();
  return { ...pair, hub, toPhone, toPc };
}

// Hold the last write on the relay itself, regardless of kernel buffer size.
function holdWrite(socket: Socket) {
  const held = Promise.withResolvers<() => void>();
  const write = socket._write;
  socket._write = (chunk, encoding, done) => {
    socket._write = write;
    held.resolve(() => write.call(socket, chunk, encoding, done));
  };
  return held.promise;
}

it("frees the place after the PC's last byte even if the browser never hangs up", async () => {
  const { data, phone, hub } = await onePair();
  phone.allowHalfOpen = true;
  const reply = randomBytes(3_000_000);
  const end = once(phone, "end");
  const received = digestExactly(phone, reply.length);
  data.end(reply);
  await end;
  expect(await received).toBe(createHash("sha256").update(reply).digest("hex"));
  expect(phone.writableEnded).toBe(false);
  await hub.whenSplicesDone(2_000);
  expect(hub.splicedCount).toBe(0);
});

it("carries the rest of an upload after an early reply", async () => {
  const { data, phone, toPhone, toPc } = await onePair();
  phone.allowHalfOpen = true;
  const held = holdWrite(toPc);
  const paused = once(toPhone, "pause");
  const upload = randomBytes(toPc.writableHighWaterMark + 4);
  phone.write(upload.subarray(0, -4));
  const release = await held;
  await paused;
  const end = once(phone, "end");
  const answer = readExactly(phone, 2);
  data.end("ok");
  await end;
  expect((await answer).toString()).toBe("ok");
  const received = digestExactly(data, upload.length);
  phone.end(upload.subarray(-4));
  release();
  expect(await received).toBe(createHash("sha256").update(upload).digest("hex"));
});

it("delivers the whole reply when the phone ends its upload first", async () => {
  const { data, phone, hub, toPhone, toPc } = await onePair();
  data.allowHalfOpen = true;
  const uploaded = once(data, "end");
  phone.end("done");
  await uploaded;
  expect(hub.splicedCount).toBe(1);
  const reply = randomBytes(3_000_000);
  const received = digestExactly(phone, reply.length);
  data.write(reply);
  expect(await received).toBe(createHash("sha256").update(reply).digest("hex"));
  const held = holdWrite(toPhone);
  const closed = once(toPc, "close");
  const tail = readExactly(phone, 4);
  data.end("tail");
  const release = await held;
  await closed;
  expect(hub.splicedCount).toBe(1);
  release();
  expect((await tail).toString()).toBe("tail");
});

it("frees the place once the last queued upload write gets through", async () => {
  const { data, phone, hub, toPc } = await onePair();
  phone.allowHalfOpen = true;
  const held = holdWrite(toPc);
  const received = readExactly(data, 4);
  phone.write("last");
  const release = await held;
  const end = once(phone, "end");
  phone.resume();
  data.end();
  await end;
  expect(hub.splicedCount).toBe(1);
  release();
  expect((await received).toString()).toBe("last");
  await hub.whenSplicesDone(2_000);
  expect(hub.splicedCount).toBe(0);
});

it("a paused reader on one splice does not delay another, and bytes arrive exactly", async () => {
  pairs = 0;
  h = await startRelay();
  const pc = makePc();
  const ctl = await openControl(h, pc);
  open.push(ctl.socket);
  const hello = await captureClientHello(`${pc.label}.${h.base}`);
  const slow = await splicePair(h, ctl.ready.session, ctl.ready.poolToken, hello);
  const fast = await splicePair(h, ctl.ready.session, ctl.ready.poolToken, hello);

  // The slow PC stops reading; its phone pushes far more than socket buffers hold.
  slow.data.pause();
  const bulk = await fillUntilBackpressure(slow.phone);
  expect(bulk.refused).toBe(true);
  // Linux reports socket backpressure as a deep queue on the phone side.
  if (process.platform !== "win32") expect(bulk.queued).toBe(true);

  // Meanwhile SSE-sized frames on the other pair arrive one by one, promptly.
  const latencies: number[] = [];
  for (let i = 0; i < 50; i++) {
    const frame = Buffer.from(`id: ${i}\nevent: message\ndata: {"seq":${i},"text":"${"x".repeat(80)}"}\n\n`);
    const started = performance.now();
    const got = readExactly(fast.phone, frame.length);
    fast.data.write(frame);
    expect((await got).equals(frame)).toBe(true);
    latencies.push(performance.now() - started);
    const up = Buffer.from(`ack ${i}`);
    const back = readExactly(fast.data, up.length);
    fast.phone.write(up);
    expect((await back).equals(up)).toBe(true);
  }
  latencies.sort((a, b) => a - b);
  expect(latencies[25]).toBeLessThan(50);
  expect(latencies[49]).toBeLessThan(1_000);

  // Backpressure reached the slow phone itself: the relay did not absorb its upload.
  if (bulk.queued) expect(slow.phone.writableLength).toBeGreaterThan(0);

  // Once the slow PC reads again, every byte arrives in order.
  const received = digestExactly(slow.data, bulk.bytes);
  slow.data.resume();
  expect(await received).toBe(bulk.digest);

  slow.phone.destroy();
  fast.phone.destroy();
  ctl.socket.destroy();
});
