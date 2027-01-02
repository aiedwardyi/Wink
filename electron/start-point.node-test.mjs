import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import { installPointAsk } from "./point-ask.mjs";

test("only the current chat can point at its picture, including at a zoom on another screen", t => {
  const ipc = new EventEmitter();
  const commands = [];
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { getZoomFactor: () => 1.25, send() {} }),
    getContentBounds: () => ({ x: -1000, y: 100, width: 700, height: 600 }),
  });
  const start = () => Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { write(line) { commands.push(line.trim()); }, end() {} }),
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const screen = { dipToScreenPoint: ({ x, y }) => ({ x: x * 2, y: y * 2 }) };
  installPointAsk(win, ipc, screen, e => e.sender === win, () => {}, start, "win32");
  t.after(() => win.emit("closed"));
  const event = { sender: win };
  ipc.emit("point:target", event, { botId: "a", threadId: "one", name: "Milo", title: "", untitled: "", face: "", accent: "#888" });
  const point = { x: 240, y: 120, threadId: "one" };
  ipc.emit("point:at", {}, point);
  ipc.emit("point:at", event, { ...point, threadId: "two" });
  ipc.emit("point:at", event, { ...point, x: -4 });
  assert.equal(commands.length, 1);
  ipc.emit("point:at", event, point);
  assert.equal(commands[1], "at -1400 500");
});
