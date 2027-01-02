// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { I18nProvider, t } from "@/lib/i18n";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreRead: () => () => ({ groups: [], bots: [] }),
  useStoreDispatch: () => vi.fn(),
  useStore: () => ({ state: { config: { profile: { name: "" } }, groups: [], bots: [] }, dispatch: vi.fn() }),
}));

import { TeamRoomDialogs, TeamRoomMenuItems } from "./TeamRoomMenu";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const key = (target: Element, name: string) =>
  act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

describe("Join", () => {
  it("never sends a code the boxes no longer show", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomMenuItems, { onPick: () => {} }), createElement(TeamRoomDialogs))));
    await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent?.includes(t("teamRoom.joinMenu")))!.click());
    const boxes = () => [...document.querySelectorAll<HTMLInputElement>("[data-join-boxes] input")];
    await act(async () => {
      const event = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
      event.clipboardData = { getData: () => "ABCD2345" };
      boxes()[0].dispatchEvent(event);
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(t("teamRoom.nameRequired"));
    for (let i = boxes().length - 1; i >= 0; i--) {
      await key(boxes()[i], "Backspace");
      await key(boxes()[i], "Backspace");
    }
    expect(boxes().map((box) => box.value).join("")).toBe("");
    const name = document.querySelector<HTMLInputElement>("[data-join-name]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "Mina");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await key(name, "Enter");
    expect(fetch).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it.each([
    ["민@수", "accounts.name.invalidCharacter"],
    ["가".repeat(37), "groupWizard.nameTooLong"],
  ] as const)("never saves another name than the one typed (%s)", async (typed, sentence) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const root = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => root.render(createElement(I18nProvider, null, createElement(TeamRoomMenuItems, { onPick: () => {} }), createElement(TeamRoomDialogs))));
    await act(async () => [...document.querySelectorAll("button")].find((button) => button.textContent?.includes(t("teamRoom.joinMenu")))!.click());
    const name = document.querySelector<HTMLInputElement>("[data-join-name]")!;
    const write = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, value);
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await write(typed);
    const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => "ABCD2345" } });
    await act(async () => void document.querySelector("[data-join-boxes] input")!.dispatchEvent(paste));
    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(t(sentence, { max: 36 }));
    expect(name.value).toBe(typed);
    await write("민수");
    await key(name, "Enter");
    expect(fetch.mock.calls[0]).toEqual(["/api/config", expect.objectContaining({ method: "PUT", body: JSON.stringify({ profile: { name: "민수" } }) })]);
    await act(async () => root.unmount());
  });
});
