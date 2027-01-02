// @vitest-environment happy-dom
import { act, createElement, startTransition, type ReactNode } from "react";
import { AskUserRecord } from "@/components/AskUserRecord";
import { OptionCard } from "@/components/OptionCard";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { askReadsAgain } from "@/lib/api-request";
import { canAnswerBotCard, pinnedQuestion } from "@/lib/open-question";
import { loadSidebarOrder } from "@/lib/sidebar-preferences";
import { StoreProvider, useStore, visibleMessages, type Bot, type Group, type Message } from "./store";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "b1",
  threadId: "t-bot",
  name: "Bot",
  title: "",
  description: "",
  notifications: false,
  unread: false,
  color: "green",
  busy: true,
  activity: "working",
  messages: [],
  modelSelection: { instanceId: "inst", model: "m" },
};
const group: Group = {
  id: "g1",
  threadId: "t-group",
  name: "Room",
  memberIds: ["b1"],
  busyBotId: "b1",
  defaultResponder: { kind: "everyone" },
  bulletin: "",
  unread: false,
  createdAt: 1,
  messages: [],
};

let store: ReturnType<typeof useStore>;
let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(
  threadPage: (threadId: string, init?: RequestInit) => Response | Promise<Response>,
  post: (init?: RequestInit) => Promise<Response> = async () => {
    throw new TypeError("Load failed");
  },
  bots: Bot[] = [bot],
  groups: Group[] = [group],
  cardPatch?: () => Promise<Response>,
  screen?: (current: Bot) => ReactNode,
) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots, groups, computerControl: {} });
    if (init?.method === "PATCH" && path.includes("/cards/") && cardPatch) return cardPatch();
    if (init?.method === "POST" && (path.endsWith("/messages") || path.endsWith("/respond"))) return post(init);
    const page = path.match(/^\/api\/threads\/([\w-]+)\/messages\?/);
    if (page) return threadPage(page[1]!, init);
    return Response.json({ error: "not in this test" }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Probe() {
    store = useStore();
    return store.state.bots[0] && screen ? screen(store.state.bots[0]) : null;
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
  await vi.waitFor(() => expect(store.state.bots).toHaveLength(1));
  return fetch;
}

const question = (id: string, at: number, parentId: string | null = null): Message => ({
  id, at, parentId, role: "bot", kind: "options",
  card: { title: "Question", subtitle: id, options: ["Yes", "No"], askUser: true, staysOpen: true },
});
const page = () => Response.json({ messages: [], hasMore: false });
const ok = async (_init?: RequestInit) => Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
const pick = (ask: Message, threadId = bot.threadId) => act(async () => {
  store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No", view: { threadId, messages: [ask] } });
});

it("does not send a stale question as ordinary text to a different task", async () => {
  const post = vi.fn(ok);
  const ask = question("previous", 1);
  const patch = vi.fn(async () => Response.json({ error: "no such card" }, { status: 404 }));
  // Keep the previous screen mounted while a task switch is rendering.
  const hold = new Promise<void>(() => {});
  await mount(page, post, [{ ...bot, threadId: "previous-task", messages: [ask, question("later", 2, ask.id)] }], [], patch, (current) => {
    if (current.threadId === bot.threadId) throw hold;
    return createElement(AskUserRecord, {
      message: ask, transcript: current.messages, askerName: current.name,
      onPick: (answer) => store.dispatch({
        type: "answerCard", botId: current.id, messageId: ask.id, answer,
        view: { threadId: current.threadId, messages: current.messages },
      }),
    });
  });
  await act(async () => startTransition(() => store.dispatch({ type: "botPatched", bot })));
  const choice = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === "No");
  expect(choice).toBeDefined();
  await act(async () => choice!.click());
  const sent = post.mock.calls.map(([init]) => JSON.parse(String(init?.body))).map(({ text, threadId, cardId }) => ({ text, threadId, cardId }));
  expect(sent).toEqual([]);
});

const decide = (button: "allow" | "always allow" | "deny", onError?: (message: string) => void) => store.dispatch({
  type: "decideRequest", threadId: bot.threadId, requestId: "r1", behavior: button === "deny" ? "deny" : "allow", onError,
  alwaysAllow: button === "always allow" ? { botId: bot.id, key: "Bash" } : undefined,
});
const answers = (post: { mock: { calls: [RequestInit?][] } }) => post.mock.calls.map(([init]) => JSON.parse(String(init?.body)).behavior);

