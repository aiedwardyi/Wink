// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { groupTasks } from "@/lib/group-tasks";
import { applyLocale, translate, useI18n, type Translate } from "@/lib/i18n";
import { pasteAttachment, uploadAttachment } from "@/lib/composer-attachments";
import { clearReplyDraft, noteMentionPick, setMentionPicks, unconfirmedSends, getDraft, getDraftAttachments, setDraft, setDraftAttachments, groupDraftId } from "@/lib/drafts";
import { focusComposerOnActivation } from "@/lib/focus-composer";
import * as usageStats from "@/lib/usage-stats";
import type { JoinedView, TeamRoom } from "@/lib/team-rooms";
import type { Message } from "@/state/store-types";

import { JoinedRoomView } from "./JoinedRoomView";
import { TeamRoomComposer } from "./TeamRoomComposer";
import { TeamRoomView } from "./TeamRoomView";
import { Composer } from "./Composer";
import { useSharedWorkers, type WorkerSource } from "./WorkerRows";
import { roomResponder } from "../../shared/room-routing";
import type { Bot } from "@/state/store-types";

const joined = vi.hoisted(() => ({ view: null as (JoinedView & { entries: [] }) | null, dispatched: [] as unknown[] }));
vi.mock("@/lib/joined-rooms", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/joined-rooms")>()),
  useJoinedRoom: () => joined.view,
}));
vi.mock("@/lib/room-files-state", () => ({ useRoomFilesState: () => ({ deleted: [], error: null }) }));
vi.mock("@/lib/room-translate", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/room-translate")>(),
  useTranslationAvailable: () => false,
}));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => (action: unknown) => joined.dispatched.push(action),
  useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: [], groups: [] }),
  useStore: () => ({ state: { connected: true, bots: [], acceptedSends: {}, instances: [], pendingQueued: {} }, dispatch: (action: unknown) => joined.dispatched.push(action) }),
  formatTime: () => "",
}));

const group = {
  id: "g1", threadId: "t1", name: "Design team", memberIds: [], messages: [],
  hosted: { roomId: "r1" }, room: { name: "Design team", people: [] },
} as unknown as TeamRoom;

let host: HTMLDivElement;
let root: Root;
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const file = (name: string, type = "text/plain") => new File(["notes"], name, { type });
const box = () => host.querySelector("textarea")!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => reply(path.includes("/files?") ? { file: { id: "uploaded" } } : { ok: true })));
  joined.view = {
    roomId: "r9", status: "joined", link: "live", me: { id: "p1", name: "Mina" },
    state: { roomName: "Design team", host: "Edward", people: [] }, entries: [],
  };
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  applyLocale("en");
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(side = "host", missing = false) {
  await act(async () => root.render(side === "host"
    ? createElement(TeamRoomView, { group: missing ? { ...group, room: { missing: true } } as TeamRoom : group })
    : createElement(JoinedRoomView, { roomId: "r9" })));
}

it.each([
  ["host", "en", "Message the group, guests can read", "Guests can read · 2"],
  ["joined", "en", "Message the group, guests can read", "Guests can read · 2"],
  ["host", "ko", "메시지 보내기, 손님도 볼 수 있어요", "손님도 볼 수 있어요 · 2"],
  ["joined", "ko", "메시지 보내기, 손님도 볼 수 있어요", "손님도 볼 수 있어요 · 2"],
] as const)("says beside the name and in the empty box that guests can read, only while they can: %s, %s", async (side, locale, words, chip) => {
  applyLocale(locale);
  const show = async (visitors?: { since: number; here: number }) => {
    joined.view!.state = { ...joined.view!.state!, visitors };
    await act(async () => root.render(side === "host" ? createElement(TeamRoomView, { group: { ...group, visitors } as TeamRoom }) : createElement(JoinedRoomView, { roomId: "r9" })));
  };
  await show();
  expect(box().placeholder).toBe(translate(locale, "composer.roomLead", { name: "Design team" }));
  expect(host.querySelector("[data-guests-read]")).toBeNull();
  await show({ since: 4, here: 2 });
  expect(box().placeholder).toBe(words);
  expect(host.querySelector("[data-guests-read]")!.textContent).toBe(chip);
  await show();
  expect(host.querySelector("[data-guests-read]")).toBeNull();
});

it("keeps the room translator stable until the language changes", async () => {
  const translators: Translate[] = [];
  function RoomTranslator() {
    translators.push(useI18n().t);
    return null;
  }

  await act(async () => root.render(createElement(RoomTranslator)));
  await act(async () => root.render(createElement(RoomTranslator)));
  expect(translators[1]).toBe(translators[0]);
  expect(translators[1]("teamRoom.botWorking", { name: "Scout" })).toBe("Scout is working…");

  applyLocale("ko");
  await act(async () => root.render(createElement(RoomTranslator)));
  expect(translators[2]).not.toBe(translators[1]);
  expect(translators[2]("teamRoom.botWorking", { name: "Scout" })).toBe("Scout 작업 중…");
});

it.each([
  ["en", "스타줌 is finishing another task, then answers here."],
  ["ko", "스타줌 다른 작업을 마치면 여기서 답해요."],
] as const)("shows the %s room wait until the bot starts", async (locale, text) => {
  applyLocale(locale);
  joined.view!.state!.teamBots = [{ id: "tb1", name: "스타줌", color: "blue", owner: "p1" }];
  joined.view!.myBots = [{ id: "tb1", botId: "b1", waiting: true }];
  await render("joined");
  expect(host.querySelector("[data-my-bot-turn]")!.textContent).toBe(text);
  expect(host.querySelector("[data-my-bot-turn]")!.className).not.toContain("text-danger");
  joined.view!.myBots = [{ id: "tb1", botId: "b1", working: true }];
  await render("joined");
  expect(host.textContent).not.toContain(text);
  joined.view!.myBots = [];
  await render("joined");
  expect(host.querySelector("[data-my-bot-turn]")).toBeNull();
});

it.each(["en", "ko"] as const)("tells a %s teammate which host bots only answer them when a line wakes, before Send", async (locale) => {
  applyLocale(locale);
  const teamBots = [{ id: "tb1", name: "Sora Coder", color: "blue", owner: "p2" }];
  joined.view!.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina", works: false }, { id: "p2", name: "Sora" }], bots: [{ id: "b1", name: "Wink", color: "blue" }, { id: "b2", name: "Pip", color: "teal" }], teamBots, answers: { kind: "member", botId: "b2" } };
  await render("joined");
  const hint = () => host.querySelector("[data-room-read-only]")?.textContent ?? null;
  expect(hint()).toBeNull();
  await type("@Wink fix the login page");
  expect(hint()).toBe(locale === "en" ? "Wink can read and answer you." : "Wink 봇은 읽고 답할 수 있어요.");
  await type("what's left?");
  expect(hint()).toContain("Pip");
  await type("@Sora lunch?");
  expect(hint()).toBeNull();
  await type("@Sora Coder check this");
  expect(hint()).toBeNull();
  joined.view!.state!.people[0] = { id: "p1", name: "Mina", works: true };
  await render("joined");
  await type("@Wink fix the login page");
  expect(hint()).toBeNull();
  // a newer host: one bot shared, the other not
  Object.assign(joined.view!.state!, { workers: [], bots: [{ id: "b1", name: "Wink", color: "blue", shared: true }, { id: "b2", name: "Pip", color: "teal" }] });
  await render("joined");
  await type("@Wink fix the login page now");
  expect(hint()).toBeNull();
  await type("@Pip fix it");
  expect(hint()).toBe(locale === "en" ? "Pip can read and answer you. Hana can share it so it can do more." : "Pip 봇은 읽고 답할 수 있어요. Hana 님이 봇을 모두와 함께 쓰면 더 맡길 수 있어요.");
  joined.view!.state!.bots![0]!.shared = false;
  await render("joined");
  await type("@Wink @Pip fix it");
  expect(hint()).toBe(locale === "en" ? "Wink, Pip can read and answer you. Hana can share them so they can do more." : "Wink, Pip 봇은 읽고 답할 수 있어요. Hana 님이 봇을 모두와 함께 쓰면 더 맡길 수 있어요.");
});

