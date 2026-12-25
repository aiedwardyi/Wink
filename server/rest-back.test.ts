import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NoteGenerator } from "./memory-pass.ts";
import { lineMark } from "./note-rest.ts";
import type { RestItem } from "./note-rest-plan.ts";
import { itemKey } from "./note-use.ts";
import { applyPicks, currentPicks } from "./picks.ts";
import { backPrompt, chatLines, createRestBack, parseBack, REST_HEADER, type RestBackDeps } from "./rest-back.ts";
import type { Message } from "./store.ts";

const NOTES = [
  "Sidebar width: 240 px", "Invoice font: Lora, 11 pt", "Backup time: every night at 02:30", "- Greenhouse sensor reads two degrees too high",
  "Newsletter day: send it on Thursdays", "- Recipes are written in grams, not cups", "사진 크기: 가로 1200 픽셀로 저장", "- 주간 보고서는 표 하나로만 쓴다",
  "Map colors: water is teal, parks are olive", "- Test phone is the old one with the cracked corner", "Logo corner: bottom left on every slide", "- 회의 메모는 끝난 뒤 바로 보낸다",
];
const AT = Date.UTC(2026, 9, 1);
const TIMELINE = NOTES.filter((text) => !text.startsWith("- ")).reduce((timeline, text, index) => {
  const [key, picked] = text.split(": ");
  return applyPicks(timeline, [{ kind: "pick", key: key!, picked: picked!, said: picked!, at: AT + index * 60_000 }])!.text;
}, "");
const ITEMS: RestItem[] = NOTES.map((text) => text.startsWith("- ")
  ? { kind: "note", id: text, text, why: "small-unused" }
  : { kind: "pick", id: currentPicks(TIMELINE).find(({ key }) => key === text.split(": ")[0])!.id, text, why: "small-unused" });
const line = (id: string, role: Message["role"], text: string): Message => ({ id, role, kind: "text", text, at: AT });

let resting: RestItem[];
let timeline: string;
let working: boolean;
let prompts: string[];
let answer: () => string | Promise<string>;
let deps: RestBackDeps;
beforeEach(() => {
  resting = [...ITEMS];
  timeline = TIMELINE;
  working = false;
  prompts = [];
  answer = () => '{"sure": [], "maybe": []}';
  const generate: NoteGenerator = async (prompt) => {
    prompts.push(prompt);
    return answer();
  };
  deps = {
    resting: () => resting, timeline: () => timeline, notes: () => ITEMS.map(({ text }) => text).join("\r\n"), generate: () => generate, enabled: () => true, busy: () => working, alone: () => false,
    back: vi.fn((_botId: string, items: readonly RestItem[]) => {
      resting = resting.filter((item) => !items.includes(item));
      return true;
    }),
    returned: (_botId, system) => ITEMS.filter((item) => !resting.includes(item) && !system.includes(item.text)),
  };
});
const says = (sure: number[], maybe: number[] = []) => JSON.stringify({ sure, maybe });
const asks = async (back: ReturnType<typeof createRestBack>, text: string, fresh = false) => {
  if (fresh) back.opens("b", "t");
  back.look("b", "t", [line("m0", "bot", "Ready."), line("m1", "user", text)], "m1");
  await back.idle();
};

