import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";
import { controls, latest } from "../inner/controls.ts";
import { withConnected } from "./connected.mjs";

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
