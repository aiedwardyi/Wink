// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

import { AlertsRow } from "@/components/RoomAlertsRow";
import { I18nProvider } from "@/lib/i18n";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { roomAlertsOn, setRoomAlerts } from "@/lib/room-alerts";
import { watchWebPush } from "@/lib/web-push";

it("a group bell enabled during a failed save matches what the PC holds on return", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "granted" });
  const subscription = { toJSON: () => ({ endpoint: "https://push.example/one" }) };
  const pushManager = { getSubscription: async () => subscription };
  vi.stubGlobal("navigator", { userAgent: "Mobile", serviceWorker: { getRegistration: async () => ({ pushManager }) } });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY, addEventListener() {}, removeEventListener() {} }));
  let down = false;
  let missed = 0;
  let pc: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    if (path !== "/api/web-push/subscribe") return Response.json({});
    if (down) {
      missed++;
      throw new TypeError("offline");
    }
    const body = JSON.parse(String(init.body));
    pc = body.on;
    return Response.json({ ok: true, sent: body.sent });
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  setRoomAlerts("first", true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const stop = watchWebPush();
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(AlertsRow, { chat: "second" }))));
    expect(pc).toEqual(["first"]);
    const bell = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    down = true;
    await act(async () => bell.click());
    expect(missed).toBe(1);
    down = false;
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(bell.getAttribute("aria-checked")).toBe("true");
    expect(roomAlertsOn()).toEqual(["first", "second"]);
    expect(pc).toEqual(roomAlertsOn());
  } finally {
    stop?.();
    await act(async () => root.unmount());
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
