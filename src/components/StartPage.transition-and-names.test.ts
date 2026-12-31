// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { closeShow } from "@/lib/show-pane";
import { endStartFlows, type StartLine } from "@/lib/start-flow";
import { StoreProvider, useStoreSelect, type Bot, type Group, type InstanceInfo } from "@/state/store";
import type { Spot } from "@/scenes/start-page/spot";

const leaveGate = vi.hoisted(() => ({ hold: null as (() => void) | null, calledWith: [] as number[] }));
vi.mock("@/scenes/start-page/stage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/scenes/start-page/stage")>();
  return {
    ...actual,
    createStage: (...args: Parameters<typeof actual.createStage>) => {
      const real = actual.createStage(...args);
      return {
        ...real,
        leave: (room: number) => {
          leaveGate.calledWith.push(room);
          if (!leaveGate.hold) return real.leave(room);
          return new Promise<void>((resolve) => {
            const release = leaveGate.hold;
            leaveGate.hold = () => {
              release?.();
              resolve();
            };
          });
        },
      };
    },
  };
});

import { ChatView } from "./ChatView";
import { StartPage } from "./StartPage";
import { startWords } from "./start-words";
import type { StartGlass } from "./use-start-glass";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const claude: InstanceInfo = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  displayName: "Claude",
  snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};

const botOf = (id: string, name: string): Bot => ({
  id,
  threadId: `thread-${id}`,
  name,
  title: "",
  description: "",
  notifications: false,
  color: "blue",
  unread: false,
  busy: false,
  activity: "idle",
  modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" },
  messages: [],
});

const roomOf = (id: string): Group => ({
  id,
  threadId: `thread-${id}`,
  name: "Bot duo",
  memberIds: ["nova", "lyra-2"],
  defaultResponder: { kind: "everyone" },
  bulletin: "",
  unread: false,
  createdAt: 0,
  messages: [],
});

let host: HTMLElement;
let unmount: (() => Promise<void>) | undefined;

beforeEach(() => {
  localStorage.clear();
  endStartFlows();
  leaveGate.hold = null;
  leaveGate.calledWith.length = 0;
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  closeShow();
  endStartFlows();
  host?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not re-place and shift the picture when transcript shrinks by StartBar height during leaving", async () => {
  const placed: Spot[] = [];
  const layer = document.createElement("div");
  const stage = {
    layer,
    films: vi.fn(async () => {}),
    show: vi.fn(),
    stand: vi.fn(),
    tilt: vi.fn(),
    place: vi.fn((spot: Spot) => { placed.push(spot); }),
    skin: vi.fn(),
    leave: vi.fn(async () => {}),
    lend: vi.fn(async () => {}),
    home: vi.fn((into: HTMLElement) => { into.append(layer); }),
    still: vi.fn(() => document.createElement("canvas")),
    stop: vi.fn(),
  };
  const glass: StartGlass = {
    stage: () => stage as unknown as ReturnType<StartGlass["stage"]>,
    now: () => stage as unknown as ReturnType<StartGlass["stage"]>,
    hear: () => {},
  };

  let onResize: ResizeObserverCallback | null = null;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(cb: ResizeObserverCallback) { onResize = cb; }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );

  let transcriptH = 704;
  let cardH = 566;
  const rect = (l: number, t: number, w: number, h: number) =>
    ({ left: l, top: t, right: l + w, bottom: t + h, width: w, height: h, x: l, y: t, toJSON: () => ({}) }) as DOMRect;

  host = document.createElement("main");
  const transcript = document.createElement("div");
  transcript.setAttribute("data-orbit-transcript", "");
  host.append(transcript);
  document.body.append(host);

  vi.spyOn(host, "getBoundingClientRect").mockImplementation(() => rect(320, 32, 1120, 868));
  vi.spyOn(transcript, "clientHeight", "get").mockImplementation(() => transcriptH);
  vi.spyOn(transcript, "getBoundingClientRect").mockImplementation(() => rect(320, 104, 1120, transcriptH));
  const origOffsetParent = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetParent");
  Object.defineProperty(HTMLElement.prototype, "offsetParent", { configurable: true, get: () => host });
  const origRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("start-card")) return rect(420, 160, 920, cardH);
    if (this.classList.contains("start-list")) return rect(448, 160, 309, cardH);
    return origRect.call(this);
  });

  const words = startWords("en");
  const handheld = new Set<StartLine>();
  const root = createRoot(transcript);
  unmount = () => act(async () => root.unmount());

  await act(async () =>
    root.render(
      createElement(StartPage, {
        glass,
        words,
        leaving: false,
        handheld,
        covered: false,
        busy: false,
        day: null,
        footer: null,
        memory: null,
        importing: false,
        onShow: () => {},
        onStart: () => {},
        onClose: () => {},
      }),
    ),
  );
  expect(placed.length).toBeGreaterThan(0);
  const beforeBox = placed.at(-1)!.box;

  // Now Start is pressed -> leaving becomes true AND StartBar (48px) shrinks the transcript & card
  await act(async () =>
    root.render(
      createElement(StartPage, {
        glass,
        words,
        leaving: true,
        handheld,
        covered: false,
        busy: false,
        day: null,
        footer: null,
        memory: null,
        importing: false,
        onShow: () => {},
        onStart: () => {},
        onClose: () => {},
      }),
    ),
  );
  placed.length = 0;
  transcriptH = 656; // -48px when StartBar mounts above composer
  cardH = 518;       // -48px (.start-card height: 100cqh - 126px)
  await act(async () => onResize?.([], {} as ResizeObserver));

  // Picture spot must stay anchored while leaving instead of hopping up 24px mid-flight.
  const shifted = placed.some((spot) => Math.abs(spot.box[3] - beforeBox[3]) > 0.001);
  if (origOffsetParent) Object.defineProperty(HTMLElement.prototype, "offsetParent", origOffsetParent);
  else delete (HTMLElement.prototype as { offsetParent?: unknown }).offsetParent;
  expect(shifted).toBe(false);
});

