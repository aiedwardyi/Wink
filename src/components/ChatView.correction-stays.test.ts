// @vitest-environment happy-dom
import { Activity, act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Bot, Message } from "@/state/store";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const said = (id: string, parentId: string | null, text: string): Message => ({ id, at: 1, role: "user", kind: "text", text, parentId });
const answer = (id: string, parentId: string): Message => ({ id, at: 1, role: "bot", kind: "text", text: "an answer", parentId });
const chat = (id: string, messages: Message[]): Bot => ({
  id, threadId: `thread-${id}`, name: id, title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" }, messages, activeLeafId: messages.at(-1)!.id,
});
const talk = [said("q1", null, "first question"), answer("a1", "q1"), said("q2", "a1", "second question"), answer("a2", "q2")];
const nova = chat("nova", talk);
const piper = chat("piper", [said("p1", null, "a question for Piper"), answer("p2", "p1")]);
const editedElsewhere = chat("nova", [...talk, said("q2b", "a1", "wording from the other PC"), answer("a2b", "q2b")]);
const taken = chat("nova", [...talk, said("q2b", "a1", "a better question")]);
const rewound = chat("nova", [...talk, said("q1b", null, "another start"), answer("a1b", "q1b")]);
const line = { queueId: "queue-1", sendId: "send_1234567890123456", text: "third question" };
const waits = { kind: "queue.waiting", botId: "nova", threadId: nova.threadId, queued: [line] };
const takenBack = { kind: "queue.cancelled", botId: "nova", sends: [{ ...line, threadId: nova.threadId }] };
const [plan, notes] = ["plan", "notes"].map((name) => `<attached-file path="C:\\docs\\${name}.pdf" name="${name}.pdf" size="10" type="application/pdf" />`);

let close: (() => Promise<void>) | null = null;

afterEach(async () => {
  await close?.();
  document.body.innerHTML = "";
  localStorage.clear();
  sessionStorage.clear();
  vi.resetModules();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(first: Bot, phone = false) {
  const { ChatView } = await import("./ChatView");
  const { StoreProvider } = await import("@/state/store");
  const { I18nProvider } = await import("@/lib/i18n");
  const edits: string[] = [];
  const pending: ((status: number) => void)[] = [];
  const media = (query: string) => ({ matches: phone && query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  vi.stubGlobal("matchMedia", media);
  vi.spyOn(document.defaultView!, "matchMedia").mockImplementation(media);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [nova, piper], groups: [], computerControl: {} });
    if (!url.endsWith("/edit")) return new Response("{}", { status: 404 });
    edits.push(`${url.split("/").at(-2)}: ${JSON.parse(String(init?.body)).text}`);
    return Response.json({ queued: url.includes("/queue-") }, { status: await new Promise<number>((resolve) => { pending.push(resolve); }) });
  }));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = async (bot: Bot | "group", forum = false) => {
    await act(async () => root.render(
      createElement(I18nProvider, null, createElement(StoreProvider, null,
        createElement(Activity, { mode: forum ? "hidden" : "visible", children: bot === "group" ? createElement("p") : createElement(ChatView, { bot }) }))),
    ));
    // a browser takes the cursor out of what it hides
    if (forum) (document.activeElement as HTMLElement).blur();
  };
  await show(first);
  await act(async () => {
    FakeEventSource.last?.onopen?.();
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "e:1" }), lastEventId: "e:1" });
  });
  const source = FakeEventSource.last;
  const other = close;
  close = async () => {
    close = null;
    await act(async () => root.unmount());
    host.remove();
    await other?.();
  };
  const editor = (id: string) => host.querySelector<HTMLTextAreaElement>(`[data-mid="${id}"] textarea`);
  const button = (id: string, name: string) => [...host.querySelectorAll<HTMLElement>(`[data-mid="${id}"] button`)].find((each) => each.textContent === name || each.getAttribute("aria-label") === name)!;
  return {
    host, edits, show, editor, button,
    box: () => host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!,
    words: () => [...host.querySelectorAll<HTMLTextAreaElement>("[data-mid] textarea")].map((field) => field.value),
    files: (id: string) => [...host.querySelectorAll<HTMLElement>(`[data-mid="${id}"] button[aria-label="Remove file"]`)],
    correct: async (id: string, words: string) => {
      await press(button(id, "Edit message"));
      await type(editor(id)!, words);
    },
    relink: async () => {
      const dead = FakeEventSource.last!;
      await act(async () => dead.onerror!());
      await vi.waitFor(() => expect(FakeEventSource.last).not.toBe(dead), { timeout: 3000 });
      await act(async () => FakeEventSource.last!.onopen!());
    },
    settle: (status = 202) => act(async () => pending.shift()!(status)),
    emit: (frame: object) => act(async () => source?.onmessage?.({ data: JSON.stringify(frame), lastEventId: "e:2" })),
  };
}

