import { afterAll, expect, it } from "vitest";

import { roomRows } from "./row-places";
import { initialState, reducer, type Action, type AppState, type Group, type Message } from "./store";
import { roomSendOrder } from "../lib/send-accept";
import { roomOrder } from "../../shared/room-order.ts";
import type { Message as SavedMessage, StoreChange } from "../../server/store.ts";
import { closeRoomPcs, roomLife, roomPcs, says, settle, type RoomLook, type RoomPc } from "../../server/testing/room-pcs.ts";

afterAll(closeRoomPcs);

const line = (id: string, parentId: string | null): Message => ({ id, at: 1, role: "user", kind: "text", text: id, parentId });
const room = (messages: Message[], hasMore = false): AppState => {
  const group: Group = { id: "room", threadId: "t", name: "Team", memberIds: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages, hasMore };
  return { ...initialState, groups: [group] };
};
const rows = (state: AppState) => state.groups[0]!.messages;
const texts = (messages: Message[]) => messages.map((row) => row.text);
const window = (messages: Message[], actions: Action[], hasMore = false) => texts(rows(actions.reduce(reducer, room(messages, hasMore))));
const arrives = (message: Message): Action => ({ type: "messageAdded", threadId: "t", message, imported: true });
const writes = (message: Message): Action => ({ type: "messageAdded", threadId: "t", message });
const changes = (message: Message): Action => ({ type: "messagePatched", threadId: "t", message });
const moves = (message: Message): Action => ({ type: "messagePatched", threadId: "t", message, moved: true });
const ends = (activeLeafId: string): Action => ({ type: "threadActive", threadId: "t", activeLeafId });
const older = (before: string, messages: Message[], hasMore: boolean): Action => ({ type: "olderMessages", threadId: "t", before, messages, hasMore });

const clientRow = ({ id, at, kind, role, text, tool, parentId, sendId, actedAt, sendSeq, sentAfterId }: SavedMessage): Message => ({ id, at, kind, role, text: text ?? tool?.name, parentId, sendId, actedAt, sendSeq, sentAfterId });
const frame = (change: StoreChange): Action => {
  switch (change.type) {
    case "message": return { type: "messageAdded", threadId: "t", message: clientRow(change.message), imported: change.imported };
    case "message.patch": return { type: "messagePatched", threadId: "t", message: clientRow(change.message), moved: change.moved };
    case "thread": return ends(change.activeLeafId);
    default: throw new Error(`No frame for ${change.type}`);
  }
};

const open = [line("l5", "l4"), line("l6", "l5"), line("l7", "l6")];

it("adds a line written here at the end", () => {
  expect(window(open, [writes(line("l8", "l7")), ends("l8")], true)).toEqual(["l5", "l6", "l7", "l8"]);
});

it("shows a line written here at the end while its parent is still on an older page", () => {
  expect(window(open, [writes(line("l8", "l2"))], true)).toEqual(["l5", "l6", "l7", "l8"]);
});

it("puts another PC's line between the ones it was written between", () => {
  expect(window(open, [arrives(line("late", "l5")), moves(line("l6", "late")), ends("l7")], true)).toEqual(["l5", "late", "l6", "l7"]);
});

it("puts a line that hangs beside the others right below its own", () => {
  expect(window(open, [arrives(line("beside", "l5")), ends("l7")], true)).toEqual(["l5", "beside", "l6", "l7"]);
});

it("leaves a line from above the open part to its older page, which brings it once", () => {
  const late = line("late", "l2");
  const page = older("l5", [line("l2", "l1"), late, line("l3", "late"), line("l4", "l3")], true);
  expect(window(open, [arrives(late), ends("l7")], true)).toEqual(["l5", "l6", "l7"]);
  expect(window(open, [arrives(late), ends("l7"), page], true)).toEqual(["l2", "late", "l3", "l4", "l5", "l6", "l7"]);
});

it.each([["more pages above", true], ["the group's first page", false]])("keeps every line when one lands while an older page is on its way, with %s", (_, hasMore) => {
  const page = older("l5", [line("l1", hasMore ? "l0" : null), line("l2", "l1"), line("l3", "l2"), line("l4", "l3")], hasMore);
  const landed = [arrives(line("late", "l2")), moves(line("l3", "late")), ends("l7"), page];
  expect(window(open, landed, true)).toEqual(["l1", "l2", "late", "l3", "l4", "l5", "l6", "l7"]);
});

