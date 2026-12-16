import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { connectScreen } from "./screen-client.mjs";

test("only assets from the embedded page's own site are rewritten", () => {
  class Element { setAttribute(key, value) { this[key] = value; } }
  class HTMLAnchorElement extends Element { set href(value) { this.value = value; } }
  const page = { location: new URL("http://localhost/chat/"), history: { replaceState() {} },
    URL, EventTarget, document: { documentElement: { dataset: {} } }, window: { fetch() {} }, Element, HTMLAnchorElement, XMLHttpRequest: class {},
    HTMLImageElement: class { set src(value) {} }, HTMLMediaElement: class { set src(value) {} },
    HTMLLinkElement: class { set href(value) { this.value = value; } } };
  runInNewContext("(" + connectScreen + ")('/native')", page);
  const sheet = new page.HTMLLinkElement();
  sheet.href = "/assets/chat.css";
  assert.equal(sheet.value, "/api/t3/screen/assets/chat.css");
  sheet.href = "/assets/chat.js";
  assert.equal(sheet.value, "/api/t3/screen/assets/chat.js");
  const a = new HTMLAnchorElement();
  for (const href of ["https://example.org/api/assets/file", "https://example.org/?q=/api/assets/a", "http://[/api/assets/b"]) {
    a.setAttribute("href", href);
    assert.equal(a.value, href);
    a.href = href;
    assert.equal(a.value, href);
  }
  a.href = "/api/assets/a?b=2";
  assert.equal(a.value, "/chat/api/assets/a?b=2");
});

