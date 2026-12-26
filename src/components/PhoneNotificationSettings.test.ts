import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => ({ pc: vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>() }));
vi.mock("@/lib/use-phone-swipe", () => ({ useIsPhone: () => true }));
vi.mock("@/state/store", async () => ({
  api: (await vi.importActual<typeof import("@/lib/api-request")>("@/lib/api-request")).request,
  useStore: () => ({ state: { error: null, selectedId: "b1" }, dispatch: () => {} }),
}));

const UNREACHED = "Can't reach Wink. Check your connection.";
const BLOCKED = "Notifications are off for Wink in this browser. You can turn them on in the browser's settings.";
const QUESTION = {
  en: "Answer the question about notifications. If you don't see one, allow notifications for Wink in the settings of your phone or browser.",
  ko: "알림을 허용할지 묻는 질문에 답해 주세요. 질문이 안 보이면 휴대폰이나 브라우저 설정에서 Wink 알림을 허용해 주세요.",
};
const CONNECTING = { en: "Connecting to Wink.", ko: "Wink에 연결하고 있어요." };
const FAILED = "Could not turn on phone notifications.";
const ROWS = ["settings", "group"] as const;
const WAYS = ["the browser says so", "Wink is seen again"] as const;
const SUBSCRIBE = "/api/web-push/subscribe";

class Worker {
  state = "installing";
  listeners: Array<() => void> = [];
  addEventListener(_type: string, listener: () => void) {
    this.listeners.push(listener);
  }
  become(state: string) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

interface Held {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer };
  toJSON: () => object;
  unsubscribe: () => Promise<boolean>;
}
type Key = { applicationServerKey: Uint8Array<ArrayBuffer> };

let root: Root;
let stop: (() => void) | undefined;
let page: Awaited<ReturnType<typeof load>>;
let installing: Worker;
let registration: { active: object | null; installing: Worker | null; waiting: null; pushManager: object } | undefined;
let held: Held | null;
let made: number;
let pcKey: string;
let kept: Map<string, { on: string[]; muted: boolean }>;
let asked: Array<(answer: NotificationPermission) => void>;
let permissions: EventTarget;
/** The PC's answers are read once this has ended. */
let arrived: Promise<void> | undefined;
const register = vi.fn<() => Promise<unknown>>();
const subscribe = vi.fn<(key: Key) => Promise<Held>>();

function make({ applicationServerKey }: Key): Held {
  const endpoint = `https://push.example/${++made}`;
  const own: Held = {
    endpoint,
    options: { applicationServerKey: applicationServerKey.buffer },
    toJSON: () => ({ endpoint }),
    unsubscribe: async () => {
      if (held === own) held = null;
      return true;
    },
  };
  return own;
}

/** As a browser's: a cancel ends the call, or the reading of its answer, at once. */
const cancellable = <T,>(init: RequestInit | undefined, work: () => Promise<T>) =>
  new Promise<T>((resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener("abort", () => reject(signal.reason));
    work().then(resolve, reject);
  });

async function load() {
  vi.resetModules();
  return {
    ...(await import("@/lib/i18n")),
    ...(await import("@/lib/room-alerts")),
    ...(await import("@/lib/web-push")),
    ...(await import("@/lib/signed-out")),
    ...(await import("./PhoneNotificationSettings")),
    ...(await import("./RoomAlertsRow")),
  };
}

const show = (row: (typeof ROWS)[number] | null) =>
  act(async () => root.render(row && createElement(page.I18nProvider, null, createElement(row === "group" ? page.AlertsRow : page.PhoneNotificationSettings, { chat: "room" }))));

/** Wink opened anew, with this row on screen. */
async function open(row: (typeof ROWS)[number], locale: "en" | "ko" = "en") {
  stop?.();
  page = await load();
  page.persistPreference(locale);
  await act(async () => {
    stop = page.watchWebPush();
  });
  await show(row);
}

const tap = (at = 0) => act(async () => document.querySelectorAll("button")[at]!.click());
const allow = (permission: NotificationPermission = "granted") => void Object.assign(Notification, { permission });
const answer = (ask: number, permission: NotificationPermission) => act(async () => {
  if (permission !== "default") allow(permission);
  asked[ask]!(permission);
});
const allowOutside = (permission: NotificationPermission, way: (typeof WAYS)[number] = "Wink is seen again") => act(async () => {
  allow(permission);
  if (way === "the browser says so") permissions.dispatchEvent(new Event("change"));
  else document.dispatchEvent(new Event("visibilitychange"));
});