it("puts a line in its place with the ones that came before it", () => {
  expect(window(open, [arrives(line("after", "late")), arrives(line("late", "l5")), ends("l7")], true)).toEqual(["l5", "late", "after", "l6", "l7"]);
});

it("puts an older page that was read before a line moved in the order of now", () => {
  const page = older("l5", [line("apart", null), line("l3", "l2"), line("l4", "l3")], true);
  expect(window(open, [moves(line("apart", "l3")), moves(line("l4", "apart")), ends("l7"), page], true)).toEqual(["l3", "apart", "l4", "l5", "l6", "l7"]);
});

it("asks again for an older page that was read before the first line moved", () => {
  const landed = [moves(line("l5", "apart")), ends("l7"), older("l5", [line("l3", "l2"), line("l4", "l3")], true)];
  expect(window(open, landed, true)).toEqual(["l6", "l7"]);
  expect(window(open, [...landed, older("l6", [line("l4", "l3"), line("apart", "l4"), line("l5", "apart")], true)], true)).toEqual(["l4", "apart", "l5", "l6", "l7"]);
});

it("starts below the gap when lines of an older page moved after it was read", () => {
  const page = older("l5", [line("l2", "l1"), line("l3", "l2"), line("l4", "l3")], true);
  expect(window(open, [moves(line("l2", "far")), moves(line("l4", "near")), ends("l7"), page], true)).toEqual(["l4", "l5", "l6", "l7"]);
});

it("puts the lines it started below into an older page that was read before the move", () => {
  const forked = [line("b3", "b2"), line("a1", "p"), line("a2", "a1")];
  const page = older("b3", [line("p", "o"), line("b1", "p"), line("b2", "b1")], true);
  expect(window(forked, [moves(line("b1", "a2")), arrives(line("c", "b3")), ends("c"), page], true)).toEqual(["p", "a1", "a2", "b1", "b2", "b3", "c"]);
});

it("starts below lines it never got when one from above takes them along", () => {
  expect(window(open, [moves(line("l6", "taken")), ends("l7")], true)).toEqual(["l6", "l7"]);
  expect(window(open, [moves(line("mover", "l5")), ends("l7")], true)).toEqual(["l6", "l7"]);
  expect(window(open, [moves(line("mover", "l7")), moves(line("end", "taken")), ends("end")], true)).toEqual(["end"]);
});

it("shows a first line of its own at the top once the group's first page is there", () => {
  const page = older("l5", [line("l4", null)], false);
  expect(window(open, [arrives({ ...line("apart", null), at: 0 }), ends("l7")], true)).toEqual(["l5", "l6", "l7"]);
  expect(window(open, [arrives({ ...line("apart", null), at: 0 }), ends("l7"), page], true)).toEqual(["apart", "l4", "l5", "l6", "l7"]);
});

it("keeps a hosted room in the order of its log", () => {
  const hosted = room(open);
  hosted.groups[0]!.hosted = { roomId: "r1" };
  expect(texts(rows([arrives(line("late", "l5")), moves(line("l6", "late")), ends("l7")].reduce(reducer, hosted)))).toEqual(["l5", "l6", "l7", "late"]);
});

it("keeps the row on top when a line that is here waits right above it", () => {
  const landed = [arrives(line("late", "l4")), moves(line("l5", "late")), ends("l7")];
  expect(window(open, landed, true)).toEqual(["l5", "l6", "l7"]);
  expect(window(open, [...landed, older("l5", [line("l3", "l2"), line("l4", "l3")], true)], true)).toEqual(["l3", "l4", "late", "l5", "l6", "l7"]);
});

const forked = [line("a2", "a1"), line("a3", "a2"), line("b1", "p"), line("b2", "b1")];

it("keeps what is shown of a branch beside the end when a line comes in", () => {
  expect(window(forked, [arrives(line("b3", "b2")), ends("b3")], true)).toEqual(["a2", "a3", "b1", "b2", "b3"]);
  expect(window(forked, [arrives(line("side", "a3")), changes(forked[3]!), ends("b2")], true)).toEqual(["a2", "a3", "side", "b1", "b2"]);
  expect(window(forked, [arrives(line("late", "far")), changes(forked[3]!), ends("b2")], true)).toEqual(["a2", "a3", "b1", "b2"]);
});

