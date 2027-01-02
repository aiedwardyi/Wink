import { afterEach, expect, it, vi } from "vitest";
import { api } from "../state/store";
import { askReadsAgain, once } from "./api-request";
import { applyLocale } from "./i18n";
import { orderedReads } from "./ordered-reads";

afterEach(() => { vi.unstubAllGlobals(); applyLocale("en"); });

const reply = (status: number, body: { error: string; code?: string }) => vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status }));

it("sends a tab whose relay session ended to the page a reload reaches", async () => {
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  vi.stubGlobal("fetch", reply(401, { error: "unauthorized", code: "SIGNED_OUT" }));
  await expect(api("/api/bots")).rejects.toThrow("This device needs to connect to Wink again.");
  expect(replace).toHaveBeenCalledWith("/pair");
});

it.each([
  ["a room's own 401", () => reply(401, { error: "unauthorized" })],
  ["a server error", () => reply(503, { error: "phone access is off" })],
  ["a network blip", () => vi.fn().mockRejectedValue(new TypeError("Failed to fetch"))],
])("stays put on %s", async (_case, fetch) => {
  const replace = vi.fn();
  vi.stubGlobal("location", { replace });
  vi.stubGlobal("fetch", fetch());
  await expect(api("/api/bots")).rejects.toThrow();
  expect(replace).not.toHaveBeenCalled();
});

it.each(["Failed to fetch", "Load failed"])("maps a fetch TypeError: %s", async (message) => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError(message)));
  const result = api("/api/bots");
  await expect(result).rejects.toBeInstanceOf(TypeError);
  await expect(result).rejects.toThrow("Can't reach Wink. Check your connection.");
});

it("maps a non-JSON gateway error in Korean", async () => {
  applyLocale("ko");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>Bad Gateway</html>", { status: 502 })));
  await expect(api("/api/bots")).rejects.toThrow("Wink에 연결할 수 없어요. 인터넷 연결을 확인해 주세요.");
});

it("translates safe catch-all codes rather than showing the server's English", async () => {
  applyLocale("ko");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: "INTERNAL_ERROR", error: "Wink couldn't finish that. Try again." }), { status: 500 })));
  await expect(api("/api/bots")).rejects.toThrow("Wink가 작업을 마치지 못했어요. 다시 시도해 주세요.");
});

it("keeps route errors and cancellations intact", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "this workspace is limited to 100 bots" }), { status: 400 })));
  await expect(api("/api/bots")).rejects.toThrow("This workspace is full. Remove a bot to add a new one.");
  const cancelled = new DOMException("cancelled", "AbortError");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(cancelled));
  await expect(api("/api/bots")).rejects.toBe(cancelled);
});

it.each(["POST", "GET"])("ends a %s cancelled while its answer arrives, whatever the reason", async (method) => {
  const cancel = new AbortController();
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init: RequestInit) => new Response(new ReadableStream({
    start(body) {
      body.enqueue(new TextEncoder().encode('{"ok"'));
      init.signal!.addEventListener("abort", () => body.error(init.signal!.reason));
    },
  }))));
  const answer = api("/api/bots", { method, signal: cancel.signal }, () => setTimeout(() => cancel.abort(reason)));
  const reason = new TypeError("the link is gone");
  await expect(answer).rejects.toBe(reason);
});

it("reaches curated fallbacks while keeping the network line", async () => {
  const { fallbackError, ConnectionError } = await import("./error-text");
  expect(fallbackError(new Error("invalid profile internals"), "Couldn't save your profile.")).toBe("Couldn't save your profile.");
  expect(fallbackError(new ConnectionError(), "Couldn't save your profile.")).toBe("Can't reach Wink. Check your connection.");
});

/** A page with six connections: a request waits for a free one, and only an abort frees one that is dead. */
function connections() {
  const state = { dead: true, open: 0, sent: [] as string[] };
  const waiting: (() => void)[] = [];
  const free = () => { state.open -= 1; waiting.shift()?.(); };
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (state.open === 6) await new Promise<void>((resolve) => { waiting.push(resolve); });
    state.open += 1;
    state.sent.push(path);
    if (!state.dead) { free(); return new Response(JSON.stringify({ path })); }
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => { free(); reject(init.signal!.reason); }));
  }));
  return state;
}

it("lets a call's request out past reads from before the page slept, and still answers them", async () => {
  const page = connections();
  const reads = [...Array(5).keys()].map((at) => api(`/api/read/${at}`));
  const list = orderedReads().read("/api/list");
  await vi.waitFor(() => expect(page.open).toBe(6));
  page.dead = false;
  const offer = api("/api/bots/b1/call/openai", { method: "POST" });
  expect(page.sent).not.toContain("/api/bots/b1/call/openai");
  askReadsAgain();
  await expect(offer).resolves.toEqual({ path: "/api/bots/b1/call/openai" });
  expect(await Promise.all(reads)).toEqual([...Array(5).keys()].map((at) => ({ path: `/api/read/${at}` })));
  expect(await list).toEqual({ status: 200, body: { path: "/api/list" } });
});

it("never sends a write twice, nor a read its caller gave up", async () => {
  const page = connections();
  const stop = new AbortController();
  void api("/api/write", { method: "POST" }).catch(() => {});
  const read = api("/api/read", { signal: stop.signal });
  await vi.waitFor(() => expect(page.open).toBe(2));
  stop.abort();
  await expect(read).rejects.toThrow();
  askReadsAgain();
  expect(page.sent).toEqual(["/api/write", "/api/read"]);
});

it("lets a press go out again once the link it went out on is lost, and then once more only", async () => {
  const answers: (() => void)[] = [];
  const start = vi.fn(() => new Promise<void>((resolve) => { answers.push(resolve); }));
  const lost = once("retry", start);
  void once("retry", start);
  expect(start).toHaveBeenCalledTimes(1);
  askReadsAgain();
  void once("retry", start);
  expect(start).toHaveBeenCalledTimes(2);
  answers[0]();
  await lost;
  void once("retry", start);
  expect(start).toHaveBeenCalledTimes(2);
});

it("gives a lost press that fails late the answer of the one made again", async () => {
  const ends: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  const start = () => new Promise<string>((resolve, reject) => { ends.push({ resolve, reject }); });
  const lost = once("again", start);
  askReadsAgain();
  const again = once("again", start);
  ends[0]!.reject(new Error("too late"));
  await expect(Promise.race([lost.catch(() => "failed"), new Promise((resolve) => setTimeout(resolve, 0, "waits"))])).resolves.toBe("waits");
  ends[1]!.resolve("done");
  await expect(lost).resolves.toBe("done");
  await expect(again).resolves.toBe("done");
});
