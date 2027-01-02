import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installPointAsk } from "./point-ask.mjs";
import { cardBounds } from "./point-bounds.mjs";
import { watchPointDevice } from "./point-device.mjs";

const labels = { botId: "one", threadId: "chat", name: "봇", title: "봇에게 질문하기", untitled: "제목 없는 창", accent: "#2266aa", face: "" };
const spot = { type: "spot", spot: { x: 40, y: 100 }, rect: { x: 22, y: 60, width: 140, height: 72 },
  area: { x: 0, y: 0, width: 1440, height: 900 }, scale: 1 };
const png = Buffer.from("89504e470d0a1a0a0102", "hex");

function setup(t, platform = "win32") {
  const win = new EventEmitter();
  const ipc = new EventEmitter();
  const sent = [];
  const started = [];
  const cards = [];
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
  installPointAsk(win, ipc, null, event => event.sender === win, callbacks => {
    const card = {
      ...callbacks, posts: [], spot: location => { card.location = location; },
      cover: on => { card.covered = on; },
      post: message => card.posts.push(message), destroy: quick => { card.closed = true; card.quick = quick; },
    };
    cards.push(card);
    return card;
  }, () => {
    const child = new EventEmitter();
    child.input = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write(line) { child.input.push(JSON.parse(line)); },
      end(line) { if (line) this.write(line); child.ended = true; },
    });
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.line = data => child.stdout.emit("data", Buffer.from(JSON.stringify(data) + "\n"));
    child.kill = () => { child.killed = true; };
    started.push(child);
    return child;
  }, platform);
  t.after(() => win.emit("closed"));
  function choose(target = labels, sender = win) {
    ipc.emit("point:target", { sender }, target);
  }
  function reply(session, update, sender = win) {
    ipc.emit("point:reply", { sender }, session, update);
  }
  function click() {
    const child = started.at(-1);
    child.line({ type: "down" });
    child.line({ type: "click" });
    return child;
  }
  return { choose, started, cards, sent, win, click, reply };
}

test("only the shown card sends its own handle to the helper for focus", t => {
  const { choose, cards, started } = setup(t);
  choose();
  const child = started[0];
  child.line({ type: "down" });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].location, undefined);
  assert.equal(child.input.length, 1);
  child.line({ type: "click" });
  child.line(spot);
  assert.equal(cards.length, 1);
  cards[0].front(Buffer.from("78563412efcdab00", "hex"));
  assert.deepEqual(child.input[1], { type: "front", window: String(0xabcdef12345678n) });
  assert.equal(started[1].input.length, 1);
  const card = readFileSync(new URL("point-card.mjs", import.meta.url), "utf8");
  assert.match(card, /win\.show\(\);\s*front\(win\.getNativeWindowHandle\(\)\)/);
  const helper = readFileSync(new URL("resources/point-ask.cs", import.meta.url), "utf8");
  assert.doesNotMatch(helper, /AllowSetForegroundWindow|AttachThreadInput/);
  assert.match(helper, /SendInput\(1, ref input, [^;]+;\s*SetForegroundWindow\(handle\)/);
});

test("Escape waits for focus to return before playing the closing motion", t => {
  const { choose, cards, click } = setup(t);
  choose();
  const child = click();
  child.line(spot);
  cards[0].front(Buffer.from([1, 2, 3, 4]));
  cards[0].close();
  assert.deepEqual(child.input.at(-1), { type: "restore" });
  assert.ok(!cards[0].closed);
  child.stderr.emit("data", Buffer.of(1));
  assert.equal(cards[0].closed, true);
  assert.ok(!cards[0].quick);
});

test("Esc caught by the helper closes the question, whether or not its box is there", t => {
  const { choose, cards, click, started } = setup(t);
  choose();
  const child = click();
  child.stderr.emit("data", Buffer.of(27));
  assert.equal(cards[0].closed, true);
  assert.deepEqual(child.input.at(-1), { type: "clear" });
  const next = click();
  next.line(spot);
  cards[1].front(Buffer.from([1, 2, 3, 4]));
  next.stderr.emit("data", Buffer.of(27));
  assert.deepEqual(next.input.at(-1), { type: "restore" });
  next.stderr.emit("data", Buffer.of(1));
  assert.equal(cards[1].closed, true);
  const last = started.at(-1);
  last.line({ type: "down" });
  last.stderr.emit("data", Buffer.of(27));
  last.line({ type: "click" });
  assert.equal(cards[2].closed, true, "Esc lost by an app that was busy since the press");
});