/** A switch elsewhere saves. Its end is not waited for. */
async function sync(change = () => {}) {
  let ended!: Promise<"saved" | "failed">;
  await act(async () => {
    change();
    ended = page.syncWebPushRooms().then(() => "saved", () => "failed");
  });
  return { ended };
}

/** Holds the next call of `path`, on its way to the PC or back. One that is cancelled or lost on its way there never arrives. */
function hold(path: string, way: "there" | "back" = "there") {
  let go!: (lost?: Error) => void;
  const gate = new Promise<void>((resolve, reject) => { go = (lost) => (lost ? reject(lost) : resolve()); });
  const reach = mock.pc.getMockImplementation()!;
  let waits = false;
  mock.pc.mockImplementation(async (called, init) => {
    if (called !== path || waits) return reach(called, init);
    waits = true;
    const answer = way === "back" ? await reach(called, init) : undefined;
    await gate;
    return answer ?? (init?.signal?.aborted ? undefined : reach(called, init));
  });
  return (lost?: Error) => act(async () => go(lost));
}

/** The PC gets every call of `path` from now on, and its answers are lost. */
function lose(path: string) {
  const reach = mock.pc.getMockImplementation()!;
  mock.pc.mockImplementation(async (called, init) => {
    const answer = await reach(called, init);
    if (called === path) throw new Error("answer lost");
    return answer;
  });
  return () => void mock.pc.mockImplementation(reach);
}

const note = () => document.querySelector('[role="alert"], [role="status"]')?.textContent;
const row = () => ({
  state: document.querySelector<HTMLElement>("[data-web-push-state]")!.dataset.webPushState,
  gray: document.querySelector("button")?.disabled,
  note: note(),
});
const group = () => ({ on: document.querySelector("button")!.getAttribute("aria-checked") === "true", note: note() });
const calls = (path: string) => mock.pc.mock.calls.filter(([called]) => called === path);
/** What the PC does for the address this browser listens on. */
const rings = () => (held ? kept.get(held.endpoint) : undefined);
const nothing = () => expect([held, kept.size]).toEqual([null, 0]);
const once = () => expect([subscribe.mock.calls.length, calls(SUBSCRIBE).length]).toEqual([1, 1]);

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  made = 0;
  held = null;
  pcKey = "BAAA";
  kept = new Map();
  mock.pc.mockReset().mockImplementation(async (path, init) => {
    const { endpoint, on, muted } = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === SUBSCRIBE) kept.set(endpoint, { on, muted });
    if (path === "/api/web-push/unsubscribe") kept.delete(endpoint);
    return { publicKey: pcKey };
  });
  arrived = undefined;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => cancellable(init, async () => {
    const body = await mock.pc(path, init);
    return { ok: true, status: 200, json: () => cancellable(init, async () => { await arrived; return body; }) };
  }));
  installing = new Worker();
  subscribe.mockReset().mockImplementation(async (key) => (held ??= make(key)));
  const pushManager = { getSubscription: async () => held, subscribe };
  registration = { active: {}, installing: null, waiting: null, pushManager };
  register.mockReset().mockImplementation(async () => (registration ??= { active: null, installing, waiting: null, pushManager }));
  asked = [];
  vi.stubGlobal("Notification", {
    permission: "default",
    requestPermission: () => (Notification.permission === "default" ? new Promise((resolve) => asked.push(resolve)) : Promise.resolve(Notification.permission)),
  });
  Object.assign(window, { isSecureContext: true, PushManager: class {} });
  permissions = new window.EventTarget();
  Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => permissions } });
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { register, getRegistration: async () => registration } });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  stop?.();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  vi.unstubAllGlobals();
});

const failInstall = () => act(async () => {
  registration = undefined;
  installing.become("redundant");
});

it("turns on once the worker is active", async () => {
  allow();
  registration = undefined;
  await open("settings");
  await tap();
  expect(row()).toEqual({ state: "off", gray: false, note: CONNECTING.en });
  await act(async () => {
    registration!.active = installing;
    installing.become("activating");
  });
  expect(row()).toMatchObject({ state: "on", note: undefined });
});

it("says so at once when the worker cannot install, and a later tap turns on", async () => {
  allow();
  registration = undefined;
  await open("settings");
  await tap();
  await failInstall();
  expect(row()).toEqual({ state: "off", gray: false, note: UNREACHED });
  installing = new Worker();
  await tap();
  await act(async () => {
    registration!.active = installing;
    installing.become("activated");
  });
  expect(row()).toMatchObject({ state: "on", note: undefined });
});