it("offers Share with everyone on a question about my own bot beside an older host", async () => {
  joined.view!.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina", works: false }], bots: [], teamBots: [{ id: "tb1", name: "Scout", color: "blue", owner: "p1" }] };
  joined.view!.myBots = [{ id: "tb1", botId: "b1" }];
  joined.view!.ownerAsks = [{ id: "ask", botId: "tb1", person: { id: "host", name: "Hana" }, text: "When is lunch?" }];
  const choices = () => [...host.querySelectorAll('[role="region"][data-pending-question] button')].map((button) => button.textContent).filter(Boolean);
  await render("joined");
  expect(choices()).toEqual(["Allow once", "Share with everyone", "Don't allow"]);
  joined.view!.me.host = true;
  await render("joined");
  expect(choices()).toEqual(["Allow once", "Don't allow"]);
});

it("opens a host bot's question from the Plan on the owner's other PC, and answers or closes it there", async () => {
  let team: WorkerSource | undefined;
  const Pane = () => {
    team = useSharedWorkers("joined:r9");
    return createElement(JoinedRoomView, { roomId: "r9" });
  };
  const show = () => act(async () => root.render(createElement(Pane)));
  const row = () => groupTasks(team!.jobs!.read(), (key) => translate("en", key))?.current.map(({ state, detail, since, target }) => ({ state, detail, since, target }));
  const open = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)].find((each) => !each.closest("[inert]"));
  const card = () => open('[role="region"][data-pending-question]');
  const shown = () => [card() ? "card" : open("[data-question-row]") ? "row" : "none", card()?.dataset.pendingQuestion];
  const sent = () => vi.mocked(fetch).mock.calls.filter(([path]) => String(path).includes("/owner-asks/")).map(([path, init]) => [path, JSON.parse(String(init?.body))]);
  const view = joined.view!;
  view.me.host = true;
  view.waiting = ["b1"];
  view.state = { roomName: "Design team", host: "Hana", people: [], bots: [{ id: "b1", name: "Wink", color: "blue" }] };
  view.entries = [{ seq: 1, id: "e1", at: 9, author: { kind: "bot", id: "b1", name: "Wink" }, text: "Nothing needed from you." }] as unknown as [];
  const question = (id: string, text: string) => ({ id, botId: "b1", at: 5, text, options: ["North hall", "South hall"] });
  view.questions = [question("q1", "Which hall?")];
  await show();
  expect(row()).toEqual([{ state: "ask", detail: "Which hall?", since: 5, target: "q1" }]);
  // Wink wrote after it, so it starts as its row, as on the PC that keeps the group
  expect(shown()[0]).toBe("row");
  await act(async () => team!.jobs!.onJump("q1"));
  expect(shown()).toEqual(["card", "q1"]);
  expect([card()!.textContent!.includes("Wink"), card()!.textContent!.includes("Which hall?")]).toEqual([true, true]);
  await act(async () => [...card()!.querySelectorAll("button")].find((button) => button.textContent!.includes("South hall"))!.click());
  expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", { choice: "South hall" }]]);
  expect(shown()[0]).toBe("none");

  joined.view = { ...view, questions: [question("q2", "Which day?")] };
  await show();
  await act(async () => team!.jobs!.onJump("q2"));
  expect(shown()).toEqual(["card", "q2"]);
  await act(async () => card()!.querySelector<HTMLButtonElement>(`button[aria-label="${translate("en", "chat.dismissQuestion")}"]`)!.click());
  expect(sent().at(-1)).toEqual(["/api/joined/rooms/r9/owner-asks/q2", { dismissed: true }]);
  expect(shown()[0]).toBe("none");
});

it("gives a teammate's words to their own bot's question, never to the group, and gives them back when it was answered", async () => {
  const view = joined.view!;
  view.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina" }], bots: [], teamBots: [{ id: "tb1", name: "Scout", color: "blue", owner: "p1" }] };
  view.myBots = [{ id: "tb1", botId: "b1" }];
  view.questions = [{ id: "q1", botId: "tb1", at: 5, text: "Which day?", options: [], own: true }];
  let ok = false;
  vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ ok })));
  await render("joined");
  const posts = () => vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "POST" && !String(init.body).includes("seq")).map(([path, init]) => [path, JSON.parse(String(init!.body))]);
  const box = () => host.querySelector<HTMLTextAreaElement>("textarea")!;
  const send = () => act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await type("Monday");
  await send();
  expect(posts()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", { choice: "Monday" }]]);
  expect(box().value).toBe("Monday");
  expect(host.textContent).toContain(translate("en", "serverErrors.questionSettled"));
  await act(async () => root.unmount());
  root = createRoot(host);
  ok = true;
  await render("joined");
  await type("Tuesday");
  await send();
  expect(posts().at(-1)).toEqual(["/api/joined/rooms/r9/owner-asks/q1", { choice: "Tuesday" }]);
  expect(posts()).toHaveLength(2);
  expect(box().value).toBe("");
});

it("keeps a private answer and its attachment in the draft instead of posting them to the room", async () => {
  const view = joined.view!;
  view.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina" }], bots: [], teamBots: [{ id: "tb1", name: "Scout", color: "blue", owner: "p1" }] };
  view.myBots = [{ id: "tb1", botId: "b1" }];
  view.questions = [{ id: "q1", botId: "tb1", at: 5, text: "Which day?", options: [], own: true }];
  await render("joined");
  await type("Monday");
  await drag("drop", [file("calendar.txt")]);
  await send();
  expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).not.toContainEqual(expect.stringMatching(/\/(files|send)\b/));
  expect(box().value).toBe("Monday");
  expect(host.textContent).toContain("calendar.txt");
});

