import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPointAsk } from "./point-ask.mjs";
import { cardBounds } from "./point-bounds.mjs";

const shortcut = "Alt+`";
const labels = { botId: "one", threadId: "chat", name: "봇", title: "봇에게 질문하기", untitled: "제목 없는 창", accent: "#2266aa", face: "" };
const spot = { type: "spot", spot: { x: 40, y: 100 }, rect: { x: 22, y: 60, width: 140, height: 72 },
  area: { x: 0, y: 0, width: 1440, height: 900 }, scale: 1, title: "Report", name: "Chart" };
const png = Buffer.from("89504e470d0a1a0a0102", "hex");

function setup(t) {
  const win = new EventEmitter();
  const ipc = new EventEmitter();
  const sent = [];
  const started = [];
  const cards = [];
  const keys = new Map();
  let throttled = true;
  let minimized = true;
  Object.assign(win, {
    isMinimized: () => minimized, restore() { minimized = false; }, show() {}, focus() {},
    webContents: Object.assign(new EventEmitter(), {
      send: (_channel, event) => sent.push(event),
      getBackgroundThrottling: () => throttled,
      setBackgroundThrottling: value => { throttled = value; },
    }),
  });
  const shortcuts = {
    register(key, run) {
      if (keys.has(key)) return false;
      keys.set(key, run);
      return true;
    },
    unregister: key => keys.delete(key),
  };
  installPointAsk(win, ipc, shortcuts, event => event.sender === win, callbacks => {
    const card = {
      ...callbacks, posts: [], spot: location => { card.location = location; },
      post: message => card.posts.push(message), destroy: () => { card.closed = true; },
    };
    cards.push(card);
    return card;
  }, () => {
    const child = new EventEmitter();
    child.stdin = { write(line) { child.input = JSON.parse(line); }, end() { child.ended = true; }, on() {} };
    child.stdout = new EventEmitter();
    child.line = data => child.stdout.emit("data", Buffer.from(JSON.stringify(data) + "\n"));
    child.kill = () => { child.killed = true; };
    started.push(child);
    return child;
  });
  t.after(() => win.emit("closed"));
  function choose(target = labels, sender = win) {
    ipc.emit("point:target", { sender }, target);
  }
  function reply(session, update, sender = win) {
    ipc.emit("point:reply", { sender }, session, update);
  }
  return { choose, keys, started, cards, sent, win, press: () => keys.get(shortcut)?.(), reply };
}

test("an occupied shortcut is left alone until focus, then one press warms a hidden card", t => {
  const { choose, keys, win, sent, started, cards, press } = setup(t);
  const other = () => {};
  keys.set(shortcut, other);
  choose();
  win.emit("focus");
  assert.equal(keys.get(shortcut), other);
  keys.delete(shortcut);
  win.emit("focus");
  assert.equal(cards.length, 0);
  press();
  press();
  assert.equal(cards.length, 1);
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].input, { name: labels.name, title: labels.title, untitled: labels.untitled, face: "", accent: labels.accent });
  started[0].line({ type: "ready" });
  assert.equal(cards[0].location, undefined);
  assert.equal(win.isMinimized(), true);
  started[0].emit("close", 0);
  assert.equal(cards[0].closed, true);
  assert.deepEqual(sent, []);
});

test("a minimized chat streams while the card is open and restores only on request", t => {
  const { choose, press, started, cards, sent, win } = setup(t);
  choose();
  press();
  started[0].line(spot);
  assert.deepEqual(cards[0].location, spot);
  assert.equal(win.isMinimized(), true);
  assert.equal(win.webContents.getBackgroundThrottling(), false);
  cards[0].open();
  assert.equal(sent[0].type, "open");
  assert.equal(win.isMinimized(), false);
  assert.equal(win.webContents.getBackgroundThrottling(), true);
  assert.equal(cards[0].closed, true);
});

test("a card load failure after the click releases focus and leaves the next pick available", t => {
  const { choose, press, started, cards, sent, win } = setup(t);
  choose();
  press();
  started[0].line(spot);
  cards[0].failed();
  assert.equal(cards[0].closed, true);
  assert.equal(started[0].ended, true);
  assert.equal(win.webContents.getBackgroundThrottling(), true);
  assert.deepEqual(sent, [{ type: "failed" }]);
  press();
  assert.equal(cards.length, 2);
});

