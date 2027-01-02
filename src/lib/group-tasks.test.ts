import { expect, it } from "vitest";
import type { Group } from "@/state/store";
import { joinedActivity, localActivity } from "./activity-pages";
import type { GroupJobsInput, JobLine } from "./group-jobs";
import { firstSentence, groupTasks, type TaskRow } from "./group-tasks";
import { translate } from "./i18n";

const a = { id: "a", name: "One", kind: "bot" } as const;
const b = { id: "b", name: "Two", kind: "bot" } as const;
const ask: JobLine = { id: "ask", author: { id: "host", name: "Host", kind: "host" }, at: 1, text: "@One @Two read the draft. Then write." };
const room: GroupJobsInput = { name: "Video", bots: [a, b], me: { id: "host", host: true }, people: [{ id: "p", name: "Kim" }], host: "Host", lines: [ask], working: [] };
const tasks = (input: Partial<GroupJobsInput>) => groupTasks({ ...room, ...input }, key => translate("en", key));
const plan = [{ step: "Write", status: "active" as const }];

it("merges by step, keeps the newest goal, assigns members and sorts done by completion", () => {
  const rows = tasks({ plans: [
    { botId: "a", goal: "Earlier", goalAt: 1, updatedAt: 5, plan: [
      ...plan, { step: "Two films", status: "pending" }, { step: "Kim checks", status: "pending" },
      { step: "Host: Review at 3:15 PM", status: "pending" }, { step: "Later", status: "done", doneAt: 4 },
      { step: "Skip", status: "skipped" },
    ] },
    { botId: "b", goal: "Latest", goalAt: 2, updatedAt: 3, plan: [
      { step: "Earlier", status: "done", doneAt: 3 }, { step: "Two films", status: "pending" },
    ] },
  ] })!;
  expect(rows.goal).toBe("Latest");
  expect(rows.total).toBe(6);
  expect(rows.done.map(row => row.text)).toEqual(["Later", "Earlier"]);
  expect(rows.next.map(row => row.owner.name)).toEqual(["Two", "One", "Kim", "Host"]);
  expect(rows.next.at(-1)).toMatchObject({ title: "Review", when: "At 3:15 PM" });
  expect(rows.current).toHaveLength(0);
});

it("shows only live jobs, keeps their labels and cuts English and Korean requests", () => {
  const rows = tasks({ working: [{ id: "a", label: "Reading files" }, { id: "b", askId: "ask" }],
    plans: [{ botId: "a", plan, updatedAt: 1 }] })!;
  expect(rows.goal).toBe("Video");
  expect(rows.current).toHaveLength(2);
  expect(rows.next).toEqual([]);
  expect(rows.current[0]).toMatchObject({ text: "Write", detail: "Reading files" });
  expect(firstSentence(rows.current[1]!.text)).toBe("read the draft.");
  expect(firstSentence("영상 1.5초를 잘라요. 다음 장면을 붙여요.")).toBe("영상 1.5초를 잘라요.");
  expect(firstSentence("Cut!\nLater")).toBe("Cut!");
});

it("links a file only to one answer by the same bot on the completed turn", () => {
  const answer = { id: "m", at: 5, author: a, file: "Real.pdf", tie: "ask" };
  const done = (lines: JobLine[]) => tasks({ lines, plans: [{ botId: "a", updatedAt: 4, plan: [
    { step: "Print", status: "done", doneAt: 4, lineId: "ask" },
  ] }] })!.done[0];
  expect(done([ask, answer])).toMatchObject({ file: "Real.pdf", target: "m" });
  expect(done([{ ...answer, tie: "other" }])?.file).toBeUndefined();
  expect(done([{ ...answer, author: b }])?.file).toBeUndefined();
  expect(done([{ ...answer, progress: true }])?.target).toBeUndefined();
  expect(done([answer, { ...answer, id: "second" }])?.file).toBeUndefined();
});

it("marks only an open question the reader can answer", () => {
  const input = { plans: [{ botId: "a", updatedAt: 2, plan }], needs: new Set(["a"]),
    questions: [{ id: "q", botId: "a", at: 2, card: { title: "Ready?" } }] };
  expect(tasks(input)?.current).toEqual([]);
  expect(tasks(input)?.next[0]).toMatchObject({ waiting: true, detail: "Ready?", target: "q" });
  expect(tasks({ ...input, answerable: new Set() })?.next[0]?.waiting).toBeFalsy();
  expect(tasks({ ...input, needs: new Set() })?.next[0]?.waiting).toBeFalsy();
});

