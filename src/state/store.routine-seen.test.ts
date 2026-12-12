// @vitest-environment happy-dom
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoutineManager } from "../../server/routines";
import { ringingRuns } from "@/lib/routine-ring";

import { StoreProvider, useStore, type Action, type Group, type Message } from "./store";

class FakeEventSource {
  static current: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {
    FakeEventSource.current = this;
  }
}

const run = {
  id: "ringer",
  routineId: "routine-ringer",
  routineName: "ringer",
  botId: "ringer",
  runOn: "maus",
  scheduledFor: 1,
  status: "running",
  manual: false,
  sourceThreadId: "ringer-thread",
  createdAt: 1,
};

const box: { plugins: boolean; appSettings: boolean; runs: number; ringing: number; unread?: boolean; dispatch: ((action: Action) => void) | null } = {
  plugins: false,
  appSettings: false,
  runs: 0,
  ringing: 0,
  dispatch: null,
};

function Probe() {
  const store = useStore();
  box.plugins = store.state.pluginsOpen;
  box.appSettings = store.state.appSettingsOpen;
  box.runs = store.state.routineRuns.length;
  box.ringing = ringingRuns(store.state.routineRuns, "ringer-thread").length;
  box.unread = [...store.state.bots, ...store.state.groups].find((chat) => chat.id === store.state.selectedId)?.unread;
  box.dispatch = store.dispatch;
  return null;
}

function Cover({ kind, open }: { kind: "plugins" | "appSettings"; open: boolean }) {
  const { dispatch, state } = useStore();
  const current = kind === "plugins" ? state.pluginsOpen : state.appSettingsOpen;
  useEffect(() => {
    if (open === current) return;
    dispatch(kind === "plugins" ? { type: "togglePlugins", open } : { type: "toggleAppSettings", open });
  }, [current, dispatch, kind, open]);
  return null;
}

function Harness({ kind, open }: { kind: "plugins" | "appSettings"; open: boolean }) {
  return createElement(StoreProvider, null, createElement(Cover, { kind, open }), createElement(Probe));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  FakeEventSource.current = null;
  box.dispatch = null;
});