test("a renewed chat asks for its thread again without closing its connection", async () => {
  const lines = new TransformStream(), writer = lines.writable.getWriter();
  const document = Object.assign(new EventTarget(), { documentElement: { dataset: {} } });
  const localStorage = {
    setItem(key, value) { this[key] = value; },
    getItem(key) { return this[key]; },
    removeItem(key) { delete this[key]; },
  };
  let response = new Response(lines.readable);
  const posts = [];
  const window = Object.assign(new EventTarget(), { fetch: async (url, { body } = {}) => {
    if (body) posts.push(JSON.parse(body));
    return response;
  } });
  const page = { location: new URL("http://localhost/chat/"), history: { replaceState() {} }, URL, Request, Event, EventTarget, MessageEvent, CloseEvent,
    performance, localStorage, AbortController, TextDecoder, TextDecoderStream, crypto, document, window, Element: class { setAttribute() {} }, XMLHttpRequest: class {},
    HTMLAnchorElement: class { set href(value) {} }, HTMLImageElement: class { set src(value) {} },
    HTMLMediaElement: class { set src(value) {} }, HTMLLinkElement: class { set href(value) {} } };
  runInNewContext("(" + connectScreen + ")('/native')", page);
  const events = [];
  document.addEventListener("visibilitychange", () => events.push("asks again"));
  const socket = new window.WebSocket("ws://localhost/ws");
  for (const type of ["open", "message", "close"]) socket.addEventListener(type, event => events.push(event.data ?? type));
  for (const line of [":open", ":renew", "data:hello"]) await writer.write(new TextEncoder().encode(line + "\n\n"));
  while (events.length < 3) await new Promise(setImmediate);
  assert.deepEqual(events, ["open", "asks again", "hello"]);
  assert.equal(socket.readyState, 1);
  const thread = { thread: { id: "t" }, runs: [], messages: [] };
  const changes = [];
  const read = { addFinalizer(fn) { this.dispose = fn; }, refreshSelf() { changes.push(true); } };
  assert.equal(document.winkWaiting(thread, read), thread);
  const waiting = [{ threadId: "t", runId: "q", messageId: "m", text: "later", attachments: [{ id: "picture" }] }];
  await writer.write(new TextEncoder().encode(":waiting " + JSON.stringify(waiting) + "\n\n"));
  await new Promise(setImmediate);
  assert.deepEqual(changes, [true]);
  read.dispose();
  const visible = document.winkWaiting(thread, read);
  assert.equal(visible.runs[0].status, "queued");
  assert.equal(visible.runs[0].userMessageId, visible.messages[0].id);
  assert.equal(visible.messages[0].attachments[0].id, "picture");
  read.dispose();
  assert.equal(document.winkWaiting(visible, read), visible);
  read.dispose();
  await writer.write(new TextEncoder().encode(":waiting []\n\n"));
  await new Promise(setImmediate);
  assert.equal(document.winkWaiting(thread, read), thread);
  read.dispose();
  let reloads = 0;
  document.addEventListener("wink:rewind", () => reloads++);
  await writer.write(new TextEncoder().encode(":rewind\n\n"));
  await new Promise(setImmediate);
  assert.equal(reloads, 1);
  let returns = 0;
  document.winkLatest = () => returns++;
  document.winkSendModel = { instanceId: "codex", model: "gpt-5.4" };
  const dispatch = type => socket.send(JSON.stringify({ tag: "orchestration.dispatchCommand", id: "receipt", payload: { type, commandId: "first" } }));
  dispatch("run.interrupt");
  assert.equal(returns, 0);
  dispatch("message.dispatch");
  assert.equal(returns, 1);
  const key = document.winkSending;
  assert.deepEqual(JSON.parse(localStorage.getItem(key)).payload.headerSelection, { instanceId: "codex", model: "gpt-5.4" });
  assert.equal(document.winkSendModel, undefined);
  const accepted = { _tag: "Exit", requestId: "receipt", exit: { _tag: "Success" } };
  await writer.write(new TextEncoder().encode("data:" + JSON.stringify(accepted) + "\n\n"));
  await new Promise(setImmediate);
  assert.equal(document.winkSending, undefined);
  assert.equal(localStorage.getItem(key), undefined);

  // A window question has a connection of its own. It reports its own result.
  const answers = new TransformStream(), answer = answers.writable.getWriter();
  const cut = "wink.unanswered:/chat:cut";
  const line = JSON.stringify({ at: 1, payload: { type: "message.dispatch", commandId: "cut", messageId: "line", threadId: "t" } });
  localStorage.setItem(cut, line);
  response = new Response(answers.readable);
  const question = Object.assign(new window.WebSocket("ws://localhost/ws"), { page: false });
  const opened = new Promise(resolve => question.addEventListener("open", resolve));
  await answer.write(new TextEncoder().encode(":open\n\n"));
  await opened;
  posts.length = 0;
  const snapshot = { _tag: "Chunk", requestId: "x", values: [{ kind: "snapshot", projection: { thread: { id: "t" }, messages: [] } }] };
  await answer.write(new TextEncoder().encode("data:" + JSON.stringify(snapshot) + "\n\n"));
  window.dispatchEvent(Object.assign(new Event("storage"), { key: cut, newValue: line }));
  document.winkSendModel = { instanceId: "codex", model: "gpt-5.5" };
  question.send(JSON.stringify({ tag: "orchestration.dispatchCommand", id: "ask", payload: { type: "message.dispatch", commandId: "ask" } }));
  await new Promise(setImmediate);
  question.close();
  assert.equal(document.documentElement.dataset.winkDisconnected, undefined);
  const commands = from => posts.filter(post => post.id === from.id).flatMap(post => post.data).map(raw => JSON.parse(raw).payload.commandId);
  assert.deepEqual([commands(question), commands(socket)], [["ask"], ["cut"]]);
  assert.equal(localStorage.getItem("wink.unanswered:/chat:ask"), undefined);
  assert.equal(document.winkSending, cut);
  assert.deepEqual(document.winkSendModel, { instanceId: "codex", model: "gpt-5.5" });
  localStorage.removeItem(cut);
  delete document.winkSendModel;
  socket.close();

  // A window offline during the switch finds the previous thread gone on reconnect.
  for (const status of [403, 409]) {
    response = new Response(null, { status });
    const reconnect = new window.WebSocket("ws://localhost/ws");
    await new Promise(resolve => reconnect.addEventListener("close", resolve, { once: true }));
  }
  assert.equal(reloads, 3);
  // The page asks about its PC before it opens that connection, so this answer comes first.
  for (const status of [403, 409, 404, 502]) {
    response = new Response(null, { status });
    assert.equal((await window.fetch("/.well-known/t3/environment")).status, status);
  }
  assert.equal(reloads, 5);
});