it("says so when the worker's own file does not come", async () => {
  allow();
  registration = undefined;
  register.mockRejectedValue(new TypeError("Failed to register a ServiceWorker"));
  await open("settings");
  await tap();
  expect(row()).toEqual({ state: "off", gray: false, note: UNREACHED });
});

it("uses the worker already there while an update of it is stuck", async () => {
  allow();
  register.mockReturnValue(new Promise(() => {}));
  await open("settings");
  await tap();
  expect(row()).toMatchObject({ state: "on", note: undefined });
});

it.each(["en", "ko"] as const)("says what to do while the browser's question is open or was put away, and a tap asks again (%s)", async (locale) => {
  await open("settings", locale);
  await tap();
  expect(row()).toEqual({ state: "off", gray: false, note: QUESTION[locale] });
  await answer(0, "default");
  expect(row()).toEqual({ state: "off", gray: false, note: QUESTION[locale] });
  await tap();
  expect(asked).toHaveLength(2);
});

it.each(ROWS.flatMap((where) => WAYS.map((way) => [where, way] as const)))("turns on without another tap when allowed outside the question (%s, %s)", async (where, way) => {
  await open(where);
  await tap();
  await answer(0, "default");
  await allowOutside("granted", way);
  expect(rings()).toEqual({ on: where === "group" ? ["room"] : [], muted: false });
  expect(note()).toBeUndefined();
  once();
});

it.each(ROWS)("turns on after Block when it is allowed in the settings, and the blocked sentence goes (%s)", async (where) => {
  await open(where);
  await tap();
  await answer(0, "denied");
  expect(document.body.textContent).toContain(BLOCKED);
  await allowOutside("granted");
  expect(rings()).toBeDefined();
  expect(document.body.textContent).not.toContain(BLOCKED);
  once();
});

it.each([["while Settings is open", false], ["when Settings is opened again", true]] as const)("offers Enable again %s once a block nobody waits on is lifted", async (_name, reopened) => {
  allow("denied");
  await open("settings");
  expect(row()).toEqual({ state: "blocked", gray: undefined, note: undefined });
  if (reopened) {
    await show(null);
    allow("default");
    await show("settings");
  } else await allowOutside("default");
  expect(row()).toEqual({ state: "off", gray: false, note: undefined });
});

it("still waits for the answer when Settings was closed and opened again", async () => {
  await open("settings");
  await tap();
  await show(null);
  await show("settings");
  expect(row().note).toBe(QUESTION.en);
  await show(null);
  await answer(0, "granted");
  await show("settings");
  expect(row()).toMatchObject({ state: "on", note: undefined });
  once();
});

it.each(ROWS)("turns on once when two questions are answered and the browser says so too (%s)", async (where) => {
  await open(where);
  await tap();
  await tap();
  if (where === "group") await tap();
  await act(async () => asked.forEach((resolve) => (allow(), resolve("granted"))));
  await allowOutside("granted", "the browser says so");
  expect(rings()).toBeDefined();
  once();
});

it("shows a group's wish at once, and a second tap takes it back before Allow", async () => {
  await open("group");
  await tap();
  expect(group()).toEqual({ on: true, note: QUESTION.en });
  await tap();
  expect(group()).toEqual({ on: false, note: undefined });
  await answer(0, "granted");
  expect(group()).toEqual({ on: false, note: undefined });
  expect(subscribe).not.toHaveBeenCalled();
  nothing();
});

it.each(["/api/web-push", SUBSCRIBE])("leaves nothing behind when a group is switched off again while %s is under way", async (path) => {
  allow();
  const letGo = hold(path);
  await open("group");
  await tap();
  await tap();
  await letGo();
  expect(group()).toEqual({ on: false, note: undefined });
  nothing();
});

it("says in the group's own row why it failed, and a later tap tries anew", async () => {
  allow();
  registration = undefined;
  await open("group");
  await tap();
  expect(group()).toEqual({ on: true, note: undefined });
  await failInstall();
  expect(group()).toEqual({ on: false, note: UNREACHED });
  installing = new Worker();
  await tap();
  expect(group()).toEqual({ on: true, note: undefined });
});

it.each(ROWS)("connects nothing when signed out before Allow (%s)", async (where) => {
  await open(where);
  await tap();
  vi.stubGlobal("caches", { delete: async () => true });
  vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
  await act(async () => page.leaveSignedOut());
  await answer(0, "granted");
  expect(subscribe).not.toHaveBeenCalled();
  nothing();
});

