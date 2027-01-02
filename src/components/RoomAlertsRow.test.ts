import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import * as usageStats from "@/lib/usage-stats";
import { phoneAlerts, ROOM_ALERTS_ON_KEY, roomAlertsOn, setPhoneAlerts, setRoomAlerts, type PhoneAlerts } from "@/lib/room-alerts";
import { AlertsRow } from "./RoomAlertsRow";

const mock = vi.hoisted(() => ({
  phone: true,
  supported: true,
  enable: vi.fn<(who: string) => void>(),
  sync: vi.fn<(off?: string) => Promise<void>>(),
}));
vi.mock("@/lib/use-phone-swipe", () => ({ useIsPhone: () => mock.phone }));
vi.mock("@/lib/web-push", () => ({ webPushSupported: () => mock.supported, checkWebPush: () => {}, enableWebPush: mock.enable, syncWebPushRooms: mock.sync }));

let root: Root;
const button = () => document.querySelector<HTMLButtonElement>('[role="switch"]')!;
const on = () => button().getAttribute("aria-checked") === "true" ? "on" : "off";
const note = () => document.querySelector('[role="alert"]')?.textContent;
const tap = () => act(async () => button().click());
const render = (chat = "room") => act(async () => root.render(createElement(I18nProvider, null, createElement(AlertsRow, { chat }))));
const push = (next: Partial<PhoneAlerts>) => act(async () => setPhoneAlerts(next));
const fail = () => push({ wishes: [], failed: { cause: new Error("subscription failed"), wishes: phoneAlerts().wishes } });

