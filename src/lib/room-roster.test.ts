import { describe, expect, it } from "vitest";

import { groupRoster, type RosterHead } from "./room-roster";

const bot = (id: string, owner: string) => ({ id, owner, name: id });
const person = (id: string, name: string, kind: RosterHead["kind"] = "person") => ({ id, name, kind });

describe("groupRoster", () => {
  it("orders you, the host, everyone else A-Z, then removed people", () => {
    const { rows } = groupRoster([person("p3", "zoe"), person("gone", "Abe", "removed"), person("p1", "Bot 10"), person("", "Edward", "host"), person("p2", "Bot 2"), person("me", "Yuna", "you"), person("p4", "Ánna"), person("gone2", "a", "removed")], []);
    expect(rows.map((row) => row.name)).toEqual(["Yuna", "Edward", "Ánna", "Bot 2", "Bot 10", "zoe", "a", "Abe"]);
  });

  it("keeps rows in place when only work or online state changes", () => {
    const heads = [{ ...person("p2", "Mina"), works: true }, { ...person("p1", "Joon"), works: false }, { ...person("p3", "mina"), works: true }];
    const flipped = heads.map((head) => ({ ...head, works: !head.works })).reverse();
    expect(groupRoster(flipped, []).rows.map((row) => row.id)).toEqual(groupRoster(heads, []).rows.map((row) => row.id));
    expect(groupRoster(heads, []).rows.map((row) => row.id)).toEqual(["p1", "p2", "p3"]);
  });

  it("puts each bot under the person whose id owns it, never one with the same name", () => {
    const { rows, strays } = groupRoster([person("p2", "Mina"), person("p1", "Mina")], [bot("a", "p2"), bot("b", "p1"), bot("c", "Mina"), bot("d", "p2")]);
    expect(rows.map((row) => [row.id, row.bots.map((each) => each.id)])).toEqual([["p1", ["b"]], ["p2", ["a", "d"]]]);
    expect(strays.map((each) => each.id)).toEqual(["c"]);
  });

  it("gives bots from the host's synced PCs to the host row, or to you when you host", () => {
    const joined = groupRoster([person("", "Edward", "host"), person("me", "Mina", "you")].map((head) => (head.kind === "host" ? { ...head, seats: ["seat1"] } : head)), [bot("a", "seat1"), bot("b", "me")]);
    expect(joined.rows.map((row) => [row.kind, row.bots.map((each) => each.id)])).toEqual([["you", ["b"]], ["host", ["a"]]]);
    const hosting = groupRoster([{ ...person("", "Edward", "you"), seats: ["seat1"] }, person("p1", "Mina")], [bot("a", "seat1"), bot("b", "p1")]);
    expect(hosting.rows.map((row) => [row.kind, row.bots.map((each) => each.id)])).toEqual([["you", ["a"]], ["person", ["b"]]]);
  });

  it("lists bots whose owner is not in the group as strays, a removed person's too", () => {
    const { rows, strays } = groupRoster([person("p1", "Mina"), person("p9", "Tom", "removed")], [bot("a", "p9"), bot("b", "nobody"), bot("c", "p1")]);
    expect(rows.map((row) => [row.id, row.bots.map((each) => each.id)])).toEqual([["p1", ["c"]], ["p9", []]]);
    expect(strays.map((each) => each.id)).toEqual(["a", "b"]);
  });
});
