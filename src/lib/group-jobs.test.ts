import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { groupJobs, hostJobLines, joinedJobLines, type GroupJob, type GroupJobsInput, type JobLine } from "./group-jobs";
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

describe("groupJobs: finished jobs from the rows a turn posted", () => {
  it("says who asked, whose PC ran it, and links a done job to its answer", () => {
    const jobs = groupJobs(input([say("a1", 1_000, ada), say("r1", 61_000, pixel, { tie: "a1" }), say("a2", 62_000, ben), say("r2", 70_000, mochi, { tie: "a2" })]));
    expect(shape(jobs)).toEqual([["a2", "Mochi", null, "done", "r2"], ["a1", "Pixel", "Ada", "done", "r1"]]);
    expect(jobs.map((job) => job.pc)).toEqual([null, "Ada"]);
    expect(jobs[1]!.took).toBe(60_000);
  });

  it("makes no job from a person's line alone, tagged or not", () => {
    expect(groupJobs(input([say("a1", 1, ada), say("a2", 2, ben)]))).toEqual([]);
  });

  it("makes no job from a row with no tie, as rows saved before this update", () => {
    const messages = [hostSays("m1", 1, "@Pixel check the cover"), botSays("r1", 2, own[0]!, "Cover checked."), hostSays("m2", 3, "thanks")];
    expect(groupJobs(input(hostJobLines(messages, "Ada"), host))).toEqual([]);
  });

  it("opens the turn's last row, and the last row says how it ended", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("r2", 3, pixel, { tie: "a1" })];
    expect(shape(groupJobs(input(lines)))).toEqual([["a1", "Pixel", null, "done", "r2"]]);
    expect(shape(groupJobs(input([...lines, say("e1", 4, pixel, { tie: "a1", end: "failed" })])))).toEqual([["a1", "Pixel", null, "failed", undefined]]);
  });

  it("orders newest ask first, and lists the 20 newest finished jobs", () => {
    const lines = Array.from({ length: 25 }, (_, n) => [say("a" + n, n * 2, ben), say("r" + n, n * 2 + 1, pixel, { tie: "a" + n })]).flat();
    const jobs = groupJobs(input(lines));
    expect(jobs).toHaveLength(20);
    expect(jobs[0]!.askId).toBe("a24");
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

  it("reads a Stop that kept some words as cancelled; a Stop before any words leaves no job", () => {
    const stopped = [hostSays("m1", 1, "@Pixel check the cover"), botSays("r1", 2, own[0]!, "Checking the co", { turnLineId: "m1", stopped: true })];
    expect(shape(groupJobs(input(hostJobLines(stopped, "Ada"), host)))).toEqual([["m1", "Pixel", null, "cancelled", undefined]]);
    expect(groupJobs(input(hostJobLines([hostSays("m1", 1, "@Pixel check the cover")], "Ada"), host))).toEqual([]);
  });

  it("ties each answer to the line its turn answered, on the host and a joined PC", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel @Mochi check the cover"),
      hostSays("m2", 2, "@Mochi now the index"),
      botSays("r1", 3, own[0]!, "Cover is fine.", { turnLineId: "m1" }),
      botSays("r2", 4, own[1]!, "Cover text is short.", { turnLineId: "m1" }),
      botSays("r3", 5, own[1]!, "Index is fine.", { turnLineId: "m2" }),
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
      botSays("r1", 3, own[0]!, "Job one done.", { turnLineId: "m1" }),
      hostSays("m3", 4, "the bold one please"),
      botSays("r2", 5, own[0]!, "Bold it is.", { turnLineId: "m3" }),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([["m3", "Pixel", null, "done", "r2"], ["m1", "Pixel", null, "done", "r1"]]);
  });

  it("never finishes a job on a progress row; the posted row or picture is the answer", () => {
    const asked = [hostSays("m1", 1, "@Pixel check the build"), botSays("m2", 2, own[0]!, "I am checking the build", { turnLineId: "m1" })];
    expect(groupJobs(input(hostJobLines(asked, "Ada", true), host))).toEqual([]);
    const posted = [...asked, botSays("m3", 3, own[0]!, "Build is green", { turnLineId: "m1", roomEntryId: "e3" })];
    expect(shape(groupJobs(input(hostJobLines(posted, "Ada", true), host)))).toEqual([["m1", "Pixel", null, "done", "m3"]]);
    const picture = [hostSays("m1", 1, "@Pixel sketch the logo"), botSays("m2", 2, own[0]!, "", { kind: "screen", turnLineId: "m1", roomEntryId: "e2" })];
    expect(shape(groupJobs(input(hostJobLines(picture, "Ada", true), host)))).toEqual([["m1", "Pixel", null, "done", "m2"]]);
  });

  it("gives a handoff the person who asked", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel look at the draft", { author: ben }),
      botSays("m2", 2, own[0]!, "@Mochi can you proofread", { turnLineId: "m1" }),
      botSays("m3", 3, own[1]!, "Proofread done", { turnLineId: "m1" }),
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
    const messages = [hostSays("m1", 1, "@Pixel check"), botSays("r1", 2, twins[1]!, "Checked.", { turnLineId: "m1" })];
    expect(groupJobs(input(hostJobLines(messages, "Ada"), { ...host, bots: twins })).map((job) => job.botId)).toEqual(["pixel-2"]);
  });
});