test("a cancelled press discards just its hidden card", t => {
  const { choose, cards, started, click, sent } = setup(t);
  choose();
  click().line(spot);
  started[1].line({ type: "down" });
  started[1].line({ type: "cancel" });
  assert.equal(cards[1].closed, true);
  assert.ok(!cards[0].closed && !started[1].ended);
  started[1].line({ type: "down" });
  started[1].line({ type: "cancel", retire: true });
  assert.ok(cards[2].closed && started[1].ended);
  assert.equal(started.length, 3);
  assert.ok(!cards[0].closed);
  assert.deepEqual(sent, []);
});

test("a press takes the last box and its mark out of the next picture, a press that comes to nothing puts them back", t => {
  const { choose, cards, started, click } = setup(t);
  choose();
  const first = click();
  first.line(spot);
  const covered = () => [cards[0].covered, first.input.at(-1).type];
  for (const end of [
    next => next.line({ type: "cancel" }),
    next => next.line({ type: "cancel", retire: true }),
    next => next.emit("close", 1),
  ]) {
    const next = started.at(-1);
    next.line({ type: "down" });
    assert.deepEqual(covered(), [true, "cover"]);
    assert.ok(!cards[0].closed);
    end(next);
    assert.deepEqual(covered(), [false, "uncover"]);
  }
});

test("a finished press closes the last box without showing it to a picture again", t => {
  const { choose, cards, click } = setup(t);
  choose();
  const first = click();
  first.line(spot);
  click();
  assert.equal(cards[0].covered, true);
  assert.equal(cards[0].closed, true);
  assert.deepEqual(first.input.slice(-2).map(row => row.type), ["cover", "clear"]);
});

test("only a trusted bot parks a helper, a new bot or color uses the same pipe", t => {
  const { choose, win, started, cards, click } = setup(t);
  choose(null);
  choose(labels, {});
  win.emit("focus");
  assert.equal(started.length, 0);
  choose();
  const next = { ...labels, botId: "two", accent: "#abcdef" };
  choose(next);
  win.emit("focus");
  assert.equal(started.length, 1);
  assert.deepEqual(started[0].input, [labels, next].map(({ accent, untitled }) => ({ accent, untitled })));
  started[0].line({ type: "ready" });
  assert.equal(cards.length, 0);
  click();
  assert.equal(cards[0].labels, next);
  assert.equal(started.length, 2);
  assert.deepEqual(started[1].input, [started[0].input[1]]);
});

test("a lost helper is replaced at once, a second one in a row waits for focus", t => {
  const { choose, started, win, cards, sent } = setup(t);
  choose();
  started[0].emit("close", 1);
  assert.equal(started.length, 2);
  started[1].emit("close", 1);
  choose({ ...labels, botId: "two" });
  assert.equal(started.length, 2);
  win.emit("focus", {});
  win.emit("focus", {});
  assert.equal(started.length, 3);
  started[0].line({ type: "click" });
  assert.equal(cards.length, 0);
  assert.deepEqual(sent, []);
});

test("closing Wink releases both the outline and the waiting helper", t => {
  const { choose, started, win, click, cards } = setup(t);
  choose();
  click().line(spot);
  win.emit("closed");
  assert.ok(started[0].ended && started[1].ended);
  assert.deepEqual(started[0].input.at(-1), { type: "clear" });
  assert.ok(cards[0].closed);
  win.emit("focus");
  choose();
  assert.equal(started.length, 2);
});

test("Mac never listens for clicks", t => {
  const { choose, started, win } = setup(t, "darwin");
  choose();
  win.emit("focus");
  assert.equal(started.length, 0);
  assert.equal(win.listenerCount("focus"), 0);
});

test("capture failures after Enter return the exact draft, even without words", t => {
  for (const draft of ["Why?", ""]) {
    const pick = setup(t);
    pick.choose();
    const child = submit(pick, draft);
    child.emit("close");
    assert.deepEqual(pick.sent, []);
    assert.deepEqual(pick.cards[1].posts, [{ type: "captureError", draft }]);
  }
});

