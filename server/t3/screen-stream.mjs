import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { Refusal } from "../../lab/t3/chat/chat.ts";

const streams = new Map();

export function openStream(res) {
  const id = randomUUID();
  const channels = new Map();
  streams.set(id, { res, channels });
  function release() {
    streams.delete(id);
    const remaining = [...channels.values()];
    channels.clear();
    for (const channel of remaining) channel.emit("close");
  }
  res.once("close", release);
  res.on("error", error => {
    console.warn("Chat stream disconnected", error.name);
    release();
  });
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-chat-stream": id });
  res.flushHeaders();
}

export function closeChannel(stream, id) {
  streams.get(stream)?.channels.get(id)?.emit("close");
}

// Share only the response pipe. Each page still opens and owns a separate socket.
export function streamChannel(stream, id) {
  const target = streams.get(stream);
  if (!target || target.res.destroyed || target.res.writableEnded || target.channels.has(id)) throw new Refusal(409, "Chat disconnected");
  const { channels, res } = target;
  const channel = Object.assign(new EventEmitter(), {
    req: res.req,
    writeHead() {},
    write(line) {
      if (!res.destroyed && !res.writableEnded && channels.get(id) === channel) res.write(id + " " + line);
    },
    end() {
      if (channels.get(id) !== channel) return;
      channels.delete(id);
      if (!res.destroyed && !res.writableEnded) res.write(id + " :end\n\n");
    },
  });
  channels.set(id, channel);
  return channel;
}