it.each([
  ["always allow", "deny", "deny", 1],
  ["allow", "deny", "allow", 0],
  ["deny", "allow", "deny", 0],
  ["always allow", "always allow", "allow", 1],
  ["allow", "always allow", "allow", 1],
] as const)("answers an approval once when %s and then %s are clicked: %s, %i grant saved", async (first, then, sent, grants) => {
  const post = vi.fn(ok);
  const fetch = await mount(page, post);
  await act(async () => {
    decide(first);
    decide(then);
  });
  expect(answers(post)).toEqual([sent]);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(grants);
});

it.each([
  ["refused", "deny", ["allow", "deny"]],
  ["refused", "allow", ["allow"]],
  // the PC may have taken it
  ["lost", "deny", ["allow"]],
] as const)("when Allow is %s, %s clicked meanwhile sends %j", async (end, then, sent) => {
  const post = vi.fn(ok).mockImplementationOnce(async () => {
    if (end === "lost") throw new TypeError("Load failed");
    return Response.json({ error: "Could not save changes" }, { status: 409 });
  });
  await mount(page, post);
  await act(async () => {
    decide("allow");
    decide(then);
  });
  expect(answers(post)).toEqual(sent);
});

it("sends Deny at once if Always allow is still saving the preference", async () => {
  const post = vi.fn(ok);
  const fetch = await mount(page, post);
  let saved!: (res: Response) => void;
  fetch.mockReturnValueOnce(new Promise((resolve) => { saved = resolve; }));
  await act(async () => decide("always allow"));
  await act(async () => decide("deny"));
  const beforeSave = answers(post);
  await act(async () => saved(Response.json({})));
  expect(beforeSave).toEqual(["deny"]);
  expect(answers(post)).toEqual(["deny"]);
});

it.each([
  ["allow", () => Response.json({ error: "already answered" }, { status: 409 })],
  ["always allow", () => Response.json({})],
] as const)("hears Deny once the link that %s went out on is lost, and nothing of what comes back late", async (first, answer) => {
  const post = vi.fn(ok);
  const failed = vi.fn();
  const fetch = await mount(page, post);
  let late!: (res: Response) => void;
  fetch.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
  await act(async () => decide(first, failed));
  if (first === "allow") await act(async () => decide("deny", failed));
  expect(answers(post)).toEqual([]);
  askReadsAgain();
  await act(async () => decide("deny", failed));
  await act(async () => late(answer()));
  expect(answers(post)).toEqual(["deny"]);
  expect(failed).not.toHaveBeenCalled();
});

it.each(["grant", "answer"])("answers for an Always allow pressed again on a new link when the first one's %s fails late", async (lost) => {
  const failed = vi.fn();
  const fetch = await mount(page, vi.fn(ok));
  const asked: { path: string; end: (res: Response | Promise<never>) => void }[] = [];
  fetch.mockImplementation((path) => new Promise((end) => asked.push({ path: path.split("/").at(-1)!, end })));
  const press = () => act(async () => decide("always allow", failed));
  const end = (at: number, res: Response | Promise<never>) => act(async () => asked[at]!.end(res));
  await press();
  if (lost === "answer") await end(0, Response.json({}));
  askReadsAgain();
  await press();
  const first = lost === "answer" ? 1 : 0;
  await end(first, Promise.reject(new TypeError("Load failed")));
  expect(asked).toHaveLength(first + 2);
  await end(first + 1, Response.json({}));
  expect(asked.map(({ path }) => path)).toEqual(lost === "answer" ? ["b1", "respond", "b1", "respond"] : ["b1", "b1", "respond"]);
  await end(first + 2, Response.json({}));
  expect(failed).not.toHaveBeenCalled();
  expect(store.state.error).toBeNull();
});

it("can answer the pin when an older routine card arrived after the local typed reply", async () => {
  const post = vi.fn(ok);
  const seen = question("save changes?", 1);
  const routine: Message = { role: "bot", kind: "routine.run", id: "run", at: 2, parentId: seen.id };
  const unseen = question("cancel job?", 3, routine.id);
  const yes: Message = { role: "user", kind: "text", text: "Yes", id: "answer", at: 4, parentId: unseen.id };
  await mount(page, post, [{ ...bot, messages: [seen, yes, routine, unseen], activeLeafId: yes.id }], []);
  const live = store.state.bots[0]!;
  expect(pinnedQuestion(live, visibleMessages(live))?.id).toBe(unseen.id);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: unseen.id, answer: "No" }));
  expect(post).toHaveBeenCalledOnce();
});