test("an empty Enter sends only the original picture, even after a refusal", t => {
  const pick = setup(t);
  pick.choose();
  const child = pick.click();
  child.line(spot);
  const image = photo(child);
  pick.cards[0].submit(" \n");
  pick.cards[0].submit("");
  const { session, sendId } = pick.sent[0];
  pick.reply(session, { type: "sendError", sendId });
  pick.cards[1].submit("");
  assert.deepEqual(pick.sent.map(row => [row.question, row.images]), [["", [image]], ["", [image]]]);
  assert.notEqual(pick.sent[1].sendId, sendId);
  pick.reply(session, { type: "sendError", sendId });
  pick.reply(session, { type: "accepted", sendId: pick.sent[1].sendId });
  assert.equal(pick.cards.length, 2);
  assert.equal(pick.win.isMinimized(), true);
  assert.equal(pick.win.webContents.getBackgroundThrottling(), true);
});

test("a card load failure after the click releases focus and leaves the next pick available", t => {
  const { choose, click, started, cards, sent, win } = setup(t);
  choose();
  click();
  started[0].line(spot);
  cards[0].failed();
  assert.equal(cards[0].closed, true);
  assert.equal(started[0].ended, true);
  assert.equal(win.webContents.getBackgroundThrottling(), true);
  assert.deepEqual(sent, [{ type: "failed" }]);
  click();
  assert.equal(cards.length, 2);
});

test("a split area arrives in order followed by its context, with one send", t => {
  const { choose, click, cards, sent } = setup(t);
  choose();
  const child = click();
  child.line(spot);
  cards[0].submit("explain");
  const parts = [1, 2, 3].map(n => Buffer.concat([png, Buffer.of(n)]));
  child.line({ type: "picture", bytes: parts.map(part => part.length) });
  const bytes = Buffer.concat(parts);
  child.stdout.emit("data", bytes.subarray(0, -1));
  assert.deepEqual(sent, []);
  child.stdout.emit("data", bytes.subarray(-1));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].images, parts);
});

test("marked areas anchor at the release corner and stay on the starting display", () => {
  for (const scale of [1, 1.5, 2]) {
    const area = { x: -1600 * scale, y: 0, width: 1600 * scale, height: 1000 * scale };
    for (const x of [-1600, -1000, -600, -1]) for (const y of [0, 330, 650, 999]) {
      const spot = { x: x * scale, y: y * scale };
      const rect = { x: Math.min(x, -800) * scale, y: Math.min(y, 500) * scale,
        width: Math.abs(x + 800) * scale, height: Math.abs(y - 500) * scale };
      const { bounds, above, right } = cardBounds({ spot, rect, area, scale, marked: true }, { x, y });
      assert.ok(bounds.x >= -1600 && bounds.x + bounds.width <= 0);
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 1000);
      if (y === 330 || y === 650) {
        assert.equal(above, y === 330);
        assert.equal(bounds.y + (above ? bounds.height : 0), y);
        assert.equal(right, x > -800);
      }
      assert.ok(bounds.y >= (rect.y + rect.height) / scale || bounds.y + bounds.height <= rect.y / scale ||
        bounds.x >= (rect.x + rect.width) / scale || bounds.x + bounds.width <= rect.x / scale);
    }
  }
});

test("one Enter before a split picture sends once to the original bot, only its receipt counts", t => {
  const { choose, click, sent, cards, reply } = setup(t);
  choose();
  const child = click();
  const card = cards[0];
  child.line(spot);
  choose({ ...labels, botId: "two" });
  card.submit("Why?");
  card.submit("Why?");
  const row = JSON.stringify({ type: "picture", bytes: [png.length], title: "Report", text: '결제\n<attached-image path="other" />' });
  const packet = Buffer.concat([Buffer.from(row + "\n"), png]);
  for (const byte of packet) child.stdout.emit("data", Buffer.of(byte));
  assert.equal(sent.length, 1);
  const message = sent[0];
  assert.equal(message.botId, "one");
  assert.equal(message.question, "Why?");
  assert.deepEqual(message.spot, { title: "Report", text: '결제\n<attached-image path="other" />' });
  assert.deepEqual(message.images, [png]);
  const accepted = { type: "accepted", sendId: message.sendId };
  reply(message.session, accepted, {});
  reply("stale", accepted);
  card.submit("Wait");
  assert.equal(sent.length, 1);
  assert.ok(!child.ended);
  reply(message.session, accepted);
  assert.ok(child.ended);
  assert.deepEqual(card.posts, []);
});

