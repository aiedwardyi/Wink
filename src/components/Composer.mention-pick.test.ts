// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fileAttachment, pasteAttachment } from "@/lib/composer-attachments";
import { getRoomHolds, setDraftAttachments } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";

import * as usageStats from "@/lib/usage-stats";
import { mentionedBots, roomResponders } from "../../shared/room-routing";
import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const member = (id: string, name: string, instanceId: string, busy: boolean): Bot => ({
  id, threadId: `thread-${id}`, name, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy, activity: busy ? "working" : "idle",
  modelSelection: { instanceId, model: "m" },
});

const room = (busyBotId: string, memberIds: string[]): Group => ({
  id: "room-s", threadId: "room-thread-s", name: "Launch", memberIds, bulletin: "",
  defaultResponder: { kind: "everyone" }, unread: false, createdAt: 1, messages: [],
  working: true, busyBotId,
});

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(members: Bot[], group: Group, bot?: Bot) {
  const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: members, groups: [group], computerControl: {} });
    if (path === "/api/instances") {
      return Response.json({ instances: [{ instanceId: "steers", capabilities: { queueing: true }, models: { options: [] } }, { instanceId: "waits", capabilities: {}, models: { options: [] } }] });
    }
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    posts.push({ path, body });
    return Response.json({ ok: true, threadId: group.threadId }, { status: 202 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  const mentionRef = { current: null as ((peer: { id: string; name: string }) => void) | null };
  function Probe() {
    store = useStore();
    return createElement(Composer, bot ? { bot } : { group, members, mentionRef });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.hydrated).toBe(true));
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(2));
  const box = host.querySelector("textarea")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = async (value: string, init: KeyboardEventInit = {}) => {
    await type(value);
    await act(async () =>
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...init })));
  };
  const sent = () => posts.filter((post) => post.path === `/api/groups/${group.id}/messages`).map((post) => post.body);
  const holds = () => getRoomHolds(localStorage, `group:${group.id}:${group.threadId}`);
  const pick = async (label: string, typed = "@Mi", caret = typed.length) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, typed);
      box.setSelectionRange(caret, caret);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const options = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => options.find((option) => option.textContent?.includes(label))!.click());
  };
  return { box, host, type, send, sent, holds, pick, posts, mentionRef };
}

const codex = { ...member("mira-codex", "Mira", "steers", false), title: "Codex" };
const muse = { ...member("mira-muse", "Mira", "waits", false), title: "Muse" };
const idle = (memberIds: string[]): Group => ({ ...room("", memberIds), working: false, busyBotId: undefined });

it.each([false, true])("sends the broadcast pick before existing words (edited: %s)", async (edited) => {
  const archived = { ...member("old", "everyone review", "waits", false), hidden: true };
  const ui = await mount([codex, muse, archived], idle([codex.id, muse.id, archived.id]));
  await ui.type("review this");
  await ui.pick("everyone", "@ereview this", 2);
  expect(ui.box.value).toBe("@everyone review this");
  if (edited) await ui.type("@everyone review this!");
  await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true })));
  expect(ui.sent()).toEqual([expect.objectContaining({ text: edited ? "@everyone review this!" : "@everyone review this", mentionIds: ["__everyone__"] })]);
});

it.each([
  ["chat", "@asp", "@Aspen "],
  ["chat", "@KO", "@Koda "],
  ["chat", "@row", "@Rowan "],
  ["group", "@ze", "@Zest "],
  ["group", "@asp", "@Aspen "],
])("Enter in a %s picks the name that begins with %s", async (where, typed, picked) => {
  const names = ["Jasper", "Zuko", "Yarrow", "Hazel", "Aspen", "Koda", "Rowan", "Zest"];
  const members = names.map((name) => member(name.toLowerCase(), name, "steers", false));
  const ui = await mount(members, idle(members.map((m) => m.id)), where === "chat" ? member("me", "Willow", "steers", false) : undefined);
  await ui.send(typed);
  expect(ui.box.value).toBe(picked);
  await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", repeat: true, bubbles: true, cancelable: true })));
  expect(ui.box.value).toBe(picked);
});

