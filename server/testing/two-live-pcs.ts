import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { expect, vi } from "vitest";

import type { LocalPacketRange } from "../live-sync/feed.ts";
import type { PeerNodeCallArgs, PeerNodeInit, PeerSnapshot } from "../live-sync/testing/peer-node.ts";
import type { Message } from "../store.ts";
import type { PcRoutines, RoutinePress } from "./routine-pc.ts";
import { removeTestData, testHome } from "./test-home.ts";
import { HIGH, LOW } from "./two-pcs.ts";

type PeerValue = PeerSnapshot | LocalPacketRange | Message[] | Message | { port: number } | RoutinePress | PcRoutines | string | boolean | null;

export interface LivePc {
  call<T extends PeerValue = PeerValue>(method: string, args?: PeerNodeCallArgs): Promise<T>;
  snapshot(): Promise<PeerSnapshot>;
  close(): Promise<void>;
}

const roots: string[] = [];
const pcs: LivePc[] = [];
const links: Array<{ server: Server; drop(): void }> = [];

function livePc(root: string, deviceId: string, writerId: string): LivePc {
  const init: PeerNodeInit = {
    dataDir: join(root, deviceId), mirrorDir: join(root, `${deviceId}-folder`), deviceId, writerId,
    ownerSub: "owner-1", workspaceId: "ws-1", driveBaseUrl: "http://127.0.0.1:9", wired: { deviceFolder: join(root, "devices") },
  };
  const worker = new Worker(new URL("./two-live-pcs-worker.ts", import.meta.url), {
    workerData: init, env: { ...process.env, OMB_DATA_DIR: init.dataDir }, execArgv: ["--experimental-strip-types"],
  });
  let sequence = 0;
  let gone: Error | undefined;
  const pending = new Map<number, { resolve(value: PeerValue): void; reject(error: Error): void }>();
  const fail = (error: Error) => {
    gone ??= error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on("message", ({ id, value, error }: { id: number; value: PeerValue; error?: string }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  worker.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    fail(new Error(`worker exited with code ${code}`));
    resolve();
  }));
  const call = <T extends PeerValue = PeerValue>(method: string, args: PeerNodeCallArgs = {}) => new Promise<T>((resolve, reject) => {
    if (gone) return reject(gone);
    const id = ++sequence;
    // SAFETY: Test callers pair each fixture method with its declared response.
    pending.set(id, { resolve: (value) => resolve(value as T), reject });
    worker.postMessage({ id, method, args });
  });
  const pc: LivePc = {
    call,
    snapshot: () => call<PeerSnapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  pcs.push(pc);
  return pc;
}

/** A line B reads A over, which the test can cut like a dropped network or lead to a new port. `cut` ends once B has dialled again. */
async function link(port: number) {
  let dialled = 0;
  const open = new Set<Socket>();
  const server = createServer((near) => {
    dialled++;
    const far = connect(port, "127.0.0.1");
    for (const [from, to] of [[near, far], [far, near]]) {
      open.add(from);
      from.on("data", (bytes) => to.write(bytes));
      from.on("close", () => { open.delete(from); to.destroy(); });
      from.on("error", () => to.destroy());
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const drop = () => { for (const socket of open) socket.destroy(); };
  links.push({ server, drop });
  // SAFETY: The server listens on an IPv4 loopback TCP port.
  return {
    port: (server.address() as AddressInfo).port,
    lead(next: number) { port = next; },
    async cut() {
      const before = dialled;
      drop();
      await vi.waitFor(() => expect(dialled).toBeGreaterThan(before), { timeout: 10_000 });
    },
  };
}

/** Two PCs of one person, joined through the app's live sync wire. */
export async function livePair() {
  const root = mkdtempSync(join(testHome(), "two-live-pcs-"));
  roots.push(root);
  mkdirSync(join(root, "devices"), { recursive: true });
  let a = livePc(root, "pc-a", LOW);
  const b = livePc(root, "pc-b", HIGH);
  const [onA, onB] = [await a.call<{ port: number }>("info"), await b.call<{ port: number }>("info")];
  const line = await link(onA.port);
  await a.call("setPeerPort", { peerDeviceId: "pc-b", port: onB.port });
  await b.call("setPeerPort", { peerDeviceId: "pc-a", port: line.port });
  for (const pc of [a, b]) await pc.call("publishRecord");
  for (const pc of [a, b]) await pc.call("recheck");
  const connected = () => vi.waitFor(async () => {
    for (const pc of [a, b]) expect((await pc.snapshot()).wirePeers.map((peer) => peer.state)).toEqual(["connected"]);
  }, { timeout: 10_000 });
  await connected();
  await a.call("append", { role: "user", text: "Asked on A", at: 1_000 });
  await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A"]), { timeout: 10_000 });
  /** A's app closes and opens again. */
  const reopened = async () => {
    await a.close();
    a = livePc(root, "pc-a", LOW);
    line.lead((await a.call<{ port: number }>("info")).port);
    await a.call("setPeerPort", { peerDeviceId: "pc-b", port: onB.port });
    await a.call("recheck");
    await connected();
    return a;
  };
  const copyFolder = () => cpSync(join(root, "pc-a-folder"), join(root, "pc-b-folder"), { recursive: true });
  const third = async () => {
    const c = livePc(root, "pc-c", "40000000-0000-4000-8000-000000000000");
    const { port } = await c.call<{ port: number }>("info");
    await c.call("publishRecord");
    await c.call("setPeerPort", { peerDeviceId: "pc-a", port: onA.port });
    await c.call("setPeerPort", { peerDeviceId: "pc-b", port: onB.port });
    for (const pc of [a, b]) await pc.call("setPeerPort", { peerDeviceId: "pc-c", port });
    for (const pc of [a, b, c]) await pc.call("recheck");
    await vi.waitFor(async () => {
      for (const pc of [a, b, c]) expect((await pc.snapshot()).wirePeers.map(peer => peer.state)).toEqual(["connected", "connected"]);
      expect(rowTexts(await c.snapshot())).toEqual(["Asked on A"]);
    }, { timeout: 10_000 });
    return c;
  };
  return { a, b, cut: line.cut, connected, reopened, copyFolder, third };
}

const turn = { threadId: "thread-shared", turnId: "turn-1" };
/** A's bot types `text`. */
export const types = (pc: LivePc, text: string, itemId = "text-1") =>
  pc.call("runtime", { events: [{ ...turn, itemId, type: "content.delta", delta: text }] });
/** A's bot finishes the text it was typing: the app ends the typing and saves the row. */
export const saves = (pc: LivePc, text: string, itemId = "text-1") =>
  pc.call("runtime", { text, events: [{ ...turn, itemId, type: "item.completed", itemType: "assistant_text" }] });
export const ends = (pc: LivePc, ok = true) => pc.call("runtime", { events: [{ ...turn, type: "turn.completed", ok }] });
/** Everything A sent so far is with B: the end of another turn comes last on the same line. */
export async function through(a: LivePc, b: LivePc) {
  await a.call("runtime", { events: [{ ...turn, turnId: "turn-2", type: "turn.completed", ok: false }] });
  await vi.waitFor(async () => expect((await b.snapshot()).previews.some(({ frame }) =>
    "clear" in frame ? frame.clear.turnId === "turn-2" : "ended" in frame && frame.ended.turnId === "turn-2")).toBe(true));
}

export const rowTexts = (pc: PeerSnapshot) => pc.activePath.map((row) => row.text);
/** What a window of this PC opened now shows as still being typed on the other PC. */
export const typing = (pc: PeerSnapshot) => pc.replay.flatMap((frame) => "delta" in frame ? [frame.delta.text] : []);
export const rowNamed = async (pc: LivePc, text: string) => (await pc.call<Message[]>("rows")).find((row) => row.text === text)!;

export async function closeLivePcs(): Promise<void> {
  await Promise.all(pcs.splice(0).map((pc) => pc.close()));
  await Promise.all(links.splice(0).map(({ server, drop }) => new Promise<void>((resolve) => {
    drop();
    server.close(() => resolve());
  })));
  for (const root of roots.splice(0)) removeTestData(root);
}