it("pins the repeated question at the end of its branch even when the parent arrived last", async () => {
  const post = vi.fn(ok);
  const first = question("first", 1);
  const next = { ...question("again", 2, first.id), card: first.card };
  await mount(page, post, [{ ...bot, messages: [next, first], activeLeafId: next.id }], []);
  expect(pinnedQuestion(store.state.bots[0]!)?.id).toBe(next.id);
  await pick(next);
  expect(post).toHaveBeenCalledOnce();
});

it("takes a side question despite matching text on the other branch", async () => {
  const post = vi.fn(ok);
  const ask = question("side", 1, "root");
  const other: Message = { role: "user", kind: "text", id: "other", text: "Yes", at: 2, parentId: "root" };
  await mount(page, post, [{ ...bot, messages: [ask, other], activeLeafId: other.id }], []);
  expect(pinnedQuestion(store.state.bots[0]!)?.id).toBe(ask.id);
  await pick(ask);
  expect(post).toHaveBeenCalledOnce();
});

it("respects a linked answer on a sibling even before the card patch arrives", async () => {
  const post = vi.fn(ok);
  const ask = question("ask", 1, "root");
  const other: Message = { role: "user", kind: "text", id: "other", text: "Yes", at: 2, parentId: "root", answersCard: ask.id };
  await mount(page, post, [{ ...bot, messages: [ask, other], activeLeafId: ask.id }], []);
  expect(pinnedQuestion(store.state.bots[0]!)).toBeNull();
  await pick(ask);
  expect(post).not.toHaveBeenCalled();
});

it("refuses a missing card before the patch or send", async () => {
  const post = vi.fn(ok);
  const patch = vi.fn(async () => Response.json({}));
  await mount(page, post, [bot], [], patch);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: "missing", answer: "No" }));
  await pick(question("missing", 1));
  expect(patch).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it("removes the previous question and refuses a late answer while the new task is loading", async () => {
  const post = vi.fn(ok);
  const ask = question("previous", 1);
  await mount(page, post, [{ ...bot, messages: [ask] }], []);
  await act(async () => store.dispatch({ type: "botPatched", bot: { ...bot, threadId: "next", messages: undefined } }));
  expect(store.state.bots[0]!.messages).toEqual([]);
  await act(async () => store.dispatch({ type: "answerCard", botId: bot.id, messageId: ask.id, answer: "No" }));
  expect(post).not.toHaveBeenCalled();
});

it("can tap the same mounted provider question after a failed response", async () => {
  const live: Message = { ...question("live", 1), card: { requestId: "req", title: "Question", subtitle: "Next?", options: ["Yes", "No"] } };
  const post = vi.fn(ok).mockRejectedValueOnce(new TypeError("offline"));
  await mount(page, post, [{ ...bot, messages: [live] }], [], undefined, current =>
    createElement(OptionCard, { botId: current.id, message: current.messages[0]! }));
  const choices = document.querySelectorAll<HTMLButtonElement>(".orbit-question-card button:not([aria-label])");
  await act(async () => choices[0]!.click());
  expect(choices[1]!.disabled).toBe(false);
  await act(async () => choices[1]!.click());
  expect(post).toHaveBeenCalledTimes(2);
});

it.each(["frame", "receipt"])("releases a stopped queued answer from the %s", async (source) => {
  const ask = question("ask", 1);
  const send = { threadId: bot.threadId, queueId: "held", answersCard: ask.id, text: "No" };
  const post = vi.fn(ok).mockResolvedValueOnce(Response.json({ ok: true, queued: true, queueId: send.queueId }));
  const fetch = await mount(page, post, [{ ...bot, messages: [ask] }], []);
  await pick(ask);
  expect(store.state.bots[0]!.messages[0]?.card?.answered).toBe("No");
  if (source === "frame") {
    const frame = { kind: "queue.cancelled", botId: bot.id, sends: [send] };
    await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
  } else {
    fetch.mockResolvedValueOnce(Response.json({ ok: true, returned: [send] }));
    await act(async () => store.dispatch({ type: "interrupt", botId: bot.id }));
  }
  expect(store.state.bots[0]!.messages[0]?.card?.answered).toBeUndefined();
  await pick(ask);
  expect(post).toHaveBeenCalledTimes(2);
});

it("matches an early Stop to its queue receipt and ignores its replay on a fresh tap", async () => {
  const ask = question("ask", 1);
  let finish!: (res: Response) => void;
  const post = vi.fn(ok).mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  await mount(page, post, [{ ...bot, messages: [ask] }], []);
  const send = { threadId: bot.threadId, queueId: "held", answersCard: ask.id, text: "No" };
  const frame = { kind: "queue.cancelled", botId: bot.id, sends: [send] };
  const stop = () => act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify(frame), lastEventId: "" }));
  await pick(ask);
  await stop();
  await act(async () => finish(Response.json({ ok: true, queued: true, queueId: send.queueId })));
  await pick(ask);
  await stop();
  expect(post).toHaveBeenCalledTimes(2);
  expect(store.state.bots[0]!.messages[0]?.card?.answered).toBe("No");
});

