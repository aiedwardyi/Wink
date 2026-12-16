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
  const window = Object.assign(new EventTarget(), { fetch: async () => response });
  const page = { location: new URL("http://localhost/chat/"), history: { replaceState() {} }, URL, Event, EventTarget, MessageEvent, CloseEvent,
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
  socket.close();

  // A window offline during the switch finds the previous thread gone on reconnect.
  for (const status of [403, 409]) {
    response = new Response(null, { status });
    const reconnect = new window.WebSocket("ws://localhost/ws");
    await new Promise(resolve => reconnect.addEventListener("close", resolve, { once: true }));
  }
  assert.equal(reloads, 3);
});
