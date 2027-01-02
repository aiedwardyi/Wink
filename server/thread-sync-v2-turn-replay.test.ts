import { afterEach, expect, it } from "vitest";
import type { Message, TaskRecord } from "./store.ts";
import { closeSyncPcs, syncFolder, syncPc, type SyncPc } from "./testing/sync-pcs.ts";
import type { Snapshot } from "./testing/thread-sync-v2-pc.ts";
import type { LivePacketBatch } from "./thread-sync-v2-store.ts";

const WRITERS = ["1a000000-0000-4000-8000-000000000000", "5b000000-0000-4000-8000-000000000000", "fc000000-0000-4000-8000-000000000000"];
const SEEDS = 120;
const BLOCK = 10;

afterEach(closeSyncPcs);

function dice(seed: number) {
  let state = seed * 7919 + 1;
  const roll = (sides: number) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % sides;
  };
  return { roll, pick: <T>(items: T[]) => items[roll(items.length)]! };
}

const said = (row: Message | undefined) => row && [row.text ?? row.tool?.name, row.tool?.ok];

function path({ rows, leaf }: Snapshot): Message[] {
  const line: Message[] = [];
  for (let id = leaf; id;) {
    const row = rows.find((candidate) => candidate.id === id)!;
    line.unshift(row);
    id = row.parentId ?? null;
  }
  return line;
}

