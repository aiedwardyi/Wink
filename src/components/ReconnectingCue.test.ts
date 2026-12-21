// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { applyLocale, I18nProvider } from "@/lib/i18n";
import { ReconnectingCue, ReconnectingCueProvider } from "./ReconnectingCue";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RELAY = "https://abcdefghijklmnop.getwink.dev/";
const SINCE = Date.UTC(2026, 11, 1, 21, 30);
let root: Root;
let host: HTMLDivElement;

const renderChat = (id: string | null) => act(async () => {
  const cue = id ? createElement(ReconnectingCue, { key: id }) : null;
  const connection = { connected: false, hasConnected: true, chatOpen: Boolean(id) };
  root.render(createElement(I18nProvider, null, createElement(ReconnectingCueProvider, connection, cue)));
});

const mount = async (url: string, status: { online: boolean; since?: number } = { online: false, since: SINCE }) => {
  window.location.href = url;
  const fetchMock = vi.fn(async () => Response.json(status));
  vi.stubGlobal("fetch", fetchMock);
  await renderChat("bot");
  await act(async () => { await vi.advanceTimersByTimeAsync(10_500); });
  return fetchMock;
};

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  applyLocale("en");
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says the PC is asleep once a relay phone has waited out the reconnect", async () => {
  const fetchMock = await mount(RELAY);
  expect(fetchMock).toHaveBeenCalledWith("https://relay.getwink.dev/v1/status/abcdefghijklmnop", expect.objectContaining({ cache: "no-store", credentials: "omit" }));
  const time = new Date(SINCE).toLocaleTimeString("en", { hour: "2-digit", minute: "2-digit" });
  expect(host.textContent).toContain("Reconnecting");
  expect(host.textContent).toContain(`Your PC is asleep or Wink is closed (since ${time}). Wake it and this reconnects.`);
});

it("shares the PC check across chats and stops polling outside chat", async () => {
  const fetchMock = await mount(RELAY);
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await renderChat("group");
  expect(host.textContent).toContain("Your PC is asleep");
  expect(fetchMock).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(9000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await renderChat(null);
  await act(async () => vi.advanceTimersByTimeAsync(20_000));
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("says it in Korean too", async () => {
  localStorage.setItem("omb-locale", "ko");
  await mount(RELAY, { online: false });
  expect(host.textContent).toContain("PC가 절전 상태이거나 Wink가 닫혀 있습니다. PC를 깨우면 다시 연결됩니다.");
});

it("adds nothing when the relay says the PC is online", async () => {
  await mount(RELAY, { online: true });
  expect(host.textContent).toContain("Reconnecting");
  expect(host.textContent).not.toContain("asleep");
});

it("asks no relay on this PC", async () => {
  const fetchMock = await mount("http://localhost:8970/");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(host.textContent).not.toContain("asleep");
});
