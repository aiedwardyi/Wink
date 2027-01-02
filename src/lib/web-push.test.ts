// @vitest-environment happy-dom
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addPushSubscription, loadPushSubscriptions, pushSubscriptionSchema } from "../../server/web-push.ts";
import { readWebPushState, syncWebPushRooms } from "./web-push";
import { applyLocale } from "./i18n";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const ANDROID = "Mozilla/5.0 (Linux; Android 15; SM-S928N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";

function phone(userAgent: string, standalone: boolean) {
  vi.stubGlobal("isSecureContext", true);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: standalone && query === "(display-mode: standalone)" }) as MediaQueryList);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("syncs the device mute with the existing subscription without changing the rooms switched on", async () => {
  const post = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", post);
  const subscription = { toJSON: () => ({ endpoint: "https://push.example/a" }) };
  const pushManager = { getSubscription: async () => subscription };
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager }) } });
  const storage = new Map([["openmausbot.roomAlertsOn.v1", JSON.stringify(["group-1"])]]);
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  for (const [value, locale] of [["off", "ko"], ["on", "en"]] as const) {
    applyLocale(locale);
    storage.set("omb-all-notifications", value);
    await syncWebPushRooms();
    const [path, init] = post.mock.lastCall!;
    expect(path).toBe("/api/web-push/subscribe");
    expect(JSON.parse(String(init?.body))).toEqual({ ...subscription.toJSON(), on: ["group-1"], muted: value === "off", locale, sent: expect.any(Number) });
  }
});

it("counts its saves up for good, over pages, a clock set back and emptied storage, and sends no number when storage is blocked", async () => {
  const post = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true }));
  vi.stubGlobal("fetch", post);
  const pushManager = { getSubscription: async () => ({ toJSON: () => ({ endpoint: "https://push.example/a" }) }) };
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager }) } });
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  const clock = vi.spyOn(Date, "now");
  const save = async (now: number) => {
    clock.mockReturnValue(now);
    vi.resetModules();
    await (await import("./web-push")).syncWebPushRooms();
    return JSON.parse(String(post.mock.lastCall![1].body)).sent;
  };
  expect([await save(5_000), await save(5_000), await save(3_000)]).toEqual([5_000, 5_001, 5_002]);
  storage.clear();
  expect(await save(6_000)).toBe(6_000);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("blocked"); } });
  expect(await save(7_000)).toBeUndefined();
});

it("tells its choice once more when a higher number stands on the PC", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-web-push-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const post = vi.fn(async (_path: string, init: RequestInit) => {
    addPushSubscription(dir, pushSubscriptionSchema.parse(JSON.parse(String(init.body))), "phone-1");
    return Response.json({ ok: true, sent: loadPushSubscriptions(dir)[0]!.sent });
  });
  vi.stubGlobal("fetch", post);
  const subscription = { toJSON: () => ({ endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh: "BA", auth: "AA" } }) };
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }) } });
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) });
  const clock = vi.spyOn(Date, "now");
  const save = async (now: number, all: "on" | "off") => {
    clock.mockReturnValue(now);
    storage.set("omb-all-notifications", all);
    await syncWebPushRooms();
    const [kept] = loadPushSubscriptions(dir);
    return { muted: !!kept!.muted, sent: kept!.sent, posts: post.mock.calls.length };
  };
  expect(await save(9_000, "on")).toEqual({ muted: false, sent: 9_000, posts: 1 });
  storage.clear();
  expect(await save(5_000, "off")).toEqual({ muted: true, sent: 9_001, posts: 3 });
  expect(await save(5_000, "on")).toEqual({ muted: false, sent: 9_002, posts: 4 });
});

it.each([["another key", "BBBB"], ["this PC's key", "BAAA"]])("keeps a subscription made with %s", async (_name, publicKey) => {
  const post = vi.fn(async (_path: string, _init: RequestInit) => Response.json({ ok: true, publicKey }));
  vi.stubGlobal("fetch", post);
  const unsubscribe = vi.fn(async () => true);
  const old = { options: { applicationServerKey: new Uint8Array([4, 0, 0]).buffer }, toJSON: () => ({ endpoint: "https://push.example/old" }), unsubscribe };
  const subscribe = vi.fn();
  vi.stubGlobal("navigator", { serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => old, subscribe } }) } });
  vi.stubGlobal("localStorage", { getItem: () => null });
  await syncWebPushRooms();
  expect(post.mock.calls.map(([, init]) => JSON.parse(String(init.body)).endpoint)).toEqual(["https://push.example/old"]);
  expect([unsubscribe.mock.calls.length, subscribe.mock.calls.length]).toEqual([0, 0]);
});

describe("phone notifications without push support", () => {
  it("asks an iPhone browser tab to add Wink to the Home Screen", async () => {
    phone(IPHONE, false);
    expect("PushManager" in window).toBe(false);
    expect(await readWebPushState()).toBe("install");
  });

  it.each([["an installed iPhone app too old for push", IPHONE, true], ["an Android browser without push", ANDROID, false]])("stays unsupported for %s", async (_name, userAgent, standalone) => {
    phone(userAgent, standalone);
    expect(await readWebPushState()).toBe("unsupported");
  });
});