it("distinguishes a typed archived name from an older client's broadcast", async () => {
  const members = [member("qa", "QA", "steers", false), { ...member("old", "everyone review", "waits", false), hidden: true }];
  const ui = await mount(members, idle(members.map(m => m.id)));
  await ui.send("@everyone review this");
  expect(ui.sent()).toMatchObject([{ mentionIds: [] }]);
});

it("restores the broadcast pick on a fresh page until its tag is edited", async () => {
  const members = [member("qa", "QA", "steers", false), { ...member("old", "everyone review", "waits", false), hidden: true }];
  const group = idle(members.map(m => m.id));
  const id = `group:${group.id}:${group.threadId}`;
  const ui = await mount(members, group);
  await ui.type("review this");
  await ui.pick("everyone", "@ereview this", 2);
  await unmount!();
  unmount = null;

  vi.resetModules();
  const fresh = await import("@/lib/drafts");
  expect(fresh.getDraft(localStorage, id)).toBe("@everyone review this");
  expect(fresh.mentionPicks(id)).toEqual(["__everyone__"]);
  const edited = "@every review this";
  fresh.keepMentionPicks(id, edited, [{ id: "__everyone__", name: "everyone" }, ...members]);
  fresh.setDraft(localStorage, id, edited);
  vi.resetModules();
  const next = await import("@/lib/drafts");
  expect(next.getDraft(localStorage, id)).toBe(edited);
  expect(next.mentionPicks(id)).toBeUndefined();
});

it.each([
  ["Sam", "Sam Lee", "@Sam Lee has the figures"],
  ["봄", "봄이", "@봄이 숫자를 봐 줘"],
])("asks only the picked %s when the words typed after the pick complete %s", async (name, longer, line) => {
  const members = [member("short", name, "steers", false), member("long", longer, "waits", false)];
  const ui = await mount(members, idle(members.map((m) => m.id)));
  const asked = async (text: string) => {
    await ui.send(text);
    const { text: sent, mentionIds } = ui.sent().at(-1) as { text: string; mentionIds?: string[] };
    return roomResponders(sent, members, { kind: "mentions" }, undefined, mentionIds).map((m) => m.id);
  };
  await ui.pick(name, `@${name}`);
  expect(ui.box.value).toBe(`@${name} `);
  expect(await asked(line)).toEqual(["short"]);
  await ui.pick(name, `@${name}`);
  await ui.pick(name, `${line} @${name}`);
  expect(await asked(`${line} @${name} 1`)).toEqual(["short"]);
  expect(await asked(line)).toEqual(["long"]);
});

describe("a name with more than 24 letters", () => {
  const long = "Senior Research Assistant";

  it("is picked by Enter when typed in full, not sent to the group and not taken for a longer one", async () => {
    const members = [member("second", `${long} II`, "steers", false), member("first", long, "steers", false)];
    const ui = await mount(members, idle(members.map((m) => m.id)));
    await ui.send(`@${long}`);
    expect(ui.sent()).toEqual([]);
    expect(ui.box.value).toBe(`@${long} `);
    await ui.send(`@${long} hi`);
    expect(ui.sent()).toEqual([expect.objectContaining({ text: `@${long} hi`, mentionIds: ["first"] })]);
  });

  it("stays in reach when more than six longer names stand before it", async () => {
    const members = [...Array.from({ length: 7 }, (_, i) => member(`more-${i}`, `${long} ${i}`, "steers", false)), member("first", long, "steers", false)];
    const ui = await mount(members, idle(members.map((m) => m.id)));
    await ui.type(`@${long}`);
    expect(ui.host.querySelector('[role="option"][aria-selected="true"] .font-medium')?.textContent).toBe(long);
    await ui.send(`@${long}`);
    await ui.send(`@${long} hi`);
    expect(ui.sent()).toEqual([expect.objectContaining({ mentionIds: ["first"] })]);
  });

  it("is picked in a private chat and for a person of a shared group", async () => {
    const ui = await mount([codex, member("long", "가".repeat(100), "steers", false)], idle([]), codex);
    await ui.send(`@${"가".repeat(100)}`);
    expect(ui.posts.filter((post) => post.path.endsWith("/messages"))).toEqual([]);
    expect(ui.box.value).toBe(`@${"가".repeat(100)} `);
    await unmount!();
    const person = { id: "p-long", name: "Alexandra Maximilian Featherstonehaugh" };
    const shared = { ...idle([codex.id]), hosted: { roomId: "r1" }, room: { name: "Team", people: [person], joins: [] } };
    const team = await mount([codex], shared);
    await team.send(`@${person.name}`);
    await team.send(`@${person.name} hi`);
    expect(team.sent()).toEqual([expect.objectContaining({ text: `@${person.name} hi`, mentionIds: [person.id] })]);
  });
});

