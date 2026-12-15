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
