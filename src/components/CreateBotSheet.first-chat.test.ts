// What a new person's first chat needs is ready while their first sheet stands, so the chat pays for none of it.
import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo } from "@/state/store";

const mocks = vi.hoisted(() => {
  const dispatch = vi.fn();
  return { dispatch, api: vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(), state: { instances: [] as unknown[], bots: [], config: { features: { modelDial: true } } } };
});
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: mocks.api,
  useStoreDispatch: () => mocks.dispatch,
  useStoreRead: () => () => mocks.state,
  useStore: () => ({ state: mocks.state, dispatch: mocks.dispatch, chatChoice: { current: 0 } }),
}));

const loads = vi.hoisted(() => ({ page: 0, glass: 0 }));
vi.mock("./StartCard", () => {
  loads.page++;
  return { default: () => createElement("section", { "data-start-card": "" }) };
});
vi.mock("@/scenes/start-page/stage", () => ({ readyGlass: () => void loads.glass++ }));

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "available", authenticated: true },
  models: { default: "claude-opus-5-6", options: ["claude-opus-5-6", "claude-sonnet-5-6"].map((id) => ({ id, label: id })) },
  capabilities: { effortLevels: ["low", "medium", "high", "xhigh", "max"] },
};
const nova: Bot = { id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model: "claude-opus-5-6", effort: "high", mode: "pinned" } };

let host: HTMLElement;
let root: Root;
let idle: Array<() => void>;
let frames: FrameRequestCallback[];
const free = () => act(async () => { idle.splice(0).forEach((run) => run()); });
const paint = () => act(async () => { frames.splice(0).forEach((run) => run(performance.now())); });
const face = () => document.querySelector<HTMLElement>("[data-dial-warm]");

async function sheet(required: boolean, closing = false) {
  const { CreateBotSheet } = await import("./CreateBotSheet");
  await act(async () => root.render(createElement(CreateBotSheet, { required, closing })));
}

beforeEach(() => {
  vi.resetModules();
  mocks.state.instances = [claude];
  Object.assign(loads, { page: 0, glass: 0 });
  mocks.dispatch.mockClear();
  mocks.api.mockReset().mockResolvedValue({});
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: !query.includes("reduce") && query.split(", ").some((part) => !part.startsWith("(max-")),
    media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  vi.stubGlobal("Image", class { src = ""; decode = async () => undefined; });
  idle = [];
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames[id - 1] = () => undefined; });
  Object.defineProperty(window, "requestIdleCallback", { configurable: true, value: (run: () => void) => idle.push(run) });
  Object.defineProperty(window, "cancelIdleCallback", { configurable: true, value: (id: number) => { idle[id - 1] = () => undefined; } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "requestIdleCallback");
  Reflect.deleteProperty(window, "cancelIdleCallback");
});

it("draws the dial's face in a free moment of the first sheet, and none when the start page opens", async () => {
  await sheet(true);
  expect(face()).toBeNull();
  await free();
  expect(face()?.querySelectorAll(".dial-card")).toHaveLength(2);
  expect(face()?.hasAttribute("inert")).toBe(true);
  expect(face()?.style.opacity).toBe("0.004");
  for (let i = 0; i < 4; i++) await paint();
  expect(face()).toBeNull();

  const { ModelPickerControl } = await import("./ModelPicker");
  const { setStartLight } = await import("@/lib/start-flow");
  await act(async () => root.render(createElement(ModelPickerControl, { bot: nova, dial: true, store: { state: { instances: [claude], selectedId: "nova" }, dispatch: vi.fn(), refreshInstances: async () => undefined } })));
  await act(async () => setStartLight("thread-nova", "0.25"));
  expect(face()).toBeNull();
});

/** The first picture of the chat: nothing may be waited for between the press and this. */
async function firstPicture() {
  const { StartCardView } = await import("./first-card-view");
  const { useImportOffer } = await import("./ImportMemoryCard");
  const Chat = () => useImportOffer("nova", "thread-nova", true).start ? createElement(StartCardView, { bot: nova } as never) : null;
  mocks.api.mockImplementation(() => new Promise(() => {}));
  flushSync(() => root.render(createElement(Chat)));
  return host.querySelector("[data-start-card]");
}
const settle = async () => { for (let i = 0; i < 20; i++) { await free(); await act(() => new Promise<void>((done) => setTimeout(done, 5))); } };

it("has the start page standing in the first picture of the chat", async () => {
  mocks.api.mockImplementation(async (path) => path === "/api/about-you" ? { startCard: "show", sources: [], declined: false } : {});
  await sheet(true);
  await settle();
  expect(loads).toEqual({ page: 1, glass: 1 });
  expect(await firstPicture()).not.toBeNull();
});