/** Another window of the same Wink: its own memory, the same storage. */
async function openAnother(bot: Bot) {
  vi.resetModules();
  return open(bot);
}

async function reload(bot: Bot) {
  await close!();
  return openAnother(bot);
}

const press = (element: HTMLElement) => act(async () => {
  element.focus();
  element.click();
});
const type = (field: HTMLTextAreaElement, words: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, words);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (field: HTMLElement, name: string) => act(async () => {
  field.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});

describe("a correction in progress", () => {
  it.each(["another bot", "a group", "the Forum"])("keeps its words through a visit to %s", async (place) => {
    const ui = await open(nova);
    await ui.correct("q2", "half a correction");
    if (place === "the Forum") await ui.show(nova, true);
    else await ui.show(place === "a group" ? "group" : piper);
    await ui.show(nova);
    expect(ui.words()).toEqual(["half a correction"]);
    expect(document.activeElement).not.toBe(ui.editor("q2"));
  });

  it("keeps them through a reload", async () => {
    await (await open(nova)).correct("q2", "half a correction");
    const ui = await reload(nova);
    expect(ui.editor("q2")?.value).toBe("half a correction");
    expect(document.activeElement).not.toBe(ui.editor("q2"));
  });

  it("keeps a pasted part marked through a reload", async () => {
    const before = await open(nova);
    await press(before.button("q2", "Edit message"));
    await act(async () => before.editor("q2")!.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "their page" } })));
    await type(before.editor("q2")!, "second question their page");
    const ui = await reload(nova);
    await press(ui.button("q2", "Send"));
    const [, asked] = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/edit"))!;
    expect(JSON.parse(String(asked?.body))).toEqual({ text: "second question their page", pasted: [[16, 26]] });
  });

  it("leaves a phone's keyboard down when the person comes back to it", async () => {
    const ui = await open(nova, true);
    await ui.correct("q2", "half a correction");
    await ui.show(piper);
    await ui.show(nova);
    expect(ui.words()).toEqual(["half a correction"]);
    expect(document.activeElement).toBe(document.body);
  });

  it("gives way to the next one, or to another PC's version, while nobody has typed in it", async () => {
    const ui = await open(nova);
    await press(ui.button("q1", "Edit message"));
    await press(ui.button("q2", "Edit message"));
    expect(ui.words()).toEqual(["second question"]);
    await ui.show(editedElsewhere);
    expect(ui.words()).toEqual([]);
  });

  it("is one per chat and message, and never the box's draft", async () => {
    const ui = await open(nova);
    await type(ui.box(), "Nova's next message");
    await ui.correct("q1", "first, better");
    await ui.correct("q2", "second, better");
    expect(ui.words()).toEqual(["first, better", "second, better"]);
    await ui.show(piper);
    await ui.correct("p1", "for Piper, better");
    expect(ui.words()).toEqual(["for Piper, better"]);
    expect(ui.box().value).toBe("");
    await ui.show(nova);
    expect(ui.words()).toEqual(["first, better", "second, better"]);
    expect(ui.box().value).toBe("Nova's next message");
  });

  it("keeps the files it was left with, whatever another PC took off", async () => {
    const sent = said("q1", null, `compare these\n\n${plan}\n\n${notes}`);
    const ui = await open(chat("nova", [sent]));
    await press(ui.button("q1", "Edit message"));
    await press(ui.files("q1").at(-1)!);
    expect(ui.files("q1")).toHaveLength(1);
    await ui.show(piper);
    await ui.show(chat("nova", [sent, said("q1b", null, `compare these\n\n${notes}`)]));
    await press(ui.button("q1b", "Send"));
    expect(ui.edits).toEqual([`q1b: compare these\n\n${plan}`]);
  });

  it("keeps the same file twice over another PC's version that has it once", async () => {
    const sent = said("q1", null, ["compare these", plan, plan, notes].join("\n\n"));
    const ui = await open(chat("nova", [sent]));
    await press(ui.button("q1", "Edit message"));
    await press(ui.files("q1").at(-1)!);
    await ui.show(chat("nova", [sent, said("q1b", null, ["compare these", plan, notes].join("\n\n"))]));
    await press(ui.button("q1b", "Send"));
    expect(ui.edits).toEqual([["q1b: compare these", plan, plan].join("\n\n")]);
  });

  it("keeps a pasted text marked as one over another PC's version without it", async () => {
    const pasted = '<pasted-text index="1" encoding="xml">\nBook &amp; train\n</pasted-text>';
    const sent = said("q1", null, `read this\n\n${pasted}`);
    const ui = await open(chat("nova", [sent]));
    await ui.correct("q1", "check this\n\nBook & train");
    await ui.show(chat("nova", [sent, said("q1b", null, "read nothing")]));
    await press(ui.button("q1b", "Send"));
    expect(ui.edits).toEqual([`q1b: check this\n\n${pasted}`]);
  });

  it.each(["Escape", "Cancel"])("is gone for good after %s", async (way) => {
    const ui = await open(nova);
    await ui.correct("q2", "half a correction");
    if (way === "Escape") await key(ui.editor("q2")!, way);
    else await press(ui.button("q2", way));
    await ui.show(piper);
    await ui.show(nova);
    expect(ui.words()).toEqual([]);
    expect((await reload(nova)).words()).toEqual([]);
  });

  it.each([[202, []], [500, ["a better question"]]])("answered with %i while the person is in a group leaves %j", async (status, left) => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await ui.show("group");
    await ui.settle(status);
    await ui.show(nova);
    expect(ui.edits).toEqual(["q2: a better question"]);
    expect(ui.words()).toEqual(left);
  });

  it("goes out after the previous correction is answered, once per line", async () => {
    const ui = await open(nova);
    await ui.correct("q1", "first, better");
    await ui.correct("q2", "second, better");
    await press(ui.button("q1", "Send"));
    await press(ui.button("q1", "Send"));
    await press(ui.button("q2", "Send"));
    expect(ui.edits).toEqual(["q1: first, better"]);
    await ui.settle(409);
    expect(ui.edits).toEqual(["q1: first, better", "q2: second, better"]);
    expect(ui.words()).toEqual(["first, better", "second, better"]);
    await ui.settle();
    expect(ui.words()).toEqual(["first, better"]);
  });

  it.each(["a better question", "better still"])("goes out again once the link it went out on was lost: %s", async (words) => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await ui.relink();
    await type(ui.editor("q2")!, words);
    await press(ui.button("q2", "Send"));
    expect(ui.edits).toEqual(["q2: a better question", `q2: ${words}`]);
    await ui.settle(500);
    await press(ui.button("q2", "Send"));
    expect(ui.edits).toHaveLength(2);
    await ui.settle();
    expect(ui.words()).toEqual([]);
  });

  it("closes on the late answer when nothing went out since the link was lost", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await act(async () => FakeEventSource.last!.onerror!());
    await ui.settle();
    expect(ui.words()).toEqual([]);
  });

  it("keeps an interrupted correction until the new link shows it was taken", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await ui.relink();
    await ui.settle();
    expect(ui.words()).toEqual(["a better question"]);
    await ui.show(taken);
    expect(ui.words()).toEqual([]);
    expect(ui.edits).toEqual(["q2: a better question"]);
  });

  it("of a waiting line leaves the newer words of another window when its own answer is late", async () => {
    const ui = await open(nova);
    await ui.emit(waits);
    await ui.correct("queue-1", "our words");
    await press(ui.button("queue-1", "Send"));
    await ui.emit({ ...waits, queued: [{ ...line, text: "our words" }] });
    await ui.emit({ ...waits, queued: [{ ...line, text: "words of the other window" }] });
    await ui.settle();
    expect(ui.words()).toEqual([]);
    expect(ui.host.querySelector('[data-mid="queue-1"]')!.textContent).toContain("words of the other window");
  });

  it("is not closed by the answer to one given up before", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await press(ui.button("q2", "Cancel"));
    await ui.correct("q2", "better still");
    await press(ui.button("q2", "Send"));
    expect(ui.edits).toEqual(["q2: a better question"]);
    await ui.settle();
    expect(ui.edits).toEqual(["q2: a better question", "q2: better still"]);
    await ui.show(taken);
    await ui.settle(409);
    expect((await reload(taken)).words()).toEqual(["better still"]);
  });

  it("is asked for once when the same words go out again after a Cancel", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await press(ui.button("q2", "Cancel"));
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    expect(ui.edits).toEqual(["q2: a better question"]);
    await ui.settle();
    expect(ui.words()).toEqual([]);
  });

  it.each(["given up", "taken", "refused"])("keeps the words typed on in another window when the one here is %s", async (end) => {
    const here = await open(nova);
    await here.correct("q2", "a better question");
    if (end !== "given up") await press(here.button("q2", "Send"));
    const there = await openAnother(nova);
    await type(there.editor("q2")!, "better still");
    if (end === "given up") await press(here.button("q2", "Cancel"));
    else await here.settle(end === "taken" ? 202 : 409);
    expect((await reload(end === "taken" ? taken : nova)).words()).toEqual(["better still"]);
  });

  it("keeps them when nobody had typed here yet", async () => {
    const here = await open(nova);
    await press(here.button("q2", "Edit message"));
    await (await openAnother(nova)).correct("q2", "better still");
    await press(here.button("q2", "Cancel"));
    expect((await reload(nova)).words()).toEqual(["better still"]);
  });

  it("keeps what was typed in both windows, one behind the other", async () => {
    const here = await open(nova);
    await here.correct("q2", "typed here");
    const there = await openAnother(nova);
    await type(there.editor("q2")!, "typed there");
    await type(here.editor("q2")!, "typed here again");
    const ui = await reload(nova);
    expect(ui.words()).toEqual(["typed here again"]);
    await press(ui.button("q2", "Cancel"));
    expect(ui.words()).toEqual(["typed there"]);
    await press(ui.button("q2", "Cancel"));
    expect((await reload(nova)).words()).toEqual([]);
  });

  it("does not come back when the window reloads before the PC has answered", async () => {
    const before = await open(nova);
    await before.correct("q2", "a better question");
    await press(before.button("q2", "Send"));
    const ui = await reload(taken);
    expect(ui.words()).toEqual([]);
    await ui.show(nova);
    expect(ui.words()).toEqual([]);
  });

  it("stays with the words typed into it after it went out", async () => {
    const ui = await open(nova, true);
    await ui.correct("q2", "a better question");
    await press(ui.button("q2", "Send"));
    await type(ui.editor("q2")!, "a better question, and one more");
    await ui.show(taken);
    await ui.settle();
    expect(ui.editor("q2b")?.value).toBe("a better question, and one more");
  });

  it("goes on over the version another PC made meanwhile, and replaces that one", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "my better question");
    await ui.show(editedElsewhere);
    expect(ui.editor("q2b")?.value).toBe("my better question");
    expect(document.activeElement).toBe(ui.editor("q2b"));
    await press(ui.button("q2b", "Send"));
    await ui.settle();
    expect(ui.edits).toEqual(["q2b: my better question"]);
    expect(ui.words()).toEqual([]);
  });

  it("waits with its version while the chat is rewound past it", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "half a correction");
    await ui.show(rewound);
    expect(ui.words()).toEqual([]);
    const search = document.body.appendChild(document.createElement("input"));
    search.focus();
    await ui.show(nova);
    expect(ui.editor("q2")?.value).toBe("half a correction");
    expect(document.activeElement).toBe(search);
  });

  it("opens with the cursor behind the last word, and keeps marked words marked over another PC's version", async () => {
    const ui = await open(nova);
    const marked = (id: string) => [ui.editor(id)!.selectionStart, ui.editor(id)!.selectionEnd];
    await press(ui.button("q2", "Edit message"));
    expect(marked("q2")).toEqual([15, 15]);
    await type(ui.editor("q2")!, "my better question");
    ui.editor("q2")!.setSelectionRange(3, 9);
    await ui.show(editedElsewhere);
    expect(marked("q2b")).toEqual([3, 9]);
  });

  it("takes the cursor back on ArrowUp in the empty box", async () => {
    const ui = await open(nova);
    await ui.correct("q2", "half a correction");
    await ui.show(piper);
    await ui.show(nova);
    ui.box().focus();
    await key(ui.box(), "ArrowUp");
    expect(ui.words()).toEqual(["half a correction"]);
    expect(document.activeElement).toBe(ui.editor("q2"));
  });
});

