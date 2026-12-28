// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitorFrame } from "../../shared/visitors";
import { BUSY_MS, Door, doorCode, join, look, untilAnswered, type Wait, waitOf } from "./door";

const link = { id: "abcdefghjkmn", secret: "s".repeat(43) };
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const asked = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const online = (yes: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(yes);
const failure = async (work: Promise<unknown>) => doorCode(await work.then(() => null, (error: unknown) => error));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", asked);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  asked.mockReset();
});

describe("why there is no answer", () => {
  it("keeps the send deadline through the last byte of the answer", async () => {
    asked.mockImplementationOnce(async (_, { signal }) => new Response(new ReadableStream({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"line":'));
        signal!.addEventListener("abort", () => stream.error(signal!.reason));
      },
    })));
    const sending = failure(new Door("key").send({ sendId: "one", text: "Hi" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(asked.mock.calls[0]![1].signal!.aborted).toBe(true);
    expect(await sending).toBe("away");
  });

  it("tells a full door from a silent PC, also when a proxy says it without our words", async () => {
    asked.mockResolvedValueOnce(answer(429, { error: "busy" }));
    expect(await failure(look(link))).toBe("busy");
    asked.mockResolvedValueOnce(new Response("slow down", { status: 429 }));
    expect(await failure(look(link))).toBe("busy");
    asked.mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    expect(await failure(look(link))).toBe("away");
  });

  it("tells a phone without net from a silent PC", async () => {
    asked.mockRejectedValue(new TypeError("Failed to fetch"));
    online(false);
    expect(await failure(look(link))).toBe("offline");
    online(true);
    expect(await failure(look(link))).toBe("away");
  });

  it("knows a no from a wait", async () => {
    asked.mockResolvedValueOnce(answer(409, { error: "name-taken" }));
    const error = await join(link, "Kim", "j").catch((no: unknown) => no);
    expect([doorCode(error), waitOf(error)]).toEqual(["name-taken", null]);
  });
});

describe("joining through a bad moment", () => {
  it("goes on by itself after a full door and a lost net, always as the same guest", async () => {
    const seated = { key: "k", me: { id: "visitor-1", name: "Kim" }, group: "Menu", host: "Eddie" };
    asked.mockResolvedValueOnce(answer(429, { error: "busy" })).mockRejectedValueOnce(new TypeError("gone")).mockResolvedValueOnce(answer(200, seated));
    const waits: Wait[] = [];
    const joined = untilAnswered(() => join(link, "Kim", "join-1"), (why) => waits.push(why), new AbortController().signal);
    await vi.advanceTimersByTimeAsync(0);
    online(false);
    await vi.advanceTimersByTimeAsync(BUSY_MS);
    expect(waits).toEqual(["busy", "offline"]);
    online(true);
    window.dispatchEvent(new Event("online"));
    await expect(joined).resolves.toEqual(seated);
    expect(asked.mock.calls.map(([, init]) => (JSON.parse(String(init.body)) as { joinId: string }).joinId)).toEqual(["join-1", "join-1", "join-1"]);
  });

  it("stops at a real no", async () => {
    asked.mockResolvedValueOnce(answer(410, { error: "link-ended" }));
    const waiting = vi.fn();
    expect(await failure(untilAnswered(() => look(link), waiting, new AbortController().signal))).toBe("link-ended");
    expect(waiting).not.toHaveBeenCalled();
  });
});

describe("the stream", () => {
  it("reads frames cut anywhere, also inside a Hangul letter, and hears the comment lines", async () => {
    const line = { kind: "line", line: { id: "l1", seq: 1, at: 1, author: { kind: "person", id: "p", name: "민아" }, text: "안녕하세요" } } as VisitorFrame;
    const bytes = new TextEncoder().encode(`: here\n\ndata: ${JSON.stringify(line)}\n\n: here\n\ndata: ${JSON.stringify({ kind: "ended", why: "link" })}\n\n`);
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        for (let at = 0; at < bytes.length; at += 7) stream.enqueue(bytes.slice(at, at + 7));
        stream.close();
      },
    });
    asked.mockResolvedValueOnce(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const frames: VisitorFrame[] = [];
    const beat = vi.fn();
    await new Door("key").stream(12, new AbortController().signal, beat, (frame) => frames.push(frame));
    expect(frames).toEqual([line, { kind: "ended", why: "link" }]);
    expect(beat.mock.calls.length).toBe(Math.ceil(bytes.length / 7));
    expect(asked.mock.calls[0]![0]).toMatch(/stream\?marks=0&after=12$/);
    expect(JSON.stringify(asked.mock.calls[0]![0])).not.toContain("key");
  });
});

describe("a file's address", () => {
  it("never leads to another place", async () => {
    asked.mockResolvedValueOnce(answer(200, { url: "https://evil.example/a.pdf" }));
    expect(await failure(new Door("key").open("f1"))).toBe("bad request");
    asked.mockResolvedValueOnce(answer(200, { url: "/room/v1/guest/files/f1?ticket=t" }));
    expect(await new Door("key").open("f1")).toBe(`${location.origin}/room/v1/guest/files/f1?ticket=t`);
  });
});
