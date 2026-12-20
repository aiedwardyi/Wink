// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { launchNoteText } from "../../server/launch-note";
import { Store, type Message } from "../../server/store";
import { workerRows } from "../../server/thread-sync";
import { StoreProvider, useStore } from "@/state/store";
import { ChatView, clearLivePaneCache } from "./ChatView";
import { useSharedWorkers, WorkerPage } from "./WorkerRows";

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() { FakeEventSource.last = this; }
}

const onOpenTerminalPane = vi.fn();
function Chat() {
  const bot = useStore().state.bots[0];
  const source = useSharedWorkers(bot?.threadId);
  return bot ? createElement(Fragment, null,
    createElement(ChatView, { bot, onOpenTerminalPane }),
    createElement(WorkerPage, { source, maximized: false, onClose: vi.fn() })) : null;
}

afterEach(() => {
  clearLivePaneCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([false, true])("keeps imported helpers working without local panes on phone=%s", async phone => {
  const server = new Store(() => ({ instanceId: "inst", model: "m" }));
  const bot = server.createBot({ name: "Ada" }, { seedMessages: false });
  const { threadId } = bot;
  const rows: Message[] = [{ id: "ask", parentId: null, role: "user", kind: "text", text: "Go", at: 1 }];
  for (const [i, label] of ["Check | GPT 5.5 | high", "Build | Sonnet | high", "Test | script"].entries()) {
    const sessionId = `abc0000${i}-1111-4111-8111-111111111111`;
    const text = await launchNoteText({ url: "http://localhost", token: "test" }, bot.id, sessionId, async () => Response.json({ sessionId, label }));
    rows.push({ id: `launch-${i}`, parentId: rows.at(-1)!.id, at: 2 + i, role: "bot", kind: "launch", text: text! });
  }
  rows.push({ id: "report", parentId: "launch-2", at: 5, role: "bot", kind: "note", text: "[pane abc00002] [Test | script] from Ada (ada): DONE Test branch=x sha=y dirty=no" });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(window, "matchMedia").mockImplementation(query => ({ matches: phone && query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  const readBot = vi.fn(async () => ({ panes: [] }));
  if (!phone) vi.stubGlobal("ogb", { platform: "win32", terminal: { readBot } });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [{ ...bot, messages: [] }], groups: [], computerControl: {} });
    if (url.includes("/terminal?panes=1")) return Response.json(await readBot());
    if (url === "/api/config" || url === "/api/routines") return Response.json({});
    return Response.json({}, { status: 404 });
  }));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const emit = (frame: object) => FakeEventSource.last.onmessage!({ data: JSON.stringify(frame), lastEventId: "" });
  try {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Chat))));
    await act(async () => emit({ kind: "hello", resumed: false, cursor: "c1" }));
    const project = workerRows(threadId, row => row, "here", "", () => "away");
    server.onChange(change => {
      if (change.type === "message.patch") emit({ ...change, kind: change.type, message: project(change.message) });
      if (change.type === "message" || change.type === "thread") emit({ ...change, kind: change.type });
    });
    await act(async () => {
      server.adoptSyncedTask(bot.id, { threadId, title: "Work", createdAt: 1 }, rows, "report");
    });
    const states = (selector: string) => Array.from(host.querySelectorAll(`${selector} [data-worker-state]`), el => el.textContent);
    expect(readBot).toHaveBeenCalled();
    expect(states("[data-worker-run]")).toEqual(["Working", "Working", "Done"]);
    expect(host.querySelector("[data-worker-badge]")?.textContent).toBe("2");
    expect(states("[data-worker-list]")).toEqual(["Working", "Working"]);
    expect(host.querySelector("[data-worker-list] li button")).toBeNull();
    const update = (id: string, state: NonNullable<Message["workerActivity"]>["state"]) => {
      server.patchRow(threadId, id, { workerActivity: { state, at: 6 } });
    };
    await act(async () => {
      update("launch-0", "waiting");
      update("launch-2", "failed");
    });
    expect(states("[data-worker-run]")).toEqual(["Waiting", "Working", "Done"]);
    expect(states("[data-worker-list]")).toEqual(["Waiting", "Working"]);
    await act(async () => {
      update("launch-0", "ended");
      update("launch-1", "failed");
    });
    expect(states("[data-worker-run]")).toEqual(["Ended", "Didn't finish", "Done"]);
    expect(host.querySelectorAll("[data-worker-run] [data-worker-state=failed]")).toHaveLength(1);
    expect(states("[data-worker-list]")).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
