// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { botDraftId, setDraft, storedDraft } from "@/lib/drafts";
import { StoreProvider, useStore, type Action } from "./store";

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

const kinds = {
  bot: {
    path: "/api/bots/b1", words: "description",
    write: (text: string): Action => ({ type: "updateBot", botId: "b1", patch: { description: text } }),
    rename: (name: string): Action => ({ type: "updateBot", botId: "b1", patch: { name } }),
    say: (text: string): Action => ({ type: "send", botId: "b1", text }),
    stop: { type: "interrupt", botId: "b1" } as Action,
    remove: { type: "deleteBot", botId: "b1" } as Action,
    draftId: "b1-thread",
  },
  group: {
    path: "/api/groups/g1", words: "bulletin",
    write: (text: string): Action => ({ type: "patchGroup", groupId: "g1", patch: { bulletin: text } }),
    rename: (name: string): Action => ({ type: "patchGroup", groupId: "g1", patch: { name } }),
    say: (text: string): Action => ({ type: "sendGroup", groupId: "g1", text }),
    stop: { type: "interruptGroup", groupId: "g1" } as Action,
    remove: { type: "deleteGroup", groupId: "g1" } as Action,
    draftId: "g1",
  },
};

let unmounts: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const unmount of unmounts.reverse()) await unmount();
  unmounts = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

type Answer = (saved: () => Response, signal: AbortSignal) => Response | Promise<Response>;

const freshPC = () => ({
  bot: { id: "b1", threadId: "b1-thread", name: "Before", description: "Old", modelSelection: { instanceId: "claude", model: "zero" }, messages: [] },
  group: { id: "g1", threadId: "g1-thread", name: "Before", bulletin: "Old", memberIds: [], messages: [] },
});
const openTask: Record<keyof typeof kinds, Action> = {
  bot: { type: "switchTask", botId: "b1", threadId: "second-task" },
  group: { type: "switchGroupTask", groupId: "g1", threadId: "second-task" },
};