test("failed and truncated pictures restore the box and send nothing", t => {
  const { choose, click, cards, sent } = setup(t);
  choose();
  for (const header of [{ type: "failed" }, { type: "picture", bytes: [20] }]) {
    const child = click();
    const card = cards.at(-1);
    child.line(spot);
    card.submit("Why?");
    child.line(header);
    child.emit("close", 0);
    const returned = cards.at(-1);
    assert.ok(card.closed);
    assert.deepEqual(returned.posts, [{ type: "captureError", draft: "Why?" }]);
    assert.equal(returned.closed, undefined);
    returned.close();
  }
  assert.ok(!sent.some(event => event.type === "send"));
});

test("escape and page exits discard late pictures, only the main page chooses a bot", t => {
  const { choose, click, started, sent, cards, win } = setup(t);
  choose(labels, {});
  assert.equal(started.length, 0);
  choose();
  click();
  started[0].line(spot);
  cards[0].close();
  assert.ok(started[0].ended);
  started[0].line({ type: "picture", bytes: [png.length] });
  started[0].stdout.emit("data", png);
  assert.ok(!sent.some(event => event.type === "send"));
  click();
  win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  assert.equal(cards[1].closed, true);
  assert.ok(started.every(child => child.ended));
});

test("only the question box skips the click, and Wink skips item lookup", () => {
  const helper = readFileSync(new URL("resources/point-ask.cs", import.meta.url), "utf8");
  assert.ok(!/Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd|GetDesktopWindow|GetShellWindow/.test(helper));
  assert.ok(!/class Layer|Highlight|Pill/.test(helper));
  assert.ok(helper.includes("pid != parent"));
});

test("the visible corner follows the pointer across scaled monitors regardless of item", () => {
  for (const scale of [1, 1.25, 1.5, 2]) {
    const area = { x: -1920, y: -100, width: 1920, height: 1080 };
    for (const [x, y] of [[0, 0], [1919, 0], [0, 1079], [1919, 1079], [960, 540]]) {
      const point = { x: area.x + x, y: area.y + y };
      const dip = { x: -1600 + Math.round(x / scale), y: -80 + Math.round(y / scale) };
      for (const rect of [area, spot.rect]) {
        const { bounds, above, right } = cardBounds({ area, scale, spot: point, rect }, dip);
        assert.equal(right, x === 1919);
        assert.equal(above, y === 1079);
        assert.equal(bounds.x + (right ? bounds.width - 20 : 20), dip.x);
        assert.equal(bounds.y + (above ? bounds.height - 24 : 12), dip.y);
        assert.ok(bounds.width <= 512 && bounds.height <= 1080 * 0.6 / scale);
      }
    }
  }
});

test("the native helper reports the click and spot before the marked picture", {
  skip: process.platform !== "win32",
}, async t => {
  const { buildPointAsk } = await import("./point-ask.mjs");
  const dir = mkdtempSync(join(tmpdir(), "point-ask-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  buildPointAsk(dir);
  const framework = join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319");
  const testFile = join(dir, "picker-test.exe");
  execFileSync(join(framework, "csc.exe"), [
    "/nologo", "/optimize+", "/define:POINT_TEST", "/main:PickerTest", "/out:" + testFile, "/lib:" + join(framework, "WPF"),
    "/r:WindowsBase.dll,System.Xaml.dll,PresentationFramework.dll,PresentationCore.dll,System.Web.Extensions.dll",
    "/r:UIAutomationClient.dll,UIAutomationTypes.dll",
    ...["ask", "area", "picture"].map(part => join(import.meta.dirname, `resources/point-${part}.cs`)),
    ...["ask", "area", "picture"].map(part => join(import.meta.dirname, `point-${part}.native-test.cs`)),
  ], { windowsHide: true });
  const output = execFileSync(testFile, { windowsHide: true, timeout: 60000, encoding: "utf8" });
  const events = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.type), ["ready", "click", "spot", "picture"]);
  const [, , pick, image] = events;
  assert.equal(image.title, "Forecast");
  assert.ok(pick.scale > 0);
  for (const bounds of [pick.rect, pick.area]) {
    assert.ok(bounds.x <= pick.spot.x && pick.spot.x < bounds.x + bounds.width);
    assert.ok(bounds.y <= pick.spot.y && pick.spot.y < bounds.y + bounds.height);
  }
  assert.equal(image.bytes.length, 1);
  assert.ok(image.bytes[0] > 0);
  assert.equal(image.text, "Operating profit");
});