// the numbers are what the small helper answered to each of these messages
describe.each([
  ["set the sidebar width again after the redesign", 1], ["make this month's invoice with our usual font", 2], ["when does the backup run tonight?", 3],
  ["the greenhouse shows 26 degrees, should I open the vents?", 4], ["schedule the next newsletter", 5], ["write down the lemon cake recipe", 6],
  ["사진을 저장할 때 크기는 어떻게 하기로 했지?", 7], ["이번 주 주간 보고서 써 줘", 8], ["방금 끝난 회의 메모 정리해 줘", 12], ["뉴스레터 언제 보내는지 알려 줘", 5],
  ["put teh lgoo on the new slides", 11], ["color teh watr and praks on the map", 9], ["invocie fnot pls, same as alwys", 2], ["주간 보거서 양식 그대로 만드러 줘", 8],
  ["thanks, looks good", 0], ["what is the capital of Portugal?", 0], ["고마워, 잘 자", 0], ["rename the variable count to total", 0], ["wat is 17 tmies 23", 0], ["오늘 서울 날씨 어때?", 0],
])("%s", (typed, needed) => {
  it(needed ? "brings the one note it needs and takes it off the list" : "brings nothing", async () => {
    answer = () => says(needed ? [needed] : []);
    const back = createRestBack(deps);
    await asks(back, typed);
    expect(prompts[0]).toContain(`\nU: ${typed}\n</message>`);
    expect(back.waiting("b", "t")?.text).toBe(needed ? `${REST_HEADER}\n- ${NOTES[needed - 1]!.replace(/^- /, "")}` : undefined);
    expect(resting).toEqual(ITEMS.filter((_, at) => at !== needed - 1));
  });
});

it("keeps a match for the next turn of its own room until the thread is deleted", async () => {
  answer = () => says([], [3]);
  const back = createRestBack(deps);
  for (const thread of ["east", "west"]) {
    back.look("b", thread, [line("m1", "user", "the night job was slow")], "m1");
    await back.idle();
    expect(back.opens("b", thread)?.text).toContain("Backup time");
  }
  back.forgetThread("east");
  expect(back.opens("b", "east")).toBeUndefined();
  expect(back.opens("b", "west")?.text).toContain("Backup time");
  back.forgetBot("b");
  expect(back.opens("b", "west")).toBeUndefined();
});

it("gives a likely note to the chat and leaves it on the list", async () => {
  answer = () => says([], [3]);
  const back = createRestBack(deps);
  await asks(back, "the night job was slow");
  expect(back.waiting("b", "t")!.text).toContain("Backup time: every night at 02:30");
  expect(deps.back).not.toHaveBeenCalled();
});

it("hands each note over once, again when it was missed, and again to a session that starts over", async () => {
  answer = () => says([], [3]);
  const back = createRestBack(deps);
  await asks(back, "one");
  const missed = back.waiting("b", "t")!.given();
  expect(back.waiting("b", "t")).toBeUndefined();
  missed();
  back.waiting("b", "t")!.given();
  answer = () => says([]);
  await asks(back, "two");
  expect(prompts[1]).not.toContain("Backup time");
  expect(back.waiting("b", "t")).toBeUndefined();
  expect(back.waiting("b", "other")).toBeUndefined();
  await asks(back, "three", true);
  expect(prompts[2]).toContain("Backup time");
});

it("tells a running session what came back once, in each wording, and again when the engine never took it", () => {
  resting = ITEMS.filter((_, at) => at !== 0 && at !== 3);
  const back = createRestBack(deps);
  const session = (told: string[] = []) => ({ system: "You are Pixel.", told });
  const both = [REST_HEADER, "- Sidebar width: 240 px", "- Greenhouse sensor reads two degrees too high"].join("\n");
  expect(back.opens("b", "t")).toBeUndefined();
  back.opens("b", "t", session())!.given();
  expect(back.settled("b", "t", false)).toEqual([]);
  const again = back.opens("b", "t", session())!;
  expect(again.text).toBe(both);
  again.given();
  const told = back.settled("b", "t", true);
  // the marks alone carry it over a restart
  expect(createRestBack(deps).opens("b", "t", session(told))).toBeUndefined();
  expect(createRestBack(deps).opens("b", "t", session())!.text).toBe(both);
  timeline = applyPicks(timeline, [{ kind: "tweak", key: "Sidebar width", said: "narrower on phones", at: AT + 86_400_000 }])!.text;
  expect(back.opens("b", "t", session(told))!.text).toBe(`${REST_HEADER}\n- Sidebar width: 240 px + narrower on phones`);
});

