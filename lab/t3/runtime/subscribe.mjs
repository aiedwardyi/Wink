import { threadProjection } from "./projection.mjs";

export async function subscribe({ origin, readToken }, failed) {
  const response = await fetch(origin + "/api/auth/websocket-ticket/rpc", {
    method: "POST", headers: { authorization: "Bearer " + readToken },
    redirect: "error", signal: AbortSignal.timeout(30000),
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
    for (const stream of streams.values()) {
      stream.ready.reject(reason);
      stream.recovery?.disconnected?.();
    }
    streams.clear();
    socket.close();
    if (error) failed(error);
  }

  socket.onopen = () => open.resolve();
  socket.onerror = socket.onclose = () => close(new Error("T3 event stream disconnected"));
  socket.onmessage = ({ data }) => {
    if (closed) return;
    try {
      const packet = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString());
      const stream = streams.get(packet.requestId);
      if (!stream) return;
      if (packet._tag !== "Chunk") throw new Error("T3 thread subscription ended");
      const publish = stream.recovery ? stream.recovery.update(packet.values) : true;
      if (!stream.recovery) stream.projection.update(packet.values);
      socket.send(JSON.stringify({ _tag: "Ack", requestId: packet.requestId }));
      if (!publish) return;
      if (stream.recovery || packet.values.some(frame => frame.kind === "snapshot")) stream.ready.resolve();
      stream.updated();
    } catch (error) {
      close(error);
    }
  };

  async function watch(threadId, updated, recovery) {
    if (closed) throw new Error("T3 subscription closed");
    const id = String(++sequence);
    const ready = Promise.withResolvers();
    const projection = recovery?.projection ?? threadProjection(threadId);
    const payload = { threadId };
    if (recovery) {
      payload.requestCompletionMarker = true;
      payload.afterSequence = recovery.afterSequence;
    }
    streams.set(id, { projection, ready, updated, recovery });
    try {
      socket.send(JSON.stringify({
        _tag: "Request", id, tag: "orchestration.subscribeThread", payload, headers: [],
      }));
    } catch (error) {
      close(error);
    }
    await bounded(ready.promise);
    if (closed) throw new Error("T3 subscription closed");
    return projection;
  }

  async function bounded(promise) {
    const timeout = setTimeout(() => close(new Error("T3 subscription timed out")), 60000);
    try {
      await promise;
    } finally {
      clearTimeout(timeout);
    }
  }

  await bounded(open.promise);
  return { watch, close };
}