describe("words typed for a question of my own bot", () => {
  const ask = (...questions: string[]) => {
    const view = joined.view!;
    view.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina" }], bots: [], teamBots: [{ id: "tb1", name: "Scout", color: "blue", owner: "p1" }] };
    view.myBots = [{ id: "tb1", botId: "b1" }];
    view.questions = questions.map((id) => ({ id, botId: "tb1", at: 5, text: "Which key?", options: [], own: true }));
  };
  const sent = () => vi.mocked(fetch).mock.calls.filter(([path]) => /\/(send|owner-asks\/\w+)$/.test(path as string)).map(([path, init]) => [path, JSON.parse(String(init!.body)).text ?? JSON.parse(String(init!.body)).choice]);
  const away = async () => { await act(async () => root.unmount()); root = createRoot(host); };

  const step = async (direction: "Next" | "Previous") => {
    const button = host.querySelector<HTMLButtonElement>(`button[aria-label="${direction} question"]`)!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
  };

  it.each(["look", "answer", "dismiss", "host", "closed", "back"])("keeps the first private answer while I check a second question (%s)", async (action) => {
    ask("q1");
    await render("joined");
    await type("secret");
    ask("q1", "q2");
    const second = joined.view!.questions![1]!;
    second.text = "Run tests too?";
    if (action === "host") {
      delete second.own;
      second.botId = "b2";
      joined.view!.state!.bots = [{ id: "b2", name: "Host bot", color: "blue" }];
    } else if (action !== "look") second.options = ["Yes", "No"];
    await render("joined");
    await step("Next");
    expect(host.textContent).toContain(second.text);
    if (action === "answer") await act(async () => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Yes"))!.click());
    if (action === "dismiss") await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss question"]')!.click());
    if (action === "back") await step("Previous");
    if (action === "answer" || action === "dismiss") expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q2", action === "answer" ? "Yes" : undefined]]);
    if (action === "closed") {
      joined.view!.questions = [second];
      await render("joined");
    }
    expect(box().value).toBe("secret");
    await send();
    if (action === "closed") {
      expect(sent()).toEqual([]);
      expect(box().value).toBe("secret");
      expect(host.textContent).toContain(translate("en", "serverErrors.questionSettled"));
    } else {
      expect(sent().filter(([, text]) => text === "secret")).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "secret"]]);
      expect(box().value).toBe("");
    }
  });

  it("keeps a private answer private even when it mentions a bot", async () => {
    ask("q1");
    await render("joined");
    await type("@Scout secret");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "@Scout secret"]]);
  });

  const others = () => Object.assign(joined.view!.state!, { people: [{ id: "p1", name: "Mina" }, { id: "p2", name: "Sora" }], bots: [{ id: "b2", name: "Wink", color: "blue" }] });
  const swipeAway = () => act(async () => {
    const row = host.querySelector("[data-question-row]")!;
    for (const [type, clientX] of [["touchstart", 0], ["touchend", 300]] as const) {
      const at = [{ clientX, clientY: 0 }];
      row.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: type === "touchend" ? [] : at, changedTouches: at }));
    }
  });

  it.each(["the key is x9, ask @Wink for more", "@Scout x9, then tell @Wink too", "@x9 is the key"])("keeps %j private, as it opens with no one else's name", async (line) => {
    ask("q1");
    others();
    await render("joined");
    await type(line);
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", line]]);
  });

  it.each([["@Sora can you check?", "typed"], ["@Sora can you check?", "p2"], ["**@Wink** run it", "typed"], ["@everyone lunch?", "typed"], ["@everyone lunch?", "__everyone__"]])("sends %j to the group it speaks to (%s)", async (line, pick) => {
    ask("q1");
    others();
    await render("joined");
    await type(line);
    if (pick !== "typed") setMentionPicks("joined:r9", [pick], line);
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/send", line]]);
  });

  it("sends a reply to a teammate's line to the group", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    ask("q1");
    Object.assign(joined.view!, { entries: [{ seq: 1, id: "e1", at: 1, author: { kind: "person", id: "p2", name: "Sora" }, text: "Lunch?", files: [] }] });
    await render("joined");
    await act(async () => host.querySelector<HTMLButtonElement>('[data-mid="e1"] button[aria-label="Reply to message"]')!.click());
    await type("At 12");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/send", "At 12"]]);
  });

  it.each([["Lunch at 12?", "send"], ["Yes", "owner-asks/q1"]])("sends %j to %s while a question with choices is open", async (line, path) => {
    ask("q1");
    joined.view!.questions![0]!.options = ["Yes", "No"];
    await render("joined");
    await type(line);
    await send();
    expect(sent()).toEqual([[`/api/joined/rooms/r9/${path}`, line]]);
  });

  const settle = (action: string) => act(async () => (action === "dismiss" ? host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss question"]')
    : [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Yes")))!.click());

  it.each(["answer", "dismiss"])("keeps words I began for a picked question its own when I %s the next one", async (action) => {
    ask("q1", "q2");
    for (const question of joined.view!.questions!) question.options = ["Yes", "No"];
    await render("joined");
    await step("Previous");
    await type("The key is x9");
    await step("Next");
    await settle(action);
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q2", action === "answer" ? "Yes" : undefined], ["/api/joined/rooms/r9/owner-asks/q1", "The key is x9"]]);
  });

  it.each([["dismiss", []], ["dismiss", ["Yes", "x9"]], ["answer", ["Yes", "x9"]]])("keeps an answer private when I %s its question, sent or not (choices %j)", async (action, options) => {
    for (const online of [false, true]) {
      vi.mocked(fetch).mockClear();
      ask(`q${online}`);
      joined.view!.questions![0]!.options = options;
      await render("joined");
      await type("x9");
      if (!online) vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
      await settle(action);
      await send();
      const path = `/api/joined/rooms/r9/owner-asks/q${online}`;
      expect(sent()).toEqual([[path, action === "answer" ? "Yes" : undefined], ...(online ? [] : [[path, "x9"]])]);
      expect(box().value).toBe(online ? "x9" : "");
      if (online) expect(host.textContent).toContain(translate("en", "serverErrors.questionSettled"));
    }
  });

  const thanks = "@Scout Red sample 17, thanks @Scout too";
  describe.each(["", " now"])("followed by %j", (more) => it.each([
    ["Scout", "Scout Red", "@Scout Red sample 17", "no pick", "", "send"],
    ["Scout Red", "Scout", "@Scout Red sample 17", "no pick", "", "owner-asks/q1"],
    ["Scout", "Scout Red", "@Scout Red sample 17", "a first pick", "tb1", "owner-asks/q1"],
    ["Scout Red", "Scout", "@Scout Red sample 17", "a first pick", "b2", "send"],
    ["Scout", "Scout Red", thanks, "a first pick", "tb1", "owner-asks/q1"],
    ["Scout Red", "Scout", thanks, "a first pick", "b2", "send"],
    ["Scout", "Scout Red", thanks, "a later pick", "tb1", "send"],
    ["Scout Red", "Scout", thanks, "a later pick", "b2", "owner-asks/q1"],
    ["Scout Red", "Scout", "@Scout Red sample 17", "a saved pick", "b2", "send"],
    ["Scout", "Scout Red", thanks, "a saved pick", "tb1", "owner-asks/q1"],
    ["Scout Red", "Scout", thanks, "a saved pick", "b2", "owner-asks/q1"],
    ["Everyone Red", "Scout", "@Everyone Red sample 17", "no pick", "", "owner-asks/q1"],
    ["Scout", "Scout", "@Scout sample 17", "no pick", "", "owner-asks/q1"],
    ["Scout", "Scout", "@Scout sample 17", "a first pick", "tb1", "owner-asks/q1"],
    ["Scout", "Scout", "@Scout sample 17", "a first pick", "b2", "send"],
    ["Scout", "Scout", "[@Scout] sample 17", "a first pick", "b2", "send"],
    ["Scout", "Scout", "> @Scout sample 17", "a first pick", "b2", "send"],
  ] as const)("my bot %s beside %s: %j with %s %s goes to %s", async (mine, other, line, place, pick, path) => {
    ask("q1");
    Object.assign(joined.view!.state!, { bots: [{ id: "b2", name: other, color: "blue" }] });
    joined.view!.state!.teamBots![0]!.name = mine;
    await render("joined");
    await type(line);
    if (place === "a saved pick") setMentionPicks("joined:r9", [pick], line);
    else if (pick) noteMentionPick("joined:r9", pick, place === "a later pick" ? line.lastIndexOf("@") : line.indexOf("@"), line);
    if (more) await type(line + more);
    await send();
    expect(sent()).toEqual([[`/api/joined/rooms/r9/${path}`, line + more]]);
  }));

  it.each(["mine", "the host's"])("keeps words that began under a list of choices with the question I stepped to, never with the group (%s)", async (second) => {
    const both = () => {
      ask("q1", "q2");
      joined.view!.questions![0]!.options = ["Yes", "No"];
      if (second === "mine") return;
      delete joined.view!.questions![1]!.own;
      joined.view!.questions![1]!.botId = "b2";
      others();
    };
    ask("q1");
    joined.view!.questions![0]!.options = ["Yes", "No"];
    await render("joined");
    await type("Hm");
    both();
    await render("joined");
    await step("Previous");
    await type("The key is x9");
    await step("Next");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "The key is x9"]]);
  });

  it("keeps an answer in my own words to a picked question with choices private after a look at another chat", async () => {
    ask("q1", "q2");
    joined.view!.questions![0]!.options = ["Yes", "No"];
    await render("joined");
    await step("Previous");
    await type("No, the key is x9");
    await away();
    await render("joined");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "No, the key is x9"]]);
  });

  it.each([["before", "send"], ["briefly", "send"], ["after", "owner-asks/after"]])("swiped away %s my first word, sends my line to %s", async (when, path) => {
    ask(when);
    await render("joined");
    if (when !== "after") {
      await type("x");
      await swipeAway();
      await type("");
    }
    await type("secret");
    if (when === "after") await swipeAway();
    const dot = () => host.querySelector<HTMLButtonElement>("[data-hidden-question]");
    expect(dot()).not.toBeNull();
    if (when === "briefly") {
      await act(async () => dot()!.click());
      expect(dot()).toBeNull();
    }
    await send();
    expect(sent()).toEqual([[`/api/joined/rooms/r9/${path}`, "secret"]]);
  });

  it("answers the question picked with an empty box", async () => {
    ask("q1", "q2");
    await render("joined");
    await step("Previous");
    await step("Next");
    await type("second");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q2", "second"]]);
  });

  it.each(["dismiss", "answer"])("frees the draft when I %s its own question", async (action) => {
    ask("q1");
    joined.view!.questions![0]!.options = ["Yes", "No"];
    await render("joined");
    await type("hi all");
    const button = action === "dismiss" ? host.querySelector<HTMLButtonElement>('button[aria-label="Dismiss question"]')
      : [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Yes"));
    await act(async () => button!.click());
    await send();
    expect(sent().at(-1)).toEqual(["/api/joined/rooms/r9/send", "hi all"]);
  });

  it.each(["while I type", "while I am elsewhere"])("stay in the box and never reach the group once it closed %s", async (when) => {
    ask("q1");
    await render("joined");
    await type("secret");
    if (when === "while I am elsewhere") await away();
    ask();
    await render("joined");
    await send();
    await send();
    expect(sent()).toEqual([]);
    expect(box().value).toBe("secret");
    expect(host.textContent).toContain(translate("en", "serverErrors.questionSettled"));
    await type("");
    await type("hi all");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/send", "hi all"]]);
  });

  it("answer it after a look at another chat, without a change", async () => {
    ask("q1");
    await render("joined");
    await type("secret");
    await away();
    await render("joined");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "secret"]]);
    expect(box().value).toBe("");
  });

  it("keeps a group draft public when a private question arrived while I was away", async () => {
    ask();
    await render("joined");
    await type("Lunch at 12");
    await away();
    ask("q1");
    await render("joined");
    expect(box().value).toBe("Lunch at 12");
    await type("Lunch at 12:30?");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/send", "Lunch at 12:30?"]]);
  });

  it.each(["private", "erased"])("keeps an answer rewritten after coming back to the group with its question (%s draft)", async (draft) => {
    if (draft === "private") ask("q1");
    await render("joined");
    await type("Monday");
    await away();
    ask("q1");
    await render("joined");
    if (draft === "erased") await type("");
    await type("Tuesday");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "Tuesday"]]);
  });

  it("stay private at the second try when a longer name starts with my bot's", async () => {
    ask("q1");
    others();
    joined.view!.state!.people[1]!.name = "Scout Red";
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    await render("joined");
    await type("@Scout Red x9");
    noteMentionPick("joined:r9", "tb1", 0, "@Scout Red x9");
    await send();
    expect(box().value).toBe("@Scout Red x9");
    await send();
    expect(sent()).toEqual(Array(2).fill(["/api/joined/rooms/r9/owner-asks/q1", "@Scout Red x9"]));
  });

  it("stay private once I delete the line above, which was for a shorter name", async () => {
    const own = "@Scout Red x9";
    const both = `@Scout wait\n${own}`;
    ask("q1");
    others();
    joined.view!.state!.teamBots![0]!.name = "Scout Red";
    joined.view!.state!.people[1]!.name = "Scout";
    await render("joined");
    await type(both);
    noteMentionPick("joined:r9", "p2", 0, both);
    noteMentionPick("joined:r9", "tb1", both.lastIndexOf("@"), both);
    await type(own, 0);
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", own]]);
  });

  it("sends a private answer once when Enter is pressed twice in one tick", async () => {
    ask("q1");
    await render("joined");
    vi.mocked(fetch).mockResolvedValueOnce(reply({ ok: true })).mockResolvedValueOnce(reply({ ok: false }));
    await type("secret");
    await act(async () => {
      for (let i = 0; i < 2; i++) box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "secret"]]);
    expect(box().value).toBe("");
    expect(host.textContent).not.toContain(translate("en", "serverErrors.questionSettled"));
  });

  it("stay with it when they come back beside newer words", async () => {
    ask("q1");
    let refuse = (_answer: Response) => {};
    vi.mocked(fetch).mockImplementation(() => new Promise((resolve) => { refuse = resolve; }));
    await render("joined");
    await type("secret");
    await send();
    await type("hi all");
    await act(async () => refuse(reply({ ok: false })));
    expect(box().value).toBe("secret\n\nhi all");
    await send();
    expect(sent()).toEqual([["/api/joined/rooms/r9/owner-asks/q1", "secret"]]);
    await type("");
  });
});