it("stays off when turned off while a save is under way, whatever its late answer says", async () => {
  allow();
  await open("settings");
  await tap();
  const letGo = hold(SUBSCRIBE);
  await sync();
  await tap(1);
  pcKey = "BBBB";
  await letGo();
  expect(row()).toMatchObject({ state: "off", note: undefined });
  expect(subscribe).toHaveBeenCalledOnce();
  nothing();
});

it.each(ROWS)("stays off when turned off while the answer of the save on opening is still arriving (%s)", async (where) => {
  allow();
  await open(where);
  await tap();
  let finish!: () => void;
  arrived = new Promise((resolve) => { finish = resolve; });
  await open("settings");
  let wake!: () => void;
  const awake = new Promise<void>((resolve) => { wake = resolve; });
  Object.assign(navigator.serviceWorker, { getRegistration: async () => { await awake; return registration; } });
  await tap(1);
  await act(async () => wake());
  await act(async () => finish());
  expect(row()).toMatchObject({ state: "off", note: undefined });
  nothing();
  await open("settings");
  expect(row().state).toBe("off");
});

it("keeps the newest choice when an older save is still under way", async () => {
  allow();
  await open("settings");
  await tap();
  const letGo = hold(SUBSCRIBE);
  await sync(() => page.setRoomAlerts("room", true));
  expect(calls(SUBSCRIBE)).toHaveLength(2);
  await sync(() => {
    page.setRoomAlerts("room", false);
    page.setAllNotifications(false);
  });
  await letGo();
  expect(rings()).toEqual({ on: [], muted: true });
});

it("ends a cancelled save as the newest one ends", async () => {
  allow();
  await open("settings");
  await tap();
  const letGo = hold(SUBSCRIBE);
  const older = await sync();
  mock.pc.mockRejectedValue(new Error("no answer"));
  const newer = await sync();
  await letGo();
  expect([await older.ended, await newer.ended]).toEqual(["failed", "failed"]);
});

it("takes a change along that is made while it connects", async () => {
  allow();
  const letGo = hold("/api/web-push");
  await open("settings");
  await tap();
  await sync(() => page.setAllNotifications(false));
  await letGo();
  expect(rings()).toEqual({ on: [], muted: true });
  once();
});

it("shows Off when the PC's key has changed, and only a tap on Enable replaces the subscription", async () => {
  allow();
  const old = (held = make({ applicationServerKey: new Uint8Array([4, 0, 0]) }));
  pcKey = "BBBB";
  await open("settings");
  expect(row()).toEqual({ state: "off", gray: false, note: undefined });
  expect([held, subscribe.mock.calls.length]).toEqual([old, 0]);
  await tap();
  expect(row()).toMatchObject({ state: "on", note: undefined });
  expect([...kept.keys()]).toEqual([held!.endpoint]);
  expect(held).not.toBe(old);
});

it.each([["en", "/api/web-push"], ["ko", SUBSCRIBE]] as const)("joins the save under way on a second tap, and says that it connects (%s, %s)", async (locale, path) => {
  allow();
  const letGo = hold(path);
  await open("settings", locale);
  await tap();
  await tap();
  expect(row()).toEqual({ state: "off", gray: false, note: CONNECTING[locale] });
  await letGo();
  expect(row()).toMatchObject({ state: "on", note: undefined });
  expect(calls("/api/web-push").map(([, init]) => init?.cache)).toEqual(["no-store"]);
  once();
});

it.each([["Settings while a group connects", "group", "settings"], ["a group chosen before while Settings connects", "settings", "group"]] as const)("joins the save under way from %s", async (_name, first, second) => {
  allow();
  localStorage.setItem("openmausbot.roomAlertsOn.v1", JSON.stringify(["room", "other"]));
  const letGo = hold(SUBSCRIBE);
  await open(first);
  await tap();
  await show(second);
  await tap();
  await letGo();
  expect([rings(), note()]).toEqual([{ on: ["room", "other"], muted: false }, undefined]);
  expect(calls("/api/web-push")).toHaveLength(1);
  once();
});

it.each(ROWS)("keeps the subscription when the PC's answer is lost, and the next open sends it again (%s)", async (where) => {
  allow();
  const letGo = hold(SUBSCRIBE, "back");
  await open(where);
  await tap();
  if (where === "settings") await tap();
  await letGo(new Error("answer lost"));
  expect(note()).toBe(FAILED);
  expect(rings()).toBeDefined();
  await open("settings");
  expect(row()).toMatchObject({ state: "on", note: undefined });
  expect([rings(), made]).toEqual([{ on: [], muted: false }, 1]);
});