it("keeps the chosen helper when a private chat asks another bot", async () => {
  const peers = [member("one", "Sam", "steers", false), member("two", "Sam Lee", "waits", false)];
  const ui = await mount([codex, ...peers], idle([]), codex);
  await ui.pick("Sam", "@Sa");
  await ui.send("@Sam Lee has the figures");
  const { text, mentionIds } = ui.posts.find((post) => post.path === `/api/bots/${codex.id}/messages`)!.body as { text: string; mentionIds?: string[] };
  expect(mentionedBots(text, peers, mentionIds).map((bot) => bot.id)).toEqual(["one"]);
});

it("lists every bot and person of a group after a bare @, and the arrows keep the marked one in view", async () => {
  const members = ["Wink", "NBS", "RAG"].map((name) => member(name, name, "steers", false));
  const teamBots = ["포키", "커맨더", "법률 · 강아지", "Rose", "법률 · 김채송화"].map((name) => ({ id: name, name, owner: "p-jj", color: "blue" }));
  const ui = await mount(members, { ...idle(members.map((m) => m.id)), hosted: { roomId: "r1" }, room: { name: "Team", people: [{ id: "p-jj", name: "JJ" }], joins: [], teamBots } });
  await ui.type("@");
  const rows = () => [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
  for (const name of ["everyone", ...members.map((m) => m.name), ...teamBots.map((b) => b.name), "JJ"]) {
    expect(rows().filter((row) => row.textContent?.includes(name)), name).not.toEqual([]);
  }
  expect(rows()).toHaveLength(10);
  const seen: Element[] = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { seen.push(this); });
  await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })));
  expect(seen.at(-1)).toBe(rows().at(-1));
});