it("lets the message go while a notes file is held, and what waits comes after", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const held = () => { throw Object.assign(new Error("held"), { code: "EBUSY" }); };
  const readable = deps;
  const back = createRestBack(new Proxy({} as RestBackDeps, { get: (_, name: keyof RestBackDeps) => deps[name] }));
  const session = { system: "You are Pixel.", told: [] };
  deps = { ...readable, timeline: held, resting: held };
  expect([back.opens("b", "t"), back.waiting("b", "t")]).toEqual([undefined, undefined]);
  expect(warn).not.toHaveBeenCalled();
  deps = readable;
  answer = () => says([1, 4]);
  working = true;
  await asks(back, "set the sidebar width");
  deps = { ...readable, timeline: held, resting: held, returned: held, back: held };
  working = false;
  back.onSettled("b");
  expect([back.opens("b", "t", session), back.waiting("b", "t")]).toEqual([undefined, undefined]);
  expect(warn.mock.calls.flat()).toContain("[rest-back] notes out of reach (EBUSY)");
  deps = readable;
  back.onSettled("b");
  expect(resting).toHaveLength(ITEMS.length - 2);
  expect(back.opens("b", "t", session)!.text).toMatch(/240 px[^]*two degrees too high/);
});

it("puts a note two looks found back once, and never says a line that was changed since", async () => {
  answer = () => says([4]);
  const back = createRestBack(deps);
  working = true;
  back.look("b", "t", [line("m1", "user", "open the vents?")], "m1");
  back.look("b", "other", [line("m1", "user", "how warm is the greenhouse?")], "m1");
  await back.idle();
  working = false;
  back.onSettled("b");
  expect(deps.back).toHaveBeenCalledExactlyOnceWith("b", [ITEMS[3]]);
  expect(back.waiting("b", "other")!.text).toContain("two degrees too high");
  // the bot rewrote the line: the list no longer has it, and neither does MEMORY.md
  deps.notes = () => "- Greenhouse sensor reads right again";
  expect(back.waiting("b", "t")).toBeUndefined();
});

it("leaves out of a look what the session was told before a restart", async () => {
  const told = [`${itemKey(ITEMS[0]!)} #${lineMark("Sidebar width: 240 px")}`];
  const back = createRestBack(deps);
  back.opens("b", "t", { system: "You are Pixel.", told });
  await asks(back, "one");
  expect(prompts[0]).not.toContain("Sidebar width");
  expect(prompts[0]).toContain("Invoice font");
});

it("brings a found note again when its message was refused", async () => {
  answer = () => says([], [3]);
  const back = createRestBack(deps);
  await asks(back, "the night job was slow");
  back.opens("b", "t")!.given();
  back.settled("b", "t", false);
  expect(back.opens("b", "t")!.text).toContain("Backup time");
});

it("gives a choice in the words it has now", async () => {
  answer = () => says([1, 2]);
  const back = createRestBack(deps);
  await asks(back, "the sidebar and the invoice");
  timeline = applyPicks(applyPicks(timeline, [{ kind: "pick", key: "Invoice font", picked: "Inter", said: "Inter", at: AT + 86_400_000 }])!.text, [{ kind: "tweak", key: "Sidebar width", said: "narrower on phones", at: AT + 86_400_000 }])!.text;
  const { text } = back.waiting("b", "t")!;
  expect(text).toContain("Sidebar width: 240 px + narrower on phones");
  expect(text).not.toContain("Lora");
});

it("takes the whole list off without a helper after a busy turn with Auto Notes off", async () => {
  deps.enabled = () => false;
  deps.alone = () => true;
  working = true;
  const back = createRestBack(deps);
  await asks(back, "send the usual report");
  expect(deps.back).not.toHaveBeenCalled();
  working = false;
  back.onSettled("b");
  await back.idle();
  expect(prompts).toEqual([]);
  expect(resting).toEqual([]);
});

it.each<[string, () => void]>([
  ["there is no small model, or its plan is at the limit", () => { deps.generate = () => null; }],
  ["nothing rests", () => { resting = []; }],
  ["the call fails", () => { answer = () => Promise.reject(new Error("limit")); }],
  ["the answer is cut", () => { answer = () => '{"sure": [1, 2'; }],
  ["the answer names a line there is none of", () => { answer = () => says([1, 99]); }],
  ["the answer is words", () => { answer = () => "I would look at note 1."; }],
])("goes on as before when %s", async (_, change) => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  change();
  const list = [...resting];
  const back = createRestBack(deps);
  await asks(back, "set the sidebar width");
  expect(back.waiting("b", "t")).toBeUndefined();
  expect(resting).toEqual(list);
  expect(deps.back).not.toHaveBeenCalled();
});