it("lets B answer after A cancels a queued choice and B gets a fresh snapshot of the open card", async () => {
  const ask = question("ask", 1);
  const open = { ...bot, busy: false, messages: [ask] };
  const posts: string[] = [];
  await mount(page, async (init) => {
    posts.push(JSON.parse(String(init?.body)).answered);
    if (posts.length === 1) return Response.json({
      error: "question already settled", message: { ...ask, card: { ...ask.card!, answered: "Yes" } },
    }, { status: 409 });
    return ok();
  }, [open], []);
  const snapshot = () => act(async () => {
    store.dispatch({ type: "hydrate", bots: [structuredClone(open)], groups: [], sidebarOrder: loadSidebarOrder() });
  });
  await snapshot();
  await pick(ask);
  expect(posts).toEqual(["No"]);
  expect(store.state.bots[0]!.messages[0]!.card?.answered).toBe("Yes");
  await pick(ask);
  expect(posts).toEqual(["No"]);
  await snapshot();
  const current = store.state.bots[0]!;
  expect(pinnedQuestion(current)?.id).toBe(ask.id);
  expect(canAnswerBotCard(current, ask.id)).toBe(true);
  await pick(ask);
  expect(posts).toEqual(["No", "No"]);
});

it("does not switch to a newer side branch on a 409 from a missed answer", async () => {
  const root: Message = { role: "user", kind: "text", text: "start", id: "root", at: 0, parentId: null };
  const ask = question("question", 1, root.id);
  const active: Message = { role: "bot", kind: "text", text: "working", id: "chosen", at: 2, parentId: root.id };
  const answer: Message = { role: "user", kind: "text", text: "Yes", answersCard: ask.id, id: "elsewhere", at: 3, parentId: ask.id };
  const post = vi.fn(async () => Response.json({
    error: "question already settled", message: { ...ask, card: { ...ask.card!, answered: "Yes" } }, answer,
  }, { status: 409 }));
  await mount(page, post, [{ ...bot, messages: [root, ask, active], activeLeafId: active.id }], []);
  await pick(ask);
  expect(store.state.bots[0]!.messages[1]?.card?.answered).toBe("Yes");
  expect(store.state.bots[0]!.activeLeafId).toBe(active.id);
});

it("reopens a live provider question after the request failed offline", async () => {
  const live: Message = { id: "q1", role: "bot", kind: "options", at: 1, card: { requestId: "req", title: "Question", subtitle: "Next?", options: ["Yes", "No"] } };
  await mount(page, undefined, [{ ...bot, messages: [live] }], []);
  await pick(live);
  await vi.waitFor(() => expect(store.state.error).not.toBeNull());
  expect(store.state.bots[0]!.messages[0]?.card?.answered).toBeUndefined();
});

it("does not leave a failed detached choice picked when the person switches away and back", async () => {
  const ask = question("earlier", 1);
  const home = { ...bot, messages: [], hasMore: true };
  let refuse!: (res: Response) => void;
  const post = () => new Promise<Response>((resolve) => { refuse = resolve; });
  await mount(page, post, [home], []);
  await pick(ask);
  const to = async (threadId: string) => act(async () => {
    store.dispatch({ type: "botPatched", bot: { ...home, threadId } });
  });
  await to("other-task");
  await act(async () => refuse(Response.json({ error: "send failed" }, { status: 500 })));
  await to(bot.threadId);
  expect(store.state.olderPatches[bot.threadId]?.[ask.id]?.card?.answered).toBeUndefined();
});

it("allows another group choice after the POST and recovery lookup both fail offline", async () => {
  const ask: Message = { ...question("ask", 1), from: { botId: bot.id, name: bot.name, color: "green" } };
  const offline = async (): Promise<Response> => { throw new TypeError("offline"); };
  const post = vi.fn(offline);
  await mount(offline, post, [bot], [{ ...group, messages: [ask] }]);
  for (const answer of ["Yes", "No"]) {
    await act(async () => store.dispatch({ type: "answerGroupCard", groupId: group.id, messageId: ask.id, answer }));
    await vi.waitFor(() => expect(store.state.acceptedSends[group.threadId]).toBeUndefined());
  }
  expect(post).toHaveBeenCalledTimes(2);
});