async function mount(kind: "plugins" | "appSettings", markSeen?: (runId: string) => unknown, runs: object[] = [run], bot: object = { id: "ringer", threadId: "ringer-thread", name: "ringer", messages: [] }, groups: Group[] = []) {
  const posts: string[] = [];
  const seen: string[] = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const url = String(path);
    if (url.includes("/seen")) seen.push(url);
    if (url.includes("/open") || init?.method === "PATCH") posts.push(`${init?.method} ${url}`);
    if (url.includes("/seen") && markSeen) return Response.json({ run: await markSeen(url.split("/")[3]!) });
    if (url.startsWith("/api/bots")) {
      return Response.json({ bots: [bot], groups });
    }
    if (url.startsWith("/api/routines")) return Response.json({ routines: [], runs });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [] });
    return Response.json({});
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let setOpen: (open: boolean) => void = () => {};
  function App() {
    const [open, set] = useState(true);
    setOpen = set;
    return createElement(Harness, { kind, open });
  }
  await act(async () => root.render(createElement(App)));
  await act(async () => FakeEventSource.current!.onmessage?.({
    data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }),
    lastEventId: "",
  }));
  await vi.waitFor(() => expect(box.runs).toBe(runs.length));
  return {
    seen,
    posts,
    covered: () => kind === "plugins" ? box.plugins : box.appSettings,
    close: () => act(async () => setOpen(false)),
    cover: () => act(async () => setOpen(true)),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

it.each([
  ["appSettings", "bot"], ["appSettings", "group"], ["plugins", "bot"], ["plugins", "group"],
] as const)("keeps a selected %s-covered %s reply unread until reveal", async (cover, target) => {
  const room: Group = {
    id: "room", threadId: "room-chat", name: "Room", memberIds: ["ringer"], unread: false, messages: [],
    defaultResponder: { kind: "mentions" }, bulletin: "", createdAt: 1,
  };
  const bot = { id: "ringer", threadId: "ringer-thread", name: "Bot", unread: false, messages: [] };
  const owner = target === "bot" ? bot : room;
  const view = await mount(cover, undefined, [run], bot, [room]);
  const frame = async (value: object) => act(async () => FakeEventSource.current!.onmessage!({
    data: JSON.stringify(value), lastEventId: "",
  }));
  const clears = () => view.posts.filter((post) => post === `PATCH /api/${target}s/${owner.id}`);
  try {
    await act(async () => box.dispatch!({ type: "select", id: owner.id }));
    expect(view.covered()).toBe(true);
    const message: Message = { id: "reply", role: "bot", kind: "text", text: "Reply", at: 100 };
    await frame({ kind: "message", threadId: owner.threadId, message });
    await frame({ kind: target, [target]: { ...owner, unread: true } });
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(clears()).toEqual([]);
    expect(box.unread).toBe(true);
    if (cover === "plugins") vi.mocked(document.hasFocus).mockReturnValue(false);
    await view.close();
    if (cover === "plugins") {
      expect(clears()).toEqual([]);
      expect(box.unread).toBe(true);
      vi.mocked(document.hasFocus).mockReturnValue(true);
      await act(async () => window.dispatchEvent(new Event("focus")));
    }
    expect(box.unread).toBe(false);
    expect(clears()).toHaveLength(1);
  } finally {
    await view.unmount();
  }
});

describe("routine seen while a cover is open", () => {
  it.each(["plugins", "appSettings"] as const)("does not mark a run seen while %s covers the chat", async (kind) => {
    const view = await mount(kind);
    try {
      expect(view.covered()).toBe(true);
      expect(view.seen).toEqual([]);
      await view.close();
      await vi.waitFor(() => expect(view.seen).toEqual(["/api/routine-runs/ringer/seen"]));
    } finally {
      await view.unmount();
    }
  });

  it("stops ringing when another window saw the run and this one missed the frame", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wink-ring-seen-"));
    const file = join(dir, "routines.json");
    writeFileSync(file, JSON.stringify({ routines: [], runs: [run] }));
    const frames: Array<Record<string, unknown>> = [];
    const server = new RoutineManager({
      file,
      now: () => 9,
      emit: (frame) => frames.push(frame),
      botState: () => "ready",
      createTask: () => null,
      startTurn: async () => {},
      startChatTurn: async () => {},
    });
    const view = await mount("plugins", (runId) => server.markSeen(runId));
    const deliver = () => act(async () => {
      for (const frame of frames.splice(0)) {
        FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" });
      }
    });
    try {
      server.markSeen(run.id); // another window opened the chat first
      expect(frames).toHaveLength(1);
      frames.length = 0; // its seen frame never reaches this client
      expect(box.ringing).toBe(1);

      await view.close();
      await vi.waitFor(() => expect(view.seen).toHaveLength(1));
      expect(frames).toEqual([]); // a repeat seen sends no frame; the /seen answer settles it
      await deliver();
      await vi.waitFor(() => expect(box.ringing).toBe(0));
    } finally {
      await view.unmount();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("routine seen answers arriving one at a time", () => {
  const eight = Array.from({ length: 8 }, (_, i) => ({ ...run, id: `ringer-${i}`, scheduledFor: i + 1 }));

  async function staggered(seenElsewhere: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "wink-ring-seen-"));
    const file = join(dir, "routines.json");
    writeFileSync(file, JSON.stringify({ routines: [], runs: eight }));
    const frames: Array<Record<string, unknown>> = [];
    const server = new RoutineManager({
      file,
      now: () => 9,
      emit: (frame) => frames.push(frame),
      botState: () => "ready",
      createTask: () => null,
      startTurn: async () => {},
      startChatTurn: async () => {},
    });
    const replies: Array<() => void> = [];
    const view = await mount("plugins", (runId) => {
      const answer = server.markSeen(runId);
      return new Promise((resolve) => replies.push(() => resolve(answer)));
    }, eight);
    try {
      if (seenElsewhere) {
        for (const each of eight) server.markSeen(each.id);
        frames.length = 0;
      }
      expect(box.ringing).toBe(8);
      await view.close();
      await vi.waitFor(() => expect(view.seen).toHaveLength(8));
      for (let left = 7; left >= 0; left--) {
        if (seenElsewhere) await act(async () => replies.shift()!());
        else await act(async () => FakeEventSource.current!.onmessage?.({ data: JSON.stringify(frames.shift()), lastEventId: "" }));
        await vi.waitFor(() => expect(box.ringing).toBe(left));
        await act(async () => {});
      }
      while (replies.length) await act(async () => replies.shift()!());
      expect(view.seen).toHaveLength(8);
      expect(box.ringing).toBe(0);
    } finally {
      await view.unmount();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("asks once per run when another window saw them all", () => staggered(true));
  it("asks once per run when their seen frames land one by one", () => staggered(false));

  it("asks again on the next focus after a failed answer", async () => {
    let fail = true;
    const view = await mount("plugins", (runId) => {
      if (fail) {
        fail = false;
        throw new Error("offline");
      }
      return { ...run, id: runId, seenAt: 9 };
    });
    try {
      await view.close();
      await vi.waitFor(() => expect(view.seen).toHaveLength(1));
      await vi.waitFor(async () => {
        await act(async () => window.dispatchEvent(new Event("focus")));
        expect(view.seen).toHaveLength(2);
      });
      await vi.waitFor(() => expect(box.ringing).toBe(0));
    } finally {
      await view.unmount();
    }
  });

  it.each(["focus", "reopen"] as const)("asks again on the next %s when the first answer never comes", async (how) => {
    let hung = true;
    const view = await mount("plugins", (runId) => {
      if (hung) {
        hung = false;
        return new Promise(() => {});
      }
      return { ...run, id: runId, seenAt: 9 };
    });
    try {
      await view.close();
      await vi.waitFor(() => expect(view.seen).toHaveLength(1));
      if (how === "focus") await act(async () => window.dispatchEvent(new Event("focus")));
      else {
        await view.cover();
        await view.close();
      }
      await vi.waitFor(() => expect(view.seen).toHaveLength(2));
      await vi.waitFor(() => expect(box.ringing).toBe(0));
    } finally {
      await view.unmount();
    }
  });
});

describe("self-wake chats", () => {
  const wake = {
    ...run, id: "wake", routineId: "timer", routineName: "Wake", status: "completed", wakeChat: true,
    sourceThreadId: "ringer-thread", startedAt: 2, finishedAt: 3,
  };
  const bot = { id: "ringer", threadId: "ringer-thread", name: "ringer", unread: true, messages: [], tasks: [{ threadId: "ringer-thread" }, { threadId: "source" }] };

  it.each([false, true])("clears unread once when two visible wakes settle together (seen frames: %s)", async (withFrames) => {
    const runs = [1, 2].map((n) => ({ ...wake, id: `wake-${n}`, scheduledFor: n, replyMessageId: `reply-${n}` }));
    const replies: Array<() => void> = [];
    const view = await mount("plugins", (id) => new Promise((resolve) => {
      const seen = { ...runs.find((run) => run.id === id)!, seenAt: 9 };
      replies.push(() => {
        if (withFrames) FakeEventSource.current!.onmessage?.({
          data: JSON.stringify({ kind: "routine.run", run: seen }), lastEventId: "",
        });
        resolve(seen);
      });
    }), runs, { ...bot, messages: runs.map((run) => ({ id: run.replyMessageId, role: "bot", kind: "text", text: "Reply", at: 2 })) });
    try {
      await view.close();
      expect(box.unread).toBe(true);
      await act(async () => {
        for (const run of runs) box.dispatch!({ type: "markRoutineRunSeen", runId: run.id });
      });
      expect(replies).toHaveLength(2);
      await act(async () => { for (const reply of replies) reply(); });
      expect(view.posts.filter((post) => post === "PATCH /api/bots/ringer")).toHaveLength(1);
      expect(box.unread).toBe(false);
    } finally {
      await view.unmount();
    }
  });

  it("settles a wake that completed without a visible reply once its chat is on screen", async () => {
    const view = await mount("plugins", (runId) => ({ ...wake, id: runId, seenAt: 9 }), [wake], bot);
    try {
      expect(view.seen).toEqual([]);
      await view.close();
      await vi.waitFor(() => expect(view.seen).toEqual(["/api/routine-runs/wake/seen"]));
      await vi.waitFor(() => expect(view.posts).toContain("PATCH /api/bots/ringer"));
    } finally {
      await view.unmount();
    }
  });

  it("leaves a wake with a reply for the transcript to settle when the reply is in view", async () => {
    const view = await mount("plugins", (runId) => ({ ...wake, id: runId, seenAt: 9 }), [{ ...wake, replyMessageId: "reply" }], bot);
    try {
      await view.close();
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(view.seen).toEqual([]);
    } finally {
      await view.unmount();
    }
  });

  it("opens the wake chat from its row while a workspace covers the bot", async () => {
    const elsewhere = { ...wake, sourceThreadId: "source", replyMessageId: "reply" };
    const view = await mount("plugins", undefined, [elsewhere], bot);
    try {
      await view.close();
      await act(async () => box.dispatch!({ type: "setWorkspaceOpen", open: true }));
      await act(async () => box.dispatch!({ type: "select", id: "ringer" }));
      expect(view.posts).toEqual([]);
      await act(async () => box.dispatch!({ type: "select", id: "ringer", openWake: true }));
      await vi.waitFor(() => expect(view.posts).toEqual(["POST /api/routine-runs/wake/open"]));
    } finally {
      await view.unmount();
    }
  });
});