it("shows the words a bot asked, not the card's own title", () => {
  const questions = [{ id: "q", botId: "a", at: 2, card: { title: "Your bot has a question", subtitle: "Piano or guitar?", askUser: true } }];
  const rows = tasks({ plans: [{ botId: "a", updatedAt: 2, plan }], needs: new Set(["a"]), questions })!;
  expect(rows.next[0]?.detail).toBe("Piano or guitar?");
  const busy = tasks({ plans: [{ botId: "a", updatedAt: 2, plan }], needs: new Set(["a"]), questions, working: [{ id: "a" }] })!;
  expect(busy.current[0]).toMatchObject({ state: "ask", detail: "Piano or guitar?" });
});

it("gives every open question its own row, whatever plan is saved", () => {
  const ask = (id: string, botId = "a") => ({ id, botId, at: 2, card: { title: "", subtitle: id + "?", askUser: true } });
  const asked = (input: Partial<GroupJobsInput>) => {
    const { current, next } = tasks({ needs: new Set(["a"]), ...input })!;
    return [...current, ...next].filter(row => row.waiting).map(row => [row.target, row.detail]);
  };
  const one = [["where", "where?"]];
  const both = [["where", "where?"], ["when", "when?"]];
  const done = [{ step: "Print", status: "done" as const, doneAt: 1 }];
  expect(asked({ questions: [ask("where")] })).toEqual(one);
  expect(asked({ questions: [ask("where")], plans: [{ botId: "b", updatedAt: 2, plan }] })).toEqual(one);
  expect(asked({ questions: [ask("where")], plans: [{ botId: "a", updatedAt: 2, plan: done }] })).toEqual(one);
  for (const plans of [undefined, [{ botId: "a", updatedAt: 2, plan }]]) expect(asked({ questions: [ask("where"), ask("when")], plans }).sort()).toEqual([...both].sort());
  expect(asked({ questions: [ask("where")], answerable: new Set() })).toEqual([]);
});

it("shows a waiting bot without a question's words as only waiting, never its newest message as the question", () => {
  const said: JobLine = { id: "said", at: 9, author: a, text: "Nothing needed from you.", tie: "ask" };
  const joined = { lines: [ask, said], needs: new Set(["a"]), answerable: new Set(["a"]), live: true };
  const shown = (row?: TaskRow) => ({ state: row?.state, waiting: row?.waiting, detail: row?.detail, since: row?.since, target: row?.target });
  const only = (detail?: string) => ({ state: "ask", waiting: true, detail, since: undefined, target: undefined });
  expect(shown(tasks(joined)!.current[0])).toEqual(only("Needs someone"));
  expect(shown(tasks({ ...joined, plans: [{ botId: "a", updatedAt: 2, plan }] })!.next[0])).toEqual(only());
  const questions = [{ id: "q", botId: "a", at: 2, card: { title: "", subtitle: "Piano or guitar?", askUser: true } }];
  expect(shown(tasks({ ...joined, questions })!.current[0])).toEqual({ state: "ask", waiting: true, detail: "Piano or guitar?", since: 2, target: "q" });
});

it("uses old bot plans only at home and never uses seeded steps or goals", () => {
  const taskState = { botId: "a", goal: "Old", updatedAt: 1, plan };
  const read = (extra: object) => tasks(localActivity({ name: "Video", messages: [], taskState, ...extra } as unknown as Group, room, ""));
  expect(read({})?.goal).toBe("Old");
  expect(read({ taskState: { ...taskState, instructionGoal: "Old" } })?.goal).toBe("Video");
  expect(read({ taskState: { ...taskState, instructionStep: "Write" } })).toBeUndefined();
  expect(read({ hosted: { roomId: "shared" } })).toBeUndefined();
  expect(read({ plans: [{ botId: "a", updatedAt: 3, plan: [] }] })).toBeUndefined();
});

