// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GroupListItem } from "@/components/SidebarConversations";
import { pinnedQuestion } from "@/lib/open-question";
import { descriptionSaveStatus } from "./description-save-status";
import { StoreProvider, useStore, type Action, type AppState, type Group, type Message } from "./store";

type LiveFrame =
  | { kind: "hello"; resumed: false; cursor: string }
  | { kind: "bots.order"; botIds: string[] }
  | { kind: "group"; group: Partial<Group> & { id: string } }
  | { kind: "group.deleted"; groupId: string };

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    FakeEventSource.current = this;
  }

  send(frame: LiveFrame, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

const bot = (id: string) => ({ id, threadId: `${id}-thread`, name: id, messages: [] });

type Reply = { bots: ReturnType<typeof bot>[]; groups: unknown[] } | { botIds: string[] } | { error: string };

const respond = (status: number, body: Reply) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// Lets a failure handler and any refetch it starts run to the end.
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 50)));

async function mountStore() {
  const orderRequests: RequestInit[] = [];
  const answers: Array<(response: Response) => void> = [];
  const refetches: Array<(response?: Response) => void> = [];
  let serverOrder = ["a", "b", "c"];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path === "/api/bots?messages=200") return respond(200, { bots: serverOrder.map(bot), groups: [] });
    if (path === "/api/bots?messages=0") {
      const saved = serverOrder;
      return new Promise<Response>((resolve) => {
        refetches.push((response = respond(200, { bots: saved.map(bot), groups: [] })) => resolve(response));
      });
    }
    if (path !== "/api/bots/order") return respond(404, { error: "not in this test" });
    orderRequests.push(init);
    return new Promise<Response>((resolve) => answers.push(resolve));
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: { state: AppState; dispatch: (action: Action) => void } | null = null;
  const Probe = () => {
    store = useStore();
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  const current = () => store!;
  const order = () => current().state.bots.map((candidate) => candidate.id);
  await act(async () => FakeEventSource.current!.send({ kind: "hello", resumed: false, cursor: "c0" }));
  await vi.waitFor(() => expect(order()).toEqual(["a", "b", "c"]));
  return {
    order,
    bot: (id: string) => current().state.bots.find((candidate) => candidate.id === id)!,
    dispatch: (action: Action) => act(async () => current().dispatch(action)),
    error: () => current().state.error,
    orderRequests,
    answerOrder: (index: number, response: Response) => answers[index]!(response),
    refetchCount: () => refetches.length,
    answerRefetch: (index: number, response?: Response) => refetches[index]!(response),
    saveOnServer: (ids: string[]) => {
      serverOrder = ids;
    },
    unmount: () => act(async () => root.unmount()),
  };
}

