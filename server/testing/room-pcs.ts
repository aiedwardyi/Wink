import { cpSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import type { Message } from "../store.ts";
import { removeTempDir } from "./cleanup.ts";
import type { RoomArgs, RoomLook, RoomResult, RoomView } from "./room-pcs-worker.ts";
import { testHome } from "./test-home.ts";
import { HIGH, LOW, MIDDLE } from "./two-pcs.ts";

export type { RoomLook, RoomView } from "./room-pcs-worker.ts";

export interface RoomPc {
  dataDir: string;
  folder: string;
  writer: string;
  call<T extends RoomResult = void>(method: string, args?: RoomArgs): Promise<T>;
  close(): Promise<void>;
}

const roots: string[] = [];
const open: RoomPc[] = [];

function roomPc(root: string, writer: string, rooms: number, late: boolean) {
  const [dataDir, folder] = [join(root, writer, "data"), join(root, writer, "folder")];
  for (const dir of [dataDir, folder]) mkdirSync(dir, { recursive: true });
  const worker = new Worker(new URL("./room-pcs-worker.ts", import.meta.url), {
    workerData: { dataDir, folder, deviceId: `pc-${writer.slice(0, 2)}`, writer, rooms, late },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let sequence = 0;
  let gone: Error | undefined;
  const pending = new Map<number, { resolve(value: RoomResult): void; reject(error: Error): void }>();
  const ready = new Promise<void>((resolve, reject) => pending.set(0, { resolve: () => resolve(), reject }));
  const fail = (error: Error) => {
    gone ??= error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on("message", ({ id, value, error }: { id: number; value?: RoomResult; error?: string }) => {
    const request = pending.get(id);
    pending.delete(id);
    if (error) request?.reject(new Error(error));
    else request?.resolve(value);
  });
  worker.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))));
  worker.on("exit", (code) => fail(new Error(`worker exited with code ${code}`)));
  const pc: RoomPc = {
    dataDir, folder, writer,
    call: <T extends RoomResult>(method: string, args: RoomArgs = {}) => new Promise<T>((resolve, reject) => {
      if (gone) return reject(gone);
      const id = ++sequence;
      // SAFETY: Test callers pair each fixture method with its declared response.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    }),
    async close() {
      await pc.call("close").catch(() => {});
      await worker.terminate();
    },
  };
  open.push(pc);
  return { pc, ready };
}

/** Two or three made-up PCs with the same groups, "Room 0" and up. Each has its own sync folder, so the test decides when another PC's lines arrive. `late`: the first PC syncs only from its "start". */
export async function roomPcs(count: 2 | 3, rooms: number, late = false): Promise<RoomPc[]> {
  const root = mkdtempSync(join(testHome(), "room-pcs-"));
  roots.push(root);
  const first = roomPc(root, LOW, rooms, late);
  await first.ready;
  const others = [HIGH, MIDDLE].slice(0, count - 1).map((writer) => {
    mkdirSync(join(root, writer, "data"), { recursive: true });
    for (const file of ["bots.json", "groups.json"]) cpSync(join(first.pc.dataDir, file), join(root, writer, "data", file));
    return roomPc(root, writer, 0, false);
  });
  await Promise.all(others.map(({ ready }) => ready));
  return [first.pc, ...others.map(({ pc }) => pc)];
}

export const says = (pc: RoomPc, room: string, text: string, at: number, row?: Partial<Message>) => pc.call<string>("say", { room, text, at, row });

/** What `from` wrote in the group so far reaches `to`. */
export async function brings(from: RoomPc, to: RoomPc, room: string): Promise<void> {
  await from.call("flush", { room });
  const files = join(await from.call<string>("scope", { room }), from.writer);
  if (existsSync(join(from.folder, files))) cpSync(join(from.folder, files), join(to.folder, files), { recursive: true });
  await to.call("pull", { room });
}

/** Everyone gets everything, until no PC has a line beside the others. */
export async function settle(pcs: RoomPc[], room: string, page?: number): Promise<RoomView[]> {
  for (let round = 0; ; round++) {
    for (const from of pcs) for (const to of pcs) if (from !== to) await brings(from, to, room);
    const views = await Promise.all(pcs.map((pc) => pc.call<RoomView>("view", { room, page })));
    const path = JSON.stringify(views[0]!.path);
    if (round === 8 || views.every((one) => JSON.stringify(one.path) === path && one.path.length === one.saved.length)) return views;
    if (round) for (const pc of pcs) await pc.call("poll");
  }
}

const ROWS: Array<Partial<Message>> = [
  {}, { role: "bot" }, { role: "bot", from: { botId: "atlas", name: "Atlas", color: "#3366ff" } },
  { role: "bot", kind: "activity", tool: { name: "Bash", ok: true } }, { role: "bot", kind: "note" }, { role: "bot", kind: "routine.run" },
];
const MINUTE = 60_000;

/** A seeded stretch of a group's life: PCs write at once, are off for a while, and change rows they wrote, with clocks minutes apart. Gives every text written. `looks` gets what each PC shows after every change there. */
export async function roomLife(pcs: RoomPc[], room: string, seed: number, looks?: Map<RoomPc, RoomLook[]>): Promise<string[]> {
  let state = seed * 7919 + 1;
  const roll = (n: number) => Math.floor((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648 * n);
  const skew = pcs.map((_, i) => i ? (roll(11) - 5) * MINUTE : 0);
  const off = { pc: pcs[roll(pcs.length)], from: roll(6), steps: roll(6) };
  const written: string[] = [];
  const own = new Map<RoomPc, string[]>();
  const look = async (pc: RoomPc) => looks?.set(pc, [...looks.get(pc) ?? [], await pc.call<RoomLook>("look", { room })]);
  for (let step = 0, clock = Date.UTC(2026, 11, 1); step < 9; step++) {
    clock += (1 + roll(4)) * MINUTE;
    const index = roll(pcs.length);
    const pc = pcs[index]!;
    const working = roll(8) === 0;
    if (working) await pc.call("busy", { on: true });
    for (let rows = 1 + roll(3); rows > 0; rows--) {
      const text = `${written.length}${"abc"[index]}`;
      written.push(text);
      own.set(pc, [...own.get(pc) ?? [], await says(pc, room, text, clock + skew[index]! + written.length * 1000, ROWS[roll(ROWS.length)])]);
    }
    if (roll(4) === 0) await pc.call("patch", { room, id: own.get(pc)![roll(own.get(pc)!.length)], row: { tool: { name: "Bash", ok: false } } });
    await look(pc);
    for (const from of pcs) for (const to of pcs) {
      const away = step >= off.from && step < off.from + off.steps && (from === off.pc || to === off.pc);
      if (from === to || away || roll(4)) continue;
      await brings(from, to, room);
      await look(to);
    }
    if (working) await pc.call("busy", { on: false });
  }
  return written;
}

export async function closeRoomPcs(): Promise<void> {
  await Promise.all(open.splice(0).map((pc) => pc.close()));
  await Promise.all(roots.splice(0).map(removeTempDir));
}
