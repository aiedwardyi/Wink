import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { installPointAsk } from "./point-ask.mjs";

const shortcut = "Alt+`";
const labels = {
  name: "봇", title: "봇에게 질문하기", placeholder: "봇에게 메시지 보내기",
  untitled: "제목 없는 창", capturing: "창을 가져오는 중…", captureError: "이 창을 캡처할 수 없어요. Esc 키를 누르세요.",
};

function setup(t) {
  const win = new EventEmitter();
  const ipc = new EventEmitter();
  const sent = [];
  const started = [];
  const keys = new Map();
  win.webContents = Object.assign(new EventEmitter(), { send: (...args) => sent.push(args) });
  const shortcuts = {
    register(key, run) {
      if (keys.has(key)) return false;
      keys.set(key, run);
      return true;
    },
    unregister: key => keys.delete(key),
  };
  installPointAsk(win, ipc, shortcuts, event => event.sender === win, () => {
    const child = new EventEmitter();
    child.stdin = { write(line) { child.input = line; }, on() {} };
    child.stdout = new EventEmitter();
    child.kill = () => { child.killed = true; };
    started.push(child);
    return child;
  });
  t.after(() => win.emit("closed"));
  function choose(key, sender = win) {
    ipc.emit("point:target", { sender }, key, labels);
  }
  return { choose, keys, started, sent, win, press: () => keys.get(shortcut)?.() };
}

test("an occupied Alt+backtick retries on focus without disturbing the other app or an open picker", t => {
  const { choose, keys, win, sent, started, press } = setup(t);
  const other = () => {};
  keys.set(shortcut, other);
  choose("one");
  win.emit("focus");
  assert.deepEqual(sent, []);
  assert.equal(keys.get(shortcut), other);
  assert.equal(keys.size, 1);
  keys.delete(shortcut);
  win.emit("focus");
  press();
  assert.deepEqual(JSON.parse(started[0].input), labels);
  win.emit("focus");
  assert.equal(started[0].killed, undefined);
  assert.deepEqual(sent, []);
});

test("leaving a chat cancels a pending registration and never releases someone else’s key", t => {
  const { choose, keys, win } = setup(t);
  const other = () => {};
  keys.set(shortcut, other);
  choose("one");
  choose(null);
  assert.equal(keys.get(shortcut), other);
  keys.delete(shortcut);
  win.emit("focus");
  assert.equal(keys.size, 0);
});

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