/** A's bot works while B writes, reacts, corrects and renames, then sleeps before its upload; C reads only the folder. */
async function play(seed: number, a: SyncPc, b: SyncPc, c: SyncPc): Promise<string[]> {
  const { roll, pick } = dice(seed);
  const { threadId } = await a.call<TaskRecord>("create");
  const sent = new Map([[a, 0], [b, 0]]);
  const linked = roll(4) > 0;
  const send = async (from: SyncPc, to: SyncPc) => {
    if (!linked) return;
    const batch = await from.call<LivePacketBatch>("packets", { threadId, after: sent.get(from) });
    if (!batch?.packets.length) return;
    sent.set(from, batch.packets.at(-1)!.seq);
    if (from === b) for (const { bytes } of batch.packets) {
      const { kind, rowId } = JSON.parse(Buffer.from(bytes, "base64").toString());
      changed.add(rowId || kind);
    }
    await to.call("ingest", { batch });
  };
  // A change on top of B's own change still waits for B, so A leaves those lines and names alone.
  const changed = new Set<string>();
  const wrote = new Map<string, Message>();
  const add = async (on: SyncPc, role: "user" | "bot", patch?: Partial<Message>) => {
    const row = await on.call<Message>("append", { threadId, role, ...(patch ? { patch } : { text: `${on === a ? "A" : "B"} ${role} ${wrote.size}` }) });
    wrote.set(row.id, row);
    return row.id;
  };
  const wave = { reactions: [{ emoji: "👍", by: "user" }] };
  const older = [await add(a, "user"), await add(a, "bot")];
  await a.call("flush", { threadId });
  await b.call("poll");
  sent.set(a, (await a.call<LivePacketBatch>("packets", { threadId })).packets.at(-1)!.seq);
  const mine = [await add(a, "user")];
  await send(a, b);
  await a.call("live", { value: true });
  const theirs: string[] = [];
  const untouched = () => mine.filter((id) => !changed.has(id));
  let tool: string | undefined;
  const finish = async () => {
    if (tool && !changed.has(tool)) await a.call("patch", { threadId, id: tool, patch: { tool: { name: "run", ok: true } } });
    tool = undefined;
  };
  for (let step = 6 + roll(8); step; step--) {
    if (roll(2)) {
      const what = pick(["say", "say", "tool", "react", "correct", "rename", "restart"]);
      if (what === "say") mine.push(await add(a, "bot"));
      else if (what === "tool" && tool) await finish();
      else if (what === "tool") tool = await add(a, "bot", { kind: "activity", tool: { name: "run" } });
      else if (what === "react" && untouched().length) await a.call("patch", { threadId, id: pick(untouched()), patch: wave });
      else if (what === "correct" && untouched().length) await a.call("patch", { threadId, id: pick(untouched()), patch: { text: `A corrected ${step}` } });
      else if (what === "rename" && !changed.has("metadata")) await a.call("rename", { threadId, title: `A name ${step}` });
      else if (what === "restart") await a.call("restart");
      await send(a, b);
    } else {
      const what = pick(["ask", "answer", "react", "correct", "rename", "upload"]);
      if (what === "ask" || what === "answer") theirs.push(await add(b, what === "ask" ? "user" : "bot"));
      else if (what === "react") await b.call("patch", { threadId, id: pick([...older, ...theirs]), patch: wave });
      else if (what === "correct" && theirs.length) await b.call("patch", { threadId, id: pick(theirs), patch: { text: `B corrected ${step}` } });
      else if (what === "rename") await b.call("rename", { threadId, title: `B name ${step}` });
      else if (what === "upload" && !roll(3)) {
        await b.call("flush", { threadId });
        await a.call("pull", { threadId });
      }
      await send(b, a);
    }
  }
  await finish();
  mine.push(await add(a, "bot"));
  await a.call("live", { value: false });
  for (const method of ["settle", "flush", "pull", "flush", "pull"]) await a.call(method, { threadId });
  const wrong: string[] = [];
  const look = (pc: SyncPc) => pc.call<Snapshot>("snapshot", { threadId });
  await c.call("poll");
  const [onA, onB, onC] = [path(await look(a)), path(await look(b)), path(await look(c))];
  for (const row of onA) {
    if (theirs.includes(row.id)) continue;
    const there = onC.find(({ id }) => id === row.id);
    if (JSON.stringify(said(there)) !== JSON.stringify(said(row))) wrong.push(`C shows ${said(there) ?? "nothing"} for ${said(row)}`);
  }
  for (let round = 0; round < 3; round++) for (const pc of [b, a, c]) for (const method of ["pull", "flush"]) await pc.call(method, { threadId });
  const ends = await Promise.all([a, b, c].map(look));
  for (const [index, end] of ends.entries()) {
    const name = "ABC"[index];
    const lines = path(end).map(({ id }) => id);
    for (const [id, row] of wrote) if (lines.filter((line) => line === id).length !== 1) wrong.push(`${name} misses or doubles ${said(row)}`);
    for (const row of [...onA.filter(({ id }) => !theirs.includes(id)), ...onB.filter(({ id }) => theirs.includes(id))]) {
      const kept = path(end).find(({ id }) => id === row.id);
      if (kept?.text !== row.text) wrong.push(`${name} ends with ${said(kept) ?? "nothing"} for ${said(row)}`);
    }
    if (JSON.stringify(path(end).map((row) => [row.id, said(row), row.reactions])) !== JSON.stringify(path(ends[0]!).map((row) => [row.id, said(row), row.reactions]))) wrong.push(`${name} differs from A`);
    const title = (snapshot: Snapshot) => snapshot.tasks.find((task) => task.threadId === threadId)?.title;
    if (title(end) !== title(ends[0]!)) wrong.push(`${name} has the name ${title(end)}, A ${title(ends[0]!)}`);
  }
  return wrong.map((what) => `seed ${seed}: ${what}`);
}

it.each(Array.from({ length: SEEDS / BLOCK }, (_, block) => block))("three PCs keep every line of a running turn, block %s", { timeout: 300_000 }, async (block) => {
  const folder = syncFolder();
  // each PC takes each place in the order that settles a tie
  const [a, b, c] = ["a", "b", "c"].map((name, index) => syncPc(folder, name, WRITERS[(index + block) % 3]!));
  for (const pc of [a, b, c]) await pc!.call("still");
  const wrong: string[] = [];
  for (let seed = block * BLOCK + 1; seed <= (block + 1) * BLOCK; seed++) wrong.push(...await play(seed, a!, b!, c!));
  expect(wrong).toEqual([]);
});