it("starts below a branch beside the end when a line's place could be under it", () => {
  expect(window(forked, [arrives(line("side", "p")), changes(forked[3]!), ends("b2")], true)).toEqual(["b1", "b2"]);
});

it("starts below a changed line that comes along with the moved one above it", () => {
  const beside = [line("m1", "changed"), line("m2", "m1"), line("n1", "p"), line("n2", "n1")];
  const joined = [moves(line("top", "n2")), changes(beside[1]!), ends("m2")];
  expect(window(beside, [changes(line("changed", "top")), ...joined], true)).toEqual(["m1", "m2"]);
  expect(window(beside, [changes(line("changed", "top")), arrives(line("n3", "n2")), ends("n3"), ...joined], true)).toEqual(["m1", "m2"]);
});

/** A group of PCs that wrote apart: a start, then branches longer than a page, one after the other or in turns. */
function apart(seed: number, size: number) {
  let state = seed * 7919 + 1;
  const roll = (n: number) => Math.floor((state = (state * 1103515245 + 12345) % 2147483648) / 2147483648 * n);
  const saved = new Map<string, Message>();
  const add = (id: string, parentId: string | null, at: number) => saved.set(id, { ...line(id, parentId), at }).get(id)!;
  const start = 1 + roll(size);
  for (let i = 0; i < start; i++) add(`p${i}`, i ? `p${i - 1}` : null, i);
  const names = ["a", "b", "c", "d"].slice(0, 2 + roll(3));
  const turns = roll(2);
  let at = start;
  for (const name of names) {
    const length = roll(4) ? size + 1 + roll(size) : 1 + roll(5);
    const from = turns ? start + roll(20) : at;
    for (let i = 0; i < length; i++) add(name + i, i ? name + (i - 1) : `p${roll(2) ? start - 1 : roll(start)}`, from + i * (1 + turns));
    at += length;
  }
  const tips = () => {
    const above = new Set([...saved.values()].map((row) => row.parentId));
    return [...saved.keys()].filter((id) => !above.has(id));
  };
  let end = tips()[roll(names.length)] ?? tips()[0]!;
  const order = () => roomOrder([...saved.values()], end);
  let news = 0;
  const grow = (from: string) => {
    const lines: Message[] = [];
    for (let left = roll(3); left >= 0; left--) lines.push(add(`n${news}`, lines.at(-1)?.id ?? from, 1e6 + news++));
    return lines;
  };
  // as a sync sends them: a known line that is the end now, the new lines, the moved ones, the end
  const sync = (lines: Message[], moved: Message[] = []) => [...(lines.some((row) => row.id === end) ? [] : [changes(saved.get(end)!)]), ...lines.map(arrives), ...moved.map(moves), ends(end)];
  const kinds = {
    "a line changes": () => [changes(order()[roll(saved.size)]!)],
    "lines come in": () => {
      const lines = grow(end);
      end = lines.at(-1)!.id;
      return sync(lines);
    },
    "lines come in beside the others": () => {
      const from = order()[roll(saved.size)]!.id;
      const lines = grow(from);
      if (from === end) end = lines.at(-1)!.id;
      return sync(lines);
    },
    "the end moves to another branch": () => {
      const lines = grow(tips()[roll(tips().length)]!);
      end = lines.at(-1)!.id;
      return sync(lines);
    },
    "a sync puts a branch below the end": () => {
      const top = `${names[roll(names.length)]}0`;
      for (let row = saved.get(end); row; row = saved.get(row.parentId ?? "")) if (row.id === top) return [];
      const moved = { ...saved.get(top)!, parentId: end };
      saved.set(top, moved);
      const below = new Set([top]);
      for (const row of order()) if (below.has(row.parentId ?? "")) below.add(row.id);
      end = order().findLast((row) => below.has(row.id))!.id;
      return sync([], [moved]);
    },
  } satisfies Record<string, () => Action[]>;
  return { roll, order, kinds };
}

