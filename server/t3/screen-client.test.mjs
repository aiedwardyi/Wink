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
    HTMLLinkElement: class { set href(value) {} } };
  runInNewContext("(" + connectScreen + ")('/native')", page);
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
  const window = Object.assign(new EventTarget(), { fetch: async () => new Response(lines.readable) });
  const page = { location: new URL("http://localhost/chat/"), history: { replaceState() {} }, URL, Event, EventTarget, MessageEvent, CloseEvent,
    AbortController, TextDecoder, TextDecoderStream, crypto, document, window, Element: class { setAttribute() {} }, XMLHttpRequest: class {},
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
  socket.close();
});
