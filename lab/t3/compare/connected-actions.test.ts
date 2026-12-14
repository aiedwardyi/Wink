import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { controls, latest } from "../inner/controls.ts";
import { withConnected } from "./connected.mjs";
import { bubble, composer, interrupt, settled, submit } from "./proof.ts";
import { choose, openQuick, selected } from "./picker-proof.ts";

test("one-time approval and refusal stay in the requesting page on a real T3 server", { timeout: 140000 }, async () => {
  const dir = mkdtempSync(resolve(".omb-scratch/Joined-permission-"));
  console.log(dir);
  const events: string[] = [];
  await withConnected({
    source: "scripted", audit: tag => events.push(tag),
    async drive({ wink, page }) {
      await page.getByRole("button", { name: "Dismiss", exact: true }).click();
      const card = wink.locator("[data-pending-approval]");
      const decide = async (label: string) => {
        const action = wink.waitForResponse(res => res.url().endsWith("/respond"));
        await card.getByRole("button", {name:label, exact:true}).click();
        assert.equal((await action).status(), 200);
        await card.waitFor({state:"hidden"});
      };
      try {
        await submit(wink, "Check approval.");
        await card.waitFor();
        await wink.reload();
        await card.waitFor();
        await wink.screenshot({path:join(dir, "wink.png")});
        await decide("Allow once");
        await settled(wink, "Approved.");
        await submit(wink, "Check approval.");
        await decide("Deny");
        await settled(wink, "Declined.");
        console.log("Wink approval passed");
        const {send} = controls(page);
        for (const answer of ["Approved.", "Declined."]) {
          await send("Check approval.");
          const button = page.getByRole("button", { name: answer === "Approved." ?
            /^(Allow once|Allow|Approve|Approve once|Accept|Yes)$/i : /^(Decline|Deny|Reject|No)$/i });
          await button.first().waitFor();
          assert.equal(await card.count(), 0);
          await page.screenshot({path:join(dir, "native.png")});
          await button.first().click();
          await latest(page, answer);
        }
        console.log("Native approval passed");
      } catch (error) {
        console.log(events.slice(-22));
        console.log("Trial", (await page.locator("body").innerText()).slice(-540));
        console.log("Control", (await wink.locator("body").innerText()).slice(-370));
        await page.screenshot({path:join(dir, "native-error.png")});
        await wink.screenshot({path:join(dir, "wink-error.png")});
        throw error;
      }
    },
  });
});

test("Stop keeps an unsent draft in its owner tab and the other page keeps its own queue", { timeout: 140000 }, async () => {
  await withConnected({ source: "scripted", async drive({ wink, page }) {
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    const { send, queue, button } = controls(page);
    await openQuick(page);
    await choose(page, "gpt-5.5");
    const held = "Keep the typed sentence 😊";
    await Promise.all([submit(wink, "Stop this draft."), send("Pause for review.")]);
    await Promise.all([bubble(wink, "bot", "The draft is still in progress.").waitFor(), latest(page, "Review underway.")]);
    await Promise.all([submit(wink, held, "Control+Enter"), queue("Wait for me.")]);
    await bubble(wink, "user", held).waitFor();
    const ack = wink.waitForResponse(r => r.url().endsWith("/drafts/ack"));
    await Promise.all([interrupt(wink), button("Stop generation").click()]);
    assert.equal((await ack).status(), 200);
    await button("Stop generation").waitFor({state:"hidden"});
    await Promise.all([wink.reload(), page.reload()]);
    await selected(page, "gpt-5.5");
    await page.getByText("Wait for me.", { exact:true }).first().waitFor();
    await wink.locator(composer).waitFor();
    assert.equal(await wink.locator(composer).inputValue(), held);
    assert.equal(await bubble(wink, "user", held).count(), 0);
    assert.doesNotMatch(await page.locator("body").innerText(), /Keep the typed|Wink memory|Now reply to/);
    await wink.locator(composer).press("Enter");
    await settled(wink, "reply " + held);
    assert.equal(await bubble(wink,"user",held).count(), 1);
    await button(/^Send now/).first().click();
    await latest(page, "reply Wait for me.");
  } });
});
