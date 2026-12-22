import { expect, it } from "vitest";
import type { Group } from "@/state/store";
import { localActivity } from "./activity-pages";
import type { GroupJobsInput, JobLine } from "./group-jobs";
import { firstSentence, groupTasks } from "./group-tasks";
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
    questions: new Map([["a", { id: "q", at: 2, card: { title: "Ready?" } }]]) };
  expect(tasks(input)?.current).toEqual([]);
  expect(tasks(input)?.next[0]).toMatchObject({ waiting: true, detail: "Ready?", target: "q" });
  expect(tasks({ ...input, answerable: new Set() })?.next[0]?.waiting).toBeFalsy();
  expect(tasks({ ...input, needs: new Set() })?.next[0]?.waiting).toBeFalsy();
});

it("shows the words a bot asked, not the card's own title", () => {
  const questions = new Map([["a", { id: "q", at: 2, card: { title: "Your bot has a question", subtitle: "Piano or guitar?", askUser: true } }]]);
  const rows = tasks({ plans: [{ botId: "a", updatedAt: 2, plan }], needs: new Set(["a"]), questions })!;
  expect(rows.next[0]?.detail).toBe("Piano or guitar?");
  const busy = tasks({ plans: [{ botId: "a", updatedAt: 2, plan }], needs: new Set(["a"]), questions, working: [{ id: "a" }] })!;
  expect(busy.current[0]).toMatchObject({ state: "ask", detail: "Piano or guitar?" });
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
