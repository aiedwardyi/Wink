import { describe, expect, it } from "vitest";

import { botChain, botTurns, CHAIN_PENDING_MS, handoffTargets, handsOff } from "./bot-chain.ts";

const rando = { id: "b-rando", name: "Rando" };
const star = { id: "tb-star", name: "스타줌" };
const bots = [rando, star];
const people = ["Edward", "JJ"];
const line = (kind: "host" | "person" | "bot", id: string, text: string, at = Date.now()) => ({ author: { kind, id }, text, at });

describe("handsOff", () => {
  it("holds for a bot line that @'s another bot only", () => {
    expect(handsOff(line("bot", rando.id, "@스타줌 what works for JJ?"), bots, people)).toBe(true);
    expect(handsOff(line("bot", star.id, "Done: Sat 7:30. @Edward @JJ"), bots, people)).toBe(false);
    expect(handsOff(line("bot", star.id, "@스타줌 note to self"), bots, people)).toBe(false);
    expect(handsOff(line("person", "p1", "@스타줌 hi"), bots, people)).toBe(false);
  });
});

describe("handoffTargets", () => {
  it("names every other bot a bot's line tags, once and in order, and none from code or a file's caption", () => {
    const tags = (text: string, extra = {}) => handoffTargets({ ...line("bot", rando.id, text), ...extra }, [...bots, { id: "b-mini", name: "Mini" }], people).map((bot) => bot.id);
    expect(tags("@Mini do the map, @스타줌 do the table, @Mini check, @Rando @Edward")).toEqual(["b-mini", star.id]);
    expect(tags("Like this:\n```text\n@Mini go\n```\n@스타줌 go")).toEqual([star.id]);
    expect(tags("@Mini", { files: [{}] })).toEqual([]);
  });
});

describe("botTurns", () => {
  const from = Date.UTC(2026, 0, 5, 9);
  const turns = (count: number, apart: number) => Array.from({ length: count }, (_, n) => ({ ...line("bot", n % 2 ? star.id : rando.id, "@Rando @스타줌 go on", from + n * apart), replyToId: "ask" }));

  it("counts what one bot says in a row once, and each tag it posts from elsewhere", () => {
    const [first, second] = turns(2, 1_000);
    expect(botTurns([line("person", "p1", "go", from), first!, { ...first!, text: "more" }, second!])).toBe(2);
    expect(botTurns([line("bot", rando.id, "@스타줌 one", from), line("bot", rando.id, "@스타줌 two", from), line("bot", rando.id, "note", from)])).toBe(2);
    expect(botTurns([first!, line("person", "p1", "go", from + 1)])).toBe(0);
  });

  it("counts no line that only ends a request, from this version or an older one", () => {
    const [first, second] = turns(2, 1_000);
    const end = (text: string, extra = {}) => ({ at: from, author: { kind: "bot", id: "b-mini", name: "Mini" }, text, replyToId: "ask", ...extra });
    for (const ended of [end("Mini can't reply right now.", { askEnd: "failed" as const }), end("Cancelled."), end("Mini couldn't finish this."), end("Stopped: Edward's PC restarted. Ask again.")]) {
      expect(botTurns([first!, ended, second!])).toBe(2);
      expect(botTurns([first!, ended, { ...first!, text: "more" }])).toBe(1);
    }
    expect(handoffTargets({ ...line("bot", rando.id, "@스타줌 couldn't finish this."), askEnd: "failed" }, bots, people)).toEqual([]);
  });

  it("counts only the hour before the newest line, by the lines' own times", () => {
    expect(botTurns(turns(24, 1_000))).toBe(24);
    expect(botTurns(turns(40, 10 * 60_000))).toBe(7);
    expect(botTurns(turns(40, 24 * 60 * 60_000))).toBe(1);
    expect(botTurns([...turns(24, 1_000), ...turns(1, 0).map((row) => ({ ...row, at: from + 24 * 60 * 60_000 }))])).toBe(1);
  });

  it("counts every turn on the newest line's own request, however slow", () => {
    const slow = turns(40, 10 * 60_000);
    expect(botTurns(slow, () => true)).toBe(40);
    expect(botTurns(slow, (row) => row.at >= from + 380 * 60_000)).toBe(7);
    expect(botTurns([...slow, line("person", "p1", "go", from + 400 * 60_000), ...turns(2, 0).map((row) => ({ ...row, at: from + 401 * 60_000 }))], () => true)).toBe(2);
  });
});

describe("botChain", () => {
  it("counts bot lines since a person or the host spoke while the newest hands off", () => {
    const log = [
      line("person", "p1", "@Rando work with 스타줌"),
      line("bot", rando.id, "@스타줌 Edward is free after 6"),
      line("bot", star.id, "@Rando JJ is free after 7"),
    ];
    expect(botChain(log, bots, people)).toBe(2);
    expect(botChain([...log, line("bot", rando.id, "@스타줌 7:30 works")], bots, people)).toBe(3);
    expect(botChain([line("bot", rando.id, "@스타줌 hi"), line("host", "host", "hold on"), line("bot", rando.id, "@스타줌 again")], bots, people)).toBe(1);
  });

  it("is 0 once the newest line tags no bot or a person spoke", () => {
    expect(botChain([], bots, people)).toBe(0);
    expect(botChain([line("bot", rando.id, "@스타줌 hi"), line("bot", star.id, "Done. @Edward @JJ")], bots, people)).toBe(0);
    expect(botChain([line("bot", rando.id, "@스타줌 hi"), line("person", "p1", "thanks")], bots, people)).toBe(0);
  });

  it("is 0 for a handoff whose bot is known idle, however new", () => {
    expect(botChain([line("bot", star.id, "@Rando your turn")], bots, people, { working: () => false })).toBe(0);
  });

  it("counts a handoff to a working bot however old", () => {
    expect(botChain([line("bot", star.id, "@Rando your turn", 0)], bots, people, { working: (id) => id === rando.id })).toBe(1);
  });

  it("counts a handoff to a bot it can't see only while that line is pending", () => {
    const at = 1_000_000;
    const log = [line("bot", rando.id, "@스타줌 your turn", at)];
    expect(botChain(log, bots, people, { now: at + CHAIN_PENDING_MS - 1 })).toBe(1);
    expect(botChain(log, bots, people, { now: at + CHAIN_PENDING_MS })).toBe(0);
    expect(botChain(log, bots, people, { now: at + 1, since: at + 1 })).toBe(0);
  });
});