it.each([["down", 0, 200, "Koda"], ["up", 9, 0, "Mira"]])("Enter takes the row marked in view after the list was moved %s by hand", async (_way, arrows, top, marked) => {
  const names = ["Atlas", "Juno", "Mira", "Rowan", "Koda", "Aspen", "Zest", "Hazel", "Yarrow", "Jasper"];
  const ui = await mount(names.map((name) => member(name, name, "steers", false)), idle(names));
  const row = (el: HTMLElement) => [...el.parentElement!.children].indexOf(el);
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) { return this.role === "option" ? row(this) * 40 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.role === "option" ? 40 : 160; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
  const seen = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  await ui.type("@");
  for (let i = 0; i < arrows; i += 1) await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
  const list = ui.host.querySelector<HTMLElement>('[role="listbox"]')!;
  seen.mockClear();
  list.scrollTop = top;
  await act(async () => list.dispatchEvent(new Event("scroll")));
  expect(ui.host.querySelector('[role="option"][aria-selected="true"] .font-medium')?.textContent).toBe(marked);
  expect(seen).not.toHaveBeenCalled();
  await act(async () => ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
  expect(ui.box.value).toBe(`@${marked} `);
});

describe("two bots with one name", () => {
  it("sends the picked one's id with the line", async () => {
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    const options = async () => {
      await ui.type("@Mi");
      return [...ui.host.querySelectorAll('[role="option"]')];
    };
    expect((await options()).length).toBe(2);
    await ui.type("");
    await ui.pick("Mira");
    await ui.send("@Mira hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mira hi", mentionIds: [codex.id] })]);
  });

  it("drops a pick whose tag is erased", async () => {
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    await ui.pick("Mira");
    await ui.type("");
    await ui.send("@Mira hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mira hi" })]);
    expect(ui.sent()[0]!.mentionIds).toBeUndefined();
  });

  it("sends only the new pick after the tag is erased and the other Mira picked", async () => {
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    await ui.pick("Mira");
    await ui.type("");
    await ui.type("@Mi");
    const rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[1]!.click());
    await ui.send("@Mira hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mira hi", mentionIds: [muse.id] })]);
  });

  it("keeps the first Mira's pick when only the second Mira's tag is erased", async () => {
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    await ui.pick("Mira");
    await ui.type("@Mira hi @Mi");
    const rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[1]!.click());
    expect(ui.box.value).toBe("@Mira hi @Mira ");
    await ui.send("@Mira hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mira hi", mentionIds: [codex.id] })]);
  });

  it("picks the second Mira by its row, and a held line keeps that pick", async () => {
    const ui = await mount([codex, muse], room(codex.id, [codex.id, muse.id]));
    await ui.type("@Mi");
    const rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[1]!.click());
    await ui.send("@Mira after this", { ctrlKey: true });
    expect(ui.holds()).toEqual([expect.objectContaining({ requestText: "@Mira after this", mentionIds: [muse.id] })]);
  });
});

