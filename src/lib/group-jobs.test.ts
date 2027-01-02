import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { RuntimeEvent } from "../../server/contracts.ts";
import { stoppedReplies, turnEndStamp, type GroupTurn } from "../../server/stopped-reply.ts";
import { turnUnread } from "../../server/turn-reply.ts";
import { evalSlice } from "../../server/testing/source-slice.ts";
import { initialState, reducer, type AppState, type Group, type Message } from "@/state/store";
import { groupJobs, hostJobLines, joinedJobLines, roomAway, workerJobs, type GroupJob, type GroupJobsInput, type JobLine } from "./group-jobs";
import type { JoinedEntry } from "./team-rooms";

const ada = { kind: "host" as const, id: "host", name: "Ada" };
const ben = { kind: "person" as const, id: "p-ben", name: "Ben" };
const pixel = { kind: "bot" as const, id: "pixel", name: "Pixel" };
const mochi = { kind: "bot" as const, id: "mochi", name: "Mochi", owner: "p-ben" };
const bots = [{ id: "pixel", name: "Pixel" }, { id: "mochi", name: "Mochi", owner: "p-ben" }];
const own = [{ id: "pixel", name: "Pixel" }, { id: "mochi", name: "Mochi" }];

const say = (id: string, at: number, author: JobLine["author"], more: Partial<JobLine> = {}): JobLine => ({ id, at, author, ...more });
const input = (lines: JobLine[], more: Partial<GroupJobsInput> = {}): GroupJobsInput => ({
  lines, bots, people: [{ id: "p-ben", name: "Ben" }], host: "Ada", me: { id: "p-ben" }, working: [], online: ["p-ben"], ...more,
});
const host = { me: { id: "host", host: true }, bots: own, online: [] };
const shape = (jobs: GroupJob[]) => jobs.map(({ askId, bot, asker, state, answerId }) => [askId, bot, asker, state, answerId]);
const hostSays = (id: string, at: number, text: string, more: Partial<Message> = {}) => ({ id, at, role: "user", kind: "text", text, ...more }) as Message;
const botSays = (id: string, at: number, bot: { id: string; name: string } | null, text: string, more: Partial<Message> = {}) =>
  ({ id, at, role: "bot", kind: "text", text, ...(bot ? { from: { botId: bot.id, name: bot.name, color: "blue" } } : {}), ...more }) as Message;

it.each(["cancelled", "failed"] as const)("keeps disconnected work when an earlier ask ends late as %s", end => {
  const lines = [say("old", 1, ben), say("current", 2, ben), say("late", 3, pixel, { tie: "old", end })];
  const read = (rows: JobLine[], live = false) => workerJobs(input(rows, {
    live, offline: [{ id: pixel.id, since: 2, through: "current", heard: 2 }],
  }));
  expect(read(lines)).toMatchObject([{ botId: pixel.id, state: "unreachable" }]);
  // A reconnect without a fresh presence frame still carries the offline row.
  expect(read(lines, true)).toMatchObject([{ botId: pixel.id, state: "unreachable" }]);
  expect(workerJobs(input(lines, { live: true, offline: [] }))).toEqual([]);
  for (const result of [undefined, "failed", "cancelled"] as const) {
    const done = say("done", 4, pixel, { tie: "current", end: result });
    expect(read([...lines, done, say("older", 5, pixel, { tie: "old", end })])).toEqual([]);
  }
});

it("G2 paging in an unrelated cancelled ask leaves the current room question waiting", () => {
  const entries: JoinedEntry[] = [
    { seq: 1, id: "old", at: 1, author: ben, text: "@Pixel check the old headline" },
    { seq: 2, id: "j1", at: 2, author: ben, text: "@Pixel pick a headline" },
    { seq: 3, id: "j2", at: 3, author: pixel, text: "Bold or calm?", turnRootId: "j1" },
    { seq: 4, id: "cancel-old", at: 4, author: pixel, text: "Cancelled.", turnRootId: "old", askEnd: "cancelled" },
  ];
  const jobs = (page: JoinedEntry[]) => groupJobs(input(joinedJobLines(page), { needs: new Set([pixel.id]) }));
  expect(jobs(entries.slice(1)).find((job) => job.askId === "j1")?.state).toBe("waiting");
  const expanded = jobs(entries);
  expect(expanded.find((job) => job.askId === "old")?.state).toBe("cancelled");
  const current = expanded.find((job) => job.askId === "j1");
  expect(current).toMatchObject({ state: "waiting", askId: "j1" });
  expect(workerJobs(input(joinedJobLines(entries), { needs: new Set([pixel.id]) }))).toEqual([current]);
});

it("keeps a newer request waiting when an older turn ends late, but respects cancellation of the request itself", () => {
  const lines = [say("a", 1, ben), say("b", 1, ben), say("reply", 2, pixel, { tie: "b" })];
  const waiting = (rows: JobLine[]) => workerJobs(input(rows, { needs: new Set([pixel.id]) }));
  for (const end of ["failed", "cancelled"] as const) {
    const expanded = [...lines, say("end", 3, pixel, { tie: "a", end })];
    expect(waiting(expanded)).toEqual(waiting(lines));
    expect(waiting([...expanded, say("stop", 4, pixel, { tie: "b", end })])).toEqual([]);
  }
});

