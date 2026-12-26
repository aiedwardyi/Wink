import { expect, it } from "vitest";
import { keepUnchanged } from "./keep-unchanged";

const copy = <T>(value: T): T => structuredClone(value);
const room = { name: "Team", people: [{ id: "a", name: "Ann" }, { id: "b", name: "Bo" }], entries: [{ id: "e1", text: "one", marks: ["x"] }, { id: "e2", text: "two", marks: [] }] };

it("hands back the held answer when nothing changed", () => {
  expect(keepUnchanged(room, copy(room))).toBe(room);
});

it("doesn't walk a part that is the held one already", () => {
  let read = 0;
  const closed = [{ get name() { read += 1; return "a"; } }];
  const held = { closed, open: [{ name: "b" }] };
  expect(keepUnchanged(held, { closed, open: [{ name: "c" }] }).closed).toBe(closed);
  expect(read).toBe(0);
});

it("keeps every part that did not change, also when rows slide", () => {
  const next = copy(room);
  next.entries = [...next.entries.slice(1), { id: "e3", text: "three", marks: [] }];
  const kept = keepUnchanged(room, next);
  expect(kept).toEqual(next);
  expect(kept).not.toBe(room);
  expect(kept.people).toBe(room.people);
  expect(kept.entries[0]).toBe(room.entries[1]);
});

it("shows every change: a value, a removed field, an added one, a new order, a shorter list", () => {
  const held = { a: 1, list: [{ id: "x", n: 1 }, { id: "y", n: 2 }], gone: undefined, none: null };
  const answers: (typeof held | object)[] = [
    { ...held, a: 2 }, { a: 1, list: held.list, none: null }, { ...held, more: true }, { ...held, list: [held.list[1], held.list[0]] },
    { ...held, list: [] }, { ...held, none: {} }, { ...held, list: [{ id: "x", n: 1 }, { id: "y", n: 3 }] }, { ...held, list: { 0: 1 } }, { ...held, list: null },
  ];
  for (const next of answers) {
    const kept = keepUnchanged<object>(held, copy(next));
    expect(kept).toStrictEqual(next);
    expect(kept).not.toBe(held);
  }
  expect(keepUnchanged(undefined, room)).toBe(room);
});