async function mountGroupPatchStore(messages: Message[] = [], hasMore = false) {
  const answers: Array<(response: Response) => void> = [];
  const group = { id: "g1", threadId: "g1-thread", name: "before", memberIds: [], messages, hasMore };
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    if (path === "/api/bots?messages=200") return respond(200, { bots: [], groups: [group] });
    if (path === "/api/groups/g1" && init.method === "PATCH") {
      return new Promise<Response>((resolve) => answers.push(resolve));
    }
    if (path === "/api/groups/g1" && init.method === "DELETE") return new Response("{}", { status: 200 });
    return respond(404, { error: "not in this test" });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store: { state: AppState; dispatch: (action: Action) => void } | null = null;
  const Probe = () => {
    store = useStore();
    return null;
  };
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await act(async () => FakeEventSource.current!.send({ kind: "hello", resumed: false, cursor: "c0" }));
  await vi.waitFor(() => expect(store!.state.groups.map((candidate) => candidate.id)).toEqual(["g1"]));
  return {
    current: () => store!,
    dispatch: (action: Action) => act(async () => store!.dispatch(action)),
    answerPatch: (index: number, response: Response) => answers[index]!(response),
    sent: () => vi.mocked(fetch).mock.calls.filter(([path, init]) => path === "/api/groups/g1" && init?.method === "PATCH").map(([, init]) => JSON.parse(String(init!.body))),
    unmount: () => act(async () => root.unmount()),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("reorderBots", () => {
  it("paints the new order at once and puts the server's back when the server refuses it", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      expect(store.order()).toEqual(["c", "a", "b"]);
      expect(store.orderRequests).toHaveLength(1);
      expect(store.orderRequests[0]).toMatchObject({ method: "PUT", body: JSON.stringify({ botIds: ["c", "a", "b"] }) });

      store.answerOrder(0, respond(400, { error: "botIds must list every bot exactly once" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(1));
      expect(store.error()).toBe("Wink couldn't finish that. Try again.");
      store.answerRefetch(0);
      await vi.waitFor(() => expect(store.order()).toEqual(["a", "b", "c"]));
    } finally {
      await store.unmount();
    }
  });

  it("ignores an older reorder that fails after a newer one was saved", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      await store.dispatch({ type: "reorderBots", botIds: ["b", "c", "a"] });
      store.saveOnServer(["b", "c", "a"]);
      store.answerOrder(1, respond(200, { botIds: ["b", "c", "a"] }));
      await settle();
      store.answerOrder(0, respond(400, { error: "botIds must list every bot exactly once" }));
      await settle();
      expect(store.order()).toEqual(["b", "c", "a"]);
      expect(store.error()).toBeNull();
    } finally {
      await store.unmount();
    }
  });

  it("trusts the saved order's frame when that reorder's response is lost", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      store.saveOnServer(["c", "a", "b"]);
      await act(async () => FakeEventSource.current!.send({ kind: "bots.order", botIds: ["c", "a", "b"] }, "c1"));
      store.answerOrder(0, respond(502, { error: "connection reset" }));
      await settle();
      expect(store.order()).toEqual(["c", "a", "b"]);
      expect(store.error()).toBeNull();
      expect(store.refetchCount()).toBe(0);
    } finally {
      await store.unmount();
    }
  });

  it("asks for the server's order once more when the first refetch fails", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      store.answerOrder(0, respond(400, { error: "botIds must list every bot exactly once" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(1));
      store.answerRefetch(0, respond(502, { error: "connection reset" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(2));
      store.answerRefetch(1);
      await vi.waitFor(() => expect(store.order()).toEqual(["a", "b", "c"]));
    } finally {
      await store.unmount();
    }
  });

  it("gives up after one retry", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      store.answerOrder(0, respond(400, { error: "botIds must list every bot exactly once" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(1));
      store.answerRefetch(0, respond(502, { error: "connection reset" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(2));
      store.answerRefetch(1, respond(502, { error: "connection reset" }));
      await settle();
      expect(store.refetchCount()).toBe(2);
    } finally {
      await store.unmount();
    }
  });

  it("keeps another window's order when a failed reorder's refetch lands after it", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["c", "a", "b"] });
      store.answerOrder(0, respond(400, { error: "botIds must list every bot exactly once" }));
      await vi.waitFor(() => expect(store.refetchCount()).toBe(1));
      store.saveOnServer(["b", "a", "c"]);
      await act(async () => FakeEventSource.current!.send({ kind: "bots.order", botIds: ["b", "a", "c"] }, "c1"));
      store.answerRefetch(0);
      await settle();
      expect(store.order()).toEqual(["b", "a", "c"]);
    } finally {
      await store.unmount();
    }
  });

  it("keeps an accepted order and follows one saved in another window", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "reorderBots", botIds: ["b", "c", "a"] });
      store.answerOrder(0, respond(200, { botIds: ["b", "c", "a"] }));
      await act(async () => {});
      expect(store.order()).toEqual(["b", "c", "a"]);

      await act(async () => FakeEventSource.current!.send({ kind: "bots.order", botIds: ["c", "b", "a"] }, "c1"));
      expect(store.order()).toEqual(["c", "b", "a"]);
    } finally {
      await store.unmount();
    }
  });
});