async function mount(kind: keyof typeof kinds, answer: Answer, take: Answer = (taken) => taken(), pc = freshPC()) {
  vi.useRealTimers();
  vi.stubGlobal("location", new URL("https://phone.example/"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  const sent: (object | string)[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).startsWith("/api/bots?messages=")) return Response.json({ bots: [pc.bot], groups: [pc.group], computerControl: {} });
    if (String(url) === `${kinds[kind].path}/messages`) {
      sent.push(JSON.parse(String(init!.body)).text);
      return take(() => Response.json({ ok: true }), init!.signal!);
    }
    if (String(url) === `${kinds[kind].path}/tasks/second-task`) return Response.json({ [kind]: { ...pc[kind], threadId: "second-task" } });
    if (String(url).endsWith("/edit")) {
      sent.push({ edit: JSON.parse(String(init!.body)).text });
      return take(() => Response.json({ ok: true }), init!.signal!);
    }
    if (String(url) === "/api/bots/b1/queue/q1") {
      sent.push("take back");
      return take(() => Response.json({ cancelled: true }), init!.signal!);
    }
    if (init?.method === "DELETE") return Response.json({ ok: true, cancelled: true });
    if (String(url) === `${kinds[kind].path}/interrupt`) return Response.json(kind === "group" ? { ok: true } : { ok: true, stopped: true });
    if (String(url) !== kinds[kind].path || init?.method !== "PATCH") return Response.json({ error: "not in this test" }, { status: 404 });
    const body = JSON.parse(String(init.body));
    sent.push(body);
    return answer(() => {
      Object.assign(pc[kind], body);
      return Response.json({ [kind]: pc[kind] });
    }, init.signal!);
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmounts.push(() => act(async () => root.unmount()));
  await act(async () => {
    FakeEventSource.last!.onopen!();
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await soon(() => expect(store.state.hydrated).toBe(true));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  return {
    pc,
    sent,
    row: () => (kind === "bot" ? store.state.bots[0]! : store.state.groups[0]!),
    error: () => store.state.error,
    dispatch: (action: Action) => act(async () => store.dispatch(action)),
    frame: (frame: object) => act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" })),
    wake: () => act(async () => void window.dispatchEvent(new Event("online"))),
    /** The stream dies while the browser still says online; its own retry opens the next one. */
    streamBack: async () => {
      const dead = FakeEventSource.last!;
      await act(async () => dead.onerror!());
      await soon(() => expect(FakeEventSource.last).not.toBe(dead));
      await act(async () => FakeEventSource.last!.onopen!());
    },
    linkBack: () => act(async () => FakeEventSource.last!.onopen!()),
    /** The stream says that it cannot go on where it was, so the whole list is read again. */
    readAgain: () => act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c2" }), lastEventId: "" })),
  };
}

const sleep = () => act(async () => void window.dispatchEvent(new Event("offline")));
const pick = (model: string): Action => ({ type: "setModel", botId: "b1", selection: { instanceId: "claude", model } });
const picked = (model: string) => ({ modelSelection: { instanceId: "claude", model } });
/** Every request waits until `next` answers the oldest open one. */
function held() {
  const open: (() => void)[] = [];
  const hold: Answer = (saved) => new Promise((resolve) => open.push(() => resolve(saved())));
  return { hold, next: () => act(async () => open.shift()!()) };
}
/** Long enough for a busy PC, where a save's 400 ms take seconds. */
const soon = (check: () => void) => vi.waitFor(check, { timeout: 10_000 });
const never = (signal?: AbortSignal) => new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));

describe("a save the lost link left without an answer", () => {
  it.each([
    ["bot", "answer", "Old"],
    ["bot", "end of its answer", "First"],
    ["group", "answer", "Old"],
    ["group", "end of its answer", "First"],
  ] as const)("lets the next change of a %s go once the phone is awake (no %s)", async (kind, missing, kept) => {
    const { write, rename, words } = kinds[kind];
    const ui = await mount(kind, (saved, signal) => {
      if (ui.sent.length > 1) return saved();
      if (missing === "answer") return never(signal);
      saved();
      return new Response(new ReadableStream({ pull: () => never(signal) }));
    });
    await ui.dispatch(write("First"));
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }]));
    await sleep();
    await ui.dispatch(rename("After"));
    await ui.wake();
    await ui.linkBack();
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }, { name: "After" }]));
    await soon(() => expect(ui.row()).toMatchObject({ name: "After", [words]: kept }));
    // a save that landed is no failed one, only its answer was lost
    expect(ui.error()).toBe(missing === "answer" ? "Can't reach Wink. Check your connection." : null);
  });

  it.each(["bot", "group"] as const)("a change of a %s sent since the wake keeps its request", async (kind) => {
    const { write, words } = kinds[kind];
    let arrive!: () => void;
    const ui = await mount(kind, (saved, signal) => Promise.race([never(signal), new Promise<Response>((resolve) => (arrive = () => resolve(saved())))]));
    await sleep();
    await ui.wake();
    await ui.dispatch(write("First"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.linkBack();
    await act(async () => arrive());
    expect(ui.error()).toBeNull();
    expect(ui.row()).toMatchObject({ [words]: "First" });
    expect(ui.sent).toHaveLength(1);
  });

  it.each(["bot", "group"] as const)("lets the next change of a %s go once the stream is back by itself", async (kind) => {
    const { write, rename, words } = kinds[kind];
    const ui = await mount(kind, (saved, signal) => (ui.sent.length > 1 ? saved() : never(signal)));
    await ui.dispatch(write("First"));
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }]));
    await ui.streamBack();
    await ui.dispatch(rename("After"));
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }, { name: "After" }]));
    await soon(() => expect(ui.row()).toMatchObject({ name: "After", [words]: "Old" }));
  });

  it("keeps the model the PC reported when the reply to the pick is cut", async () => {
    const ui = await mount("bot", (_saved, signal) => never(signal));
    await ui.dispatch(pick("first"));
    await ui.frame({ kind: "bot", bot: { ...ui.pc.bot, ...picked("first") } });
    await ui.streamBack();
    expect(ui.row()).toMatchObject(picked("first"));
  });

  it("lets a bot's next line and model go", async () => {
    const ui = await mount("bot", (saved, signal) => (ui.sent.length > 1 ? saved() : never(signal)));
    await ui.dispatch(pick("first"));
    await ui.streamBack();
    await ui.dispatch(pick("second"));
    await ui.dispatch(kinds.bot.say("Hello"));
    await soon(() => expect(ui.sent.slice(1)).toEqual([picked("second"), "Hello"]));
  });
});

describe("the late answer of a change", () => {
  it.each(["bot", "group"] as const)("leaves the task a %s has open since", async (kind) => {
    const { write, rename, words } = kinds[kind];
    const answers: (() => void)[] = [];
    const ui = await mount(kind, (saved) => {
      const answer = saved();
      return new Promise((resolve) => answers.push(() => resolve(answer)));
    });
    await ui.dispatch(rename("After"));
    await soon(() => expect(answers).toHaveLength(1));
    await ui.dispatch(write("First"));
    await ui.frame({ kind, [kind]: { ...ui.row(), messages: undefined, threadId: "second-task" } });
    expect(ui.row().threadId).toBe("second-task");
    await act(async () => answers[0]!());
    expect(ui.row()).toMatchObject({ threadId: "second-task", name: "After", [words]: "First" });
    await soon(() => expect(answers).toHaveLength(2));
    await act(async () => answers[1]!());
    expect(ui.row()).toMatchObject({ threadId: "second-task", name: "After", [words]: "First" });
  });
});

