// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { ChatMarkdown } from "./ChatMarkdown";

// SAFETY: React reads this flag off globalThis at act() time; the DOM lib does not declare it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = "http://localhost:5173/board?x=1#top";
const URL_THERE = "https://studio.tail1234.ts.net:4321/.wink-open#secret";

let root: Root | null = null;
let say: ReadableStreamDefaultController<Uint8Array>;
let answer: () => Promise<Response>;
const tab = { opener: "wink", location: { href: "" }, close: vi.fn() };
const fetched = vi.fn();
const opened = vi.fn((..._args: unknown[]) => tab);

beforeEach(() => {
  answer = async () => new Response(new ReadableStream<Uint8Array>({ start: (controller) => { say = controller; } }));
  tab.location.href = "";
  vi.stubGlobal("open", opened);
  vi.stubGlobal("fetch", (url: string | URL, options?: RequestInit) => {
    fetched(String(url), options?.body);
    return String(url).endsWith("/local-page") ? answer() : Promise.resolve(new Response());
  });
});
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  Reflect.deleteProperty(window, "ogb");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const render = (props: object = { threadId: "t1", row: "m1" }) => {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(createElement(ChatMarkdown, { text: `[board](${PAGE})`, ...props })));
  return host;
};
const tap = (host: Element, keys: MouseEventInit = {}) => {
  let taken = false;
  // Nothing may really go there from a test.
  document.addEventListener("click", (event) => { taken = event.defaultPrevented; event.preventDefault(); }, { once: true });
  act(() => { host.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...keys })); });
  return taken;
};
const line = (host: Element) => host.querySelector("[role=status]")?.textContent ?? null;
const hear = (...said: object[]) => act(async () => { for (const one of said) say.enqueue(new TextEncoder().encode(`${JSON.stringify(one)}\n`)); });

it("asks nobody before the tap, then says where the page opens and goes there in the tab the tap reserved", async () => {
  const host = render();
  expect(fetched).not.toHaveBeenCalled();
  expect(tap(host)).toBe(true);
  expect([opened.mock.calls, tab.opener, line(host)]).toEqual([[["", "_blank"]], null, "Opening..."]);
  expect(fetched).toHaveBeenCalledWith("/api/threads/t1/local-page", JSON.stringify({ row: "m1", href: PAGE }));
  await hear({ pc: "Studio PC" });
  await vi.waitFor(() => expect(line(host)).toBe("Loading the page from Studio PC..."));
  await hear({ url: URL_THERE });
  await vi.waitFor(() => expect(tab.location.href).toBe(URL_THERE));
  expect([line(host), opened.mock.calls.length]).toEqual([null, 1]);
});

it.each([
  ["app", "This page isn't running on Studio PC right now."],
  ["pc", "Studio PC isn't answering right now."],
  ["net", "This page needs a private Tailscale connection. Try opening it on Studio PC."],
])("closes the reserved tab and says why: %s", async (why, words) => {
  const host = render();
  tap(host);
  await hear({ pc: "Studio PC" }, { why });
  await vi.waitFor(() => expect(line(host)).toBe(words));
  expect([tab.close.mock.calls.length, tab.location.href]).toEqual([1, ""]);
});

it("needs Tailscale when this device cannot reach the address", async () => {
  vi.stubGlobal("fetch", (url: string | URL) => String(url).endsWith("/local-page") ? answer() : Promise.reject(new TypeError("no route")));
  const host = render();
  tap(host);
  await hear({ pc: "Studio PC" }, { url: URL_THERE });
  await vi.waitFor(() => expect(line(host)).toContain("private Tailscale connection"));
  expect(tab.location.href).toBe("");
});

it("says the PC is offline on a phone whose own PC does not answer", async () => {
  answer = async () => new Response(null, { status: 502 });
  const host = render();
  tap(host);
  await vi.waitFor(() => expect(line(host)).toBe("Your PC is offline"));
  expect(tab.close).toHaveBeenCalledOnce();
});

it.each([
  ["the phone has no network", { gone: true }, {}, "Wink couldn't reach your PC. Check your connection."],
  ["the relay knows the PC is there", { gone: true }, { online: true }, "Wink couldn't reach your PC. Check your connection."],
  ["the relay knows the PC is gone", { gone: true }, { online: false }, "Your PC is offline"],
  ["the PC is too busy", { status: 503 }, { online: true }, "Wink couldn't reach your PC. Check your connection."],
  ["the PC took too long", { status: 504 }, { online: true }, "Wink couldn't reach your PC. Check your connection."],
  ["the answer stops in the middle", { cut: true }, { online: true }, "Wink couldn't reach your PC. Check your connection."],
  ["the answer stops as the PC goes", { cut: true }, { online: false }, "Your PC is offline"],
] as const)("blames the PC only when the road says so: %s", async (_name, answered: { gone?: true; status?: number; cut?: true }, relay: { online?: boolean }, words) => {
  vi.stubGlobal("location", { hostname: "abcdefghijklmnop.getwink.dev", href: "https://abcdefghijklmnop.getwink.dev/" });
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL) => {
    asked.push(String(url));
    if (String(url) === "https://relay.getwink.dev/v1/status/abcdefghijklmnop" && relay.online !== undefined) return Response.json(relay);
    if (!String(url).endsWith("/local-page") || answered.gone) throw new TypeError("Failed to fetch");
    return answered.cut ? answer() : new Response(null, { status: answered.status });
  });
  const host = render();
  tap(host);
  if (answered.cut) {
    await hear({ pc: "Studio PC" });
    await act(async () => say.error(new TypeError("network error")));
  }
  await vi.waitFor(() => expect(line(host)).toBe(words));
  expect(tab.close).toHaveBeenCalledOnce();
});

it("opens in the browser from the desktop app, with no line for a page of this PC", async () => {
  const openExternal = vi.fn(async (_url: string) => true);
  Object.assign(window, { ogb: { openExternal } });
  const host = render();
  tap(host);
  expect(line(host)).toBeNull();
  await hear({ here: true });
  await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith(PAGE));
  expect([line(host), opened.mock.calls.length]).toEqual([null, 0]);
});

it("opens the link as it stands when Wink has no page for it", async () => {
  answer = async () => new Response("{}", { status: 404 });
  tap(render());
  await vi.waitFor(() => expect(tab.location.href).toBe(PAGE));
});

it("leaves a tap with a key held, and a chat that is not the owner's, to the browser", () => {
  expect(tap(render(), { ctrlKey: true })).toBe(false);
  act(() => root?.unmount());
  expect(tap(render({}))).toBe(false);
  expect([fetched.mock.calls.length, opened.mock.calls.length]).toEqual([0, 0]);
});

it("stays a link beside the others of its answer in a browser without URL.parse", () => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { parse: undefined }));
  const host = render({ text: `[board](${PAGE}) and [docs](https://example.com/docs)`, threadId: "t1", row: "m1" });
  expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([PAGE, "https://example.com/docs"]);
});