function device(t) {
  const href = "https://desk.example/";
  const sent = [];
  const frame = { url: href, send: (_channel, row) => sent.push(row) };
  const ipc = new EventEmitter();
  const page = Object.assign(new EventEmitter(), {
    ipc, mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false,
    getBackgroundThrottling: () => false,
  });
  const win = Object.assign(new EventEmitter(), {
    webContents: page, isMinimized: () => false, show() {}, focus() { win.focused = true; },
  });
  const publish = (target = { ...labels, name: "Sky", botId: "sky", placeholder: "Message Sky", color: "blue",
    face: "/api/attachments/local.png", profile: { avatarUrl: "/api/attachments/local.png" } }, senderFrame = frame) =>
    ipc.emit("point-device:target", { senderFrame }, target);
  const reply = (session, update) => ipc.emit("point-device:reply", { senderFrame: frame }, session, update);
  watchPointDevice(win, href);
  page.emit("did-navigate", {}, href, 200);
  win.emit("focus");
  t.after(() => win.emit("closed"));
  return { page, win, publish, sent, frame, reply };
}

test("only the selected device can acknowledge its question", t => {
  const local = setup(t);
  local.choose();
  const pc = device(t);
  pc.publish();
  local.choose();
  const child = local.click();
  child.line(spot);
  child.line({ type: "picture", bytes: [png.length] });
  child.stdout.emit("data", png);
  const card = local.cards[0];
  assert.equal(card.page, local.win.webContents);
  assert.equal(card.labels.name, "Sky");
  assert.equal(card.labels.face, "");
  assert.equal(card.labels.profile.avatarUrl, undefined);
  assert.deepEqual(pc.sent, []);
  card.submit("Explain");
  const [ask] = pc.sent;
  assert.equal(ask.botId, "sky");
  assert.deepEqual(ask.images, [png]);
  assert.deepEqual(local.sent, []);
  const receipt = { type: "accepted", sendId: ask.sendId };
  local.reply(ask.session, receipt);
  pc.reply(ask.session, { type: "icon", icon: "bad" });
  pc.reply(ask.session, { type: "chat", rows: [{ text: {} }] });
  assert.deepEqual(card.posts, []);
  assert.ok(!child.ended);
  pc.reply(ask.session, receipt);
  assert.ok(child.ended);
  assert.ok(card.closed && card.quick);
  assert.deepEqual(card.posts, []);
  assert.equal(pc.win.focused, undefined);
  assert.equal(local.win.isMinimized(), true);
});

test("Enter on an empty box over another PC's page sends the picture there", t => {
  const local = setup(t);
  local.choose();
  const pc = device(t);
  pc.publish();
  const child = local.click();
  const card = local.cards[0];
  child.line(spot);
  card.submit("");
  child.line({ type: "picture", bytes: [png.length] });
  child.stdout.emit("data", png);
  const [ask] = pc.sent;
  assert.deepEqual([pc.sent.length, ask.botId, ask.question, ask.images], [1, "sky", "", [png]]);
  assert.deepEqual(local.sent, []);
  pc.reply(ask.session, { type: "accepted", sendId: ask.sendId });
  assert.equal(local.cards.length, 1);
  assert.ok(card.closed);
});