it("keeps a step's key and place while it starts, ends and other bots save", () => {
  const read = (status: "pending" | "active" | "done", saved: [number, number], working: GroupJobsInput["working"] = []) => {
    const rows = tasks({ working, plans: [
      { botId: "b", updatedAt: saved[1], plan: [{ step: "Print", status: "pending" }] },
      { botId: "a", goal: "Film", goalAt: 1, updatedAt: saved[0], plan: [{ step: "Write", status }, { step: "Cut", status: "pending" }] },
    ] })!;
    return [...rows.current, ...rows.next, ...rows.done].sort((x, y) => x.place - y.place).map(row => `${row.place} ${row.key} ${row.state}`);
  };
  expect(read("pending", [2, 1])).toEqual(["0 write todo", "1 cut todo", "2 print todo"]);
  expect(read("active", [2, 3])).toEqual(["0 write begun", "1 cut todo", "2 print todo"]);
  expect(read("active", [4, 3], [{ id: "a" }])).toEqual(["0 write run", "1 cut todo", "2 print todo"]);
  expect(read("done", [4, 5])).toEqual(["0 write done", "1 cut todo", "2 print todo"]);
});

it("says a step runs only while its own bot works, and names the app's own word for it", () => {
  const plans = [{ botId: "a", updatedAt: 1, plan }];
  const first = (input: Partial<GroupJobsInput>) => tasks({ plans, ...input })!.current[0];
  expect(first({ working: [{ id: "a", label: "Reading a file" }] })).toMatchObject({ state: "run", step: "readingFile" });
  expect(first({ working: [{ id: "a", step: "searchingWeb" }] })).toMatchObject({ state: "run", step: "searchingWeb" });
  expect(first({ working: [{ id: "a", label: "Thinking" }] })?.step).toBeUndefined();
  expect(first({ queued: ["a"] })).toMatchObject({ state: "queued" });
  expect(first({ working: [{ id: "a" }], bots: [{ ...a, owner: "p" }, b], online: [] })).toMatchObject({ state: "queued" });
});

it("gives a step one title, without its owner's name, before, while and after its bot works on it", () => {
  const read = (status: "pending" | "active" | "done", working: GroupJobsInput["working"] = []) => {
    const rows = tasks({ working, plans: [{ botId: "a", updatedAt: 1, plan: [{ step: "One: Cut the film", status }, { step: "Print", status: "pending" }] }] })!;
    return [...rows.current, ...rows.next, ...rows.done].find(row => row.key === "one: cut the film")?.title;
  };
  expect([read("pending"), read("active"), read("active", [{ id: "a" }]), read("done")]).toEqual(Array(4).fill("Cut the film"));
});

it("shows the step of each of two bots at work, and ends one without touching the other's", () => {
  const step = (status: "active" | "done", text: string) => [{ step: text, status, doneAt: status === "done" ? 9 : undefined }];
  const at = (second: "active" | "done", working: GroupJobsInput["working"]) => {
    const rows = tasks({ working, plans: [
      { botId: "a", updatedAt: 3, plan: step("active", "Cut the film") },
      { botId: "b", updatedAt: 9, plan: step(second, "Draw the cover") },
    ] })!;
    return { current: rows.current.map(row => [row.owner.name, row.text]).sort(), done: rows.done.map(row => [row.owner.name, row.text]) };
  };
  expect(at("active", [{ id: "a" }, { id: "b" }])).toEqual({ current: [["One", "Cut the film"], ["Two", "Draw the cover"]], done: [] });
  expect(at("done", [{ id: "a" }])).toEqual({ current: [["One", "Cut the film"]], done: [["Two", "Draw the cover"]] });
});

const words = "@One Cut the film to forty seconds. Keep the voice.";
const messages = [{ id: "ask", role: "user", kind: "text", at: 1, text: words }];
const entries = [{ seq: 1, id: "ask", at: 1, author: { kind: "host" as const, id: "host", name: "Host" }, text: words }];
const guest = { ...room, me: { id: "p" }, answerable: new Set<string>(), live: true };