it("counts a sent @mention of a room bot as mention.use", async () => {
  const track = vi.spyOn(usageStats, "trackFeature").mockImplementation(() => {});
  joined.view!.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina", works: true }], bots: [{ id: "b1", name: "Wink", color: "blue" }] };
  await render("joined");
  await type("hi all");
  await send();
  expect(track).not.toHaveBeenCalledWith("mention.use");
  await type("@Wink fix the login page");
  await send();
  expect(track.mock.calls.filter(([name]) => name === "mention.use")).toHaveLength(1);
});

it("tells a teammate what they can do here until they say something", async () => {
  const can = () => host.querySelector("[data-room-can]")?.textContent ?? null;
  joined.view!.state = { roomName: "Design team", host: "Hana", people: [{ id: "p1", name: "Mina", works: false }], bots: [{ id: "b1", name: "Wink", color: "blue" }] };
  await render("joined");
  expect(can()).toBe("You can talk with everyone here. Hana's bots read and answer you until Hana shares them with everyone.");
  joined.view!.state!.people[0] = { id: "p1", name: "Mina", works: true };
  await render("joined");
  expect(can()).toBe("You can talk with everyone here and ask Hana's bots to work.");
  const three = (...shared: boolean[]) => ({ workers: [], bots: ["Wink", "Pip", "Rag"].map((name, at) => ({ id: name, name, color: "blue", shared: shared[at] })) });
  Object.assign(joined.view!.state!, three(true, false, true));
  await render("joined");
  expect(can()).toBe("You can talk with everyone here and ask Wink and Rag to work.");
  applyLocale("ko");
  await render("joined");
  expect(can()).toBe("여기 있는 모두와 이야기하고 Wink 및 Rag 봇에게 일을 맡길 수 있어요.");
  applyLocale("en");
  Object.assign(joined.view!.state!, three(true, true, true));
  await render("joined");
  expect(can()).toBe("You can talk with everyone here and ask Hana's bots to work.");
  Object.assign(joined.view!, { entries: [{ seq: 1, id: "e1", at: 1, author: { kind: "person", id: "p1", name: "Mina" }, text: "hi all" }] });
  await render("joined");
  expect(can()).toBeNull();
});

async function drag(type: string, files: File[], types = ["Files"], target: EventTarget = host.querySelector("[data-team-room-transcript]")!) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types, files } });
  await act(async () => { target.dispatchEvent(event); });
  return event;
}

async function send() {
  await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true })));
}

