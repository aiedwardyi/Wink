import { describe, expect, it } from "vitest";

import type { Message } from "@/state/store";
import { groupJobs, hostJobLines, joinedJobLines, type GroupJob, type GroupJobsInput, type JobLine } from "./group-jobs";
import type { JoinedEntry } from "./team-rooms";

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
    const jobs = groupJobs(input([say("a1", 1, ben, "@Pixel deploy"), say("e1", 2, pixel, "", { end: "failed", final: true })]));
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

  it("keeps an ask open while its bot answers an older one, busy or idle", () => {
    const lines = [say("a1", 1, ben, "@Pixel one"), say("a2", 2, ada, "@Pixel two"), say("r1", 3, pixel, "one done", { turnRootId: "a1" })];
    expect(groupJobs(input(lines, { working: [{ id: "pixel", since: 3 }] }))[0]).toMatchObject({ askId: "a2", state: "working" });
    expect(rows(groupJobs(input(lines))).map(({ askId, state, answerId }) => [askId, state, answerId])).toEqual([["a2", "queued", undefined], ["a1", "done", "r1"]]);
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

describe("groupJobs on what the room really ran", () => {
  const own = [{ id: "pixel", name: "Pixel" }, { id: "mochi", name: "Mochi" }];
  const host = { me: { id: "host", host: true }, bots: own, online: [] };
  const hostSays = (id: string, at: number, text: string, more: Partial<Message> = {}) => ({ id, at, role: "user", kind: "text", text, ...more }) as Message;
  const botSays = (id: string, at: number, bot: { id: string; name: string } | null, text: string, more: Partial<Message> = {}) =>
    ({ id, at, role: "bot", kind: "text", text, ...(bot ? { from: { botId: bot.id, name: bot.name, color: "blue" } } : {}), ...more }) as Message;
  const shape = (jobs: GroupJob[]) => jobs.map(({ askId, bot, asker, state, answerId }) => [askId, bot, asker, state, answerId]);

  it("keeps a finished reply that lost its bot on its job, so the next ask is the one working", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel @Mochi check the cover"),
      botSays("m2", 2, own[0]!, "Cover looks fine"),
      botSays("m3", 3, null, "Cover text is short"),
      hostSays("m4", 4, "@Mochi now the index", { author: ben }),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), { ...host, working: [{ id: "mochi", since: 5 }] })))).toEqual([
      ["m4", "Mochi", "Ben", "working", undefined],
      ["m1", "Mochi", null, "done", "m3"],
      ["m1", "Pixel", null, "done", "m2"],
    ]);
  });

  it("counts a posted picture as the answer", () => {
    const messages = [hostSays("m1", 1, "@Pixel sketch the logo"), botSays("m2", 2, own[0]!, "", { kind: "screen", roomEntryId: "e2" })];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada", true), host)))).toEqual([["m1", "Pixel", null, "done", "m2"]]);
  });

  it("opens each queued ask's own answer", () => {
    const jobs = groupJobs(input([
      say("a1", 1, ada, "@Pixel check the cover"), say("a2", 2, ada, "@Pixel check the index"),
      say("r1", 3, pixel, "Cover checked."), say("r2", 4, pixel, "Index checked."),
    ]));
    expect(shape(jobs)).toEqual([["a2", "Pixel", "Ada", "done", "r2"], ["a1", "Pixel", "Ada", "done", "r1"]]);
  });

  it("never marks a job done on a progress line, only on the answer the turn posted", () => {
    const asked = [hostSays("m1", 1, "@Pixel check the build"), botSays("m2", 2, own[0]!, "I am checking the build")];
    expect(shape(groupJobs(input(hostJobLines(asked, "Ada", true), { ...host, working: [{ id: "pixel", since: 2 }] })))).toEqual([["m1", "Pixel", null, "working", undefined]]);
    const posted = [...asked, botSays("m3", 3, own[0]!, "Build is green", { roomEntryId: "e3" })];
    expect(shape(groupJobs(input(hostJobLines(posted, "Ada", true), host)))).toEqual([["m1", "Pixel", null, "done", "m3"]]);
  });

  it("reads how an ask ended from its line's askEnd, never its words", () => {
    const jobs = groupJobs(input(joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel deploy" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "Stopped: Ada's PC restarted. Ask again.", replyToId: "j1", askEnd: "failed" },
      { seq: 3, id: "j3", at: 3, author: ben, text: "@Pixel retry" },
      { seq: 4, id: "j4", at: 4, author: pixel, text: "Cancelled.", replyToId: "j3", askEnd: "cancelled" },
      { seq: 5, id: "j5", at: 5, author: ben, text: "@Pixel ship it" },
      { seq: 6, id: "j6", at: 6, author: pixel, text: 'Pixel can\'t take requests from you yet. Ada has to turn on "Can make bots work" for you.', replyToId: "j5", askEnd: "failed" },
    ])));
    expect(shape(jobs)).toEqual([
      ["j5", "Pixel", null, "failed", undefined], ["j3", "Pixel", null, "cancelled", undefined], ["j1", "Pixel", null, "failed", undefined],
    ]);
    const mirrored = [hostSays("m1", 1, "@Pixel deploy", { author: ben, roomEntryId: "e1" }), botSays("m2", 2, own[0]!, "Cancelled.", { author: pixel, roomEntryId: "e2", replyToId: "m1", askEnd: "cancelled" })];
    expect(shape(groupJobs(input(hostJobLines(mirrored, "Ada", true), host)))).toEqual([["m1", "Pixel", "Ben", "cancelled", undefined]]);
  });

  it("trusts askEnd over words that say otherwise", () => {
    const jobs = groupJobs(input(joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel try once more" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "Cancelled.", replyToId: "j1", askEnd: "failed" },
      { seq: 3, id: "j3", at: 3, author: ben, text: "@Pixel last go" },
      { seq: 4, id: "j4", at: 4, author: pixel, text: "Pixel couldn't finish this.", replyToId: "j3", askEnd: "cancelled" },
    ])));
    expect(shape(jobs).map(([askId, , , state]) => [askId, state])).toEqual([["j3", "cancelled"], ["j1", "failed"]]);
  });

  it("reads an older host's end lines, which carry no askEnd, from their words", () => {
    const jobs = groupJobs(input(joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel deploy" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "Stopped: Ada's PC restarted. Ask again.", replyToId: "j1" },
      { seq: 3, id: "j3", at: 3, author: ben, text: "@Pixel retry" },
      { seq: 4, id: "j4", at: 4, author: pixel, text: "Cancelled.", replyToId: "j3" },
      { seq: 5, id: "j5", at: 5, author: ben, text: "@Pixel ship it" },
      { seq: 6, id: "j6", at: 6, author: pixel, text: 'Pixel can\'t take requests from you yet. Ada has to turn on "Can make bots work" for you.', replyToId: "j5" },
    ])));
    expect(shape(jobs).map(([askId, , , state]) => [askId, state])).toEqual([["j5", "failed"], ["j3", "cancelled"], ["j1", "failed"]]);
  });

  it("ties each answer to the line its turn answered, after a Stop or a silent turn, on every PC", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel check the cover"),
      hostSays("m2", 2, "@Pixel check the index"),
      botSays("r2", 3, own[0]!, "Index checked.", { turnLineId: "m2" }),
      hostSays("m3", 4, "@Pixel third thing"),
      botSays("r3", 5, own[0]!, "Third done.", { turnLineId: "m3" }),
    ];
    const want = [["m3", "Pixel", null, "done", "r3"], ["m2", "Pixel", null, "done", "r2"], ["m1", "Pixel", null, "cancelled", undefined]];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual(want);
    const shared = messages.map((message) => ({ ...message, roomEntryId: "e-" + message.id, ...(message.role === "user" ? { author: ada } : {}) }));
    expect(shape(groupJobs(input(hostJobLines(shared, "Ada", true), host)))).toEqual(want);
    const joined = joinedJobLines([
      { seq: 1, id: "m1", at: 1, author: ada, text: "@Pixel check the cover" },
      { seq: 2, id: "m2", at: 2, author: ada, text: "@Pixel check the index" },
      { seq: 3, id: "r2", at: 3, author: pixel, text: "Index checked.", turnRootId: "m2" },
      { seq: 4, id: "m3", at: 4, author: ada, text: "@Pixel third thing" },
      { seq: 5, id: "r3", at: 5, author: pixel, text: "Third done.", turnRootId: "m3" },
    ]);
    expect(shape(groupJobs(input(joined, { bots: own })))).toEqual(want.map(([askId, bot, , state, answerId]) => [askId, bot, "Ada", state, answerId]));
    const stopped = [hostSays("m1", 1, "@Pixel check the cover"), botSays("r1", 2, own[0]!, "Checking the co", { turnLineId: "m1", stopped: true })];
    expect(shape(groupJobs(input(hostJobLines(stopped, "Ada"), host)))).toEqual([["m1", "Pixel", null, "cancelled", undefined]]);
  });

  it("opens the answer a turn tied to when a later ask for the bot came first", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel @Mochi check the cover"),
      hostSays("m2", 2, "@Mochi now the index"),
      botSays("r1", 3, own[0]!, "Cover is fine.", { turnLineId: "m1" }),
      botSays("r2", 4, own[1]!, "Cover text is short.", { turnLineId: "m1" }),
      botSays("r3", 5, own[1]!, "Index is fine.", { turnLineId: "m2" }),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([
      ["m2", "Mochi", null, "done", "r3"], ["m1", "Mochi", null, "done", "r2"], ["m1", "Pixel", null, "done", "r1"],
    ]);
  });

  it("gives a typed answer to a bot's question to that bot only, unless it tags another", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel pick a headline"),
      botSays("r1", 2, own[0]!, "Which one?", { turnLineId: "m1" }),
      hostSays("m2", 3, "the bold one please", { askedBy: "pixel" }),
      hostSays("m3", 4, "@Mochi you pick", { askedBy: "pixel" }),
    ];
    const jobs = groupJobs(input(hostJobLines(messages, "Ada"), { ...host, rule: { kind: "everyone" } }));
    expect(jobs.map((job) => `${job.askId}:${job.botId}`)).toEqual(["m3:mochi", "m2:pixel", "m1:pixel"]);
  });

  it("shows the bot picked from the menu when two share a name", () => {
    const twins = [{ id: "pixel", name: "Pixel" }, { id: "pixel-2", name: "Pixel" }];
    const jobs = groupJobs(input(hostJobLines([hostSays("m1", 1, "@Pixel check", { mentionIds: ["pixel-2"] })], "Ada"), { ...host, bots: twins }));
    expect(jobs.map((job) => job.botId)).toEqual(["pixel-2"]);
  });

  it("keeps who took an untagged ask when Who answers changes later", () => {
    const lines = [say("a1", 1, ben, "check CI"), say("r1", 2, pixel, "CI is green", { turnRootId: "a1" })];
    for (const botId of ["pixel", "mochi"]) expect(shape(groupJobs(input(lines, { rule: { kind: "member", botId } })))).toEqual([["a1", "Pixel", null, "done", "r1"]]);
  });

  it("gives a handoff the person who asked, on the host and on their PC", () => {
    const messages = [
      hostSays("m1", 1, "@Pixel look at the draft", { author: ben }),
      botSays("m2", 2, own[0]!, "@Mochi can you proofread"),
      botSays("m3", 3, own[1]!, "Proofread done"),
    ];
    expect(shape(groupJobs(input(hostJobLines(messages, "Ada"), host)))).toEqual([["m2", "Mochi", "Ben", "done", "m3"], ["m1", "Pixel", "Ben", "done", "m2"]]);
    const joined = joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel look at the draft" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "@Mochi can you proofread", turnRootId: "j1" },
    ]);
    expect(shape(groupJobs(input(joined, { bots: own })))).toEqual([["j2", "Mochi", null, "queued", undefined], ["j1", "Pixel", null, "done", "j2"]]);
  });

  it("makes no job from a file post's caption", () => {
    const lines = joinedJobLines([
      { seq: 1, id: "j1", at: 1, author: ben, text: "@Pixel share the logo" },
      { seq: 2, id: "j2", at: 2, author: pixel, text: "@Mochi here is the logo", turnRootId: "j1", files: [{ id: "f1", name: "logo.png", type: "image/png", bytes: 10 }] },
    ] as JoinedEntry[]);
    for (const set of [bots, own]) expect(groupJobs(input(lines, { bots: set })).map((job) => job.bot)).toEqual(["Pixel"]);
  });

  it("shows every bot a host bot's line hands off to", () => {
    const three = [...own, { id: "pixel-two", name: "Pixel Two" }];
    const jobs = groupJobs(input([say("a1", 1, ada, "@Mochi plan it"), say("r1", 2, mochi, "@Pixel draw it, @Pixel Two write it")], { ...host, bots: three }));
    expect(shape(jobs).filter(([askId]) => askId === "r1")).toEqual([["r1", "Pixel Two", null, "queued", undefined], ["r1", "Pixel", null, "queued", undefined]]);
  });

  it("puts a host bot on the host's PC for the owner's other PC, and can't reach it while the host is off", () => {
    const jobs = groupJobs(input([say("a1", 1, ben, "@Pixel check")], { me: { id: "p-ben", host: true }, here: new Set(), live: false }));
    expect(rows(jobs)[0]).toMatchObject({ pc: "Ada", state: "unreachable" });
  });

  it("can't reach a teammate's PC once the last one leaves, as when one of two leaves", () => {
    for (const online of [[], ["p-cy"]]) {
      const jobs = groupJobs(input([say("a1", 1, ada, "@Mochi notes")], { me: { id: "host", host: true }, online }));
      expect(rows(jobs)[0]).toMatchObject({ pc: "Ben", state: "unreachable" });
    }
  });
});