describe("groupJobs: live jobs from the status frame", () => {
  it("shows the line the server says a working bot answers, from when it started", () => {
    const jobs = groupJobs(input([say("a1", 1, ada), say("a2", 2, ben)], { working: [{ id: "pixel", since: 5, lineId: "a1" }] }));
    expect(shape(jobs)).toEqual([["a1", "Pixel", "Ada", "working", undefined]]);
    expect(jobs[0]!.since).toBe(5);
  });

  it("with no line in the frame, takes the newest person's line sent before the turn began", () => {
    const lines = [say("a1", 1, ada), say("a2", 2, ada), say("a3", 9, ben)];
    expect(shape(groupJobs(input(lines, { working: [{ id: "pixel", since: 5 }] })))).toEqual([["a2", "Pixel", "Ada", "working", undefined]]);
  });

  it("puts a running turn back on its line and shows queued bots on theirs", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("a2", 3, ada)];
    const jobs = groupJobs(input(lines, { working: [{ id: "pixel", since: 4, lineId: "a1" }], queued: [{ id: "pixel", lineId: "a2" }, { id: "mochi", lineId: "a2" }] }));
    expect(shape(jobs)).toEqual([["a2", "Mochi", "Ada", "queued", undefined], ["a2", "Pixel", "Ada", "queued", undefined], ["a1", "Pixel", null, "working", undefined]]);
  });

  it("leaves nothing working or queued once the frame clears, as after Stop", () => {
    const lines = [say("a1", 1, ben), say("a2", 2, ben)];
    expect(groupJobs(input(lines, { working: [{ id: "pixel", lineId: "a1" }], queued: [{ id: "mochi", lineId: "a2" }] }))).toHaveLength(2);
    expect(groupJobs(input(lines))).toEqual([]);
  });

  it("shows a bot waiting on a person as needing someone, running or not", () => {
    const lines = [say("a1", 1, ben), say("r1", 2, pixel, { tie: "a1" }), say("a2", 3, ben), say("r2", 4, pixel, { tie: "a2" })];
    expect(shape(groupJobs(input(lines, { needs: new Set(["pixel"]) })))).toEqual([["a2", "Pixel", null, "waiting", "r2"], ["a1", "Pixel", null, "done", "r1"]]);
    expect(groupJobs(input(lines, { working: [{ id: "pixel", lineId: "a2" }], needs: new Set(["pixel"]) }))[0]!.state).toBe("waiting");
  });

  it("can't reach a teammate's PC that is off, or the host while this PC can't hear it", () => {
    const off = groupJobs(input([say("a1", 1_000, ada)], { me: { id: "host", host: true }, online: ["p-ada"], heard: 120_000, working: [{ id: "mochi", lineId: "a1" }] }));
    expect(off[0]).toMatchObject({ bot: "Mochi", pc: "Ben", state: "unreachable", since: 120_000 });
    expect(groupJobs(input([say("a1", 1, ben)], { live: false, working: [{ id: "pixel", lineId: "a1" }] }))[0]).toMatchObject({ pc: "Ada", state: "unreachable" });
    // this PC's own bots run here whatever the host does
    expect(groupJobs(input([say("a1", 1, ben)], { live: false, working: [{ id: "mochi", lineId: "a1" }] }))[0]!.state).toBe("working");
    const other = groupJobs(input([say("a1", 1, ben)], { me: { id: "p-ben", host: true }, here: new Set(), live: false, working: [{ id: "pixel", lineId: "a1" }] }));
    expect(other[0]).toMatchObject({ pc: "Ada", state: "unreachable" });
  });
});

describe("job lines", () => {
  it("reads a joined log: a bot entry answers the line it replies to", () => {
    expect(joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "hi", replyToId: "j0" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "hi", turnRootId: "j1" },
      { seq: 3, id: "j3", at: 3, author: pixel, text: "hi", replyToId: "j1" },
    ] as JoinedEntry[])).toEqual([{ id: "j1", at: 1, author: ben }, { id: "j2", at: 2, author: pixel, tie: "j1" }, { id: "j3", at: 3, author: pixel, tie: "j1" }]);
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