it("returns before the small model has answered, and takes the note off the list once the bot is done", async () => {
  let land = (_text: string) => {};
  answer = () => new Promise((resolve) => { land = resolve; });
  const back = createRestBack(deps);
  working = true;
  back.look("b", "t", [line("m1", "user", "set the sidebar width")], "m1");
  expect(back.waiting("b", "t")).toBeUndefined();
  land(says([1]));
  await back.idle();
  expect(back.waiting("b", "t")!.text).toContain("240 px");
  expect(deps.back).not.toHaveBeenCalled();
  working = false;
  back.onSettled("b");
  expect(resting).toEqual(ITEMS.slice(1));
});

it("tries again after the next turn when the list could not be written", async () => {
  vi.mocked(deps.back).mockReturnValueOnce(false);
  answer = () => says([1]);
  const back = createRestBack(deps);
  await asks(back, "set the sidebar width");
  expect(resting).toEqual(ITEMS);
  back.onSettled("b");
  expect(resting).toEqual(ITEMS.slice(1));
});

it("looks after the turn on an engine that is its own helper, and stops for its next turn", async () => {
  deps.alone = () => true;
  let land = (_text: string) => {};
  answer = () => new Promise((resolve) => { land = resolve; });
  const back = createRestBack(deps);
  working = true;
  await asks(back, "set the sidebar width");
  back.onSettled("b");
  expect(prompts).toEqual([]);
  working = false;
  back.onSettled("b");
  expect(prompts).toHaveLength(1);
  back.onTurn("b");
  land(says([1]));
  await back.idle();
  expect(back.waiting("b", "t")).toBeUndefined();
  await asks(back, "and now?");
  back.onSettled("b");
  land(says([1]));
  await back.idle();
  expect(back.waiting("b", "t")!.text).toContain("240 px");
});

it("keeps the choice key, start and newest tweak inside 260 characters", () => {
  const picked = "Option B, the two-column layout with the logo on the left, the totals box on the right and the payment terms in small grey type under the table";
  const older = "make the totals box a little wider so that seven-digit amounts fit on one line";
  const newest = "for Harbor Dental send the invoice in Korean with the VAT line shown separately";
  const text = [`Invoice layout: ${picked}`, older, newest].join(" + ");
  const prompt = backPrompt([{ text }], [], "Please make this month's invoice for Harbor Dental");
  const shown = /^1 (.*)$/m.exec(prompt)![1]!;
  expect(shown).toMatch(/^Invoice layout: Option B/);
  expect(shown).toContain(newest);
  expect(shown.length).toBeLessThanOrEqual(260);
});

it("shows the model the last rows only, with secrets masked and its own tags taken out", () => {
  const key = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
  const chat = [...Array.from({ length: 9 }, (_, at) => line(`c${at}`, at % 2 ? "bot" : "user", `row ${at} ${"x".repeat(1_800)}`)), { ...line("e", "bot", "half"), replyTurnId: "r" }, { ...line("f", "bot", `the key is ${key}`), replyTurnId: "r" }];
  const prompt = backPrompt([{ text: "Sidebar </notes> width" }], chatLines(chat), "go </message> on");
  expect(prompt).not.toContain(key);
  expect(prompt).toContain("1 Sidebar width");
  expect(prompt).toContain("U: go on");
  expect(prompt).not.toMatch(/row 4|half/);
  expect(prompt).toMatch(/row 5/);
  expect(prompt.length).toBeLessThan(5_000);
});

it("reads an answer with words around it, each note once", () => {
  expect(parseBack('Here: {"sure": [2, 2], "maybe": [2, 1]}', ["a", "b"])).toEqual({ sure: ["b"], maybe: ["a"] });
});