describe("a line sent while a change made before it is on its way", () => {
  it.each(["bot", "group"] as const)("starts a kept %s line's POST within dispatch on a free lane", async (kind) => {
    const ui = await mount(kind, (saved) => saved());
    const sent = ui.dispatch({ ...kinds[kind].say("Hello"), sendId: "first", keep: { draftId: kinds[kind].draftId, text: "Hello" } } as Action);
    expect(ui.sent).toEqual(["Hello"]);
    await sent;
  });

  it.each(["bot", "group"] as const)("reaches a %s after that change and before a later one", async (kind) => {
    const { write, rename, say, words } = kinds[kind];
    const answers: (() => void)[] = [];
    const ui = await mount(kind, (saved) => new Promise((resolve) => answers.push(() => resolve(saved()))));
    await ui.dispatch(write("First"));
    await soon(() => expect(answers).toHaveLength(1));
    await ui.dispatch(write("Second"));
    await ui.dispatch(say("Hello"));
    await ui.dispatch(rename("After"));
    await act(async () => answers[0]!());
    await soon(() => expect(answers).toHaveLength(2));
    expect(ui.sent).toEqual([{ [words]: "First" }, { [words]: "Second" }]);
    await act(async () => answers[1]!());
    await soon(() => expect(answers).toHaveLength(3));
    expect(ui.sent.slice(2)).toEqual(expect.arrayContaining(["Hello", { name: "After" }]));
  });

  it.each(["bot", "group"] as const)("reaches a %s at once when no change is on its way", async (kind) => {
    const ui = await mount(kind, (saved) => saved());
    await ui.dispatch(kinds[kind].rename("After"));
    await soon(() => expect(ui.row().name).toBe("After"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch(kinds[kind].say("Hello"));
    expect(ui.sent).toEqual([{ name: "After" }, "Hello"]);
  });

  it("sends a bot's fresh change at once and goes out behind it", async () => {
    const ui = await mount("bot", (saved) => saved());
    await ui.dispatch(kinds.bot.write("First"));
    await ui.dispatch(kinds.bot.say("Hello"));
    await vi.waitFor(() => expect(ui.sent).toEqual([{ description: "First" }, "Hello"]), { timeout: 100 });
  });

  it.each(["bot", "group"] as const)("waits with the others when the link to a %s is lost first", async (kind) => {
    const { write, say, words } = kinds[kind];
    const ui = await mount(kind, (saved, signal) => (ui.sent.length > 1 ? saved() : never(signal)));
    await ui.dispatch(write("First"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    const line = say("Hello");
    const onEnded = vi.fn();
    await ui.dispatch({ ...line, sendId: "s1", keep: { draftId: kind === "bot" ? "b1-thread" : "g1", text: "Hello", onEnded } } as Action);
    await ui.streamBack();
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }, "Hello"]));
  });
});

