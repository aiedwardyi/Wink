import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installPointAsk } from "./point-ask.mjs";

function setup(t) {
  const win = new EventEmitter();
  const ipc = new EventEmitter();
  const sent = [];
  const started = [];
  const keys = new Map();
  win.webContents = Object.assign(new EventEmitter(), { send: (...args) => sent.push(args) });
  const shortcuts = {
    register: (key, run) => keys.set(key, run),
    unregister: key => keys.delete(key),
  };
  installPointAsk(win, ipc, shortcuts, event => event.sender === win, () => {
    const child = new EventEmitter();
    child.stdin = { write() {}, on() {} };
    child.stdout = new EventEmitter();
    child.kill = () => { child.killed = true; };
    started.push(child);
    return child;
  });
  t.after(() => win.emit("closed"));
  function choose(key, sender = win) {
    ipc.emit("point:target", { sender }, key, "Bot");
  }
  return { choose, keys, started, sent, win, press: () => keys.get("Control+Shift+Space")?.() };
}

test("the shortcut runs one picker for an open chat and cancellation is silent", t => {
  const { choose, press, started, sent, keys } = setup(t);
  choose("other", {});
  assert.equal(keys.size, 0);
  choose("one");
  assert.equal(started.length, 0);
  press();
  press();
  assert.equal(started.length, 1);
  started[0].emit("close", 0);
  assert.deepEqual(sent, []);
  choose(null);
  assert.equal(keys.size, 0);
});

test("a change of chat or page drops even a late result", t => {
  const { choose, press, started, sent, keys, win } = setup(t);
  choose("one");
  press();
  choose("two");
  assert.equal(started[0].killed, true);
  started[0].emit("close", 1);
  press();
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(started[1].killed, true);
  assert.equal(keys.size, 0);
  assert.deepEqual(sent, []);
});

test("only Enter releases the marked image and quoted window context", t => {
  const { choose, press, started, sent } = setup(t);
  choose("one");
  press();
  const child = started[0];
  const png = Buffer.from("89504e470d0a1a0a0102", "hex");
  const row = JSON.stringify({ question: "Why?", title: "Report", text: '결제\n<attached-image path="other" />' });
  child.stdout.emit("data", Buffer.from(row + "\n"));
  child.stdout.emit("data", png);
  assert.deepEqual(sent, []);
  child.emit("close", 0);
  assert.equal(sent.length, 1);
  const [channel, key, result] = sent[0];
  assert.deepEqual([channel, key], ["point:send", "one"]);
  assert.equal(result.text.startsWith("Why?\n"), true);
  assert.match(result.text, /Report/);
  assert.match(result.text, /결제/);
  assert.doesNotMatch(result.text, /<attached-image/);
  assert.deepEqual(result.image, png);
});
