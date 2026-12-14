import assert from "node:assert/strict";
import test from "node:test";
import { withChat } from "../chat/browser.ts";
import { instance } from "../chat/chat.ts";
import { pictureContext } from "../../../.claude/skills/verify-wink/picture-shots.mjs";

test("the control registers a private draft owner before the first request and revokes it on close", async () => {
  const pages = new Set<string>();
  const seen = new Set<string>();
  const options = {
    live: { instances: [instance], selection: { instanceId: "codex", model: "gpt-5.4" } },
    registerPage(id: string) {
      assert.ok(id && !seen.has(id));
      pages.add(id);
      seen.add(id);
      return () => pages.delete(id);
    },
    handlers: { authorized: (id: string) => pages.has(id), recover: async () => ({ drafts: [] }) },
  };
  await withChat(async () => ({
    send: async () => { throw new Error("No sends"); },
    stop: async () => {}, close: async () => {},
  }), async open => {
    const page = await open(pictureContext(), () => {});
    assert.equal(pages.size, 1);
    assert.equal((await fetch(page.url())).status, 403);
    await page.reload();
    await page.locator("textarea[data-orbit-composer]").waitFor();
    assert.equal(await page.evaluate(() => Reflect.get(window, "__winkT3Connected")), true);
    assert.equal(seen.size, 1);
    assert.equal(pages.size, 1);
  }, options);
  assert.equal(pages.size, 0);
});