async function type(text: string, caret = text.length) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().setSelectionRange(caret, caret);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("room file drop", () => {
  it("attaches two files dropped on the hosted transcript and uploads through the room", async () => {
    await render();
    const files = [file("plan.txt"), file("board.png", "image/png")];
    await drag("drop", files);
    expect(host.textContent).toContain("plan.txt");
    expect(host.querySelector("img[alt='board.png']")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    await send();
    const calls = vi.mocked(fetch).mock.calls;
    expect(calls.map(([path]) => String(path).split("?")[0])).toEqual(["/api/rooms/r1/files", "/api/rooms/r1/files", "/api/rooms/r1/send"]);
    expect(calls.slice(0, 2).map(([, init]) => init?.body)).toEqual(files);
    expect(host.textContent).not.toContain("plan.txt");
  });

  it("sends the picture that stood ready when the last bot left", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => reply(path.startsWith("/api/attachments") ? { path: "/pc/board.png", mime: "image/png", bytes: 5 } : path.includes("/files?") ? { file: { id: "uploaded" } } : { ok: true })));
    const own = { id: "b1", threadId: "tb1", name: "Wink", color: "blue", messages: [], modelSelection: { instanceId: "i", model: "m" } } as unknown as Bot;
    await act(async () => root.render(createElement(Composer, { group: { ...group, memberIds: [own.id] }, members: [own] })));
    const photo = file("board.png", "image/png");
    await drag("drop", [photo], ["Files"], host);
    await vi.waitFor(() => expect(getDraftAttachments(localStorage, groupDraftId(group))).toMatchObject([{ kind: "image" }]));
    await render();
    await send();
    const calls = vi.mocked(fetch).mock.calls.filter(([path]) => String(path).startsWith("/api/rooms/"));
    expect(calls.map(([path]) => String(path).split("?")[0])).toEqual(["/api/rooms/r1/files", "/api/rooms/r1/send"]);
    expect(calls[0]?.[1]?.body).toBe(photo);
    expect(getDraftAttachments(localStorage, groupDraftId(group))).toEqual([]);
  });

  it("attaches a file dropped on the joined room header", async () => {
    await render("joined");
    await drag("drop", [file("joined.txt")], ["Files"], host.querySelector("main > div")!);
    expect(host.textContent).toContain("joined.txt");
    await send();
    expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path).split("?")[0])).toEqual(["/api/joined/rooms/r9/files", "/api/joined/rooms/r9/send"]);
  });

  it("names the kinds a room takes when the dropped upload is refused", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "file-type" }, 415)));
    await render();
    await drag("drop", [file("program.exe", "application/octet-stream")]);
    await send();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Only JPG, PNG, GIF and WebP pictures, MP4, MOV and WebM video, MP3, WAV and M4A sound, PDF, zip, Office and text files can be shared.");
    expect(host.textContent).toContain("program.exe");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("refuses an oversized file and keeps all 51 smaller files without uploading", async () => {
    await render();
    const large = file("large.txt");
    Object.defineProperty(large, "size", { value: 10 ** 12 });
    await drag("drop", [large]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("large.txt is too big. Pictures can be up to 100 MB; other files up to 1 GB.");
    expect(host.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(0);
    await drag("drop", Array.from({ length: 51 }, (_, at) => file(`${at}.txt`)));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelectorAll('button[aria-label^="Remove "]')).toHaveLength(51);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([["host", "blank.txt is empty.", "en"], ["joined", "blank.txt 파일이 비어 있어요.", "ko"]] as const)("says a file is empty to the %s side and keeps the others", async (side, line, locale) => {
    applyLocale(locale);
    await render(side);
    await drag("drop", [new File([], "blank.txt"), file("notes.txt")]);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(line);
    expect(host.textContent).toContain("notes.txt");
    await type("here");
    await send();
    expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path).split("?")[0].split("/").at(-1))).toEqual(["files", "send"]);
  });

  it.each(["en", "ko"] as const)("keeps the %s highlight across nested enters and clears it on drop", async (locale) => {
    applyLocale(locale);
    await render();
    const label = locale === "en" ? "Drop to attach files" : "파일을 놓아 첨부하세요";
    await drag("dragenter", []);
    await drag("dragenter", []);
    await drag("dragleave", []);
    expect(host.textContent).toContain(label);
    expect((await drag("dragover", [])).defaultPrevented).toBe(true);
    await drag("drop", [file("notes.txt")]);
    expect(host.textContent).not.toContain(label);
    expect(host.textContent).toContain("notes.txt");
  });

  it("ignores text and link drops", async () => {
    await render();
    expect((await drag("dragenter", [], ["text/plain"])).defaultPrevented).toBe(false);
    expect((await drag("drop", [], ["text/uri-list"])).defaultPrevented).toBe(false);
    expect(host.textContent).not.toContain("Drop to attach files");
    expect(box().value).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["removed", "left", "gone", "missing"])("has no drop intake when the paperclip is absent: %s", async (phase) => {
    await render(phase === "missing" ? "host" : "joined");
    await drag("dragenter", []);
    expect(host.textContent).toContain("Drop to attach files");
    if (phase === "removed" || phase === "left") joined.view!.status = phase;
    if (phase === "gone") joined.view = null;
    await render(phase === "missing" ? "host" : "joined", phase === "missing");
    await drag("drop", [file("blocked.txt")]);
    expect(host.querySelector('input[type="file"]')).toBeNull();
    expect(host.textContent).not.toContain("Drop to attach files");
    expect(host.textContent).not.toContain("blocked.txt");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("already accepts an image pasted into the composer", async () => {
    await render();
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files: [file("clipboard.png", "image/png")] } });
    await act(async () => { box().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(host.querySelector("img[alt='clipboard.png']")).not.toBeNull();
    await send();
    expect(vi.mocked(fetch).mock.calls[0][0]).toContain("/api/rooms/r1/files?name=clipboard.png");
  });
});

describe("room composer height", () => {
  it("grows a multiline draft to the bot cap and shrinks after send", async () => {
    vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLTextAreaElement) {
      return this.value.split("\n").length * 24 + 8;
    });
    await render();
    const oneLine = parseFloat(box().style.height) || 32;
    await type(Array.from({ length: 12 }, (_, at) => `한국어 메시지 ${at + 1}`).join("\n"));
    expect(parseFloat(box().style.height)).toBeGreaterThan(oneLine);
    expect(parseFloat(box().style.height)).toBe(24 * 6);
    await send();
    expect(box().value).toBe("");
    expect(parseFloat(box().style.height)).toBe(oneLine);
  });
});