describe("the correction of a line that waits", () => {
  it.each([["queue id", { queueId: line.queueId }], ["send id", { sendId: line.sendId }]])("goes on in the row it lands in, known by its %s, after a reload", async (_name, landed) => {
    const before = await open(nova);
    await before.emit(waits);
    await before.correct(line.queueId, "a better third question");
    const ui = await reload(chat("nova", [...talk, { ...said("q3", "a2", line.text), ...landed }]));
    expect(ui.editor("q3")?.value).toBe("a better third question");
    await press(ui.button("q3", "Send"));
    expect(ui.edits).toEqual(["q3: a better third question"]);
  });

  it("goes to the box when the line is taken back while the person is with another bot", async () => {
    const ui = await open(nova);
    await ui.emit(waits);
    await ui.correct(line.queueId, "a better third question");
    await ui.show(piper);
    await ui.emit(takenBack);
    expect(ui.box().value).toBe("");
    await ui.show(nova);
    expect([ui.box().value, ui.words()]).toEqual(["a better third question", []]);
  });

  it.each(["typed", "only shown"])("stands in the box once when the window where it was %s hears of it first", async (first) => {
    const here = await open(nova);
    await here.emit(waits);
    await here.correct(line.queueId, "a better third question");
    const there = await openAnother(nova);
    await there.emit(waits);
    expect(there.words()).toEqual(["a better third question"]);
    for (const ui of first === "typed" ? [here, there] : [there, here]) await ui.emit(takenBack);
    expect([here.box().value, there.box().value]).toEqual(["a better third question", "a better third question"]);
  });

  it("gives back what was typed in both windows", async () => {
    const here = await open(nova);
    await here.emit(waits);
    await here.correct(line.queueId, "typed here");
    const there = await openAnother(nova);
    await there.emit(waits);
    await type(there.editor(line.queueId)!, "typed there");
    await type(here.editor(line.queueId)!, "typed here again");
    const ui = await reload(nova);
    await ui.emit(takenBack);
    expect(ui.box().value.split("\n\n").sort()).toEqual(["typed here again", "typed there"]);
  });
});