it("promises the actual bot name (Lyra 2) when a bot named Lyra already exists", async () => {
  const nova = botOf("nova", "Nova");
  const existingLyra = botOf("lyra-old", "Lyra");
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova, existingLyra], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (url === "/api/groups") return Response.json({ group: roomOf("room-1"), scout: "Lyra 2", lead: "Nova" });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));

  function Open() {
    const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
    return createElement(ChatView, { bot });
  }

  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = () => act(async () => root.unmount());
  await act(async () =>
    root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Open)))),
  );
  await act(async () => FakeEventSource.last?.onopen?.());
  await act(async () =>
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" }),
  );
  await act(async () => { await vi.dynamicImportSettled(); });

  const duoBtn = host.querySelector<HTMLButtonElement>('[data-start-line="duo"]')!;
  await act(async () => {
    duoBtn.dispatchEvent(new PointerEvent("pointerover", { pointerType: "mouse", bubbles: true }));
  });
  await vi.waitFor(() => expect(host.querySelector(".start-what")?.textContent).toContain("repair the game live"));
  expect(host.querySelector(".start-what")?.textContent).toContain("Lyra 2");
});

it("waits for the duo line's leave transition before switching away to the duo room", async () => {
  const nova = botOf("nova", "Nova");
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (url === "/api/groups") return Response.json({ group: roomOf("room-1"), scout: "Lyra", lead: "Nova" });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));

  function Open() {
    const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
    const room = useStoreSelect((state) => state.groups.find(({ id }) => id === state.selectedId));
    return room ? createElement("div", { "data-room": room.id }) : createElement(ChatView, { bot });
  }

  // Hold leave() open so we can verify duo waits for its own picture transition before unmounting StartPage.
  let released = false;
  leaveGate.hold = () => { released = true; };

  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  unmount = () => act(async () => root.unmount());
  await act(async () =>
    root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Open)))),
  );
  await act(async () => FakeEventSource.last?.onopen?.());
  await act(async () =>
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "s:1" }), lastEventId: "s:1" }),
  );
  await act(async () => { await vi.dynamicImportSettled(); });

  await act(async () => host.querySelector<HTMLButtonElement>('[data-start-line="duo"]')!.click());
  await vi.waitFor(() => expect(leaveGate.calledWith).toContain(3));
  // Flush microtasks so the fast /api/groups response has settled while leave() is still held.
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });

  expect(released).toBe(false);
  expect(host.querySelector("[data-room]")).toBeNull();
  expect(host.querySelector("[data-start-card]")).not.toBeNull();

  await act(async () => leaveGate.hold?.());
  await vi.waitFor(() => expect(host.querySelector("[data-room]")?.getAttribute("data-room")).toBe("room-1"));
});