it("builds nothing more once the chat came first", async () => {
  mocks.api.mockImplementation(async (path) => path === "/api/about-you" ? { startCard: "show", sources: [], declined: false } : {});
  await sheet(true);
  await sheet(true, true);
  await settle();
  expect(loads.glass).toBe(0);
});

it("keeps the pressed button as it was until the chat is there, and takes one press", async () => {
  await sheet(true);
  const button = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const look = () => [button.className, button.disabled, button.innerHTML];
  const before = look();
  mocks.api.mockReset().mockImplementation(() => new Promise(() => {}));
  await act(async () => button.click());
  await act(async () => button.click());
  expect(look()).toEqual(before);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector('[role="status"].sr-only')?.textContent).toBe("Adding bot…");
  expect(mocks.api.mock.calls.filter(([path]) => path === "/api/bots")).toHaveLength(1);
});

it("loads nothing of the start page for whoever closed it", async () => {
  mocks.api.mockImplementation(async (path) => path === "/api/about-you" ? { startCard: "closed", sources: [], declined: false } : {});
  await sheet(true);
  await settle();
  expect(loads).toEqual({ page: 0, glass: 0 });
  expect(await firstPicture()).toBeNull();
});

it("leaves the sheet of somebody who already has a bot alone", async () => {
  await sheet(false);
  await free();
  expect(face()).toBeNull();
});

const submitButton = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
/** The server makes the bot when `made` is called. */
function slowBot() {
  let made = () => {};
  const bot = new Promise((done) => { made = () => done({ bot: nova }); });
  mocks.api.mockImplementation((path, init) => path === "/api/bots" && init?.method === "POST" ? bot : Promise.resolve({}));
  return () => act(async () => made());
}

it("keeps what is typed while the bot is made for its chat, not for the name that was sent", async () => {
  await sheet(true);
  const made = slowBot();
  const { botDraftId, storedDraft } = await import("@/lib/drafts");
  const name = host.querySelector<HTMLInputElement>("#create-bot-name")!;
  await act(async () => submitButton().click());
  const box = document.activeElement as HTMLTextAreaElement;
  expect(box.tagName).toBe("TEXTAREA");
  expect(name.readOnly).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(box), "value")!.set!.call(box, "hello");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await made();
  expect(name.value).toBe("");
  expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "botAdded" }));
  expect(storedDraft(botDraftId("nova", "thread-nova"))).toBe("hello");
});

it("says that the press was taken when the bot takes long, and nothing when it is quick", async () => {
  await sheet(true);
  const made = slowBot();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
    await act(async () => submitButton().click());
    await wait(200);
    expect(submitButton().textContent).toBe("Start chatting");
    await wait(200);
    expect(submitButton().textContent).toBe("Adding bot…");
    expect(submitButton().querySelector(".animate-spin")).not.toBeNull();
    expect(submitButton().disabled).toBe(false);
    await made();
    await act(async () => root.render(null));
    await sheet(true);
    const quick = slowBot();
    await act(async () => submitButton().click());
    await quick();
    await sheet(true, true);
    await wait(1000);
    expect(submitButton().textContent).toBe("Start chatting");
    await act(async () => root.render(null));
    await sheet(true);
    // Its event can close the sheet before the request is answered.
    slowBot();
    await act(async () => submitButton().click());
    await sheet(true, true);
    await wait(1000);
    expect(submitButton().textContent).toBe("Start chatting");
  } finally {
    vi.useRealTimers();
  }
});

it("makes the bot once the start page stands, however late the answer about it is", async () => {
  let tell = (_body: unknown) => {};
  const asked = () => mocks.api.mock.calls.filter(([path]) => path.startsWith("/api/about-you"));
  const posted = () => mocks.api.mock.calls.filter(([path]) => path === "/api/bots");
  mocks.api.mockImplementation((path) => path === "/api/about-you" ? new Promise((done) => { tell = done; }) : Promise.resolve({ bot: nova }));
  await sheet(true);
  await act(async () => submitButton().click());
  await settle();
  expect(posted()).toHaveLength(0);
  await act(async () => tell({ startCard: "show", sources: [], declined: false }));
  await vi.waitFor(() => expect(posted()).toHaveLength(1));
  expect(loads.glass).toBe(1);
  expect(asked()).toHaveLength(1);
  expect(await firstPicture()).not.toBeNull();
});

it("lets the person in when that answer never comes", async () => {
  const limit = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
  mocks.api.mockImplementation((path, init) => path === "/api/about-you"
    ? new Promise((_done, fail) => init?.signal?.addEventListener("abort", () => fail(new Error("no answer"))))
    : Promise.resolve({ bot: nova }));
  await sheet(true);
  await act(async () => submitButton().click());
  await settle();
  expect(mocks.dispatch).not.toHaveBeenCalled();
  await act(async () => limit.abort());
  await vi.waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "botAdded" })));
  expect(loads).toEqual({ page: 0, glass: 0 });
});