describe("group patches", () => {
  it("keeps scrollback loaded while a failed room edit rolls back", async () => {
    const question: Message = {
      id: "m2", at: 2, role: "bot", kind: "options",
      card: { title: "Question", subtitle: "Pick one", options: ["Yes", "No"], askUser: true, staysOpen: true },
    };
    const head: Message = { id: "m3", at: 3, role: "user", kind: "text", text: "Latest page" };
    const older: Message = { id: "m1", at: 1, role: "user", kind: "text", text: "Earlier history" };
    const store = await mountGroupPatchStore([head], true);
    try {
      await store.dispatch({ type: "olderMessages", threadId: "g1-thread", before: head.id, messages: [question], hasMore: true });
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "optimistic" } });
      expect(store.current().state.groups[0]!.name).toBe("optimistic");
      await store.dispatch({ type: "olderMessages", threadId: "g1-thread", before: question.id, messages: [older], hasMore: false });
      const scrolled = store.current().state.groups[0]!;
      expect(scrolled.messages).toEqual([older, question, head]);
      store.answerPatch(0, respond(409, { error: "conflict" }));
      await vi.waitFor(() => expect(store.current().state.groups[0]!.name).toBe("before"));

      const rolledBack = store.current().state.groups[0]!;
      expect.soft(rolledBack.messages).toBe(scrolled.messages);
      expect.soft(rolledBack.hasMore).toBe(false);
      expect.soft(rolledBack.pageHead).toBe(head.id);
      expect(pinnedQuestion(rolledBack)).toBeNull();
    } finally {
      await store.unmount();
    }
  });

  it("keeps the opened task when a room edit from the previous task fails", async () => {
    const first: Message = { id: "a1", at: 1, role: "user", kind: "text", text: "Task A" };
    const second: Message = { id: "b1", at: 2, role: "user", kind: "text", text: "Task B" };
    const store = await mountGroupPatchStore([first]);
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "optimistic" } });
      await store.dispatch({ type: "groupPatched", group: { id: "g1", threadId: "g1-task-b", messages: [second], hasMore: false } });
      store.answerPatch(0, respond(409, { error: "conflict" }));
      await vi.waitFor(() => expect(store.current().state.groups[0]!.name).toBe("before"));

      const rolledBack = store.current().state.groups[0]!;
      expect.soft(rolledBack.threadId).toBe("g1-task-b");
      expect(rolledBack.messages).toEqual([second]);
    } finally {
      await store.unmount();
    }
  });

  it("keeps a room deleted elsewhere gone when its rename fails", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "renamed" } });
      await act(async () => FakeEventSource.current!.send({ kind: "group.deleted", groupId: "g1" }));
      store.answerPatch(0, respond(404, { error: "no such room" }));
      await vi.waitFor(() => expect(store.current().state.error).toBe("That group isn't here anymore."));

      const { groups } = store.current().state;
      expect.soft(groups).toEqual([]);
      expect(() => renderToString(createElement(StoreProvider, null, ...groups.map((group) =>
        createElement(GroupListItem, { key: group.id, group, density: "compact", onMenu() {} }))))).not.toThrow();
    } finally {
      await store.unmount();
    }
  });

  it("restores the newest successful snapshot when a later patch fails", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "first" } });
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "second" } });
      store.answerPatch(0, new Response(JSON.stringify({ group: { id: "g1", name: "first" } }), { status: 200 }));
      await settle();
      store.answerPatch(1, new Response(JSON.stringify({ error: "conflict" }), { status: 409 }));
      await vi.waitFor(() => expect(store.current().state.groups[0]?.name).toBe("first"));
    } finally {
      await store.unmount();
    }
  });
  it("puts a bot back after a refused save without reading anyone's messages", async () => {
    const store = await mountStore();
    try {
      await store.dispatch({ type: "messageAdded", threadId: "a-thread", message: { id: "m1", role: "bot", kind: "text", text: "Kept", at: 1 } });
      await store.dispatch({ type: "updateBot", botId: "a", patch: { name: "Refused" } });
      await vi.waitFor(() => expect(store.refetchCount()).toBe(1));
      expect(vi.mocked(fetch).mock.calls.map(([path]) => path)).not.toContain("/api/bots");
      store.answerRefetch(0, new Response(JSON.stringify({ bots: [{ ...bot("a"), threadId: "next" }], groups: [] }), { status: 200 }));
      await vi.waitFor(() => expect(store.bot("a").name).toBe("a"));
      expect(store.bot("a").messages.map((message) => message.id)).toEqual(["m1"]);
    } finally {
      await store.unmount();
    }
  });
  it.each<[string, Action[], Partial<Group>]>([
    ["the last instruction stands", [
      { type: "patchGroup", groupId: "g1", patch: { bulletin: "Share the draft." } },
      { type: "patchGroup", groupId: "g1", patch: { bulletin: "Keep it private." } },
    ], { bulletin: "Keep it private." }],
    ["a bot taken out stays out", [
      { type: "patchGroup", groupId: "g1", patch: { memberIds: ["w", "c"] } },
      { type: "removeGroupBot", groupId: "g1", botId: "c" },
    ], { memberIds: ["w"] }],
  ])("%s when the first of two quick changes is the slower one", async (_what, changes, last) => {
    const store = await mountGroupPatchStore();
    try {
      const pc = { id: "g1", bulletin: "", memberIds: ["w"] };
      await store.dispatch({ type: "groupPatched", group: { ...pc } });
      for (const change of changes) await store.dispatch(change);
      const landed = new Set<number>();
      while (landed.size < changes.length) {
        // of the requests on their way, the newest reaches the PC first
        const at = await vi.waitFor(() => {
          const open = store.sent().findLastIndex((_, index) => !landed.has(index));
          expect(open).toBeGreaterThan(-1);
          return open;
        });
        landed.add(at);
        const { removeMemberId, ...patch } = store.sent()[at];
        Object.assign(pc, patch, removeMemberId && { memberIds: pc.memberIds.filter((id) => id !== removeMemberId) });
        await act(async () => FakeEventSource.current!.send({ kind: "group", group: { ...pc } }));
        expect.soft(store.current().state.groups[0]).toMatchObject(last);
        store.answerPatch(at, new Response(JSON.stringify({ group: pc }), { status: 200 }));
      }
      expect(pc).toMatchObject(last);
      await act(async () => {});
      expect(store.current().state.groups[0]).toMatchObject(last);
    } finally {
      await store.unmount();
    }
  });
  it("takes back a refused change, says so and sends the next one", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "refused" } });
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { bulletin: "Cite sources." } });
      store.answerPatch(0, respond(409, { error: "conflict" }));
      await vi.waitFor(() => expect(store.current().state.error).toEqual(expect.any(String)));
      expect(store.current().state.groups[0]).toMatchObject({ name: "before", bulletin: "Cite sources." });
      expect(store.sent()).toEqual([{ name: "refused" }, { bulletin: "Cite sources." }]);
    } finally {
      await store.unmount();
    }
  });
  it("drops the changes still on their way once the person deletes the group", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { name: "first" } });
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { bulletin: "Cite sources." } });
      await store.dispatch({ type: "deleteGroup", groupId: "g1" });
      await vi.waitFor(() => expect(store.current().state.groups).toEqual([]));
      store.answerPatch(0, new Response(JSON.stringify({ group: { id: "g1", threadId: "g1-thread", name: "first", memberIds: [] } }), { status: 200 }));
      await settle();
      expect.soft(store.sent()).toEqual([{ name: "first" }]);
      expect(store.current().state.groups).toEqual([]);
    } finally {
      await store.unmount();
    }
  });
  it("removes a bot by sending only the removal, so a bot another PC added stays", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "groupPatched", group: { id: "g1", memberIds: ["w", "y"] } });
      await store.dispatch({ type: "removeGroupBot", groupId: "g1", botId: "y" });
      expect(store.current().state.groups[0]!.memberIds).toEqual(["w"]);
      const sent = vi.mocked(fetch).mock.calls.filter(([path, init]) => path === "/api/groups/g1" && init?.method === "PATCH").map(([, init]) => JSON.parse(String(init!.body)));
      expect(sent).toEqual([{ removeMemberId: "y" }]);
      store.answerPatch(0, new Response(JSON.stringify({ group: { id: "g1", memberIds: ["w", "x"] } }), { status: 200 }));
      await vi.waitFor(() => expect(store.current().state.groups[0]!.memberIds).toEqual(["w", "x"]));
    } finally {
      await store.unmount();
    }
  });

it("shows instructions Saved when a later setting answers last", async () => {
    const store = await mountGroupPatchStore();
    try {
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { bulletin: "Cite sources." } });
      await store.dispatch({ type: "patchGroup", groupId: "g1", patch: { defaultResponder: { kind: "mentions" } } });
      expect(descriptionSaveStatus("g1")).toBe("saving");
      store.answerPatch(0, new Response(JSON.stringify({ group: { id: "g1", name: "before", bulletin: "Cite sources." } }), { status: 200 }));
      await settle();
      store.answerPatch(1, new Response(JSON.stringify({ group: { id: "g1", name: "before", bulletin: "Cite sources." } }), { status: 200 }));
      await settle();
      expect(descriptionSaveStatus("g1")).toEqual(expect.any(Number));
    } finally {
      await store.unmount();
    }
  });
});