describe("groupJobs: finished jobs from the rows a turn posted", () => {
  it("says who asked and links each reply to its answer", () => {
    const jobs = groupJobs(input([say("a1", 1_000, ada), say("r1", 61_000, pixel, { tie: "a1" }), say("a2", 62_000, ben), say("r2", 70_000, mochi, { tie: "a2" })]));
    expect(shape(jobs)).toEqual([["a2", "Mochi", null, "done", "r2"], ["a1", "Pixel", "Ada", "done", "r1"]]);
  });

  it("makes no job from a person's line alone, tagged or not", () => {
    expect(groupJobs(input([say("a1", 1, ada), say("a2", 2, ben)]))).toEqual([]);
  });

  it("includes an unprompted post without an asker", () => {
    const messages = [hostSays("m1", 1, "@Pixel check the cover"), botSays("r1", 2, own[0]!, "Cover checked."), hostSays("m2", 3, "thanks")];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([[undefined, "Pixel", undefined, "done", "r1"]]);
  });

  it("keeps each post in the same turn with its own target", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("r2", 3, pixel, { tie: "a1" })];
    expect(shape(groupJobs(input(lines)))).toEqual([["a1", "Pixel", null, "done", "r2"], ["a1", "Pixel", null, "done", "r1"]]);
  });

  it("reads how an ask ended from askEnd, and an older host's end lines from their words", () => {
    const tagged = joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel deploy" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "Cancelled.", replyToId: "j1", askEnd: "failed" },
      { seq: 3, id: "j3", at: 3, author: ben, text: "@Pixel retry" },
      { seq: 4, id: "j4", at: 4, author: pixel, text: "Pixel couldn't finish this.", replyToId: "j3", askEnd: "cancelled" },
    ]);
    expect(shape(groupJobs(input(tagged))).map(([askId, , , state]) => [askId, state])).toEqual([["j3", "cancelled"], ["j1", "failed"]]);
    const older = joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel deploy" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "Stopped: Ada's PC restarted. Ask again.", replyToId: "j1" },
      { seq: 3, id: "j3", at: 3, author: ben, text: "@Pixel retry" },
      { seq: 4, id: "j4", at: 4, author: pixel, text: "Cancelled.", replyToId: "j3" },
    ]);
    expect(shape(groupJobs(input(older))).map(([askId, , , state]) => [askId, state])).toEqual([["j3", "cancelled"], ["j1", "failed"]]);
  });

  it("counts a peer answer saved for the group line, leaving unrelated messages out", () => {
    const comm = { groupId: "pair", withBotId: "pixel", withName: "Pixel", withColor: "blue", peer: "reply" } as const;
    const rows = [
      hostSays("m1", 1, "@Pixel check the cover"),
      botSays("r1", 2, own[0]!, "Looks good", { comm, turnLineId: "m1", turnEnd: true }),
      botSays("r2", 3, own[0]!, "Unrelated", { comm }),
    ];
    expect(shape(groupJobs(input(hostJobLines(rows, "Ada"), host)))).toEqual([["m1", "Pixel", null, "done", "r1"]]);
  });

  it("reads a Stop that kept some words as cancelled; a Stop before any words leaves no job", () => {
    const stopped = [hostSays("m1", 1, "@Pixel check the cover"), botSays("r1", 2, own[0]!, "Checking the co", { turnLineId: "m1", stopped: true })];
    expect(shape(groupJobs(input(hostJobLines(stopped, "Ada"), host)))).toEqual([["m1", "Pixel", null, "cancelled", undefined]]);
    expect(groupJobs(input(hostJobLines([hostSays("m1", 1, "@Pixel check the cover")], "Ada"), host))).toEqual([]);
  });

  it("ties each answer to the line its turn answered, on the host and a joined PC", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel @Mochi check the cover"),
      hostSays("m2", 2, "@Mochi now the index"),
      botSays("r1", 3, own[0]!, "Cover is fine.", { turnLineId: "m1", turnEnd: true }),
      botSays("r2", 4, own[1]!, "Cover text is short.", { turnLineId: "m1", turnEnd: true }),
      botSays("r3", 5, own[1]!, "Index is fine.", { turnLineId: "m2", turnEnd: true }),
    ];
    const want = [["m2", "Mochi", null, "done", "r3"], ["m1", "Mochi", null, "done", "r2"], ["m1", "Pixel", null, "done", "r1"]];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual(want);
    const joined = joinedJobLines(messages.map((message, n) => ({ seq: n + 1, id: message.id, at: message.at, text: message.text ?? "",
      author: message.role === "user" ? ada : { kind: "bot" as const, id: message.from!.botId, name: message.from!.name }, ...(message.turnLineId ? { turnRootId: message.turnLineId } : {}) })));
    expect(shape(groupJobs(input(joined, { bots: own })))).toEqual(want.map(([askId, bot, , state, answerId]) => [askId, bot, "Ada", state, answerId]));
  });

  it("adds nothing for a line the server sent into a running turn, or a typed answer to one bot", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel job one"),
      hostSays("m2", 2, "also check the footer", { steered: true }),
      botSays("r1", 3, own[0]!, "Job one done.", { turnLineId: "m1", turnEnd: true }),
      hostSays("m3", 4, "the bold one please"),
      botSays("r2", 5, own[0]!, "Bold it is.", { turnLineId: "m3", turnEnd: true }),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([["m3", "Pixel", null, "done", "r2"], ["m1", "Pixel", null, "done", "r1"]]);
  });

  it("counts a joined bot's long answer only on its last line", () => {
    const parts = [
      { seq: 1, id: "a", at: 1, author: ben, text: "@Pixel draft it" },
      { seq: 2, id: "b", at: 2, author: pixel, replyToId: "a", text: "First part", typed: "" },
      { seq: 3, id: "c", at: 3, author: pixel, replyToId: "a", text: "Last part", typed: "@" },
    ];
    const done = (lines: JoinedEntry[]) => groupJobs(input(joinedJobLines(lines))).map(job => job.answerId);
    expect([done(parts.slice(0, 2)), done(parts)]).toEqual([[], ["c"]]);
  });

  it("counts a teammate's long answer once on the host", () => {
    const parts = [
      hostSays("a", 1, "@Mochi draft it"),
      botSays("b", 2, null, "First part", { author: mochi, roomEntryId: "b", replyToId: "a", replySource: "partial_answer" }),
      botSays("c", 3, null, "Last part", { author: mochi, roomEntryId: "c", replyToId: "a" }),
    ];
    const done = (rows: Message[]) => groupJobs(input(hostJobLines(rows, "Ada"), { me: host.me })).map(job => job.answerId);
    expect([done(parts.slice(0, 2)), done(parts)]).toEqual([[], ["c"]]);
  });

  it("never finishes a job on a progress row; the posted row or picture is the answer", () => {
    const asked = [hostSays("m1", 1, "@Pixel check the build"), botSays("m2", 2, own[0]!, "I am checking the build", { turnLineId: "m1" })];
    expect(groupJobs(input(hostJobLines(asked, "Ada"), host))).toEqual([]);
    const posted = [...asked, botSays("m3", 3, own[0]!, "Build is green", { turnLineId: "m1", roomEntryId: "e3" })];
    expect(shape(groupJobs(input(hostJobLines(posted, "Ada"), host)))).toEqual([["m1", "Pixel", null, "done", "m3"]]);
    const picture = [hostSays("m1", 1, "@Pixel sketch the logo"), botSays("m2", 2, own[0]!, "", { kind: "screen", turnLineId: "m1", roomEntryId: "e2" })];
    expect(shape(groupJobs(input(hostJobLines(picture, "Ada"), host)))).toEqual([["m1", "Pixel", null, "done", "m2"]]);
  });

  it("gives a handoff the person who asked", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel look at the draft", { author: ben }),
      botSays("m2", 2, own[0]!, "@Mochi can you proofread", { turnLineId: "m1", turnEnd: true }),
      botSays("m3", 3, own[1]!, "Proofread done", { turnLineId: "m1", turnEnd: true }),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([["m1", "Mochi", "Ben", "done", "m3"], ["m1", "Pixel", "Ben", "done", "m2"]]);
    const joined = joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel look at the draft" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "@Mochi can you proofread", turnRootId: "j1" },
      { seq: 3, id: "j3", at: 3, author: { kind: "bot", id: "mochi", name: "Mochi" }, text: "Proofread done", replyToId: "j2" },
    ]);
    expect(shape(groupJobs(input(joined, { bots: own, me: { id: "p-ada" } })))).toEqual([["j2", "Mochi", "Ben", "done", "j3"], ["j1", "Pixel", "Ben", "done", "j2"]]);
  });

  it("lists the bot whose row it is when two share a name", () => {
    const twins = [{ id: "pixel", name: "Pixel" }, { id: "pixel-2", name: "Pixel" }];
    const messages = [hostSays("m1", 1, "@Pixel check"), botSays("r1", 2, twins[1]!, "Checked.", { turnLineId: "m1", turnEnd: true })];
    expect(groupJobs(input(hostJobLines(messages, "Ada"), { ...host, bots: twins })).map((job) => job.botId)).toEqual(["pixel-2"]);
  });
});

