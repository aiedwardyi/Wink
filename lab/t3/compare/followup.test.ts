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