describe("room drafts", () => {
  it.each(["host", "joined"])("keeps a pending %s upload blocked across navigation", async (side) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((path: string) => path.includes("/files?")
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : Promise.resolve(reply({ ok: true }))));
    await render(side);
    await drag("drop", [file("pending.txt")]);
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render(side);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.disabled).toBe(true);
    await send();
    expect(fetch).toHaveBeenCalledOnce();
    await act(async () => finish(reply({ file: { id: "uploaded" } })));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("pending.txt");
  });

  it.each(["host", "joined"])("sends a %s photo once when Send is tapped after switching chats mid-upload", async (side) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn((path: string) => path.includes("/files?")
      ? new Promise<Response>((resolve) => { finish = resolve; })
      : Promise.resolve(reply({ ok: true }))));
    await render(side);
    await drag("drop", [file("photo.png", "image/png")]);
    const tap = () => act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click());
    await tap();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render(side);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.disabled).toBe(true);
    await tap();
    await act(async () => finish(reply({ file: { id: "uploaded" } })));
    expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path).split("?")[0]).filter((path) => path.endsWith("/send"))).toHaveLength(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(host.textContent).not.toContain("photo.png");
  });

  it.each(["host", "joined"])("keeps a pending %s send blocked across navigation", async (side) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render(side);
    await type("Only once");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render(side);
    expect(box().value).toBe("");
    await type("Next");
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.disabled).toBe(true);
    await send();
    expect(fetch).toHaveBeenCalledOnce();
    await act(async () => finish(reply({ ok: true })));
    expect(box().value).toBe("Next");
  });

  it("blocks duplicate Enter events before React renders the pending state", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render();
    await type("Only once");
    await act(async () => {
      for (let i = 0; i < 2; i++) box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(fetch).toHaveBeenCalledOnce();
    await act(async () => finish(reply({ ok: true })));
  });

  it("reuses the send identity when retrying after navigation", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(reply({ error: "offline" }, 500))
      .mockResolvedValueOnce(reply({ ok: true })));
    await render();
    await type("Retry me");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render();
    await send();
    const ids = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)).sendId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(box().value).toBe("");
  });

  it("restores stored text and a re-pick chip after a reload", async () => {
    setDraft(localStorage, "g1", "Saved before reload");
    setDraftAttachments(localStorage, "g1", [uploadAttachment(file("reload.txt"))]);
    await render();
    expect(box().value).toBe("Saved before reload");
    expect(host.textContent).toContain("reload.txt");
    const repick = [...host.querySelectorAll("button")].find((button) => button.textContent === "Pick the file again to resume");
    expect(repick).toBeTruthy();
    await send();
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => repick!.click());
    const picker = host.querySelector('input[type="file"]:not([multiple]):not([data-room-picture-input])')!;
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [file("reload.txt")], configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await send();
    expect(getDraft(localStorage, "g1")).toBe("");
    expect(host.textContent).not.toContain("reload.txt");
  });

  it.each([false, true])("handles a send finishing after a switch with a newer draft: %s", async (edited) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render();
    await type("Sent text");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render();
    if (edited) await type("New draft");
    await act(async () => finish(reply({ ok: true })));
    expect(box().value).toBe(edited ? "New draft" : "");
    expect(getDraft(localStorage, "group:g1:t1")).toBe(edited ? "New draft" : "");
  });

  it("shows and sends what was written after the last bot left, with its own file, not the older draft", async () => {
    setDraft(localStorage, "group:g1:t1", "Cancel the trip");
    setDraftAttachments(localStorage, "group:g1:t1", [uploadAttachment(file("old.txt"))]);
    setDraft(localStorage, "g1", "The trip is on");
    await render();
    expect(box().value).toBe("The trip is on");
    expect(host.textContent).not.toContain("old.txt");
    expect(getDraft(localStorage, "g1")).toBe("");
    await send();
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body)).text).toBe("The trip is on");
  });

  it("brings back the file added after the last bot left", async () => {
    setDraft(localStorage, "group:g1:t1", "Discard the previous drawings");
    setDraft(localStorage, "g1", "Use the final drawings");
    setDraftAttachments(localStorage, "g1", [uploadAttachment(file("final.txt"))]);
    await render();
    expect(box().value).toBe("Use the final drawings");
    expect(host.textContent).toContain("final.txt");
  });

  it("keeps a chip it cannot send, put there while the group had a bot", async () => {
    setDraftAttachments(localStorage, "group:g1:t1", [pasteAttachment("a long pasted text")]);
    await render();
    await type("hello");
    await send();
    expect(vi.mocked(fetch)).toHaveBeenCalledOnce();
    expect(getDraftAttachments(localStorage, "group:g1:t1")).toMatchObject([{ kind: "paste", text: "a long pasted text" }]);
  });

  it.each(["host", "joined"])("clears the %s box at send and puts it back only on failure", async (side) => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render(side);
    await type("hello");
    await send();
    expect(box().value).toBe("");
    await act(async () => finish(reply({ error: "offline" }, 500)));
    expect(box().value).toBe("hello");
  });

  it("puts a failed send back ahead of what was typed since", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render("joined");
    await type("hello");
    await send();
    await type("more");
    await act(async () => finish(reply({ error: "offline" }, 500)));
    expect(box().value).toBe("hello\n\nmore");
  });

  it("keeps a reply picked while an earlier send is pending", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    const first = { id: "a", at: 1, role: "user", kind: "text", text: "first" } as Message;
    const clear = vi.fn();
    const composer = (replyTo: Message) => createElement(TeamRoomComposer, { name: "Design team", base: "/api/rooms/r1", draftId: "g1", replyTo, onClearReply: clear, onConsumeReply: vi.fn(), onRestoreReply: vi.fn() });
    await act(async () => root.render(composer(first)));
    await type("Sent text");
    await send();
    await act(async () => root.render(composer({ ...first, id: "b", text: "second" })));
    await act(async () => finish(reply({ ok: true })));
    expect(box().value).toBe("");
    expect(clear).not.toHaveBeenCalled();
  });

  it.each(["host", "joined"])("restores the %s draft and files after a bot switch, isolates room B, and clears on send", async (side) => {
    await render(side);
    await type("Room A draft");
    const picker = host.querySelector('input[type="file"]:not([data-room-picture-input])')!;
    await act(async () => {
      Object.defineProperty(picker, "files", { value: [file("draft.txt")], configurable: true });
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render(side);
    expect(box().value).toBe("Room A draft");
    expect(host.textContent).toContain("draft.txt");
    await act(async () => root.render(createElement(TeamRoomView, { group: { ...group, id: "g2", hosted: { roomId: "r2" } } })));
    expect(box().value).toBe("");
    expect(host.textContent).not.toContain("draft.txt");
    await type("Room B draft");
    await render(side);
    expect(box().value).toBe("Room A draft");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render(side);
    expect(box().value).toBe("");
    expect(host.textContent).not.toContain("draft.txt");
    await act(async () => root.render(createElement(TeamRoomView, { group: { ...group, id: "g2", hosted: { roomId: "r2" } } })));
    expect(box().value).toBe("Room B draft");
  });
});

describe("room mentions", () => {
  const peers = [{ id: "p2", name: "Sora" }];
  const teamBots = [{ id: "tb1", name: "Sora Coder", color: "blue", owner: "p2" }];
  const own = { id: "b1", name: "Wink", color: "blue", modelSelection: { instanceId: "claude", model: "m" } } as Bot;
  async function openMentions(text = "@") {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
      box().setSelectionRange(text.length, text.length);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    return [...host.querySelectorAll<HTMLElement>('[role="option"]')];
  }

  it("offers people and teammate bots alongside the host's room bots", async () => {
    const hosted = { ...group, memberIds: [own.id], room: { people: peers, teamBots } } as TeamRoom;
    await act(async () => root.render(createElement(Composer, { group: hosted, members: [own] })));
    const options = await openMentions();
    expect(options.map((option) => option.textContent)).toEqual(["everyoneGroup", "WinkAgent", "Sora Coder · Sora'sAgent", "SoraPerson"]);
  });

  it("offers teammate bots in a host room with no local bots", async () => {
    // SAFETY: `group` is already a TeamRoom; only its room is replaced, with the fields the view reads.
    const hosted = { ...group, room: { people: peers, teamBots, online: ["p2"] } } as TeamRoom;
    await act(async () => root.render(createElement(TeamRoomView, { group: hosted })));
    expect((await openMentions()).map((option) => option.textContent)).toEqual(["Sora Coder · Sora'sAgent", "SoraPerson"]);
  });

  it.each(["en", "ko"] as const)("offers all joined room bots and inserts the routed name without its %s owner label", async (locale) => {
    applyLocale(locale);
    joined.view!.state = { roomName: "Design team", host: "Edward", people: peers, bots: [{ id: own.id, name: own.name, color: own.color }], teamBots };
    await render("joined");
    const options = await openMentions("@Sora C");
    expect(options).toHaveLength(1);
    expect(options[0]?.textContent).toContain(locale === "en" ? "Sora Coder · Sora's" : "Sora Coder · Sora의 봇");
    await act(async () => options[0]?.click());
    expect(box().value).toBe("@Sora Coder ");
    expect(roomResponder(box().value, teamBots, peers.map((person) => person.name))).toBe(teamBots[0]);
    expect(host.querySelector('[role="listbox"]')).toBeNull();
    await send();
    const sent = vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/send")).at(-1);
    expect(sent?.[0]).toBe("/api/joined/rooms/r9/send");
    expect(JSON.parse(String(sent?.[1]?.body)).text).toBe("@Sora Coder");
  });

  it("keeps a picked person on the same tag when a trimmed room line comes back", async () => {
    joined.view!.state = { roomName: "Design team", host: "Edward", people: peers, bots: [], teamBots };
    await render("joined");
    const options = await openMentions(" @So");
    await act(async () => options.find((option) => option.textContent === "SoraPerson")!.click());
    await type(box().value + "Coder asked @Sora to check");
    vi.mocked(fetch).mockResolvedValueOnce(reply({ error: "busy" }, 429));
    await send();
    expect(box().value).toBe("@Sora Coder asked @Sora to check");
    await send();
    const posts = vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/send")).map(([, init]) => JSON.parse(String(init?.body)));
    const picked = { text: "@Sora Coder asked @Sora to check", mentionIds: ["p2"], mentionAt: [0] };
    expect(posts).toMatchObject([picked, picked]);
  });

  it("sends the picked owner's id when a bot has the owner's name", async () => {
    joined.view!.state = { roomName: "Design team", host: "Edward", people: [], bots: [{ id: "b1", name: "Edward", color: "blue" }] } as NonNullable<JoinedView["state"]>;
    await render("joined");
    const sent = () => JSON.parse(String(vi.mocked(fetch).mock.calls.filter(([path]) => String(path).endsWith("/send")).at(-1)?.[1]?.body));
    for (const [row, mentionIds] of [["EdwardPerson", ["host"]], ["EdwardAgent", ["b1"]]] as const) {
      const options = await openMentions("@Ed");
      await act(async () => options.find((option) => option.textContent === row)!.click());
      await type(`${box().value}meeting today?`);
      await send();
      expect(sent()).toMatchObject({ text: "@Edward meeting today?" });
      expect(sent().mentionIds).toEqual(mentionIds);
    }
  });

  it.each([["typed", "live"], ["picked", "live"], ["picked", "offline"]] as const)("sends a %s @everyone with only the unshared host bot in the read-only hint (%s)", async (how, link) => {
    joined.view!.link = link;
    joined.view!.state = {
      roomName: "Grove", host: "Lumo", people: [joined.view!.me, ...peers], workers: [], teamBots,
      bots: [{ id: "b1", name: "Thim", color: "blue", shared: true }, { id: "b2", name: "Feni", color: "teal" }],
      answers: { kind: "member", botId: "b1" },
    };
    await render("joined");
    if (how === "picked") {
      const options = await openMentions("@ev");
      expect(options.map((option) => option.textContent)).toEqual(["everyoneGroup"]);
      await act(async () => options[0].click());
      expect(box().value).toBe("@everyone ");
    }
    await type("@everyone hi");
    expect(host.querySelector("[data-room-read-only]")?.textContent).toBe("Feni can read and answer you. Lumo can share it so it can do more.");
    await send();
    const posts = vi.mocked(fetch).mock.calls.filter(([path]) => path === "/api/joined/rooms/r9/send").map(([, init]) => JSON.parse(String(init?.body)));
    expect(posts).toMatchObject([{ text: "@everyone hi" }]);
    if (how === "picked") expect(posts[0]).toMatchObject({ mentionIds: ["__everyone__"], mentionAt: [0] });
  });

  it("offers a teammate the room's bots and people", async () => {
    joined.view!.state = { roomName: "Design team", host: "Edward", people: [{ id: "p2", name: "Sora" }], bots: [{ id: "b1", name: "Wink", color: "blue" }] } as NonNullable<JoinedView["state"]>;
    await render("joined");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), "@");
      box().setSelectionRange(1, 1);
      box().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...host.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(["everyoneGroup", "WinkAgent", "EdwardPerson", "SoraPerson"]);
  });
});