describe("groupJobs: live rows from the frame, one per bot", () => {
  const live = (jobs: GroupJob[]) => jobs.map(({ id, askId, asker, bot, state, since }) => ({ id, askId, asker, bot, state, since }));

  it("shows a working bot and when it started, under no ask", () => {
    const jobs = groupJobs(input([say("a1", 1, ada), say("a2", 2, ben)], { working: [{ id: "pixel", since: 5 }] }));
    expect(live(jobs)).toEqual([{ id: "live:pixel", askId: undefined, asker: undefined, bot: "Pixel", state: "working", since: 5 }]);
  });

  it("keeps a finished job beside its bot's live row, and lists each queued bot once", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("a2", 3, ada)];
    const jobs = groupJobs(input(lines, { working: [{ id: "pixel", since: 4 }], queued: ["pixel", "mochi"] }));
    expect(shape(jobs)).toEqual([[undefined, "Pixel", undefined, "working", undefined], [undefined, "Mochi", undefined, "queued", undefined], ["a1", "Pixel", null, "done", "r1"]]);
  });

  it("leaves nothing working or queued once the frame clears, as after Stop", () => {
    const lines = [say("a1", 1, ben), say("a2", 2, ben)];
    expect(groupJobs(input(lines, { working: [{ id: "pixel" }], queued: ["mochi"] }))).toHaveLength(2);
    expect(groupJobs(input(lines))).toEqual([]);
  });

  it("shows a bot waiting on a person as needing someone, running or not", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("a2", 3, ben), say("r2", 4, pixel, { tie: "a2" })];
    expect(shape(groupJobs(input(lines, { needs: new Set(["pixel"]) })))).toEqual([["a2", "Pixel", null, "waiting", "r2"], ["a1", "Pixel", null, "done", "r1"]]);
    expect(shape(groupJobs(input(lines, { working: [{ id: "pixel" }], needs: new Set(["pixel"]) })))[0]).toEqual([undefined, "Pixel", undefined, "waiting", undefined]);
  });

  it("can't reach a teammate's PC that is off, or the host while this PC can't hear it", () => {
    const off = groupJobs(input([say("a1", 1_000, ada)], { me: { id: "host", host: true }, online: ["p-ada"], heard: 120_000, working: [{ id: "mochi" }] }));
    expect(off[0]).toMatchObject({ bot: "Mochi", state: "unreachable", since: 120_000 });
    expect(groupJobs(input([say("a1", 1, ben)], { live: false, working: [{ id: "pixel" }] }))[0]).toMatchObject({ state: "unreachable" });
    // this PC's own bots run here whatever the host does
    expect(groupJobs(input([say("a1", 1, ben)], { live: false, working: [{ id: "mochi" }] }))[0]!.state).toBe("working");
    const other = groupJobs(input([say("a1", 1, ben)], { me: { id: "p-ben", host: true }, here: new Set(), live: false, working: [{ id: "pixel" }] }));
    expect(other[0]).toMatchObject({ state: "unreachable" });
  });
});