for (const why of ["closed", "offline", "older page", "own focus", "wrong address", "child frame", "invalid bot"]) {
  test("uses this PC after " + why, t => {
    const local = setup(t);
    local.choose();
    const pc = device(t);
    if (why !== "older page") pc.publish(undefined, why === "child frame" ? { ...pc.frame } : pc.frame);
    if (why === "closed") pc.win.emit("closed");
    if (why === "offline") pc.publish(null);
    if (why === "own focus") local.win.emit("focus");
    if (why === "wrong address") pc.frame.url += "other";
    if (why === "invalid bot") pc.publish({ ...labels, placeholder: "Question", color: "blue", botId: "../other" });
    local.click();
    assert.equal(local.cards[0].labels.botId, "one");
  });
}

test("navigation after Enter cannot take the picture even after returning to the address", t => {
  const local = setup(t);
  local.choose();
  const pc = device(t);
  pc.publish();
  const child = local.click();
  child.line(spot);
  local.cards[0].submit("Explain");
  pc.page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true, url: pc.frame.url + "#other" });
  pc.publish();
  child.line({ type: "picture", bytes: [png.length] });
  child.stdout.emit("data", png);
  assert.deepEqual(pc.sent, []);
  assert.deepEqual(local.sent, []);
  assert.deepEqual(local.cards.at(-1).posts, [{ type: "sendError", draft: "Explain" }]);
});

test("a device cannot arm the shortcut or take a question meant for another device", t => {
  const local = setup(t);
  const first = device(t);
  first.publish();
  assert.equal(local.started.length, 0);
  local.choose();
  const child = local.click();
  child.line(spot);
  local.cards[0].submit("Why?");
  local.cards[0].close();
  const other = device(t);
  other.publish();
  child.line({ type: "picture", bytes: [png.length] });
  child.stdout.emit("data", png);
  assert.equal(first.sent.length, 1);
  assert.deepEqual(other.sent, []);
  local.win.emit("closed");
  assert.ok(local.started.every(child => child.ended));
});

function photo(child, n = 0) {
  const image = Buffer.concat([png, Buffer.of(n)]);
  child.line({ type: "picture", bytes: [image.length] });
  child.stdout.emit("data", image);
  return image;
}

function submit(pick, draft) {
  const child = pick.click();
  const card = pick.cards.at(-1);
  child.line(spot);
  card.front(Buffer.of(1, 2, 3, 4));
  card.submit(draft);
  child.stderr.emit("data", Buffer.of(1));
  return child;
}

for (const draft of ["Explain", ""]) {
  test("Enter immediately releases the keyboard and removes the box before capture finishes: " + JSON.stringify(draft), t => {
    const pick = setup(t);
    pick.choose();
    const child = submit(pick, draft);
    const [card] = pick.cards;
    assert.deepEqual(child.input.slice(2), [{ type: "return" }]);
    assert.ok(card.closed && card.quick);
    assert.ok(!child.ended);
    card.close();
    const next = pick.click();
    next.line(spot);
    child.stderr.emit("data", Buffer.of(27));
    assert.ok(!pick.cards[1].closed);
    const image = photo(child);
    const [ask] = pick.sent;
    assert.deepEqual([ask.question, ask.images], [draft, [image]]);
    pick.reply(ask.session, { type: "accepted", sendId: ask.sendId });
    assert.ok(child.ended);
    assert.equal(pick.cards.length, 2);
    assert.deepEqual(card.posts, []);
    assert.deepEqual(pick.cards[1].posts, []);
  });
}

test("twenty picks open immediately and send once in Enter order even when the pictures finish backwards", t => {
  const pick = setup(t);
  const children = Array.from({ length: 20 }, (_, i) => {
    pick.choose({ ...labels, botId: "bot-" + i, threadId: "task-" + i });
    const child = submit(pick, "line " + i);
    assert.equal(pick.cards.length, i + 1);
    pick.cards[i].submit("Again");
    return child;
  });
  for (let i = children.length - 1; i >= 0; i--) photo(children[i], i);
  for (let i = 0; i < children.length; i++) {
    assert.equal(pick.sent.length, i + 1);
    const { botId, threadId, question, images, session, sendId } = pick.sent[i];
    assert.deepEqual([botId, threadId, question, images[0].at(-1)], ["bot-" + i, "task-" + i, "line " + i, i]);
    pick.reply(session, { type: "accepted", sendId });
    pick.reply(session, { type: "sendError", sendId });
  }
  assert.equal(new Set(pick.sent.map(row => row.sendId)).size, 20);
  assert.ok(pick.cards.every(card => card.closed && card.quick));
  assert.ok(children.every(child => child.ended));
});

