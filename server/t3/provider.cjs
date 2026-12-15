// Only the provider receives the expanded context. T3 persists the opaque turn reference.
const { ChildProcess } = require("node:child_process");
const { createInterface } = require("node:readline");
const { BroadcastChannel, isMainThread } = require("node:worker_threads");
delete process.env.NODE_OPTIONS;

const contexts = new Map();
const bridge = new BroadcastChannel("wink-provider-input");
bridge.unref();
bridge.onmessage = ({ data }) => {
  if (data.ready && isMainThread) {
    for (const [id, instructions] of contexts) bridge.postMessage({ id, instructions });
  } else if (data.id) {
    if (data.instructions) contexts.set(data.id, data.instructions);
    else contexts.delete(data.id);
  }
};
if (!isMainThread) bridge.postMessage({ ready: true });
function forget(id) {
  contexts.delete(id);
  bridge.postMessage({ id });
}
if (isMainThread) {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    const { id, instructions } = JSON.parse(line);
    contexts.set(id, instructions);
    bridge.postMessage({ id, instructions });
    setTimeout(() => forget(id), 3600000).unref();
    process.stdout.write("wink:" + id + "\n");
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
  const write = this.stdin.write;
  const thisChild = this;
  let filtering = false;
  this.stdin.write = function (data, ...args) {
    if (!contexts.size) return write.call(this, data, ...args);
    const chunk = typeof data === "string" ? data : Buffer.from(data);
    if (chunk.includes("[wink:") && (chunk.includes("turn/start") || chunk.includes("turn/steer") ||
        chunk.includes("session/prompt") || chunk.includes('"type":"user"'))) {
      data = chunk.toString().replace(/\[wink:([a-f0-9-]{36})\]/g, (marker, id) => {
        const instructions = contexts.get(id);
        if (!instructions) return marker;
        if (!filtering && thisChild.stdout) {
          stripEcho(thisChild.stdout);
          filtering = true;
        }
        forget(id);
        return "[wink-context:" + id + "]" + JSON.stringify(instructions).slice(1, -1) + "[end-wink:" + id + "]";
      });
    }
    return write.call(this, data, ...args);
  };
  return result;
};
