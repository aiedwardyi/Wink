// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { shareChatStream } from "./chat-stream";

afterEach(() => vi.unstubAllGlobals());

it("shares one response across chats and reconnects when it ends", async () => {
  vi.stubGlobal("ogb", {});
  let send!: (text: string) => void;
  let stop!: () => void;
  let connections = 0;
  const fetch = vi.fn(async (_url: RequestInfo | URL, options?: RequestInit) => {
    if (options?.method === "DELETE") return Response.json({});
    const body = new ReadableStream<Uint8Array>({ start(controller) {
      send = text => {
        for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
      };
      stop = () => controller.close();
    } });
    return new Response(body, { headers: { "x-chat-stream": String(++connections) } });
  });
  vi.stubGlobal("fetch", fetch);
  const frame = Object.assign(document.createElement("iframe"), { chatFetch: (request: typeof window.fetch) => request });
  shareChatStream(frame);
  const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("x-chat-stream")).toBe(String(connections));
    return Response.json({});
  });
  const request = frame.chatFetch(post);
  const join = (id: string, signal?: AbortSignal) => request("/chat/ws", { method: "POST", signal, body: JSON.stringify({ id }) });
  const removed = new AbortController();
  const [one, two, third] = await Promise.all([join("one"), join("two"), join("third", removed.signal)]);
  expect(connections).toBe(1);
  removed.abort();
  expect(await third.text()).toBe("");
  expect(fetch).toHaveBeenCalledWith("/api/t3/screen/stream?id=third", expect.objectContaining({ method: "DELETE" }));
  send("one :open\n\ntwo data:한글\n\none :end\n\n");
  expect(await one.text()).toBe(":open\n\n");
  stop();
  expect(await two.text()).toBe("data:한글\n\n");
  const next = await join("next");
  expect(connections).toBe(2);
  send("next data:reconnected\n\n");
  stop();
  expect(await next.text()).toBe("data:reconnected\n\n");
});