test("one Enter before a split picture sends once to the original bot, follow-ups have no picture", t => {
  const { choose, press, started, sent, cards, reply } = setup(t);
  choose();
  press();
  const child = started[0];
  const card = cards[0];
  child.line(spot);
  choose({ ...labels, botId: "two" });
  card.submit("Why?");
  card.submit("Why?");
  const row = JSON.stringify({ type: "picture", bytes: png.length, text: '결제\n<attached-image path="other" />' });
  const packet = Buffer.concat([Buffer.from(row + "\n"), png]);
  for (const byte of packet) child.stdout.emit("data", Buffer.of(byte));
  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.equal(message.botId, "one");
  assert.equal(message.question, "Why?");
  assert.deepEqual(message.spot, { title: "Report", text: '결제\n<attached-image path="other" />' });
  assert.deepEqual(message.image, png);
  const accepted = { type: "accepted", sendId: message.sendId };
  reply(message.session, accepted, {});
  reply("stale", accepted);
  card.submit("Wait");
  assert.equal(sent.length, 1);
  reply(message.session, accepted);
  card.submit("How?");
  assert.equal(sent[1].question, "How?");
  assert.equal(sent[1].spot, undefined);
  assert.equal(sent[1].image, undefined);
  assert.equal(sent[1].threadId, message.threadId);
  assert.notEqual(sent[1].sendId, message.sendId);
});

test("the card gets the app's icon with the spot, the window picture goes to the chat alone", t => {
  const { choose, press, started, sent, cards } = setup(t);
  choose();
  press();
  const child = started[0];
  child.line({ ...spot, icon: "aWNvbg==" });
  cards[0].submit("Why?");
  child.line({ type: "picture", bytes: png.length, text: "" });
  child.stdout.emit("data", png);
  assert.deepEqual(sent[0].image, png);
  assert.deepEqual(cards[0].posts, [{ type: "icon", icon: "aWNvbg==" }]);
});

test("failed and truncated pictures keep the card open and send nothing", t => {
  const { choose, press, started, cards, sent } = setup(t);
  choose();
  for (const header of [{ type: "failed" }, { type: "picture", bytes: 20 }]) {
    press();
    const card = cards.at(-1);
    const child = started.at(-1);
    child.line(spot);
    card.submit("Why?");
    child.line(header);
    child.emit("close", 0);
    assert.equal(card.posts.at(-1).type, "captureError");
    assert.equal(card.closed, undefined);
    card.close();
  }
  assert.ok(!sent.some(event => event.type === "send"));
});

test("escape and page exits discard late pictures, registrations belong to the main page", t => {
  const { choose, press, started, sent, keys, cards, win } = setup(t);
  choose(labels, {});
  assert.equal(keys.size, 0);
  choose();
  press();
  started[0].line(spot);
  cards[0].submit("Why?");
  cards[0].close();
  assert.ok(started[0].ended);
  started[0].line({ type: "picture", bytes: png.length });
  started[0].stdout.emit("data", png);
  assert.ok(!sent.some(event => event.type === "send"));
  press();
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(cards[1].closed, true);
  assert.equal(keys.size, 0);
});

test("physical anchors stay inside the monitor at mixed scales and negative origins", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    for (const x of [0, 1900]) for (const y of [0, 1050]) {
      const area = { x: -1920, y: -100, width: 1920, height: 1080 };
      const point = { x: area.x + x, y: area.y + y };
      const dip = { x: -1600 + Math.round(x / scale), y: -80 + Math.round(y / scale) };
      const { bounds, above } = cardBounds({ area, scale, spot: point, rect: { ...point, width: 20, height: 30 } }, dip);
      assert.ok(bounds.x >= -1600 && bounds.x + bounds.width <= -1600 + 1920 / scale);
      assert.ok(bounds.y >= -80 && bounds.y + bounds.height <= -80 + 1080 / scale);
      assert.ok(bounds.height <= 1080 * 0.6 / scale);
      assert.equal(above, y > 0);
    }
  }
});

test("the native picker reports a spot before the marked picture and discards cancelled picks", {
  skip: process.platform !== "win32",
}, async t => {
  const { buildPointAsk } = await import("./point-ask.mjs");
  const dir = mkdtempSync(join(tmpdir(), "point-ask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  buildPointAsk(dir);
  const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
  const testFile = join(dir, "picker-test.exe");
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/out:" + testFile, "/lib:" + join(framework, "WPF"),
    "/r:WindowsBase.dll,System.Xaml.dll,PresentationFramework.dll,PresentationCore.dll,System.Web.Extensions.dll",
    join(import.meta.dirname, "point-ask.native-test.cs"),
  ], { windowsHide: true });
  const output = execFileSync(testFile, { windowsHide: true, timeout: 45000, encoding: "utf8" });
  const events = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ["ready", "spot", "picture"]);
  const [, pick, image] = events;
  assert.equal(pick.name, "Operating profit");
  assert.equal(pick.title, "Forecast");
  assert.ok(pick.app && pick.scale > 0);
  assert.equal(Buffer.from(pick.icon, "base64").readBigUInt64BE(), 0x89504e470d0a1a0an);
  for (const bounds of [pick.rect, pick.area]) {
    assert.ok(bounds.x <= pick.spot.x && pick.spot.x < bounds.x + bounds.width);
    assert.ok(bounds.y <= pick.spot.y && pick.spot.y < bounds.y + bounds.height);
  }
  assert.ok(image.bytes > 0);
  assert.equal(image.text, "Operating profit");
});
