// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readWebPushState, syncWebPushRooms } from "./web-push";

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
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null });
  for (const value of ["off", "on"]) {
    storage.set("omb-all-notifications", value);
    await syncWebPushRooms();
    const [path, init] = post.mock.lastCall!;
    expect(path).toBe("/api/web-push/subscribe");
    expect(JSON.parse(String(init?.body))).toEqual({ ...subscription.toJSON(), on: ["group-1"], muted: value === "off" });
  }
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
