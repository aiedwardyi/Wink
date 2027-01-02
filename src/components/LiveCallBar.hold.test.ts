// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { LiveCallBar, publish, type Live } from "./LiveCallBar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  useStoreDispatch: () => vi.fn(), useStore: () => ({ state: { bots: [] } }),
}));

it("holds a muted live call open with Control and Alt, then mutes again", async () => {
  const host = document.createElement("div");
  const root = createRoot(host);
  const bot = { id: "fern", name: "Fern" } as Bot;
  const snap = { status: "listening", muted: true };
  const mute = vi.fn((next: boolean) => { snap.muted = next; });
  const live = { call: { state: () => snap, subscribe: () => () => {}, mute, end: vi.fn(), resume: vi.fn() }, level: () => 0 } as Live;
  publish(bot.id, live);
  try {
    await act(async () => root.render(createElement(I18nProvider, null, createElement(LiveCallBar, { bot }))));
    expect(host.querySelector('[data-live-call="listening"]')).toBeTruthy();
    const chord = { ctrlKey: true, altKey: true, cancelable: true };
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { ...chord, code: "AltRight", key: "AltGraph" })); });
    expect(mute).not.toHaveBeenCalled();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { ...chord, code: "AltLeft", key: "Alt" })); });
    expect.soft(snap.muted).toBe(false);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keyup", { ctrlKey: true, code: "AltLeft", key: "Alt" })); });
    expect(mute.mock.calls).toEqual([[false], [true]]);
  } finally {
    await act(async () => root.unmount());
    publish(bot.id, undefined);
  }
});