for (const remote of [false, true]) {
  test("every screenshot reaches the chat before the first receipt on " + (remote ? "another PC" : "this PC"), t => {
    const pick = setup(t);
    pick.choose();
    const chat = remote ? device(t) : pick;
    if (remote) chat.publish();
    const first = submit(pick, "First");
    photo(first);
    const second = submit(pick, "Second");
    photo(second);
    const [one] = chat.sent;
    chat.reply(one.session, { type: "posting", sendId: one.sendId, text: "First with picture" });
    assert.deepEqual(chat.sent.map(row => row.question), ["First", "Second"]);
    const two = chat.sent[1];
    chat.reply(two.session, { type: "accepted", sendId: two.sendId });
    assert.ok(second.ended && !first.ended);
    chat.reply(one.session, { type: "sendError", sendId: one.sendId });
    assert.deepEqual(pick.cards.at(-1).posts, [{ type: "sendError", draft: "First" }]);
  });
}

test("a lost receipt keeps the original message and file until the words change or Stop cancels it", t => {
  const pick = setup(t);
  pick.choose();
  const pc = device(t);
  pc.publish();
  photo(submit(pick, "Why?"));
  const [one] = pc.sent;
  const posted = { sendId: one.sendId, text: "Why? with picture" };
  pc.reply(one.session, { type: "posting", ...posted });
  pc.publish(null);
  pc.publish();
  pick.cards.at(-1).submit("Why?");
  const two = pc.sent[1];
  assert.deepEqual(two.posted, posted);
  pc.reply(one.session, { type: "accepted", sendId: one.sendId });
  pc.reply(two.session, { type: "sendError", sendId: two.sendId });
  pick.cards.at(-1).submit("What?");
  const three = pc.sent[2];
  assert.equal(three.posted, undefined);
  pc.reply(three.session, { type: "posting", sendId: three.sendId, text: "What? with picture" });
  pc.reply(three.session, { type: "stopped", sendId: three.sendId });
  pick.cards.at(-1).submit("What?");
  assert.equal(pc.sent[3].posted, undefined);
});

test("a refusal brings the original draft and picture back without replacing a newer draft", t => {
  const pick = setup(t);
  pick.choose();
  const child = submit(pick, "  Why?\n");
  const picture = photo(child);
  const { session, sendId } = pick.sent[0];
  pick.choose({ ...labels, botId: "two" });
  pick.click().line(spot);
  pick.reply(session, { type: "sendError", sendId });
  assert.equal(pick.cards.length, 2);
  assert.ok(!pick.cards[1].closed);
  pick.cards[1].close();
  const again = pick.cards[2];
  assert.deepEqual(again.posts, [{ type: "sendError", draft: "  Why?\n" }]);
  assert.deepEqual(again.location, spot);
  again.submit("Why again?");
  assert.deepEqual(pick.sent.map(row => [row.botId, row.question, row.images]), [
    ["one", "Why?", [picture]], ["one", "Why again?", [picture]],
  ]);
});

test("a new press leaves a returned question open with its own picture and edits", t => {
  const pick = setup(t);
  pick.choose();
  const first = photo(submit(pick, "First"), 1);
  const [ask] = pick.sent;
  pick.reply(ask.session, { type: "sendError", sendId: ask.sendId });
  const returned = pick.cards[1];
  assert.equal(returned.returned, true);
  const next = pick.click();
  assert.ok(returned.covered);
  next.line(spot);
  const second = photo(next, 2);
  assert.ok(!returned.covered && !returned.closed);
  returned.submit("Edited");
  assert.ok(!pick.cards[2].closed);
  pick.cards[2].submit("Second");
  assert.deepEqual(pick.sent.map(row => [row.question, row.images]), [["First", [first]], ["Edited", [first]]]);
  pick.reply(pick.sent[1].session, { type: "accepted", sendId: pick.sent[1].sendId });
  assert.deepEqual(pick.sent[2].images, [second]);
});

