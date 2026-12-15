import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { BrowserContext, Page } from "playwright";
import { bindThread, mountInner } from "./mount.ts";

test("only the assigned document and same-route navigation can mount the shared client", async () => {
  const origin = "http://127.0.0.1:5090";
  const threadId = "trial:1";
  const context = {
    cookies: async () => [], pages: (): Page[] => [page], close: async () => {},
  } as unknown as BrowserContext;
  const host = bindThread(context, origin, "lab", threadId);
  const location = { href: "about:blank" };
  let init: () => void;
  const navigation = new EventTarget();
  const window = { navigation };
  const root = { locator: () => ({ waitFor: async () => {} }) };
  const page = {
    url: () => location.href, context: () => context, locator: () => root,
    addInitScript(script: () => void, args: unknown) {
      init = () => runInNewContext("(" + script + ")(args)", {
        args, window, location, top: window, document: new EventTarget(),
      });
    },
    async goto(url: string) {
      location.href = url;
      init();
      return { ok: () => true };
    },
  } as unknown as Page;
  const input = { page, host, threadId };
  await assert.rejects(mountInner({ ...input, threadId: "other" }), /assigned/);
  await assert.rejects(mountInner({ ...input, host: { ...host } }), /assigned/);
  assert.equal(location.href, "about:blank");
  const panel = await mountInner(input);
  assert.equal(panel.root, root);
  await assert.rejects(panel.showThread("other"), /assigned/);
  const navigate = (url: string) => navigation.dispatchEvent(Object.assign(
    new Event("navigate", { cancelable: true }), { destination: { url } },
  ));
  assert.ok(navigate(host.url));
  for (const url of [origin + "/lab/other", origin + "/settings", host.url + "#x", host.url + "?x"]) {
    assert.ok(!navigate(url));
  }
  location.href = origin + "/settings";
  await assert.rejects(panel.showThread(threadId), /assigned/);
});
