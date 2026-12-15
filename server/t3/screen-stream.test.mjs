import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { openStream, streamChannel, closeChannel } from "./screen-stream.mjs";
import { screenRoute } from "./screen.mjs";

function stream() {
  const res = Object.assign(new EventEmitter(), {
    writeHead(status, headers) {
      assert.equal(status, 200);
      this.id = headers["x-chat-stream"];
    },
    flushHeaders() {},
    lines: [],
    write(line) { this.lines.push(line); },
  });
  openStream(res);
  return res;
}

test("a desktop stream separates pages and releases every remaining socket when it closes", () => {
  const window = stream();
  const other = stream();
  const closed = [];
  function attach(owner, id) {
    const page = streamChannel(owner.id, id);
    page.once("close", () => {
      closed.push(id);
      page.end();
    });
    return page;
  }
  const first = attach(window, "first");
  const next = attach(window, "next");
  attach(other, "first");
  assert.throws(() => attach(window, "first"), /disconnected/);
  first.write(":open\n\n");
  next.write("data:hello\n\n");
  closeChannel(window.id, "first");
  first.write("data:late\n\n");
  next.write("data:still here\n\n");
  assert.deepEqual(window.lines, ["first :open\n\n", "next data:hello\n\n", "first :end\n\n", "next data:still here\n\n"]);
  assert.deepEqual(other.lines, []);
  window.emit("close");
  assert.deepEqual(closed, ["first", "next"]);
  assert.throws(() => attach(window, "lost"), /disconnected/);
  other.emit("close");
  assert.deepEqual(closed, ["first", "next", "first"]);
});

test("only the desktop uses a shared stream", async () => {
  const url = new URL("http://localhost/api/t3/screen/stream");
  await assert.rejects(screenRoute({ method: "GET" }, {}, url, "phone"), /Unknown chat route/);
  await assert.rejects(screenRoute({ method: "GET" }, {}, url), /denied/);
});

test("desktop channels carry the desktop request headers and stop writing when the response ends", () => {
  const window = stream();
  window.req = { headers: { host: "127.0.0.1:3000", "user-agent": "Electron/1.0" } };
  const page = streamChannel(window.id, "page");
  try {
    assert.equal(page.req?.headers, window.req.headers);
    window.writableEnded = true;
    page.write(":open\n\n");
    page.end();
    assert.deepEqual(window.lines, []);
  } finally { window.emit("close"); }
});

test("a closed desktop pipe never writes an end marker or a late frame", () => {
  const window = stream();
  const page = streamChannel(window.id, "page");
  page.on("close", () => page.end());
  window.emit("close");
  page.write("late");
  assert.deepEqual(window.lines, []);
});

test("a shared response error releases its pages without a write", () => {
  const window = stream();
  const page = streamChannel(window.id, "page");
  let closed = false;
  page.on("close", () => { closed = true; page.end(); });
  window.emit("error", new Error("Disconnected"));
  assert.equal(closed, true);
  assert.deepEqual(window.lines, []);
});
