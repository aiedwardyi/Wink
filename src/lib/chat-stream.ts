const url = "/api/t3/screen/stream";
type Channel = ReadableStreamDefaultController<Uint8Array>;

// Long-lived responses share the browser's connection limit with every other request to Wink.
function openStream() {
  const channels = new Map<string, Channel>();
  const controller = new AbortController();
  const key = fetch(url, { signal: controller.signal }).then(response => {
    const id = response.headers.get("x-chat-stream");
    if (!response.ok || !response.body || !id) throw new Error("Chat disconnected");
    void read(response.body).catch(close);
    return id;
  });

  async function read(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return close();
      buffer += decoder.decode(value, { stream: true });
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const split = line.indexOf(" ");
        const id = line.slice(0, split);
        const data = line.slice(split + 1);
        const channel = channels.get(id);
        if (!channel) continue;
        if (data === ":end") {
          channels.delete(id);
          channel.close();
          if (!channels.size) return close();
        } else channel.enqueue(encoder.encode(data + "\n\n"));
      }
    }
  }

  function close() {
    if (current?.channels === channels) current = undefined;
    controller.abort();
    for (const channel of channels.values()) channel.close();
    channels.clear();
  }
  return { channels, key, close };
}

let current: ReturnType<typeof openStream> | undefined;

function chatFetch(request: typeof fetch, removed: AbortSignal): typeof fetch {
  return async (input, init) => {
    if (typeof input !== "string" || !input.endsWith("/ws") || typeof init?.body !== "string") return request(input, init);
    const signal = init.signal ? AbortSignal.any([init.signal, removed]) : removed;
    signal.throwIfAborted();
    const { id } = JSON.parse(init.body);
    const stream = current ??= openStream();
    if (stream.channels.has(id)) throw new Error("Chat already connected");
    const body = new ReadableStream<Uint8Array>({ start(channel) { stream.channels.set(id, channel); } });
    function disconnect() {
      const channel = stream.channels.get(id);
      if (!channel) return;
      stream.channels.delete(id);
      channel.close();
      if (!stream.channels.size) stream.close();
      else void stream.key.then(key => fetch(url + "?id=" + encodeURIComponent(id), {
        method: "DELETE", headers: { "x-chat-stream": key },
      })).catch(() => {});
    }
    try {
      const key = await stream.key;
      signal.throwIfAborted();
      const headers = new Headers(init.headers);
      headers.set("x-chat-stream", key);
      const response = await request(input, { ...init, headers, signal });
      if (!response.ok) throw new Error("Chat disconnected");
      signal.throwIfAborted();
      signal.addEventListener("abort", disconnect, { once: true });
      return new Response(body);
    } catch (error) {
      disconnect();
      throw error;
    }
  };
}

export function shareChatStream(frame: HTMLIFrameElement | null) {
  if (!frame || !window.ogb) return;
  const lifetime = new AbortController();
  Object.assign(frame, { chatFetch: (request: typeof fetch) => chatFetch(request, lifetime.signal) });
  return () => lifetime.abort();
}
