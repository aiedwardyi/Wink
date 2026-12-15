import assert from "node:assert/strict";
import test from "node:test";
import { controls, latest } from "../inner/controls.ts";
import { mountInner } from "../inner/mount.ts";
import { withShared } from "./shared.ts";

test("T3 sends a correction now and takes a separate task next, with keyboard or mouse", { timeout: 90000 }, async () => {
  await withShared({
    mountInner, chatOptions: { sidebar: true },
    async drive({ page, wink }) {
      const { send, button } = controls(page);
      const editor = page.getByTestId("composer-editor");
      const draft = async (text: string) => {
        await editor.click();
        await page.keyboard.insertText(text);
      };
      await button(/^Dismiss$/).click();
      for (const input of ["keyboard", "mouse"]) {
        const next = "Check references by " + input + ".";
        await send("Draft the report for Friday.");
        await latest(page, "Checking the schedule.");
        await draft(next);
        if (input === "keyboard") await editor.press("Control+Enter");
        else await button("Steer message").click({ modifiers: ["Control"] });
        const queued = page.getByLabel(/Queued message 1 of 1/);
        await queued.waitFor();
        assert.equal(await page.getByText("reply " + next, { exact: true }).count(), 0);
        await draft("Use Monday instead.");
        if (input === "keyboard") await editor.press("Enter");
        else await button("Steer message").click();
        await page.getByText("The report is due Monday.", { exact: true }).last().waitFor();
        await latest(page, "reply " + next);
        await queued.waitFor({ state: "hidden" });
        await button("Stop generation").waitFor({ state: "hidden" });
        assert.equal(await wink.getByText(next, { exact: true }).count(), 0);
        console.log(input, "Ctrl queued the new task, normal send steered, queued reply followed once");
      }
    },
  });
});

test("queued controls edit, remove or deliver the pending message without touching the active draft", { timeout: 90000 }, async () => {
  await withShared({
    mountInner, chatOptions: { sidebar: true },
    async drive({ page }) {
      const { send, queue, button } = controls(page);
      const editor = page.getByTestId("composer-editor");
      await button(/^Dismiss$/).click();
      const item = page.getByLabel(/Queued message 1 of 1/);
      await send("Draft the report for Friday.");
      await latest(page, "Checking the schedule.");
      await queue("Omit this one.");
      await button(/^Edit queued message$/).click();
      await page.getByText("Editing in the composer", { exact: true }).waitFor();
      await editor.press("Control+a");
      await page.keyboard.insertText("Omit this revision.");
      await button(/^Update queued message$/).click();
      await item.getByText("Omit this revision.", { exact: true }).waitFor();
      await button(/^Remove queued message$/).click();
      await item.waitFor({ state: "hidden" });
      await button("Stop generation").waitFor();
      console.log("Editing and removing a queued item leaves the original task running");
      for (const method of ["click", "empty composer shortcut"]) {
        if (method !== "click") {
          await send("Draft the report for Friday.");
          await button("Stop generation").waitFor();
        }
        const result = page.getByText("The report is due Monday.", { exact: true });
        const prior = await result.count();
        await queue("Use Monday instead.");
        const promote = button(/^Send now/).and(page.locator("button:enabled"));
        await promote.waitFor();
        assert.equal(await promote.isEnabled(), true);
        if (method === "click") await promote.click();
        else {
          assert.equal((await editor.innerText()).trim(), "");
          await editor.press("Control+Enter");
        }
        await item.waitFor({ state: "hidden" });
        await result.nth(prior).waitFor();
        await button("Stop generation").waitFor({ state: "hidden" });
        assert.equal(await result.count(), prior + 1);
        assert.equal(await page.getByText(/reply Omit this/).count(), 0);
        console.log(method, "turned the queued correction into one steer");
      }
    },
  });
});
