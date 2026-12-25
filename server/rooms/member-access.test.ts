import { expect, it } from "vitest";
import { chainWorks, type Chain, type ChainLine } from "./member-access.ts";

it("checks the starter of a long relay without losing the host's switches", () => {
  const lines = Array.from({ length: 12000 }, (_, seq): ChainLine => ({
    seq, id: String(seq), author: { kind: seq ? "bot" : "person", id: seq % 2 ? "a" : "b" },
    ...(seq ? { requestIds: [String(seq - 1)] } : {}),
  }));
  const chain: Chain<ChainLine> = {
    line: (id) => lines[Number(id)] ?? null, person: () => "guest", owner: () => "host",
    wrote: () => true, may: () => true, hosted: () => true, woke: () => true,
    hostOff: () => false, between: () => [],
  };
  expect(chainWorks(lines.at(-1)!, chain)).toBe(true);
  expect(chainWorks(lines.at(-1)!, { ...chain, hostOff: (id) => id === "guest" })).toBe(false);
  lines[1]!.requestIds = ["2"];
  expect(chainWorks(lines.at(-1)!, chain)).toBe(false);
});
