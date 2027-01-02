// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { watchWebPush } from "./web-push";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("gives a phone without alerts the kept page and the offline page too", async () => {
  const register = vi.fn(async () => ({ active: {}, pushManager: { getSubscription: async () => null } }));
  const serviceWorker = { register, getRegistration: vi.fn(async () => undefined), controller: null };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Linux; Android 16) Chrome/143 Mobile", serviceWorker });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", class { static permission = "default"; });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const stop = watchWebPush();
  expect(stop, "alerts are possible on this phone").toBeTypeOf("function");
  await vi.waitFor(() => expect(serviceWorker.getRegistration).toHaveBeenCalled());
  await new Promise((done) => setTimeout(done, 0));
  stop?.();
  expect(register).toHaveBeenCalledWith("/sw.js");
});