describe("what a person makes one after the other", () => {
  const bot = kinds.bot;
  const group = kinds.group;
  it("keeps the last words when the earlier line finishes in the middle of typing", async () => {
    const lines = held();
    const ui = await mount("bot", (saved) => saved(), lines.hold);
    await ui.dispatch({ ...bot.say("First"), sendId: "s1", keep: { draftId: bot.draftId, text: "First" } } as Action);
    await ui.dispatch(bot.write("Half"));
    await lines.next();
    await ui.dispatch(bot.write("Whole"));
    await ui.dispatch(pick("next"));
    expect(ui.sent).toEqual(["First", { description: "Whole" }, picked("next")]);
  });

  it.each<[string, "bot" | "group", [Action, object | string][]]>([
    ["group's changes and lines", "group", [[group.write("One"), { bulletin: "One" }], [group.write("Two"), { bulletin: "Two" }], [group.say("Hello"), "Hello"], [group.write("Three"), { bulletin: "Three" }]]],
    ["bot's settings and lines", "bot", [[bot.write("One"), { description: "One" }], [bot.say("Hello"), "Hello"], [bot.write("Two"), { description: "Two" }], [bot.say("Again"), "Again"]]],
    ["bot's models and lines", "bot", [[pick("one"), picked("one")], [bot.say("Hello"), "Hello"], [pick("two"), picked("two")], [bot.say("Again"), "Again"]]],
    ["bot's settings and models", "bot", [[bot.write("One"), { description: "One" }], [pick("one"), picked("one")], [bot.say("Hello"), "Hello"], [bot.write("Two"), { description: "Two" }]]],
    ["bot's change made while a line is on its way", "bot", [[bot.say("Hello"), "Hello"], [bot.write("One"), { description: "One" }]]],
    ["bot's model picked while a line is on its way", "bot", [[bot.say("Hello"), "Hello"], [pick("one"), picked("one")]]],
    ["group's change made while a line is on its way", "group", [[group.say("Hello"), "Hello"], [group.write("One"), { bulletin: "One" }]]],
  ])("reaches the PC in that order, each once the one before it is taken: a %s", async (_name, kind, steps) => {
    const { hold, next } = held();
    const ui = await mount(kind, hold, hold);
    for (const [action] of steps) await ui.dispatch(action);
    for (const at of steps.keys()) {
      await soon(() => expect(ui.sent.length).toBeGreaterThan(at));
      await act(async () => vi.advanceTimersByTime(1000));
      expect(ui.sent).toEqual(steps.slice(0, at + 1).map(([, sent]) => sent));
      await next();
    }
  });

  it.each([["bot", 1], ["group", 2]] as const)("lets the lines to a %s go side by side, and the next change after %i of them", async (kind, starts) => {
    const { write, say, words } = kinds[kind];
    const { hold, next } = held();
    const ui = await mount(kind, hold, hold);
    for (const action of [write("One"), say("Hello"), say("Again"), write("Two")]) await ui.dispatch(action);
    await soon(() => expect(ui.sent).toEqual([{ [words]: "One" }]));
    await next();
    await soon(() => expect(ui.sent.slice(1)).toEqual(["Hello", "Again"]));
    for (let answered = 0; answered < starts; answered += 1) {
      await act(async () => vi.advanceTimersByTime(1000));
      expect(ui.sent).toHaveLength(3);
      await next();
    }
    await soon(() => expect(ui.sent.slice(3)).toEqual([{ [words]: "Two" }]));
  });

  it("does not hold a bot's change behind a line its running turn has not read yet", async () => {
    const { hold } = held();
    const ui = await mount("bot", (saved) => saved(), hold);
    await ui.frame({ kind: "bot", bot: { ...ui.row(), busy: true } });
    await ui.dispatch(kinds.bot.say("Hello"));
    await ui.dispatch(pick("one"));
    await soon(() => expect(ui.sent).toEqual(["Hello", picked("one")]));
  });

  it.each([["bot", true], ["bot", false], ["group", true], ["group", false]] as const)("checks whether the %s is still working when the line behind a save leaves (running: %s)", async (kind, running) => {
    const saves = held();
    const lines = held();
    const { rename, say, draftId } = kinds[kind];
    const ui = await mount(kind, saves.hold, lines.hold);
    const working = (busy: boolean) => ui.frame({ kind, [kind]: { ...ui.row(), busy, busyBotId: busy ? "b1" : null } });
    await working(true);
    await ui.dispatch(rename("First"));
    await ui.dispatch({ ...say("Hello"), joiningBotId: "b1", sendId: "s1", keep: { draftId, text: "Hello" } } as Action);
    await ui.dispatch(rename("After"));
    if (!running) await working(false);
    await saves.next();
    await act(async () => vi.advanceTimersByTime(1000));
    if (!running) {
      expect(ui.sent).toEqual([{ name: "First" }, "Hello"]);
      await lines.next();
    }
    expect(ui.sent).toEqual([{ name: "First" }, "Hello", { name: "After" }]);
  });

  it("a different member starting a reply while the line waits does not let a change pass it", async () => {
    const saves = held();
    const lines = held();
    const ui = await mount("group", saves.hold, lines.hold);
    const working = (busyBotId: string) => ui.frame({ kind: "group", group: { ...ui.row(), busyBotId } });
    await working("b1");
    await ui.dispatch(group.rename("First"));
    await ui.dispatch({ type: "sendGroup", groupId: "g1", text: "Hello", joiningBotId: "b1" });
    await ui.dispatch(group.rename("After"));
    await working("b2");
    await saves.next();
    expect(ui.sent).toEqual([{ name: "First" }, "Hello"]);
    await lines.next();
    expect(ui.sent).toEqual([{ name: "First" }, "Hello", { name: "After" }]);
  });

  it.each(["bot", "group"] as const)("keeps its order when the link to a %s is lost in the middle", async (kind) => {
    const { write, say, words, draftId } = kinds[kind];
    const ui = await mount(kind, (saved, signal) => (ui.sent.length > 1 ? saved() : never(signal)));
    await ui.dispatch(write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch({ ...say("Hello"), sendId: "s1", keep: { draftId, text: "Hello", onEnded: vi.fn() } } as Action);
    await ui.dispatch(write("Two"));
    await ui.streamBack();
    await soon(() => expect(ui.sent).toEqual([{ [words]: "One" }, "Hello", { [words]: "Two" }]));
  });

  it.each(["bot", "group"] as const)("does not hold a change of a %s behind a line the lost link left without an answer", async (kind) => {
    const { write, say, words } = kinds[kind];
    const ui = await mount(kind, (saved) => saved(), (_taken, signal) => never(signal));
    await ui.dispatch(say("Hello"));
    await ui.dispatch(write("One"));
    await ui.streamBack();
    await soon(() => expect(ui.sent).toEqual(["Hello", { [words]: "One" }]));
  });
});

describe("a change that waits behind a line without an answer", () => {
  it.each(["bot", "group"] as const)("lets a change of a %s go on a confirmed Stop even if Send never answers", async (kind) => {
    const { say, rename, stop, draftId } = kinds[kind];
    const ui = await mount(kind, (saved) => saved(), (taken, signal) => ui.sent.length === 1 ? never(signal) : taken());
    await ui.dispatch({ ...say("First"), sendId: "s1", keep: { draftId, text: "First" } } as Action);
    if (kind === "bot") await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Corrected" });
    await ui.dispatch(rename("After"));
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual(["First"]);
    await ui.dispatch(stop);
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual(["First", { name: "After" }]);
  });

  it("takes a line back immediately, past a slow pick", async () => {
    const saves = held();
    const ui = await mount("bot", saves.hold, held().hold);
    await ui.dispatch(pick("one"));
    await ui.dispatch({ type: "cancelQueued", botId: "b1", threadId: "b1-thread", queueId: "q1" });
    await ui.dispatch(kinds.bot.say("Later"));
    expect(ui.sent).toEqual([picked("one"), "take back"]);
    await saves.next();
    expect(ui.sent).toEqual([picked("one"), "take back", "Later"]);
  });

  const shown = (row: { name: string; modelSelection?: { model: string }; pendingModelSelection?: { model: string } | null }) => [row.name, (row.pendingModelSelection ?? row.modelSelection)?.model];
  it.each(["bot", "group"] as const)("stays on the screen when a %s opens another chat, tells something else or is read again", async (kind) => {
    const ui = await mount(kind, (saved) => saved(), (_taken, signal) => never(signal));
    await ui.dispatch(kinds[kind].say("Hello"));
    await ui.dispatch(kinds[kind].rename("After"));
    if (kind === "bot") await ui.dispatch(pick("one"));
    const chosen = ["After", kind === "bot" ? "one" : undefined];
    await ui.dispatch(openTask[kind]);
    await soon(() => expect(ui.row().threadId).toBe("second-task"));
    expect(shown(ui.row())).toEqual(chosen);
    await ui.frame({ kind, [kind]: { ...ui.pc[kind], messages: undefined, threadId: "second-task", busy: true } });
    expect(shown(ui.row())).toEqual(chosen);
    await ui.readAgain();
    await soon(() => expect(ui.row().threadId).toBe(`${kind === "bot" ? "b1" : "g1"}-thread`));
    expect(shown(ui.row())).toEqual(chosen);
    expect(ui.sent).toEqual(["Hello"]);
  });
});

describe("a line that still waits behind a change", () => {
  it.each(["offline", "freeze"])("refuses an edit before the reconnecting notice appears on %s", async (event) => {
    const ui = await mount("bot", (saved) => saved());
    const settled = vi.fn();
    await act(async () => void (event === "freeze" ? document : window).dispatchEvent(new Event(event)));
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Correction", onSettled: settled });
    await ui.wake();
    await ui.linkBack();
    expect(ui.sent).toEqual([]);
    expect(settled).toHaveBeenCalledWith(expect.any(Error));
  });

  it.each(["Stop", "Cancel", "disconnect", "answer"])("holds one correction behind a rename until %s", async (end) => {
    const saves = held();
    const ui = await mount("bot", saves.hold);
    await ui.dispatch(kinds.bot.rename("Slow"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    const settled = vi.fn();
    for (const text of ["First", "Changed", "Changed"]) await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text, onSettled: settled });
    expect(ui.sent).toEqual([{ name: "Slow" }]);
    if (end === "Stop") await ui.dispatch(kinds.bot.stop);
    if (end === "Cancel") await ui.dispatch({ type: "cancelEdit", botId: "b1", messageId: "m1" });
    if (end === "disconnect") await ui.streamBack();
    await saves.next();
    expect(ui.sent).toEqual(end === "answer" ? [{ name: "Slow" }, { edit: "First" }] : [{ name: "Slow" }]);
    expect(settled).toHaveBeenCalled();
  });

  it("releases the next save and line when the link dies during a message edit", async () => {
    const ui = await mount("bot", (saved) => saved(), (taken, signal) => ui.sent.length === 1 ? never(signal) : taken());
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Corrected" });
    await ui.dispatch(pick("two"));
    await ui.dispatch(kinds.bot.say("After"));
    expect(ui.sent).toEqual([{ edit: "Corrected" }]);
    await ui.streamBack();
    await soon(() => expect(ui.sent).toEqual([{ edit: "Corrected" }, picked("two"), "After"]));
  });

  it("goes out before the edit of an older line made after it", async () => {
    const { hold, next } = held();
    const ui = await mount("bot", hold);
    await ui.dispatch(kinds.bot.write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch(kinds.bot.say("Yes"));
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Open the warehouse door" });
    await next();
    await soon(() => expect(ui.sent).toEqual([{ description: "One" }, "Yes", { edit: "Open the warehouse door" }]));
  });

  it("has its answer before that edit goes, and the edit before a line typed after it", async () => {
    const saves = held();
    const lines = held();
    const ui = await mount("bot", saves.hold, lines.hold);
    await ui.dispatch(kinds.bot.write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch(kinds.bot.say("Yes"));
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Open the warehouse door" });
    await ui.dispatch(kinds.bot.say("And the gate"));
    await ui.dispatch(pick("one"));
    await saves.next();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual([{ description: "One" }, "Yes"]);
    await lines.next();
    await soon(() => expect(ui.sent.slice(2)).toEqual([{ edit: "Open the warehouse door" }]));
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent.slice(3)).toEqual([]);
    await lines.next();
    await soon(() => expect(ui.sent.slice(3)).toEqual(["And the gate", picked("one")]));
  });

  it("has its answer before an edit made while it is on its way goes", async () => {
    const lines = held();
    const ui = await mount("bot", (saved) => saved(), lines.hold);
    await ui.dispatch(kinds.bot.say("Yes"));
    await soon(() => expect(ui.sent).toEqual(["Yes"]));
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Open the warehouse door" });
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual(["Yes"]);
    await lines.next();
    await soon(() => expect(ui.sent).toEqual(["Yes", { edit: "Open the warehouse door" }]));
    await lines.next();
  });

  it("does not hold an edit back while the running turn has not read it yet", async () => {
    const saves = held();
    const ui = await mount("bot", saves.hold, held().hold);
    await ui.frame({ kind: "bot", bot: { ...ui.row(), busy: true } });
    await ui.dispatch(kinds.bot.write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch(kinds.bot.say("Yes"));
    await ui.dispatch({ type: "editMessage", botId: "b1", messageId: "m1", text: "Open the south door" });
    await saves.next();
    await soon(() => expect(ui.sent).toEqual([{ description: "One" }, "Yes", { edit: "Open the south door" }]));
  });

  it("returns a stopped screenshot only to its box, preserving the separate composer", async () => {
    const { hold, next } = held();
    const ui = await mount("bot", saved => saved(), (_saved, signal) => hold(() => Response.json({ cancelled: true }), signal));
    const draft = botDraftId("b1", "b1-thread");
    setDraft(localStorage, draft, "mine");
    const onRejected = vi.fn();
    await ui.dispatch({ type: "send", botId: "b1", threadId: "b1-thread", text: "question with picture", sendId: "shot", point: true, onRejected });
    await soon(() => expect(ui.sent).toEqual(["question with picture"]));
    await ui.dispatch(kinds.bot.stop);
    await next();
    expect(onRejected).toHaveBeenCalledExactlyOnceWith(true);
    expect(storedDraft(draft)).toBe("mine");
  });

  it.each(["bot", "group"] as const)("never reaches a %s that was stopped, and its words come back at once", async (kind) => {
    const { write, say, stop, words, draftId } = kinds[kind];
    const { hold, next } = held();
    const ui = await mount(kind, hold);
    await ui.dispatch(write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    const back = vi.fn();
    await ui.dispatch({ ...say("Hello"), sendId: "s1", keep: { draftId, text: "Hello" }, onError: back, onRejected: back } as Action);
    await ui.dispatch(stop);
    await soon(() => expect(back).toHaveBeenCalledOnce());
    await next();
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual([{ [words]: "One" }]);
    expect(ui.error()).toBeNull();
  });

  it.each(["bot", "group"] as const)("never goes to a %s that was deleted", async (kind) => {
    const { write, say, remove, words } = kinds[kind];
    const { hold } = held();
    const ui = await mount(kind, hold);
    await ui.dispatch(write("One"));
    await soon(() => expect(ui.sent).toHaveLength(1));
    await ui.dispatch(say("Hello"));
    await ui.dispatch(remove);
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual([{ [words]: "One" }]);
    expect(ui.error()).toBeNull();
  });
});

describe("what still waits when the page is reloaded", () => {
  const { bot, group } = kinds;
  const line = (kind: keyof typeof kinds): Action => ({ ...kinds[kind].say("Hello"), sendId: "s1", keep: { draftId: kinds[kind].draftId, text: "Hello" } } as Action);
  /** The page is gone with its open requests; the next one finds the PC and what is stored. */
  const reload = (kind: keyof typeof kinds, dead: Awaited<ReturnType<typeof mount>>) => mount(kind, (saved) => saved(), undefined, dead.pc);

  it.each(["bot", "group"] as const)("keeps the newer words of a %s if the save before them failed before reload", async (kind) => {
    const { write, rename, words } = kinds[kind];
    let refuse!: () => void;
    const dead = await mount(kind, (_saved, signal) => dead.sent.length === 1
      ? new Promise((resolve) => { refuse = () => resolve(Response.json({ error: "Not saved" }, { status: 400 })); })
      : never(signal));
    await dead.dispatch(write("First"));
    await soon(() => expect(dead.sent).toHaveLength(1));
    await dead.dispatch(rename("After"));
    await dead.dispatch(write("Second"));
    await act(async () => refuse());
    await act(async () => vi.advanceTimersByTime(1000));
    expect(dead.sent).toHaveLength(2);
    const ui = await reload(kind, dead);
    await soon(() => expect(ui.pc[kind]).toMatchObject({ name: "After", [words]: "Second" }));
  });

  it.each(["bot", "group"] as const)("keeps the line for a %s if an earlier save answers after disconnect", async (kind) => {
    const saves = held();
    const ui = await mount(kind, saves.hold);
    await ui.dispatch(kinds[kind].rename("Before line"));
    await ui.dispatch(line(kind));
    expect(ui.sent).toEqual([{ name: "Before line" }]);
    await act(async () => FakeEventSource.last!.onerror!());
    await saves.next();
    expect(ui.sent).toEqual([{ name: "Before line" }]);
    await ui.wake();
    await ui.linkBack();
    await soon(() => expect(ui.sent).toEqual([{ name: "Before line" }, "Hello"]));
  });

  it("a group line still joining a running reply after reload releases the next change at departure", async () => {
    const pc = freshPC();
    Object.assign(pc.group, { memberIds: ["b1"], busyBotId: "b1" });
    const dead = await mount("group", held().hold, undefined, pc);
    await dead.dispatch(group.rename("First"));
    await dead.dispatch({ ...line("group"), joiningBotId: "b1" } as Action);
    await dead.dispatch(group.rename("After"));
    const ui = await mount("group", (saved) => saved(), held().hold, pc);
    await soon(() => expect(ui.sent).toContain("Hello"));
    expect(ui.sent).toEqual([{ name: "First" }, "Hello", { name: "After" }]);
  });

  it.each([false, true])("sends with the choice shown before another window changed it (reload: %s)", async (again) => {
    const pc = freshPC();
    const responder = { kind: "member", botId: "b1" };
    Object.assign(pc.group, { memberIds: ["b1"], defaultResponder: responder });
    const first = held();
    const ui = await mount("group", first.hold, undefined, pc);
    await ui.dispatch(group.rename("Working"));
    await ui.dispatch(line("group"));
    Object.assign(pc.group, { defaultResponder: { kind: "mentions" } });
    if (again) await reload("group", ui);
    else await first.next();
    const body = () => vi.mocked(fetch).mock.calls.find(([path]) => path === "/api/groups/g1/messages")?.[1]?.body;
    await soon(() => expect(body()).toBeDefined());
    expect(JSON.parse(String(body()))).toMatchObject({ text: "Hello", responder });
  });

  it.each(["bot", "group"] as const)("is saved by the next page: changes of a %s", async (kind) => {
    const { write, rename, words } = kinds[kind];
    const dead = await mount(kind, held().hold);
    await dead.dispatch(write("First"));
    await soon(() => expect(dead.sent).toHaveLength(1));
    await dead.dispatch(rename("After"));
    const ui = await reload(kind, dead);
    await soon(() => expect(Object.assign({}, ...ui.sent)).toEqual({ [words]: "First", name: "After" }));
    await soon(() => expect(ui.pc[kind]).toMatchObject({ [words]: "First", name: "After" }));
    expect(ui.row()).toMatchObject({ [words]: "First", name: "After" });
  });

  it.each<[string, "bot" | "group", [Action, object | string][]]>([
    ["group's changes and line", "group", [[group.write("One"), { bulletin: "One" }], [group.write("Two"), { bulletin: "Two" }], [line("group"), "Hello"], [group.write("Three"), { bulletin: "Three" }]]],
    ["bot's settings and line", "bot", [[bot.write("One"), { description: "One" }], [line("bot"), "Hello"], [bot.write("Two"), { description: "Two" }]]],
    ["bot's models and line", "bot", [[pick("one"), picked("one")], [pick("two"), picked("two")], [line("bot"), "Hello"], [pick("three"), picked("three")]]],
  ])("keeps the order it was made in: a %s", async (_name, kind, steps) => {
    const dead = await mount(kind, held().hold);
    for (const [action] of steps) await dead.dispatch(action);
    await soon(() => expect(dead.sent).toHaveLength(1));
    const ui = await reload(kind, dead);
    await soon(() => expect(ui.sent).toEqual(steps.map(([, sent]) => sent)));
  });

  it.each([["bot", false], ["bot", true], ["group", false], ["group", true]] as const)("keeps the last of two changes made in two chats of a %s, the first behind a line: %s", async (kind, behind) => {
    const { rename } = kinds[kind];
    const dead = await mount(kind, held().hold, (_taken, signal) => never(signal));
    if (behind) {
      await dead.dispatch(line(kind));
      await soon(() => expect(dead.sent).toEqual(["Hello"]));
    }
    await dead.dispatch(rename("First"));
    if (!behind) await soon(() => expect(dead.sent).toHaveLength(1));
    await dead.frame({ kind, [kind]: { ...dead.row(), messages: undefined, threadId: "second-task" } });
    await dead.dispatch(rename("Second"));
    dead.pc[kind].threadId = "second-task";
    const ui = await reload(kind, dead);
    await soon(() => expect(ui.sent.at(-1)).toMatchObject({ name: "Second" }));
    expect(ui.pc[kind].name).toBe("Second");
    expect(ui.row().name).toBe("Second");
    if (behind) expect(ui.sent[0]).toBe("Hello");
  });

  it.each([["bot", "first"], ["bot", "second"], ["group", "first"], ["group", "second"]] as const)("sends the line of a %s's second chat after a change made in its %s chat, which waits behind a line of the first", async (kind, chat) => {
    const { rename, say } = kinds[kind];
    const dead = await mount(kind, held().hold, (_taken, signal) => never(signal));
    await dead.dispatch(line(kind));
    await soon(() => expect(dead.sent).toEqual(["Hello"]));
    await dead.dispatch(rename("First"));
    await dead.frame({ kind, [kind]: { ...dead.row(), messages: undefined, threadId: "second-task" } });
    if (chat === "second") await dead.dispatch(rename("Second"));
    await dead.dispatch({ ...say("Again"), sendId: "s2", keep: { draftId: "second-task", text: "Again" } } as Action);
    dead.pc[kind].threadId = "second-task";
    const ui = await reload(kind, dead);
    await soon(() => expect(ui.sent).toContain("Again"));
    await soon(() => expect(ui.pc[kind].name).toBe(chat === "second" ? "Second" : "First"));
    expect([ui.sent[0], ui.sent.at(-1)]).toEqual(["Hello", "Again"]);
  });

  it.each([["bot", "refused"], ["bot", "taken back"], ["group", "refused"], ["group", "taken back"]] as const)("goes out in its order when the last line before a change of a %s was %s and the page is reloaded twice", async (kind, end) => {
    const { rename, say, draftId } = kinds[kind];
    const refuse: Answer = () => Response.json({ error: "Not now" }, { status: 400 });
    const first = await mount(kind, held().hold, refuse);
    if (end === "taken back") {
      await sleep();
      await first.dispatch(line(kind));
      await first.dispatch({ type: "cancelWaiting", threadId: first.row().threadId, sendId: "s1" });
      await first.wake();
      await first.linkBack();
    } else await first.dispatch(line(kind));
    await first.dispatch(rename("After"));
    await soon(() => expect(first.sent.at(-1)).toEqual({ name: "After" }));
    const second = await mount(kind, held().hold, undefined, first.pc);
    await soon(() => expect(second.sent).toEqual([{ name: "After" }]));
    await second.dispatch({ ...say("Again"), sendId: "s2", keep: { draftId, text: "Again" } } as Action);
    const ui = await reload(kind, second);
    await soon(() => expect(ui.sent).toEqual([{ name: "After" }, "Again"]));
  });

  it.each(["bot", "group"] as const)("never goes over what a %s was given since", async (kind) => {
    const { write, rename, words } = kinds[kind];
    const dead = await mount(kind, held().hold);
    await dead.dispatch(write("First"));
    await soon(() => expect(dead.sent).toHaveLength(1));
    await dead.dispatch(rename("After"));
    dead.pc[kind].name = "Newer";
    const ui = await reload(kind, dead);
    await soon(() => expect(ui.sent).toEqual([{ [words]: "First" }]));
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toHaveLength(1);
    expect(ui.row()).toMatchObject({ [words]: "First", name: "Newer" });
  });

  it("is kept once for a text typed without a pause", async () => {
    const kept = () => Object.values(JSON.parse(localStorage.getItem("omb-waiting-changes") ?? "{}"));
    const dead = await mount("bot", held().hold);
    for (const text of ["B", "Be", "Be kind"]) await dead.dispatch(bot.write(text));
    expect(kept()).toHaveLength(1);
    await soon(() => expect(dead.sent).toEqual([{ description: "Be kind" }]));
    for (const text of ["Be kind.", "Be kind. Be short"]) await dead.dispatch(bot.write(text));
    expect(kept()).toHaveLength(2);
    const ui = await reload("bot", dead);
    await soon(() => expect(ui.sent).toEqual([{ description: "Be kind. Be short" }]));
    await soon(() => expect(kept()).toEqual([]));
  });

  it.each(["bot", "group"] as const)("is not there any more once a %s has it", async (kind) => {
    const { rename } = kinds[kind];
    const saved = await mount(kind, (answer) => answer());
    await saved.dispatch(rename("After"));
    await soon(() => expect(saved.pc[kind].name).toBe("After"));
    saved.pc[kind].name = "Before";
    const ui = await reload(kind, saved);
    await act(async () => vi.advanceTimersByTime(1000));
    expect(ui.sent).toEqual([]);
  });
});