describe("room bots", () => {
  it("gives the host no dashed + on a room with no bots: Add lives in Room details", async () => {
    await render();
    expect(host.querySelector(".border-dashed")).toBeNull();
    expect(host.querySelector('button[title="Manage members"]')).toBeNull();
  });

  it("gives a teammate no + even once the room has bots", async () => {
    joined.view!.state = { roomName: "Design team", host: "Edward", people: [], bots: [{ id: "b1", name: "Wink", color: "blue" }] } as NonNullable<JoinedView["state"]>;
    await render("joined");
    expect(host.querySelector('button[title="Manage members"]')).toBeNull();
  });
});

describe("room focus", () => {
  it("lets the sidebar refocus an already open room through the shared rule", async () => {
    await render();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const row = host.querySelector("button")!;
    row.focus();
    focusComposerOnActivation({ activatedElement: row });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(box());
  });

  it.each(["host", "joined"])("focuses the %s composer on desktop", async (side) => {
    await render(side);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(document.activeElement).toBe(box());
  });

  it("keeps the joined box, focus, files and Send while the group's PC is offline", async () => {
    await render("joined");
    box().focus();
    await type("안녕하세요");
    joined.view!.link = "offline";
    await render("joined");
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe("안녕하세요");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Unavailable. Edward is offline.");
    expect(host.querySelector('[aria-label="Attach a file"]')).not.toBeNull();
    await drag("drop", [file("plan.txt")]);
    expect(host.textContent).toContain("plan.txt");
    await send();
    expect(box().value).toBe("");
    expect(host.textContent).not.toContain("plan.txt");
    expect(vi.mocked(fetch).mock.calls.map(([path]) => String(path).split("?")[0])).toEqual(["/api/joined/rooms/r9/files", "/api/joined/rooms/r9/send"]);
    joined.view!.link = "live";
    await render("joined");
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it.each(["en", "ko"])("says a room the host deleted is gone after Leave: %s", async (locale) => {
    applyLocale(locale as "en" | "ko");
    joined.view!.status = "left";
    (joined.view as JoinedView).gone = true;
    await render("joined");
    expect(host.textContent).toContain(locale === "en" ? "This group was closed." : "이 그룹은 닫혔어요.");
  });

  it("leaves the phone keyboard closed and handles a left room", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    await render();
    expect(document.activeElement).not.toBe(box());
    joined.view!.status = "left";
    await render("joined");
    expect(host.querySelector("textarea")).toBeNull();
  });
});

describe("joined room paging", () => {
  it("asks the room for older lines once when a teammate scrolls to the top", async () => {
    Object.assign(joined.view!, { hasMore: true, entries: [{ seq: 201, id: "e201", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "line 201" }] });
    await render("joined");
    const pane = host.querySelector("[data-team-room-transcript]")!;
    await act(async () => pane.dispatchEvent(new Event("scroll")));
    await act(async () => pane.dispatchEvent(new Event("scroll")));
    expect(vi.mocked(fetch).mock.calls.map(([path, init]) => [path, init?.body])).toEqual([["/api/joined/rooms/r9/older", JSON.stringify({ before: 201 })]]);
  });
});

describe("room click to type", () => {
  const settle = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const click = async (target: Element) => {
    await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    await settle();
  };
  const away = async () => {
    await settle();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).not.toBe(box());
  };

  it.each(["host", "joined"])("focuses the %s composer on an empty transcript click", async (side) => {
    await render(side);
    await away();
    await click(host.querySelector("[data-team-room-transcript]")!);
    expect(document.activeElement).toBe(box());
  });

  it("focuses from the gap between messages", async () => {
    await render();
    await away();
    await click(host.querySelector('[role="log"]')!);
    expect(document.activeElement).toBe(box());
  });

  it("leaves buttons and links alone", async () => {
    await render();
    await away();
    const log = host.querySelector('[role="log"]')!;
    const button = log.appendChild(document.createElement("button"));
    const link = log.appendChild(document.createElement("a"));
    link.setAttribute("href", "https://example.com");
    await click(button);
    await click(link);
    expect(document.activeElement).not.toBe(box());
  });

  it("leaves a text selection alone", async () => {
    await render();
    await away();
    const log = host.querySelector('[role="log"]')!;
    log.textContent = "picked words";
    const range = document.createRange();
    range.selectNodeContents(log);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    await click(log);
    expect(document.activeElement).not.toBe(box());
    window.getSelection()!.removeAllRanges();
  });

  it("stays out of the way on a phone", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    await render();
    await click(host.querySelector("[data-team-room-transcript]")!);
    expect(document.activeElement).not.toBe(box());
  });

  it.each(["host", "joined"])("gives the %s box the skin frame", async (side) => {
    await render(side);
    expect(box().closest("[data-orbit-composer-frame]")).not.toBeNull();
  });
});

describe("room image preview", () => {
  const urls = { made: [] as Blob[], revoked: [] as string[] };
  beforeEach(() => {
    urls.made = [];
    urls.revoked = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { urls.made.push(blob as Blob); return `blob:thumb-${urls.made.length}`; });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => { urls.revoked.push(url); });
  });

  it.each(["host", "joined"])("shows an attached image as a %s thumbnail with a remove button", async (side) => {
    await render(side);
    await drag("drop", [file("board.png", "image/png")]);
    const thumb = host.querySelector<HTMLImageElement>("img[alt='board.png']");
    expect(thumb?.getAttribute("src")).toBe("blob:thumb-1");
    expect(thumb?.closest("[title='board.png']")?.className).toContain("w-(--thumb,76px)");
    await act(async () => host.querySelector<HTMLElement>("[aria-label='Remove image']")!.click());
    expect(host.querySelector("img[alt='board.png']")).toBeNull();
    expect(urls.revoked).toContain("blob:thumb-1");
  });

  it("keeps a plain row for a file that is not a picture", async () => {
    await render();
    await drag("drop", [file("plan.txt")]);
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("plan.txt");
  });
});