it.each(["nothing", "a line changes", "lines come in", "lines come in beside the others", "the end moves to another branch", "a sync puts a branch below the end", "all of it"] as const)("reaches every line of branches longer than a page while %s", { timeout: 120_000 }, (kind) => {
  const wrong: string[] = [];
  for (let seed = 0; seed < 300; seed++) {
    const size = seed % 20 ? [50, 200][seed % 2]! : 1_000;
    const { roll, order, kinds } = apart(seed, size);
    const happens = () => {
      if (kind === "nothing") return [];
      const more = kind === "all of it" ? Object.values(kinds)[roll(Object.keys(kinds).length)]! : kinds[kind];
      return [...kinds["a line changes"](), ...more()];
    };
    const first = [50, 200, size][roll(3)]!;
    const name = `group ${seed}, page ${size}, first ${first}`;
    let state = room(order().slice(-first), order().length > first);
    let asked = new Set<string>();
    while (state.groups[0]!.hasMore) {
      const now = order();
      const before = rows(state)[0]!.id;
      if (asked.has(before)) {
        wrong.push(`${name}: asks for the rows before ${before} again, ${now.length - rows(state).length} of ${now.length} out of reach`);
        break;
      }
      asked.add(before);
      const at = now.findIndex((row) => row.id === before);
      const page = older(before, now.slice(Math.max(0, at - size), at), at > size);
      const news = roll(2) ? happens() : [];
      if (news.length) asked = new Set();
      state = (roll(2) ? [page, ...news] : [...news, page]).reduce(reducer, state);
      if ((kind === "a line changes" || kind === "lines come in") && !rows(state).some((row) => row.id === before)) wrong.push(`${name}: the rows from ${before} on are gone`);
    }
    if (!state.groups[0]!.hasMore && JSON.stringify(texts(rows(state))) !== JSON.stringify(texts(order()))) wrong.push(`${name}: ${rows(state).length} of ${order().length} lines, or out of order`);
  }
  expect(wrong).toEqual([]);
});

it("shows a jump's window in the group's order wherever it is cut", () => {
  const wrong: string[] = [];
  for (let seed = 0; seed < 300; seed++) {
    const { roll, order } = apart(seed, 50);
    const from = roll(order().length);
    const cut = order().slice(from, from + 50 * (1 + roll(4)));
    if (JSON.stringify(texts(roomRows({ messages: cut, hasMore: true }).messages)) !== JSON.stringify(texts(cut))) wrong.push(`group ${seed}, ${cut.length} lines from line ${from}`);
  }
  expect(wrong).toEqual([]);
});

it("shows old lines that come after the newest ones above them", { timeout: 60_000 }, async () => {
  const pcs = await roomPcs(2, 1, true);
  const old = Array.from({ length: 12 }, (_, i) => `old ${i}`);
  for (const [i, text] of old.entries()) await says(pcs[0]!, "Room 0", text, i * 60_000);
  await pcs[0]!.call("start");
  for (const [i, text] of ["newest question", "newest answer"].entries()) await says(pcs[0]!, "Room 0", text, (60 + i) * 60_000);
  for (const view of await settle(pcs, "Room 0")) expect(window([], view.events.map(frame))).toEqual([...old, "newest question", "newest answer"]);
});

it("keeps every loaded line when one above the open part gets a reaction, is edited or taken back", { timeout: 60_000 }, async () => {
  const edits: Array<Partial<SavedMessage>> = [{ reactions: [{ emoji: "👍", by: "user" }] }, { text: "edited" }, { takenBack: true }];
  const pcs = await roomPcs(2, edits.length * 2);
  for (const [i, row] of edits.entries()) for (const [j, up] of [3, 7].entries()) {
    const name = `Room ${i * 2 + j}`;
    const ids: string[] = [];
    for (let at = 0; at < 12; at++) ids.push(await says(pcs[0]!, name, `${at}`, at * 60_000));
    const frames = async () => (await settle(pcs, name))[1]!.events.map(frame);
    const opened = await frames();
    await pcs[0]!.call("patch", { room: name, id: ids[up], row });
    const changed = await frames();
    await says(pcs[0]!, name, "next", 12 * 60_000);
    const whole = rows(changed.reduce(reducer, room([])));
    const page = older(ids[8]!, whole.slice(2, 8), true);
    expect(window(whole.slice(8), [...changed.slice(opened.length), page, ...(await frames()).slice(changed.length)], true), `${Object.keys(row)[0]} on line ${up}`).toEqual([...texts(whole.slice(2)), "next"]);
  }
});

