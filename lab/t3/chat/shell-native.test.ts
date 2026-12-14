import assert from "node:assert/strict";
import test from "node:test";
import { runInContext } from "node:vm";
import { Window } from "happy-dom";
import { buildNativeShell } from "./shell-build.ts";

test("the guarded top-level thread keeps its own root, editor and transport", async t => {
  const url = "http://127.0.0.1:5712/lab/native";
  const page = new Window({ url, settings: {
    disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableIframePageLoading: true,
  } });
  t.after(() => page.happyDOM.close());
  const { document } = page;
  document.body.innerHTML = '<div id="root" data-wink-inner><main data-chat-column><textarea data-testid="composer-editor"></textarea></main></div>';
  const root = document.getElementById("root")!;
  const editor = document.querySelector("textarea")!;
  editor.value = "private draft";
  const request = t.mock.fn(async () => { throw new Error("Unexpected request"); });
  page.fetch = request;
  const storage = page.localStorage;
  const history = page.history.length;
  const script = await buildNativeShell();
  const mount = runInContext(script + "\nWinkDisplay.mountNativeShell", page);
  const options = { labMode: "native", url, threadId: "native", name: "Wink", selection: { instanceId: "local", model: "test" } };
  assert.throws(() => mount({ ...options, labMode: "wink" }));
  assert.throws(() => mount({ ...options, threadId: "other" }));
  assert.throws(() => mount({ ...options, url: url + "?thread=other" }));
  assert.equal(root.parentElement, document.body);

  assert.throws(() => mount({ ...options, selection: undefined }));
  root.removeAttribute("data-wink-inner");
  assert.throws(() => mount(options));
  root.setAttribute("data-wink-inner", "");
  const unmount = mount(options);
  const shadow = root.parentElement!.shadowRoot!;
  assert.ok(shadow.querySelector('aside[data-phone-drawer] [data-sidebar-row-id="native"]'));
  assert.match(shadow.querySelector("aside img")?.getAttribute("src") ?? "", /^data:image\/png;base64,/);
  const style = shadow.querySelector("style")?.textContent ?? "";
  assert.ok(style.includes(".bg-panel") && style.includes(".flex-1") && style.includes("precision-arcade-light"));
  assert.ok(shadow.querySelector("[data-wink-inner-slot] slot"));
  assert.ok(shadow.querySelector("[data-board-button]:disabled"));
  assert.equal(shadow.querySelector("[data-sidebar-footer] button:enabled"), null);
  assert.equal(shadow.querySelector("[data-orbit-composer], iframe"), null);
  assert.equal(document.querySelector("textarea"), editor);
  assert.equal(editor.value, "private draft");
  assert.equal(page.location.href, url);
  assert.equal(root.getRootNode(), document);
  assert.equal(document.querySelectorAll("#root").length, 1);
  assert.throws(() => mount(options));
  unmount();
  assert.equal(root.parentElement, document.body);
  assert.equal(document.querySelector("textarea"), editor);
  assert.equal(page.history.length, history);
  assert.equal(page.localStorage, storage);
  assert.equal(page.fetch, request);
  assert.equal(request.mock.callCount(), 0);
});
