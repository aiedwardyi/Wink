import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { controls, latest } from "../inner/controls.ts";
import { withConnected } from "./connected.mjs";
import { bubble, settled, submit } from "./proof.ts";

function outcome(page: Page, reply: Promise<void>) {
  return Promise.race([reply.then(() => "answered"),
    page.getByText("Outside the trial", { exact: true }).waitFor().then(() => "refused")]);
}

test("the trial layout takes one typed answer to the agent's question", { timeout: 140000 }, async () => {
  const events: string[] = [];
  await withConnected({ source: "scripted", audit: tag => events.push(tag), async drive({ page }) {
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    const { send, button } = controls(page);
    await send("question");
    await page.getByText("Continue?", { exact: true }).waitFor();
    await page.getByTestId("composer-editor").click();
    await page.keyboard.insertText("Yes");
    await button("Submit answer").click();
    assert.equal(await outcome(page, latest(page, "Answered Yes.")), "answered");
    await button("Stop generation").waitFor({ state: "hidden" });
  } });
  assert.ok(!events.includes("denied orchestration.dispatchCommand"), events.slice(-12).join(", "));
});

test("Always allow this session covers later checks on the trial thread only", { timeout: 140000 }, async () => {
  await withConnected({ source: "scripted", async drive({ wink, page }) {
    await page.getByRole("button", { name: "Dismiss", exact: true }).click();
    const { send, button } = controls(page);
    const approved = page.locator("[data-assistant-citation-source]").getByText("Approved.", { exact: true });
    await send("Check approval.");
    await button("Approve").first().waitFor();
    await button("More approval options").click();
    await page.getByRole("menuitem", { name: "Always allow this session" }).click();
    assert.equal(await outcome(page, approved.first().waitFor()), "answered");
    await send("Check approval.");
    await approved.nth(1).waitFor();
    assert.equal(await button("Approve").count(), 0);
    await submit(wink, "Check approval.");
    const card = wink.locator("[data-pending-approval]");
    await card.waitFor();
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    await settled(wink, "Declined.");
    assert.equal(await bubble(wink, "bot", "Approved.").count(), 0);
  } });
});