// Gate D's frames and thread rows, from a real app run with stub engines. The window reads each group frame
// the way src/state/store.tsx does, and the tab reads the group the way GroupView does.
describe("group activity over the frames the server sent", () => {
  const T0 = 1_700_000_000_000;
  const MIN = 60_000;
  const BEN = { kind: "person" as const, id: "p-ben", name: "Ben" };
  const ADA = { kind: "host" as const, id: "host", name: "Ada" };
  const PIXEL = { kind: "bot" as const, id: "pixel", name: "Pixel" };
  const teamBots = [{ id: "pixel", name: "Pixel" }, { id: "mochi", name: "Mochi", owner: "p-ben" }];
  const u = (id: string, n: number, text: string, more: Partial<Message> = {}) => hostSays(id, T0 + n * MIN, text, more);
  const b = (id: string, n: number, text: string, more: Partial<Message> = {}) => botSays(id, T0 + n * MIN, own[0]!, text, more);
  const e = (seq: number, id: string, author: JoinedEntry["author"], text: string, more: Partial<JoinedEntry> = {}): JoinedEntry => ({ seq, id, at: T0 + seq * MIN, author, text, ...more });
  const show = (more: Partial<GroupJobsInput>) => groupJobs({ lines: [], bots: teamBots, people: [{ id: "p-ben", name: "Ben" }], host: "Ada", me: { id: "host", host: true }, working: [], ...more })
    .map((job) => `${job.askId ?? "-"}:${job.botId} ${job.state}${job.asker === undefined ? "" : ` for ${job.asker ?? "you"}`} -> ${job.answerId ?? "-"}`);
  const frame = (more: Record<string, unknown> = {}) => ({ id: "g1", name: "Shared queue", threadId: "t1", memberIds: ["pixel"], hosted: { roomId: "r1" }, busyBotId: null, working: false, waitingBotIds: [], ...more });
  const tab = (frames: Array<Record<string, unknown>>, messages: Message[], since?: number) => {
    const state = frames.reduce<AppState>((each, next) => reducer(each, { type: "groupPatched", group: { pinnedCwd: undefined, ...next } } as never), { ...initialState, groups: [] });
    const group = state.groups[0] as Group;
    return show({ lines: hostJobLines(messages, "Ada"), working: group.busyBotId ? [{ id: group.busyBotId, since }] : [], queued: group.waitingBotIds });
  };
  const QUEUED = frame({ waitingBotIds: ["pixel"] });
  const IDLE = frame();
  const BUSY = frame({ busyBotId: "pixel", working: true });
  const stopped = (turn: GroupTurn, end: "failed" | "cancelled", text: string) => {
    const rows: Message[] = [];
    const tracker = stoppedReplies((_threadId, row) => rows.push({ id: "r1", at: T0 + MIN, role: "bot", kind: "text", ...row, stopped: true } as Message), () => turn);
    const event = (patch: Record<string, unknown>) => ({ provider: "claudeAgent", eventId: "x", createdAt: "", threadId: "t1", turnId: "t", ...patch }) as RuntimeEvent;
    tracker.observe(event({ type: "content.delta", streamKind: "assistant_text", delta: text }), () => undefined);
    tracker.observe(event({ type: "turn.completed", ok: false }), () => end);
    return rows;
  };
  const from = { botId: "pixel", name: "Pixel", color: "blue" };

  it("D1 shared group, host PC: queued, then working, then Done with its answer", () => {
    const thread = [u("m1", 0, "@Pixel check the cover", { author: ADA, roomEntryId: "e1" }), b("r1", 1, "Cover checked.", { turnLineId: "m1", roomEntryId: "e2" })];
    expect(tab([IDLE, QUEUED], thread.slice(0, 1))).toEqual(["m1:pixel queued for you -> -"]);
    expect(tab([IDLE, QUEUED, QUEUED, IDLE, BUSY], thread.slice(0, 1))).toEqual(["m1:pixel working for you -> -"]);
    expect(tab([IDLE, QUEUED, QUEUED, IDLE, BUSY, BUSY, IDLE, IDLE], thread)).toEqual(["m1:pixel done for you -> r1"]);
  });

  it("D2 shared group, host PC: Stop while only queued leaves no Queued row", () => {
    expect(tab([IDLE, QUEUED, QUEUED, IDLE], [u("m1", 0, "@Pixel check the index", { author: ADA, roomEntryId: "e1" })])).toEqual([]);
  });

  it("D3 Stop mid-answer: the stopped row as the server saves it reads Cancelled", () => {
    const thread = [u("m1", 0, "@Pixel write the outline"), ...stopped({ from, turnLineId: "m1", ask: false }, "cancelled", "STUB CLAUDE | re: (Rep")];
    expect(show({ lines: hostJobLines(thread, "Ada") })).toEqual(["m1:pixel cancelled for you -> -"]);
  });

  it("a crash mid-answer reads Couldn't finish", () => {
    const thread = [u("m1", 0, "@Pixel write the outline"), ...stopped({ from, turnLineId: "m1", ask: false }, "failed", "Half of the outline")];
    expect(show({ lines: hostJobLines(thread, "Ada") })).toEqual(["m1:pixel failed for you -> -"]);
  });

  it("a deadline on an ask mid-answer reads Couldn't finish once, from the ask's own end line", () => {
    const thread = [
      u("m1", 0, "@Pixel write the outline", { author: BEN, roomEntryId: "e1" }),
      ...stopped({ from, turnLineId: "m1", ask: true }, "cancelled", "Half of the outline"),
      b("m2", 2, "Pixel couldn't finish this.", { replyToId: "m1", askEnd: "failed", roomEntryId: "e2" }),
    ];
    expect(show({ lines: hostJobLines(thread, "Ada") })).toEqual(["m1:pixel failed for Ben -> -"]);
    const joined = joinedJobLines([e(1, "j1", BEN, "@Pixel write the outline"), e(2, "j2", PIXEL, "Pixel couldn't finish this.", { replyToId: "j1", askEnd: "failed" })]);
    expect(show({ lines: joined, me: { id: "p-ben" }, here: new Set() })).toEqual(["j1:pixel failed for you -> -"]);
  });

  it("Stop mid-answer reads Cancelled on a teammate's PC, from the end on the posted line", () => {
    const entries = [e(1, "j1", ADA, "@Pixel write the outline"), e(2, "j2", PIXEL, "Half of the outline", { turnRootId: "j1", askEnd: "cancelled" })];
    expect(show({ lines: joinedJobLines(entries), me: { id: "p-ben" }, here: new Set() })).toEqual(["j1:pixel cancelled for Ada -> -"]);
  });

  it("D4 joined PC: Ben's own Mochi works on his question, and Ada's line gets no row", () => {
    const entries = [e(1, "j1", BEN, "@Mochi draft the page"), e(2, "j2", ADA, "lunch at 1?")];
    expect(show({ lines: joinedJobLines(entries), me: { id: "p-ben" }, here: new Set(["mochi"]), working: [{ id: "mochi", since: T0 + 2 * MIN + 1500 }] })).toEqual(["j1:mochi working for you -> -"]);
  });

  it("D4-host the same on the host PC: Ada's own line gets no row for Ben's bot", () => {
    const thread = [u("m1", 1, "@Mochi draft the page", { author: BEN, roomEntryId: "e1" }), u("m2", 2, "lunch at 1?", { author: ADA, roomEntryId: "e2" })];
    expect(show({ lines: hostJobLines(thread, "Ada"), working: [{ id: "mochi", since: T0 + 2 * MIN + 1500 }] })).toEqual(["m1:mochi working for Ben -> -"]);
  });

  it("D5 a routine turn after 'thanks': working with no ask, no row under 'thanks', m1 stays Done", () => {
    const thread = [u("m1", 0, "@Pixel check the cover"), b("r1", 1, "Cover checked.", { turnLineId: "m1", turnEnd: true }), u("m2", 2, "thanks")];
    expect(tab([frame({ busyBotId: "pixel", working: true, hosted: undefined })], thread, T0 + 600 * MIN)).toEqual(["-:pixel working -> -", "m1:pixel done for you -> r1"]);
  });

  it("D6 the same turn in a window that saw the earlier ask run: the earlier ask stays Done with its answer", () => {
    const thread = [u("m1", 0, "@Pixel check the cover"), b("r1", 1, "Cover checked.", { turnLineId: "m1", turnEnd: true })];
    expect(tab([BUSY, IDLE, frame({ busyBotId: "pixel", working: true })].map((each) => ({ ...each, hosted: undefined })), thread, T0 + 600 * MIN))
      .toEqual(["-:pixel working -> -", "m1:pixel done for you -> r1"]);
  });

  it("C1 two asks, two answers: each Done row opens its own answer", () => {
    const thread = [u("m1", 0, "@Pixel job one"), b("r1", 1, "One done.", { turnLineId: "m1", turnEnd: true }), u("m2", 2, "@Pixel job two"), b("r2", 3, "Two done.", { turnLineId: "m2", turnEnd: true })];
    expect(show({ lines: hostJobLines(thread, "Ada") })).toEqual(["m2:pixel done for you -> r2", "m1:pixel done for you -> r1"]);
  });

  it("C2 an answer that lands after a newer line keeps its own ask and the live row names the next one", () => {
    const thread = [u("m1", 0, "@Pixel job one"), u("m2", 1, "@Pixel job two"), b("r1", 2, "One done.", { turnLineId: "m1", turnEnd: true })];
    expect(show({ lines: hostJobLines(thread, "Ada"), working: [{ id: "pixel", since: T0 + 2 * MIN + 1000 }] })).toEqual(["m2:pixel working for you -> -", "m1:pixel done for you -> r1"]);
  });

  it("C3 Ben asks Pixel, Pixel hands to Mochi: both rows are for Ben", () => {
    const thread = [
      u("m1", 0, "@Pixel plan the launch", { author: BEN, roomEntryId: "e1" }),
      b("r1", 1, "Plan ready. @Mochi please draft it.", { turnLineId: "m1", roomEntryId: "e2" }),
      { id: "r2", role: "bot", kind: "text", text: "Draft ready.", at: T0 + 2 * MIN, author: { kind: "bot", id: "mochi", name: "Mochi", owner: "p-ben" }, replyToId: "m1", roomEntryId: "e3" } as Message,
    ];
    expect(show({ lines: hostJobLines(thread, "Ada") }).sort()).toEqual(["m1:mochi done for Ben -> r2", "m1:pixel done for Ben -> r1"]);
  });

  it("C4 Pixel asked a person something and waits: Needs someone, under its ask", () => {
    const thread = [u("m1", 0, "@Pixel pick a headline"), b("r1", 1, "Asking.", { turnLineId: "m1", turnEnd: true })];
    expect(show({ lines: hostJobLines(thread, "Ada"), needs: new Set(["pixel"]) })).toEqual(["m1:pixel waiting for you -> r1"]);
  });

  it("C5 joined PC: rows tied by turnRootId name the right asker; host offline turns a live row into Can't reach", () => {
    const entries = [e(1, "j1", BEN, "@Pixel job one"), e(2, "j2", PIXEL, "One done.", { turnRootId: "j1" }), e(3, "j3", ADA, "@Pixel job two")];
    const read = (more: Partial<GroupJobsInput>) => show({ lines: joinedJobLines(entries), me: { id: "p-ben" }, here: new Set<string>(), working: [{ id: "pixel", since: T0 + 3 * MIN + 500 }], ...more });
    expect(read({})).toEqual(["j3:pixel working for Ada -> -", "j1:pixel done for you -> j2"]);
    expect(read({ live: false, heard: T0 + 3 * MIN })).toEqual(["j3:pixel unreachable for Ada -> -", "j1:pixel done for you -> j2"]);
  });

  it("a local turn that says a first line, uses a tool and answers 10 s later: one Working row until the turn ends, then one Done row", () => {
    const SEC = 1000;
    const thread = [
      hostSays("m1", T0, "@Pixel plan the launch [steps]"),
      botSays("r1", T0 + 2 * SEC, own[0]!, "Let me look at the files first.", { turnLineId: "m1" }),
      { id: "a1", role: "bot", kind: "activity", at: T0 + 2 * SEC, from, turnLineId: "m1", tool: { name: "Read", ok: true } } as Message,
    ];
    const answer = botSays("r2", T0 + 12 * SEC, own[0]!, "Here is the plan: three steps.", { turnLineId: "m1" });
    const busy = frame({ busyBotId: "pixel", working: true, hosted: undefined });
    expect(tab([busy], thread, T0)).toEqual(["m1:pixel working for you -> -"]);
    expect(tab([busy], [...thread, answer], T0)).toEqual(["m1:pixel working for you -> -"]);
    expect(tab([busy, frame({ hosted: undefined })], [...thread, { ...answer, turnEnd: true }])).toEqual(["m1:pixel done for you -> r2"]);
  });

  for (const shared of [false, true]) {
    it(`Stop during a tool call after a first line, ${shared ? "shared" : "local"} group: one Cancelled row, never Done on the first line`, () => {
      const turnRows = [
        botSays("r1", T0 + 2000, own[0]!, "Let me look at the files first.", { turnLineId: "m1" }),
        { id: "a1", role: "bot", kind: "activity", at: T0 + 3000, from, turnLineId: "m1", tool: { name: "Read", ok: true } } as Message,
      ];
      const end = turnEndStamp(turnRows as never, { from, turnLineId: "m1", ask: false }, "cancelled");
      const thread = [hostSays("m1", T0, "@Pixel plan the launch"), ...turnRows.map((row) => (row.id === end?.id ? { ...row, ...end.patch, ...(shared ? { roomEntryId: "e2" } : {}) } : row))];
      const hosted = shared ? {} : { hosted: undefined };
      expect(tab([frame({ busyBotId: "pixel", working: true, ...hosted }), frame(hosted)], thread)).toEqual(["m1:pixel cancelled for you -> -"]);
    });
  }

  // the server's own Stop release and turn.completed stamp, run in the order each engine ends a stopped turn
  const serverStop = (order: "completed first" | "completed after Stop") => {
    const parsed = ts.createSourceFile("index.ts", readFileSync(new URL("../../server/index.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const find = (node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined => (predicate(node) ? node : ts.forEachChild(node, (child) => find(child, predicate)));
    const text = (nodes: ts.Node[]) => ts.transpileModule(nodes.map((node) => node.getText(parsed)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const completed = find(parsed, (node) => ts.isCaseClause(node) && node.expression.getText(parsed) === '"turn.completed"' && node.getText(parsed).includes("turnEndStamp(")) as ts.CaseClause;
    const body = completed.statements.length === 1 && ts.isBlock(completed.statements[0]!) ? completed.statements[0].statements : completed.statements;
    const stamp = body.filter((node) => /^(const cut =|let turnRows|const addedMessage|const groupTurn|const asked =|const voted =|const end = groupTurn|if \(end && !member\?\.snapshot && !roomHeld\))/.test(node.getText(parsed)));
    const freed = find(completed, (node) => ts.isExpressionStatement(node) && node.getText(parsed).startsWith("store.patchGroup(group.id, { busyBotId: groupLines.busy(roomThreadId),"))!;
    const release = parsed.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === "releaseInterruptedBot")!;
    const rows: Message[] = [hostSays("m1", T0, "@Pixel plan the launch")];
    const group = { id: "g1", busyBotId: "pixel" as string | null };
    let published: Message | undefined;
    const store = {
      row: (_threadId: string, id: string) => rows.findLast((row) => row.id === id),
      messagesFor: () => rows,
      rowMark: () => ({ count: rows.length }),
      rowsSince: (_threadId: string, mark: { count: number }) => rows.slice(mark.count),
      patchRow: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(rows.find((row) => row.id === id)!, patch),
      groupByThread: () => group,
      // a shared group posts the turn's words once the bot is free
      patchGroup: (_id: string, patch: Partial<typeof group>) => {
        if (group.busyBotId && patch.busyBotId === null) published = { ...rows.findLast((row) => row.kind === "text")! };
        Object.assign(group, patch);
      },
      bot: () => ({ busy: false }),
      setActivity: () => {},
    };
    const deps: Record<string, unknown> = {
      store, group, verifyDisposition: { interrupted: true }, unreadTurns: turnUnread(), roomTurnLines: new Map([["t1", { from, turnLineId: "m1", ask: false }]]), turnEndStamp,
      stoppedTurnEnd: () => "cancelled", lastReply: new Map(), event: { threadId: "t1", turnId: "turn-1" }, roomThreadId: "t1", turnOwnerId: "pixel", member: undefined, roomHeld: false,
      summaryBuild: { onSettled() {} }, forumTurnWatcher: { turnStopped() {} },
      groupSpeakers: new Map(), groupLines: { busy: () => null }, activeVpsThreads: new Map(), stopScreenPoller: () => {}, onRoomLane: () => false, paneNoteTurnThreads: new Set(),
    };
    const run = (body: string) => evalSlice(deps, `{${body}}`, "serverStop deps in src/lib/group-jobs.test.ts");
    (deps.unreadTurns as ReturnType<typeof turnUnread>).start("t1", "turn-1", store.rowMark());
    rows.push(
      botSays("r1", T0 + 2000, own[0]!, "Let me look at the files first.", { turnLineId: "m1" }),
      { id: "a1", role: "bot", kind: "activity", at: T0 + 3000, from, turnLineId: "m1", tool: { name: "Read", ok: true } } as Message,
    );
    const turnEnds = () => run(text([...stamp, freed]));
    const stop = () => run(`${text([release])}\nreleaseInterruptedBot("pixel", "t1");`);
    if (order === "completed first") {
      turnEnds();
      stop();
    } else {
      stop();
      turnEnds();
    }
    expect(group).not.toHaveProperty("unread", true);
    return { rows: rows.slice(1), published: published! };
  };

  for (const order of ["completed first", "completed after Stop"] as const) {
    const ask = hostSays("m1", T0, "@Pixel plan the launch");
    it(`Stop during a tool call, turn.completed ${order}, local group: one Cancelled row`, () => {
      const { rows } = serverStop(order);
      expect(tab([frame({ busyBotId: "pixel", working: true, hosted: undefined }), frame({ hosted: undefined })], [ask, ...rows])).toEqual(["m1:pixel cancelled for you -> -"]);
    });

    it(`Stop during a tool call, turn.completed ${order}, shared group: Cancelled on the host and on a teammate's PC`, () => {
      const { rows, published } = serverStop(order);
      expect(tab([BUSY, IDLE], [ask, ...rows.map((row) => (row.id === published.id ? { ...row, roomEntryId: "j2" } : row))])).toEqual(["m1:pixel cancelled for you -> -"]);
      const entry = e(2, "j2", PIXEL, published.text!, { turnRootId: "j1", ...(published.askEnd ? { askEnd: published.askEnd } : {}) });
      expect(show({ lines: joinedJobLines([e(1, "j1", BEN, "@Pixel plan the launch"), entry]), me: { id: "p-ben" } })).toEqual(["j1:pixel cancelled for you -> -"]);
    });
  }

  it("C6 an answer that is only a picture is the job's answer", () => {
    const thread = [u("m1", 0, "@Pixel draw the cover"), { id: "s1", role: "bot", kind: "screen", at: T0 + MIN, from, turnLineId: "m1", turnEnd: true } as Message];
    expect(show({ lines: hostJobLines(thread, "Ada") })).toEqual(["m1:pixel done for you -> s1"]);
  });
});

describe("job lines", () => {
  it("reads a joined log: a bot entry answers the line it replies to", () => {
    expect(joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "hi", replyToId: "j0" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "hi", turnRootId: "j1" },
      { seq: 3, id: "j3", at: 3, author: pixel, text: "hi", replyToId: "j1" },
    ] as JoinedEntry[])).toEqual([{ id: "j1", at: 1, author: ben, text: "hi", replyToId: "j0" }, { id: "j2", at: 2, author: pixel, tie: "j1", text: "hi" }, { id: "j3", at: 3, author: pixel, tie: "j1", text: "hi" }]);
  });

  it("reads the host's thread: people, bot words and errors with their ties, never tool rows", () => {
    const messages = [
      { id: "m1", at: 1, role: "user", kind: "text", text: "@Pixel go" },
      { id: "m2", at: 2, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "Read" }, turnLineId: "m1" },
      { id: "m3", at: 3, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "error: usage limit" }, turnLineId: "m1" },
      { id: "m4", at: 4, role: "bot", kind: "text", text: "done", from: { botId: "pixel", name: "Pixel", color: "blue" }, turnLineId: "m1" },
      { id: "m5", at: 5, role: "user", kind: "text", text: "@Mochi go", author: ben },
    ] as Message[];
    expect(hostJobLines(messages, "Ada").map(({ id, author, tie, end }) => [id, author.kind, author.name, tie, end])).toEqual([
      ["m1", "host", "Ada", undefined, undefined], ["m3", "bot", "Pixel", "m1", "failed"], ["m4", "bot", "Pixel", "m1", undefined], ["m5", "person", "Ben", undefined, undefined],
    ]);
  });
});