it.each([
  ["this PC's own bot", "Reading a file", (busy: boolean) => localActivity({ name: "Video", messages, ...(busy ? { busyBotId: "a" } : {}) } as unknown as Group, { ...room, working: busy ? [{ id: "a", since: 5 }] : [] }, "Reading a file")],
  ["a teammate's bot", "Reading a file", (busy: boolean) => localActivity({ name: "Video", messages, hosted: { roomId: "r" } } as unknown as Group,
    { ...room, bots: [{ ...a, owner: "p" }, b], online: ["p"], working: busy ? [{ id: "a", since: 5, askId: "ask", step: "readingFile" }] : [] }, "")],
  ["the host's bot on a member's PC", "Reading a file", (busy: boolean) => ({ ...guest, ...joinedActivity("/api/joined/rooms/r", entries), working: busy ? [{ id: "a", since: 5, askId: "ask", step: "readingFile" as const }] : [] })],
  ["a member's own bot on that PC", "Preparing", (busy: boolean) => ({ ...guest, ...joinedActivity("/api/joined/rooms/r", entries), bots: [{ ...a, owner: "p" }, b], here: new Set(["a"]), working: busy ? [{ id: "a", since: 5 }] : [] })],
])("shows the work of %s with no saved steps, until it ends", (_who, detail, read) => {
  const rows = tasks(read(true))!;
  expect(rows).toMatchObject({ goal: "Video", saved: false, next: [], done: [] });
  expect(rows.current).toHaveLength(1);
  expect(rows.current[0]).toMatchObject({ state: "run", detail, target: "ask", since: 5, owner: { name: "One" } });
  expect(firstSentence(rows.current[0]!.text)).toBe("Cut the film to forty seconds.");
  expect(tasks(read(false))).toBeUndefined();
});

it("shows the host the step of a bot beside the main one, as teammates see it, until its tool ends", () => {
  const read = (tool: { name: string; ok?: boolean }) => tasks(localActivity({
    name: "Video", hosted: { roomId: "r" }, busyBotId: "a", replying: [{ id: "b", since: 6, slot: "room-reply-r1", lineId: "ask" }],
    messages: [...messages, { id: "s", role: "bot", kind: "activity", at: 7, from: { botId: "b" }, roomReplyId: "r1", tool }],
  } as unknown as Group, { ...room, working: [{ id: "a", since: 5 }, { id: "b", since: 6 }] }, "Running a command"))!
    .current.map(row => [row.owner.name, row.detail, row.step, row.target]).sort();
  expect(read({ name: "Read" })).toEqual([["One", "Running a command", "runningCommand", "ask"], ["Two", "Reading a file", "readingFile", "ask"]]);
  expect(read({ name: "Read", ok: true })[1]).toEqual(["Two", "Preparing", undefined, "ask"]);
});

it("shows a bot in line or waiting for an answer with no saved steps, and no finished work", () => {
  const answer = { id: "m", at: 5, author: a, text: "Piano or guitar?", tie: "ask" };
  const lines = [ask, answer, { id: "n", at: 6, author: b, text: "Ready.", tie: "ask" }];
  expect(tasks({ lines })).toBeUndefined();
  expect(tasks({ queued: ["a"] })?.current).toMatchObject([{ state: "queued", detail: "Queued", target: "ask" }]);
  expect(tasks({ lines, needs: new Set(["a"]) })?.current).toMatchObject([{ state: "ask", waiting: true, detail: "Needs someone", target: undefined, since: undefined }]);
  expect(tasks({ lines, needs: new Set(["a"]), answerable: new Set() })?.current).toMatchObject([{ state: "queued", detail: "Needs someone", target: "m" }]);
  expect(tasks({ lines, needs: new Set(["gone"]) })).toBeUndefined();
  expect(tasks({ lines: [ask, { ...answer, author: { ...a, id: "gone" } }], needs: new Set(["gone"]) })).toBeUndefined();
});

it("shows a waiting row's state as words of its own, in English and Korean", () => {
  const words = (lang: "en" | "ko", input: Partial<GroupJobsInput>) => groupTasks({ ...room, ...input }, key => translate(lang, key))?.current[0]?.detail;
  const away = { bots: [{ ...a, owner: "p" }], people: [{ id: "p", name: "Kim", online: false }], offline: [{ id: "a", owner: "p", through: "ask" }] };
  const asks = { lines: [ask, { id: "m", at: 5, author: a, tie: "ask" }], needs: new Set(["a"]) };
  expect([words("en", { queued: ["a"] }), words("en", away), words("en", asks)]).toEqual(["Queued", "Offline", "Needs someone"]);
  expect([words("ko", { queued: ["a"] }), words("ko", away), words("ko", asks)]).toEqual(["대기 중", "오프라인", "확인 필요"]);
});
