// @vitest-environment happy-dom
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RoutineManager } from "../../server/routines";
import { ringingRuns } from "@/lib/routine-ring";

import { StoreProvider, useStore, type Action } from "./store";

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
  status: "completed",
  manual: false,
  sourceThreadId: "ringer-thread",
  createdAt: 1,
};

const box: { plugins: boolean; appSettings: boolean; runs: number; ringing: number; dispatch: ((action: Action) => void) | null } = {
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

async function mount(kind: "plugins" | "appSettings", markSeen?: (runId: string) => unknown, runs = [run]) {
  const seen: string[] = [];
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const url = String(path);
    if (url.includes("/seen")) seen.push(url);
    if (url.includes("/seen") && markSeen) return Response.json({ run: await markSeen(url.split("/")[3]!) });
    if (url.startsWith("/api/bots")) {
      return Response.json({ bots: [{ id: "ringer", threadId: "ringer-thread", name: "ringer", messages: [] }], groups: [] });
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
    covered: () => kind === "plugins" ? box.plugins : box.appSettings,
    close: () => act(async () => setOpen(false)),
    cover: () => act(async () => setOpen(true)),
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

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