it("reports a remote helper successor as queued after its first job finishes", () => {
  const helpers = [
    { id: "round-one", botId: "pixel", pc: "Home", state: "done", at: 110 },
    { id: "round-two", botId: "pixel", pc: "Home", state: "queued", at: 120, after: "round-one" },
  ] as const;
  for (const me of [host.me, { id: ben.id }]) {
    const snapshot = { ...input([], { me }), helpers };
    expect(workerJobs(snapshot)).toEqual([
      expect.objectContaining({ id: "helper:round-two", botId: "pixel", bot: "Pixel", pc: "Home", state: "queued", since: 120 }),
      expect.objectContaining({ id: "helper:round-one", botId: "pixel", bot: "Pixel", pc: "Home", state: "done", since: 110 }),
    ]);
    expect(workerJobs({ ...snapshot, bots: [mochi] })).toEqual([]);
  }
});

describe("roomAway: which bots a line waits for while their PC is off", () => {
  const now = Date.now();
  const ask = say("a1", now - 3, ada, { text: "@Mochi check the cover" });
  const away = (lines: JobLine[], more: Partial<GroupJobsInput> = {}) => {
    const room = input([], { me: { id: "host", host: true }, online: [], heard: lines.at(-1)?.at, ...more });
    return roomAway(room, () => lines);
  };
  const waits = [{ id: "mochi", name: "Mochi", pc: "Ben" }];

  it("names the bot once however many lines wait, until its answer to the newest one", () => {
    const later = say("a2", now - 2, ada, { text: "@Mochi and the back page" });
    expect(away([ask])).toEqual({ ids: new Set(["mochi"]), waits });
    expect(away([ask, later])!.waits).toEqual(waits);
    expect(away([ask, later, say("r1", now - 1, mochi, { tie: "a1" })])!.waits).toEqual(waits);
    expect(away([ask, later, say("n1", now - 1, mochi, { tie: "a2", progress: true })])!.waits).toEqual(waits);
    expect(away([ask, later, say("r2", now, mochi, { tie: "a2" })])!.waits).toEqual([]);
  });

  it("still waits for the offline bot while two bots here work, and ends when it answers", () => {
    const vega = { id: "vega", name: "Vega" };
    const both = { bots: [...bots, vega], working: [{ id: "pixel", since: now - 9, askId: "b1" }, { id: "vega", since: now - 2, askId: "b2" }] };
    const lines = [say("b1", now - 9, ada, { text: "@Pixel cut the film" }), ask, say("b2", now - 2, ada, { text: "@Vega draw the cover" })];
    expect(away(lines, both)!.waits).toEqual(waits);
    expect(away([...lines, say("r1", now - 1, { kind: "bot", ...vega }, { tie: "b2" })], both)!.waits).toEqual(waits);
    expect(away([...lines, say("r2", now, mochi, { tie: "a1" })], both)!.waits).toEqual([]);
  });

  it("waits for nobody after a guest's line, which no bot answers", () => {
    const guest = { kind: "person" as const, id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" };
    expect(away([say("a1", now, guest, { text: "@Mochi check the cover" })])!.waits).toEqual([]);
    expect(away([ask, say("a2", now, guest, { text: "@Mochi and mine" })])!.waits).toEqual(waits);
  });

  it("says nothing for a line another bot answers, or one too old to wake the bot", () => {
    expect(away([say("a1", now, ada, { text: "@Pixel check the cover" })])!.waits).toEqual([]);
    expect(away([say("a1", now, ada, { text: "thanks" })])!.waits).toEqual([]);
    expect(away([say("a1", now - 25 * 3_600_000, ada, { text: "@Mochi check the cover" })])!.waits).toEqual([]);
  });

  it("calls no bot offline when its PC is on, the host is older, or the bot is here", () => {
    const unread = () => { throw new Error("lines are read only for a bot whose PC is off"); };
    const room = input([], { me: { id: "host", host: true } });
    expect(roomAway({ ...room, online: ["p-ben"] }, unread)).toBeUndefined();
    expect(roomAway({ ...room, online: undefined }, unread)).toBeUndefined();
    expect(roomAway({ ...room, me: { id: "p-ben" }, online: ["p-other"] }, unread)).toBeUndefined();
    expect(roomAway({ ...room, bots: own, online: [] }, unread)).toBeUndefined();
  });

  it("reads no lines when nothing in the chat is new enough to wait", () => {
    const unread = () => { throw new Error("nothing here can still wait"); };
    for (const heard of [undefined, now - 25 * 3_600_000]) {
      expect(roomAway(input([], { me: { id: "host", host: true }, online: [], heard }), unread)).toEqual({ ids: new Set(["mochi"]), waits: [] });
    }
  });

  it("leaves the chat's own words to stand while the host is out of reach", () => {
    expect(away([ask], { me: { id: "p-kim" }, live: false, online: undefined })).toEqual({ ids: new Set(["pixel", "mochi"]), waits: [] });
  });

  it("names the group owner for a bot on the owner's other PC", () => {
    const room = { ...input([], { me: { id: "p-kim" }, people: [], online: ["p-kim"], heard: now }), hostSeats: ["p-ben"] };
    expect(roomAway(room, () => [ask])!.waits).toEqual([{ id: "mochi", name: "Mochi", pc: "Ada" }]);
  });
});

it("gives each of two bots at work its own row in History, and ends each once", () => {
  const vega = { kind: "bot" as const, id: "vega", name: "Vega" };
  const team = { ...host, bots: [pixel, vega] };
  const asks = [say("u1", 1, ada, { text: "@Pixel cut the film" }), say("u2", 5, ada, { text: "@Vega draw the cover" })];
  const rows = (lines: JobLine[], working: GroupJobsInput["working"]) =>
    groupJobs(input([...asks, ...lines], { ...team, working })).map(({ askId, bot, state }) => [askId, bot, state]).sort();
  const pixelWorks = { id: "pixel", since: 2, askId: "u1" };
  expect(rows([], [pixelWorks, { id: "vega", since: 6, askId: "u2" }])).toEqual([["u1", "Pixel", "working"], ["u2", "Vega", "working"]]);
  const cover = say("r2", 8, vega, { tie: "u2" });
  expect(rows([cover], [pixelWorks])).toEqual([["u1", "Pixel", "working"], ["u2", "Vega", "done"]]);
  expect(rows([cover, say("r1", 9, pixel, { tie: "u1" })], [])).toEqual([["u1", "Pixel", "done"], ["u2", "Vega", "done"]]);
});