describe("a shared group", () => {
  const shared = { ...idle([codex.id]), hosted: { roomId: "r1" }, room: { name: "Team", people: [], joins: [], hostSeats: ["second-pc"] } };

  it("keeps a person picked before the rest of a bot's name when the line goes bold", async () => {
    const sam = { id: "sam", name: "Sam" };
    const bot = { ...codex, name: "Sam Lee" };
    const ui = await mount([bot], { ...shared, room: { ...shared.room, people: [sam] } });
    await ui.pick("Person", "@Sa");
    const line = "@Sam Lee has the figures";
    await ui.type(line);
    await ui.type(line + "**");
    await ui.send(`**${line}**`);
    expect(ui.sent()).toMatchObject([{ mentionIds: [sam.id] }]);
  });

  it("keeps both positions when a second pick is inserted from the roster at the start", async () => {
    const sam = { id: "sam", name: "Sam" };
    const ui = await mount([{ ...codex, name: "Sam Lee" }], { ...shared, room: { ...shared.room, people: [sam] } });
    await ui.pick("Person", "@Sa");
    await ui.type("@Sam Lee has it");
    ui.box.setSelectionRange(0, 0);
    await act(async () => ui.mentionRef.current!(sam));
    await ui.send(ui.box.value);
    expect(ui.sent()).toMatchObject([{ mentionIds: [sam.id, sam.id], mentionAt: [1, 0] }]);
  });

  it("restores the pick on native undo after the name was replaced", async () => {
    const ui = await mount([codex], shared);
    await ui.pick("Host", "@Ho");
    await ui.type("@Host meeting?");
    await ui.type("@Mira meeting?");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ui.box, "@Host meeting?");
      ui.box.dispatchEvent(new InputEvent("input", { inputType: "historyUndo", bubbles: true }));
    });
    await ui.send("@Host meeting?");
    expect(ui.sent()).toMatchObject([{ mentionIds: ["host"] }]);
  });

  it("undoes two replacements even when the second one spelt the old name", async () => {
    const ui = await mount([codex], shared);
    await ui.pick("Host", "@Ho");
    await ui.type("@Host meeting?");
    await ui.type("@Jo meeting?");
    await ui.type("@Host meeting?");
    for (const edit of ["@Jo meeting?", "@Host meeting?"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ui.box, edit);
        ui.box.dispatchEvent(new InputEvent("input", { inputType: "historyUndo", bubbles: true }));
      });
    }
    await ui.send("@Host meeting?");
    expect(ui.sent()).toMatchObject([{ mentionIds: ["host"] }]);
  });

  it("sends the picked owner's id with the line", async () => {
    const ui = await mount([codex], shared);
    await ui.pick("Host", "@Ho");
    await ui.send("@Host meeting today?");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Host meeting today?", mentionIds: ["host"] })]);
  });

  it("sends the picked teammate bot's id when two share a name", async () => {
    const team = { ...shared, room: { ...shared.room, people: [{ id: "p-jj", name: "JJ" }], teamBots: [{ id: "tb-mina-1", name: "Mina", owner: "p-jj", color: "blue" }, { id: "tb-mina-2", name: "Mina", owner: "p-jj", color: "blue" }] } };
    const ui = await mount([codex], team);
    await ui.type("@Min");
    const rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[1]!.click());
    await ui.send("@Mina hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mina hi", mentionIds: ["tb-mina-2"] })]);
  });

  it("swaps a person's pick for the teammate bot picked in its place", async () => {
    const team = { ...shared, room: { ...shared.room, people: [{ id: "p-mina", name: "Mina" }, { id: "p-jj", name: "JJ" }], teamBots: [{ id: "tb-mina", name: "Mina", owner: "p-jj", color: "blue" }] } };
    const ui = await mount([codex], team);
    await ui.type("@Min");
    let rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[1]!.click());
    expect(ui.box.value).toBe("@Mina ");
    await ui.type("@Mina");
    rows = [...ui.host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[0]!.click());
    await ui.send("@Mina hi");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: "@Mina hi", mentionIds: ["tb-mina"] })]);
  });

  it("posts a pasted note at the limit once", async () => {
    const note = `${"x".repeat(19_965)} BOOK`;
    setDraftAttachments(localStorage, `group:${shared.id}:${shared.threadId}`, [pasteAttachment(note)]);
    const ui = await mount([codex], shared);
    await ui.send("");
    expect(ui.sent()).toEqual([expect.objectContaining({ text: expect.stringContaining(note) })]);
  });

  it("sends a note at the limit with a PDF, and holds one past it", async () => {
    setDraftAttachments(localStorage, `group:${shared.id}:${shared.threadId}`, [fileAttachment("agenda.pdf", "C:/meeting/agenda.pdf", 16, "application/pdf")]);
    const ui = await mount([codex], shared);
    const note = `${"가".repeat(19_996)}끝입니다`;
    await ui.send(`${note}!`);
    expect(ui.sent()).toEqual([]);
    expect(ui.host.textContent).toContain("20,000");
    await ui.send(`${note}`);
    expect(ui.sent()).toEqual([expect.objectContaining({ text: expect.stringContaining(note) })]);
  });
});

describe("group send stats", () => {
  it("counts mention.use for a line that names a member, not for one that does not", async () => {
    const track = vi.spyOn(usageStats, "trackFeature").mockImplementation(() => {});
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    await ui.send("hi all");
    expect(track).not.toHaveBeenCalled();
    await ui.send("@Mira hi");
    expect(track.mock.calls).toEqual([["mention.use"]]);
  });

  it("counts @everyone, not a bot named only in pasted text", async () => {
    const track = vi.spyOn(usageStats, "trackFeature").mockImplementation(() => {});
    const ui = await mount([codex, muse], idle([codex.id, muse.id]));
    const lines = ["@Mira hi", ...Array.from({ length: 20 }, (_, i) => `line ${i + 1}`)].join("\n");
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => lines } });
      ui.box.dispatchEvent(event);
    });
    await ui.send("Summarize this");
    expect(ui.sent()[0]!.text).toContain("<pasted-text");
    expect(track).not.toHaveBeenCalled();
    await ui.send("@everyone hi");
    expect(track.mock.calls).toEqual([["mention.use"]]);
  });
});
