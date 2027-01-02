import { expect, it } from "vitest";

import { isFallbackSummary, prepareModelContext } from "./context-compaction.ts";
import { skipOtherBots } from "./delegation-context.ts";
import type { Message } from "./store.ts";
import type { ContextCompactionV1 } from "../shared/context-compaction.ts";

const SECRET = "Lexi says the discount is forty";
const PLAN = "Payroll on Friday";
let clock = 1_760_000_000_000;
const row = (id: string, patch: Partial<Message>): Message => ({ id, at: clock += 60_000, role: "bot", kind: "text", ...patch });
const talk = (from: number, count: number) => Array.from({ length: count }, (_, i) => [
  row(`u${from + i}`, { role: "user", text: `Point ${from + i}. ${"More details. ".repeat(40)}` }),
  row(`b${from + i}`, { text: "Done." }),
]).flat();
const lexi = (id: string, text: string) => row(id, {
  kind: "note", text,
  comm: {
    groupId: "dm", withBotId: "lexi", withName: "Lexi", withColor: "blue", peer: "reply", taskId: `task-${id}`, mailKey: `task-${id}:reply:t`, state: "done",
    read: { state: "read", via: "fold", turnId: "turn", at: 1_000, upto: text.length },
  },
});
const card = (id: string) => row(id, {
  kind: "routine.run", text: "Routine card",
  routineRun: { runId: id, routineId: "routine-1", routineName: PLAN, status: "completed", runOn: "maus", scheduledFor: clock, instruction: "Send the payroll file" },
});
const saved = (id: string, compaction?: ContextCompactionV1) => row(id, { kind: "compaction", compaction: compaction! });
const chat = () => [row("u0", { role: "user", text: "Ask Lexi for the discount." }), lexi("lexi", SECRET), card("card"), ...talk(1, 70)];

function reader() {
  const prompts: string[] = [];
  const write = async (prompt: string) => {
    prompts.push(prompt);
    return `SUMMARY\n${[SECRET, PLAN].filter((words) => prompt.includes(words)).join("\n")}\n${"The talk went on. ".repeat(60)}`;
  };
  const turn = async (messages: Message[], who: "team" | "guests", { roster = ["room-bot"], summarize = write, ...more }: { roster?: string[]; summarize?: typeof write; preserveSummary?: boolean } = {}) => {
    const excludeIds = new Set<string>();
    const hiddenIds = who === "guests" ? skipOtherBots(messages, new Set(roster), excludeIds) : undefined;
    const prepared = await prepareModelContext({ messages, contextWindow: 16_000, taskRecordText: "", excludeIds, hiddenIds, summarize, ...more });
    if (prepared.status !== "ready") throw new Error(JSON.stringify(prepared));
    return { ...prepared, words: prepared.transcript.map(({ text }) => text).join("\n") };
  };
  return { prompts, turn };
}
const lines = ({ transcript }: { transcript: Array<{ text: string }> }) => transcript.slice(1).map(({ text }) => text).join("\n");

it("gives guests a summary of their own once the team's was written with a private bot's words, and leaves the team's alone", async () => {
  const { prompts, turn } = reader();
  const rows = chat();
  const team = await turn(rows, "team");
  expect(team.compaction?.summary).toContain(SECRET);
  rows.push(saved("team", team.compaction), ...talk(71, 1));

  const guests = await turn(rows, "guests");
  expect(guests.words).not.toMatch(/Lexi|Payroll/);
  expect(guests.compaction).toMatchObject({ forGuests: true, uncoveredIds: ["lexi", "card"] });
  const before = await turn(rows, "team");
  rows.push(saved("guests", guests.compaction));
  expect((await turn(rows, "team")).transcript).toEqual(before.transcript);

  const calls = prompts.length;
  rows.push(...talk(72, 1));
  const next = await turn(rows, "guests");
  expect(next.compactionId).toBe("guests");
  expect(next.words).not.toMatch(/Lexi|Payroll/);
  expect((await turn(rows, "team")).compactionId).toBe("team");
  expect(prompts.length).toBe(calls);
});

it("keeps a private bot's words for the team when a turn for guests writes the chat's first summary", async () => {
  const { turn } = reader();
  const rows = chat();
  const guests = await turn(rows, "guests");
  expect(guests.words).not.toMatch(/Lexi|Payroll/);
  rows.push(saved("guests", guests.compaction), ...talk(71, 1));

  const team = await turn(rows, "team");
  expect(team.compaction?.summary).toContain(PLAN);
  expect(team.compaction?.summary).toContain(SECRET);
  expect(team.compaction).not.toHaveProperty("deferredMail");
  rows.push(saved("team", team.compaction), ...talk(72, 1));
  const next = await turn(rows, "team");
  expect(next.compactionId).toBe("team");
  expect(lines(next)).not.toContain(SECRET);
});