it.each(["/api/web-push", SUBSCRIBE])("keeps a subscription that may ring already when a group's save loses the answer of %s", async (path) => {
  allow();
  hold(SUBSCRIBE, "back");
  await open("settings");
  await tap();
  const find = lose(path);
  await show("group");
  await tap();
  expect(group()).toEqual({ on: false, note: FAILED });
  expect(rings()).toBeDefined();
  find();
  await open("settings");
  expect(row()).toMatchObject({ state: "on", note: undefined });
  expect([rings(), made]).toEqual([{ on: [], muted: false }, 1]);
});

it("keeps a subscription that rings when a group is switched on and off before its row knows that it does", async () => {
  allow();
  await open("settings");
  await tap();
  let read!: () => void;
  const slow = new Promise<void>((resolve) => { read = resolve; });
  Object.assign(registration!.pushManager, { getSubscription: () => slow.then(() => held) });
  await open("group");
  await tap();
  await tap();
  await act(async () => read());
  expect(group()).toEqual({ on: false, note: undefined });
  expect(rings()).toEqual({ on: [], muted: false });
});

it("turns on without the failure's sentence once a later save gets through", async () => {
  allow();
  const letGo = hold(SUBSCRIBE, "back");
  await open("settings");
  await tap();
  await letGo(new Error("answer lost"));
  await sync(() => page.setAllNotifications(false));
  expect(row()).toMatchObject({ state: "on", note: undefined });
  expect(rings()).toEqual({ on: [], muted: true });
});

it("keeps the other groups' alerts when a group is switched on after a lost answer, and off again before it is on", async () => {
  allow();
  localStorage.setItem("openmausbot.roomAlertsOn.v1", JSON.stringify(["other"]));
  const letGo = hold(SUBSCRIBE, "back");
  await open("settings");
  await tap();
  await letGo(new Error("answer lost"));
  hold(SUBSCRIBE, "back");
  await show("group");
  await tap();
  await tap();
  expect(group()).toEqual({ on: false, note: undefined });
  expect(rings()).toEqual({ on: ["other"], muted: false });
});

it.each(ROWS)("leaves nothing behind when signed out while it connects (%s)", async (where) => {
  allow();
  const letGo = hold(SUBSCRIBE);
  await open(where);
  await tap();
  vi.stubGlobal("caches", { delete: async () => true });
  vi.stubGlobal("fetch", async () => Promise.reject(new TypeError("Failed to fetch")));
  await act(async () => page.leaveSignedOut());
  await letGo(new Error("signed out"));
  nothing();
});

it.each(ROWS)("says so instead of On when the permission is withdrawn while it saves, and turns on once it is allowed again (%s)", async (where) => {
  allow();
  const letGo = hold(SUBSCRIBE, "back");
  await open(where);
  await tap();
  await allowOutside("denied");
  held = null;
  await letGo();
  expect(document.body.textContent).toContain(BLOCKED);
  await allowOutside("granted");
  expect(rings()).toEqual({ on: where === "group" ? ["room"] : [], muted: false });
  expect(document.body.textContent).not.toContain(BLOCKED);
});

it.each([["stays on", false], ["stays off once turned off", true]] as const)("%s when the browser ends an older try late", async (_name, turnedOff) => {
  allow();
  let end!: () => void;
  subscribe.mockImplementationOnce((key) => new Promise((resolve) => { end = () => resolve((held ??= make(key))); }));
  await open("settings");
  await tap();
  await sync(() => page.setRoomAlerts("room", true));
  expect(row().state).toBe("on");
  if (turnedOff) await tap(1);
  await act(async () => end());
  expect(row().state).toBe(turnedOff ? "off" : "on");
  if (turnedOff) nothing();
  else expect(rings()).toBeDefined();
});

it("stays off, also when opened again, when the PC could not be told", async () => {
  allow();
  mock.pc.mockImplementation(async (path) => {
    if (path === SUBSCRIBE) throw new Error("no");
    return { publicKey: pcKey };
  });
  await open("settings");
  await tap();
  expect(row()).toEqual({ state: "off", gray: false, note: FAILED });
  await show(null);
  await show("settings");
  expect(row()).toEqual({ state: "off", gray: false, note: undefined });
});
