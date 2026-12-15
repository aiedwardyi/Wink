import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pictureContext, shootPicture } from "../../../.claude/skills/verify-wink/picture-shots.mjs";
import { bubble, composer, evidence, interrupt, settled, submit, switchModel } from "./proof.ts";

// Same two-message Stop and switch as server/model-churn.e2e.test.ts, plus a tab reload.
test("Stop preserves both queued texts until separate explicit sends on the selected model", { timeout: 90000 }, async () => {
  const dir = mkdtempSync(".omb-scratch/t3-two-drafts-");
  console.log("Wink on T3 with a scripted provider", dir);
  const proof = evidence(dir, "codex");
  const starts = () => proof.provider().filter(p => p.method === "turn/start");
  await proof.run(async openPage => {
    const desktop = await openPage(pictureContext(), proof.observe);
    const phone = await openPage(pictureContext(392), proof.observe);
    const queue = ["Check the outline.", "Check the summary."];
    const partial = "The draft is still in progress.";
    await submit(desktop, "Stop this draft.");
    await bubble(phone, "bot", partial).waitFor();
    const ids: string[] = [];
    for (const text of queue) {
      ids.push(await submit(desktop, text, "Control+Enter"));
      await bubble(desktop, "user", text).waitFor();
    }
    await switchModel(desktop);
    const stopped = await interrupt(desktop);
    assert.deepEqual(stopped.returned.map((r: { sendId: string }) => r.sendId), ids);
    assert.deepEqual(stopped.returned.map((r: { text: string }) => r.text), queue);
    const second = (page: typeof desktop) => page.getByText("Not sent: “" + queue[1] + "”", { exact: true });
    await second(desktop).waitFor();
    await desktop.reload();
    for (const page of [desktop, phone]) {
      await bubble(page, "bot", partial).getByText("Stopped", { exact: true }).waitFor();
      await page.locator(composer).waitFor();
      assert.equal(await page.locator(composer).inputValue(), page === desktop ? queue[0] : "");
      assert.equal(await second(page).count(), page === desktop ? 1 : 0, "the other returned text survives only in the stopping tab");
    }
    assert.deepEqual(starts().map(p => p.input), ["Stop this draft."]);
    await shootPicture(desktop, join(dir, "recovered.png"), dir, {});
    await desktop.locator(composer).press("Enter");
    await settled(desktop, "reply " + queue[0]);
    const retry = second(desktop).locator("..").getByRole("button", { name: "Retry", exact: true });
    await retry.click();
    for (const page of [phone, desktop]) {
      await settled(page, "reply " + queue[1]);
      await page.reload();
      await settled(page, "reply " + queue[1]);
      assert.equal(await second(page).count(), 0);
      assert.equal(await page.locator(composer).inputValue(), "");
      for (const text of queue) {
        assert.equal(await bubble(page, "user", text).count(), 1);
        assert.equal(await bubble(page, "bot", "reply " + text).count(), 1);
      }
    }
    assert.deepEqual(starts().map(p => [p.input, p.model]), [
      ["Stop this draft.", "gpt-5.4"], ...queue.map(text => [text, "gpt-5.5"]),
    ]);
    assert.ok(proof.receipts.slice(-2).every(r => !ids.includes(r.messageId)));
    await proof.capture(desktop, "two restored texts delivered once");
  });
});

test("Stop after a steer with no read confirmation keeps the text without restoring or resending it", { timeout: 90000 }, async () => {
  const dir = mkdtempSync(".omb-scratch/t3-unconfirmed-");
  console.log("Wink on T3 with a withheld provider acknowledgement", dir);
  const proof = evidence(dir, "codex");
  await proof.run(async openPage => {
    const desktop = await openPage(pictureContext(), proof.observe);
    await submit(desktop, "Stop this draft.");
    await bubble(desktop, "bot", "The draft is still in progress.").waitFor();
    const correction = "Hold without confirming.";
    const id = await submit(desktop, correction);
    assert.equal(proof.receipts.at(-1)?.delivery, "steered");
    await bubble(desktop, "user", correction).waitFor();
    const stopped = await interrupt(desktop);
    assert.deepEqual(stopped.returned, []);
    await desktop.reload();
    await desktop.getByText("Stopped", { exact: true }).waitFor();
    assert.equal(await bubble(desktop, "user", correction).count(), 1);
    assert.equal(await desktop.getByRole("log").getByText("Steer", { exact: true }).count(), 0);
    assert.equal(await desktop.locator(composer).inputValue(), "");
    assert.equal(proof.events.some(event => event.messageId === id && event.type === "steer-confirmed"), false);
    assert.deepEqual(proof.provider().filter(op => op.input === correction).map(op => op.method), ["turn/steer"]);
    await proof.capture(desktop, "stopped after an unconfirmed steer");
  });
});
