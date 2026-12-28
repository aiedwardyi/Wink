import { describe, expect, it } from "vitest";

import { placeJoins } from "./room-joins";

const join = (personId: string, at: number) => ({ personId, name: personId, at });

describe("placeJoins", () => {
  it("holds each arrival behind its room entry across pages, even if the clock went back", () => {
    const a = { ...join("a", 30), afterId: "one" };
    const b = { ...join("b", 5), afterId: "two" };
    const rows = [{ id: "one", at: 20 }, { id: "two", at: 20 }, { id: "three", at: 10 }];
    const recent = placeJoins([a, b], rows.slice(1), false);
    expect([...recent.at]).toEqual([[1, [b]]]);
    expect(recent.tail).toEqual([]);
    expect([...placeJoins([a, b], rows, true).at]).toEqual([[1, [a]], [2, [b]]]);
    expect(placeJoins([a, b], rows.slice(0, 1), true, false).tail).toEqual([a]);
  });

  it("never moves a join from the beginning into a newer page or a future join into an older page", () => {
    const start = { ...join("a", 10), afterId: null };
    const later = { ...join("b", 10), afterId: "later" };
    const middle = placeJoins([start, later, join("legacy", 100)], [{ id: "middle", at: 15 }], false, false);
    expect([...middle.at]).toEqual([]);
    expect(middle.tail).toEqual([]);
  });

  it("keeps an older teammate first when a guest joins before anyone speaks", () => {
    const old = join("old", 15);
    const guest = { ...join("visitor-new", 16), afterId: "one" };
    const rows = [{ id: "one", at: 10 }];
    expect(placeJoins([old, guest], rows, true).tail).toEqual([old, guest]);
    expect(placeJoins([old, guest], [...rows, { id: "two", at: 20 }], true).at.get(1)).toEqual([old, guest]);
  });

  it("puts a join before the first shown row at or after it, in time order", () => {
    const { at, tail } = placeJoins([join("b", 25), join("a", 15)], [{ at: 10 }, { at: 15, hidden: true }, { at: 20 }, { at: 30 }], true);
    expect([...at]).toEqual([[2, [join("a", 15)]], [3, [join("b", 25)]]]);
    expect(tail).toEqual([]);
  });

  it("trails joins newer than every row, and all of them with no rows", () => {
    expect(placeJoins([join("a", 50)], [{ at: 10 }, { at: 20 }], true).tail).toEqual([join("a", 50)]);
    expect(placeJoins([join("a", 5)], [{ at: 10, hidden: true }], true).tail).toEqual([join("a", 5)]);
  });

  it("drops joins older than a window that starts below the top", () => {
    expect([...placeJoins([join("a", 5), join("b", 15)], [{ at: 10 }, { at: 20 }], false).at]).toEqual([[1, [join("b", 15)]]]);
    expect([...placeJoins([join("a", 5)], [{ at: 10 }, { at: 20 }], true).at]).toEqual([[0, [join("a", 5)]]]);
  });
});
