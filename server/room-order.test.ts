import type { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { chatListPage, coldLoad, coldMessagePage, coldRoomPage } from "./cold-thread.ts";
import { applySyncedRows, messageDatabase, setActiveLeaf } from "./message-db.ts";
import { roomPageOn } from "./room-page.ts";
import { Store, type Message } from "./store.ts";
import { brings, closeRoomPcs, roomLife, roomPcs, says, settle, type RoomPc, type RoomView } from "./testing/room-pcs.ts";

const T = Date.UTC(2026, 11, 1);
const at = (minute: number) => T + minute * 60_000;
const PAGE = 5;
const LIVES = 20;

const talk = async (pc: RoomPc, room: string, texts: string[], from: number, step = 1) => {
  for (const [i, text] of texts.entries()) await says(pc, room, text, at(from + i * step), { role: i % 2 ? "bot" : "user" });
};
const everyone = async (pcs: RoomPc[], room: string) => {
  for (const from of pcs) for (const to of pcs) if (from !== to) await brings(from, to, room);
};
const shown = ({ opened, scrolled, dropped, loaded, path }: RoomView) => ({ opened, scrolled, dropped, loaded, path });
const inOrder = (order: string[]) => ({ opened: order.slice(-PAGE), scrolled: order, dropped: order, loaded: order, path: order });

afterAll(closeRoomPcs);

describe("a group on every PC", { timeout: 60_000 }, () => {
  type Life = [name: string, pcs: number, run: (pcs: RoomPc[], room: string) => Promise<void>, order?: string[]];
  const lives: Life[] = [
    ["written in turns", 2, async ([a, b], room) => {
      await talk(a!, room, ["q1", "a1"], 0);
      await brings(a!, b!, room);
      await talk(b!, room, ["q2", "a2"], 5);
      await brings(b!, a!, room);
      await talk(a!, room, ["q3", "a3"], 9);
    }, ["q1", "a1", "q2", "a2", "q3", "a3"]],
    ["one PC off for a day", 2, async (pcs, room) => {
      await talk(pcs[0]!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await talk(pcs[0]!, room, ["q1", "a1", "q3", "a3"], 100, 30);
      await talk(pcs[1]!, room, ["q2", "a2"], 115);
    }, ["q0", "a0", "q1", "a1", "q2", "a2", "q3", "a3"]],
    ["both writing within minutes", 2, async (pcs, room) => {
      await talk(pcs[0]!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await talk(pcs[0]!, room, ["q1", "a1"], 10);
      await talk(pcs[1]!, room, ["q2", "a2"], 12);
    }, ["q0", "a0", "q1", "a1", "q2", "a2"]],
    ["both at the same moment", 2, async (pcs, room) => {
      await talk(pcs[0]!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await says(pcs[0]!, room, "from a", at(10));
      await says(pcs[1]!, room, "from b", at(10));
    }],
    ["a clock five minutes behind", 2, async (pcs, room) => {
      await talk(pcs[0]!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await says(pcs[0]!, room, "q1", at(10));
      await brings(pcs[0]!, pcs[1]!, room);
      await says(pcs[1]!, room, "a1", at(5), { role: "bot" });
      await says(pcs[0]!, room, "q2", at(11));
    }, ["q0", "a0", "q1", "a1", "q2"]],
    ["a bot still answering", 2, async (pcs, room) => {
      await talk(pcs[0]!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await says(pcs[0]!, room, "q1", at(10));
      await brings(pcs[0]!, pcs[1]!, room);
      await pcs[1]!.call("busy", { on: true });
      await says(pcs[1]!, room, "q2", at(11));
      await says(pcs[0]!, room, "a1", at(12), { role: "bot" });
      await brings(pcs[0]!, pcs[1]!, room);
      await says(pcs[1]!, room, "a2", at(13), { role: "bot" });
      await pcs[1]!.call("busy", { on: false });
    }, ["q0", "a0", "q1", "a1", "q2", "a2"]],
    ["three PCs, one of them hears the others late", 3, async (pcs, room) => {
      const [a, b, c] = pcs;
      await talk(a!, room, ["q0", "a0"], 0);
      await everyone(pcs, room);
      await says(b!, room, "q1", at(10));
      await brings(b!, a!, room);
      await says(a!, room, "a1", at(11), { role: "bot" });
      await brings(a!, c!, room);
      await says(c!, room, "q2", at(12));
    }, ["q0", "a0", "q1", "a1", "q2"]],
  ];
  let pcs: RoomPc[];
  beforeAll(async () => { pcs = await roomPcs(3, lives.length); }, 60_000);

  it.each(lives.map(([name], i) => ({ name, i })))("reads the same: $name", async ({ i }) => {
    const [, count, run, order] = lives[i]!;
    const own = pcs.slice(0, count);
    await run(own, `Room ${i}`);
    const views = await settle(own, `Room ${i}`, PAGE);
    expect(views.map(shown)).toEqual(views.map(() => inOrder(order ?? views[0]!.path)));
  });

  it("reads the same: old lines sent after the newest ones", async () => {
    const late = await roomPcs(2, 1, true);
    const old = Array.from({ length: 12 }, (_, i) => `old ${i}`);
    await talk(late[0]!, "Room 0", old, 0);
    await late[0]!.call("start");
    await talk(late[0]!, "Room 0", ["newest question", "newest answer"], 60);
    const views = await settle(late, "Room 0", PAGE);
    expect(views.map(shown)).toEqual(views.map(() => inOrder([...old, "newest question", "newest answer"])));
  });
});

describe("a group with lines from before parents, on every PC", { timeout: 60_000 }, () => {
  const old = (id: string, minute: number, parentId?: string | null): Message => ({ id, at: at(minute), role: "user", kind: "text", text: id, ...(parentId !== undefined && { parentId }) });
  const cases = [
    { name: "all linked", rows: [old("p", 1, null), old("s", 2, "p"), old("t", 3, "s")], head: "t" },
    { name: "none linked", rows: [old("p", 1), old("s", 2), old("t", 3)], head: "t" },
    { name: "only the first linked", rows: [old("p", 1, null), old("s", 2), old("t", 3)], head: "t" },
    { name: "a parent that never came", rows: [old("p", 1, null), old("s", 2, "p"), old("t", 3, "gone")], head: "t" },
    { name: "nothing written since", rows: [old("p", 1), old("s", 2), old("t", 3)], head: "t", quiet: true },
    { name: "two first lines", rows: [old("p", 1, null), old("s", 2, null), old("t", 3, "s")], head: "t" },
    { name: "no last line kept", rows: [old("p", 1), old("s", 2), old("t", 3)] },
  ];
  let pcs: RoomPc[];
  beforeAll(async () => {
    pcs = await roomPcs(3, cases.length, true);
    for (const [i, { rows, head, quiet }] of cases.entries()) {
      await pcs[0]!.call("old", { room: `Room ${i}`, rows, id: head });
      if (!quiet) await talk(pcs[0]!, `Room ${i}`, ["question", "answer"], 50);
    }
    await pcs[0]!.call("start");
  });

  it.each(cases.map((one, i) => ({ ...one, i })))("reads the same: $name", async ({ quiet, i }) => {
    const room = `Room ${i}`;
    await settle(pcs, room, PAGE);
    if (!quiet) await says(pcs[2]!, room, "thanks", at(60));
    const views = await settle(pcs, room, PAGE);
    const order = ["p", "s", "t", ...(quiet ? [] : ["question", "answer", "thanks"])];
    expect(views.map(({ opened, scrolled, dropped, loaded }) => ({ opened, scrolled, dropped, loaded }))).toEqual(views.map(() => ({ opened: order.slice(-PAGE), scrolled: order, dropped: order, loaded: order })));
  });
});

it(`reads the same in ${LIVES} random lives of three PCs, with each line once`, { timeout: 600_000 }, async () => {
  const pcs = await roomPcs(3, LIVES);
  let next = 0;
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let life = next++; life < LIVES; life = next++) {
      const written = (await roomLife(pcs, `Room ${life}`, life)).toSorted();
      const views = await settle(pcs, `Room ${life}`, PAGE);
      const order = views[0]!.path;
      for (const [pc, view] of views.entries()) {
        expect.soft({ ...shown(view), saved: view.saved.toSorted() }, `life ${life}, PC ${pc + 1}`)
          .toEqual({ ...inOrder(order), saved: written });
      }
    }
  }));
});

describe("the rows of a group", () => {
  const fresh = () => new Store(() => ({ instanceId: "test", model: "test" }));
  const row = (id: string, minute: number, parentId?: string | null): Message => ({ id, at: at(minute), role: "user", kind: "text", text: id, ...(parentId !== undefined && { parentId }) });
  const group = (saved: Message[], leaf?: string, hosted?: { roomId: string }) => {
    const { threadId } = fresh().createGroup("Team", [], false, undefined, undefined, hosted);
    applySyncedRows(threadId, saved);
    if (leaf) setActiveLeaf(threadId, leaf);
    return threadId;
  };
  const listed = async (threadId: string, page: number, flat: boolean | "room" = "room") => (await chatListPage(fresh(), threadId, page, undefined, (rows) => rows, flat))!;
  const scrolled = async (threadId: string, page: number, flat: boolean | "room" = "room") => {
    const first = await listed(threadId, page, flat);
    const rows = [...first.messages];
    for (let { hasMore } = first; hasMore;) {
      const before = rows[0]!.id;
      const older = flat === "room" ? await coldRoomPage(fresh(), threadId, page, { before }) : await coldMessagePage(fresh(), threadId, before, page);
      if (!older || older === "missing") throw new Error("no older page");
      rows.unshift(...older.messages);
      ({ hasMore } = older);
    }
    return rows.map((message) => message.id);
  };

  const line = Array.from({ length: 10 }, (_, i) => row(`l${i}`, i * 10, i ? `l${i - 1}` : null));

  it("keep a line that hangs beside the others right below its own, however they came in", async () => {
    const beside = [row("x1", 41, "l4"), row("x2", 42, "x1"), row("y", 43, "l4")];
    const order = ["l0", "l1", "l2", "l3", "l4", "x1", "x2", "y", "l5", "l6", "l7", "l8", "l9"];
    for (const saved of [[...line.slice(0, 5), ...beside, ...line.slice(5)], [...line, ...beside], [...line.slice(5), ...line.slice(0, 5), ...beside.toReversed()]]) {
      const threadId = group(saved, "l9");
      expect(fresh().messagesFor(threadId).map((message) => message.id)).toEqual(order);
      for (const page of [1, 3, 50]) expect(await scrolled(threadId, page), `pages of ${page}`).toEqual(order);
    }
  });

  it("stay as they are in a group that is in order", async () => {
    const threadId = group(line, "l9");
    expect((await listed(threadId, 4)).messages).toEqual(line.slice(-4));
    expect(fresh().messagesFor(threadId)).toEqual(line);
    expect(await scrolled(threadId, 3)).toEqual(line.map((message) => message.id));
  });

  type Told = [id: string, minute: number, parentId?: string | null];
  const told = (rows: Told[]) => rows.map(([id, minute, parentId]) => row(id, minute, parentId));
  // Around a line: half the page before it, more when the group ends sooner.
  const around = (order: string[], id: string, page: number) => {
    const start = Math.max(0, Math.min(order.indexOf(id) - Math.floor((page - 1) / 2), order.length - page));
    return { ids: order.slice(start, start + page), hasMore: start > 0 };
  };
  async function readsAs(saved: Message[], head: string | undefined, order: string[], pages: number[]) {
    const threadId = group(saved, head);
    const stored = saved.map((message) => message.id).join(" ");
    expect(fresh().messagesFor(threadId).map((message) => message.id), `loaded, stored ${stored}`).toEqual(order);
    const store = fresh();
    await coldLoad(store, threadId);
    expect(store.messagesFor(threadId).map((message) => message.id), `loaded in the background, stored ${stored}`).toEqual(order);
    for (const page of pages) {
      expect(await scrolled(threadId, page), `pages of ${page}, stored ${stored}`).toEqual(order);
      for (const id of order) {
        const jump = await coldRoomPage(fresh(), threadId, page, { around: id });
        if (!jump || jump === "missing") throw new Error("no jump");
        expect({ ids: jump.messages.map((message) => message.id), hasMore: jump.hasMore }, `${page} around ${id}, stored ${stored}`).toEqual(around(order, id, page));
      }
    }
  }

  const three: Told[] = [["r", 0, null], ["a", 1, "r"], ["b", 2, "a"]];
  it.each<{ name: string; rows: Told[]; head?: string; order: string }>([
    { name: "lines beside the others", rows: [...three, ["y", 3, "a"], ["x", 3, "a"], ["z", 4, "x"]], head: "b", order: "r a x z y b" },
    { name: "a line below the last one", rows: [...three, ["x", 3, "b"]], head: "b", order: "r a b x" },
    { name: "a line whose parent is not here", rows: [...three, ["x", 3, "gone"]], head: "b", order: "x r a b" },
    { name: "the last line without its parent", rows: [...three, ["x", 3, "gone"]], head: "x", order: "r a b x" },
    { name: "two first lines", rows: [...three, ["x", 3, null]], head: "b", order: "x r a b" },
    { name: "lines that hang in a circle", rows: [["r", 0, null], ["a", 1, "c"], ["b", 2, "a"], ["c", 3, "b"]], head: "c", order: "r a b c" },
    { name: "the last line below a circle", rows: [["r", 0, null], ["a", 1, "d"], ["b", 2, "a"], ["c", 3, "b"], ["d", 4, "c"], ["e", 5, "b"], ["f", 6, "e"]], head: "f", order: "r c d a b e f" },
    { name: "a circle beside the others", rows: [...three, ["x", 3, "y"], ["y", 4, "x"]], head: "b", order: "x y r a b" },
    { name: "a line that hangs on itself", rows: [["r", 0, null], ["a", 1, "r"], ["b", 2, "b"]], head: "b", order: "r a b" },
    { name: "lines too old to name a parent", rows: [["p", 0], ["s", 1], ["t", 2], ["q", 3, "t"], ["u", 4, "q"]], head: "u", order: "p s t q u" },
    { name: "old lines beside newer ones", rows: [["p", 0], ["s", 1], ["t", 2], ["q", 3, "s"]], head: "q", order: "p s t q" },
    { name: "old lines alone", rows: [["p", 0], ["s", 1], ["t", 1], ["u", 2]], order: "p s t u" },
    { name: "two branches without a saved end", rows: [...three, ["x", 3, "r"], ["y", 4, "x"]], order: "r a b x y" },
  ])("read $name in one order, however they came in", async ({ rows, head, order }) => {
    const lines = told(rows);
    for (const saved of [...lines.map((_, i) => [...lines.slice(i), ...lines.slice(0, i)]), lines.toReversed()]) await readsAs(saved, head, order.split(" "), [1, 2, 3, 50]);
  });

  it("read the same from disk as from memory in 60 random groups", async () => {
    let state = 1;
    const roll = (n: number) => Math.floor((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648 * n);
    for (let seed = 0; seed < 60; seed++) {
      const count = 3 + roll(12);
      const rows = Array.from({ length: count }, (_, i) => {
        const pick = roll(12);
        const parent = pick < 7 ? i - 1 : pick < 10 ? roll(i + 1) - 1 : -1;
        return row(`m${i}`, roll(4) ? i : roll(count), parent >= 0 ? `m${parent}` : pick === 10 ? "gone" : pick === 11 ? undefined : null);
      });
      const head = `m${roll(4) ? count - 1 : roll(count)}`;
      const threadId = group(rows, head);
      const order = fresh().messagesFor(threadId).map((message) => message.id);
      expect([...order].sort(), `random group ${seed}`).toEqual(rows.map((message) => message.id).sort());
      await readsAs(rows.map((message) => ({ message, at: roll(1000) })).sort((a, b) => a.at - b.at).map(({ message }) => message), head, order, [1 + roll(4)]);
    }
  });

  it("show a question for the whole team with all its answers after a jump", async () => {
    const asked = [...line.slice(0, 5), Object.assign(row("q", 50, "l4"), { council: { seats: [] } }), row("m", 51, "q"), row("n", 52, "m"), Object.assign(row("v", 53, "n"), { vote: {}, turnLineId: "q" }), row("w", 54, "v"), row("z", 55, "w")];
    for (const saved of [asked, asked.toReversed()]) for (const page of [3, 4]) {
      const jump = await coldRoomPage(fresh(), group(saved, "z"), page, { around: "q" });
      expect(jump && jump !== "missing" && jump.messages.map((message) => message.id), `a page of ${page}`).toEqual(["l4", "q", "m", "n", "v"]);
    }
  });

  it("go on below the last line a jump found in an old group when a late line lands after it", async () => {
    const store = fresh();
    const threadId = group([row("p", 0), row("s", 2), row("t", 3)]);
    await coldRoomPage(store, threadId, 3, { around: "s" });
    applySyncedRows(threadId, [row("late", 1)]);
    expect(store.appendMessage(threadId, { role: "user", kind: "text", text: "typed" }).parentId).toBe("t");
  });

  it.each([
    { name: "a long group with a line beside its newest ones", count: 500, beside: true, shown: ["m496", "m497", "x", "m498", "m499"], more: true, most: 40 },
    { name: "a group no longer than a page", count: 4, beside: false, shown: ["m0", "m1", "m2", "m3"], more: false, most: 12 },
  ])("open $name without a read of all of them", ({ count, beside, shown: ids, more, most }) => {
    const threadId = group([...Array.from({ length: count }, (_, i) => row(`m${i}`, i, i ? `m${i - 1}` : null)), ...(beside ? [row("x", count, "m497")] : [])], `m${count - 1}`);
    let read = 0;
    const handle: DatabaseSync = Object.assign(Object.create(messageDatabase()), { prepare: (sql: string) => {
      const run = messageDatabase().prepare(sql);
      return {
        all: (...given: string[]) => { const rows = run.all(...given); read += rows.length; return rows; },
        *iterate(...given: string[]) { for (const one of run.iterate(...given)) { read++; yield one; } },
        get: (...given: string[]) => { read++; return run.get(...given); },
      };
    } });
    const page = roomPageOn(handle, threadId, 5, {});
    expect({ ids: page.messages.slice(more ? 1 : 0).map((message) => message.id), more: page.hasMore }).toEqual({ ids, more });
    expect(read).toBeLessThan(most);
  });

  it("keep their saved order in a team room, which only its host writes", async () => {
    const saved = [...line.slice(-2), ...line.slice(0, -2)];
    const threadId = group(saved, "l9", { roomId: "r1" });
    expect(await scrolled(threadId, 3, true)).toEqual(saved.map((message) => message.id));
  });
});