it("shares one summary while it holds nothing guests may not hear, and again once the bot joined the group", async () => {
  const { prompts, turn } = reader();
  const rows = talk(1, 70);
  const guests = await turn(rows, "guests");
  const calls = prompts.length;
  expect(guests.compaction).not.toHaveProperty("forGuests");
  rows.push(saved("shared", guests.compaction), ...talk(71, 1), lexi("lexi", SECRET), ...talk(72, 1));
  expect((await turn(rows, "team")).compactionId).toBe("shared");
  expect((await turn(rows, "guests")).compactionId).toBe("shared");
  expect(prompts.length).toBe(calls);

  rows.push(...talk(73, 60));
  const alone = await turn(rows, "guests");
  expect(alone.compaction).toMatchObject({ forGuests: true, uncoveredIds: ["lexi"] });
  rows.push(saved("alone", alone.compaction));
  const joined = await turn(rows, "guests", { roster: ["room-bot", "lexi"] });
  expect(joined.compactionId).toBe("alone");
  expect(lines(joined).split(SECRET)).toHaveLength(2);
  rows.push(...talk(133, 60));
  const both = await turn(rows, "guests", { roster: ["room-bot", "lexi"] });
  expect(both.compaction?.summary).toContain(SECRET);
  expect(both.compaction).not.toHaveProperty("forGuests");
});

it("answers guests from the lines they may hear when no summary can be written", async () => {
  const { turn } = reader();
  const down = { summarize: async () => { throw new Error("no answer"); } };
  const rows = chat();
  const stand = await turn(rows, "team", down);
  expect(isFallbackSummary(stand.compaction!.summary)).toBe(true);
  for (const summary of [(await turn(rows, "team")).compaction, stand.compaction]) {
    const path = [...rows, saved("team", summary), ...talk(71, 1)];
    const guests = await turn(path, "guests", down);
    expect(guests.words).not.toMatch(/Lexi says|Payroll/);
    expect(guests.words).toContain("Point 71.");
    expect(guests.compaction).toMatchObject({ forGuests: true, uncoveredIds: ["lexi", "card"] });
    path.push(saved("guests", guests.compaction), ...talk(72, 60));
    const next = await turn(path, "guests", down);
    expect(next.words).not.toMatch(/Lexi says|Payroll/);
    expect(next.words).toContain("Point 131.");
  }
});

it("does not hold the bot back from the team to read a long chat again for guests", async () => {
  const { prompts, turn } = reader();
  const rows = [...chat(), ...talk(71, 200)];
  rows.push(saved("team", (await turn(rows, "team")).compaction), ...talk(271, 1));
  const calls = prompts.length;
  expect(calls).toBeGreaterThan(4);
  const guests = await turn(rows, "guests");
  expect(prompts.length).toBe(calls);
  expect(isFallbackSummary(guests.compaction!.summary)).toBe(true);
  expect(guests.words).not.toMatch(/Lexi says|Payroll/);
  expect(guests.words).toMatch(/Point 2[45]\d\./);
  expect(guests.words).toContain("Point 271.");
  rows.push(saved("guests", guests.compaction), ...talk(272, 1));
  expect((await turn(rows, "guests")).compactionId).toBe("guests");
  expect(prompts.length).toBe(calls);

  const open = talk(1, 270);
  expect(isFallbackSummary((await turn(open, "guests")).compaction!.summary)).toBe(false);
});

it("names what is left out also when the summary broke off halfway", async () => {
  const { turn } = reader();
  let calls = 0;
  const rows = [...talk(1, 30), lexi("early", SECRET), ...talk(31, 30), lexi("late", SECRET), ...talk(61, 60)];
  const guests = await turn(rows, "guests", {
    preserveSummary: true,
    summarize: async () => {
      if (++calls > 3) throw new Error("no answer");
      return `SUMMARY\n${"The talk went on. ".repeat(60)}`;
    },
  });
  const covered = rows.findIndex(({ id }) => id === guests.compaction!.coveredThroughId);
  expect(guests.compaction).toMatchObject({ forGuests: true, uncoveredIds: ["early", "late"].filter((id) => rows.findIndex((line) => line.id === id) <= covered) });
  expect(guests.words).not.toContain(SECRET);
});