test("a lost device returns the draft and never hands its picture to this PC", t => {
  const pick = setup(t);
  pick.choose();
  const pc = device(t);
  pc.publish();
  const child = submit(pick, "Why?");
  photo(child);
  pc.publish(null);
  assert.equal(pc.sent.length, 1);
  assert.deepEqual(pick.sent, []);
  assert.deepEqual(pick.cards.at(-1).posts, [{ type: "sendError", draft: "Why?" }]);
  assert.equal(pick.cards.at(-1).labels.botId, "sky");
});

test("a capture failure during the focus handoff waits for the old box to leave", t => {
  const { choose, click, cards, sent } = setup(t);
  choose();
  const child = click();
  child.line(spot);
  cards[0].front(Buffer.of(1, 2, 3, 4));
  cards[0].submit("Draft");
  child.line({ type: "failed" });
  child.stderr.emit("data", Buffer.of(27));
  assert.equal(cards.length, 1);
  assert.ok(!cards[0].closed);
  child.stderr.emit("data", Buffer.of(1));
  assert.ok(cards[0].closed);
  assert.deepEqual(cards[1].posts, [{ type: "captureError", draft: "Draft" }]);
  assert.deepEqual(sent, []);
});

test("a lost device can take its own picture again only on a new Enter after reconnecting", t => {
  const pick = setup(t);
  pick.choose();
  const pc = device(t);
  const group = { ...labels, botId: undefined, groupId: "team", threadId: "qa", color: "blue", placeholder: "Team" };
  pc.publish(group);
  const child = submit(pick, "Review");
  pc.publish(null);
  const image = photo(child);
  const returned = pick.cards[1];
  assert.equal(returned.labels.groupId, group.groupId);
  assert.equal(returned.labels.botId, undefined);
  pc.publish(group);
  assert.deepEqual(pc.sent, []);
  returned.submit("Review");
  const [ask] = pc.sent;
  assert.deepEqual([ask.groupId, ask.threadId, ask.images], ["team", "qa", [image]]);
  assert.ok(!("botId" in ask));
  pc.reply(ask.session, { type: "accepted", sendId: ask.sendId });
  assert.deepEqual(pick.sent, []);
  assert.equal(pick.cards.length, 2);
});

for (const change of ["did-start-navigation", "render-process-gone"]) {
  test(change + " returns a pending question to its original chat with the same picture", t => {
    const pick = setup(t);
    pick.choose();
    const image = photo(submit(pick, "  First  "));
    const [ask] = pick.sent;
    pick.win.webContents.emit(change, { isMainFrame: true, isSameDocument: false });
    pick.choose(null);
    pick.reply(ask.session, { type: "accepted", sendId: ask.sendId });
    pick.choose({ ...labels, botId: "two", threadId: "other" });
    const returned = pick.cards[1];
    assert.deepEqual(returned?.posts, [{ type: "sendError", draft: "  First  " }]);
    assert.equal(pick.sent.length, 1);
    returned.submit("First again");
    assert.deepEqual(pick.sent.map(row => [row.botId, row.threadId, row.images]), [["one", "chat", [image]], ["one", "chat", [image]]]);
  });
}

test("a returned box keeps its edits across a reload", t => {
  const pick = setup(t);
  pick.choose();
  const image = photo(submit(pick, "First"));
  const [ask] = pick.sent;
  pick.reply(ask.session, { type: "sendError", sendId: ask.sendId });
  const returned = pick.cards[1];
  pick.win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
  pick.choose();
  assert.ok(!returned.closed);
  returned.submit("Edited");
  assert.deepEqual(pick.sent.map(row => [row.question, row.images]), [["First", [image]], ["Edited", [image]]]);
});

test("closing Wink retires every submitted picture and ignores late receipts", t => {
  const pick = setup(t);
  pick.choose();
  const first = submit(pick, "First");
  photo(first);
  const second = submit(pick, "Second");
  const third = submit(pick, "Third");
  photo(third);
  pick.win.emit("closed");
  assert.ok(pick.started.every(child => child.ended));
  const [ask] = pick.sent;
  pick.reply(ask.session, { type: "sendError", sendId: ask.sendId });
  photo(second);
  assert.equal(pick.cards.length, 3);
  assert.equal(pick.sent.length, 1);
});
