import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { groupJobs, hostJobLines, joinedJobLines, type GroupJobsInput, type JobLine } from "./group-jobs";

const ada = { kind: "host" as const, id: "host", name: "Ada" };
const ben = { kind: "person" as const, id: "p-ben", name: "Ben" };
const pixel = { kind: "bot" as const, id: "pixel", name: "Pixel" };
const mochi = { kind: "bot" as const, id: "mochi", name: "Mochi", owner: "p-ben" };
const bots = [{ id: "pixel", name: "Pixel" }, { id: "mochi", name: "Mochi", owner: "p-ben" }];

const say = (id: string, at: number, author: JobLine["author"], text: string, more: Partial<JobLine> = {}): JobLine => ({ id, at, author, text, ...more });

const input = (lines: JobLine[], more: Partial<GroupJobsInput> = {}): GroupJobsInput => ({
  lines, bots, rule: { kind: "mentions" }, people: [{ id: "p-ben", name: "Ben" }], host: "Ada", me: { id: "p-ben" }, working: [], online: ["p-ben"], ...more,
});

const rows = (jobs: ReturnType<typeof groupJobs>) => jobs.map(({ bot, asker, pc, state, askId, answerId }) => ({ bot, asker, pc, state, askId, answerId }));

describe("groupJobs", () => {
  it("says who asked, whose PC runs it, and links a done job to its answer", () => {
    const jobs = groupJobs(input([
      say("a1", 1_000, ada, "@Pixel check CI"),
      say("a2", 61_000, pixel, "CI is green", { turnRootId: "a1" }),
      say("a3", 62_000, ben, "@Mochi summarize the thread"),
    ], { working: [{ id: "mochi", since: 63_000 }] }));
    expect(rows(jobs)).toEqual([
      { bot: "Mochi", asker: null, pc: null, state: "working", askId: "a3", answerId: undefined },
      { bot: "Pixel", asker: "Ada", pc: "Ada", state: "done", askId: "a1", answerId: "a2" },
    ]);
    expect(jobs[0]!.since).toBe(63_000);
    expect(jobs[1]!.took).toBe(60_000);
  });

  it("queues a second ask behind the one a bot is on", () => {
    const jobs = groupJobs(input([say("a1", 1, ada, "@Pixel one"), say("a2", 2, ben, "@Pixel two")], { working: [{ id: "pixel", since: 5 }] }));
    expect(rows(jobs).map(({ askId, state }) => [askId, state])).toEqual([["a2", "queued"], ["a1", "working"]]);
  });

  it("shows a bot waiting on a person as needing someone", () => {
    expect(groupJobs(input([say("a1", 1, ben, "@Pixel deploy")], { needs: new Set(["pixel"]) }))[0]!.state).toBe("waiting");
  });

  it("marks a turn that ended on an error as couldn't finish", () => {
    const jobs = groupJobs(input([say("a1", 1, ben, "@Pixel deploy"), say("e1", 2, pixel, "", { failed: true })]));
    expect(jobs[0]!.state).toBe("failed");
    expect(groupJobs(input([say("a1", 1, ben, "@Mochi go")], { failed: new Set(["mochi"]) }))[0]!.state).toBe("failed");
  });

  it("can't reach a teammate's PC that is off, or the host while this PC can't hear it", () => {
    const off = groupJobs(input([say("a1", 1_000, ada, "@Mochi notes")], { me: { id: "host", host: true }, online: ["p-ada"], heard: 120_000 }));
    expect(rows(off)[0]).toMatchObject({ bot: "Mochi", pc: "Ben", state: "unreachable" });
    expect(off[0]!.since).toBe(120_000);
    const host = groupJobs(input([say("a1", 1, ben, "@Pixel check")], { live: false }));
    expect(rows(host)[0]).toMatchObject({ pc: "Ada", state: "unreachable" });
    // this PC's own bots run here whatever the host does
    expect(groupJobs(input([say("a1", 1, ben, "@Mochi go")], { live: false }))[0]!.state).toBe("queued");
  });

  it("posts no answer when the bot's next line belongs to a later ask", () => {
    const jobs = groupJobs(input([say("a1", 1, ben, "@Pixel one"), say("a2", 2, ada, "@Pixel two"), say("r2", 3, pixel, "two done", { turnRootId: "a2" })]));
    expect(rows(jobs).map(({ askId, state, answerId }) => [askId, state, answerId])).toEqual([["a2", "done", "r2"], ["a1", "done", undefined]]);
  });

  it("keeps an ask waiting while its busy bot answers an older one, and lets one turn answer queued asks", () => {
    const lines = [say("a1", 1, ben, "@Pixel one"), say("a2", 2, ada, "@Pixel two"), say("r1", 3, pixel, "one done", { turnRootId: "a1" })];
    expect(groupJobs(input(lines, { working: [{ id: "pixel", since: 3 }] }))[0]).toMatchObject({ askId: "a2", state: "working" });
    expect(groupJobs(input(lines))[0]).toMatchObject({ askId: "a2", state: "done", answerId: "r1" });
  });

  it("follows Who answers, a reply, and a handoff, which is for the person who asked", () => {
    const jobs = groupJobs(input([
      say("a1", 1, ben, "can someone check CI"),
      say("r1", 2, pixel, "On it. @Mochi run the tests", { turnRootId: "a1" }),
      say("r2", 3, mochi, "Tests pass", { replyToId: "r1" }),
      say("a2", 4, ada, "thanks", { replyToId: "r2" }),
    ], { rule: { kind: "member", botId: "pixel" } }));
    expect(rows(jobs).map(({ bot, asker, askId, state }) => [bot, asker, askId, state])).toEqual([
      ["Mochi", "Ada", "a2", "queued"],
      ["Mochi", null, "r1", "done"],
      ["Pixel", null, "a1", "done"],
    ]);
  });

  it("wakes no bot for a line that tags only a person", () => {
    expect(groupJobs(input([say("a1", 1, ada, "@Ben can you look")]))).toEqual([]);
  });
});

describe("job lines", () => {
  it("reads a joined log with its answer links", () => {
    expect(joinedJobLines([{ seq: 1, id: "j1", at: 1, author: pixel, text: "hi", turnRootId: "j0" }])).toEqual([{ id: "j1", at: 1, author: pixel, text: "hi", turnRootId: "j0" }]);
  });

  it("reads the host's thread: people, bot words and errors, never tool rows", () => {
    const messages = [
      { id: "m1", at: 1, role: "user", kind: "text", text: "@Pixel go" },
      { id: "m2", at: 2, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "Read" } },
      { id: "m3", at: 3, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "error: usage limit" } },
      { id: "m4", at: 4, role: "bot", kind: "text", text: "done", from: { botId: "pixel", name: "Pixel", color: "blue" } },
      { id: "m5", at: 5, role: "user", kind: "text", text: "@Mochi go", author: ben },
    ] as Message[];
    expect(hostJobLines(messages, "Ada").map(({ id, author, failed }) => [id, author.kind, author.name, Boolean(failed)])).toEqual([
      ["m1", "host", "Ada", false], ["m3", "bot", "Pixel", true], ["m4", "bot", "Pixel", false], ["m5", "person", "Ben", false],
    ]);
  });
});
