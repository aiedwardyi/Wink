// Only the provider receives the expanded context. T3 persists the opaque turn reference.
const { ChildProcess } = require("node:child_process");
const { createInterface } = require("node:readline");
const { isMainThread } = require("node:worker_threads");
delete process.env.NODE_OPTIONS;

const contexts = new Map();
if (isMainThread) {
  const lines = createInterface({ input: process.stdin });
  lines.on("line", line => {
    const { id, instructions } = JSON.parse(line);
    contexts.set(id, instructions);
    process.stdout.write("wink:" + id + "\n");
  });
  lines.on("close", () => process.emit("SIGTERM"));
}

const spawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function (options) {
  const result = spawn.call(this, { ...options, windowsHide: true });
  if (!this.stdin) return result;
  const write = this.stdin.write;
  this.stdin.write = function (data, ...args) {
    const chunk = typeof data === "string" ? data : Buffer.from(data);
    if (contexts.size && chunk.includes("[wink:")) {
      data = chunk.toString().replace(/\[wink:([a-f0-9-]{36})\]/g, (marker, id) => {
        const instructions = contexts.get(id);
        if (!instructions) return marker;
        contexts.delete(id);
        return JSON.stringify(instructions).slice(1, -1);
      });
    }
    return write.call(this, data, ...args);
  };
  return result;
};
