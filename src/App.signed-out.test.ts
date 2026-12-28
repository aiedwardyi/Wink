// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import App from "./App";
import { LIVE_EVENTS_PATH } from "./lib/live-events";

const TAILNET = "home.tail1234.ts.net";
const SCREEN = "Scan the code on your PC";
let host: HTMLDivElement;
let root: Root;
let streams: { onopen: (() => void) | null; onerror: (() => void) | null }[];
let pc: () => Response;

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-locale", "en");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Mobile/15E148");
  vi.spyOn(console, "warn").mockImplementation(() => {});
  streams = [];
  vi.stubGlobal("EventSource", class {
    onopen = null;
    onerror = null;
    onmessage = null;
    constructor() { streams.push(this); }
    close() {}
  });
  vi.stubGlobal("fetch", vi.fn(async () => pc()));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** Opens Wink where setup was finished before; the PC does not let its live stream in. */
async function openAt(hostname: string, answer: () => Response) {
  pc = answer;
  vi.stubGlobal("location", Object.assign(new URL(`https://${hostname}/`), { replace: vi.fn(), reload: vi.fn() }));
  await act(async () => root.render(createElement(App)));
  await act(async () => streams.at(-1)!.onerror!());
  // The app lets go of its question to the PC once it has read the answer; the PC itself is never asked.
  const asked = vi.mocked(fetch).mock.calls.filter(([path]) => path === LIVE_EVENTS_PATH);
  await vi.waitFor(() => expect(asked.every(([, init]) => init!.signal!.aborted)).toBe(true));
  await act(async () => {});
}

const refused = () => Response.json({ error: "unauthorized" }, { status: 401 });

it("asks a phone without a sign-in to scan the code, until the PC lets it in again", async () => {
  await openAt(TAILNET, refused);
  await vi.waitFor(() => expect(host.querySelector('[role="dialog"]')?.textContent).toContain(SCREEN));
  // The PC going off does not take the answer back.
  pc = () => new Response("", { status: 502 });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(host.querySelector('[role="dialog"]')?.textContent).toContain(SCREEN);
  await vi.waitFor(() => expect(streams.length).toBeGreaterThan(1), { timeout: 3000 });
  await act(async () => streams.at(-1)!.onopen!());
  expect(host.textContent).not.toContain(SCREEN);
});

it.each([
  ["the PC is off", TAILNET, () => new Response("", { status: 502 })],
  ["the PC is still starting", TAILNET, () => Response.json({ error: "forbidden: loopback host required" }, { status: 403 })],
  ["this is the PC itself", "localhost", refused],
  ["the link goes through Wink's service", "aaaaaaaaaaaaaaaa.app.getwink.dev", refused],
])("keeps the connecting screen while %s", async (_case, hostname, answer) => {
  await openAt(hostname, answer);
  expect(host.textContent).toContain("Connecting to Wink server");
  expect(host.querySelector('main svg[aria-label="Wink"]')).not.toBeNull();
  expect(host.textContent).not.toContain("pnpm");
  expect(host.textContent).not.toContain(SCREEN);
});