it("draws a sent line in the same place on every PC", { timeout: 60_000 }, async () => {
  const pcs = await roomPcs(2, 1);
  const sentAfterId = await says(pcs[0]!, "Room 0", "start", 0);
  await says(pcs[0]!, "Room 0", "an answer lands", 2_000, { role: "bot" });
  await says(pcs[0]!, "Room 0", "second", 2_500, { sendId: "s2", actedAt: 1_500, sendSeq: 2, sentAfterId });
  await says(pcs[0]!, "Room 0", "first", 3_000, { sendId: "s1", actedAt: 1_000, sendSeq: 1, sentAfterId });
  for (const view of await settle(pcs, "Room 0")) {
    const saved = rows(view.events.map(frame).reduce(reducer, room([])));
    expect(texts(saved)).toEqual(["start", "an answer lands", "second", "first"]);
    expect(texts(roomSendOrder(saved).messages)).toEqual(["start", "first", "second", "an answer lands"]);
  }
});

it("shows the saved order on every PC after random lives, in a window cut anywhere and through its older pages", { timeout: 180_000 }, async () => {
  const LIVES = 6;
  const pcs = await roomPcs(3, LIVES);
  const wrong: string[] = [];
  for (let life = 0; life < LIVES; life++) {
    const looks = new Map<RoomPc, RoomLook[]>();
    await roomLife(pcs, `Room ${life}`, life, looks);
    for (const [pc, view] of (await settle(pcs, `Room ${life}`)).entries()) {
      const frames = view.events.map(frame);
      const lines = new Map<string, string | null | undefined>();
      for (const change of view.events) if ("message" in change) {
        const { id, text, parentId } = change.message;
        if (change.type === "message.patch" && Boolean(change.moved) !== (lines.get(id) !== parentId)) wrong.push(`life ${life} on PC ${pc + 1}: ${text} ${change.moved ? "stays, and the PC says it moved" : "moves, and the PC does not say so"}`);
        lines.set(id, parentId);
      }
      const seen = [...looks.get(pcs[pc]!) ?? [], { shown: view.loaded, events: frames.length }];
      // the whole group as it stood at each look
      const whole = seen.map(({ events }) => rows(frames.slice(0, events).reduce(reducer, room([]))));
      for (const [i, { shown }] of seen.entries()) if (JSON.stringify(texts(whole[i]!)) !== JSON.stringify(shown)) wrong.push(`life ${life} on PC ${pc + 1}, look ${i}`);
      const page = (at: number, state: AppState) => {
        const end = whole[at]!.findIndex((row) => row.id === rows(state)[0]!.id);
        return older(rows(state)[0]!.id, whole[at]!.slice(Math.max(0, end - 3), end), end > 3);
      };
      for (const paging of ["never", "at once", "slow"]) for (let from = 0; from < seen.length - 1; from++) for (let size = 1; size <= Math.min(6, whole[from]!.length); size++) {
        let state = room(whole[from]!.slice(-size), size < whole[from]!.length);
        let asked: Action | undefined;
        const shows = (at: number) => {
          const saved = whole[at]!.slice(whole[at]!.findIndex((row) => row.id === rows(state)[0]!.id));
          if (JSON.stringify(texts(rows(state))) !== JSON.stringify(texts(saved))) wrong.push(`life ${life} on PC ${pc + 1}, the last ${size} of look ${from} at look ${at}, paging ${paging}`);
        };
        for (let at = from + 1; at < seen.length; at++) {
          state = frames.slice(seen[at - 1]!.events, seen[at]!.events).reduce(reducer, state);
          shows(at);
          if (asked) state = reducer(state, asked);
          asked = undefined;
          if (paging === "never" || !state.groups[0]!.hasMore || (at + size) % 3) continue;
          if (paging === "slow") asked = page(at, state);
          else state = reducer(state, page(at, state));
        }
        while (state.groups[0]!.hasMore) state = reducer(state, page(seen.length - 1, state));
        shows(seen.length - 1);
        if (rows(state).length !== view.loaded.length) wrong.push(`life ${life} on PC ${pc + 1}, the last ${size} of look ${from} lost a line, paging ${paging}`);
      }
    }
  }
  expect(wrong).toEqual([]);
});