beforeEach(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  localStorage.clear();
  persistPreference("en");
  mock.phone = true;
  mock.supported = true;
  mock.enable.mockReset().mockImplementation((who) => setPhoneAlerts({ wishes: [who] }));
  mock.sync.mockReset().mockImplementation(async (off) => setPhoneAlerts({ wishes: phoneAlerts().wishes.filter((who) => who !== off) }));
  setPhoneAlerts({ state: "off", permission: "granted", wishes: [], failed: undefined });
  root = createRoot(document.body.appendChild(document.createElement("div")));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each(["off", "blocked"] as const)("shows on immediately while push is %s, then keeps the enabled result", async (state) => {
  setPhoneAlerts({ state });
  await render();
  expect(on()).toBe("off");
  await tap();
  expect(on()).toBe("on");
  expect(button().getAttribute("aria-label")).toBe("Turn off alerts for this group");
  expect(mock.enable).toHaveBeenCalledExactlyOnceWith("room");
  await push({ state: "on", wishes: [] });
  expect(on()).toBe("on");
  expect(roomAlertsOn()).toContain("room");
  await tap();
  expect(on()).toBe("off");
  expect(roomAlertsOn()).not.toContain("room");
  expect(mock.enable).toHaveBeenCalledOnce();
});

it.each([
  ["en", "default", "Answer the question about notifications. If you don't see one, allow notifications for Wink in the settings of your phone or browser."],
  ["ko", "default", "알림을 허용할지 묻는 질문에 답해 주세요. 질문이 안 보이면 휴대폰이나 브라우저 설정에서 Wink 알림을 허용해 주세요."],
  ["en", "denied", "Notifications are off for Wink in this browser. You can turn them on in the browser's settings."],
  ["ko", "denied", "이 브라우저에서 Wink 알림이 꺼져 있어요. 브라우저 설정에서 켤 수 있어요."],
] as const)("says in its own row what the wish waits for, until a tap takes it back (%s, %s)", async (locale, permission, sentence) => {
  persistPreference(locale);
  setPhoneAlerts({ permission, state: permission === "denied" ? "blocked" : "off" });
  await render();
  expect(note()).toBeUndefined();
  await tap();
  expect([on(), note()]).toEqual(["on", sentence]);
  await tap();
  expect([on(), note()]).toEqual(["off", undefined]);
  expect(mock.sync).toHaveBeenCalledExactlyOnceWith("room");
});

it("keeps the Samsung hint in the row and leaves the group's switch off", async () => {
  setPhoneAlerts({ state: "samsung", permission: "default" });
  await render();
  expect(document.body.textContent).toContain("Samsung Internet can't send alerts to this app.");
  expect(button().disabled).toBe(true);
  await tap();
  expect(on()).toBe("off");
  expect(mock.enable).not.toHaveBeenCalled();
  expect(roomAlertsOn()).toEqual([]);
});

it("reverts a failed attempt with its reason, and takes that along when it closes", async () => {
  await render();
  await tap();
  await act(async () => setRoomAlerts("room", false));
  await fail();
  expect([on(), note()]).toEqual(["off", "Could not turn on phone notifications."]);
  await act(async () => root.render(null));
  await render();
  expect(note()).toBeUndefined();
});

it("does not apply a failed attempt to a different room", async () => {
  await render();
  await tap();
  await render("other");
  await fail();
  expect([on(), note()]).toEqual(["off", undefined]);
});

it("keeps a later off tap when notifications come on", async () => {
  await render();
  await tap();
  await tap();
  await push({ state: "on" });
  expect(on()).toBe("off");
  expect(roomAlertsOn()).not.toContain("room");
});

it("asks again on every turn-on tap while an earlier one still waits", async () => {
  await render();
  await tap();
  await tap();
  await tap();
  expect(on()).toBe("on");
  expect(mock.enable).toHaveBeenCalledTimes(2);
});

it("toggles an existing push subscription without requesting permission again", async () => {
  setPhoneAlerts({ state: "on" });
  await render();
  expect(on()).toBe("off");
  await tap();
  expect(on()).toBe("on");
  await tap();
  expect(on()).toBe("off");
  expect(mock.enable).not.toHaveBeenCalled();
  expect(mock.sync).toHaveBeenCalledTimes(2);
});

it("ignores a late initial read after a tap", async () => {
  setPhoneAlerts({ state: null });
  await render();
  await tap();
  await push({ state: "off" });
  expect(on()).toBe("on");
});

it.each([false, true])("toggles local alerts without push when desktop is %s", async (desktop) => {
  mock.phone = !desktop;
  mock.supported = desktop;
  await render();
  expect(on()).toBe("off");
  await tap();
  expect(on()).toBe("on");
  expect(JSON.parse(localStorage.getItem(ROOM_ALERTS_ON_KEY)!)).toEqual(["room"]);
  await tap();
  expect(on()).toBe("off");
  expect(mock.enable).not.toHaveBeenCalled();
  expect(mock.sync).not.toHaveBeenCalled();
});

it.each(["pointerup", "pointercancel", "pointerout"])("keeps the switch off across touch %s until a click", async (type) => {
  await render();
  const pointer = (name: string) => {
    const event = new Event(name, { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: "touch" });
    button().dispatchEvent(event);
  };
  await act(async () => pointer("pointerdown"));
  expect(button().getAttribute("aria-checked")).toBe("false");
  await act(async () => pointer(type));
  expect(button().getAttribute("aria-label")).toBe("Turn on alerts for this group");
  expect(on()).toBe("off");
  expect(mock.enable).not.toHaveBeenCalled();
});

it("does not toggle the desktop switch on mouse down", async () => {
  mock.phone = false;
  await render();
  const event = new Event("pointerdown", { bubbles: true });
  Object.defineProperty(event, "pointerType", { value: "mouse" });
  await act(async () => button().dispatchEvent(event));
  expect(button().getAttribute("aria-label")).toBe("Turn on alerts for this group");
});

it.each([true, false])("starts off for a group never touched, also with the old switched-off list (phone: %s)", async (phone) => {
  mock.phone = phone;
  setPhoneAlerts({ state: "on" });
  localStorage.setItem("openmausbot.roomAlertsOff.v1", JSON.stringify(["quiet"]));
  for (const chat of ["quiet", "never-touched"]) {
    await render(chat);
    expect(on()).toBe("off");
  }
  await tap();
  await act(async () => root.render(null));
  await render("never-touched");
  expect(on()).toBe("on");
  await render("quiet");
  expect(on()).toBe("off");
});

it("counts a toggle as room-alerts", async () => {
  const track = vi.spyOn(usageStats, "trackScreen").mockImplementation(() => {});
  setPhoneAlerts({ state: "on" });
  await render();
  expect(track).not.toHaveBeenCalledWith("room-alerts");
  await tap();
  expect(track).toHaveBeenCalledWith("room-alerts");
});