describe("job lines", () => {
  it("reads a joined log with its answer links", () => {
    expect(joinedJobLines([{ seq: 1, id: "j1", at: 1, author: pixel, text: "hi", turnRootId: "j0" }])).toEqual([{ id: "j1", at: 1, author: pixel, text: "hi", turnRootId: "j0", final: true }]);
  });

  it("reads the host's thread: people, bot words and errors, never tool rows", () => {
    const messages = [
      { id: "m1", at: 1, role: "user", kind: "text", text: "@Pixel go" },
      { id: "m2", at: 2, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "Read" } },
      { id: "m3", at: 3, role: "bot", kind: "activity", from: { botId: "pixel", name: "Pixel", color: "blue" }, tool: { name: "error: usage limit" } },
      { id: "m4", at: 4, role: "bot", kind: "text", text: "done", from: { botId: "pixel", name: "Pixel", color: "blue" } },
      { id: "m5", at: 5, role: "user", kind: "text", text: "@Mochi go", author: ben },
    ] as Message[];
    expect(hostJobLines(messages, "Ada").map(({ id, author, end }) => [id, author.kind, author.name, end === "failed"])).toEqual([
      ["m1", "host", "Ada", false], ["m3", "bot", "Pixel", true], ["m4", "bot", "Pixel", false], ["m5", "person", "Ben", false],
    ]);
  });
});
