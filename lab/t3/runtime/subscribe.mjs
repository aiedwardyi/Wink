import { threadProjection } from "./projection.mjs";

export async function subscribe({ origin, readToken }, failed) {
  const response = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
    method: "POST", headers: { authorization: "Bearer " + readToken },
    redirect: "error", signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("T3 refused the read-only subscription");
  const { ticket } = await response.json();
  const url = new URL("/ws?orchestrationProtocol=2", origin);
  url.protocol = "ws:";
  url.searchParams.set("wsTicket", ticket);
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const open = Promise.withResolvers();
  const streams = new Map();
  let sequence = 0;
  let closed = false;

  function close(error) {
    if (closed) return;
    closed = true;
    const reason = error ?? new Error("T3 subscription closed");
    open.reject(reason);
    for (const stream of streams.values()) stream.ready.reject(reason);
    streams.clear();
    socket.close();
    if (error) failed(error);
  }

  socket.onopen = () => open.resolve();
  socket.onerror = socket.onclose = () => close(new Error("T3 event stream disconnected"));
  socket.onmessage = ({ data }) => {
    try {
      const packet = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString());
      const stream = streams.get(packet.requestId);
      if (!stream) return;
      if (packet._tag !== "Chunk") throw new Error("T3 thread subscription ended");
      stream.projection.update(packet.values);
      socket.send(JSON.stringify({ _tag: "Ack", requestId: packet.requestId }));
      if (packet.values.some(frame => frame.kind === "snapshot")) stream.ready.resolve();
      stream.updated();
    } catch (error) {
      close(error);
    }
  };

  async function watch(threadId, updated) {
    if (closed) throw new Error("T3 subscription closed");
    const id = String(++sequence);
    const ready = Promise.withResolvers();
    const projection = threadProjection(threadId);
    streams.set(id, { projection, ready, updated });
    socket.send(JSON.stringify({
      _tag: "Request", id, tag: "orchestration.subscribeThread", payload: { threadId }, headers: [],
    }));
    await bounded(ready.promise);
    return projection;
  }

  async function bounded(promise) {
    const timeout = setTimeout(() => close(new Error("T3 subscription timed out")), 10000);
    try {
      await promise;
    } finally {
      clearTimeout(timeout);
    }
  }

  await bounded(open.promise);
  return { watch, close };
}
