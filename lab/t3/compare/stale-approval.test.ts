import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import type { Page } from "playwright";
import { threadId } from "../chat/chat.ts";
import { withConnected } from "./connected.mjs";
import { bubble, composer, interrupt, settled, stop, submit } from "./proof.ts";

const prompt = "Check approval.";
const respond = "/api/threads/" + threadId + "/respond";

async function pending(page: Page) {
  await page.locator("[data-pending-approval]").getByRole("button", { name: "Allow once", exact: true }).waitFor();
  const ask = await page.evaluate(() => new Promise<{ requestId: string; turnId: string; tool: string }>((resolve, reject) => {
    const events = new EventSource("/api/events");
    const fail = () => {
      events.close();
      reject(new Error("Missing approval replay"));
    };
    const timer = setTimeout(fail, 8000);
    events.onerror = fail;
    events.onmessage = frame => {
      const { event } = JSON.parse(frame.data);
      if (event?.type !== "request.opened") return;
      clearTimeout(timer);
      events.close();
      resolve({ requestId: event.requestId, turnId: event.turnId, tool: event.tool });
    };
  }));
  assert.equal(ask.tool, "command");
  assert.ok(ask.requestId && ask.turnId);
  return ask;
}

test("Stop retires the pending approval across reload and the next request", { timeout: 140000 }, async () => {
  let removed = 0;
  await withConnected({
    source: "scripted", mode: "preview-check",
    afterClose(root) {
      assert.equal(existsSync(root), false);
      removed++;
    },
    async drive({ wink }) {
      const card = wink.locator("[data-pending-approval]");
      const posts: unknown[] = [];
      wink.on("request", req => {
        if (req.url().endsWith("/respond")) posts.push(req.postDataJSON());
      });

      await submit(wink, prompt);
      const first = await pending(wink);
      const stale = { requestId: first.requestId, behavior: "allow" };
      assert.equal((await interrupt(wink)).stopped, true);
      await card.waitFor({ state: "detached" });
      await wink.locator(stop).waitFor({ state: "hidden" });
      await wink.reload();
      await bubble(wink, "user", prompt).waitFor();
      await wink.locator(composer).waitFor();
      assert.equal(await card.count(), 0);
      assert.deepEqual(posts, []);
      console.log("Stop returned 200, no decision sent, no dialog after reload");

      await submit(wink, prompt);
      const second = await pending(wink);
      assert.notEqual(second.requestId, first.requestId);
      assert.notEqual(second.turnId, first.turnId);
      await wink.reload();
      assert.deepEqual(await pending(wink), second);
      const refused = await wink.evaluate(async ({ url, body }) => {
        const response = await fetch(url, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
      }, { url: respond, body: stale });
      assert.deepEqual(refused, { status: 409, body: { error: "Approval unavailable" } });
      assert.deepEqual(await pending(wink), second);
      console.log("Distinct turn and request IDs, stale Allow once returned 409, second request still pending");

      const [denied] = await Promise.all([
        wink.waitForResponse(res => res.url().endsWith(respond)),
        card.getByRole("button", { name: "Deny", exact: true }).click(),
      ]);
      assert.equal(denied.status(), 200);
      assert.deepEqual(await denied.json(), { status: "rejected" });
      assert.deepEqual(posts, [stale, { requestId: second.requestId, behavior: "deny" }]);
      await card.waitFor({ state: "detached" });
      await settled(wink, "Declined.");
      assert.equal(await bubble(wink, "bot", "Approved.").count(), 0);
      console.log("Current Deny returned 200, one Declined. and zero Approved.");
    },
  });
  assert.equal(removed, 3);
});
