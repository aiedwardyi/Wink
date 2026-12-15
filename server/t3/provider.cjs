// Only the provider receives the expanded context. T3 persists the opaque turn reference.
const { ChildProcess } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");
const { BroadcastChannel, isMainThread } = require("node:worker_threads");
delete process.env.NODE_OPTIONS;

// Provider workers can start after the queue was saved. Resolve the opaque
// reference on the host only when the adapter actually writes the turn.
const pending = new Map();
const bridge = new BroadcastChannel("wink-provider-input");
bridge.unref();
function ask(request, id) {
  process.stdout.write("wink:pickup:" + request + ":" + id + "\n");
}
function answer({ request, id, instructions }) {
  const call = pending.get(request);
  if (!call || call.id !== id) return false;
  pending.delete(request);
  call.resolve(instructions);
  return true;
}
bridge.onmessage = ({ data }) => {
  if (data.pickup && isMainThread) ask(data.request, data.id);
  else if (!data.pickup) answer(data);
};
function pickup(id) {
  const request = randomUUID();
  return new Promise(resolve => {
    pending.set(request, { resolve, id });
    if (isMainThread) ask(request, id);
    else bridge.postMessage({ pickup: true, request, id });
  });
}
if (isMainThread) {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    const data = JSON.parse(line);
    if (data.request && !answer(data)) bridge.postMessage(data);
  });
  lines.on("close", () => process.emit("SIGTERM"));
}

// Codex and Muse echo user inputs into T3's provider event log, sometimes across pipe chunks.
function stripEcho(stream) {
  const push = stream.push;
  let pending;
  stream.push = function (data) {
    if (!data) return push.call(this, null);
    const chunk = pending ? Buffer.concat([pending, data]) : data;
    const end = chunk.lastIndexOf(10) + 1;
    pending = end < chunk.length ? chunk.subarray(end) : undefined;
    if (!end) return true;
    const lines = chunk.subarray(0, end);
    if (!lines.includes("[wink-context:")) return push.call(this, lines);
    const clean = lines.toString().replace(/\[wink-context:([a-f0-9-]{36})\].*?\[end-wink:\1\]/g, "[wink:$1]");
    return push.call(this, Buffer.from(clean));
  };
}

const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, { ...options, windowsHide: true });
  if (!this.stdin) return result;
  // Let Writable serialize the lookup with subsequent JSON-RPC writes, even
  // when the adapter corks a burst of prompts and control messages.
  const write = this.stdin._write;
  this.stdin._writev = null;
  const thisChild = this;
  let filtering = false;
  this.stdin._write = function (chunk, encoding, done) {
    if (!chunk.includes("[wink:") || !(chunk.includes("turn/start") || chunk.includes("turn/steer") ||
        chunk.includes("session/prompt") || chunk.includes('"type":"user"'))) return write.call(this, chunk, encoding, done);
    const line = chunk.toString();
    const marker = /\[wink:([a-f0-9-]{36})\]/.exec(line);
    if (!marker) return write.call(this, chunk, encoding, done);
    const id = marker[1];
    pickup(id).then(instructions => {
      if (!instructions) return done(new Error("Provider context unavailable"));
      if (!filtering && thisChild.stdout) {
        stripEcho(thisChild.stdout);
        filtering = true;
      }
      const body = "[wink-context:" + id + "]" + JSON.stringify(instructions).slice(1, -1) + "[end-wink:" + id + "]";
      write.call(this, Buffer.from(line.replace(marker[0], () => body)), "buffer", done);
    }).catch(done);
  };
  return result;
};