describe("room box is the 1:1 box", () => {
  it.each(["host", "joined"])("renders the shared %s composer", async (side) => {
    await render(side);
    expect(host.querySelector("[data-team-room] textarea[data-orbit-composer]")).toBe(box());
    expect(host.querySelector("[data-orbit-composer-host]")).not.toBeNull();
  });

  it("types from a press on the frame padding", async () => {
    await render();
    (document.activeElement as HTMLElement | null)?.blur();
    const frame = box().closest<HTMLElement>("[data-orbit-composer-frame]")!;
    await act(async () => {
      frame.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      frame.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(document.activeElement).toBe(box());
  });

  it("opens the attached image preview", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    await render();
    await drag("drop", [file("board.png", "image/png")]);
    await act(async () => host.querySelector<HTMLElement>("[aria-label='Preview board.png']")!.click());
    expect(document.querySelector("[role='dialog'] img[src='blob:thumb']")).not.toBeNull();
  });

  it("offers room people in the @ list", async () => {
    await act(async () => root.render(createElement(TeamRoomView, { group: { ...group, room: { name: "Design team", people: [{ id: "p1", name: "Mina" }] } } as unknown as TeamRoom })));
    await type("hi @Mi");
    expect(host.querySelector("[role='listbox'] [role='option']")?.textContent).toContain("Mina");
  });

  it("sends with the 1:1 send button", async () => {
    await render();
    await type("hello");
    await act(async () => host.querySelector<HTMLButtonElement>("button[aria-label='Send message']")!.click());
    expect(vi.mocked(fetch).mock.calls[0][0]).toContain("/api/rooms/r1/send");
  });
});

describe("room header", () => {
  const labels = () => [...host.querySelector("main > :not([data-chat-scene])")!.querySelectorAll("button")].map((each) => each.getAttribute("aria-label"));

  it("keeps only the name and the side pane, side pane last", async () => {
    await render();
    expect(labels()).toEqual(["Design team, Open group details", "Side pane"]);
  });

  it("gives a joined room its name and side pane", async () => {
    await render("joined");
    expect(labels()).toEqual(["Design team, Open group details", "Side pane"]);
  });

  it("opens Room details from the name", async () => {
    joined.dispatched.length = 0;
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-room-title] > button")!.click());
    expect(joined.dispatched).toEqual([{ type: "toggleSettings", open: true }]);
  });
});

describe("joined room turns", () => {
  beforeEach(() => {
    joined.view!.state!.teamBots = [{ id: "tb1", name: "Pete", color: "blue", owner: "p1" }];
  });

  it("shows this PC's working bot like a 1:1 turn and swaps Send for Stop", async () => {
    joined.view!.myBots = [{ id: "tb1", botId: "b1", working: true, since: Date.now() - 3000 }];
    await render("joined");
    expect(host.querySelector("[data-turn-mascot]")!.textContent).toContain("Pete is working");
    expect(host.querySelector("[data-turn-mascot]")!.textContent).toContain("3s");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-orbit-composer-stop]")!.click());
    expect(vi.mocked(fetch).mock.calls.map(([path, init]) => [String(path), init?.method])).toContainEqual(["/api/joined/rooms/r9/stop", "POST"]);
  });

  it("offers Stop while the bot only waits, and keeps the wait row in the composer like a host room", async () => {
    joined.view!.myBots = [{ id: "tb1", botId: "b1", waiting: true }];
    await render("joined");
    expect(host.querySelector("[data-turn-mascot]")).toBeNull();
    const row = host.querySelector<HTMLElement>("[data-my-bot-turn]")!;
    expect(row.className).toContain("text-[12px]");
    expect(row.className).toContain("px-1");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-orbit-composer-stop]")!.click());
    expect(vi.mocked(fetch).mock.calls.map(([path, init]) => [String(path), init?.method])).toContainEqual(["/api/joined/rooms/r9/stop", "POST"]);
  });

  it.each([
    ["en", "Bots are working it out · turn 2"],
    ["ko", "봇끼리 맞추는 중 · 2턴"],
  ] as const)("shows the %s handoff strip in the composer", async (locale, text) => {
    applyLocale(locale);
    joined.view!.botChain = 2;
    await render("joined");
    expect(host.querySelector("[data-bot-chain]")!.textContent).toBe(text);
    expect(host.querySelector("[data-orbit-composer-stop]")).toBeNull();
    joined.view!.myBots = [{ id: "tb1", botId: "b1", working: true }];
    await render("joined");
    expect(host.querySelector("[data-orbit-composer-stop]")).not.toBeNull();
  });
});

describe("people-only room handoff", () => {
  it("shows the strip and a room Stop on the host while teammates' bots hand off", async () => {
    joined.dispatched.length = 0;
    await act(async () => root.render(createElement(TeamRoomView, { group: { ...group, botChain: 4 } as TeamRoom })));
    expect(host.querySelector("[data-bot-chain]")!.textContent).toBe("Bots are working it out · turn 4");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-orbit-composer-stop]")!.click());
    expect(joined.dispatched).toContainEqual({ type: "interruptGroup", groupId: "g1" });
    await render();
    expect(host.querySelector("[data-bot-chain]")).toBeNull();
    expect(host.querySelector("[data-orbit-composer-stop]")).toBeNull();
  });
});

describe("room reply target", () => {
  const entry = { seq: 1, id: "e1", at: Date.now(), author: { kind: "person", id: "p2", name: "Mina" }, text: "hello there", files: [] };
  const chip = () => host.querySelector("button[aria-label='Cancel reply']");
  const pick = () => act(async () => host.querySelector<HTMLButtonElement>('[data-mid="e1"] button[aria-label="Reply to message"]')!.click());

  afterEach(() => clearReplyDraft("/api/joined/rooms/r9"));

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    (joined.view as unknown as { entries: unknown[] }).entries = [entry];
  });

  it("keeps a guest message with its quote and picks until accepted", async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; })));
    await render("joined");
    await pick();
    await type("@Mina answer");
    setMentionPicks("joined:r9", ["p2"], box().value);
    await send();
    const body = JSON.parse(String(vi.mocked(fetch).mock.calls[0]![1]?.body));
    const held = unconfirmedSends();
    expect(box().value).toBe("");
    await act(async () => finish(reply({ ok: true })));
    expect(held).toMatchObject([{ draftId: "joined:r9", send: { text: "@Mina answer", replyToId: "e1", mentionIds: ["p2"], sendId: body.sendId } }]);
    expect(unconfirmedSends()).toEqual([]);
  });

  it("keeps the chip on Escape, like a 1:1 chat", async () => {
    await render("joined");
    await pick();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(chip()).not.toBeNull();
  });

  it("keeps the chip across a room switch and puts it back after a failed send", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply({ error: "offline" }, 500)));
    await render("joined");
    await pick();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render("joined");
    expect(chip()).not.toBeNull();
    await type("answer");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render("joined");
    expect(chip()).not.toBeNull();
  });

  it("puts the chip back in a view reopened before the send failed", async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    await render("joined");
    await pick();
    await type("answer");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render("joined");
    expect(chip()).toBeNull();
    await act(async () => answer(reply({ error: "offline" }, 500)));
    expect(chip()).not.toBeNull();
  });

  it("drops the chip at send so a view opened mid-send does not reply again", async () => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    await render("joined");
    await pick();
    await type("answer");
    await send();
    await act(async () => root.render(createElement("div", null, "Bot chat")));
    await render("joined");
    expect(chip()).toBeNull();
    await act(async () => answer(reply({ ok: true })));
    expect(chip()).toBeNull();
  });
});
