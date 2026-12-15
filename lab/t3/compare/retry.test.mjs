import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { withConnected } from "./connected.mjs";
import { bubble, settled, submit } from "./proof.ts";
import { controls, latest } from "../inner/controls.ts";
import { scratch } from "../runtime/release.mjs";

test("connected failure waits for Wink Retry or a new native send across reload", { timeout: 150000 }, async () => {
  const prompt = "Retry this check.";
  const reply = "reply " + prompt;
  const digest = createHash("sha256").update(prompt).digest("hex");
  const before = new Set(readdirSync(scratch));
  const native = [];
  const posts = [];
  await withConnected({
    source: "scripted", mode: "preview-check",
    audit(tag) {
      if (tag === "message.dispatch" || tag === "prepared-run.retry") native.push(tag);
    },
    async drive({ wink, page }) {
      // Sandbox mode excludes inspectFixture. Read the new scripted log before teardown.
      const fresh = readdirSync(scratch).filter(name => name.startsWith("t3-scripted-") && !before.has(name));
      assert.equal(fresh.length, 1);
      const root = join(scratch, fresh[0]);
      assert.equal(realpathSync(root), root);
      const threads = [];
      const inputs = [];
      function check(label, order) {
        const rows = readFileSync(join(root, "fixture.ndjson"), "utf8").trim().split("\n")
          .map(line => JSON.parse(line)).filter(row => ["turn/start", "turn/steer"].includes(row.method));
        for (const row of rows) {
          assert.equal(row.method, "turn/start");
          assert.equal(row.requestHash, digest);
          assert.equal(row.contextual, true);
          assert.ok(row.threadId && row.inputHash);
          if (!threads.includes(row.threadId)) {
            threads.push(row.threadId);
            inputs.push(row.inputHash);
          }
          assert.equal(row.inputHash, inputs[threads.indexOf(row.threadId)]);
        }
        const seen = rows.map(row => ["Wink", "native"][threads.indexOf(row.threadId)]);
        console.log(label, seen, posts, native);
        assert.deepEqual(seen, order);
        assert.equal(new Set(inputs).size, threads.length);
        assert.deepEqual(posts, order.filter(side => side === "Wink").map((_, i) => i ? "edit" : "messages"));
        assert.deepEqual(native, order.filter(side => side === "native").map(() => "message.dispatch"));
      }

      wink.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && /\/(messages|edit)$/.test(path)) posts.push(path.split("/").at(-1));
      });
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      const { send, button } = controls(page);
      const failed = page.locator('[data-message-role="user"]').filter({ hasText: prompt });
      const retry = wink.getByRole("button", { name: "Retry", exact: true });
      const original = await submit(wink, prompt);
      await retry.waitFor();
      await wink.locator("details").filter({ hasText: "Scripted failure" }).locator("summary").click();
      await wink.getByText("Scripted failure", { exact: true }).waitFor();
      assert.equal(await bubble(wink, "bot", reply).count(), 0);
      check("Wink failed", ["Wink"]);

      await send(prompt);
      await page.getByText(/Scripted failure/).first().waitFor();
      await button("Dismiss error").waitFor();
      await failed.waitFor();
      assert.equal(await button(/^Retry\b/i).count(), 0);
      const both = ["Wink", "native"];
      check("Native failed", both);
      await button("Dismiss error").click();
      await button("Dismiss error").waitFor({ state: "hidden" });
      await failed.hover();
      await failed.getByRole("button", { name: "Edit from here" }).waitFor();
      assert.equal(await button(/^Retry\b/i).count(), 0);
      await Promise.all([wink.reload(), page.reload()]);
      await retry.waitFor();
      await failed.waitFor();
      assert.equal(await button(/^Retry\b/i).count(), 0);
      assert.equal(await bubble(wink, "user", prompt).count(), 1);
      check("Dismiss and reload", both);

      const [response] = await Promise.all([
        wink.waitForResponse(res => res.url().endsWith("/messages/" + original + "/edit")),
        retry.click(),
      ]);
      assert.equal(response.status(), 200);
      const { message } = await response.json();
      assert.equal(message.text, prompt);
      assert.ok(message.sendId && message.sendId !== original);
      await settled(wink, reply);
      assert.equal(await retry.count(), 0);
      assert.equal(await page.getByText(reply, { exact: true }).count(), 0);
      check("One Retry, fresh send ID", [...both, "Wink"]);

      await send(prompt);
      await latest(page, reply);
      const all = [...both, ...both];
      check("New native send", all);
      await Promise.all([wink.reload(), page.reload()]);
      await Promise.all([settled(wink, reply), latest(page, reply)]);
      assert.equal(await bubble(wink, "user", prompt).count(), 1);
      assert.equal(await failed.count(), 2);
      check("Final reload", all);
    },
  });
});
